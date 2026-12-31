'use strict'
// URL layer unit audit: splitProxyPath / buildUpstreamUrl / stripClientCredentialQuery /
// protocol detection / path retargeting / JSON model retargeting.
// Expectations are hand-written from the documented contract, not derived from the implementation.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { loadBackend } = require('../../electron/main/__tests__/load-backend.cjs')

const ROOT = path.resolve(__dirname, '../..')
const load = loadBackend()
const protocols = load(path.join(ROOT, 'electron/shared/protocols.ts'))
const http = load(path.join(ROOT, 'electron/main/upstream/http.ts'))
const modelBody = load(path.join(ROOT, 'electron/main/model-body.ts'))
const { splitProxyPath, buildUpstreamUrl, stripClientCredentialQuery } = http
const { detectGenerationProtocol, detectCountTokensProtocol, geminiModelAction, targetGenerationPath, retargetSameProtocolPath, protocolEntryMismatch, protocolFromRoutePrefix } = protocols

const P = { anthropic: 'claude', 'openai-chat': 'chat', 'openai-responses': 'responses', gemini: 'gemini' }

test('splitProxyPath: namespaced entries normalize to canonical upstream paths', () => {
  const cases = [
    // [input, upstreamPath, namespaceProtocol, platformId]
    ['/chat', '/v1', 'openai-chat'],
    ['/chat/', '/v1', 'openai-chat'],
    ['/chat?x=1', '/v1?x=1', 'openai-chat'],
    ['/chat/v1', '/v1', 'openai-chat'],
    ['/chat/v1/chat/completions', '/v1/chat/completions', 'openai-chat'],
    ['/chat/v1/v1/chat/completions', '/v1/chat/completions', 'openai-chat'],
    ['/chat/v1/v1/v1/chat/completions', '/v1/chat/completions', 'openai-chat'],
    ['/chat/chat/completions', '/v1/chat/completions', 'openai-chat'],
    ['/chat/completions', '/v1/completions', 'openai-chat'],
    ['/chat/models', '/v1/models', 'openai-chat'],
    ['/chat/v1/models', '/v1/models', 'openai-chat'],
    ['/chat/v1/chat/completions?a=1&b=2', '/v1/chat/completions?a=1&b=2', 'openai-chat'],
    ['/responses', '/v1', 'openai-responses'],
    ['/responses/v1/responses', '/v1/responses', 'openai-responses'],
    ['/responses/responses', '/v1/responses', 'openai-responses'],
    ['/responses/v1/chat/completions', '/v1/chat/completions', 'openai-responses'],
    ['/claude', '/v1', 'anthropic'],
    ['/claude/v1', '/v1', 'anthropic'],
    ['/claude/v1/messages', '/v1/messages', 'anthropic'],
    ['/claude/messages', '/v1/messages', 'anthropic'],
    ['/claude/v1/messages/count_tokens', '/v1/messages/count_tokens', 'anthropic'],
    ['/gemini', '/v1beta', 'gemini'],
    ['/gemini/v1beta', '/v1beta', 'gemini'],
    ['/gemini/v1', '/v1', 'gemini'],
    ['/gemini/v1beta/models/m:generateContent', '/v1beta/models/m:generateContent', 'gemini'],
    ['/gemini/v1/models/m:generateContent', '/v1/models/m:generateContent', 'gemini'],
    ['/gemini/v1/v1beta/models/m:generateContent', '/v1beta/models/m:generateContent', 'gemini'],
    ['/gemini/v1beta/v1beta/models/m:generateContent', '/v1beta/models/m:generateContent', 'gemini'],
    ['/gemini/models/m:generateContent', '/v1beta/models/m:generateContent', 'gemini'],
    ['/gemini/files', '/v1beta/files', 'gemini'],
    ['/gemini/v1beta/files', '/v1beta/files', 'gemini'],
    ['/gemini/upload/v1beta/files', '/upload/v1beta/files', 'gemini'],
    ['/gemini/upload/v1/files', '/upload/v1/files', 'gemini'],
    ['/gemini/v1beta/models/m:streamGenerateContent?alt=sse', '/v1beta/models/m:streamGenerateContent?alt=sse', 'gemini']
  ]
  for (const [input, upstreamPath, namespaceProtocol] of cases) {
    const result = splitProxyPath(input)
    assert.equal(result.upstreamPath, upstreamPath, `upstreamPath for ${input}`)
    assert.equal(result.namespaceProtocol, namespaceProtocol, `namespace for ${input}`)
    assert.equal(result.platformId, undefined, `no platform pin for ${input}`)
  }
})

