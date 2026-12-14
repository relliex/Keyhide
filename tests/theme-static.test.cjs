const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const postcss = require('postcss')
const { inflateSync } = require('node:zlib')
const tailwind = require('tailwindcss')
const root = path.resolve(__dirname, '..')
const plain = value => JSON.parse(JSON.stringify(value))

// Isolated renderer fixture: no Electron, actual browser, clipboard, network, or real config.
function loader({ api = {}, modules = {}, globals = {} } = {}) {
  const cache = new Map()
  const context = vm.createContext({ window: { api }, console, setTimeout: () => 1, clearTimeout() {}, crypto: { randomUUID: () => 'synthetic-toast' }, structuredClone, URLSearchParams, Error, ...globals })
  function load(filename) {
    filename = path.resolve(filename)
    if (cache.has(filename)) return cache.get(filename).exports
    const module = { exports: {} }; cache.set(filename, module)
    const requireScoped = name => {
      if (Object.hasOwn(modules, name)) return modules[name]
      if (!name.startsWith('.')) return require(name)
      const base = path.resolve(path.dirname(filename), name)
      return load(fs.existsSync(`${base}.ts`) ? `${base}.ts` : `${base}.tsx`)
    }
    const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX } }).outputText
    vm.runInContext(`(function(require,module,exports){${output}\n})`, context, { filename })(requireScoped, module, module.exports)
    return module.exports
  }
  return load
}
const read = filename => fs.readFileSync(path.join(root, filename), 'utf8')

test('theme-owned TypeScript modules pass scoped semantic diagnostics without emit', () => {
  const groups = [
    ['tsconfig.node.json', ['electron/shared/types.ts', 'electron/main/config-validation.ts', 'electron/main/window.ts', 'electron/main/index.ts', 'electron/main/ipc.ts', 'electron/preload/index.ts']],
    ['tsconfig.web.json', ['src/lib/theme.ts', 'src/main.tsx', 'src/pages/Settings.tsx', 'src/dev/browser-api.ts', 'src/components/Sidebar.tsx']]
  ]
  for (const [config, files] of groups) {
    const filename = path.join(root, config)
    const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(filename, ts.sys.readFile).config, ts.sys, root)
    const owned = files.map(file => path.resolve(root, file))
    const program = ts.createProgram({ rootNames: [...owned, ...parsed.fileNames.filter(file => file.endsWith('.d.ts'))], options: { ...parsed.options, typeRoots: [path.join(root, 'node_modules/@types')], noEmit: true, composite: false, incremental: false } })
    const diagnostics = ts.getPreEmitDiagnostics(program).filter(diagnostic => !diagnostic.file || owned.includes(path.resolve(diagnostic.file.fileName)))
    assert.equal(diagnostics.length, 0, ts.formatDiagnosticsWithColorAndContext(diagnostics, { getCurrentDirectory: () => root, getCanonicalFileName: file => file, getNewLine: () => '\n' }))
  }
})

const themeCss = read('src/styles/theme.css')
const indexCss = read('src/index.css')
const modelCss = read('src/styles/model-workspace.css')
const tokens = mode => {
  const values = {}
  postcss.parse(themeCss).walkRules(rule => {
    if (rule.selector === ':root' || (mode === 'dark' && rule.selector === "html[data-theme='dark']")) rule.walkDecls(declaration => { values[declaration.prop] = declaration.value })
  })
  return values
}
function rgb(value, values) {
  if (value.startsWith('var(')) return rgb(values[value.slice(4, -1)], values)
  if (value.startsWith('#')) {
    let hex = value.slice(1)
    if (hex.length === 3) hex = [...hex].map(c => c + c).join('')
    return [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16))
  }
  return value.split(/\s+/).map(Number)
}
function contrast(a, b) {
  const luminance = color => color.map(c => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }).reduce((total, c, i) => total + c * [0.2126, 0.7152, 0.0722][i], 0)
  const first = luminance(a), second = luminance(b)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

