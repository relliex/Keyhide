'use strict'

// Synthetic Chat-compatible deltas only: no assertion about any supplier's actual wire.
// The scoped loader and shared injection fixture never boot Electron or read user storage.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { loadBackend } = require('./load-backend.cjs')
const { fixture } = require('./error-fixture.cjs')
const load = loadBackend()
const { decodeStream, aggregateStream, pipeConvertedStream } = load(path.resolve(__dirname, '../protocols/stream.ts'))
const { encodeResponse } = load(path.resolve(__dirname, '../protocols/responses.ts'))

const chunk = (delta = {}, finish_reason = null) => ({
  id: 'chat-nullable', model: 'm', choices: [{ index: 0, delta, finish_reason }]
})
const data = (body) => `data: ${JSON.stringify(body)}\n\n`
const done = 'data: [DONE]\n\n'
const calls = (...tool_calls) => chunk({ tool_calls })
const call = (index, id, name, args, type = 'function') => ({ index, id, type, function: { name, arguments: args } })
const complete = (values) => [...values, chunk({}, 'tool_calls'), done]
const wire = (values) => values.map((value) => typeof value === 'string' ? value : data(value)).join('')
async function* source(values, bytewise = false) {
  const bytes = Buffer.from(wire(values))
  if (bytewise) { for (let i = 0; i < bytes.length; i++) yield bytes.subarray(i, i + 1) }
  else yield bytes
}
function parsed(frames) {
  return frames.flatMap((frame) => {
    const payload = frame.split('\n').find((line) => line.startsWith('data: '))?.slice(6)
    if (!payload || payload === '[DONE]') return []
    return [JSON.parse(payload)]
  })
}
async function convert(values, downstreamProtocol = 'openai-responses', bytewise = false) {
  const frames = []
  const result = await pipeConvertedStream({ source: source(values, bytewise), upstreamProtocol: 'openai-chat', downstreamProtocol,
    model: 'm', write: async (frame) => { frames.push(frame) } })
  return { result, frames, events: parsed(frames) }
}
function assertCalls(actual, expected) {
  assert.equal(actual.length, expected.length)
  const ids = []
  actual.forEach((item, index) => {
    assert.equal(item.type, 'function_call')
    assert.equal(item.status, 'completed')
    assert.equal(item.name, expected[index].name)
    assert.equal(item.arguments, expected[index].args)
    assert.deepEqual(JSON.parse(item.arguments), JSON.parse(expected[index].args))
    if (expected[index].id !== undefined) assert.equal(item.call_id, expected[index].id)
    else assert.match(item.call_id, /^keyhide_call_/)
    ids.push(item.call_id)
  })
  assert.equal(new Set(ids).size, expected.length, 'IDs must be unique within each response')
}
async function assertResponses(values, expected, bytewise = false) {
  const aggregated = await aggregateStream('openai-chat', source(values, bytewise))
  assert.equal(aggregated.stopReason, 'tool_calls')
  const json = encodeResponse('openai-responses', aggregated)
  assert.equal(json.status, 'completed')
  assertCalls(json.output, expected)
  const { result, events, frames } = await convert(values, 'openai-responses', bytewise)
  assert.equal(result.error, null)
  const terminal = events.at(-1)
  assert.equal(terminal.type, 'response.completed')
  assertCalls(terminal.response.output, expected)
  const added = events.filter((event) => event.type === 'response.output_item.added')
  const closed = events.filter((event) => event.type === 'response.output_item.done')
  const args = events.filter((event) => event.type === 'response.function_call_arguments.done')
  assert.equal(added.length, expected.length)
  assert.equal(closed.length, expected.length)
  assert.equal(args.length, expected.length)
  added.forEach((event, index) => {
    const final = terminal.response.output[index]
    assert.equal(event.item.call_id, final.call_id, 'one stable call ID from added to completed')
    assert.equal(event.item.name, final.name)
    assert.equal(event.item.id, closed[index].item.id)
    assert.equal(args[index].item_id, final.id)
    assert.equal(args[index].arguments, final.arguments)
    const pieces = events.filter((part) => part.type === 'response.function_call_arguments.delta' && part.item_id === final.id)
    assert.equal(pieces.map((part) => part.delta).join(''), final.arguments)
    assert.deepEqual(closed[index].item, final)
  })
  assert.deepEqual(events.map((event) => event.sequence_number), events.map((_, index) => index))
  const streamed = await aggregateStream('openai-responses', (async function* () { yield* frames })())
  assert.deepEqual(streamed.content.map((part) => ({ name: part.name, arguments: part.arguments, id: part.id })),
    terminal.response.output.map((item) => ({ name: item.name, arguments: item.arguments, id: item.call_id })))
  return { aggregated, json, result, events }
}
const expected = [{ id: 'call_1', name: 'echo', args: '{"value":1}' }]
const reproduction = complete([
  calls(call(0, 'call_1', 'echo', '{"value":')),
  calls({ index: 0, id: null, function: { name: null, arguments: '1}' } })
])

