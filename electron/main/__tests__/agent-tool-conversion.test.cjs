'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { gzipSync } = require('node:zlib')
const { Readable } = require('node:stream')
const { loadBackend } = require('./load-backend.cjs')
const { fixture } = require('./error-fixture.cjs')

const ROOT = path.resolve(__dirname, '..')
const load = loadBackend()
const ir = load(path.join(ROOT, 'protocols/ir.ts'))
const requests = load(path.join(ROOT, 'protocols/requests.ts'))
const responses = load(path.join(ROOT, 'protocols/responses.ts'))
const stream = load(path.join(ROOT, 'protocols/stream.ts'))
const http = load(path.join(ROOT, 'upstream/http.ts'))

async function* chunks(list) {
  for (const item of list) yield item
}

async function collectEvents(protocol, frames, toolNames) {
  const out = []
  for await (const event of stream.decodeStream(protocol, chunks(frames), undefined, toolNames)) out.push(event)
  return out
}

const sseData = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const sseEvent = (name, obj) => `event: ${name}\ndata: ${JSON.stringify(obj)}\n\n`

/* ------------------------------------------------------------------ */
/* Batch 1: Core wire-format bugs (role adjacency, IDs, schemas, args) */
/* ------------------------------------------------------------------ */

test('parallel tool results from Chat and Responses merge into a single Anthropic user turn ahead of text', () => {
  const chatReq = {
    model: 'm',
    messages: [
      { role: 'user', content: 'read two files' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'Read', arguments: '{"p":"a"}' } },
        { id: 'call_b', type: 'function', function: { name: 'Read', arguments: '{"p":"b"}' } }
      ] },
      { role: 'tool', tool_call_id: 'call_a', content: 'A' },
      { role: 'tool', tool_call_id: 'call_b', content: 'B' },
      { role: 'user', content: 'now summarize' }
    ]
  }
  const anthFromChat = requests.encodeRequest('anthropic', requests.decodeRequest('openai-chat', chatReq, 'm'))
  assert.deepEqual(anthFromChat.messages.map((m) => m.role), ['user', 'assistant', 'user'])
  assert.deepEqual(anthFromChat.messages[2].content.map((b) => b.type), ['tool_result', 'tool_result', 'text'])
  assert.deepEqual(anthFromChat.messages[2].content.slice(0, 2).map((b) => b.tool_use_id), ['call_a', 'call_b'])

  const respReq = {
    model: 'm',
    input: [
      { role: 'user', content: 'run' },
      { type: 'function_call', call_id: 'call_1', name: 'Read', arguments: '{}' },
      { type: 'function_call', call_id: 'call_2', name: 'Read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: '1' },
      { type: 'function_call_output', call_id: 'call_2', output: '2' }
    ]
  }
  const anthFromResp = requests.encodeRequest('anthropic', requests.decodeRequest('openai-responses', respReq, 'm'))
  assert.deepEqual(anthFromResp.messages.map((m) => m.role), ['user', 'assistant', 'user'])
  assert.equal(anthFromResp.messages[2].content.length, 2)

  // Empty assistant between two user messages must merge into one alternating user turn.
  const collapsed = requests.encodeRequest('anthropic', requests.decodeRequest('openai-chat', {
    model: 'm',
    messages: [{ role: 'user', content: 'first' }, { role: 'assistant', content: '' }, { role: 'user', content: 'second' }]
  }, 'm'))
  assert.deepEqual(collapsed.messages.map((m) => m.role), ['user'])
  assert.deepEqual(collapsed.messages[0].content.map((b) => b.text), ['first', 'second'])
})

test('Anthropic mixed [text, tool_result] emits role:tool immediately after assistant(tool_calls) in OpenAI Chat', () => {
  const anthReq = {
    model: 'm',
    max_tokens: 256,
    messages: [
      { role: 'user', content: 'inspect' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file: 'a.ts' } }] },
      { role: 'user', content: [
        { type: 'text', text: '<system-reminder>keep concise</system-reminder>' },
        { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body' }
      ] }
    ]
  }
  const chat = requests.encodeRequest('openai-chat', requests.decodeRequest('anthropic', anthReq, 'm'))
  assert.deepEqual(chat.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'user'])
  assert.equal(chat.messages[2].tool_call_id, 'toolu_1')
  assert.equal(chat.messages[3].content, '<system-reminder>keep concise</system-reminder>')
})

test('consecutive Gemini model functionCall turns merge into a single Chat assistant turn', () => {
  const gemReq = {
    contents: [
      { role: 'user', parts: [{ text: 'go' }] },
      { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'Read', args: {} } }] },
      { role: 'model', parts: [{ functionCall: { id: 'c2', name: 'Read', args: {} } }] },
      { role: 'user', parts: [
        { functionResponse: { id: 'c1', name: 'Read', response: { result: '1' } } },
        { functionResponse: { id: 'c2', name: 'Read', response: { result: '2' } } }
      ] }
    ]
  }
  const chat = requests.encodeRequest('openai-chat', requests.decodeRequest('gemini', gemReq, 'm'))
  assert.deepEqual(chat.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'tool'])
  assert.deepEqual(chat.messages[1].tool_calls.map((c) => c.id), ['c1', 'c2'])
})

