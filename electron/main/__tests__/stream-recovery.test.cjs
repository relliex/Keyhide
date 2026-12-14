const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { loadBackend } = require('./load-backend.cjs')

const load = loadBackend()
const { decodeStream, aggregateStream, createStreamEncoder, pipeConvertedStream } = load(path.resolve(__dirname, '../protocols/stream.ts'))
const { decodeResponse, encodeResponse } = load(path.resolve(__dirname, '../protocols/responses.ts'))

const MAX_CONTENT = 16 * 1024 * 1024
const usage = { input: 3, output: 7, cacheRead: 2, reasoning: 1 }
const chunk = (delta = {}, finish_reason = null) => ({
  id: 'chat-test', model: 'synthetic-model', choices: [{ index: 0, delta, finish_reason }]
})
const data = (value) => `data: ${JSON.stringify(value)}\n\n`
const done = 'data: [DONE]\n\n'
async function* source(values) { for (const value of values) yield value }
const chatSource = (values) => source(values.map((value) => typeof value === 'string' ? value : data(value)))
const tool = (index, name, args, id) => ({ index, ...(id === undefined ? {} : { id }), type: 'function', function: { ...(name === undefined ? {} : { name }), ...(args === undefined ? {} : { arguments: args }) } })
async function events(protocol, values) {
  const result = []
  for await (const event of decodeStream(protocol, source(values))) result.push(event)
  return result
}
async function failure(protocol, values) {
  const emitted = []
  let error
  try { for await (const event of decodeStream(protocol, source(values))) emitted.push(event) } catch (caught) { error = caught }
  assert.ok(error, 'expected conversion to fail')
  return { emitted, error }
}
function parsed(frames) {
  return frames.map((frame) => {
    const match = /^event: ([^\n]+)\ndata: (.+)\n\n$/.exec(frame)
    assert.ok(match, 'expected named SSE frame')
    const body = JSON.parse(match[2])
    assert.equal(body.type, match[1])
    return body
  })
}
const response = (stopReason, content) => ({ id: 'resp-test', model: 'synthetic-model', created: 1700000000000, content, stopReason, usage })

// All cases are synthetic; the scoped loader does not boot Electron or access storage.
test('Chat exposes early text but buffers fragmented tool names and arguments until [DONE]', async () => {
  let reachedTerminal = false
  async function* upstream() {
    yield data(chunk({ content: 'Before ' }))
    yield data(chunk({ tool_calls: [tool(0, 'get_', '{"city":', 'call-weather')] }))
    yield data(chunk({ tool_calls: [tool(0, 'weather', '"Helsinki"}')] }))
    yield data(chunk({ content: 'after' }))
    yield data(chunk({}, 'tool_calls'))
    reachedTerminal = true
    yield done
  }
  const collected = []
  for await (const event of decodeStream('openai-chat', upstream())) {
    if (event.type === 'text_delta') assert.equal(reachedTerminal, false, 'text must not wait for terminal')
    if (event.type.startsWith('tool_')) assert.equal(reachedTerminal, true, 'no tool metadata or input before terminal')
    collected.push(event)
  }
  assert.deepEqual(collected.filter((event) => event.type === 'tool_start'), [{ type: 'tool_start', index: 1, id: 'call-weather', name: 'get_weather' }])
  assert.deepEqual(collected.filter((event) => event.type === 'tool_args_delta'), [{ type: 'tool_args_delta', index: 1, delta: '{"city":"Helsinki"}' }])
  assert.equal(collected.filter((event) => event.type === 'tool_end').length, 1)
  assert.equal(collected.at(-1).stopReason, 'tool_calls')
  const aggregated = await aggregateStream('openai-chat', upstream())
  assert.deepEqual(aggregated.content, [
    { type: 'text', text: 'Before ' },
    { type: 'tool_call', id: 'call-weather', name: 'get_weather', arguments: '{"city":"Helsinki"}' },
    { type: 'text', text: 'after' }
  ])
})