test('nullable continuation ID/name preserves the original call in Responses JSON and SSE', async () => {
  await assertResponses(reproduction, expected)
  let reachedDone = false
  async function* upstream() {
    for (const body of reproduction) {
      if (body === done) reachedDone = true
      yield typeof body === 'string' ? body : data(body)
    }
  }
  const emitted = []
  for await (const event of decodeStream('openai-chat', upstream())) {
    if (event.type.startsWith('tool_')) assert.equal(reachedDone, true, 'do not expose runnable tools before [DONE]')
    emitted.push(event)
  }
  assert.deepEqual(emitted.filter((event) => event.type === 'tool_start'), [{ type: 'tool_start', index: 0, id: 'call_1', name: 'echo' }])
})

// All null/omitted combinations of optional string/type metadata, between real fragments.
for (let mask = 0; mask < 16; mask++) {
  test(`optional Chat delta metadata null/omitted combination ${mask}`, async () => {
    const metadata = Array.from({ length: 4 }, (_, bit) => mask & (1 << bit) ? null : undefined)
    await assertResponses(complete([
      calls(call(0, 'call_1', 'ec', '{"value":')),
      calls({ index: 0, id: metadata[0], type: metadata[1], function: { name: metadata[2], arguments: metadata[3] } }),
      calls(call(0, null, 'ho', '1}', null))
    ]), expected)
  })
}

for (const value of [null, undefined]) {
  test(`function ${String(value)} metadata-only frames collect ID without fabricating arguments`, async () => {
    await assertResponses(complete([
      calls({ index: 0, id: 'call_1', type: null, function: value }),
      calls(call(0, null, 'ec', '{"value":')),
      calls({ index: 0, id: null, function: value }),
      calls(call(0, undefined, 'ho', '1}'))
    ]), expected)
  })
}

test('late ID is collected from function:null after null ID/name deltas', async () => {
  await assertResponses(complete([
    calls(call(0, null, null, '{"value":', null)),
    calls({ index: 0, id: 'call_1', function: null }),
    calls(call(0, null, 'ec', null, null)),
    calls(call(0, 'call_1', 'ho', '1}'))
  ]), expected)
})

test('parallel out-of-order ordinals keep their own nullable fragments and late IDs', async () => {
  await assertResponses(complete([
    calls(call(7, null, 'lo', '{"b":', null), call(2, 'call_1', 'ec', '{"value":')),
    calls(call(2, null, 'ho', '1}', null), { index: 7, id: 'call_b', function: null }),
    calls(call(7, null, 'okup', '2}', null), call(2, null, null, null, null))
  ]), [{ id: 'call_b', name: 'lookup', args: '{"b":2}' }, ...expected])
})

test('Unicode names, UTF-8 byte splits and split JSON escapes survive nullable deltas', async () => {
  await assertResponses(complete([
    calls(call(0, 'call_1', 'echo_北', '{"value":"北')),
    calls(call(0, null, null, '京\\uD842', null)),
    calls(call(0, null, '京', '\\uDFB7"}', null))
  ]), [{ id: 'call_1', name: 'echo_北京', args: '{"value":"北京\\uD842\\uDFB7"}' }], true)
})

test('missing IDs stay missing until final unique local ID allocation', async () => {
  await assertResponses(complete([
    calls(call(0, null, 'first', '{'), call(1, undefined, 'second', '{'), call(2, 'call_explicit', 'third', '{')),
    calls(call(1, null, null, '}', null), call(2, null, null, '}', null), call(0, undefined, null, '}', null)),
    calls({ index: 0, function: null }, call(1, null, null, null, null))
  ]), [{ name: 'first', args: '{}' }, { name: 'second', args: '{}' }, { id: 'call_explicit', name: 'third', args: '{}' }])
})

