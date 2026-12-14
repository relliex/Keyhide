// Run only after the parent workflow builds the app. This test never launches a dev server.
// node tests/theme-desktop.mjs [source | --source | <unpacked.exe>] [--portable]
import assert from 'node:assert/strict'
import { _electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { hostname, userInfo } from 'node:os'
import { randomBytes, scryptSync, createCipheriv, createHash } from 'node:crypto'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { nativeWindowId, resizeNativeWindow, assertControlVisible, captureNativeWindow } from './native-window.mjs'
import { launchPortable } from './portable-launch.mjs'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const args = process.argv.slice(2)
const portable = args.includes('--portable')
const target = args.find(arg => !arg.startsWith('--') && arg !== 'source')
assert(!(args.includes('--source') || args.includes('source')) || !target, 'Choose source or a packaged executable, not both')
assert(!portable || target, 'Portable theme testing requires an executable path')
assert(args.every(arg => arg === target || ['source', '--source', '--packaged', '--portable'].includes(arg)), 'Unknown theme-desktop argument')
await mkdir(join(project, 'test-results'), { recursive: true })
const artifacts = await mkdtemp(join(project, 'test-results/theme-desktop-'))
const profiles = [], checks = [], screenshots = [], errors = []
let application, page, launchNumber = 0
const now = Date.now(), model = 'theme-reasoner', platformName = '主题验收平台'
const key = { id: 'theme-key', key: 'synthetic-theme-test-not-a-real-key', label: '合成 Key', status: 'active', requestCount: 0, lastUsedAt: null, lastError: null, errorStreak: 0, weight: 1, priority: 0, quotaLimit: 0, quotaUsed: 0, createdAt: now }
const fixture = {
  platforms: [{ id: 'theme-platform', name: platformName, type: 'openai', upstreamProtocol: 'openai-responses', baseUrl: 'http://127.0.0.1:1', models: [model, 'theme-chat'], modelAliases: [{ model, aliases: ['theme-public'], showOriginal: true, maxContextTokens: 128000 }], keys: [key], strategy: 'round-robin', enabled: true, customHeaders: {}, createdAt: now, updatedAt: now }],
  proxy: { host: '127.0.0.1', port: 7860, maskedApiKey: 'sk-keyhide-synthetic-theme-only', running: false, cors: false, timeout: 120000, logRequests: true, maxLogs: 2000 },
  settings: { theme: 'dark', routeMode: 'auto', defaultPlatformId: 'theme-platform', enableModelAliases: true, keyErrorPolicy: 'cooldown', autoStartProxy: false, minimizeToTray: false },
  logs: Array.from({ length: 24 }, (_, i) => ({ id: `theme-log-${i}`, timestamp: now - i * 45000, method: 'POST', path: '/v1/responses', format: 'openai-responses', model: 'theme-public', resolvedModel: model, upstreamProtocol: 'openai-responses', platformId: 'theme-platform', platformName, keyLabel: '合成 Key', statusCode: i % 5 ? 200 : 429, duration: 840, promptTokens: 1200, completionTokens: i % 5 ? 240 : 0, stream: true, error: i % 5 ? null : '合成限流日志', clientIp: '127.0.0.1' }))
}
const palette = {
  light: { canvas: 'rgb(243, 245, 248)', surface: 'rgb(255, 255, 255)', control: 'rgb(247, 249, 252)', ink: 'rgb(23, 32, 51)', action: 'rgb(49, 95, 203)', onAction: 'rgb(255, 255, 255)', background: '#f3f5f8', overlay: '#ffffff', symbol: '#637084' },
  dark: { canvas: 'rgb(16, 23, 36)', surface: 'rgb(24, 34, 51)', control: 'rgb(29, 42, 61)', ink: 'rgb(230, 237, 246)', action: 'rgb(139, 181, 255)', onAction: 'rgb(16, 23, 36)', background: '#101724', overlay: '#182233', symbol: '#9cabbe' }
}
async function profile(seed) {
  const directory = await mkdtemp(join(artifacts, 'profile-'))
  profiles.push(directory)
  if (seed) {
    await mkdir(join(directory, 'data'))
    const salt = randomBytes(32), iv = randomBytes(16)
    const cipher = createCipheriv('aes-256-gcm', scryptSync(`${hostname()}-${userInfo().username}-keyhide-v1`, salt, 32), iv)
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(seed), 'utf8'), cipher.final()])
    await writeFile(join(directory, 'data/keyhide.salt'), salt)
    await writeFile(join(directory, 'data/keyhide.enc'), Buffer.concat([iv, cipher.getAuthTag(), ciphertext]))
  }
  return directory
}
async function launch(userData) {
  const env = { ...process.env, KEYHIDE_USER_DATA_DIR: userData }
  for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS']) delete env[name]
  const launchArtifacts = join(artifacts, `launch-${++launchNumber}`)
  await mkdir(launchArtifacts)
  application = portable
    ? await launchPortable(resolve(target), { cwd: project, env, userData, artifacts: launchArtifacts, timeout: 60000 })
    : await _electron.launch({ executablePath: target ? resolve(target) : require('electron'), args: target ? [`--user-data-dir=${userData}`] : [project, `--user-data-dir=${userData}`], cwd: project, env, timeout: 60000 })
  page = await application.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error' && !message.text().includes('synthetic-theme-fault')) errors.push(message.text()) })
  await page.getByRole('heading', { name: '工作台', exact: true }).waitFor()
  assert.equal(await application.evaluate(({ app }) => app.getPath('userData')), userData)
  assert.equal(await application.evaluate(() => process.env.KEYHIDE_USER_DATA_DIR), userData)
  assert.equal(await page.evaluate(() => typeof window.api.getTheme), 'function', 'Build the new theme implementation before desktop acceptance')
  assert.equal((await data()).settings.autoStartProxy, false)
  assert.equal((await data()).proxy.running, false)
  // No public getter exists for native overlay colors. Capture actual setter calls,
  // forwarding them to Electron; creation-time colors are covered by theme.test.cjs.
  await application.evaluate(({ BrowserWindow }, id) => {
    const win = BrowserWindow.fromId(id), original = win.setTitleBarOverlay
    globalThis.__keyhideThemeOverlay = null
    win.setTitleBarOverlay = function (value) { globalThis.__keyhideThemeOverlay = { ...value }; return original.call(this, value) }
  }, await nativeWindowId(application, page))
}
async function close() {
  if (!application) return
  const current = application; application = undefined
  let timer
  try {
    await Promise.race([current.close(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Isolated theme-test close timed out')), 15000) })])
  }
  catch (error) {
    const pid = current.process()?.pid
    if (pid) {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 })
      else current.process().kill('SIGKILL')
    }
    throw error
  } finally { clearTimeout(timer) }
}
const data = () => page.evaluate(() => window.api.getData())
const snapshot = () => page.evaluate(() => window.api.getTheme())
const digest = async directory => createHash('sha256').update(await readFile(join(directory, 'data/keyhide.enc'))).digest('hex')
async function check(name, operation) { await operation(); checks.push(name); console.log(`PASS ${name}`) }
async function screen(name) { const file = join(artifacts, `${name}.png`); await captureNativeWindow(application, page, file); screenshots.push(file) }
async function refreshUi() { await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).webContents.send('data-changed'), await nativeWindowId(application, page)) }
async function theme(preference) {
  await page.evaluate(value => window.api.saveSettings({ theme: value }), preference)
  await page.waitForFunction(async value => (await window.api.getTheme()).preference === value, preference)
  const current = await snapshot()
  await page.waitForFunction(resolved => document.documentElement.dataset.theme === resolved, current.resolved)
  await refreshUi()
  return current
}
async function assertColors(resolved, { overlay = true } = {}) {
  const expected = palette[resolved]
  const actual = await page.evaluate(() => {
    const styles = getComputedStyle(document.body), root = getComputedStyle(document.documentElement)
    const card = document.querySelector('.model-catalog, .card, .table-wrap')
    return { mode: document.documentElement.dataset.theme, body: styles.backgroundColor, ink: styles.color, scheme: root.colorScheme, surface: card ? getComputedStyle(card).backgroundColor : null }
  })
  assert.equal(actual.mode, resolved); assert.equal(actual.body, expected.canvas); assert.equal(actual.ink, expected.ink); assert.equal(actual.scheme, resolved)
  if (actual.surface) assert.equal(actual.surface, expected.surface)
  const native = await application.evaluate(({ BrowserWindow, nativeTheme }, id) => ({ background: BrowserWindow.fromId(id).getBackgroundColor(), source: nativeTheme.themeSource, overlay: globalThis.__keyhideThemeOverlay }), await nativeWindowId(application, page))
  assert.equal(`#${native.background.toLowerCase().slice(-6)}`, expected.background)
  assert.equal(native.source, (await snapshot()).preference)
  if (overlay && native.overlay) assert.deepEqual(native.overlay, { color: expected.overlay, symbolColor: expected.symbol, height: 40 })
}
async function navigate(label, title = label) {
  await page.getByRole('link', { name: label, exact: true }).click()
  await page.getByRole('heading', { name: title, exact: true }).waitFor()
}
async function fault(channel, operation) {
  await application.evaluate(({ ipcMain }, channel) => {
    const handler = ipcMain._invokeHandlers?.get(channel)
    if (typeof handler !== 'function') throw new Error('Cannot install isolated theme IPC fault')
    globalThis.__keyhideThemeFault = { channel, handler, calls: [] }
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (_event, ...args) => { globalThis.__keyhideThemeFault.calls.push(args); throw new Error('synthetic-theme-fault: confirmed write boundary') })
  }, channel)
  try { await operation() }
  finally {
    await application.evaluate(({ ipcMain }) => { const f = globalThis.__keyhideThemeFault; ipcMain.removeHandler(f.channel); ipcMain.handle(f.channel, f.handler); delete globalThis.__keyhideThemeFault })
  }
}
async function installSystemFixture() {
  await application.evaluate(({ nativeTheme }) => {
    const descriptor = Object.getOwnPropertyDescriptor(nativeTheme, 'shouldUseDarkColors')
    const originalSource = nativeTheme.themeSource
    const state = { descriptor, originalSource, dark: false }
    globalThis.__keyhideSystemThemeFixture = state
    Object.defineProperty(nativeTheme, 'shouldUseDarkColors', { configurable: true, get: () => nativeTheme.themeSource === 'system' ? state.dark : nativeTheme.themeSource === 'dark' })
  })
}
async function systemDark(value) {
  await application.evaluate(({ nativeTheme }, dark) => { globalThis.__keyhideSystemThemeFixture.dark = dark; nativeTheme.emit('updated') }, value)
}
async function restoreSystemFixture() {
  await application.evaluate(({ nativeTheme }) => {
    const f = globalThis.__keyhideSystemThemeFixture
    if (!f) return
    if (f.descriptor) Object.defineProperty(nativeTheme, 'shouldUseDarkColors', f.descriptor)
    else delete nativeTheme.shouldUseDarkColors
    delete globalThis.__keyhideSystemThemeFixture
    nativeTheme.emit('updated')
  })
}

