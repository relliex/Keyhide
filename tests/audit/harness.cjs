'use strict'
// Independent audit harness: isolated storage, loopback-only sockets, no Electron boot.
// The oracle is the raw wire seen by the mock upstream and the raw bytes returned to the client.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { EventEmitter } = require('node:events')
const { loadBackend } = require('../../electron/main/__tests__/load-backend.cjs')

const ROOT = path.resolve(__dirname, '../..')
const MAIN = path.join(ROOT, 'electron/main')

async function listen(server, host = '127.0.0.1') {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve) })
  return server.address().port
}
async function freePort() {
  const server = http.createServer()
  const port = await listen(server)
  await new Promise((resolve) => server.close(resolve))
  return port
}

const STOP_NATIVE = {
  anthropic: { stop: 'end_turn', tool_calls: 'tool_use', length: 'max_tokens', content_filter: 'refusal', refusal: 'refusal' },
  'openai-chat': { stop: 'stop', tool_calls: 'tool_calls', length: 'length', content_filter: 'content_filter', refusal: 'stop' },
  'openai-responses': { stop: 'completed', tool_calls: 'completed', length: 'incomplete', content_filter: 'incomplete', refusal: 'completed' },
  gemini: { stop: 'STOP', tool_calls: 'STOP', length: 'MAX_TOKENS', content_filter: 'SAFETY', refusal: 'SAFETY' }
}

function usageNative(protocol, usage) {
  const input = usage.input ?? 11
  const output = usage.output ?? 5
  const cacheRead = usage.cacheRead || 0
  const cacheWrite = usage.cacheWrite || 0
  const reasoning = usage.reasoning || 0
  if (protocol === 'anthropic') {
    return { input_tokens: input, output_tokens: output, ...(cacheRead ? { cache_read_input_tokens: cacheRead } : {}), ...(cacheWrite ? { cache_creation_input_tokens: cacheWrite } : {}) }
  }
  if (protocol === 'openai-chat') {
    return { prompt_tokens: input + cacheRead, completion_tokens: output, total_tokens: input + cacheRead + output, ...(cacheRead ? { prompt_tokens_details: { cached_tokens: cacheRead } } : {}), ...(reasoning ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}) }
  }
  if (protocol === 'openai-responses') {
    return { input_tokens: input + cacheRead, output_tokens: output, total_tokens: input + cacheRead + output, ...(cacheRead ? { input_tokens_details: { cached_tokens: cacheRead } } : {}), ...(reasoning ? { output_tokens_details: { reasoning_tokens: reasoning } } : {}) }
  }
  return { promptTokenCount: input + cacheRead, candidatesTokenCount: output - reasoning, totalTokenCount: input + cacheRead + output, ...(cacheRead ? { cachedContentTokenCount: cacheRead } : {}), ...(reasoning ? { thoughtsTokenCount: reasoning } : {}) }
}

