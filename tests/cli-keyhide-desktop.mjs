import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'
import { launchPortable } from './portable-launch.mjs'
import { runClaudeAcceptance } from './ccswitch-cli-acceptance.mjs'
import { PROTOCOLS, MODEL } from './mock-cli-upstream.mjs'
import { SYNTHETIC_KEY } from './client-isolation.mjs'
import { projectVersion, sourcePackageVersion } from './project-version.mjs'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const executable = process.argv[2] ? resolve(process.argv[2]) : null
const portable = !!executable && /Keyhide-Portable-/i.test(executable)
const artifacts = await mkdtemp(join(project, 'test-results', 'cli-keyhide-desktop-'))
const userData = join(artifacts, 'keyhide-profile')
await mkdir(userData)
const reserve = createServer()
await new Promise((accept, reject) => { reserve.once('error', reject); reserve.listen(0, '127.0.0.1', accept) })
const port = reserve.address().port
await new Promise((accept, reject) => reserve.close(error => error ? reject(error) : accept()))
const env = { ...process.env, KEYHIDE_USER_DATA_DIR: userData }
for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS', 'NODE_PATH']) delete env[name]
const report = {
  version: projectVersion,
  method: 'Installed Claude Code -> real Keyhide Anthropic entry -> four scripted localhost upstream formats',
  actualClaudeCode: true, actualKeyhide: false, actualCCSwitch: false, realSuppliers: false,
  clientThinking: 'MAX_THINKING_TOKENS=0 in isolated child environment; no alteration of requests in recording taps',
  executable, portable, combinations: [], rendererErrors: [], cleanup: { profileRemoved: false, errors: [] }, failure: null,
}
let application, page
const snapshot = () => writeFile(join(artifacts, 'results.json'), JSON.stringify(report, null, 2))
try {
  application = portable
    ? await launchPortable(executable, { cwd: project, env, userData, artifacts, timeout: 60000 })
    : await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [`--user-data-dir=${userData}`] : [project, `--user-data-dir=${userData}`], cwd: project, env, timeout: 60000 })
  report.application = await application.evaluate(({ app }) => ({ version: app.getVersion(), packaged: app.isPackaged, userData: app.getPath('userData'), executablePath: process.execPath, appPath: app.getAppPath(), portableFile: process.env.PORTABLE_EXECUTABLE_FILE || null }))
  assert.equal(resolve(report.application.userData), resolve(userData), 'Refuse to read a non-isolated Keyhide profile')
  assert.equal(report.application.version, executable ? projectVersion : sourcePackageVersion)
  assert.equal(report.application.packaged, !!executable)
  if (portable) assert.equal(resolve(report.application.portableFile), executable)
  if (executable) report.executableSha256 = createHash('sha256').update(await readFile(executable)).digest('hex')
  report.actualKeyhide = true
  page = await application.firstWindow({ timeout: 60000 })
  page.on('pageerror', error => report.rendererErrors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') report.rendererErrors.push(message.text()) })
  await page.waitForFunction(() => typeof window.api?.getData === 'function' && typeof window.extraApi?.createPlatform === 'function')
  const initial = await page.evaluate(() => window.api.getData())
  assert.deepEqual(initial.platforms, [])
  assert.deepEqual(initial.logs, [])
  assert.equal(initial.proxy.running, false)
  assert.equal(initial.settings.autoStartProxy, false)
  await page.evaluate(async ({ port, key }) => {
    await window.api.saveSettings({ autoStartProxy: false, minimizeToTray: false, routeMode: 'by-path', defaultPlatformId: null, enableModelAliases: false, keyErrorPolicy: 'ignore' })
    await window.api.saveProxyConfig({ host: '127.0.0.1', port, maskedApiKey: key, cors: false, timeout: 60000, logRequests: true, maxLogs: 1000 })
  }, { port, key: SYNTHETIC_KEY })
  assert.equal((await page.evaluate(() => window.api.startProxy())).success, true)
  for (const upstream of PROTOCOLS) {
    const result = await runClaudeAcceptance({ artifacts, upstream, downstream: 'anthropic', method: 'cli-keyhide', keyhideBaseUrl: `http://127.0.0.1:${port}`,
      configureChain: async ({ supplier, keyhideDownstreamBaseUrl }) => {
        await page.evaluate(async ({ protocol, baseUrl, model }) => {
          const fresh = await window.extraApi.createPlatform()
          const key = await window.extraApi.createKey('keyhide-scripted-upstream-not-real', 'Local acceptance only')
          await window.api.savePlatform({ ...fresh, id: 'cli_fixture', name: `CLI ${protocol}`, type: protocol === 'anthropic' ? 'anthropic' : protocol === 'gemini' ? 'custom' : 'openai', upstreamProtocol: protocol, baseUrl, models: [model], modelAliases: [], strategy: 'priority', enabled: true, customHeaders: {}, keys: [key] })
          await window.api.saveSettings({ routeMode: 'by-path', defaultPlatformId: 'cli_fixture' })
        }, { protocol: upstream, baseUrl: supplier.baseUrl, model: MODEL })
        const configured = await page.evaluate(() => window.api.getData())
        assert.equal(configured.platforms.length, 1)
        assert.equal(configured.platforms[0].upstreamProtocol, upstream)
        assert.equal(configured.platforms[0].baseUrl, supplier.baseUrl)
        return { apiBaseUrl: keyhideDownstreamBaseUrl }
      },
    })
    report.combinations.push({ upstream, downstream: 'anthropic', status: result.status, report: join(result.root, 'results.json'), checks: result.checks, failures: result.failures })
    await snapshot()
    console.log(`${result.status.toUpperCase()} real Claude Code / ${upstream} -> anthropic | ${result.root}`)
  }
  assert.equal(report.combinations.length, 4)
  assert(report.combinations.every(pair => pair.status === 'passed'), 'A real Claude Code chain failed; see per-client reports')
  assert.deepEqual(report.rendererErrors, [])
} catch (error) { report.failure = error.stack || String(error) }
finally {
  if (page) try {
    const data = await page.evaluate(() => window.api.getData())
    report.requestLogs = data.logs
    await page.evaluate(() => window.api.stopProxy())
  } catch (error) { report.cleanup.errors.push(error.message) }
  if (application) try { await application.close() } catch (error) { report.cleanup.errors.push(error.message) }
  try { await rm(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); report.cleanup.profileRemoved = true } catch (error) { report.cleanup.errors.push(error.message) }
  report.status = !report.failure && report.cleanup.errors.length === 0 ? 'passed' : 'failed'
  await snapshot()
  console.log(JSON.stringify({ status: report.status, report: join(artifacts, 'results.json'), failure: report.failure }))
}
if (report.status !== 'passed') process.exitCode = 1
