'use strict'

const { test: nodeTest } = require('node:test')
const test = (name, body) => nodeTest(name, { timeout: 15000 }, body)
const assert = require('node:assert/strict')
const path = require('node:path')
const { loadBackend } = require('./load-backend.cjs')
const { fixture } = require('./error-fixture.cjs')

const ROOT = path.resolve(__dirname, '..')
const load = loadBackend()
const protocols = load(path.resolve(ROOT, '../shared/protocols.ts'))
const ir = load(path.join(ROOT, 'protocols/ir.ts'))
const reasoning = load(path.join(ROOT, 'protocols/reasoning.ts'))
const requests = load(path.join(ROOT, 'protocols/requests.ts'))
const responses = load(path.join(ROOT, 'protocols/responses.ts'))
const stream = load(path.join(ROOT, 'protocols/stream.ts'))
const upstreamHttp = load(path.join(ROOT, 'upstream/http.ts'))
const usage = load(path.join(ROOT, 'upstream/usage.ts'))
const errors = load(path.join(ROOT, 'upstream/errors.ts'))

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
/* 1. URL & Path Normalization (4 protocol entries + Gemini models)    */
/* ------------------------------------------------------------------ */

test('splitProxyPath normalizes omitted and duplicated version segments while rejecting bare prefixes and traversal', () => {
  // Omitted version prefixes (e.g. OpenCode @ai-sdk/anthropic & @ai-sdk/google against /claude and /gemini)
  assert.deepEqual(upstreamHttp.splitProxyPath('/claude/messages'), { upstreamPath: '/v1/messages', platformId: undefined, namespaceProtocol: 'anthropic' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/claude/models'), { upstreamPath: '/v1/models', platformId: undefined, namespaceProtocol: 'anthropic' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/chat/chat/completions'), { upstreamPath: '/v1/chat/completions', platformId: undefined, namespaceProtocol: 'openai-chat' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/responses/responses'), { upstreamPath: '/v1/responses', platformId: undefined, namespaceProtocol: 'openai-responses' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/gemini/models/gemini-2.5-pro:streamGenerateContent?alt=sse'), { upstreamPath: '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse', platformId: undefined, namespaceProtocol: 'gemini' })

  // Duplicated version prefixes
  assert.deepEqual(upstreamHttp.splitProxyPath('/chat/v1/v1/chat/completions'), { upstreamPath: '/v1/chat/completions', platformId: undefined, namespaceProtocol: 'openai-chat' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/responses/v1/v1/responses'), { upstreamPath: '/v1/responses', platformId: undefined, namespaceProtocol: 'openai-responses' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/claude/v1/v1/messages'), { upstreamPath: '/v1/messages', platformId: undefined, namespaceProtocol: 'anthropic' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/gemini/v1beta/v1beta/models/m:generateContent'), { upstreamPath: '/v1beta/models/m:generateContent', platformId: undefined, namespaceProtocol: 'gemini' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/gemini/v1/v1beta/models/m:generateContent'), { upstreamPath: '/v1beta/models/m:generateContent', platformId: undefined, namespaceProtocol: 'gemini' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/v1/v1/chat/completions'), { upstreamPath: '/v1/chat/completions' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/v1beta/v1beta/models/m:generateContent'), { upstreamPath: '/v1beta/models/m:generateContent' })

  // Platform-pinned omitted and duplicated versions
  assert.deepEqual(upstreamHttp.splitProxyPath('/p1/claude/messages'), { upstreamPath: '/v1/messages', platformId: 'p1', namespaceProtocol: 'anthropic' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/p1/gemini/models/m:generateContent'), { upstreamPath: '/v1beta/models/m:generateContent', platformId: 'p1', namespaceProtocol: 'gemini' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/p1/chat/v1/v1/chat/completions'), { upstreamPath: '/v1/chat/completions', platformId: 'p1', namespaceProtocol: 'openai-chat' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/p1/v1/v1/chat/completions'), { upstreamPath: '/v1/chat/completions', platformId: 'p1' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/p1/v1beta/v1beta/models/m:generateContent'), { upstreamPath: '/v1beta/models/m:generateContent', platformId: 'p1' })

  // Unified bare namespace roots (/chat, /responses, /claude, /gemini and /{platformId}/...) normalize cleanly
  assert.deepEqual(upstreamHttp.splitProxyPath('/chat'), { upstreamPath: '/v1', platformId: undefined, namespaceProtocol: 'openai-chat' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/responses'), { upstreamPath: '/v1', platformId: undefined, namespaceProtocol: 'openai-responses' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/claude'), { upstreamPath: '/v1', platformId: undefined, namespaceProtocol: 'anthropic' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/gemini'), { upstreamPath: '/v1beta', platformId: undefined, namespaceProtocol: 'gemini' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/p1/claude'), { upstreamPath: '/v1', platformId: 'p1', namespaceProtocol: 'anthropic' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/p1/responses'), { upstreamPath: '/v1', platformId: 'p1', namespaceProtocol: 'openai-responses' })

  // Unknown namespace segments and path traversals must still throw
  for (const bad of [
    '/chat/unknown', '/responses/unknown', '/claude/unknown', '/gemini/unknown', '/unknown/path',
    '/chat/v1/../../admin', '/v1/%2e%2e/secret', '/chat/v1/a%2Fb',
    '/gemini/v1beta/models/..%2Fsecret:generateContent',
    '/gemini/v1beta/models/a%2F..%2Fb:generateContent',
    '/gemini/v1beta/models/%2Fleading:generateContent'
  ]) {
    assert.throws(() => upstreamHttp.splitProxyPath(bad), `expected ${bad} to be rejected`)
  }
})

test('Gemini model paths support slash, colon, percent-encoded slash, and duplicated models/ prefix', () => {
  assert.deepEqual(protocols.geminiModelAction('/v1beta/models/vendor/model-x:latest:streamGenerateContent'), {
    version: 'v1beta', model: 'vendor/model-x:latest', action: 'streamGenerateContent', stream: true
  })
  assert.deepEqual(protocols.geminiModelAction('/v1beta/models/vendor%2Fmodel-x%3Alatest:generateContent'), {
    version: 'v1beta', model: 'vendor/model-x:latest', action: 'generateContent', stream: false
  })
  assert.deepEqual(protocols.geminiModelAction('/v1beta/models/models/gemini-2.5-pro:generateContent'), {
    version: 'v1beta', model: 'gemini-2.5-pro', action: 'generateContent', stream: false
  })
  assert.equal(protocols.geminiModelAction('/v1beta/models/..%2Fsecret:generateContent'), null)
  assert.equal(protocols.geminiModelAction('/v1beta/models/a/../b:generateContent'), null)

  // splitProxyPath accepts %2F strictly inside the model segment under /models/
  assert.deepEqual(upstreamHttp.splitProxyPath('/gemini/v1beta/models/vendor%2Fmodel:streamGenerateContent?alt=sse'), {
    upstreamPath: '/v1beta/models/vendor%2Fmodel:streamGenerateContent?alt=sse',
    platformId: undefined,
    namespaceProtocol: 'gemini'
  })
  assert.equal(protocols.detectGenerationProtocol('/v1beta/models/vendor%2Fmodel:streamGenerateContent'), 'gemini')
  assert.equal(protocols.targetGenerationPath('gemini', 'models/gemini-2.5-pro', true), '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse')
  assert.equal(protocols.retargetSameProtocolPath('/v1beta/models/alias:generateContent?foo=1', 'gemini', 'models/real-gem'), '/v1beta/models/real-gem:generateContent?foo=1')
  assert.equal(usage.requestMetadata(null, '', '/v1/models/vendor/model:latest').model, 'vendor/model:latest')

  // protocolEntryMismatch normalizes omitted and duplicated version segments
  assert.match(protocols.protocolEntryMismatch('/responses/chat/completions', 'openai-chat'), /\/responses\/v1\/responses/)
  assert.match(protocols.protocolEntryMismatch('/responses/v1/v1/chat/completions', 'openai-chat'), /\/responses\/v1\/responses/)
  assert.match(protocols.protocolEntryMismatch('/p1/claude/models/m:generateContent', 'gemini'), /\/p1\/claude\/v1\/messages/)
  assert.equal(protocols.protocolEntryMismatch('/gemini/models/m:generateContent', 'gemini'), null)
})

test('buildUpstreamUrl supports custom versioned OpenAI baseUrls and buildUpstreamHeaders strips Codex headers cross-protocol', () => {
  assert.equal(upstreamHttp.buildUpstreamUrl('https://ark.cn-beijing.volces.com/api/v3', '/v1/chat/completions').toString(), 'https://ark.cn-beijing.volces.com/api/v3/chat/completions')
  assert.equal(upstreamHttp.buildUpstreamUrl('https://open.bigmodel.cn/api/paas/v4/', '/v1/chat/completions').toString(), 'https://open.bigmodel.cn/api/paas/v4/chat/completions')
  assert.equal(upstreamHttp.buildUpstreamUrl('https://generativelanguage.googleapis.com/v1beta/openai', '/v1/chat/completions').toString(), 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
  assert.equal(upstreamHttp.buildUpstreamUrl('https://generativelanguage.googleapis.com/v1', '/v1beta/models/m:streamGenerateContent?alt=sse').toString(), 'https://generativelanguage.googleapis.com/v1beta/models/m:streamGenerateContent?alt=sse')
  assert.throws(() => upstreamHttp.buildUpstreamUrl('https://example.com/api/v3', '/v1/../../etc/passwd'))

  const geminiPlatform = { id: 'p', name: 'G', type: 'custom', upstreamProtocol: 'gemini', baseUrl: 'https://example.com', customHeaders: {}, keys: [] }
  const key = { id: 'k', label: 'k', key: 'secret-key' }
  const headers = upstreamHttp.buildUpstreamHeaders(geminiPlatform, key, {
    authorization: 'Bearer local',
    'x-codex-turn-metadata': 'abc',
    'x-codex-beta-features': 'foo',
    'x-goog-api-client': 'google-genai-sdk/1.85.0',
    originator: 'codex_cli_rs',
    'session-id': 's1',
    'thread-id': 't1',
    'x-client-request-id': 'r1',
    accept: 'text/event-stream'
  }, Buffer.from('{}'), true)
  assert.equal(headers['x-codex-turn-metadata'], undefined)
  assert.equal(headers['x-codex-beta-features'], undefined)
  assert.equal(headers['x-goog-api-client'], undefined)
  assert.equal(headers.originator, undefined)
  assert.equal(headers['session-id'], undefined)
  assert.equal(headers['thread-id'], undefined)
  assert.equal(headers['x-client-request-id'], undefined)
  assert.equal(headers.accept, 'text/event-stream, application/json')
  assert.equal(headers['x-goog-api-key'], 'secret-key')
})

/* ------------------------------------------------------------------ */
/* 2. Real Agent Protocol Quirks (Claude Code, Codex CLI, OpenCode)    */
/* ------------------------------------------------------------------ */

test('Claude Code adaptive thinking (display: updates) and thinking delta variants convert cleanly', async () => {
  const req = requests.decodeRequest('anthropic', {
    model: 'claude-opus-4-6',
    max_tokens: 16000,
    thinking: { type: 'adaptive', display: 'updates' },
    output_config: { effort: 'high' },
    messages: [{ role: 'user', content: 'hi' }]
  }, 'claude-opus-4-6')
  assert.equal(req.reasoning.mode, 'adaptive')
  assert.equal(req.reasoning.effort, 'high')
  assert.equal(req.reasoning.display, undefined)

  assert.equal(requests.encodeRequest('openai-chat', req).reasoning_effort, 'high')
  assert.deepEqual(requests.encodeRequest('openai-responses', req).reasoning, { effort: 'high' })
  assert.deepEqual(requests.encodeRequest('gemini', { ...req, model: 'gemini-3-pro' }).generationConfig.thinkingConfig, { thinkingLevel: 'HIGH' })

  assert.throws(() => requests.decodeRequest('anthropic', {
    model: 'm',
    thinking: { type: 'adaptive', display: 'INVALID SPACE' },
    messages: [{ role: 'user', content: 'hi' }]
  }, 'm'), /thinking\.display/)

  // Future *_delta inside a thinking block should be skipped cleanly, while text_delta on thinking still fails closed
  const events = await collectEvents('anthropic', [
    sseEvent('message_start', { type: 'message_start', message: { id: 'msg_1', model: 'm', usage: { input_tokens: 5, output_tokens: 0 } } }),
    sseEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } }),
    sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'summary_delta', text: 'short' } }),
    sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } }),
    sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }),
    sseEvent('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    sseEvent('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'done' } }),
    sseEvent('content_block_stop', { type: 'content_block_stop', index: 1 }),
    sseEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }),
    sseEvent('message_stop', { type: 'message_stop' })
  ])
  assert.equal(events.find((e) => e.type === 'text_delta').text, 'done')

  await assert.rejects(() => collectEvents('anthropic', [
    sseEvent('message_start', { type: 'message_start', message: { id: 'msg_2', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } }),
    sseEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'wrong' } })
  ]), /不匹配/)
})