/** Minimal valid native replies. `text` is echoed so tests can assert content survival. */
function nativeJson(protocol, { text = 'ok', model = 'real-model', usage = true, tool = null, tools = null, stop = null, stopReason = null, refusal = null, reasoningText = null } = {}) {
  const list = tools || (tool ? [tool] : [])
  const u = usageNative(protocol, usage === true ? {} : (usage || {}))
  const hasTools = list.length > 0
  const reason = stop || (stopReason ? STOP_NATIVE[protocol][stopReason] : (hasTools ? STOP_NATIVE[protocol].tool_calls : STOP_NATIVE[protocol].stop))
  if (protocol === 'anthropic') {
    const content = []
    if (reasoningText) content.push({ type: 'thinking', thinking: reasoningText, signature: 'sig_audit' })
    if (text !== null) content.push({ type: 'text', text })
    if (refusal) content.push({ type: 'text', text: refusal })
    for (const [index, item] of list.entries()) content.push({ type: 'tool_use', id: item.id || `toolu_${index + 1}`, name: item.name, input: item.args || {} })
    return { id: 'msg_audit', type: 'message', role: 'assistant', model, content, stop_reason: reason, stop_sequence: null, ...(usage ? { usage: u } : {}) }
  }
  if (protocol === 'openai-chat') {
    const message = { role: 'assistant', content: text }
    if (refusal) message.refusal = refusal
    if (reasoningText) message.reasoning_content = reasoningText
    if (hasTools) message.tool_calls = list.map((item, index) => ({ id: item.id || `call_${index + 1}`, type: 'function', function: { name: item.name, arguments: typeof item.args === 'string' ? item.args : JSON.stringify(item.args || {}) } }))
    return { id: 'chatcmpl_audit', object: 'chat.completion', created: 1, model, choices: [{ index: 0, message, finish_reason: reason }], ...(usage ? { usage: u } : {}) }
  }
  if (protocol === 'openai-responses') {
    const output = []
    if (reasoningText) output.push({ id: 'rs_audit', type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: reasoningText }] })
    if (text !== null) output.push({ id: 'msg_audit_item', type: 'message', status: 'completed', role: 'assistant', content: refusal ? [{ type: 'refusal', refusal }] : [{ type: 'output_text', text, annotations: [] }] })
    list.forEach((item, index) => output.push({ id: `fc_audit_${index + 1}`, type: 'function_call', status: 'completed', call_id: item.id || `call_${index + 1}`, name: item.name, arguments: typeof item.args === 'string' ? item.args : JSON.stringify(item.args || {}) }))
    const incomplete = reason === 'incomplete'
    return { id: 'resp_audit', object: 'response', status: incomplete ? 'incomplete' : 'completed', model, output, ...(incomplete ? { incomplete_details: { reason: stopReason === 'content_filter' ? 'content_filter' : 'max_output_tokens' } } : {}), ...(usage ? { usage: u } : {}) }
  }
  const parts = []
  if (reasoningText) parts.push({ text: reasoningText, thought: true })
  if (text !== null) parts.push({ text })
  for (const item of list) parts.push({ functionCall: { ...(item.id ? { id: item.id } : {}), name: item.name, args: typeof item.args === 'string' ? JSON.parse(item.args) : (item.args || {}) } })
  return { responseId: 'gemini_audit', modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: reason }], ...(usage ? { usageMetadata: u } : {}) }
}

