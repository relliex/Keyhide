'use strict'

// Independent HTTP/wire contract tests. Do not import the gateway's IR codecs as an oracle.
// Only loopback sockets and a disposable, encrypted database are used. Tests deliberately
// report unsupported semantics/invalid upstream streams instead of accepting silent loss.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { once } = require('node:events')
const { loadBackend } = require('./load-backend.cjs')

const ROOT = path.resolve(__dirname, '..')
const PROTOCOLS = ['anthropic', 'openai-chat', 'openai-responses', 'gemini']
const PREFIX = { anthropic: 'claude', 'openai-chat': 'chat', 'openai-responses': 'responses', gemini: 'gemini' }
const SYSTEM = ['Keep order.', 'Use tools precisely.']
const TEXT = 'Hello 北京'
const IMAGE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC1sAAAAASUVORK5CYII='
const IMAGE_URL = `data:image/png;base64,${IMAGE}`
const PARAMS = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false }
const FUNCTIONS = ['lookup', 'summarize', 'archive'].map((name) => ({ name, description: `Function ${name}`, parameters: PARAMS }))
const HISTORY = [
  { id: 'call_history_A', name: 'lookup', args: { city: '北京' }, result: '{"weather":"sunny"}' },
  { id: 'call_history_B', name: 'lookup', args: { city: 'Paris' }, result: '{"weather":"rain"}' }
]
const OUTPUT = HISTORY.map((call, i) => ({ ...call, id: `call_output_${i ? 'B' : 'A'}` }))
const immediate = () => new Promise((resolve) => setImmediate(resolve))
const clone = (value) => JSON.parse(JSON.stringify(value))

function endpoint(protocol, model = 'm', stream = false) {
  return protocol === 'gemini' ? `/v1beta/models/${encodeURIComponent(model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`
    : { anthropic: '/v1/messages', 'openai-chat': '/v1/chat/completions', 'openai-responses': '/v1/responses' }[protocol]
}
function setChoice(body, protocol, mode) {
  if (protocol === 'anthropic') body.tool_choice = mode === 'named' ? { type: 'tool', name: 'lookup' } : { type: mode === 'required' ? 'any' : mode }
  else if (protocol === 'openai-chat') body.tool_choice = mode === 'named' ? { type: 'function', function: { name: 'lookup' } } : mode
  else if (protocol === 'openai-responses') body.tool_choice = mode === 'named' ? { type: 'function', name: 'lookup' } : mode
  else body.toolConfig = { functionCallingConfig: { mode: mode === 'auto' ? 'AUTO' : mode === 'none' ? 'NONE' : 'ANY', ...(mode === 'named' ? { allowedFunctionNames: ['lookup'] } : {}) } }
}
function requestBody(protocol, stream = false, history = true) {
  const results = [...HISTORY].reverse() // Same-name parallel calls: IDs, not name/FIFO, bind results.
  let body
  if (protocol === 'anthropic') {
    body = { model: 'm', stream, system: SYSTEM.map((text) => ({ type: 'text', text })), max_tokens: 37, temperature: 0.35, top_p: 0.8,
      tools: FUNCTIONS.map((fn) => ({ name: fn.name, description: fn.description, input_schema: fn.parameters })),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Inspect image.' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: IMAGE } }] }] }
    if (history) body.messages.push(
      { role: 'assistant', content: HISTORY.map((call) => ({ type: 'tool_use', id: call.id, name: call.name, input: call.args })) },
      { role: 'user', content: results.map((call) => ({ type: 'tool_result', tool_use_id: call.id, content: call.result })) })
  } else if (protocol === 'openai-chat') {
    body = { model: 'm', stream, max_completion_tokens: 37, temperature: 0.35, top_p: 0.8,
      tools: FUNCTIONS.map((fn) => ({ type: 'function', function: fn })),
      messages: [...SYSTEM.map((content) => ({ role: 'system', content })), { role: 'user', content: [{ type: 'text', text: 'Inspect image.' }, { type: 'image_url', image_url: { url: IMAGE_URL } }] }] }
    if (history) body.messages.push(
      { role: 'assistant', content: null, tool_calls: HISTORY.map((call) => ({ type: 'function', id: call.id, function: { name: call.name, arguments: JSON.stringify(call.args) } })) },
      ...results.map((call) => ({ role: 'tool', tool_call_id: call.id, content: call.result })))
    if (stream) body.stream_options = { include_usage: true }
  } else if (protocol === 'openai-responses') {
    body = { model: 'm', stream, instructions: SYSTEM.join('\n\n'), max_output_tokens: 37, temperature: 0.35, top_p: 0.8,
      tools: FUNCTIONS.map((fn) => ({ type: 'function', ...fn })),
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Inspect image.' }, { type: 'input_image', image_url: IMAGE_URL }] }] }
    if (history) body.input.push(...HISTORY.map((call) => ({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.args) })),
      ...results.map((call) => ({ type: 'function_call_output', call_id: call.id, output: call.result })))
  } else {
    body = { systemInstruction: { parts: SYSTEM.map((text) => ({ text })) }, generationConfig: { maxOutputTokens: 37, temperature: 0.35, topP: 0.8 },
      tools: [{ functionDeclarations: FUNCTIONS }],
      contents: [{ role: 'user', parts: [{ text: 'Inspect image.' }, { inlineData: { mimeType: 'image/png', data: IMAGE } }] }] }
    if (history) body.contents.push(
      { role: 'model', parts: HISTORY.map((call) => ({ functionCall: { id: call.id, name: call.name, args: call.args } })) },
      { role: 'user', parts: results.map((call) => ({ functionResponse: { id: call.id, name: call.name, response: JSON.parse(call.result) } })) })
  }
  setChoice(body, protocol, 'named')
  return clone(body)
}
function simpleBody(protocol, stream = false) {
  if (protocol === 'anthropic') return { model: 'm', max_tokens: 37, messages: [{ role: 'user', content: 'hi' }], stream }
  if (protocol === 'openai-chat') return { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream }
  if (protocol === 'openai-responses') return { model: 'm', input: 'hi', stream }
  return { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }
}

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}
async function closeServer(server) {
  if (!server) return
  server.closeAllConnections()
  if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
}
function sendHttp(port, url, headers, body, onData) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: url, method: 'POST', headers, agent: false }, (res) => {
      const chunks = []
      let error = null
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), error })
      }
      res.on('data', (chunk) => {
        chunks.push(chunk)
        try { onData?.(chunk) } catch (failure) { error = failure; req.destroy(failure) }
      })
      res.on('error', (failure) => { error = failure; finish() })
      res.on('aborted', () => { error ||= new Error('Response aborted'); finish() })
      res.on('end', finish)
    })
    const timer = setTimeout(() => req.destroy(new Error('Loopback request exceeded 8s')), 8000)
    req.on('error', (error) => { clearTimeout(timer); reject(error) })
    req.end(body)
  })
}
let f, dispose = async () => {}
after(async () => { await dispose() })
before(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyhide-protocol-matrix-'))
  const oldDataDir = process.env.KEYHIDE_USER_DATA_DIR
  const servers = []
  const cases = new Map()
  const platforms = new Map()
  let db, proxy, counter = 0
  // Register disposal before loading anything: setup exceptions also restore the real env.
  dispose = async () => {
    try {
      try { if (proxy) await proxy.stopProxy() } finally {
        try { if (db) db.flushData() } finally {
          const cleanup = await Promise.allSettled(servers.map(closeServer))
          const failed = cleanup.find((entry) => entry.status === 'rejected')
          if (failed) throw failed.reason
        }
      }
    } finally {
      if (oldDataDir === undefined) delete process.env.KEYHIDE_USER_DATA_DIR
      else process.env.KEYHIDE_USER_DATA_DIR = oldDataDir
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
  process.env.KEYHIDE_USER_DATA_DIR = home
  const load = loadBackend({ os: { ...os, homedir: () => home }, electron: { ipcMain: { handle() {} }, dialog: {}, clipboard: { writeText() {} } } })
  db = load(path.join(ROOT, 'database.ts'))
  proxy = load(path.join(ROOT, 'proxy-server.ts'))
  const upstream = http.createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const scenario = cases.get(req.headers['x-matrix-case'])
      if (!scenario) { res.writeHead(500); res.end('Unknown local test case'); return }
      const call = { url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks) }
      scenario.calls.push(call)
      await scenario.handler(call, res)
    } catch (error) {
      if (!res.destroyed) {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(`Local fixture failure: ${error.stack}`)
      }
    }
  })
  servers.push(upstream)
  const upstreamPort = await listen(upstream)
  const reservation = http.createServer()
  servers.push(reservation)
  const port = await listen(reservation)
  await closeServer(reservation)
  db.saveProxyConfig({ port, host: '127.0.0.1', timeout: 5000, maxLogs: 2000 })
  db.saveSettings({ keyErrorPolicy: 'ignore', enableModelAliases: true })
  for (const protocol of PROTOCOLS) {
    const platform = db.savePlatform({ ...db.createNewPlatform(), name: `Matrix ${protocol}`, baseUrl: `http://127.0.0.1:${upstreamPort}/${protocol}`,
      upstreamProtocol: protocol, type: protocol === 'anthropic' ? 'anthropic' : protocol === 'gemini' ? 'custom' : 'openai', models: ['m'],
      keys: [db.createNewKey(`upstream-${protocol}`, 'Isolated mock credential')] })
    db.saveModelAliases({ platformId: platform.id, model: 'm', aliases: [`public-${protocol}`], showOriginal: true })
    platforms.set(protocol, platform)
  }
  const started = await proxy.startProxy()
  assert.equal(started.success, true, JSON.stringify(started))
  f = {
    db,
    async send(downstream, upstreamProtocol, body, handler, options = {}) {
      const id = String(++counter)
      const scenario = { handler, calls: [] }
      cases.set(id, scenario)
      const key = db.getData().proxy.maskedApiKey
      const headers = { 'content-type': 'application/json', 'x-matrix-case': id,
        ...(downstream === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
          : downstream === 'gemini' ? { 'x-goog-api-key': key } : { authorization: `Bearer ${key}` }) }
      const url = options.url || `/${platforms.get(upstreamProtocol).id}/${PREFIX[downstream]}${endpoint(downstream, options.model || 'm', options.stream || body.stream === true)}`
      try {
        const result = await sendHttp(port, url, headers, Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)), options.onData)
        await immediate() // Allow the gateway's completion/finally log write to settle, no time polling.
        return { ...result, calls: scenario.calls, log: db.getData().logs[0] }
      } finally { cases.delete(id) }
    }
  }
})

