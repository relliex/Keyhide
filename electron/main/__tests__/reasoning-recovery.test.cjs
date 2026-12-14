const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { loadBackend } = require('./load-backend.cjs')
const { decodeRequest, encodeRequest } = loadBackend()(path.resolve(__dirname, '../protocols/requests.ts'))
const protocols = ['anthropic', 'openai-chat', 'openai-responses', 'gemini']
const body = (protocol) => protocol === 'anthropic' ? { model: 'm', max_tokens: 16384, messages: [{ role: 'user', content: 'hi' }] }
  : protocol === 'openai-chat' ? { model: 'm', messages: [{ role: 'user', content: 'hi' }] }
    : protocol === 'openai-responses' ? { model: 'm', input: 'hi' } : { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }
function setEffort(value, protocol, level) {
  if (protocol === 'anthropic') { value.thinking = { type: 'adaptive', display: 'omitted' }; value.output_config = { effort: level } }
  else if (protocol === 'openai-chat') value.reasoning_effort = level
  else if (protocol === 'openai-responses') value.reasoning = { effort: level }
  else value.generationConfig = { thinkingConfig: { thinkingLevel: level.toUpperCase(), includeThoughts: false }, maxOutputTokens: 16384 }
}
for (const source of protocols) for (const target of protocols) for (const level of ['low', 'medium', 'high']) {
  test(`qualitative reasoning ${level}: ${source} -> ${target}`, () => {
    const value = body(source); setEffort(value, source, level)
    const result = encodeRequest(target, decodeRequest(source, value, 'm'))
    if (target === 'anthropic') { assert.equal(result.thinking.type, 'adaptive'); assert.equal(result.output_config.effort, level) }
    if (target === 'openai-chat') assert.equal(result.reasoning_effort, level)
    if (target === 'openai-responses') assert.equal(result.reasoning.effort, level)
    if (target === 'gemini') assert.equal(result.generationConfig.thinkingConfig.thinkingLevel, level.toUpperCase())
  })
}
for (const target of ['openai-chat', 'openai-responses']) test(`adaptive thinking without explicit effort degrades to medium in ${target}`, () => {
  const value = body('anthropic'); value.thinking = { type: 'adaptive' }
  const result = encodeRequest(target, decodeRequest('anthropic', value, 'm'))
  if (target === 'openai-chat') assert.equal(result.reasoning_effort, 'medium')
  else assert.equal(result.reasoning.effort, 'medium')
})
for (const source of protocols) test(`reasoning summaries degrade cleanly while invalid effort still rejects: ${source}`, () => {
  const value = body(source)
  if (source === 'anthropic') {
    value.thinking = { type: 'adaptive', display: 'summarized' }
    assert.equal(decodeRequest(source, value, 'm').reasoning.mode, 'adaptive')
  } else if (source === 'openai-chat') {
    value.reasoning_effort = 'invalid'
    assert.throws(() => decodeRequest(source, value, 'm'))
  } else if (source === 'openai-responses') {
    value.reasoning = { effort: 'high', summary: 'auto' }
    assert.equal(decodeRequest(source, value, 'm').reasoning.effort, 'high')
  } else {
    value.generationConfig = { thinkingConfig: { includeThoughts: true } }
    assert.equal(decodeRequest(source, value, 'm').reasoning.mode, 'adaptive')
  }
})
test('fixed budget synthesizes Anthropic max_tokens when omitted, validates explicit limits, and buckets to OpenAI effort', () => {
  const value = body('gemini'); value.generationConfig = { thinkingConfig: { thinkingBudget: 8192 } }
  const synthesized = encodeRequest('anthropic', decodeRequest('gemini', value, 'm'))
  assert.equal(synthesized.max_tokens, 12288)
  assert.deepEqual(synthesized.thinking, { type: 'enabled', budget_tokens: 8192 })
  value.generationConfig.maxOutputTokens = 8192
  assert.throws(() => encodeRequest('anthropic', decodeRequest('gemini', value, 'm')), /小于实际 max_tokens/)
  value.generationConfig.maxOutputTokens = 16384
  const result = encodeRequest('anthropic', decodeRequest('gemini', value, 'm'))
  assert.equal(result.max_tokens, 16384); assert.deepEqual(result.thinking, { type: 'enabled', budget_tokens: 8192 })
  assert.equal(encodeRequest('openai-chat', decodeRequest('gemini', value, 'm')).reasoning_effort, 'medium')
  assert.equal(encodeRequest('openai-responses', decodeRequest('gemini', value, 'm')).reasoning.effort, 'medium')
})
test('disabled Gemini thinking encodes valid Anthropic disabled schema without display', () => {
  const value = body('gemini'); value.generationConfig = { thinkingConfig: { thinkingBudget: 0, includeThoughts: false } }
  const result = encodeRequest('anthropic', decodeRequest('gemini', value, 'm'))
  assert.deepEqual(result.thinking, { type: 'disabled' })
  assert.equal(decodeRequest('anthropic', result, 'm').reasoning.mode, 'disabled')
})
test('empty/null optional OpenAI reasoning does not invent explicit thinking intent', () => {
  for (const reasoning of [null, {}, { effort: null, summary: null }]) {
    const value = body('openai-responses'); value.reasoning = reasoning
    assert.equal(decodeRequest('openai-responses', value, 'm').reasoning, undefined)
  }
})
test('mixed Responses assistant messages and function calls form one Chat call group', () => {
  const value = { model: 'm', input: [
    { type: 'function_call', call_id: 'a', name: 'lookup', arguments: '{}' },
    { role: 'assistant', content: [{ type: 'output_text', text: 'working' }] },
    { type: 'function_call', call_id: 'b', name: 'lookup', arguments: '{}' },
    { type: 'function_call_output', call_id: 'b', output: 'B' },
    { type: 'function_call_output', call_id: 'a', output: 'A' }
  ] }
  const result = encodeRequest('openai-chat', decodeRequest('openai-responses', value, 'm'))
  assert.equal(result.messages.length, 3)
  assert.equal(result.messages[0].content, 'working')
  assert.deepEqual(result.messages[0].tool_calls.map(call => call.id), ['a', 'b'])
  assert.deepEqual(result.messages.slice(1).map(message => message.tool_call_id), ['b', 'a'])
})
test('Responses tools explicitly retain non-strict optional fields', () => {
  const value = body('openai-chat'); const parameters = { type: 'object', properties: { q: { type: 'string' }, limit: { type: 'number' } }, required: ['q'] }
  value.tools = [{ type: 'function', function: { name: 'lookup', strict: false, parameters } }]
  const result = encodeRequest('openai-responses', decodeRequest('openai-chat', value, 'm'))
  assert.equal(result.tools[0].strict, false); assert.deepEqual(result.tools[0].parameters, parameters)
})
test('empty Chat assistant text does not create empty Anthropic blocks beside a tool', () => {
  const value = body('openai-chat'); value.messages.push({ role: 'assistant', content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 'lookup', arguments: '{}' } }] })
  const result = encodeRequest('anthropic', decodeRequest('openai-chat', value, 'm'))
  assert.deepEqual(result.messages[1].content, [{ type: 'tool_use', id: 'a', name: 'lookup', input: {} }])
})
test('Chat refusal text retains assistant identity in Responses history', () => {
  const value = body('openai-chat'); value.messages.push({ role: 'assistant', content: null, refusal: 'Cannot help' }, { role: 'user', content: 'Why?' })
  const result = encodeRequest('openai-responses', decodeRequest('openai-chat', value, 'm'))
  assert.equal(result.input[1].role, 'assistant'); assert.equal(result.input[1].content[0].text, 'Cannot help')
})
test('advisory Anthropic tool examples are safely stripped instead of blocking cross-protocol tool use', () => {
  const value = body('anthropic'); value.tools = [{ name: 'lookup', input_schema: { type: 'object', properties: {} }, input_examples: [{ q: 'x' }] }]
  const decoded = decodeRequest('anthropic', value, 'm')
  assert.equal(decoded.tools[0].name, 'lookup')
})
