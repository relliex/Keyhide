const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { loadBackend } = require('./load-backend.cjs')
const root = path.resolve(__dirname, '..')

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyhide-context-test-'))
  const load = loadBackend({ os: { ...os, homedir: () => home } })
  const db = load(path.join(root, 'database.ts'))
  const proxy = load(path.join(root, 'proxy-server.ts'))
  const context = load(path.join(root, '../shared/model-context.ts'))
  const validation = load(path.join(root, 'config-validation.ts'))
  t.after(async () => { await proxy.stopProxy(); db.flushData(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })
  function platform(limit, options = {}) {
    return db.savePlatform({ ...db.createNewPlatform(), name: 'Synthetic context platform', baseUrl: 'http://127.0.0.1:9', models: ['real'], keys: [db.createNewKey('context-test-only')], modelAliases: [{ model: 'real', aliases: ['public'], showOriginal: false, ...(limit === undefined ? {} : { maxContextTokens: limit }) }], ...options })
  }
  return { home, db, proxy, context, validation, platform, load }
}

function get(port, key, url) {
  return new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port, path: url, headers: { authorization: `Bearer ${key}` } }, (response) => {
      let body = ''
      response.on('data', (chunk) => { body += chunk })
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(body) }))
    })
    request.on('error', reject)
    request.setTimeout(3000, () => request.destroy(new Error('test timeout')))
  })
}

async function freePort() {
  const server = http.createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

test('model context persists without requiring aliases, is optional, and survives alias-only saves', async (t) => {
  const f = await fixture(t)
  const p = f.platform(undefined, { modelAliases: [] })
  f.db.saveModelAliases({ platformId: p.id, model: 'real', aliases: [], showOriginal: true, maxContextTokens: 128000, expectedMaxContextTokens: null })
  let saved = f.db.getData().platforms[0]
  assert.equal(saved.modelAliases[0].maxContextTokens, 128000)
  assert.equal(f.db.getData().settings.enableModelAliases, false)
  f.db.saveModelAliases({ platformId: p.id, model: 'real', aliases: ['public'], showOriginal: false })
  saved = f.db.getData().platforms[0]
  assert.equal(saved.modelAliases[0].maxContextTokens, 128000)
  f.db.flushData()
  const reloaded = loadBackend({ os: { ...os, homedir: () => f.home } })(path.join(root, 'database.ts'))
  assert.equal(reloaded.getData().platforms[0].modelAliases[0].maxContextTokens, 128000)
  assert.throws(() => f.db.saveModelAliases({ platformId: p.id, model: 'real', aliases: ['public'], showOriginal: false, maxContextTokens: 64000, expectedMaxContextTokens: null }), /上下文设置已被其他操作修改/)
  assert.equal(f.db.getData().platforms[0].modelAliases[0].maxContextTokens, 128000)
  f.db.saveModelAliases({ platformId: p.id, model: 'real', aliases: [], showOriginal: true, maxContextTokens: null, expectedMaxContextTokens: 128000 })
  assert.deepEqual(f.db.getData().platforms[0].modelAliases, [])
})

test('context validation rejects invalid capacities without replacing saved data', async (t) => {
  const f = await fixture(t)
  const p = f.platform(128000)
  for (const value of [0, -1, 1.5, 100000001, Infinity, NaN, '128000', true]) {
    assert.throws(() => f.validation.validatePlatform({ ...p, modelAliases: [{ ...p.modelAliases[0], maxContextTokens: value }] }), /配置无效/)
    assert.throws(() => f.db.saveModelAliases({ platformId: p.id, model: 'real', aliases: ['public'], showOriginal: false, maxContextTokens: value }), /配置无效/)
    assert.equal(f.db.getData().platforms[0].modelAliases[0].maxContextTokens, 128000)
  }
  const old = f.validation.validatePlatform({ ...p, modelAliases: [{ model: 'real', aliases: ['public'], showOriginal: false }] })
  assert.equal(old.modelAliases[0].maxContextTokens, undefined)
})

test('public and real names share actual capacity, with conservative cross-platform discovery', async (t) => {
  const f = await fixture(t)
  const p = f.platform(128000)
  f.db.saveSettings({ enableModelAliases: true })
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public'), 128000)
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'real'), 128000)
  const second = f.platform(64000)
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public'), 64000)
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public', p.id), 128000)
  f.db.savePlatform({ ...second, modelAliases: [{ model: 'real', aliases: ['public'], showOriginal: false }] })
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public'), undefined)
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'unknown'), undefined)
  f.db.saveSettings({ enableModelAliases: false })
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public'), undefined)
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'real', p.id), 128000)
})

