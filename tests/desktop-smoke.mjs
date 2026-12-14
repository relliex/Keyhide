import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { _electron } from 'playwright-core'
import { installClipboardCapture, clearCapturedClipboard, assertCapturedClipboard, restoreClipboardCapture } from './clipboard-capture.mjs'
import { resizeNativeWindow, assertNativeWindow, captureNativeWindow } from './native-window.mjs'
import { projectVersion } from './project-version.mjs'

const require = createRequire(import.meta.url)
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const output = join(project, 'test-results')
await mkdir(output, { recursive: true })
const artifacts = await mkdtemp(join(output, 'desktop-smoke-'))
const userData = await mkdtemp(join(artifacts, 'profile-'))
const screenshots = join(artifacts, 'screenshots')
await mkdir(screenshots, { recursive: true })
const passed = []
const errors = []
let application
let page
const upstreamRequests = []
let rateLimited = false
const upstream = createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const body = Buffer.concat(chunks).toString()
  upstreamRequests.push({ url: request.url, headers: request.headers, body })
  response.setHeader('Content-Type', 'application/json')
  response.setHeader('X-Request-Id', 'keyhide-desktop-smoke')
  if (request.url?.startsWith('/v1/models')) {
    response.end(JSON.stringify({ object: 'list', data: [{ id: 'test-chat-model', object: 'model' }, { id: 'test-embedding-model', object: 'model' }] }))
  } else if (rateLimited) {
    response.writeHead(429, { 'Retry-After': '2' }).end(JSON.stringify({ error: { type: 'rate_limit_error' } }))
  } else if (request.headers.authorization !== 'Bearer upstream-smoke-only') {
    response.writeHead(401).end(JSON.stringify({ error: { message: 'Invalid test credential' } }))
  } else {
    response.end(JSON.stringify({ id: 'desktop-smoke', object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'Local mock response' } }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } }))
  }
})
await new Promise((accept) => upstream.listen(0, '127.0.0.1', accept))
const upstreamPort = upstream.address().port
const freePortServer = createServer()
await new Promise((accept) => freePortServer.listen(0, '127.0.0.1', accept))
const proxyPort = freePortServer.address().port
await new Promise((accept) => freePortServer.close(accept))
const packaged = process.argv[2]
const packageLabel = packaged && /portable/i.test(packaged) ? 'portable' : 'packaged'
const environment = { ...process.env, KEYHIDE_USER_DATA_DIR: userData }
delete environment.ELECTRON_RUN_AS_NODE
delete environment.ELECTRON_RENDERER_URL
delete environment.NODE_OPTIONS

async function check(name, operation) {
  await operation()
  passed.push(name)
  console.log(`PASS ${name}`)
}
async function savedData() { return page.evaluate(() => window.api.getData()) }
async function openDisclosure(testId) {
  const details = page.getByTestId(testId)
  if (await details.getAttribute('open') === null) await details.locator('summary').click()
  return details
}
async function selectModelEditor(model) {
  const platform = (await savedData()).platforms.find((entry) => entry.models.includes(model))
  assert(platform, `No test platform contains ${model}`)
  const catalog = page.getByTestId('model-catalog')
  const entry = catalog.locator(`[data-catalog-model="${model}"][data-platform-id="${platform.id}"]`)
  const configure = entry.getByRole('button', { name: `配置 ${model} · ${platform.name}`, exact: true })
  if (await configure.count() === 0) await page.getByLabel('搜索模型或平台', { exact: true }).fill('')
  await configure.click()
  const panel = page.getByTestId('model-config-panel')
  const form = panel.locator(`form[data-model="${model}"][data-platform-id="${platform.id}"]`)
  await form.waitFor({ state: 'visible' })
  // The catalog becomes inert while a narrow Modal is open; inspect its CSS locator, not its accessible role.
  assert.equal(await entry.locator('.model-configure-button').getAttribute('aria-pressed'), 'true')
  assert.equal(await panel.locator('form').count(), 1, 'Only the selected model has an editing form')
  assert.equal(await form.getByLabel(`最大上下文（Token） · ${model}`, { exact: true }).getAttribute('type'), 'number')
  const footerScope = await panel.evaluate((element) => !!element.closest('[role="dialog"]'))
    ? page.getByRole('dialog', { name: '所选模型配置', exact: true }) : panel
  const save = footerScope.locator('.model-config-footer').getByRole('button', { name: `保存配置 · ${model}`, exact: true })
  assert.equal(await save.getAttribute('form'), await form.getAttribute('id'), 'The selected footer must submit its own model form')
  assert.equal(await save.innerText(), '保存配置')
  return { panel, form, save }
}
async function saveModelConfiguration({ form, save }) {
  await save.click()
  await page.waitForFunction((formId) => {
    const button = Array.from(document.querySelectorAll('.model-config-footer button')).find((element) => element.getAttribute('form') === formId)
    return button?.disabled && button.getAttribute('aria-busy') !== 'true'
  }, await form.getAttribute('id'))
}
async function closeModelDialog() {
  const dialog = page.getByRole('dialog', { name: '所选模型配置', exact: true })
  if (await dialog.count()) {
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
  }
}
async function assertClipboardCopy(scope, name, expected, keyboard = false) {
  await clearCapturedClipboard(application)
  const button = scope.getByRole('button', { name, exact: true })
  const feedback = scope.getByText(`${name}，已复制`, { exact: true })
  await feedback.waitFor({ state: 'detached' })
  if (keyboard) await button.focus()
  await Promise.all([feedback.waitFor({ state: 'attached' }), keyboard ? button.press('Enter') : button.click()])
  assert.equal(await button.getAttribute('title'), `已复制：${name}`)
  await assertCapturedClipboard(application, expected)
  assert.equal(await button.getAttribute('aria-label'), name, 'Copy button must retain its accessible name after copying')
}

