'use strict'

const { test: nodeTest } = require('node:test')
const test = (name, body) => nodeTest(name, { timeout: 15000 }, body)
const assert = require('node:assert/strict')
const path = require('node:path')
const { Readable } = require('node:stream')
const { gzipSync, deflateSync, brotliCompressSync } = require('node:zlib')
const { loadBackend } = require('./load-backend.cjs')
const { ROOT, transport, protocols, frame, errorBody, errorStream, fixture } = require('./error-fixture.cjs')
const load = loadBackend()
const { UsageTracker } = load(path.join(ROOT, 'upstream/usage.ts'))
const { classifyUpstreamError, upstreamErrorDetail, UpstreamResponseError, decodeBoundedErrorBody } = load(path.join(ROOT, 'upstream/errors.ts'))
const { decodeResponse, decodeError } = load(path.join(ROOT, 'protocols/responses.ts'))
const { pipeConvertedStream, aggregateStream, readSSE } = load(path.join(ROOT, 'protocols/stream.ts'))

const cases = [
  { name: 'context code without contextual message', detail: { code: 'context_length_exceeded', message: 'opaque diagnostic' }, status: 400 },
  { name: 'invalid request type', detail: { type: 'invalid_request_error', message: 'field rejected' }, status: 400 },
  { name: 'invalid_request code', detail: { code: 'invalid_request', message: 'field rejected' }, status: 400 },
  { name: 'Google argument status with numeric code', detail: { code: 400, status: 'INVALID_ARGUMENT', message: 'field rejected' }, status: 400 },
  { name: 'Google argument status alone', detail: { status: 'INVALID_ARGUMENT', message: 'field rejected' }, status: 400 },
  { name: 'numeric payload status', detail: { status: 413, message: 'payload rejected' }, status: 413 },
  { name: 'numeric validation code', detail: { code: 422, message: 'validation rejected' }, status: 422 },
  { name: 'authentication', detail: { type: 'authentication_error', message: 'authentication rejected' }, status: 401 },
  { name: 'permission', detail: { status: 'PERMISSION_DENIED', message: 'permission rejected' }, status: 403 },
  { name: 'rate limit', detail: { type: 'rate_limit_error', message: 'retry later' }, status: 429 },
  { name: 'quota limit', detail: { code: 'insufficient_quota', message: 'quota rejected' }, status: 429, quota: true },
  { name: 'upstream service status', detail: { code: 503, message: 'service rejected' }, status: 503 },
  { name: 'upstream internal type', detail: { type: 'api_error', message: 'provider internal failure' }, status: 500 },
  { name: 'upstream server type', detail: { type: 'server_error', message: 'provider server failure' }, status: 500 },
  { name: 'upstream server code', detail: { code: 'server_error', message: 'provider server failure' }, status: 500 },
  { name: 'Google unavailable', detail: { code: 503, status: 'UNAVAILABLE', message: 'provider unavailable' }, status: 503 },
  { name: 'upstream overloaded type', detail: { type: 'overloaded_error', message: 'provider overloaded' }, status: 529 },
  { name: 'unknown error never defaults to 400', detail: { code: 'mystery', message: 'context error / too long / invalid' }, status: 502 },
  { name: 'prototype property is not a status code', detail: { code: '__proto__', message: 'opaque provider failure' }, status: 502 },
  { name: 'precise message-only context excess', detail: { message: 'prompt is too long: 250000 tokens > 200000 maximum' }, status: 400 }
]
function normalized(detail) {
  return { ...detail, ...(detail.code !== undefined ? { code: String(detail.code) } : {}) }
}
function mappedType(item) {
  return item.detail.type || (item.status === 401 ? 'authentication_error' : item.status === 403 ? 'permission_error' : item.status === 429 ? 'rate_limit_error' : item.status < 500 ? 'invalid_request_error' : 'upstream_error')
}
function googleStatus(item) {
  return typeof item.detail.status === 'string' ? item.detail.status
    : item.status < 500 && item.status !== 401 && item.status !== 403 && item.status !== 429 ? 'INVALID_ARGUMENT'
      : ({ 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED', 429: 'RESOURCE_EXHAUSTED', 502: 'UNAVAILABLE', 503: 'UNAVAILABLE', 529: 'UNAVAILABLE' })[item.status] || 'INTERNAL'
}
async function convertedError(result, protocol, stream) {
  if (!stream) return result.json().error
  const frames = []
  for await (const event of readSSE(Readable.from([result.rawPayload]))) {
    const body = JSON.parse(event.data)
    frames.push(body)
  }
  assert.ok(!result.payload.includes('[DONE]'), 'failed stream must not get Chat success terminal')
  assert.ok(!frames.some((body) => body.type === 'message_stop' || body.type === 'response.completed' || body.type === 'response.incomplete'), 'failed stream must not get a successful/incomplete generation terminal')
  assert.ok(!frames.some((body) => body.candidates?.some((candidate) => candidate.finishReason)), 'failed Gemini stream must not receive STOP')
  const error = frames.find((body) => body.error || body.type === 'error')
  assert.ok(error, 'explicit failure terminal must reach downstream')
  return error.error || error
}
function assertMappedError(error, protocol, item) {
  assert.equal(error.message, item.detail.message)
  if (protocol === 'gemini') {
    assert.equal(error.code, item.status)
    assert.equal(error.status, googleStatus(item))
  } else {
    const type = protocol === 'openai-responses' && error.type === 'error' ? error.error_type : error.type
    assert.equal(type, protocol === 'anthropic' && item.status >= 500 && !item.detail.type ? 'api_error' : mappedType(item))
    if (item.detail.code !== undefined) assert.equal(error.code, String(item.detail.code))
    if (item.detail.status !== undefined) assert.equal(error.status, item.detail.status)
  }
}
function assertAccounting(f, item, before, usage = 5) {
  const log = f.logged.at(-1)
  const key = f.data.platforms[0].keys[0]
  assert.equal(log.statusCode, item.status, item.name)
  assert.equal(log.error, item.detail.message, item.name)
  assert.equal(f.errors.length, before + 1, 'record one failure, not success')
  assert.equal(f.errors.at(-1)[3], item.status)
  assert.equal(f.errors.at(-1)[4], 17000, 'retain Retry-After even on HTTP 200 SSE')
  assert.equal(f.errors.at(-1)[5], !!item.quota)
  assert.equal(f.successes.length, 0)
  assert.equal(key.requestCount, 1)
  assert.equal(key.errorStreak, item.status === 401 || item.status === 403 || item.status === 429 || item.status >= 500 ? 1 : 0)
  assert.equal(key.quotaUsed, usage)
  assert.deepEqual([log.promptTokens, log.completionTokens], usage ? [3, 2] : [0, 0])
}

test('classification uses explicit fields; HTTP failures, unknown errors and context fallback stay distinct', () => {
  for (const item of cases) assert.equal(classifyUpstreamError(normalized(item.detail)).status, item.status, item.name)
  for (const status of [401, 403, 429, 503]) assert.equal(classifyUpstreamError({ message: 'context length exceeded', code: 'context_length_exceeded' }, status).status, status, 'real HTTP status remains authoritative')
  for (const message of ['context error', 'context window is 200000 tokens', 'too long', 'invalid request', 'maximum context length is 1000 tokens; requested 1 tokens']) {
    assert.equal(classifyUpstreamError({ message }).status, 502, message)
  }
  assert.equal(classifyUpstreamError({ message: 'This model\'s maximum context length is 8192 tokens. However, you requested 9000 tokens.' }).status, 400)
  assert.equal(classifyUpstreamError({ message: 'The input token count (9000) exceeds the maximum number of tokens allowed (8192).' }).status, 400)
  assert.equal(classifyUpstreamError({ code: 'mystery', type: 'api_error', message: 'context length exceeded' }).status, 500)
  for (const body of [{ message: 'context length exceeded' }, { choices: [{ message: { content: 'context length exceeded' } }] }, { output: [{ text: 'error' }] }]) assert.equal(upstreamErrorDetail(body), null)
})

test('UsageTracker retains structured details for native envelopes, Responses top-level event:error and nested failed terminals', async () => {
  for (const protocol of protocols) for (const item of cases) {
    const tracker = new UsageTracker('text/event-stream')
    const wire = errorStream(protocol, item.detail)
    for (let offset = 0; offset < wire.length; offset += 3) await tracker.observe(wire.subarray(offset, offset + 3))
    await tracker.finishAsync()
    assert.deepEqual(tracker.errorDetail, normalized(item.detail), `${protocol}: ${item.name}`)
    assert.equal(tracker.error, item.detail.message)
    assert.deepEqual(tracker.tokens, { prompt: 3, completion: 2 })
  }
  const tracker = new UsageTracker('text/event-stream')
  tracker.observe(Buffer.from(frame({ code: 'context_length_exceeded', message: 'top-level diagnostic' }, 'error')))
  tracker.finish()
  assert.deepEqual(tracker.errorDetail, { code: 'context_length_exceeded', message: 'top-level diagnostic' })
  const failed = new UsageTracker('application/json')
  failed.observe(Buffer.from(JSON.stringify({ status: 'failed', error: { type: 'invalid_request_error', message: 'failed diagnostic' } })))
  failed.finish()
  assert.deepEqual(failed.errorDetail, { type: 'invalid_request_error', message: 'failed diagnostic' })
  for (const value of [{ type: 'response.failed', response: { status: 'failed' } }, { status: 'cancelled' }, { status: 'failed', error: null }]) {
    assert.equal(classifyUpstreamError(upstreamErrorDetail(value)).status, 502)
  }
})

for (const protocol of protocols) for (const stream of [true, false]) {
  test(`${protocol} native ${stream ? 'SSE' : 'JSON'} classification leaves status/body/headers byte-exact`, async (t) => {
    const f = await fixture(t, { protocols: [protocol] })
    for (const item of cases) {
      const body = stream ? errorStream(protocol, item.detail) : Buffer.from(JSON.stringify(errorBody(protocol, item.detail)))
      const headers = { 'content-type': stream ? 'text/event-stream' : 'application/json', 'content-length': String(body.length), 'retry-after': '17', 'x-request-id': 'native-id', 'set-cookie': ['a=1', 'b=2'] }
      const before = f.errors.length
      const result = await f.send({ body, headers }, protocol, stream)
      assert.equal(result.statusCode, 200)
      assert.deepEqual(result.rawPayload, body)
      for (const name of Object.keys(headers)) assert.deepEqual(result.headers[name], headers[name])
      assertAccounting(f, item, before, stream ? 5 : 0)
    }
  })
}

for (const upstream of protocols) for (const downstream of protocols.filter((value) => value !== upstream)) for (const stream of [true, false]) {
  test(`${upstream} → ${downstream} ${stream ? 'stream' : 'aggregate'} error classification and failed terminal`, async (t) => {
    const f = await fixture(t, { protocols: [upstream] })
    for (const item of cases) {
      const before = f.errors.length
      const result = await f.send({ body: errorStream(upstream, item.detail), headers: { 'content-type': 'text/event-stream', 'retry-after': '17' } }, downstream, stream)
      assert.equal(result.statusCode, stream ? 200 : item.status, item.name)
      assertMappedError(await convertedError(result, downstream, stream), downstream, item)
      assertAccounting(f, item, before)
      assert.equal(f.calls.at(-1).method, 'POST')
    }
  })
}

for (const upstream of protocols) test(`${upstream} ignores requested SSE but JSON error stays structured in every cross-protocol target`, async (t) => {
  const f = await fixture(t, { protocols: [upstream] })
  for (const downstream of protocols.filter((value) => value !== upstream)) for (const item of cases) {
    const before = f.errors.length
    const result = await f.send({ body: Buffer.from(JSON.stringify(errorBody(upstream, item.detail))), headers: { 'content-type': 'application/json', 'retry-after': '17' } }, downstream)
    assert.equal(result.statusCode, item.status)
    assertMappedError(result.json().error, downstream, item)
    assertAccounting(f, item, before, 0)
  }
})

test('Responses response.failed nested diagnostic and event:error without data.type work natively and cross-protocol', async (t) => {
  const f = await fixture(t, { protocols: ['openai-responses'] })
  for (const body of [errorStream('openai-responses', cases[0].detail, 'failed'), Buffer.from(frame(cases[0].detail, 'error'))]) {
    for (const downstream of protocols) for (const stream of [true, false]) {
      const result = await f.send({ body, headers: { 'content-type': 'text/event-stream', 'retry-after': '17' } }, downstream, stream)
      assert.equal(f.logged.at(-1).statusCode, 400)
      assert.equal(f.logged.at(-1).error, cases[0].detail.message)
      assert.equal(f.data.platforms[0].keys[0].errorStreak, 0)
      assert.equal(result.statusCode, downstream === 'openai-responses' || stream ? 200 : 400)
      if (downstream === 'openai-responses') assert.deepEqual(result.rawPayload, body)
      else assertMappedError(await convertedError(result, downstream, stream), downstream, cases[0])
    }
  }
})

test('Responses failed nested response wins over a mislabeled completed event without manufacturing success', async (t) => {
  const f = await fixture(t, { protocols: ['openai-responses'] })
  for (const detail of [cases[0].detail, { code: 'server_error', message: 'nested provider failure' }]) {
    const status = detail.code === 'server_error' ? 500 : 400
    const body = Buffer.from(frame({ type: 'response.completed', response: { status: 'failed', error: detail, output: [] } }, 'response.completed'))
    for (const downstream of protocols) for (const stream of [true, false]) {
      const result = await f.send({ body, headers: { 'content-type': 'text/event-stream' } }, downstream, stream)
      assert.equal(f.logged.at(-1).statusCode, status)
      assert.equal(result.statusCode, downstream === 'openai-responses' || stream ? 200 : status)
      if (downstream === 'openai-responses') assert.deepEqual(result.rawPayload, body)
      else assert.equal((await convertedError(result, downstream, stream)).message, detail.message)
      assert.equal(f.successes.length, 0)
    }
  }
})

for (const policy of ['cooldown', 'disable', 'ignore']) test(`${policy}: request failures do not create key faults or erase an in-flight cooldown`, async (t) => {
  const f = await fixture(t, { policy })
  for (const item of cases.filter((value) => value.status < 500 && ![401, 403, 429].includes(value.status))) {
    await f.send({ body: errorStream('openai-chat', item.detail) })
    const platform = f.data.platforms[0], key = platform.keys[0]
    assert.equal(key.status, 'active')
    assert.equal(key.errorStreak, 0)
    assert.equal(key.requestCount, 1)
    assert.equal(f.manager.keyRetryAt(platform, key), undefined)
  }
  f.data.settings.keyErrorPolicy = 'cooldown'
  let deadline
  const result = await f.send({ body: errorStream('openai-chat', cases[0].detail), onOpen() {
    f.manager.markKeyError('platform-0', 'key-0', 'concurrent rate limit', 429, 120000, false, 'fixture-secret-0')
    deadline = f.manager.keyRetryAt(f.data.platforms[0], f.data.platforms[0].keys[0])
  } })
  assert.equal(result.statusCode, 200)
  const platform = f.data.platforms[0], key = platform.keys[0]
  assert.equal(f.manager.keyRetryAt(platform, key), deadline)
  assert.equal(f.manager.selectKey(platform), null)
  assert.equal(key.status, 'error')
  assert.equal(key.errorStreak, 1)
  assert.equal(key.requestCount, 2)
  assert.equal(f.successes.length, 0)
})

for (const policy of ['cooldown', 'disable', 'ignore']) test(`${policy}: authentication, permission, quota, server and network retain key policy`, async (t) => {
  const f = await fixture(t, { policy })
  for (const item of cases.filter((value) => [401, 403, 429].includes(value.status) || value.status >= 500)) {
    const result = await f.send({ body: errorStream('openai-chat', item.detail), headers: { 'content-type': 'text/event-stream', 'retry-after': '17' } })
    assert.equal(result.statusCode, 200)
    const platform = f.data.platforms[0], key = platform.keys[0]
    assert.equal(key.errorStreak, 1)
    assert.equal(key.status, policy === 'cooldown' ? 'error' : policy === 'disable' ? 'disabled' : 'active')
    if (policy === 'cooldown') assert.ok(f.manager.keyRetryAt(platform, key) > Date.now() + 15000)
    else assert.equal(f.manager.keyRetryAt(platform, key), undefined)
  }
  const result = await f.send({ transportError: Object.assign(new Error('synthetic connection reset'), { code: 'ECONNRESET' }) })
  assert.equal(result.statusCode, 502)
  assert.equal(f.data.platforms[0].keys[0].errorStreak, 1)
  assert.equal(f.data.platforms[0].keys[0].status, policy === 'cooldown' ? 'error' : policy === 'disable' ? 'disabled' : 'active')
})

for (const [encoding, compress] of [['gzip', gzipSync], ['deflate', deflateSync], ['br', brotliCompressSync], ['identity', (value) => value]]) for (const protocol of protocols) {
  test(`${protocol} native ${encoding} HTTP400 and HTTP200 SSE errors preserve bytes and bounded redacted diagnostics`, async (t) => {
    const f = await fixture(t, { protocols: [protocol] })
    const detail = { code: 'context_length_exceeded', type: 'invalid_request_error', message: 'prompt rejected masked-fixture fixture-secret-0 header-secret-fixture' }
    for (const status of [200, 400]) {
      const raw = status === 200 ? errorStream(protocol, detail) : Buffer.from(JSON.stringify(errorBody(protocol, detail)))
      const wire = compress(raw)
      const result = await f.send({ status, body: Array.from(wire, (byte) => Buffer.from([byte])), headers: { 'content-type': status === 200 ? 'text/event-stream' : 'application/json', 'content-encoding': encoding, 'content-length': String(wire.length), 'x-error-id': 'exact', 'retry-after': '17' } })
      assert.equal(result.statusCode, status)
      assert.deepEqual(result.rawPayload, wire)
      assert.equal(result.headers['content-encoding'], encoding)
      assert.equal(result.headers['content-length'], String(wire.length))
      assert.equal(result.headers['x-error-id'], 'exact')
      const log = f.logged.at(-1)
      assert.equal(log.statusCode, 400)
      assert.match(log.error, /prompt rejected/)
      for (const secret of ['masked-fixture', 'fixture-secret-0', 'header-secret-fixture']) {
        assert.ok(!log.error.includes(secret))
        assert.ok(!f.data.platforms[0].keys[0].lastError.includes(secret))
      }
      assert.equal(f.data.platforms[0].keys[0].errorStreak, 0)
    }
  })
}

test('error capture rejects decompression bombs, corrupt/unknown encodings and oversized native bodies without altering response', async (t) => {
  const f = await fixture(t)
  const bomb = gzipSync(Buffer.from(JSON.stringify({ error: { message: 'large diagnostic', code: 'context_length_exceeded' }, padding: 'x'.repeat(1024 * 1024) })))
  for (const [body, encoding] of [[bomb, 'gzip'], [Buffer.from('bad gzip'), 'gzip'], [Buffer.from('{"error":{"message":"unsupported"}}'), 'zstd'], [Buffer.alloc(128 * 1024 + 1, 97), 'identity']]) {
    assert.equal(decodeBoundedErrorBody(body, encoding), null)
    const result = await f.send({ status: 400, body, headers: { 'content-type': 'application/json', 'content-encoding': encoding } })
    assert.equal(result.statusCode, 400)
    assert.deepEqual(result.rawPayload, body)
    assert.ok(f.logged.at(-1).error.length <= 4096)
    assert.equal(f.data.platforms[0].keys[0].errorStreak, 0)
  }
})

test('structured JSON and aggregation propagate provider failure, not ProtocolConversionError or successful output', async () => {
  for (const protocol of protocols) for (const item of cases) {
    assert.throws(() => decodeResponse(protocol, errorBody(protocol, item.detail), 'm'), (error) => error instanceof UpstreamResponseError && assert.deepEqual(error.detail, normalized(item.detail)) === undefined)
    assert.deepEqual(decodeError(protocol, 400, Buffer.from(JSON.stringify(errorBody(protocol, item.detail))), 'application/json'), normalized(item.detail))
    await assert.rejects(aggregateStream(protocol, Readable.from([errorStream(protocol, item.detail)])), (error) => error instanceof UpstreamResponseError && error.detail.message === item.detail.message)
    const frames = []
    const result = await pipeConvertedStream({ source: Readable.from([errorStream(protocol, item.detail)]), upstreamProtocol: protocol, downstreamProtocol: 'openai-responses', model: 'm', write: async (frame) => frames.push(frame) })
    assert.deepEqual(result.errorDetail, normalized(item.detail))
    assert.equal(result.error, item.detail.message)
    assert.ok(!frames.join('').includes('response.completed'))
  }
})

test('real HTTP401/403/429 remain retryable but HTTP400/413/422 and unsafe 5xx never replay', async (t) => {
  const f = await fixture(t, { protocols: ['openai-chat', 'openai-chat'], policy: 'cooldown' })
  for (const status of [400, 401, 403, 413, 422, 429, 503]) {
    const before = f.calls.length
    const second = Buffer.from('{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2}}')
    const result = await f.send({ attempts: [
      { status, headers: { 'content-type': 'application/json', 'retry-after': '17' }, body: Buffer.from(JSON.stringify({ error: { ...cases[0].detail, code: status === 429 ? 'insufficient_quota' : cases[0].detail.code } })) },
      { status: 200, headers: { 'content-type': 'application/json' }, body: second }
    ] })
    const retry = [401, 403, 429].includes(status)
    assert.equal(f.calls.length - before, retry ? 2 : 1)
    assert.equal(result.statusCode, retry ? 200 : status)
    assert.equal(f.data.platforms[0].keys[0].errorStreak, [401, 403, 429, 503].includes(status) ? 1 : 0)
    if (status === 429) assert.equal(f.errors.at(-1)[5], true)
  }
})
