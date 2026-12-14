const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Readable } = require('node:stream')
const { loadBackend } = require('./load-backend.cjs')
const root = require('node:path').resolve(__dirname, '..')

function platform(id, models = ['real'], aliases = ['public'], protocol = 'anthropic') {
  return {
    id, name: id, type: protocol === 'anthropic' ? 'anthropic' : 'openai', upstreamProtocol: protocol,
    baseUrl: `http://mock.invalid/${id}`, models, modelAliases: aliases.length ? [{ model: 'real', aliases, showOriginal: false }] : [],
    enabled: true, strategy: 'priority', customHeaders: {}, createdAt: 0, updatedAt: 0,
    keys: [{ id: 'k', key: `mock-${id}`, label: id, status: 'active', quotaLimit: 0, quotaUsed: 0,
      requestCount: 0, errorStreak: 0, weight: 1, priority: 0, lastError: null, lastUsedAt: null, createdAt: 0 }]
  }
}

/** All state and HTTP transport are in memory: never load database.ts or bind a socket. */
function fixture(t, platforms = [platform('owner')], handler) {
  const data = {
    platforms, settings: { enableModelAliases: true, routeMode: 'auto', defaultPlatformId: null, keyErrorPolicy: 'ignore' },
    proxy: { cors: false, timeout: 5000, logRequests: true, maxLogs: 100, host: '127.0.0.1', port: 12345, maskedApiKey: 'mock-local' }, logs: []
  }
  const database = {
    loadData: () => data,
    updateKeyStatus: (platformId, keyId, patch) => {
      const key = data.platforms.find((p) => p.id === platformId)?.keys.find((k) => k.id === keyId)
      if (key) Object.assign(key, patch)
    },
    addLog: (log) => data.logs.unshift(log), setProxyRunning() {}, setProxyStarting() {}, flushData() {}, updatePlatformModels() {}
  }
  const calls = []
  let app
  const transport = loadBackend()(require('node:path').join(root, 'upstream/http.ts'))
  const load = loadBackend({
    './database': database, '../database': database,
    fastify: (options) => {
      app = require('fastify')(options)
      app.listen = async () => 'in-memory injection only'
      return app
    },
    './upstream/http': {
      ...transport,
      openUpstream: async (method, target, headers, body) => {
        const call = { method, path: target.pathname + target.search, headers, body: body ? Buffer.from(body) : null }
        calls.push(call)
        const result = handler ? handler(call, calls.length) : { body: { model: 'real', usage: { input_tokens: 2, output_tokens: 1 } } }
        const response = Readable.from([Buffer.isBuffer(result.body) ? result.body : Buffer.from(JSON.stringify(result.body))])
        response.headers = { 'content-type': 'application/json', ...result.headers }
        response.statusCode = result.status || 200
        response.complete = true
        return { response, release() {} }
      }
    }
  })
  const manager = load(require('node:path').join(root, 'upstream/manager.ts'))
  const models = load(require('node:path').join(root, '../shared/models.ts'))
  const proxy = load(require('node:path').join(root, 'proxy-server.ts'))
  t.after(() => proxy.stopProxy())
  return {
    data, calls, manager, models, proxy,
    async start() { assert.equal((await proxy.startProxy()).success, true) },
    async send(url, body, method = 'POST') {
      const result = await app.inject({ method, url, headers: { 'x-api-key': 'mock-local', 'content-type': 'application/json' },
        ...(body === undefined ? {} : { payload: Buffer.isBuffer(body) ? body : JSON.stringify(body) }) })
      await new Promise((resolve) => setImmediate(resolve)) // Response completion precedes the proxy's finally/log write.
      return result
    }
  }
}

function selection(f, name = 'public', mode = 'auto', defaultId = null, pinnedId, excluded) {
  return f.manager.selectUpstream(name, mode, defaultId, pinnedId, excluded, true)
}

test('configured alias owners outrank unrelated defaults, wildcard catalogs and same-name real models', (t) => {
  const f = fixture(t, [platform('wildcard', [], []), platform('literal', ['public'], []), platform('owner')])
  assert.equal(selection(f, 'public', 'auto', 'wildcard').platform.id, 'owner')
  assert.equal(selection(f, 'public', 'auto', 'literal').resolvedModel, 'real')
  assert.equal(selection(f, 'public', 'by-model', 'literal').platform.id, 'owner')
  assert.deepEqual(f.manager.findPlatformsByModel('public').map((p) => p.id), ['owner'])
})

