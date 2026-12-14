'use strict'

const { test: nodeTest } = require('node:test')
const test = (name, body) => nodeTest(name, { timeout: 15000 }, body)
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { loadBackend } = require('./load-backend.cjs')
const { ROOT, frame, fixture, transport } = require('./error-fixture.cjs')
const CAPACITIES = [0, 1, 2000, 20000]
const success = (prompt = 3, completion = 2) => Buffer.from(frame({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion } }) + 'data: [DONE]\n\n')
const failures = [[], ['addLog'], ['emitLog'], ['emitData'], ['flush'], ['addLog', 'emitLog'], ['addLog', 'emitData'], ['emitLog', 'emitData'], ['flush', 'addLog'], ['flush', 'emitLog'], ['addLog', 'emitLog', 'emitData', 'flush']]
function log(id) {
  return { id, timestamp: Date.now(), method: 'POST', path: '/v1/chat/completions', format: 'openai-chat', model: 'm', resolvedModel: 'm',
    platformId: '', platformName: '', keyLabel: '', statusCode: 200, duration: 1, promptTokens: 3, completionTokens: 2, stream: true, error: null, clientIp: '127.0.0.1' }
}

for (const capacity of CAPACITIES) test(`capacity ${capacity}: all eleven log/callback/flush fault combinations leave native forwarding and key usage intact`, async (t) => {
  const diagnostics = []
  t.mock.method(console, 'error', (...args) => diagnostics.push(args))
  const f = await fixture(t, { maxLogs: capacity })
  const body = success()
  const headers = { 'content-type': 'text/event-stream', 'content-length': String(body.length), 'x-exact': 'synthetic' }
  for (const faultNames of failures) {
    for (const name of Object.keys(f.faults)) f.faults[name] = faultNames.includes(name)
    f.data.logs = Array.from({ length: capacity }, (_, index) => log(`old-${index}`))
    const result = await f.send({ body, headers })
    assert.equal(result.statusCode, 200, faultNames.join(','))
    assert.deepEqual(result.rawPayload, body)
    assert.equal(result.headers['x-exact'], 'synthetic')
    assert.equal(result.headers['content-length'], String(body.length))
    assert.equal(f.logged.at(-1).error, null, 'log capacity must never manufacture a context error')
    assert.deepEqual([f.logged.at(-1).promptTokens, f.logged.at(-1).completionTokens], [3, 2])
    assert.equal(f.data.platforms[0].keys[0].quotaUsed, 5)
    assert.equal(f.data.platforms[0].keys[0].errorStreak, 0)
    assert.equal(f.data.logs.length, capacity)
    if (capacity > 0 && !f.faults.addLog) {
      assert.equal(f.data.logs[0].id, f.logged.at(-1).id)
      if (capacity > 1) assert.equal(f.data.logs.at(-1).id, `old-${capacity - 2}`)
    }
    // Stop flush is the real proxy shutdown path; failed persistence remains a
    // warning, not a failed HTTP generation or a fabricated upstream context error.
    const stopped = await f.proxy.stopProxy()
    assert.equal(stopped.success, true)
    if (f.faults.flush) assert.match(stopped.message, /统计保存失败/)
    assert.equal((await f.proxy.startProxy()).success, true)
  }
  assert.equal(f.errors.length, 0)
  assert.equal(f.successes.length, failures.length)
  assert.equal(f.releases.length, failures.length)
  assert.ok(diagnostics.length > 0)
})

