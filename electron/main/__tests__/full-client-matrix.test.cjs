'use strict'

// Run without build/Electron/supplier/config access:
// node --test electron/main/__tests__/full-client-matrix.test.cjs
// Optional JSON evidence: KEYHIDE_FULL_MATRIX_REPORT=<new absolute output path>.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const reference = require('./full-client-fixture.cjs')
const { PROTOCOLS, TEXT, TOOL_TEXT, LOOKUP_CALLS, requestBody, requestBytes, responseBody, streamFrames, streamContent, contentOf,
  wireReply, scenarioNames, runScenario, createInjectionFixture } = reference

let fixture
const evidence = []
before(async () => { fixture = await createInjectionFixture() })
after(async () => {
  if (fixture) await fixture.close()
  if (process.env.KEYHIDE_FULL_MATRIX_REPORT) {
    const filename = path.resolve(process.env.KEYHIDE_FULL_MATRIX_REPORT)
    const report = { schemaVersion: 1, runner: 'in-memory-Fastify-inject', testedProductionSource: true,
      realSuppliers: false, realUserConfiguration: false, realClaudeCode: false, realCCSwitch: false,
      toolLoop: 'Deterministic allowlisted host Read/Write/fixed-Node-test in newly created temporary workspaces',
      matrixDirection: 'upstream -> downstream', combinations: PROTOCOLS.flatMap(upstream => PROTOCOLS.map(downstream => {
        const cases = evidence.filter(value => value.upstream === upstream && value.downstream === downstream)
        return { upstream, downstream, passed: cases.filter(value => value.status === 'passed').length, failed: cases.filter(value => value.status === 'failed').length, scenarios: cases }
      })), totals: { passed: evidence.filter(value => value.status === 'passed').length, failed: evidence.filter(value => value.status === 'failed').length } }
    await fs.mkdir(path.dirname(filename), { recursive: true })
    // Never overwrite an earlier report or release evidence.
    await fs.writeFile(filename, JSON.stringify(report, null, 2), { flag: 'wx' })
  }
})

// Validate all hand-authored references with their separate strict wire clients,
// then deliberately corrupt them. These tests never use production codecs.
for (const protocol of PROTOCOLS) {
  for (const calls of [[], [LOOKUP_CALLS[0]], LOOKUP_CALLS]) {
    test(`reference contract | ${protocol} | ${calls.length} tools`, () => {
      const text = calls.length ? TOOL_TEXT : TEXT
      for (const actual of [contentOf(protocol, responseBody(protocol, text, calls)), streamContent(protocol, Buffer.from(streamFrames(protocol, text, calls).join('')))]) {
        assert.equal(actual.text, text); assert.deepEqual(actual.calls, calls)
        assert.deepEqual([actual.usage.input, actual.usage.output, actual.usage.cached], [12, 5, 3])
      }
    })
  }
  test(`reference client refuses truncated executable tool | ${protocol}`, () => {
    assert.throws(() => streamContent(protocol, wireReply(protocol, { fault: 'truncated-tool', transport: 'sse' }).body))
  })
  test(`reference client detects changed result IDs | ${protocol}`, () => {
    const round = { text: TOOL_TEXT, calls: [LOOKUP_CALLS[0]], results: [{ id: 'wrong-result-id', name: 'Lookup', text: '{}' }] }
    const body = requestBody(protocol, false, [round])
    assert.throws(() => reference.assertRequest({ method: 'POST', path: `/${protocol}${reference.endpoint(protocol)}`, headers: reference.clientHeaders(protocol, reference.UPSTREAM_KEY), body: requestBytes(body) },
      { upstream: protocol, client: protocol, stream: false, body, history: [{ ...round, results: [{ ...round.results[0], id: LOOKUP_CALLS[0].id }] }] }), /ID|detached|history|association/)
  })
}
test('reference Responses client rejects terminal/output.done identity mismatch', () => {
  assert.throws(() => streamContent('openai-responses', wireReply('openai-responses', { fault: 'responses-terminal-mismatch', transport: 'sse' }).body), /terminal|differs|inconsistent/)
})
test('reference Chat client rejects conflicting IDs after legal nullable continuation', () => {
  assert.throws(() => streamContent('openai-chat', wireReply('openai-chat', { fault: 'chat-conflicting-id', transport: 'sse' }).body), /changed ID/)
})

// Every matrix/scenario is a separately named test; failures do not abort the
// remaining combinations. Native and cross-converted cases have distinct contracts.
for (const upstream of PROTOCOLS) for (const client of PROTOCOLS) {
  for (const name of scenarioNames(upstream, client)) {
    test(`full client matrix | upstream ${upstream} -> downstream ${client} | ${name}`, { timeout: 20000 }, async () => {
      try { evidence.push(await runScenario({ send: input => fixture.send(input), upstream, client, name })) }
      catch (error) { evidence.push(error.matrixEvidence || { upstream, downstream: client, name, status: 'failed', failure: { message: error.message, stack: error.stack } }); throw error }
    })
  }
}