const sse = (body, event) => `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(body)}\n\n`
/** Minimal valid native SSE transcripts that carry `text` (and an optional single tool call). */
function nativeSse(protocol, options = {}) {
  const { text = 'ok', model = 'real-model', tool = null, tools = null, stop = null, stopReason = null, refusal = null, reasoningText = null, usage = true } = options
  const list = tools || (tool ? [tool] : [])
  const full = nativeJson(protocol, { text, model, tool, tools, stop, stopReason, refusal, reasoningText, usage })
  const argsOf = (item) => (typeof item.args === 'string' ? item.args : JSON.stringify(item.args || {}))
  const inputOf = (item) => (typeof item.args === 'string' ? JSON.parse(item.args) : (item.args || {}))
  if (protocol === 'anthropic') {
    const blocks = []
    if (reasoningText) blocks.push({ type: 'thinking', thinking: reasoningText })
    if (text !== null) blocks.push({ type: 'text', text })
    if (refusal) blocks.push({ type: 'text', text: refusal })
    list.forEach((item, index) => blocks.push({ type: 'tool_use', id: item.id || `toolu_${index + 1}`, name: item.name, input: inputOf(item) }))
    let out = sse({ type: 'message_start', message: { ...full, content: [], stop_reason: null, usage: { ...full.usage, output_tokens: 0 } } }, 'message_start')
    blocks.forEach((block, index) => {
      const startBlock = block.type === 'thinking' ? { type: 'thinking', thinking: '' } : block.type === 'text' ? { type: 'text', text: '' } : { type: 'tool_use', id: block.id, name: block.name, input: {} }
      out += sse({ type: 'content_block_start', index, content_block: startBlock }, 'content_block_start')
      const delta = block.type === 'thinking' ? { type: 'thinking_delta', thinking: block.thinking } : block.type === 'text' ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
      out += sse({ type: 'content_block_delta', index, delta }, 'content_block_delta')
      if (block.type === 'thinking') out += sse({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig_audit' } }, 'content_block_delta')
      out += sse({ type: 'content_block_stop', index }, 'content_block_stop')
    })
    out += sse({ type: 'message_delta', delta: { stop_reason: full.stop_reason }, usage: { output_tokens: full.usage.output_tokens } }, 'message_delta')
    return out + sse({ type: 'message_stop' }, 'message_stop')
  }
  if (protocol === 'openai-chat') {
    const delta = { role: 'assistant' }
    if (reasoningText) delta.reasoning_content = reasoningText
    if (text !== null) delta.content = text
    if (refusal) delta.refusal = refusal
    let out = sse({ id: full.id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: null }] })
    list.forEach((item, index) => {
      out += sse({ id: full.id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { tool_calls: [{ index, id: item.id || `call_${index + 1}`, type: 'function', function: { name: item.name, arguments: argsOf(item) } }] }, finish_reason: null }] })
    })
    out += sse({ id: full.id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: full.choices[0].finish_reason }] })
    out += sse({ id: full.id, object: 'chat.completion.chunk', created: 1, model, choices: [], usage: full.usage })
    return out + 'data: [DONE]\n\n'
  }
  if (protocol === 'openai-responses') {
    let seq = 0
    let outputIndex = 0
    const incomplete = full.status === 'incomplete'
    let out = sse({ type: 'response.created', sequence_number: seq++, response: { ...full, status: 'in_progress', output: [], usage: { ...full.usage, output_tokens: 0 } } }, 'response.created')
    if (reasoningText) {
      const item = { id: 'rs_audit', type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: reasoningText }] }
      out += sse({ type: 'response.output_item.added', sequence_number: seq++, output_index: outputIndex, item: { ...item, status: 'in_progress', summary: [] } }, 'response.output_item.added')
      out += sse({ type: 'response.reasoning_summary_text.delta', sequence_number: seq++, output_index: outputIndex, item_id: item.id, summary_index: 0, delta: reasoningText }, 'response.reasoning_summary_text.delta')
      out += sse({ type: 'response.output_item.done', sequence_number: seq++, output_index: outputIndex, item }, 'response.output_item.done')
      outputIndex += 1
    }
    if (text !== null || refusal) {
      const itemId = 'msg_audit_item'
      out += sse({ type: 'response.output_item.added', sequence_number: seq++, output_index: outputIndex, item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] } }, 'response.output_item.added')
      out += sse({ type: 'response.content_part.added', sequence_number: seq++, output_index: outputIndex, content_index: 0, item_id: itemId, part: refusal ? { type: 'refusal', refusal: '' } : { type: 'output_text', text: '', annotations: [] } }, 'response.content_part.added')
      if (refusal) {
        out += sse({ type: 'response.refusal.delta', sequence_number: seq++, output_index: outputIndex, content_index: 0, item_id: itemId, delta: refusal }, 'response.refusal.delta')
        out += sse({ type: 'response.refusal.done', sequence_number: seq++, output_index: outputIndex, content_index: 0, item_id: itemId, refusal }, 'response.refusal.done')
      } else {
        out += sse({ type: 'response.output_text.delta', sequence_number: seq++, output_index: outputIndex, content_index: 0, item_id: itemId, delta: text }, 'response.output_text.delta')
        out += sse({ type: 'response.output_text.done', sequence_number: seq++, output_index: outputIndex, content_index: 0, item_id: itemId, text }, 'response.output_text.done')
      }
      out += sse({ type: 'response.content_part.done', sequence_number: seq++, output_index: outputIndex, content_index: 0, item_id: itemId, part: refusal ? { type: 'refusal', refusal } : { type: 'output_text', text, annotations: [] } }, 'response.content_part.done')
      out += sse({ type: 'response.output_item.done', sequence_number: seq++, output_index: outputIndex, item: { id: itemId, type: 'message', status: 'completed', role: 'assistant', content: [refusal ? { type: 'refusal', refusal } : { type: 'output_text', text, annotations: [] }] } }, 'response.output_item.done')
      outputIndex += 1
    }
    list.forEach((item, index) => {
      const fc = { id: `fc_audit_${index + 1}`, type: 'function_call', status: 'completed', call_id: item.id || `call_${index + 1}`, name: item.name, arguments: argsOf(item) }
      out += sse({ type: 'response.output_item.added', sequence_number: seq++, output_index: outputIndex, item: { ...fc, status: 'in_progress', arguments: '' } }, 'response.output_item.added')
      out += sse({ type: 'response.function_call_arguments.delta', sequence_number: seq++, output_index: outputIndex, item_id: fc.id, delta: fc.arguments }, 'response.function_call_arguments.delta')
      out += sse({ type: 'response.function_call_arguments.done', sequence_number: seq++, output_index: outputIndex, item_id: fc.id, arguments: fc.arguments }, 'response.function_call_arguments.done')
      out += sse({ type: 'response.output_item.done', sequence_number: seq++, output_index: outputIndex, item: fc }, 'response.output_item.done')
      outputIndex += 1
    })
    const terminal = { type: incomplete ? 'response.incomplete' : 'response.completed', sequence_number: seq++, response: full }
    return out + sse(terminal, terminal.type)
  }
  // Official Gemini SSE is incremental: text slices arrive in their own frames and the terminal frame
  // carries finishReason plus usageMetadata with no new content.
  let out = ''
  if (reasoningText) out += sse({ responseId: full.responseId, modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: reasoningText, thought: true }] } }] })
  if (text !== null) out += sse({ responseId: full.responseId, modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] } }] })
  list.forEach((item) => {
    out += sse({ responseId: full.responseId, modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { ...(item.id ? { id: item.id } : {}), name: item.name, args: inputOf(item) } }] } }] })
  })
  return out + sse({ responseId: full.responseId, modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts: [] }, finishReason: full.candidates[0].finishReason }], usageMetadata: full.usageMetadata })
}