test('generated IDs fit OpenAI 40-char limit; incoming invalid/long IDs normalize bijectively across call and result', () => {
  const generated = ir.generatedToolCallId(new Set())
  assert.match(generated, /^keyhide_call_[0-9a-f]{24}$/)
  assert(generated.length <= 40)

  const uglyId = 'functions.read_file:0|very_long_provider_prefix_exceeding_forty_chars_123456'
  const chatReq = {
    model: 'm',
    messages: [
      { role: 'user', content: 'read' },
      { role: 'assistant', content: null, tool_calls: [{ id: uglyId, type: 'function', function: { name: 'Read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: uglyId, content: 'ok' }
    ]
  }
  const anth = requests.encodeRequest('anthropic', requests.decodeRequest('openai-chat', chatReq, 'm'))
  const useId = anth.messages[1].content[0].id
  const resId = anth.messages[2].content[0].tool_use_id
  assert.equal(useId, resId)
  assert.match(useId, /^[a-zA-Z0-9_-]{1,64}$/)

  const chat = requests.encodeRequest('openai-chat', requests.decodeRequest('openai-chat', chatReq, 'm'))
  assert.equal(chat.messages[1].tool_calls[0].id, chat.messages[2].tool_call_id)
  assert(chat.messages[1].tool_calls[0].id.length <= 40)

  // Responses item IDs never exceed 64 chars or double-prefix fc_fc_.
  const longId = 'fc_' + 'a'.repeat(61)
  const respOut = responses.encodeResponse('openai-responses', {
    id: 'msg_' + 'b'.repeat(60), model: 'm', created: 1700000000000, stopReason: 'tool_calls',
    content: [{ type: 'text', text: 'hi' }, { type: 'tool_call', id: longId, name: 'Read', arguments: '{}' }],
    usage: { input: 1, output: 1 }
  })
  assert(respOut.output[0].id.length <= 64)
  assert(!respOut.output[0].id.startsWith('msg_msg_'))
  assert(respOut.output[1].id.length <= 64)
  assert(!respOut.output[1].id.startsWith('fc_fc_'))
})

test('long MCP tool names normalize for OpenAI/Gemini and reverse-map back in responses and streams', async (t) => {
  const longToolName = 'mcp__very_long_enterprise_server_name_exceeding_limit__read_database_records_tool'
  assert(longToolName.length > 64)
  const f = await fixture(t, { protocols: ['openai-chat'] })
  const reqBody = {
    model: 'm', max_tokens: 64, stream: true,
    tools: [{ name: longToolName, description: 'read db', input_schema: { type: 'object', properties: {} } }],
    tool_choice: { type: 'tool', name: longToolName },
    messages: [{ role: 'user', content: 'read' }]
  }
  const { body: expectedWire, toolNames } = requests.encodeRequestWithContext('openai-chat', requests.decodeRequest('anthropic', reqBody, 'm'))
  const wireName = expectedWire.tools[0].function.name
  assert(wireName.length <= 64)
  assert.equal(expectedWire.tool_choice.function.name, wireName)
  assert.equal(toolNames.fromWire(wireName), longToolName)

  const sseReply =
    sseData({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: wireName, arguments: '{}' } }] }, finish_reason: null }] }) +
    sseData({ id: 'c1', model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 2 } }) +
    'data: [DONE]\n\n'
  const res = await f.send({ body: sseReply }, 'anthropic', true, { payload: JSON.stringify(reqBody) })
  assert.equal(res.statusCode, 200)
  const sentToUpstream = JSON.parse(f.calls[0].body.toString())
  assert.equal(sentToUpstream.tools[0].function.name, wireName)
  assert(res.payload.includes(JSON.stringify(longToolName)), 'downstream Anthropic client must receive original tool name')
})

test('empty schemas, empty tool_choice without tools, Gemini schema recursion, and Responses refusal decode cleanly', () => {
  const anth = requests.encodeRequest('anthropic', requests.decodeRequest('openai-chat', {
    model: 'm',
    tools: [{ type: 'function', function: { name: 'ping', parameters: {} } }],
    messages: [{ role: 'user', content: 'ping' }]
  }, 'm'))
  assert.equal(anth.tools[0].input_schema.type, 'object')

  const noToolChoice = requests.encodeRequest('anthropic', requests.decodeRequest('openai-responses', {
    model: 'm', input: 'hi', tool_choice: 'auto'
  }, 'm'))
  assert.equal(noToolChoice.tool_choice, undefined)

  const gemSchema = requests.encodeRequest('openai-chat', requests.decodeRequest('gemini', {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    tools: [{ functionDeclarations: [{ name: 'f', parameters: {
      type: 'OBJECT',
      properties: {
        a: { oneOf: [{ type: 'STRING' }, { type: 'INTEGER' }] },
        b: { type: 'OBJECT', additionalProperties: { type: 'NUMBER' } },
        c: { type: 'TYPE_UNSPECIFIED' }
      },
      $defs: { d: { type: 'BOOLEAN' } },
      propertyOrdering: ['a', 'b']
    } }] }]
  }, 'm'))
  const params = gemSchema.tools[0].function.parameters
  assert.deepEqual(params.properties.a.oneOf, [{ type: 'string' }, { type: 'integer' }])
  assert.equal(params.properties.b.additionalProperties.type, 'number')
  assert.equal(params.properties.c.type, undefined)
  assert.equal(params.$defs.d.type, 'boolean')
  assert.equal(params.propertyOrdering, undefined)

  const respRefusal = requests.decodeRequest('openai-responses', {
    model: 'm',
    input: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'refusal', refusal: 'Cannot do that' }] },
      { role: 'user', content: 'ok' }
    ]
  }, 'm')
  assert.equal(respRefusal.messages[1].parts[0].text, 'Cannot do that')

  // Empty historical tool_call arguments '' normalize cleanly to '{}'.
  const emptyArgsHistory = requests.encodeRequest('anthropic', requests.decodeRequest('openai-chat', {
    model: 'm',
    messages: [
      { role: 'user', content: 'pwd' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'pwd', arguments: '' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '/tmp' }
    ]
  }, 'm'))
  assert.deepEqual(emptyArgsHistory.messages[1].content[0].input, {})
})

