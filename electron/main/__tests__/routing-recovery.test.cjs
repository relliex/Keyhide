const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { loadBackend } = require('./load-backend.cjs')

const root = path.resolve(__dirname, '..')
const { retargetJsonModel } = loadBackend()(path.join(root, 'model-body.ts'))
const BOM = Buffer.from([0xef, 0xbb, 0xbf])
const START = 1700000000000

/** Synthetic clock and replacement-style updates; never load storage, routing indexes or HTTP. */
function fixture(t) {
  let now = START
  t.mock.method(Date, 'now', () => now)
  let data = {
    settings: { keyErrorPolicy: 'cooldown' },
    platforms: [{
      id: 'platform', strategy: 'priority', enabled: true,
      keys: [{
        id: 'key', key: 'synthetic-credential', status: 'active', priority: 0, weight: 1,
        quotaLimit: 0, quotaUsed: 0, requestCount: 0, errorStreak: 0,
        lastError: null, lastUsedAt: null
      }]
    }]
  }
  const database = {
    loadData: () => data,
    updateKeyStatus(platformId, keyId, patch) {
      const platform = data.platforms.find((item) => item.id === platformId)
      const index = platform?.keys.findIndex((item) => item.id === keyId) ?? -1
      if (index >= 0) platform.keys[index] = { ...platform.keys[index], ...patch }
    }
  }
  const manager = loadBackend({
    '../database': database,
    '../../shared/models': {},
    '../../shared/model-routing': {}
  })(path.join(root, 'upstream/manager.ts'))
  return {
    manager,
    get data() { return data },
    get platform() { return data.platforms[0] },
    get key() { return data.platforms[0].keys[0] },
    get now() { return now },
    advance(ms) { now += ms },
    patch(patch) { database.updateKeyStatus('platform', 'key', patch) },
    replace(next) { data = next },
    retryAt() { return manager.keyRetryAt(data.platforms[0], data.platforms[0].keys[0]) },
    select() { return manager.selectKey(data.platforms[0]) },
    error(message = 'HTTP 429', code = 429, delay = code === 429 ? 120000 : undefined, credential = 'synthetic-credential') {
      manager.markKeyError('platform', 'key', message, code, delay, false, credential)
    },
    success(tokens = 7, credential = 'synthetic-credential') {
      manager.markKeySuccess('platform', 'key', tokens, credential)
    }
  }
}

test('BOM model retargeting preserves the prefix, multibyte text and all unrelated bytes', () => {
  const text = '{ "note":"前🙂", "\\u006dodel" : "public\\u002falias", "nested":{"model":"public"}, "large":9007199254740993123 }\r\n'
  const body = Buffer.concat([BOM, Buffer.from(text)])
  const original = Buffer.from(body)
  const target = 'real-模型/"quoted"'
  const result = retargetJsonModel(body, target)
  const expected = Buffer.concat([BOM, Buffer.from(text.replace('"public\\u002falias"', JSON.stringify(target)))])
  assert.deepEqual(result, expected)
  assert.deepEqual(body, original, 'the source buffer must not be mutated')
  assert.equal(JSON.parse(new TextDecoder().decode(result)).model, target)
})

test('non-BOM retargeting still preserves escaped model keys and nested values byte-for-byte', () => {
  const text = '{"note":"模型🙂", "\\u006dodel":"public", "nested":[{"model":"public"}], "large":9007199254740993123}'
  assert.deepEqual(retargetJsonModel(Buffer.from(text), 'upstream'), Buffer.from(text.replace(':"public",', ':"upstream",')))
})