test('unknown wildcard routes suppress unpinned capacity but not an owned alias or a pin', async (t) => {
  const f = await fixture(t)
  const owner = f.platform(128000)
  const wildcard = f.platform(undefined, { models: [], modelAliases: [] })
  f.db.saveSettings({ enableModelAliases: true, routeMode: 'auto', defaultPlatformId: wildcard.id })
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'real'), undefined)
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'real', owner.id), 128000)
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public'), 128000)
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public', wildcard.id), undefined)
  f.db.saveSettings({ routeMode: 'by-model' })
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'real'), 128000)
})

test('context discovery follows exact suffix declarations and pin-local alias resolution', async (t) => {
  const f = await fixture(t)
  const literal = f.platform(128000, { modelAliases: [{ model: 'real', aliases: ['public[1m]'], showOriginal: false, maxContextTokens: 128000 }] })
  const inferred = f.platform(64000)
  f.db.saveSettings({ enableModelAliases: true })
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public[1m]'), 128000)
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public[1m]', inferred.id), 64000)
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public'), 64000)
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public', literal.id), 128000)
  f.db.savePlatform({ ...literal, enabled: false })
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public[1m]'), undefined)
})

test('by-path context discovery includes only the configured default or explicit pin', async (t) => {
  const f = await fixture(t)
  const first = f.platform(128000)
  const second = f.platform(64000)
  f.db.saveSettings({ enableModelAliases: true, routeMode: 'by-path', defaultPlatformId: first.id })
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public'), 128000)
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public', second.id), 64000)
  f.db.saveSettings({ defaultPlatformId: null })
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public'), undefined)
  assert.equal(f.context.configuredContextTokens(f.db.getData(), 'public', first.id), 128000)
})

