'use strict'
// Adversarial / security / robustness audit against the live proxy.
// Cases that document a real deviation from the ideal behaviour are marked FINDING and assert the
// current behaviour plus a diagnostic, so the suite stays green while the report tracks them.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHarness } = require('./harness.cjs')

const CHAT = { model: 'real-model', messages: [{ role: 'user', content: 'hi' }] }
const CLAUDE = { model: 'real-model', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }
const GEMINI = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }

async function setup(t, { protocol = 'openai-chat', models = ['real-model'], keys = ['sk-upstream-audit'], aliases = null } = {}) {
  const h = await createHarness()
  t.after(() => h.stop())
  const upstream = await h.addUpstream('up', { protocol })
  const platform = h.addPlatform({ upstream, models, keys, aliases })
  h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: platform.id })
  await h.start()
  return { h, upstream, platform }
}

test('traversal, encoded traversal and bad encoding are rejected before any upstream call', async (t) => {
  const { h } = await setup(t)
  const routerAnswered = []
  const rejected = [
    '/chat/../v1/chat/completions', '/chat/v1/chat/completions/..%2f..%2fetc', '/chat/%2e%2e/v1/chat/completions',
    '/chat/v1/%2e%2e%2f%2e%2e%2fetc', '/chat/v1/models/a%2f..%2fb', '/chat\\v1', '/chat/v1%5cmodels',
    '/chat/%ff', '/chat/v1/%zz', '/foo/bar', '/gemini/v2/models/m:generateContent', '/chat/v2/chat/completions',
    '/bad%2Fid/chat/v1/chat/completions', '/..%2f/chat/v1/chat/completions', '/p%201/chat/v1/chat/completions'
  ]
  for (const path of rejected) {
    const before = h.wire.length
    const result = await h.request('POST', path, { body: CHAT })
    assert.ok([400, 404].includes(result.status), `${path} must be rejected (got ${result.status})`)
    assert.equal(h.wire.length, before, `${path} must not reach the upstream`)
    if (result.json?.error?.type) assert.equal(result.json.error.type, 'invalid_request_error', `${path} error type`)
    if (result.status === 404 || result.json?.code === 'FST_ERR_BAD_URL') routerAnswered.push(path)
  }
  t.diagnostic(`Answered by the router instead of Keyhide's path validator: ${routerAnswered.join(', ') || 'none'}`)
})

test('null bytes and CRLF in the path cannot inject headers or escape the entry', async (t) => {
  const { h } = await setup(t)
  for (const path of ['/chat/v1/chat/completions%00', '/chat/v1/chat%0d%0aX-Injected:%201/completions', '/chat/v1/chat/completions%0d%0aX-Injected:%201']) {
    const before = h.wire.length
    const result = await h.request('POST', path, { body: CHAT })
    const wire = h.wire[before]
    if (wire) {
      // Forwarded, but the control bytes stay percent-encoded and no header is smuggled.
      assert.ok(!/[\r\n\0]/.test(wire.url), `${path}: raw control bytes must not reach the upstream request line`)
      assert.equal(wire.headers['x-injected'], undefined, `${path}: header injection`)
      assert.ok(wire.url.startsWith('/v1/chat'), `${path}: path must stay inside the entry`)
    }
    assert.ok([200, 400, 404].includes(result.status), `${path}: unexpected status ${result.status}`)
  }
})

test('FINDING: path-level rejections always answer in the OpenAI error shape', async (t) => {
  const { h } = await setup(t)
  const claude = await h.request('POST', '/claude/v1/../v1/messages', { body: CLAUDE })
  const gemini = await h.request('POST', '/gemini/v2/models/m:generateContent', { body: GEMINI })
  for (const [label, result] of [['claude', claude], ['gemini', gemini]]) {
    assert.equal(result.status, 400)
    assert.equal(result.json?.error?.type, 'invalid_request_error', `${label}: openai-shaped error body`)
    assert.equal(result.json?.type, undefined, `${label}: no anthropic-style envelope`)
  }
  t.diagnostic('A Claude or Gemini SDK parsing this 400 sees an OpenAI error object, not its own protocol shape.')
})