test('unavailable or excluded alias owners never fall back with an unchanged disguise', (t) => {
  const f = fixture(t, [platform('wildcard', [], []), platform('literal', ['public'], []), platform('owner')])
  assert.equal(selection(f, 'public', 'auto', 'wildcard', undefined, new Set(['owner:k'])), null)
  f.data.platforms[2].keys[0].status = 'disabled'
  assert.equal(selection(f, 'public', 'auto', 'wildcard'), null)
  f.data.platforms[2].keys[0].status = 'exhausted'
  assert.equal(selection(f, 'public', 'by-model'), null)
})

test('disabled alias declarations cannot fall through to unrelated wildcard platforms', (t) => {
  const owner = platform('owner')
  owner.enabled = false
  const f = fixture(t, [platform('wildcard', [], []), owner])
  assert.equal(selection(f, 'public', 'auto', 'wildcard'), null)
  const suffixedOwner = platform('literal', ['real'], ['public[1m]'])
  suffixedOwner.enabled = false
  f.data.platforms = [platform('base'), suffixedOwner]
  assert.equal(selection(f, 'public[1m]', 'by-model'), null)
})

test('default priority and key failover remain available inside the alias-owner group', (t) => {
  const f = fixture(t, [platform('first'), platform('wildcard', [], []), platform('second')])
  assert.equal(selection(f, 'public', 'auto', 'second').platform.id, 'second')
  const alternate = selection(f, 'public', 'auto', 'second', undefined, new Set(['second:k']))
  assert.equal(alternate.platform.id, 'first')
  assert.equal(alternate.resolvedModel, 'real')
})

test('ordinary exact-versus-auto-default routing remains unchanged', (t) => {
  const f = fixture(t, [platform('wildcard', [], []), platform('exact', ['m'], [])])
  assert.equal(selection(f, 'm').platform.id, 'exact')
  assert.equal(selection(f, 'm', 'auto', 'wildcard').platform.id, 'wildcard')
  assert.equal(selection(f, 'm', 'by-model', 'wildcard').platform.id, 'exact')
})

test('explicit platform and by-path pins resolve locally without switching platforms', (t) => {
  const f = fixture(t, [platform('unrelated', [], []), platform('owner')])
  assert.equal(selection(f, 'public', 'auto', null, 'owner').resolvedModel, 'real')
  assert.equal(selection(f, 'public[1m]', 'by-path', 'owner').resolvedModel, 'real')
  assert.equal(selection(f, 'public', 'auto', null, 'unrelated').platform.id, 'unrelated')
  assert.equal(selection(f, 'public', 'by-path', 'unrelated').resolvedModel, 'public')
  assert.equal(selection(f, 'public', 'by-path'), null)
  assert.equal(selection(f, 'public', 'auto', null, 'missing'), null)
})

test('aliases-disabled mode preserves literal names and never interprets a client suffix', (t) => {
  const f = fixture(t)
  f.data.settings.enableModelAliases = false
  assert.equal(selection(f, 'public'), null)
  assert.equal(selection(f, 'public[1m]'), null)
  assert.equal(f.models.resolveRequestedModel(f.data.platforms[0], 'public[1m]', false), 'public[1m]')
  assert.equal(selection(f, 'real').resolvedModel, 'real')
})

test('trailing [1m] resolves only a configured alias base and preserves the requested log identity', (t) => {
  const f = fixture(t, [platform('wildcard', [], []), platform('owner')])
  for (const name of ['public[1m]', 'public[1M]']) {
    const result = selection(f, name, 'auto', 'wildcard')
    assert.equal(result.platform.id, 'owner')
    assert.equal(result.requestedModel, name)
    assert.equal(result.resolvedModel, 'real')
  }
  assert.equal(selection(f, 'public[1m]', 'by-model').resolvedModel, 'real')
  for (const name of ['real[1m]', 'unknown[1m]', 'public[2m]', 'public[1m]-other']) {
    assert.equal(f.models.resolveRequestedModel(f.data.platforms[1], name, true), name)
  }
})

