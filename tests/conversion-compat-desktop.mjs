import assert from 'node:assert/strict'
import { _electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { captureNativeWindow } from './native-window.mjs'
import { launchPortable } from './portable-launch.mjs'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const target = process.argv[2] || 'source'
const artifacts = await mkdtemp(join(project, 'test-results/conversion-compat-'))
const profile = await mkdtemp(join(artifacts, 'profile-'))
const model = 'LongCat-2.5', key = 'synthetic-compat-local-key'
const checks = [], errors = [], calls = [], screenshots = []
let application, page, invalidIds = false
const chunk = (delta, finish_reason = null) => ({ id: 'compat-chat', model, choices: [{ index: 0, delta, finish_reason }] })
const wire = () => [
  chunk({ role: 'assistant', tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'lookup', arguments: '{"q":' } }] }),
  chunk({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'echo', arguments: '{"value":' } }] }),
  chunk({ tool_calls: [{ index: 0, id: invalidIds ? 'changed_id' : null, type: null, function: { name: null, arguments: '"你好"}' } }] }),
  chunk({ tool_calls: [{ index: 1, id: null, function: { name: null, arguments: '"天气"}' } }] }),
  chunk({ tool_calls: [{ index: 0, id: null, type: null, function: { name: null, arguments: null } }] }),
  chunk({}, 'tool_calls'),
  { id: 'compat-chat', model, choices: [], usage: { prompt_tokens: 20, completion_tokens: 8 } }
].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'
const upstream = createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  calls.push({ path: request.url, body: JSON.parse(Buffer.concat(chunks).toString()) })
  response.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'synthetic-compat-upstream' })
  const bytes = Buffer.from(wire())
  for (let i = 0; i < bytes.length; i += 7) response.write(bytes.subarray(i, i + 7))
  response.end()
})
await new Promise((accept, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', accept) })
const reserve = createServer()
await new Promise((accept, reject) => { reserve.once('error', reject); reserve.listen(0, '127.0.0.1', accept) })
const port = reserve.address().port
await new Promise(accept => reserve.close(accept))
const cache = { type: 'ephemeral', ttl: '5m' }
const tools = [
  { name: 'echo', description: 'Echo a value', input_schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] } },
  { name: 'lookup', description: 'Look up a query', input_schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }, cache_control: cache }
]
const anthropic = {
  model, max_tokens: 128, stream: true,
  system: [{ type: 'text', text: 'Keep these instructions exactly.', cache_control: cache }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'Original user text', cache_control: cache }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'history_1', name: 'echo', input: { value: 'history' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'history_1', content: [{ type: 'text', text: 'Historical tool output', cache_control: cache }], cache_control: { type: 'ephemeral', ttl: '1h' } }] }
  ], tools
}
const responseBody = stream => ({ model, input: 'Use the tools', stream, tools: tools.map(tool => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.input_schema, strict: false })) })
const data = () => page.evaluate(() => window.api.getData())
async function send(path, body) {
  return new Promise((accept, reject) => {
    const request = httpRequest(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, timeout: 10000 }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk)); response.on('error', reject)
      response.on('end', () => accept({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString(), bytes: Buffer.concat(chunks) }))
    })
    request.on('error', reject); request.on('timeout', () => request.destroy(new Error('Synthetic compatibility request timed out')))
    request.end(JSON.stringify(body))
  })
}
function frames(text) {
  return text.split(/\r?\n\r?\n/).flatMap(frame => {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n')
    return data && data !== '[DONE]' ? [JSON.parse(data)] : []
  })
}
function assertCalls(items) {
  assert.deepEqual(items.map(item => ({ id: item.call_id || item.id, name: item.name, args: item.arguments ? JSON.parse(item.arguments) : item.input || item.args })), [
    { id: 'call_b', name: 'lookup', args: { q: '天气' } },
    { id: 'call_a', name: 'echo', args: { value: '你好' } }
  ])
}
function assertUpstreamCacheContent() {
  const body = calls.at(-1).body
  assert.equal(new URL(calls.at(-1).path, 'http://localhost').pathname, '/v1/chat/completions')
  assert.equal(body.messages[0].role, 'system')
  assert.equal(body.messages[0].content, 'Keep these instructions exactly.')
  assert.equal(body.messages[1].content, 'Original user text')
  assert.equal(body.messages[2].tool_calls[0].id, 'history_1')
  assert.equal(body.messages[3].role, 'tool')
  assert.equal(body.messages[3].tool_call_id, 'history_1')
  assert.equal(body.messages[3].content, 'Historical tool output')
  assert.deepEqual(body.tools.map(tool => tool.function.parameters), tools.map(tool => tool.input_schema))
  assert(!JSON.stringify(body).includes('cache_control'), 'Do not pretend Chat implements Anthropic cache TTL')
}
async function check(name, run) { await run(); checks.push(name); console.log(`PASS ${name}`) }
try {
  const env = { ...process.env, KEYHIDE_USER_DATA_DIR: profile }
  for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS']) delete env[name]
  application = /Keyhide-Portable-/i.test(target)
    ? await launchPortable(resolve(target), { cwd: project, env, userData: profile, artifacts })
    : await _electron.launch({ executablePath: target === 'source' ? require('electron') : resolve(target), args: [...(target === 'source' ? [project] : []), `--user-data-dir=${profile}`], cwd: project, env, timeout: 60000 })
  page = await application.firstWindow(); page.setDefaultTimeout(15000)
  page.on('pageerror', error => errors.push(error.message))
  await page.getByRole('heading', { name: '工作台', exact: true }).waitFor()
  assert.equal(await application.evaluate(({ app }) => app.getPath('userData')), profile)
  const initial = await data(), now = Date.now()
  const result = await page.evaluate(content => window.api.importConfig(content), JSON.stringify({
    platforms: [{ id: 'compat-platform', name: '兼容转换验收平台（模拟）', type: 'openai', upstreamProtocol: 'openai-chat', baseUrl: `http://127.0.0.1:${upstream.address().port}`, models: [model], modelAliases: [], keys: [{ id: 'compat-key', key: 'synthetic-compat-upstream', label: '合成 Key', status: 'active', requestCount: 0, lastUsedAt: null, lastError: null, errorStreak: 0, weight: 1, priority: 0, quotaLimit: 0, quotaUsed: 0, createdAt: now }], strategy: 'round-robin', enabled: true, customHeaders: {}, createdAt: now, updatedAt: now }],
    proxy: { ...initial.proxy, port, maskedApiKey: key, timeout: 5000, maxLogs: 100 },
    settings: { ...initial.settings, theme: 'dark', autoStartProxy: false, minimizeToTray: false }
  }))
  assert.equal(result.success, true)
  assert.equal((await page.evaluate(() => window.api.startProxy())).success, true)
  await check('Anthropic cached system/messages/tools/history convert through Chat to complete JSON tools', async () => {
    const response = await send('/claude/v1/messages?beta=true', { ...anthropic, stream: false })
    assert.equal(response.status, 200); assertUpstreamCacheContent()
    const body = JSON.parse(response.text)
    assert.equal(body.stop_reason, 'tool_use'); assertCalls(body.content.filter(item => item.type === 'tool_use'))
    assert.deepEqual([body.usage.input_tokens, body.usage.output_tokens], [20, 8])
  })
  await check('Anthropic cached stream accepts nullable Chat metadata and retains tool IDs and Chinese arguments', async () => {
    const response = await send('/claude/v1/messages?beta=true', anthropic)
    assert.equal(response.status, 200); assertUpstreamCacheContent()
    const events = frames(response.text)
    assert(!events.some(event => event.type === 'error'))
    assert.equal(events.filter(event => event.type === 'message_stop').length, 1)
    const starts = events.filter(event => event.type === 'content_block_start').map(event => event.content_block)
    const args = new Map()
    for (const event of events) if (event.type === 'content_block_delta') args.set(event.index, (args.get(event.index) || '') + (event.delta.partial_json || ''))
    assertCalls(starts.map((item, index) => ({ ...item, input: JSON.parse(args.get(index)) })))
  })
  await check('Responses aggregate retains stable call_id, names, complete arguments and final usage', async () => {
    const response = await send('/responses/v1/responses', responseBody(false))
    assert.equal(response.status, 200)
    const body = JSON.parse(response.text); assert.equal(body.status, 'completed')
    assertCalls(body.output.filter(item => item.type === 'function_call'))
    assert.deepEqual([body.usage.input_tokens, body.usage.output_tokens], [20, 8])
  })
  await check('Responses stream emits matching complete function calls, not null IDs or fake tools', async () => {
    const response = await send('/responses/v1/responses', responseBody(true))
    assert.equal(response.status, 200)
    const events = frames(response.text)
    assert(!events.some(event => event.type === 'error' || event.type === 'response.failed'))
    assertCalls(events.filter(event => event.type === 'response.output_item.done').map(event => event.item).filter(item => item.type === 'function_call'))
    assert.equal(events.filter(event => event.type === 'response.completed').length, 1)
    assertCalls(events.find(event => event.type === 'response.completed').response.output.filter(item => item.type === 'function_call'))
  })
  await check('Native Chat keeps the entire nullable tool wire unchanged', async () => {
    const response = await send('/chat/v1/chat/completions', { model, stream: true, messages: [{ role: 'user', content: 'hello' }] })
    assert.equal(response.status, 200); assert.equal(response.text, wire())
    assert.equal(response.headers['x-request-id'], 'synthetic-compat-upstream')
  })
  await page.getByRole('link', { name: '请求日志', exact: true }).click()
  await page.getByRole('heading', { name: '请求日志', exact: true }).waitFor()
  const image = join(artifacts, 'successful-conversion-logs.png')
  await captureNativeWindow(application, page, image); screenshots.push(image)
  await check('Forward-compatible string cache TTL degrades cleanly while malformed cache hints remain local 400 without upstream calls', async () => {
    const ok = await send('/claude/v1/messages', { ...anthropic, system: [{ type: 'text', text: 'Keep these instructions exactly.', cache_control: { type: 'ephemeral', ttl: '30m' } }] })
    assert.equal(ok.status, 200)
    const count = calls.length
    const response = await send('/claude/v1/messages', { ...anthropic, system: [{ type: 'text', text: 'Keep these instructions exactly.', cache_control: { type: 'ephemeral', ttl: 300 } }] })
    assert.equal(response.status, 400); assert.equal(calls.length, count)
    assert(response.text.includes('cache_control'))
  })
  await check('Conflicting tool IDs still fail without a completed or executable fake result', async () => {
    invalidIds = true
    const response = await send('/responses/v1/responses', responseBody(false))
    assert.equal(response.status, 502)
    assert(!response.text.includes('"status":"completed"'))
    assert(response.text.includes('id'))
  })
  assert.deepEqual(errors, [])
  assert.equal((await page.evaluate(() => window.api.stopProxy())).success, true)
} catch (error) {
  errors.push(error.stack || String(error)); console.error(error); process.exitCode = 1
} finally {
  if (application) await application.close()
  upstream.closeAllConnections(); await new Promise(accept => upstream.close(accept))
  await rm(profile, { recursive: true, force: true })
  await writeFile(join(artifacts, 'results.json'), JSON.stringify({ success: errors.length === 0, target, checks, errors, screenshots, upstreamCalls: calls.length, profileRemoved: true, method: 'Real Electron; new encrypted synthetic profile; only local mock upstream; no real supplier/config/clipboard.' }, null, 2))
  console.log(`Compatibility results: ${artifacts}`)
}
