import assert from 'node:assert/strict'
import { _electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { createServer, request as rawRequest } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { hostname, userInfo } from 'node:os'
import { randomBytes, scryptSync, createCipheriv } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchPortable } from './portable-launch.mjs'
import { projectVersion } from './project-version.mjs'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const target = process.argv[2] || 'source'
const artifacts = await mkdtemp(join(project, 'test-results/log-errors-desktop-'))
const profile = join(artifacts, 'profile')
await mkdir(join(profile, 'data'), { recursive: true })
const now = Date.now(), secret = 'synthetic-log-errors-key', model = 'log-model'
const reason = `maximum context length is 100 tokens, however you requested 101 tokens; credential ${secret}`
let protocol = 'openai-chat', mode = 'context', calls = 0, application, page
const paths = { 'openai-chat': '/chat/v1/chat/completions', 'openai-responses': '/responses/v1/responses', anthropic: '/claude/v1/messages', gemini: `/gemini/v1beta/models/${model}:streamGenerateContent?alt=sse` }
const streamBody = {
  'openai-chat': `data: ${JSON.stringify({ usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: ${JSON.stringify({ error: { code: 'context_length_exceeded', message: reason } })}\n\n`,
  'openai-responses': `event: response.created\ndata: ${JSON.stringify({ response: { id: 'test', model, usage: { input_tokens: 3, output_tokens: 2 } } })}\n\nevent: error\ndata: ${JSON.stringify({ code: 'context_length_exceeded', message: reason })}\n\n`,
  anthropic: `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'test', model, role: 'assistant', content: [], usage: { input_tokens: 3, output_tokens: 2 } } })}\n\nevent: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: reason } })}\n\n`,
  gemini: `data: ${JSON.stringify({ usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } })}\n\ndata: ${JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: reason } })}\n\n`
}
const compressed = gzipSync(Buffer.from(JSON.stringify({ error: { code: 'context_length_exceeded', message: reason } })))
const upstream = createServer(async (request, response) => {
  for await (const _chunk of request) {}
  calls++
  if (mode === 'success') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ id: 'success', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }))
  } else if (mode === 'compressed') {
    response.writeHead(400, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-request-id': 'compressed-context-test', 'content-length': compressed.length })
    response.end(compressed)
  } else {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'native-context-test' })
    response.end(streamBody[protocol])
  }
})
await new Promise((accept, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', accept) })
const reserve = createServer()
await new Promise((accept, reject) => { reserve.once('error', reject); reserve.listen(0, '127.0.0.1', accept) })
const port = reserve.address().port
await new Promise(accept => reserve.close(accept))
const platform = { id: 'log-test', name: 'Synthetic log test', type: 'openai', upstreamProtocol: protocol, baseUrl: `http://127.0.0.1:${upstream.address().port}`, models: [model], modelAliases: [], keys: [{ id: 'log-key', key: secret, label: 'Synthetic', status: 'active', requestCount: 0, lastUsedAt: null, lastError: null, errorStreak: 0, weight: 1, priority: 0, quotaLimit: 0, quotaUsed: 0, createdAt: now }], strategy: 'round-robin', enabled: true, customHeaders: {}, createdAt: now, updatedAt: now }
const fixture = {
  platforms: [platform],
  proxy: { port, host: '127.0.0.1', maskedApiKey: 'synthetic-local-log-errors-key', running: false, cors: false, timeout: 3000, logRequests: true, maxLogs: 20000 },
  settings: { routeMode: 'auto', defaultPlatformId: platform.id, enableModelAliases: false, keyErrorPolicy: 'disable', autoStartProxy: false, minimizeToTray: false, theme: 'light' },
  logs: Array.from({ length: 20000 }, (_, i) => ({ id: `historical-${i}`, timestamp: now - i, method: 'POST', path: '/v1/chat/completions', format: 'openai-chat', model, platformId: platform.id, platformName: platform.name, keyLabel: 'Synthetic', statusCode: 200, duration: 1, promptTokens: 10000000, completionTokens: 10000000, stream: false, error: null, clientIp: '127.0.0.1' }))
}
const salt = randomBytes(32), iv = randomBytes(16)
const cipher = createCipheriv('aes-256-gcm', scryptSync(`${hostname()}-${userInfo().username}-keyhide-v1`, salt, 32), iv)
const ciphertext = Buffer.concat([cipher.update(JSON.stringify(fixture)), cipher.final()])
await writeFile(join(profile, 'data/keyhide.salt'), salt)
await writeFile(join(profile, 'data/keyhide.enc'), Buffer.concat([iv, cipher.getAuthTag(), ciphertext]))
const env = { ...process.env, KEYHIDE_USER_DATA_DIR: profile }
for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS']) delete env[name]
const checks = [], errors = []
const data = () => page.evaluate(() => window.api.getData())
async function configure(value) {
  protocol = value
  const current = (await data()).platforms[0]
  await page.evaluate(p => window.api.savePlatform(p), { ...current, upstreamProtocol: value })
}
function body(value, stream = true) {
  if (value === 'anthropic') return { model, max_tokens: 64, stream, messages: [{ role: 'user', content: 'hello' }] }
  if (value === 'openai-responses') return { model, stream, input: 'hello' }
  if (value === 'gemini') return { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }
  return { model, stream, messages: [{ role: 'user', content: 'hello' }] }
}
async function request(value, stream = true) {
  const response = await fetch(`http://127.0.0.1:${port}${paths[value]}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${fixture.proxy.maskedApiKey}` }, body: JSON.stringify(body(value, stream)), signal: AbortSignal.timeout(8000) })
  return { status: response.status, headers: response.headers, text: await response.text() }
}
async function compressedRequest() {
  return new Promise((accept, reject) => {
    const req = rawRequest(`http://127.0.0.1:${port}${paths['openai-chat']}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${fixture.proxy.maskedApiKey}` }, timeout: 8000 }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => accept({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('Isolated compressed request timed out')))
    req.end(JSON.stringify(body('openai-chat')))
  })
}
async function check(name, operation) { await operation(); checks.push(name); console.log(`PASS ${name}`) }
async function assertFailure(capacity, before, usage = 5) {
  const saved = await data(), key = saved.platforms[0].keys[0]
  assert.equal(key.status, 'active', 'A request error must not disable the key')
  assert.equal(key.errorStreak, 0)
  assert.equal(key.requestCount, before.requestCount + 1, 'Count the failed attempt once; failure diagnostics must remain present')
  assert.equal(key.quotaUsed, before.quotaUsed + usage)
  assert(!key.lastError?.includes(secret))
  assert.match(key.lastError, /context length/)
  assert.equal(saved.logs.length, capacity)
  if (capacity) {
    assert.equal(saved.logs[0].statusCode, 400)
    assert.equal(saved.logs[0].promptTokens, usage ? 3 : 0)
    assert.equal(saved.logs[0].completionTokens, usage ? 2 : 0)
    assert(!saved.logs[0].error.includes(secret))
  }
}
try {
  application = /Keyhide-Portable-/i.test(target)
    ? await launchPortable(resolve(target), { cwd: project, env, userData: profile, artifacts })
    : await _electron.launch({ executablePath: target === 'source' ? require('electron') : resolve(target), args: [...(target === 'source' ? [project] : []), `--user-data-dir=${profile}`], cwd: project, env, timeout: 60000 })
  page = await application.firstWindow()
  page.on('pageerror', e => errors.push(e.message))
  await page.getByRole('heading', { name: '工作台', exact: true }).waitFor()
  assert.equal(await application.evaluate(({ app }) => app.getPath('userData')), profile)
  assert.equal((await data()).logs.length, 20000)
  assert.equal((await page.evaluate(() => window.api.startProxy())).success, true)
  assert.equal((await (await fetch(`http://127.0.0.1:${port}/health`)).json()).version, projectVersion)
  for (const capacity of [20000, 1, 0]) {
    await page.evaluate(maxLogs => window.api.saveProxyConfig({ maxLogs }), capacity)
    mode = 'success'; await configure('openai-chat')
    await check(`capacity ${capacity}: full logs do not affect a successful request or current usage`, async () => {
      const before = (await data()).platforms[0].keys[0]
      const response = await request('openai-chat', false)
      assert.equal(response.status, 200); assert(response.text.includes('"content":"ok"'))
      const after = await data()
      assert.equal(after.logs.length, capacity)
      assert.equal(after.platforms[0].keys[0].quotaUsed, before.quotaUsed + 5)
      if (capacity) assert.equal(after.logs[0].promptTokens, 3)
    })
    mode = 'context'
    for (const value of Object.keys(paths)) {
      await configure(value)
      await check(`capacity ${capacity}: native ${value} context error keeps bytes and a healthy key`, async () => {
        const before = (await data()).platforms[0].keys[0]
        const response = await request(value)
        assert.equal(response.status, 200)
        assert.equal(response.headers.get('x-request-id'), 'native-context-test')
        assert.equal(response.text, streamBody[value])
        await assertFailure(capacity, before)
      })
    }
    await configure('openai-responses')
    for (const stream of [false, true]) await check(`capacity ${capacity}: Responses to Anthropic ${stream ? 'stream' : 'aggregate'} preserves context failure`, async () => {
      const before = (await data()).platforms[0].keys[0]
      const response = await request('anthropic', stream)
      assert.equal(response.status, stream ? 200 : 400)
      assert(response.text.includes('invalid_request_error'))
      assert(!response.text.includes('message_stop'))
      await assertFailure(capacity, before)
    })
    await configure('openai-chat'); mode = 'compressed'
    await check(`capacity ${capacity}: native compressed HTTP400 preserves headers and redacted diagnostics`, async () => {
      const before = (await data()).platforms[0].keys[0]
      const response = await compressedRequest()
      assert.equal(response.status, 400)
      assert.equal(response.headers['content-encoding'], 'gzip')
      assert.equal(response.headers['x-request-id'], 'compressed-context-test')
      assert.deepEqual(response.bytes, compressed)
      await assertFailure(capacity, before, 0)
    })
  }
  assert.equal((await page.evaluate(() => window.api.stopProxy())).success, true)
  assert.equal(errors.length, 0)
} catch (error) {
  errors.push(error.stack || String(error)); console.error(error); process.exitCode = 1
} finally {
  if (application) await application.close()
  upstream.closeAllConnections()
  await new Promise(accept => upstream.close(accept))
  await rm(profile, { recursive: true, force: true })
  await writeFile(join(artifacts, 'results.json'), JSON.stringify({ success: errors.length === 0, target, version: projectVersion, checks, calls, errors, profileRemoved: true, method: 'Real Electron, encrypted synthetic full logs, disable-on-key-error policy, loopback upstream only.' }, null, 2))
  console.log(`Log error results: ${artifacts}`)
}
