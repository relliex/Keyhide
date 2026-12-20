'use strict'

// Transport regression contracts: only disposable storage and loopback sockets.
// The oracle is native wire JSON/SSE below, never the gateway's conversion codecs.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { EventEmitter } = require('node:events')
const { createHash } = require('node:crypto')
const { gzipSync } = require('node:zlib')
const { loadBackend } = require('./load-backend.cjs')

const ROOT = path.resolve(__dirname, '..')
const PROTOCOLS = ['anthropic', 'openai-chat', 'openai-responses', 'gemini']
const PREFIX = { anthropic: 'claude', 'openai-chat': 'chat', 'openai-responses': 'responses', gemini: 'gemini' }
const TEXT = '完成 北京'
const REQUEST_LIMIT = 3500
const TEST_LIMIT = 20000
const hash = (value) => createHash('sha256').update(value).digest('hex')

function endpoint(protocol, model = 'm', stream = false) {
  return protocol === 'gemini'
    ? `/v1beta/models/${encodeURIComponent(model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`
    : { anthropic: '/v1/messages', 'openai-chat': '/v1/chat/completions', 'openai-responses': '/v1/responses' }[protocol]
}
function nativeRequest(protocol, stream = false) {
  if (protocol === 'anthropic') return { model: 'm', max_tokens: 30, messages: [{ role: 'user', content: 'hi' }], stream }
  if (protocol === 'openai-chat') return { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream }
  if (protocol === 'openai-responses') return { model: 'm', input: 'hi', stream }
  return { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }
}
function nativeUsage(protocol, cached, output = 5) {
  if (protocol === 'anthropic') return { input_tokens: cached ? 7 : 12, output_tokens: output, ...(cached ? { cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } : {}) }
  if (protocol === 'openai-chat') return { prompt_tokens: 12, completion_tokens: output, total_tokens: 12 + output, ...(cached ? { prompt_tokens_details: { cached_tokens: 3 } } : {}) }
  if (protocol === 'openai-responses') return { input_tokens: 12, output_tokens: output, total_tokens: 12 + output, ...(cached ? { input_tokens_details: { cached_tokens: 3 } } : {}) }
  return { promptTokenCount: 12, candidatesTokenCount: output, totalTokenCount: 12 + output, ...(cached ? { cachedContentTokenCount: 3 } : {}) }
}
function nativeResponse(protocol, cached = false) {
  const usage = nativeUsage(protocol, cached)
  if (protocol === 'anthropic') return { id: 'msg_transport', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: TEXT }], stop_reason: 'end_turn', stop_sequence: null, usage }
  if (protocol === 'openai-chat') return { id: 'chat_transport', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: TEXT }, finish_reason: 'stop' }], usage }
  if (protocol === 'openai-responses') return { id: 'resp_transport', object: 'response', status: 'completed', model: 'm', output: [{ id: 'item_transport', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: TEXT, annotations: [] }] }], usage }
  return { responseId: 'gemini_transport', modelVersion: 'm', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: TEXT }] }, finishReason: 'STOP' }], usageMetadata: usage }
}
const sse = (body, event) => `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(body)}\n\n`
function nativeStream(protocol, cached = false) {
  const body = nativeResponse(protocol, cached)
  if (protocol === 'anthropic') {
    const partial = sse({ type: 'message_delta', delta: {}, usage: { output_tokens: 2 } }, 'message_delta')
    return sse({ type: 'message_start', message: { ...body, content: [], stop_reason: null, usage: nativeUsage(protocol, cached, 0) } }, 'message_start')
      + sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start')
      + sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: TEXT } }, 'content_block_delta')
      + sse({ type: 'content_block_stop', index: 0 }, 'content_block_stop')
      + partial + partial
      + sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: nativeUsage(protocol, cached) }, 'message_delta')
      + sse({ type: 'message_stop' }, 'message_stop')
  }
  if (protocol === 'openai-chat') {
    const partial = sse({ id: body.id, object: 'chat.completion.chunk', model: 'm', choices: [], usage: nativeUsage(protocol, cached, 2) })
    return sse({ id: body.id, object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: TEXT }, finish_reason: null }] })
      + partial + partial
      + sse({ id: body.id, object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      + sse({ id: body.id, object: 'chat.completion.chunk', model: 'm', choices: [], usage: body.usage })
      + sse({ id: body.id, object: 'chat.completion.chunk', model: 'm', choices: [], usage: body.usage })
      + 'data: [DONE]\n\n'
  }
  if (protocol === 'openai-responses') {
    const progress = { ...body, status: 'in_progress', output: [], usage: nativeUsage(protocol, cached, 2) }
    return sse({ type: 'response.created', sequence_number: 0, response: { ...progress, usage: nativeUsage(protocol, cached, 0) } }, 'response.created')
      + sse({ type: 'response.in_progress', sequence_number: 1, response: progress }, 'response.in_progress')
      + sse({ type: 'response.in_progress', sequence_number: 2, response: progress }, 'response.in_progress')
      + sse({ type: 'response.output_item.added', sequence_number: 3, output_index: 0, item: { ...body.output[0], status: 'in_progress', content: [] } }, 'response.output_item.added')
      + sse({ type: 'response.content_part.added', sequence_number: 4, output_index: 0, content_index: 0, item_id: body.output[0].id, part: { type: 'output_text', text: '', annotations: [] } }, 'response.content_part.added')
      + sse({ type: 'response.output_text.delta', sequence_number: 5, output_index: 0, content_index: 0, item_id: body.output[0].id, delta: TEXT }, 'response.output_text.delta')
      + sse({ type: 'response.output_text.done', sequence_number: 6, output_index: 0, content_index: 0, item_id: body.output[0].id, text: TEXT }, 'response.output_text.done')
      + sse({ type: 'response.content_part.done', sequence_number: 7, output_index: 0, content_index: 0, item_id: body.output[0].id, part: body.output[0].content[0] }, 'response.content_part.done')
      + sse({ type: 'response.output_item.done', sequence_number: 8, output_index: 0, item: body.output[0] }, 'response.output_item.done')
      + sse({ type: 'response.completed', sequence_number: 9, response: body }, 'response.completed')
  }
  const partial = sse({ responseId: body.responseId, modelVersion: 'm', candidates: [], usageMetadata: nativeUsage(protocol, cached, 2) })
  return sse({ responseId: body.responseId, modelVersion: 'm', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: TEXT }] } }] })
    + partial + partial + sse(body)
}
function parseSSE(buffer) {
  return buffer.toString('utf8').replace(/\r\n/g, '\n').split('\n\n').flatMap((frame) => {
    const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n')
    if (!data || data === '[DONE]') return []
    return [{ event: frame.split('\n').find((line) => line.startsWith('event:'))?.slice(6).trim(), body: JSON.parse(data) }]
  })
}
function finalResponse(protocol, result, stream) {
  if (!stream) return JSON.parse(result.body.toString('utf8'))
  const events = parseSSE(result.body)
  if (protocol === 'anthropic') {
    const start = events.find(({ body }) => body.type === 'message_start')?.body.message
    const finish = events.findLast(({ body }) => body.type === 'message_delta' && body.usage)?.body
    assert(start && finish, 'Anthropic start and final usage events must exist')
    return { usage: { ...start.usage, ...finish.usage } }
  }
  if (protocol === 'openai-responses') {
    const finish = events.findLast(({ body }) => body.type === 'response.completed')?.body.response
    assert(finish, 'Responses response.completed must exist')
    return finish
  }
  const finish = events.findLast(({ body }) => protocol === 'gemini' ? body.usageMetadata : body.usage)?.body
  assert(finish, `${protocol} final usage must exist`)
  return finish
}
function assertNativeUsage(protocol, body, cached) {
  if (protocol === 'anthropic') {
    assert.equal(body.usage.input_tokens + (body.usage.cache_read_input_tokens || 0) + (body.usage.cache_creation_input_tokens || 0), 12)
    assert.equal(body.usage.output_tokens, 5)
    assert.equal(body.usage.cache_read_input_tokens || 0, cached ? 3 : 0)
  } else if (protocol === 'openai-chat') {
    assert.equal(body.usage.prompt_tokens, 12)
    assert.equal(body.usage.completion_tokens, 5)
    assert.equal(body.usage.prompt_tokens_details?.cached_tokens || 0, cached ? 3 : 0)
  } else if (protocol === 'openai-responses') {
    assert.equal(body.usage.input_tokens, 12)
    assert.equal(body.usage.output_tokens, 5)
    assert.equal(body.usage.input_tokens_details?.cached_tokens || 0, cached ? 3 : 0)
  } else {
    assert.equal(body.usageMetadata.promptTokenCount, 12)
    assert.equal(body.usageMetadata.candidatesTokenCount, 5)
    assert.equal(body.usageMetadata.cachedContentTokenCount || 0, cached ? 3 : 0)
  }
}
function writeJSON(res, body, headers = {}) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': bytes.length, ...headers })
  res.end(bytes)
}
async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve() })
  })
  return server.address().port
}
async function bounded(promise, milliseconds, message) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds) })])
  } finally { clearTimeout(timer) }
}
async function closeServer(server) {
  server.closeAllConnections()
  if (server.listening) await bounded(new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())), 3000, 'Loopback server cleanup exceeded 3s')
}
function sendHTTP(port, url, headers, body, options = {}) {
  return new Promise((resolve) => {
    const started = Date.now()
    const chunks = []
    let response, settled = false
    const finish = (error, deadlineExceeded = false) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status: response?.statusCode, headers: response?.headers || {}, body: Buffer.concat(chunks), error: error || null, deadlineExceeded, duration: Date.now() - started })
    }
    const req = http.request({ hostname: '127.0.0.1', port, path: url, method: options.method || 'POST', agent: false,
      headers: { ...headers, ...(body ? { 'content-length': String(body.length) } : {}) } }, (res) => {
      response = res
      res.on('data', (chunk) => {
        chunks.push(chunk)
        try { options.onData?.(chunk) } catch (error) { finish(error); req.destroy(error) }
      })
      res.on('error', (error) => finish(error))
      res.on('aborted', () => finish(new Error('Downstream response aborted')))
      res.on('end', () => finish())
      res.on('close', () => { if (!res.complete) finish(new Error('Downstream response closed before end')) })
    })
    const timer = setTimeout(() => {
      const error = new Error('Loopback test deadline exceeded; proxy response hung')
      finish(error, true)
      req.destroy(error)
      response?.destroy(error)
    }, options.limit || REQUEST_LIMIT)
    req.on('error', (error) => finish(error))
    req.end(body)
  })
}

