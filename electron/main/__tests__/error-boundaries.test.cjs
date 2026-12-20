'use strict'

const { test: nodeTest } = require('node:test')
const test = (name, body) => nodeTest(name, { timeout: 15000 }, body)
const assert = require('node:assert/strict')
const { gzipSync } = require('node:zlib')
const { fixture, frame, prefix } = require('./error-fixture.cjs')

const context = { code: 'context_length_exceeded', message: 'request rejected' }
const success = Buffer.from(frame({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } }) + 'data: [DONE]\n\n')
const secret = ('sensitive-prefix-' + 'Ab9/'.repeat(21)).slice(0, 100) // Prefix assertions, not just full-key assertions.
function installSecret(f, value = secret) { f.data.platforms[0].keys[0].key = value }
function assertNoPrefix(text, value = secret, length = 24) {
  assert.ok(!text.includes(value.slice(0, length)), `credential prefix of ${length} characters must not survive`)
  assert.ok(!text.includes(encodeURIComponent(value).slice(0, length)), 'encoded credential prefix must not survive')
}
function assertNative(result, body, headers, status = 200) {
  assert.equal(result.statusCode, status)
  assert.deepEqual(result.rawPayload, body)
  for (const [name, value] of Object.entries(headers)) assert.deepEqual(result.headers[name], value)
}

for (const status of ['cancelled', 'failed']) test(`successful GET batch ${status} is a resource result, not failed generation`, async (t) => {
  const f = await fixture(t, { policy: 'cooldown' })
  const body = Buffer.from(JSON.stringify({ id: 'batch_123', object: 'batch', status, error: null }))
  const headers = { 'content-type': 'application/json', 'content-length': String(body.length), 'x-request-id': 'batch-id' }
  const result = await f.send({ body, headers }, 'openai-chat', false, { method: 'GET', url: '/v1/batches/batch_123', payload: undefined })
  assertNative(result, body, headers)
  assert.equal(f.logged.at(-1).statusCode, 200)
  assert.equal(f.logged.at(-1).error, null)
  assert.equal(f.errors.length, 0)
  assert.equal(f.successes.length, 1)
  const platform = f.data.platforms[0], key = platform.keys[0]
  assert.equal(key.errorStreak, 0)
  assert.equal(key.status, 'active')
  assert.equal(f.manager.keyRetryAt(platform, key), undefined)
})

test('failed generation with error:null remains a failure after restricting resource terminal detection', async (t) => {
  const f = await fixture(t, { protocols: ['openai-responses'], policy: 'cooldown' })
  const body = Buffer.from('{"status":"failed","error":null,"usage":{"input_tokens":3,"output_tokens":2}}')
  const result = await f.send({ body, headers: { 'content-type': 'application/json' } })
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.rawPayload, body)
  assert.equal(f.logged.at(-1).statusCode, 502)
  assert.equal(f.successes.length, 0)
  assert.equal(f.data.platforms[0].keys[0].quotaUsed, 5)
  assert.equal(f.data.platforms[0].keys[0].errorStreak, 1)
})

for (const upstream of ['openai-chat', 'gemini']) for (const stream of [false, true]) test(`${upstream} event:error top-level context diagnostic reaches Anthropic ${stream ? 'stream' : 'aggregate'}`, async (t) => {
  const f = await fixture(t, { protocols: [upstream], policy: 'cooldown' })
  const body = Buffer.from(prefix(upstream) + frame(context, 'error'))
  const headers = { 'content-type': 'text/event-stream', 'retry-after': '17', 'x-request-id': 'top-error' }
  const native = await f.send({ body, headers }, upstream, stream)
  assertNative(native, body, headers)
  assert.equal(f.logged.at(-1).statusCode, 400)
  const result = await f.send({ body, headers }, 'anthropic', stream)
  assert.equal(result.statusCode, stream ? 200 : 400)
  if (stream) { assert.match(result.payload, /context_length_exceeded/); assert.ok(!result.payload.includes('message_stop')) }
  else assert.deepEqual(result.json().error, { type: 'invalid_request_error', code: context.code, message: context.message })
  assert.equal(f.logged.at(-1).statusCode, 400)
  assert.equal(f.logged.at(-1).error, context.message)
  assert.deepEqual([f.logged.at(-1).promptTokens, f.logged.at(-1).completionTokens], [3, 2])
  assert.equal(f.successes.length, 0)
  const platform = f.data.platforms[0], key = platform.keys[0]
  assert.equal(key.quotaUsed, 5)
  assert.equal(key.requestCount, 1)
  assert.equal(key.errorStreak, 0)
  assert.equal(f.manager.keyRetryAt(platform, key), undefined)
})

