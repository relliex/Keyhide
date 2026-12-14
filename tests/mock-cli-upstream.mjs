import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PROTOCOLS = ['openai-chat', 'openai-responses', 'anthropic', 'gemini']
export const MODEL = 'claude-sonnet-4-5'
export const PLAIN_PROMPT = 'KEYHIDE_PLAIN: Reply with LOCAL_CHAT_OK 中文 only. This is an isolated localhost test.'
export const PLAIN_ANSWER = 'LOCAL_CHAT_OK 中文'
export const CODING_PROMPT = 'KEYHIDE_CODING: In this isolated coding directory, read math.cjs, change its sum implementation from subtraction to addition using Edit, use Write to create notes.txt containing exactly "written by Claude 中文\\n", then run exactly "node coding-test.cjs" using Bash. After the test passes reply with LOCAL_CODING_OK. Use only Read, Edit, Write and that fixed Bash command.'
export const FINAL_ANSWER = 'LOCAL_CODING_OK'
export const INITIAL_MATH = 'module.exports = { sum: (a, b) => a - b };\n'
export const FINAL_MATH = 'module.exports = { sum: (a, b) => a + b };\n'
export const NOTES = 'written by Claude 中文\n'

export const TOOL_PLAN = [
  { id: 'toolu_local_read', name: 'Read', input: { file_path: 'math.cjs' } },
  { id: 'toolu_local_edit', name: 'Edit', input: { file_path: 'math.cjs', old_string: 'a - b', new_string: 'a + b', replace_all: false } },
  { id: 'toolu_local_write', name: 'Write', input: { file_path: 'notes.txt', content: NOTES } },
  { id: 'toolu_local_bash', name: 'Bash', input: { command: 'node coding-test.cjs', description: 'Test addition and isolated environment', timeout: 10000 } },
]

// Independent fixtures, not Keyhide or CC Switch codecs. This server is a scripted supplier,
// never a substitute for a real downstream client or for CC Switch itself.
export function detectRequestProtocol(pathname) {
  if (pathname.endsWith('/v1/messages')) return 'anthropic'
  if (pathname.endsWith('/v1/chat/completions')) return 'openai-chat'
  if (pathname.endsWith('/v1/responses')) return 'openai-responses'
  if (/\/v1(?:beta)?\/models\/[^/:]+:(?:streamGenerateContent|generateContent)$/.test(pathname)) return 'gemini'
  return null
}

export function toolResults(protocol, body) {
  switch (protocol) {
    case 'anthropic': return (body.messages || []).flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === 'tool_result') : []).map(block => ({ id: block.tool_use_id, text: JSON.stringify(block.content), error: !!block.is_error }))
    case 'openai-chat': return (body.messages || []).filter(message => message.role === 'tool').map(message => ({ id: message.tool_call_id, text: JSON.stringify(message.content), error: false }))
    case 'openai-responses': return (Array.isArray(body.input) ? body.input : []).filter(item => item.type === 'function_call_output').map(item => ({ id: item.call_id, text: JSON.stringify(item.output), error: false }))
    case 'gemini': return (body.contents || []).flatMap(item => item.parts || []).filter(part => part.functionResponse).map(part => ({ id: part.functionResponse.id, name: part.functionResponse.name, text: JSON.stringify(part.functionResponse.response), error: !!part.functionResponse.response?.is_error }))
    default: throw Error('Unsupported scripted protocol')
  }
}

function declaredTools(protocol, body) {
  switch (protocol) {
    case 'anthropic': return (body.tools || []).map(tool => ({ name: tool.name, schema: tool.input_schema }))
    case 'openai-chat': return (body.tools || []).map(tool => ({ name: tool.function?.name, schema: tool.function?.parameters }))
    case 'openai-responses': return (body.tools || []).map(tool => ({ name: tool.name, schema: tool.parameters }))
    case 'gemini': return (body.tools || []).flatMap(tool => tool.functionDeclarations || tool.function_declarations || []).map(tool => ({ name: tool.name, schema: tool.parameters || tool.parametersJsonSchema }))
  }
}

function data(value, event) { return `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(value)}\n\n` }
function anthropicMessage(model, choice) {
  return { id: 'msg_local_cli', type: 'message', role: 'assistant', model,
    content: choice.tool ? [{ type: 'tool_use', id: choice.tool.id, name: choice.tool.name, input: choice.tool.input }] : [{ type: 'text', text: choice.text }],
    stop_reason: choice.tool ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 7, output_tokens: 5 } }
}

