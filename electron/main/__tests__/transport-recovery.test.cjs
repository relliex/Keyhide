'use strict'

// Recovery-only regressions: synthetic streams, in-memory configuration and Fastify
// injection. No Electron startup, disk storage, listening server or supplier traffic.
const { test: nodeTest } = require('node:test')
const test = (name, body) => nodeTest(name, { timeout: 10000 }, body)
const assert = require('node:assert/strict')
const path = require('node:path')
const { Readable, Writable } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { gzipSync, deflateSync, brotliCompressSync, gunzipSync } = require('node:zlib')
const Fastify = require('fastify')
const { loadBackend } = require('./load-backend.cjs')

const ROOT = path.resolve(__dirname, '..')
const load = loadBackend()
const transport = load(path.join(ROOT, 'upstream/http.ts'))
const { UsageTracker } = load(path.join(ROOT, 'upstream/usage.ts'))
const frame = (value) => `data: ${JSON.stringify(value)}\n\n`
const usageFrame = (prompt = 11, completion = 7) => frame({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion } })
const input = { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true }

function response(statusCode, headers, body, unread = false) {
  const source = unread ? new Readable({ read() {} }) : Readable.from([Buffer.from(body)])
  source.statusCode = statusCode
  source.headers = headers
  source.complete = false
  source.once('end', () => { source.complete = true })
  return source
}

async function fixture(t, attempts) {
  const platforms = attempts.map((attempt, index) => ({
    id: `platform-${index}`, name: `Synthetic ${index}`, enabled: true,
    type: 'openai', upstreamProtocol: attempt.protocol || 'openai-chat',
    baseUrl: `http://synthetic.invalid/${index}`, customHeaders: {}, models: ['m'],
    keys: [{ id: `key-${index}`, key: `synthetic-secret-${index}`, label: 'Fixture' }]
  }))
  const data = {
    proxy: { maskedApiKey: 'masked-fixture', timeout: 500, logRequests: true, cors: false, port: 0, host: '127.0.0.1' },
    settings: { routeMode: 'auto', defaultPlatformId: '', enableModelAliases: false }, platforms
  }
  const calls = [], errors = [], successes = [], partial = [], logs = [], releases = []
  let app, logReady
  const database = {
    loadData: () => data, addLog: (log) => { logs.push(log); logReady?.() }, updatePlatformModels() {},
    setProxyRunning() {}, setProxyStarting() {}, flushData() {}
  }
  const manager = {
    selectUpstream(_model, _mode, _default, explicit, excluded) {
      const platform = platforms.find((platform) => (!explicit || explicit === platform.id) && !excluded.has(`${platform.id}:${platform.keys[0].id}`))
      return platform ? { platform, key: platform.keys[0], resolvedModel: 'm' } : null
    },
    selectKey(platform, excluded) { return platform.keys.find((key) => !excluded.has(`${platform.id}:${key.id}`)) },
    selectionIdentity: ({ platform, key }) => `${platform.id}:${key.id}`,
    markKeyError: (...values) => errors.push(values), markKeySuccess: (...values) => successes.push(values),
    recordPartialUsage: (...values) => partial.push(values), getAllAvailableModels: () => ['m'], previewRoute() {}
  }
  const scoped = loadBackend({
    './database': database, './upstream/manager': manager,
    './upstream/http': { ...transport, async openUpstream(method, target, headers, body) {
      const index = Number(target.pathname.split('/')[1])
      calls.push({ index, method, headers, body })
      if (attempts[index].error) throw attempts[index].error
      return { response: attempts[index].response, release: () => releases.push(index) }
    } },
    fastify: (options) => {
      app = Fastify(options)
      app.listen = async () => 'injection-only'
      return app
    }
  })
  const proxy = scoped(path.join(ROOT, 'proxy-server.ts'))
  t.after(async () => {
    for (const attempt of attempts) attempt.response?.destroy()
    await proxy.stopProxy()
  })
  assert.equal((await proxy.startProxy()).success, true)
  async function send(options = {}) {
    const before = logs.length
    const logged = new Promise((resolve) => { logReady = resolve })
    let result
    try {
      result = await app.inject({ method: 'POST', url: '/chat/v1/chat/completions',
        headers: { authorization: 'Bearer masked-fixture', 'content-type': 'application/json', ...options.headers },
        payload: JSON.stringify(input), ...options })
    } catch (error) { result = { error } }
    // Hijacked injection can resolve before pipeline/final accounting completes.
    let timer
    try {
      await Promise.race([logged, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Missing synthetic request log')), 2000) })])
    } finally { clearTimeout(timer) }
    assert.equal(logs.length, before + 1, 'every injected request must finish and log exactly once')
    return result
  }
  return { send, proxy, calls, errors, successes, partial, logs, releases, app, platforms }
}

test('cross-domain idempotency keys never authorize replay of an unsafe POST', () => {
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
    for (const status of [500, 502, 503, 504]) assert.equal(transport.canRetry(method, status, { 'idempotency-key': 'same-client-key' }), false)
    for (const error of [new transport.UpstreamTimeoutError(), Object.assign(new Error('reset'), { code: 'ECONNRESET' })]) {
      assert.equal(transport.canRetry(method, 502, { 'idempotency-key': 'same-client-key' }, error), false)
    }
    for (const status of [401, 403, 429]) assert.equal(transport.canRetry(method, status, {}), true)
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']) assert.equal(transport.canRetry(method, 502, {}, { code }), true)
  }
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    assert.equal(transport.canRetry(method, 503, {}), true)
    assert.equal(transport.canRetry(method, 504, {}, new transport.UpstreamTimeoutError()), true)
    assert.equal(transport.canRetry(method, 400, {}), false)
  }
})