function json(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}
function responseItems() {
  return [{ id: 'msg_output', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: TEXT, annotations: [] }] },
    ...OUTPUT.map((call) => ({ id: `fc_${call.id}`, type: 'function_call', status: 'completed', call_id: call.id, name: call.name, arguments: JSON.stringify(call.args) }))]
}
function fullResponse(protocol) {
  if (protocol === 'anthropic') return { id: 'msg_upstream', type: 'message', role: 'assistant', model: 'm', stop_reason: 'tool_use', stop_sequence: null,
    content: [{ type: 'text', text: TEXT }, ...OUTPUT.map((call) => ({ type: 'tool_use', id: call.id, name: call.name, input: call.args }))],
    usage: { input_tokens: 7, cache_read_input_tokens: 3, output_tokens: 5 } }
  if (protocol === 'openai-chat') return { id: 'chatcmpl_upstream', object: 'chat.completion', created: 1730000000, model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: TEXT, tool_calls: OUTPUT.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } })) }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens: 5, total_tokens: 15 } }
  if (protocol === 'openai-responses') return { id: 'resp_upstream', object: 'response', created_at: 1730000000, status: 'completed', model: 'm', error: null,
    output: responseItems(), usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 3 }, output_tokens: 5, total_tokens: 15 } }
  return { responseId: 'gemini_upstream', modelVersion: 'm', candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ text: TEXT },
    ...OUTPUT.map((call) => ({ functionCall: { id: call.id, name: call.name, args: call.args } }))] } }],
    usageMetadata: { promptTokenCount: 10, cachedContentTokenCount: 3, candidatesTokenCount: 5, totalTokenCount: 15 } }
}

// Wire-specific readers/validators are written here, not delegated to decodeRequest/decodeResponse.
function inspectRequest(protocol, value) {
  let systems, images, definitions, calls, results, choice, limits
  if (protocol === 'anthropic') {
    assert(Array.isArray(value.messages) && value.messages.length > 0)
    assert.equal(value.messages[0].role, 'user', 'Anthropic messages must start with user')
    let prevRole = null
    let pendingToolUse = new Set()
    for (const message of value.messages) {
      assert(['user', 'assistant'].includes(message.role))
      assert.notEqual(message.role, prevRole, `Anthropic forbids consecutive ${message.role} messages`)
      prevRole = message.role
      assert(Array.isArray(message.content))
      let seenNonResult = false
      for (const part of message.content) {
        if (part.type === 'tool_use') {
          assert.match(part.id, /^[a-zA-Z0-9_-]{1,64}$/)
          pendingToolUse.add(part.id)
        } else if (part.type === 'tool_result') {
          assert.equal(message.role, 'user')
          assert.equal(seenNonResult, false, 'Anthropic tool_result blocks must precede user text/image blocks')
          assert.match(part.tool_use_id, /^[a-zA-Z0-9_-]{1,64}$/)
          assert(pendingToolUse.delete(part.tool_use_id), 'Anthropic tool_result must answer immediately preceding assistant tool_use')
        } else {
          if (part.type === 'text') assert(part.text.length > 0, 'Anthropic forbids empty text blocks')
          seenNonResult = true
        }
      }
      if (message.role === 'user') assert.equal(pendingToolUse.size, 0, 'All parallel tool_use IDs must be answered in the single immediately following user message')
    }
    systems = typeof value.system === 'string' ? [value.system] : value.system.map((part) => { assert.equal(part.type, 'text'); return part.text })
    const blocks = value.messages.flatMap((message) => message.content)
    images = blocks.filter((part) => part.type === 'image').map((part) => { assert.equal(part.source.type, 'base64'); return [part.source.media_type, part.source.data] })
    calls = blocks.filter((part) => part.type === 'tool_use').map((part) => ({ id: part.id, name: part.name, args: part.input }))
    results = blocks.filter((part) => part.type === 'tool_result').map((part) => ({ id: part.tool_use_id, text: part.content }))
    definitions = value.tools.map((tool) => { assert.equal(tool.input_schema.type, 'object'); return { name: tool.name, description: tool.description, parameters: tool.input_schema } })
    choice = value.tool_choice
    limits = [value.max_tokens, value.temperature, value.top_p]
  } else if (protocol === 'openai-chat') {
    assert(Array.isArray(value.messages))
    systems = value.messages.filter((message) => ['system', 'developer'].includes(message.role)).map((message) => message.content)
    images = value.messages.flatMap((message) => Array.isArray(message.content) ? message.content : []).filter((part) => part.type === 'image_url').map((part) => part.image_url.url)
    calls = value.messages.flatMap((message) => message.tool_calls || []).map((call) => { assert.equal(call.type, 'function'); return { id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments) } })
    results = value.messages.filter((message) => message.role === 'tool').map((message) => ({ id: message.tool_call_id, text: message.content }))
    definitions = value.tools.map((tool) => { assert.equal(tool.type, 'function'); return tool.function })
    choice = value.tool_choice
    limits = [value.max_completion_tokens ?? value.max_tokens, value.temperature, value.top_p]
  } else if (protocol === 'openai-responses') {
    assert(Array.isArray(value.input))
    systems = [value.instructions]
    images = value.input.flatMap((item) => Array.isArray(item.content) ? item.content : []).filter((part) => part.type === 'input_image').map((part) => part.image_url)
    calls = value.input.filter((item) => item.type === 'function_call').map((item) => ({ id: item.call_id, name: item.name, args: JSON.parse(item.arguments) }))
    results = value.input.filter((item) => item.type === 'function_call_output').map((item) => ({ id: item.call_id, text: item.output }))
    definitions = value.tools.map((tool) => { assert.equal(tool.type, 'function'); const { type, strict, ...fn } = tool; assert(strict === undefined || strict === false); return fn })
    choice = value.tool_choice
    limits = [value.max_output_tokens, value.temperature, value.top_p]
  } else {
    assert.equal(Object.hasOwn(value, 'messages'), false)
    assert.equal(Object.hasOwn(value, 'model'), false)
    assert(Array.isArray(value.contents))
    systems = value.systemInstruction.parts.map((part) => part.text)
    const parts = value.contents.flatMap((content) => { assert(['user', 'model'].includes(content.role)); assert(Array.isArray(content.parts)); return content.parts })
    images = parts.filter((part) => part.inlineData).map((part) => [part.inlineData.mimeType, part.inlineData.data])
    calls = parts.filter((part) => part.functionCall).map((part) => ({ id: part.functionCall.id, name: part.functionCall.name, args: part.functionCall.args }))
    results = parts.filter((part) => part.functionResponse).map((part) => {
      const result = part.functionResponse
      assert.equal(typeof result.name, 'string')
      assert(result.response && typeof result.response === 'object' && !Array.isArray(result.response), 'Gemini functionResponse.response must be an object')
      // A string tool result may be wrapped as {result: text}; the nested JSON content is not lost.
      return { id: result.id, name: result.name, text: typeof result.response.result === 'string' ? result.response.result : JSON.stringify(result.response) }
    })
    definitions = value.tools.flatMap((tool) => tool.functionDeclarations).map((fn) => ({ name: fn.name, description: fn.description, parameters: fn.parametersJsonSchema ?? fn.parameters }))
    choice = value.toolConfig.functionCallingConfig
    limits = [value.generationConfig.maxOutputTokens, value.generationConfig.temperature, value.generationConfig.topP]
  }
  return { systems, images, definitions, calls, results, choice, limits }
}
function verifyChoice(protocol, choice, mode) {
  const body = {}
  setChoice(body, protocol, mode)
  const expected = protocol === 'gemini' ? body.toolConfig.functionCallingConfig : body.tool_choice
  assert.deepEqual(choice, expected, 'tool choice semantics')
}
function verifyWire(call, downstream, upstream, mode = 'named', history = true, stream = false) {
  const url = new URL(call.url, 'http://127.0.0.1')
  assert.equal(call.method, 'POST')
  const target = endpoint(upstream, 'm', stream || downstream !== upstream)
  assert.equal(call.url, `/${upstream}${target}`, 'upstream endpoint/action')
  assert.equal(url.hostname, '127.0.0.1')
  if (upstream === 'anthropic') {
    assert.equal(call.headers['x-api-key'], `upstream-${upstream}`)
    assert.equal(call.headers['anthropic-version'], '2023-06-01')
  } else if (upstream === 'gemini') assert.equal(call.headers['x-goog-api-key'], `upstream-${upstream}`)
  else assert.equal(call.headers.authorization, `Bearer upstream-${upstream}`)
  const body = JSON.parse(call.body)
  if (upstream !== 'gemini') {
    assert.equal(body.model, 'm')
    assert.equal(body.stream, stream || downstream !== upstream)
    if (upstream === 'openai-chat' && body.stream) assert.equal(body.stream_options.include_usage, true)
  }
  const wire = inspectRequest(upstream, body)
  assert.deepEqual(wire.systems.join('\n\n'), SYSTEM.join('\n\n'), 'system instructions')
  assert.deepEqual(wire.images, upstream === 'anthropic' || upstream === 'gemini' ? [['image/png', IMAGE]] : [IMAGE_URL], 'image MIME and exact base64')
  assert.deepEqual(wire.definitions, FUNCTIONS, 'function names/descriptions/JSON Schema')
  assert.deepEqual(wire.limits, [37, 0.35, 0.8], 'output limit/temperature/top-p')
  verifyChoice(upstream, wire.choice, mode)
  if (history) checkedAll([
    ['call IDs and arguments', () => assert.deepEqual(wire.calls, HISTORY.map(({ id, name, args }) => ({ id, name, args })), 'parallel history calls: explicit IDs and arguments')],
    ['result ID binding', () => {
      assert.deepEqual(wire.results.map(({ id, text }) => ({ id, text })), [...HISTORY].reverse().map((call) => ({ id: call.id, text: call.result })), 'reordered matching tool results')
      const byId = new Map(wire.calls.map((call) => [call.id, call]))
      for (const result of wire.results) assert(byId.has(result.id), 'tool result must refer to an existing call')
    }],
    ['Chat tool result ordering', () => {
      if (upstream !== 'openai-chat') return
      const pending = new Set()
      for (const message of body.messages) {
        if (message.role === 'tool') { assert(pending.delete(message.tool_call_id), 'tool result must match immediately preceding assistant call group') }
        else {
          assert.equal(pending.size, 0, 'all outstanding tool results must precede the next non-tool message')
          for (const call of message.tool_calls || []) pending.add(call.id)
        }
      }
      assert.equal(pending.size, 0)
    }],
    ['Gemini function names', () => { if (upstream === 'gemini') assert.deepEqual(wire.results.map((result) => result.name), ['lookup', 'lookup']) }]
  ])
}

