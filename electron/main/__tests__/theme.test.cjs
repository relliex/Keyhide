const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const ts = require('typescript')
const { loadBackend } = require('./load-backend.cjs')
const root = path.resolve(__dirname, '..')
const validation = loadBackend()(path.join(root, 'config-validation.ts'))
const shared = loadBackend()(path.join(root, '../shared/types.ts'))
const plain = value => JSON.parse(JSON.stringify(value))
const defaults = () => ({
  platforms: [], logs: [],
  proxy: { port: 7860, host: '127.0.0.1', maskedApiKey: 'synthetic-theme-only', running: false, cors: false, timeout: 120000, logRequests: true, maxLogs: 2000 },
  settings: { routeMode: 'auto', defaultPlatformId: null, enableModelAliases: false, keyErrorPolicy: 'cooldown', autoStartProxy: false, minimizeToTray: false, theme: 'system' }
})

for (const theme of shared.THEME_PREFERENCES) {
  test(`theme ${theme} is accepted by full, patch, data and import validation`, () => {
    const data = defaults()
    assert.equal(validation.validateSettings({ ...data.settings, theme }).theme, theme)
    assert.deepEqual(validation.validateSettingsPatch({ theme }), { theme })
    assert.equal(validation.validateData({ ...data, settings: { ...data.settings, theme } }, data).settings.theme, theme)
    assert.equal(validation.validateImport({ settings: { theme } }, data).settings.theme, theme)
  })
}

test('missing legacy theme uses system, legal dark survives, sparse settings/import do not inject defaults', () => {
  const fresh = defaults()
  const legacy = { ...fresh.settings }
  delete legacy.theme
  assert.equal(validation.validateSettings(legacy).theme, 'system')
  assert.equal(validation.validateData({ ...fresh, settings: legacy }, fresh).settings.theme, 'system')
  const current = defaults(); current.settings.theme = 'dark'
  for (const patch of [{}, { theme: undefined }, { minimizeToTray: true, theme: undefined }, { minimizeToTray: true }, { autoStartProxy: true }, { routeMode: 'by-model' }]) {
    assert.equal(Object.hasOwn(validation.validateSettingsPatch(patch), 'theme'), false)
    assert.equal(validation.validateImport({ settings: patch }, current).settings.theme, 'dark')
  }
  assert.equal(validation.validateImport({ proxy: { timeout: 9000 } }, current).settings.theme, 'dark')
  assert.equal(validation.validateData(current, fresh).settings.theme, 'dark')
})

test('illegal themes are rejected at every configuration boundary', () => {
  const current = defaults()
  for (const theme of [null, '', 'Dark', 'auto', 'sepia', 0, true, [], {}, 'system\0', ' dark ']) {
    for (const operation of [
      () => validation.validateSettings({ ...current.settings, theme }),
      () => validation.validateSettingsPatch({ theme }),
      () => validation.validateData({ ...current, settings: { theme } }, current),
      () => validation.validateImport({ settings: { theme } }, current)
    ]) assert.throws(operation, /配置无效/)
  }
})

function encryptedFixture(profile, data) {
  fs.mkdirSync(path.join(profile, 'data'), { recursive: true })
  const salt = crypto.randomBytes(32), iv = crypto.randomBytes(16)
  const key = crypto.scryptSync(`${os.hostname()}-${os.userInfo().username}-keyhide-v1`, salt, 32)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()])
  fs.writeFileSync(path.join(profile, 'data/keyhide.salt'), salt)
  fs.writeFileSync(path.join(profile, 'data/keyhide.enc'), Buffer.concat([iv, cipher.getAuthTag(), encrypted]))
}
function databaseFixture(t, seed) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'keyhide-theme-unit-'))
  const previous = process.env.KEYHIDE_USER_DATA_DIR
  process.env.KEYHIDE_USER_DATA_DIR = profile
  if (seed) encryptedFixture(profile, seed)
  let fail = false
  const persistence = loadBackend()(path.join(root, 'persistence.ts'))
  const load = () => loadBackend({ './persistence': { ...persistence, atomicWriteFile(...args) {
    if (fail) throw new Error('synthetic theme write failure')
    return persistence.atomicWriteFile(...args)
  } } })(path.join(root, 'database.ts'))
  const db = load()
  t.after(() => {
    db.flushData()
    if (previous === undefined) delete process.env.KEYHIDE_USER_DATA_DIR
    else process.env.KEYHIDE_USER_DATA_DIR = previous
    fs.rmSync(profile, { recursive: true, force: true })
  })
  return { db, profile, restart: load, fail(value) { fail = value } }
}