test('BOM input without a string model stays unchanged, while ambiguous or invalid input fails', () => {
  for (const text of ['{"nested":{"model":"public"}}', '{"model":42}']) {
    const body = Buffer.concat([BOM, Buffer.from(text)])
    assert.equal(retargetJsonModel(body, 'upstream'), body)
  }
  assert.throws(() => retargetJsonModel(Buffer.concat([BOM, Buffer.from('{"model":"a","\\u006dodel":"b"}')]), 'upstream'), /重复/)
  assert.throws(() => retargetJsonModel(Buffer.concat([BOM, BOM, Buffer.from('{"model":"a"}')]), 'upstream'))
  assert.throws(() => retargetJsonModel(Buffer.concat([BOM, Buffer.from('{"model":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]), 'upstream'))
})

test('an already in-flight success records usage without erasing a future Retry-After', (t) => {
  const f = fixture(t)
  const failedRequest = f.select()
  const successfulRequest = f.select()
  assert.ok(failedRequest && successfulRequest)
  f.error('HTTP 429', 429, 120000, failedRequest.key)
  f.advance(1000)
  f.success(7, successfulRequest.key)
  assert.equal(f.retryAt(), START + 120000)
  assert.equal(f.select(), null)
  assert.equal(f.key.status, 'error')
  assert.equal(f.key.errorStreak, 1)
  assert.equal(f.key.lastError, 'HTTP 429')
  assert.equal(f.key.requestCount, 2)
  assert.equal(f.key.quotaUsed, 7)
  assert.equal(f.key.lastUsedAt, START + 1000)
  f.advance(118999)
  assert.equal(f.select(), null)
  f.advance(1)
  assert.equal(f.retryAt(), undefined)
  assert.ok(f.select())
  f.success(3)
  assert.equal(f.key.status, 'active')
  assert.equal(f.key.lastError, null)
  assert.equal(f.key.errorStreak, 0)
  assert.equal(f.key.quotaUsed, 10)
  assert.equal(f.key.requestCount, 3)
})

test('an unrelated HTTP 400 updates diagnostics without invalidating an outstanding cooldown', (t) => {
  const f = fixture(t)
  f.error()
  f.advance(1000)
  f.error('HTTP 400: invalid request', 400, undefined)
  assert.equal(f.key.lastError, 'HTTP 400: invalid request')
  assert.equal(f.key.errorStreak, 1)
  assert.equal(f.key.requestCount, 2)
  assert.equal(f.retryAt(), START + 120000)
  assert.equal(f.select(), null)
  f.success()
  assert.equal(f.retryAt(), START + 120000)
})

for (const [label, code, delay] of [
  ['HTTP 500 backoff', 500, undefined],
  ['shorter HTTP 429 Retry-After', 429, 1000]
]) {
  test(`${label} cannot shorten a longer outstanding Retry-After`, (t) => {
    const f = fixture(t)
    f.error()
    f.advance(5000)
    f.error(`later ${code}`, code, delay)
    assert.equal(f.retryAt(), START + 120000)
    assert.equal(f.key.errorStreak, 2)
    assert.equal(f.key.lastError, `later ${code}`)
    assert.equal(f.select(), null)
    f.advance(2000)
    assert.equal(f.select(), null)
  })
}

test('a later longer fault extends the deadline, which survives more failures and successes', (t) => {
  const f = fixture(t)
  f.error()
  f.advance(5000)
  f.error('extended limit', 429, 180000)
  const until = START + 185000
  assert.equal(f.retryAt(), until)
  f.advance(1000)
  f.error('server failure', 500, undefined)
  f.success()
  f.error('unrelated client failure', 400, undefined)
  assert.equal(f.retryAt(), until)
  f.advance(until - f.now - 1)
  assert.equal(f.select(), null)
  f.advance(1)
  assert.equal(f.retryAt(), undefined)
  assert.ok(f.select())
})

test('manual disable survives in-flight success and error; reactivation has no stale deadline', (t) => {
  const f = fixture(t)
  f.error()
  f.patch({ status: 'disabled' })
  f.success()
  f.error('late server failure', 500, undefined)
  assert.equal(f.key.status, 'disabled')
  assert.equal(f.key.quotaUsed, 7)
  assert.equal(f.select(), null)
  assert.equal(f.retryAt(), undefined)
  f.patch({ status: 'active' })
  assert.ok(f.select())
  f.error('fresh limit', 429, 3000)
  assert.equal(f.retryAt(), START + 3000)
})

test('explicit active status clears cooldown before a new fault even without an intervening read', (t) => {
  const f = fixture(t)
  f.error()
  f.patch({ status: 'active' })
  f.advance(1000)
  f.error('new limit after reactivation', 429, 3000)
  assert.equal(f.retryAt(), START + 4000)
})

test('explicit reactivation stays active when a previously successful request completes', (t) => {
  const f = fixture(t)
  f.error()
  f.patch({ status: 'active' })
  f.success()
  assert.equal(f.key.status, 'active')
  assert.equal(f.key.errorStreak, 0)
  assert.equal(f.key.lastError, null)
  assert.equal(f.retryAt(), undefined)
  assert.ok(f.select())
})

test('an expired deadline is not revived by a later shorter fault', (t) => {
  const f = fixture(t)
  f.error()
  f.advance(120000)
  f.error('post-expiry server fault', 500, undefined)
  assert.equal(f.retryAt(), START + 122000)
  assert.equal(f.select(), null)
  f.advance(2000)
  assert.ok(f.select())
})

test('quota exhaustion and explicit exhaustion cannot be undone by in-flight completions', (t) => {
  const f = fixture(t)
  f.patch({ quotaLimit: 5 })
  f.error()
  f.success(5)
  assert.equal(f.key.status, 'exhausted')
  assert.equal(f.key.lastError, null)
  assert.equal(f.key.errorStreak, 0)
  assert.equal(f.retryAt(), undefined)
  assert.equal(f.select(), null)
  f.error('late fault', 500, undefined)
  f.success(1)
  assert.equal(f.key.status, 'exhausted')
  f.patch({ quotaLimit: 0, status: 'active' })
  assert.equal(f.retryAt(), undefined)
  assert.ok(f.select())
})

test('credential replacement rejects stale completions and starts its own deadline', (t) => {
  const f = fixture(t)
  f.error()
  f.patch({ key: 'replacement-credential' })
  const replaced = structuredClone(f.key)
  f.success(100)
  f.error('old credential failure', 401, 1000)
  assert.deepEqual(f.key, replaced)
  f.advance(1000)
  // A new failure must validate the old cooldown before merging, without a retryAt read first.
  f.error('replacement limit', 429, 3000, 'replacement-credential')
  assert.equal(f.retryAt(), START + 4000)
})

test('credential-change status reset stays active after old requests finish', (t) => {
  const f = fixture(t)
  f.error()
  f.patch({ key: 'replacement-credential', status: 'active', lastError: null, errorStreak: 0 })
  const replaced = structuredClone(f.key)
  f.success(100)
  f.error('old credential failure', 401, 1000)
  assert.deepEqual(f.key, replaced)
  assert.equal(f.retryAt(), undefined)
  assert.ok(f.select())
  f.success(3, 'replacement-credential')
  assert.equal(f.key.status, 'active')
  assert.equal(f.key.quotaUsed, 3)
})

for (const [label, patch, backoff] of [
  ['full error reset', { lastError: null, errorStreak: 0 }, 1000],
  ['error-streak reset only', { errorStreak: 0 }, 1000],
  ['changed diagnostics only', { lastError: 'replacement diagnostics' }, 2000]
]) {
  test(`configuration replacement with ${label} cannot inherit a stale deadline`, (t) => {
    const f = fixture(t)
    f.error()
    const replacement = structuredClone(f.data)
    Object.assign(replacement.platforms[0].keys[0], patch)
    // Keep status and credential unchanged to exercise the error-state fingerprint alone.
    f.replace(replacement)
    f.advance(1000)
    f.error('new configuration fault', 500, undefined)
    assert.equal(f.retryAt(), START + 1000 + backoff)
  })
}

test('configuration cloning retains runtime state, while an explicit routing reset removes it', (t) => {
  const f = fixture(t)
  f.error()
  f.replace(structuredClone(f.data))
  assert.equal(f.retryAt(), START + 120000)
  f.success()
  assert.equal(f.retryAt(), START + 120000)
  f.manager.clearRoutingState()
  assert.equal(f.retryAt(), undefined)
  assert.ok(f.select())
})

for (const policy of ['ignore', 'disable']) {
  test(`${policy} error policy removes prior cooldown without changing its status semantics`, (t) => {
    const f = fixture(t)
    f.error()
    f.data.settings.keyErrorPolicy = policy
    f.error('new fault after policy change', 500, undefined)
    assert.equal(f.retryAt(), undefined)
    assert.equal(f.key.status, policy === 'disable' ? 'disabled' : 'error')
    assert.equal(Boolean(f.select()), policy === 'ignore')
  })
}
