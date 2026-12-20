'use strict'

// Independent reference client/upstream for the complete 4 x 4 matrix.
// NO production encoder/decoder is used to construct or check expected wire data.
// The coding runner is an allowlisted host tool loop, NOT Claude Code or CC Switch.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { Readable } = require('node:stream')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { createHash } = require('node:crypto')

const PROTOCOLS = ['openai-chat', 'openai-responses', 'anthropic', 'gemini']
const PREFIX = { 'openai-chat': 'chat', 'openai-responses': 'responses', anthropic: 'claude', gemini: 'gemini' }
const MODEL = 'full-matrix-synthetic-model'
const LOCAL_KEY = 'full-matrix-local-only'
const UPSTREAM_KEY = 'full-matrix-upstream-only'
const SYSTEM = 'Use only the defined fixture tools. Keep IDs, schema, Unicode and every result exactly. 不接触真实配置。'
const PROMPT = 'Inspect the fixture and return the final answer. 北京 東京 𠮷 é\nsecond line'
const TEXT = 'Local fixture answer 北京 東京 𠮷 é\nverified'
const TOOL_TEXT = 'Run the local fixture tools. 北京 𠮷'
const INPUT_TOKENS = 12, OUTPUT_TOKENS = 5, CACHE_READ = 3, CACHE_WRITE = 2
const SOURCE_FILE = '计算器.cjs', CHECK_FILE = 'fixture-check.cjs'
const OLD_SOURCE = "'use strict'\nmodule.exports = (a, b) => a - b\n"
const NEW_SOURCE = "'use strict'\nmodule.exports = (a, b) => a + b\n"
const TEST_OUTPUT = 'FIXTURE_TEST_PASS 2+3=5; -2+2=0; 北京\n'
const CHECK_SOURCE = "'use strict'\nconst assert = require('node:assert/strict')\nconst sum = require('./计算器.cjs')\nassert.equal(sum(2, 3), 5)\nassert.equal(sum(-2, 2), 0)\nprocess.stdout.write('FIXTURE_TEST_PASS 2+3=5; -2+2=0; 北京\\n')\n"
const TOOLS = [
  { name: 'Lookup', description: 'Deterministic city lookup', parameters: { type: 'object', properties: { city: { type: 'string', enum: ['北京', '東京'] }, options: { type: 'object', properties: { units: { type: 'string', enum: ['metric'] }, tags: { type: 'array', items: { type: 'string' } } }, required: ['units', 'tags'], additionalProperties: false } }, required: ['city', 'options'], additionalProperties: false } },
  { name: 'Read', description: 'Read an allowlisted fixture file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } },
  { name: 'Write', description: 'Write the predetermined fixture repair', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } },
  { name: 'Test', description: 'Run only the fixed fixture check with Node', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } }
]
const LOOKUP_CALLS = [
  { id: 'call_opaque_A', name: 'Lookup', args: { city: '北京', options: { units: 'metric', tags: ['𠮷', 'é'] } } },
  { id: 'call_opaque_B', name: 'Lookup', args: { city: '東京', options: { units: 'metric', tags: ['β', 'line\nfeed'] } } }
]
const CODING_CALLS = [
  { id: 'call_read_opaque', name: 'Read', args: { path: SOURCE_FILE } },
  { id: 'call_write_opaque', name: 'Write', args: { path: SOURCE_FILE, content: NEW_SOURCE } },
  { id: 'call_test_opaque', name: 'Test', args: { path: CHECK_FILE } }
]
const clone = value => JSON.parse(JSON.stringify(value))
const hash = value => createHash('sha256').update(value).digest('hex')
const frame = (event, value) => `${event ? `event: ${event}\r\n` : ''}data: ${typeof value === 'string' ? value : JSON.stringify(value)}\r\n\r\n`
const immediate = () => new Promise(resolve => setImmediate(resolve))

function endpoint(protocol, stream = false, model = MODEL) {
  if (protocol === 'gemini') return `/v1beta/models/${encodeURIComponent(model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`
  return { 'openai-chat': '/v1/chat/completions', 'openai-responses': '/v1/responses', anthropic: '/v1/messages' }[protocol]
}
function clientHeaders(protocol, key = LOCAL_KEY) {
  return { 'content-type': 'application/json', ...(protocol === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : protocol === 'gemini' ? { 'x-goog-api-key': key } : { authorization: `Bearer ${key}` }) }
}