test('FINDING: platform ids longer than the router param limit answer 414 in a Fastify error shape', async (t) => {
  const { h } = await setup(t)
  const result = await h.request('POST', `/${'a'.repeat(128)}/chat/v1/chat/completions`, { body: CHAT })
  assert.equal(result.status, 414)
  assert.equal(result.json?.code, 'FST_ERR_MAX_PARAM_LENGTH')
  t.diagnostic(`splitProxyPath allows platform ids up to 128 characters, but the router rejects them earlier (${result.json?.message?.slice(0, 60)}…).`)
})

test('the local key is required on every entry, in all four accepted forms, and never forwarded', async (t) => {
  const { h, platform } = await setup(t)
  const key = h.key
  const unauthorized = [
    ['no auth', { auth: null }],
    ['wrong key', { auth: 'sk-wrong' }],
    ['upstream key used as client key', { auth: 'sk-upstream-audit' }],
    ['query key with wrong value', { auth: null, path: '/chat/v1/chat/completions?key=sk-nope' }]
  ]
  for (const [label, options] of unauthorized) {
    const before = h.wire.length
    const result = await h.request('POST', options.path || '/chat/v1/chat/completions', { body: CHAT, auth: options.auth, headers: options.headers })
    assert.equal(result.status, 401, `${label}: status`)
    assert.equal(result.json?.error?.type, 'authentication_error', `${label}: error type`)
    assert.equal(h.wire.length, before, `${label}: must not reach the upstream`)
  }
  const accepted = [
    ['bearer', '/chat/v1/chat/completions', { auth: key }],
    ['lowercase bearer', '/chat/v1/chat/completions', { auth: null, headers: { authorization: `bearer ${key}` } }],
    ['x-api-key', '/claude/v1/messages', { auth: null, headers: { 'x-api-key': key } }],
    ['x-goog-api-key', '/gemini/v1beta/models/real-model:generateContent', { auth: null, headers: { 'x-goog-api-key': key } }],
    ['query key', `/chat/v1/chat/completions?key=${key}`, { auth: null }],
    ['query KEY', `/chat/v1/chat/completions?KEY=${key}`, { auth: null }],
    ['query encoded key name', `/chat/v1/chat/completions?k%65y=${key}`, { auth: null }]
  ]
  for (const [label, path, options] of accepted) {
    const before = h.wire.length
    const result = await h.request('POST', path, { body: path.includes('gemini') ? GEMINI : path.includes('claude') ? CLAUDE : CHAT, ...options })
    assert.equal(result.status, 200, `${label}: status`)
    const wire = h.wire[before]
    assert.ok(wire, `${label}: upstream call`)
    assert.ok(!wire.url.includes(key), `${label}: client key must be stripped from the upstream URL`)
    assert.ok(!JSON.stringify(wire.headers).includes(key), `${label}: client key must not be forwarded`)
  }
  // A credential in the query is removed while other parameters survive.
  const both = await h.request('POST', `/chat/v1/chat/completions?key=${key}&x=1`, { body: CHAT, auth: key })
  assert.equal(both.status, 200)
  assert.equal(h.wire.at(-1).url, '/v1/chat/completions?x=1')
  assert.ok(platform.id)
})

test('non-generation methods and endpoints are forwarded untouched', async (t) => {
  const { h } = await setup(t)
  const cases = [
    ['GET', '/chat/v1/chat/completions', null],
    ['DELETE', '/chat/v1/chat/completions', null],
    ['PUT', '/chat/v1/chat/completions', CHAT],
    ['GET', '/v1/files', null],
    ['POST', '/v1/embeddings', { model: 'real-model', input: 'hi' }],
    ['POST', '/v1/audio/speech', { model: 'real-model', input: 'hi', voice: 'alloy' }],
    ['POST', '/gemini/v1beta/models/real-model:embedContent', { content: { parts: [{ text: 'hi' }] } }]
  ]
  for (const [method, path, body] of cases) {
    const before = h.wire.length
    const result = await h.request(method, path, { body })
    assert.equal(result.status, 200, `${method} ${path}`)
    const wire = h.wire[before]
    assert.equal(wire.method, method, `${method} ${path}: method must be preserved`)
    assert.ok(wire.url.includes(path.replace(/^\/(chat|claude|gemini|responses)/, '')), `${method} ${path}: path must be preserved`)
    if (body) assert.equal(wire.text, JSON.stringify(body), `${method} ${path}: body must be byte-identical`)
  }
})