function usageOf(protocol, body) {
  if (protocol === 'anthropic') return [body.usage.input_tokens + (body.usage.cache_read_input_tokens || 0), body.usage.output_tokens, body.usage.cache_read_input_tokens || 0]
  if (protocol === 'openai-chat') return [body.usage.prompt_tokens, body.usage.completion_tokens, body.usage.prompt_tokens_details?.cached_tokens || 0]
  if (protocol === 'openai-responses') return [body.usage.input_tokens, body.usage.output_tokens, body.usage.input_tokens_details?.cached_tokens || 0]
  return [body.usageMetadata.promptTokenCount, body.usageMetadata.candidatesTokenCount, body.usageMetadata.cachedContentTokenCount || 0]
}
function responseContent(protocol, body) {
  if (protocol === 'anthropic') {
    assert.equal(body.type, 'message'); assert.equal(body.role, 'assistant'); assert.equal(body.stop_reason, 'tool_use')
    return { text: body.content.filter((part) => part.type === 'text').map((part) => part.text).join(''),
      calls: body.content.filter((part) => part.type === 'tool_use').map((call) => ({ id: call.id, name: call.name, args: call.input })) }
  }
  if (protocol === 'openai-chat') {
    assert.equal(body.object, 'chat.completion'); assert.equal(body.choices.length, 1); assert.equal(body.choices[0].index, 0); assert.equal(body.choices[0].finish_reason, 'tool_calls')
    const message = body.choices[0].message
    assert.equal(message.role, 'assistant')
    return { text: message.content, calls: message.tool_calls.map((call) => { assert.equal(call.type, 'function'); return { id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments) } }) }
  }
  if (protocol === 'openai-responses') {
    assert.equal(body.object, 'response'); assert.equal(body.status, 'completed')
    assert.equal(new Set(body.output.map((item) => item.id)).size, body.output.length, 'unique response item IDs')
    body.output.forEach((item) => { assert.equal(item.status, 'completed'); assert.equal(typeof item.id, 'string') })
    return { text: body.output.flatMap((item) => item.content || []).filter((part) => part.type === 'output_text').map((part) => part.text).join(''),
      calls: body.output.filter((item) => item.type === 'function_call').map((call) => ({ id: call.call_id, name: call.name, args: JSON.parse(call.arguments) })) }
  }
  assert.equal(body.candidates.length, 1); assert.equal(body.candidates[0].index, 0); assert.equal(body.candidates[0].finishReason, 'STOP'); assert.equal(body.candidates[0].content.role, 'model')
  const parts = body.candidates[0].content.parts
  return { text: parts.map((part) => part.text || '').join(''), calls: parts.filter((part) => part.functionCall).map((part) => ({ id: part.functionCall.id, name: part.functionCall.name, args: part.functionCall.args })) }
}
function verifyResponse(protocol, body) {
  const content = responseContent(protocol, body)
  checkedAll([
    ['visible text', () => assert.equal(content.text, TEXT, 'visible response text')],
    ['parallel tools', () => assert.deepEqual(content.calls, OUTPUT.map(({ id, name, args }) => ({ id, name, args })), 'response parallel call IDs/names/arguments')],
    ['usage', () => assert.deepEqual(usageOf(protocol, body), [10, 5, 3], 'cumulative usage including cached input')]
  ])
}
function checkedAll(checks) {
  const failures = []
  for (const [label, check] of checks) {
    try { check() } catch (error) { failures.push(`${label}: ${error.message}`) }
  }
  assert.equal(failures.length, 0, failures.join('\n'))
}

for (const downstream of PROTOCOLS) for (const upstream of PROTOCOLS) {
  test(`request + non-stream response | ${downstream} -> ${upstream}`, async () => {
    const result = await f.send(downstream, upstream, requestBody(downstream), (_call, res) => json(res, fullResponse(upstream)))
    assert.equal(result.status, 200, result.body.toString())
    assert.match(result.headers['content-type'], /application\/json/)
    assert.equal(result.calls.length, 1)
    checkedAll([
      ['upstream wire', () => verifyWire(result.calls[0], downstream, upstream)],
      ['downstream response', () => verifyResponse(downstream, JSON.parse(result.body))],
      ['quota/log', () => { assert.equal(result.log.statusCode, 200); assert.equal(result.log.promptTokens, 10); assert.equal(result.log.completionTokens, 5) }]
    ])
  })
  for (const mode of ['auto', 'none', 'required']) {
    test(`tool choice ${mode} | ${downstream} -> ${upstream}`, async () => {
      const body = requestBody(downstream, false, false)
      setChoice(body, downstream, mode)
      const result = await f.send(downstream, upstream, body, (_call, res) => json(res, fullResponse(upstream)))
      assert.equal(result.status, 200, result.body.toString())
      assert.equal(result.calls.length, 1)
      verifyWire(result.calls[0], downstream, upstream, mode, false)
    })
  }
}

