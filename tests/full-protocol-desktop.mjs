// Real Electron desktop driver for the independent 16-pair client matrix.
// This module does not build the app. Merely importing it does not launch anything.
// Usage (after the main thread builds the intended app):
//   node tests/full-protocol-desktop.mjs
//   node tests/full-protocol-desktop.mjs <absolute packaged Keyhide.exe>
//   node tests/full-protocol-desktop.mjs <absolute Keyhide-Portable-version.exe>
// Optional: --expect-version 1.2.0-preview --output <new evidence parent directory>
// Never reads normal user configuration, CC Switch configuration or a real key.
// Never uses the clipboard, arbitrary model shell commands or real suppliers.
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron } from 'playwright-core'
import { launchPortable } from './portable-launch.mjs'

const require = createRequire(import.meta.url)
const reference = require('../electron/main/__tests__/full-client-fixture.cjs')
const { PROTOCOLS, PREFIX, MODEL, LOCAL_KEY, UPSTREAM_KEY, clientHeaders, endpoint, scenarioNames, runScenario, hash } = reference
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}
async function reservePort() {
  const server = createServer(), port = await listen(server)
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}
async function closeServer(server) {
  if (!server.listening) return
  const completion = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  server.closeAllConnections()
  await completion
}
function requestLoopback(port, url, headers, body) {
  return new Promise((resolve, reject) => {
    let settled = false
    const request = httpRequest({ hostname: '127.0.0.1', port, path: url, method: 'POST', headers, agent: false }, response => {
      const chunks = [], sizes = []
      let streamError = null
      const finish = () => {
        if (settled) return
        settled = true; clearTimeout(timer)
        resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks), observedHttpChunks: sizes, transportError: streamError })
      }
      response.on('data', chunk => { chunks.push(chunk); sizes.push(chunk.length) })
      response.on('error', error => { streamError = error.message; finish() })
      response.on('aborted', () => { streamError ||= 'Loopback downstream response aborted'; finish() })
      response.on('end', finish)
    })
    const timer = setTimeout(() => request.destroy(new Error('Matrix loopback request exceeded 15 seconds')), 15000)
    request.on('error', error => { if (!settled) { settled = true; clearTimeout(timer); reject(error) } })
    request.end(body)
  })
}
function reportError(error, secrets = []) {
  const redact = value => secrets.reduce((text, secret) => secret ? text.split(secret).join('[redacted-local-credential]') : text, String(value))
  return { name: error?.name || 'Error', message: redact(error?.message || error), stack: error?.stack ? redact(error.stack) : undefined }
}