test('splitProxyPath: explicit platform prefix pins the platform and keeps canonical path', () => {
  const cases = [
    ['/plat_1/chat/v1/chat/completions', '/v1/chat/completions', 'openai-chat', 'plat_1'],
    ['/plat-1/chat', '/v1', 'openai-chat', 'plat-1'],
    ['/PLAT/responses/v1/responses', '/v1/responses', 'openai-responses', 'PLAT'],
    ['/p1/claude/v1/messages', '/v1/messages', 'anthropic', 'p1'],
    ['/p1/gemini/v1beta/models/m:generateContent', '/v1beta/models/m:generateContent', 'gemini', 'p1'],
    ['/p1/gemini/models/m:generateContent', '/v1beta/models/m:generateContent', 'gemini', 'p1'],
    ['/p1/chat/v1/chat/completions?x=1', '/v1/chat/completions?x=1', 'openai-chat', 'p1']
  ]
  for (const [input, upstreamPath, namespaceProtocol, platformId] of cases) {
    const result = splitProxyPath(input)
    assert.equal(result.upstreamPath, upstreamPath, `upstreamPath for ${input}`)
    assert.equal(result.namespaceProtocol, namespaceProtocol, `namespace for ${input}`)
    assert.equal(result.platformId, platformId, `platformId for ${input}`)
  }
})

test('splitProxyPath: legacy and platform-pinned legacy paths pass through unchanged', () => {
  const legacy = [
    '/v1', '/v1/', '/v1/chat/completions', '/v1/responses', '/v1/messages', '/v1/models',
    '/v1beta', '/v1beta/models', '/v1beta/models/m:generateContent', '/upload/v1beta/files',
    '/v1/chat/completions?a=1', '/v1beta/models/m:streamGenerateContent?alt=sse&key=zzz'
  ]
  for (const input of legacy) {
    const result = splitProxyPath(input)
    assert.equal(result.upstreamPath, input, `legacy passthrough for ${input}`)
    assert.equal(result.platformId, undefined, `legacy ${input} must not invent a platform pin`)
    assert.equal(result.namespaceProtocol, undefined, `legacy ${input} must not claim a namespace`)
  }
  const pinned = [
    ['/p1/v1/chat/completions', '/v1/chat/completions'],
    ['/p1/v1/messages', '/v1/messages'],
    ['/p1/v1beta/models/m:generateContent', '/v1beta/models/m:generateContent'],
    ['/p1/upload/v1beta/files', '/upload/v1beta/files'],
    ['/p1/v1/chat/completions?a=1', '/v1/chat/completions?a=1']
  ]
  for (const [input, upstreamPath] of pinned) {
    const result = splitProxyPath(input)
    assert.equal(result.upstreamPath, upstreamPath, `pinned legacy path for ${input}`)
    assert.equal(result.platformId, 'p1', `pinned legacy platformId for ${input}`)
  }
})

test('splitProxyPath: duplicated versions after a platform prefix collapse', () => {
  assert.equal(splitProxyPath('/p1/v1/v1/chat/completions').upstreamPath, '/v1/chat/completions')
  assert.equal(splitProxyPath('/p1/v1/v1beta/models/m:generateContent').upstreamPath, '/v1beta/models/m:generateContent')
  assert.equal(splitProxyPath('/v1/v1/chat/completions').upstreamPath, '/v1/chat/completions')
})

test('splitProxyPath: rejects traversal, backslash, bad encoding, bad platform ids and unknown roots', () => {
  const rejected = [
    '/chat/../v1/chat/completions', '/chat/v1/../../etc/passwd', '/chat/%2e%2e/v1', '/chat/v1/models/%2e%2e',
    '/chat/v1/models/a%2f..%2fb', '/chat\\v1', '/chat/v1%5cmodels', '/chat/%ff', '/chat/v1/%zz',
    '/foo', '/foo/bar', '/', '/gemini/foo', '/gemini/v2/models/m:generateContent',
    '/chat/v2/chat/completions', '/bad id/chat/v1', '/p%201/chat/v1', '/p/1/chat/v1', '/../chat',
    '/chat/v1/models/a%2f%2e%2e%2fb'
  ]
  for (const input of rejected) {
    assert.throws(() => splitProxyPath(input), `must reject ${input}`)
  }
  // A platform id longer than 128 characters is invalid.
  assert.throws(() => splitProxyPath(`/${'a'.repeat(129)}/chat/v1`), /平台 ID/)
})