test('literal string null is data, not an absent ID/name/value', async () => {
  await assertResponses(complete([
    calls(call(0, 'null', 'null', '{"value":"null"}')),
    calls(call(0, null, null, null, null))
  ]), [{ id: 'null', name: 'null', args: '{"value":"null"}' }])
})

test('null optional delta containers do not close text or reject absent legacy/audio metadata', async () => {
  const values = [chunk({ content: 'before ', tool_calls: null, function_call: null, audio: null }),
    chunk({ content: 'after', tool_calls: null }), chunk({}, 'stop'), done]
  const result = await aggregateStream('openai-chat', source(values))
  assert.deepEqual(result.content, [{ type: 'text', text: 'before after' }])
  assert.equal(result.stopReason, 'stop')
})

test('nullable metadata keeps usage-only frames and final Responses usage', async () => {
  const values = [...reproduction.slice(0, -1), {
    id: 'chat-nullable', model: 'm', choices: [], usage: { prompt_tokens: 5, completion_tokens: 7,
      prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 } }
  }, done]
  const { aggregated, json, result, events } = await assertResponses(values, expected)
  assert.deepEqual(aggregated.usage, { input: 3, output: 7, cacheRead: 2, reasoning: 1 })
  assert.deepEqual(result.usage, aggregated.usage)
  assert.equal(json.usage.input_tokens, 5)
  assert.equal(json.usage.output_tokens, 7)
  assert.deepEqual(events.at(-1).response.usage, json.usage)
})

test('nullable metadata cannot reset buffered argument content accounting', async () => {
  const emitted = []
  async function* upstream() {
    yield data(calls(call(0, 'call_1', 'echo', '{"value":"')))
    const piece = 'x'.repeat(1024 * 1024)
    for (let i = 0; i < 16; i++) {
      yield data(calls(call(0, null, null, piece, null)))
      yield data(calls({ index: 0, id: null, type: null, function: null }))
    }
    yield data(calls(call(0, null, null, '"}', null)))
    yield data(chunk({}, 'tool_calls'))
    yield done
  }
  await assert.rejects(async () => { for await (const event of decodeStream('openai-chat', upstream())) emitted.push(event) }, /16 MiB/)
  assert.equal(emitted.some((event) => event.type.startsWith('tool_') || event.type === 'finish'), false)
})

for (const downstreamProtocol of ['anthropic', 'gemini']) {
  test(`nullable Chat tools share the fixed decoder when converting to ${downstreamProtocol}`, async () => {
    const { result, frames } = await convert(reproduction, downstreamProtocol)
    assert.equal(result.error, null)
    const response = await aggregateStream(downstreamProtocol, (async function* () { yield* frames })())
    assert.deepEqual(response.content, [{ type: 'tool_call', id: 'call_1', name: 'echo', arguments: '{"value":1}' }])
    assert.equal(response.stopReason, 'tool_calls')
  })
}