async function fixture(t, timeout = 2000) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyhide-protocol-transport-'))
  const previousHome = process.env.KEYHIDE_USER_DATA_DIR
  const servers = []
  const sources = new Map()
  const calls = []
  const logs = new EventEmitter()
  const platforms = new Map()
  let proxy, db
  // Install cleanup before setup can throw; never inherit the desktop's data directory.
  t.after(async () => {
    try {
      try { if (proxy) await bounded(proxy.stopProxy(), 3000, 'Proxy cleanup exceeded 3s') } finally {
        try { if (db) db.flushData() } finally {
          const cleanup = await Promise.allSettled(servers.map(closeServer))
          const failure = cleanup.find((entry) => entry.status === 'rejected')
          if (failure) throw failure.reason
        }
      }
    } finally {
      try {
        for (const [filename, digest] of sources) assert.equal(hash(fs.readFileSync(filename)), digest, `SOURCE_CHANGED_DURING_TEST ${filename} loaded=${digest}; rerun against stable sources`)
      } finally {
        if (previousHome === undefined) delete process.env.KEYHIDE_USER_DATA_DIR
        else process.env.KEYHIDE_USER_DATA_DIR = previousHome
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
      }
    }
  })
  process.env.KEYHIDE_USER_DATA_DIR = home
  const load = loadBackend({
    os: { ...os, homedir: () => home },
    electron: { ipcMain: { handle() {} }, dialog: {}, clipboard: { writeText() {} } }
  })
  // Snapshot source dependencies before transpilation and assert their disk identity
  // after loading and cleanup, so concurrent edits never masquerade as test regressions.
  function snapshot(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name)
      if (entry.isDirectory() && entry.name !== '__tests__') snapshot(filename)
      else if (entry.isFile() && entry.name.endsWith('.ts')) sources.set(filename, hash(fs.readFileSync(filename)))
    }
  }
  snapshot(ROOT)
  snapshot(path.resolve(ROOT, '../shared'))
  db = load(path.join(ROOT, 'database.ts'))
  proxy = load(path.join(ROOT, 'proxy-server.ts'))
  for (const [filename, digest] of sources) assert.equal(hash(fs.readFileSync(filename)), digest, `Source changed while fixture loaded: ${filename}; rerun against stable sources`)
  t.diagnostic(`SOURCE_IDENTITY ${['proxy-server.ts', 'model-body.ts', 'upstream/http.ts', 'upstream/usage.ts', 'protocols/responses.ts', 'protocols/stream.ts'].map((name) => `${name}=${sources.get(path.join(ROOT, name))}`).join(' ')}`)
  const reservation = http.createServer()
  servers.push(reservation)
  const port = await listen(reservation)
  await closeServer(reservation)
  db.saveProxyConfig({ port, host: '127.0.0.1', timeout, logRequests: true, maxLogs: 200 })
  db.saveSettings({ keyErrorPolicy: 'ignore', enableModelAliases: true })
  const key = db.getData().proxy.maskedApiKey
  proxy.setEmitCallbacks((log) => logs.emit('log', log), () => {})
  const f = {
    db, proxy, home, calls, port, key, sources,
    auth: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    async upstream(handler) {
      const server = http.createServer(async (req, res) => {
        try {
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          const call = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) }
          calls.push(call)
          await handler(call, res, req)
        } catch (error) {
          if (!res.destroyed) { if (!res.headersSent) res.writeHead(500); res.end(`Local fixture failure: ${error.stack}`) }
        }
      })
      servers.push(server)
      return `http://127.0.0.1:${await listen(server)}`
    },
    platform(protocol, baseUrl, options = {}) {
      const platform = db.savePlatform({ ...db.createNewPlatform(), name: `Transport ${protocol}`, baseUrl,
        upstreamProtocol: protocol, type: protocol === 'anthropic' ? 'anthropic' : protocol === 'gemini' ? 'custom' : 'openai',
        models: ['m'], keys: [db.createNewKey(`loopback-${protocol}`, 'Transport fixture key')], ...options })
      platforms.set(protocol, platform)
      return platform
    },
    async start() { assert.equal((await proxy.startProxy()).success, true) },
    async send(protocol, upstreamProtocol, body = nativeRequest(protocol), options = {}) {
      const platform = platforms.get(upstreamProtocol)
      assert(platform, 'Fixture upstream platform must exist')
      const logPromise = new Promise((resolve) => {
        const timer = setTimeout(() => { logs.removeListener('log', onLog); resolve(null) }, (options.limit || REQUEST_LIMIT) + 500)
        const onLog = (log) => { clearTimeout(timer); resolve(log) }
        logs.once('log', onLog)
      })
      const input = body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
      const url = options.url || `/${platform.id}/${PREFIX[protocol]}${endpoint(protocol, options.model || 'm', options.stream ?? body?.stream === true)}`
      const result = await sendHTTP(port, url, options.headers || f.auth, input, options)
      const log = await logPromise
      assert.equal(result.deadlineExceeded, false, `Proxy must finish before local deadline; status=${result.status}; log=${JSON.stringify(log)}`)
      assert(log, 'Proxy must emit a completion/failure log promptly, not leave a suspended request')
      return { ...result, log }
    }
  }
  return f
}