for (const mode of ['light', 'dark']) test(`${mode} text, status colors and primary/hover button labels meet 4.5:1`, () => {
  const values = tokens(mode)
  for (const foreground of ['ink', 'secondary', 'muted', 'action', 'success', 'warning', 'danger']) {
    for (const surface of ['canvas', 'surface', 'control']) assert(contrast(rgb(values[`--${foreground}-rgb`], values), rgb(values[`--${surface}-rgb`], values)) >= 4.5, `${mode} ${foreground}/${surface}`)
  }
  for (const action of ['action-rgb', 'action-hover-rgb']) assert(contrast(rgb(values['--on-action'], values), rgb(values[`--${action}`], values)) >= 4.5, `${mode} on-action/${action}`)
})

test('resolved mode is selected only on html; hand-written and model CSS have no hard-coded colors', () => {
  assert.match(themeCss, /html\[data-theme='dark'\]/)
  assert.doesNotMatch(themeCss + indexCss + modelCss, /@media\s*\(prefers-color-scheme|\.dark\b|body\[data-theme/)
  assert.doesNotMatch(indexCss + modelCss, /#[0-9a-f]{3,8}\b|rgb\(\s*\d|text-white|bg-white/i)
  assert.match(indexCss, /color-scheme: inherit/)
  assert.match(indexCss, /select option\s*\{[^}]*var\(--surface\)/)
  for (const name of ['selection', 'selection-ink', 'scrollbar', 'scrollbar-hover', 'backdrop-rgb', 'on-action']) assert(indexCss.includes(`var(--${name})`), name)
  assert.match(modelCss, /--model-warning: var\(--warning\)/)
  assert.match(read('src/main.tsx'), /startThemeSync\(\)/)
  assert.doesNotMatch(read('src/App.tsx'), /key=\{[^}]*theme/)
})

test('Tailwind opacity utilities and six pages/portals compile against shared RGB channels in memory', async () => {
  const config = require(path.join(root, 'tailwind.config.js'))
  for (const group of [config.theme.extend.colors.bg, config.theme.extend.colors.text, config.theme.extend.colors.border, config.theme.extend.colors.accent]) {
    for (const value of Object.values(group)) assert.match(value, /rgb\(var\(--[a-z-]+-rgb\) \/ <alpha-value>\)/)
  }
  const content = fs.readdirSync(path.join(root, 'src/pages')).filter(name => name.endsWith('.tsx')).map(name => ({ raw: read(`src/pages/${name}`), extension: 'tsx' }))
  for (const name of ['ui', 'Toast', 'CommandPalette', 'Sidebar', 'PageSections']) content.push({ raw: read(`src/components/${name}.tsx`), extension: 'tsx' })
  content.push({ raw: 'border-border/70 bg-accent/10 border-warning/30 bg-danger/5 bg-success/5', extension: 'html' })
  const output = await postcss([tailwind({ ...config, content })]).process(indexCss.replace("@import './styles/theme.css';", themeCss), { from: path.join(root, 'src/index.css') })
  assert.match(output.css, /\.bg-accent\\\/10\s*\{\s*background-color: rgb\(var\(--action-rgb\) \/ 0\.1\)/)
  assert.match(output.css, /\.border-border\\\/70\s*\{\s*border-color: rgb\(var\(--line-rgb\) \/ 0\.7\)/)
  assert.match(output.css, /\.button-primary\s*\{[^}]*color: var\(--on-action\)/)
  for (const selector of ['.modal-panel', '.modal-backdrop', '.toast', '.input:focus', '.button-primary:hover:not(:disabled)', '.page-tab:hover']) assert(output.css.includes(selector), selector)
})

test('Mac icon uses a sufficiently large transparent derivative of the shared brand', () => {
  const config = JSON.parse(read('package.json'))
  const png = fs.readFileSync(path.join(root, config.build.mac.icon))
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert(png.readUInt32BE(16) >= 512)
  assert(png.readUInt32BE(20) >= 512)
  assert.equal(png[25], 6, 'The mac derivative retains an alpha channel')
})

test('Sidebar uses existing PNG master without an extra blue background or a substitute glyph', () => {
  const source = read('src/components/Sidebar.tsx')
  assert.match(source, /import brandIcon from '\.\.\/\.\.\/resources\/icon\.png'/)
  assert.match(source, /<img src=\{brandIcon\}/)
  assert.doesNotMatch(source, /ShieldCheck/)
  const rules = postcss.parse(indexCss)
  rules.walkRules(rule => { if (rule.selector === '.brand-mark') rule.walkDecls(declaration => assert.notEqual(declaration.prop, 'background')) })
  const png = fs.readFileSync(path.join(root, 'resources/icon.png')), ico = fs.readFileSync(path.join(root, 'resources/icon.ico'))
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(ico.readUInt16LE(2), 1)
  assert(ico.readUInt16LE(4) >= 1)
})

// Decode the existing 8-bit RGBA masters with built-in zlib, avoiding image dependencies.
function decodeBrandPng(buffer) {
  assert.equal(buffer[24], 8); assert.equal(buffer[25], 6); assert.equal(buffer[28], 0)
  const width = buffer.readUInt32BE(16), height = buffer.readUInt32BE(20), blocks = []
  for (let cursor = 8; cursor < buffer.length;) {
    const size = buffer.readUInt32BE(cursor), type = buffer.toString('ascii', cursor + 4, cursor + 8)
    if (type === 'IDAT') blocks.push(buffer.subarray(cursor + 8, cursor + 8 + size))
    cursor += size + 12
  }
  const raw = inflateSync(Buffer.concat(blocks)), stride = width * 4, pixels = Buffer.alloc(stride * height)
  const paeth = (a, b, c) => { const p = a + b - c, da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c); return da <= db && da <= dc ? a : db <= dc ? b : c }
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? pixels[y * stride + x - 4] : 0, above = y ? pixels[(y - 1) * stride + x] : 0, diagonal = y && x >= 4 ? pixels[(y - 1) * stride + x - 4] : 0
      const prediction = [0, left, above, Math.floor((left + above) / 2), paeth(left, above, diagonal)][filter]
      assert.notEqual(prediction, undefined)
      pixels[y * stride + x] = (raw[y * (stride + 1) + 1 + x] + prediction) & 255
    }
  }
  return { width, height, pixels }
}

test('Sidebar PNG and existing ICO share the same artwork at different raster sizes', () => {
  const png = decodeBrandPng(fs.readFileSync(path.join(root, 'resources/icon.png')))
  const ico = fs.readFileSync(path.join(root, 'resources/icon.ico'))
  const entry = 6 + (ico.readUInt16LE(4) - 1) * 16, start = ico.readUInt32LE(entry + 12)
  const icon = decodeBrandPng(ico.subarray(start, start + ico.readUInt32LE(entry + 8)))
  assert.equal(png.width / icon.width, png.height / icon.height)
  const scale = png.width / icon.width
  assert(Number.isInteger(scale))
  let difference = 0, samples = 0
  for (let y = 2; y < icon.height; y += 7) for (let x = 2; x < icon.width; x += 7) {
    for (let channel = 0; channel < 4; channel++) {
      let sum = 0
      for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++) sum += png.pixels[((y * scale + sy) * png.width + x * scale + sx) * 4 + channel]
      difference += Math.abs(sum / (scale * scale) - icon.pixels[(y * icon.width + x) * 4 + channel]); samples++
    }
  }
  assert(difference / samples < 6, `PNG does not match the existing ICO master: mean channel difference ${difference / samples}`)
})

test('preload snapshot bridge adds no CSP relaxation or full-configuration bootstrap', () => {
  assert.match(read('src/index.html'), /object-src 'none'; base-uri 'self'; form-action 'none'/)
  assert.doesNotMatch(read('src/index.html'), /unsafe-eval/)
  const source = read('electron/preload/index.ts')
  assert.match(source, /sendSync\('get-theme-snapshot'\)/)
  assert.doesNotMatch(source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ''), /additionalArguments|localStorage|executeJavaScript/)
})