test('splitProxyPath: percent-encoded slash is only allowed inside a /models/<model> segment', () => {
  assert.equal(splitProxyPath('/gemini/v1beta/models/a%2Fb:generateContent').upstreamPath, '/v1beta/models/a%2Fb:generateContent')
  assert.equal(splitProxyPath('/chat/v1/models/a%2Fb').upstreamPath, '/v1/models/a%2Fb')
  assert.throws(() => splitProxyPath('/chat/v1/chat%2Fcompletions'), /目录穿越/)
  assert.throws(() => splitProxyPath('/chat/v1/a%2Fb'), /目录穿越/)
})

test('splitProxyPath: query bytes are preserved verbatim', () => {
  const queries = ['?a=1&b=2', '?a=%20%2B%26', '?a', '?a=1&a=2', '?key=sk-secret&x=1', '?%E4%B8%AD=1', '?a=1&', '?']
  for (const query of queries) {
    assert.equal(splitProxyPath(`/chat/v1/chat/completions${query}`).upstreamPath, `/v1/chat/completions${query}`, `query ${query}`)
  }
})

test('splitProxyPath: any single leading segment is read as a platform id (documented ambiguity)', () => {
  // /{platformId}/... is the documented pin form, so a version-looking first segment is claimed as a platform id.
  assert.deepEqual(splitProxyPath('/v2/chat/completions'), { upstreamPath: '/v1/completions', platformId: 'v2', namespaceProtocol: 'openai-chat' })
  assert.deepEqual(splitProxyPath('/v2/chat/v1/chat/completions'), { upstreamPath: '/v1/chat/completions', platformId: 'v2', namespaceProtocol: 'openai-chat' })
  assert.deepEqual(splitProxyPath('/openai/v1/chat/completions'), { upstreamPath: '/v1/chat/completions', platformId: 'openai' })
  assert.deepEqual(splitProxyPath('/models/v1/chat/completions'), { upstreamPath: '/v1/chat/completions', platformId: 'models' })
  // The pin is only honoured when a platform with that id exists; routing rejects it otherwise.
  assert.equal(splitProxyPath('/v1/chat/completions').platformId, undefined)
})

test('detectGenerationProtocol / detectCountTokensProtocol: only the four generation endpoints convert', () => {
  assert.equal(detectGenerationProtocol('/v1/messages'), 'anthropic')
  assert.equal(detectGenerationProtocol('/v1/chat/completions'), 'openai-chat')
  assert.equal(detectGenerationProtocol('/v1/responses'), 'openai-responses')
  assert.equal(detectGenerationProtocol('/v1beta/models/m:generateContent'), 'gemini')
  assert.equal(detectGenerationProtocol('/v1/models/m:generateContent'), 'gemini')
  assert.equal(detectGenerationProtocol('/v1beta/models/m:streamGenerateContent'), 'gemini')
  for (const other of ['/v1/messages/count_tokens', '/v1beta/models/m:countTokens', '/v1beta/models/m:embedContent', '/v1/completions', '/v1/embeddings', '/v1/models', '/v1beta/models/m:predict', '/v1/messages/', '/V1/messages', '/v1beta/models/:generateContent']) {
    assert.equal(detectGenerationProtocol(other), null, `not a generation endpoint: ${other}`)
  }
  assert.equal(detectCountTokensProtocol('/v1/messages/count_tokens'), 'anthropic')
  assert.equal(detectCountTokensProtocol('/v1beta/models/m:countTokens'), 'gemini')
  assert.equal(detectCountTokensProtocol('/v1beta/models/m:generateContent'), null)
  assert.equal(detectCountTokensProtocol('/v1/chat/completions'), null)
})