test('CLI-stripped [1m] resolves a unique configured suffixed alias on that platform', (t) => {
  const f = fixture(t, [platform('wildcard', [], []), platform('owner', ['real'], ['public[1m]'])])
  assert.equal(selection(f, 'public', 'auto', 'wildcard').platform.id, 'owner')
  assert.equal(selection(f, 'public', 'by-model').resolvedModel, 'real')
  assert.equal(selection(f, 'public', 'auto', null, 'owner').resolvedModel, 'real')
  assert.equal(selection(f, 'public', 'by-path', 'owner').resolvedModel, 'real')
  assert.equal(selection(f, 'public[1m]').resolvedModel, 'real')
})

test('CLI-stripped [1m] inference is suppressed by any exact base alias/model declaration', (t) => {
  const inferred = platform('inferred', ['real'], ['public[1m]'])
  const literalModel = platform('literal-model', ['public'], [])
  const f = fixture(t, [inferred, literalModel])
  assert.equal(selection(f, 'public').platform.id, 'literal-model')
  assert.equal(selection(f, 'public').resolvedModel, 'public')
  const literalAlias = platform('literal-alias', ['literal-real'], ['public'])
  literalAlias.modelAliases[0].model = 'literal-real'
  f.data.platforms = [inferred, literalAlias]
  assert.equal(selection(f, 'public', 'auto', 'inferred').platform.id, 'literal-alias')
  assert.equal(selection(f, 'public').resolvedModel, 'literal-real')
  const local = platform('local', ['real', 'public'], ['public[1m]'])
  assert.equal(f.models.resolveRequestedModel(local, 'public', true), 'public')
})

test('CLI-stripped [1m] never guesses between differently owned case variants', (t) => {
  const ambiguous = platform('ambiguous', ['real', 'other'], ['public[1m]'])
  ambiguous.modelAliases.push({ model: 'other', aliases: ['public[1M]'], showOriginal: false })
  const f = fixture(t, [ambiguous])
  assert.equal(f.models.resolveRequestedModel(ambiguous, 'public', true), 'public')
  assert.equal(selection(f, 'public', 'by-model'), null)
  assert.equal(selection(f, 'public', 'auto', null, 'ambiguous'), null)
  f.data.platforms.unshift(platform('wildcard', [], []))
  assert.equal(selection(f, 'public', 'auto', 'wildcard'), null)
  assert.equal(selection(f, 'public[1m]').resolvedModel, 'real')
  assert.equal(selection(f, 'public[1M]').resolvedModel, 'other')
})

test('an exact declared suffixed alias beats suffix normalization on every other platform', (t) => {
  const exact = platform('exact-alias', ['real'], ['public[1m]'])
  exact.modelAliases[0].model = 'literal-real'
  exact.models = ['literal-real']
  const f = fixture(t, [platform('base-alias'), exact])
  assert.equal(selection(f, 'public[1m]').platform.id, 'exact-alias')
  assert.equal(selection(f, 'public[1m]').resolvedModel, 'literal-real')
  assert.equal(selection(f, 'public[1m]', 'auto', 'base-alias').platform.id, 'exact-alias')
})

test('an exact declared suffixed model beats normalization, including on another platform', (t) => {
  const f = fixture(t, [platform('base-alias'), platform('literal', ['public[1m]'], [])])
  assert.equal(selection(f, 'public[1m]').platform.id, 'literal')
  assert.equal(selection(f, 'public[1m]').resolvedModel, 'public[1m]')
  assert.equal(selection(f, 'public[1m]', 'auto', null, 'base-alias').resolvedModel, 'real')
  const local = platform('local', ['real', 'public[1m]'])
  assert.equal(f.models.resolveRequestedModel(local, 'public[1m]', true), 'public[1m]')
})

test('native Anthropic generation resolves the alias despite a wildcard default and records both identities', async (t) => {
  const f = fixture(t, [platform('wildcard', [], []), platform('owner')])
  f.data.settings.defaultPlatformId = 'wildcard'
  await f.start()
  const raw = Buffer.from('{ "model" : "public[1m]", "max_tokens": 10, "messages": [], "n":1.50e0 }\n')
  const response = await f.send('/claude/v1/messages', raw)
  assert.equal(response.statusCode, 200)
  assert.equal(f.calls[0].path, '/owner/v1/messages')
  assert.deepEqual(f.calls[0].body, Buffer.from(raw.toString().replace('"public[1m]"', '"real"')))
  assert.equal(f.data.logs[0].model, 'public[1m]')
  assert.equal(f.data.logs[0].resolvedModel, 'real')
})