test('Codex namespace tools, advisory web_search, and object function_call_output round-trip across protocols', async () => {
  const codexReq = {
    model: 'gpt-5',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'check goal' }] },
      { type: 'function_call', call_id: 'call_ns_1', name: 'get_goal', namespace: 'goals', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_ns_1', output: { status: 'active', id: 1 } }
    ],
    tools: [
      { type: 'function', name: 'exec_command', description: 'run', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
      {
        type: 'namespace', name: 'goals',
        tools: [{ type: 'function', name: 'get_goal', description: 'get current goal', parameters: { type: 'object', properties: {} } }]
      },
      { type: 'web_search' },
      { type: 'web_search_preview' }
    ],
    tool_choice: { type: 'function', name: 'get_goal', namespace: 'goals' }
  }
  const decoded = requests.decodeRequest('openai-responses', codexReq, 'gpt-5')
  assert.equal(decoded.tools.length, 2)
  assert.equal(decoded.tools[1].namespace, 'goals')
  assert.equal(decoded.messages[2].parts[0].content[0].text, '{"status":"active","id":1}')

  // Built-in server tools (e.g. code_interpreter) degrade cleanly while non-string tool.type still fails closed
  const ciDecoded = requests.decodeRequest('openai-responses', {
    model: 'gpt-5',
    input: 'hi',
    tools: [{ type: 'code_interpreter' }]
  }, 'gpt-5')
  assert.deepEqual(ciDecoded.tools, [])
  assert.throws(() => requests.decodeRequest('openai-responses', {
    model: 'gpt-5',
    input: 'hi',
    tools: [{ type: 123 }]
  }, 'gpt-5'), /tools\.type/)

  // Encode to Anthropic, Chat, Gemini: namespaced tool flattens to goals__get_goal
  for (const target of ['anthropic', 'openai-chat', 'gemini']) {
    const { body, toolNames } = requests.encodeRequestWithContext(target, decoded)
    assert.equal(toolNames.active, true)
    assert.equal(toolNames.toWire('get_goal', 'goals'), 'goals__get_goal')
    assert.deepEqual(toolNames.fromWireDetail('goals__get_goal'), { name: 'get_goal', namespace: 'goals' })
    assert.equal(toolNames.fromWire('goals__get_goal'), 'get_goal')

    if (target === 'anthropic') {
      assert.deepEqual(body.tools.map((t) => t.name), ['exec_command', 'goals__get_goal'])
      assert.deepEqual(body.tool_choice, { type: 'tool', name: 'goals__get_goal' })
    } else if (target === 'openai-chat') {
      assert.deepEqual(body.tools.map((t) => t.function.name), ['exec_command', 'goals__get_goal'])
      assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'goals__get_goal' } })
    } else {
      assert.deepEqual(body.tools[0].functionDeclarations.map((f) => f.name), ['exec_command', 'goals__get_goal'])
      assert.deepEqual(body.toolConfig.functionCallingConfig.allowedFunctionNames, ['goals__get_goal'])
    }

    // Response JSON decode restores both name and namespace into Responses output
    const fakeResp = target === 'anthropic'
      ? { id: 'm1', model: 'm', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_1', name: 'goals__get_goal', input: {} }], usage: { input_tokens: 5, output_tokens: 2 } }
      : target === 'openai-chat'
        ? { id: 'c1', model: 'm', choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'goals__get_goal', arguments: '{}' } }] } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }
        : { responseId: 'g1', modelVersion: 'm', candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ functionCall: { id: 'gc_1', name: 'goals__get_goal', args: {} } }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } }
    const irResp = responses.decodeResponse(target, fakeResp, 'm', undefined, toolNames)
    const encodedResp = responses.encodeResponse('openai-responses', irResp)
    assert.equal(encodedResp.output[0].name, 'get_goal')
    assert.equal(encodedResp.output[0].namespace, 'goals')

    // Stream decode + encode also restores namespace on output_item.added, output_item.done, and response.completed
    const fakeStream = target === 'anthropic'
      ? [
          sseEvent('message_start', { type: 'message_start', message: { id: 'm1', model: 'm', usage: { input_tokens: 5, output_tokens: 0 } } }),
          sseEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'goals__get_goal', input: {} } }),
          sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }),
          sseEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } }),
          sseEvent('message_stop', { type: 'message_stop' })
        ]
      : target === 'openai-chat'
        ? [
            sseData({ id: 'c1', model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'tc_1', type: 'function', function: { name: 'goals__get_goal', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }),
            'data: [DONE]\n\n'
          ]
        : [
            sseData({ responseId: 'g1', modelVersion: 'm', candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [{ functionCall: { id: 'gc_1', name: 'goals__get_goal', args: {} } }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } })
          ]
    const outFrames = []
    const res = await stream.pipeConvertedStream({
      source: chunks(fakeStream),
      upstreamProtocol: target,
      downstreamProtocol: 'openai-responses',
      model: 'm',
      toolNames,
      write: async (f) => { outFrames.push(f) }
    })
    assert.equal(res.error, null)
    const joined = outFrames.join('')
    assert.match(joined, /"name":"get_goal"/)
    assert.match(joined, /"namespace":"goals"/)
  }

  // Responses -> Responses tool_choice preserves namespace
  const respEncoded = requests.encodeRequest('openai-responses', decoded)
  assert.deepEqual(respEncoded.tool_choice, { type: 'function', name: 'get_goal', namespace: 'goals' })

  // Codex persistent-thread synthetic call_id-less named function_call_output (e.g. agent.goal_objective)
  // converts to a user text context block cleanly without violating paired tool_call/tool_result invariants.
  const goalReq = requests.decodeRequest('openai-responses', {
    model: 'gpt-5',
    input: [
      { role: 'user', content: 'start' },
      { type: 'function_call', call_id: 'cx_g1', name: 'create_goal', namespace: 'goals', arguments: '{"objective":"Ship"}' },
      { type: 'function_call_output', call_id: 'cx_g1', output: '{"status":"active"}' },
      { type: 'function_call_output', id: 'fco_1', name: 'goal_objective', namespace: 'agent', output: 'Ship' }
    ],
    tools: [{ type: 'namespace', name: 'goals', tools: [{ type: 'function', name: 'create_goal', parameters: { type: 'object', properties: {} } }] }]
  }, 'gpt-5')
  const goalAnth = requests.encodeRequest('anthropic', goalReq)
  assert.deepEqual(goalAnth.messages.map((m) => m.role), ['user', 'assistant', 'user'])
  assert.equal(goalAnth.messages[2].content[0].type, 'tool_result')
  assert.equal(goalAnth.messages[2].content[1].type, 'text')
  assert.match(goalAnth.messages[2].content[1].text, /\[agent\.goal_objective\]\nShip/)
  const goalChat = requests.encodeRequest('openai-chat', goalReq)
  assert.deepEqual(goalChat.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'user'])
  assert.match(goalChat.messages[3].content, /\[agent\.goal_objective\]\nShip/)
  const goalGem = requests.encodeRequest('gemini', goalReq)
  assert.equal(goalGem.contents[2].parts[0].functionResponse.name, 'goals__create_goal')
  assert.match(goalGem.contents[2].parts[1].text, /\[agent\.goal_objective\]\nShip/)

  // A call_id-less function_call_output with no name still fails closed
  assert.throws(() => requests.decodeRequest('openai-responses', {
    model: 'gpt-5',
    input: [{ type: 'function_call_output', output: 'orphan' }]
  }, 'gpt-5'), /缺少 call_id/)
})

