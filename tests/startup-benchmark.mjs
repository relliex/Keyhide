import assert from 'node:assert/strict'
import { _electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { hostname, userInfo } from 'node:os'
import { randomBytes, scryptSync, createCipheriv, createHash } from 'node:crypto'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { launchPortable } from './portable-launch.mjs'

const require = createRequire(import.meta.url)
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const [label = 'baseline', target = 'source', sampleArgument = '5'] = process.argv.slice(2)
assert.match(label, /^[a-z0-9-]+$/i)
const sampleCount = Number(sampleArgument)
assert(Number.isInteger(sampleCount) && sampleCount >= 1 && sampleCount <= 20)
const artifacts = await mkdtemp(join(project, 'test-results', `startup-${label}-`))
const packageJson = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'))
const builtPath = join(project, 'out', 'main', 'index.js')
const built = await readFile(builtPath, 'utf8')
const samples = []
const errors = []
let application
let currentProfile

function dataFixture(logCount) {
  const now = Date.now()
  const formats = ['anthropic', 'openai-chat', 'openai-responses', 'gemini']
  const platforms = formats.map((upstreamProtocol, index) => ({
    id: `synthetic-platform-${index}`, name: `本地启动样本 ${index}`, type: upstreamProtocol === 'anthropic' ? 'anthropic' : 'openai',
    upstreamProtocol, baseUrl: 'http://127.0.0.1:1', models: Array.from({ length: 40 }, (_, model) => `synthetic-model-${index}-${model}`), modelAliases: [],
    keys: Array.from({ length: 5 }, (_, key) => ({ id: `synthetic-key-${index}-${key}`, key: `synthetic-local-only-${index}-${key}`, label: `样本 Key ${key}`, status: 'active', requestCount: 10, lastUsedAt: now, lastError: null, errorStreak: 0, weight: 1, priority: 0, quotaLimit: 0, quotaUsed: 140, createdAt: now })),
    strategy: 'round-robin', enabled: true, customHeaders: {}, createdAt: now, updatedAt: now
  }))
  return {
    platforms, proxy: { port: 7860, host: '127.0.0.1', maskedApiKey: 'synthetic-startup-local-only', running: false, cors: false, timeout: 120000, logRequests: true, maxLogs: Math.max(2000, logCount) },
    settings: { routeMode: 'auto', defaultPlatformId: platforms[0].id, enableModelAliases: false, keyErrorPolicy: 'cooldown', autoStartProxy: false, minimizeToTray: false, theme: 'dark' },
    logs: Array.from({ length: logCount }, (_, index) => ({ id: `synthetic-log-${index}`, timestamp: now - index * 60000, method: 'POST', path: '/chat/v1/chat/completions', format: 'openai-chat', model: 'synthetic-model-1-0', resolvedModel: 'synthetic-model-1-0', upstreamProtocol: 'openai-chat', platformId: 'synthetic-platform-1', platformName: '本地启动样本 1', keyLabel: '样本 Key 0', statusCode: 200, duration: 400, promptTokens: 100, completionTokens: 40, stream: false, error: null, clientIp: '127.0.0.1' }))
  }
}

async function seedProfile(profile, logCount) {
  const directory = join(profile, 'data')
  await mkdir(directory)
  const salt = randomBytes(32)
  const key = scryptSync(`${hostname()}-${userInfo().username}-keyhide-v1`, salt, 32)
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(JSON.stringify(dataFixture(logCount)), 'utf8'), cipher.final()])
  await writeFile(join(directory, 'keyhide.salt'), salt)
  await writeFile(join(directory, 'keyhide.enc'), Buffer.concat([iv, cipher.getAuthTag(), body]))
}

