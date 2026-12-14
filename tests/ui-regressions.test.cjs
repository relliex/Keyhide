const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const root = path.resolve(__dirname, '..')

// Renderer-only fixture: no Electron, storage, sockets, or provider calls.
function loadUi(api = {}, modules = {}, globals = {}) {
  const cache = new Map()
  const context = vm.createContext({
    window: { api }, crypto: { randomUUID: () => 'test-toast' },
    setTimeout: () => 1, clearTimeout: () => {}, console, Error, URLSearchParams, ...globals
  })
  function load(filename) {
    filename = path.resolve(filename)
    if (cache.has(filename)) return cache.get(filename).exports
    const module = { exports: {} }
    cache.set(filename, module)
    const scopedRequire = (name) => {
      if (Object.hasOwn(modules, name)) return modules[name]
      if (!name.startsWith('.')) return require(name)
      const base = path.resolve(path.dirname(filename), name)
      return load(fs.existsSync(`${base}.ts`) ? `${base}.ts` : `${base}.tsx`)
    }
    const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX }
    }).outputText
    vm.runInContext(`(function(require, module, exports) {\n${source}\n})`, context, { filename })(scopedRequire, module, module.exports)
    return module.exports
  }
  return load
}
const plain = (value) => JSON.parse(JSON.stringify(value))
const initial = () => ({
  platforms: [{ id: 'platform', name: 'Mock platform', models: ['real-model'], modelAliases: [], keys: [] }],
  proxy: { running: false, timeout: 120000, maxLogs: 2000 }, settings: { enableModelAliases: false }, logs: []
})
for (const operation of ['clearAllData', 'importConfig']) {
  test(`confirmed ${operation} publishes its complete snapshot before a failed refresh`, async () => {
    const original = initial()
    original.settings.theme = 'dark'
    const confirmed = { ...initial(), platforms: [], logs: [], settings: { ...original.settings, theme: 'system' } }
    let store
    const api = {
      clearAllData: async () => confirmed,
      importConfig: async () => ({ success: true, message: 'saved', data: confirmed }),
      getData: async () => {
        assert.equal(store.getState().data.settings.theme, 'system')
        assert.equal(store.getState().data.platforms.length, 0)
        throw new Error('synthetic refresh failure')
      }
    }
    store = loadUi(api)(path.join(root, 'src/stores/app.ts')).useAppStore
    store.setState({ data: original, loading: false })
    await store.getState()[operation]('{}')
    assert.deepEqual(plain(store.getState().data), confirmed)
    assert.equal(store.getState().error, 'synthetic refresh failure')
  })
  test(`rejected ${operation} keeps the confirmed snapshot and does not refresh`, async () => {
    const original = initial()
    original.settings.theme = 'dark'
    let reads = 0
    const api = {
      clearAllData: async () => { throw new Error('synthetic write failure') },
      importConfig: async () => ({ success: false, message: 'synthetic write failure' }),
      getData: async () => { reads++; return initial() }
    }
    const store = loadUi(api)(path.join(root, 'src/stores/app.ts')).useAppStore
    store.setState({ data: original, loading: false })
    await assert.rejects(store.getState()[operation]('{}'), /synthetic write failure/)
    assert.deepEqual(plain(store.getState().data), original)
    assert.equal(reads, 0)
  })
}

const update = { platformId: 'platform', model: 'real-model', aliases: ['public'], showOriginal: false, maxContextTokens: 64000, expectedAliases: [], expectedShowOriginal: true, expectedMaxContextTokens: null }
const cooldownRoutingData = () => {
  const data = initial()
  const owned = id => ({ id, name: id, enabled: true, upstreamProtocol: 'openai-responses', models: [`real-${id}`], modelAliases: [{ model: `real-${id}`, aliases: ['shared-public'], showOriginal: false }], keys: [{ id: `key-${id}`, key: `synthetic-${id}`, status: 'active', lastError: null, errorStreak: 0, quotaLimit: 0, quotaUsed: 0 }] })
  data.platforms = [owned('a'), owned('b')]
  data.platforms[1].keys[0] = { ...data.platforms[1].keys[0], status: 'error', lastError: 'synthetic rate limit', errorStreak: 2, retryAt: Date.now() + 120000 }
  data.settings = { enableModelAliases: true, routeMode: 'auto', defaultPlatformId: 'b' }
  return data
}

