import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareIsolation, invokeCLI, RESTRICTIVE_CLI_ARGS, isolationFiles, assertLoopback, SYNTHETIC_KEY } from './client-isolation.mjs'
import { createScriptedUpstream, detectRequestProtocol, PROTOCOLS, PLAIN_PROMPT, PLAIN_ANSWER, CODING_PROMPT, FINAL_ANSWER, TOOL_PLAN, INITIAL_MATH, FINAL_MATH, NOTES } from './mock-cli-upstream.mjs'

export const MATRIX = PROTOCOLS.flatMap(upstream => PROTOCOLS.map(downstream => ({ upstream, downstream })))
const ROUTES = { anthropic: '/claude', 'openai-chat': '/chat', 'openai-responses': '/responses', gemini: '/gemini' }

export async function prepareCodingWorkspace(isolation) {
  await writeFile(join(isolation.coding, 'math.cjs'), INITIAL_MATH)
  await writeFile(join(isolation.coding, 'coding-test.cjs'), `const assert = require('node:assert/strict');\nconst fs = require('node:fs');\nconst path = require('node:path');\nconst { sum } = require('./math.cjs');\nassert.equal(sum(2,3),5);\nassert.equal(sum(-4,7),3);\nassert.equal(fs.readFileSync(path.join(__dirname,'notes.txt'),'utf8'),${JSON.stringify(NOTES)});\nassert.equal(path.resolve(process.cwd()),path.resolve(__dirname));\nfor(const name of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','CLAUDE_CONFIG_DIR','TEMP','TMP']) assert(process.env[name] && path.resolve(process.env[name]).startsWith(path.resolve(__dirname,'..') + path.sep),name+' not isolated');\nfor(const name of ['ANTHROPIC_AUTH_TOKEN','CLAUDE_CODE_OAUTH_TOKEN','OPENAI_API_KEY','GEMINI_API_KEY','GOOGLE_API_KEY','AWS_ACCESS_KEY_ID','HTTP_PROXY','HTTPS_PROXY','NODE_OPTIONS']) assert(!process.env[name],name+' inherited');\nconst receipt={passed:true,sum:sum(2,3),cwd:process.cwd(),HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE,CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR};\nfs.writeFileSync(path.join(__dirname,'coding-result.json'),JSON.stringify(receipt,null,2));\nconsole.log('KEYHIDE_CODING_OK '+sum(2,3));\n`)
}

export async function createRecordingTap(targetBaseUrl) {
  const target = assertLoopback(targetBaseUrl), records = []
  const server = createServer(async (request, response) => {
    try {
      const chunks = []; for await (const bytes of request) chunks.push(bytes)
      const raw = Buffer.concat(chunks), path = `${target.pathname.replace(/\/$/, '')}${request.url}`
      const record = { path, inboundPath: request.url, method: request.method, headers: request.headers, body: JSON.parse(raw.toString('utf8')), actualProtocol: detectRequestProtocol(new URL(path, target.origin).pathname) }
      records.push(record)
      const upstream = httpRequest(new URL(path, target.origin), { method: request.method, headers: { ...request.headers, host: target.host }, timeout: 60000 }, remote => {
        record.status = remote.statusCode; record.responseHeaders = remote.headers
        response.writeHead(remote.statusCode || 502, remote.headers)
        const output = []; remote.on('data', bytes => { output.push(bytes); response.write(bytes) })
        remote.on('end', () => { record.responseWire = Buffer.concat(output).toString('utf8'); response.end() })
        remote.on('error', error => { record.error = error.message; response.destroy(error) })
      })
      upstream.on('error', error => { record.error = error.message; if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: error.message })) })
      upstream.on('timeout', () => upstream.destroy(new Error('Loopback chain timeout')))
      upstream.end(raw)
    } catch (error) { if (!response.headersSent) response.writeHead(400); response.end(String(error.message)) }
  })
  await new Promise((accept, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', accept) })
  return { records, baseUrl: `http://127.0.0.1:${server.address().port}`, async close() { server.closeAllConnections(); await new Promise(accept => server.close(accept)) } }
}

function jsonLines(stdout) { return stdout.split(/\r?\n/).filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return { unparsed: line } } }) }
function finalResult(events) { return events.findLast(event => event.type === 'result') }
function actualToolCalls(events) { return events.filter(event => event.type === 'assistant').flatMap(event => event.message?.content || []).filter(block => block.type === 'tool_use') }