test('Chat accepts name/ID arriving after argument fragments and keeps parallel call order', async () => {
  const collected = await events('openai-chat', [
    data(chunk({ tool_calls: [tool(1, undefined, '{"b":'), tool(0, 'get_', '{"a":', 'call-a')] })),
    data(chunk({ tool_calls: [tool(0, 'weather', '1}'), tool(1, 'lookup', '2}', 'call-b')] })),
    data(chunk({}, 'tool_calls')), done
  ])
  assert.deepEqual(collected.filter((event) => event.type === 'tool_start').map(({ index, id, name }) => ({ index, id, name })), [
    { index: 0, id: 'call-b', name: 'lookup' },
    { index: 1, id: 'call-a', name: 'get_weather' }
  ])
})

test('Chat generated call IDs are distinct from supplied IDs and each other', async () => {
  const collected = await events('openai-chat', [
    data(chunk({ tool_calls: [tool(0, 'first', '{}'), tool(1, 'second', '{}', 'call_0'), tool(2, 'third', '{}')] })),
    data(chunk({}, 'tool_calls')), done
  ])
  const ids = collected.filter((event) => event.type === 'tool_start').map((event) => event.id)
  assert.equal(new Set(ids).size, 3)
  assert.equal(ids[1], 'call_0')
  assert.ok(ids.every(Boolean))
})

for (const [label, values] of [
  ['missing finish_reason', [chunk({ tool_calls: [tool(0, 'get_', '{}', 'call-a')] }), done]],
  ['empty finish_reason', [chunk({ tool_calls: [tool(0, 'get_', '{}', 'call-a')] }), chunk({}, ''), done]],
  ['length-truncated name with valid JSON', [chunk({ tool_calls: [tool(0, 'get_', '{}', 'call-a')] }), chunk({}, 'length'), done]],
  ['filtered tool with valid JSON', [chunk({ tool_calls: [tool(0, 'get_weather', '{}', 'call-a')] }), chunk({}, 'content_filter'), done]],
  ['truncated arguments', [chunk({ tool_calls: [tool(0, 'get_weather', '{"city":', 'call-a')] }), chunk({}, 'tool_calls'), done]],
  ['non-object arguments', [chunk({ tool_calls: [tool(0, 'get_weather', '[]', 'call-a')] }), chunk({}, 'tool_calls'), done]],
  ['missing name', [chunk({ tool_calls: [tool(0, undefined, '{}', 'call-a')] }), chunk({}, 'tool_calls'), done]],
  ['changed ID', [chunk({ tool_calls: [tool(0, 'get_', '{', 'call-a')] }), chunk({ tool_calls: [tool(0, 'weather', '}', 'call-b')] }), chunk({}, 'tool_calls'), done]],
  ['duplicate IDs', [chunk({ tool_calls: [tool(0, 'a', '{}', 'same'), tool(1, 'b', '{}', 'same')] }), chunk({}, 'tool_calls'), done]],
  ['invalid later call', [chunk({ tool_calls: [tool(0, 'a', '{}', 'first'), tool(1, 'b', '{', 'second')] }), chunk({}, 'tool_calls'), done]],
  ['error terminal', [chunk({ tool_calls: [tool(0, 'a', '{}', 'first')] }), chunk({}, 'error'), done]],
  ['duplicate finish_reason', [chunk({ tool_calls: [tool(0, 'a', '{}', 'first')] }), chunk({}, 'tool_calls'), chunk({}, 'tool_calls'), done]],
  ['content after finish_reason', [chunk({ tool_calls: [tool(0, 'a', '{}', 'first')] }), chunk({}, 'tool_calls'), chunk({ tool_calls: [tool(0, 'b', '')] }), done]]
]) {
  test(`Chat rejects ${label} before emitting any executable tool`, async () => {
    const { emitted, error } = await failure('openai-chat', values.map((value) => typeof value === 'string' ? value : data(value)))
    assert.equal(error.name, 'ProtocolConversionError')
    assert.equal(emitted.some((event) => event.type.startsWith('tool_')), false)
    assert.equal(emitted.some((event) => event.type === 'finish'), false)
  })
}