for (const upstream of PROTOCOLS) for (const downstream of PROTOCOLS.filter((protocol) => protocol !== upstream)) {
  for (const stream of [false, true]) test(`provider terminal finishes before HTTP EOF: ${upstream} -> ${downstream} stream=${stream}`, { timeout: TEST_LIMIT }, async (t) => {
    const f = await fixture(t)
    f.platform(upstream, await f.upstream((_call, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(nativeStream(upstream, true))
      const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 25)
      res.once('close', () => clearInterval(heartbeat))
    }))
    await f.start()
    const result = await f.send(downstream, upstream, nativeRequest(downstream, stream), { stream, limit: 1500 })
    assert.equal(result.status, 200)
    assert.equal(result.error, null)
    assert.equal(result.log.statusCode, 200)
    assert.equal(result.log.error, null)
    assertNativeUsage(downstream, finalResponse(downstream, result, stream), true)
  })
}

for (const protocol of ['anthropic', 'openai-chat', 'openai-responses']) {
  test(`native ${protocol}: alias replaces only the escaped top-level model value bytes`, { timeout: TEST_LIMIT }, async (t) => {
    const f = await fixture(t)
    const model = 'native-模型'
    const platform = f.platform(protocol, await f.upstream((_call, res) => writeJSON(res, nativeResponse(protocol))), { models: [model] })
    f.db.saveModelAliases({ platformId: platform.id, model, aliases: ['public'], showOriginal: true })
    await f.start()
    const prefix = Buffer.from('{\r\n  "before": "北京 😀", "nested": {"model":"nested", "\\u006dodel":"duplicate-nested"},\r\n  "\\u006dod\\u0065l" \t: ')
    const suffix = Buffer.from(',\r\n  "n": [1e+02, -0, 9007199254740993123456, 1.2300], "unicode": "\\u4e2d\\ud83d\\ude00", "slash": "a\\/b", "messages": [{"role":"user","content":"model is a value"}], "max_tokens": 30, "vendor": {"model":"public","raw":"\\\\\\\""}\r\n}\n')
    const input = Buffer.concat([prefix, Buffer.from('"public"'), suffix])
    // Assert valid fixture JSON separately, without normalizing any transport bytes.
    assert.equal(JSON.parse(input).model, 'public')
    const result = await f.send(protocol, protocol, input)
    assert.equal(result.status, 200)
    assert.equal(result.error, null)
    assert.equal(f.calls.length, 1)
    assert.deepEqual(f.calls[0].body, Buffer.concat([prefix, Buffer.from(JSON.stringify(model)), suffix]))
    assert.equal(result.log.model, 'public')
    assert.equal(result.log.resolvedModel, model)
  })

  test(`native ${protocol}: alias retarget rejects duplicate literal/escaped top-level model keys before upstream`, { timeout: TEST_LIMIT }, async (t) => {
    const f = await fixture(t)
    const platform = f.platform(protocol, await f.upstream((_call, res) => writeJSON(res, nativeResponse(protocol))), { models: ['native'] })
    f.db.saveModelAliases({ platformId: platform.id, model: 'native', aliases: ['public'], showOriginal: true })
    await f.start()
    for (const body of ['{"model":"public","model":"public","nested":{"model":"keep"}}', '{"model":"public","\\u006dodel":"public"}', '{"\\u006dodel":"public","model":"public"}']) {
      const result = await f.send(protocol, protocol, Buffer.from(body))
      assert.equal(result.status, 400)
      assert.equal(result.error, null)
      const error = JSON.parse(result.body).error
      assert.equal(error.type, 'invalid_request_error')
      assert.match(error.message, /重复.*顶层.*model/)
      assert.equal(result.log.statusCode, 400)
      assert.match(result.log.error, /重复.*顶层.*model/)
      assert.equal(result.log.resolvedModel, 'native')
      assert.equal(f.calls.length, 0, 'Ambiguous alias body must not consume an upstream request')
    }
    const key = f.db.getData().platforms[0].keys[0]
    assert.equal(key.requestCount, 0)
    assert.equal(key.quotaUsed, 0)
    // With no alias retarget, transparent forwarding remains byte-exact even for duplicates.
    const untouched = Buffer.from('{"model":"native","\\u006dodel":"native","n":1e+02}')
    assert.equal((await f.send(protocol, protocol, untouched)).status, 200)
    assert.deepEqual(f.calls[0].body, untouched)
  })
}