test('timeout decimal input preserves millisecond precision without float-integer checks', () => {
  const { parseProxyTimeout } = loadUi()(path.join(root, 'src/lib/proxy-timeout.ts'))
  for (const [seconds, milliseconds] of [['16.1', 16100], ['64.1', 64100], ['16.101', 16101], ['0.1', 100], ['.100', 100], ['3600', 3600000], ['120.000', 120000], [' 64.100 ', 64100]]) {
    assert.equal(parseProxyTimeout(seconds), milliseconds, seconds)
  }
  for (const seconds of ['', ' ', '16.1001', '16.1000', '0.099', '3600.001', '-1', '1e2', '0x10', 'Infinity', 'NaN', '1,5']) {
    assert.equal(parseProxyTimeout(seconds), null, seconds)
  }
})

test('confirmed model save publishes IPC platform before refresh and survives a failed read', async () => {
  const original = initial()
  const saved = { ...original.platforms[0], modelAliases: [{ model: update.model, aliases: update.aliases, showOriginal: false, maxContextTokens: 64000 }] }
  let refreshStarted = false, store
  const load = loadUi({
    saveModelAliases: async (request) => { assert.deepEqual(plain(request), update); return saved },
    getData: async () => {
      refreshStarted = true
      assert.deepEqual(plain(store.getState().data.platforms[0]), saved, 'Publish before starting refresh')
      throw new Error('synthetic refresh failure')
    }
  })
  store = load(path.join(root, 'src/stores/app.ts')).useAppStore
  store.setState({ data: original, loading: false })
  await store.getState().saveModelAliases(update)
  assert.equal(refreshStarted, true)
  assert.deepEqual(plain(store.getState().data.platforms[0]), saved)
  assert.equal(store.getState().error, 'synthetic refresh failure')
  assert.equal(store.getState().toasts.some((toast) => toast.type === 'error'), false)
})

test('write failure rejects without changing model snapshot or masking the failure as a refresh', async () => {
  const original = initial()
  let readCount = 0
  const load = loadUi({ saveModelAliases: async () => { throw new Error('synthetic save conflict') }, getData: async () => { readCount++; return original } })
  const store = load(path.join(root, 'src/stores/app.ts')).useAppStore
  store.setState({ data: original, loading: false })
  await assert.rejects(store.getState().saveModelAliases(update), /synthetic save conflict/)
  assert.deepEqual(plain(store.getState().data), original)
  assert.equal(readCount, 0)
})

test('subsequent save uses confirmed snapshot after refresh failure and later refresh clears warning', async () => {
  const backend = initial()
  let failReads = true
  const load = loadUi({
    saveModelAliases: async (request) => {
      const current = backend.platforms[0].modelAliases[0]
      assert.deepEqual(plain(request.expectedAliases), current?.aliases || [])
      assert.equal(request.expectedShowOriginal, current?.showOriginal ?? true)
      assert.equal(request.expectedMaxContextTokens, current?.maxContextTokens ?? null)
      backend.platforms[0] = { ...backend.platforms[0], modelAliases: [{ model: request.model, aliases: request.aliases, showOriginal: request.showOriginal, maxContextTokens: request.maxContextTokens }] }
      return plain(backend.platforms[0])
    },
    getData: async () => { if (failReads) throw new Error('synthetic refresh failure'); return plain(backend) }
  })
  const store = load(path.join(root, 'src/stores/app.ts')).useAppStore
  store.setState({ data: plain(backend), loading: false })
  await store.getState().saveModelAliases(update)
  const confirmed = store.getState().data.platforms[0].modelAliases[0]
  await store.getState().saveModelAliases({ ...update, aliases: ['next'], maxContextTokens: 128000, expectedAliases: confirmed.aliases, expectedShowOriginal: confirmed.showOriginal, expectedMaxContextTokens: confirmed.maxContextTokens })
  assert.equal(store.getState().data.platforms[0].modelAliases[0].aliases[0], 'next')
  failReads = false
  await store.getState().loadData()
  assert.equal(store.getState().error, null)
  assert.deepEqual(plain(store.getState().data), backend)
})