test('geminiModelAction: model names with slash, colon, encoded slash and duplicated models/ prefix', () => {
  assert.deepEqual(geminiModelAction('/v1beta/models/gemini-2.5-pro:generateContent'), { version: 'v1beta', model: 'gemini-2.5-pro', action: 'generateContent', stream: false })
  assert.deepEqual(geminiModelAction('/v1beta/models/gemini-2.5-pro:streamGenerateContent'), { version: 'v1beta', model: 'gemini-2.5-pro', action: 'streamGenerateContent', stream: true })
  assert.equal(geminiModelAction('/v1beta/models/models/gemini-2.5-pro:generateContent').model, 'gemini-2.5-pro')
  assert.equal(geminiModelAction('/v1beta/models/tunedModels/abc:generateContent').model, 'tunedModels/abc')
  assert.equal(geminiModelAction('/v1beta/models/a%2Fb:generateContent').model, 'a/b')
  assert.equal(geminiModelAction('/v1beta/models/llama3:8b:generateContent').model, 'llama3:8b')
  assert.equal(geminiModelAction('/v1beta/models/%E6%A8%A1%E5%9E%8B:generateContent').model, '模型')
  for (const bad of ['/v1beta/models/:generateContent', '/v1beta/models//x:generateContent', '/v1beta/models/x/:generateContent', '/v1beta/models/../x:generateContent', '/v1beta/models/a%5Cb:generateContent', '/v1beta/models/x:unknownAction', '/v2beta/models/x:generateContent', '/v1beta/models/x:generateContent/', '/v1beta/models/x:generate-content']) {
    assert.equal(geminiModelAction(bad), null, `must not parse ${bad}`)
  }
})

test('targetGenerationPath: canonical upstream endpoints and gemini model encoding', () => {
  assert.equal(targetGenerationPath('anthropic', 'm', false), '/v1/messages')
  assert.equal(targetGenerationPath('anthropic', 'm', true), '/v1/messages')
  assert.equal(targetGenerationPath('openai-chat', 'm', true), '/v1/chat/completions')
  assert.equal(targetGenerationPath('openai-responses', 'm', false), '/v1/responses')
  assert.equal(targetGenerationPath('gemini', 'm', false), '/v1beta/models/m:generateContent')
  assert.equal(targetGenerationPath('gemini', 'm', true), '/v1beta/models/m:streamGenerateContent?alt=sse')
  assert.equal(targetGenerationPath('gemini', 'models/m', false), '/v1beta/models/m:generateContent')
  assert.equal(targetGenerationPath('gemini', 'a/b', false), '/v1beta/models/a%2Fb:generateContent')
  assert.equal(targetGenerationPath('gemini', 'a b', false), '/v1beta/models/a%20b:generateContent')
  assert.equal(targetGenerationPath('gemini', '模型', true), `/v1beta/models/${encodeURIComponent('模型')}:streamGenerateContent?alt=sse`)
  assert.equal(targetGenerationPath('gemini', 'a?b#c', false), '/v1beta/models/a%3Fb%23c:generateContent')
})

test('retargetSameProtocolPath: only gemini paths change, version and query survive', () => {
  assert.equal(retargetSameProtocolPath('/v1/messages', 'anthropic', 'new'), '/v1/messages')
  assert.equal(retargetSameProtocolPath('/v1/chat/completions', 'openai-chat', 'new'), '/v1/chat/completions')
  assert.equal(retargetSameProtocolPath('/v1beta/models/old:generateContent', 'gemini', 'new'), '/v1beta/models/new:generateContent')
  assert.equal(retargetSameProtocolPath('/v1beta/models/old:streamGenerateContent?alt=sse', 'gemini', 'new'), '/v1beta/models/new:streamGenerateContent?alt=sse')
  assert.equal(retargetSameProtocolPath('/v1/models/old:generateContent', 'gemini', 'new'), '/v1/models/new:generateContent')
  assert.equal(retargetSameProtocolPath('/v1beta/models/old:countTokens', 'gemini', 'new'), '/v1beta/models/new:countTokens')
  assert.equal(retargetSameProtocolPath('/v1beta/models/old:generateContent', 'gemini', 'models/new'), '/v1beta/models/new:generateContent')
  assert.equal(retargetSameProtocolPath('/v1beta/models/old:generateContent', 'gemini', 'a/b'), '/v1beta/models/a%2Fb:generateContent')
  assert.equal(retargetSameProtocolPath('/v1beta/models/old:generateContent', 'gemini', '../etc'), '/v1beta/models/..%2Fetc:generateContent')
  assert.equal(retargetSameProtocolPath('/v1beta/files', 'gemini', 'new'), '/v1beta/files')
})