// History entries are built from ACTUAL parsed downstream calls and ACTUAL executed
// results. assertRequest compares the forwarded wire with a separate fixture plan.
function requestBody(protocol, stream, history = [], cacheHints = protocol === 'anthropic') {
  const tools = clone(TOOLS)
  let body
  if (protocol === 'openai-chat') {
    const messages = [{ role: 'system', content: SYSTEM }, { role: 'user', content: PROMPT }]
    for (const round of history) {
      messages.push({ role: 'assistant', content: round.text || null, tool_calls: round.calls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } })) })
      messages.push(...round.results.map(result => ({ role: 'tool', tool_call_id: result.id, content: result.text })))
    }
    body = { model: MODEL, messages, stream, max_completion_tokens: 256, temperature: 0.2, top_p: 0.8, tools: tools.map(fn => ({ type: 'function', function: fn })), tool_choice: 'auto', ...(stream ? { stream_options: { include_usage: true } } : {}) }
  } else if (protocol === 'openai-responses') {
    const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: PROMPT }] }]
    for (const round of history) {
      if (round.text) input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: round.text }] })
      input.push(...round.calls.map(call => ({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.args) })))
      input.push(...round.results.map(result => ({ type: 'function_call_output', call_id: result.id, output: result.text })))
    }
    body = { model: MODEL, instructions: SYSTEM, input, stream, max_output_tokens: 256, temperature: 0.2, top_p: 0.8, tools: tools.map(fn => ({ type: 'function', ...fn, strict: false })), tool_choice: 'auto' }
  } else if (protocol === 'anthropic') {
    const hint = { cache_control: { type: 'ephemeral', ttl: '1h' } }
    const messages = [{ role: 'user', content: [{ type: 'text', text: PROMPT, ...(cacheHints ? hint : {}) }] }]
    for (const round of history) {
      messages.push({ role: 'assistant', content: [...(round.text ? [{ type: 'text', text: round.text }] : []), ...round.calls.map(call => ({ type: 'tool_use', id: call.id, name: call.name, input: call.args }))] })
      messages.push({ role: 'user', content: round.results.map(result => ({ type: 'tool_result', tool_use_id: result.id, content: [{ type: 'text', text: result.text, ...(cacheHints ? { cache_control: { type: 'ephemeral', ttl: '5m' } } : {}) }], ...(cacheHints ? hint : {}) })) })
    }
    body = { model: MODEL, system: [{ type: 'text', text: SYSTEM, ...(cacheHints ? hint : {}) }], messages, stream, max_tokens: 256, temperature: 0.2, top_p: 0.8,
      tools: tools.map((fn, index) => ({ name: fn.name, description: fn.description, input_schema: fn.parameters, ...(cacheHints && index === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}) })), tool_choice: { type: 'auto' }, ...(cacheHints ? { cache_control: { type: 'ephemeral', ttl: '5m' } } : {}) }
  } else {
    const contents = [{ role: 'user', parts: [{ text: PROMPT }] }]
    for (const round of history) {
      contents.push({ role: 'model', parts: [...(round.text ? [{ text: round.text }] : []), ...round.calls.map(call => ({ functionCall: { id: call.id, name: call.name, args: call.args } }))] })
      contents.push({ role: 'user', parts: round.results.map(result => ({ functionResponse: { id: result.id, name: result.name, response: JSON.parse(result.text) } })) })
    }
    body = { systemInstruction: { parts: [{ text: SYSTEM }] }, contents, generationConfig: { maxOutputTokens: 256, temperature: 0.2, topP: 0.8 }, tools: [{ functionDeclarations: tools.map(fn => ({ name: fn.name, description: fn.description, parametersJsonSchema: fn.parameters })) }], toolConfig: { functionCallingConfig: { mode: 'AUTO' } } }
  }
  return clone(body)
}
function requestBytes(body) { return Buffer.from(`\n${JSON.stringify(body, null, 2)}\n`) }
function messageText(value) {
  if (typeof value === 'string') return value
  return (value || []).map(part => { assert(['text', 'input_text', 'output_text'].includes(part.type)); assert.equal(typeof part.text, 'string'); return part.text }).join('')
}
function inspectRequest(protocol, body) {
  const transcript = [], definitions = []
  let system, limits, choice
  const text = (role, value) => { const content = messageText(value); if (content) transcript.push({ role, kind: 'text', text: content }) }
  const call = (id, name, args) => transcript.push({ role: 'assistant', kind: 'call', id, name, args })
  const result = (id, value, name) => transcript.push({ role: 'tool', kind: 'result', id, text: messageText(value), ...(name ? { name } : {}) })
  if (protocol === 'openai-chat') {
    system = body.messages.filter(message => message.role === 'system' || message.role === 'developer').map(message => messageText(message.content)).join('\n\n')
    for (const message of body.messages) {
      if (['system', 'developer'].includes(message.role)) continue
      if (message.role === 'tool') result(message.tool_call_id, message.content)
      else {
        assert(['assistant', 'user'].includes(message.role)); text(message.role, message.content)
        for (const tool of message.tool_calls || []) { assert.equal(tool.type, 'function'); call(tool.id, tool.function.name, JSON.parse(tool.function.arguments)) }
      }
    }
    definitions.push(...(body.tools || []).map(tool => { assert.equal(tool.type, 'function'); return tool.function }))
    limits = [body.max_completion_tokens ?? body.max_tokens, body.temperature, body.top_p]; choice = body.tool_choice
    // Chat requires all tool results before the next conversational message.
    let pending = new Set()
    for (const message of body.messages) {
      if (message.role === 'assistant') {
        for (const tool of message.tool_calls || []) assert(tool.id.length <= 40, `OpenAI Chat tool_call.id exceeds 40 chars: ${tool.id}`)
      }
      if (message.role === 'tool') {
        assert(message.tool_call_id.length <= 40, `OpenAI Chat tool_call_id exceeds 40 chars: ${message.tool_call_id}`)
        assert(pending.delete(message.tool_call_id), 'Chat result is detached from its immediately preceding call group')
      } else { assert.equal(pending.size, 0, 'Chat history advanced before all parallel results'); pending = new Set((message.tool_calls || []).map(tool => tool.id)) }
    }
    assert.equal(pending.size, 0)
  } else if (protocol === 'openai-responses') {
    system = body.instructions
    for (const item of body.input) {
      if (item.type === 'function_call') call(item.call_id, item.name, JSON.parse(item.arguments))
      else if (item.type === 'function_call_output') result(item.call_id, item.output)
      else { assert(['assistant', 'user'].includes(item.role)); text(item.role, item.content) }
    }
    definitions.push(...(body.tools || []).map(tool => { assert.equal(tool.type, 'function'); assert(tool.strict === false || tool.strict === undefined); return { name: tool.name, description: tool.description, parameters: tool.parameters } }))
    limits = [body.max_output_tokens, body.temperature, body.top_p]; choice = body.tool_choice
  } else if (protocol === 'anthropic') {
    system = messageText(body.system)
    assert(body.messages.length > 0 && body.messages[0].role === 'user', 'Anthropic messages must start with user role')
    let prevRole = null
    let pendingToolUse = new Set()
    for (const message of body.messages) {
      assert(['assistant', 'user'].includes(message.role))
      assert.notEqual(message.role, prevRole, `Anthropic forbids consecutive ${message.role} messages`)
      prevRole = message.role
      if (typeof message.content === 'string') {
        assert.equal(pendingToolUse.size, 0, 'Anthropic assistant tool_use must be immediately followed by tool_result blocks')
        text(message.role, message.content)
      } else {
        let seenNonResult = false
        for (const block of message.content) {
          if (block.type === 'text') {
            assert(block.text.length > 0, 'Anthropic forbids empty text blocks')
            seenNonResult = true
            text(message.role, [block])
          } else if (block.type === 'tool_use') {
            assert.match(block.id, /^[a-zA-Z0-9_-]{1,64}$/, `Invalid Anthropic tool_use.id: ${block.id}`)
            pendingToolUse.add(block.id)
            call(block.id, block.name, block.input)
          } else {
            assert.equal(block.type, 'tool_result')
            assert.equal(message.role, 'user', 'tool_result must appear in user turn')
            assert.equal(seenNonResult, false, 'tool_result blocks must precede text/image blocks in user turn')
            assert.match(block.tool_use_id, /^[a-zA-Z0-9_-]{1,64}$/, `Invalid Anthropic tool_result.tool_use_id: ${block.tool_use_id}`)
            assert(pendingToolUse.delete(block.tool_use_id), `Anthropic tool_result ID ${block.tool_use_id} not matched to preceding assistant turn`)
            result(block.tool_use_id, block.content)
          }
        }
        if (message.role === 'user') assert.equal(pendingToolUse.size, 0, 'All parallel tool_use IDs must be answered in the single immediately following user turn')
      }
    }
    definitions.push(...(body.tools || []).map(tool => {
      assert.equal(tool.input_schema.type, 'object', 'Anthropic input_schema must specify type: object')
      return { name: tool.name, description: tool.description, parameters: tool.input_schema }
    }))
    limits = [body.max_tokens, body.temperature, body.top_p]; choice = body.tool_choice?.type
  } else {
    assert.equal(body.model, undefined); assert.equal(body.messages, undefined)
    system = body.systemInstruction.parts.map(part => part.text).join('\n\n')
    for (const content of body.contents) {
      assert(['model', 'user'].includes(content.role))
      for (const part of content.parts) {
        if (part.text !== undefined) text(content.role === 'model' ? 'assistant' : 'user', part.text)
        else if (part.functionCall) { const tool = part.functionCall; call(tool.id, tool.name, tool.args) }
        else {
          const tool = part.functionResponse
          assert(tool, 'Expected Gemini functionResponse'); assert.equal(typeof tool.name, 'string')
          assert(tool.response && !Array.isArray(tool.response) && typeof tool.response === 'object')
          result(tool.id, typeof tool.response.result === 'string' ? tool.response.result : JSON.stringify(tool.response), tool.name)
        }
      }
    }
    definitions.push(...(body.tools || []).flatMap(tool => tool.functionDeclarations).map(fn => ({ name: fn.name, description: fn.description, parameters: fn.parametersJsonSchema ?? fn.parameters })))
    limits = [body.generationConfig.maxOutputTokens, body.generationConfig.temperature, body.generationConfig.topP]; choice = body.toolConfig.functionCallingConfig.mode
  }
  return { transcript, definitions, system, limits, choice }
}
function expectedTranscript(history, gemini = false) {
  const transcript = [{ role: 'user', kind: 'text', text: PROMPT }]
  for (const round of history) {
    if (round.text) transcript.push({ role: 'assistant', kind: 'text', text: round.text })
    transcript.push(...round.calls.map(call => ({ role: 'assistant', kind: 'call', ...call })))
    transcript.push(...round.results.map(result => ({ role: 'tool', kind: 'result', id: result.id, text: result.text, ...(gemini ? { name: result.name } : {}) })))
  }
  return transcript
}
function assertRequest(call, { upstream, client, stream, body, history = [] }) {
  assert.equal(call.method, 'POST')
  assert.equal(call.path, `/${upstream}${endpoint(upstream, stream || upstream !== client)}`, 'Wrong upstream format/action')
  const keyHeader = upstream === 'anthropic' ? 'x-api-key' : upstream === 'gemini' ? 'x-goog-api-key' : 'authorization'
  assert.equal(call.headers[keyHeader], keyHeader === 'authorization' ? `Bearer ${UPSTREAM_KEY}` : UPSTREAM_KEY)
  for (const header of ['authorization', 'x-api-key', 'x-goog-api-key'].filter(header => header !== keyHeader)) assert.equal(call.headers[header], undefined, `Leaked client credential header ${header}`)
  if (upstream === 'anthropic') assert.equal(call.headers['anthropic-version'], '2023-06-01')
  assert.match(call.headers['content-type'], /application\/json/)
  const value = JSON.parse(call.body.toString('utf8'))
  if (upstream !== 'gemini') { assert.equal(value.model, MODEL); assert.equal(value.stream, stream || upstream !== client) }
  if (upstream === 'openai-chat' && (stream || upstream !== client)) assert.equal(value.stream_options.include_usage, true)
  const observed = inspectRequest(upstream, value)
  assert.equal(observed.system, SYSTEM); assert.deepEqual(observed.definitions, TOOLS, 'Schema/name/description changed')
  assert.deepEqual(observed.limits, [256, 0.2, 0.8], 'Parameters changed'); assert.equal(observed.choice, upstream === 'gemini' ? 'AUTO' : 'auto')
  assert.deepEqual(observed.transcript, expectedTranscript(history, upstream === 'gemini'), 'Forwarded history/result order or ID association changed')
  const callsById = new Map()
  for (const item of observed.transcript) {
    if (item.kind === 'call') { assert(!callsById.has(item.id), 'Duplicate history ID'); callsById.set(item.id, item) }
    if (item.kind === 'result') { assert(callsById.has(item.id), 'Unknown tool result ID'); if (upstream === 'gemini') assert.equal(item.name, callsById.get(item.id).name) }
  }
  if (upstream === client) assert.deepEqual(call.body, requestBytes(body), 'Native request must preserve original whitespace and bytes')
  else assert.equal(JSON.stringify(value).includes('cache_control'), false, 'Cache optimization hints must not leak to an incompatible upstream')
}