test('Chat, Responses, Gemini and Data-URL edge-case quirks decode cleanly', async () => {
  // 1. parseDataUrl with parameters and uppercase BASE64
  assert.deepEqual(ir.parseDataUrl('data:image/png;charset=utf-8;BASE64,QUJD', 'img'), { mediaType: 'image/png', data: 'QUJD' })

  // 2. Chat reasoning object fallback, thinking array parts, and role:tool name fallback
  const chatIr = requests.decodeRequest('openai-chat', {
    model: 'm',
    reasoning: { effort: 'high' },
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'calling' }], tool_calls: [{ id: 'c1', type: 'function', function: { name: 'my.tool', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', name: 'my.tool', content: 'ok' }
    ],
    tools: [{ type: 'function', function: { name: 'my.tool', parameters: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { nested: { $id: 'n1', type: 'string' } } } } }]
  }, 'm')
  assert.equal(chatIr.reasoning.effort, 'high')
  const gemOut = requests.encodeRequest('gemini', chatIr)
  assert.equal(gemOut.tools[0].functionDeclarations[0].parametersJsonSchema.$schema, undefined)
  assert.equal(gemOut.tools[0].functionDeclarations[0].parametersJsonSchema.properties.nested.$id, undefined)
  assert.equal(gemOut.contents[1].parts[1].functionCall.name, gemOut.contents[2].parts[0].functionResponse.name)

  // Chat response & stream ignore thinking/reasoning array content and tolerate changing chunk id
  const chatResp = responses.decodeResponse('openai-chat', {
    id: 'c1', model: 'm',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: 'visible' }] } }],
    usage: { prompt_tokens: 2, completion_tokens: 3 }
  }, 'm')
  assert.deepEqual(chatResp.content, [{ type: 'text', text: 'visible' }])

  const chatStreamEvents = await collectEvents('openai-chat', [
    sseData({ id: 'chunk-1', model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: [{ type: 'thinking', text: 'plan' }, { type: 'text', text: 'hi' }] }, finish_reason: null }] }),
    sseData({ id: 'chunk-2', model: 'm', choices: [{ index: 0, delta: { content: '!' }, finish_reason: 'stop' }] }),
    'data: [DONE]\n\n'
  ])
  assert.equal(chatStreamEvents.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''), 'hi!')

  // 3. Responses stream: status:created, omitted created id, reasoning content_part.added/done, idempotent empty part, omitted done.text, empty output_item.done + completed
  const respStreamEvents = await collectEvents('openai-responses', [
    sseEvent('response.created', { type: 'response.created', response: { status: 'created', model: 'm', output: [] } }),
    sseEvent('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', status: 'in_progress', summary: [] } }),
    sseEvent('response.content_part.added', { type: 'response.content_part.added', output_index: 0, item_id: 'rs_1', content_index: 0, part: { type: 'reasoning_text', text: '' } }),
    sseEvent('response.reasoning_text.delta', { type: 'response.reasoning_text.delta', output_index: 0, item_id: 'rs_1', content_index: 0, delta: 'thinking...' }),
    sseEvent('response.content_part.done', { type: 'response.content_part.done', output_index: 0, item_id: 'rs_1', content_index: 0, part: { type: 'reasoning_text', text: 'thinking...' } }),
    sseEvent('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: { id: 'rs_1', type: 'reasoning', status: 'completed', summary: [] } }),
    sseEvent('response.output_item.added', { type: 'response.output_item.added', output_index: 1, item: { id: 'msg_empty', type: 'message', role: 'assistant', status: 'in_progress', content: [{ type: 'output_text', text: '' }] } }),
    sseEvent('response.content_part.added', { type: 'response.content_part.added', output_index: 1, item_id: 'msg_empty', content_index: 0, part: { type: 'output_text', text: '' } }),
    sseEvent('response.output_text.done', { type: 'response.output_text.done', output_index: 1, item_id: 'msg_empty', content_index: 0 }),
    sseEvent('response.output_item.done', { type: 'response.output_item.done', output_index: 1, item: { id: 'msg_empty', type: 'message', role: 'assistant', status: 'completed', content: [] } }),
    sseEvent('response.output_item.added', { type: 'response.output_item.added', output_index: 2, item: { id: 'msg_real', type: 'message', role: 'assistant', status: 'in_progress', content: [] } }),
    sseEvent('response.content_part.added', { type: 'response.content_part.added', output_index: 2, item_id: 'msg_real', content_index: 0, part: { type: 'output_text', text: '' } }),
    sseEvent('response.output_text.delta', { type: 'response.output_text.delta', output_index: 2, item_id: 'msg_real', content_index: 0, delta: 'ok' }),
    sseEvent('response.output_text.done', { type: 'response.output_text.done', output_index: 2, item_id: 'msg_real', content_index: 0 }),
    sseEvent('response.content_part.done', { type: 'response.content_part.done', output_index: 2, item_id: 'msg_real', content_index: 0, part: { type: 'output_text', text: 'ok' } }),
    sseEvent('response.output_item.done', { type: 'response.output_item.done', output_index: 2, item: { id: 'msg_real', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] } }),
    sseEvent('response.completed', { type: 'response.completed', response: { id: 'resp_final', status: 'completed', output: [
      { id: 'msg_empty', type: 'message', role: 'assistant', status: 'completed', content: [] },
      { id: 'msg_real', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }
    ], usage: { input_tokens: 4, output_tokens: 2 } } })
  ])
  assert.equal(respStreamEvents.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''), 'ok')
  assert.equal(respStreamEvents.at(-1).type, 'finish')

  // 4. Gemini thinkingLevel NONE/UNSPECIFIED, trailing [DONE], and 1-element error array
  assert.equal(reasoning.decodeReasoning('gemini', { generationConfig: { thinkingConfig: { thinkingLevel: 'NONE' } } }).mode, 'disabled')
  assert.equal(reasoning.decodeReasoning('gemini', { generationConfig: { thinkingConfig: { thinkingLevel: 'THINKING_LEVEL_UNSPECIFIED' } } }).effort, undefined)

  const gemEvents = await collectEvents('gemini', [
    sseData({ responseId: 'g1', modelVersion: 'm', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'thinking', thought: true }, { text: 'hello' }] }, finishReason: 'STOP' }] }),
    'data: [DONE]\n\n'
  ])
  assert.equal(gemEvents.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''), 'hello')
  assert.equal(gemEvents.at(-1).stopReason, 'stop')

  await assert.rejects(() => collectEvents('gemini', [
    sseData({ responseId: 'g2', modelVersion: 'm', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial' }] } }] }),
    'data: [DONE]\n\n'
  ]), /finishReason/)

  const arrayErr = [{ error: { code: 429, message: 'Quota exhausted', status: 'RESOURCE_EXHAUSTED' } }]
  const detail = errors.upstreamErrorDetail(arrayErr)
  assert.deepEqual(detail, { message: 'Quota exhausted', code: '429', status: 'RESOURCE_EXHAUSTED' })
  assert.equal(errors.classifyUpstreamError(detail).status, 429)
  assert.equal(responses.decodeError('gemini', 429, Buffer.from(JSON.stringify(arrayErr)), 'application/json').status, 'RESOURCE_EXHAUSTED')
})