test('Chat permits a usage-only chunk after finish_reason and forwards the final usage', async () => {
  const collected = await events('openai-chat', [
    data(chunk({ tool_calls: [tool(0, 'get_', '{', 'call-a')] })),
    data(chunk({ tool_calls: [tool(0, 'weather', '}')] }, 'tool_calls')),
    data({ id: 'chat-test', model: 'synthetic-model', choices: [], usage: { prompt_tokens: 5, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 2 } } }), done
  ])
  assert.equal(collected.at(-1).usage.input, 3)
  assert.equal(collected.at(-1).usage.output, 7)
  assert.equal(collected.at(-1).usage.cacheRead, 2)
})

test('Chat buffered fragments retain the aggregate content bound before terminal', async () => {
  const piece = 'x'.repeat(1024 * 1024)
  const values = [data(chunk({ tool_calls: [tool(0, 'lookup', '{"arg":"', 'call-a')] }))]
  for (let i = 0; i < 16; i++) values.push(data(chunk({ tool_calls: [tool(0, undefined, piece)] })))
  const { emitted, error } = await failure('openai-chat', values)
  assert.match(error.message, /16 MiB/)
  assert.equal(emitted.some((event) => event.type.startsWith('tool_')), false)
})

test('Chat fragmented names are bounded, not an unbounded metadata buffer', async () => {
  const piece = 'x'.repeat(1024 * 1024)
  const values = []
  for (let i = 0; i <= MAX_CONTENT / piece.length; i++) values.push(data(chunk({ tool_calls: [tool(0, piece, i ? undefined : '{}', i ? undefined : 'call-a')] })))
  const { emitted, error } = await failure('openai-chat', values)
  assert.match(error.message, /16 MiB/)
  assert.equal(emitted.some((event) => event.type.startsWith('tool_')), false)
})

test('Chat combined text/tool blocks cannot exceed the block bound while tools are buffered', async () => {
  const values = []
  for (let i = 0; i < 513; i++) {
    values.push(data(chunk({ content: 'x' })))
    values.push(data(chunk({ tool_calls: [tool(i, 'lookup', '{}', `call-${i}`)] })))
  }
  const { emitted, error } = await failure('openai-chat', values)
  assert.match(error.message, /数量超限/)
  assert.equal(emitted.some((event) => event.type.startsWith('tool_')), false)
})

const signedGemini = (signature) => ({
  responseId: 'gemini-test', modelVersion: 'synthetic-model',
  candidates: [{ index: 0, content: { role: 'model', parts: [
    { functionCall: { id: 'unsigned', name: 'first', args: {} } },
    { functionCall: { id: 'signed', name: 'get_weather', args: { city: 'Helsinki' } }, thoughtSignature: signature }
  ] }, finishReason: 'STOP' }]
})

for (const signature of ['synthetic-signature', '', null]) {
  test(`Gemini JSON converts signed functionCall and caches non-empty signature ${JSON.stringify(signature)}`, () => {
    const decoded = decodeResponse('gemini', signedGemini(signature), 'fallback')
    assert.equal(decoded.content.filter((part) => part.type === 'tool_call').length, 2)
    assert.equal(decoded.stopReason, 'tool_calls')
  })
  test(`Gemini SSE converts signed functionCall cleanly ${JSON.stringify(signature)}`, async () => {
    const collected = await events('gemini', [data(signedGemini(signature))])
    assert.equal(collected.filter((event) => event.type === 'tool_end').length, 2)
    assert.equal(collected.at(-1).stopReason, 'tool_calls')
    const written = []
    const result = await pipeConvertedStream({ source: source([data(signedGemini(signature))]), upstreamProtocol: 'gemini', downstreamProtocol: 'openai-responses', model: 'synthetic-model', write: async (frame) => { written.push(frame) } })
    assert.equal(result.error, null)
    const output = parsed(written)
    assert.equal(output.at(-1).type, 'response.completed')
    assert.equal(output.filter((event) => event.type === 'response.output_item.added').length, 2)
  })
}