test('Gemini thought:false, JSON null fields, and omitted functionResponse.id work without self-sabotage', () => {
  const decoded = requests.decodeRequest('gemini', {
    contents: [
      { role: 'user', parts: [{ text: 'run', thought: false }] },
      { role: 'model', parts: [{ thought: true, text: 'internal' }, { functionCall: { id: 'toolu_1', name: 'Read', args: {} }, thoughtSignature: 'sig_1' }] },
      { role: 'user', parts: [{ functionResponse: { name: 'Read', response: { result: 'ok' } } }] }
    ],
    generationConfig: { candidateCount: null, maxOutputTokens: 256 },
    toolConfig: null,
    tools: [{ functionDeclarations: [{ name: 'Read', behavior: 'BLOCKING', parameters: { type: 'OBJECT', nullable: null, properties: {} } }] }]
  }, 'm')
  assert.equal(decoded.messages[0].parts[0].text, 'run')
  assert.equal(decoded.messages[1].parts[0].id, 'toolu_1')
  assert.equal(decoded.messages[2].parts[0].toolCallId, 'toolu_1')
})

/* ------------------------------------------------------------------ */
/* Batch 2: Pragmatic agent compat (is_error, images, parallel, reasoning) */
/* ------------------------------------------------------------------ */

test('tool_result.is_error:true and multimodal image tool_result convert across all 4 protocols', () => {
  const anth = {
    model: 'm', max_tokens: 256,
    messages: [
      { role: 'user', content: 'screenshot' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { cmd: 'false' } }] },
      { role: 'user', content: [{
        type: 'tool_result', tool_use_id: 'toolu_1', is_error: true,
        content: [
          { type: 'text', text: '' },
          { type: 'text', text: 'exit code 1' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }
        ]
      }] }
    ]
  }
  const irReq = requests.decodeRequest('anthropic', anth, 'm')

  const toChat = requests.encodeRequest('openai-chat', irReq)
  assert.equal(toChat.messages[2].role, 'tool')
  assert(toChat.messages[2].content.startsWith('[Tool Error]'))
  assert.equal(toChat.messages[3].role, 'user')
  assert(toChat.messages[3].content.some((p) => p.type === 'image_url' && p.image_url.url === 'data:image/png;base64,aGVsbG8='))

  const toResp = requests.encodeRequest('openai-responses', irReq)
  const fnOut = toResp.input.find((i) => i.type === 'function_call_output')
  assert(Array.isArray(fnOut.output))
  assert(fnOut.output.some((p) => p.type === 'input_text' && p.text.includes('[Tool Error]')))
  assert(fnOut.output.some((p) => p.type === 'input_image' && p.image_url === 'data:image/png;base64,aGVsbG8='))

  const toGem = requests.encodeRequest('gemini', irReq)
  const gemResp = toGem.contents[2].parts[0].functionResponse
  assert.equal(gemResp.response.error, 'exit code 1')
  assert.equal(gemResp.parts[0].inlineData.data, 'aGVsbG8=')

  const toAnth = requests.encodeRequest('anthropic', irReq)
  assert.equal(toAnth.messages[2].content[0].is_error, true)
  assert.equal(toAnth.messages[2].content[0].content.some((b) => b.type === 'text' && b.text === ''), false)
})

