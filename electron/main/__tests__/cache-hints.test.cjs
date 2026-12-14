'use strict'

// Synthetic input and Fastify injection only: no Electron, persisted config or suppliers.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { loadBackend } = require('./load-backend.cjs')
const { fixture, frame } = require('./error-fixture.cjs')
const { decodeRequest, encodeRequest } = loadBackend()(path.resolve(__dirname, '../protocols/requests.ts'))
const TARGETS = ['openai-chat', 'openai-responses', 'gemini']
const HINTS = [{ type: 'ephemeral' }, { type: 'ephemeral', ttl: '5m' }, { type: 'ephemeral', ttl: '1h' }]
const IMAGE = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } }
const QUESTION = 'Keep quotes " and slashes \\ intact.\n中文'
const PARAMS = { type: 'object', properties: {
  q: { type: 'string', description: 'All instructions remain.' },
  cache_control: { type: 'object', properties: { type: { type: 'string' }, ttl: { type: 'string' } } }
}, required: ['q'], additionalProperties: false }
const INPUT = { q: QUESTION, cache_control: { type: 'application-data', ttl: 'forever' } }

function freeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}
function history() {
  return {
    model: 'm', max_tokens: 64, stream: false,
    system: [{ type: 'text', text: 'Keep all instructions.' }, { type: 'text', text: 'Keep order too.\nSecond line.' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: QUESTION }, { type: 'text', text: 'Second user block.' }] },
      { role: 'assistant', content: [
        { type: 'text', text: 'Before tools.' },
        { type: 'tool_use', id: 'toolu_first', name: 'lookup', input: structuredClone(INPUT) },
        { type: 'tool_use', id: 'toolu_second', name: 'lookup', input: { q: 'second' } }
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'toolu_second', is_error: false, content: [{ type: 'text', text: 'Second result.' }] },
        { type: 'tool_result', tool_use_id: 'toolu_first', content: [{ type: 'text', text: 'First result "\\\n中文' }, { type: 'text', text: 'Still first.' }] },
        { type: 'text', text: 'After results.' }
      ] }
    ],
    tools: [{ name: 'lookup', description: 'Look up without losing fields.', input_schema: structuredClone(PARAMS) },
      { type: 'custom', name: 'unused', description: 'Retain tool order.', input_schema: { type: 'object', properties: {} } }]
  }
}
const LOCATIONS = [
  ['request automatic', 'cache_control', (body) => body],
  ['top-level system text', 'system.cache_control', (body) => body.system[0]],
  ...['system', 'developer'].map((role) => [`compatibility ${role} text`, 'messages.content.cache_control', (body) => {
    body.messages.unshift({ role, content: [{ type: 'text', text: `${role} instructions.` }] })
    return body.messages[0].content[0]
  }]),
  ['user text', 'messages.content.cache_control', (body) => body.messages[0].content[0]],
  ['assistant text', 'messages.content.cache_control', (body) => body.messages[1].content[0]],
  ['user image', 'messages.content.cache_control', (body) => {
    body.messages[0].content.splice(1, 0, structuredClone(IMAGE)); return body.messages[0].content[1]
  }],
  ['tool use', 'messages.content.cache_control', (body) => body.messages[1].content[1]],
  ['tool result', 'messages.content.cache_control', (body) => body.messages[2].content[0]],
  ['nested tool result text', 'tool_result.content.cache_control', (body) => body.messages[2].content[1].content[1]],
  ['nested tool result image', 'tool_result.content.cache_control', (body) => {
    body.messages[2].content[1].content.push(structuredClone(IMAGE)); return body.messages[2].content[1].content[2]
  }],
  ...['tool', 'function'].map((role) => [`compatibility ${role} result text`, 'messages.content.cache_control', (body) => {
    body.messages[2] = { role, tool_call_id: 'toolu_first', content: [{ type: 'text', text: 'Compatibility result.' }] }
    return body.messages[2].content[0]
  }]),
  ['function tool', 'tools.cache_control', (body) => body.tools[0]],
  ['explicit custom tool', 'tools.cache_control', (body) => body.tools[1]]
]
const INVALID_HINTS = [
  ['string', 'ephemeral', ''], ['number', 5, ''], ['boolean', true, ''], ['array', [], ''],
  ['array of hint', [{ type: 'ephemeral' }], ''], ['missing type', {}, '.type'],
  ['unknown type', { type: 'persistent' }, '.type'], ['null type', { type: null }, '.type'],
  ['numeric type', { type: 1 }, '.type'], ['unsupported ttl', { type: 'ephemeral', ttl: '1d' }, '.ttl'],
  ['wrong-case ttl', { type: 'ephemeral', ttl: '5M' }, '.ttl'], ['numeric ttl', { type: 'ephemeral', ttl: 300 }, '.ttl'],
  ['null ttl', { type: 'ephemeral', ttl: null }, '.ttl'], ['object ttl', { type: 'ephemeral', ttl: {} }, '.ttl'],
  ['undefined ttl', { type: 'ephemeral', ttl: undefined }, '.ttl'],
  ['extra control', { type: 'ephemeral', scope: 'global' }, '.scope'],
  ['extra strict control', { type: 'ephemeral', strict: false }, '.strict'],
  ['null extra control', { type: 'ephemeral', ttl: '1h', safety: null }, '.safety']
]
function fieldError(run, field) {
  assert.throws(run, (error) => {
    assert.equal(error.name, 'ProtocolConversionError'); assert.equal(error.field, field)
    assert(error.message.startsWith(`${field}:`)); return true
  })
}

