'use strict'
// Live URL + protocol audit: real Fastify proxy, loopback mock upstreams that record the exact wire.
// Every downstream URL shape is pushed through all four upstream protocols and several baseUrl shapes,
// and the upstream path / query / auth / body-model plus the downstream reply are checked.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHarness, collectText } = require('./harness.cjs')

const PROTOCOLS = ['anthropic', 'openai-chat', 'openai-responses', 'gemini']
const MODEL = 'real-model'
const ALIAS = 'public-alias'
const TEXT = 'ok'

/** Canonical upstream endpoint, written from the protocol specs rather than the implementation. */
function canonicalUpstream(protocol, model, stream) {
  if (protocol === 'anthropic') return { path: '/v1/messages', stream: false }
  if (protocol === 'openai-chat') return { path: '/v1/chat/completions', stream: false }
  if (protocol === 'openai-responses') return { path: '/v1/responses', stream: false }
  return { path: `/v1beta/models/${encodeURIComponent(model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`, stream }
}

/** Hand-written expectation for base prefix + canonical target (no version doubling, prefix preserved). */
const BASE_EXPECT = {
  '': { anthropic: '/v1/messages', 'openai-chat': '/v1/chat/completions', 'openai-responses': '/v1/responses', gemini: '/v1beta/models/{m}:{action}' },
  '/v1': { anthropic: '/v1/messages', 'openai-chat': '/v1/chat/completions', 'openai-responses': '/v1/responses', gemini: '/v1beta/models/{m}:{action}' },
  '/v1beta': { anthropic: '/v1/messages', 'openai-chat': '/v1/chat/completions', 'openai-responses': '/v1/responses', gemini: '/v1beta/models/{m}:{action}' },
  '/openai/v1': { anthropic: '/openai/v1/messages', 'openai-chat': '/openai/v1/chat/completions', 'openai-responses': '/openai/v1/responses', gemini: '/openai/v1beta/models/{m}:{action}' },
  '/api/v3': { anthropic: '/api/v3/messages', 'openai-chat': '/api/v3/chat/completions', 'openai-responses': '/api/v3/responses', gemini: '/api/v3/v1beta/models/{m}:{action}' }
}

/** Documented base-prefix rule, written independently: keep the prefix, never double a version segment. */
function joinUpstream(basePath, target) {
  const base = basePath.replace(/\/+$/, '')
  const match = /^(\/(?:upload\/)?)(v1beta|v1)(?=\/|$)/.exec(target)
  if (!match) return base + target
  const isUpload = match[1] === '/upload/'
  const targetRoot = match[2]
  const baseRoot = /(?:^|\/)(v1beta|v1)$/.exec(base)?.[1] || null
  const parent = baseRoot ? base.slice(0, base.length - baseRoot.length).replace(/\/+$/, '') : base
  const customOpenAIVersion = targetRoot === 'v1' && (/(?:^|\/)v[2-9]\d*$/.test(base) || /(?:^|\/)(?:v1|v1beta)\/openai$/i.test(base))
  if (!isUpload && ((baseRoot && baseRoot === targetRoot) || customOpenAIVersion)) return base + target.slice(match[0].length)
  return parent + target
}

function expectedUpstreamPath(basePath, upProtocol, model, stream) {
  const template = BASE_EXPECT[basePath][upProtocol]
  if (upProtocol === 'gemini') return template.replace('{m}', encodeURIComponent(model)).replace('{action}', stream ? 'streamGenerateContent?alt=sse' : 'generateContent')
  return template
}

function downstreamBody(protocol, { stream = false, model = MODEL, shape = 'canonical' } = {}) {
  if (protocol === 'anthropic') return { model, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }], ...(stream ? { stream: true } : {}) }
  if (protocol === 'openai-chat') return { model, messages: [{ role: 'user', content: 'hi' }], ...(stream ? { stream: true } : {}) }
  if (protocol === 'openai-responses') return { model, input: 'hi', ...(stream ? { stream: true } : {}) }
  return { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], ...(shape === 'bare' ? { model } : {}) }
}