test('parallel_tool_calls, tools.strict, structured outputs, and routine agent defaults convert cleanly', () => {
  // Chat parallel_tool_calls:false + strict:true -> Anthropic & Responses
  const chatReq = {
    model: 'm',
    store: false,
    user: 'u1',
    prompt_cache_key: 'k1',
    service_tier: 'auto',
    parallel_tool_calls: false,
    response_format: { type: 'text' },
    tools: [{ type: 'function', function: { name: 'Read', strict: true, parameters: { type: 'object', properties: { p: { type: 'string' } }, required: ['p'], additionalProperties: false } } }],
    messages: [{ role: 'user', content: 'hi' }]
  }
  const irReq = requests.decodeRequest('openai-chat', chatReq, 'm')
  const anth = requests.encodeRequest('anthropic', irReq)
  assert.deepEqual(anth.tool_choice, { type: 'auto', disable_parallel_tool_use: true })
  assert.equal(anth.tools[0].strict, true)
  const resp = requests.encodeRequest('openai-responses', irReq)
  assert.equal(resp.parallel_tool_calls, false)
  assert.equal(resp.tools[0].strict, true)

  // Anthropic Claude Code Turn-1 payload with context_management, defer_loading, tool_reference -> Responses & Chat
  const claudeCode = {
    model: 'gpt-5',
    max_tokens: 4096,
    betas: ['interleaved-thinking-2025-05-14'],
    context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
    thinking: { type: 'enabled', budget_tokens: 2048, display: 'summarized' },
    tools: [{ name: 'Read', defer_loading: true, input_examples: [{ p: 'a' }], input_schema: { type: 'object', properties: {} } }],
    tool_choice: { type: 'auto', disable_parallel_tool_use: true },
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm', signature: 'sig' }, { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'tool_reference', tool_name: 'Bash' }] }] }
    ]
  }
  const chatOut = requests.encodeRequest('openai-chat', requests.decodeRequest('anthropic', claudeCode, 'gpt-5'))
  assert.equal(chatOut.max_completion_tokens, 4096)
  assert.equal(chatOut.max_tokens, undefined)
  assert.equal(chatOut.reasoning_effort, 'low')
  assert.equal(chatOut.parallel_tool_calls, false)
  assert.equal(chatOut.messages[2].content, '[tool_reference: Bash]')

  // Codex CLI Responses defaults (store:false, text.format.type:'text', include, truncation, stream_options)
  const codex = {
    model: 'claude-sonnet-5',
    store: false,
    include: ['reasoning.encrypted_content'],
    truncation: 'auto',
    stream_options: { include_obfuscation: false },
    text: { format: { type: 'text' }, verbosity: 'medium' },
    reasoning: { effort: 'xhigh', summary: 'auto' },
    input: [
      { role: 'user', content: 'fix' },
      { type: 'reasoning', id: 'rs_1', summary: [] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }
    ]
  }
  const anthFromCodex = requests.encodeRequest('anthropic', requests.decodeRequest('openai-responses', codex, 'claude-sonnet-5'))
  assert.equal(anthFromCodex.output_config.effort, 'max')
  assert.equal(anthFromCodex.messages.length, 2)

  // Structured JSON schema translates across all 4 protocols.
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }
  const rfIR = requests.decodeRequest('openai-responses', { model: 'm', input: 'hi', text: { format: { type: 'json_schema', name: 'result', schema, strict: true } } }, 'm')
  assert.deepEqual(requests.encodeRequest('anthropic', rfIR).output_config.format, { type: 'json_schema', schema })
  assert.equal(requests.encodeRequest('openai-chat', rfIR).response_format.type, 'json_schema')
  assert.equal(requests.encodeRequest('gemini', rfIR).generationConfig.responseMimeType, 'application/json')
  assert.deepEqual(requests.encodeRequest('gemini', rfIR).generationConfig.responseJsonSchema, schema)
})

test('reasoning enum clamping, Anthropic thinking+forced-tool/sampling conflicts, and Gemini 2.5/3 rules', () => {
  // Anthropic effort:max -> OpenAI high (never illegal 'max'); Chat xhigh -> Gemini HIGH (never 'XHIGH').
  const maxToOpenAI = requests.encodeRequest('openai-chat', requests.decodeRequest('anthropic', {
    model: 'o3', max_tokens: 1024, temperature: 0.5, output_config: { effort: 'max' }, messages: [{ role: 'user', content: 'hi' }]
  }, 'o3'))
  assert.equal(maxToOpenAI.reasoning_effort, 'high')
  assert.equal(maxToOpenAI.max_completion_tokens, 1024)
  assert.equal(maxToOpenAI.temperature, undefined)

  const xhighToGemini = requests.encodeRequest('gemini', requests.decodeRequest('openai-chat', {
    model: 'gemini-3-pro', reasoning_effort: 'xhigh', messages: [{ role: 'user', content: 'hi' }]
  }, 'gemini-3-pro'))
  assert.equal(xhighToGemini.generationConfig.thinkingConfig.thinkingLevel, 'HIGH')

  const effortToGemini25 = requests.encodeRequest('gemini', requests.decodeRequest('openai-chat', {
    model: 'gemini-2.5-pro', reasoning_effort: 'medium', messages: [{ role: 'user', content: 'hi' }]
  }, 'gemini-2.5-pro'))
  assert.equal(effortToGemini25.generationConfig.thinkingConfig.thinkingBudget, 8192)
  assert.equal(effortToGemini25.generationConfig.thinkingConfig.thinkingLevel, undefined)

  // Disabled thinking omitted on OpenAI (never emits rejected 'none') and omitted on Gemini 2.5 Pro.
  const disabledChat = requests.encodeRequest('openai-chat', requests.decodeRequest('anthropic', {
    model: 'gpt-4o', max_tokens: 256, thinking: { type: 'disabled' }, messages: [{ role: 'user', content: 'hi' }]
  }, 'gpt-4o'))
  assert.equal(disabledChat.reasoning_effort, undefined)
  const disabledGem25Pro = requests.encodeRequest('gemini', requests.decodeRequest('anthropic', {
    model: 'gemini-2.5-pro', max_tokens: 256, thinking: { type: 'disabled' }, messages: [{ role: 'user', content: 'hi' }]
  }, 'gemini-2.5-pro'))
  assert.equal(disabledGem25Pro.generationConfig?.thinkingConfig, undefined)

  // Anthropic thinking active drops forced tool_choice conflict and incompatible temperature/top_k/low top_p.
  const forcedTool = requests.encodeRequest('anthropic', requests.decodeRequest('openai-chat', {
    model: 'claude-sonnet-5', reasoning_effort: 'high',
    tools: [{ type: 'function', function: { name: 'Read', parameters: { type: 'object', properties: {} } } }],
    tool_choice: 'required',
    messages: [{ role: 'user', content: 'read' }]
  }, 'claude-sonnet-5'))
  assert.equal(forcedTool.thinking, undefined)
  assert.deepEqual(forcedTool.tool_choice, { type: 'any' })

  const thinkingSampling = requests.encodeRequest('anthropic', requests.decodeRequest('gemini', {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    generationConfig: { temperature: 0.2, topP: 0.8, topK: 40, thinkingConfig: { thinkingLevel: 'HIGH' } }
  }, 'claude-sonnet-5'))
  assert.equal(thinkingSampling.thinking.type, 'adaptive')
  assert.equal(thinkingSampling.temperature, undefined)
  assert.equal(thinkingSampling.top_p, undefined)
  assert.equal(thinkingSampling.top_k, undefined)
})