// The reported client-side failure: only system.cache_control changes relative to the plain request.
test('screenshot system cache hint converts to Chat without losing a single instruction', () => {
  const body = freeze({ model: 'm', max_tokens: 64,
    system: [{ type: 'text', text: 'Keep all instructions.', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: QUESTION }] })
  const original = structuredClone(body)
  const request = decodeRequest('anthropic', body, 'fallback')
  assert.deepEqual(request.system, ['Keep all instructions.'])
  assert.deepEqual(encodeRequest('openai-chat', request), { model: 'm', max_tokens: 64, stream: false,
    messages: [{ role: 'system', content: 'Keep all instructions.' }, { role: 'user', content: QUESTION }] })
  assert.deepEqual(body, original)
})

for (const [location, field, locate] of LOCATIONS) {
  test(`legal ephemeral hints are content-neutral: ${location}`, () => {
    for (const hint of HINTS) {
      const body = history(); const block = locate(body)
      const expected = decodeRequest('anthropic', freeze(structuredClone(body)), 'm')
      block.cache_control = structuredClone(hint)
      const original = structuredClone(body)
      const actual = decodeRequest('anthropic', freeze(body), 'm')
      assert.deepEqual(actual, expected, `${location}, ${JSON.stringify(hint)}`)
      assert.deepEqual(encodeRequest('anthropic', actual), encodeRequest('anthropic', expected))
      for (const target of TARGETS) {
        assert.deepEqual(encodeRequest(target, actual), encodeRequest(target, expected), target)
      }
      assert.deepEqual(body, original, 'decoding and encoding must not mutate the caller')
      assert.equal(Object.hasOwn(actual, 'cache_control'), false)
      assert.equal(Object.hasOwn(actual, 'usage'), false, 'request IR must not invent cache usage')
    }
  })
  test(`illegal cache hints identify their exact field: ${location}`, () => {
    for (const [name, hint, suffix] of INVALID_HINTS) {
      const body = history(); locate(body).cache_control = structuredClone(hint)
      const original = structuredClone(body)
      fieldError(() => decodeRequest('anthropic', freeze(body), 'm'), field + suffix)
      assert.deepEqual(body, original, name)
    }
  })
}