/** Downstream URL shapes per protocol. `pid` is the target platform id, `key` the local masked key. */
function shapes(protocol, pid, key) {
  const m = encodeURIComponent(MODEL)
  const a = encodeURIComponent(ALIAS)
  if (protocol === 'openai-chat') {
    return [
      { name: 'canonical', path: '/chat/v1/chat/completions' },
      { name: 'unversioned', path: '/chat/chat/completions' },
      { name: 'doubled-version', path: '/chat/v1/v1/chat/completions' },
      { name: 'bare', path: '/chat' },
      { name: 'bare-version', path: '/chat/v1' },
      { name: 'legacy', path: '/v1/chat/completions' },
      { name: 'pinned', path: `/${pid}/chat/v1/chat/completions` },
      { name: 'pinned-legacy', path: `/${pid}/v1/chat/completions` },
      { name: 'query', path: '/chat/v1/chat/completions?foo=bar&baz=1', expectQuery: 'foo=bar&baz=1' },
      { name: 'legacy-completions-with-messages', path: '/chat/v1/completions' },
      { name: 'alias', path: '/chat/v1/chat/completions', model: ALIAS },
      { name: 'stream', path: '/chat/v1/chat/completions', stream: true }
    ]
  }
  if (protocol === 'openai-responses') {
    return [
      { name: 'canonical', path: '/responses/v1/responses' },
      { name: 'unversioned', path: '/responses/responses' },
      { name: 'doubled-version', path: '/responses/v1/v1/responses' },
      { name: 'bare', path: '/responses' },
      { name: 'bare-version', path: '/responses/v1' },
      { name: 'legacy', path: '/v1/responses' },
      { name: 'pinned', path: `/${pid}/responses/v1/responses` },
      { name: 'pinned-legacy', path: `/${pid}/v1/responses` },
      { name: 'query', path: '/responses/v1/responses?foo=bar', expectQuery: 'foo=bar' },
      { name: 'cc-switch-chat-endpoint', path: '/responses/v1/chat/completions' },
      { name: 'alias', path: '/responses/v1/responses', model: ALIAS },
      { name: 'stream', path: '/responses/v1/responses', stream: true }
    ]
  }
  if (protocol === 'anthropic') {
    return [
      { name: 'canonical', path: '/claude/v1/messages' },
      { name: 'unversioned', path: '/claude/messages' },
      { name: 'doubled-version', path: '/claude/v1/v1/messages' },
      { name: 'bare', path: '/claude' },
      { name: 'bare-version', path: '/claude/v1' },
      { name: 'legacy', path: '/v1/messages' },
      { name: 'pinned', path: `/${pid}/claude/v1/messages` },
      { name: 'pinned-legacy', path: `/${pid}/v1/messages` },
      { name: 'query', path: '/claude/v1/messages?foo=bar', expectQuery: 'foo=bar' },
      { name: 'alias', path: '/claude/v1/messages', model: ALIAS },
      { name: 'stream', path: '/claude/v1/messages', stream: true }
    ]
  }
  return [
    { name: 'canonical', path: `/gemini/v1beta/models/${m}:generateContent` },
    { name: 'v1-version', path: `/gemini/v1/models/${m}:generateContent`, nativePath: `/v1/models/${m}:generateContent` },
    { name: 'no-version', path: `/gemini/models/${m}:generateContent`, nativePath: `/v1beta/models/${m}:generateContent` },
    { name: 'doubled-version', path: `/gemini/v1beta/v1beta/models/${m}:generateContent` },
    { name: 'legacy', path: `/v1beta/models/${m}:generateContent` },
    { name: 'pinned', path: `/${pid}/gemini/v1beta/models/${m}:generateContent` },
    { name: 'pinned-legacy', path: `/${pid}/v1beta/models/${m}:generateContent` },
    { name: 'query-key', path: `/gemini/v1beta/models/${m}:generateContent?key=${key}`, auth: null },
    { name: 'doubled-models-prefix', path: `/gemini/v1beta/models/models/${m}:generateContent`, nativePath: `/v1beta/models/models/${m}:generateContent` },
    { name: 'alias', path: `/gemini/v1beta/models/${a}:generateContent` },
    { name: 'stream', path: `/gemini/v1beta/models/${m}:streamGenerateContent?alt=sse`, stream: true },
    { name: 'bare', path: '/gemini', shape: 'bare' }
  ]
}