/** Parse an SSE body into [{event, data}] with raw data strings. */
function parseSse(buffer) {
  return buffer.toString('utf8').replace(/\r\n/g, '\n').split('\n\n').flatMap((frame) => {
    if (!frame.trim()) return []
    const lines = frame.split('\n')
    const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim()
    const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n')
    if (!data) return []
    let body = null
    if (data !== '[DONE]') { try { body = JSON.parse(data) } catch { body = { __unparsed: data } } }
    return [{ event, data, body }]
  })
}

function collectText(protocol, result) {
  // Concatenate assistant text from either a JSON body or an SSE transcript, protocol-agnostically.
  const chunks = []
  const push = (value) => { if (typeof value === 'string' && value) chunks.push(value) }
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node.text === 'string' && (node.type === 'text' || node.type === 'output_text' || node.type === undefined)) push(node.text)
    if (typeof node.delta === 'string' && (node.type === 'output_text' || node.type === 'text_delta' || node.type === undefined)) push(node.delta)
    for (const value of Object.values(node)) walk(value)
  }
  if (result.sse) {
    for (const frame of result.sse) {
      const body = frame.body
      if (!body) continue
      if (protocol === 'anthropic') {
        if (body.type === 'content_block_delta' && body.delta?.type === 'text_delta') push(body.delta.text)
        continue
      }
      if (protocol === 'openai-chat') {
        for (const choice of body.choices || []) push(choice.delta?.content)
        continue
      }
      if (protocol === 'openai-responses') {
        if (body.type === 'response.output_text.delta') push(body.delta)
        continue
      }
      if (protocol === 'gemini') {
        for (const candidate of body.candidates || []) for (const part of candidate.content?.parts || []) if (part.thought !== true) push(part.text)
        continue
      }
    }
  } else {
    const body = result.json
    if (protocol === 'anthropic') { for (const block of body?.content || []) if (block.type === 'text') push(block.text) }
    else if (protocol === 'openai-chat') { for (const choice of body?.choices || []) push(choice.message?.content) }
    else if (protocol === 'openai-responses') { for (const item of body?.output || []) if (item.type === 'message') for (const part of item.content || []) if (part.type === 'output_text') push(part.text) }
    else { for (const candidate of body?.candidates || []) for (const part of candidate.content?.parts || []) if (part.thought !== true) push(part.text) }
  }
  return chunks.join('')
}