test('Antigravity CLI / google-genai-sdk Gemini functionResponse under role:model/function and mediaResolution parts convert strictly', () => {
  const agyReq = {
    contents: [
      { role: 'user', parts: [{ text: 'inspect' }, { inlineData: { mimeType: 'image/png', data: 'QUJD' }, mediaResolution: { level: 'MEDIA_RESOLUTION_LOW' } }] },
      { role: 'model', parts: [
        { functionCall: { id: 'agy_r1', name: 'read_file', args: { Path: 'a.txt' } } },
        { functionCall: { id: 'agy_r2', name: 'read_file', args: { Path: 'img.png' } } }
      ] },
      { role: 'model', parts: [
        { functionResponse: { id: 'agy_r1', name: 'read_file', response: { output: 'hello' } } },
        { functionResponse: { id: 'agy_r2', name: 'read_file', response: { output: 'binary' }, parts: [
          { text: 'caption' },
          { inlineData: { mimeType: 'image/png', data: 'QUJD' }, mediaResolution: { level: 'MEDIA_RESOLUTION_HIGH' } }
        ] } }
      ] },
      { role: 'model', parts: [{ functionCall: { id: 'agy_e3', name: 'read_file', args: { Path: 'missing.txt' } } }] },
      { role: 'function', parts: [{ functionResponse: { id: 'agy_e3', name: 'read_file', response: { error: 'ENOENT' } } }] }
    ]
  }
  const decoded = requests.decodeRequest('gemini', agyReq, 'gemini-3.1-pro-preview')
  assert.deepEqual(decoded.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user'])
  assert.equal(decoded.messages[0].parts[1].detail, 'low')
  assert.equal(decoded.messages[2].parts[1].content.find((c) => c.type === 'image').detail, 'high')
  assert.equal(decoded.messages[4].parts[0].isError, true)

  // Anthropic target: tool_result must ONLY appear inside role:'user'
  const anth = requests.encodeRequest('anthropic', decoded)
  assert.deepEqual(anth.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user'])
  for (const m of anth.messages) {
    for (const b of m.content) {
      if (b.type === 'tool_result') assert.equal(m.role, 'user')
      if (b.type === 'tool_use') assert.equal(m.role, 'assistant')
    }
  }

  // OpenAI Chat target: all 3 tool results become role:'tool' immediately after assistant(tool_calls), with high-detail followup image
  const chat = requests.encodeRequest('openai-chat', decoded)
  assert.deepEqual(chat.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'user', 'assistant', 'tool'])
  assert.equal(chat.messages[4].content.find((p) => p.type === 'image_url').image_url.detail, 'high')
  assert.match(chat.messages[6].content, /\[Tool Error\]/)

  // OpenAI Responses target: all 3 tool results become function_call_output with input_image detail:'high'
  const resp = requests.encodeRequest('openai-responses', decoded)
  const outputs = resp.input.filter((i) => i.type === 'function_call_output')
  assert.equal(outputs.length, 3)
  assert.equal(outputs[1].output.find((p) => p.type === 'input_image').detail, 'high')

  // fileData in functionResponse.parts now converts cleanly, while unknown fields or local file:// URIs still fail closed
  const nestedFileDecoded = requests.decodeRequest('gemini', {
    contents: [
      { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'f', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'f', response: {}, parts: [{ fileData: { fileUri: 'https://example.com/doc.pdf', mimeType: 'application/pdf' } }] } }] }
    ]
  }, 'm')
  assert.equal(nestedFileDecoded.messages[1].parts[0].content.find((c) => c.type === 'file').mediaType, 'application/pdf')
  assert.throws(() => requests.decodeRequest('gemini', {
    contents: [
      { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'f', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'f', response: {}, parts: [{ unknownKey: true }] } }] }
    ]
  }, 'm'), /functionResponse\.parts/)
  assert.throws(() => requests.decodeRequest('gemini', {
    contents: [
      { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'f', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'f', response: {}, parts: [{ fileData: { fileUri: 'file:///etc/passwd' } }] } }] }
    ]
  }, 'm'), /fileUri/)
})