test('count_tokens and countTokens are answered locally when conversion is required', async (t) => {
  const { h } = await setup(t)
  const before = h.wire.length
  const claude = await h.request('POST', '/claude/v1/messages/count_tokens', { body: CLAUDE })
  assert.equal(claude.status, 200)
  assert.equal(typeof claude.json?.input_tokens, 'number')
  const gemini = await h.request('POST', '/gemini/v1beta/models/real-model:countTokens', { body: GEMINI })
  assert.equal(gemini.status, 200)
  assert.equal(typeof gemini.json?.totalTokens, 'number')
  assert.equal(h.wire.length, before, 'cross-protocol token counting must not call the upstream')
})

test('bodies: native passthrough is byte-exact, conversion rejects what it cannot parse', async (t) => {
  const { h } = await setup(t)
  // Native passthrough keeps the exact bytes, including malformed JSON, BOM and multipart.
  const raw = [
    ['malformed json', Buffer.from('{not json'), 'application/json'],
    ['bom json', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(CHAT))]), 'application/json'],
    ['multipart', Buffer.from('--b\r\nContent-Disposition: form-data; name="purpose"\r\n\r\nassistants\r\n--b--\r\n'), 'multipart/form-data; boundary=b'],
    ['duplicate model key', Buffer.from('{"model":"real-model","model":"other","messages":[]}'), 'application/json']
  ]
  for (const [label, payload, contentType] of raw) {
    const before = h.wire.length
    const result = await h.request('POST', '/chat/v1/chat/completions', { body: payload, headers: { 'content-type': contentType } })
    assert.equal(result.status, 200, `${label}: status`)
    assert.ok(h.wire[before].body.equals(payload), `${label}: upstream body must be byte-identical`)
  }
  // Cross-protocol conversion must reject unparsable or non-object bodies with a clear 400.
  const rejected = [
    ['malformed json', Buffer.from('{not json')],
    ['empty body', Buffer.from('')],
    ['bom json', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(CLAUDE))])],
    ['array body', Buffer.from('[1,2,3]')],
    ['string body', Buffer.from('"hi"')]
  ]
  for (const [label, payload] of rejected) {
    const before = h.wire.length
    const result = await h.request('POST', '/claude/v1/messages', { body: payload, headers: { 'content-type': 'application/json' } })
    assert.equal(result.status, 400, `${label}: status`)
    assert.equal(h.wire.length, before, `${label}: must not reach the upstream`)
  }
  t.diagnostic('A UTF-8 BOM makes a cross-protocol body unparsable ("请求体不是有效 JSON"), while native passthrough accepts it.')
  // Oversized and unicode bodies survive both paths.
  const big = JSON.stringify({ model: 'real-model', max_tokens: 8, messages: [{ role: 'user', content: 'x'.repeat(5 * 1024 * 1024) }] })
  assert.equal((await h.request('POST', '/claude/v1/messages', { body: big })).status, 200, '5 MB cross-protocol body')
  const unicode = { model: 'real-model', max_tokens: 8, messages: [{ role: 'user', content: '中文 😀 مرحبا' }] }
  assert.equal((await h.request('POST', '/claude/v1/messages', { body: unicode })).status, 200, 'unicode cross-protocol body')
})