test('read begun before a confirmed write cannot restore a stale save baseline', async () => {
  const original = initial()
  const saved = { ...original.platforms[0], modelAliases: [{ model: update.model, aliases: update.aliases, showOriginal: false, maxContextTokens: 64000 }] }
  let resolveOldRead, reads = 0
  const load = loadUi({
    getData: () => ++reads === 1 ? new Promise((accept) => { resolveOldRead = accept }) : Promise.reject(new Error('synthetic refresh failure')),
    saveModelAliases: async () => saved
  })
  const store = load(path.join(root, 'src/stores/app.ts')).useAppStore
  store.setState({ data: original, loading: false })
  const oldRead = store.getState().loadData()
  await store.getState().saveModelAliases(update)
  resolveOldRead(original)
  await oldRead
  assert.deepEqual(plain(store.getState().data.platforms[0]), saved)
  assert.equal(store.getState().error, 'synthetic refresh failure')
})

test('obsolete failed reads cannot restore warning after a newer successful read', async (t) => {
  for (const action of ['loadData', 'saveModelAliases', 'startProxy', 'stopProxy']) {
    await t.test(action, async () => {
      const original = initial()
      original.proxy.running = action === 'stopProxy'
      const saved = { ...original.platforms[0], modelAliases: [{ model: update.model, aliases: update.aliases, showOriginal: false, maxContextTokens: 64000 }] }
      const latest = { ...original, platforms: [saved], proxy: { ...original.proxy, running: action === 'startProxy' }, logs: [{ id: 'latest-read' }] }
      const success = { success: true, message: 'synthetic control success' }
      let rejectOldRead, markOldReadStarted, reads = 0
      const oldReadStarted = new Promise((resolve) => { markOldReadStarted = resolve })
      const load = loadUi({
        saveModelAliases: async () => saved,
        startProxy: async () => success,
        stopProxy: async () => success,
        getData: () => ++reads === 1 ? new Promise((_, reject) => {
          rejectOldRead = reject
          markOldReadStarted()
        }) : Promise.resolve(latest)
      })
      const store = load(path.join(root, 'src/stores/app.ts')).useAppStore
      store.setState({ data: original, loading: false, proxyRunning: original.proxy.running })
      const oldAction = action === 'saveModelAliases' ? store.getState().saveModelAliases(update) : store.getState()[action]()
      await oldReadStarted
      await store.getState().loadData()
      assert.equal(store.getState().error, null)
      rejectOldRead(new Error('obsolete refresh failure'))
      const result = await oldAction
      assert.equal(store.getState().error, null)
      assert.deepEqual(plain(store.getState().data), latest)
      assert.equal(store.getState().proxyRunning, latest.proxy.running)
      if (action === 'startProxy' || action === 'stopProxy') {
        assert.deepEqual(plain(result), success)
        assert.equal(store.getState().toasts.at(-1).type, 'success')
      }
    })
  }
})

test('a current failed read retains data and a successful read clears its warning', async () => {
  const original = initial()
  const latest = { ...original, logs: [{ id: 'recovered-read' }] }
  let failReads = true
  const load = loadUi({ getData: async () => {
    if (failReads) throw new Error('current refresh failure')
    return latest
  } })
  const store = load(path.join(root, 'src/stores/app.ts')).useAppStore
  store.setState({ data: original, loading: false })
  await store.getState().loadData()
  assert.equal(store.getState().error, 'current refresh failure')
  assert.deepEqual(plain(store.getState().data), original)
  assert.equal(store.getState().refreshing, false)
  failReads = false
  await store.getState().loadData()
  assert.equal(store.getState().error, null)
  assert.deepEqual(plain(store.getState().data), latest)
  assert.equal(store.getState().loading, false)
  assert.equal(store.getState().refreshing, false)
})