export function scriptedResponse(protocol, model, choice, stream) {
  if (protocol === 'anthropic') {
    const message = anthropicMessage(model, choice)
    if (!stream) return JSON.stringify(message)
    let wire = data({ type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 7, output_tokens: 0 } } }, 'message_start')
    const block = message.content[0]
    wire += data({ type: 'content_block_start', index: 0, content_block: choice.tool ? { ...block, input: {} } : { type: 'text', text: '' } }, 'content_block_start')
    const text = choice.tool ? JSON.stringify(choice.tool.input) : choice.text
    for (let index = 0; index < text.length; index += 13) wire += data({ type: 'content_block_delta', index: 0, delta: choice.tool ? { type: 'input_json_delta', partial_json: text.slice(index, index + 13) } : { type: 'text_delta', text: text.slice(index, index + 13) } }, 'content_block_delta')
    wire += data({ type: 'content_block_stop', index: 0 }, 'content_block_stop')
    wire += data({ type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } }, 'message_delta')
    return wire + data({ type: 'message_stop' }, 'message_stop')
  }
  if (protocol === 'openai-chat') {
    const tool = choice.tool && { id: choice.tool.id, type: 'function', function: { name: choice.tool.name, arguments: JSON.stringify(choice.tool.input) } }
    const message = { role: 'assistant', content: choice.text || null, ...(tool ? { tool_calls: [tool] } : {}) }
    const common = { id: 'chatcmpl_local_cli', object: 'chat.completion', created: 1, model }
    const usage = { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 }
    if (!stream) return JSON.stringify({ ...common, choices: [{ index: 0, message, finish_reason: tool ? 'tool_calls' : 'stop' }], usage })
    const chunk = (delta, finish_reason = null, usageExtra = {}) => data({ ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }], ...usageExtra })
    let wire = chunk({ role: 'assistant' })
    if (tool) {
      wire += chunk({ tool_calls: [{ index: 0, ...tool, function: { name: tool.function.name, arguments: '' } }] })
      const args = tool.function.arguments
      // Real regression wire: optional id and name are null in continuation chunks.
      for (let index = 0; index < args.length; index += 13) wire += chunk({ tool_calls: [{ index: 0, id: null, function: { name: null, arguments: args.slice(index, index + 13) } }] })
    } else {
      for (let index = 0; index < choice.text.length; index += 13) wire += chunk({ content: choice.text.slice(index, index + 13) })
    }
    return wire + chunk({}, tool ? 'tool_calls' : 'stop', { usage }) + 'data: [DONE]\n\n'
  }
  if (protocol === 'openai-responses') {
    const item = choice.tool ? { type: 'function_call', id: 'fc_local_cli', call_id: choice.tool.id, name: choice.tool.name, arguments: JSON.stringify(choice.tool.input), status: 'completed' }
      : { type: 'message', id: 'msg_local_output', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: choice.text, annotations: [] }] }
    const response = { id: 'resp_local_cli', object: 'response', created_at: 1, status: 'completed', model, output: [item], parallel_tool_calls: false, usage: { input_tokens: 7, output_tokens: 5, total_tokens: 12 }, error: null, incomplete_details: null }
    if (!stream) return JSON.stringify(response)
    let sequence = 0
    const event = (type, extra) => data({ type, sequence_number: sequence++, ...extra }, type)
    let wire = event('response.created', { response: { ...response, status: 'in_progress', output: [], usage: null } })
    wire += event('response.in_progress', { response: { ...response, status: 'in_progress', output: [], usage: null } })
    wire += event('response.output_item.added', { output_index: 0, item: choice.tool ? { ...item, arguments: '', status: 'in_progress' } : { ...item, content: [], status: 'in_progress' } })
    if (choice.tool) {
      for (let index = 0; index < item.arguments.length; index += 13) wire += event('response.function_call_arguments.delta', { item_id: item.id, output_index: 0, delta: item.arguments.slice(index, index + 13) })
      wire += event('response.function_call_arguments.done', { item_id: item.id, output_index: 0, arguments: item.arguments, name: item.name })
    } else {
      wire += event('response.content_part.added', { item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
      for (let index = 0; index < choice.text.length; index += 13) wire += event('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: choice.text.slice(index, index + 13) })
      wire += event('response.output_text.done', { item_id: item.id, output_index: 0, content_index: 0, text: choice.text })
      wire += event('response.content_part.done', { item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] })
    }
    wire += event('response.output_item.done', { output_index: 0, item })
    return wire + event('response.completed', { response })
  }
  if (protocol === 'gemini') {
    const part = choice.tool ? { functionCall: { id: choice.tool.id, name: choice.tool.name, args: choice.tool.input } } : { text: choice.text }
    const value = { responseId: 'gemini_local_cli', modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts: [part] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 5, totalTokenCount: 12 } }
    return stream ? data(value) : JSON.stringify(value)
  }
  throw Error('Unsupported scripted protocol')
}