for (const stream of [false, true]) test(`Responses JSON failed generation retains usage before Anthropic ${stream ? 'stream request' : 'aggregate request'} conversion throws`, async (t) => {
  const f = await fixture(t, { protocols: ['openai-responses'], policy: 'cooldown' })
  const body = Buffer.from(JSON.stringify({ status: 'failed', error: context, usage: { input_tokens: 3, output_tokens: 2 } }))
  const result = await f.send({ body, headers: { 'content-type': 'application/json', 'retry-after': '17' } }, 'anthropic', stream)
  assert.equal(result.statusCode, 400)
  assert.equal(result.json().error.code, context.code)
  assert.deepEqual([f.logged.at(-1).promptTokens, f.logged.at(-1).completionTokens], [3, 2])
  assert.equal(f.logged.at(-1).statusCode, 400)
  assert.equal(f.partial.at(-1)[2], 5)
  assert.equal(f.successes.length, 0)
  const platform = f.data.platforms[0], key = platform.keys[0]
  assert.equal(key.quotaUsed, 5)
  assert.equal(key.requestCount, 1)
  assert.equal(key.errorStreak, 0)
  assert.equal(f.manager.keyRetryAt(platform, key), undefined)
})

for (const malformed of ['\ud800', '\udc00', 'before\ud800after']) test(`unused disabled malformed UTF-16 credential ${JSON.stringify(malformed)} cannot break success logging or local400`, async (t) => {
  const f = await fixture(t)
  f.data.platforms[0].keys.push({ ...f.data.platforms[0].keys[0], id: 'unused', key: malformed, status: 'disabled' })
  const headers = { 'content-type': 'text/event-stream', 'content-length': String(success.length) }
  const result = await f.send({ body: success, headers }, 'openai-chat', true, {}, false)
  assertNative(result, success, headers)
  assert.equal(f.logged.at(-1).statusCode, 200)
  assert.equal(f.logged.at(-1).error, null)
  const local = await f.send({ body: success }, 'openai-chat', false, { url: '/chat/unknown' }, false)
  assert.equal(local.statusCode, 400)
  assert.equal(f.logged.at(-1).statusCode, 400)
  assert.equal(f.errors.length, 0)
  assert.equal(f.calls.length, 1)
})

for (const mode of ['SSE', 'HTTP400 JSON', 'HTTP400 gzip', 'converted JSON']) for (const encoded of [false, true]) test(`${mode} redacts a ${encoded ? 'URI-encoded' : 'raw'} credential crossing the 4096-character summary boundary before clipping`, async (t) => {
  const f = await fixture(t)
  installSecret(f)
  const message = 'x'.repeat(4020) + (encoded ? encodeURIComponent(secret) : secret)
  const status = mode.startsWith('HTTP400') ? 400 : 200
  const raw = Buffer.from(mode === 'SSE' ? frame({ error: { ...context, message } }) : JSON.stringify({ error: { ...context, message } }))
  const body = mode === 'HTTP400 gzip' ? gzipSync(raw) : raw
  const headers = { 'content-type': mode === 'SSE' ? 'text/event-stream' : 'application/json', 'content-length': String(body.length), ...(mode === 'HTTP400 gzip' ? { 'content-encoding': 'gzip' } : {}) }
  const result = await f.send({ status, body, headers }, mode === 'converted JSON' ? 'anthropic' : 'openai-chat', false, {}, false)
  if (mode !== 'converted JSON') assertNative(result, body, headers, status)
  else assert.equal(result.statusCode, 400)
  for (const text of [f.logged.at(-1).error, f.data.platforms[0].keys[0].lastError]) {
    assert.ok(text.length <= 4096)
    assertNoPrefix(text)
    assert.match(text, /\[REDACTED\]/)
  }
})

for (const encoded of [false, true]) test(`message capture cap redacts a clipped ${encoded ? 'encoded' : 'raw'} credential prefix rather than caching the full diagnostic`, async (t) => {
  const f = await fixture(t)
  installSecret(f)
  const paddingSecret = 'P'.repeat(2048)
  f.data.platforms[0].keys.push({ ...f.data.platforms[0].keys[0], id: 'padding', key: paddingSecret, status: 'disabled' })
  const reflected = encoded ? encodeURIComponent(secret) : secret
  // Redacting the long padding brings the captured tail into the stored 4096
  // characters, so this really detects a prefix clipped at the input cap too.
  const offset = 128 * 1024 - 40
  const padding = paddingSecret.repeat(Math.floor(offset / paddingSecret.length)) + 'x'.repeat(offset % paddingSecret.length)
  const body = Buffer.from(frame({ error: { ...context, message: padding + reflected } }))
  const result = await f.send({ body }, 'openai-chat', true, {}, false)
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.rawPayload, body)
  for (const text of [f.logged.at(-1).error, f.data.platforms[0].keys[0].lastError]) {
    assert.ok(text.length <= 4096)
    assert.match(text, /x{64}/, 'the observed tail must reach the summary after padding redaction')
    assertNoPrefix(text)
    assert.ok(text.endsWith('[REDACTED]'), 'even an incomplete credential tail must be redacted')
  }
})