test('optional null/undefined cache_control remains an absent hint, including nested/compatibility paths', () => {
  for (const [, , locate] of LOCATIONS) for (const value of [null, undefined]) {
    const body = history(); const block = locate(body)
    const expected = decodeRequest('anthropic', structuredClone(body), 'm')
    block.cache_control = value
    assert.deepEqual(decodeRequest('anthropic', freeze(body), 'm'), expected)
  }
})

test('cache hints preserve complete historical text, call IDs, result order and schemas', () => {
  const body = history()
  body.system[0].cache_control = HINTS[0]
  body.messages[1].content[1].cache_control = HINTS[1]
  body.messages[2].content[1].content[0].cache_control = HINTS[2]
  body.tools[0].cache_control = HINTS[0]
  const actual = decodeRequest('anthropic', freeze(body), 'm')
  assert.deepEqual(actual.system, ['Keep all instructions.', 'Keep order too.\nSecond line.'])
  assert.deepEqual(actual.messages[0].parts, [{ type: 'text', text: QUESTION }, { type: 'text', text: 'Second user block.' }])
  assert.deepEqual(actual.messages[1].parts, [{ type: 'text', text: 'Before tools.' },
    { type: 'tool_call', id: 'toolu_first', name: 'lookup', arguments: JSON.stringify(INPUT) },
    { type: 'tool_call', id: 'toolu_second', name: 'lookup', arguments: JSON.stringify({ q: 'second' }) }])
  assert.deepEqual(actual.messages[2].parts, [
    { type: 'tool_result', toolCallId: 'toolu_second', content: [{ type: 'text', text: 'Second result.' }] },
    { type: 'tool_result', toolCallId: 'toolu_first', content: [{ type: 'text', text: 'First result "\\\n中文' }, { type: 'text', text: 'Still first.' }] },
    { type: 'text', text: 'After results.' }
  ])
  assert.deepEqual(actual.tools.map((tool) => tool.name), ['lookup', 'unused'])
  assert.deepEqual(actual.tools[0].parameters, PARAMS)
  const chat = encodeRequest('openai-chat', actual)
  assert.deepEqual(chat.messages[2].tool_calls.map((call) => call.id), ['toolu_first', 'toolu_second'])
  assert.deepEqual(JSON.parse(chat.messages[2].tool_calls[0].function.arguments), INPUT)
  assert.deepEqual(chat.messages.slice(3, 5).map((message) => message.tool_call_id), ['toolu_second', 'toolu_first'])
  const responses = encodeRequest('openai-responses', actual)
  assert.deepEqual(responses.input.filter((item) => item.type === 'function_call').map((item) => item.call_id), ['toolu_first', 'toolu_second'])
  assert.deepEqual(responses.input.filter((item) => item.type === 'function_call_output').map((item) => item.call_id), ['toolu_second', 'toolu_first'])
  assert.deepEqual(responses.tools[0].parameters, PARAMS)
  assert.equal(responses.tools[0].strict, false, 'cache optimization must not strengthen the original schema')
})

const BOUNDARIES = [
  ['server tool history', 'messages.content.type', (body) => body.messages[1].content.push({ type: 'server_tool_use', id: 'server', name: 'web_search', input: {}, cache_control: HINTS[0] })],
  ['server tool definition', 'tools.type', (body) => { body.tools[0].type = 'web_search_20250305' }],
  ['system image', 'system', (body) => { body.system[0] = { ...structuredClone(IMAGE), cache_control: HINTS[0] } }],
  ['invalid function schema', 'tools.input_schema', (body) => { body.tools[0].input_schema = [] }],
  ['invalid tool input', 'tool_use.input', (body) => { body.messages[1].content[1].input = 'not an object' }]
]
for (const [name, field, mutate] of BOUNDARIES) test(`legal cache hints do not relax ${name}`, () => {
  const body = history(); body.tools[0].cache_control = HINTS[0]
  body.system[0].cache_control = HINTS[0]; body.messages[2].content[0].cache_control = HINTS[0]
  mutate(body); fieldError(() => decodeRequest('anthropic', freeze(body), 'm'), field)
})