function assertWellFormed(downProtocol, result, { stream }) {
  assert.equal(result.status, 200, `status for ${downProtocol}`)
  if (!stream) {
    assert.match(result.contentType, /application\/json/i, `json content-type for ${downProtocol}`)
    const body = result.json
    assert.ok(body && typeof body === 'object', `json body for ${downProtocol}`)
    if (downProtocol === 'anthropic') {
      assert.equal(body.type, 'message'); assert.equal(body.role, 'assistant')
      assert.ok(Array.isArray(body.content) && body.content.length, 'anthropic content blocks')
      assert.ok(typeof body.stop_reason === 'string', 'anthropic stop_reason')
      assert.ok(body.usage && typeof body.usage.input_tokens === 'number' && typeof body.usage.output_tokens === 'number', 'anthropic usage')
    } else if (downProtocol === 'openai-chat') {
      assert.equal(body.object, 'chat.completion')
      assert.ok(body.choices?.[0]?.message, 'chat message')
      assert.ok(typeof body.choices[0].finish_reason === 'string', 'chat finish_reason')
      assert.ok(body.usage && typeof body.usage.prompt_tokens === 'number' && typeof body.usage.completion_tokens === 'number', 'chat usage')
    } else if (downProtocol === 'openai-responses') {
      assert.equal(body.object, 'response'); assert.equal(body.status, 'completed')
      assert.ok(Array.isArray(body.output) && body.output.length, 'responses output')
      assert.ok(body.usage && typeof body.usage.input_tokens === 'number' && typeof body.usage.output_tokens === 'number', 'responses usage')
    } else {
      assert.ok(Array.isArray(body.candidates) && body.candidates.length, 'gemini candidates')
      assert.ok(body.candidates[0].content?.parts?.length, 'gemini parts')
      assert.ok(body.usageMetadata && typeof body.usageMetadata.promptTokenCount === 'number', 'gemini usage')
    }
    return
  }
  assert.match(result.contentType, /text\/event-stream/i, `sse content-type for ${downProtocol}`)
  const frames = result.sse || []
  assert.ok(frames.length, `sse frames for ${downProtocol}`)
  if (downProtocol === 'anthropic') {
    assert.ok(frames.some((frame) => frame.body?.type === 'message_start'), 'anthropic message_start')
    assert.ok(frames.some((frame) => frame.body?.type === 'message_stop'), 'anthropic message_stop')
    assert.ok(frames.some((frame) => frame.body?.type === 'content_block_delta'), 'anthropic deltas')
  } else if (downProtocol === 'openai-chat') {
    assert.ok(frames.some((frame) => frame.data === '[DONE]'), 'chat [DONE]')
    assert.ok(frames.some((frame) => frame.body?.choices?.[0]?.delta?.content !== undefined), 'chat deltas')
    assert.ok(frames.some((frame) => frame.body?.choices?.[0]?.finish_reason), 'chat finish_reason frame')
  } else if (downProtocol === 'openai-responses') {
    assert.ok(frames.some((frame) => frame.body?.type === 'response.created'), 'responses created')
    assert.ok(frames.some((frame) => frame.body?.type === 'response.completed'), 'responses completed')
    assert.ok(frames.some((frame) => frame.body?.type === 'response.output_text.delta'), 'responses deltas')
  } else {
    assert.ok(frames.some((frame) => frame.body?.candidates?.[0]?.content?.parts?.length), 'gemini parts')
    assert.ok(frames.some((frame) => frame.body?.candidates?.[0]?.finishReason || frame.body?.usageMetadata), 'gemini terminal frame')
  }
}