/* ------------------------------------------------------------------ */
/* Batch 3: Streaming & response robustness across all 4 protocols    */
/* ------------------------------------------------------------------ */

test('Chat stream quirks: finish_reason:stop promotion, repeated tool name dedup, empty tool_calls:[], omitted index, reused index, trailing usage chunk, clean EOF without [DONE]', async () => {
  // 1) finish_reason:'stop' with tool_calls promotes to Anthropic tool_use + repeated full name 'Read'+'Read' stays 'Read' + empty tool_calls:[] does not shatter text
  const frames1 = [
    ': keepalive\n\n',
    'data: \n\n',
    sseData({ id: 'c1', model: 'deepseek-chat', choices: [{ index: 0, delta: { role: 'assistant', content: 'Checking', tool_calls: [] }, finish_reason: '' }] }),
    sseData({ id: 'c1', model: 'deepseek-chat', choices: [{ index: 0, delta: { content: ' now', tool_calls: [] }, finish_reason: null }] }),
    sseData({ id: 'c1', model: 'deepseek-chat', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'functions.Read:0', type: '', function: { name: 'Read', arguments: '{"p":' } }] }, finish_reason: null }] }),
    sseData({ id: 'c1', model: 'deepseek-chat', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'functions.Read:0', type: '', function: { name: 'Read', arguments: '"a.ts"}' } }] }, finish_reason: null }] }),
    sseData({ id: 'c1', model: 'deepseek-chat', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    sseData({ id: '', model: 'deepseek-chat-2026', choices: [{ index: 0, delta: { content: null }, finish_reason: null }], usage: { prompt_tokens: 42, completion_tokens: 9 } })
    // Intentionally omit data: [DONE] to test clean EOF after valid finish_reason.
  ]
  const written = []
  const result = await stream.pipeConvertedStream({
    source: chunks(frames1), upstreamProtocol: 'openai-chat', downstreamProtocol: 'anthropic', model: 'm',
    write: async (f) => { written.push(f) }
  })
  assert.equal(result.error, null)
  const anthEvents = written.map((f) => JSON.parse(f.split('\n').find((l) => l.startsWith('data:')).slice(5)))
  const textBlocks = anthEvents.filter((e) => e.type === 'content_block_start' && e.content_block.type === 'text')
  assert.equal(textBlocks.length, 1, 'empty tool_calls:[] must not split text into multiple blocks')
  const toolBlock = anthEvents.find((e) => e.type === 'content_block_start' && e.content_block.type === 'tool_use')
  assert.equal(toolBlock.content_block.name, 'Read', 'repeated tool name must not become ReadRead')
  assert.match(toolBlock.content_block.id, /^[a-zA-Z0-9_-]{1,64}$/, 'outbound Anthropic tool_use.id must be sanitized')
  const delta = anthEvents.find((e) => e.type === 'message_delta')
  assert.equal(delta.delta.stop_reason, 'tool_use', 'finish_reason:stop with tool_calls must promote to tool_use')
  assert.equal(delta.usage.input_tokens, 42)

  // 2) Omitted call.index + reused index:0 sequential parallel calls + zero-arg empty '' args
  const frames2 = [
    sseData({ id: 'c2', model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ id: 'c_first', function: { name: 'pwd', arguments: '' } }] }, finish_reason: null }] }),
    sseData({ id: 'c2', model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c_a', function: { name: 'Read', arguments: '{"f":"1"}' } }] }, finish_reason: null }] }),
    sseData({ id: 'c2', model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c_b', function: { name: 'Read', arguments: '{"f":"2"}' } }] }, finish_reason: null }] }),
    sseData({ id: 'c2', model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]'
  ]
  const evs2 = await collectEvents('openai-chat', frames2)
  const starts2 = evs2.filter((e) => e.type === 'tool_start')
  assert.equal(starts2.length, 3)
  assert.deepEqual(starts2.map((s) => s.id), ['c_first', 'c_a', 'c_b'])
  const args2 = evs2.filter((e) => e.type === 'tool_args_delta').map((e) => e.delta)
  assert.equal(args2[0], '{}')

  // 3) Non-streaming decodeChatResponse accepts explicit function_call:null, audio:null, empty '' args, and promotes stop->tool_calls
  const decoded = responses.decodeResponse('openai-chat', {
    id: 'c3', model: 'm',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: null, function_call: null, audio: null, tool_calls: [{ id: '', type: '', function: { name: 'pwd', arguments: '' } }] } }]
  }, 'm')
  assert.equal(decoded.stopReason, 'tool_calls')
  assert.equal(decoded.content[0].arguments, '{}')
  assert.match(decoded.content[0].id, /^keyhide_call_[0-9a-f]{24}$/)
})