function themeControllerFixture(api) {
  const document = { documentElement: { dataset: { theme: 'dark' } } }
  const start = loader({ api, globals: { document } })(path.join(root, 'src/lib/theme.ts')).startThemeSync
  return { document, start }
}

test('late startup reads cannot overwrite a newer confirmed theme event', async () => {
  let resolve, callback, removed = false
  const f = themeControllerFixture({ getTheme: () => new Promise(accept => { resolve = accept }), onThemeChanged: listener => { callback = listener; return () => { removed = true } } })
  const cleanup = f.start()
  callback({ preference: 'light', resolved: 'light' })
  resolve({ preference: 'dark', resolved: 'dark' }); await Promise.resolve(); await Promise.resolve()
  assert.equal(f.document.documentElement.dataset.theme, 'light')
  cleanup(); assert.equal(removed, true)
  callback({ preference: 'dark', resolved: 'dark' })
  assert.equal(f.document.documentElement.dataset.theme, 'light')
})

test('failed startup theme reads preserve preload appearance', async () => {
  const f = themeControllerFixture({ getTheme: async () => { throw new Error('synthetic snapshot failure') }, onThemeChanged: () => () => {} })
  f.start(); await Promise.resolve(); await Promise.resolve()
  assert.equal(f.document.documentElement.dataset.theme, 'dark')
})

