import assert from 'node:assert/strict'
import { _electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { hostname, userInfo } from 'node:os'
import { randomBytes, scryptSync, createCipheriv } from 'node:crypto'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { resizeNativeWindow, maximizeNativeWindow, nativeWindowMetrics, assertControlVisible, captureNativeWindow } from './native-window.mjs'
import { launchPortable } from './portable-launch.mjs'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const artifacts = await mkdtemp(join(project, 'test-results', 'ui-layout-'))
const profile = join(artifacts, 'profile')
const target = process.argv[2]
const portableMode = process.argv.includes('--portable')
assert(!portableMode || target, 'Portable layout verification requires an executable path')
const checks = [], screenshots = [], errors = [], geometry = []
let application, page, profileRemoved = false
const now = Date.now()
const model = 'nova-reasoner'
const secondModel = 'atlas-chat'
const names = ['assistant-deep', 'assistant-fast', 'assistant-mini', 'assistant-balanced']
const platformName = 'A · Responses 工作空间'
const key = id => ({ id, key: `synthetic-layout-${id}`, label: '本地验收 Key', status: 'active', requestCount: 0, lastUsedAt: null, lastError: null, errorStreak: 0, weight: 1, priority: 0, quotaLimit: 0, quotaUsed: 0, createdAt: now })
const platform = (id, name, upstreamProtocol, models) => ({ id, name, type: 'openai', upstreamProtocol, baseUrl: 'http://127.0.0.1:1', models, modelAliases: [], keys: [key(`${id}-key`)], strategy: 'round-robin', enabled: true, customHeaders: {}, createdAt: now, updatedAt: now })
const first = { ...platform('layout-responses', platformName, 'openai-responses', [model, secondModel]), modelAliases: [{ model, aliases: names, showOriginal: true, maxContextTokens: 128000 }] }
const fixture = {
  platforms: [first, platform('layout-chat', 'B · Chat 备用工作空间', 'openai-chat', ['longchat-2.0', 'longchat-2.5', 'longchat-preview'])],
  proxy: { port: 7860, host: '127.0.0.1', maskedApiKey: 'sk-keyhide-synthetic-layout-only', running: false, cors: false, timeout: 120000, logRequests: true, maxLogs: 2000 },
  settings: { routeMode: 'auto', defaultPlatformId: first.id, enableModelAliases: true, keyErrorPolicy: 'cooldown', autoStartProxy: false, minimizeToTray: false, theme: 'dark' },
  logs: Array.from({ length: 2000 }, (_, i) => ({ id: `layout-log-${i}`, timestamp: now - i * 45000, method: 'POST', path: i % 2 ? '/responses/v1/responses' : '/claude/v1/messages', format: i % 2 ? 'openai-responses' : 'anthropic', model: names[i % names.length], resolvedModel: model, upstreamProtocol: 'openai-responses', platformId: first.id, platformName, keyLabel: '本地验收 Key', statusCode: i % 17 ? 200 : 429, duration: 450 + i % 900, promptTokens: 55000 + i, completionTokens: i % 17 ? 1200 : 0, stream: true, error: i % 17 ? null : '合成限流记录', clientIp: '127.0.0.1' }))
}
await mkdir(join(profile, 'data'), { recursive: true })
const salt = randomBytes(32), iv = randomBytes(16)
const cipher = createCipheriv('aes-256-gcm', scryptSync(`${hostname()}-${userInfo().username}-keyhide-v1`, salt, 32), iv)
const ciphertext = Buffer.concat([cipher.update(JSON.stringify(fixture), 'utf8'), cipher.final()])
await writeFile(join(profile, 'data/keyhide.salt'), salt)
await writeFile(join(profile, 'data/keyhide.enc'), Buffer.concat([iv, cipher.getAuthTag(), ciphertext]))
const env = { ...process.env, KEYHIDE_USER_DATA_DIR: profile }
for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS']) delete env[name]
const data = () => page.evaluate(() => window.api.getData())
async function deadline(promise, milliseconds) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Operation timed out')), milliseconds) })])
  } finally { clearTimeout(timer) }
}
async function check(name, run) { await run(); checks.push(name); console.log(`PASS ${name}`) }
async function bounds(width, height) {
  geometry.push({ name: `native window ${width}x${height}`, ...await resizeNativeWindow(application, page, { width, height }) })
  await page.waitForFunction(() => !document.querySelector('.model-page') || document.querySelector('.model-page').dataset.layout === (matchMedia('(max-width: 1100px)').matches ? 'compact' : 'split'))
  await page.evaluate(() => document.querySelector('.workspace').scrollTo({ top: 0 }))
}
async function screen(name) {
  const path = join(artifacts, `${name}.png`)
  geometry.push({ name, ...await captureNativeWindow(application, page, path) })
  screenshots.push(path)
}
async function firstScreen(locator, name) {
  geometry.push(await assertControlVisible(application, page, locator, name))
}
async function openModel(name = model) {
  const panel = page.getByTestId('model-config-panel')
  if (await panel.locator(`form[data-model="${name}"][data-platform-id="${first.id}"]`).count()) return panel
  const dialog = page.getByRole('dialog', { name: '所选模型配置', exact: true })
  if (await dialog.count()) {
    if (await dialog.locator(`form[data-model="${name}"][data-platform-id="${first.id}"]`).count()) return page.getByTestId('model-config-panel')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
  }
  const selected = page.getByRole('button', { name: `配置所选模型 ${name} · ${platformName}`, exact: true })
  if (await selected.count()) await selected.click()
  else await page.getByRole('button', { name: `配置 ${name} · ${platformName}`, exact: true }).click()
  await panel.locator(`form[data-model="${name}"][data-platform-id="${first.id}"]`).waitFor()
  return panel
}
const saveButton = name => page.getByRole('button', { name: `保存配置 · ${name}`, exact: true })
try {
  application = portableMode
    ? await launchPortable(resolve(target), { cwd: project, env, userData: profile, artifacts, timeout: 60000 })
    : await _electron.launch({ executablePath: target ? resolve(target) : require('electron'), args: target ? [`--user-data-dir=${profile}`] : [project, `--user-data-dir=${profile}`], cwd: project, env, timeout: 60000 })
  page = await application.firstWindow()
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  await page.getByRole('heading', { name: '工作台', exact: true }).waitFor()
  assert.equal(await application.evaluate(({ app }) => app.getPath('userData')), profile)
  assert.equal((await data()).logs.length, 2000)
  await check('Dashboard keeps address, Key, model and service actions on the first screen', async () => {
    for (const [width, height] of [[1512, 980], [1280, 860], [960, 700]]) {
      await bounds(width, height)
      const connection = page.getByRole('region', { name: '本地客户端接入信息', exact: true })
      await connection.getByRole('radio', { name: 'Responses', exact: true }).check()
      await firstScreen(connection.getByRole('button', { name: '复制 Responses SDK 地址', exact: true }), `SDK copy ${width}`)
      await firstScreen(connection.getByRole('button', { name: '复制本地接入 Key', exact: true }), `Key copy ${width}`)
      await firstScreen(connection.getByLabel('接入模型', { exact: true }), `model select ${width}`)
      await firstScreen(connection.getByRole('button', { name: '复制 Responses 完整端点', exact: true }), `Responses full URL ${width}`)
      await firstScreen(page.getByRole('button', { name: '启动服务', exact: true }), `service start ${width}`)
      assert.equal(await page.evaluate(() => document.querySelector('.workspace').scrollWidth <= document.querySelector('.workspace').clientWidth + 1), true)
      if (width >= 1280) await firstScreen(page.getByRole('button', { name: '预览路由', exact: true }), `route preview ${width}`)
      await screen(`dashboard-${width}`)
    }
  })
  await check('Selected public model opens its precise owner configuration without scrolling', async () => {
    await bounds(1512, 980)
    const connection = page.getByRole('region', { name: '本地客户端接入信息', exact: true })
    await connection.getByLabel('接入模型', { exact: true }).selectOption('assistant-fast')
    await connection.getByRole('button', { name: '配置模型', exact: true }).click()
    const panel = page.getByTestId('model-config-panel')
    await panel.locator(`form[data-model="${model}"][data-platform-id="${first.id}"]`).waitFor()
    assert.equal(await page.getByTestId('model-catalog').locator('[data-catalog-model]').count(), 2)
    await firstScreen(panel.getByLabel(`最大上下文（Token） · ${model}`, { exact: true }), 'context input desktop')
    await firstScreen(panel.getByLabel(`公开名称（逗号或换行分隔） · ${model}`, { exact: true }), 'alias input desktop')
    await firstScreen(saveButton(model), 'save action desktop')
    await page.getByLabel('所属平台', { exact: true }).selectOption('all')
    await page.waitForFunction(() => document.querySelectorAll('[data-catalog-model]').length === 5)
    await screen('models-1512')
  })
  await check('Same-platform selection preserves editable separators and first-edit drafts', async () => {
    let panel = page.getByTestId('model-config-panel')
    const field = panel.getByLabel(`公开名称（逗号或换行分隔） · ${model}`, { exact: true })
    const before = (await data()).platforms.find(p => p.id === first.id).modelAliases
    await field.focus(); await field.press('Control+End'); await field.press('Enter'); await field.pressSequentially('typed-public-name')
    assert((await field.inputValue()).endsWith('\ntyped-public-name'))
    assert.deepEqual((await data()).platforms.find(p => p.id === first.id).modelAliases, before)
    await openModel(secondModel)
    panel = await openModel(model)
    assert((await panel.getByLabel(`公开名称（逗号或换行分隔） · ${model}`, { exact: true }).inputValue()).endsWith('\ntyped-public-name'))
    await panel.getByRole('button', { name: `撤销 ${model} 的配置修改`, exact: true }).click()
    assert.equal(await saveButton(model).isDisabled(), true)
  })
  await check('Model configuration and save footer stay reachable in short and narrow windows', async () => {
    for (const [width, height] of [[1280, 860], [960, 700]]) {
      await bounds(width, height)
      if (width <= 1100 && !await page.getByRole('dialog', { name: '所选模型配置', exact: true }).count()) await openModel(model)
      const panel = page.getByTestId('model-config-panel')
      await firstScreen(saveButton(model), `model save ${width}`)
      await firstScreen(panel.getByLabel(`最大上下文（Token） · ${model}`, { exact: true }), `context input ${width}`)
      await firstScreen(panel.getByRole('switch', { name: `${model} 显示原名`, exact: true }), `original name switch ${width}`)
      await screen(`models-${width}`)
      if (width <= 1100) {
        const field = panel.getByLabel(`公开名称（逗号或换行分隔） · ${model}`, { exact: true })
        await field.fill('drawer-kept-draft')
        await page.keyboard.press('Escape')
        await page.getByRole('dialog', { name: '所选模型配置', exact: true }).waitFor({ state: 'hidden' })
        await page.getByRole('button', { name: `配置所选模型 ${model} · ${platformName}`, exact: true }).click()
        assert.equal(await page.getByTestId('model-config-panel').getByLabel(`公开名称（逗号或换行分隔） · ${model}`, { exact: true }).inputValue(), 'drawer-kept-draft')
        await page.getByRole('button', { name: `撤销 ${model} 的配置修改`, exact: true }).click()
        await page.keyboard.press('Escape')
      }
    }
  })
  await check('Normal save updates one selected model and keeps its configuration visible', async () => {
    await bounds(1512, 980)
    const panel = await openModel(model)
    await panel.getByLabel(`最大上下文（Token） · ${model}`, { exact: true }).fill('64000')
    await saveButton(model).click()
    await page.waitForFunction(async ({ id, model }) => (await window.api.getData()).platforms.find(p => p.id === id)?.modelAliases.find(e => e.model === model)?.maxContextTokens === 64000, { id: first.id, model })
    assert.equal(await panel.getByLabel(`最大上下文（Token） · ${model}`, { exact: true }).inputValue(), '64000')
    assert.equal(await saveButton(model).isDisabled(), true)
  })
  await check('IME cancellation and nested leave confirmation preserve the narrow editor', async () => {
    await bounds(960, 700)
    const panel = await openModel(model)
    const aliases = panel.getByLabel(`公开名称（逗号或换行分隔） · ${model}`, { exact: true })
    await aliases.fill('retained-ime-draft')
    await aliases.evaluate(element => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, isComposing: true, bubbles: true })))
    assert.equal(await page.getByRole('dialog', { name: '所选模型配置', exact: true }).count(), 1)
    const saved = (await data()).platforms.find(p => p.id === first.id)
    await page.evaluate(saved => window.api.savePlatform({ ...saved, models: saved.models.filter(name => name !== 'nova-reasoner') }, saved), saved)
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('data-changed'))
    await panel.getByRole('alert').filter({ hasText: '真实模型或平台已不在目录中' }).waitFor()
    await panel.getByRole('button', { name: '管理平台与恢复模型', exact: true }).click()
    await page.getByRole('dialog', { name: '离开前放弃修改？', exact: true }).waitFor()
    await page.evaluate(async saved => { const current = (await window.api.getData()).platforms.find(p => p.id === saved.id); await window.api.savePlatform(saved, current) }, saved)
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('data-changed'))
    await page.waitForFunction(() => !document.querySelector('form[data-model="nova-reasoner"] textarea').disabled)
    await page.keyboard.press('Escape')
    await page.getByRole('dialog', { name: '离开前放弃修改？', exact: true }).waitFor({ state: 'hidden' })
    assert.equal(await page.getByRole('dialog', { name: '所选模型配置', exact: true }).count(), 1)
    await page.waitForFunction(() => document.querySelector('[data-testid="model-config-panel"]')?.closest('[role="dialog"]')?.contains(document.activeElement))
    assert.equal(await page.getByRole('dialog', { name: '所选模型配置', exact: true }).evaluate(element => element.contains(document.activeElement)), true)
    assert.equal(await aliases.inputValue(), 'retained-ime-draft')
    await page.evaluate(async saved => { const current = (await window.api.getData()).platforms.find(p => p.id === saved.id); await window.api.savePlatform(saved, current) }, saved)
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('data-changed'))
    await aliases.waitFor({ state: 'visible' })
    await page.waitForFunction(() => !document.querySelector('form[data-model="nova-reasoner"] textarea').disabled)
    await page.getByRole('button', { name: `撤销 ${model} 的配置修改`, exact: true }).click()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog', { name: '所选模型配置', exact: true }).waitFor({ state: 'hidden' })
    assert.equal(await page.locator('#app-shell').evaluate(element => element.inert), false)
  })
  await check('Long model names and large directories remain editable without hiding the save action', async () => {
    await bounds(1512, 980)
    const saved = (await data()).platforms.find(p => p.id === first.id)
    const longName = `very-long-real-model-${'extended-context-'.repeat(9)}final`
    await page.evaluate(({ saved, longName }) => window.api.savePlatform({ ...saved, models: [...saved.models, longName, ...Array.from({ length: 120 }, (_, i) => `bulk-real-model-${i}`)] }, saved), { saved, longName })
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('data-changed'))
    await page.getByLabel('搜索模型或平台', { exact: true }).fill(longName)
    await page.getByRole('button', { name: `配置 ${longName} · ${platformName}`, exact: true }).click()
    const panel = page.getByTestId('model-config-panel')
    await panel.getByLabel(`公开名称（逗号或换行分隔） · ${longName}`, { exact: true }).fill('long-name-public')
    await firstScreen(saveButton(longName), 'long model save')
    assert.equal(await page.evaluate(() => document.querySelector('.workspace').scrollWidth <= document.querySelector('.workspace').clientWidth + 1), true)
    await screen('models-long-name')
    await panel.getByRole('button', { name: `撤销 ${longName} 的配置修改`, exact: true }).click()
  })
  await check('Native wide, portrait, maximized and zoomed windows fill both axes without clipping footers', async () => {
    await page.getByLabel('搜索模型或平台', { exact: true }).fill(model)
    await openModel(model)
    await page.getByLabel('搜索模型或平台', { exact: true }).fill('')
    for (const [width, height] of [[1600, 640], [780, 1100], [1024, 768], [1920, 1080]]) {
      if (await page.getByRole('dialog', { name: '所选模型配置', exact: true }).count()) await page.keyboard.press('Escape')
      await bounds(width, height)
      if (width === 1600) {
        const measured = await nativeWindowMetrics(application, page)
        await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).webContents.send('toast', { type: 'success', message: '分页栏遮挡回归：保存反馈不遮挡页码与翻页。' }), measured.native.id)
        await page.getByLabel('操作反馈').getByRole('status').filter({ hasText: '分页栏遮挡回归' }).waitFor()
      }
      const fill = await page.evaluate(() => {
        const main = document.querySelector('.workspace').getBoundingClientRect(), root = document.querySelector('.model-page').getBoundingClientRect()
        return { main: main.toJSON(), root: root.toJSON() }
      })
      assert(Math.abs(fill.main.bottom - fill.root.bottom) <= 1, `Model page leaves unused client height: ${JSON.stringify(fill)}`)
      await firstScreen(page.locator('.model-catalog-footer'), `catalog footer ${width}x${height}`)
      await firstScreen(page.locator('.model-catalog-footer > span'), `catalog page indicator ${width}x${height}`)
      if (width <= 1100) {
        await openModel(model)
        if (width === 780) {
          const measured = await nativeWindowMetrics(application, page)
          await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).webContents.send('toast', { type: 'info', message: '编辑反馈不会遮挡配置标题与保存。' }), measured.native.id)
          await page.getByLabel('操作反馈').getByRole('status').filter({ hasText: '编辑反馈不会遮挡' }).waitFor()
        }
        await firstScreen(page.getByRole('dialog', { name: '所选模型配置', exact: true }).getByRole('heading', { name: '所选模型配置', exact: true }), `model dialog heading ${width}x${height}`)
        if (width === 780) await page.waitForFunction(() => !!document.querySelector('#model-config-feedback .toast-stack'))
      }
      await firstScreen(saveButton(model), `native save ${width}x${height}`)
      await screen(`native-models-${width}x${height}`)
    }
    geometry.push({ name: 'maximized window', ...await maximizeNativeWindow(application, page) })
    await firstScreen(saveButton(model), 'maximized save')
    await screen('native-models-maximized')
    await bounds(1280, 860)
    const measured = await nativeWindowMetrics(application, page)
    await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).webContents.setZoomFactor(1.25), measured.native.id)
    await page.waitForFunction(() => Math.abs(innerWidth - 1024) <= 2 && Math.abs(innerHeight - 688) <= 2 && document.querySelector('.model-page').dataset.layout === 'compact')
    await openModel(model)
    await firstScreen(page.getByRole('dialog', { name: '所选模型配置', exact: true }).getByRole('heading', { name: '所选模型配置', exact: true }), '125 percent zoom configuration heading')
    await firstScreen(saveButton(model), '125 percent zoom save')
    await screen('native-models-zoom125')
    if (await page.getByRole('dialog', { name: '所选模型配置', exact: true }).count()) await page.keyboard.press('Escape')
    await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).webContents.setZoomFactor(1), measured.native.id)
    await page.waitForFunction(() => Math.abs(innerWidth - 1280) <= 2 && Math.abs(innerHeight - 860) <= 2)
  })
  await check('Long notifications and close controls stay inside the actual native client area', async () => {
    await bounds(960, 700)
    if (await page.getByRole('dialog', { name: '所选模型配置', exact: true }).count()) await page.keyboard.press('Escape')
    const measured = await nativeWindowMetrics(application, page)
    await application.evaluate(({ BrowserWindow }, input) => BrowserWindow.fromId(input.id).webContents.send('toast', { type: 'error', message: input.message }), { id: measured.native.id, message: '自适应通知验证：长文本必须换行，不能被实际窗口右侧截断。'.repeat(10) })
    const toast = page.getByLabel('操作反馈').getByRole('alert').filter({ hasText: '自适应通知验证' })
    await toast.waitFor()
    await firstScreen(toast, 'long notification')
    await firstScreen(toast.getByRole('button', { name: '关闭通知', exact: true }), 'notification close')
    await screen('native-notification')
    await toast.getByRole('button', { name: '关闭通知', exact: true }).click()
  })
  assert.deepEqual(errors, [])
} catch (error) {
  errors.push(error.stack || String(error)); console.error(error)
  if (page && !page.isClosed()) await screen('failure').catch(() => {})
} finally {
  if (application) {
    const child = application.process()
    await deadline(application.close(), 10000).catch(error => {
      errors.push(`cleanup: ${error.message}`)
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 })
          else child.kill('SIGKILL')
        } catch (termination) { errors.push(`termination: ${termination.message}`) }
      }
    })
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).then(() => { profileRemoved = true }).catch(e => errors.push(`profile cleanup: ${e.message}`))
  const result = { success: !errors.length && checks.length === 9, checks, errors, geometry, screenshots, profileRemoved, target: target || 'source', method: 'Real isolated Electron with encrypted synthetic 2-platform/9-public-name/2000-log config. No supplier calls or real user data.', timestamp: new Date().toISOString() }
  await writeFile(join(artifacts, 'results.json'), JSON.stringify(result, null, 2))
  console.log(`Layout results: ${join(artifacts, 'results.json')}`)
  if (!result.success) process.exitCode = 1
}