try {
  application = await _electron.launch({ executablePath: packaged ? resolve(packaged) : require('electron'), args: packaged ? [] : [project], cwd: project, env: environment, timeout: 60000 })
  application.process().on('exit', (code) => console.log(`Electron exited (${code})`))
  page = await application.firstWindow({ timeout: 60000 })
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
  await page.getByRole('heading', { name: '工作台', exact: true }).waitFor()
  await check('Electron opens real workspace with isolated empty profile', async () => {
    assert.equal(await application.evaluate(({ app }) => app.getPath('userData')), userData)
    assert.equal((await savedData()).platforms.length, 0)
    const connection = page.getByRole('region', { name: '本地客户端接入信息', exact: true })
    await connection.waitFor({ state: 'visible' })
    assert.equal(await connection.count(), 1)
    assert.equal(await connection.getByRole('radio').count(), 4)
    await connection.getByText('Key 仅供本地接入，请勿公开分享。', { exact: true }).waitFor()
    await page.getByText('连接应用、管理上游，随时掌握本地服务的运行情况。', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '启动服务', exact: true }).isDisabled(), true)
    assert.equal(await page.evaluate(() => typeof window.require), 'undefined')
    assert.equal(await page.evaluate(() => typeof window.api.previewRoute), 'function')
  })
  // The profile and data IPC are verified above; capture also requires a ready clipboard invoke handler.
  await installClipboardCapture(application, userData)
  await check('Workspace copies all four SDK URLs and keeps the local key masked', async () => {
    const connection = page.getByRole('region', { name: '本地客户端接入信息', exact: true })
    await connection.waitFor({ state: 'visible' })
    assert.equal(await connection.locator('.sdk-address-row').count(), 0, 'Compact Dashboard must show only the selected SDK address')
    assert.equal(await connection.locator('.connection-address-value').getByRole('button').count(), 1)
    const { proxy } = await savedData()
    const host = proxy.host === '0.0.0.0' ? '127.0.0.1' : proxy.host === '::' ? '::1' : proxy.host
    const base = `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${proxy.port}`
    for (const [label, suffix, endpoint] of [
      ['Chat Completions', '/chat/v1', '/chat/v1/chat/completions'],
      ['Responses', '/responses/v1', '/responses/v1/responses'],
      ['Messages', '/claude', '/claude/v1/messages'],
      ['Gemini Native', '/gemini', '/gemini/v1beta/models/{model}:generateContent']
    ]) {
      const radio = connection.getByRole('radio', { name: label, exact: true })
      assert.equal(await radio.getAttribute('type'), 'radio')
      await radio.check()
      assert.equal(await radio.isChecked(), true)
      assert.equal(await connection.locator('input[type="radio"]:checked').count(), 1)
      assert.equal(await connection.locator('.sdk-endpoint-hint code').innerText(), endpoint)
      assert.equal(await connection.locator('.connection-address-value code').innerText(), `${base}${suffix}`)
      await assertClipboardCopy(connection, `复制 ${label} SDK 地址`, `${base}${suffix}`)
      if (label === 'Responses') {
        const note = connection.getByRole('note')
        await note.getByText('CC Switch：选择', { exact: false }).waitFor()
        await note.getByText('Responses API', { exact: true }).waitFor()
        assert((await note.innerText()).includes('完整 URL 模式'))
        await assertClipboardCopy(connection, '复制 Responses 完整端点', `${base}${endpoint}`)
      } else assert.equal(await connection.getByRole('button', { name: '复制 Responses 完整端点', exact: true }).count(), 0)
    }
    const key = connection.locator('.credential-row code')
    assert.match(await key.innerText(), /^•+$/u)
    assert.equal((await connection.innerText()).includes(proxy.maskedApiKey), false)
    await assertClipboardCopy(connection, '复制本地接入 Key', proxy.maskedApiKey)
    assert.match(await key.innerText(), /^•+$/u)
    await connection.getByRole('button', { name: '显示接入 Key', exact: true }).click()
    assert.equal(await key.innerText(), proxy.maskedApiKey)
    await connection.getByRole('button', { name: '隐藏接入 Key', exact: true }).click()
    assert.match(await key.innerText(), /^•+$/u)
  })
  await check('Platform form validates fields and saves pending key without extra add step', async () => {
    await page.getByRole('link', { name: '上游平台', exact: true }).click()
    await page.getByRole('button', { name: '添加平台', exact: true }).first().click()
    await page.getByRole('button', { name: '保存平台', exact: true }).click()
    await page.getByText('请输入平台名称', { exact: true }).waitFor()
    await page.getByLabel('平台名称', { exact: true }).fill('本地回归测试平台')
    await page.getByLabel('上游基础地址', { exact: true }).fill(`http://127.0.0.1:${upstreamPort}/v1`)
    await page.getByLabel('支持的模型（每行一个，也可用逗号分隔）', { exact: true }).fill('test-chat-model')
    await page.getByRole('tab', { name: '密钥管理', exact: true }).click()
    await page.getByLabel('添加 Key（每行一个，支持批量粘贴）', { exact: true }).fill('upstream-smoke-only')
    await page.getByLabel('Key 标签（可选）', { exact: true }).fill('回归验证 Key')
    await page.getByRole('button', { name: '保存平台', exact: true }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    const data = await savedData()
    assert.equal(data.platforms.length, 1)
    assert.equal(data.platforms[0].keys.length, 1)
    assert.equal(data.platforms[0].keys[0].key, 'upstream-smoke-only')
  })
  await check('Imported query URLs and fractional weights remain editable', async () => {
    const data = await savedData()
    const platform = data.platforms[0]
    const imported = { ...platform, baseUrl: `${platform.baseUrl}?api-version=local/`, keys: platform.keys.map((key) => ({ ...key, weight: 0.5, priority: -1, quotaLimit: 100.5 })) }
    const result = await page.evaluate((platform) => window.api.importConfig(JSON.stringify({ platforms: [platform] })), imported)
    assert.equal(result.success, true)
    await page.reload()
    await page.getByRole('link', { name: '上游平台', exact: true }).click()
    await page.waitForFunction(id => location.hash === '#/platforms' && document.querySelector(`button[aria-controls="platform-${id}"]`)?.getAttribute('aria-expanded') === 'false', platform.id)
    const header = page.getByRole('button', { name: /^本地回归测试平台/ })
    await header.click()
    await page.waitForFunction(id => document.querySelector(`button[aria-controls="platform-${id}"]`)?.getAttribute('aria-expanded') === 'true', platform.id)
    await page.getByRole('button', { name: '编辑平台', exact: true }).click()
    await page.getByLabel('平台名称', { exact: true }).fill('本地回归测试平台（已编辑）')
    await page.getByRole('button', { name: '保存平台', exact: true }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    const saved = (await savedData()).platforms[0]
    assert.equal(saved.baseUrl, imported.baseUrl)
    assert.equal(saved.keys[0].weight, 0.5)
    assert.equal(saved.keys[0].priority, -1)
    assert.equal(saved.keys[0].quotaLimit, 100.5)
    await page.evaluate((platform) => window.api.savePlatform(platform), platform)
    await page.reload()
  })
  await check('Fetch models runs against local mock and avoids duplicate v1', async () => {
    await page.getByRole('button', { name: '获取模型', exact: true }).click()
    await page.getByText('已获取 2 个模型', { exact: true }).waitFor()
    assert.deepEqual((await savedData()).platforms[0].models, ['test-chat-model', 'test-embedding-model'])
    assert(upstreamRequests.some((request) => request.url === '/v1/models'))
    assert(!upstreamRequests.some((request) => request.url.includes('/v1/v1')))
  })
  await check('Model directory search and copy work with keyboard-accessible actions', async () => {
    await page.getByRole('link', { name: '模型目录', exact: true }).click()
    await page.getByLabel('搜索模型或平台', { exact: true }).fill('embedding')
    const platform = (await savedData()).platforms[0]
    const catalog = page.getByTestId('model-catalog')
    const entry = catalog.locator(`[data-catalog-model="test-embedding-model"][data-platform-id="${platform.id}"]`)
    assert.equal(await catalog.locator('[data-catalog-model]').count(), 1)
    assert.equal(await entry.count(), 1)
    await assertClipboardCopy(entry, `复制公开名称 test-embedding-model · ${platform.name}`, 'test-embedding-model', true)
    await page.reload()
    await page.getByLabel('搜索模型或平台', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('搜索模型或平台', { exact: true }).inputValue(), 'embedding')
  })
  await check('Platform editor exposes all four upstream protocols', async () => {
    await page.getByRole('link', { name: '上游平台', exact: true }).click()
    const header = page.getByRole('button', { name: /^本地回归测试平台/ })
    if (await header.getAttribute('aria-expanded') !== 'true') await header.click()
    await page.getByRole('button', { name: '编辑平台', exact: true }).click()
    const options = await page.getByLabel('上游接口格式', { exact: true }).locator('option').allTextContents()
    assert.deepEqual(options, ['Anthropic Messages', 'OpenAI Chat Completions', 'OpenAI Responses API', 'Gemini Native generateContent'])
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
  })
  await check('Model aliases can be enabled and edited from the model directory', async () => {
    await page.getByRole('link', { name: '设置与路由', exact: true }).click()
    await page.getByLabel('启用模型别名', { exact: true }).click()
    await page.getByText('启用模型别名已开启', { exact: true }).waitFor()
    assert.equal((await savedData()).settings.enableModelAliases, true)
    await page.getByRole('link', { name: '模型目录', exact: true }).click()
    const editor = await selectModelEditor('test-chat-model')
    const aliases = editor.form.getByLabel('公开名称（逗号或换行分隔） · test-chat-model', { exact: true })
    assert.equal(await aliases.evaluate((element) => element.tagName), 'TEXTAREA')
    assert.equal(await aliases.evaluate((element) => element.labels?.[0]?.htmlFor === element.id), true)
    await aliases.fill('public-model\npublic-second, public-third\r\npublic-model')
    assert((await aliases.inputValue()).includes('\n'), 'Multiline paste must retain separators')
    await saveModelConfiguration(editor)
    await editor.save.waitFor({ state: 'visible' })
    await page.waitForFunction(async () => (await window.api.getData()).platforms[0].modelAliases.find((entry) => entry.model === 'test-chat-model')?.aliases.length === 3)
    const aliased = (await savedData()).platforms[0].modelAliases.find((entry) => entry.model === 'test-chat-model')
    assert.deepEqual(aliased.aliases, ['public-model', 'public-second', 'public-third'])
    assert.equal(aliased.showOriginal, true)
    await aliases.fill('public-model')
    await saveModelConfiguration(editor)
    await page.waitForFunction(async () => (await window.api.getData()).platforms[0].modelAliases.find((entry) => entry.model === 'test-chat-model')?.aliases.length === 1)
    await closeModelDialog()
  })
  await check('Typing a newline after a saved alias preserves separators and never implicitly submits', async () => {
    const editor = await selectModelEditor('test-chat-model')
    const aliases = editor.form.getByLabel('公开名称（逗号或换行分隔） · test-chat-model', { exact: true })
    const baseline = (await savedData()).platforms[0].modelAliases.find((entry) => entry.model === 'test-chat-model')
    assert.deepEqual(baseline.aliases, ['public-model'])
    assert.equal(await aliases.inputValue(), 'public-model')
    await editor.form.evaluate((element) => {
      element.dataset.smokeSubmitCount = '0'
      element.addEventListener('submit', () => { element.dataset.smokeSubmitCount = String(Number(element.dataset.smokeSubmitCount) + 1) })
    })
    await aliases.focus()
    await aliases.press('End')
    await aliases.press('Enter')
    assert.equal(await aliases.inputValue(), 'public-model\n', 'A newline after the saved alias must survive the controlled input update')
    assert.equal(await editor.form.getAttribute('data-smoke-submit-count'), '0', 'Enter in the alias textarea must not submit the form')
    await aliases.pressSequentially('public-typed')
    assert.equal(await aliases.inputValue(), 'public-model\npublic-typed', 'Typing must append a second alias, not concatenate it with the saved one')
    assert.equal(await editor.form.getAttribute('data-smoke-submit-count'), '0')
    assert.deepEqual((await savedData()).platforms[0].modelAliases.find((entry) => entry.model === 'test-chat-model'), baseline, 'Typing must not persist configuration before explicit Save')
    await saveModelConfiguration(editor)
    assert.equal(await editor.form.getAttribute('data-smoke-submit-count'), '1', 'Only explicit Save submits the selected model form')
    await page.waitForFunction(async () => (await window.api.getData()).platforms[0].modelAliases.find((entry) => entry.model === 'test-chat-model')?.aliases.length === 2)
    assert.deepEqual((await savedData()).platforms[0].modelAliases.find((entry) => entry.model === 'test-chat-model').aliases, ['public-model', 'public-typed'])
    await aliases.fill('public-model')
    await saveModelConfiguration(editor)
    await page.waitForFunction(async () => (await window.api.getData()).platforms[0].modelAliases.find((entry) => entry.model === 'test-chat-model')?.aliases.length === 1)
    await closeModelDialog()
  })
  await check('Original-name visibility persists and the catalog exposes only saved public names', async () => {
    const editor = await selectModelEditor('test-chat-model')
    await editor.form.getByLabel('test-chat-model 显示原名', { exact: true }).click()
    await saveModelConfiguration(editor)
    await page.waitForFunction(async () => (await window.api.getData()).platforms[0].modelAliases.find((entry) => entry.model === 'test-chat-model')?.showOriginal === false)
    await editor.form.getByText('未保存', { exact: true }).waitFor({ state: 'hidden' })
    assert.equal((await savedData()).platforms[0].modelAliases.find((entry) => entry.model === 'test-chat-model').showOriginal, false)
    await closeModelDialog()
    await page.reload()
    await page.getByLabel('搜索模型或平台', { exact: true }).waitFor()
    const persistedEditor = await selectModelEditor('test-chat-model')
    assert.equal(await persistedEditor.form.getByLabel('test-chat-model 显示原名', { exact: true }).getAttribute('aria-checked'), 'false')
    await closeModelDialog()
    await page.getByLabel('搜索模型或平台', { exact: true }).fill('public-model')
    const catalog = page.getByTestId('model-catalog')
    const entry = catalog.locator('[data-catalog-model="test-chat-model"]')
    assert.equal(await catalog.locator('[data-catalog-model]').count(), 1)
    assert.deepEqual(await entry.locator('.model-public-names code').allTextContents(), ['public-model'])
    assert.equal(await entry.locator('.model-configure-button code').innerText(), 'test-chat-model', 'The catalog must still identify the real upstream model')
    await page.getByLabel('搜索模型或平台', { exact: true }).fill('')
  })
  await check('Workspace model selection copies current public names without sending traffic', async () => {
    await page.getByRole('link', { name: '工作台', exact: true }).click()
    const connection = page.getByRole('region', { name: '本地客户端接入信息', exact: true })
    await connection.waitFor({ state: 'visible' })
    const model = connection.getByLabel('接入模型', { exact: true })
    assert.equal(await model.evaluate((element) => element.tagName), 'SELECT')
    assert.deepEqual((await model.locator('option').allTextContents()).sort(), ['public-model', 'test-embedding-model'])
    const count = upstreamRequests.length
    for (const name of ['public-model', 'test-embedding-model']) {
      await model.selectOption(name)
      assert.equal(await model.inputValue(), name)
      await assertClipboardCopy(connection, '复制示例模型名称', name)
    }
    assert.equal(upstreamRequests.length, count, 'Selecting or copying a model must not send requests')
    assert.match(await connection.locator('.credential-row code').innerText(), /^•+$/u)
  })
  await check('Unsaved proxy form guards internal navigation and does not autosave', async () => {
    await page.getByRole('link', { name: '代理服务', exact: true }).click()
    await page.getByRole('tab', { name: /^服务设置/ }).click()
    await page.getByLabel('监听端口', { exact: true }).fill(String(proxyPort))
    await page.getByLabel('上游超时（秒）', { exact: true }).fill('120.0')
    assert.notEqual((await savedData()).proxy.port, proxyPort)
    await page.getByRole('link', { name: '工作台', exact: true }).click()
    await page.getByRole('dialog', { name: '离开前放弃修改？' }).waitFor()
    await page.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(await page.getByLabel('监听端口', { exact: true }).inputValue(), String(proxyPort))
    await page.getByRole('button', { name: '保存配置', exact: true }).click()
    await page.getByText('代理配置已保存', { exact: true }).waitFor()
    assert.equal((await savedData()).proxy.port, proxyPort)
  })
  await check('Proxy timeout saves exact milliseconds and rejects fractional milliseconds', async () => {
    const timeout = page.getByLabel('上游超时（秒）', { exact: true })
    assert.equal(await timeout.getAttribute('step'), '0.001')
    for (const [seconds, milliseconds] of [['16.1', 16100], ['64.1', 64100], ['16.101', 16101]]) {
      await timeout.fill(seconds)
      await page.getByRole('button', { name: '保存配置', exact: true }).click()
      await page.waitForFunction(async (value) => (await window.api.getData()).proxy.timeout === value, milliseconds)
      await page.waitForFunction(() => document.querySelectorAll('button').length > 0 && Array.from(document.querySelectorAll('button')).some((button) => button.textContent === '保存配置' && button.disabled))
      assert.equal(await timeout.inputValue(), seconds)
      assert.equal(await page.getByRole('button', { name: '保存配置', exact: true }).isDisabled(), true)
    }
    const baseline = (await savedData()).proxy
    await timeout.fill('16.1001')
    await page.getByRole('button', { name: '保存配置', exact: true }).click()
    await page.getByText('超时必须在 0.1–3600 秒之间，最多 3 位小数（毫秒精度）', { exact: true }).waitFor()
    assert.equal(await timeout.getAttribute('aria-invalid'), 'true')
    assert.deepEqual((await savedData()).proxy, baseline)
    await page.getByRole('button', { name: '撤销修改', exact: true }).click()
  })
  await check('Proxy page exposes four independent SDK entry addresses and CC Switch guidance', async () => {
    await page.getByRole('tab', { name: '应用接入', exact: true }).click()
    const base = `http://127.0.0.1:${proxyPort}`
    const connection = page.getByRole('region', { name: '本地客户端接入信息', exact: true })
    await connection.waitFor({ state: 'visible' })
    assert.equal(await connection.locator('.sdk-address-row').count(), 4, 'Proxy retains all four SDK rows instead of the compact Dashboard picker')
    assert.equal(await connection.getByText(`${base}/chat/v1`, { exact: true }).count(), 1)
    assert.equal(await connection.getByText(`${base}/responses/v1`, { exact: true }).count(), 1)
    assert.equal(await connection.getByText(`${base}/claude`, { exact: true }).count(), 1)
    assert.equal(await connection.getByText(`${base}/gemini`, { exact: true }).count(), 1)
    await page.getByRole('tab', { name: '调用示例与指引', exact: true }).click()
    const context = await openDisclosure('claude-context-details')
    await context.getByRole('heading', { name: 'Claude Code 上下文接入', exact: true }).waitFor()
    await context.getByText('还没有已配置最大上下文的可用模型，请先在「模型目录」设置。', { exact: true }).waitFor()
    await context.locator('summary').click()
    const compatibility = page.locator('details').filter({ has: page.locator('summary').filter({ hasText: '客户端兼容性与旧版地址' }) })
    if (await compatibility.getAttribute('open') === null) await compatibility.locator('summary').click()
    await page.getByText('CC Switch：OpenAI Responses 供应商', { exact: false }).waitFor()
    await page.getByRole('tab', { name: '应用接入', exact: true }).click()
    for (const [label, suffix] of [['Chat Completions', '/chat/v1'], ['Responses', '/responses/v1'], ['Messages', '/claude'], ['Gemini Native', '/gemini']]) {
      await assertClipboardCopy(connection, `复制 ${label} SDK 地址`, `${base}${suffix}`)
    }
    const key = (await savedData()).proxy.maskedApiKey
    assert.equal((await connection.innerText()).includes(key), false)
    await assertClipboardCopy(connection, '复制本地接入 Key', key)
    assert.match(await connection.locator('.credential-row code').innerText(), /^•+$/u)
  })
  await check('Protocol radios and request examples stay synchronized without sending traffic', async () => {
    const connection = page.getByRole('region', { name: '本地客户端接入信息', exact: true })
    await connection.waitFor({ state: 'visible' })
    await page.getByRole('tab', { name: '调用示例与指引', exact: true }).click()
    const details = await openDisclosure('request-example-details')
    await page.getByRole('tab', { name: '应用接入', exact: true }).click()
    const select = details.getByLabel('示例请求格式', { exact: true })
    assert.deepEqual(await select.locator('option').allTextContents(), ['Anthropic Messages', 'OpenAI Chat Completions', 'OpenAI Responses API', 'Gemini Native generateContent'])
    const count = upstreamRequests.length
    const model = await connection.locator('.connection-model code').innerText()
    for (const [id, label, endpoint, auth, field] of [
      ['openai-chat', 'Chat Completions', '/chat/v1/chat/completions', 'Authorization: Bearer YOUR_KEYHIDE_KEY', 'messages'],
      ['openai-responses', 'Responses', '/responses/v1/responses', 'Authorization: Bearer YOUR_KEYHIDE_KEY', 'input'],
      ['anthropic', 'Messages', '/claude/v1/messages', 'x-api-key: YOUR_KEYHIDE_KEY', 'messages'],
      ['gemini', 'Gemini Native', `/gemini/v1beta/models/${encodeURIComponent(model)}:generateContent`, 'x-goog-api-key: YOUR_KEYHIDE_KEY', 'contents']
    ]) {
      await page.getByRole('tab', { name: '应用接入', exact: true }).click()
      await connection.getByRole('radio', { name: label, exact: true }).check()
      assert.equal(await select.inputValue(), id)
      const snippet = await details.locator('pre').innerText()
      assert(snippet.includes(`http://127.0.0.1:${proxyPort}${endpoint}`), `${id}: incorrect example endpoint`)
      assert(snippet.includes(auth), `${id}: incorrect authentication header`)
      assert(snippet.includes(`"${field}"`), `${id}: incorrect native request body`)
      assert.equal(snippet.includes((await savedData()).proxy.maskedApiKey), false)
      if (id === 'openai-responses') {
        assert.equal(snippet.includes('/chat/completions'), false)
        assert.equal(snippet.includes('"messages"'), false)
        await connection.getByRole('note').getByText('Responses 必须调用', { exact: false }).waitFor()
        await assertClipboardCopy(connection, '复制 Responses 完整端点', `http://127.0.0.1:${proxyPort}${endpoint}`)
      }
      if (id === 'anthropic') assert(snippet.includes('anthropic-version: 2023-06-01'))
      if (id === 'gemini') assert.equal(snippet.includes('"model"'), false)
    }
    await page.getByRole('tab', { name: '调用示例与指引', exact: true }).click()
    await select.selectOption('openai-responses')
    await page.getByRole('tab', { name: '应用接入', exact: true }).click()
    assert.equal(await connection.getByRole('radio', { name: 'Responses', exact: true }).isChecked(), true)
    assert.equal(await connection.locator('input[type="radio"]:checked').count(), 1)
    await page.getByRole('tab', { name: '调用示例与指引', exact: true }).click()
    await details.getByRole('switch', { name: '流式示例', exact: true }).click()
    assert((await details.locator('pre').innerText()).includes('"stream": true'))
    await select.selectOption('gemini')
    assert.equal(await page.locator('[aria-label="本地客户端接入信息"] input[value="gemini"]').isChecked(), true)
    assert((await details.locator('pre').innerText()).includes(':streamGenerateContent?alt=sse'))
    await details.getByRole('switch', { name: '流式示例', exact: true }).click()
    await select.selectOption('openai-chat')
    await assertClipboardCopy(details, '复制示例', await details.locator('pre').innerText())
    assert.equal(upstreamRequests.length, count, 'Selecting or copying an example must not send requests')
    await details.locator('summary').click()
  })
  await check('Proxy starts through UI and enforces local authentication', async () => {
    await page.getByRole('button', { name: '启动服务', exact: true }).click()
    await page.getByRole('button', { name: '停止服务', exact: true }).waitFor()
    const unauthorized = await fetch(`http://127.0.0.1:${proxyPort}/chat/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'test-chat-model', messages: [] }) })
    assert.equal(unauthorized.status, 401)
    assert.match(unauthorized.headers.get('content-type') || '', /application\/json/)
    const authError = await unauthorized.json()
    assert.equal(authError.error.type, 'authentication_error')
    assert.equal(authError.error.message, 'Invalid API key')
    const data = await savedData()
    const response = await fetch(`http://127.0.0.1:${proxyPort}/chat/v1/chat/completions?desktop=1`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.proxy.maskedApiKey}` }, body: JSON.stringify({ model: 'test-chat-model', messages: [{ role: 'user', content: 'local test only' }] }) })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-request-id'), 'keyhide-desktop-smoke')
    assert.equal((await response.json()).usage.total_tokens, 16)
    assert(upstreamRequests.some((request) => request.url === '/v1/chat/completions?desktop=1'))
    await page.getByRole('tab', { name: /^服务设置/ }).click()
    assert.equal(await page.getByLabel('监听端口', { exact: true }).isDisabled(), true)
  })
  await check('Alias request routes to the real upstream model and logs both identities', async () => {
    const data = await savedData()
    const before = upstreamRequests.length
    const response = await fetch(`http://127.0.0.1:${proxyPort}/chat/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.proxy.maskedApiKey}` }, body: JSON.stringify({ model: 'public-model', messages: [{ role: 'user', content: 'alias test' }] }) })
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(upstreamRequests.length, before + 1)
    assert.equal(JSON.parse(upstreamRequests[upstreamRequests.length - 1].body).model, 'test-chat-model')
    const logs = (await savedData()).logs
    assert.equal(logs[0].model, 'public-model')
    assert.equal(logs[0].resolvedModel, 'test-chat-model')
  })
  await check('Cooldown expiry automatically restores model actions without a successful request', async () => {
    const data = await savedData()
    rateLimited = true
    const response = await fetch(`http://127.0.0.1:${proxyPort}/chat/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.proxy.maskedApiKey}` }, body: JSON.stringify({ model: 'test-chat-model', messages: [] }) })
    assert.equal(response.status, 429)
    await response.text()
    rateLimited = false
    await page.getByRole('link', { name: '上游平台', exact: true }).click()
    const header = page.getByRole('button', { name: /^本地回归测试平台/ })
    if (await header.getAttribute('aria-expanded') !== 'true') await header.click()
    await page.getByText('冷却中', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '获取模型', exact: true }).isDisabled(), true)
    await page.getByText('可重试', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '获取模型', exact: true }).isDisabled(), false)
    await page.getByRole('button', { name: '获取模型', exact: true }).click()
    await page.getByText('可用', { exact: true }).waitFor()
    await page.getByRole('link', { name: '代理服务', exact: true }).click()
  })
  await check('Live request log reflects route, status and token count', async () => {
    await page.getByRole('link', { name: '请求日志', exact: true }).click()
    await page.getByRole('button', { name: /^查看 test-chat-model/ }).first().waitFor()
    await page.getByRole('button', { name: /^查看 test-chat-model/ }).first().click()
    await page.getByRole('dialog', { name: '请求详情' }).waitFor()
    assert((await page.getByRole('dialog').innerText()).includes('本地回归测试平台'))
    assert((await page.getByRole('dialog').innerText()).includes('16') || (await savedData()).logs.some((log) => log.promptTokens + log.completionTokens === 16))
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
  })
  await check('Key error policy offers cooldown, ignore and disable modes', async () => {
    await page.getByRole('link', { name: '设置与路由', exact: true }).click()
    const policy = page.getByLabel('Key 故障处理方式', { exact: true })
    await policy.waitFor({ state: 'visible' })
    const options = await policy.locator('option').allTextContents()
    assert.deepEqual(options, ['暂时冷却（冷却后自动重试）', '完全忽略错误（不冷却、不禁用）', '出错即禁用 Key（手动恢复）'])
    await policy.selectOption('ignore')
    await page.getByText('Key 故障处理已切换为「完全忽略错误」', { exact: true }).waitFor()
    assert.equal((await savedData()).settings.keyErrorPolicy, 'ignore')
    await policy.selectOption('cooldown')
    await page.getByText('Key 故障处理已切换为「暂时冷却」', { exact: true }).waitFor()
    assert.equal((await savedData()).settings.keyErrorPolicy, 'cooldown')
  })
  await check('Route preview is no-traffic, no-counter dry run', async () => {
    await page.getByRole('link', { name: '设置与路由', exact: true }).click()
    await page.getByRole('tab', { name: '应用偏好', exact: true }).click()
    await page.getByLabel('关闭窗口后留在托盘', { exact: true }).click()
    await page.getByText('关闭窗口后留在托盘已开启', { exact: true }).waitFor()
    await page.getByRole('tab', { name: '路由规则', exact: true }).click()
    await page.getByLabel('模型名', { exact: true }).fill('test-chat-model')
    const count = upstreamRequests.length
    const before = (await savedData()).platforms[0].keys[0].requestCount
    await page.getByRole('button', { name: '预览路由', exact: true }).click()
    await page.getByText('目标平台：本地回归测试平台', { exact: true }).waitFor()
    assert.equal(upstreamRequests.length, count)
    assert.equal((await savedData()).platforms[0].keys[0].requestCount, before)
    const pinned = await page.evaluate(() => window.api.previewRoute({ model: 'test-chat-model', path: '/nonexistent/v1/chat/completions', format: 'openai' }))
    assert.equal(pinned.platformId, null)
    assert(pinned.error)
  })
  await check('Export and rotation require confirmation; Escape restores focused action', async () => {
    await page.getByRole('tab', { name: '备份与数据', exact: true }).click()
    const exportButton = page.getByRole('button', { name: '导出配置', exact: true })
    await exportButton.click()
    await page.getByRole('dialog', { name: '导出包含明文密钥的配置？' }).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await exportButton.evaluate((element) => document.activeElement === element), true)
    await page.getByRole('link', { name: '代理服务', exact: true }).click()
    const keyBefore = (await savedData()).proxy.maskedApiKey
    await page.getByRole('button', { name: '重新生成接入 Key', exact: true }).click()
    await page.getByRole('dialog', { name: '重新生成接入 Key？' }).waitFor()
    assert.equal((await savedData()).proxy.maskedApiKey, keyBefore)
    await page.getByRole('button', { name: '取消', exact: true }).click()
  })
  await check('Quick navigation and unknown local route recovery work', async () => {
    await page.keyboard.press('Control+k')
    await page.getByRole('dialog', { name: '快速导航' }).waitFor()
    await page.getByLabel('搜索页面或操作').fill('模型目录')
    await page.getByRole('option', { name: '模型目录 查找模型、配置名称与容量', exact: true }).waitFor()
    await page.keyboard.press('Enter')
    await page.getByRole('heading', { name: '模型目录', exact: true }).waitFor()
    await page.evaluate(() => { window.location.hash = '/not-a-real-page' })
    await page.getByText('这个页面不存在', { exact: true }).waitFor()
    await page.getByRole('button', { name: '回到工作台', exact: true }).click()
    await page.getByRole('heading', { name: '工作台', exact: true }).waitFor()
  })
  await check('Button and badge variants retain production light-theme styles', async () => {
    const themeResult = await page.evaluate(() => window.api.saveSettings({ theme: 'light' }))
    assert.equal(themeResult.theme, 'light')
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
    await page.evaluate(() => Promise.all(document.getAnimations({ subtree: true }).map((animation) => animation.finished)))
    const styles = await page.evaluate(() => {
      const properties = (selector) => {
        const element = document.querySelector(selector)
        if (!element) return null
        const style = getComputedStyle(element)
        return { background: style.backgroundColor, border: style.borderTopColor, padding: parseFloat(style.paddingLeft), size: parseFloat(style.fontSize) }
      }
      return { primary: properties('.button-primary'), secondary: properties('.button-secondary'), ghost: properties('.button-ghost'), small: properties('.button-sm'), badge: properties('.badge-success') }
    })
    assert.equal(styles.primary.background, 'rgb(49, 95, 203)')
    assert.equal(styles.secondary.background, 'rgb(255, 255, 255)')
    assert.equal(styles.ghost.border, 'rgba(0, 0, 0, 0)')
    assert(styles.small.padding >= 10)
    assert.equal(styles.small.size, 12)
    assert.equal(styles.badge.border, 'rgba(25, 125, 87, 0.2)')
  })
  await check('All six pages fit narrow desktop windows and dialogs remain reachable', async () => {
    for (const width of [960, 760]) {
      await resizeNativeWindow(application, page, { width, height: 600 })
      for (const [label, heading] of [['工作台', '工作台'], ['上游平台', '上游平台'], ['模型目录', '模型目录'], ['代理服务', '代理服务'], ['请求日志', '请求日志'], ['设置与路由', '设置与路由']]) {
        await page.getByRole('link', { name: label, exact: true }).click()
        await page.getByRole('heading', { name: heading, exact: true }).waitFor()
        const dimensions = await page.locator('.workspace').evaluate((element) => ({ viewport: element.clientWidth, content: element.scrollWidth }))
        assert(dimensions.content <= dimensions.viewport + 1, `${label} overflows at ${width}px: ${JSON.stringify(dimensions)}`)
        if (label === '模型目录') {
          const editor = await selectModelEditor('test-chat-model')
          const modelDialog = page.getByRole('dialog', { name: '所选模型配置', exact: true })
          await modelDialog.waitFor({ state: 'visible' })
          const bounds = await modelDialog.evaluate((element) => { const rect = element.getBoundingClientRect(); return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: innerWidth, height: innerHeight } })
          assert(bounds.left >= 0 && bounds.right <= bounds.width && bounds.top >= 0 && bounds.bottom <= bounds.height, `Model configuration dialog escapes the viewport at ${width}px: ${JSON.stringify(bounds)}`)
          assert.equal(await editor.form.locator('.model-config-footer').count(), 0, 'The narrow Modal footer must remain outside the scrolling form')
          assert.equal(await editor.save.evaluate((element) => element.closest('form') === null && element.form?.dataset.model === 'test-chat-model'), true)
          await editor.save.waitFor({ state: 'visible' })
          const footerBounds = await editor.save.evaluate((element) => { const rect = element.getBoundingClientRect(); return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: innerWidth, height: innerHeight } })
          assert(footerBounds.left >= 0 && footerBounds.right <= footerBounds.width && footerBounds.top >= 0 && footerBounds.bottom <= footerBounds.height, `Model Save must be reachable without scrolling at ${width}px: ${JSON.stringify(footerBounds)}`)
          await closeModelDialog()
        }
      }
    }
    await page.getByRole('link', { name: '上游平台', exact: true }).click()
    await page.getByRole('button', { name: /^本地回归测试平台/ }).click()
    await page.getByRole('button', { name: '编辑平台', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    const dimensions = await dialog.evaluate((element) => { const bounds = element.getBoundingClientRect(); return { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom, width: innerWidth, height: innerHeight } })
    assert(dimensions.left >= 0 && dimensions.right <= dimensions.width && dimensions.top >= 0 && dimensions.bottom <= dimensions.height)
    await page.getByRole('button', { name: '保存平台', exact: true }).waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await page.getByRole('link', { name: '工作台', exact: true }).click()
    await page.evaluate(() => { document.querySelectorAll('button[aria-label="关闭通知"]').forEach((button) => button.click()) })
    await captureNativeWindow(application, page, join(screenshots, packaged ? `keyhide-${packageLabel}-compact.png` : 'keyhide-compact.png'))
    await resizeNativeWindow(application, page, { width: 1280, height: 860 })
  })
  await check('Desktop workspace screenshot is non-blank and correct version', async () => {
    assert((await page.locator('body').innerText()).includes(projectVersion))
    await captureNativeWindow(application, page, join(screenshots, packaged ? `keyhide-${packageLabel}-workspace.png` : 'keyhide-workspace.png'))
    const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')
    assert(!csp.includes('unsafe-eval'))
    assert(!csp.includes("script-src 'self' 'unsafe-inline'"))
  })
  await check('Closing to tray retains the same window; reopening works', async () => {
    const result = await application.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      win.close()
      const preserved = !win.isDestroyed() && !win.isVisible()
      win.show()
      return preserved
    })
    assert.equal(result, true)
  })
  await check('Proxy stops through UI and releases listening port', async () => {
    await page.getByRole('link', { name: '代理服务', exact: true }).click()
    await page.getByRole('button', { name: '停止服务', exact: true }).click()
    await page.getByRole('button', { name: '启动服务', exact: true }).waitFor()
    assert.equal((await savedData()).proxy.running, false)
    await assert.rejects(fetch(`http://127.0.0.1:${proxyPort}/health`))
  })
  assert.deepEqual(errors, [], `Renderer console/runtime errors: ${JSON.stringify(errors)}`)
  console.log(`All ${passed.length} desktop checks passed. No paid upstream requests were sent.`)
} catch (error) {
  console.error(error)
  if (page) await page.screenshot({ path: join(artifacts, 'desktop-failure.png') }).catch(() => {})
  process.exitCode = 1
} finally {
  let profileRemoved = false
  try {
    if (application) {
      await restoreClipboardCapture(application).catch((error) => {
        errors.push(`Clipboard capture restore: ${error.message}`)
        process.exitCode = 1
      })
      await application.close()
    }
    if (upstream.listening) {
      const closed = new Promise((accept, reject) => upstream.close((error) => error ? reject(error) : accept()))
      upstream.closeAllConnections()
      await closed
    }
    await rm(userData, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
    profileRemoved = true
  } catch (error) {
    errors.push(`Cleanup: ${error.message}`)
    process.exitCode = 1
  }
  await writeFile(join(artifacts, 'results.json'), JSON.stringify({ passed, errors, profile: userData, profileRemoved, packaged: packaged || null, screenshots, timestamp: new Date().toISOString(), success: !process.exitCode }, null, 2))
  console.log(`Desktop results: ${join(artifacts, 'results.json')}`)
}