function collectTools(protocol, result) {
  // Streamed tool calls arrive in several frames (name first, arguments later), so entries are merged by slot.
  const tools = []
  const slots = new Map()
  const slot = (key, name) => {
    let entry = slots.get(key)
    if (!entry) { entry = { name: name || '', args: '' }; slots.set(key, entry); tools.push(entry) }
    if (name) entry.name = name
    return entry
  }
  if (result.sse) {
    for (const frame of result.sse) {
      const body = frame.body
      if (!body) continue
      if (protocol === 'anthropic') {
        if (body.type === 'content_block_start' && body.content_block?.type === 'tool_use') slot(body.index ?? tools.length, body.content_block.name)
        if (body.type === 'content_block_delta' && body.delta?.type === 'input_json_delta') {
          const entry = slots.get(body.index)
          if (entry) entry.args += body.delta.partial_json
        }
      } else if (protocol === 'openai-chat') {
        for (const choice of body.choices || []) {
          for (const call of choice.delta?.tool_calls || []) {
            const entry = slot(call.index ?? call.id ?? tools.length, call.function?.name)
            if (call.function?.arguments) entry.args += call.function.arguments
          }
        }
      } else if (protocol === 'openai-responses') {
        if (body.type === 'response.output_item.added' && body.item?.type === 'function_call') slot(body.item.id || body.output_index, body.item.name)
        if (body.type === 'response.function_call_arguments.delta') {
          const entry = slots.get(body.item_id)
          if (entry) entry.args += body.delta
        }
        if (body.type === 'response.function_call_arguments.done') {
          const entry = slots.get(body.item_id)
          if (entry && !entry.args) entry.args = body.arguments || ''
        }
        if (body.type === 'response.output_item.done' && body.item?.type === 'function_call') {
          const entry = slot(body.item.id || body.output_index, body.item.name)
          if (!entry.args) entry.args = body.item.arguments || ''
        }
      } else {
        for (const candidate of body.candidates || []) {
          for (const part of candidate.content?.parts || []) {
            if (part.functionCall) slot(part.functionCall.id || `${tools.length}:${part.functionCall.name}`, part.functionCall.name).args = JSON.stringify(part.functionCall.args || {})
          }
        }
      }
    }
  } else {
    const body = result.json
    if (protocol === 'anthropic') { for (const block of body?.content || []) if (block.type === 'tool_use') slot(block.id || tools.length, block.name).args = JSON.stringify(block.input || {}) }
    else if (protocol === 'openai-chat') { for (const choice of body?.choices || []) for (const call of choice.message?.tool_calls || []) slot(call.id || tools.length, call.function?.name).args = call.function?.arguments || '{}' }
    else if (protocol === 'openai-responses') { for (const item of body?.output || []) if (item.type === 'function_call') slot(item.id || tools.length, item.name).args = item.arguments || '{}' }
    else { for (const candidate of body?.candidates || []) for (const part of candidate.content?.parts || []) if (part.functionCall) slot(part.functionCall.id || tools.length, part.functionCall.name).args = JSON.stringify(part.functionCall.args || {}) }
  }
  return tools.map((tool) => ({ name: tool.name, args: (() => { try { return JSON.parse(tool.args || '{}') } catch { return tool.args } })() }))
}

/**
 * Create an isolated proxy + mock upstream pair.
 * options.upstreams: [{ protocol, basePath, baseQuery, responder }]
 */