const initialData = () => ({ platforms: [], logs: [], proxy: { running: false, maxLogs: 2000 }, settings: { theme: 'dark', routeMode: 'auto', defaultPlatformId: null, minimizeToTray: false } })
test('renderer rejected theme save does not publish, refresh, or change the confirmed dropdown', async () => {
  const data = initialData(); let reads = 0
  const load = loader({ api: { saveSettings: async patch => { assert.deepEqual(plain(patch), { theme: 'light' }); throw new Error('synthetic write rejection') }, getData: async () => { reads++; return data } } })
  const store = load(path.join(root, 'src/stores/app.ts')).useAppStore
  store.setState({ data, loading: false })
  await assert.rejects(store.getState().saveSettings({ theme: 'light' }), /synthetic write rejection/)
  assert.equal(store.getState().data.settings.theme, 'dark')
  assert.equal(reads, 0)
})

test('renderer confirmed theme survives refresh failure and does not save unrelated routing', async () => {
  const data = initialData(); const saved = { ...data.settings, theme: 'light' }
  const load = loader({ api: { saveSettings: async patch => { assert.deepEqual(plain(patch), { theme: 'light' }); return saved }, getData: async () => { throw new Error('synthetic read rejection') } } })
  const store = load(path.join(root, 'src/stores/app.ts')).useAppStore
  store.setState({ data, loading: false })
  await store.getState().saveSettings({ theme: 'light' })
  assert.deepEqual(plain(store.getState().data.settings), saved)
  assert.equal(store.getState().data.settings.routeMode, 'auto')
  assert.equal(store.getState().error, 'synthetic read rejection')
})