/* ------------------------------------------------------------------ */
/* 3. Live Proxy HTTP Integration (URLs, /models, Gemini Array Fallback) */
/* ------------------------------------------------------------------ */

test('live proxy serves local model catalog on unversioned and duplicated-version paths across all 4 protocols', async (t) => {
  const f = await fixture(t, { protocols: ['openai-chat'] })
  const auth = { authorization: 'Bearer masked-fixture' }
  for (const reqPath of ['/chat/models', '/chat/v1/models', '/chat/v1/v1/models', '/responses/models', '/responses/v1/v1/models', '/platform-0/chat/models', '/platform-0/chat/v1/v1/models']) {
    const res = await f.app.inject({ method: 'GET', url: reqPath, headers: auth })
    assert.equal(res.statusCode, 200, reqPath)
    assert.equal(res.json().object, 'list', reqPath)
    assert.ok(res.json().data.some((m) => m.id === 'm'), reqPath)
  }
  for (const reqPath of ['/claude/models', '/claude/v1/models', '/claude/v1/v1/models', '/platform-0/claude/models']) {
    const res = await f.app.inject({ method: 'GET', url: reqPath, headers: { 'x-api-key': 'masked-fixture' } })
    assert.equal(res.statusCode, 200, reqPath)
    assert.equal(res.json().data[0].type, 'model', reqPath)
  }
  for (const reqPath of ['/gemini/models', '/gemini/v1beta/models', '/gemini/v1beta/v1beta/models', '/platform-0/gemini/models', '/platform-0/gemini/v1beta/v1beta/models']) {
    const res = await f.app.inject({ method: 'GET', url: reqPath, headers: { 'x-goog-api-key': 'masked-fixture' } })
    assert.equal(res.statusCode, 200, reqPath)
    assert.ok(res.json().models.some((m) => m.name === 'models/m'), reqPath)
  }
  assert.equal(f.calls.length, 0, 'model catalog routes must be served locally without contacting upstream')
})

test('live proxy converts unversioned/doubled URLs, Gemini JSON-array responses with namespaced tools, and Gemini array 429 errors', async (t) => {
  const f = await fixture(t, { protocols: ['gemini'] })
  const geminiArrayBody = Buffer.from(JSON.stringify([
    { responseId: 'g_arr_1', modelVersion: 'm', candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { id: 'fc_1', name: 'goals__get_goal', args: {} } }] } }] },
    { responseId: 'g_arr_1', modelVersion: 'm', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 } }
  ]))

  // 1. Codex unversioned /responses/responses -> Gemini JSON-array response (ignoring alt=sse) with namespaced tool call!
  const respRes = await f.send(
    { status: 200, headers: { 'content-type': 'application/json' }, body: geminiArrayBody },
    'openai-responses',
    true,
    {
      url: '/responses/responses',
      payload: JSON.stringify({
        model: 'm',
        stream: true,
        input: 'check goal',
        tools: [{ type: 'namespace', name: 'goals', tools: [{ type: 'function', name: 'get_goal', parameters: { type: 'object', properties: {} } }] }]
      })
    }
  )
  assert.equal(respRes.statusCode, 200)
  assert.match(respRes.headers['content-type'], /text\/event-stream/)
  assert.match(respRes.payload, /"name":"get_goal"/)
  assert.match(respRes.payload, /"namespace":"goals"/)

  // 2. Claude unversioned /claude/messages -> Gemini JSON-array response (non-streaming JSON)
  const anthRes = await f.send(
    { status: 200, headers: { 'content-type': 'application/json' }, body: geminiArrayBody },
    'anthropic',
    false,
    {
      url: '/claude/messages',
      headers: { 'x-api-key': 'masked-fixture', 'content-type': 'application/json' },
      payload: JSON.stringify({
        model: 'm',
        max_tokens: 64,
        stream: false,
        thinking: { type: 'adaptive', display: 'updates' },
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'goals__get_goal', input_schema: { type: 'object', properties: {} } }]
      })
    }
  )
  assert.equal(anthRes.statusCode, 200)
  assert.equal(anthRes.json().stop_reason, 'tool_use')
  assert.equal(anthRes.json().content[0].name, 'goals__get_goal')

  // 3. Gemini 429 JSON-array error converts cleanly to Anthropic envelope on doubled /claude/v1/v1/messages
  const errRes = await f.send(
    {
      status: 429,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify([{ error: { code: 429, message: 'Too many requests', status: 'RESOURCE_EXHAUSTED' } }]))
    },
    'anthropic',
    false,
    {
      url: '/claude/v1/v1/messages',
      headers: { 'x-api-key': 'masked-fixture', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'm', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] })
    }
  )
  assert.equal(errRes.statusCode, 429)
  assert.equal(errRes.json().type, 'error')
  assert.equal(errRes.json().error.message, 'Too many requests')
  assert.equal(errRes.json().error.status, 'RESOURCE_EXHAUSTED')
})

/* ------------------------------------------------------------------ */
/* 4. Phase 3 Live-Cloud Hardening & Cross-Protocol Capability Suite  */
/* ------------------------------------------------------------------ */

test('live-cloud reasoning: Anthropic Turn 2+ tool loop omits thinking, model-aware non-reasoning and budget-only models adapt safely', () => {
  // 1) Anthropic Turn 1 with tools keeps thinking; Turn 2+ after tool_call history omits thinking (no foreign Anthropic signatures)
  const turn1 = requests.encodeRequest('anthropic', requests.decodeRequest('openai-responses', {
    model: 'claude-opus-4-6',
    reasoning: { effort: 'high' },
    tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: {} } }],
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'check README' }] }]
  }, 'claude-opus-4-6'))
  assert.deepEqual(turn1.thinking, { type: 'adaptive' })
  assert.deepEqual(turn1.output_config, { effort: 'high' })

  const turn2 = requests.encodeRequest('anthropic', requests.decodeRequest('openai-responses', {
    model: 'claude-opus-4-6',
    reasoning: { effort: 'high' },
    tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: {} } }],
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'check README' }] },
      { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'hello world' }
    ]
  }, 'claude-opus-4-6'))
  assert.equal(turn2.thinking, undefined, 'Turn 2+ tool loop targeting Anthropic must omit thinking to avoid unsigned-thinking 400')
  assert.equal(turn2.output_config, undefined)

  // 2) Model-aware Anthropic: claude-3-5 omits thinking; claude-3-7 / claude-sonnet-4 / claude-sonnet-4.5 converts adaptive -> enabled budget
  const claude35 = requests.encodeRequest('anthropic', requests.decodeRequest('openai-chat', {
    model: 'claude-3-5-sonnet-20241022', max_tokens: 1024, temperature: 0.4, reasoning_effort: 'high',
    messages: [{ role: 'user', content: 'hi' }]
  }, 'claude-3-5-sonnet-20241022'))
  assert.equal(claude35.thinking, undefined)
  assert.equal(claude35.temperature, 0.4)

  const claude4 = requests.encodeRequest('anthropic', requests.decodeRequest('openai-chat', {
    model: 'claude-sonnet-4-20250514', reasoning_effort: 'high',
    messages: [{ role: 'user', content: 'hi' }]
  }, 'claude-sonnet-4-20250514'))
  assert.deepEqual(claude4.thinking, { type: 'enabled', budget_tokens: 16384 })
  assert.equal(claude4.max_tokens, 20480)

  const claude45Clamped = requests.encodeRequest('anthropic', requests.decodeRequest('openai-chat', {
    model: 'anthropic/claude-sonnet-4.5', max_tokens: 4096, reasoning_effort: 'high',
    messages: [{ role: 'user', content: 'hi' }]
  }, 'anthropic/claude-sonnet-4.5'))
  assert.deepEqual(claude45Clamped.thinking, { type: 'enabled', budget_tokens: 4095 })
  assert.equal(claude45Clamped.max_tokens, 4096)

  const claude37Tiny = requests.encodeRequest('anthropic', requests.decodeRequest('openai-chat', {
    model: 'claude-3-7-sonnet-20250219', max_tokens: 512, reasoning_effort: 'medium',
    messages: [{ role: 'user', content: 'hi' }]
  }, 'claude-3-7-sonnet-20250219'))
  assert.equal(claude37Tiny.thinking, undefined)
  assert.equal(claude37Tiny.max_tokens, 512)

  // 3) Model-aware OpenAI Chat & Gemini: non-reasoning models omit reasoning_effort/thinkingConfig and keep max_tokens
  for (const nonReasoning of ['gpt-4o', 'gpt-4.1-mini', 'deepseek-chat', 'deepseek/deepseek-v3', 'qwen-plus']) {
    const out = requests.encodeRequest('openai-chat', requests.decodeRequest('anthropic', {
      model: nonReasoning, max_tokens: 1024, thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'hi' }]
    }, nonReasoning))
    assert.equal(out.reasoning_effort, undefined, nonReasoning)
    assert.equal(out.max_tokens, 1024, nonReasoning)
    assert.equal(out.max_completion_tokens, undefined, nonReasoning)
  }

  const gem20 = requests.encodeRequest('gemini', requests.decodeRequest('anthropic', {
    model: 'gemini-2.0-flash', max_tokens: 1024, thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
    messages: [{ role: 'user', content: 'hi' }]
  }, 'gemini-2.0-flash'))
  assert.equal(gem20.generationConfig?.thinkingConfig, undefined)
})