for (const kind of ['5xx', 'timeout']) test(`POST ${kind} with an idempotency key does not contact the alternate`, async (t) => {
  const first = kind === '5xx'
    ? { response: response(503, { 'content-type': 'application/json' }, '{"error":{"message":"failure"}}') }
    : { error: new transport.UpstreamTimeoutError() }
  const f = await fixture(t, [first, { response: response(200, { 'content-type': 'application/json' }, '{}') }])
  const result = await f.send({ headers: { authorization: 'Bearer masked-fixture', 'content-type': 'application/json', 'idempotency-key': 'domain-local' } })
  assert.equal(result.statusCode, kind === '5xx' ? 503 : 504)
  assert.equal(f.calls.length, 1)
})

for (const encoding of ['gzip', 'deflate', 'br', 'identity']) test(`${encoding} SSE observes usage before EOF and retains it after truncation`, async () => {
  const raw = Buffer.from(usageFrame() + ': heartbeat\n\n')
  const compressed = { gzip: gzipSync, deflate: deflateSync, br: brotliCompressSync, identity: (value) => value }[encoding](raw)
  const truncated = encoding === 'gzip' ? compressed.subarray(0, -8) : encoding === 'deflate' ? compressed.subarray(0, -4) : compressed
  const tracker = new UsageTracker('text/event-stream', encoding)
  for (let offset = 0; offset < truncated.length; offset += 3) await tracker.observe(truncated.subarray(offset, offset + 3))
  assert.deepEqual(tracker.tokens, { prompt: 11, completion: 7 }, 'a complete usage frame must not wait for the compression trailer or EOF')
  const finish = tracker.finishAsync ? await tracker.finishAsync() : tracker.finish()
  assert.deepEqual(finish, { prompt: 11, completion: 7 })
})