export async function createScriptedUpstream({ protocol = 'anthropic', port = 0, coding, expectedKey, artifacts } = {}) {
  assert(PROTOCOLS.includes(protocol), 'Choose one of the four real wire protocols')
  assert(coding, 'Only an isolated coding directory can be used')
  const records = [], failures = []
  const server = createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const bytes of request) { chunks.push(bytes); assert(chunks.reduce((n, c) => n + c.length, 0) < 4_000_000, 'Oversized test request') }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const url = new URL(request.url, 'http://127.0.0.1')
      const record = { path: request.url, method: request.method, headers: request.headers, body, actualProtocol: detectRequestProtocol(url.pathname) }
      records.push(record)
      assert.equal(request.method, 'POST')
      if (expectedKey) assert([request.headers['x-api-key'], request.headers.authorization?.replace(/^Bearer /, ''), request.headers['x-goog-api-key']].includes(expectedKey), 'Only expected synthetic auth is accepted')
      if (url.pathname.endsWith('/v1/messages/count_tokens')) {
        record.kind = 'count_tokens'; response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"input_tokens":7}'); return
      }
      assert.equal(record.actualProtocol, protocol, `Wrong upstream protocol on ${request.url}`)
      const isPlain = JSON.stringify(body).includes('KEYHIDE_PLAIN')
      const results = toolResults(protocol, body)
      record.toolResults = results
      let choice
      if (isPlain) { choice = { text: PLAIN_ANSWER }; record.kind = 'plain' }
      else {
        assert(JSON.stringify(body).includes('KEYHIDE_CODING'), 'Unscripted request refused')
        assert(results.length <= TOOL_PLAN.length, 'Unexpected extra tool result')
        for (const [index, result] of results.entries()) {
          assert(!result.error, `Tool ${TOOL_PLAN[index].name} failed`)
          // Gemini can legitimately omit wire IDs; other wire formats must preserve tool-use/result links.
          if (protocol !== 'gemini') assert.equal(result.id, TOOL_PLAN[index].id, 'Tool result ID was lost or changed')
        }
        record.kind = 'coding'; record.stage = results.length
        if (results.length === TOOL_PLAN.length) {
          assert(results.at(-1).text.includes('KEYHIDE_CODING_OK'), 'Bash test did not return a successful receipt')
          choice = { text: FINAL_ANSWER }
        } else {
          const tool = TOOL_PLAN[results.length]
          assert(declaredTools(protocol, body).some(item => item.name === tool.name && item.schema), `Missing ${tool.name} declaration/schema`)
          // Absolute tool file paths refer only to the new coding workspace.
          choice = { tool: { ...tool, input: { ...tool.input, ...(tool.input.file_path ? { file_path: join(coding, tool.input.file_path) } : {}) } } }
        }
      }
      record.emitted = choice
      const stream = protocol === 'gemini' ? url.pathname.endsWith(':streamGenerateContent') : body.stream === true
      record.stream = stream
      response.writeHead(200, { 'content-type': stream ? 'text/event-stream; charset=utf-8' : 'application/json', 'x-request-id': 'keyhide-scripted-cli-localhost' })
      const bytes = Buffer.from(scriptedResponse(protocol, body.model || MODEL, choice, stream))
      if (stream) {
        // Small byte writes cross UTF-8 and SSE JSON boundaries without timers.
        for (let index = 0; index < bytes.length; index += 11) response.write(bytes.subarray(index, index + 11))
        response.end()
      } else response.end(bytes)
    } catch (error) {
      failures.push(error.stack || String(error))
      if (!response.headersSent) response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: String(error.message || error) } }))
    }
  })
  await new Promise((accept, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', accept) })
  return { server, records, failures, port: server.address().port, baseUrl: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.closeAllConnections(); await new Promise(accept => server.close(accept))
      if (artifacts) { await mkdir(artifacts, { recursive: true }); await writeFile(join(artifacts, 'mock-upstream.json'), JSON.stringify({ protocol, records, failures }, null, 2)) }
    } }
}

// Standalone supplier for a main-thread-managed, isolated Keyhide instance. It never launches Keyhide/CC Switch.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [protocol, port, coding, artifacts] = process.argv.slice(2)
  assert(coding && artifacts, 'Usage: node mock-cli-upstream.mjs <protocol> <port> <absolute coding dir> <absolute artifacts dir>')
  const upstream = await createScriptedUpstream({ protocol, port: Number(port), coding: resolve(coding), artifacts: resolve(artifacts) })
  console.log(JSON.stringify({ protocol, baseUrl: upstream.baseUrl, coding: resolve(coding) }))
  process.once('SIGINT', async () => { await upstream.close(); process.exit(0) })
  process.once('SIGTERM', async () => { await upstream.close(); process.exit(0) })
}