test('native URL images (zero SSRF) and PDF/text/audio file attachments convert cleanly across all 4x4 protocol pairs', () => {
  const PROTOCOLS = ['anthropic', 'openai-chat', 'openai-responses', 'gemini']
  const IMG_URL = 'https://cdn.example.com/photo.jpg'
  const PDF_B64 = Buffer.from('%PDF-1.4\nhello').toString('base64')
  const WAV_B64 = Buffer.from('RIFF....WAVE').toString('base64')

  const makeUrlImgReq = (p) => p === 'anthropic'
    ? { model: 'm', max_tokens: 64, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: IMG_URL } }] }] }
    : p === 'openai-chat'
      ? { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: IMG_URL, detail: 'high' } }] }] }
      : p === 'openai-responses'
        ? { model: 'm', input: [{ role: 'user', content: [{ type: 'input_image', image_url: IMG_URL, detail: 'high' }] }] }
        : { contents: [{ role: 'user', parts: [{ fileData: { mimeType: 'image/jpeg', fileUri: IMG_URL } }] }] }

  for (const src of PROTOCOLS) for (const dst of PROTOCOLS) {
    const out = requests.encodeRequest(dst, requests.decodeRequest(src, makeUrlImgReq(src), 'm'))
    if (dst === 'anthropic') assert.deepEqual(out.messages[0].content[0], { type: 'image', source: { type: 'url', url: IMG_URL } })
    else if (dst === 'openai-chat') assert.equal(out.messages[0].content[0].image_url.url, IMG_URL)
    else if (dst === 'openai-responses') assert.equal(out.input[0].content[0].image_url, IMG_URL)
    else assert.deepEqual(out.contents[0].parts[0], { fileData: { mimeType: 'image/jpeg', fileUri: IMG_URL } })
  }

  // Reject unsafe non-http(s) image URLs across protocols
  assert.throws(() => requests.decodeRequest('openai-chat', { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'file:///etc/passwd' } }] }] }, 'm'), /image_url/)
  assert.throws(() => requests.decodeRequest('openai-responses', { model: 'm', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'javascript:alert(1)' }] }] }, 'm'), /image_url/)

  // PDF attachments across all 4x4 pairs
  const makePdfReq = (p) => p === 'anthropic'
    ? { model: 'm', max_tokens: 64, messages: [{ role: 'user', content: [{ type: 'document', title: 'spec.pdf', source: { type: 'base64', media_type: 'application/pdf', data: PDF_B64 } }] }] }
    : p === 'openai-chat'
      ? { model: 'm', messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'spec.pdf', file_data: `data:application/pdf;base64,${PDF_B64}` } }] }] }
      : p === 'openai-responses'
        ? { model: 'm', input: [{ role: 'user', content: [{ type: 'input_file', filename: 'spec.pdf', file_data: `data:application/pdf;base64,${PDF_B64}` }] }] }
        : { contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'application/pdf', data: PDF_B64 } }] }] }

  for (const src of PROTOCOLS) for (const dst of PROTOCOLS) {
    const out = requests.encodeRequest(dst, requests.decodeRequest(src, makePdfReq(src), 'm'))
    if (dst === 'anthropic') {
      assert.equal(out.messages[0].content[0].type, 'document')
      assert.equal(out.messages[0].content[0].source.data, PDF_B64)
    } else if (dst === 'openai-chat') {
      assert.equal(out.messages[0].content[0].type, 'file')
      assert.equal(out.messages[0].content[0].file.file_data, `data:application/pdf;base64,${PDF_B64}`)
    } else if (dst === 'openai-responses') {
      assert.equal(out.input[0].content[0].type, 'input_file')
      assert.equal(out.input[0].content[0].file_data, `data:application/pdf;base64,${PDF_B64}`)
    } else {
      assert.deepEqual(out.contents[0].parts[0], { inlineData: { mimeType: 'application/pdf', data: PDF_B64 } })
    }
  }

  // Audio attachment: Chat -> Gemini keeps inlineData audio/wav; Chat -> Anthropic & Responses degrade cleanly to text placeholder
  const audioIR = requests.decodeRequest('openai-chat', {
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: WAV_B64, format: 'wav' } }] }]
  }, 'm')
  assert.deepEqual(requests.encodeRequest('gemini', audioIR).contents[0].parts[0], { inlineData: { mimeType: 'audio/wav', data: WAV_B64 } })
  assert.match(requests.encodeRequest('anthropic', audioIR).messages[0].content[0].text, /Attachment: audio\/wav/)
  assert.match(requests.encodeRequest('openai-responses', audioIR).input[0].content[0].text, /Attachment: audio\/wav/)

  // Anthropic text document always normalizes media_type to 'text/plain' (even if input was text/markdown)
  const mdDoc = requests.encodeRequest('anthropic', requests.decodeRequest('anthropic', {
    model: 'm', max_tokens: 64,
    messages: [{ role: 'user', content: [{ type: 'document', title: 'notes.md', source: { type: 'text', media_type: 'text/markdown', data: '# Hello' } }] }]
  }, 'm'))
  assert.equal(mdDoc.messages[0].content[0].source.media_type, 'text/plain')

  // Gemini Files API upload path & OpenAI/Anthropic unversioned file upload paths normalize cleanly without /v1beta/upload/v1beta doubling
  assert.deepEqual(upstreamHttp.splitProxyPath('/gemini/upload/v1beta/files?uploadType=multipart'), { upstreamPath: '/upload/v1beta/files?uploadType=multipart', platformId: undefined, namespaceProtocol: 'gemini' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/plat1/gemini/upload/v1beta/files'), { upstreamPath: '/upload/v1beta/files', platformId: 'plat1', namespaceProtocol: 'gemini' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/upload/v1beta/files'), { upstreamPath: '/upload/v1beta/files' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/plat1/upload/v1beta/files'), { upstreamPath: '/upload/v1beta/files', platformId: 'plat1' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/gemini/files'), { upstreamPath: '/v1beta/files', platformId: undefined, namespaceProtocol: 'gemini' })
  assert.deepEqual(upstreamHttp.splitProxyPath('/chat/uploads'), { upstreamPath: '/v1/uploads', platformId: undefined, namespaceProtocol: 'openai-chat' })
  assert.equal(
    upstreamHttp.buildUpstreamUrl('https://generativelanguage.googleapis.com/v1beta', '/upload/v1beta/files?uploadType=multipart').toString(),
    'https://generativelanguage.googleapis.com/upload/v1beta/files?uploadType=multipart'
  )
  assert.equal(
    upstreamHttp.buildUpstreamUrl('https://proxy.example.com/google/v1beta', '/upload/v1beta/files').toString(),
    'https://proxy.example.com/google/upload/v1beta/files'
  )
})

