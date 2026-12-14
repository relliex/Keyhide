import assert from 'node:assert/strict'
import { _electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { hostname, userInfo } from 'node:os'
import { randomBytes, scryptSync, createCipheriv } from 'node:crypto'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { resizeNativeWindow, assertControlVisible, captureNativeWindow } from './native-window.mjs'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
await mkdir(join(project, 'test-results'), { recursive: true })
const artifacts = await mkdtemp(join(project, 'test-results', 'ui-sections-'))
const profile = join(artifacts, 'profile')
const now = Date.now()
const platform = {
  id: 'section-platform', name: '验收平台', type: 'openai', upstreamProtocol: 'openai-chat',
  baseUrl: 'http://127.0.0.1:1', models: ['synthetic-model'],
  modelAliases: [{ model: 'synthetic-model', aliases: ['public-synthetic'], showOriginal: true, maxContextTokens: 64000 }],
  keys: [{ id: 'section-key', key: 'synthetic-section-key', label: '验收 Key', status: 'active', requestCount: 0, lastUsedAt: null, lastError: null, errorStreak: 0, weight: 1, priority: 0, quotaLimit: 0, quotaUsed: 0, createdAt: now }],
  strategy: 'round-robin', enabled: true, customHeaders: {}, createdAt: now, updatedAt: now
}
const fixture = {
  platforms: [platform],
  proxy: { port: 7860, host: '127.0.0.1', maskedApiKey: 'sk-keyhide-synthetic-sections', running: false, cors: false, timeout: 120000, logRequests: true, maxLogs: 2000 },
  settings: { routeMode: 'auto', defaultPlatformId: platform.id, enableModelAliases: true, keyErrorPolicy: 'cooldown', autoStartProxy: false, minimizeToTray: false, theme: 'dark' },
  logs: [{ id: 'section-log', timestamp: now, method: 'POST', path: '/chat/v1/chat/completions', format: 'openai-chat', model: 'public-synthetic', resolvedModel: 'synthetic-model', upstreamProtocol: 'openai-chat', platformId: platform.id, platformName: platform.name, keyLabel: '验收 Key', statusCode: 200, duration: 420, promptTokens: 100, completionTokens: 20, stream: false, error: null, clientIp: '127.0.0.1' }]
}
await mkdir(join(profile, 'data'), { recursive: true })
const salt = randomBytes(32), iv = randomBytes(16)
const cipher = createCipheriv('aes-256-gcm', scryptSync(`${hostname()}-${userInfo().username}-keyhide-v1`, salt, 32), iv)
const ciphertext = Buffer.concat([cipher.update(JSON.stringify(fixture), 'utf8'), cipher.final()])
await writeFile(join(profile, 'data/keyhide.salt'), salt)
await writeFile(join(profile, 'data/keyhide.enc'), Buffer.concat([iv, cipher.getAuthTag(), ciphertext]))
const env = { ...process.env, KEYHIDE_USER_DATA_DIR: profile }
for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS']) delete env[key]
const checks = [], errors = [], screenshots = [], geometry = []
let application, page, profileRemoved = false
const data = () => page.evaluate(() => window.api.getData())
const tab = name => page.getByRole('tab', { name: new RegExp(`^${name}`) })
async function waitSection(name) {
  await page.waitForFunction(name => [...document.querySelectorAll('[role="tab"]')].some(tab => tab.textContent.startsWith(name) && tab.getAttribute('aria-selected') === 'true'), name)
}
async function select(name) { await tab(name).click(); await waitSection(name) }
async function navigate(name) { await page.getByRole('link', { name, exact: true }).click(); await page.getByRole('heading', { name, exact: true }).waitFor() }
async function check(name, operation) { await operation(); checks.push(name); console.log(`PASS ${name}`) }
async function screen(name) {
  const path = join(artifacts, `${name}.png`)
  geometry.push({ name, ...await captureNativeWindow(application, page, path) })
  screenshots.push(path)
}
async function assertTabs() {
  const state = await page.locator('[role="tablist"]').evaluate(element => {
    const tabs = [...element.querySelectorAll('[role="tab"]')]
    return tabs.map(tab => {
      const panel = document.getElementById(tab.getAttribute('aria-controls'))
      return { selected: tab.getAttribute('aria-selected') === 'true', index: tab.tabIndex, linked: panel?.getAttribute('aria-labelledby') === tab.id, hidden: panel?.hidden }
    })
  })
  assert.equal(state.filter(tab => tab.selected).length, 1)
  assert.equal(state.filter(tab => tab.index === 0).length, 1)
  for (const tab of state) { assert(tab.linked); assert.equal(tab.hidden, !tab.selected); assert.equal(tab.index, tab.selected ? 0 : -1) }
}
try {
  application = await _electron.launch({ executablePath: require('electron'), args: [project, `--user-data-dir=${profile}`], cwd: project, env, timeout: 60000 })
  page = await application.firstWindow()
  page.setDefaultTimeout(10000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  await page.getByRole('heading', { name: '工作台', exact: true }).waitFor()
  assert.equal(await application.evaluate(({ app }) => app.getPath('userData')), profile)
  await resizeNativeWindow(application, page, { width: 1280, height: 860 })
  await check('Page sections retain URL parameters and support arrow, Home and End keys', async () => {
    await page.evaluate(() => { location.hash = '/proxy?keep=1&tab=service' })
    await tab('服务设置').waitFor()
    await assertTabs()
    await tab('服务设置').focus()
    for (const [key, expected] of [['End', '调用示例与指引'], ['ArrowRight', '应用接入'], ['ArrowLeft', '调用示例与指引'], ['Home', '应用接入'], ['ArrowRight', '服务设置']]) {
      await page.keyboard.press(key)
      await page.waitForFunction(name => [...document.querySelectorAll('[role="tab"]')].some(tab => tab.textContent.startsWith(name) && tab.getAttribute('aria-selected') === 'true' && document.activeElement === tab), expected)
      await assertTabs()
      assert.equal(new URLSearchParams((await page.evaluate(() => location.hash)).split('?')[1]).get('keep'), '1')
    }
    assert.equal(new URLSearchParams((await page.evaluate(() => location.hash)).split('?')[1]).get('tab'), 'service')
    for (let i = 0; i < 15; i++) {
      await page.keyboard.press('Tab')
      assert.equal(await page.evaluate(() => !!document.activeElement.closest('[role="tabpanel"][hidden]')), false)
    }
  })
  await check('Proxy drafts survive sections while connection information uses saved values', async () => {
    await page.getByLabel('监听端口', { exact: true }).fill('70000')
    await select('应用接入')
    assert.equal((await data()).proxy.port, 7860)
    const connection = page.getByRole('region', { name: '本地客户端接入信息', exact: true })
    assert.equal(await connection.getByText('http://127.0.0.1:7860/responses/v1', { exact: true }).count(), 1)
    await connection.getByRole('radio', { name: 'Responses', exact: true }).check()
    await page.getByLabel('接入模型', { exact: true }).selectOption('public-synthetic')
    await select('调用示例与指引')
    assert.equal(await page.getByLabel('示例请求格式', { exact: true }).inputValue(), 'openai-responses')
    assert.equal(await page.getByLabel('示例模型', { exact: true }).inputValue(), 'public-synthetic')
    assert((await page.locator('pre').innerText()).includes('"model": "public-synthetic"'))
    await page.getByRole('switch', { name: '流式示例', exact: true }).click()
    await select('应用接入'); await select('调用示例与指引')
    assert.equal(await page.getByRole('switch', { name: '流式示例', exact: true }).getAttribute('aria-checked'), 'true')
    assert.equal(await page.getByRole('button', { name: '启动服务', exact: true }).isDisabled(), true)
  })
  await check('Invalid hidden service fields reopen their section; explicit Save persists milliseconds', async () => {
    await page.getByRole('button', { name: '保存配置', exact: true }).click()
    await page.getByLabel('监听端口', { exact: true }).waitFor({ state: 'visible' })
    await waitSection('服务设置')
    assert.equal(await tab('服务设置').getAttribute('aria-selected'), 'true')
    assert.equal(await page.getByLabel('监听端口', { exact: true }).getAttribute('aria-invalid'), 'true')
    assert.equal((await data()).proxy.port, 7860)
    await page.getByLabel('监听端口', { exact: true }).fill('9001')
    await page.getByLabel('上游超时（秒）', { exact: true }).fill('16.101')
    await page.getByRole('button', { name: '保存配置', exact: true }).click()
    await page.waitForFunction(async () => (await window.api.getData()).proxy.timeout === 16101)
    await page.waitForFunction(() => document.querySelector('.settings-save-bar .button-primary')?.disabled)
    assert.equal((await data()).proxy.port, 9001)
    await screen('proxy-service')
    await select('调用示例与指引')
    assert((await page.locator('pre').innerText()).includes('http://127.0.0.1:9001/responses/v1/responses'))
    await screen('proxy-examples')
    await select('应用接入'); await screen('proxy-connect')
  })
  await check('Unsaved navigation cancellation preserves the form and Undo restores the baseline', async () => {
    await select('服务设置')
    await page.getByLabel('监听端口', { exact: true }).fill('9002')
    await page.getByRole('link', { name: '工作台', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '离开前放弃修改？', exact: true })
    await dialog.waitFor()
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(await page.getByLabel('监听端口', { exact: true }).inputValue(), '9002')
    assert.equal((await data()).proxy.port, 9001)
    await page.getByRole('button', { name: '撤销修改', exact: true }).click()
    assert.equal(await page.getByLabel('监听端口', { exact: true }).inputValue(), '9001')
    assert.equal(await page.getByRole('button', { name: '保存配置', exact: true }).isDisabled(), true)
  })
  await check('Settings keep routing drafts separate from immediately saved preferences', async () => {
    await navigate('设置与路由')
    await page.getByLabel('路由模式', { exact: true }).selectOption('by-model')
    await page.getByLabel('模型名', { exact: true }).fill('public-synthetic')
    await select('应用偏好')
    await page.getByRole('switch', { name: '关闭窗口后留在托盘', exact: true }).click()
    await page.waitForFunction(async () => (await window.api.getData()).settings.minimizeToTray)
    assert.equal((await data()).settings.routeMode, 'auto')
    await page.getByRole('button', { name: '查看未保存的路由', exact: true }).click()
    assert.equal(await page.getByLabel('路由模式', { exact: true }).inputValue(), 'by-model')
    assert.equal(await page.getByLabel('模型名', { exact: true }).inputValue(), 'public-synthetic')
    await page.getByRole('button', { name: '放弃更改', exact: true }).click()
    await screen('settings-routing')
    await select('应用偏好'); await screen('settings-preferences')
    await page.getByRole('switch', { name: '关闭窗口后留在托盘', exact: true }).click()
    await page.waitForFunction(async () => !(await window.api.getData()).settings.minimizeToTray)
  })
  await check('Backup and destructive dialogs cancel without changing keys, counters or logs', async () => {
    await select('备份与数据')
    await screen('settings-data')
    const before = await data()
    for (const [buttonName, dialogName] of [['导出配置', '导出包含明文密钥的配置？'], ['重置统计', '重置统计数据？'], ['清除数据', '永久清除所有数据？']]) {
      const button = page.getByRole('button', { name: buttonName, exact: true })
      await button.click()
      await page.getByRole('dialog', { name: dialogName, exact: true }).waitFor()
      assert.equal(await page.locator('#app-shell').evaluate(element => element.inert), true)
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'hidden' })
      assert.equal(await button.evaluate(element => element === document.activeElement), true)
      assert.deepEqual(await data(), before)
    }
  })
  await check('Platform validation opens the correct section and pending keys survive cancel confirmation', async () => {
    await navigate('上游平台')
    await page.getByRole('button', { name: /^验收平台/ }).click()
    await screen('platforms')
    await page.getByRole('button', { name: '编辑平台', exact: true }).click()
    await page.getByLabel('平台名称', { exact: true }).fill('')
    await select('高级配置')
    await page.getByLabel('自定义请求头（JSON）', { exact: true }).fill('{invalid')
    await page.getByRole('button', { name: '保存平台', exact: true }).click()
    await waitSection('基本信息')
    assert.equal(await tab('基本信息').getAttribute('aria-selected'), 'true')
    await page.getByLabel('平台名称', { exact: true }).fill('验收平台（已编辑）')
    await page.getByRole('button', { name: '保存平台', exact: true }).click()
    await waitSection('高级配置')
    assert.equal(await tab('高级配置').getAttribute('aria-selected'), 'true')
    await page.getByLabel('自定义请求头（JSON）', { exact: true }).fill('{"X-Test":"synthetic"}')
    await select('密钥管理')
    await page.getByText('分配权重与额度（可选）', { exact: true }).click()
    await page.getByLabel('权重', { exact: true }).fill('0')
    await select('基本信息')
    await page.getByRole('button', { name: '保存平台', exact: true }).click()
    await waitSection('密钥管理')
    assert.equal(await tab('密钥管理').getAttribute('aria-selected'), 'true')
    await page.getByLabel('权重', { exact: true }).fill('1')
    await page.getByLabel('添加 Key（每行一个，支持批量粘贴）', { exact: true }).fill('synthetic-pending-key')
    await page.getByLabel('Key 标签（可选）', { exact: true }).fill('待保存 Key')
    await select('基本信息'); await select('密钥管理')
    assert.equal(await page.getByLabel('添加 Key（每行一个，支持批量粘贴）', { exact: true }).inputValue(), 'synthetic-pending-key')
    assert.equal((await data()).platforms[0].keys.length, 1)
    await page.keyboard.press('Escape')
    await page.getByRole('dialog', { name: '放弃未保存的修改？', exact: true }).waitFor()
    await page.getByRole('button', { name: '继续编辑', exact: true }).click()
    assert.equal(await page.getByLabel('添加 Key（每行一个，支持批量粘贴）', { exact: true }).inputValue(), 'synthetic-pending-key')
    await page.getByRole('button', { name: '保存平台', exact: true }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    const saved = (await data()).platforms[0]
    assert.equal(saved.name, '验收平台（已编辑）')
    assert.equal(saved.keys.length, 2)
    assert.equal(saved.keys[1].label, '待保存 Key')
    assert.deepEqual(saved.customHeaders, { 'x-test': 'synthetic' })
  })
  await check('Custom authentication links to headers and cancelling preserves saved configuration', async () => {
    await page.getByRole('button', { name: '编辑平台', exact: true }).click()
    await page.getByLabel('认证方式', { exact: true }).selectOption('custom')
    await page.getByRole('button', { name: '填写认证请求头', exact: true }).click()
    await waitSection('高级配置')
    assert.equal(await tab('高级配置').getAttribute('aria-selected'), 'true')
    await page.getByLabel('自定义请求头（JSON）', { exact: true }).waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '放弃修改', exact: true }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    assert.equal((await data()).platforms[0].type, 'openai')
  })
  await check('Section forms and dialog Save remain reachable in actual short and narrow windows', async () => {
    for (const [width, height] of [[1280, 860], [960, 700], [760, 600]]) {
      const measured = await resizeNativeWindow(application, page, { width, height })
      geometry.push(measured)
      await navigate('代理服务'); await select('服务设置')
      await page.getByLabel('上游超时（秒）', { exact: true }).fill('17')
      const message = `操作反馈不遮挡保存按钮：${width}`
      await application.evaluate(({ BrowserWindow }, input) => BrowserWindow.fromId(input.id).webContents.send('toast', { type: 'info', message: input.message }), { id: measured.native.id, message })
      const workspaceNotice = page.locator('#workspace-feedback .toast').filter({ hasText: message })
      await workspaceNotice.waitFor({ state: 'visible' })
      const feedbackBounds = await page.locator('#workspace-feedback').boundingBox()
      const workspaceBounds = await page.locator('.workspace').boundingBox()
      assert(feedbackBounds.y + feedbackBounds.height <= workspaceBounds.y + 1)
      geometry.push(await assertControlVisible(application, page, workspaceNotice.getByRole('button', { name: '关闭通知', exact: true }), `workspace notification close ${width}`))
      await page.locator('.settings-save-bar').scrollIntoViewIfNeeded()
      geometry.push(await assertControlVisible(application, page, page.getByRole('button', { name: '保存配置', exact: true }), `service save ${width}`))
      assert.equal(await page.locator('.workspace').evaluate(element => element.scrollWidth <= element.clientWidth + 1), true)
      await screen(`proxy-service-${width}`)
      await page.getByRole('button', { name: '撤销修改', exact: true }).click()
      await navigate('上游平台')
      const header = page.getByRole('button', { name: /^验收平台/ })
      if (await header.getAttribute('aria-expanded') !== 'true') await header.click()
      await page.getByRole('button', { name: '编辑平台', exact: true }).click()
      await select('密钥管理')
      await assertTabs()
      const dialogNotice = page.locator('[role="dialog"]:not([inert]) [data-toast-slot] .toast').filter({ hasText: message })
      await dialogNotice.waitFor({ state: 'visible' })
      geometry.push(await assertControlVisible(application, page, dialogNotice.getByRole('button', { name: '关闭通知', exact: true }), `dialog notification close ${width}`))
      geometry.push(await assertControlVisible(application, page, page.getByRole('button', { name: '保存平台', exact: true }), `platform save ${width}`))
      await screen(`platform-editor-${width}`)
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'hidden' })
      await workspaceNotice.waitFor({ state: 'visible' })
      await workspaceNotice.getByRole('button', { name: '关闭通知', exact: true }).click()
    }
    await resizeNativeWindow(application, page, { width: 1280, height: 860 })
    await navigate('请求日志'); await screen('logs')
    await navigate('工作台'); await screen('dashboard')
    assert.equal((await data()).proxy.running, false)
    assert((await data()).platforms[0].keys.every(key => key.requestCount === 0))
    assert.equal((await data()).logs.length, 1)
    assert.deepEqual(errors, [])
    await page.waitForFunction(() => !document.querySelector('.toast-stack'))
    geometry.push(await resizeNativeWindow(application, page, { width: 1512, height: 980 }))
    await navigate('代理服务'); await select('应用接入'); await screen('proxy-connect-overview')
    await select('服务设置'); await screen('proxy-service-overview')
    await navigate('设置与路由'); await select('路由规则'); await screen('settings-routing-overview')
    await navigate('上游平台')
    const header = page.getByRole('button', { name: /^验收平台/ })
    if (await header.getAttribute('aria-expanded') !== 'true') await header.click()
    await page.getByRole('button', { name: '编辑平台', exact: true }).click()
    await select('密钥管理'); await screen('platform-editor-overview')
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    assert.deepEqual(errors, [])
  })
} catch (error) {
  errors.push(error.stack || String(error)); console.error(error)
  if (page && !page.isClosed()) await screen('failure').catch(() => {})
} finally {
  if (application) {
    const child = application.process()
    if (errors.length) await application.evaluate(({ app }) => app.exit(0)).catch(() => {})
    let timer
    try {
      await Promise.race([application.close(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Electron close timed out')), 10000) })])
    } catch (error) {
      errors.push(`close: ${error.message}`)
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 })
          else child.kill('SIGKILL')
        } catch (termination) { errors.push(`termination: ${termination.message}`) }
      }
    } finally { clearTimeout(timer) }
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).then(() => { profileRemoved = true }).catch(error => errors.push(`profile cleanup: ${error.message}`))
  const result = { success: checks.length === 9 && errors.length === 0 && profileRemoved, checks, errors, screenshots, geometry, profileRemoved, method: 'Real Electron; encrypted synthetic profile; no proxy start, supplier requests, file dialogs or clipboard operations.', timestamp: new Date().toISOString() }
  await writeFile(join(artifacts, 'results.json'), JSON.stringify(result, null, 2))
  console.log(`Section results: ${join(artifacts, 'results.json')}`)
  if (!result.success) process.exitCode = 1
}