const mainProfile = await profile(fixture)
try {
  await launch(mainProfile)
  await check('Existing legal dark preference controls first-screen renderer and native background', async () => {
    assert.deepEqual(await snapshot(), { preference: 'dark', resolved: 'dark' })
    await assertColors('dark', { overlay: false })
    const brand = page.locator('.brand-mark img')
    assert.equal(await brand.evaluate(img => img.complete && img.naturalWidth > 0), true)
    assert.equal(await page.locator('.brand-mark').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)')
  })
  for (const mode of ['light', 'dark']) {
    await theme(mode)
    for (const [label, title] of [['工作台', '工作台'], ['上游平台', '上游平台'], ['模型目录', '模型目录'], ['代理服务', '代理服务'], ['请求日志', '请求日志'], ['设置与路由', '设置与路由']]) {
      await check(`${mode} tokens cover ${label} and native chrome`, async () => { await navigate(label, title); await assertColors(mode); await screen(`${mode}-${label}`) })
    }
    await check(`${mode} select/focus/hover/disabled/scrollbar/quick-navigation portal styles`, async () => {
      await page.getByRole('tab', { name: '应用偏好', exact: true }).click()
      const selector = page.getByLabel('颜色主题', { exact: true })
      await selector.focus()
      assert.equal(await selector.evaluate(el => getComputedStyle(el).colorScheme), mode)
      assert.equal(await selector.evaluate(el => getComputedStyle(el).outlineStyle), 'solid')
      const button = page.getByRole('button', { name: '查看未保存的路由', exact: true })
      assert.equal(await button.count(), 0)
      await page.keyboard.press('Control+k')
      const dialog = page.getByRole('dialog', { name: '快速导航', exact: true })
      await dialog.waitFor()
      assert.equal(await dialog.evaluate(el => !document.getElementById('app-shell').contains(el)), true)
      assert.equal(await dialog.evaluate(el => getComputedStyle(el).backgroundColor), palette[mode].surface)
      const search = dialog.getByLabel('搜索页面或操作', { exact: true })
      assert.equal(await search.evaluate(el => getComputedStyle(el).color), palette[mode].ink)
      const option = dialog.getByRole('option').first(); await option.hover()
      assert.notEqual(await option.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)')
      const scrollbar = await dialog.locator('.modal-content').evaluate(el => getComputedStyle(el, '::-webkit-scrollbar-thumb').backgroundColor)
      assert.notEqual(scrollbar, 'rgba(0, 0, 0, 0)')
      await screen(`${mode}-quick-navigation`)
      await page.keyboard.press('Escape')
    })
  }

  await check('Theme preference saves immediately without routingDraft loss or page remount', async () => {
    await navigate('设置与路由')
    const routing = page.getByLabel('路由模式', { exact: true })
    await routing.selectOption('by-model')
    await routing.evaluate(el => { el.dataset.themeWitness = 'routing-draft-mount' })
    await page.getByRole('tab', { name: '应用偏好', exact: true }).click()
    await page.getByLabel('颜色主题', { exact: true }).selectOption('light')
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
    await page.waitForFunction(() => !document.querySelector('select[aria-label="颜色主题"]').disabled)
    assert.equal((await data()).settings.routeMode, 'auto')
    await page.getByRole('tab', { name: /^路由规则/, exact: false }).click()
    assert.equal(await routing.inputValue(), 'by-model')
    assert.equal(await routing.getAttribute('data-theme-witness'), 'routing-draft-mount')
    await page.getByRole('button', { name: '放弃更改', exact: true }).click()
  })

  await check('Rejected theme save retains confirmed select, native colors and unsaved routing', async () => {
    const routing = page.getByLabel('路由模式', { exact: true })
    await routing.selectOption('by-model')
    await page.getByRole('tab', { name: '应用偏好', exact: true }).click()
    const baseline = await snapshot(), before = await digest(mainProfile)
    await fault('save-settings', async () => {
      await page.getByLabel('颜色主题', { exact: true }).selectOption('dark')
      await page.getByRole('alert').filter({ hasText: '外观保存失败' }).first().waitFor()
      assert.equal(await page.getByLabel('颜色主题', { exact: true }).inputValue(), 'light')
      assert.deepEqual(await snapshot(), baseline)
      await assertColors('light')
      const calls = await application.evaluate(() => globalThis.__keyhideThemeFault.calls)
      assert.deepEqual(calls, [[{ theme: 'dark' }]])
    })
    assert.equal(await digest(mainProfile), before)
    assert.equal((await data()).settings.routeMode, 'auto')
    await page.getByRole('tab', { name: /^路由规则/, exact: false }).click()
    assert.equal(await routing.inputValue(), 'by-model')
    await page.getByRole('button', { name: '放弃更改', exact: true }).click()
  })

  await check('Confirmed theme remains published if subsequent data refresh fails', async () => {
    await page.getByRole('tab', { name: '应用偏好', exact: true }).click()
    await fault('get-data', async () => {
      await page.getByLabel('颜色主题', { exact: true }).selectOption('dark')
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && !document.querySelector('select[aria-label="颜色主题"]').disabled)
      assert.equal(await page.getByLabel('颜色主题', { exact: true }).inputValue(), 'dark')
      await assertColors('dark')
    })
    await refreshUi()
  })

  await check('Model drafts and model Modal stay mounted across confirmed background theme switches', async () => {
    await resizeNativeWindow(application, page, { width: 1280, height: 860 })
    await navigate('模型目录')
    await page.getByRole('button', { name: `配置 ${model} · ${platformName}`, exact: true }).click()
    let panel = page.getByTestId('model-config-panel')
    let field = panel.getByLabel(`公开名称（逗号或换行分隔） · ${model}`, { exact: true })
    await field.fill('theme-draft,\nretain-separators')
    await field.evaluate(el => { el.dataset.themeWitness = 'model-draft-mount' })
    await theme('light')
    assert.equal(await field.inputValue(), 'theme-draft,\nretain-separators')
    assert.equal(await field.getAttribute('data-theme-witness'), 'model-draft-mount')
    for (const mode of ['dark', 'light']) {
      await resizeNativeWindow(application, page, { width: 960, height: 700 })
      const opener = page.getByRole('button', { name: `配置所选模型 ${model} · ${platformName}`, exact: true })
      const dialog = page.getByRole('dialog', { name: '所选模型配置', exact: true })
      if (!await dialog.count()) await opener.click()
      await dialog.waitFor()
      panel = page.getByTestId('model-config-panel'); field = panel.getByLabel(`公开名称（逗号或换行分隔） · ${model}`, { exact: true })
      await field.evaluate(el => { el.dataset.themeWitness = 'narrow-model-draft' })
      await theme(mode)
      assert.equal(await field.inputValue(), 'theme-draft,\nretain-separators')
      assert.equal(await field.getAttribute('data-theme-witness'), 'narrow-model-draft')
      assert.equal(await dialog.evaluate(el => getComputedStyle(el).backgroundColor), palette[mode].surface)
      assert.equal(await field.evaluate(el => getComputedStyle(el).backgroundColor), palette[mode].control)
      const save = page.getByRole('button', { name: `保存配置 · ${model}`, exact: true })
      await assertControlVisible(application, page, save, `${mode} narrow model save`)
      assert.equal(await save.evaluate(el => getComputedStyle(el).color), palette[mode].onAction)
      await save.hover()
      assert.equal(await save.evaluate(el => getComputedStyle(el).color), palette[mode].onAction)
      await screen(`${mode}-narrow-model-modal`)
      await page.keyboard.press('Escape')
    }
    await page.getByRole('button', { name: `配置所选模型 ${model} · ${platformName}`, exact: true }).click()
    await page.getByRole('button', { name: `撤销 ${model} 的配置修改`, exact: true }).click()
    const disabledSave = page.getByRole('button', { name: `保存配置 · ${model}`, exact: true })
    assert.equal(await disabledSave.isDisabled(), true)
    assert(Number(await disabledSave.evaluate(el => getComputedStyle(el).opacity)) < 1)
    await page.keyboard.press('Escape')
  })

  await check('OS changes resolve system without writes; explicit modes are stable; all overlays follow html', async () => {
    await navigate('设置与路由')
    await installSystemFixture()
    try {
      await theme('system')
      const before = await digest(mainProfile)
      for (const dark of [true, false, true]) {
        await systemDark(dark)
        await page.waitForFunction(mode => document.documentElement.dataset.theme === mode, dark ? 'dark' : 'light')
        await assertColors(dark ? 'dark' : 'light')
        assert.equal((await data()).settings.theme, 'system')
        assert.equal(await digest(mainProfile), before)
      }
      for (const mode of ['light', 'dark']) {
        await theme(mode); const stored = await digest(mainProfile)
        await systemDark(false); await systemDark(true)
        await assertColors(mode)
        assert.equal(await digest(mainProfile), stored)
      }
      await theme('system')
      await page.getByRole('tab', { name: '备份与数据', exact: true }).click()
      await page.getByRole('button', { name: '重置统计', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '重置统计数据？', exact: true })
      await dialog.waitFor()
      await dialog.evaluate(el => { el.dataset.themeWitness = 'portal-stays-mounted' })
      for (const dark of [false, true]) {
        await systemDark(dark)
        await page.waitForFunction(mode => document.documentElement.dataset.theme === mode, dark ? 'dark' : 'light')
        assert.equal(await dialog.getAttribute('data-theme-witness'), 'portal-stays-mounted')
        assert.equal(await dialog.evaluate(el => getComputedStyle(el).backgroundColor), palette[dark ? 'dark' : 'light'].surface)
        await assertControlVisible(application, page, dialog.getByRole('button', { name: '确认重置统计', exact: true }), 'narrow modal confirm')
        await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).webContents.send('toast', { type: 'info', message: '合成主题验收提示' }), await nativeWindowId(application, page))
        const toast = dialog.locator('.toast').last(); await toast.waitFor()
        assert.equal(await toast.evaluate(el => getComputedStyle(el).backgroundColor), palette[dark ? 'dark' : 'light'].surface)
        await screen(`${dark ? 'dark' : 'light'}-modal-toast`)
      }
      await page.keyboard.press('Escape')
    } finally { await restoreSystemFixture() }
  })

  await check('Reload first animation frame and enum-only preload reflect the latest saved theme, not launch state', async () => {
    await page.addInitScript(() => {
      globalThis.__themeFirstFrame = null
      requestAnimationFrame(() => { globalThis.__themeFirstFrame = { mode: document.documentElement.dataset.theme, keys: null }; window.api?.getTheme().then(value => { globalThis.__themeFirstFrame.keys = Object.keys(value).sort() }) })
    })
    for (const mode of ['light', 'dark']) {
      await theme(mode); await page.reload()
      await page.waitForFunction(() => globalThis.__themeFirstFrame?.keys)
      const frame = await page.evaluate(() => globalThis.__themeFirstFrame)
      assert.equal(frame.mode, mode); assert.deepEqual(frame.keys, ['preference', 'resolved'])
      await assertColors(mode)
    }
  })
  await check('Saved dark survives full application restart with native and renderer first screen aligned', async () => {
    await theme('dark'); await close(); await launch(mainProfile)
    assert.deepEqual(await snapshot(), { preference: 'dark', resolved: 'dark' })
    await assertColors('dark', { overlay: false })
  })
  await check('Confirmed import publishes its theme in the UI even when the follow-up read fails', async () => {
    await navigate('设置与路由')
    await page.getByRole('tab', { name: '备份与数据', exact: true }).click()
    await application.evaluate(({ ipcMain }) => {
      const channel = 'open-file-dialog'
      const handler = ipcMain._invokeHandlers.get(channel)
      globalThis.__keyhideFileMock = { channel, handler }
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, () => ({ success: true, content: JSON.stringify({ settings: { theme: 'light' } }) }))
    })
    try {
      await page.getByRole('button', { name: '选择配置文件', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '预览并确认导入', exact: true })
      await dialog.waitFor()
      await fault('get-data', async () => {
        await dialog.getByRole('button', { name: '确认覆盖并导入', exact: true }).click()
        await dialog.waitFor({ state: 'hidden' })
        await page.getByRole('tab', { name: '应用偏好', exact: true }).click()
        assert.equal(await page.getByLabel('颜色主题', { exact: true }).inputValue(), 'light')
        await assertColors('light')
      })
    } finally {
      await application.evaluate(({ ipcMain }) => {
        const f = globalThis.__keyhideFileMock
        ipcMain.removeHandler(f.channel); ipcMain.handle(f.channel, f.handler); delete globalThis.__keyhideFileMock
      })
    }
    await refreshUi()
  })
  await check('Confirmed clear publishes system in the UI despite a failed read and allows selecting the old theme again', async () => {
    await theme('dark')
    await page.getByRole('tab', { name: '备份与数据', exact: true }).click()
    await page.getByRole('button', { name: '清除数据', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '永久清除所有数据？', exact: true })
    await dialog.waitFor()
    await fault('get-data', async () => {
      await dialog.getByRole('button', { name: '确认清除所有数据', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      await page.getByRole('tab', { name: '应用偏好', exact: true }).click()
      assert.equal(await page.getByLabel('颜色主题', { exact: true }).inputValue(), 'system')
      assert.equal((await snapshot()).preference, 'system')
      await page.getByLabel('颜色主题', { exact: true }).selectOption('dark')
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && !document.querySelector('select[aria-label="颜色主题"]').disabled)
      assert.equal(await page.getByLabel('颜色主题', { exact: true }).inputValue(), 'dark')
      await assertColors('dark')
    })
    await refreshUi()
  })
  await check('Import and clear synchronize native appearance; invalid import retains confirmed theme', async () => {
    assert.equal((await page.evaluate(() => window.api.importConfig(JSON.stringify({ settings: { theme: 'light' } })))).success, true)
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
    await assertColors('light')
    const before = await snapshot()
    assert.equal((await page.evaluate(() => window.api.importConfig(JSON.stringify({ settings: { theme: 'invalid' } })))).success, false)
    assert.deepEqual(await snapshot(), before)
    await page.evaluate(() => window.api.clearAllData())
    assert.equal((await data()).settings.theme, 'system')
    assert.equal((await snapshot()).preference, 'system')
    await assertColors((await snapshot()).resolved)
  })
  await close()
  for (const missing of [false, true]) {
    const seed = missing ? structuredClone(fixture) : undefined
    if (seed) delete seed.settings.theme
    const directory = await profile(seed)
    await launch(directory)
    await check(`${missing ? 'Legacy missing theme' : 'New installation'} defaults to system on first screen`, async () => {
      assert.equal((await data()).settings.theme, 'system')
      const current = await snapshot(); assert.equal(current.preference, 'system')
      await assertColors(current.resolved, { overlay: false })
    })
    await close()
  }
  assert.equal(errors.length, 0, `Unexpected renderer errors: ${errors.join('; ')}`)
} catch (error) {
  errors.push(error.stack || String(error))
  console.error(error)
  if (page) await page.screenshot({ path: join(artifacts, 'theme-failure.png') }).catch(() => {})
  if (application) await application.evaluate(({ app }) => app.exit(1)).catch(() => {})
  process.exitCode = 1
} finally {
  try { await close() }
  finally { for (const directory of profiles) await rm(directory, { recursive: true, force: true }) }
  await writeFile(join(artifacts, 'theme-results.json'), JSON.stringify({ target: target || 'source', portable, checks, screenshots, errors, profilesRemoved: true }, null, 2))
}
console.log(JSON.stringify({ target: target || 'source', portable, checks: checks.length, artifacts, screenshots, profilesRemoved: true }, null, 2))