for (const basePath of Object.keys(BASE_EXPECT)) {
  for (const upProtocol of PROTOCOLS) {
    test(`live URL matrix: upstream ${upProtocol} with baseUrl path "${basePath || '/'}"`, async (t) => {
      const h = await createHarness()
      t.after(() => h.stop())
      const upstream = await h.addUpstream('up', { protocol: upProtocol, basePath })
      const platform = h.addPlatform({
        upstream, protocol: upProtocol, models: [MODEL],
        aliases: [{ model: MODEL, aliases: [ALIAS], showOriginal: true }]
      })
      h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: platform.id, enableModelAliases: true })
      await h.start()

      for (const downProtocol of PROTOCOLS) {
        for (const shape of shapes(downProtocol, platform.id, h.key)) {
          const label = `${downProtocol}/${shape.name}`
          const before = h.wire.length
          const body = downstreamBody(downProtocol, { stream: !!shape.stream, model: shape.model || MODEL, shape: shape.shape })
          const headers = {}
          if (shape.auth === null) headers['x-goog-api-key'] = h.key
          const result = await h.request('POST', shape.path, { body, headers, auth: shape.auth === null ? null : h.key })
          assert.equal(result.status, 200, `${label}: status (body=${result.text.slice(0, 200)})`)
          const wire = h.wire[before]
          assert.ok(wire, `${label}: upstream must be called`)
          assert.equal(h.wire.length, before + 1, `${label}: exactly one upstream attempt`)

          // 1. upstream path: namespace and platform prefix must never leak, versions must not double.
          const upstreamPath = wire.url.split('?')[0]
          assert.ok(!/^\/(chat|responses|claude|gemini)(\/|$)/.test(upstreamPath), `${label}: namespace leaked into ${wire.url}`)
          assert.ok(!upstreamPath.startsWith(`/${platform.id}/`), `${label}: platform id leaked into ${wire.url}`)
          assert.ok(!/\/v1\/v1(\/|$)/.test(upstreamPath) && !/\/v1beta\/v1beta(\/|$)/.test(upstreamPath) && !/\/v1\/v1beta(\/|$)/.test(upstreamPath), `${label}: doubled version in ${wire.url}`)

          // 2. exact path expectation.
          const converting = downProtocol !== upProtocol
          const expectsUpstreamStream = converting ? true : !!shape.stream
          if (converting) {
            const expected = expectedUpstreamPath(basePath, upProtocol, MODEL, true)
            assert.equal(wire.url, expected, `${label}: converted upstream URL`)
          } else {
            const target = shape.nativePath
              ? shape.nativePath
              : canonicalUpstream(upProtocol, MODEL, !!shape.stream).path
            const nativeExpected = joinUpstream(basePath, target)
            const actual = wire.url
            if (shape.expectQuery) assert.equal(actual, `${nativeExpected}?${shape.expectQuery}`, `${label}: native URL with query`)
            else assert.equal(actual, nativeExpected, `${label}: native upstream URL`)
          }

          // 3. model identity: path for gemini, body for the rest.
          if (upProtocol === 'gemini') {
            assert.ok(upstreamPath.includes(`/models/${encodeURIComponent(MODEL)}:`), `${label}: gemini model in path (${wire.url})`)
          } else {
            let parsed = null
            try { parsed = JSON.parse(wire.text) } catch { /* non-JSON is a failure below */ }
            assert.ok(parsed && typeof parsed === 'object', `${label}: upstream JSON body`)
            assert.equal(parsed.model, MODEL, `${label}: upstream body model`)
          }

          // 4. upstream stream flag follows the conversion rule.
          if (upProtocol === 'gemini') {
            const isStream = /:streamGenerateContent/.test(upstreamPath)
            assert.equal(isStream, expectsUpstreamStream, `${label}: gemini upstream stream action`)
            if (isStream) assert.match(wire.url, /alt=sse/, `${label}: gemini stream must request alt=sse`)
          } else {
            let parsed = null
            try { parsed = JSON.parse(wire.text) } catch { parsed = {} }
            assert.equal(parsed.stream === true, expectsUpstreamStream, `${label}: upstream body stream flag`)
          }

          // 5. credentials: upstream key injected for the upstream protocol, client key never forwarded.
          if (upProtocol === 'anthropic') assert.equal(wire.headers['x-api-key'], 'sk-upstream-audit', `${label}: anthropic key header`)
          else if (upProtocol === 'gemini') assert.equal(wire.headers['x-goog-api-key'], 'sk-upstream-audit', `${label}: gemini key header`)
          else assert.equal(wire.headers.authorization, 'Bearer sk-upstream-audit', `${label}: bearer key header`)
          assert.ok(!wire.url.includes(h.key), `${label}: client key leaked into upstream URL`)
          assert.ok(!wire.text.includes(h.key), `${label}: client key leaked into upstream body`)
          assert.ok(!JSON.stringify(wire.headers).includes(h.key), `${label}: client key leaked into upstream headers`)
          assert.ok(!wire.url.includes('key='), `${label}: query credential leaked into upstream URL`)

          // 6. downstream reply is a well-formed native response carrying the upstream text.
          assertWellFormed(downProtocol, result, { stream: !!shape.stream })
          assert.equal(collectText(downProtocol, result), TEXT, `${label}: text must survive conversion`)
        }
      }
    })
  }
}