test('legacy Chat functions/function_call and role:function history convert cleanly across all targets', () => {
  const legacyReq = {
    model: 'm',
    functions: [{ name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
    function_call: { name: 'get_weather' },
    messages: [
      { role: 'user', content: 'Shanghai weather?' },
      { role: 'assistant', content: null, function_call: { name: 'get_weather', arguments: '{"city":"Shanghai"}' } },
      { role: 'function', name: 'get_weather', content: '24C sunny' }
    ]
  }
  const ir = requests.decodeRequest('openai-chat', legacyReq, 'm')
  assert.equal(ir.tools.length, 1)
  assert.deepEqual(ir.toolChoice, { name: 'get_weather' })
  assert.equal(ir.messages[1].parts[0].type, 'tool_call')
  assert.equal(ir.messages[2].parts[0].type, 'tool_result')
  assert.equal(ir.messages[2].parts[0].toolCallId, ir.messages[1].parts[0].id)

  for (const dst of ['anthropic', 'openai-responses', 'gemini']) {
    const out = requests.encodeRequest(dst, ir)
    if (dst === 'anthropic') {
      assert.equal(out.tools[0].name, 'get_weather')
      assert.equal(out.messages[2].content[0].tool_use_id, out.messages[1].content[0].id)
    } else if (dst === 'openai-responses') {
      assert.equal(out.tools[0].name, 'get_weather')
      assert.equal(out.input[2].call_id, out.input[1].call_id)
    } else {
      assert.equal(out.tools[0].functionDeclarations[0].name, 'get_weather')
      assert.equal(out.contents[2].parts[0].functionResponse.name, 'get_weather')
    }
  }
})

test('live proxy supports cross-protocol count_tokens and :countTokens across all 4 upstream protocols', async (t) => {
  const f = await fixture(t, { protocols: ['anthropic', 'openai-chat', 'openai-responses', 'gemini'], policy: 'disable' })
  const byProto = Object.fromEntries(f.data.platforms.map((p) => [p.upstreamProtocol, p.id]))

  // 1) anthropic -> gemini: translates to Gemini :countTokens and returns { input_tokens }
  const a2g = await f.send(
    { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ totalTokens: 42 }) },
    'anthropic',
    false,
    {
      url: `/${byProto.gemini}/claude/v1/messages/count_tokens`,
      headers: { 'x-api-key': 'masked-fixture', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'm', system: 'be helpful', messages: [{ role: 'user', content: 'hello world' }] })
    }
  )
  assert.equal(a2g.statusCode, 200, a2g.payload)
  assert.deepEqual(a2g.json(), { input_tokens: 42 })
  assert.match(f.calls.at(-1).target.pathname, /\/v1beta\/models\/m:countTokens$/)
  assert.ok(JSON.parse(f.calls.at(-1).body.toString()).generateContentRequest, 'systemInstruction wraps inside generateContentRequest for Gemini :countTokens')

  // 2) gemini (with generateContentRequest wrapper) -> anthropic: translates to Anthropic count_tokens without stream/max_tokens
  const g2a = await f.send(
    { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input_tokens: 77 }) },
    'gemini',
    false,
    {
      url: `/${byProto.anthropic}/gemini/v1beta/models/m:countTokens`,
      headers: { 'x-goog-api-key': 'masked-fixture', 'content-type': 'application/json' },
      payload: JSON.stringify({ generateContentRequest: { model: 'models/m', contents: [{ role: 'user', parts: [{ text: 'count me' }] }] } })
    }
  )
  assert.equal(g2a.statusCode, 200, g2a.payload)
  assert.deepEqual(g2a.json(), { totalTokens: 77 })
  assert.match(f.calls.at(-1).target.pathname, /\/v1\/messages\/count_tokens$/)
  const sentToAnth = JSON.parse(f.calls.at(-1).body.toString())
  assert.equal(sentToAnth.stream, undefined)
  assert.equal(sentToAnth.max_tokens, undefined)

  // 3) anthropic & gemini -> openai-chat & openai-responses: returns deterministic local estimate without hitting upstream
  const callsBefore = f.calls.length
  for (const target of ['openai-chat', 'openai-responses']) {
    const anthRes = await f.app.inject({
      method: 'POST',
      url: `/${byProto[target]}/claude/v1/messages/count_tokens`,
      headers: { 'x-api-key': 'masked-fixture', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: '你好世界 hello world' }] })
    })
    assert.equal(anthRes.statusCode, 200)
    assert.ok(Number.isInteger(anthRes.json().input_tokens) && anthRes.json().input_tokens > 0)

    const gemRes = await f.app.inject({
      method: 'POST',
      url: `/${byProto[target]}/gemini/v1beta/models/m:countTokens`,
      headers: { 'x-goog-api-key': 'masked-fixture', 'content-type': 'application/json' },
      payload: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: '你好世界 hello world' }] }] })
    })
    assert.equal(gemRes.statusCode, 200)
    assert.ok(Number.isInteger(gemRes.json().totalTokens) && gemRes.json().totalTokens > 0)
  }
  assert.equal(f.calls.length, callsBefore, 'OpenAI targets should be estimated locally without 404 round-trips')

  // 4) anthropic -> gemini relay 404 fallback: returns local estimate without disabling key under policy:'disable'
  const fallback = await f.send(
    { status: 404, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: { code: 404, message: 'not implemented' } }) },
    'anthropic',
    false,
    {
      url: `/${byProto.gemini}/claude/v1/messages/count_tokens`,
      headers: { 'x-api-key': 'masked-fixture', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'fallback estimate' }] })
    }
  )
  assert.equal(fallback.statusCode, 200)
  assert.ok(fallback.json().input_tokens > 0)
  const gemPlatform = f.data.platforms.find((p) => p.upstreamProtocol === 'gemini')
  assert.equal(gemPlatform.keys[0].status, 'active', '404 on optional countTokens must not penalize a healthy key')
})