test('Gemini encoded query credential names are stripped without normalizing other raw query bytes', { timeout: TEST_LIMIT }, async (t) => {
  const f = await fixture(t)
  const platform = f.platform('gemini', `${await f.upstream((_call, res) => writeJSON(res, nativeResponse('gemini')))}/vendor/v1beta?base=a+b&base=%2f`, { models: ['native'] })
  f.db.saveModelAliases({ platformId: platform.id, model: 'native', aliases: ['public'], showOriginal: true })
  await f.start()
  const raw = 'x=%2f&x=%2F&space=a+b&space=a%20b&flag&empty=&raw=%7e&&ke+y=keep&%ZZ=keep'
  const url = `/${platform.id}/gemini/v1beta/models/public:generateContent?${raw}&k%65y=${encodeURIComponent(f.key)}&%6b%65%79=other-secret&KEY=capital-secret&x=last`
  const body = Buffer.from('{ "contents" : [], "unknown":1e+02, "model":"nested-not-path" }\n')
  const result = await f.send('gemini', 'gemini', body, { url, headers: { 'content-type': 'application/json' } })
  assert.equal(result.status, 200)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].url, `/vendor/v1beta/models/native:generateContent?base=a+b&base=%2f&${raw}&x=last`)
  assert.deepEqual(f.calls[0].body, body)
  assert.equal(f.calls[0].headers['x-goog-api-key'], 'loopback-gemini')
  assert(!f.calls[0].url.includes(f.key))
  assert(!f.calls[0].url.includes('other-secret'))
  assert(!f.calls[0].url.includes('capital-secret'))
})

