const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const path = require('node:path')
const { loadBackend } = require('./load-backend.cjs')

const root = path.resolve(__dirname, '..')

function fixture(t, { cors = false, failDependency = false, listenGate } = {}) {
  const handlers = new Map()
  const loads = []
  const instances = []
  const status = []
  const data = { platforms: [], logs: [], settings: { enableModelAliases: false, routeMode: 'auto', defaultPlatformId: null }, proxy: { host: '127.0.0.1', port: 7860, cors, maskedApiKey: 'synthetic-startup-only', running: false } }
  let starting = false
  let fail = failDependency
  const plugin = () => {}
  const fastify = () => {
    const instance = {
      closed: false, options: [],
      register(...args) { this.options.push(args); return this },
      removeAllContentTypeParsers() {}, addContentTypeParser() {}, addHook() {},
      get() {}, all() {}, setErrorHandler() {},
      async listen() { if (listenGate) await listenGate },
      async close() { this.closed = true }
    }
    instances.push(instance)
    return instance
  }
  const database = {
    loadData: () => data, getData: () => structuredClone(data),
    setProxyStarting: value => { starting = value },
    setProxyRunning: value => { data.proxy.running = value; status.push(value) },
    flushData() {}
  }
  const overrides = {
    './database': database,
    '../database': database,
    electron: { ipcMain: { handle: (name, handler) => handlers.set(name, handler), on: (name, handler) => handlers.set(name, handler) }, dialog: {}, clipboard: {} },
    './window': { getThemeSnapshot: () => ({ preference: 'system', resolved: 'light' }), synchronizeAppearance() {} }
  }
  Object.defineProperty(overrides, 'fastify', { get() { loads.push('fastify'); if (fail) throw new Error('synthetic missing framework'); return fastify } })
  Object.defineProperty(overrides, '@fastify/cors', { get() { loads.push('@fastify/cors'); return plugin } })
  const load = loadBackend(overrides)
  const proxy = load(path.join(root, 'proxy-server.ts'))
  t.after(async () => { await proxy.stopProxy() })
  return { proxy, load, handlers, loads, instances, plugin, data, status, get starting() { return starting }, recover() { fail = false } }
}

test('idle startup, configuration IPC, route preview and shutdown do not load HTTP frameworks', async t => {
  const f = fixture(t)
  assert.deepEqual(f.loads, [])
  f.load(path.join(root, 'ipc.ts')).registerIpc()
  const sender = Object.assign(new EventEmitter(), { id: 918 })
  const data = await f.handlers.get('get-data')({ sender })
  assert.equal(data.proxy.running, false)
  assert.equal(f.proxy.previewProxyRoute({ model: 'unknown', path: '/chat/v1/chat/completions' }).platformId, null)
  assert.equal((await f.proxy.stopProxy()).success, false)
  assert.deepEqual(f.loads, [])
})

for (const cors of [false, true]) {
  test(`first proxy start loads Fastify with CORS ${cors ? 'enabled' : 'disabled'}`, async t => {
    const f = fixture(t, { cors })
    assert.equal((await f.proxy.startProxy()).success, true)
    assert.deepEqual(f.loads, cors ? ['fastify', '@fastify/cors'] : ['fastify'])
    assert.equal(f.instances.length, 1)
    assert.equal(f.data.proxy.running, true)
    assert.equal(f.starting, false)
    if (cors) {
      assert.equal(f.instances[0].options[0][0], f.plugin)
      assert.deepEqual(f.instances[0].options[0][1], { origin: '*', methods: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'], allowedHeaders: '*' })
    } else assert.deepEqual(f.instances[0].options, [])
  })
}

test('framework failure is handled before allocating a server and allows a subsequent retry', async t => {
  const f = fixture(t, { failDependency: true })
  const failed = await f.proxy.startProxy()
  assert.equal(failed.success, false)
  assert.match(failed.message, /synthetic missing framework/)
  assert.equal(f.instances.length, 0)
  assert.equal(f.data.proxy.running, false)
  assert.equal(f.starting, false)
  f.recover()
  assert.equal((await f.proxy.startProxy()).success, true)
  assert.equal(f.instances.length, 1)
})

test('concurrent first starts and stop during startup share and close one listener', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const f = fixture(t, { listenGate: gate })
  const first = f.proxy.startProxy()
  const second = f.proxy.startProxy()
  const stop = f.proxy.stopProxy()
  assert.equal(f.starting, true)
  assert.equal(f.data.proxy.running, false)
  assert.equal(f.instances.length, 1)
  assert.deepEqual(f.loads, ['fastify'])
  release()
  assert.equal((await first).success, true)
  assert.equal((await second).success, true)
  assert.equal((await stop).success, true)
  assert.equal(f.instances[0].closed, true)
  assert.deepEqual(f.status, [true, false])
  assert.equal(f.proxy.isProxyRunning(), false)
  assert.equal(f.starting, false)
})