test('Gemini unsigned calls still convert, and no signatures are synthesized', async () => {
  const body = signedGemini('ignored')
  delete body.candidates[0].content.parts[1].thoughtSignature
  const decoded = decodeResponse('gemini', body, 'fallback')
  assert.equal(decoded.content.filter((part) => part.type === 'tool_call').length, 2)
  const collected = await events('gemini', [data(body)])
  assert.equal(collected.filter((event) => event.type === 'tool_end').length, 2)
  const encoded = encodeResponse('gemini', decoded)
  assert.ok(encoded.candidates[0].content.parts.every((part) => !Object.hasOwn(part, 'thoughtSignature')))
})

test('Gemini early text and later signed tool call both succeed cleanly', async () => {
  const early = { responseId: 'gemini-test', candidates: [{ index: 0, content: { parts: [{ text: 'Visible first' }] } }] }
  const collected = await events('gemini', [data(early), data(signedGemini('signed'))])
  assert.deepEqual(collected.filter((event) => event.type === 'text_delta').map((event) => event.text), ['Visible first'])
  assert.equal(collected.filter((event) => event.type === 'tool_end').length, 2)
  assert.equal(collected.at(-1).stopReason, 'tool_calls')
})

for (const stopReason of ['stop', 'tool_calls', 'stop_sequence', 'length', 'content_filter']) {
  const status = stopReason === 'length' || stopReason === 'content_filter' ? 'incomplete' : 'completed'
  test(`Responses JSON preserves ${status} message status for ${stopReason}`, () => {
    const body = encodeResponse('openai-responses', response(stopReason, [
      { type: 'text', text: 'partial text' },
      { type: 'tool_call', id: 'call-a', name: 'lookup', arguments: '{}' }
    ]))
    assert.equal(body.status, status)
    assert.equal(body.output[0].status, status)
    assert.equal(body.output[1].status, 'completed')
    assert.equal(body.incomplete_details?.reason, status === 'incomplete' ? stopReason === 'content_filter' ? 'content_filter' : 'max_output_tokens' : undefined)
    assert.deepEqual(decodeResponse('openai-responses', body, 'fallback').content, [
      { type: 'text', text: 'partial text' },
      { type: 'tool_call', id: 'call-a', name: 'lookup', arguments: '{}' }
    ])
  })

  test(`Responses SSE defers ordered item.done markers and preserves ${status} message status for ${stopReason}`, async () => {
    const encoder = createStreamEncoder('openai-responses', 'synthetic-model')
    const frames = []
    const push = (event) => {
      const output = encoder.push(event)
      frames.push(...output)
      return parsed(output)
    }
    push({ type: 'start', id: 'resp-test', model: 'synthetic-model', usage: { input: 3 } })
    push({ type: 'text_start', index: 10 })
    assert.equal(push({ type: 'text_delta', index: 10, text: 'first' })[0].type, 'response.output_text.delta')
    push({ type: 'tool_start', index: 20, id: 'call-a', name: 'lookup' })
    push({ type: 'tool_args_delta', index: 20, delta: '{"arg":1}' })
    push({ type: 'text_start', index: 30 })
    assert.equal(push({ type: 'text_delta', index: 30, text: 'second' })[0].type, 'response.output_text.delta')
    assert.deepEqual(push({ type: 'text_end', index: 30 }).map((event) => event.type), ['response.output_text.done', 'response.content_part.done'])
    assert.deepEqual(push({ type: 'tool_end', index: 20 }).map((event) => event.type), ['response.function_call_arguments.done'])
    assert.deepEqual(push({ type: 'text_end', index: 10 }).map((event) => event.type), ['response.output_text.done', 'response.content_part.done'])
    assert.equal(parsed(frames).some((event) => event.type === 'response.output_item.done'), false)
    const terminal = push({ type: 'finish', stopReason, usage })
    assert.deepEqual(terminal.map((event) => event.type), ['response.output_item.done', 'response.output_item.done', 'response.output_item.done', `response.${status}`])
    assert.deepEqual(terminal.slice(0, -1).map((event) => event.output_index), [0, 1, 2])
    assert.deepEqual(terminal.slice(0, -1).map((event) => event.item.status), [status, 'completed', status])
    assert.deepEqual(terminal.at(-1).response.output, terminal.slice(0, -1).map((event) => event.item))
    const all = parsed(frames)
    assert.deepEqual(all.map((event) => event.sequence_number), all.map((_, i) => i))
    assert.equal(all.filter((event) => event.type === 'response.output_text.done').length, 2)
    assert.equal(all.filter((event) => event.type === 'response.content_part.done').length, 2)
    assert.equal(all.filter((event) => event.type === 'response.function_call_arguments.done').length, 1)
    assert.equal(all.filter((event) => event.type === `response.${status}`).length, 1)
    assert.deepEqual(encoder.end(), [])
    assert.throws(() => encoder.push({ type: 'finish', stopReason, usage }), /终态/)
    const aggregated = await aggregateStream('openai-responses', source(frames))
    assert.equal(aggregated.stopReason, status === 'incomplete' ? stopReason : 'tool_calls')
    assert.deepEqual(aggregated.content, [
      { type: 'text', text: 'first' },
      { type: 'tool_call', id: 'call-a', name: 'lookup', arguments: '{"arg":1}' },
      { type: 'text', text: 'second' }
    ])
  })
}

