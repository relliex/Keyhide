// Run after npm run build: node tests/protocol-desktop.mjs
// Real Electron/UI + loopback HTTP only; never touches the normal user profile.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { _electron } from 'playwright-core'
import { launchPortable } from './portable-launch.mjs'
import { installClipboardCapture, clearCapturedClipboard, assertCapturedClipboard, restoreClipboardCapture } from './clipboard-capture.mjs'
import { resizeNativeWindow, assertNativeWindow, captureNativeWindow } from './native-window.mjs'
import { projectVersion, sourcePackageVersion } from './project-version.mjs'

const require = createRequire(import.meta.url)
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const output = join(project, 'test-results')
await mkdir(output, { recursive: true })
const artifacts = await mkdtemp(join(output, 'protocol-desktop-'))
const userData = await mkdtemp(join(artifacts, 'profile-'))
const fakeKey = 'keyhide-protocol-desktop-only'
const prompt = 'local conversion test 本地测试'
const protocols = [
  { id: 'anthropic', label: 'Anthropic Messages', prefix: 'claude', root: '/v1', endpoint: '/v1/messages' },
  { id: 'openai-chat', label: 'OpenAI Chat Completions', prefix: 'chat', root: '/v1', endpoint: '/v1/chat/completions' },
  { id: 'openai-responses', label: 'OpenAI Responses API', prefix: 'responses', root: '/v1', endpoint: '/v1/responses' },
  { id: 'gemini', label: 'Gemini Native generateContent', prefix: 'gemini', root: '/v1beta' }
].map((protocol) => ({ ...protocol, name: `本地测试 · ${protocol.label}`, model: `desktop-${protocol.id}-model` }))
const passed = [], cases = [], screenshots = [], rendererErrors = [], mockErrors = [], cleanupErrors = []
const upstreamRequests = [], servers = []
let application, page, proxyPort, failure = null, profileRemoved = false
let launchInfo = null
const answer = (protocol, model) => `本地协议 ${protocol} / ${model}`
const data = () => page.evaluate(() => window.api.getData())

async function check(name, operation) {
  await operation()
  passed.push(name)
  console.log(`PASS ${name}`)
}
async function deadline(operation, milliseconds) {
  let timer
  try {
    return await Promise.race([operation, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Operation timed out')), milliseconds) })])
  } finally { clearTimeout(timer) }
}
async function listen(server) {
  servers.push(server)
  await new Promise((accept, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); accept() })
  })
  return server.address().port
}
async function closeServer(server) {
  if (!server.listening) return
  const closed = new Promise((accept, reject) => server.close((error) => error ? reject(error) : accept()))
  server.closeAllConnections()
  await deadline(closed, 5000)
}
function requestBody(protocol, model, stream) {
  if (protocol === 'gemini') return { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 64 } }
  if (protocol === 'openai-responses') return { model, input: prompt, max_output_tokens: 64, stream }
  return { model, messages: [{ role: 'user', content: prompt }], max_tokens: 64, stream }
}
function endpoint(protocol, model, stream) {
  return protocol.endpoint || `/v1beta/models/${encodeURIComponent(model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`
}
function nativeResponse(protocol, model, text) {
  const id = `mock_${protocol}`, usage = { input_tokens: 12, output_tokens: 4, total_tokens: 16 }
  if (protocol === 'anthropic') return { id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 12, output_tokens: 4 } }
  if (protocol === 'openai-chat') return { id, object: 'chat.completion', created: 1, model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } }
  if (protocol === 'openai-responses') return { id, object: 'response', created_at: 1, status: 'completed', model, output: [{ id: 'msg_mock', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }], usage }
  return { responseId: id, modelVersion: model, candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 } }
}
const frame = (event, value) => `${event ? `event: ${event}\n` : ''}data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`
function nativeStream(protocol, model, text) {
  const response = nativeResponse(protocol, model, text)
  const parts = [text.slice(0, 6), text.slice(6)]
  if (protocol === 'anthropic') return [
    frame('message_start', { type: 'message_start', message: { ...response, content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 0 } } }),
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    ...parts.map((part) => frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part } })),
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
    frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } }),
    frame('message_stop', { type: 'message_stop' })
  ]
  if (protocol === 'openai-chat') {
    const chunk = (delta, finish_reason = null, usage) => frame('', { id: response.id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })
    return [chunk({ role: 'assistant', content: '' }), ...parts.map((part) => chunk({ content: part })), chunk({}, 'stop', response.usage), frame('', '[DONE]')]
  }
  if (protocol === 'openai-responses') {
    let sequence = 0
    const event = (type, fields) => frame(type, { type, sequence_number: sequence++, ...fields })
    const item = response.output[0]
    return [
      event('response.created', { response: { ...response, status: 'in_progress', output: [], usage: null } }),
      event('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } }),
      event('response.content_part.added', { item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }),
      ...parts.map((delta) => event('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta })),
      event('response.output_text.done', { item_id: item.id, output_index: 0, content_index: 0, text }),
      event('response.content_part.done', { item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] }),
      event('response.output_item.done', { output_index: 0, item }),
      event('response.completed', { response })
    ]
  }
  return parts.map((part, index) => frame('', { ...response, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: part }] }, ...(index === parts.length - 1 ? { finishReason: 'STOP' } : {}) }], ...(index === 0 ? { usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 0, totalTokenCount: 12 } } : {}) }))
}
function createMock(protocol) {
  protocol.allowedModels = new Set([protocol.model])
  return createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST', `${protocol.id}: unexpected method`)
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const url = new URL(request.url, 'http://127.0.0.1')
      let model = body.model, stream = body.stream === true
      if (protocol.id === 'gemini') {
        const match = /^\/v1beta\/models\/([^/]+):(generateContent|streamGenerateContent)$/.exec(url.pathname)
        assert(match, `Gemini endpoint: ${request.url}`)
        model = decodeURIComponent(match[1]); stream = match[2] === 'streamGenerateContent'
        assert.equal(url.search, stream ? '?alt=sse' : '')
        assert.equal(body.model, undefined, 'Gemini model belongs in URL, not body')
      } else {
        assert.equal(url.pathname, protocol.endpoint, `${protocol.id}: endpoint`)
        assert.equal(url.search, '', 'Unexpected upstream query (or leaked client key)')
      }
      assert(protocol.allowedModels.has(model), `${protocol.id}: unexpected model ${model}`)
      assert.match(request.headers['content-type'] || '', /application\/json/)
      const authName = protocol.id === 'anthropic' ? 'x-api-key' : protocol.id === 'gemini' ? 'x-goog-api-key' : 'authorization'
      assert.equal(request.headers[authName], authName === 'authorization' ? `Bearer ${fakeKey}` : fakeKey, `${protocol.id}: auth`)
      for (const other of ['authorization', 'x-api-key', 'x-goog-api-key'].filter((name) => name !== authName)) assert.equal(request.headers[other], undefined, `${protocol.id}: leaked ${other}`)
      if (protocol.id === 'anthropic') assert.equal(request.headers['anthropic-version'], '2023-06-01')
      const input = protocol.id === 'gemini' ? body.contents?.[0]?.parts?.map((part) => part.text).join('')
        : protocol.id === 'openai-responses' ? (typeof body.input === 'string' ? body.input : body.input?.[0]?.content?.map((part) => part.text).join(''))
          : typeof body.messages?.[0]?.content === 'string' ? body.messages[0].content : body.messages?.[0]?.content?.map((part) => part.text).join('')
      assert.equal(input, prompt, `${protocol.id}: converted input text`)
      upstreamRequests.push({ protocol: protocol.id, model, path: request.url, authHeader: authName, stream })
      const text = answer(protocol.id, model)
      response.writeHead(200, { 'Content-Type': stream ? 'text/event-stream' : 'application/json', 'X-Request-Id': `desktop-${protocol.id}` })
      if (stream) for (const chunk of nativeStream(protocol.id, model, text)) response.write(chunk)
      response.end(stream ? undefined : JSON.stringify(nativeResponse(protocol.id, model, text)))
    } catch (error) {
      mockErrors.push(`${protocol.id}: ${error.message}`)
      if (!response.headersSent) response.writeHead(422, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { message: error.message } }))
    }
  })
}
function assertNativeJSON(protocol, body, model, text) {
  if (protocol === 'anthropic') {
    assert.equal(body.type, 'message'); assert.equal(body.role, 'assistant'); assert.equal(body.model, model)
    assert.equal(body.stop_reason, 'end_turn'); assert.equal(body.content.filter((part) => part.type === 'text').map((part) => part.text).join(''), text)
    assert.equal(body.usage.input_tokens, 12); assert.equal(body.usage.output_tokens, 4)
  } else if (protocol === 'openai-chat') {
    assert.equal(body.object, 'chat.completion'); assert.equal(body.model, model)
    assert.equal(body.choices[0].message.role, 'assistant'); assert.equal(body.choices[0].message.content, text); assert.equal(body.choices[0].finish_reason, 'stop')
    assert.equal(body.usage.total_tokens, 16)
  } else if (protocol === 'openai-responses') {
    assert.equal(body.object, 'response'); assert.equal(body.model, model); assert.equal(body.status, 'completed')
    assert.equal(body.output[0].role, 'assistant'); assert.equal(body.output[0].type, 'message')
    assert.equal(body.output.flatMap((item) => item.content || []).filter((part) => part.type === 'output_text').map((part) => part.text).join(''), text)
    assert.equal(body.usage.total_tokens, 16)
  } else {
    assert.equal(body.modelVersion, model); assert.equal(body.candidates[0].content.role, 'model'); assert.equal(body.candidates[0].finishReason, 'STOP')
    assert.equal(body.candidates[0].content.parts.map((part) => part.text || '').join(''), text); assert.equal(body.usageMetadata.totalTokenCount, 16)
  }
}
function assertNativeSSE(protocol, raw, model, text) {
  const frames = raw.trim().split(/\r?\n\r?\n/).map((block) => block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')).filter(Boolean)
  const events = frames.filter((value) => value !== '[DONE]').map((value) => JSON.parse(value))
  assert(events.length > 1, 'Expected native SSE event sequence')
  if (protocol === 'anthropic') {
    const start = events.find((event) => event.type === 'message_start')
    assert.equal(start.message.model, model); assert.equal(start.message.type, 'message')
    assert.equal(events.filter((event) => event.type === 'content_block_delta').map((event) => event.delta.text || '').join(''), text)
    assert.equal(events.find((event) => event.type === 'message_delta').delta.stop_reason, 'end_turn')
    assert.equal(events.at(-1).type, 'message_stop')
  } else if (protocol === 'openai-chat') {
    assert(events.every((event) => event.object === 'chat.completion.chunk' && event.model === model))
    assert.equal(events.flatMap((event) => event.choices).map((choice) => choice.delta.content || '').join(''), text)
    assert(events.some((event) => event.choices.some((choice) => choice.finish_reason === 'stop')))
    assert.equal(frames.at(-1), '[DONE]')
  } else if (protocol === 'openai-responses') {
    assert.equal(events[0].type, 'response.created')
    assert.equal(events.filter((event) => event.type === 'response.output_text.delta').map((event) => event.delta).join(''), text)
    assert.equal(events.at(-1).type, 'response.completed')
    assertNativeJSON(protocol, events.at(-1).response, model, text)
  } else {
    assert(events.every((event) => Array.isArray(event.candidates)), 'Expected Gemini candidates, not another protocol envelope')
    for (const event of events) if (event.modelVersion !== undefined) assert.equal(event.modelVersion, model)
    assert.equal(events.flatMap((event) => event.candidates[0].content.parts).map((part) => part.text || '').join(''), text)
    assert.equal(events.at(-1).candidates[0].finishReason, 'STOP')
    assert.equal(events.at(-1).usageMetadata.totalTokenCount, 16)
  }
}
async function openDisclosure(testId) {
  const details = page.getByTestId(testId)
  if (await details.getAttribute('open') === null) await details.locator('summary').click()
  return details
}
const modelPanel = () => page.getByTestId('model-config-panel')
const modelForm = (owner, model = owner.model) => modelPanel().locator(`form[data-model="${model}"][data-platform-id="${owner.platformId}"]`)
const modelSave = (model) => page.getByRole('button', { name: `保存配置 · ${model}`, exact: true })
const modelUndo = (model) => page.getByRole('button', { name: `撤销 ${model} 的配置修改`, exact: true })
async function selectModel(owner, model = owner.model) {
  await page.getByTestId('model-catalog').getByRole('button', { name: `配置 ${model} · ${owner.name}`, exact: true }).click()
  const form = modelForm(owner, model)
  await form.waitFor({ state: 'visible' })
  assert.equal(await modelPanel().count(), 1, 'The workspace must render exactly one selected-model panel')
  assert.equal(await page.locator('form[data-model][data-platform-id]').count(), 1, 'Model forms must be unique and identify their platform owner')
  assert.equal(await form.getByLabel('编辑平台', { exact: true }).inputValue(), owner.platformId)
  return form
}
async function refreshDesktopData() {
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('data-changed'))
}
async function assertClipboardCopy(scope, name, expected) {
  await clearCapturedClipboard(application)
  const button = scope.getByRole('button', { name, exact: true })
  const feedback = scope.getByText(`${name}，已复制`, { exact: true })
  await feedback.waitFor({ state: 'detached' })
  await Promise.all([feedback.waitFor({ state: 'attached' }), button.click()])
  assert.equal(await button.getAttribute('title'), `已复制：${name}`)
  await assertCapturedClipboard(application, expected)
  assert.equal(await button.getAttribute('aria-label'), name, 'Copy button must retain its accessible name after copying')
}
async function saveEditor() {
  await page.getByRole('button', { name: '保存平台', exact: true }).click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
}
async function openEditor(protocol) {
  await page.getByRole('link', { name: '上游平台', exact: true }).click()
  const header = page.getByRole('button', { name: new RegExp(`^${protocol.name}`) })
  if (await header.getAttribute('aria-expanded') !== 'true') await header.click()
  await page.getByRole('button', { name: '编辑平台', exact: true }).click()
}
async function screenshot(name) {
  const path = join(artifacts, `${name}.png`)
  await captureNativeWindow(application, page, path)
  screenshots.push(path)
}
async function generation(downstream, upstream, stream, model = upstream.model, label = 'matrix') {
  const path = `/${downstream.prefix}${endpoint(downstream, model, stream)}`
  const beforeRequests = upstreamRequests.length, beforeLogs = (await data()).logs.length
  const headers = { 'Content-Type': 'application/json' }
  const localKey = (await data()).proxy.maskedApiKey
  if (downstream.id === 'anthropic') { headers['x-api-key'] = localKey; headers['anthropic-version'] = '2023-06-01' }
  else if (downstream.id === 'gemini') headers['x-goog-api-key'] = localKey
  else headers.Authorization = `Bearer ${localKey}`
  const response = await fetch(`http://127.0.0.1:${proxyPort}${path}`, { method: 'POST', headers, body: JSON.stringify(requestBody(downstream.id, model, stream)), signal: AbortSignal.timeout(15000) })
  const raw = await response.text()
  assert.equal(response.status, 200, `${label} ${downstream.id} → ${upstream.id}: ${raw}`)
  assert.match(response.headers.get('content-type') || '', stream ? /text\/event-stream/ : /application\/json/)
  const text = answer(upstream.id, model)
  if (stream) assertNativeSSE(downstream.id, raw, model, text)
  else assertNativeJSON(downstream.id, JSON.parse(raw), model, text)
  assert.equal(upstreamRequests.length, beforeRequests + 1, 'Exactly one intended upstream request')
  const observed = upstreamRequests.at(-1)
  assert.equal(observed.protocol, upstream.id); assert.equal(observed.model, model)
  assert.equal(observed.stream, stream || downstream.id !== upstream.id, 'Cross conversions must request a native upstream stream')
  await page.waitForFunction(async (count) => (await window.api.getData()).logs.length > count, beforeLogs)
  const log = (await data()).logs[0]
  assert.equal(log.format, downstream.id); assert.equal(log.upstreamProtocol, upstream.id)
  assert.equal(log.model, model); assert.equal(log.resolvedModel, model); assert.equal(log.statusCode, 200); assert.equal(log.error, null)
  assert.equal(log.platformId, label === 'switched-upstream' ? protocols[2].platformId : upstream.platformId)
  assert.equal(log.path, path); assert.equal(log.stream, stream)
  assert.equal(log.promptTokens, 12); assert.equal(log.completionTokens, 4)
  cases.push({ label, downstream: downstream.id, upstream: upstream.id, model, stream, path, status: response.status, text, logId: log.id })
}