test('proxy/settings saves also retain confirmed values when refresh fails', async () => {
  const original = initial()
  const proxy = { ...original.proxy, timeout: 16100 }
  const settings = { ...original.settings, enableModelAliases: true }
  const load = loadUi({ saveProxyConfig: async () => proxy, saveSettings: async () => settings, getData: async () => { throw new Error('synthetic refresh failure') } })
  const store = load(path.join(root, 'src/stores/app.ts')).useAppStore
  store.setState({ data: original, loading: false })
  await store.getState().saveProxyConfig({ timeout: 16100 })
  await store.getState().saveSettings({ enableModelAliases: true })
  assert.deepEqual(plain(store.getState().data.proxy), proxy)
  assert.deepEqual(plain(store.getState().data.settings), settings)
  assert.equal(store.getState().error, 'synthetic refresh failure')
})

test('confirmed deletion publishes removed platform and default before a failed refresh', async () => {
  const original = initial()
  original.settings.defaultPlatformId = 'platform'
  let store
  const load = loadUi({ deletePlatform: async () => {}, getData: async () => {
    assert.equal(store.getState().data.platforms.length, 0)
    assert.equal(store.getState().data.settings.defaultPlatformId, null)
    throw new Error('synthetic delete refresh failure')
  } })
  store = load(path.join(root, 'src/stores/app.ts')).useAppStore
  store.setState({ data: original, loading: false })
  await store.getState().deletePlatform('platform')
  assert.equal(store.getState().data.platforms.length, 0)
  assert.equal(store.getState().data.settings.defaultPlatformId, null)
  assert.equal(store.getState().error, 'synthetic delete refresh failure')
})

test('rejected deletion leaves confirmed state unchanged without a refresh', async () => {
  const original = initial()
  let reads = 0
  const load = loadUi({ deletePlatform: async () => { throw new Error('synthetic delete rejection') }, getData: async () => { reads++; return original } })
  const store = load(path.join(root, 'src/stores/app.ts')).useAppStore
  store.setState({ data: original, loading: false })
  await assert.rejects(store.getState().deletePlatform('platform'), /synthetic delete rejection/)
  assert.deepEqual(plain(store.getState().data), original)
  assert.equal(reads, 0)
})

test('confirmed service control stays successful when its refresh fails', async () => {
  for (const start of [true, false]) {
    const original = initial()
    original.proxy.running = !start
    let store
    const success = { success: true, message: 'synthetic control success' }
    const load = loadUi({ startProxy: async () => success, stopProxy: async () => success, getData: async () => {
      assert.equal(store.getState().proxyRunning, start)
      assert.equal(store.getState().data.proxy.running, start)
      throw new Error('synthetic control refresh failure')
    } })
    store = load(path.join(root, 'src/stores/app.ts')).useAppStore
    store.setState({ data: original, loading: false, proxyRunning: !start })
    assert.deepEqual(plain(await store.getState()[start ? 'startProxy' : 'stopProxy']()), success)
    assert.equal(store.getState().error, 'synthetic control refresh failure')
    assert.equal(store.getState().proxyBusy, false)
    assert.equal(store.getState().toasts.at(-1).type, 'success')
  }
})

test('confirmed platform and alias saves retain cooldown owner routing when refresh fails', async (t) => {
  for (const action of ['savePlatform', 'saveModelAliases']) {
    await t.test(action, async () => {
      const original = cooldownRoutingData()
      const retryAt = original.platforms[1].keys[0].retryAt
      const saved = plain(original.platforms[1])
      delete saved.keys[0].retryAt // Save responses omit runtime routing metadata.
      saved.modelAliases[0].maxContextTokens = 64000
      let reads = 0, store
      const load = loadUi({
        savePlatform: async () => saved,
        saveModelAliases: async () => saved,
        getData: async () => {
          if (++reads === 1) return plain(original)
          assert.equal(store.getState().data.platforms[1].keys[0].retryAt, retryAt, 'Preserve cooldown before refresh starts')
          assert.deepEqual(plain(modelConfigurationTarget(store.getState().data, 'shared-public')), { platformId: 'a', model: 'real-a' })
          throw new Error('synthetic cooldown refresh failure')
        }
      })
      const { modelConfigurationTarget } = load(path.join(root, 'src/lib/model-config-target.ts'))
      store = load(path.join(root, 'src/stores/app.ts')).useAppStore
      await store.getState().loadData()
      assert.deepEqual(plain(modelConfigurationTarget(store.getState().data, 'shared-public')), { platformId: 'a', model: 'real-a' })
      if (action === 'savePlatform') await store.getState().savePlatform(saved, original.platforms[1])
      else await store.getState().saveModelAliases({ ...update, platformId: 'b', model: 'real-b', aliases: ['shared-public'], expectedAliases: ['shared-public'], expectedShowOriginal: false })
      const published = store.getState().data.platforms[1]
      assert.deepEqual(plain(published), { ...saved, keys: [{ ...saved.keys[0], retryAt }] })
      assert.equal(published.keys[0].status, 'error')
      assert.equal(store.getState().error, 'synthetic cooldown refresh failure')
      assert.deepEqual(plain(modelConfigurationTarget(store.getState().data, 'shared-public')), { platformId: 'a', model: 'real-a' })
    })
  }
})