const CHAT_RESPONSE = { id: 'chat_fixture', object: 'chat.completion', created: 1, model: 'm',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Synthetic answer.' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }
const JSON_HEADERS = { 'content-type': 'application/json' }

for (const stream of [false, true]) test(`in-memory gateway screenshot succeeds without fabricated cache usage (${stream ? 'SSE' : 'JSON'})`, async (t) => {
  const f = await fixture(t)
  const body = { model: 'm', max_tokens: 64, stream,
    system: [{ type: 'text', text: 'Keep all instructions.', cache_control: HINTS[0] }], messages: [{ role: 'user', content: QUESTION }] }
  const result = await f.send({ body: JSON.stringify(CHAT_RESPONSE), headers: JSON_HEADERS }, 'anthropic', stream, { payload: JSON.stringify(body) })
  assert.equal(result.statusCode, 200, result.body); assert.equal(f.calls.length, 1)
  const upstream = JSON.parse(f.calls[0].body.toString())
  assert.deepEqual(upstream.messages, [{ role: 'system', content: 'Keep all instructions.' }, { role: 'user', content: QUESTION }])
  assert.equal(Object.hasOwn(upstream, 'cache_control'), false)
  assert.equal(upstream.stream, true)
  assert(result.body.includes('Synthetic answer.'))
  const usage = stream ? result.body.split('\n').filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice(5)))
    .find((event) => event.type === 'message_delta').usage : JSON.parse(result.body).usage
  assert.equal(usage.input_tokens, 10); assert.equal(usage.output_tokens, 2)
  assert.equal(usage.cache_read_input_tokens ?? 0, 0); assert.equal(usage.cache_creation_input_tokens ?? 0, 0)
})

test('in-memory gateway rejects invalid hints at every decoded location before contacting upstream', async (t) => {
  const f = await fixture(t)
  for (const [location, field, locate] of LOCATIONS) {
    const body = history(); locate(body).cache_control = { type: 'ephemeral', ttl: 'forever' }
    const result = await f.send({ body: JSON.stringify(CHAT_RESPONSE), headers: JSON_HEADERS }, 'anthropic', false, { payload: JSON.stringify(body) })
    assert.equal(result.statusCode, 400, location)
    assert(result.body.includes(`${field}.ttl`), result.body)
  }
  assert.equal(f.calls.length, 0)
})

for (const stream of [false, true]) test(`native Anthropic cache hints and usage remain byte-exact (${stream ? 'SSE' : 'JSON'})`, async (t) => {
  const f = await fixture(t, { protocols: ['anthropic'] })
  const response = { id: 'msg_native', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'Native.' }],
    stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 7, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } }
  const responseBytes = stream ? frame({ type: 'message_start', message: { ...response, content: [] } }, 'message_start')
    + frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: response.usage }, 'message_delta')
    + frame({ type: 'message_stop' }, 'message_stop') : ' ' + JSON.stringify(response, null, 2) + '\n'
  for (const [location, , locate] of LOCATIONS) {
    const body = history(); body.stream = stream; locate(body).cache_control = { type: 'ephemeral', ttl: '1h' }
    const inputBytes = '\n' + JSON.stringify(body, null, 2).replace('64', '6.4e1').replace('中文', '\\u4e2d\\u6587') + '\n'
    const result = await f.send({ body: responseBytes, headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' } },
      'anthropic', stream, { payload: inputBytes })
    assert.equal(result.statusCode, 200, location)
    assert.deepEqual(f.calls.at(-1).body, Buffer.from(inputBytes), `native ${location} must not traverse IR or reserialize JSON`)
    assert.equal(result.body, responseBytes, `native response caching counters and bytes must remain intact: ${location}`)
  }
})