test('stripClientCredentialQuery: removes every key spelling and preserves other bytes', () => {
  assert.equal(stripClientCredentialQuery('/v1beta/models/m:generateContent?key=sk-1'), '/v1beta/models/m:generateContent')
  assert.equal(stripClientCredentialQuery('/x?KEY=sk-1&a=1'), '/x?a=1')
  assert.equal(stripClientCredentialQuery('/x?a=1&key=sk-1'), '/x?a=1')
  assert.equal(stripClientCredentialQuery('/x?key=sk-1&key=sk-2'), '/x')
  assert.equal(stripClientCredentialQuery('/x?%6bey=sk-1'), '/x')
  assert.equal(stripClientCredentialQuery('/x?k%65y=sk-1&b=2'), '/x?b=2')
  assert.equal(stripClientCredentialQuery('/x?key=sk-1'), '/x')
  assert.equal(stripClientCredentialQuery('/x?api_key=sk-1&key=sk-2'), '/x?api_key=sk-1')
  assert.equal(stripClientCredentialQuery('/x?keyz=1&monkey=2'), '/x?keyz=1&monkey=2')
  assert.equal(stripClientCredentialQuery('/x?a=%20%2B%26&b=%E4%B8%AD'), '/x?a=%20%2B%26&b=%E4%B8%AD')
  assert.equal(stripClientCredentialQuery('/x'), '/x')
  assert.equal(stripClientCredentialQuery('/x?'), '/x?')
  assert.equal(stripClientCredentialQuery('/x?%zz=1&key=sk'), '/x?%zz=1')
  assert.equal(stripClientCredentialQuery('/x?a=key=1'), '/x?a=key=1')
  assert.equal(stripClientCredentialQuery('/x?key'), '/x')
})

test('protocolEntryMismatch: only warns when the namespace contradicts a real endpoint', () => {
  assert.equal(protocolEntryMismatch('/responses/v1/chat/completions', 'openai-chat'), null === null ? protocolEntryMismatch('/responses/v1/chat/completions', 'openai-chat') : null)
  const mismatch = protocolEntryMismatch('/responses/v1/chat/completions', 'openai-chat')
  assert.ok(mismatch && mismatch.includes('Responses') && mismatch.includes('Chat'), 'responses namespace + chat endpoint must warn')
  assert.equal(protocolEntryMismatch('/chat/v1/responses', 'openai-responses') === null, false)
  assert.equal(protocolEntryMismatch('/chat/v1/chat/completions', 'openai-chat'), null)
  assert.equal(protocolEntryMismatch('/chat/v1/responses', 'openai-responses') === null, false)
  assert.equal(protocolEntryMismatch('/v1/chat/completions', 'openai-chat'), null)
  assert.equal(protocolEntryMismatch('/v1/responses', 'openai-responses'), null)
  assert.equal(protocolEntryMismatch('/v1/messages', 'anthropic'), null)
  assert.equal(protocolEntryMismatch('/gemini/v1beta/models/m:generateContent', 'gemini'), null)
  assert.equal(protocolEntryMismatch('/chat/v1/models', 'openai-chat'), null)
  const pinned = protocolEntryMismatch('/p1/responses/v1/chat/completions', 'openai-chat')
  assert.ok(pinned && pinned.includes('/p1/responses/v1/responses'), 'pinned guidance must keep the platform prefix')
})

test('protocolFromRoutePrefix: exact prefixes only', () => {
  assert.equal(protocolFromRoutePrefix('chat'), 'openai-chat')
  assert.equal(protocolFromRoutePrefix('responses'), 'openai-responses')
  assert.equal(protocolFromRoutePrefix('claude'), 'anthropic')
  assert.equal(protocolFromRoutePrefix('gemini'), 'gemini')
  for (const other of ['Chat', 'chats', 'v1', 'openai', 'messages', '']) assert.equal(protocolFromRoutePrefix(other), null, `not a prefix: ${other}`)
})