test('saved key fingerprint changes and missing or expired cooldowns do not inherit retryAt', async (t) => {
  const cases = [
    { name: 'credential replacement', saved: { key: 'synthetic-replacement' }, owner: 'b' },
    { name: 'status reactivation', saved: { status: 'active', lastError: null, errorStreak: 0 }, owner: 'b' },
    { name: 'status disabled', saved: { status: 'disabled' }, owner: 'a' },
    { name: 'diagnostic change', saved: { lastError: 'synthetic changed error' }, owner: 'b' },
    { name: 'diagnostic reset', saved: { lastError: null }, owner: 'b' },
    { name: 'error streak reset', saved: { errorStreak: 0 }, owner: 'b' },
    { name: 'error streak change', saved: { errorStreak: 3 }, owner: 'b' },
    { name: 'key identity replacement', saved: { id: 'replacement-key' }, owner: 'b' },
    { name: 'expired cooldown', current: { retryAt: Date.now() - 1 }, saved: {}, owner: 'b' },
    { name: 'missing runtime cooldown', current: { retryAt: undefined }, saved: {}, owner: 'b' }
  ]
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const original = cooldownRoutingData()
      Object.assign(original.platforms[1].keys[0], scenario.current)
      const saved = plain(original.platforms[1])
      delete saved.keys[0].retryAt
      Object.assign(saved.keys[0], scenario.saved)
      const load = loadUi({ savePlatform: async () => saved, getData: async () => { throw new Error('synthetic reset refresh failure') } })
      const store = load(path.join(root, 'src/stores/app.ts')).useAppStore
      const { modelConfigurationTarget } = load(path.join(root, 'src/lib/model-config-target.ts'))
      store.setState({ data: original, loading: false })
      await store.getState().savePlatform(saved, original.platforms[1])
      assert.equal(store.getState().data.platforms[1].keys[0].retryAt, undefined)
      assert.deepEqual(plain(store.getState().data.platforms[1]), saved)
      assert.equal(store.getState().error, 'synthetic reset refresh failure')
      assert.deepEqual(plain(modelConfigurationTarget(store.getState().data, 'shared-public')), { platformId: scenario.owner, model: `real-${scenario.owner}` })
    })
  }
})

test('model configuration target follows real default and availability routing priority', () => {
  const data = initial()
  const owned = id => ({ id, name: id, enabled: true, upstreamProtocol: 'openai-responses', models: [`real-${id}`], modelAliases: [{ model: `real-${id}`, aliases: ['shared-public'], showOriginal: false }], keys: [{ key: 'synthetic-only', status: 'active', quotaLimit: 0, quotaUsed: 0 }] })
  data.platforms = [owned('a'), owned('b')]
  data.settings = { enableModelAliases: true, routeMode: 'auto', defaultPlatformId: 'b' }
  const { modelConfigurationTarget } = loadUi()(path.join(root, 'src/lib/model-config-target.ts'))
  assert.deepEqual(plain(modelConfigurationTarget(data, 'shared-public')), { platformId: 'b', model: 'real-b' })
  data.platforms[1].keys[0].status = 'disabled'
  assert.deepEqual(plain(modelConfigurationTarget(data, 'shared-public')), { platformId: 'a', model: 'real-a' })
  data.settings.routeMode = 'by-path'
  assert.equal(modelConfigurationTarget(data, 'shared-public'), null)
  data.platforms[1].keys[0].status = 'active'
  assert.equal(modelConfigurationTarget(data, 'not-on-default'), null)
})

