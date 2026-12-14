const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { loadBackend } = require('./load-backend.cjs')
const protocols = loadBackend()(path.resolve(__dirname, '../../shared/protocols.ts'))

test('Responses namespace with Chat endpoint gives actionable guidance without falsifying protocol', () => {
  assert.equal(protocols.detectGenerationProtocol('/v1/chat/completions'), 'openai-chat')
  const guidance = protocols.protocolEntryMismatch('/responses/v1/chat/completions', 'openai-chat')
  assert.match(guidance, /客户端实际发送了 OpenAI Chat Completions/)
  assert.match(guidance, /\/responses\/v1\/responses/)
  assert.equal(protocols.protocolEntryMismatch('/responses/v1/responses', 'openai-responses'), null)
  assert.equal(protocols.protocolEntryMismatch('/v1/chat/completions', 'openai-chat'), null)
  assert.equal(protocols.protocolEntryMismatch('/responses/v1/models', 'openai-chat'), null)
})

test('platform-pinned endpoints retain pinned guidance and legacy log normalization', () => {
  assert.match(protocols.protocolEntryMismatch('/p_1/responses/v1/chat/completions?x=1', 'openai'), /\/p_1\/responses\/v1\/responses/)
  assert.equal(protocols.protocolEntryMismatch('/p_1/responses/v1/responses', 'openai-responses'), null)
  assert.equal(protocols.protocolEntryMismatch('/p_1/v1/chat/completions', 'openai-chat'), null)
})