test('upstream failures are classified, redacted and never take the proxy down', async (t) => {
  const h = await createHarness()
  t.after(() => h.stop())
  const fail = await h.addUpstream('fail', {
    protocol: 'openai-chat',
    responder: (record, res) => {
      const mode = new URL(record.url, 'http://x').searchParams.get('mode')
      if (mode === 'keyleak') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'invalid key sk-upstream-audit rejected', type: 'invalid_request_error' } })) }
      if (mode === 'html') { res.writeHead(500, { 'content-type': 'text/html' }); return res.end('<html>boom sk-upstream-audit</html>') }
      if (mode === 'ratelimit') { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7', 'x-ratelimit-remaining': '0' }); return res.end(JSON.stringify({ error: { message: 'slow down', type: 'rate_limit_error' } })) }
      if (mode === 'sse-error') { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.end('data: {"error":{"message":"mid-stream failure sk-upstream-audit","type":"server_error"}}\n\n') }
      if (mode === 'badjson') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('not json at all') }
      if (mode === 'null') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('null') }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}')
    }
  })
  const healthy = await h.addUpstream('healthy', { protocol: 'openai-chat' })
  const healthyPlatform = h.addPlatform({ name: 'healthy', upstream: healthy, models: ['real-model'] })
  const platforms = {}
  for (const mode of ['keyleak', 'html', 'ratelimit', 'sse-error', 'badjson', 'null']) {
    platforms[mode] = h.addPlatform({ name: `p-${mode}`, upstream: fail, models: ['real-model'], baseUrl: `${fail.baseUrl}?mode=${mode}` })
  }
  const dead = h.addPlatform({ name: 'p-dead', upstream: fail, models: ['real-model'], baseUrl: 'http://127.0.0.1:1/v1' })
  h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: healthyPlatform.id })
  await h.start()

  const expectations = [
    ['keyleak', 401, 'invalid_request_error'],
    ['html', 500, 'api_error'],
    ['ratelimit', 429, 'rate_limit_error'],
    ['sse-error', 500, 'server_error'],
    ['badjson', 502, 'upstream_error'],
    ['null', 502, 'upstream_error']
  ]
  for (const [mode, status, type] of expectations) {
    const result = await h.request('POST', `/${platforms[mode].id}/claude/v1/messages`, { body: CLAUDE })
    assert.equal(result.status, status, `${mode}: status`)
    assert.equal(result.json?.error?.type, type, `${mode}: error type`)
    assert.ok(!result.text.includes('sk-upstream-audit'), `${mode}: upstream key must be redacted in converted errors`)
    if (['keyleak', 'html', 'sse-error'].includes(mode)) assert.ok(result.text.includes('[REDACTED]'), `${mode}: redaction marker expected`)
    if (mode === 'ratelimit') {
      assert.equal(result.headers['retry-after'], '7', 'retry-after must be forwarded')
      assert.equal(result.headers['x-ratelimit-remaining'], '0', 'rate limit headers must be forwarded')
    }
  }

  const refused = await h.request('POST', `/${dead.id}/claude/v1/messages`, { body: CLAUDE })
  assert.equal(refused.status, 502)
  assert.equal(refused.json?.error?.type, 'upstream_error')

  // The proxy keeps serving after every failure mode above.
  const after = await h.request('POST', '/chat/v1/chat/completions', { body: CHAT })
  assert.equal(after.status, 200, 'healthy platform must still work')
  assert.equal(after.json?.choices?.[0]?.message?.content, 'ok')
})

test('FINDING: native passthrough forwards an upstream error body verbatim, including an echoed key', async (t) => {
  const h = await createHarness()
  t.after(() => h.stop())
  const leaky = await h.addUpstream('leaky', {
    protocol: 'openai-chat',
    responder: (_record, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Incorrect API key provided: sk-upstream-audit', type: 'invalid_request_error' } }))
    }
  })
  const platform = h.addPlatform({ name: 'leaky', upstream: leaky, models: ['real-model'] })
  h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: platform.id })
  await h.start()
  const result = await h.request('POST', '/chat/v1/chat/completions', { body: CHAT })
  assert.equal(result.status, 401)
  assert.ok(result.text.includes('sk-upstream-audit'), 'current behaviour: the raw upstream error body is forwarded')
  t.diagnostic('Native passthrough does not redact upstream error bodies; an upstream that echoes its key leaks it to the client (logs stay clean).')
})

test('FINDING: a key in cooldown answers a generic 503 without calling the upstream', async (t) => {
  const h = await createHarness()
  t.after(() => h.stop())
  const failing = await h.addUpstream('failing', {
    protocol: 'openai-chat',
    responder: (_record, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'bad key' } })) }
  })
  const platform = h.addPlatform({ name: 'failing', upstream: failing, models: ['real-model'] })
  h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: platform.id })
  await h.start()
  const first = await h.request('POST', '/chat/v1/chat/completions', { body: CHAT })
  assert.equal(first.status, 401, 'the first failure surfaces the upstream status')
  const before = h.wire.length
  const second = await h.request('POST', '/chat/v1/chat/completions', { body: CHAT })
  assert.equal(second.status, 503)
  assert.equal(h.wire.length, before, 'no upstream attempt while the key cools down')
  assert.match(second.json?.error?.message || '', /没有符合路由规则/)
  t.diagnostic('A cooled-down key produces the same 503 as "no platform configured", so the real upstream 401 is hidden.')
  // The first failure is a 1 s cooldown, so the key recovers on its own.
  await new Promise((resolve) => setTimeout(resolve, 1200))
  const third = await h.request('POST', '/chat/v1/chat/completions', { body: CHAT })
  assert.equal(third.status, 401, 'after the cooldown the upstream is called again')
})