test('compressed SSE expansion beyond 5 MiB preserves bytes, late usage and bounded event parsing', async (t) => {
  const oversizeEvent = `data: ${'x'.repeat(600 * 1024)}\n\n`
  const raw = Buffer.from(usageFrame(2, 3) + oversizeEvent + ': heartbeat\n\n'.repeat(450000) + usageFrame(19, 23))
  assert.ok(raw.length > 5 * 1024 * 1024)
  const wire = gzipSync(raw)
  const f = await fixture(t, [{ response: response(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip', 'content-length': String(wire.length) }, wire) }])
  const result = await f.send()
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.rawPayload, wire)
  assert.equal(result.headers['content-encoding'], 'gzip')
  assert.equal(Number(result.headers['content-length']), wire.length)
  assert.deepEqual(gunzipSync(result.rawPayload), raw)
  assert.deepEqual([f.logs[0].promptTokens, f.logs[0].completionTokens], [19, 23])
  assert.equal(f.successes[0][2], 42)
})

test('native truncated gzip delivers original bytes and retains observed usage', async (t) => {
  const wire = gzipSync(Buffer.from(usageFrame())).subarray(0, -8)
  const f = await fixture(t, [{ response: response(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' }, wire) }])
  const result = await f.send()
  assert.deepEqual(result.rawPayload, wire)
  assert.deepEqual([f.logs[0].promptTokens, f.logs[0].completionTokens], [11, 7])
  assert.equal(f.successes[0][2], 18)
})

test('native gzip transport abort retains partial usage once and does not replay', async (t) => {
  const wire = gzipSync(Buffer.from(usageFrame(41, 43))).subarray(0, -8)
  let pushed = false
  const source = new Readable({ read() { if (!pushed) { pushed = true; this.push(wire) } } })
  source.statusCode = 200
  source.headers = { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' }
  source.complete = false
  const f = await fixture(t, [{ response: source }, { response: response(200, { 'content-type': 'application/json' }, '{}') }])
  // Abort only after the observer has decoded the chunk and forwarded its exact
  // native bytes; this does not depend on an arbitrary sleep/decode race.
  f.app.addHook('onRequest', async (_req, reply) => {
    const write = reply.raw.write
    reply.raw.write = function (...args) {
      const result = write.apply(this, args)
      setImmediate(() => source.destroy(Object.assign(new Error('synthetic reset'), { code: 'ECONNRESET' })))
      return result
    }
  })
  const result = await f.send({ headers: { authorization: 'Bearer masked-fixture', 'content-type': 'application/json', 'idempotency-key': 'domain-local' } })
  assert.ok(result.error || result.statusCode === 200)
  assert.equal(f.calls.length, 1)
  assert.deepEqual([f.logs[0].promptTokens, f.logs[0].completionTokens], [41, 43])
  assert.equal(f.logs[0].statusCode, 502)
  assert.deepEqual(f.partial.map((entry) => entry[2]), [84])
  assert.equal(f.errors.length, 1)
  assert.equal(f.successes.length, 0)
})

test('compressed observation can be awaited behind a slow native consumer', async () => {
  const wire = gzipSync(Buffer.from(usageFrame(31, 37)))
  const tracker = new UsageTracker('text/event-stream', 'gzip')
  const received = []
  await pipeline(Readable.from(Array.from(wire, (byte) => Buffer.from([byte]))), new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      Promise.resolve(tracker.observe(chunk)).then(() => {
        received.push(chunk)
        setImmediate(callback)
      }, callback)
    }
  }))
  assert.deepEqual(Buffer.concat(received), wire)
  assert.deepEqual(tracker.finishAsync ? await tracker.finishAsync() : tracker.finish(), { prompt: 31, completion: 37 })
})

for (const stream of [true, false]) test(`unsupported converting SSE compression destroys unread upstream, stream=${stream}`, async (t) => {
  const source = response(200, { 'content-type': 'text/event-stream', 'content-encoding': 'zstd' }, '', true)
  const f = await fixture(t, [{ protocol: 'openai-chat', response: source }])
  const result = await f.send({ url: '/claude/v1/messages', payload: JSON.stringify({ model: 'm', max_tokens: 20, messages: [{ role: 'user', content: 'hi' }], stream }) })
  assert.equal(source.destroyed, true)
  assert.ok(f.releases.length > 0)
  assert.equal(f.calls.length, 1)
  assert.equal(f.logs[0].statusCode, 502)
  if (!stream) assert.equal(result.statusCode, 502)
})

test('malformed and unsupported compressed native SSE remain byte-exact optional observations', async (t) => {
  for (const encoding of ['gzip', 'zstd']) {
    const wire = Buffer.from('malformed compressed payload')
    const f = await fixture(t, [{ response: response(200, { 'content-type': 'text/event-stream', 'content-encoding': encoding }, wire) }])
    const result = await f.send()
    assert.deepEqual(result.rawPayload, wire)
    assert.equal(result.statusCode, 200)
    assert.equal(result.headers['content-encoding'], encoding)
    assert.deepEqual([f.logs[0].promptTokens, f.logs[0].completionTokens], [0, 0])
  }
})

test('compressed JSON stays bounded and synchronous; binary usage stays ignored', () => {
  const tracker = new UsageTracker('application/json', 'gzip')
  tracker.observe(gzipSync(Buffer.from('{"usage":{"prompt_tokens":3,"completion_tokens":5}}')))
  assert.deepEqual(tracker.finish(), { prompt: 3, completion: 5 })
  assert.deepEqual(tracker.finish(), { prompt: 3, completion: 5 })
  const oversized = new UsageTracker('application/json', 'gzip')
  oversized.observe(gzipSync(Buffer.from(JSON.stringify({ usage: { prompt_tokens: 3 }, padding: 'x'.repeat(6 * 1024 * 1024) }))))
  assert.deepEqual(oversized.finish(), { prompt: 0, completion: 0 })
  const binary = new UsageTracker('application/octet-stream', 'gzip')
  binary.observe(gzipSync(Buffer.from(usageFrame())))
  assert.deepEqual(binary.finish(), { prompt: 0, completion: 0 })
})

const quota = Buffer.from('{"error":{"code":"insufficient_quota","message":"billing limit"}}')
for (const [encoding, compress] of [['gzip', gzipSync], ['deflate', deflateSync], ['br', brotliCompressSync], ['identity', (value) => value]]) {
  test(`quota classification boundedly decodes ${encoding} without mutating input`, () => {
    const wire = compress(quota), before = Buffer.from(wire)
    assert.equal(transport.hasQuotaError(wire, encoding), true)
    assert.deepEqual(wire, before)
    assert.equal(transport.hasQuotaError(Buffer.from('not compressed'), encoding), false)
  })
}
test('quota inspection rejects unknown, corrupt and oversized compression safely', () => {
  assert.equal(transport.hasQuotaError(quota, 'zstd'), false)
  assert.equal(transport.hasQuotaError(gzipSync(quota).subarray(0, -8), 'gzip'), false)
  const bomb = gzipSync(Buffer.from(JSON.stringify({ error: { code: 'insufficient_quota' }, padding: 'x'.repeat(1024 * 1024) })))
  assert.equal(transport.hasQuotaError(bomb, 'gzip'), false)
  assert.equal(transport.hasQuotaError(Buffer.from('null')), false)
})

for (const mode of ['discarded retry', 'native error', 'converted error', 'models error']) test(`compressed quota detection reaches key policy for ${mode}`, async (t) => {
  const wire = gzipSync(quota)
  const first = { response: response(429, { 'content-type': 'application/json', 'content-encoding': 'gzip' }, wire) }
  const attempts = mode === 'discarded retry' ? [first, { response: response(200, { 'content-type': 'application/json' }, '{}') }] : [first]
  const f = await fixture(t, attempts)
  if (mode === 'models error') await assert.rejects(f.proxy.fetchUpstreamModels(f.platforms[0].id), /HTTP 429/)
  else {
    const result = await f.send(mode === 'converted error' ? { url: '/claude/v1/messages', payload: JSON.stringify({ ...input, max_tokens: 20 }) } : {})
    if (mode === 'native error') assert.deepEqual(result.rawPayload, wire, 'quota inspection must not rewrite compressed native errors')
  }
  assert.equal(f.errors[0][5], true)
  if (mode === 'discarded retry') assert.equal(f.calls.length, 2)
})

test('Gemini local auth uses UNAUTHENTICATED and logs the native protocol', async (t) => {
  const f = await fixture(t, [])
  const result = await f.send({ url: '/gemini/v1beta/models/m:generateContent', headers: { 'content-type': 'application/json' } })
  assert.equal(result.statusCode, 401)
  assert.deepEqual(result.json().error, { code: 401, message: 'Invalid API key', status: 'UNAUTHENTICATED' })
  assert.equal(f.logs[0].format, 'gemini')
  assert.equal(f.calls.length, 0)
})

for (const [url, protocol] of [['/gemini/v1beta/models/m:generateContent', 'gemini'], ['/chat/v1/messages', 'anthropic']]) {
  test(`framework parse failure uses actual ${protocol} envelope and logs once`, async (t) => {
    const f = await fixture(t, [])
    f.app.addHook('preParsing', async (_req, _reply, payload) => {
      const error = new Error('Synthetic parse failure')
      error.statusCode = 413
      throw error
    })
    const result = await f.send({ url })
    assert.equal(result.statusCode, 413)
    const body = result.json()
    if (protocol === 'gemini') assert.deepEqual(body.error, { code: 413, message: 'Synthetic parse failure', status: 'RESOURCE_EXHAUSTED' })
    else assert.deepEqual(body, { type: 'error', error: { type: 'invalid_request_error', message: 'Synthetic parse failure' } })
    assert.equal(f.logs.length, 1)
    assert.equal(f.logs[0].format, protocol)
    assert.equal(f.logs[0].statusCode, 413)
    assert.equal(f.calls.length, 0)
  })
}