test('only POST generation endpoints convert; countTokens/embedContent and GET/DELETE remain transparent', { timeout: TEST_LIMIT }, async (t) => {
  const f = await fixture(t)
  let upstreamProtocol = 'openai-chat'
  const base = await f.upstream((_call, res) => writeJSON(res, nativeResponse(upstreamProtocol)))
  for (const protocol of PROTOCOLS) f.platform(protocol, base)
  await f.start()
  const generationPaths = PROTOCOLS.map((protocol) => [protocol, endpoint(protocol)])
  generationPaths.push(['gemini', '/v1/models/m:generateContent'], ['gemini', '/v1beta/models/m:streamGenerateContent?alt=sse'])
  for (const [protocol, pathname] of generationPaths) {
    await t.test(`POST ${pathname} recognizes ${protocol}`, async () => {
      upstreamProtocol = protocol === 'openai-chat' ? 'anthropic' : 'openai-chat'
      const before = f.calls.length
      const result = await f.send(protocol, upstreamProtocol, nativeRequest(protocol), { url: `/${f.db.getData().platforms.find((p) => p.upstreamProtocol === upstreamProtocol).id}/${PREFIX[protocol]}${pathname}` })
      assert.equal(result.status, 200, result.body.toString())
      assert.equal(f.calls.length, before + 1)
      const call = f.calls[before]
      assert.equal(call.method, 'POST')
      assert.equal(call.url, endpoint(upstreamProtocol, 'm', true))
      assert.equal(JSON.parse(call.body).stream, true)
      assert.equal(result.log.format, protocol)
    })
  }
  const negative = [
    ['gemini', 'POST', '/v1beta/models/m:embedContent'],
    ['gemini', 'POST', '/v1beta/models/m:batchEmbedContents'],
    ['openai-chat', 'POST', '/v1/embeddings'],
    ['openai-responses', 'POST', '/v1/responses/response_1/cancel'],
    ...generationPaths.flatMap(([protocol, pathname]) => ['GET', 'DELETE'].map((method) => [protocol, method, pathname]))
  ]
  for (const [protocol, method, pathname] of negative) {
    await t.test(`${method} ${pathname} is not generation`, async () => {
      upstreamProtocol = protocol === 'openai-chat' ? 'anthropic' : 'openai-chat'
      // GET has no standard body semantics and Fastify intentionally does not parse it;
      // exercise protocol gating with a bodyless GET, and byte transparency with POST/DELETE.
      const input = method === 'GET' ? null : Buffer.from('{ "model" : "m", "vendor":"opaque 北京", "n":1e+02 }\n')
      const before = f.calls.length
      const platform = f.db.getData().platforms.find((p) => p.upstreamProtocol === upstreamProtocol)
      const result = await f.send(protocol, upstreamProtocol, input, { method, url: `/${platform.id}/${PREFIX[protocol]}${pathname}` })
      assert.equal(result.status, 200, result.body.toString())
      assert.equal(f.calls.length, before + 1)
      assert.equal(f.calls[before].method, method)
      assert.equal(f.calls[before].url, pathname)
      assert.deepEqual(f.calls[before].body, input || Buffer.alloc(0), 'Non-generation JSON must not be decoded/re-encoded')
      assert.deepEqual(result.body, Buffer.from(JSON.stringify(nativeResponse(upstreamProtocol))), 'Non-generation response must not be converted')
    })
  }
  // Same-protocol count_tokens / :countTokens remains byte-exact raw passthrough.
  for (const [protocol, pathname] of [['anthropic', '/v1/messages/count_tokens'], ['gemini', '/v1beta/models/m:countTokens'], ['gemini', '/v1/models/m:countTokens']]) {
    await t.test(`same-protocol POST ${pathname} stays byte-exact`, async () => {
      upstreamProtocol = protocol
      const input = Buffer.from('{ "model" : "m", "vendor":"opaque 北京", "n":1e+02 }\n')
      const before = f.calls.length
      const platform = f.db.getData().platforms.find((p) => p.upstreamProtocol === protocol)
      const result = await f.send(protocol, protocol, input, { method: 'POST', url: `/${platform.id}/${PREFIX[protocol]}${pathname}` })
      assert.equal(result.status, 200, result.body.toString())
      assert.equal(f.calls.length, before + 1)
      assert.equal(f.calls[before].url, pathname)
      assert.deepEqual(f.calls[before].body, input)
    })
  }
})