// Run the real Models event handlers with inert JSX and explicitly deferred router
// commits. The router setter captures each render's params, just like useSearchParams;
// functional setters do not provide React's queued useState semantics either.
function modelFilterFixture(search) {
  const data = initial()
  const models = ['real-model', ...Array.from({ length: 34 }, (_, i) => `fixture-model-${i}`)]
  const owner = (id, enabled) => ({ ...data.platforms[0], id, name: 'Same displayed owner', enabled, upstreamProtocol: 'openai-chat', models, keys: [{ key: 'synthetic-only', status: 'active', quotaLimit: 0, quotaUsed: 0 }] })
  data.platforms = [owner('owner-a', true), owner('owner-b', false)]
  const original = plain(data)
  let location = { key: 'initial', pathname: '/models', search }, action = 'POP', cursor = 0, tree
  const slots = [], layouts = [], writes = []
  const hooks = {
    useState(initialValue) {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initialValue === 'function' ? initialValue() : initialValue
      return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
    },
    useRef(initialValue) {
      const index = cursor++
      if (!(index in slots)) slots[index] = { current: initialValue }
      return slots[index]
    },
    useMemo: (compute) => { cursor++; return compute() },
    useId: () => `fixture-${cursor++}`,
    useEffect: () => { cursor++ }, // No media listeners or nested component effects.
    useLayoutEffect(effect, deps) {
      const index = cursor++
      if (!slots[index] || deps.some((dep, i) => !Object.is(dep, slots[index][i]))) layouts.push(effect)
      slots[index] = deps
    }
  }
  const unexpected = () => { assert.fail('Filter fixture must not call IPC, navigate away, or access clipboard') }
  const state = { data, saveModelAliases: unexpected, saveSettings: unexpected, showToast: unexpected, error: null }
  const useAppStore = (select) => select(state)
  useAppStore.getState = () => state
  const uiNames = ['Badge', 'Button', 'ConfirmDialog', 'CopyButton', 'EmptyState', 'Input', 'Modal', 'Select', 'Toggle']
  const { Models } = loadUi({}, {
    react: hooks,
    'react-router-dom': {
      useLocation: () => location, useNavigationType: () => action, useNavigate: () => unexpected,
      useSearchParams: () => {
        const captured = new URLSearchParams(location.search)
        return [captured, (next, options) => {
          writes.push({ search: new URLSearchParams(typeof next === 'function' ? next(new URLSearchParams(captured)) : next).toString(), options })
        }]
      }
    },
    '../stores/app': { useAppStore },
    '../components/ui': Object.fromEntries(uiNames.map((name) => [name, name])),
    '../components/UnsavedChangesGuard': { UnsavedChangesGuard: 'UnsavedChangesGuard' },
    '../styles/model-workspace.css': {}
  }, { window: { matchMedia: () => ({ matches: false }) } })(path.join(root, 'src/pages/Models.tsx'))
  function render() {
    // A layout effect can synchronize controlled filters after external navigation.
    // Render again to observe that state, without accepting any pending router write.
    for (let pass = 0; pass < 2; pass++) {
      cursor = 0
      tree = Models()
      for (const effect of layouts.splice(0)) effect()
    }
    return tree
  }
  function elements(node) {
    if (Array.isArray(node)) return node.flatMap(elements)
    if (!node || typeof node !== 'object' || !node.props) return []
    return [node, ...elements(node.props.children)]
  }
  const find = (predicate) => {
    const found = elements(tree).find(predicate)
    assert(found, 'Expected fixture control or editor')
    return found.props
  }
  const controls = () => ({
    search: find((node) => node.type === 'Input' && node.props.label === '搜索模型或平台'),
    platform: find((node) => node.type === 'Select' && node.props.label === '所属平台'),
    available: find((node) => node.type === 'input' && node.props.type === 'checkbox'),
    next: find((node) => node.type === 'Button' && Array.isArray(node.props.children) && node.props.children.includes('下一页'))
  })
  const editor = () => find((node) => typeof node.type === 'function' && node.type.name === 'ModelConfigForm')
  const navigate = (search, type = 'POP', key) => { location = { ...location, search, key: key ?? `location-${Number(location.key.split('-').at(-1)) + 1 || 1}` }; action = type; render() }
  const commit = (index) => {
    assert.equal(writes[index].options.replace, true)
    navigate(`?${writes[index].search}`, 'REPLACE')
  }
  const clear = () => find((node) => node.type === 'EmptyState').action.props.onClick()
  render()
  return { render, controls, editor, navigate, commit, clear, writes, data, original, url: () => new URLSearchParams(location.search) }
}

