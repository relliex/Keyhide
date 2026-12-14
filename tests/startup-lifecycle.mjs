import assert from 'node:assert/strict'
import { _electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { launchPortable } from './portable-launch.mjs'
import { projectVersion } from './project-version.mjs'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const target = process.argv[2] || 'source'
const artifacts = await mkdtemp(join(project, 'test-results', 'startup-lifecycle-'))
const userData = join(artifacts, 'profile')
await mkdir(userData)
const reservation = createServer()
await new Promise((accept, reject) => { reservation.once('error', reject); reservation.listen(0, '127.0.0.1', accept) })
const port = reservation.address().port
await new Promise((accept, reject) => reservation.close(error => error ? reject(error) : accept()))
const env = { ...process.env, KEYHIDE_USER_DATA_DIR: userData }
for (const name of ['ELECTRON_RENDERER_URL', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']) delete env[name]
const portable = /Keyhide-Portable-/i.test(target)
const checks = [], errors = [], timings = {}
let application, page
async function launch() {
  application = portable
    ? await launchPortable(resolve(target), { cwd: project, env, userData, artifacts: await mkdtemp(join(artifacts, 'launch-')) })
    : await _electron.launch({ executablePath: target === 'source' ? require('electron') : resolve(target), args: [...(target === 'source' ? [project] : []), `--user-data-dir=${userData}`], cwd: project, env, timeout: 60000 })
  page = await application.firstWindow()
  page.on('pageerror', error => errors.push(`renderer: ${error.message}`))
  await page.getByRole('heading', { name: '工作台', exact: true }).waitFor({ timeout: 60000 })
  assert.equal(await application.evaluate(({ app }) => app.getPath('userData')), userData)
}
async function health() {
  const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).version, projectVersion)
}
async function closed() {
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }))
}
try {
  await launch()
  const loaded = await application.evaluate(({ app }) => {
    const require = process.getBuiltinModule('module').createRequire(`${app.getAppPath()}/package.json`)
    return Object.keys(require.cache).filter(path => /[\\/]node_modules[\\/](fastify|@fastify[\\/]cors)[\\/]/.test(path))
  })
  assert.deepEqual(loaded, [])
  checks.push('Idle real application does not load Fastify/CORS')
  await page.evaluate(async port => {
    await window.api.saveProxyConfig({ port, cors: false })
    const now = Date.now()
    await window.api.savePlatform({ id: 'startup-local', name: '启动验收本地平台', type: 'openai', upstreamProtocol: 'openai-chat', baseUrl: 'http://127.0.0.1:1', models: ['startup-local-model'], modelAliases: [], keys: [{ id: 'startup-key', key: 'synthetic-startup-key', label: '本地样本', status: 'active', requestCount: 0, lastUsedAt: null, lastError: null, errorStreak: 0, weight: 1, priority: 0, quotaLimit: 0, quotaUsed: 0, createdAt: now }], strategy: 'round-robin', enabled: true, customHeaders: {}, createdAt: now, updatedAt: now })
  }, port)
  const start = performance.now()
  assert.equal((await page.evaluate(() => window.api.startProxy())).success, true)
  timings.firstProxyStartMs = performance.now() - start
  await health()
  checks.push('First deferred real proxy start listens successfully')
  assert.equal((await page.evaluate(() => window.api.stopProxy())).success, true)
  await closed()
  const results = await page.evaluate(() => Promise.all([window.api.startProxy(), window.api.startProxy(), window.api.stopProxy()]))
  assert(results[0].success, JSON.stringify(results))
  assert(results[1].success || results[1].message === '服务已在运行', JSON.stringify(results))
  assert(results[2].success, JSON.stringify(results))
  assert.equal((await page.evaluate(() => window.api.getData())).proxy.running, false)
  await closed()
  checks.push('Concurrent starts and stop-during-start close the single real listener')
  await page.evaluate(() => window.api.saveSettings({ autoStartProxy: true, minimizeToTray: false }))
  await application.close(); application = undefined
  await launch()
  await page.waitForFunction(async () => (await window.api.getData()).proxy.running)
  await health()
  checks.push('Encrypted saved auto-start setting starts the listener on relaunch')
  await application.close(); application = undefined
  await closed()
  checks.push('Application quit stops the auto-started listener')
} catch (error) { errors.push(error.stack || String(error)); console.error(error) }
finally {
  if (application) await application.close().catch(error => errors.push(`cleanup: ${error}`))
  await rm(userData, { recursive: true, force: true }).catch(error => errors.push(`profile cleanup: ${error}`))
  const result = { success: errors.length === 0 && checks.length === 5, target, checks, timings, errors, profileRemoved: errors.every(error => !error.startsWith('profile cleanup:')), method: 'Real isolated Electron; synthetic encrypted config; loopback health only, no provider requests.' }
  await writeFile(join(artifacts, 'results.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2)); console.log(`Results: ${artifacts}`)
  if (!result.success) process.exitCode = 1
}