export async function runFullProtocolDesktop(options = {}) {
  assert(!options.portable || options.executable, 'Portable mode requires an explicit executable path')
  const output = resolve(options.output || join(project, 'test-results'))
  await mkdir(output, { recursive: true })
  const artifacts = await mkdtemp(join(output, 'full-protocol-desktop-'))
  const userData = await mkdtemp(join(artifacts, 'profile-'))
  const reportPath = join(artifacts, 'full-protocol-matrix.json')
  const rendererErrors = [], upstreamErrors = [], cleanupErrors = [], servers = [], pending = new Map(), platforms = new Map(), combinations = []
  const secrets = [LOCAL_KEY, UPSTREAM_KEY]
  let application, page, port, launch, failure, sequence = 0, profileRemoved = false
  const metadata = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'))
  const expectedVersion = options.expectedVersion || (options.executable ? metadata.build.extraMetadata.version : metadata.version)
  const executable = options.executable ? resolve(options.executable) : null
  const portable = options.portable === true || (executable && /Keyhide-Portable-/i.test(executable))
  const readData = () => page.evaluate(() => window.api.getData())
  async function snapshotReport() {
    const passed = combinations.reduce((n, pair) => n + pair.scenarios.filter(scenario => scenario.status === 'passed').length, 0)
    const failed = combinations.reduce((n, pair) => n + pair.scenarios.filter(scenario => scenario.status === 'failed').length, 0)
    const skipped = PROTOCOLS.length ** 2 - combinations.length
    const report = { schemaVersion: 1, runner: 'real-Electron-window.api-plus-loopback-HTTP', matrixDirection: 'upstream -> downstream',
      application: launch, expectedVersion, actualClaudeCode: false, actualCCSwitch: false, realSuppliers: false, realUserConfiguration: false,
      codingToolLoop: 'Allowlisted host simulator: actual Read, predetermined Write, fixed trusted Node check, and actual results in subsequent protocol requests. This is NOT Claude Code/CC Switch acceptance.',
      cacheHintContract: 'Legal Anthropic ephemeral hints are covered on coding requests; cross conversion does not guarantee target caching hits or TTL.',
      nativeContract: 'Original request/response bytes and selected headers are asserted; native unsupported semantics remain opaque, not silently described as equivalent conversion.',
      combinations, totals: { combinationsRecorded: combinations.length, combinationsNotRun: skipped, passed, failed },
      rendererErrors: rendererErrors.map(error => reportError(error, secrets)), upstreamErrors: upstreamErrors.map(error => reportError(error, secrets)),
      cleanup: { profileRemoved, errors: cleanupErrors.map(error => reportError(error, secrets)) }, failure: failure ? reportError(failure, secrets) : null }
    // Only this newly created run directory is used. Checkpoint after EACH pair.
    await writeFile(reportPath, JSON.stringify(report, null, 2))
    return report
  }
  try {
    for (const protocol of PROTOCOLS) {
      const server = createServer(async (request, response) => {
        try {
          const entry = pending.get(request.headers['x-full-matrix-case'])
          assert(entry, 'Unexpected request without an active synthetic matrix case')
          assert.equal(entry.upstream, protocol, 'Wrong loopback upstream platform')
          assert.equal(request.method, 'POST')
          const chunks = []; for await (const chunk of request) chunks.push(chunk)
          entry.calls.push({ method: request.method, path: request.url, headers: request.headers, body: Buffer.concat(chunks) })
          response.writeHead(entry.reply.status, entry.reply.headers)
          for (const chunk of entry.reply.chunks) {
            if (!response.write(chunk)) await once(response, 'drain')
            // Separate writes through the real transport; in-memory tests also
            // prove parser behavior when every UTF-8 cut is preserved exactly.
            await delay(2)
          }
          response.end()
        } catch (error) {
          upstreamErrors.push(error)
          if (!response.headersSent) response.writeHead(422, { 'content-type': 'application/json' })
          if (!response.destroyed) response.end(JSON.stringify({ error: { message: 'Synthetic matrix upstream fixture failed' } }))
        }
      })
      servers.push(server)
      platforms.set(protocol, { protocol, baseUrl: `http://127.0.0.1:${await listen(server)}/${protocol}`, id: `full_${protocol}` })
    }
    port = await reservePort()
    const environment = { ...process.env, KEYHIDE_USER_DATA_DIR: userData }
    for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS', 'NODE_PATH']) delete environment[name]
    application = portable
      ? await launchPortable(executable, { cwd: project, env: environment, userData, artifacts, timeout: 60000 })
      : await _electron.launch({ executablePath: executable || require('electron'), args: executable ? [`--user-data-dir=${userData}`] : [project, `--user-data-dir=${userData}`], cwd: project, env: environment, timeout: 60000 })
    // Prove profile isolation BEFORE calling getData. If this fails, do not read
    // any application configuration from an unexpected profile.
    launch = await application.evaluate(({ app }) => ({ version: app.getVersion(), packaged: app.isPackaged, userData: app.getPath('userData'), executablePath: process.execPath, appPath: app.getAppPath(), portableFile: process.env.PORTABLE_EXECUTABLE_FILE || null }))
    assert.equal(resolve(launch.userData), resolve(userData), 'Refuse a non-isolated Electron profile')
    assert.equal(launch.version, expectedVersion, 'Desktop build/version does not match intended release')
    assert.equal(launch.packaged, !!executable)
    if (executable) assert.match(launch.appPath, /app\.asar$/)
    if (portable) assert.equal(resolve(launch.portableFile || ''), executable)
    page = await application.firstWindow({ timeout: 60000 })
    page.setDefaultTimeout(15000)
    page.on('pageerror', error => rendererErrors.push(error))
    page.on('console', message => { if (message.type() === 'error') rendererErrors.push(new Error(message.text())) })
    await page.waitForFunction(() => typeof window.api?.getData === 'function' && typeof window.extraApi?.createPlatform === 'function')
    const initial = await readData()
    assert.deepEqual(initial.platforms, []); assert.deepEqual(initial.logs, []); assert.equal(initial.proxy.running, false); assert.equal(initial.settings.autoStartProxy, false)
    secrets.push(initial.proxy.maskedApiKey)
    await page.evaluate(async ({ port, localKey }) => {
      await window.api.saveSettings({ autoStartProxy: false, minimizeToTray: false, routeMode: 'auto', defaultPlatformId: null, enableModelAliases: false, keyErrorPolicy: 'ignore' })
      await window.api.saveProxyConfig({ host: '127.0.0.1', port, maskedApiKey: localKey, cors: false, timeout: 10000, logRequests: true, maxLogs: 2000 })
    }, { port, localKey: LOCAL_KEY })
    // Configuration goes through the actual exposed renderer API and real IPC,
    // not a browser shim, patched backend, pre-seeded database or direct import.
    for (const protocol of PROTOCOLS) {
      const target = platforms.get(protocol)
      await page.evaluate(async ({ protocol, baseUrl, id, model, key }) => {
        const fresh = await window.extraApi.createPlatform(), credential = await window.extraApi.createKey(key, 'Synthetic matrix only')
        return window.api.savePlatform({ ...fresh, id, name: `Full Matrix ${protocol}`, type: protocol === 'anthropic' ? 'anthropic' : protocol === 'gemini' ? 'custom' : 'openai', upstreamProtocol: protocol,
          baseUrl, models: [model], modelAliases: [], strategy: 'priority', enabled: true, customHeaders: {}, keys: [credential] })
      }, { ...target, model: MODEL, key: UPSTREAM_KEY })
    }
    const configured = await readData()
    assert.equal(configured.platforms.length, 4)
    for (const protocol of PROTOCOLS) {
      const target = platforms.get(protocol), actual = configured.platforms.find(platform => platform.id === target.id)
      assert(actual); assert.equal(actual.upstreamProtocol, protocol); assert.equal(actual.baseUrl, target.baseUrl); assert.deepEqual(actual.models, [MODEL]); assert.equal(actual.keys[0].key, UPSTREAM_KEY)
    }
    assert.equal((await page.evaluate(() => window.api.startProxy())).success, true)
    const send = async ({ upstream, client, stream, body, reply }) => {
      const id = `case_${++sequence}`, before = (await readData()).logs[0]?.id || null
      const entry = { upstream, reply, calls: [] }; pending.set(id, entry)
      try {
        const url = `/${platforms.get(upstream).id}/${PREFIX[client]}${endpoint(client, stream)}`
        const response = await requestLoopback(port, url, { ...clientHeaders(client), 'x-full-matrix-case': id }, body)
        await page.waitForFunction(async previous => { const logs = (await window.api.getData()).logs; return logs.length > 0 && logs[0].id !== previous }, before)
        const log = (await readData()).logs[0]
        assert.equal(log.path, url, 'Response accounting belongs to a different request')
        return { ...response, calls: entry.calls, log }
      } finally { pending.delete(id) }
    }
    for (const upstream of PROTOCOLS) for (const client of PROTOCOLS) {
      const pair = { upstream, downstream: client, native: upstream === client, scenarios: [] }
      combinations.push(pair)
      for (const name of scenarioNames(upstream, client)) {
        try {
          const result = await runScenario({ send, upstream, client, name })
          pair.scenarios.push(result)
          console.log(`PASS ${upstream} -> ${client} | ${name}`)
        } catch (error) {
          const row = error.matrixEvidence || { name, upstream, downstream: client, status: 'failed' }
          row.failure = reportError(error, secrets); pair.scenarios.push(row)
          console.log(`FAIL ${upstream} -> ${client} | ${name} | ${row.failure.message.split('\n')[0]}`)
        }
      }
      pair.passed = pair.scenarios.filter(scenario => scenario.status === 'passed').length
      pair.failed = pair.scenarios.filter(scenario => scenario.status === 'failed').length
      await snapshotReport()
    }
    assert.equal(combinations.length, 16)
    assert.equal(rendererErrors.length, 0, 'Electron renderer errors occurred')
    assert.equal(upstreamErrors.length, 0, 'Loopback upstream fixture errors occurred')
    const errors = combinations.flatMap(pair => pair.scenarios.filter(scenario => scenario.status === 'failed'))
    assert.equal(errors.length, 0, `${errors.length} complete client matrix scenarios failed; see ${reportPath}`)
  } catch (error) { failure = error }
  finally {
    if (page) try { await page.evaluate(() => window.api.stopProxy()) } catch (error) { cleanupErrors.push(error) }
    if (application) try { await application.close() } catch (error) { cleanupErrors.push(error) }
    for (const server of servers) try { await closeServer(server) } catch (error) { cleanupErrors.push(error) }
    try { await rm(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); profileRemoved = true } catch (error) { cleanupErrors.push(error) }
    if (cleanupErrors.length && !failure) failure = new Error('Desktop matrix cleanup failed')
    const report = await snapshotReport()
    console.log(JSON.stringify({ reportPath, passed: report.totals.passed, failed: report.totals.failed, combinationsRecorded: report.totals.combinationsRecorded, profileRemoved }))
  }
  if (failure) { failure.reportPath = reportPath; throw failure }
  return { reportPath, combinations, sourceHash: hash(await readFile(fileURLToPath(import.meta.url))) }
}

// Importable for a packaged/portable acceptance harness; direct CLI use is also
// supported. No Electron start, build or config operation occurs during import.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2), options = {}
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--expect-version') options.expectedVersion = args[++index]
    else if (args[index] === '--output') options.output = args[++index]
    else if (args[index] === '--portable') options.portable = true
    else if (!args[index].startsWith('--') && !options.executable) options.executable = args[index]
    else throw new Error(`Unknown desktop matrix argument ${args[index]}`)
  }
  await runFullProtocolDesktop(options).catch(error => { console.error(`${error.name}: ${error.message}`); process.exitCode = 1 })
}