test('key failover rotates to the next key on a 5xx and recovers', async (t) => {
  const h = await createHarness()
  t.after(() => h.stop())
  let attempt = 0
  const flaky = await h.addUpstream('flaky', {
    protocol: 'openai-chat',
    responder: (record, res) => {
      attempt += 1
      if (attempt <= 2) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: `attempt ${attempt} failed` } })) }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model: 'real-model', choices: [{ index: 0, message: { role: 'assistant', content: `ok via ${record.headers.authorization}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
    }
  })
  const platform = h.addPlatform({ name: 'flaky', upstream: flaky, models: ['real-model'], keys: ['sk-a', 'sk-b', 'sk-c'] })
  h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: platform.id })
  await h.start()
  assert.equal((await h.request('POST', '/chat/v1/chat/completions', { body: CHAT })).status, 500)
  assert.equal((await h.request('POST', '/chat/v1/chat/completions', { body: CHAT })).status, 500)
  const ok = await h.request('POST', '/chat/v1/chat/completions', { body: CHAT })
  assert.equal(ok.status, 200)
  assert.match(ok.json.choices[0].message.content, /sk-c/)
})

test('model lists follow the entry namespace, ignore query parameters and require the key', async (t) => {
  const { h, platform } = await setup(t)
  const openai = await h.request('GET', '/v1/models')
  assert.equal(openai.status, 200)
  assert.equal(openai.json.object, 'list')
  assert.deepEqual(openai.json.data.map((item) => item.id), ['real-model'])
  const gemini = await h.request('GET', '/v1beta/models')
  assert.deepEqual(gemini.json.models.map((item) => item.name), ['models/real-model'])
  const claude = await h.request('GET', '/claude/v1/models')
  assert.deepEqual(claude.json.data.map((item) => item.id), ['real-model'])
  const viaHeader = await h.request('GET', '/v1/models', { headers: { 'anthropic-version': '2023-06-01' } })
  assert.equal(viaHeader.json.data[0].type, 'model', 'anthropic-version switches the auto list shape')
  for (const path of ['/chat/models', '/chat/v1/models', '/responses/v1/models', '/gemini/models', '/gemini/v1beta/models', `/${platform.id}/v1/models`, `/${platform.id}/gemini/v1beta/models`]) {
    const result = await h.request('GET', path)
    assert.equal(result.status, 200, `${path}: status`)
    assert.ok(result.text.includes('real-model'), `${path}: must list the model`)
  }
  const paged = await h.request('GET', '/chat/v1/models?limit=1&after=zzz')
  assert.equal(paged.status, 200)
  assert.ok(paged.text.includes('real-model'), 'paging parameters must not empty the local list')
  const unknown = await h.request('GET', '/no-such-platform/v1/models')
  assert.equal(unknown.status, 200)
  assert.deepEqual(unknown.json.data, [], 'an unknown platform pin yields an empty list')
  const anonymous = await h.request('GET', '/v1/models', { auth: null })
  assert.equal(anonymous.status, 401)
  const health = await h.request('GET', '/health', { auth: null })
  assert.equal(health.status, 200)
  assert.equal(health.json.status, 'ok')
})

test('request logs never contain any credential', async (t) => {
  const { h } = await setup(t)
  await h.request('POST', `/chat/v1/chat/completions?key=${h.key}&x=1`, { body: CHAT })
  await h.request('POST', '/chat/v1/chat/completions', { body: CHAT, auth: 'sk-wrong' })
  await h.request('POST', '/gemini/v1beta/models/real-model:generateContent?key=sk-leak-attempt', { body: GEMINI })
  const logs = JSON.stringify(h.db.getData().logs || [])
  for (const secret of [h.key, 'sk-upstream-audit', 'sk-wrong', 'sk-leak-attempt']) {
    assert.ok(!logs.includes(secret), `logs must not contain ${secret}`)
  }
})
