'use strict'

// Shared error/log regression fixture. Only synthetic streams, in-memory state and
// Fastify injection; listen() is replaced, so no socket or supplier is contacted.
const assert = require('node:assert/strict')
const path = require('node:path')
const { Readable } = require('node:stream')
const Fastify = require('fastify')
const { loadBackend } = require('./load-backend.cjs')
const ROOT = path.resolve(__dirname, '..')
const transport = loadBackend()(path.join(ROOT, 'upstream/http.ts'))

const protocols = ['anthropic', 'openai-chat', 'openai-responses', 'gemini']
const frame = (body, event = '') => `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(body)}\n\n`
function request(protocol, stream) {
  if (protocol === 'anthropic') return { url: '/claude/v1/messages', payload: { model: 'm', max_tokens: 50, messages: [{ role: 'user', content: 'hi' }], stream } }
  if (protocol === 'openai-chat') return { url: '/chat/v1/chat/completions', payload: { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream } }
  if (protocol === 'openai-responses') return { url: '/responses/v1/responses', payload: { model: 'm', input: 'hi', stream } }
  return { url: `/gemini/v1beta/models/m:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`, payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } }
}
function prefix(protocol) {
  if (protocol === 'anthropic') return frame({ type: 'message_start', message: { id: 'msg-fixture', model: 'm', usage: { input_tokens: 3, output_tokens: 2 } } }, 'message_start')
    + frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'partial' } }, 'content_block_start')
  if (protocol === 'openai-chat') return frame({ id: 'chat-fixture', model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }], usage: { prompt_tokens: 3, completion_tokens: 2 } })
  if (protocol === 'openai-responses') return frame({ type: 'response.created', response: { id: 'resp-fixture', model: 'm', status: 'in_progress', usage: { input_tokens: 3, output_tokens: 2 } } }, 'response.created')
  return frame({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial' }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } })
}
function errorBody(protocol, detail, shape = 'error') {
  if (protocol === 'openai-responses') {
    if (shape === 'failed') return { type: 'response.failed', response: { status: 'failed', error: detail } }
    return { ...detail, type: 'error', ...(detail.type ? { error_type: detail.type } : {}) }
  }
  if (protocol === 'anthropic') return { type: 'error', error: detail }
  return { error: detail }
}
function errorStream(protocol, detail, shape = 'error', partial = true) {
  const body = errorBody(protocol, detail, shape)
  const event = protocol === 'openai-responses' ? (shape === 'failed' ? 'response.failed' : 'error') : protocol === 'anthropic' ? 'error' : ''
  return Buffer.from((partial ? prefix(protocol) : '') + frame(body, event))
}
function response(status, headers, body) {
  const chunks = Array.isArray(body) ? body : [Buffer.from(body)]
  const source = Readable.from(chunks)
  source.statusCode = status
  source.headers = headers
  source.complete = false
  source.once('end', () => { source.complete = true })
  return source
}
function initialKey(index) {
  return { id: `key-${index}`, key: `fixture-secret-${index}`, label: 'Fixture', status: 'active', priority: 0, weight: 1,
    quotaLimit: 0, quotaUsed: 0, requestCount: 0, errorStreak: 0, lastError: null, lastUsedAt: null }
}

async function fixture(t, options = {}) {
  const data = { proxy: { maskedApiKey: 'masked-fixture', timeout: options.timeout || 1000, logRequests: true, maxLogs: options.maxLogs ?? 2000, cors: false, host: '127.0.0.1', port: 0 },
    settings: { routeMode: 'auto', defaultPlatformId: null, enableModelAliases: false, keyErrorPolicy: options.policy || 'ignore' },
    logs: [], platforms: (options.protocols || ['openai-chat']).map((protocol, index) => ({ id: `platform-${index}`, name: 'Synthetic', enabled: true,
      type: protocol === 'anthropic' ? 'anthropic' : 'openai', upstreamProtocol: protocol, baseUrl: `http://synthetic.invalid/${index}`,
      customHeaders: { 'x-fixture-secret': 'header-secret-fixture' }, modelAliases: [], models: ['m'], strategy: 'priority', keys: [initialKey(index)] })) }
  const calls = [], errors = [], successes = [], partial = [], logged = [], releases = [], diagnostics = []
  const faults = { addLog: false, emitLog: false, emitData: false, flush: false }
  let app, scenario, accounting
  const database = {
    loadData: () => data,
    addLog(log) {
      logged.push(log)
      if (faults.addLog) throw new Error('synthetic log failure')
      if (data.proxy.logRequests && data.proxy.maxLogs > 0) { data.logs.unshift(log); data.logs.length = Math.min(data.logs.length, data.proxy.maxLogs) }
    },
    updateKeyStatus(platformId, keyId, patch) {
      const platform = data.platforms.find((item) => item.id === platformId)
      const index = platform.keys.findIndex((item) => item.id === keyId)
      platform.keys[index] = { ...platform.keys[index], ...patch }
    }, updatePlatformModels() {}, setProxyRunning() {}, setProxyStarting() {},
    flushData() { if (faults.flush) throw new Error('synthetic flush failure') }
  }
  const wrappedManager = {}
  const load = loadBackend({ './database': database, '../database': database, './upstream/manager': wrappedManager,
    './upstream/http': { ...transport, async openUpstream(method, target, headers, body) {
      const index = Number(target.pathname.split('/')[1])
      calls.push({ index, method, target, headers, body })
      scenario.onOpen?.(index)
      if (scenario.transportError) throw scenario.transportError
      const value = scenario.attempts?.[index] || scenario
      const source = response(value.status ?? 200, value.headers || { 'content-type': 'text/event-stream' }, value.body)
      return { response: source, release: () => releases.push(index) }
    } }, fastify: (config) => { app = Fastify(config); app.listen = async () => 'injection-only'; return app } })
  const manager = load(path.join(ROOT, 'upstream/manager.ts'))
  Object.assign(wrappedManager, manager, {
    markKeyError(...args) { errors.push(args); manager.markKeyError(...args) },
    markKeySuccess(...args) { successes.push(args); manager.markKeySuccess(...args) },
    recordPartialUsage(...args) { partial.push(args); manager.recordPartialUsage(...args) }
  })
  const proxy = load(path.join(ROOT, 'proxy-server.ts'))
  proxy.setEmitCallbacks(() => { if (faults.emitLog) throw new Error('synthetic log callback failure') }, () => {}, () => {
    accounting?.()
    if (faults.emitData) throw new Error('synthetic data callback failure')
  })
  t.after(async () => { await proxy.stopProxy() })
  assert.equal((await proxy.startProxy()).success, true)
  async function send(next, downstream = data.platforms[0].upstreamProtocol, stream = true, extra = {}, reset = true, expectedLogs = data.proxy.logRequests ? 1 : 0) {
    scenario = next
    if (reset) { manager.clearRoutingState(); data.platforms.forEach((platform, index) => { platform.keys = [initialKey(index)] }) }
    const before = logged.length
    const settled = new Promise((resolve) => { accounting = resolve })
    const input = request(downstream, stream)
    let result
    try { result = await app.inject({ method: 'POST', url: input.url, headers: { authorization: 'Bearer masked-fixture', 'content-type': 'application/json' }, payload: JSON.stringify(input.payload), ...extra }) }
    catch (error) { result = { error } }
    let timer
    try { await Promise.race([settled, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Accounting did not finish')), 2000) })]) }
    finally { clearTimeout(timer) }
    // Accounting is synchronous after emitData; its failures still cannot stall injection.
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(logged.length, before + expectedLogs)
    return result
  }
  return { send, data, manager, proxy, calls, errors, successes, partial, logged, releases, faults, diagnostics, get app() { return app } }
}

module.exports = { ROOT, transport, protocols, frame, prefix, request, errorBody, errorStream, fixture }