test('live proxy forwards OpenAI, Anthropic, and Gemini multipart file uploads byte-for-byte', async (t) => {
  const f = await fixture(t, { protocols: ['anthropic', 'openai-chat', 'gemini'] })
  const byProto = Object.fromEntries(f.data.platforms.map((p) => [p.upstreamProtocol, p.id]))
  const multipartBody = Buffer.from(
    '--khbound\r\nContent-Disposition: form-data; name="purpose"\r\n\r\nassistants\r\n'
    + '--khbound\r\nContent-Disposition: form-data; name="file"; filename="doc.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4\x00\xffBIN\r\n--khbound--\r\n',
    'latin1'
  )

  // 1) Gemini /gemini/upload/v1beta/files?uploadType=multipart
  const gemUpload = await f.send(
    { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file: { name: 'files/abc123' } }) },
    'gemini',
    false,
    {
      url: `/${byProto.gemini}/gemini/upload/v1beta/files?uploadType=multipart`,
      headers: { 'x-goog-api-key': 'masked-fixture', 'content-type': 'multipart/related; boundary=khbound', 'x-goog-upload-protocol': 'multipart' },
      payload: multipartBody
    }
  )
  assert.equal(gemUpload.statusCode, 200, gemUpload.payload)
  assert.equal(f.calls.at(-1).target.pathname.endsWith('/upload/v1beta/files'), true)
  assert.equal(f.calls.at(-1).target.search, '?uploadType=multipart')
  assert.equal(f.calls.at(-1).headers['x-goog-upload-protocol'], 'multipart')
  assert.deepEqual(f.calls.at(-1).body, multipartBody)

  // 2) Anthropic /claude/v1/files
  const anthUpload = await f.send(
    { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'file_anth_1' }) },
    'anthropic',
    false,
    {
      url: `/${byProto.anthropic}/claude/v1/files`,
      headers: { 'x-api-key': 'masked-fixture', 'anthropic-beta': 'files-api-2025-04-14', 'content-type': 'multipart/form-data; boundary=khbound' },
      payload: multipartBody
    }
  )
  assert.equal(anthUpload.statusCode, 200, anthUpload.payload)
  assert.equal(f.calls.at(-1).target.pathname.endsWith('/v1/files'), true)
  assert.equal(f.calls.at(-1).headers['anthropic-beta'], 'files-api-2025-04-14')
  assert.deepEqual(f.calls.at(-1).body, multipartBody)

  // 3) OpenAI /chat/v1/files
  const chatUpload = await f.send(
    { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'file-oai-1' }) },
    'openai-chat',
    false,
    {
      url: `/${byProto['openai-chat']}/chat/v1/files`,
      headers: { authorization: 'Bearer masked-fixture', 'content-type': 'multipart/form-data; boundary=khbound' },
      payload: multipartBody
    }
  )
  assert.equal(chatUpload.statusCode, 200, chatUpload.payload)
  assert.equal(f.calls.at(-1).target.pathname.endsWith('/v1/files'), true)
  assert.equal(f.calls.at(-1).headers['content-type'], 'multipart/form-data; boundary=khbound')
  assert.deepEqual(f.calls.at(-1).body, multipartBody)
})

test('live proxy supports unified bare output URLs (/chat, /responses, /claude, /gemini) and CC Switch /responses/v1/chat/completions Responses body', async (t) => {
  const f = await fixture(t, { protocols: ['anthropic', 'openai-chat', 'openai-responses', 'gemini'] })
  const byProto = Object.fromEntries(f.data.platforms.map((p) => [p.upstreamProtocol, p.id]))
  const anthReply = {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'msg_u1', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'unified-ok' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } })
  }
  const respReply = {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'resp_u1', object: 'response', status: 'completed', model: 'm', output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'native-resp-ok', annotations: [] }] }], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } })
  }
  const gemReply = {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ responseId: 'gem_u1', modelVersion: 'm', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'native-gem-ok' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } })
  }

  // 1) Bare POST /responses (and /responses/v1) targeting Anthropic converts cleanly
  for (const url of [`/${byProto.anthropic}/responses`, `/${byProto.anthropic}/responses/v1`]) {
    const res = await f.send(anthReply, 'openai-responses', false, {
      url,
      headers: { authorization: 'Bearer masked-fixture', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'm', input: 'hello bare responses', stream: false })
    })
    assert.equal(res.statusCode, 200, `${url}: ${res.payload}`)
    assert.equal(res.json().object, 'response')
    assert.equal(res.json().output[0].content[0].text, 'unified-ok')
  }

  // 2) Bare POST /responses targeting native Responses forwards to /v1/responses cleanly
  const nativeBareResp = await f.send(respReply, 'openai-responses', false, {
    url: `/${byProto['openai-responses']}/responses`,
    headers: { authorization: 'Bearer masked-fixture', 'content-type': 'application/json' },
    payload: JSON.stringify({ model: 'm', input: 'hello native bare', stream: false })
  })
  assert.equal(nativeBareResp.statusCode, 200, nativeBareResp.payload)
  assert.equal(f.calls.at(-1).target.pathname.endsWith('/v1/responses'), true)
  assert.equal(nativeBareResp.json().output[0].content[0].text, 'native-resp-ok')

  // 3) CC Switch bug: POST /responses/v1/chat/completions (and /responses/chat/completions) with Responses body ({ input }) auto-routes as Responses!
  for (const url of [`/${byProto['openai-responses']}/responses/v1/chat/completions`, `/${byProto['openai-responses']}/responses/chat/completions`]) {
    const res = await f.send(respReply, 'openai-responses', false, {
      url,
      headers: { authorization: 'Bearer masked-fixture', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'm', input: 'cc switch responses payload', stream: false })
    })
    assert.equal(res.statusCode, 200, `${url}: ${res.payload}`)
    assert.equal(f.calls.at(-1).target.pathname.endsWith('/v1/responses'), true)
    assert.equal(res.json().object, 'response')
  }
  const ccCross = await f.send(anthReply, 'openai-responses', false, {
    url: `/${byProto.anthropic}/responses/v1/chat/completions`,
    headers: { authorization: 'Bearer masked-fixture', 'content-type': 'application/json' },
    payload: JSON.stringify({ model: 'm', input: 'cc switch responses to anthropic', stream: false })
  })
  assert.equal(ccCross.statusCode, 200, ccCross.payload)
  assert.equal(ccCross.json().object, 'response')
  assert.equal(ccCross.json().output[0].content[0].text, 'unified-ok')

  // 4) Bare POST /chat, /chat/v1, and single-prefix /chat/completions with messages body convert cleanly
  for (const url of [`/${byProto.anthropic}/chat`, `/${byProto.anthropic}/chat/v1`, `/${byProto.anthropic}/chat/completions`]) {
    const res = await f.send(anthReply, 'openai-chat', false, {
      url,
      headers: { authorization: 'Bearer masked-fixture', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello chat' }], stream: false })
    })
    assert.equal(res.statusCode, 200, `${url}: ${res.payload}`)
    assert.equal(res.json().object, 'chat.completion')
    assert.equal(res.json().choices[0].message.content, 'unified-ok')
  }

  // 5) Bare POST /claude (and /claude/v1) converts cleanly
  for (const url of [`/${byProto['openai-responses']}/claude`, `/${byProto['openai-responses']}/claude/v1`]) {
    const res = await f.send(respReply, 'anthropic', false, {
      url,
      headers: { 'x-api-key': 'masked-fixture', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'm', max_tokens: 64, messages: [{ role: 'user', content: 'hello claude' }], stream: false })
    })
    assert.equal(res.statusCode, 200, `${url}: ${res.payload}`)
    assert.equal(res.json().type, 'message')
    assert.equal(res.json().content[0].text, 'native-resp-ok')
  }

  // 6) Bare POST /gemini with { model, contents } works natively (stripping body.model) and cross-protocol
  const nativeGem = await f.send(gemReply, 'gemini', false, {
    url: `/${byProto.gemini}/gemini`,
    headers: { 'x-goog-api-key': 'masked-fixture', 'content-type': 'application/json' },
    payload: JSON.stringify({ model: 'm', contents: [{ role: 'user', parts: [{ text: 'hello gemini' }] }] })
  })
  assert.equal(nativeGem.statusCode, 200, nativeGem.payload)
  assert.match(f.calls.at(-1).target.pathname, /\/v1beta\/models\/m:generateContent$/)
  assert.equal(JSON.parse(f.calls.at(-1).body.toString()).model, undefined)
  assert.equal(nativeGem.json().candidates[0].content.parts[0].text, 'native-gem-ok')

  const crossGem = await f.send(anthReply, 'gemini', false, {
    url: `/${byProto.anthropic}/gemini`,
    headers: { 'x-goog-api-key': 'masked-fixture', 'content-type': 'application/json' },
    payload: JSON.stringify({ model: 'm', contents: [{ role: 'user', parts: [{ text: 'hello gemini cross' }] }] })
  })
  assert.equal(crossGem.statusCode, 200, crossGem.payload)
  assert.equal(crossGem.json().candidates[0].content.parts[0].text, 'unified-ok')
})