// An independent SSE parser used on actual HTTP bytes (also in early-delivery gates).
function frames(buffer) {
  return buffer.toString('utf8').replace(/\r\n/g, '\n').split('\n\n').filter(Boolean).flatMap((frame) => {
    const lines = frame.split('\n')
    const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n')
    if (!data) return []
    return [{ event: lines.find((line) => line.startsWith('event:'))?.slice(6).trim() || '', data, body: data === '[DONE]' ? null : JSON.parse(data) }]
  })
}
function sse(data, event = '') {
  return `${event ? `event: ${event}\r\n` : ''}data: ${JSON.stringify(data)}\r\n\r\n`
}
function streamStages(protocol) {
  const body = fullResponse(protocol)
  if (protocol === 'anthropic') {
    const event = (type, fields = {}) => sse({ type, ...fields }, type)
    const start = event('message_start', { message: { ...body, content: [], stop_reason: null, usage: { input_tokens: 7, cache_read_input_tokens: 3, output_tokens: 0 } } })
    const toolStart = (i) => event('content_block_start', { index: i + 1, content_block: { type: 'tool_use', id: OUTPUT[i].id, name: 'lookup', input: {} } })
    const args = (i, text) => event('content_block_delta', { index: i + 1, delta: { type: 'input_json_delta', partial_json: text } })
    return [start + event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) + event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hello ' } }),
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '北京' } }) + event('content_block_stop', { index: 0 }) + toolStart(0) + args(0, '{"city":'),
      args(0, '"北京"}') + event('content_block_stop', { index: 1 }) + toolStart(1) + args(1, '{"city":') + args(1, '"Paris"}') + event('content_block_stop', { index: 2 }) +
        event('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } }) + event('message_stop')]
  }
  if (protocol === 'openai-chat') {
    const chunk = (delta, finish_reason = null, usage) => sse({ id: body.id, object: 'chat.completion.chunk', created: body.created, model: 'm', choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })
    return [chunk({ role: 'assistant', content: 'Hello ' }),
      chunk({ content: '北京' }) + chunk({ tool_calls: OUTPUT.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name, arguments: '{"city":' } })) }),
      chunk({ tool_calls: [...OUTPUT].reverse().map((call) => ({ index: OUTPUT.indexOf(call), function: { arguments: JSON.stringify(call.args.city) + '}' } })) }) +
        chunk({}, 'tool_calls') + sse({ id: body.id, object: 'chat.completion.chunk', created: body.created, model: 'm', choices: [], usage: body.usage }) + 'data: [DONE]\r\n\r\n']
  }
  if (protocol === 'openai-responses') {
    let sequence = 0
    const event = (type, fields) => sse({ type, sequence_number: sequence++, ...fields }, type)
    const items = body.output
    const progressing = { ...body, status: 'in_progress', output: [], usage: null }
    const toolStart = (i) => event('response.output_item.added', { output_index: i + 1, item: { ...items[i + 1], arguments: '', status: 'in_progress' } })
    const args = (i, delta) => event('response.function_call_arguments.delta', { item_id: items[i + 1].id, output_index: i + 1, delta })
    const toolDone = (i) => event('response.function_call_arguments.done', { item_id: items[i + 1].id, output_index: i + 1, arguments: items[i + 1].arguments }) + event('response.output_item.done', { output_index: i + 1, item: items[i + 1] })
    // Deliberately complete index 2 before 0/1. Final response.output remains output-index order.
    return [event('response.created', { response: progressing }) + event('response.in_progress', { response: progressing }) +
      event('response.output_item.added', { output_index: 0, item: { ...items[0], status: 'in_progress', content: [] } }) +
      event('response.content_part.added', { item_id: items[0].id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }) +
      event('response.output_text.delta', { item_id: items[0].id, output_index: 0, content_index: 0, delta: 'Hello ' }),
    event('response.output_text.delta', { item_id: items[0].id, output_index: 0, content_index: 0, delta: '北京' }) + toolStart(0) + toolStart(1) + args(0, '{"city":') + args(1, '{"city":'),
    args(1, '"Paris"}') + toolDone(1) + event('response.output_text.done', { item_id: items[0].id, output_index: 0, content_index: 0, text: TEXT }) +
      event('response.content_part.done', { item_id: items[0].id, output_index: 0, content_index: 0, part: items[0].content[0] }) + event('response.output_item.done', { output_index: 0, item: items[0] }) +
      args(0, '"北京"}') + toolDone(0) + event('response.completed', { response: body })]
  }
  const chunk = (parts, final = false) => sse({ responseId: body.responseId, modelVersion: 'm', candidates: [{ index: 0, content: { role: 'model', parts }, ...(final ? { finishReason: 'STOP' } : {}) }], ...(final ? { usageMetadata: body.usageMetadata } : {}) })
  return [chunk([{ text: 'Hello ' }]), chunk([{ text: '北京' }]), chunk([{ functionCall: { id: OUTPUT[0].id, name: 'lookup', args: OUTPUT[0].args } }]) +
    chunk([{ functionCall: { id: OUTPUT[1].id, name: 'lookup', args: OUTPUT[1].args } }]) + chunk([], true)]
}
async function fragmentedWrite(res, text) {
  const buffer = Buffer.from(text)
  // Deliberately split one multi-byte codepoint and one SSE field across writes.
  const unicode = buffer.indexOf(Buffer.from('北'))
  const split = unicode >= 0 ? unicode + 1 : Math.min(7, buffer.length)
  res.write(buffer.subarray(0, split))
  await immediate()
  res.write(buffer.subarray(split))
}
function gate() {
  let resolve, released = false
  const promise = new Promise((done) => { resolve = done })
  return { promise, release() { released = true; resolve() }, async wait() {
    let timer
    try { await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Gateway buffered incremental data until EOF')), 1500) })]) }
    finally { clearTimeout(timer) }
  }, get released() { return released } }
}
function earlyObserver(protocol, textGate, toolGate) {
  const chunks = []
  return (chunk) => {
    chunks.push(chunk)
    const data = Buffer.concat(chunks).toString().replace(/\r\n/g, '\n')
    // Parse only complete events: a TCP chunk may end mid-JSON or mid-UTF8.
    const boundary = data.lastIndexOf('\n\n')
    if (boundary < 0) return
    for (const { body } of frames(Buffer.from(data.slice(0, boundary + 2)))) {
      if (!body) continue
      const text = protocol === 'anthropic' ? body.delta?.text : protocol === 'openai-chat' ? body.choices?.[0]?.delta?.content
        : protocol === 'openai-responses' ? body.type === 'response.output_text.delta' && body.delta : body.candidates?.[0]?.content?.parts?.find((part) => part.text)?.text
      const args = protocol === 'anthropic' ? body.delta?.partial_json : protocol === 'openai-chat' ? body.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments
        : protocol === 'openai-responses' ? body.type === 'response.function_call_arguments.delta' && body.delta : null
      if (text) textGate.release()
      if (args) toolGate.release()
    }
  }
}
function assertSequence(events) {
  const values = events.map((event) => event.body.sequence_number)
  assert(values.every(Number.isInteger), 'Responses SSE events must carry integer sequence_number')
  values.forEach((value, i) => { assert(value >= 0); if (i) assert(value > values[i - 1], 'strictly increasing Responses sequence_number') })
}
function readStream(protocol, events, incremental = true) {
  const tools = new Map()
  let text = '', usage, finishCount = 0, textDeltas = 0
  const addText = (value) => { if (value) { text += value; textDeltas++ } }
  const begin = (index, id, name) => { assert(!tools.has(index), `duplicate tool index ${index}`); tools.set(index, { id, name, args: '', deltas: 0 }) }
  const append = (index, value) => { assert(tools.has(index), `args before tool start ${index}`); const tool = tools.get(index); tool.args += value; if (value) tool.deltas++ }
  if (protocol === 'anthropic') {
    const open = new Map()
    let started = false
    for (const { event, body } of events) {
      assert.equal(event, body.type)
      if (body.type === 'message_start') { assert(!started); started = true; assert.equal(body.message.role, 'assistant'); usage = body.message.usage }
      if (body.type === 'content_block_start') {
        assert(started); assert(!open.has(body.index)); open.set(body.index, body.content_block.type)
        if (body.content_block.type === 'tool_use') begin(body.index, body.content_block.id, body.content_block.name)
      }
      if (body.type === 'content_block_delta') {
        assert(open.has(body.index), 'Anthropic delta outside an open block')
        if (body.delta.type === 'text_delta') { assert.equal(open.get(body.index), 'text'); addText(body.delta.text) }
        else { assert.equal(body.delta.type, 'input_json_delta'); assert.equal(open.get(body.index), 'tool_use'); append(body.index, body.delta.partial_json) }
      }
      if (body.type === 'content_block_stop') { assert(open.has(body.index), 'unbalanced Anthropic stop'); open.delete(body.index) }
      if (body.type === 'message_delta') { assert.equal(open.size, 0); assert.equal(body.delta.stop_reason, 'tool_use'); usage = { ...usage, ...body.usage } }
      if (body.type === 'message_stop') { assert.equal(open.size, 0); finishCount++ }
    }
    assert.equal(open.size, 0, 'unclosed Anthropic blocks')
    usage = usageOf(protocol, { usage })
  } else if (protocol === 'openai-chat') {
    let id, model, finished = false, done = false
    for (const frame of events) {
      if (frame.data === '[DONE]') { assert(finished); assert(!done); done = true; continue }
      const body = frame.body
      assert.equal(body.object, 'chat.completion.chunk')
      id ||= body.id; model ||= body.model
      assert.equal(body.id, id); assert.equal(body.model, model)
      assert(!done)
      if (body.usage) usage = usageOf(protocol, body)
      for (const choice of body.choices) {
        assert.equal(choice.index, 0)
        const delta = choice.delta
        if (delta.content) { assert(!finished); addText(delta.content) }
        for (const call of delta.tool_calls || []) {
          assert(!finished)
          if (call.id) { assert.equal(call.type, 'function'); begin(call.index, call.id, call.function.name) }
          append(call.index, call.function.arguments || '')
        }
        if (choice.finish_reason) { assert(!finished); assert.equal(choice.finish_reason, 'tool_calls'); finished = true; finishCount++ }
      }
    }
    assert(done, 'missing Chat [DONE]')
  } else if (protocol === 'openai-responses') {
    const items = new Map(), done = new Map(), parts = new Map()
    let responseId
    for (const { event, body } of events) {
      assert.equal(event, body.type)
      if (['response.created', 'response.in_progress'].includes(body.type)) { responseId ||= body.response.id; assert.equal(body.response.id, responseId); assert.equal(body.response.status, 'in_progress') }
      if (body.type === 'response.output_item.added') {
        assert(!items.has(body.output_index)); assert.equal(body.item.status, 'in_progress'); items.set(body.output_index, body.item)
        if (body.item.type === 'function_call') begin(body.output_index, body.item.call_id, body.item.name)
      }
      if (body.item_id) { assert(items.has(body.output_index)); assert.equal(body.item_id, items.get(body.output_index).id, 'stable Responses item_id/output_index') }
      if (body.type === 'response.content_part.added') { assert.equal(body.content_index, 0); assert.equal(body.part.type, 'output_text'); parts.set(body.output_index, true) }
      if (body.type === 'response.output_text.delta') { assert(parts.get(body.output_index)); assert.equal(body.content_index, 0); addText(body.delta) }
      if (body.type === 'response.function_call_arguments.delta') append(body.output_index, body.delta)
      if (body.type === 'response.function_call_arguments.done') assert.equal(body.arguments, tools.get(body.output_index).args)
      if (body.type === 'response.content_part.done') { assert.equal(body.content_index, 0); assert(parts.get(body.output_index)); parts.delete(body.output_index) }
      if (body.type === 'response.output_item.done') {
        assert(!done.has(body.output_index)); assert.equal(body.item.id, items.get(body.output_index).id); assert.equal(body.item.status, 'completed'); done.set(body.output_index, body.item)
      }
      if (body.type === 'response.completed') {
        assert.equal(body.response.id, responseId); assert.equal(body.response.status, 'completed'); assert.equal(parts.size, 0); assert.equal(done.size, items.size)
        assert.deepEqual(body.response.output, [...done].sort(([a], [b]) => a - b).map(([, item]) => item), 'final response.output must equal done items in output_index order, not completion order')
        usage = usageOf(protocol, body.response); finishCount++
      }
    }
  } else {
    for (const { body } of events) {
      const candidate = body.candidates[0]
      assert.equal(candidate.index, 0); assert.equal(candidate.content.role, 'model')
      for (const part of candidate.content.parts) {
        if (part.text) addText(part.text)
        if (part.functionCall) { const call = part.functionCall; begin(tools.size, call.id, call.name); append(tools.size - 1, JSON.stringify(call.args)) }
      }
      if (candidate.finishReason) { assert.equal(candidate.finishReason, 'STOP'); usage = usageOf(protocol, body); finishCount++ }
    }
  }
  assert.equal(finishCount, 1, 'one successful terminal event')
  assert.equal(text, TEXT, 'incremental visible text')
  if (incremental) assert(textDeltas >= 2, 'text must not be buffered into a single final chunk')
  assert.deepEqual(usage, [10, 5, 3], 'stream final usage')
  const calls = [...tools].sort(([a], [b]) => a - b).map(([, call]) => ({ id: call.id, name: call.name, args: JSON.parse(call.args) }))
  assert.deepEqual(calls, OUTPUT.map(({ id, name, args }) => ({ id, name, args })), 'stream parallel IDs, names, independently accumulated JSON arguments')
  return tools
}

for (const downstream of PROTOCOLS) for (const upstream of PROTOCOLS) {
  test(`incremental streaming wire/lifecycle/usage | ${downstream} -> ${upstream}`, async () => {
    const stages = streamStages(upstream)
    const textGate = gate(), toolGate = gate()
    const partialTools = downstream !== 'gemini' && upstream !== 'gemini' && (upstream !== 'openai-chat' || downstream === upstream)
    const result = await f.send(downstream, upstream, requestBody(downstream, true), async (_call, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      await fragmentedWrite(res, ': loopback fixture\r\n\r\n' + stages[0])
      await textGate.wait()
      await fragmentedWrite(res, stages[1])
      if (partialTools) await toolGate.wait()
      await fragmentedWrite(res, stages[2])
      res.end()
    }, { stream: true, onData: earlyObserver(downstream, textGate, toolGate) })
    assert.equal(result.status, 200, result.body.toString())
    assert.match(result.headers['content-type'], /text\/event-stream/)
    assert.equal(result.error, null)
    const parsed = frames(result.body)
    checkedAll([
      ['early text', () => assert(textGate.released)],
      ['early tool arguments', () => { if (partialTools) assert(toolGate.released) }],
      ['upstream wire', () => verifyWire(result.calls[0], downstream, upstream, 'named', true, true)],
      ['downstream lifecycle', () => { const tools = readStream(downstream, parsed); if (partialTools) for (const tool of tools.values()) assert(tool.deltas >= 2, 'incremental arguments per tool') }],
      ['Responses sequence', () => { if (downstream === 'openai-responses') assertSequence(parsed) }],
      ['same-protocol exact stream', () => { if (downstream === upstream) assert.deepEqual(result.body, Buffer.from(': loopback fixture\r\n\r\n' + stages.join(''))) }]
    ])
  })
}

// Cross-protocol gateways force streaming upstream even for non-stream callers. Exercise
// aggregation separately from JSON decoding, and JSON-to-SSE synthesis without pretending
// a buffered upstream can provide real-time tool argument deltas.
for (const downstream of PROTOCOLS) for (const upstream of PROTOCOLS.filter((protocol) => protocol !== downstream)) {
  test(`SSE-to-JSON aggregation | ${downstream} -> ${upstream}`, async () => {
    const result = await f.send(downstream, upstream, requestBody(downstream), async (_call, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const stage of streamStages(upstream)) await fragmentedWrite(res, stage)
      res.end()
    })
    assert.equal(result.status, 200, result.body.toString())
    assert.match(result.headers['content-type'], /application\/json/)
    checkedAll([
      ['wire', () => verifyWire(result.calls[0], downstream, upstream)],
      ['aggregated response', () => verifyResponse(downstream, JSON.parse(result.body))]
    ])
  })
  test(`JSON-to-SSE synthesis | ${downstream} -> ${upstream}`, async () => {
    const result = await f.send(downstream, upstream, requestBody(downstream, true), (_call, res) => json(res, fullResponse(upstream)), { stream: true })
    assert.equal(result.status, 200)
    assert.match(result.headers['content-type'], /text\/event-stream/)
    const parsed = frames(result.body)
    checkedAll([
      ['wire', () => verifyWire(result.calls[0], downstream, upstream, 'named', true, true)],
      ['synthetic SSE lifecycle', () => readStream(downstream, parsed, false)],
      ['Responses sequence', () => { if (downstream === 'openai-responses') assertSequence(parsed) }]
    ])
  })
}