test('fresh storage defaults to system; save/restart/import/clear preserve intended preferences', t => {
  const f = databaseFixture(t)
  assert.equal(f.db.getData().settings.theme, 'system')
  assert.equal(f.db.saveSettings({ theme: 'dark' }).theme, 'dark')
  assert.equal(f.db.saveSettings({ minimizeToTray: true }).theme, 'dark')
  assert.equal(f.db.saveSettings({ minimizeToTray: false, theme: undefined }).theme, 'dark')
  assert.equal(f.restart().getData().settings.theme, 'dark')
  f.db.importConfig({ settings: { theme: 'light' } })
  assert.equal(f.db.getData().settings.theme, 'light')
  f.db.importConfig({ settings: { routeMode: 'by-model' } })
  assert.equal(f.db.getData().settings.theme, 'light')
  f.db.clearAllData()
  assert.equal(f.db.getData().settings.theme, 'system')
  assert.equal(f.restart().getData().settings.theme, 'system')
})

for (const theme of ['dark', undefined]) {
  test(`encrypted legacy ${theme || 'missing'} theme loads without destructive migration`, t => {
    const seed = defaults()
    if (theme) seed.settings.theme = theme
    else delete seed.settings.theme
    const f = databaseFixture(t, seed)
    const before = fs.readFileSync(path.join(f.profile, 'data/keyhide.enc'))
    assert.equal(f.db.getData().settings.theme, theme || 'system')
    assert.deepEqual(fs.readFileSync(path.join(f.profile, 'data/keyhide.enc')), before)
  })
}

test('failed save/import/clear leaves both confirmed cache and encrypted storage unchanged', t => {
  const f = databaseFixture(t)
  f.db.saveSettings({ theme: 'dark' })
  const before = fs.readFileSync(path.join(f.profile, 'data/keyhide.enc'))
  f.fail(true)
  for (const operation of [() => f.db.saveSettings({ theme: 'light' }), () => f.db.importConfig({ settings: { theme: 'light' } }), () => f.db.clearAllData()]) {
    assert.throws(operation, /synthetic theme write failure/)
    assert.equal(f.db.getData().settings.theme, 'dark')
    assert.deepEqual(fs.readFileSync(path.join(f.profile, 'data/keyhide.enc')), before)
  }
  f.fail(false)
  assert.equal(f.restart().getData().settings.theme, 'dark')
})