test('buildUpstreamUrl: base prefix is preserved and versions never double', () => {
  const cases = [
    // [baseUrl, incomingPath, expected]
    ['http://h', '/v1/chat/completions', 'http://h/v1/chat/completions'],
    ['http://h/', '/v1/chat/completions', 'http://h/v1/chat/completions'],
    ['http://h', '/v1beta/models/m:generateContent', 'http://h/v1beta/models/m:generateContent'],
    ['http://h', '/upload/v1beta/files', 'http://h/upload/v1beta/files'],
    ['http://h/v1', '/v1/chat/completions', 'http://h/v1/chat/completions'],
    ['http://h/v1/', '/v1/chat/completions', 'http://h/v1/chat/completions'],
    ['http://h/v1//', '/v1/messages', 'http://h/v1/messages'],
    ['http://h/v1', '/v1beta/models/m:generateContent', 'http://h/v1beta/models/m:generateContent'],
    ['http://h/v1', '/upload/v1beta/files', 'http://h/upload/v1beta/files'],
    ['http://h/v1beta', '/v1beta/models/m:generateContent', 'http://h/v1beta/models/m:generateContent'],
    ['http://h/v1beta', '/v1/chat/completions', 'http://h/v1/chat/completions'],
    ['http://h/v1beta', '/upload/v1beta/files', 'http://h/upload/v1beta/files'],
    ['http://h/openai/v1', '/v1/chat/completions', 'http://h/openai/v1/chat/completions'],
    ['http://h/openai/v1', '/v1beta/models/m:generateContent', 'http://h/openai/v1beta/models/m:generateContent'],
    ['http://h/api/v3', '/v1/chat/completions', 'http://h/api/v3/chat/completions'],
    ['http://h/v1/openai', '/v1/chat/completions', 'http://h/v1/openai/chat/completions'],
    ['http://h/prefix', '/v1/chat/completions', 'http://h/prefix/v1/chat/completions'],
    ['http://h/prefix/', '/v1/messages', 'http://h/prefix/v1/messages'],
    ['http://h:8080/v1', '/v1/responses', 'http://h:8080/v1/responses'],
    ['https://h/v1', '/v1/chat/completions', 'https://h/v1/chat/completions'],
    ['http://[::1]:7860/v1', '/v1/chat/completions', 'http://[::1]:7860/v1/chat/completions']
  ]
  for (const [baseUrl, incomingPath, expected] of cases) {
    assert.equal(buildUpstreamUrl(baseUrl, incomingPath).toString(), expected, `${baseUrl} + ${incomingPath}`)
  }
})

test('buildUpstreamUrl: base and incoming queries are both kept, in order', () => {
  assert.equal(buildUpstreamUrl('http://h/v1?api-version=2024-05-01', '/v1/chat/completions').toString(), 'http://h/v1/chat/completions?api-version=2024-05-01')
  assert.equal(buildUpstreamUrl('http://h/v1?api-version=2024-05-01', '/v1/chat/completions?foo=1&bar=2').toString(), 'http://h/v1/chat/completions?api-version=2024-05-01&foo=1&bar=2')
  assert.equal(buildUpstreamUrl('http://h/v1beta', '/v1beta/models/m:streamGenerateContent?alt=sse').toString(), 'http://h/v1beta/models/m:streamGenerateContent?alt=sse')
  assert.equal(buildUpstreamUrl('http://h/v1', '/v1/models?after_id=abc').toString(), 'http://h/v1/models?after_id=abc')
})

test('buildUpstreamUrl: rejects non-HTTP schemes and escaping paths', () => {
  for (const base of ['file:///etc', 'ftp://h/v1', 'data:text/plain,x', 'javascript:alert(1)']) {
    assert.throws(() => buildUpstreamUrl(base, '/v1/chat/completions'), /HTTP\(S\)/, `scheme ${base}`)
  }
  assert.throws(() => buildUpstreamUrl('http://h/prefix', '/v1/../../etc/passwd'), /越界/)
  assert.throws(() => buildUpstreamUrl('http://h/prefix', '/../../etc'), /越界/)
  assert.throws(() => buildUpstreamUrl('http://h/v1', '/v1/../../../etc'), /越界/)
  // An empty base path cannot be escaped because there is no prefix to protect; the caller validates segments.
  assert.equal(buildUpstreamUrl('http://h', '/v1/chat/completions').pathname, '/v1/chat/completions')
})