function dirtyModelFilterFixture() {
  const fixture = modelFilterFixture('?q=no-desktop-model-matches&platform=owner-a&available=true&page=9&model=real-model&keep=one&keep=two')
  fixture.editor().onChange({ aliases: 'unsaved-one\nunsaved-two', maxContextTokens: '64000', showOriginal: false })
  fixture.render()
  return fixture
}
function assertFilterDraft(fixture) {
  assert.deepEqual(plain(fixture.editor().selection), { platformId: 'owner-a', model: 'real-model', platformName: 'Same displayed owner' })
  assert.deepEqual(plain(fixture.editor().draft), { aliases: 'unsaved-one\nunsaved-two', maxContextTokens: '64000', showOriginal: false })
  assert.deepEqual(plain(fixture.data), fixture.original, 'Filters must not save or change the model snapshot')
}

test('rapid search clear and platform all compose before any router render, preserving owner drafts', () => {
  const fixture = dirtyModelFilterFixture()
  const controls = fixture.controls()
  controls.search.onChange({ target: { value: '' } })
  controls.platform.onChange('all') // Same render; no wait, retry, timer or router acknowledgement.
  fixture.render()
  assert.equal(fixture.controls().search.value, '')
  assert.equal(fixture.controls().platform.value, 'all')
  assert.equal(fixture.editor().filteredOut, false)
  assertFilterDraft(fixture)
  fixture.commit(0)
  fixture.commit(1)
  assert.equal(fixture.writes.length, 2)
  assert.equal(fixture.url().has('q'), false)
  assert.equal(fixture.url().has('platform'), false)
  assert.equal(fixture.url().has('page'), false)
  assert.equal(fixture.url().get('model'), 'real-model')
  assert.deepEqual(fixture.url().getAll('keep'), ['one', 'two'])
  assertFilterDraft(fixture)
})

test('search, owner, availability, pagination and clear compose across deferred URL echoes', () => {
  const fixture = dirtyModelFilterFixture()
  const controls = fixture.controls()
  controls.search.onChange({ target: { value: '' } })
  controls.platform.onChange('all')
  controls.available.onChange({ target: { checked: false } })
  fixture.render() // Local render while the first URL replacement is still deferred.
  assert.equal(fixture.controls().next.disabled, false)
  fixture.controls().next.onClick()
  fixture.render()
  fixture.commit(0) // The earlier search echo must not undo the later platform/checkbox/page.
  assert.equal(fixture.controls().search.value, '')
  assert.equal(fixture.controls().platform.value, 'all')
  assert.equal(fixture.controls().available.checked, false)
  fixture.commit(1)
  assert.equal(fixture.url().get('page'), '2')
  assert.equal(fixture.url().get('available'), 'false')
  assertFilterDraft(fixture)

  fixture.controls().search.onChange({ target: { value: 'no-fixture-matches' } })
  fixture.render()
  fixture.clear()
  fixture.controls().platform.onChange('owner-b')
  fixture.render()
  fixture.commit(2)
  fixture.commit(3)
  assert.equal(fixture.writes.length, 4)
  assert.equal(fixture.url().has('q'), false)
  assert.equal(fixture.url().has('page'), false)
  assert.equal(fixture.url().get('platform'), 'owner-b')
  assert.equal(fixture.url().get('available'), 'false')
  assertFilterDraft(fixture)
})