for (const stream of [false, true]) {
  test(`converted gzip SSE completes normally (${stream ? 'streaming' : 'JSON aggregation'})`, { timeout: TEST_LIMIT }, async (t) => {
    const f = await fixture(t)
    const wire = gzipSync(Buffer.from(nativeStream('openai-chat', true)))
    f.platform('openai-chat', await f.upstream((_call, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip', 'content-length': wire.length })
      // Split gzip bytes across writes; decoder must handle arbitrary chunk boundaries.
      res.write(wire.subarray(0, 13))
      res.end(wire.subarray(13))
    }))
    await f.start()
    const result = await f.send('anthropic', 'openai-chat', nativeRequest('anthropic', stream), { stream })
    assert.equal(result.status, 200)
    assert.equal(result.error, null)
    assert.equal(result.headers['content-encoding'], undefined)
    assert.match(result.headers['content-type'], stream ? /text\/event-stream/ : /application\/json/)
    assert(result.body.toString().includes(TEXT))
    assertNativeUsage('anthropic', finalResponse('anthropic', result, stream), true)
    assert.equal(result.log.error, null)
    assert.equal(result.log.promptTokens, 12)
    assert.equal(result.log.completionTokens, 5)
    assert.equal(f.db.getData().platforms[0].keys[0].quotaUsed, 17)
  })
}

test('converted gzip SSE socket reset after downstream progress fails promptly instead of hanging decoder', { timeout: TEST_LIMIT }, async (t) => {
  const f = await fixture(t, 1000)
  let upstreamResponse
  const first = gzipSync(Buffer.from(sse({ id: 'chat_interrupted', model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'progress-before-reset' }, finish_reason: null }] }))).subarray(0, -8)
  f.platform('openai-chat', await f.upstream((_call, res) => {
    upstreamResponse = res
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' })
    res.write(first)
    // No trailer/end: the consumer must propagate IncomingMessage abort to gunzip.
  }))
  await f.start()
  let reset = false
  const result = await f.send('anthropic', 'openai-chat', nativeRequest('anthropic', true), { stream: true, limit: 2500,
    onData(chunk) {
      if (!reset && chunk.toString().includes('progress-before-reset')) { reset = true; upstreamResponse.destroy() }
    } })
  assert.equal(reset, true, 'Reset only after decoded converted content reached downstream')
  assert.equal(result.status, 200, 'SSE response headers were already sent')
  assert.match(result.headers['content-type'], /text\/event-stream/)
  assert(result.duration < 2500)
  assert.equal(result.log.statusCode, 502)
  assert(result.log.error, 'Socket reset must log upstream failure')
  assert.notEqual(result.log.statusCode, 499, 'Upstream failure is not client cancellation')
  assert.equal(f.calls.length, 1, 'Do not replay generation after partial upstream content')
})

for (const stream of [false, true]) {
  test(`converted gzip SSE idle timeout fails promptly (${stream ? 'streaming' : 'JSON aggregation'})`, { timeout: TEST_LIMIT }, async (t) => {
    const f = await fixture(t, 250)
    const first = gzipSync(Buffer.from(sse({ id: 'chat_idle', model: 'm', choices: [{ index: 0, delta: { content: 'idle-progress' }, finish_reason: null }] }))).subarray(0, -8)
    f.platform('openai-chat', await f.upstream((_call, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' })
      res.write(first)
      // Socket deliberately stays open; no timers race with the transport's idle timeout.
    }))
    await f.start()
    const result = await f.send('anthropic', 'openai-chat', nativeRequest('anthropic', stream), { stream, limit: 2500 })
    assert(result.duration < 2500)
    assert([502, 504].includes(result.log.statusCode), `Must record failed upstream status, got ${JSON.stringify(result.log)}`)
    assert.match(result.log.error, /超时|中断|aborted|premature|reset/i)
    assert.notEqual(result.log.statusCode, 499)
    assert.equal(f.calls.length, 1)
    if (stream) {
      assert.equal(result.status, 200)
      assert(result.body.toString().includes('idle-progress'))
    } else assert([502, 504].includes(result.status))
  })
}