test('CLI-stripped suffixed alias reaches generation and count_tokens as the original real model', async (t) => {
  const f = fixture(t, [platform('owner', ['real'], ['public[1m]'])])
  await f.start()
  for (const url of ['/claude/v1/messages', '/claude/v1/messages/count_tokens']) {
    const raw = Buffer.from('{ "model" : "public", "messages": [], "vendor":1.50e0 }\n')
    assert.equal((await f.send(url, raw)).statusCode, 200)
    assert.deepEqual(f.calls[f.calls.length - 1].body, Buffer.from(raw.toString().replace('"public"', '"real"')))
    assert.equal(f.data.logs[0].model, 'public')
    assert.equal(f.data.logs[0].resolvedModel, 'real')
  }
})

test('alias requests fail safely after owner rejects every available credential', async (t) => {
  const f = fixture(t, [platform('wildcard', [], []), platform('owner')], () => ({ status: 429, body: { error: { message: 'limited' } } }))
  f.data.settings.defaultPlatformId = 'wildcard'
  await f.start()
  assert.equal((await f.send('/claude/v1/messages', { model: 'public', messages: [] })).statusCode, 429)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].path, '/owner/v1/messages')
})

for (const url of ['/claude/v1/messages/count_tokens', '/owner/claude/v1/messages/count_tokens', '/v1/messages/count_tokens']) {
  test(`Anthropic count_tokens retargets only the model token bytes: ${url}`, async (t) => {
    const f = fixture(t)
    await f.start()
    const raw = Buffer.from('{ "mo\\u0064el" : "public[1m]", "messages" : [], "vendor" : "北京", "n":1e+02 }\n')
    const response = await f.send(url, raw)
    assert.equal(response.statusCode, 200)
    assert.equal(f.calls[0].path, '/owner/v1/messages/count_tokens')
    assert.deepEqual(f.calls[0].body, Buffer.from(raw.toString().replace('"public[1m]"', '"real"')))
    assert.equal(f.calls[0].method, 'POST')
    assert.equal(f.data.logs[0].resolvedModel, 'real')
  })
}

test('count_tokens rejects ambiguous duplicate model keys before upstream', async (t) => {
  const f = fixture(t)
  await f.start()
  const response = await f.send('/claude/v1/messages/count_tokens', Buffer.from('{"model":"public","mo\\u0064el":"public"}'))
  assert.equal(response.statusCode, 400)
  assert.equal(f.calls.length, 0)
})

for (const method of ['GET', 'HEAD']) {
  test(`single-model ${method} retargets alias paths without rewriting queries`, async (t) => {
    const f = fixture(t)
    await f.start()
    const response = await f.send('/owner/claude/v1/models/public%5B1m%5D?raw=a+b&raw=%2f', undefined, method)
    assert.equal(response.statusCode, 200)
    assert.equal(f.calls[0].path, '/owner/v1/models/real?raw=a+b&raw=%2f')
    assert.equal(f.calls[0].method, method)
    assert.equal(f.calls[0].body, null)
  })
}

for (const action of ['countTokens', 'embedContent', 'batchEmbedContents', 'generateContent', 'streamGenerateContent']) {
  test(`Gemini ${action} retargets the model-bearing path while preserving body/query bytes`, async (t) => {
    const f = fixture(t, [platform('owner', ['real'], ['public'], 'gemini')])
    await f.start()
    const raw = Buffer.from('{ "contents" : [], "vendor": "北京", "n":1.50e0 }\n')
    const response = await f.send(`/owner/gemini/v1beta/models/public%5B1m%5D:${action}?raw=a+b&raw=%2f`, raw)
    assert.equal(response.statusCode, 200)
    assert.equal(f.calls[0].path, `/owner/v1beta/models/real:${action}?raw=a+b&raw=%2f`)
    assert.deepEqual(f.calls[0].body, raw)
  })
}

test('unrelated non-generation endpoints and ordinary names stay byte-exact', async (t) => {
  const f = fixture(t)
  await f.start()
  const raw = Buffer.from('{ "model" : "public", "vendor":"北京", "n":1e+02 }\n')
  assert.equal((await f.send('/owner/claude/v1/embeddings', raw)).statusCode, 200)
  assert.deepEqual(f.calls[0].body, raw)
  assert.equal(f.calls[0].path, '/owner/v1/embeddings')
  const real = Buffer.from(raw.toString().replace('"public"', '"real"'))
  assert.equal((await f.send('/owner/claude/v1/messages/count_tokens', real)).statusCode, 200)
  assert.deepEqual(f.calls[1].body, real)
})