for (const protocol of PROTOCOLS) {
  for (const retarget of [false, true]) {
    test(`same-protocol opaque bytes${retarget ? ' with model retarget' : ''} | ${protocol}`, async () => {
      const body = requestBody(protocol)
      body.vendor_extension = { untouched: '\\u5317', significant_number: 1.5 }
      DEGRADED_CONTROLS[protocol][0][1](body) // Meaningful native-only options must survive same-protocol forwarding too.
      const publicModel = `public-${protocol}`
      if (protocol !== 'gemini') body.model = retarget ? publicModel : 'm'
      // Noncanonical JSON whitespace, escape spelling, exponent, newline: not just deepEqual(JSON).
      const raw = Buffer.from(JSON.stringify(body, null, 2).replace('1.5', '1.50e0').replace('北京', '\\u5317\\u4eac') + '\n')
      const responseBytes = Buffer.from(' { "opaque_vendor_response" : [1.50e0, "\\u5317"] }\n')
      const result = await f.send(protocol, protocol, raw, (_call, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(responseBytes) }, { model: retarget ? publicModel : 'm' })
      assert.equal(result.status, 200, result.body.toString())
      assert.equal(result.calls.length, 1)
      const expected = retarget && protocol !== 'gemini' ? Buffer.from(raw.toString().replace(`"model": "${publicModel}"`, '"model": "m"')) : raw
      checkedAll([
        ['request bytes except model token', () => assert(result.calls[0].body.equals(expected), 'same protocol must preserve every byte outside retargeted model value (whitespace/escapes/number lexemes)')],
        ['response bytes', () => assert.deepEqual(result.body, responseBytes)],
        ['retargeted URL', () => assert.equal(result.calls[0].url, `/${protocol}${endpoint(protocol)}`)]
      ])
    })
  }
}