test('Settings theme handler submits only theme and leaves routingDraft intact on success and failure', async () => {
  for (const fail of [false, true]) {
    const calls = [], stateChanges = []
    const data = initialData()
    const state = { data, loading: false, proxyRunning: false, proxyBusy: false, error: null, showToast() {}, saveSettings: async value => { calls.push(plain(value)); if (fail) throw new Error('synthetic failure') } }
    let hook = 0
    const components = new Proxy({}, { get: (_target, name) => name })
    const jsx = (type, props) => ({ type, props })
    const load = loader({ modules: {
      react: { useState(initial) { const index = hook++; return [index === 0 ? { routeMode: 'by-model', defaultPlatformId: null } : initial, value => stateChanges.push({ index, value })] } },
      'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
      'lucide-react': components,
      '../components/ui': components,
      '../components/UnsavedChangesGuard': { UnsavedChangesGuard: 'guard' },
      '../components/PageSections': { PageSections: 'sections', usePageSection: () => ['general', () => {}] },
      '../stores/app': { useAppStore: selector => selector(state) }
    } })
    const tree = load(path.join(root, 'src/pages/Settings.tsx')).Settings()
    function locate(value) {
      if (!value || typeof value !== 'object') return null
      if (value.props?.['aria-label'] === '颜色主题') return value
      for (const child of Object.values(value)) { const found = locate(child); if (found) return found }
      return null
    }
    const selector = locate(tree)
    assert.equal(selector.props.value, 'dark')
    selector.props.onChange('light')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, [{ theme: 'light' }])
    assert.equal(stateChanges.some(change => change.index === 0), false, 'Never clear or save the existing routingDraft')
  }
})

function browserFixture(storage = new Map(), dark = false) {
  const document = { documentElement: { dataset: {} } }
  const window = {}, media = { matches: dark, addEventListener(_name, callback) { this.callback = callback } }
  let fail = false, writes = 0
  const storageApi = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => { if (fail) throw new Error('synthetic storage failure'); writes++; storage.set(key, value) } }
  loader({ globals: { window, document, localStorage: storageApi, matchMedia: () => media, crypto: { randomUUID: () => 'synthetic-id' } } })(path.join(root, 'src/dev/browser-api.ts')).installBrowserPreview()
  return { window, document, media, get writes() { return writes }, fail(value) { fail = value } }
}

test('browser simulation persists switching, reloads latest preference, follows OS without writes and keeps explicit stable', async () => {
  const storage = new Map(), f = browserFixture(storage)
  assert.equal((await f.window.api.getTheme()).preference, 'system')
  await f.window.api.saveSettings({ theme: 'dark' })
  assert.equal(f.document.documentElement.dataset.theme, 'dark')
  const reloaded = browserFixture(storage)
  assert.equal(reloaded.document.documentElement.dataset.theme, 'dark')
  reloaded.media.matches = false; reloaded.media.callback()
  assert.equal(reloaded.document.documentElement.dataset.theme, 'dark')
  await reloaded.window.api.saveSettings({ theme: 'system' })
  const writes = reloaded.writes
  reloaded.media.matches = true; reloaded.media.callback()
  assert.equal(reloaded.document.documentElement.dataset.theme, 'dark')
  assert.equal(reloaded.writes, writes)
  assert.equal((await reloaded.window.api.getData()).settings.theme, 'system')
})

test('browser failed settings/import/clear and illegal themes retain confirmed appearance and storage', async () => {
  const f = browserFixture()
  await f.window.api.saveSettings({ theme: 'dark' })
  f.fail(true)
  await assert.rejects(f.window.api.saveSettings({ theme: 'light' }), /synthetic storage failure/)
  assert.equal((await f.window.api.importConfig(JSON.stringify({ settings: { theme: 'light' } }))).success, false)
  await assert.rejects(f.window.api.clearAllData(), /synthetic storage failure/)
  assert.equal((await f.window.api.getData()).settings.theme, 'dark')
  assert.equal(f.document.documentElement.dataset.theme, 'dark')
  f.fail(false)
  await assert.rejects(f.window.api.saveSettings({ theme: 'sepia' }), /外观偏好无效/)
  assert.equal((await f.window.api.importConfig(JSON.stringify({ settings: { theme: null } }))).success, false)
  await f.window.api.saveSettings({ minimizeToTray: true })
  assert.equal((await f.window.api.getData()).settings.theme, 'dark')
  await f.window.api.importConfig(JSON.stringify({ settings: { routeMode: 'by-model' } }))
  assert.equal((await f.window.api.getData()).settings.theme, 'dark')
  await f.window.api.clearAllData()
  assert.equal((await f.window.api.getData()).settings.theme, 'system')
})