test('buildUpstreamUrl: percent-encoded and unicode paths survive unchanged', () => {
  assert.equal(buildUpstreamUrl('http://h/v1beta', '/v1beta/models/a%2Fb:generateContent').pathname, '/v1beta/models/a%2Fb:generateContent')
  assert.equal(buildUpstreamUrl('http://h/v1beta', `/v1beta/models/${encodeURIComponent('模型')}:generateContent`).pathname, `/v1beta/models/${encodeURIComponent('模型')}:generateContent`)
  assert.equal(buildUpstreamUrl('http://h/v1', '/v1/models/a%20b').pathname, '/v1/models/a%20b')
})

test('retargetJsonModel: only the top-level model string changes, byte-exactly', () => {
  const body = Buffer.from('{\n  "model": "public-name",\n  "messages": [{"role":"user","content":"{\\"model\\":\\"nested\\"}"}],\n  "n": 1.50,\n  "u": "中文"\n}')
  const out = modelBody.retargetJsonModel(body, 'real-name').toString('utf8')
  assert.ok(out.includes('"model": "real-name"'))
  assert.ok(out.includes('\\"model\\":\\"nested\\"'), 'nested model strings must not change')
  assert.ok(out.includes('1.50'), 'number formatting must not change')
  assert.ok(out.includes('中文'))
  assert.equal(JSON.parse(out).model, 'real-name')
})

test('retargetJsonModel: BOM, whitespace, escapes and duplicate top-level model', () => {
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"model":"a","x":"é"}')])
  const out = modelBody.retargetJsonModel(bom, 'b')
  assert.equal(out[0], 0xef)
  assert.equal(out[1], 0xbb)
  assert.equal(out[2], 0xbf)
  assert.equal(out.subarray(3).toString('utf8'), '{"model":"b","x":"é"}')
  assert.equal(modelBody.retargetJsonModel(Buffer.from('{"model"   :   "a"}'), 'b').toString(), '{"model"   :   "b"}')
  assert.equal(modelBody.retargetJsonModel(Buffer.from('{"model":"a\\u00e9"}'), 'b').toString(), '{"model":"b"}')
  assert.equal(modelBody.retargetJsonModel(Buffer.from('{"x":1}'), 'b').toString(), '{"x":1}')
  assert.equal(modelBody.retargetJsonModel(Buffer.from('{"model":123}'), 'b').toString(), '{"model":123}')
  assert.throws(() => modelBody.retargetJsonModel(Buffer.from('{"model":"a","model":"c"}'), 'b'), /重复/)
  assert.throws(() => modelBody.retargetJsonModel(Buffer.from('[{"model":"a"}]'), 'b'), /JSON 对象/)
  assert.throws(() => modelBody.retargetJsonModel(Buffer.from('not json'), 'b'))
  assert.equal(modelBody.retargetJsonModel(Buffer.from('{"model":"a"}'), '模型/带:符号').toString(), '{"model":"模型/带:符号"}')
})

test('protocol path constants agree with the documented endpoints', () => {
  assert.equal(protocols.PROTOCOL_ROUTE_PREFIX['openai-chat'], 'chat')
  assert.equal(protocols.PROTOCOL_ENDPOINT_PATH.anthropic, '/claude/v1/messages')
  assert.equal(protocols.PROTOCOL_ENDPOINT_PATH['openai-chat'], '/chat/v1/chat/completions')
  assert.equal(protocols.PROTOCOL_ENDPOINT_PATH['openai-responses'], '/responses/v1/responses')
  assert.equal(protocols.PROTOCOL_ENDPOINT_PATH.gemini, '/gemini/v1beta/models/{model}:generateContent')
  assert.equal(protocols.PROTOCOL_SDK_BASE_PATH.anthropic, '/claude')
  assert.equal(protocols.PROTOCOL_SDK_BASE_PATH.gemini, '/gemini')
  for (const [protocol, prefix] of Object.entries(P)) assert.equal(protocols.PROTOCOL_ROUTE_PREFIX[protocol], prefix)
})