try {
  // Fail before launching an old build which could otherwise read the normal encrypted DB.
  const built = await readFile(join(project, 'out', 'main', 'index.js'), 'utf8')
  assert.match(built, /KEYHIDE_USER_DATA_DIR[\s\S]{0,180}["']data["']/, 'Build lacks database isolation; run npm run build first')
  assert.match(built, /setPath\(["']userData["'],\s*process\.env\.KEYHIDE_USER_DATA_DIR\)/, 'Build lacks Electron profile isolation')
  for (const protocol of protocols) {
    protocol.baseUrl = `http://127.0.0.1:${await listen(createMock(protocol))}${protocol.root}`
  }
  const reservation = createServer()
  proxyPort = await listen(reservation)
  await closeServer(reservation)
  const environment = { ...process.env, KEYHIDE_USER_DATA_DIR: userData }
  delete environment.ELECTRON_RUN_AS_NODE
  delete environment.ELECTRON_RENDERER_URL // Use the actual built renderer, not a preview/development shim.
  const packaged = process.argv[2]
  application = packaged && /Keyhide-Portable-/i.test(packaged)
    ? await launchPortable(resolve(packaged), { cwd: project, env: environment, userData, artifacts, timeout: 60000 })
    : await _electron.launch({ executablePath: packaged ? resolve(packaged) : require('electron'), args: packaged ? [`--user-data-dir=${userData}`] : [project, `--user-data-dir=${userData}`], cwd: project, env: environment, timeout: 60000 })
  page = await application.firstWindow({ timeout: 60000 })
  page.setDefaultTimeout(15000)
  page.on('pageerror', (error) => rendererErrors.push(error.message))
  page.on('console', (message) => { if (message.type() === 'error') rendererErrors.push(message.text()) })
  await page.getByRole('heading', { name: '工作台', exact: true }).waitFor()
  await check('Real Electron has an isolated empty profile', async () => {
    launchInfo = await application.evaluate(({ app }) => ({ version: app.getVersion(), packaged: app.isPackaged, executablePath: process.execPath, userData: app.getPath('userData'), appPath: app.getAppPath(), portableFile: process.env.PORTABLE_EXECUTABLE_FILE || null }))
    assert.equal(launchInfo.userData, userData)
    assert.equal(launchInfo.version, packaged ? projectVersion : sourcePackageVersion)
    assert.equal(launchInfo.packaged, !!packaged)
    if (packaged) {
      assert.match(launchInfo.appPath, /app\.asar$/)
      const { extractFile } = require('@electron/asar')
      assert.equal(extractFile(launchInfo.appPath, join('out', 'main', 'index.js')).toString('utf8'), built, 'Packaged main must match the verified isolated build')
      if (/Keyhide-Portable-/i.test(packaged)) assert.equal(resolve(launchInfo.portableFile || ''), resolve(packaged))
    }
    const initial = await data()
    assert.deepEqual(initial.platforms, []); assert.deepEqual(initial.logs, [])
    assert.equal(initial.proxy.running, false); assert.equal(initial.settings.autoStartProxy, false)
    assert.equal(await page.evaluate(() => typeof window.require), 'undefined')
    const connection = page.getByRole('region', { name: '本地客户端接入信息', exact: true })
    await connection.waitFor({ state: 'visible' })
    assert.equal(await connection.count(), 1)
    assert.equal(await connection.getByRole('radio').count(), 4)
    assert.equal(await connection.locator('.sdk-address-row').count(), 0, 'Dashboard uses one selected address, not four full connection rows')
    const host = initial.proxy.host === '0.0.0.0' ? '127.0.0.1' : initial.proxy.host === '::' ? '::1' : initial.proxy.host
    const base = `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${initial.proxy.port}`
    for (const [label, suffix] of [['Chat Completions', '/chat/v1'], ['Responses', '/responses/v1'], ['Messages', '/claude'], ['Gemini Native', '/gemini']]) {
      await connection.getByRole('radio', { name: label, exact: true }).check()
      assert.equal(await connection.locator('input[type="radio"]:checked').count(), 1)
      assert.equal(await connection.locator('.connection-address-value code').count(), 1)
      assert.equal(await connection.locator('.connection-address-value code').innerText(), `${base}${suffix}`)
      assert.equal(await connection.getByRole('button', { name: / SDK 地址$/ }).count(), 1)
      assert.equal(await connection.getByRole('button', { name: `复制 ${label} SDK 地址`, exact: true }).count(), 1)
    }
    await connection.getByRole('radio', { name: 'Chat Completions', exact: true }).check()
    assert.match(await connection.locator('.credential-row code').innerText(), /^•+$/u)
    assert.equal((await connection.innerText()).includes(initial.proxy.maskedApiKey), false)
    await connection.getByText('Key 仅供本地接入，请勿公开分享。', { exact: true }).waitFor()
    await page.getByText('连接应用、管理上游，随时掌握本地服务的运行情况。', { exact: true }).waitFor()
  })
  // The profile and data IPC are verified above; capture also requires a ready clipboard invoke handler.
  await installClipboardCapture(application, userData)
  await check('Configure all four upstream formats through the real platform editor', async () => {
    await page.getByRole('link', { name: '上游平台', exact: true }).click()
    for (const protocol of protocols) {
      await page.getByRole('button', { name: '添加平台', exact: true }).first().click()
      const select = page.getByLabel('上游接口格式', { exact: true })
      await select.waitFor({ state: 'visible' })
      assert.deepEqual(await select.locator('option').allTextContents(), protocols.map((entry) => entry.label))
      await page.getByLabel('平台名称', { exact: true }).fill(protocol.name)
      await select.selectOption(protocol.id)
      await page.getByLabel('认证方式', { exact: true }).selectOption(protocol.id === 'anthropic' ? 'anthropic' : 'openai')
      await page.getByLabel('上游基础地址', { exact: true }).fill(protocol.baseUrl)
      await page.getByLabel('支持的模型（每行一个，也可用逗号分隔）', { exact: true }).fill(protocol.model)
      await page.getByRole('tab', { name: '密钥管理', exact: true }).click()
      await page.getByLabel('添加 Key（每行一个，支持批量粘贴）', { exact: true }).fill(fakeKey)
      await saveEditor()
      const saved = (await data()).platforms.find((entry) => entry.name === protocol.name)
      assert.equal(saved.upstreamProtocol, protocol.id); assert.equal(saved.baseUrl, protocol.baseUrl)
      assert.deepEqual(saved.models, [protocol.model]); assert.equal(saved.keys[0].key, fakeKey)
      protocol.platformId = saved.id
    }
    assert.equal((await data()).platforms.length, 4)
    const expanded = page.locator('button[aria-expanded="true"][aria-controls^="platform-"]')
    if (await expanded.count()) await expanded.click()
    for (const protocol of protocols) await page.getByRole('heading', { name: protocol.name, exact: true }).waitFor({ state: 'visible' })
    await screenshot('four-upstream-protocols')
  })
  await check('Same-platform model selection and directory filters preserve independent unsaved drafts', async () => {
    const owner = protocols[0], other = protocols[1]
    owner.modelTestBaseline = (await data()).platforms.find((platform) => platform.id === owner.platformId)
    owner.secondaryModel = `${owner.model}-secondary`
    await page.evaluate(({ platform, model }) => window.api.savePlatform({ ...platform, models: [...platform.models, model] }, platform), { platform: owner.modelTestBaseline, model: owner.secondaryModel })
    await refreshDesktopData()
    await resizeNativeWindow(application, page, { width: 1440, height: 900 })
    await page.getByRole('link', { name: '模型目录', exact: true }).click()
    const catalog = page.getByTestId('model-catalog')
    await catalog.getByRole('button', { name: `配置 ${owner.secondaryModel} · ${owner.name}`, exact: true }).waitFor()
    const form = await selectModel(owner)
    await modelPanel().getByRole('heading', { name: '所选模型配置', exact: true }).waitFor()
    const baseline = (await data()).platforms.find((platform) => platform.id === owner.platformId).modelAliases
    const requests = upstreamRequests.length
    await form.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true }).fill('64000')
    await form.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true }).fill('desktop-unsaved-alias')
    await form.getByRole('switch', { name: `${owner.model} 显示原名`, exact: true }).click()
    await form.getByText('未保存', { exact: true }).waitFor()
    const secondary = await selectModel(owner, owner.secondaryModel)
    assert.equal(await page.getByRole('dialog').count(), 0, 'Same-platform selection must not prompt to discard another model draft')
    assert.equal(await secondary.getByLabel(`公开名称（逗号或换行分隔） · ${owner.secondaryModel}`, { exact: true }).inputValue(), '')
    assert.equal(await modelSave(owner.secondaryModel).isDisabled(), true)
    await secondary.getByLabel(`公开名称（逗号或换行分隔） · ${owner.secondaryModel}`, { exact: true }).fill('desktop-secondary-unsaved')
    await page.getByText('2 个模型未保存', { exact: true }).waitFor()
    await page.getByLabel('搜索模型或平台', { exact: true }).fill(other.model)
    await page.getByLabel('所属平台', { exact: true }).selectOption(other.platformId)
    assert.equal(await catalog.locator('[data-catalog-model]').count(), 1)
    assert.equal(await catalog.locator('[data-catalog-model]').getAttribute('data-catalog-model'), other.model)
    assert.equal(await page.getByRole('dialog').count(), 0, 'Directory filters must not prompt to discard editor drafts')
    assert.equal(await secondary.getByLabel('编辑平台', { exact: true }).inputValue(), owner.platformId)
    assert.equal(await secondary.getByLabel(`公开名称（逗号或换行分隔） · ${owner.secondaryModel}`, { exact: true }).inputValue(), 'desktop-secondary-unsaved')
    await modelPanel().getByText('所选模型被当前目录筛选隐藏，配置与草稿仍保留。', { exact: true }).waitFor()
    await page.getByLabel('搜索模型或平台', { exact: true }).fill('no-desktop-model-matches')
    await catalog.getByRole('heading', { name: '没有匹配的模型', exact: true }).waitFor()
    assert.equal(await catalog.locator('[data-catalog-model]').count(), 0)
    assert.equal(await page.locator('form[data-model][data-platform-id]').count(), 1, 'An empty filtered directory must not remove or replace the selected form')
    await page.getByLabel('搜索模型或平台', { exact: true }).fill('')
    await page.getByLabel('所属平台', { exact: true }).selectOption('all')
    await selectModel(owner)
    assert.equal(await form.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true }).inputValue(), '64000')
    assert.equal(await form.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true }).inputValue(), 'desktop-unsaved-alias')
    assert.equal(await form.getByRole('switch', { name: `${owner.model} 显示原名`, exact: true }).getAttribute('aria-checked'), 'false')
    assert.equal(await catalog.getByRole('button', { name: `继续编辑 ${owner.secondaryModel} · ${owner.name}`, exact: true }).count(), 1)
    assert.deepEqual((await data()).platforms.find((platform) => platform.id === owner.platformId).modelAliases, baseline)
    assert.equal(upstreamRequests.length, requests)
  })
  await check('Canceling either cross-platform selection path retains owner identity and all drafts', async () => {
    const owner = protocols[0], other = protocols[1]
    const form = modelForm(owner)
    const before = await data()
    for (const select of [
      () => form.getByLabel('编辑平台', { exact: true }).selectOption(other.platformId),
      () => page.getByTestId('model-catalog').getByRole('button', { name: `配置 ${other.model} · ${other.name}`, exact: true }).click()
    ]) {
      await select()
      const dialog = page.getByRole('dialog', { name: '切换平台前放弃修改？', exact: true })
      await dialog.waitFor()
      await dialog.getByRole('button', { name: '取消', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(await form.getByLabel('编辑平台', { exact: true }).inputValue(), owner.platformId)
      assert.equal(await form.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true }).inputValue(), '64000')
      assert.equal(await form.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true }).inputValue(), 'desktop-unsaved-alias')
      assert.equal(await form.getByRole('switch', { name: `${owner.model} 显示原名`, exact: true }).getAttribute('aria-checked'), 'false')
      assert.equal(await page.getByTestId('model-catalog').getByRole('button', { name: `继续编辑 ${owner.secondaryModel} · ${owner.name}`, exact: true }).count(), 1)
      assert.deepEqual((await data()).platforms, before.platforms)
    }
  })
  await check('Narrow model drawer close and reopen retain selection and independent drafts without saving', async () => {
    const owner = protocols[0], before = await data(), requests = upstreamRequests.length
    const originalWindow = (await assertNativeWindow(application, page)).native
    const originalContent = originalWindow.content
    try {
      await resizeNativeWindow(application, page, { width: 768, height: Math.min(1024, originalWindow.workArea.height - 16) })
      const drawer = page.getByRole('dialog', { name: '所选模型配置', exact: true })
      await drawer.waitFor({ state: 'visible' })
      assert.equal(await modelPanel().count(), 1)
      assert.equal(await page.locator('form[data-model][data-platform-id]').count(), 1)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'Model directory must not overflow a narrow desktop viewport')
      for (const close of [() => drawer.getByRole('button', { name: '关闭对话框', exact: true }).click(), () => page.keyboard.press('Escape')]) {
        await close()
        await drawer.waitFor({ state: 'hidden' })
        assert.equal(await modelPanel().count(), 0)
        assert.equal(await page.getByRole('dialog').count(), 0, 'Closing the configuration drawer must not discard or prompt for drafts')
        await page.getByRole('button', { name: `配置所选模型 ${owner.model} · ${owner.name}`, exact: true }).click()
        await drawer.waitFor({ state: 'visible' })
        const form = modelForm(owner)
        assert.equal(await modelPanel().count(), 1)
        assert.equal(await page.locator('form[data-model][data-platform-id]').count(), 1)
        assert.equal(await form.getByLabel('编辑平台', { exact: true }).inputValue(), owner.platformId)
        assert.equal(await form.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true }).inputValue(), '64000')
        assert.equal(await form.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true }).inputValue(), 'desktop-unsaved-alias')
        assert.equal(await form.getByRole('switch', { name: `${owner.model} 显示原名`, exact: true }).getAttribute('aria-checked'), 'false')
        assert.equal(await modelSave(owner.model).isDisabled(), false)
      }
      await screenshot('model-narrow-drawer-draft')
    } finally { await resizeNativeWindow(application, page, { width: originalContent.width, height: originalContent.height }) }
    assert.deepEqual((await data()).platforms, before.platforms)
    assert.equal(upstreamRequests.length, requests)
  })
  await check('Canceling page leave with the narrow drawer closed preserves drafts; undo is per model', async () => {
    const owner = protocols[0], before = await data(), requests = upstreamRequests.length
    const originalWindow = (await assertNativeWindow(application, page)).native
    const originalContent = originalWindow.content
    try {
      await resizeNativeWindow(application, page, { width: 768, height: Math.min(1024, originalWindow.workArea.height - 16) })
      const drawer = page.getByRole('dialog', { name: '所选模型配置', exact: true })
      await drawer.waitFor()
      await drawer.getByRole('button', { name: '关闭对话框', exact: true }).click()
      await drawer.waitFor({ state: 'hidden' })
      await page.getByRole('link', { name: '代理服务', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '离开前放弃修改？', exact: true })
      await dialog.waitFor()
      await dialog.getByRole('button', { name: '取消', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      await page.getByRole('heading', { name: '模型目录', exact: true }).waitFor()
      assert.equal(await modelPanel().count(), 0, 'Canceling navigation must not implicitly reopen the closed drawer')
      await page.getByRole('button', { name: `配置所选模型 ${owner.model} · ${owner.name}`, exact: true }).click()
      await drawer.waitFor()
      const form = modelForm(owner)
      assert.equal(await form.getByLabel('编辑平台', { exact: true }).inputValue(), owner.platformId)
      assert.equal(await form.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true }).inputValue(), '64000')
      assert.equal(await form.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true }).inputValue(), 'desktop-unsaved-alias')
      assert.equal(await form.getByRole('switch', { name: `${owner.model} 显示原名`, exact: true }).getAttribute('aria-checked'), 'false')
      assert.deepEqual((await data()).platforms, before.platforms)
      await modelUndo(owner.model).click()
      await drawer.getByText('当前模型配置已保存', { exact: true }).waitFor()
      assert.equal(await form.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true }).inputValue(), '')
      assert.equal(await form.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true }).inputValue(), '')
      assert.equal(await form.getByRole('switch', { name: `${owner.model} 显示原名`, exact: true }).getAttribute('aria-checked'), 'true')
      assert.equal(await modelSave(owner.model).isDisabled(), true)
      assert.equal(await modelUndo(owner.model).isDisabled(), true)
      await drawer.getByRole('button', { name: '关闭对话框', exact: true }).click()
      await drawer.waitFor({ state: 'hidden' })
      const secondary = await selectModel(owner, owner.secondaryModel)
      assert.equal(await secondary.getByLabel(`公开名称（逗号或换行分隔） · ${owner.secondaryModel}`, { exact: true }).inputValue(), 'desktop-secondary-unsaved')
      await modelUndo(owner.secondaryModel).click()
      await drawer.getByText('当前模型配置已保存', { exact: true }).waitFor()
      await drawer.getByRole('button', { name: '关闭对话框', exact: true }).click()
      await drawer.waitFor({ state: 'hidden' })
    } finally { await resizeNativeWindow(application, page, { width: originalContent.width, height: originalContent.height }) }
    await selectModel(owner)
    assert.deepEqual((await data()).platforms, before.platforms)
    assert.equal(upstreamRequests.length, requests)
  })
  await check('Model save conflicts preserve first-edit snapshots after all three fields externally refresh', async () => {
    const owner = protocols[0]
    const baseline = (await data()).platforms.find((platform) => platform.id === owner.platformId)
    const form = await selectModel(owner)
    const requests = upstreamRequests.length
    for (const [field, newer, message] of [
      ['aliases', { aliases: ['newer-alias'], showOriginal: true, maxContextTokens: null }, '别名已被其他操作修改'],
      ['showOriginal', { aliases: [], showOriginal: false, maxContextTokens: null }, '显示原名设置已被其他操作修改'],
      ['maxContextTokens', { aliases: [], showOriginal: true, maxContextTokens: 32000 }, '上下文设置已被其他操作修改']
    ]) {
      await form.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true }).fill('draft-alias\ndraft-second')
      await form.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true }).fill('64000')
      await page.evaluate((update) => window.api.saveModelAliases(update), { platformId: owner.platformId, model: owner.model, ...newer })
      const latest = (await data()).platforms.find((platform) => platform.id === owner.platformId)
      await page.evaluate(({ platform, original }) => window.api.savePlatform(platform, original), { platform: { ...latest, name: `${owner.name} · ${field} conflict` }, original: latest })
      const renamed = (await data()).platforms.find((platform) => platform.id === owner.platformId)
      await refreshDesktopData()
      await page.waitForFunction(({ id, name }) => Array.from(document.querySelectorAll('select option')).some((option) => option.value === id && option.textContent === name), { id: owner.platformId, name: renamed.name })
      await form.getByText('已保存配置在编辑期间发生变化', { exact: true }).waitFor()
      // A refreshed store must not replace any of the three pre-edit expected snapshots.
      await modelSave(owner.model).click()
      await form.getByRole('alert').filter({ hasText: message }).waitFor()
      assert.equal(await form.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true }).inputValue(), 'draft-alias\ndraft-second')
      assert.equal(await form.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true }).inputValue(), '64000')
      assert.equal(await form.getByRole('switch', { name: `${owner.model} 显示原名`, exact: true }).getAttribute('aria-checked'), 'true')
      assert.equal(await modelSave(owner.model).isDisabled(), false)
      assert.deepEqual((await data()).platforms.find((platform) => platform.id === owner.platformId), renamed)
      await screenshot(`model-${field}-conflict`)
      await modelUndo(owner.model).click()
      await page.evaluate(({ platform, original }) => window.api.savePlatform(platform, original), { platform: baseline, original: renamed })
      await refreshDesktopData()
      await page.waitForFunction(({ id, name }) => Array.from(document.querySelectorAll('select option')).some((option) => option.value === id && option.textContent === name), { id: owner.platformId, name: owner.name })
      assert.equal(await form.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true }).inputValue(), '')
      assert.equal(await modelSave(owner.model).isDisabled(), true)
    }
    assert.equal(upstreamRequests.length, requests, 'Model save conflicts must not send upstream traffic')
  })
  await check('An actual main-process IPC save rejection retains the complete draft and permits explicit retry', async () => {
    const owner = protocols[0], form = await selectModel(owner)
    const baseline = (await data()).platforms.find((platform) => platform.id === owner.platformId)
    const requests = upstreamRequests.length, message = 'protocol-desktop: isolated model save rejection'
    await form.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true }).fill('ipc-rejected-draft\nipc-rejected-second')
    await form.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true }).fill('64000')
    await form.getByRole('switch', { name: `${owner.model} 显示原名`, exact: true }).click()
    // Fault only this isolated Electron instance's real invoke handler, never a renderer/API shim.
    const installed = await application.evaluate(({ ipcMain }, target) => {
      const handler = ipcMain._invokeHandlers?.get('save-model-aliases')
      if (typeof handler !== 'function' || globalThis.__keyhideDesktopModelIpcFault) return false
      const fault = { handler, target, calls: [] }
      globalThis.__keyhideDesktopModelIpcFault = fault
      ipcMain.removeHandler('save-model-aliases')
      ipcMain.handle('save-model-aliases', (event, update) => {
        if (update?.platformId === target.platformId && update.model === target.model) {
          fault.calls.push(structuredClone(update))
          throw new Error(target.message)
        }
        return handler(event, update)
      })
      return true
    }, { platformId: owner.platformId, model: owner.model, message })
    assert.equal(installed, true, 'Electron must expose the registered invoke handler for the isolated IPC fault fixture')
    let rejectedCalls
    try {
      await modelSave(owner.model).click()
      await form.getByRole('alert').filter({ hasText: message }).waitFor()
      assert.equal(await form.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true }).inputValue(), 'ipc-rejected-draft\nipc-rejected-second')
      assert.equal(await form.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true }).inputValue(), '64000')
      assert.equal(await form.getByRole('switch', { name: `${owner.model} 显示原名`, exact: true }).getAttribute('aria-checked'), 'false')
      assert.equal(await modelSave(owner.model).isDisabled(), false)
      assert.equal(await modelUndo(owner.model).isDisabled(), false)
      assert.equal(await form.locator('.model-save-result').count(), 0, 'A rejected IPC write must not be presented as saved')
      assert.deepEqual((await data()).platforms.find((platform) => platform.id === owner.platformId), baseline)
      await screenshot('model-ipc-save-rejected')
    } finally {
      rejectedCalls = await application.evaluate(({ ipcMain }) => {
        const fault = globalThis.__keyhideDesktopModelIpcFault
        if (!fault) throw new Error('Isolated IPC fixture was lost')
        ipcMain.removeHandler('save-model-aliases')
        ipcMain.handle('save-model-aliases', fault.handler)
        delete globalThis.__keyhideDesktopModelIpcFault
        return fault.calls
      })
    }
    assert.deepEqual(rejectedCalls, [{ platformId: owner.platformId, model: owner.model, aliases: ['ipc-rejected-draft', 'ipc-rejected-second'], showOriginal: false, maxContextTokens: 64000, expectedAliases: [], expectedShowOriginal: true, expectedMaxContextTokens: null }])
    await modelSave(owner.model).click()
    await form.getByText(`已保存 ${owner.model} 的配置。`, { exact: true }).waitFor()
    assert.equal(await modelSave(owner.model).isDisabled(), true)
    const saved = (await data()).platforms.find((platform) => platform.id === owner.platformId)
    assert.deepEqual(saved.modelAliases.find((entry) => entry.model === owner.model).aliases, ['ipc-rejected-draft', 'ipc-rejected-second'])
    await page.evaluate(({ platform, original }) => window.api.savePlatform(platform, original), { platform: baseline, original: saved })
    await refreshDesktopData()
    await page.waitForFunction((model) => Array.from(document.querySelectorAll('textarea')).some((element) => element.closest('form')?.dataset.model === model && element.value === ''), owner.model)
    assert.equal(await form.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true }).inputValue(), '')
    assert.equal(await form.getByRole('switch', { name: `${owner.model} 显示原名`, exact: true }).getAttribute('aria-checked'), 'true')
    assert.equal(upstreamRequests.length, requests, 'IPC failure and retry must not send upstream traffic')
  })
  await check('Missing models retain disabled input and drafts through restoration and per-model discard', async () => {
    const owner = protocols[0], form = await selectModel(owner)
    const baseline = (await data()).platforms.find((platform) => platform.id === owner.platformId)
    const requests = upstreamRequests.length
    const aliases = form.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true })
    const context = form.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true })
    const original = form.getByRole('switch', { name: `${owner.model} 显示原名`, exact: true })
    await aliases.fill('missing-model-draft')
    await context.fill('64000')
    await original.click()
    const secondary = await selectModel(owner, owner.secondaryModel)
    await secondary.getByLabel(`公开名称（逗号或换行分隔） · ${owner.secondaryModel}`, { exact: true }).fill('missing-model-neighbor-draft')
    await selectModel(owner)
    let missing
    for (const iteration of [0, 1]) {
      const latest = (await data()).platforms.find((platform) => platform.id === owner.platformId)
      await page.evaluate(({ platform, model }) => window.api.savePlatform({ ...platform, models: platform.models.filter((name) => name !== model) }, platform), { platform: latest, model: owner.model })
      missing = (await data()).platforms.find((platform) => platform.id === owner.platformId)
      await refreshDesktopData()
      await form.getByRole('alert').filter({ hasText: '真实模型或平台已不在目录中' }).waitFor()
      assert.equal(await modelPanel().count(), 1)
      assert.equal(await page.locator('form[data-model][data-platform-id]').count(), 1)
      assert.equal(await form.getAttribute('data-platform-id'), owner.platformId)
      assert.equal(await aliases.inputValue(), 'missing-model-draft')
      assert.equal(await context.inputValue(), '64000')
      assert.equal(await original.getAttribute('aria-checked'), 'false')
      assert.equal(await aliases.isDisabled(), true)
      assert.equal(await context.isDisabled(), true)
      assert.equal(await original.isDisabled(), true)
      assert.equal(await modelSave(owner.model).isDisabled(), true, 'Missing models cannot save or be implicitly rebound to another model')
      assert.equal(await modelUndo(owner.model).isDisabled(), false)
      assert.equal(await page.getByTestId('model-catalog').locator(`[data-catalog-model="${owner.model}"][data-platform-id="${owner.platformId}"]`).count(), 0)
      assert.deepEqual((await data()).platforms.find((platform) => platform.id === owner.platformId), missing)
      if (iteration === 0) {
        await screenshot('missing-model-retained-draft')
        await page.evaluate(({ platform, previous }) => window.api.savePlatform(platform, previous), { platform: baseline, previous: missing })
        await refreshDesktopData()
        await form.getByRole('alert').filter({ hasText: '真实模型或平台已不在目录中' }).waitFor({ state: 'hidden' })
        assert.equal(await aliases.inputValue(), 'missing-model-draft')
        assert.equal(await context.inputValue(), '64000')
        assert.equal(await original.getAttribute('aria-checked'), 'false')
        assert.equal(await aliases.isDisabled(), false)
        assert.equal(await context.isDisabled(), false)
        assert.equal(await original.isDisabled(), false)
        assert.equal(await modelSave(owner.model).isDisabled(), false, 'Restoring the same real model must restore the retained draft, not save it')
        assert.deepEqual((await data()).platforms.find((platform) => platform.id === owner.platformId).modelAliases, baseline.modelAliases)
      }
    }
    const tray = page.getByRole('region', { name: '未保存的模型草稿', exact: true })
    const discard = tray.getByRole('button', { name: `撤销 ${owner.model} 的草稿 · ${owner.name}`, exact: true })
    await discard.click()
    await discard.waitFor({ state: 'hidden' })
    assert.equal(await aliases.inputValue(), '')
    assert.equal(await context.inputValue(), '')
    assert.equal(await original.getAttribute('aria-checked'), 'true')
    assert.equal(await modelSave(owner.model).isDisabled(), true)
    assert.equal(await tray.getByRole('button', { name: `继续编辑 ${owner.secondaryModel} · ${owner.name}`, exact: true }).count(), 1, 'Discard removes only the missing model draft')
    assert.deepEqual((await data()).platforms.find((platform) => platform.id === owner.platformId), missing)
    await page.evaluate(({ platform, previous }) => window.api.savePlatform(platform, previous), { platform: baseline, previous: missing })
    await refreshDesktopData()
    await form.getByRole('alert').filter({ hasText: '真实模型或平台已不在目录中' }).waitFor({ state: 'hidden' })
    assert.equal(await aliases.inputValue(), '')
    assert.equal(await aliases.isDisabled(), false)
    assert.equal(await modelSave(owner.model).isDisabled(), true)
    await selectModel(owner, owner.secondaryModel)
    assert.equal(await secondary.getByLabel(`公开名称（逗号或换行分隔） · ${owner.secondaryModel}`, { exact: true }).inputValue(), 'missing-model-neighbor-draft')
    await modelUndo(owner.secondaryModel).click()
    await selectModel(owner)
    assert.equal(upstreamRequests.length, requests)
  })
  await check('External deletion of a synthetic duplicate-model owner never rebinds the selected draft', async () => {
    const owner = protocols[0], before = await data(), requests = upstreamRequests.length
    const fixture = await page.evaluate(async (model) => {
      const platform = await window.extraApi.createPlatform()
      return window.api.savePlatform({ ...platform, name: '本地测试 · 重复模型所属平台', baseUrl: 'http://127.0.0.1:1/v1', enabled: false, keys: [], models: [model] })
    }, owner.model)
    const duplicate = { platformId: fixture.id, name: fixture.name, model: owner.model }
    try {
      await refreshDesktopData()
      const availableFilter = page.getByLabel('仅可用平台', { exact: true })
      if (await availableFilter.isChecked()) await availableFilter.click()
      await page.waitForFunction(() => !document.querySelector('.model-availability-filter input').checked)
      const form = await selectModel(duplicate)
      const aliases = form.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true })
      const context = form.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true })
      const original = form.getByRole('switch', { name: `${owner.model} 显示原名`, exact: true })
      await aliases.fill('deleted-owner-draft')
      await context.fill('32000')
      await original.click()
      await page.evaluate((id) => window.api.deletePlatform(id), fixture.id)
      await refreshDesktopData()
      await form.getByRole('alert').filter({ hasText: '真实模型或平台已不在目录中' }).waitFor()
      assert.equal(await modelPanel().count(), 1)
      assert.equal(await page.locator('form[data-model][data-platform-id]').count(), 1)
      assert.equal(await form.getByLabel('编辑平台', { exact: true }).inputValue(), fixture.id)
      assert.equal(await form.getAttribute('data-model'), owner.model)
      assert.equal(await modelForm(owner).count(), 0, 'The duplicate real-model name must not select the surviving different owner')
      assert.equal(await aliases.inputValue(), 'deleted-owner-draft')
      assert.equal(await context.inputValue(), '32000')
      assert.equal(await original.getAttribute('aria-checked'), 'false')
      assert.equal(await aliases.isDisabled(), true)
      assert.equal(await context.isDisabled(), true)
      assert.equal(await original.isDisabled(), true)
      assert.equal(await modelSave(owner.model).isDisabled(), true)
      assert.equal(await page.getByTestId('model-catalog').getByRole('button', { name: `配置 ${owner.model} · ${owner.name}`, exact: true }).count(), 1)
      assert.deepEqual((await data()).platforms, before.platforms)
      await screenshot('model-deleted-owner-no-rebinding')
      await page.evaluate((platform) => window.api.savePlatform(platform), fixture)
      await refreshDesktopData()
      await form.getByRole('alert').filter({ hasText: '真实模型或平台已不在目录中' }).waitFor({ state: 'hidden' })
      assert.equal(await form.getByLabel('编辑平台', { exact: true }).inputValue(), fixture.id)
      assert.equal(await aliases.inputValue(), 'deleted-owner-draft')
      assert.equal(await context.inputValue(), '32000')
      assert.equal(await original.getAttribute('aria-checked'), 'false')
      assert.equal(await aliases.isDisabled(), false)
      assert.equal(await context.isDisabled(), false)
      assert.equal(await original.isDisabled(), false)
      assert.equal(await modelSave(owner.model).isDisabled(), false)
      await modelUndo(owner.model).click()
      await modelPanel().getByText('当前模型配置已保存', { exact: true }).waitFor()
    } finally {
      await page.evaluate((id) => window.api.deletePlatform(id), fixture.id)
      await refreshDesktopData()
    }
    const availableFilter = page.getByLabel('仅可用平台', { exact: true })
    if (!await availableFilter.isChecked()) await availableFilter.click()
    await page.waitForFunction(() => document.querySelector('.model-availability-filter input').checked)
    await selectModel(owner)
    assert.deepEqual((await data()).platforms, before.platforms)
    assert.equal(upstreamRequests.length, requests, 'Synthetic deletion, restoration and discard must not contact any provider')
    // Remove the same-platform draft fixture before the original 16 JSON / 16 SSE matrix.
    const current = (await data()).platforms.find((platform) => platform.id === owner.platformId)
    await page.evaluate(({ platform, previous }) => window.api.savePlatform(platform, previous), { platform: owner.modelTestBaseline, previous: current })
    await refreshDesktopData()
    await page.getByTestId('model-catalog').getByRole('button', { name: `配置 ${owner.secondaryModel} · ${owner.name}`, exact: true }).waitFor({ state: 'hidden' })
    assert.deepEqual((await data()).platforms.find((platform) => platform.id === owner.platformId).models, [owner.model])
    assert.equal((await data()).platforms.length, 4)
  })
  await check('Save loopback proxy configuration and start through UI', async () => {
    await page.getByRole('link', { name: '代理服务', exact: true }).click()
    await page.getByRole('tab', { name: /^服务设置/ }).click()
    await page.getByLabel('监听地址', { exact: true }).fill('127.0.0.1')
    await page.getByLabel('监听端口', { exact: true }).fill(String(proxyPort))
    await page.getByLabel('上游超时（秒）', { exact: true }).fill('10')
    await page.getByRole('button', { name: '保存配置', exact: true }).click()
    await page.getByText('代理配置已保存', { exact: true }).waitFor()
    await page.getByRole('button', { name: '启动服务', exact: true }).click()
    await page.getByRole('button', { name: '停止服务', exact: true }).waitFor()
    assert.equal((await data()).proxy.running, true)
    await page.getByRole('tab', { name: '应用接入', exact: true }).click()
    const connection = page.getByRole('region', { name: '本地客户端接入信息', exact: true })
    await connection.waitFor({ state: 'visible' })
    assert.equal(await connection.locator('.sdk-address-row').count(), 4, 'The Proxy page retains all four default SDK connection rows')
    assert.equal(await connection.locator('.connection-address-value').count(), 0, 'Compact dashboard connection layout must not replace Proxy connection details')
    for (const suffix of ['/chat/v1', '/responses/v1', '/claude', '/gemini']) assert.equal(await page.getByText(`http://127.0.0.1:${proxyPort}${suffix}`, { exact: true }).count(), 1)
    await page.getByText('下游接口与上游接口可不同。Keyhide 转换公共能力；供应商专属功能请使用同协议原生入口，不支持的关键参数会明确报错。', { exact: true }).waitFor()
    await screenshot('four-downstream-addresses')
    const originalWindow = (await assertNativeWindow(application, page)).native
    const originalContent = originalWindow.content
    try {
      await resizeNativeWindow(application, page, { width: 768, height: Math.min(1024, originalWindow.workArea.height - 16) })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'Proxy page must not overflow a narrow desktop viewport')
      await screenshot('proxy-narrow')
    } finally { await resizeNativeWindow(application, page, { width: originalContent.width, height: originalContent.height }) }
  })
  await check('Proxy decimal timeout accepts exact milliseconds and rejects finer precision', async () => {
    await page.getByRole('tab', { name: /^服务设置/ }).click()
    const input = page.getByLabel('上游超时（秒）', { exact: true })
    assert.equal(await input.getAttribute('step'), '0.001')
    for (const [seconds, milliseconds] of [['16.1', 16100], ['64.1', 64100], ['16.101', 16101]]) {
      await input.fill(seconds)
      await page.getByRole('button', { name: '保存配置', exact: true }).click()
      await page.waitForFunction(async (value) => (await window.api.getData()).proxy.timeout === value, milliseconds)
      await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some((button) => button.textContent === '保存配置' && button.disabled))
      assert.equal(await input.inputValue(), seconds)
      assert.equal(await page.getByRole('button', { name: '保存配置', exact: true }).isDisabled(), true)
    }
    const baseline = (await data()).proxy
    for (const seconds of ['16.1001', '64.1001', '0.099', '3600.001']) {
      await input.fill(seconds)
      await page.getByRole('button', { name: '保存配置', exact: true }).click()
      await page.getByText('超时必须在 0.1–3600 秒之间，最多 3 位小数（毫秒精度）', { exact: true }).waitFor()
      assert.equal(await input.getAttribute('aria-invalid'), 'true')
      assert.deepEqual((await data()).proxy, baseline)
    }
    await page.getByRole('button', { name: '撤销修改', exact: true }).click()
    assert.equal(await input.inputValue(), '16.101')
  })
  await check('Four SDK clipboard addresses and native request examples retain protocol identity', async () => {
    await page.getByRole('tab', { name: '应用接入', exact: true }).click()
    const connection = page.getByRole('region', { name: '本地客户端接入信息', exact: true })
    await connection.waitFor({ state: 'visible' })
    const model = await connection.locator('.connection-model code').innerText()
    await page.getByRole('tab', { name: '调用示例与指引', exact: true }).click()
    const examples = await openDisclosure('request-example-details')
    const before = upstreamRequests.length, key = (await data()).proxy.maskedApiKey
    for (const [id, label, suffix, path, field, auth] of [
      ['openai-chat', 'Chat Completions', '/chat/v1', '/chat/v1/chat/completions', 'messages', 'Authorization: Bearer'],
      ['openai-responses', 'Responses', '/responses/v1', '/responses/v1/responses', 'input', 'Authorization: Bearer'],
      ['anthropic', 'Messages', '/claude', '/claude/v1/messages', 'messages', 'x-api-key:'],
      ['gemini', 'Gemini Native', '/gemini', `/gemini/v1beta/models/${encodeURIComponent(model)}:generateContent`, 'contents', 'x-goog-api-key:']
    ]) {
      await page.getByRole('tab', { name: '应用接入', exact: true }).click()
      const radio = connection.getByRole('radio', { name: label, exact: true })
      assert.equal(await radio.getAttribute('type'), 'radio')
      await radio.check()
      assert.equal(await radio.isChecked(), true)
      assert.equal(await connection.locator('input[type="radio"]:checked').count(), 1)
      assert.equal(await examples.getByLabel('示例请求格式', { exact: true }).inputValue(), id)
      const snippet = await examples.locator('pre').innerText()
      assert(snippet.includes(`http://127.0.0.1:${proxyPort}${path}`), `${id}: incorrect endpoint`)
      assert(snippet.includes(`${auth} YOUR_KEYHIDE_KEY`), `${id}: incorrect native authentication`)
      assert(snippet.includes(`"${field}"`), `${id}: incorrect body shape`)
      assert.equal(snippet.includes(key), false, 'Examples must not expose the local key')
      if (id === 'openai-responses') {
        assert.equal(snippet.includes('/chat/completions'), false)
        assert.equal(snippet.includes('"messages"'), false)
      }
      if (id === 'gemini') assert.equal(snippet.includes('"model"'), false)
      await assertClipboardCopy(connection, `复制 ${label} SDK 地址`, `http://127.0.0.1:${proxyPort}${suffix}`)
      if (id === 'openai-responses') {
        const warning = connection.getByRole('note')
        await warning.getByText('Responses 必须调用', { exact: false }).waitFor()
        assert((await warning.innerText()).includes('完整 URL 模式'))
        await assertClipboardCopy(connection, '复制 Responses 完整端点', `http://127.0.0.1:${proxyPort}${path}`)
      } else assert.equal(await connection.getByRole('button', { name: '复制 Responses 完整端点', exact: true }).count(), 0)
    }
    await page.getByRole('tab', { name: '调用示例与指引', exact: true }).click()
    await examples.getByLabel('示例请求格式', { exact: true }).selectOption('openai-responses')
    await page.getByRole('tab', { name: '应用接入', exact: true }).click()
    assert.equal(await connection.getByRole('radio', { name: 'Responses', exact: true }).isChecked(), true)
    assert.equal(await connection.locator('.sdk-endpoint-hint code').innerText(), '/responses/v1/responses')
    await page.getByRole('tab', { name: '调用示例与指引', exact: true }).click()
    await examples.getByRole('switch', { name: '流式示例', exact: true }).click()
    assert((await examples.locator('pre').innerText()).includes('"stream": true'))
    await assertClipboardCopy(examples, '复制示例', await examples.locator('pre').innerText())
    await page.getByRole('tab', { name: '应用接入', exact: true }).click()
    assert.match(await connection.locator('.credential-row code').innerText(), /^•+$/u)
    assert.equal((await connection.innerText()).includes(key), false)
    await assertClipboardCopy(connection, '复制本地接入 Key', key)
    assert.match(await connection.locator('.credential-row code').innerText(), /^•+$/u)
    await connection.getByRole('button', { name: '显示接入 Key', exact: true }).click()
    assert.equal(await connection.locator('.credential-row code').innerText(), key)
    await connection.getByRole('button', { name: '隐藏接入 Key', exact: true }).click()
    assert.match(await connection.locator('.credential-row code').innerText(), /^•+$/u)
    assert.equal(upstreamRequests.length, before, 'Connection actions must not send generation requests')
    await page.getByRole('tab', { name: '调用示例与指引', exact: true }).click()
    await examples.getByRole('switch', { name: '流式示例', exact: true }).click()
    await examples.locator('summary').click()
  })
  await check('Authentication failures use the client protocol envelope and never hit upstream', async () => {
    const requests = upstreamRequests.length
    const before = await data()
    const keyCounts = before.platforms.map((platform) => platform.keys.map((key) => [key.requestCount, key.quotaUsed]))
    for (const protocol of protocols) for (const credential of ['missing', 'wrong']) {
      const path = `/${protocol.prefix}${endpoint(protocol, protocol.model, false)}`
      const headers = { 'Content-Type': 'application/json' }
      if (credential === 'wrong') {
        const auth = protocol.id === 'anthropic' ? 'x-api-key' : protocol.id === 'gemini' ? 'x-goog-api-key' : 'authorization'
        headers[auth] = auth === 'authorization' ? 'Bearer invalid-local-test-key' : 'invalid-local-test-key'
      }
      const beforeLogId = (await data()).logs[0]?.id
      const result = await fetch(`http://127.0.0.1:${proxyPort}${path}`, { method: 'POST', headers, body: JSON.stringify(requestBody(protocol.id, protocol.model, false)), signal: AbortSignal.timeout(10000) })
      assert.equal(result.status, 401)
      assert.match(result.headers.get('content-type') || '', /application\/json/)
      const error = await result.json()
      assert.equal(error.error.message, 'Invalid API key')
      if (protocol.id === 'gemini') {
        assert.equal(error.error.code, 401)
        assert.equal(error.error.status, 'UNAUTHENTICATED')
        assert.equal(error.error.type, undefined)
      } else {
        assert.equal(error.error.type, 'authentication_error')
        assert.equal(error.type, protocol.id === 'anthropic' ? 'error' : undefined)
      }
      await page.waitForFunction(async ({ beforeLogId, path }) => { const log = (await window.api.getData()).logs[0]; return log?.id !== beforeLogId && log?.path === path }, { beforeLogId, path })
      const log = (await data()).logs[0]
      assert.equal(log.format, protocol.id)
      assert.equal(log.statusCode, 401)
      assert.equal(log.platformId, '')
      assert.equal(log.upstreamProtocol, undefined)
      assert.equal(log.promptTokens + log.completionTokens, 0)
    }
    assert.equal(upstreamRequests.length, requests)
    assert.deepEqual((await data()).platforms.map((platform) => platform.keys.map((key) => [key.requestCount, key.quotaUsed])), keyCounts)
  })
  await check('Streaming and mismatched namespace auth failures still use actual client format', async () => {
    const requests = upstreamRequests.length
    for (const protocol of protocols) {
      const path = `/${protocol.prefix}${endpoint(protocol, protocol.model, true)}`
      const beforeLogId = (await data()).logs[0]?.id
      const response = await fetch(`http://127.0.0.1:${proxyPort}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(requestBody(protocol.id, protocol.model, true)), signal: AbortSignal.timeout(10000) })
      assert.equal(response.status, 401)
      assert.match(response.headers.get('content-type') || '', /application\/json/)
      const body = await response.json()
      assert.equal(body.error.message, 'Invalid API key')
      if (protocol.id === 'gemini') assert.equal(body.error.status, 'UNAUTHENTICATED')
      else assert.equal(body.error.type, 'authentication_error')
      await page.waitForFunction(async ({ path, beforeLogId }) => { const log = (await window.api.getData()).logs[0]; return log?.path === path && log.id !== beforeLogId }, { path, beforeLogId })
      assert.equal((await data()).logs[0].format, protocol.id)
    }
    // The endpoint wins over a Responses namespace even for an early auth failure.
    const path = '/responses/v1/chat/completions'
    const beforeLogId = (await data()).logs[0]?.id
    const response = await fetch(`http://127.0.0.1:${proxyPort}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(requestBody('openai-chat', protocols[2].model, false)), signal: AbortSignal.timeout(10000) })
    assert.equal(response.status, 401)
    assert.equal((await response.json()).error.type, 'authentication_error')
    await page.waitForFunction(async ({ path, beforeLogId }) => { const log = (await window.api.getData()).logs[0]; return log?.path === path && log.id !== beforeLogId }, { path, beforeLogId })
    assert.equal((await data()).logs[0].format, 'openai-chat')
    assert.equal(upstreamRequests.length, requests)
  })
  for (const stream of [false, true]) {
    for (const upstream of protocols) for (const downstream of protocols) {
      await check(`${stream ? 'SSE' : 'JSON'} ${downstream.id} → ${upstream.id}`, () => generation(downstream, upstream, stream))
    }
  }
  await check('Responses namespace with a Chat endpoint logs CLIENT Chat and UPSTREAM Responses', async () => {
    const owner = protocols[2], path = '/responses/v1/chat/completions'
    const beforeRequests = upstreamRequests.length, beforeLogId = (await data()).logs[0]?.id
    const result = await fetch(`http://127.0.0.1:${proxyPort}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${(await data()).proxy.maskedApiKey}` }, body: JSON.stringify(requestBody('openai-chat', owner.model, false)), signal: AbortSignal.timeout(15000) })
    assert.equal(result.status, 200)
    assertNativeJSON('openai-chat', await result.json(), owner.model, answer(owner.id, owner.model))
    assert.equal(upstreamRequests.length, beforeRequests + 1)
    assert.equal(upstreamRequests.at(-1).protocol, 'openai-responses')
    await page.waitForFunction(async ({ path, beforeLogId }) => { const log = (await window.api.getData()).logs[0]; return log?.path === path && log.id !== beforeLogId }, { path, beforeLogId })
    const log = (await data()).logs[0]
    assert.equal(log.format, 'openai-chat')
    assert.equal(log.upstreamProtocol, 'openai-responses')
    assert.equal(log.platformId, owner.platformId)
    await page.getByRole('link', { name: '请求日志', exact: true }).click()
    const row = page.locator('tbody tr').filter({ has: page.getByRole('button', { name: new RegExp(`^查看 ${owner.model} `) }) }).first()
    const identities = row.locator('td').nth(3)
    await identities.getByText('客户端', { exact: true }).locator('..').getByText('Chat', { exact: true }).waitFor()
    await identities.getByText('上游', { exact: true }).locator('..').getByText('Responses', { exact: true }).waitFor()
    await identities.getByText('入口与请求格式不一致', { exact: true }).waitFor()
    await row.getByRole('button', { name: new RegExp(`^查看 ${owner.model} `) }).click()
    const dialog = page.getByRole('dialog', { name: '请求详情', exact: true })
    await dialog.getByText('下游协议', { exact: true }).locator('..').getByText('OpenAI Chat Completions', { exact: true }).waitFor()
    await dialog.getByText('上游协议', { exact: true }).locator('..').getByText('OpenAI Responses', { exact: true }).waitFor()
    const warning = await dialog.getByRole('note').innerText()
    assert(warning.includes('客户端实际发送了 OpenAI Chat Completions 请求'))
    assert(warning.includes('/responses/v1/responses'))
    await screenshot('responses-namespace-chat-endpoint-log')
    await dialog.getByRole('button', { name: '关闭详情', exact: true }).click()
    cases.push({ label: 'namespace-endpoint-mismatch', downstream: 'openai-chat', upstream: 'openai-responses', model: owner.model, stream: false, path, status: 200, logId: log.id })
  })
  await check('Same model and Responses URL keep working after switching its upstream to Anthropic', async () => {
    const responses = protocols[2], anthropic = protocols[0]
    const address = `http://127.0.0.1:${proxyPort}/responses/v1/responses`
    await openEditor(responses)
    await page.getByLabel('上游接口格式', { exact: true }).selectOption('anthropic')
    await page.getByLabel('上游基础地址', { exact: true }).fill(anthropic.baseUrl)
    await saveEditor()
    const saved = (await data()).platforms.find((entry) => entry.id === responses.platformId)
    assert.equal(saved.upstreamProtocol, 'anthropic'); assert.deepEqual(saved.models, [responses.model])
    anthropic.allowedModels.add(responses.model)
    await generation(responses, anthropic, false, responses.model, 'switched-upstream')
    await generation(responses, anthropic, true, responses.model, 'switched-upstream')
    const log = (await data()).logs[0]
    assert.equal(`http://127.0.0.1:${proxyPort}${log.path}`, address)
    await page.getByRole('link', { name: '请求日志', exact: true }).click()
    const logRow = page.locator('tbody tr').filter({ has: page.getByRole('button', { name: new RegExp(`^查看 ${responses.model} `) }) }).first()
    const identities = logRow.locator('td').nth(3)
    await identities.getByText('客户端', { exact: true }).locator('..').getByText('Responses', { exact: true }).waitFor()
    await identities.getByText('上游', { exact: true }).locator('..').getByText('Anthropic', { exact: true }).waitFor()
    await logRow.getByRole('button', { name: new RegExp(`^查看 ${responses.model} `) }).click()
    const dialog = page.getByRole('dialog', { name: '请求详情', exact: true })
    await dialog.waitFor()
    // API asserts identities above; this additionally proves the real log detail renders them.
    await dialog.getByText('下游协议', { exact: true }).locator('..').getByText('OpenAI Responses', { exact: true }).waitFor()
    await dialog.getByText('上游协议', { exact: true }).locator('..').getByText('Anthropic Messages', { exact: true }).waitFor()
    await screenshot('responses-to-anthropic-log')
    await page.getByRole('button', { name: '关闭详情', exact: true }).click()
  })
  await check('Model context and disguise save through UI, persist after reload, and append aliases with Enter only', async () => {
    const owner = protocols[0]
    await page.getByRole('link', { name: '模型目录', exact: true }).click()
    const form = await selectModel(owner)
    await form.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true }).fill('128000')
    const aliases = form.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true })
    assert.equal(await aliases.evaluate((element) => element.tagName), 'TEXTAREA')
    assert.equal(await aliases.evaluate((element) => element.labels?.[0]?.htmlFor === element.id), true)
    await aliases.fill('claude-sonnet-desktop[1m]\nmultiline-desktop, comma-desktop\r\nclaude-sonnet-desktop[1m]')
    assert((await aliases.inputValue()).includes('\n'), 'Multiline paste preserves separators')
    await modelSave(owner.model).click()
    await form.getByText(`已保存 ${owner.model} 的配置。`, { exact: true }).waitFor()
    await page.getByText(`已保存 ${owner.model} 的上下文与别名`, { exact: true }).waitFor()
    await page.reload()
    await page.getByRole('link', { name: '模型目录', exact: true }).click()
    const restored = await selectModel(owner)
    assert.equal(await restored.getByLabel(`最大上下文（Token） · ${owner.model}`, { exact: true }).inputValue(), '128000')
    const savedPlatform = (await data()).platforms.find((platform) => platform.id === owner.platformId)
    const saved = savedPlatform.modelAliases.find((entry) => entry.model === owner.model)
    assert.equal(saved.maxContextTokens, 128000)
    assert.deepEqual(saved.aliases, ['claude-sonnet-desktop[1m]', 'multiline-desktop', 'comma-desktop'])
    const restoredAliases = restored.getByLabel(`公开名称（逗号或换行分隔） · ${owner.model}`, { exact: true })
    const initialText = await restoredAliases.inputValue(), requests = upstreamRequests.length
    assert.equal(initialText, saved.aliases.join('\n'))
    assert.equal(await modelSave(owner.model).isDisabled(), true)
    await restoredAliases.press('Control+End')
    await restoredAliases.press('Enter')
    assert.equal(await restoredAliases.inputValue(), `${initialText}\n`, 'Enter must preserve the raw separator after an already-saved alias')
    assert.equal(await modelSave(owner.model).isDisabled(), false, 'A raw trailing newline is a retained draft, not an implicit save')
    assert.equal(await restored.locator('.model-save-result').count(), 0)
    assert.deepEqual((await data()).platforms.find((platform) => platform.id === owner.platformId), savedPlatform)
    await restoredAliases.pressSequentially('enter-appended-desktop')
    assert.equal(await restoredAliases.inputValue(), `${initialText}\nenter-appended-desktop`)
    assert.deepEqual((await data()).platforms.find((platform) => platform.id === owner.platformId), savedPlatform, 'Typing a second alias must not save the form')
    assert.equal(upstreamRequests.length, requests)
    await modelSave(owner.model).click()
    await restored.getByText(`已保存 ${owner.model} 的配置。`, { exact: true }).waitFor()
    assert.deepEqual((await data()).platforms.find((platform) => platform.id === owner.platformId).modelAliases.find((entry) => entry.model === owner.model).aliases, [...saved.aliases, 'enter-appended-desktop'])
    assert.equal(await modelSave(owner.model).isDisabled(), true)
    await screenshot('model-context-and-disguise')
  })
  await check('Create exact-window alias and copy-ready Claude Code context profile', async () => {
    const owner = protocols[0]
    await page.getByRole('link', { name: '代理服务', exact: true }).click()
    await page.getByRole('tab', { name: '调用示例与指引', exact: true }).click()
    await openDisclosure('claude-context-details')
    await page.getByLabel('上下文配置模型', { exact: true }).selectOption(JSON.stringify([owner.platformId, owner.model]))
    await page.getByRole('button', { name: '创建精确窗口别名并启用', exact: true }).click()
    await page.locator('[data-testid="claude-context-config"]').waitFor()
    const profile = JSON.parse(await page.locator('[data-testid="claude-context-config"]').innerText())
    assert.match(profile.model, /^keyhide-[0-9a-f]{16}$/)
    assert.equal(profile.autoCompactEnabled, true)
    assert.equal(profile.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '128000')
    assert.equal(profile.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '128000')
    assert.equal(profile.env.DISABLE_COMPACT, undefined)
    const powershell = page.getByTestId('claude-context-powershell')
    const launch = powershell.locator('xpath=ancestor::details[1]')
    assert.equal(await launch.getAttribute('open'), null)
    await launch.locator('summary').click()
    assert((await powershell.innerText()).includes('128000'))
    await assertClipboardCopy(launch, '复制 PowerShell 启动配置', await powershell.innerText())
    await launch.locator('summary').click()
    assert.equal(profile.env.ANTHROPIC_BASE_URL, `http://127.0.0.1:${proxyPort}/${owner.platformId}/claude`)
    const saved = (await data()).platforms.find((p) => p.id === owner.platformId).modelAliases[0]
    assert(saved.aliases.includes(profile.model))
    assert(saved.aliases.includes('claude-sonnet-desktop[1m]'))
    assert.equal(saved.maxContextTokens, 128000)
    assert.equal((await data()).settings.enableModelAliases, true)
    owner.contextAlias = profile.model
    await screenshot('claude-code-context-profile')
  })
  await check('Disguise, stripped suffix and exact-window aliases hit real model in four formats', async () => {
    const owner = protocols[0]
    const state = await data()
    for (const name of ['claude-sonnet-desktop', 'claude-sonnet-desktop[1m]', owner.contextAlias]) {
      for (const downstream of protocols) for (const stream of [false, true]) {
        const path = `/${downstream.prefix}${endpoint(downstream, name, stream)}`
        const headers = { 'Content-Type': 'application/json' }
        headers[downstream.id === 'anthropic' ? 'x-api-key' : downstream.id === 'gemini' ? 'x-goog-api-key' : 'authorization'] = downstream.id.startsWith('openai') ? `Bearer ${state.proxy.maskedApiKey}` : state.proxy.maskedApiKey
        const before = upstreamRequests.length, beforeLogId = (await data()).logs[0]?.id
        const result = await fetch(`http://127.0.0.1:${proxyPort}${path}`, { method: 'POST', headers, body: JSON.stringify(requestBody(downstream.id, name, stream)), signal: AbortSignal.timeout(10000) })
        assert.equal(result.status, 200)
        const body = await result.text()
        assert(body.includes('本地协议') || body.includes('\\u672c'), 'Real model response content is present')
        assert.equal(upstreamRequests.length, before + 1)
        assert.equal(upstreamRequests.at(-1).model, owner.model)
        assert.equal(upstreamRequests.at(-1).protocol, owner.id)
        await page.waitForFunction(async ({ name, beforeLogId }) => { const log = (await window.api.getData()).logs[0]; return log?.model === name && log.id !== beforeLogId }, { name, beforeLogId })
        const log = (await data()).logs[0]
        assert.equal(log.resolvedModel, owner.model)
        assert.equal(log.statusCode, 200)
        assert.equal(log.error, null)
        cases.push({ label: 'alias-context', downstream: downstream.id, upstream: owner.id, model: name, resolvedModel: owner.model, stream, path, status: result.status })
      }
    }
    const metadata = await fetch(`http://127.0.0.1:${proxyPort}/claude/v1/models`, { headers: { 'x-api-key': state.proxy.maskedApiKey }, signal: AbortSignal.timeout(10000) })
    const catalog = await metadata.json()
    assert.equal(catalog.data.find((model) => model.id === owner.contextAlias).max_input_tokens, 128000)
  })
  await check('Stop through UI and release the actual proxy listener', async () => {
    await page.getByRole('link', { name: '代理服务', exact: true }).click()
    await page.getByRole('button', { name: '停止服务', exact: true }).click()
    await page.getByRole('button', { name: '启动服务', exact: true }).waitFor()
    assert.equal((await data()).proxy.running, false)
    const probe = createServer()
    servers.push(probe)
    await new Promise((accept, reject) => { probe.once('error', reject); probe.listen(proxyPort, '127.0.0.1', accept) })
    await closeServer(probe)
  })
  assert.deepEqual(mockErrors, [], 'Mock endpoint/auth/model validation failures')
  assert.deepEqual(rendererErrors, [], 'Renderer console/runtime errors')
  assert.equal(cases.filter((entry) => entry.label === 'matrix' && !entry.stream).length, 16)
  assert.equal(cases.filter((entry) => entry.label === 'matrix' && entry.stream).length, 16)
  assert.equal(cases.filter((entry) => entry.label === 'alias-context').length, 24, 'All three aliases must generate real JSON and SSE responses in four client formats')
} catch (error) {
  failure = error.stack || String(error)
  console.error(failure)
  if (page && !page.isClosed()) await screenshot('failure').catch(() => {})
} finally {
  if (application) {
    const child = application.process()
    await deadline(restoreClipboardCapture(application), 10000).catch((error) => cleanupErrors.push(`Clipboard capture restore: ${error.message}`))
    try { await deadline(application.close(), 10000) }
    catch (error) {
      cleanupErrors.push(`Electron close: ${error.message}`)
      if (child.exitCode === null && child.signalCode === null) {
        try {
          if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 })
          else child.kill('SIGKILL')
        } catch (killError) { cleanupErrors.push(`Electron termination: ${killError.message}`) }
        if (child.exitCode === null && child.signalCode === null) {
          await deadline(new Promise((accept) => child.once('exit', accept)), 5000).catch((error) => cleanupErrors.push(`Electron exit: ${error.message}`))
        }
      }
    }
  }
  for (const server of servers) await closeServer(server).catch((error) => cleanupErrors.push(`Mock listener close: ${error.message}`))
  try { await rm(userData, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); profileRemoved = true }
  catch (error) { cleanupErrors.push(`Profile removal: ${error.message}`) }
  const success = !failure && !cleanupErrors.length
  const resultPath = join(artifacts, 'results.json')
  await writeFile(resultPath, JSON.stringify({ success, launchInfo, passed, cases, upstreamRequests, rendererErrors, mockErrors, failure, cleanupErrors, screenshots, profile: userData, profileRemoved, timestamp: new Date().toISOString() }, null, 2))
  console.log(`Protocol desktop results: ${resultPath}`)
  console.log(`${cases.length} generation requests checked; all upstream traffic was loopback-only.`)
  if (!success) process.exitCode = 1
}