const transparentFailures = [
  ['anthropic', 'json', { type: 'error', error: { type: 'overloaded_error', message: 'native overloaded' } }, 529],
  ['openai-chat', 'json', { error: { code: 'server_error', message: 'native chat failure' } }, 500],
  ['openai-responses', 'json', { id: 'resp_failed', status: 'failed', error: { code: 'server_error', message: 'native responses failure' } }, 500],
  ['openai-responses', 'json', { id: 'resp_failed_status_only', status: 'failed', error: null }, 502],
  ['openai-responses', 'json', { id: 'resp_cancelled', status: 'cancelled', error: null }, 502],
  ['gemini', 'json', { error: { code: 503, status: 'UNAVAILABLE', message: 'native gemini failure' } }, 503],
  ['openai-responses', 'sse', { type: 'response.failed', response: { id: 'resp_failed_sse', status: 'failed', error: { message: 'native stream failure' } } }, 502],
  ['openai-responses', 'sse', { type: 'response.failed', response: { id: 'resp_failed_sse_status_only', status: 'failed', error: null } }, 502]
]
for (const [index, [protocol, mode, failure, expectedStatus]] of transparentFailures.entries()) {
  test(`transparent HTTP200 application failure logs upstream error (${index + 1}: ${protocol} ${mode})`, { timeout: TEST_LIMIT }, async (t) => {
    const f = await fixture(t)
    const wire = mode === 'json' ? Buffer.from(` ${JSON.stringify(failure)}\n`) : Buffer.from(sse(failure, 'response.failed'))
    f.platform(protocol, await f.upstream((_call, res) => {
      res.writeHead(200, { 'content-type': mode === 'json' ? 'application/json' : 'text/event-stream', 'content-length': wire.length, 'x-request-id': 'transparent-error' })
      res.end(wire)
    }))
    await f.start()
    const result = await f.send(protocol, protocol, nativeRequest(protocol, mode === 'sse'), { stream: mode === 'sse' })
    assert.equal(result.status, 200, 'Transparent forwarding must not rewrite actual HTTP200')
    assert.equal(result.error, null)
    assert.deepEqual(result.body, wire)
    assert.equal(result.headers['x-request-id'], 'transparent-error')
    assert.equal(Number(result.headers['content-length']), wire.length)
    assert.equal(result.log.statusCode, expectedStatus, 'Logical application failure preserves known provider status; unknown errors remain 502')
    assert(result.log.error)
    assert.equal(result.log.promptTokens, 0)
    assert.equal(result.log.completionTokens, 0)
    assert.equal(f.db.getData().platforms[0].keys[0].requestCount, 1)
    assert.equal(f.db.getData().platforms[0].keys[0].quotaUsed, 0)
  })
}

for (const upstream of PROTOCOLS) for (const stream of [false, true]) {
  test(`CR-only partial usage survives conversion failure: ${upstream} stream=${stream}`, { timeout: TEST_LIMIT }, async (t) => {
    const f = await fixture(t)
    const downstream = upstream === 'openai-chat' ? 'anthropic' : 'openai-chat'
    const wire = nativeStream(upstream, true).replace(/"output_tokens":2/g, '"output_tokens":5').replace(/\n/g, '\r')
    const malformed = 'data: {not-json}\r\r'
    const prefix = upstream === 'anthropic' ? wire.slice(0, wire.lastIndexOf('event: message_stop'))
      : upstream === 'openai-chat' ? wire.slice(0, wire.lastIndexOf('data: [DONE]'))
      : upstream === 'openai-responses' ? wire.slice(0, wire.lastIndexOf('event: response.completed'))
      : sse({ responseId: 'gemini_transport', modelVersion: 'm', candidates: [], usageMetadata: nativeUsage(upstream, true) }).replace(/\n/g, '\r')
    f.platform(upstream, await f.upstream((_call, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(prefix + malformed)
    }))
    await f.start()
    const result = await f.send(downstream, upstream, nativeRequest(downstream, stream), { stream })
    assert.equal(result.log.statusCode, 502)
    assert.equal(result.log.promptTokens, 12)
    assert.equal(result.log.completionTokens, 5)
    assert.equal(f.db.getData().platforms[0].keys[0].quotaUsed, 17)
    assert.equal(result.status, stream ? 200 : 502)
    assert(!result.body.toString().includes('event: response.completed'))
  })
}