test('Responses stream quirks: response.queued, added status:completed, omitted item.id, JSON whitespace reformatting, summary-only completed, event:message', async () => {
  const frames = [
    'data: \n\n',
    sseEvent('message', { type: 'response.queued', response: { id: 'resp_q', model: 'm', status: 'queued' } }),
    sseEvent('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', status: 'completed', call_id: 'call_z', name: 'Read', arguments: null } }),
    sseEvent('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"a": 1, "b": 2}' }),
    sseEvent('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', output_index: 0, arguments: '{"b":2,"a":1}' }),
    sseEvent('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_z', name: 'Read' } }),
    sseEvent('response.completed', { type: 'response.completed', response: { id: 'resp_q', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 3 } } })
  ]
  const evs = await collectEvents('openai-responses', frames)
  assert.equal(evs.find((e) => e.type === 'tool_start').id, 'call_z')
  assert.equal(evs.at(-1).stopReason, 'tool_calls')
  assert.equal(evs.at(-1).usage.input, 10)
})

test('Gemini thoughtSignature LRU replay, Gemini 3 sentinel fallback, intermediate FINISH_REASON_UNSPECIFIED, BLOCK_REASON_UNSPECIFIED, and {text:"", functionCall}', async () => {
  ir.clearThoughtSignatures()
  const gemFrames = [
    sseData({ responseId: 'g1', modelVersion: 'gemini-3-pro', promptFeedback: { blockReason: 'BLOCK_REASON_UNSPECIFIED' }, candidates: [{ index: null, finishReason: 'FINISH_REASON_UNSPECIFIED', content: { role: 'model', parts: [{ text: '' }, { text: 'Ok ' }] } }] }),
    sseData({ responseId: '', modelVersion: 'gemini-3-pro', candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ text: '', functionCall: { id: 'gem_call_1', name: 'Read', args: { p: 'a.ts' } }, thoughtSignature: 'opaque_sig_turn1' }] } }], usageMetadata: { promptTokenCount: 20, cachedContentTokenCount: 5, candidatesTokenCount: 4 } })
  ]
  const evs = await collectEvents('gemini', gemFrames)
  assert.deepEqual(evs.filter((e) => e.type === 'text_delta').map((e) => e.text), ['Ok '])
  assert.equal(evs.filter((e) => e.type === 'tool_start').length, 1)
  assert.equal(evs.at(-1).stopReason, 'tool_calls')

  // Turn 2 replays the exact cached thoughtSignature for gem_call_1; a separate uncached Gemini 3 turn receives the skip sentinel.
  const turn2 = requests.encodeRequest('gemini', requests.decodeRequest('anthropic', {
    model: 'gemini-3-pro', max_tokens: 256,
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'gem_call_1', name: 'Read', input: { p: 'a.ts' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'gem_call_1', content: 'A' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'migrated_call_2', name: 'Read', input: { p: 'b.ts' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'migrated_call_2', content: 'B' }] }
    ]
  }, 'gemini-3-pro'))
  assert.equal(turn2.contents[1].parts[0].thoughtSignature, 'opaque_sig_turn1')
  assert.equal(turn2.contents[3].parts[0].thoughtSignature, ir.GEMINI_THOUGHT_SIGNATURE_SKIP)
  ir.clearThoughtSignatures()
})

test('Anthropic stream preserves positive message_start usage across 0-valued message_delta and handles citations_delta/empty partial_json', async () => {
  const frames = [
    sseEvent('message_start', { type: 'message_start', message: { id: 'm1', model: 'c', usage: { input_tokens: 150, cache_read_input_tokens: 500, cache_creation_input_tokens: 40, output_tokens: 0 } } }),
    sseEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text' } }),
    sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } }),
    sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'citations_delta', citation: { type: 'char_location' } } }),
    sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }),
    sseEvent('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_z', name: 'pwd', input: {} } }),
    sseEvent('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '' } }),
    sseEvent('content_block_stop', { type: 'content_block_stop', index: 1 }),
    sseEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 12 } }),
    sseEvent('message_stop', { type: 'message_stop' })
  ]
  const evs = await collectEvents('anthropic', frames)
  const fin = evs.at(-1)
  assert.equal(fin.stopReason, 'tool_calls')
  assert.equal(fin.usage.input, 150)
  assert.equal(fin.usage.cacheRead, 500)
  assert.equal(fin.usage.cacheWrite, 40)
  assert.equal(fin.usage.output, 12)
})