function errorText(result) {
  try { const body = JSON.parse(result.body); return body.error?.message || body.message || result.body.toString() } catch { return result.body.toString() }
}
async function expectField400(downstream, upstream, mutate, field) {
  const body = simpleBody(downstream)
  mutate(body)
  const result = await f.send(downstream, upstream, body, (_call, res) => json(res, fullResponse(upstream)))
  assert.equal(result.status, 400, `Must reject unsupported/invalid ${field}, not silently accept; got ${result.status}: ${result.body.toString()}`)
  assert(errorText(result).includes(field), `400 must identify ${field}; got ${errorText(result)}`)
  assert.equal(result.calls.length, 0, 'invalid/unsupported request must not reach the provider')
}
const DEGRADED_CONTROLS = {
  anthropic: [
    ['container', (body) => { body.container = 'cntr_stateful' }],
    ['mcp_servers', (body) => { body.mcp_servers = [{ type: 'url', url: 'https://mcp.invalid', name: 'mcp' }] }]
  ],
  'openai-chat': [
    ['audio', (body) => { body.audio = { voice: 'alloy', format: 'wav' } }],
    ['web_search_options', (body) => { body.web_search_options = { search_context_size: 'medium' } }],
    ['n', (body) => { body.n = 2 }]
  ],
  'openai-responses': [
    ['prompt', (body) => { body.prompt = { id: 'pmpt_server_only' } }],
    ['previous_response_id', (body) => { body.previous_response_id = 'resp_stateful' }],
    ['background', (body) => { body.background = true }],
    ['conversation', (body) => { body.conversation = 'conv_stateful' }]
  ],
  gemini: [
    ['contents.parts.executableCode', (body) => { body.contents.push({ role: 'model', parts: [{ executableCode: { language: 'PYTHON', code: 'print(1)' } }] }) }],
    ['tools.googleSearch', (body) => { body.tools = [{ googleSearch: {} }] }],
    ['cachedContent', (body) => { body.cachedContent = 'cachedContents/stateful' }],
    ['generationConfig.candidateCount', (body) => { body.generationConfig = { candidateCount: 2 } }]
  ]
}
for (const downstream of PROTOCOLS) for (const upstream of PROTOCOLS.filter((protocol) => protocol !== downstream)) {
  for (const [field, mutate] of DEGRADED_CONTROLS[downstream]) {
    test(`vendor control degrades cleanly for ${field} | ${downstream} -> ${upstream}`, async () => {
      const body = simpleBody(downstream)
      mutate(body)
      const result = await f.send(downstream, upstream, body, (_call, res) => json(res, fullResponse(upstream)))
      assert.equal(result.status, 200, `Vendor control ${field} should degrade cleanly; got ${result.status}: ${result.body.toString()}`)
      assert.equal(result.calls.length, 1)
    })
  }
  if (downstream === 'openai-responses') {
    test(`empty item_reference-only input still rejects with 400 | ${downstream} -> ${upstream}`, () => expectField400(downstream, upstream, (body) => {
      body.input = [{ type: 'item_reference', id: 'msg_server_only' }]
    }, 'messages'))
  }
  const tokenField = downstream === 'gemini' ? 'generationConfig.maxOutputTokens' : downstream === 'anthropic' ? 'max_tokens' : downstream === 'openai-chat' ? 'max_tokens' : 'max_output_tokens'
  for (const value of [0, -1, 1.5, '37']) {
    test(`invalid output limit ${JSON.stringify(value)} | ${downstream} -> ${upstream}`, () => expectField400(downstream, upstream, (body) => {
      if (downstream === 'gemini') body.generationConfig = { maxOutputTokens: value }
      else body[tokenField] = value
    }, tokenField))
  }
}
// top_k is preserved between Anthropic and Gemini and safely degraded when targeting OpenAI.
for (const downstream of ['anthropic', 'gemini']) for (const upstream of PROTOCOLS.filter((protocol) => protocol !== downstream)) {
  test(`top-k preserved or safely degraded | ${downstream} -> ${upstream}`, async () => {
    const body = simpleBody(downstream)
    if (downstream === 'anthropic') body.top_k = 8
    else body.generationConfig = { topK: 8 }
    const result = await f.send(downstream, upstream, body, (_call, res) => json(res, fullResponse(upstream)))
    assert.equal(result.status, 200)
    const wire = JSON.parse(result.calls[0].body)
    if (upstream === 'gemini') assert.equal(wire.generationConfig.topK, 8)
    else if (upstream === 'anthropic') assert.equal(wire.top_k, 8)
  })
}
for (const downstream of ['anthropic', 'openai-chat', 'gemini']) {
  const field = downstream === 'anthropic' ? 'stop_sequences' : downstream === 'openai-chat' ? 'stop' : 'generationConfig.stopSequences'
  for (const upstream of PROTOCOLS.filter((protocol) => protocol !== downstream)) {
    test(`stop-sequence preserved or safely omitted for Responses | ${downstream} -> ${upstream}`, async () => {
      const mutate = (body) => { if (downstream === 'gemini') body.generationConfig = { stopSequences: ['END', 'STOP'] }; else body[field] = ['END', 'STOP'] }
      const body = simpleBody(downstream); mutate(body)
      const result = await f.send(downstream, upstream, body, (_call, res) => json(res, fullResponse(upstream)))
      assert.equal(result.status, 200)
      const wire = JSON.parse(result.calls[0].body)
      if (upstream === 'openai-responses') assert.equal(wire.stop, undefined)
      else assert.deepEqual(upstream === 'anthropic' ? wire.stop_sequences : upstream === 'openai-chat' ? wire.stop : wire.generationConfig.stopSequences, ['END', 'STOP'])
    })
  }
}

function streamFailure(protocol) {
  if (protocol === 'anthropic') return sse({ type: 'error', error: { type: 'overloaded_error', message: 'Explicit generation failure' } }, 'error')
  if (protocol === 'openai-chat') return sse({ error: { type: 'server_error', message: 'Explicit generation failure' } })
  if (protocol === 'openai-responses') return sse({ type: 'response.failed', sequence_number: 99, response: { id: 'resp_upstream', status: 'failed', error: { code: 'server_error', message: 'Explicit generation failure' } } }, 'response.failed')
  return sse({ error: { code: 500, status: 'INTERNAL', message: 'Explicit generation failure' } })
}
function successMarkers(protocol, parsed) {
  if (protocol === 'anthropic') return parsed.filter((frame) => frame.body?.type === 'message_stop')
  if (protocol === 'openai-chat') return parsed.filter((frame) => frame.data === '[DONE]' || frame.body?.choices?.some((choice) => choice.finish_reason))
  if (protocol === 'openai-responses') return parsed.filter((frame) => frame.body?.type === 'response.completed')
  return parsed.filter((frame) => frame.body?.candidates?.some((candidate) => candidate.finishReason === 'STOP'))
}
async function expectUpstreamFailure(downstream, upstream, payload, stream, label, expectedStatus = 502) {
  const result = await f.send(downstream, upstream, simpleBody(downstream, stream), async (_call, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    await fragmentedWrite(res, payload)
    res.end()
  }, { stream })
  if (stream) {
    assert.equal(result.status, 200, 'stream headers may already be sent')
    const parsed = frames(result.body)
    checkedAll([
      ['in-band error', () => assert(parsed.some((frame) => frame.event === 'error' || frame.body?.error || frame.body?.type === 'response.failed'), `${label} must produce an error frame`) ],
      ['no success terminal', () => assert.equal(successMarkers(downstream, parsed).length, 0, `${label} must not fabricate success at EOF`)],
      ['failed request log', () => { assert.equal(result.log.statusCode, expectedStatus); assert(result.log.error) }]
    ])
  } else {
    assert.equal(result.status, expectedStatus, `${label} aggregation must fail, not return partial successful output: ${result.body.toString()}`)
    assert(errorText(result).length > 0)
    assert.equal(result.log.statusCode, expectedStatus)
  }
}
const INVALID_SCHEMA = {
  anthropic: sse({ type: 'content_block_delta', index: 99, delta: { type: 'text_delta', text: 'orphan' } }, 'content_block_delta'),
  'openai-chat': sse({ id: 'chat_upstream', model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_bad', type: 'function', function: { arguments: '{"x":1}' } }] } }] }),
  'openai-responses': sse({ type: 'response.function_call_arguments.delta', sequence_number: 99, item_id: 'unknown_item', output_index: 99, delta: '{"x":1}' }, 'response.function_call_arguments.delta'),
  gemini: sse({ candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { args: { x: 1 } } }] } }] })
}
for (const upstream of PROTOCOLS) for (const downstream of PROTOCOLS.filter((protocol) => protocol !== upstream)) {
  for (const stream of [false, true]) {
    const label = stream ? 'streamed' : 'aggregated'
    test(`clean EOF missing terminal, ${label} | ${downstream} -> ${upstream}`, () => expectUpstreamFailure(downstream, upstream, streamStages(upstream)[0], stream, 'EOF before provider terminal'))
    test(`malformed JSON frame, ${label} | ${downstream} -> ${upstream}`, () => expectUpstreamFailure(downstream, upstream,
      streamStages(upstream)[0] + 'data: {not-valid-json}\r\n\r\n' + streamStages(upstream).slice(1).join(''), stream, 'Malformed JSON frame'))
    test(`invalid wire lifecycle, ${label} | ${downstream} -> ${upstream}`, () => expectUpstreamFailure(downstream, upstream,
      streamStages(upstream)[0] + INVALID_SCHEMA[upstream] + streamStages(upstream).slice(1).join(''), stream, 'Invalid tool/block lifecycle'))
    test(`explicit provider error, ${label} | ${downstream} -> ${upstream}`, () => expectUpstreamFailure(downstream, upstream,
      streamStages(upstream)[0] + streamFailure(upstream), stream, 'Explicit error terminal', upstream === 'anthropic' ? 529 : 500))
    if (upstream !== 'gemini') test(`invalid completed tool JSON, ${label} | ${downstream} -> ${upstream}`, () => {
      const original = streamStages(upstream).join('')
      const broken = original.replace(String.raw`\"city\":`, String.raw`\"city\"!`)
      assert.notEqual(broken, original, 'fixture must corrupt arguments, not the SSE JSON envelope')
      return expectUpstreamFailure(downstream, upstream, broken, stream, 'Completed tool arguments are not JSON')
    })
  }
  test(`HTTP-200 JSON error body | ${downstream} -> ${upstream}`, async () => {
    const payload = upstream === 'anthropic' ? { type: 'error', error: { type: 'api_error', message: 'JSON provider failure' } }
      : upstream === 'gemini' ? { error: { code: 500, status: 'INTERNAL', message: 'JSON provider failure' } }
        : upstream === 'openai-responses' ? { id: 'resp_fail', object: 'response', status: 'failed', error: { code: 'server_error', message: 'JSON provider failure' }, output: [] }
          : { error: { type: 'server_error', message: 'JSON provider failure' } }
    const result = await f.send(downstream, upstream, simpleBody(downstream), (_call, res) => json(res, payload))
    assert.equal(result.status, 500, `Known provider internal error must not become an empty successful response: ${result.body.toString()}`)
    assert.equal(result.log.statusCode, 500)
  })
}