test('PowerShell launch quotes preserve literal model names and credentials without executing them', () => {
  const { claudePowerShellLaunch } = loadBackend()(path.join(root, '../shared/claude-context.ts'))
  const model = "O'Brien-$literal; model"
  const env = { ANTHROPIC_MODEL: model, ANTHROPIC_AUTH_TOKEN: "mock'key;$neverExecuted", ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: '本地测试' }
  const script = claudePowerShellLaunch(env, model)
  assert.match(script, /claude --model 'O''Brien-\$literal; model'$/)
  assert.match(script, /ANTHROPIC_AUTH_TOKEN = 'mock''key;\$neverExecuted'/)
  if (process.platform === 'win32') {
    const source = Buffer.from(script).toString('base64')
    const command = `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = New-Object Text.UTF8Encoding; $source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${source}')); $tokens = $null; $errors = $null; $ast = [Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors); if ($errors.Count) { throw ($errors | Out-String) }; $last = $ast.EndBlock.Statements[-1].PipelineElements[0]; $values = @($ast.EndBlock.Statements | Select-Object -SkipLast 1 | ForEach-Object { $_.Right.FindAll({ param($node) $node -is [Management.Automation.Language.StringConstantExpressionAst] }, $true)[0].Value }); @{ model = $last.CommandElements[-1].Value; values = $values } | ConvertTo-Json -Compress`
    const parsed = JSON.parse(require('node:child_process').execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', timeout: 15000 }))
    assert.equal(parsed.model, model)
    assert.deepEqual(parsed.values, Object.values(env))
  }
})

test('Claude Code profiles use opaque request IDs for exact windows and retain compaction', async (t) => {
  const f = await fixture(t)
  const { contextRequestAlias, claudeContextProfile } = f.load(path.join(root, '../shared/claude-context.ts'))
  const p = f.platform(128000)
  const alias = contextRequestAlias(p.id, 'claude-sonnet-5-5')
  assert.match(alias, /^keyhide-[0-9a-f]{16}$/)
  assert.equal(/claude|anthropic|\[1m\]/i.test(alias), false)
  assert.equal(alias, contextRequestAlias(p.id, 'claude-sonnet-5-5'))
  const exact = claudeContextProfile(p, 'real', alias, 'http://127.0.0.1:7860', true, 8192).config
  assert.equal(exact.model, alias)
  assert.equal(exact.autoCompactEnabled, true)
  assert.equal(exact.env.ANTHROPIC_BASE_URL, `http://127.0.0.1:7860/${p.id}/claude`)
  assert.equal(exact.env.ANTHROPIC_AUTH_TOKEN, 'YOUR_KEYHIDE_KEY')
  assert.equal(exact.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '128000')
  assert.equal(exact.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '128000')
  assert.equal(exact.env.DISABLE_COMPACT, undefined)
  const disguise = claudeContextProfile(p, 'real', 'claude-sonnet-5-5', 'http://127.0.0.1:7860', false, 8192).config
  assert.equal(disguise.env.CLAUDE_CODE_DISABLE_1M_CONTEXT, '1')
  assert.equal(disguise.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined)
  assert.equal(disguise.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '128000')
  const small = { ...p, modelAliases: [{ ...p.modelAliases[0], maxContextTokens: 32000 }] }
  const smallProfile = claudeContextProfile(small, 'real', alias, 'http://127.0.0.1:7860', true, 4096).config
  assert.equal(smallProfile.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '32000')
  assert.equal(smallProfile.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '100000')
  assert.match(claudeContextProfile(small, 'real', 'claude-sonnet-5-5', 'http://127.0.0.1:7860', false, 4096).error, /最低/)
  for (const output of [0, -1, 1.5, 128000, NaN]) assert.match(claudeContextProfile(p, 'real', alias, 'http://127.0.0.1:7860', true, output).error, /输出预留/)
})

test('all four independent catalogs expose configured context, including platform-specific endpoints', async (t) => {
  const f = await fixture(t)
  const p = f.platform(128000)
  f.db.saveSettings({ enableModelAliases: true })
  const port = await freePort()
  f.db.saveProxyConfig({ port })
  assert.equal((await f.proxy.startProxy()).success, true)
  for (const prefix of ['', `/${p.id}`]) {
    for (const namespace of ['chat/v1', 'responses/v1', 'claude/v1', 'gemini/v1beta']) {
      const result = await get(port, f.db.getData().proxy.maskedApiKey, `${prefix}/${namespace}/models`)
      assert.equal(result.status, 200)
      if (namespace.startsWith('gemini')) {
        assert.equal(result.body.models[0].name, 'models/public')
        assert.equal(result.body.models[0].inputTokenLimit, 128000)
      } else {
        assert.equal(result.body.data[0].id, 'public')
        assert.equal(result.body.data[0].max_input_tokens, 128000)
        assert.equal(result.body.data[0].context_window, undefined)
      }
    }
  }
  f.db.saveModelAliases({ platformId: p.id, model: 'real', aliases: ['public'], showOriginal: false, maxContextTokens: null })
  const result = await get(port, f.db.getData().proxy.maskedApiKey, '/claude/v1/models')
  assert.equal(Object.hasOwn(result.body.data[0], 'max_input_tokens'), false)
})