test('malformed generation charges observed usage without replaying to an alternate key', { timeout: TEST_LIMIT }, async (t) => {
  const f = await fixture(t)
  const upstream = 'openai-chat', downstream = 'anthropic'
  const first = f.platform(upstream, await f.upstream((_call, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sse({ id: 'chat_retry', choices: [], usage: nativeUsage(upstream, false) }) + 'data: {bad-json}\n\n')
  }))
  const reservation = http.createServer()
  const refusedPort = await listen(reservation)
  await closeServer(reservation)
  const second = f.platform('anthropic', `http://127.0.0.1:${refusedPort}`)
  f.db.saveSettings({ defaultPlatformId: first.id, routeMode: 'auto' })
  await f.start()
  const result = await f.send(downstream, upstream, nativeRequest(downstream), { url: '/claude/v1/messages', headers: { ...f.auth, 'idempotency-key': 'loopback-retry-test' } })
  assert.equal(result.status, 502)
  assert.equal(f.calls.length, 1)
  const keys = f.db.getData().platforms
  assert.equal(keys.find((p) => p.id === first.id).keys[0].quotaUsed, 17)
  assert.equal(keys.find((p) => p.id === second.id).keys[0].quotaUsed, 0, 'untouched alternate must not inherit observed usage')
  assert.equal(keys.find((p) => p.id === second.id).keys[0].requestCount, 0, 'malformed output cannot authorize replay of a potentially completed POST')
  assert.equal(result.log.promptTokens, 12)
  assert.equal(result.log.completionTokens, 5)
})

for (const status of [302, 499]) test(`converted non-generation HTTP ${status} closes heartbeat response`, { timeout: TEST_LIMIT }, async (t) => {
  const f = await fixture(t, 100)
  let closed
  const closePromise = new Promise((resolve) => { closed = resolve })
  f.platform('openai-chat', await f.upstream((_call, res) => {
    res.writeHead(status, { 'content-type': 'text/event-stream' })
    res.write(': heartbeat\n\n')
    const timer = setInterval(() => res.write(': heartbeat\n\n'), 20)
    res.once('close', () => { clearInterval(timer); closed() })
  }))
  await f.start()
  const result = await f.send('anthropic', 'openai-chat')
  assert.equal(result.status, 502)
  assert.equal(result.log.statusCode, 502)
  await bounded(closePromise, 500, 'Rejected upstream heartbeat connection was not closed')
})

for (const upstream of PROTOCOLS) {
  for (const downstream of PROTOCOLS.filter((protocol) => protocol !== upstream)) {
    test(`usage ${upstream} -> ${downstream}: input/cache/output and quota counted once`, { timeout: TEST_LIMIT }, async (t) => {
      const f = await fixture(t)
      let cached = false, upstreamSSE = false
      f.platform(upstream, await f.upstream((_call, res) => {
        if (upstreamSSE) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(nativeStream(upstream, cached)) }
        else writeJSON(res, nativeResponse(upstream, cached))
      }))
      await f.start()
      for (const cacheMode of [false, true]) {
        for (const mode of [
          { name: 'JSON -> JSON', sse: false, stream: false },
          { name: 'JSON -> synthetic SSE', sse: false, stream: true },
          { name: 'SSE -> aggregated JSON', sse: true, stream: false },
          { name: 'SSE -> converted SSE', sse: true, stream: true }
        ]) {
          await t.test(`${cacheMode ? 'cache-read (+ Anthropic cache-write)' : 'ordinary input control'}; ${mode.name}`, async () => {
            cached = cacheMode
            upstreamSSE = mode.sse
            const before = f.db.getData().platforms[0].keys[0]
            const beforeCalls = f.calls.length
            const result = await f.send(downstream, upstream, nativeRequest(downstream, mode.stream), { stream: mode.stream })
            assert.equal(result.status, 200, result.body.toString())
            assert.equal(result.error, null)
            assert(result.body.toString().includes(TEXT), 'Converted native output text must survive')
            assert.equal(f.calls.length, beforeCalls + 1)
            assert.equal(f.calls[beforeCalls].url, endpoint(upstream, 'm', true))
            assert.equal(result.log.format, downstream)
            assert.equal(result.log.upstreamProtocol, upstream)
            assert.equal(result.log.error, null)
            assert.equal(result.log.statusCode, 200)
            assert.equal(result.log.promptTokens, 12, 'Input total includes cached input exactly once; output tokens never belong in promptTokens')
            assert.equal(result.log.completionTokens, 5, 'Output is logged independently from input')
            assertNativeUsage(downstream, finalResponse(downstream, result, mode.stream), cacheMode)
            const after = f.db.getData().platforms[0].keys[0]
            assert.equal(after.requestCount - before.requestCount, 1, 'One converted request must create exactly one key request record')
            assert.equal(after.quotaUsed - before.quotaUsed, 17, 'Repeated cumulative SSE usage and caches must not be double counted')
          })
        }
      }
    })
  }
}