function usageBody(protocol) {
  if (protocol === 'anthropic') return { input_tokens: 7, output_tokens: OUTPUT_TOKENS, cache_read_input_tokens: CACHE_READ, cache_creation_input_tokens: CACHE_WRITE }
  if (protocol === 'openai-chat') return { prompt_tokens: INPUT_TOKENS, completion_tokens: OUTPUT_TOKENS, total_tokens: INPUT_TOKENS + OUTPUT_TOKENS, prompt_tokens_details: { cached_tokens: CACHE_READ } }
  if (protocol === 'openai-responses') return { input_tokens: INPUT_TOKENS, output_tokens: OUTPUT_TOKENS, total_tokens: INPUT_TOKENS + OUTPUT_TOKENS, input_tokens_details: { cached_tokens: CACHE_READ } }
  return { promptTokenCount: INPUT_TOKENS, candidatesTokenCount: OUTPUT_TOKENS, totalTokenCount: INPUT_TOKENS + OUTPUT_TOKENS, cachedContentTokenCount: CACHE_READ }
}
function responseBody(protocol, text = TEXT, calls = []) {
  const id = `reference_${protocol}`
  if (protocol === 'openai-chat') return { id, object: 'chat.completion', created: 1730000000, model: MODEL,
    choices: [{ index: 0, message: { role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls.map(call => ({ type: 'function', id: call.id, function: { name: call.name, arguments: JSON.stringify(call.args) } })) } : {}) }, finish_reason: calls.length ? 'tool_calls' : 'stop' }], usage: usageBody(protocol) }
  if (protocol === 'openai-responses') return { id, object: 'response', created_at: 1730000000, status: 'completed', model: MODEL, error: null, output: [
    ...(text ? [{ id: 'message_reference', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }] : []),
    ...calls.map((call, i) => ({ id: `function_item_${i}`, type: 'function_call', status: 'completed', call_id: call.id, name: call.name, arguments: JSON.stringify(call.args) }))
  ], usage: usageBody(protocol) }
  if (protocol === 'anthropic') return { id, type: 'message', role: 'assistant', model: MODEL, content: [...(text ? [{ type: 'text', text }] : []), ...calls.map(call => ({ type: 'tool_use', id: call.id, name: call.name, input: call.args }))], stop_reason: calls.length ? 'tool_use' : 'end_turn', stop_sequence: null, usage: usageBody(protocol) }
  return { responseId: id, modelVersion: MODEL, candidates: [{ index: 0, content: { role: 'model', parts: [...(text ? [{ text }] : []), ...calls.map(call => ({ functionCall: { id: call.id, name: call.name, args: call.args } }))] }, finishReason: 'STOP' }], usageMetadata: usageBody(protocol) }
}
function textParts(text) { const values = Array.from(text), boundary = Math.max(1, Math.floor(values.length / 2)); return [values.slice(0, boundary).join(''), values.slice(boundary).join('')].filter(Boolean) }