async function instrumentedApp() {
  const directory = join(artifacts, 'instrumented-app')
  await mkdir(directory)
  const probe = `const __khProbe = globalThis.__KEYHIDE_STARTUP_PROBE__ = { origin: require('node:perf_hooks').performance.timeOrigin, entry: performance.now(), requires: [], marks: [] };\nconst __khMark = (name) => __khProbe.marks.push({ name, at: performance.now() });\nconst __khRequire = (name) => { const start = performance.now(); const value = require(name); __khProbe.requires.push({ name, ms: performance.now() - start }); return value };\n`
  let instrumented = built.replace(/require\("(electron|zod|fastify|@fastify\/cors)"\)/g, (_match, name) => `__khRequire(${JSON.stringify(name)})`)
  const edits = [
    ['if (!electron.app.requestSingleInstanceLock())', '__khMark("entry-evaluated");\nif (!electron.app.requestSingleInstanceLock())'],
    ['electron.app.whenReady().then(async () => {', 'electron.app.whenReady().then(async () => {\n__khMark("app-ready");'],
    ['function createWindow() {', 'function createWindow() {\n__khMark("window-create-begin");'],
    ['win.on("ready-to-show",', 'win.once("ready-to-show", () => __khMark("window-ready-to-show"));\nwin.on("ready-to-show",'],
    ['registerIpc();', '__khMark("data-ready");\nregisterIpc();\n__khMark("ipc-ready");'],
    ['createTray();', 'createTray();\n__khMark("tray-ready");']
  ]
  for (const [before, after] of edits) {
    if (instrumented.includes(before)) instrumented = instrumented.replace(before, after)
  }
  const sourcePath = join(directory, 'instrumented.cjs')
  await writeFile(sourcePath, probe + instrumented)
  const loader = `const { Module } = require('node:module'); const fs = require('node:fs'); const path = require('node:path'); const filename = ${JSON.stringify(builtPath)}; const loaded = new Module(filename, module); loaded.filename = filename; loaded.paths = Module._nodeModulePaths(path.dirname(filename)); loaded._compile(fs.readFileSync(${JSON.stringify(sourcePath)}, 'utf8'), filename);`
  await writeFile(join(directory, 'loader.cjs'), loader)
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name: packageJson.name, version: packageJson.version, main: 'loader.cjs' }))
  return directory
}