test('Responses SSE missing generation terminal never manufactures completed item or envelope', () => {
  const encoder = createStreamEncoder('openai-responses', 'synthetic-model')
  const output = []
  for (const event of [
    { type: 'start', id: 'resp-test', model: 'synthetic-model' },
    { type: 'text_start', index: 0 },
    { type: 'text_delta', index: 0, text: 'partial' },
    { type: 'text_end', index: 0 }
  ]) output.push(...encoder.push(event))
  output.push(...encoder.end())
  const decoded = parsed(output)
  assert.equal(decoded.at(-1).type, 'error')
  assert.equal(decoded.some((event) => event.type === 'response.output_item.done'), false)
  assert.equal(decoded.some((event) => event.type === 'response.completed' || event.type === 'response.incomplete'), false)
})

test('Responses SSE terminal decoder rejects mismatched completed envelope and incomplete message', async () => {
  const encoder = createStreamEncoder('openai-responses', 'synthetic-model')
  const output = []
  for (const event of [
    { type: 'start', id: 'resp-test', model: 'synthetic-model' },
    { type: 'text_start', index: 0 },
    { type: 'text_delta', index: 0, text: 'partial' },
    { type: 'text_end', index: 0 },
    { type: 'finish', stopReason: 'length', usage }
  ]) output.push(...encoder.push(event))
  const all = parsed(output)
  all.at(-1).type = 'response.completed'
  all.at(-1).response.status = 'completed'
  const { error } = await failure('openai-responses', all.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`))
  assert.match(error.message, /completed/)
})

test('Chat fragmented function conversion emits the complete name to each downstream', async () => {
  for (const downstreamProtocol of ['anthropic', 'openai-chat', 'openai-responses', 'gemini']) {
    const frames = []
    const result = await pipeConvertedStream({
      source: chatSource([
        chunk({ tool_calls: [tool(0, 'get_', '{"city":', 'call-a')] }),
        chunk({ tool_calls: [tool(0, 'weather', '"Helsinki"}')] }),
        chunk({}, 'tool_calls'), done
      ]), upstreamProtocol: 'openai-chat', downstreamProtocol, model: 'synthetic-model', write: async (frame) => { frames.push(frame) }
    })
    assert.equal(result.error, null)
    const decoded = await aggregateStream(downstreamProtocol, source(frames))
    assert.deepEqual(decoded.content, [{ type: 'tool_call', id: 'call-a', name: 'get_weather', arguments: '{"city":"Helsinki"}' }])
  }
})