async function createHarness(options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyhide-audit-'))
  const handlers = new Map()
  const overrides = {
    os: { ...os, homedir: () => home },
    electron: { ipcMain: { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => handlers.set(name, fn) }, dialog: {}, clipboard: { writeText() {} } }
  }
  const load = loadBackend(overrides)
  const db = load(path.join(MAIN, 'database.ts'))
  const proxy = load(path.join(MAIN, 'proxy-server.ts'))
  const manager = load(path.join(MAIN, 'upstream/manager.ts'))
  const servers = []
  const wire = []
  const upstreams = {}

  async function addUpstream(name, { protocol = 'openai-chat', basePath = '', baseQuery = '', responder = null, reply = {} } = {}) {
    const server = http.createServer(async (req, res) => {
      const chunks = []
      try { for await (const chunk of req) chunks.push(chunk) } catch { /* client gone */ }
      const body = Buffer.concat(chunks)
      const record = { upstream: name, method: req.method, url: req.url, headers: req.headers, body, text: body.toString('utf8') }
      wire.push(record)
      try {
        if (responder) return await responder(record, res)
        const pathname = req.url.split('?')[0]
        let wantsStream = false
        if (protocol === 'gemini') wantsStream = /:streamGenerateContent/.test(pathname)
        else { try { wantsStream = JSON.parse(record.text || '{}').stream === true } catch { wantsStream = false } }
        const contentType = wantsStream ? 'text/event-stream' : 'application/json'
        const payload = wantsStream ? nativeSse(protocol, reply) : JSON.stringify(nativeJson(protocol, reply))
        res.writeHead(200, { 'content-type': contentType, 'x-audit-upstream': name })
        res.end(payload)
      } catch (error) {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: String(error) } }))
      }
    })
    const port = await listen(server)
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${port}${basePath}${baseQuery}`
    upstreams[name] = { name, protocol, baseUrl, port, reply }
    return upstreams[name]
  }

  const port = await freePort()
  db.saveProxyConfig({ port, timeout: 8000, maxLogs: 500, logRequests: true })
  const key = db.getData().proxy.maskedApiKey

  function addPlatform({ name = 'audit-platform', upstream, protocol = upstream?.protocol || 'openai-chat', type = 'openai', baseUrl = upstream?.baseUrl, models = ['real-model'], keys = ['sk-upstream-audit'], aliases = null, customHeaders = {}, enabled = true, strategy = 'round-robin' }) {
    const platform = {
      ...db.createNewPlatform(), name, type, upstreamProtocol: protocol, baseUrl, models,
      keys: keys.map((value, index) => db.createNewKey(value, `Key ${index + 1}`)),
      modelAliases: aliases || [], customHeaders, enabled, strategy
    }
    return db.savePlatform(platform)
  }

  async function start() {
    const result = await proxy.startProxy()
    if (!result.success) throw new Error(`proxy failed to start: ${result.message}`)
  }
  async function stop() {
    try { await proxy.stopProxy() } catch { /* already stopped */ }
    for (const server of servers) await new Promise((resolve) => server.close(resolve))
    try { db.flushData() } catch { /* best effort */ }
    fs.rmSync(home, { recursive: true, force: true })
  }

  function request(method, urlPath, { headers = {}, body = null, auth = key, raw = false } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body === null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)))
      const finalHeaders = { ...headers }
      if (auth) finalHeaders.authorization = `Bearer ${auth}`
      if (payload && !Object.keys(finalHeaders).some((name) => name.toLowerCase() === 'content-type')) finalHeaders['content-type'] = 'application/json'
      if (payload) finalHeaders['content-length'] = String(payload.length)
      const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers: finalHeaders }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('error', (error) => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), error: String(error) }))
        res.on('end', () => {
          const buffer = Buffer.concat(chunks)
          const contentType = String(res.headers['content-type'] || '')
          const result = { status: res.statusCode, headers: res.headers, body: buffer, text: buffer.toString('utf8'), contentType }
          if (!raw) {
            if (/text\/event-stream/i.test(contentType)) result.sse = parseSse(buffer)
            else { try { result.json = JSON.parse(result.text) } catch { result.json = null } }
          }
          resolve(result)
        })
      })
      req.on('error', reject)
      req.end(payload ?? undefined)
    })
  }

  return { home, db, proxy, manager, port, key, wire, upstreams, addUpstream, addPlatform, start, stop, request, handlers }
}

module.exports = { createHarness, nativeJson, nativeSse, parseSse, collectText, collectTools, freePort, listen, ROOT, MAIN }