function appearanceFixture(theme = 'system', systemDark = false) {
  const data = defaults(); data.settings.theme = theme
  let reads = 0, failed = false, sourceAtCreation
  const nativeTheme = new EventEmitter()
  nativeTheme.themeSource = 'system'
  Object.defineProperty(nativeTheme, 'shouldUseDarkColors', { get: () => nativeTheme.themeSource === 'system' ? systemDark : nativeTheme.themeSource === 'dark' })
  const windows = [], handlers = new Map(), sync = new Map()
  class Window extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.background = options.backgroundColor; this.overlay = options.titleBarOverlay
      sourceAtCreation = nativeTheme.themeSource
      this.webContents = new EventEmitter(); this.messages = []
      Object.assign(this.webContents, { send: (channel, payload) => this.messages.push({ channel, payload }), setWindowOpenHandler() {} })
      windows.push(this)
    }
    isDestroyed() { return false }
    setBackgroundColor(value) { this.background = value }
    setTitleBarOverlay(value) { this.overlay = value }
    loadFile() {} loadURL() {}
  }
  const database = {
    loadData() { reads++; return data }, getData: () => structuredClone(data),
    saveSettings(patch) { if (failed) throw new Error('synthetic save failure'); data.settings = validation.validateSettings({ ...data.settings, ...validation.validateSettingsPatch(patch) }); return { ...data.settings } },
    importConfig(value) { if (failed) throw new Error('synthetic import failure'); Object.assign(data, validation.validateImport(value, data)) },
    clearAllData() { if (failed) throw new Error('synthetic clear failure'); Object.assign(data, defaults()) }
  }
  const load = loadBackend({
    electron: { nativeTheme, BrowserWindow: Window, app: { getPath: () => 'synthetic-unused-window-placement' }, shell: {}, screen: {}, ipcMain: { on: (channel, callback) => sync.set(channel, callback), handle: (channel, callback) => handlers.set(channel, callback) }, dialog: {}, clipboard: {} },
    'node:fs': { readFileSync() { throw new Error('no window placement') }, writeFileSync() {} },
    './database': database,
    './proxy-server': { isProxyRunning: () => false },
    './upstream/manager': { clearRoutingState() {} },
    './persistence': {}
  })
  const appearance = load(path.join(root, 'window.ts'))
  const win = appearance.createWindow()
  load(path.join(root, 'ipc.ts')).registerIpc()
  return { appearance, data, nativeTheme, win, windows, handlers, sync, get sourceAtCreation() { return sourceAtCreation }, get reads() { return reads }, fail(value) { failed = value }, system(value) { systemDark = value; nativeTheme.emit('updated') } }
}
const colors = { light: { background: '#f3f5f8', color: '#ffffff', symbolColor: '#637084' }, dark: { background: '#101724', color: '#182233', symbolColor: '#9cabbe' } }
function assertAppearance(f, preference, resolved) {
  assert.deepEqual(f.appearance.getThemeSnapshot(), { preference, resolved })
  assert.equal(f.win.background, colors[resolved].background)
  assert.deepEqual(f.win.overlay, { color: colors[resolved].color, symbolColor: colors[resolved].symbolColor, height: 40 })
}
for (const preference of shared.THEME_PREFERENCES) for (const systemDark of [false, true]) {
  test(`native ${preference} / OS ${systemDark ? 'dark' : 'light'} is configured before window creation`, () => {
    const f = appearanceFixture(preference, systemDark)
    assert.equal(f.sourceAtCreation, preference)
    assertAppearance(f, preference, shared.resolveTheme(preference, systemDark))
    const event = {}; f.sync.get('get-theme-snapshot')(event)
    assert.deepEqual(Object.keys(event.returnValue).sort(), ['preference', 'resolved'])
    assert.deepEqual(event.returnValue, f.appearance.getThemeSnapshot())
  })
}

test('OS updates resolve system without reading/writing config; explicit themes remain stable', async () => {
  const f = appearanceFixture()
  const reads = f.reads
  f.system(true)
  assertAppearance(f, 'system', 'dark')
  assert.equal(f.reads, reads)
  assert.equal(f.data.settings.theme, 'system')
  assert.deepEqual(f.win.messages.at(-1), { channel: 'theme-changed', payload: { preference: 'system', resolved: 'dark' } })
  for (const mode of ['light', 'dark']) {
    await f.handlers.get('save-settings')({}, { theme: mode })
    assertAppearance(f, mode, mode)
    const messages = f.win.messages.length, explicitReads = f.reads
    f.system(false); f.system(true)
    assertAppearance(f, mode, mode)
    assert.equal(f.win.messages.length, messages)
    assert.equal(f.reads, explicitReads)
  }
})