// Exercise actual clipping/batched writes against throwaway encrypted storage.
// The explicit root defeats even an inherited KEYHIDE_USER_DATA_DIR override.
function temporaryDatabase(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyhide-log-regression-'))
  const previous = process.env.KEYHIDE_USER_DATA_DIR
  process.env.KEYHIDE_USER_DATA_DIR = home
  let failRename = false
  const overrides = {
    os: { ...os, homedir: () => home },
    fs: { ...fs, renameSync(from, to) {
      assert.ok(path.resolve(from).startsWith(`${path.resolve(home)}${path.sep}`))
      assert.ok(path.resolve(to).startsWith(`${path.resolve(home)}${path.sep}`))
      if (failRename && to.endsWith('keyhide.enc')) throw new Error('synthetic disk failure')
      return fs.renameSync(from, to)
    } }
  }
  const db = loadBackend(overrides)(path.join(ROOT, 'database.ts'))
  t.after(() => {
    failRename = false
    try { db.flushData() }
    finally {
      if (previous === undefined) delete process.env.KEYHIDE_USER_DATA_DIR
      else process.env.KEYHIDE_USER_DATA_DIR = previous
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
  return { db, fail(value) { failRename = value }, reload: () => loadBackend(overrides)(path.join(ROOT, 'database.ts')) }
}

for (const capacity of CAPACITIES) test(`actual database capacity ${capacity}: full clipping, zero/disabled retention, failed flush and recovery are independent of usage`, (t) => {
  const f = temporaryDatabase(t)
  f.db.saveProxyConfig({ maxLogs: capacity })
  const platform = f.db.createNewPlatform()
  platform.name = 'Fixture'
  platform.keys = [f.db.createNewKey('not-a-real-credential', 'Fixture')]
  f.db.savePlatform(platform)
  const data = f.db.loadData()
  data.logs = Array.from({ length: capacity }, (_, index) => log(`old-${index}`))
  f.db.addLog(log('latest'))
  assert.equal(data.logs.length, capacity)
  if (capacity > 0) {
    assert.equal(data.logs[0].id, 'latest')
    if (capacity > 1) assert.equal(data.logs.at(-1).id, `old-${capacity - 2}`)
  }
  f.db.updateKeyStatus(platform.id, platform.keys[0].id, { requestCount: 1, quotaUsed: 5 })
  f.fail(true)
  assert.throws(() => f.db.flushData(), /synthetic disk failure/)
  assert.equal(f.db.loadData().platforms[0].keys[0].quotaUsed, 5)
  f.fail(false)
  f.db.flushData()
  let restored = f.reload().getData()
  assert.equal(restored.logs.length, capacity)
  assert.equal(restored.platforms[0].keys[0].quotaUsed, 5)
  assert.equal(restored.platforms[0].keys[0].requestCount, 1)
  f.db.saveProxyConfig({ logRequests: false })
  f.db.addLog(log('disabled'))
  assert.equal(f.db.loadData().logs.some((item) => item.id === 'disabled'), false)
  f.db.updateKeyStatus(platform.id, platform.keys[0].id, { requestCount: 2, quotaUsed: 12 })
  f.db.flushData()
  restored = f.reload().getData()
  assert.equal(restored.platforms[0].keys[0].quotaUsed, 12)
  assert.equal(restored.logs.length, capacity)
})

test('native usage is per-request with full/disabled logs; local 50 MiB+1 remains 413 and upstream timeout remains 504', async (t) => {
  const f = await fixture(t, { maxLogs: 1 })
  await f.send({ body: success(37, 41) })
  await f.send({ body: success(3, 2) })
  assert.deepEqual([f.logged.at(-1).promptTokens, f.logged.at(-1).completionTokens], [3, 2])
  assert.equal(f.data.logs.length, 1)
  const before = f.calls.length
  const tooLarge = await f.send({ body: success() }, 'openai-chat', true, { payload: Buffer.alloc(50 * 1024 * 1024 + 1, 97), headers: { authorization: 'Bearer masked-fixture', 'content-type': 'application/octet-stream' } })
  assert.equal(tooLarge.statusCode, 413)
  assert.equal(f.logged.at(-1).statusCode, 413)
  assert.equal(f.calls.length, before, 'body limit is local, never upstream/key failure')
  assert.equal(f.errors.length, 0)
  const timedOut = await f.send({ transportError: new transport.UpstreamTimeoutError() })
  assert.equal(timedOut.statusCode, 504)
  assert.equal(f.logged.at(-1).statusCode, 504)
  assert.deepEqual([f.logged.at(-1).promptTokens, f.logged.at(-1).completionTokens], [0, 0])
  f.data.proxy.logRequests = false
  const count = f.logged.length
  const result = await f.send({ body: success(7, 11) })
  assert.equal(result.statusCode, 200)
  assert.equal(f.logged.length, count)
  assert.equal(f.data.platforms[0].keys[0].quotaUsed, 18)
})

test('logging and callback failures cannot turn a converted success into an upstream error', async (t) => {
  t.mock.method(console, 'error', () => {})
  const f = await fixture(t, { maxLogs: 1 })
  for (const name of ['addLog', 'emitLog', 'emitData']) f.faults[name] = true
  const body = Buffer.from(frame({ id: 'chat-fixture', model: 'm', choices: [{ index: 0, delta: { content: 'okay' }, finish_reason: null }] })
    + frame({ id: 'chat-fixture', model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }) + 'data: [DONE]\n\n')
  for (const stream of [true, false]) {
    const result = await f.send({ body }, 'anthropic', stream)
    assert.equal(result.statusCode, 200)
    if (stream) assert.match(result.payload, /message_stop/)
    else assert.equal(result.json().content[0].text, 'okay')
    assert.equal(f.logged.at(-1).error, null)
    assert.equal(f.data.platforms[0].keys[0].quotaUsed, 5)
    assert.equal(f.data.platforms[0].keys[0].errorStreak, 0)
  }
  assert.equal(f.errors.length, 0)
})