const isInstrumented = target === 'instrumented'
const appDirectory = isInstrumented ? await instrumentedApp() : project
const executable = target === 'source' || isInstrumented ? require('electron') : resolve(target)
const portable = /Keyhide-Portable-/i.test(executable)
try {
  for (let index = 0; index < sampleCount; index++) {
    const sampleDirectory = await mkdtemp(join(artifacts, 'sample-'))
    currentProfile = join(sampleDirectory, 'profile')
    await mkdir(currentProfile)
    const logCount = index === 0 ? 0 : 2000
    if (index !== 0) await seedProfile(currentProfile, logCount)
    const environment = { ...process.env, KEYHIDE_USER_DATA_DIR: currentProfile }
    delete environment.ELECTRON_RENDERER_URL
    delete environment.ELECTRON_RUN_AS_NODE
    delete environment.NODE_OPTIONS
    const startEpoch = Date.now()
    const start = performance.now()
    application = portable
      ? await launchPortable(executable, { cwd: project, env: environment, userData: currentProfile, artifacts: sampleDirectory, timeout: 60000 })
      : await _electron.launch({ executablePath: executable, args: target === 'source' || isInstrumented ? [appDirectory, `--user-data-dir=${currentProfile}`] : [`--user-data-dir=${currentProfile}`], cwd: project, env: environment, timeout: 60000 })
    const connectedMs = performance.now() - start
    const page = await application.firstWindow({ timeout: 60000 })
    const rendererErrors = []
    page.on('pageerror', error => rendererErrors.push(error.message))
    page.on('console', message => { if (message.type() === 'error') rendererErrors.push(message.text()) })
    await page.getByRole('heading', { name: '工作台', exact: true }).waitFor({ timeout: 60000 })
    const workspaceMs = performance.now() - start
    const renderer = await page.evaluate(() => ({ origin: performance.timeOrigin, now: performance.now(), paint: performance.getEntriesByType('paint').map(entry => ({ name: entry.name, startTime: entry.startTime })), navigation: performance.getEntriesByType('navigation').map(entry => ({ startTime: entry.startTime, domContentLoadedEventEnd: entry.domContentLoadedEventEnd, loadEventEnd: entry.loadEventEnd })), readyMark: performance.getEntriesByName('keyhide-workspace-ready').map(entry => entry.startTime), secure: typeof window.require === 'undefined' }))
    const main = await application.evaluate(({ app }) => ({ origin: performance.timeOrigin, uptime: process.uptime(), version: app.getVersion(), userData: app.getPath('userData'), packaged: app.isPackaged, appPath: app.getAppPath(), probe: globalThis.__KEYHIDE_STARTUP_PROBE__ || null, metrics: globalThis.__KEYHIDE_STARTUP_METRICS__ || null }))
    assert.equal(main.version, packageJson.version)
    assert.equal(main.userData, currentProfile)
    assert.equal(renderer.secure, true)
    const data = await page.evaluate(() => window.api.getData())
    assert.equal(data.logs.length, logCount)
    assert.equal(data.settings.autoStartProxy, false)
    assert.equal(data.proxy.running, false)
    const navigationStart = performance.now()
    await page.getByRole('link', { name: '代理服务', exact: true }).click()
    await page.getByRole('heading', { name: '代理服务', exact: true }).waitFor()
    const navigationMs = performance.now() - navigationStart
    assert.deepEqual(rendererErrors, [])
    const paint = renderer.paint.find(entry => entry.name === 'first-contentful-paint')
    const sample = { index, profile: index === 0 ? 'new' : 'existing-2000-logs', connectedMs, workspaceMs, navigationMs, processStartMs: main.origin - startEpoch, rendererStartMs: renderer.origin - startEpoch, firstContentfulPaintMs: paint ? renderer.origin + paint.startTime - startEpoch : null, workspaceMarkMs: renderer.readyMark.length ? renderer.origin + renderer.readyMark[0] - startEpoch : null, renderer, main, rendererErrors }
    samples.push(sample)
    console.log(`PASS ${label} ${sample.profile} #${index}: workspace ${workspaceMs.toFixed(0)} ms; renderer start ${sample.rendererStartMs.toFixed(0)} ms; navigation ${navigationMs.toFixed(0)} ms`)
    await application.close()
    application = undefined
    await rm(currentProfile, { recursive: true, force: true })
    currentProfile = undefined
  }
} catch (error) {
  errors.push(error.stack || String(error))
  console.error(error)
} finally {
  if (application) {
    try { await application.close() } catch (error) { errors.push(`cleanup: ${error.stack || error}`) }
  }
  if (currentProfile) await rm(currentProfile, { recursive: true, force: true }).catch(error => errors.push(`profile cleanup: ${error}`))
  const median = values => { const sorted = values.filter(value => value !== null).toSorted((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null }
  const existing = samples.filter(sample => sample.profile === 'existing-2000-logs')
  const result = { success: errors.length === 0 && samples.length === sampleCount, label, target, executable, sampleCount, builtSha256: createHash('sha256').update(built).digest('hex'), method: 'Sequential real Electron launches. First sample is a new profile; remaining samples use synthetic encrypted 4-platform/20-key/2000-log profiles. OS cache is not cleared. Inspector/Playwright setup adds observation overhead. No supplier network requests or real user data.', samples, medianExisting: { workspaceMs: median(existing.map(sample => sample.workspaceMs)), rendererStartMs: median(existing.map(sample => sample.rendererStartMs)), firstContentfulPaintMs: median(existing.map(sample => sample.firstContentfulPaintMs)), workspaceMarkMs: median(existing.map(sample => sample.workspaceMarkMs)), navigationMs: median(existing.map(sample => sample.navigationMs)) }, errors, timestamp: new Date().toISOString() }
  const file = join(artifacts, 'results.json')
  await writeFile(file, JSON.stringify(result, null, 2) + '\n')
  console.log(`Startup benchmark results: ${file}`)
  if (!result.success) process.exitCode = 1
}