test('SSE keepalives fire during silent thinking/buffering, buildUpstreamUrl avoids /v1/v1beta, and proxy protects healthy keys from local conversion 502s', async (t) => {
  // 1) buildUpstreamUrl
  assert.equal(
    http.buildUpstreamUrl('https://generativelanguage.googleapis.com/v1', '/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse').toString(),
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse'
  )

  // 2) Keepalive emitted during silent thinking phase
  async function* slowThinking() {
    yield sseData({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'step1' }, finish_reason: null }] })
    await new Promise((r) => setTimeout(r, 90))
    yield sseData({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { content: 'done' }, finish_reason: 'stop' }] })
    yield 'data: [DONE]\n\n'
  }
  const frames = []
  const ka = await stream.pipeConvertedStream({
    source: slowThinking(), upstreamProtocol: 'openai-chat', downstreamProtocol: 'anthropic', model: 'm',
    keepaliveMs: 25,
    write: async (f) => { frames.push(f) }
  })
  assert.equal(ka.error, null)
  assert(frames.some((f) => f.includes('event: ping')), 'Anthropic downstream should receive ping keepalive during silent thinking')

  // 3) Local capability conversion 502 (e.g. unsupported vendor output block) does NOT disable a healthy upstream Key under policy:'disable'; unsupported Content-Encoding returns HTTP 502 (not 200); uppercase GZIP works; SSE under text/plain sniffs cleanly
  const f = await fixture(t, { protocols: ['openai-responses'], policy: 'disable' })
  const unsupportedBlock =
    sseEvent('response.created', { type: 'response.created', response: { id: 'resp_u', model: 'm', status: 'in_progress' } }) +
    sseEvent('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'ws_1', type: 'web_search_call', status: 'in_progress' } })
  const localCap = await f.send({ body: unsupportedBlock }, 'anthropic', true)
  assert.equal(localCap.statusCode, 200)
  assert.equal(f.data.platforms[0].keys[0].status, 'active', 'local conversion capability mismatch must not disable healthy upstream Key')

  const f2 = await fixture(t, { protocols: ['openai-chat'], policy: 'disable' })
  const badEncoding = await f2.send({ headers: { 'content-type': 'text/event-stream', 'content-encoding': 'zstd' }, body: 'x' }, 'anthropic', true)
  assert.equal(badEncoding.statusCode, 502, 'unsupported Content-Encoding must fail with HTTP 502 before committing 200')

  const plainSSE = 'id: 1\r\n' + sseData({ id: 'c2', model: 'm', choices: [{ index: 0, delta: { content: 'sniffed' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n'
  const sniffed = await f2.send({ headers: { 'content-type': 'text/plain', 'content-encoding': 'GZIP ' }, body: gzipSync(Buffer.from(plainSSE)) }, 'anthropic', false)
  assert.equal(sniffed.statusCode, 200)
  assert.equal(JSON.parse(sniffed.payload).content[0].text, 'sniffed')
})

test('adversarial review regressions: thoughtSignature aliasing, parallel fallback, Responses reasoning sampling, disabled Chat max_tokens, Gemini snake_case/leading model, truncated tool safety, path traversal', async () => {
  ir.clearThoughtSignatures()

  // 1) Gemini thoughtSignature survives both ToolNameMapper rewrite AND downstream ID normalization
  const turn1Req = {
    model: 'gemini-3-pro', max_tokens: 256,
    tools: [{ name: '123_my_tool', description: 'd', input_schema: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', content: 'run' }]
  }
  const { body: gemWire1, toolNames } = requests.encodeRequestWithContext('gemini', requests.decodeRequest('anthropic', turn1Req, 'gemini-3-pro'))
  const wireName = gemWire1.tools[0].functionDeclarations[0].name
  const gemResp1 = {
    responseId: 'g_alias', modelVersion: 'gemini-3-pro',
    candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [
      { functionCall: { id: 'gemini.call:1', name: wireName, args: { p: 'a' } }, thoughtSignature: 'REAL_SIG_ALIASED' },
      { functionCall: { id: 'gemini.call:2', name: wireName, args: { p: 'b' } } }
    ] } }]
  }
  const anthResp1 = responses.encodeResponse('anthropic', responses.decodeResponse('gemini', gemResp1, 'gemini-3-pro', undefined, toolNames))
  const call1Id = anthResp1.content[0].id
  const call2Id = anthResp1.content[1].id
  assert.match(call1Id, /^[a-zA-Z0-9_-]{1,64}$/)
  assert.equal(anthResp1.content[0].name, '123_my_tool')

  // Turn 2: call1 replays REAL_SIG_ALIASED, and parallel call2 does NOT get a spurious skip_thought_signature_validator!
  const turn2Req = {
    model: 'gemini-3-pro', max_tokens: 256,
    tools: turn1Req.tools,
    messages: [
      { role: 'user', content: 'run' },
      { role: 'assistant', content: anthResp1.content },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: call1Id, content: 'A' },
        { type: 'tool_result', tool_use_id: call2Id, content: 'B' }
      ] }
    ]
  }
  const gemWire2 = requests.encodeRequest('gemini', requests.decodeRequest('anthropic', turn2Req, 'gemini-3-pro'))
  assert.equal(gemWire2.contents[1].parts[0].thoughtSignature, 'REAL_SIG_ALIASED')
  assert.equal(gemWire2.contents[1].parts[1].thoughtSignature, undefined, '2nd parallel call must not receive fallback sentinel when 1st call already has real signature')

  // 2) OpenAI Responses strips temperature/top_p when reasoning is active on reasoning models; disabled reasoning keeps max_tokens on non-reasoning Chat models
  const respReason = requests.encodeRequest('openai-responses', requests.decodeRequest('anthropic', {
    model: 'o3', max_tokens: 1024, temperature: 0.7, top_p: 0.9, thinking: { type: 'adaptive' }, messages: [{ role: 'user', content: 'solve' }]
  }, 'o3'))
  assert.equal(respReason.reasoning.effort, 'medium')
  assert.equal(respReason.temperature, undefined)
  assert.equal(respReason.top_p, undefined)

  const disabledGpt4o = requests.encodeRequest('openai-chat', requests.decodeRequest('anthropic', {
    model: 'gpt-4o', max_tokens: 1024, thinking: { type: 'disabled' }, messages: [{ role: 'user', content: 'hi' }]
  }, 'gpt-4o'))
  assert.equal(disabledGpt4o.max_tokens, 1024)
  assert.equal(disabledGpt4o.max_completion_tokens, undefined)

  // 3) Gemini snake_case thinking_config & leading model turn
  const snakeGem = requests.decodeRequest('gemini', {
    contents: [{ role: 'user', parts: [{ text: 'think' }] }],
    generation_config: { max_output_tokens: 4096, thinking_config: { thinking_budget: 2048, include_thoughts: false } }
  }, 'gemini-2.5-pro')
  assert.equal(snakeGem.reasoning.budgetTokens, 2048)

  const leadingModel = requests.encodeRequest('gemini', requests.decodeRequest('openai-chat', {
    model: 'm', messages: [{ role: 'assistant', content: 'hello' }, { role: 'user', content: 'hi' }]
  }, 'm'))
  assert.equal(leadingModel.contents[0].role, 'user')

  // 4) Fail-closed truncated tool safety: response.incomplete summary-only, decodeChatResponse length-truncated tool, Anthropic whitespace-only delta on max_tokens
  await assert.rejects(collectEvents('openai-responses', [
    sseEvent('response.created', { type: 'response.created', response: { id: 'r_inc', model: 'm', status: 'in_progress' } }),
    sseEvent('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'c1', name: 'Read', arguments: '' } }),
    sseEvent('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'c1', name: 'Read', arguments: '' } }),
    sseEvent('response.incomplete', { type: 'response.incomplete', response: { id: 'r_inc', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } })
  ]), /未完成/)

  assert.throws(() => responses.decodeResponse('openai-chat', {
    id: 'c_len', model: 'm',
    choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Read', arguments: '' } }] } }]
  }, 'm'), /截断终态/)

  await assert.rejects(collectEvents('anthropic', [
    sseEvent('message_start', { type: 'message_start', message: { id: 'm_ws', model: 'c', usage: { input_tokens: 10, output_tokens: 0 } } }),
    sseEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_ws', name: 'Read', input: {} } }),
    sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '   ' } }),
    sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }),
    sseEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 1 } }),
    sseEvent('message_stop', { type: 'message_stop' })
  ]), /截断终态/)

  // 5) Path traversal rejected in splitProxyPath and buildUpstreamUrl
  assert.throws(() => http.splitProxyPath('/chat/v1/../../admin'), /目录穿越/)
  assert.throws(() => http.splitProxyPath('/v1/%2e%2e/secret'), /目录穿越/)
  assert.throws(() => http.buildUpstreamUrl('https://api.example.com/tenant/v1', '/v1/../../other'), /越界/)

  // 6) Gemini split promptTokenCount / cachedContentTokenCount does not double-count
  const splitUsageEvs = await collectEvents('gemini', [
    sseData({ responseId: 'g_u', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hi' }] } }], usageMetadata: { promptTokenCount: 100 } }),
    sseData({ responseId: 'g_u', candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ text: '' }] } }], usageMetadata: { cachedContentTokenCount: 40, candidatesTokenCount: 5 } })
  ])
  assert.equal(splitUsageEvs.at(-1).usage.input, 60)
  assert.equal(splitUsageEvs.at(-1).usage.cacheRead, 40)
  assert.equal(splitUsageEvs.at(-1).usage.output, 5)
  ir.clearThoughtSignatures()
})