for (const downstream of PROTOCOLS.filter((protocol) => protocol !== 'openai-responses')) {
  test(`Responses failed status without error object | ${downstream}`, async () => {
    const payload = { ...fullResponse('openai-responses'), status: 'failed', output: [], error: null }
    const result = await f.send(downstream, 'openai-responses', simpleBody(downstream), (_call, res) => json(res, payload))
    assert.equal(result.status, 502, 'failed status cannot become a successful empty message')
  })
  test(`Responses SSE failed status mislabeled completed | ${downstream}`, () => {
    const payload = streamStages('openai-responses')[0] + sse({ type: 'response.completed', sequence_number: 99,
      response: { id: 'resp_upstream', status: 'failed', error: { code: 'server_error', message: 'Inconsistent terminal status' }, output: [] } }, 'response.completed')
    return expectUpstreamFailure(downstream, 'openai-responses', payload, true, 'Failed response in completed envelope', 500)
  })
  test(`Responses SSE incorrect item_id binding | ${downstream}`, () => {
    const original = streamStages('openai-responses').join('')
    const payload = original.replace('"item_id":"msg_output"', '"item_id":"wrong_item"')
    assert.notEqual(payload, original)
    return expectUpstreamFailure(downstream, 'openai-responses', payload, true, 'Mismatched item_id/output_index')
  })
  test(`Responses SSE tolerates duplicate sequence_number from compatible relays | ${downstream}`, async () => {
    const original = streamStages('openai-responses').join('')
    const payload = original.replace('"sequence_number":1,', '"sequence_number":0,')
    assert.notEqual(payload, original)
    const result = await f.send(downstream, 'openai-responses', simpleBody(downstream, true), async (_call, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      await fragmentedWrite(res, payload)
      res.end()
    })
    assert.equal(result.status, 200)
  })
  test(`Responses distinct content_index blocks | ${downstream}`, async () => {
    const full = fullResponse('openai-responses')
    const message = { ...full.output[0], content: [{ type: 'output_text', text: 'Hello ', annotations: [] }, { type: 'output_text', text: '北京', annotations: [] }] }
    let sequence = 0
    const event = (type, fields) => sse({ type, sequence_number: sequence++, ...fields }, type)
    const progressing = { ...full, output: [], status: 'in_progress', usage: null }
    let payload = event('response.created', { response: progressing }) + event('response.output_item.added', { output_index: 0, item: { ...message, content: [], status: 'in_progress' } })
    for (const [content_index, part] of message.content.entries()) payload +=
      event('response.content_part.added', { item_id: message.id, output_index: 0, content_index, part: { ...part, text: '' } }) +
      event('response.output_text.delta', { item_id: message.id, output_index: 0, content_index, delta: part.text }) +
      event('response.output_text.done', { item_id: message.id, output_index: 0, content_index, text: part.text }) +
      event('response.content_part.done', { item_id: message.id, output_index: 0, content_index, part })
    payload += event('response.output_item.done', { output_index: 0, item: message })
    for (const [i, item] of full.output.slice(1).entries()) payload +=
      event('response.output_item.added', { output_index: i + 1, item: { ...item, arguments: '', status: 'in_progress' } }) +
      event('response.function_call_arguments.delta', { item_id: item.id, output_index: i + 1, delta: item.arguments }) +
      event('response.function_call_arguments.done', { item_id: item.id, output_index: i + 1, arguments: item.arguments }) +
      event('response.output_item.done', { output_index: i + 1, item })
    payload += event('response.completed', { response: { ...full, output: [message, ...full.output.slice(1)] } })
    const result = await f.send(downstream, 'openai-responses', simpleBody(downstream), (_call, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(payload) })
    assert.equal(result.status, 200)
    verifyResponse(downstream, JSON.parse(result.body))
  })
}

for (const downstream of PROTOCOLS.filter((protocol) => protocol !== 'openai-responses')) {
  for (const status of ['completed', 'incomplete']) for (const stream of [false, true]) {
    test(`Responses incomplete tool cannot run | ${downstream} status=${status} stream=${stream}`, async () => {
      const full = fullResponse('openai-responses')
      const item = { ...full.output[1], status: 'incomplete' }
      const response = { ...full, status, output: [item], ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}) }
      let sequence = 0
      const event = (type, fields) => sse({ type, sequence_number: sequence++, ...fields }, type)
      const payload = event('response.created', { response: { ...full, status: 'in_progress', output: [] } }) +
        event('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', arguments: '' } }) +
        event('response.function_call_arguments.done', { output_index: 0, item_id: item.id, arguments: item.arguments }) +
        event('response.output_item.done', { output_index: 0, item }) + event(`response.${status}`, { response })
      await expectUpstreamFailure(downstream, 'openai-responses', payload, stream, 'Incomplete function call')
      const result = await f.send(downstream, 'openai-responses', simpleBody(downstream, stream), (_call, res) => json(res, response), { stream })
      assert.equal(result.status, 502, 'JSON incomplete function call must also fail before generating downstream output')
    })
  }
}
for (const downstream of PROTOCOLS.filter((protocol) => protocol !== 'gemini')) {
  for (const stream of [false, true]) test(`Gemini signed visible image rejects | ${downstream} stream=${stream}`, async () => {
    const payload = fullResponse('gemini')
    payload.candidates[0].content.parts = [{ inlineData: { mimeType: 'image/png', data: IMAGE }, thoughtSignature: 'opaque-signature' }]
    await expectUpstreamFailure(downstream, 'gemini', sse(payload), stream, 'Unsupported signed visible image')
    const result = await f.send(downstream, 'gemini', simpleBody(downstream, stream), (_call, res) => json(res, payload), { stream })
    assert.equal(result.status, 502)
  })
}

for (const downstream of PROTOCOLS.filter((protocol) => protocol !== 'gemini')) {
  for (const source of ['json', 'sse-same-frame', 'sse-separate-frames']) for (const stream of [false, true]) for (const explicitFirst of [false, true]) {
    test(`Gemini response IDs preserve explicit and generate unique missing | ${downstream} ${source} stream=${stream} explicitFirst=${explicitFirst}`, async () => {
      const explicit = { functionCall: { id: 'keyhide_call_1', name: 'lookup', args: { city: '北京' } } }
      const missing = { functionCall: { name: 'lookup', args: { city: 'Paris' } } }
      const parts = explicitFirst ? [explicit, missing] : [missing, explicit]
      const response = fullResponse('gemini')
      response.candidates[0].content.parts = parts
      const result = await f.send(downstream, 'gemini', simpleBody(downstream, stream), async (_call, res) => {
        if (source === 'json') { json(res, response); return }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (source === 'sse-same-frame') { res.end(sse(response)); return }
        for (const part of parts) {
          res.write(sse({ responseId: response.responseId, modelVersion: 'm', candidates: [{ index: 0, content: { role: 'model', parts: [part] } }] }))
          await immediate()
        }
        res.end(sse({ ...response, candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [] } }] }))
      }, { stream })
      assert.equal(result.status, 200, result.body.toString())
      assert.equal(result.log.error, null)
      let calls
      if (!stream) calls = responseContent(downstream, JSON.parse(result.body)).calls
      else {
        const events = frames(result.body).filter(({ body }) => body)
        if (downstream === 'anthropic') calls = events.filter(({ body }) => body.type === 'content_block_start' && body.content_block.type === 'tool_use').map(({ body }) => ({ id: body.content_block.id, name: body.content_block.name }))
        else if (downstream === 'openai-chat') calls = events.flatMap(({ body }) => body.choices?.[0]?.delta?.tool_calls || []).filter((call) => call.id).map((call) => ({ id: call.id, name: call.function.name }))
        else calls = responseContent(downstream, events.find(({ body }) => body.type === 'response.completed').body.response).calls
      }
      assert.equal(calls.length, 2)
      assert.equal(new Set(calls.map((call) => call.id)).size, 2)
      assert.equal(calls[explicitFirst ? 0 : 1].id, 'keyhide_call_1')
      assert.match(calls[explicitFirst ? 1 : 0].id, /^keyhide_call_[0-9a-f]{24}$/)
      assert(calls[explicitFirst ? 1 : 0].id.length <= 40, 'generated ID must fit OpenAI Chat 40-char cap')
      assert(calls.every((call) => call.name === 'lookup'))
      if (calls[0].args) assert.deepEqual(calls.map((call) => call.args), parts.map((part) => part.functionCall.args))
    })
  }
}