test('audit oracles agree: joinUpstream reproduces the hand-written base table', () => {
  for (const basePath of Object.keys(BASE_EXPECT)) {
    for (const protocol of PROTOCOLS) {
      for (const stream of [false, true]) {
        const target = canonicalUpstream(protocol, MODEL, stream).path
        assert.equal(joinUpstream(basePath, target), expectedUpstreamPath(basePath, protocol, MODEL, stream), `${basePath} + ${protocol} stream=${stream}`)
      }
    }
  }
})

test('live URL matrix: base query is preserved and merged with client query', async (t) => {
  const h = await createHarness()
  t.after(() => h.stop())
  const upstream = await h.addUpstream('up', { protocol: 'openai-chat', basePath: '/v1', baseQuery: '?api-version=2024-05-01' })
  const platform = h.addPlatform({ upstream, models: [MODEL] })
  h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: platform.id })
  await h.start()
  const native = await h.request('POST', '/chat/v1/chat/completions?foo=1', { body: downstreamBody('openai-chat') })
  assert.equal(native.status, 200)
  assert.equal(h.wire.at(-1).url, '/v1/chat/completions?api-version=2024-05-01&foo=1')
  const converted = await h.request('POST', '/claude/v1/messages?foo=1', { body: downstreamBody('anthropic') })
  assert.equal(converted.status, 200)
  // Cross-protocol requests are rebuilt, so client query parameters are intentionally dropped.
  assert.equal(h.wire.at(-1).url, '/v1/chat/completions?api-version=2024-05-01')
})

test('live URL matrix: body shape decides the protocol for bare and mismatched entries', async (t) => {
  const h = await createHarness()
  t.after(() => h.stop())
  const upstream = await h.addUpstream('up', { protocol: 'openai-chat' })
  const platform = h.addPlatform({ upstream, models: [MODEL] })
  h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: platform.id })
  await h.start()
  const cases = [
    { label: 'bare /chat + input', path: '/chat', body: { model: MODEL, input: 'hi' }, expectDownstream: 'openai-responses', expectUpstream: '/v1/chat/completions' },
    { label: 'bare /responses + messages', path: '/responses', body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }] }, expectDownstream: 'openai-chat', expectUpstream: '/v1/chat/completions' },
    { label: '/responses/v1/chat/completions + input', path: '/responses/v1/chat/completions', body: { model: MODEL, input: 'hi' }, expectDownstream: 'openai-responses', expectUpstream: '/v1/chat/completions' },
    { label: '/chat/v1/responses + messages', path: '/chat/v1/responses', body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }] }, expectDownstream: 'openai-chat', expectUpstream: '/v1/chat/completions' },
    { label: '/chat/v1/completions + messages', path: '/chat/v1/completions', body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }] }, expectDownstream: 'openai-chat', expectUpstream: '/v1/chat/completions' },
    { label: '/chat/v1/completions + prompt stays legacy', path: '/chat/v1/completions', body: { model: MODEL, prompt: 'hi' }, expectDownstream: null, expectUpstream: '/v1/completions' }
  ]
  for (const item of cases) {
    const before = h.wire.length
    const result = await h.request('POST', item.path, { body: item.body })
    assert.equal(result.status, 200, `${item.label}: status (${result.text.slice(0, 160)})`)
    const wire = h.wire[before]
    assert.equal(wire.url, item.expectUpstream, `${item.label}: upstream path`)
    if (item.expectDownstream === null) {
      // Legacy prompt completions must not be converted into chat generation.
      assert.equal(result.contentType.includes('application/json'), true)
    } else {
      assert.equal(collectText(item.expectDownstream, result), TEXT, `${item.label}: downstream protocol text`)
    }
  }
})

test('live URL matrix: bare /gemini without a model is forwarded as a raw non-generation path', async (t) => {
  const h = await createHarness()
  t.after(() => h.stop())
  const upstream = await h.addUpstream('up', { protocol: 'gemini' })
  const platform = h.addPlatform({ upstream, models: [MODEL] })
  h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: platform.id })
  await h.start()
  const before = h.wire.length
  const result = await h.request('POST', '/gemini', { body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } })
  const wire = h.wire[before]
  assert.ok(wire, 'upstream must still be called')
  assert.equal(wire.url, '/v1beta', 'no model means no generation retargeting, the bare version root is forwarded')
  assert.equal(wire.method, 'POST')
  assert.equal(result.status, 200)
})