// Each of the four SSE references is hand-authored. nullable continuation metadata,
// parallel reversed deltas, late done suffixes and out-of-order Responses done items
// deliberately exercise behavior absent from an ordinary one-text happy path.
function streamFrames(protocol, text = TEXT, calls = [], { nullable = true } = {}) {
  const final = responseBody(protocol, text, calls), frames = []
  if (protocol === 'openai-chat') {
    const chunk = (delta, finish_reason = null) => frame('', { id: final.id, object: 'chat.completion.chunk', created: final.created, model: MODEL, choices: [{ index: 0, delta, finish_reason }] })
    frames.push(chunk({ role: 'assistant', content: '' }))
    for (const part of textParts(text)) frames.push(chunk({ content: part }))
    if (calls.length) {
      frames.push(chunk({ tool_calls: calls.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name.slice(0, 2), arguments: JSON.stringify(call.args).slice(0, 7) } })) }))
      frames.push(chunk({ tool_calls: [...calls].reverse().map(call => ({ index: calls.indexOf(call), ...(nullable ? { id: null, type: null } : {}), function: { name: call.name.slice(2), arguments: JSON.stringify(call.args).slice(7) } })) }))
      if (nullable) frames.push(chunk({ tool_calls: calls.map((call, index) => ({ index, id: null, type: null, function: { name: '', arguments: null } })) }))
    }
    frames.push(chunk({}, calls.length ? 'tool_calls' : 'stop'))
    frames.push(frame('', { id: final.id, object: 'chat.completion.chunk', created: final.created, model: MODEL, choices: [], usage: final.usage }))
    frames.push(frame('', '[DONE]'))
  } else if (protocol === 'anthropic') {
    const emit = (type, fields = {}) => frames.push(frame(type, { type, ...fields }))
    emit('message_start', { message: { ...final, content: [], stop_reason: null, usage: { ...final.usage, output_tokens: 0 } } })
    let offset = 0
    if (text) {
      emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      for (const part of textParts(text)) emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: part } })
      emit('content_block_stop', { index: 0 }); offset = 1
    }
    for (const [i, call] of calls.entries()) {
      const index = i + offset, args = JSON.stringify(call.args)
      emit('content_block_start', { index, content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} } })
      emit('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: args.slice(0, 7) } })
      emit('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: args.slice(7) } })
      emit('content_block_stop', { index })
    }
    emit('message_delta', { delta: { stop_reason: final.stop_reason, stop_sequence: null }, usage: final.usage })
    emit('message_stop')
  } else if (protocol === 'openai-responses') {
    let sequence = 0
    const emit = (type, fields = {}) => frames.push(frame(type, { type, sequence_number: sequence++, ...fields }))
    emit('response.created', { response: { ...final, status: 'in_progress', output: [], usage: null } })
    emit('response.in_progress', { response: { ...final, status: 'in_progress', output: [], usage: null } })
    for (const [index, item] of final.output.entries()) {
      emit('response.output_item.added', { output_index: index, item: { ...item, status: 'in_progress', ...(item.type === 'message' ? { content: [] } : { arguments: '' }) } })
      if (item.type === 'message') {
        emit('response.content_part.added', { item_id: item.id, output_index: index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
        for (const delta of textParts(text)) emit('response.output_text.delta', { item_id: item.id, output_index: index, content_index: 0, delta })
      } else emit('response.function_call_arguments.delta', { item_id: item.id, output_index: index, delta: item.arguments.slice(0, 7) })
    }
    // The completed argument suffix comes from done, NOT a delta. Items complete in
    // reverse order, but the final output is still ordered by output_index.
    for (const [index, item] of [...final.output.entries()].reverse()) {
      if (item.type === 'message') {
        emit('response.output_text.done', { item_id: item.id, output_index: index, content_index: 0, text })
        emit('response.content_part.done', { item_id: item.id, output_index: index, content_index: 0, part: item.content[0] })
      } else emit('response.function_call_arguments.done', { item_id: item.id, output_index: index, arguments: item.arguments })
      emit('response.output_item.done', { output_index: index, item })
    }
    emit('response.completed', { response: final })
  } else {
    const emit = (parts, done = false) => frames.push(frame('', { responseId: final.responseId, modelVersion: MODEL, candidates: [{ index: 0, content: { role: 'model', parts }, ...(done ? { finishReason: 'STOP' } : {}) }], ...(done ? { usageMetadata: final.usageMetadata } : {}) }))
    for (const part of textParts(text)) emit([{ text: part }])
    for (const call of calls) emit([{ functionCall: { id: call.id, name: call.name, args: call.args } }])
    emit([], true)
  }
  return frames
}
function splitBytes(buffer) {
  const cuts = new Set([1, 5, 11, Math.floor(buffer.length / 2)])
  // Split inside 3-byte and 4-byte UTF-8, JSON strings and SSE field names. The
  // in-memory source yields asynchronously so every cut reaches the parser.
  for (const codepoint of ['北', '𠮷', 'é']) {
    const index = buffer.indexOf(Buffer.from(codepoint)); if (index >= 0) { cuts.add(index + 1); cuts.add(index + 2) }
  }
  const points = [0, ...[...cuts].filter(n => n > 0 && n < buffer.length).sort((a, b) => a - b), buffer.length]
  return points.slice(1).map((end, i) => buffer.subarray(points[i], end))
}
function wireReply(protocol, { transport = 'json', text = TEXT, calls = [], fault = null } = {}) {
  let body = transport === 'sse' ? Buffer.from(streamFrames(protocol, text, calls).join('')) : requestBytes(responseBody(protocol, text, calls))
  let status = 200
  let contentType = transport === 'sse' ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8'
  if (fault === 'http-rate-limit') {
    status = 429; contentType = 'application/json; charset=utf-8'
    body = requestBytes(protocol === 'gemini' ? { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Synthetic rate limit' } } : { ...(protocol === 'anthropic' ? { type: 'error' } : {}), error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'Synthetic rate limit' } })
  } else if (fault === 'inband-error') {
    const detail = { message: 'Synthetic stream failure', type: 'api_error', code: 'fixture_failure' }
    const failure = protocol === 'anthropic' ? frame('error', { type: 'error', error: detail }) : protocol === 'openai-responses' ? frame('error', { type: 'error', ...detail }) : frame('', { error: detail })
    body = Buffer.from(streamFrames(protocol, 'partial 北京', []).slice(0, 2).join('') + failure)
    contentType = 'text/event-stream; charset=utf-8'
  } else if (fault === 'truncated-tool') {
    const frames = streamFrames(protocol, TOOL_TEXT, [LOOKUP_CALLS[0]])
    const index = frames.findIndex(value => /input_json_delta|function_call_arguments.delta|"tool_calls"|"functionCall"/.test(value))
    // Gemini calls are full JSON objects: truncate the frame itself, not after a
    // syntactically complete call. Other sources end after incomplete arguments.
    body = Buffer.from(frames.slice(0, index).join('') + (protocol === 'gemini' ? frames[index].slice(0, -11) : frames[index]))
    contentType = 'text/event-stream; charset=utf-8'
  } else if (fault === 'inband-error-json') {
    body = requestBytes(protocol === 'gemini' ? { error: { code: 500, status: 'INTERNAL', message: 'Synthetic JSON failure' } }
      : { ...(protocol === 'anthropic' ? { type: 'error' } : {}), error: { type: 'api_error', message: 'Synthetic JSON failure' } })
    contentType = 'application/json; charset=utf-8'
  } else if (fault === 'malformed-json') { body = Buffer.from('{"broken":'); contentType = 'application/json; charset=utf-8' }
  else if (fault === 'invalid-arguments-json') {
    const value = responseBody(protocol, TOOL_TEXT, [LOOKUP_CALLS[0]])
    if (protocol === 'openai-chat') value.choices[0].message.tool_calls[0].function.arguments = '{'
    else if (protocol === 'openai-responses') value.output.find(item => item.type === 'function_call').arguments = '{'
    else if (protocol === 'anthropic') value.content.find(item => item.type === 'tool_use').input = []
    else value.candidates[0].content.parts.find(item => item.functionCall).functionCall.args = []
    body = requestBytes(value); contentType = 'application/json; charset=utf-8'
  } else if (fault === 'chat-conflicting-id') {
    assert.equal(protocol, 'openai-chat')
    const frames = streamFrames(protocol, TOOL_TEXT, [LOOKUP_CALLS[0]])
    const i = frames.findIndex(value => value.includes('"id":null'))
    frames[i] = frames[i].replace('"id":null', '"id":"conflicting_id"')
    body = Buffer.from(frames.join('')); contentType = 'text/event-stream; charset=utf-8'
  } else if (fault === 'responses-terminal-mismatch') {
    assert.equal(protocol, 'openai-responses')
    const frames = streamFrames(protocol, TOOL_TEXT, [LOOKUP_CALLS[0]])
    const terminal = parseFrames(Buffer.from(frames.at(-1)))[0].body
    terminal.response.output.find(item => item.type === 'function_call').call_id = 'wrong_terminal_call_id'
    frames[frames.length - 1] = frame('response.completed', terminal)
    body = Buffer.from(frames.join('')); contentType = 'text/event-stream; charset=utf-8'
  }
  return { status, headers: { 'content-type': contentType, 'x-request-id': `full-reference-${protocol}`, 'x-fixture-wire': 'independent-reference-v1', 'cache-control': 'no-cache', ...(status === 429 ? { 'retry-after': '2' } : {}) }, body, chunks: splitBytes(body), transport: /text\/event-stream/.test(contentType) ? 'sse' : 'json' }
}
function parseFrames(buffer) {
  const raw = buffer.toString('utf8').replace(/\r\n/g, '\n')
  assert(raw.endsWith('\n\n'), 'Incomplete SSE frame at EOF')
  return raw.split('\n\n').filter(Boolean).flatMap(block => {
    const lines = block.split('\n'), data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n')
    if (!data) return []
    return [{ event: lines.find(line => line.startsWith('event:'))?.slice(6).trim() || '', data, body: data === '[DONE]' ? null : JSON.parse(data) }]
  })
}
function usageOf(protocol, body) {
  const value = protocol === 'gemini' ? body.usageMetadata : body.usage
  assert(value, 'Missing usage')
  if (protocol === 'anthropic') return { input: value.input_tokens + (value.cache_read_input_tokens || 0) + (value.cache_creation_input_tokens || 0), output: value.output_tokens, cached: value.cache_read_input_tokens || 0, written: value.cache_creation_input_tokens || 0 }
  if (protocol === 'openai-chat') { assert.equal(value.total_tokens, value.prompt_tokens + value.completion_tokens); return { input: value.prompt_tokens, output: value.completion_tokens, cached: value.prompt_tokens_details?.cached_tokens || 0 } }
  if (protocol === 'openai-responses') { assert.equal(value.total_tokens, value.input_tokens + value.output_tokens); return { input: value.input_tokens, output: value.output_tokens, cached: value.input_tokens_details?.cached_tokens || 0 } }
  assert.equal(value.totalTokenCount, value.promptTokenCount + value.candidatesTokenCount)
  return { input: value.promptTokenCount, output: value.candidatesTokenCount, cached: value.cachedContentTokenCount || 0 }
}
function contentOf(protocol, body) {
  let text, calls
  if (protocol === 'openai-chat') {
    assert.equal(body.object, 'chat.completion'); assert.equal(body.model, MODEL); assert.equal(body.choices.length, 1)
    const choice = body.choices[0]; assert.equal(choice.index, 0); assert.equal(choice.message.role, 'assistant')
    text = choice.message.content || ''; calls = (choice.message.tool_calls || []).map(call => { assert.equal(call.type, 'function'); return { id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments) } })
    assert.equal(choice.finish_reason, calls.length ? 'tool_calls' : 'stop')
  } else if (protocol === 'openai-responses') {
    assert.equal(body.object, 'response'); assert.equal(body.model, MODEL); assert.equal(body.status, 'completed')
    assert.equal(new Set(body.output.map(item => item.id)).size, body.output.length, 'Response item IDs must be unique')
    body.output.forEach(item => { assert.equal(item.status, 'completed'); assert.equal(typeof item.id, 'string') })
    text = body.output.filter(item => item.type === 'message').map(item => { assert.equal(item.role, 'assistant'); return item.content.map(part => { assert.equal(part.type, 'output_text'); return part.text }).join('') }).join('')
    calls = body.output.filter(item => item.type === 'function_call').map(call => ({ id: call.call_id, name: call.name, args: JSON.parse(call.arguments) }))
  } else if (protocol === 'anthropic') {
    assert.equal(body.type, 'message'); assert.equal(body.model, MODEL); assert.equal(body.role, 'assistant')
    text = body.content.filter(part => part.type === 'text').map(part => part.text).join('')
    calls = body.content.filter(part => part.type === 'tool_use').map(call => ({ id: call.id, name: call.name, args: call.input }))
    assert.equal(body.stop_reason, calls.length ? 'tool_use' : 'end_turn')
  } else {
    assert.equal(body.modelVersion, MODEL); assert.equal(body.candidates.length, 1); assert.equal(body.candidates[0].index, 0)
    assert.equal(body.candidates[0].finishReason, 'STOP'); assert.equal(body.candidates[0].content.role, 'model')
    const parts = body.candidates[0].content.parts
    text = parts.map(part => part.text || '').join(''); calls = parts.filter(part => part.functionCall).map(part => ({ id: part.functionCall.id, name: part.functionCall.name, args: part.functionCall.args }))
  }
  validateCalls(calls)
  return { text, calls, usage: usageOf(protocol, body) }
}
function validateCalls(calls) {
  assert.equal(new Set(calls.map(call => call.id)).size, calls.length, 'Duplicate call IDs')
  for (const call of calls) { assert.equal(typeof call.id, 'string'); assert(call.id); assert.equal(typeof call.name, 'string'); assert(call.name); assert(call.args && typeof call.args === 'object' && !Array.isArray(call.args), 'Tool arguments must be an object') }
}

// A strict independent downstream SSE client. It consumes actual proxy bytes and
// validates per-protocol completion/identity before anything can become executable.
function streamContent(protocol, buffer) {
  const frames = parseFrames(buffer), tools = new Map()
  let text = '', usage, terminal = 0, terminalBody, stopReason
  const begin = (index, id, name, args = '') => { assert(!tools.has(index), 'Repeated tool start'); tools.set(index, { id, name, arguments: args }) }
  if (protocol === 'openai-chat') {
    let done = false, id, model
    for (const f of frames) {
      if (f.data === '[DONE]') { assert.equal(terminal, 1); assert(!done); done = true; continue }
      assert(!done); const body = f.body; assert.equal(body.object, 'chat.completion.chunk')
      if (body.id) { id ||= body.id; assert.equal(body.id, id) }
      if (body.model) { model ||= body.model; assert.equal(body.model, MODEL); assert.equal(body.model, model) }
      if (body.usage) usage = usageOf(protocol, body)
      for (const choice of body.choices) {
        assert.equal(choice.index, 0)
        const delta = choice.delta
        if (delta.content) { assert.equal(terminal, 0); text += delta.content }
        for (const call of delta.tool_calls || []) {
          assert.equal(terminal, 0)
          if (!tools.has(call.index)) begin(call.index, call.id || '', '', '')
          const tool = tools.get(call.index)
          if (call.id) { if (tool.id) assert.equal(call.id, tool.id, 'Chat continuation changed ID'); tool.id = call.id }
          if (call.type != null) assert.equal(call.type, 'function')
          if (call.function.name != null) tool.name += call.function.name
          if (call.function.arguments != null) tool.arguments += call.function.arguments
        }
        if (choice.finish_reason != null) { assert.equal(terminal, 0); assert(choice.finish_reason); terminal++; stopReason = choice.finish_reason }
      }
    }
    assert(done, 'Chat lacks [DONE]'); assert.equal(stopReason, tools.size ? 'tool_calls' : 'stop')
  } else if (protocol === 'anthropic') {
    const open = new Map(); let started = false, finished = false, accumulatedUsage = {}
    for (const { event, body } of frames) {
      assert(!finished, 'Anthropic event after message_stop'); assert.equal(event, body.type)
      if (body.type === 'message_start') { assert(!started); started = true; assert.equal(body.message.model, MODEL); assert.equal(body.message.role, 'assistant'); accumulatedUsage = { ...body.message.usage } }
      else if (body.type === 'content_block_start') {
        assert(started); assert(!open.has(body.index)); open.set(body.index, body.content_block.type)
        if (body.content_block.type === 'tool_use') begin(body.index, body.content_block.id, body.content_block.name, Object.keys(body.content_block.input || {}).length ? JSON.stringify(body.content_block.input) : '')
        else { assert.equal(body.content_block.type, 'text'); text += body.content_block.text }
      } else if (body.type === 'content_block_delta') {
        assert(open.has(body.index), 'Anthropic unbound delta')
        if (body.delta.type === 'text_delta') { assert.equal(open.get(body.index), 'text'); text += body.delta.text }
        else { assert.equal(body.delta.type, 'input_json_delta'); assert.equal(open.get(body.index), 'tool_use'); tools.get(body.index).arguments += body.delta.partial_json }
      } else if (body.type === 'content_block_stop') assert(open.delete(body.index), 'Anthropic unbound stop')
      else if (body.type === 'message_delta') { assert.equal(open.size, 0); assert.equal(stopReason, undefined); stopReason = body.delta.stop_reason; accumulatedUsage = { ...accumulatedUsage, ...body.usage } }
      else if (body.type === 'message_stop') { assert(started); assert.equal(open.size, 0); terminal++; finished = true }
      else assert.equal(body.type, 'ping')
    }
    assert.equal(stopReason, tools.size ? 'tool_use' : 'end_turn'); usage = usageOf(protocol, { usage: accumulatedUsage })
  } else if (protocol === 'openai-responses') {
    const items = new Map(), completed = new Map(), parts = new Map(); let sequence = -1, responseId
    const bind = body => { const item = items.get(body.output_index); assert(item && !completed.has(body.output_index), 'Responses event outside open item'); if (body.item_id !== undefined) assert.equal(body.item_id, item.id); return item }
    for (const { event, body } of frames) {
      assert.equal(terminal, 0, 'Responses event after terminal'); assert.equal(event, body.type)
      assert(Number.isSafeInteger(body.sequence_number) && body.sequence_number > sequence, 'Responses sequence invalid'); sequence = body.sequence_number
      if (['response.created', 'response.in_progress'].includes(body.type)) { responseId ||= body.response.id; assert.equal(body.response.id, responseId); assert.equal(body.response.status, 'in_progress') }
      else if (body.type === 'response.output_item.added') {
        assert(!items.has(body.output_index)); assert.equal(body.item.status, 'in_progress'); items.set(body.output_index, body.item)
        if (body.item.type === 'function_call') begin(body.output_index, body.item.call_id, body.item.name, body.item.arguments || '')
        else assert.equal(body.item.type, 'message')
      } else if (body.type === 'response.content_part.added') {
        assert.equal(bind(body).type, 'message'); const key = `${body.output_index}:${body.content_index}`; assert(!parts.has(key)); assert.equal(body.part.type, 'output_text'); parts.set(key, { text: body.part.text, done: false, closed: false }); text += body.part.text
      } else if (body.type === 'response.output_text.delta') {
        bind(body); const part = parts.get(`${body.output_index}:${body.content_index}`); assert(part && !part.done && !part.closed); part.text += body.delta; text += body.delta
      } else if (body.type === 'response.output_text.done') {
        bind(body); const part = parts.get(`${body.output_index}:${body.content_index}`); assert(part && !part.done); assert(body.text.startsWith(part.text)); text += body.text.slice(part.text.length); part.text = body.text; part.done = true
      } else if (body.type === 'response.content_part.done') {
        bind(body); const part = parts.get(`${body.output_index}:${body.content_index}`); assert(part && part.done && !part.closed); assert.equal(body.part.text, part.text); part.closed = true
      } else if (body.type === 'response.function_call_arguments.delta') {
        bind(body); const tool = tools.get(body.output_index); assert(tool && !tool.done); tool.arguments += body.delta
      } else if (body.type === 'response.function_call_arguments.done') {
        bind(body); const tool = tools.get(body.output_index); assert(tool && !tool.done); assert(body.arguments.startsWith(tool.arguments)); tool.arguments = body.arguments; JSON.parse(tool.arguments); tool.done = true
      } else if (body.type === 'response.output_item.done') {
        const original = bind(body); assert.equal(body.item.id, original.id); assert.equal(body.item.status, 'completed')
        if (body.item.type === 'function_call') {
          const tool = tools.get(body.output_index); assert(tool.done); assert.equal(body.item.call_id, tool.id); assert.equal(body.item.name, tool.name); assert.equal(body.item.arguments, tool.arguments)
        } else {
          assert.equal(body.item.role, 'assistant')
          for (const [i, part] of body.item.content.entries()) { const state = parts.get(`${body.output_index}:${i}`); assert(state && state.closed); assert.equal(part.text, state.text) }
        }
        completed.set(body.output_index, body.item)
      } else if (body.type === 'response.completed') {
        assert.equal(completed.size, items.size); assert.equal(body.response.id, responseId)
        assert.deepEqual(body.response.output, [...completed.entries()].sort(([a], [b]) => a - b).map(([, item]) => item), 'Responses terminal differs from completed output items')
        terminalBody = body.response; terminal++
      } else assert.fail(`Unexpected Responses event ${body.type}`)
    }
    assert(terminalBody, 'Responses lacks completed response'); const final = contentOf(protocol, terminalBody)
    assert.equal(final.text, text, 'Responses incremental/final text inconsistent'); usage = final.usage
    const streamed = [...tools.values()].map(tool => ({ id: tool.id, name: tool.name, args: JSON.parse(tool.arguments) }))
    assert.deepEqual(final.calls, streamed, 'Responses incremental/final tool association inconsistent')
  } else {
    let id
    for (const { body } of frames) {
      assert.equal(terminal, 0, 'Gemini content after terminal')
      if (body.responseId) { id ||= body.responseId; assert.equal(body.responseId, id) }
      if (body.modelVersion) assert.equal(body.modelVersion, MODEL)
      assert.equal(body.candidates.length, 1)
      const candidate = body.candidates[0]; assert.equal(candidate.index, 0)
      if (candidate.content) { assert.equal(candidate.content.role, 'model'); for (const part of candidate.content.parts) {
        if (part.text !== undefined) text += part.text
        else { assert(part.functionCall); const call = part.functionCall; begin(tools.size, call.id, call.name, JSON.stringify(call.args)); assert.equal(part.thoughtSignature, undefined) }
      } }
      if (candidate.finishReason) { assert.equal(candidate.finishReason, 'STOP'); terminal++; usage = usageOf(protocol, body) }
    }
  }
  assert.equal(terminal, 1, 'Exactly one valid completion terminal required')
  const calls = [...tools.values()].map(tool => ({ id: tool.id, name: tool.name, args: JSON.parse(tool.arguments || '{}') }))
  validateCalls(calls); assert(usage, 'SSE final usage missing')
  return { text, calls, usage, frames: frames.length }
}
function assertNative(result, reply, originalRequest, call) {
  assert.equal(result.status, reply.status); assert.deepEqual(result.body, reply.body, 'Native response bytes changed')
  for (const name of ['content-type', 'x-request-id', 'x-fixture-wire', 'cache-control', ...(reply.status === 429 ? ['retry-after'] : [])]) assert.equal(result.headers[name], reply.headers[name], `Native response header ${name} changed`)
  assert.deepEqual(call.body, originalRequest, 'Native request bytes changed')
}
function assertSuccess(result, { upstream, client, stream, text, calls, reply, body, history }) {
  assert.equal(result.status, 200, result.body.toString('utf8')); assert.equal(result.calls.length, 1, 'Expected one upstream attempt')
  assertRequest(result.calls[0], { upstream, client, stream, body, history })
  if (upstream === client) assertNative(result, reply, requestBytes(body), result.calls[0])
  assert.match(result.headers['content-type'], stream ? /text\/event-stream/ : /application\/json/)
  const content = stream ? streamContent(client, result.body) : contentOf(client, JSON.parse(result.body.toString('utf8')))
  assert.equal(content.text, text, 'Exact Unicode text changed'); assert.deepEqual(content.calls, calls, 'Call IDs/names/parameters changed')
  assert.deepEqual([content.usage.input, content.usage.output, content.usage.cached], [INPUT_TOKENS, OUTPUT_TOKENS, CACHE_READ], 'Usage/cache read counters changed')
  if (client === 'anthropic') assert.equal(content.usage.written || 0, upstream === 'anthropic' ? CACHE_WRITE : 0, 'Cache creation breakdown must not be invented')
  if (result.log) { assert.equal(result.log.statusCode, 200); assert.equal(result.log.error, null); assert.equal(result.log.promptTokens, INPUT_TOKENS); assert.equal(result.log.completionTokens, OUTPUT_TOKENS); assert.equal(result.log.format, client); assert.equal(result.log.upstreamProtocol, upstream) }
  return content
}

async function createWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keyhide-full-client-tools-'))
  try { await fs.writeFile(path.join(root, SOURCE_FILE), OLD_SOURCE); await fs.writeFile(path.join(root, CHECK_FILE), CHECK_SOURCE) }
  catch (error) { await fs.rm(root, { recursive: true, force: true }); throw error }
  return root
}
async function executeApproved(call, approved, root) {
  assert.deepEqual(call, approved, 'Refuse an unapproved model command or changed arguments')
  assert([SOURCE_FILE, CHECK_FILE].includes(call.args.path), 'Only two fixed fixture paths can be used')
  const filename = path.join(root, call.args.path), stat = await fs.lstat(filename)
  assert(stat.isFile() && !stat.isSymbolicLink(), 'Never follow a fixture symlink')
  let value
  if (call.name === 'Read') { assert.equal(call.args.path, SOURCE_FILE); const content = await fs.readFile(filename, 'utf8'); assert.equal(content, OLD_SOURCE); value = { path: SOURCE_FILE, content } }
  else if (call.name === 'Write') { assert.equal(call.args.path, SOURCE_FILE); assert.equal(call.args.content, NEW_SOURCE); await fs.writeFile(filename, call.args.content); assert.equal(await fs.readFile(filename, 'utf8'), NEW_SOURCE); value = { path: SOURCE_FILE, written: true, bytes: Buffer.byteLength(NEW_SOURCE) } }
  else {
    assert.equal(call.name, 'Test'); assert.equal(call.args.path, CHECK_FILE); assert.equal(await fs.readFile(filename, 'utf8'), CHECK_SOURCE)
    // This is a fixed trusted script, never a model-supplied shell string. Avoid
    // inherited Node injection settings, which could change the allowlisted tool.
    const environment = { ...process.env }; delete environment.NODE_OPTIONS; delete environment.NODE_PATH
    const executed = await promisify(execFile)(process.execPath, [filename], { cwd: root, env: environment, timeout: 5000, maxBuffer: 32768, windowsHide: true, shell: false })
    assert.equal(executed.stderr, ''); assert.equal(executed.stdout, TEST_OUTPUT)
    value = { path: CHECK_FILE, exitCode: 0, stdout: executed.stdout, stderr: executed.stderr }
  }
  return { id: call.id, name: call.name, text: JSON.stringify(value) }
}
function expectedResult(call) {
  if (call.name === 'Lookup') return { id: call.id, name: call.name, text: JSON.stringify({ city: call.args.city, condition: call.args.city === '北京' ? 'sunny' : 'rain', tag: '𠮷 é' }) }
  if (call.name === 'Read') return { id: call.id, name: call.name, text: JSON.stringify({ path: SOURCE_FILE, content: OLD_SOURCE }) }
  if (call.name === 'Write') return { id: call.id, name: call.name, text: JSON.stringify({ path: SOURCE_FILE, written: true, bytes: Buffer.byteLength(NEW_SOURCE) }) }
  return { id: call.id, name: call.name, text: JSON.stringify({ path: CHECK_FILE, exitCode: 0, stdout: TEST_OUTPUT, stderr: '' }) }
}

// Matrix scenario names are the evidence contract shared by memory and Electron.
function scenarioNames(upstream, client) {
  const names = ['conversation/json', 'conversation/sse', 'single-tool/json', 'single-tool/sse', 'parallel-tools/json', 'parallel-tools/sse', 'coding/json', 'coding/sse',
    'http-error/json', 'http-error/sse', 'inband-error/json', 'inband-error/sse', 'truncated-tool/json', 'truncated-tool/sse', 'malformed-json/json', 'malformed-json/sse', 'invalid-arguments/json', 'invalid-arguments/sse', 'invalid-history-arguments/json', 'unsupported-history/json', 'unsupported-control/sse']
  if (upstream !== client) names.push('single-tool/json-from-sse', 'coding/json-from-sse', 'single-tool/sse-from-json', 'coding/sse-from-json')
  if (upstream === 'openai-chat') names.push('chat-nullable/sse', 'chat-conflicting-id/json', 'chat-conflicting-id/sse')
  if (upstream === 'openai-responses') names.push('responses-terminal-mismatch/json', 'responses-terminal-mismatch/sse')
  if (client === 'anthropic') names.push('invalid-cache-hint/json', 'unsupported-server-tool/json')
  return names
}
function unsupportedBody(client, control, stream) {
  const body = requestBody(client, stream)
  if (client === 'anthropic') {
    if (control) { body.container = 'cntr_synthetic_stateful' }
    else body.messages.push({ role: 'assistant', content: [{ type: 'server_tool_use', id: 'srv_synthetic', name: 'web_search', input: { query: 'synthetic' } }] })
  } else if (client === 'openai-chat') {
    if (control) body.web_search_options = { search_context_size: 'medium' }
    else body.messages.push({ role: 'assistant', content: '', audio: { id: 'audio_synthetic' } })
  } else if (client === 'openai-responses') {
    if (control) body.previous_response_id = 'resp_state_on_supplier'
    else body.input.push({ type: 'web_search_call', id: 'ws_synthetic', status: 'completed', action: { type: 'search', query: 'synthetic' } })
  } else {
    if (control) body.cachedContent = 'cachedContents/synthetic-local-only'
    else body.contents.push({ role: 'model', parts: [{ executableCode: { language: 'PYTHON', code: 'print(1)' } }] })
  }
  return body
}
function errorEvidence(result, reply, client, upstream, fault) {
  if (client === upstream) {
    assert.equal(result.calls.length, 1); assertNative(result, reply, result.originalRequest, result.calls[0])
    if (fault === 'http-rate-limit') assert.equal(result.status, 429)
    if (result.log && (fault === 'http-rate-limit' || fault.startsWith('inband-error'))) {
      assert(result.log.statusCode >= 400, 'Native in-band error accounting must not mark HTTP 200 as model success')
      assert(result.log.error, 'Native error accounting must keep an error detail')
    }
    // Native bytes are intentionally opaque. Check raw preservation, but NEVER
    // describe the gateway as semantically validating native malformed/truncated
    // tools. A strict client refuses them before the host runner executes anything.
    if (!['http-rate-limit', 'inband-error', 'responses-terminal-mismatch'].includes(fault)) assert.throws(() => reply.transport === 'sse' ? streamContent(client, result.body) : contentOf(client, JSON.parse(result.body)), 'Independent native client must reject malformed/incomplete generation')
    if (fault === 'responses-terminal-mismatch') assert.throws(() => streamContent(client, result.body), /terminal|inconsistent|differs/)
    return 'native-opaque-preserved; no host tool executed'
  }
  if (fault === 'http-rate-limit') { assert.equal(result.status, 429); assert.equal(result.headers['retry-after'], '2'); assert(result.body.toString('utf8').includes('Synthetic rate limit')) }
  else if (!/text\/event-stream/.test(result.headers['content-type'] || '')) assert(result.status >= 400, 'Bad upstream was reported as successful JSON')
  else {
    const raw = result.body.toString('utf8')
    assert(raw.includes('error') || raw.includes('failure'), 'Failed SSE lacks an explicit error')
    const frames = parseFrames(result.body)
    if (client === 'openai-chat') { assert(!frames.some(f => f.data === '[DONE]'), 'Failure synthesized Chat completion'); assert(!frames.some(f => f.body?.choices?.some(choice => choice.finish_reason === 'stop' || choice.finish_reason === 'tool_calls')), 'Failure emitted a successful Chat finish') }
    if (client === 'anthropic') assert(!frames.some(f => f.body?.type === 'message_stop'), 'Failure synthesized Anthropic message_stop')
    if (client === 'openai-responses') assert(!frames.some(f => f.body?.type === 'response.completed'), 'Failure synthesized Responses completed')
    if (client === 'gemini') assert(!frames.some(f => f.body?.candidates?.some(candidate => candidate.finishReason === 'STOP')), 'Failure synthesized Gemini STOP')
  }
  if (result.log) { assert(result.log.statusCode >= 400, 'Failure accounting marked successful'); assert(result.log.error, 'Failure log error missing') }
  return 'explicit-conversion-error; no host tool executed'
}
async function runScenario({ send, upstream, client, name }) {
  const stream = /\/sse(?:-from-json)?$/.test(name)
  const transport = name.endsWith('sse-from-json') ? 'json' : name.endsWith('json-from-sse') || stream ? 'sse' : 'json'
  const record = { name, upstream, downstream: client, clientStream: stream, status: 'passed', requestCount: 0, rounds: [], assertions: [], limitation: null }
  let workspace
  const issue = async (body, reply, history, expected) => {
    const result = await send({ upstream, client, stream, body: requestBytes(body), reply })
    result.originalRequest = requestBytes(body); record.requestCount += result.calls.length
    record.rounds.push({ responseStatus: result.status, upstreamRequests: result.calls.length, requestSha256: hash(requestBytes(body)), upstreamRequestSha256: result.calls[0] ? hash(result.calls[0].body) : null, responseSha256: hash(result.body), responseBytes: result.body.length, upstreamWire: reply.transport, upstreamFixtureChunkSizes: reply.chunks.map(chunk => chunk.length), ...(result.observedHttpChunks ? { downstreamHttpChunkSizes: result.observedHttpChunks } : {}) })
    return expected ? assertSuccess(result, { upstream, client, stream, body, reply, history, ...expected }) : result
  }
  try {
    if (/^(conversation|single-tool|parallel-tools|coding|chat-nullable)\//.test(name)) {
      const plannedRounds = name.startsWith('conversation') ? [] : name.startsWith('coding') ? CODING_CALLS.map(call => [call]) : [name.startsWith('parallel') ? LOOKUP_CALLS : [LOOKUP_CALLS[0]]]
      const actualHistory = [], expectedHistory = []
      if (name.startsWith('coding')) workspace = await createWorkspace()
      for (const calls of plannedRounds) {
        const body = requestBody(client, stream, actualHistory)
        const actual = await issue(body, wireReply(upstream, { transport, text: TOOL_TEXT, calls }), expectedHistory, { text: TOOL_TEXT, calls })
        // Reverse parallel results of the SAME tool name. IDs, never FIFO/name,
        // must preserve which result belongs to which call on the next request.
        const results = []
        for (const call of [...actual.calls].reverse()) {
          const approved = calls.find(expected => expected.id === call.id); assert(approved)
          results.push(workspace ? await executeApproved(call, approved, workspace) : expectedResult(call))
        }
        const plannedResults = [...calls].reverse().map(expectedResult)
        assert.deepEqual(results, plannedResults, 'Host results changed before forwarding')
        actualHistory.push({ text: actual.text, calls: actual.calls, results })
        expectedHistory.push({ text: TOOL_TEXT, calls: clone(calls), results: plannedResults })
      }
      await issue(requestBody(client, stream, actualHistory), wireReply(upstream, { transport, text: TEXT }), expectedHistory, { text: TEXT, calls: [] })
      record.assertions.push('exact-text', 'function-schema', 'generation-parameters', 'usage-and-cache-read', 'native-byte-and-header-preservation-or-converted-protocol', 'UTF8-byte-fragments')
      if (plannedRounds.length) record.assertions.push('parsed-client-tool-calls', 'actual-tool-result-forwarded-next-round', 'final-answer-after-tools')
      if (name.startsWith('parallel')) record.assertions.push('same-name-parallel-calls', 'reversed-results-ID-binding')
      if (workspace) {
        assert.equal(await fs.readFile(path.join(workspace, SOURCE_FILE), 'utf8'), NEW_SOURCE)
        record.assertions.push('temporary-workspace-Read', 'allowlisted-Write-content', 'fixed-Node-test-output', 'three-results-in-final-history')
        record.workspace = { kind: 'temporary-removed', sourceSha256: hash(NEW_SOURCE), testStdoutSha256: hash(TEST_OUTPUT), testExitCode: 0 }
        record.limitation = 'Allowlisted host agent/tool loop, not actual Claude Code or CC Switch'
      }
      if (client === 'anthropic') { record.assertions.push('legal-ephemeral-system-tool-message-result-cache-hints'); record.cacheHintContract = upstream === client ? 'raw-hints-preserved' : 'validated-then-omitted; no target cache-hit/TTL guarantee' }
      if (upstream === 'openai-chat' && transport === 'sse') record.assertions.push('nullable-ID-type-name-arguments-continuations')
      if (upstream === 'openai-responses' && transport === 'sse') record.assertions.push('done-only-argument-suffix', 'out-of-order-output-item-done', 'final-output-consistency')
    } else if (/^(unsupported-history|unsupported-control|unsupported-server-tool|invalid-cache-hint|invalid-history-arguments)\//.test(name)) {
      const strictlyInvalid = name.startsWith('invalid-history') || name.startsWith('invalid-cache')
      let body
      if (name.startsWith('invalid-history')) body = requestBody(client, stream, [{ text: TOOL_TEXT, calls: [{ ...LOOKUP_CALLS[0], args: [] }], results: [expectedResult(LOOKUP_CALLS[0])] }])
      else if (name.startsWith('invalid-cache')) { body = requestBody(client, stream); body.system[0].cache_control.ttl = 123 }
      else if (name.startsWith('unsupported-server')) {
        body = requestBody(client, stream)
        body.messages.push({ role: 'assistant', content: [{ type: 'server_tool_use', id: 'srv_synthetic', name: 'web_search', input: { query: 'synthetic' } }] })
      } else body = unsupportedBody(client, name.startsWith('unsupported-control'), stream)
      const reply = wireReply(upstream, { transport, text: TEXT }), result = await issue(body, reply)
      if (upstream === client) {
        assert.equal(result.calls.length, 1); assert.equal(result.status, 200); assertNative(result, reply, requestBytes(body), result.calls[0])
        record.limitation = 'Native opaque semantics are preserved, not equivalently converted'
      } else if (strictlyInvalid) {
        assert.equal(result.calls.length, 0, 'Malformed client request reached upstream'); assert.equal(result.status, 400, result.body.toString()); assert(result.body.toString().includes('error'))
        record.limitation = 'Malformed cross-protocol input; rejected before upstream'
      } else {
        assert.equal(result.calls.length, 1, 'Gracefully degraded cross-protocol request must reach upstream'); assert.equal(result.status, 200, result.body.toString())
        const parsed = stream ? streamContent(client, result.body) : contentOf(client, JSON.parse(result.body.toString('utf8')))
        assert.equal(parsed.text, TEXT)
        record.limitation = 'Vendor-specific history/control degraded cleanly across protocols'
      }
      record.assertions.push(strictlyInvalid ? 'malformed-input-rejected-or-native-raw-preserved' : 'vendor-semantics-gracefully-degraded-or-native-preserved')
    } else {
      const fault = name.startsWith('http-error') ? 'http-rate-limit' : name.startsWith('inband') ? (stream ? 'inband-error' : 'inband-error-json') : name.startsWith('truncated') ? 'truncated-tool' : name.startsWith('invalid-arguments') ? 'invalid-arguments-json' : name.startsWith('chat-conflicting') ? 'chat-conflicting-id' : name.startsWith('responses-terminal') ? 'responses-terminal-mismatch' : 'malformed-json'
      const body = requestBody(client, stream), reply = wireReply(upstream, { transport, fault })
      const result = await issue(body, reply)
      if (result.calls[0]) assertRequest(result.calls[0], { upstream, client, stream, body })
      record.limitation = errorEvidence(result, reply, client, upstream, fault)
      record.assertions.push('error-or-truncation-does-not-forge-success', 'no-host-tool-execution')
    }
    return record
  } catch (error) {
    error.matrixEvidence = { ...record, status: 'failed', failure: { name: error.name, message: error.message, stack: error.stack } }
    throw error
  } finally { if (workspace) await fs.rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
}

async function createInjectionFixture() {
  const Fastify = require('fastify')
  const { loadBackend } = require('./load-backend.cjs')
  const root = path.resolve(__dirname, '..')
  const transport = loadBackend()(path.join(root, 'upstream/http.ts'))
  const data = { proxy: { maskedApiKey: LOCAL_KEY, timeout: 5000, logRequests: true, maxLogs: 2000, cors: false, host: '127.0.0.1', port: 0 },
    settings: { routeMode: 'auto', defaultPlatformId: null, enableModelAliases: false, keyErrorPolicy: 'ignore' }, logs: [], platforms: PROTOCOLS.map(protocol => ({ id: `full_${protocol}`, name: `Synthetic ${protocol}`, enabled: true, upstreamProtocol: protocol, type: protocol === 'anthropic' ? 'anthropic' : 'openai', baseUrl: `http://127.0.0.1:1/${protocol}`, customHeaders: {}, modelAliases: [], models: [MODEL], strategy: 'priority', keys: [{ id: `key_${protocol}`, key: UPSTREAM_KEY, label: 'Synthetic only', status: 'active', priority: 0, weight: 1, quotaLimit: 0, quotaUsed: 0, requestCount: 0, errorStreak: 0, lastError: null, lastUsedAt: null }] })) }
  let app, current, settled
  const database = { loadData: () => data, addLog: log => { data.logs.unshift(log) }, updateKeyStatus: (platformId, keyId, patch) => { const platform = data.platforms.find(p => p.id === platformId), i = platform.keys.findIndex(k => k.id === keyId); platform.keys[i] = { ...platform.keys[i], ...patch } }, updatePlatformModels() {}, setProxyRunning() {}, setProxyStarting() {}, flushData() {} }
  const load = loadBackend({ './database': database, '../database': database, './upstream/http': { ...transport, async openUpstream(method, target, headers, body) {
    assert(current, 'Unexpected upstream call'); assert.equal(target.hostname, '127.0.0.1', 'Refuse any non-loopback target')
    current.calls.push({ method, path: target.pathname + target.search, headers, body: Buffer.from(body) })
    async function* fragmented() { for (const chunk of current.reply.chunks) { yield chunk; await immediate() } }
    const response = Readable.from(fragmented()); response.statusCode = current.reply.status; response.headers = current.reply.headers; response.complete = false
    response.once('end', () => { response.complete = true })
    return { response, release() {} }
  } }, fastify: options => { app = Fastify(options); app.listen = async () => 'full-matrix-injection-only'; return app } })
  const proxy = load(path.join(root, 'proxy-server.ts'))
  proxy.setEmitCallbacks(() => {}, () => {}, () => settled?.())
  assert.equal((await proxy.startProxy()).success, true)
  return {
    async send({ upstream, client, stream, body, reply }) {
      assert.equal(current, undefined, 'Matrix fixture requests must be serial')
      current = { reply, calls: [] }; const accounting = new Promise(resolve => { settled = resolve })
      let timer
      try {
        const response = await app.inject({ method: 'POST', url: `/full_${upstream}/${PREFIX[client]}${endpoint(client, stream)}`, headers: clientHeaders(client), payload: body })
        await Promise.race([accounting, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Matrix accounting did not settle')), 6000) })])
        await immediate()
        return { status: response.statusCode, headers: response.headers, body: response.rawPayload, calls: current.calls, log: data.logs[0] }
      } finally { clearTimeout(timer); current = undefined; settled = undefined }
    },
    async close() { await proxy.stopProxy() }
  }
}

module.exports = { PROTOCOLS, PREFIX, MODEL, LOCAL_KEY, UPSTREAM_KEY, SOURCE_FILE, NEW_SOURCE, TEST_OUTPUT, SYSTEM, PROMPT, TEXT, TOOL_TEXT, TOOLS, LOOKUP_CALLS, CODING_CALLS,
  endpoint, clientHeaders, requestBody, requestBytes, inspectRequest, assertRequest, responseBody, streamFrames, splitBytes, wireReply, parseFrames, contentOf, streamContent, scenarioNames, runScenario, createInjectionFixture, hash }