for (const downstream of ['anthropic', 'openai-chat', 'openai-responses']) {
  for (const upstream of PROTOCOLS.filter((protocol) => protocol !== downstream)) test(`explicit non-strict client tool | ${downstream} -> ${upstream}`, async () => {
    const body = requestBody(downstream, false, false)
    for (const tool of body.tools) {
      if (downstream === 'openai-chat') tool.function.strict = false
      else { tool.strict = false; if (downstream === 'anthropic') tool.type = 'custom' }
    }
    const result = await f.send(downstream, upstream, body, (_call, res) => json(res, fullResponse(upstream)))
    assert.equal(result.status, 200, result.body.toString())
    const wire = JSON.parse(result.calls[0].body)
    if (upstream === 'openai-responses' && downstream !== upstream) assert(wire.tools.every(tool => tool.strict === false), 'Non-strict tools must not inherit Responses strict normalization')
    verifyWire(result.calls[0], downstream, upstream, 'named', false)
  })
}
for (const upstream of PROTOCOLS.filter((protocol) => protocol !== 'anthropic')) test(`Anthropic successful tool result is_error=false | ${upstream}`, async () => {
  const body = requestBody('anthropic')
  for (const part of body.messages.at(-1).content) part.is_error = false
  const result = await f.send('anthropic', upstream, body, (_call, res) => json(res, fullResponse(upstream)))
  assert.equal(result.status, 200, result.body.toString())
  verifyWire(result.calls[0], 'anthropic', upstream)
})
for (const upstream of PROTOCOLS.filter((protocol) => protocol !== 'gemini')) {
  test(`Gemini generated IDs reserve future explicit IDs | ${upstream}`, async () => {
    const body = simpleBody('gemini')
    body.contents.push({ role: 'model', parts: [{ functionCall: { name: 'lookup', args: { city: 'Paris' } } }, { functionCall: { id: 'keyhide_call_1', name: 'lookup', args: { city: '北京' } } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'keyhide_call_1', name: 'lookup', response: { result: '北京' } } }, { functionResponse: { name: 'lookup', response: { result: 'Paris' } } }] })
    const result = await f.send('gemini', upstream, body, (_call, res) => json(res, fullResponse(upstream)))
    assert.equal(result.status, 200, result.body.toString())
    const wire = JSON.parse(result.calls[0].body)
    const ids = upstream === 'anthropic' ? wire.messages.flatMap((message) => message.content.filter((part) => part.type === 'tool_use').map((part) => part.id))
      : upstream === 'openai-chat' ? wire.messages.flatMap((message) => (message.tool_calls || []).map((part) => part.id)) : wire.input.filter((part) => part.type === 'function_call').map((part) => part.call_id)
    assert.deepEqual(ids, ['keyhide_call_2', 'keyhide_call_1'])
  })
  test(`Gemini native Schema becomes JSON Schema | ${upstream}`, async () => {
    const body = simpleBody('gemini')
    body.tools = [{ functionDeclarations: [{ name: 'lookup', parameters: { type: 'OBJECT', properties: { city: { type: 'STRING', nullable: true, minLength: '1' }, tags: { type: 'ARRAY', items: { type: 'STRING' }, maxItems: '3' } }, required: ['city'] } }] }]
    const result = await f.send('gemini', upstream, body, (_call, res) => json(res, fullResponse(upstream)))
    assert.equal(result.status, 200, result.body.toString())
    const wire = JSON.parse(result.calls[0].body)
    const schema = upstream === 'anthropic' ? wire.tools[0].input_schema : upstream === 'openai-chat' ? wire.tools[0].function.parameters : wire.tools[0].parameters
    assert.deepEqual(schema, { type: 'object', properties: { city: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] }, tags: { type: 'array', items: { type: 'string' }, maxItems: 3 } }, required: ['city'] })
  })
  test(`Gemini advisory retrievalConfig degrades cleanly without functionCallingConfig | ${upstream}`, async () => {
    const body = simpleBody('gemini')
    body.toolConfig = { retrievalConfig: { latLng: { latitude: 1, longitude: 2 } } }
    const result = await f.send('gemini', upstream, body, (_call, res) => json(res, fullResponse(upstream)))
    assert.equal(result.status, 200)
  })
  test(`Gemini image tool result converts across all targets | ${upstream}`, async () => {
    const body = requestBody('gemini')
    body.contents.at(-1).parts[0].functionResponse.parts = [{ inlineData: { mimeType: 'image/png', data: IMAGE } }]
    const result = await f.send('gemini', upstream, body, (_call, res) => json(res, fullResponse(upstream)))
    assert.equal(result.status, 200)
    const wire = JSON.parse(result.calls[0].body)
    if (upstream === 'anthropic') {
      const image = wire.messages.flatMap((message) => message.content).filter((part) => part.type === 'tool_result').flatMap((part) => Array.isArray(part.content) ? part.content : []).find((part) => part.type === 'image')
      assert.deepEqual(image.source, { type: 'base64', media_type: 'image/png', data: IMAGE })
    } else if (upstream === 'openai-responses') {
      const item = wire.input.find((entry) => entry.type === 'function_call_output' && Array.isArray(entry.output))
      assert(item && item.output.some((part) => part.type === 'input_image' && part.image_url === IMAGE_URL))
    } else {
      const followup = wire.messages.find((msg) => msg.role === 'user' && Array.isArray(msg.content) && msg.content.some((part) => part.type === 'image_url' && part.image_url.url === IMAGE_URL))
      assert(followup, 'Chat target attaches tool_result images in following user message')
    }
  })
}
for (const upstream of PROTOCOLS.filter((protocol) => protocol !== 'gemini')) test(`Gemini JSON Schema retained in function declaration | ${upstream}`, async () => {
  const body = requestBody(upstream, false, false)
  const schema = { type: 'object', properties: { choices: { type: 'array', items: { enum: ['a', 'b'] } } }, additionalProperties: false, $defs: { label: { type: 'string' } } }
  if (upstream === 'anthropic') body.tools[0].input_schema = schema
  else if (upstream === 'openai-chat') body.tools[0].function.parameters = schema
  else body.tools[0].parameters = schema
  const result = await f.send(upstream, 'gemini', body, (_call, res) => json(res, fullResponse('gemini')))
  assert.equal(result.status, 200)
  const declaration = JSON.parse(result.calls[0].body).tools[0].functionDeclarations[0]
  assert.deepEqual(declaration.parametersJsonSchema, schema)
  assert.equal(Object.hasOwn(declaration, 'parameters'), false)
})

function applyEffort(body, protocol, level) {
  if (protocol === 'anthropic') {
    body.thinking = { type: 'adaptive', display: 'omitted' }
    body.output_config = { effort: level }
  } else if (protocol === 'openai-chat') body.reasoning_effort = level
  else if (protocol === 'openai-responses') body.reasoning = { effort: level }
  else body.generationConfig = { thinkingConfig: { thinkingLevel: level.toUpperCase(), includeThoughts: false } }
}
for (const downstream of PROTOCOLS) for (const upstream of PROTOCOLS) for (const level of ['low', 'medium', 'high']) {
  test(`reasoning HTTP wire ${level} | ${downstream} -> ${upstream}`, async () => {
    const body = simpleBody(downstream)
    applyEffort(body, downstream, level)
    const result = await f.send(downstream, upstream, body, (_call, res) => json(res, fullResponse(upstream)))
    assert.equal(result.status, 200, result.body.toString())
    assert.equal(result.calls.length, 1)
    assert.equal(result.calls[0].url, `/${upstream}${endpoint(upstream, 'm', downstream !== upstream)}`)
    const wire = JSON.parse(result.calls[0].body)
    if (upstream === 'anthropic') {
      assert.equal(wire.thinking.type, 'adaptive')
      assert.equal(wire.output_config.effort, level)
    } else if (upstream === 'openai-chat') assert.equal(wire.reasoning_effort, level)
    else if (upstream === 'openai-responses') assert.equal(wire.reasoning.effort, level)
    else assert.equal(wire.generationConfig.thinkingConfig.thinkingLevel, level.toUpperCase())
    if (downstream === upstream) assert.deepEqual(wire, body, 'Native controls must remain unchanged')
    assert.equal(result.log.format, downstream)
    assert.equal(result.log.upstreamProtocol, upstream)
  })
}


// Structured provider-native fields above have a documented meaning. Opaque metadata and
// future extensions are intentionally exercised only by same-protocol byte passthrough.
// Boundaries: single candidate, user base64 images, visible text and client function tools;
// no audio/video/PDF, real APIs, vendor built-in tools, reasoning/signature synthesis, UI,
// quotas against a real provider, or model-specific capability discovery are attempted.