test('plaintext HTTP400 capture ending inside an inactive credential masks even the captured prefix', async (t) => {
  const f = await fixture(t)
  const paddingSecret = 'P'.repeat(2048)
  f.data.platforms[0].keys.push({ ...f.data.platforms[0].keys[0], id: 'unused', key: secret, status: 'disabled' },
    { ...f.data.platforms[0].keys[0], id: 'padding', key: paddingSecret, status: 'disabled' })
  const offset = 128 * 1024 - 40
  const padding = paddingSecret.repeat(Math.floor(offset / paddingSecret.length)) + 'x'.repeat(offset % paddingSecret.length)
  for (const text of ['bad request ' + secret.slice(0, 66), padding + secret.slice(0, 40)]) {
    const body = Buffer.from(text)
    const headers = { 'content-type': 'text/plain', 'content-length': String(body.length) }
    const result = await f.send({ status: 400, body, headers }, 'openai-chat', false, {}, false)
    assertNative(result, body, headers, 400)
    for (const summary of [f.logged.at(-1).error, f.data.platforms[0].keys[0].lastError]) {
      assertNoPrefix(summary)
      assert.ok(summary.endsWith('[REDACTED]'))
    }
  }
})

test('credential removed during response remains protected by the selected snapshot', async (t) => {
  const f = await fixture(t)
  installSecret(f)
  const body = Buffer.from(frame({ error: { ...context, message: 'x'.repeat(4020) + secret } }))
  const result = await f.send({ body, onOpen() { f.data.platforms[0].keys = [] } }, 'openai-chat', true, {}, false)
  assert.equal(result.statusCode, 200)
  assertNoPrefix(f.logged.at(-1).error)
  assert.equal(f.successes.length, 0)
})

for (const kind of ['UTF-8 split', 'JSON escaped']) test(`partial HTTP400 ${kind} credential capture is fail-closed`, async (t) => {
  const f = await fixture(t)
  const value = kind === 'UTF-8 split' ? 'capture-utf8-prefix-' + 'a'.repeat(32) + '漢字-tail' : 'capture-json-prefix-"\\' + 'tail'.repeat(20)
  f.data.platforms[0].keys.push({ ...f.data.platforms[0].keys[0], id: 'unused', key: value, status: 'disabled' })
  const body = kind === 'UTF-8 split'
    ? Buffer.concat([Buffer.from('bad request ' + value.split('漢')[0]), Buffer.from('漢').subarray(0, 1)])
    : Buffer.from('{"error":{"message":"' + JSON.stringify(value).slice(1, -1).slice(0, 66))
  const headers = { 'content-type': 'application/json', 'content-length': String(body.length) }
  const result = await f.send({ status: 400, body, headers }, 'openai-chat', false, {}, false)
  assertNative(result, body, headers, 400)
  for (const summary of [f.logged.at(-1).error, f.data.platforms[0].keys[0].lastError]) {
    assertNoPrefix(summary, value)
    assert.ok(!summary.includes(JSON.stringify(value).slice(1, -1).slice(0, 24)))
    assert.ok(summary.endsWith('[REDACTED]'))
  }
})

test('removed selected credential is redacted before a long transport error is truncated', async (t) => {
  const f = await fixture(t)
  installSecret(f)
  const result = await f.send({ transportError: Object.assign(new Error('x'.repeat(4020) + secret), { code: 'ECONNRESET' }),
    onOpen() { f.data.platforms[0].keys = [] } }, 'openai-chat', true, {}, false)
  assert.equal(result.statusCode, 502)
  assertNoPrefix(result.json().error.message)
  assertNoPrefix(f.logged.at(-1).error)
  assert.equal(f.successes.length, 0)
})

test('log construction failures are isolated from both upstream success and local400', async (t) => {
  t.mock.method(console, 'error', () => {})
  const f = await fixture(t)
  const request = { headers: { authorization: 'Bearer masked-fixture', 'content-type': 'application/json' }, payload: '{"model":"m","stream":true}' }
  // Metadata fails only inside log construction, after the provider response is finished.
  const brokenHeaders = () => { throw new Error('synthetic log metadata failure') }
  const headers = { 'content-type': 'text/event-stream', 'content-length': String(success.length) }
  const upstream = await f.send({ body: success, headers, onOpen() {
    Object.defineProperty(f.data.platforms[0], 'customHeaders', { get: brokenHeaders })
  } }, 'openai-chat', true, {}, false, 0)
  assertNative(upstream, success, headers)
  assert.equal(f.data.platforms[0].keys[0].quotaUsed, 5)
  const local = await f.app.inject({ method: 'POST', url: '/chat/unknown', ...request })
  assert.equal(local.statusCode, 400)
  assert.equal(f.errors.length, 0)
  assert.equal(f.logged.length, 0)
})