test('successful save/import/clear sync native appearance; rejected transactions never publish', async () => {
  const f = appearanceFixture('dark')
  await f.handlers.get('save-settings')({}, { theme: 'light' })
  assertAppearance(f, 'light', 'light')
  assert.equal((await f.handlers.get('import-config')({}, JSON.stringify({ settings: { theme: 'dark' } }))).success, true)
  assertAppearance(f, 'dark', 'dark')
  f.fail(true)
  const messages = f.win.messages.length
  await assert.rejects(f.handlers.get('save-settings')({}, { theme: 'light' }), /synthetic save failure/)
  assert.equal((await f.handlers.get('import-config')({}, JSON.stringify({ settings: { theme: 'light' } }))).success, false)
  await assert.rejects(f.handlers.get('clear-all-data')({}), /synthetic clear failure/)
  assertAppearance(f, 'dark', 'dark')
  assert.equal(f.win.messages.length, messages)
  f.fail(false)
  await f.handlers.get('clear-all-data')({})
  assertAppearance(f, 'system', 'light')
})

function preloadFixture(snapshot, rootExists = true) {
  const exposed = {}, ipcRenderer = new EventEmitter(), calls = []
  const document = { documentElement: rootExists ? { dataset: {} } : null }
  let observer
  ipcRenderer.sendSync = channel => { calls.push(channel); return snapshot }
  ipcRenderer.invoke = async () => { throw new Error('unexpected async preload IPC') }
  const code = ts.transpileModule(fs.readFileSync(path.join(root, '../preload/index.ts'), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  vm.runInNewContext(code, {
    exports: {}, document, matchMedia: () => ({ matches: false }),
    MutationObserver: class { constructor(callback) { observer = { callback, disconnected: false } } observe() {} disconnect() { observer.disconnected = true } },
    require: name => name === 'electron' ? { ipcRenderer, contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value } } } : shared
  })
  return { exposed, ipcRenderer, calls, document, get observer() { return observer } }
}

test('preload boot and reload use a latest enum-only sync snapshot, even before html exists', async () => {
  for (const snapshot of [{ preference: 'dark', resolved: 'dark' }, { preference: 'light', resolved: 'light' }, { preference: 'system', resolved: 'dark' }]) {
    const f = preloadFixture({ ...snapshot, key: 'synthetic-not-to-be-exposed', settings: { theme: 'light' } }, false)
    assert.deepEqual(f.calls, ['get-theme-snapshot'])
    f.document.documentElement = { dataset: {} }; f.observer.callback()
    assert.equal(f.observer.disconnected, true)
    assert.equal(f.document.documentElement.dataset.theme, snapshot.resolved)
    assert.deepEqual(plain(await f.exposed.api.getTheme()), snapshot)
  }
})

test('preload validates theme events, updates DOM without React, and cleans up callbacks', async () => {
  const f = preloadFixture({ preference: 'dark', resolved: 'dark' })
  const delivered = [], unsubscribe = f.exposed.api.onThemeChanged(value => delivered.push(value))
  for (const value of [null, {}, { preference: 'light', resolved: 'dark' }, { preference: 'sepia', resolved: 'light' }, { preference: 'dark', resolved: 'system' }]) f.ipcRenderer.emit('theme-changed', {}, value)
  assert.equal(f.document.documentElement.dataset.theme, 'dark')
  assert.equal(delivered.length, 0)
  f.ipcRenderer.emit('theme-changed', {}, { preference: 'system', resolved: 'light', proxy: { maskedApiKey: 'synthetic' } })
  assert.deepEqual(plain(await f.exposed.api.getTheme()), { preference: 'system', resolved: 'light' })
  assert.equal(f.document.documentElement.dataset.theme, 'light')
  assert.deepEqual(plain(delivered), [{ preference: 'system', resolved: 'light' }])
  unsubscribe()
  f.ipcRenderer.emit('theme-changed', {}, { preference: 'system', resolved: 'dark' })
  assert.equal(delivered.length, 1)
  assert.equal(f.document.documentElement.dataset.theme, 'dark')
})