const nullable = calls(call(0, null, null, null, null))
const valid = calls(call(0, 'call_1', 'echo', '{"value":1}'))
const invalidCases = [
  ['number ID', complete([valid, calls(call(0, 7, null, null, null))]), /tool_call.id/],
  ['object ID', complete([calls(call(0, { id: 'call_1' }, 'echo', '{}'))]), /tool_call.id/],
  ['conflicting ID after null', complete([valid, nullable, calls({ index: 0, id: 'different', function: null })]), /id 改变/],
  ['duplicate IDs across indices', complete([valid, nullable, calls(call(1, 'call_1', 'second', '{}'))]), /重复工具调用 id/],
  ['unknown non-null type', complete([valid, calls(call(0, null, null, null, 'custom'))]), /function 工具/],
  ['numeric non-null type', complete([calls(call(0, 'call_1', 'echo', '{}', 1))]), /function 工具/],
  ['object non-null type', complete([calls(call(0, 'call_1', 'echo', '{}', {}))]), /function 工具/],
  ['non-string name', complete([valid, calls(call(0, null, 1, null, null))]), /function.name/],
  ['object argument delta', complete([valid, calls(call(0, null, null, { value: 1 }, null))]), /function.arguments/],
  ['non-object function', complete([valid, calls({ index: 0, id: null, function: 'bad' })]), /tool_call.function/],
  ['array function', complete([calls({ index: 0, id: 'call_1', function: [] })]), /tool_call.function/],
  ['non-array tool_calls', complete([chunk({ tool_calls: {} })]), /stream.tool_calls/],
  ['null tool entry', complete([calls(null)]), /stream.tool_call/],
  ['null-only function with ID', complete([calls({ index: 0, id: 'call_1', function: null })]), /缺少名称/],
  ['null-only name', complete([calls(call(0, 'call_1', null, '{}', null))]), /缺少名称/],
  ['incomplete JSON', complete([calls(call(0, 'call_1', 'echo', '{"value":')), nullable]), /有效 JSON/],
  ['bad JSON', complete([calls(call(0, 'call_1', 'echo', '{"value":1,}')), nullable]), /有效 JSON/],
  ['array JSON', complete([calls(call(0, 'call_1', 'echo', '[]')), nullable]), /JSON 对象/],
  ['scalar JSON', complete([calls(call(0, 'call_1', 'echo', '1')), nullable]), /JSON 对象/],
  ['literal null JSON', complete([calls(call(0, 'call_1', 'echo', 'null')), nullable]), /JSON 对象/],
  ['length-truncated valid JSON', [valid, nullable, chunk({}, 'length'), done], /截断终态/],
  ['filtered valid JSON', [valid, nullable, chunk({}, 'content_filter'), done], /截断终态/],
  ['missing finish_reason', [valid, nullable, done], /缺少 finish_reason/],
  ['partial SSE at EOF', [valid, nullable, data(chunk({}, 'tool_calls')).slice(0, -1)], /帧结束前断开/],
  ['later invalid parallel call', complete([valid, nullable, calls(call(1, null, 'second', '{'))]), /有效 JSON/],
  ['error terminal', [valid, nullable, chunk({}, 'error'), done], /上游生成失败/],
  ['null metadata after finish', [valid, chunk({}, 'tool_calls'), nullable, done], /finish_reason 后/],
  ['non-null legacy function_call', complete([chunk({ function_call: {} })]), /旧式 function_call/],
  ['non-null audio', complete([chunk({ audio: {} })]), /音频流/]
]
for (const [label, values, message] of invalidCases) {
  test(`nullable compatibility still rejects ${label} without exposing executable tools`, async () => {
    const emitted = []
    await assert.rejects(async () => { for await (const event of decodeStream('openai-chat', source(values))) emitted.push(event) },
      (error) => error.name === 'ProtocolConversionError' && message.test(error.message))
    assert.equal(emitted.some((event) => event.type.startsWith('tool_') || event.type === 'finish'), false)
    await assert.rejects(aggregateStream('openai-chat', source(values)), message)
    const { result, events } = await convert(values)
    assert.match(result.error, message)
    assert.equal(result.errorDetail.status, 502)
    assert.equal(events.at(-1).type, 'error')
    assert.equal(events.some((event) => event.type === 'response.output_item.added' || event.type === 'response.completed'), false)
  })
}

for (const stream of [false, true]) {
  test(`in-memory Chat upstream -> Responses client with nullable tools, stream=${stream}`, async (t) => {
    const f = await fixture(t)
    const result = await f.send({ body: wire(reproduction) }, 'openai-responses', stream)
    assert.equal(result.statusCode, 200, result.payload)
    const response = stream ? parsed(result.payload.split('\n\n').map((part) => part + '\n\n')).at(-1).response : JSON.parse(result.payload)
    assert.equal(response.status, 'completed')
    assertCalls(response.output, expected)
    assert.equal(f.calls.length, 1)
    assert.equal(f.errors.length, 0)
    assert.equal(f.successes.length, 1)
  })
}

test('native Chat passthrough preserves every nullable wire byte with in-memory injection', async (t) => {
  const f = await fixture(t)
  const values = [reproduction[0], calls(call(0, null, null, null, null)), calls({ index: 0, id: null, function: null }), ...reproduction.slice(1)]
  const bytes = Buffer.from(': synthetic comment\r\n\r\n' + wire(values).replace(/\n/g, '\r\n'))
  const result = await f.send({ body: Array.from(bytes, (_, index) => bytes.subarray(index, index + 1)) }, 'openai-chat', true)
  assert.equal(result.statusCode, 200, result.payload)
  assert.deepEqual(result.rawPayload, bytes)
  assert.equal(f.calls.length, 1)
  assert.equal(f.errors.length, 0)
  assert.equal(f.successes.length, 1)
})