/**
 * No production imports, no GUI launch, no provider/config reads, and no protocol adapter.
 * The main thread owns starting/configuring isolated Keyhide and (only when proven isolated)
 * real CC Switch. configureChain receives the fresh workspace and live scripted supplier.
 *
 * For cli-keyhide, return { apiBaseUrl: keyhideDownstreamTap.baseUrl }.
 * For cli-ccswitch-keyhide, return the real CC Switch listener as apiBaseUrl, plus
 * ccSwitchIsolationEvidence (absolute new test evidence path). This evidence is recorded,
 * NOT independently authenticated here; no claim of verified CC Switch identity is made.
 */
export async function runClaudeAcceptance({ artifacts, upstream = 'anthropic', downstream = 'anthropic', method = 'cli-mock', mockPort = 0, keyhideBaseUrl, configureChain, cli, gitBash } = {}) {
  assert(PROTOCOLS.includes(upstream) && PROTOCOLS.includes(downstream), 'Invalid upstream/downstream protocol')
  assert(['cli-mock', 'cli-keyhide', 'cli-ccswitch-keyhide'].includes(method), 'Invalid method')
  if (method === 'cli-mock') assert(upstream === 'anthropic' && downstream === 'anthropic', 'Native Claude CLI only emits Anthropic; a mock does not stand in for CC Switch')
  if (method === 'cli-keyhide') assert(downstream === 'anthropic', 'Native Claude CLI cannot select Chat/Responses/Gemini by changing its URL')
  if (method === 'cli-ccswitch-keyhide') assert(configureChain && keyhideBaseUrl, 'Real isolated CC Switch and Keyhide must be supplied by the main thread')
  const isolation = await prepareIsolation({ artifacts: resolve(artifacts), cli, gitBash })
  await prepareCodingWorkspace(isolation)
  const report = { method, upstream, downstream, root: isolation.root, status: 'running',
    actualCCSwitchLaunched: false, ccSwitchIdentityVerifiedByRunner: false, actualKeyhideLaunched: false,
    coverage: 'Real installed Claude CLI tools against scripted localhost supplier; no supplier credentials or model intelligence.', checks: [], failures: [] }
  let supplier, cliTap, downstreamTap
  try {
    supplier = await createScriptedUpstream({ protocol: upstream, port: mockPort, coding: isolation.coding, expectedKey: method === 'cli-mock' ? SYNTHETIC_KEY : undefined, artifacts: isolation.root })
    if (keyhideBaseUrl) {
      const base = assertLoopback(keyhideBaseUrl)
      assert(base.pathname === '/' || base.pathname === '', 'keyhideBaseUrl must be the loopback origin')
      downstreamTap = await createRecordingTap(`${base.origin}${ROUTES[downstream]}`)
    }
    let apiBaseUrl = supplier.baseUrl
    if (method !== 'cli-mock') {
      assert(configureChain, 'Main-thread configureChain callback is required; no Keyhide or CC Switch is started here')
      const configured = await configureChain({ isolation, supplier, upstream, downstream, method, keyhideDownstreamBaseUrl: downstreamTap?.baseUrl })
      assert(configured?.apiBaseUrl, 'configureChain must provide the actual loopback API listener')
      apiBaseUrl = configured.apiBaseUrl
      if (method === 'cli-ccswitch-keyhide') {
        assert(configured.ccSwitchIsolationEvidence && resolve(configured.ccSwitchIsolationEvidence).startsWith(resolve(artifacts)), 'New absolute CC Switch isolation evidence inside artifacts is required')
        const evidence = JSON.parse(await readFile(configured.ccSwitchIsolationEvidence, 'utf8'))
        assert(evidence.databaseAndClaudeFilesIsolated === true, 'Unproven CC Switch DB/Claude file isolation: do not launch it')
        report.ccSwitchIsolationEvidence = configured.ccSwitchIsolationEvidence
        report.ccSwitchEvidenceSuppliedByController = evidence
        report.coverage = 'Real Claude CLI -> externally supplied CC Switch endpoint -> externally managed Keyhide -> scripted localhost supplier. App identity/isolation are controller evidence, not independently verified by this runner.'
      } else report.coverage = 'Real Claude CLI -> externally managed Keyhide Anthropic entry -> scripted localhost supplier. Does not include CC Switch.'
    }
    cliTap = await createRecordingTap(apiBaseUrl)
    report.mockBaseUrl = supplier.baseUrl; report.cliBaseUrl = cliTap.baseUrl
    const plain = await invokeCLI(isolation, { args: RESTRICTIVE_CLI_ARGS, baseUrl: cliTap.baseUrl, stdin: PLAIN_PROMPT })
    await writeFile(join(isolation.root, 'plain.stdout.jsonl'), plain.stdout); await writeFile(join(isolation.root, 'plain.stderr.txt'), plain.stderr)
    report.plain = { code: plain.code, timedOut: plain.timedOut, args: plain.args, env: plain.env }
    assert.equal(plain.code, 0, `Plain CLI failed: ${plain.stderr}`)
    const plainFinal = finalResult(jsonLines(plain.stdout)); assert(plainFinal && !plainFinal.is_error, 'Plain final answer missing/error')
    assert.equal(plainFinal.result?.trim(), PLAIN_ANSWER)
    report.checks.push('Real Claude CLI normal Chinese reply')
    const coding = await invokeCLI(isolation, { args: RESTRICTIVE_CLI_ARGS, baseUrl: cliTap.baseUrl, stdin: CODING_PROMPT })
    await writeFile(join(isolation.root, 'coding.stdout.jsonl'), coding.stdout); await writeFile(join(isolation.root, 'coding.stderr.txt'), coding.stderr)
    report.coding = { code: coding.code, timedOut: coding.timedOut, args: coding.args, env: coding.env }
    assert.equal(coding.code, 0, `Coding CLI failed: ${coding.stderr}`)
    const events = jsonLines(coding.stdout), final = finalResult(events), calls = actualToolCalls(events)
    assert(final && !final.is_error, 'Coding final answer missing/error')
    assert.equal(final.result?.trim(), FINAL_ANSWER)
    assert.deepEqual(calls.map(tool => tool.name), TOOL_PLAN.map(tool => tool.name), 'All four actual CLI tool invocations are required')
    const denied = final.permission_denials || []; assert.deepEqual(denied, [], 'A required tool was denied')
    assert.equal(calls.find(tool => tool.name === 'Bash').input.command, 'node coding-test.cjs')
    assert.equal(await readFile(join(isolation.coding, 'math.cjs'), 'utf8'), FINAL_MATH)
    assert.equal(await readFile(join(isolation.coding, 'notes.txt'), 'utf8'), NOTES)
    const receipt = JSON.parse(await readFile(join(isolation.coding, 'coding-result.json'), 'utf8'))
    assert.equal(receipt.passed, true); assert.equal(receipt.sum, 5); assert.equal(resolve(receipt.cwd), resolve(isolation.coding))
    assert.equal(resolve(receipt.CLAUDE_CONFIG_DIR), resolve(isolation.config))
    report.toolCalls = calls; report.receipt = receipt
    report.checks.push('Real Claude CLI Read/Edit/Write/Bash and successful fixed node test', 'Independently verified edited source, written Chinese file and on-disk coding receipt', 'CLI final answer after tool-result loop', 'Child environment whitelist and dedicated CLAUDE_CONFIG_DIR/HOME/USERPROFILE')
    assert.deepEqual(supplier.failures, [], 'Scripted supplier rejected requests')
    const actualGeneration = supplier.records.filter(record => record.kind === 'plain' || record.kind === 'coding')
    assert(actualGeneration.some(record => record.kind === 'plain'))
    assert.deepEqual(actualGeneration.filter(record => record.kind === 'coding').map(record => record.stage), [0, 1, 2, 3, 4])
    assert(actualGeneration.every(record => record.actualProtocol === upstream))
    assert(cliTap.records.every(record => record.actualProtocol === 'anthropic' || record.inboundPath.includes('count_tokens')))
    if (downstreamTap) {
      assert(downstreamTap.records.length > 0, 'CC Switch/Keyhide boundary had no traffic')
      const generated = downstreamTap.records.filter(record => record.actualProtocol)
      assert(generated.length > 0 && generated.every(record => record.actualProtocol === downstream), 'Configured downstream format differs from actually observed wire')
      report.checks.push(`Actual ${downstream} wire observed at Keyhide entry and ${upstream} wire at scripted supplier`)
    }
    report.status = 'passed'
  } catch (error) { report.status = 'failed'; report.failures.push(error.stack || String(error)) }
  finally {
    if (supplier) { report.upstreamRecords = supplier.records; report.upstreamFailures = supplier.failures; await supplier.close() }
    if (cliTap) { report.cliWire = cliTap.records; await cliTap.close() }
    if (downstreamTap) { report.keyhideEntryWire = downstreamTap.records; await downstreamTap.close() }
    report.files = await isolationFiles(isolation)
    await writeFile(join(isolation.root, 'results.json'), JSON.stringify(report, null, 2))
  }
  return report
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const artifacts = resolve(process.argv[2] || resolve(dirname(fileURLToPath(import.meta.url)), '..', 'test-results', 'ccswitch-cli-acceptance'))
  const report = await runClaudeAcceptance({ artifacts })
  console.log(JSON.stringify({ status: report.status, method: report.method, root: report.root, checks: report.checks, failures: report.failures }, null, 2))
  if (report.status !== 'passed') process.exitCode = 1
}