test('back/forward and external URLs replace pending filters without replacing selection or drafts', () => {
  const fixture = dirtyModelFilterFixture()
  fixture.controls().search.onChange({ target: { value: '' } })
  fixture.controls().platform.onChange('all')
  const count = fixture.writes.length
  const historyUrl = '?q=real-model&platform=owner-b&available=false&page=3&model=other-deep-link&keep=history'
  fixture.navigate(historyUrl) // POP interrupts the queued filter intent.
  assert.equal(fixture.writes.length, count, 'Back must not rewrite the URL with queued filters')
  assert.equal(fixture.controls().search.value, 'real-model')
  assert.equal(fixture.controls().platform.value, 'owner-b')
  assert.equal(fixture.controls().available.checked, false)
  assertFilterDraft(fixture)
  fixture.navigate('?q=fixture-model&platform=owner-a&available=true&model=real-model&keep=forward')
  assert.equal(fixture.writes.length, count, 'Forward must not rewrite the URL')
  assert.equal(fixture.controls().search.value, 'fixture-model')
  fixture.controls().available.onChange({ target: { checked: false } })
  fixture.commit(count)
  assert.equal(fixture.url().get('q'), 'fixture-model')
  assert.equal(fixture.url().get('platform'), 'owner-a')
  assert.equal(fixture.url().get('keep'), 'forward')
  assert.equal(fixture.url().get('available'), 'false')

  fixture.navigate(historyUrl, 'PUSH')
  assert.equal(fixture.controls().search.value, 'real-model')
  fixture.controls().search.onChange({ target: { value: '' } })
  fixture.commit(count + 1)
  assert.equal(fixture.url().get('platform'), 'owner-b')
  assert.equal(fixture.url().has('q'), false)
  assert.equal(fixture.url().has('page'), false)
  assert.equal(fixture.url().get('model'), 'other-deep-link')
  assert.equal(fixture.url().get('keep'), 'history')
  assertFilterDraft(fixture)
})

test('same-key native hash entries synchronize external search and preserve its unrelated parameters', () => {
  const fixture = dirtyModelFilterFixture()
  fixture.navigate('?q=first&keep=old', 'POP', 'default')
  assert.equal(fixture.controls().search.value, 'first')
  fixture.navigate('?q=second&platform=owner-b&keep=external', 'POP', 'default')
  assert.equal(fixture.controls().search.value, 'second')
  assert.equal(fixture.controls().platform.value, 'owner-b')
  assert.equal(fixture.writes.length, 0, 'External same-key navigation must not publish stale filters')
  fixture.controls().available.onChange({ target: { checked: false } })
  fixture.commit(0)
  assert.equal(fixture.url().get('q'), 'second')
  assert.equal(fixture.url().get('platform'), 'owner-b')
  assert.equal(fixture.url().get('keep'), 'external')
  assert.equal(fixture.url().get('available'), 'false')
  assertFilterDraft(fixture)
})

test('literal all is a search value, not the platform selector sentinel', () => {
  const fixture = dirtyModelFilterFixture()
  const controls = fixture.controls()
  controls.search.onChange({ target: { value: 'all' } })
  controls.platform.onChange('all')
  fixture.render()
  assert.equal(fixture.controls().search.value, 'all')
  assert.equal(fixture.controls().platform.value, 'all')
  fixture.commit(0)
  fixture.commit(1)
  assert.equal(fixture.url().get('q'), 'all')
  assert.equal(fixture.url().has('platform'), false)
  assertFilterDraft(fixture)
})

test('POP matching a pending URL cancels newer filter intent and no-op updates do not navigate', () => {
  const fixture = dirtyModelFilterFixture()
  const controls = fixture.controls()
  controls.search.onChange({ target: { value: '' } })
  controls.platform.onChange('all')
  fixture.navigate(`?${fixture.writes[0].search}`, 'POP')
  assert.equal(fixture.writes.length, 1, 'A matching POP is not an acknowledgement of our replacement')
  assert.equal(fixture.controls().search.value, '')
  assert.equal(fixture.controls().platform.value, 'owner-a')
  assertFilterDraft(fixture)
  fixture.controls().platform.onChange('all')
  fixture.controls().search.onChange({ target: { value: '' } })
  fixture.commit(1)
  fixture.controls().available.onChange({ target: { checked: true } })
  fixture.render()
  assert.equal(fixture.writes.length, 2, 'Equal pending and committed params must not cause another replacement')
  assert.equal(fixture.url().has('q'), false)
  assert.equal(fixture.url().has('platform'), false)
  assertFilterDraft(fixture)
})
