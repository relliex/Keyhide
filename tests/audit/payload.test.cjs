'use strict'
// Payload semantics audit: for all 16 downstream x upstream protocol pairs, in both JSON and SSE mode,
// check that request features survive into the upstream wire and that reply features survive back.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHarness, nativeJson, nativeSse, collectText, collectTools } = require('./harness.cjs')

const PROTOCOLS = ['anthropic', 'openai-chat', 'openai-responses', 'gemini']
const MODEL = 'real-model'
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='

const SYS = 'SYS_MARK_系统'
const USER1 = 'USER1_MARK_中文😀'
const ASSISTANT = 'ASSISTANT_MARK_مرحبا'
const USER2 = 'USER2_MARK_русский'
const TOOL_RESULT = 'TOOL_RESULT_MARK_結果'
const TOOL_DESC = 'TOOL_DESC_MARK_描述'
const TEXT = 'REPLY_TEXT_MARK_回答'
const THINK = 'THINK_MARK_思考'
const REFUSAL = 'REFUSAL_MARK_拒绝'
const LONG_TOOL = `long_tool_${'x'.repeat(70)}`

const SCHEMA = { type: 'object', properties: { q: { type: 'string', description: 'SCHEMA_MARK' } }, required: ['q'] }
const TOOL = { name: 'audit_tool', description: TOOL_DESC, schema: SCHEMA }

/** Build a downstream-native request from a feature bag. */
function build(down, f) {
  if (down === 'anthropic') {
    const messages = []
    if (f.toolHistory) {
      messages.push({ role: 'user', content: f.user1 })
      messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_hist', name: f.tool.name, input: { q: 'x' } }] })
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_hist', content: f.toolResult }] })
    } else {
      messages.push({ role: 'user', content: f.user1 })
      if (f.assistant) messages.push({ role: 'assistant', content: f.assistant })
      if (f.user2) messages.push({ role: 'user', content: f.user2 })
    }
    if (f.image) messages[0].content = [{ type: 'text', text: f.user1 }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]
    const body = { model: MODEL, max_tokens: 256, messages, ...(f.stream ? { stream: true } : {}) }
    if (f.sys) body.system = [{ type: 'text', text: f.sys }]
    if (f.tools) body.tools = [{ name: f.tool.name, description: f.tool.description, input_schema: f.tool.schema }]
    if (f.toolChoice) body.tool_choice = f.toolChoice === 'tool' ? { type: 'tool', name: f.tool.name } : { type: f.toolChoice }
    if (f.reasoning) body.thinking = { type: 'enabled', budget_tokens: 128 }
    return body
  }
  if (down === 'openai-chat') {
    const messages = []
    if (f.sys) messages.push({ role: 'system', content: f.sys })
    if (f.toolHistory) {
      messages.push({ role: 'user', content: f.user1 })
      messages.push({ role: 'assistant', content: null, tool_calls: [{ id: 'call_hist', type: 'function', function: { name: f.tool.name, arguments: JSON.stringify({ q: 'x' }) } }] })
      messages.push({ role: 'tool', tool_call_id: 'call_hist', content: f.toolResult })
    } else {
      messages.push({ role: 'user', content: f.user1 })
      if (f.assistant) messages.push({ role: 'assistant', content: f.assistant })
      if (f.user2) messages.push({ role: 'user', content: f.user2 })
    }
    if (f.image) {
      const index = f.sys ? 1 : 0
      messages[index].content = [{ type: 'text', text: f.user1 }, { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } }]
    }
    const body = { model: MODEL, messages, ...(f.stream ? { stream: true } : {}) }
    if (f.tools) body.tools = [{ type: 'function', function: { name: f.tool.name, description: f.tool.description, parameters: f.tool.schema } }]
    if (f.toolChoice) body.tool_choice = f.toolChoice === 'tool' ? { type: 'function', function: { name: f.tool.name } } : f.toolChoice
    if (f.reasoning) body.reasoning_effort = 'high'
    return body
  }
  if (down === 'openai-responses') {
    const input = []
    if (f.toolHistory) {
      input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: f.user1 }] })
      input.push({ type: 'function_call', call_id: 'call_hist', name: f.tool.name, arguments: JSON.stringify({ q: 'x' }) })
      input.push({ type: 'function_call_output', call_id: 'call_hist', output: f.toolResult })
    } else {
      input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: f.user1 }] })
      if (f.assistant) input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: f.assistant }] })
      if (f.user2) input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: f.user2 }] })
    }
    if (f.image) input[0].content.push({ type: 'input_image', image_url: `data:image/png;base64,${PNG}` })
    const body = { model: MODEL, input, ...(f.stream ? { stream: true } : {}) }
    if (f.sys) body.instructions = f.sys
    if (f.tools) body.tools = [{ type: 'function', name: f.tool.name, description: f.tool.description, parameters: f.tool.schema }]
    if (f.toolChoice) body.tool_choice = f.toolChoice === 'tool' ? { type: 'function', name: f.tool.name } : f.toolChoice
    if (f.reasoning) body.reasoning = { effort: 'high' }
    return body
  }
  const contents = []
  if (f.toolHistory) {
    contents.push({ role: 'user', parts: [{ text: f.user1 }] })
    contents.push({ role: 'model', parts: [{ functionCall: { name: f.tool.name, args: { q: 'x' } } }] })
    contents.push({ role: 'user', parts: [{ functionResponse: { name: f.tool.name, response: { result: f.toolResult } } }] })
  } else {
    contents.push({ role: 'user', parts: [{ text: f.user1 }] })
    if (f.assistant) contents.push({ role: 'model', parts: [{ text: f.assistant }] })
    if (f.user2) contents.push({ role: 'user', parts: [{ text: f.user2 }] })
  }
  if (f.image) contents[0].parts.push({ inlineData: { mimeType: 'image/png', data: PNG } })
  const body = { contents }
  if (f.sys) body.systemInstruction = { parts: [{ text: f.sys }] }
  if (f.tools) body.tools = [{ functionDeclarations: [{ name: f.tool.name, description: f.tool.description, parameters: f.tool.schema }] }]
  if (f.toolChoice) body.toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [f.tool.name] } }
  if (f.reasoning) body.generationConfig = { thinkingConfig: { thinkingBudget: 1024, includeThoughts: true } }
  return body
}

function entryPath(down, pid, stream) {
  if (down === 'anthropic') return `/${pid}/claude/v1/messages`
  if (down === 'openai-chat') return `/${pid}/chat/v1/chat/completions`
  if (down === 'openai-responses') return `/${pid}/responses/v1/responses`
  return `/${pid}/gemini/v1beta/models/${MODEL}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`
}

function deep(value) { return JSON.stringify(value ?? null) }

/** Run one feature bag through all 16 pairs and both response modes. */
async function matrix(t, { features, reply = {}, check }) {
  const h = await createHarness()
  t.after(() => h.stop())
  const platforms = {}
  for (const protocol of PROTOCOLS) {
    const upstream = await h.addUpstream(`up-${protocol}`, { protocol, reply })
    platforms[protocol] = h.addPlatform({ name: `p-${protocol}`, upstream, protocol, models: [MODEL] })
  }
  h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: platforms['openai-chat'].id })
  await h.start()
  const failures = []
  for (const down of PROTOCOLS) {
    for (const up of PROTOCOLS) {
      for (const stream of [false, true]) {
        const label = `${down}->${up}/${stream ? 'sse' : 'json'}`
        const before = h.wire.length
        const body = build(down, { ...features, stream })
        let result
        try {
          result = await h.request('POST', entryPath(down, platforms[up].id, stream), { body })
        } catch (error) {
          failures.push(`${label}: client error ${error}`)
          continue
        }
        const wire = h.wire[before]
        try {
          assert.equal(result.status, 200, `${label}: status (${result.text.slice(0, 200)})`)
          assert.ok(wire, `${label}: upstream must be called`)
          check({ label, down, up, stream, result, wire, body })
        } catch (error) {
          failures.push(`${label}: ${error.message.split('\n')[0]}`)
        }
      }
    }
  }
  assert.deepEqual(failures, [], `failing pairs:\n${failures.join('\n')}`)
  return h
}

test('system prompts survive every conversion', async (t) => {
  await matrix(t, {
    features: { sys: SYS, user1: USER1 },
    check: ({ label, wire }) => assert.ok(wire.text.includes(SYS), `${label}: system prompt must reach the upstream`)
  })
})

test('multi-turn history and unicode survive every conversion', async (t) => {
  await matrix(t, {
    features: { user1: USER1, assistant: ASSISTANT, user2: USER2 },
    check: ({ label, wire }) => {
      for (const marker of [USER1, ASSISTANT, USER2]) assert.ok(wire.text.includes(marker), `${label}: ${marker} must reach the upstream`)
    }
  })
})

test('tool definitions, schemas and a forced tool choice survive every conversion', async (t) => {
  await matrix(t, {
    features: { user1: USER1, tools: true, toolChoice: 'tool', tool: TOOL },
    check: ({ label, up, wire }) => {
      assert.ok(wire.text.includes(TOOL.name), `${label}: tool name must reach the upstream`)
      assert.ok(wire.text.includes(TOOL_DESC), `${label}: tool description must reach the upstream`)
      assert.ok(wire.text.includes('SCHEMA_MARK'), `${label}: tool schema must reach the upstream`)
      const parsed = JSON.parse(wire.text)
      if (up === 'anthropic') assert.equal(parsed.tool_choice?.type, 'tool', `${label}: anthropic tool_choice`)
      else if (up === 'openai-chat') assert.equal(parsed.tool_choice?.function?.name, TOOL.name, `${label}: chat tool_choice`)
      else if (up === 'openai-responses') assert.equal(parsed.tool_choice?.name, TOOL.name, `${label}: responses tool_choice`)
      else assert.equal(parsed.toolConfig?.functionCallingConfig?.mode, 'ANY', `${label}: gemini toolConfig`)
    }
  })
})

test('assistant tool calls and tool results in history survive every conversion', async (t) => {
  await matrix(t, {
    features: { user1: USER1, toolHistory: true, tool: TOOL, toolResult: TOOL_RESULT },
    check: ({ label, wire }) => {
      assert.ok(wire.text.includes(TOOL_RESULT), `${label}: tool result must reach the upstream`)
      assert.ok(wire.text.includes(TOOL.name), `${label}: historical tool name must reach the upstream`)
      assert.ok(wire.text.includes(USER1), `${label}: user turn must survive`)
    }
  })
})

test('image attachments survive every conversion', async (t) => {
  await matrix(t, {
    features: { user1: USER1, image: true },
    check: ({ label, wire }) => assert.ok(wire.text.includes(PNG), `${label}: base64 image payload must reach the upstream`)
  })
})

test('reasoning configuration is translated into every upstream dialect', async (t) => {
  // Observed contract: a token budget maps to an effort level, an effort level maps to adaptive thinking or a
  // thinking level. The invariant is that reasoning stays switched on and never silently disappears.
  await matrix(t, {
    features: { user1: USER1, reasoning: true },
    check: ({ label, up, wire }) => {
      const parsed = JSON.parse(wire.text)
      if (up === 'anthropic') {
        const thinking = parsed.thinking
        assert.ok(thinking && (thinking.type === 'enabled' || thinking.type === 'adaptive'), `${label}: anthropic thinking must stay on (${JSON.stringify(thinking)})`)
        if (thinking.type === 'enabled') assert.ok(thinking.budget_tokens > 0, `${label}: anthropic budget`)
      } else if (up === 'openai-chat') {
        assert.ok(['low', 'medium', 'high'].includes(parsed.reasoning_effort), `${label}: chat reasoning_effort (${parsed.reasoning_effort})`)
      } else if (up === 'openai-responses') {
        assert.ok(['low', 'medium', 'high'].includes(parsed.reasoning?.effort), `${label}: responses reasoning effort (${JSON.stringify(parsed.reasoning)})`)
      } else {
        const config = parsed.generationConfig?.thinkingConfig
        assert.ok(config && (config.thinkingBudget > 0 || config.thinkingLevel), `${label}: gemini thinking config (${JSON.stringify(config)})`)
      }
    }
  })
})

test('reply text, parallel tool calls and tool arguments survive every conversion', async (t) => {
  const tools = [
    { id: 'call_alpha', name: 'tool_alpha', args: { a: 1, nested: { b: 'B_MARK' }, list: [1, 2, 3] } },
    { id: 'call_beta', name: 'tool_beta', args: { c: '中文', d: null, e: true } }
  ]
  await matrix(t, {
    features: { user1: USER1 },
    reply: { text: TEXT, tools },
    check: ({ label, down, result }) => {
      assert.equal(collectText(down, result), TEXT, `${label}: reply text`)
      const got = collectTools(down, result)
      assert.equal(got.length, 2, `${label}: both tool calls must survive`)
      assert.deepEqual(got.map((item) => item.name), ['tool_alpha', 'tool_beta'], `${label}: tool names`)
      assert.deepEqual(got[0].args, tools[0].args, `${label}: first tool arguments`)
      assert.deepEqual(got[1].args, tools[1].args, `${label}: second tool arguments`)
    }
  })
})

test('FINDING: assistant reasoning content is dropped by every cross-protocol conversion', async (t) => {
  const h = await createHarness()
  t.after(() => h.stop())
  const platforms = {}
  for (const protocol of PROTOCOLS) {
    const upstream = await h.addUpstream(`up-${protocol}`, { protocol, reply: { text: TEXT, reasoningText: THINK } })
    platforms[protocol] = h.addPlatform({ name: `p-${protocol}`, upstream, protocol, models: [MODEL] })
  }
  h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: platforms['openai-chat'].id })
  await h.start()
  const native = [], converted = []
  for (const down of PROTOCOLS) {
    for (const up of PROTOCOLS) {
      for (const stream of [false, true]) {
        const label = `${down}->${up}/${stream ? 'sse' : 'json'}`
        const result = await h.request('POST', entryPath(down, platforms[up].id, stream), { body: build(down, { user1: USER1, stream }) })
        assert.equal(result.status, 200, `${label}: status`)
        assert.equal(collectText(down, result), TEXT, `${label}: visible text must survive`)
        const present = result.text.includes(THINK)
        if (down === up) {
          assert.ok(present, `${label}: a native passthrough must keep the reasoning bytes`)
          native.push(label)
        } else {
          assert.ok(!present, `${label}: converted output currently drops the reasoning text`)
          converted.push(label)
        }
      }
    }
  }
  t.diagnostic(`Reasoning text survives only in the ${native.length} native pairs and is dropped in all ${converted.length} converted pairs; reasoning token counts and thought signatures are still carried.`)
})

test('stop reasons map to the downstream protocol vocabulary', async (t) => {
  const expectations = {
    stop: { anthropic: 'end_turn', 'openai-chat': 'stop', 'openai-responses': 'completed', gemini: 'STOP' },
    tool_calls: { anthropic: 'tool_use', 'openai-chat': 'tool_calls', 'openai-responses': 'completed', gemini: 'STOP' },
    length: { anthropic: 'max_tokens', 'openai-chat': 'length', 'openai-responses': 'incomplete', gemini: 'MAX_TOKENS' },
    content_filter: { anthropic: 'refusal', 'openai-chat': 'content_filter', 'openai-responses': 'incomplete', gemini: 'SAFETY' }
  }
  for (const stopReason of Object.keys(expectations)) {
    await matrix(t, {
      features: { user1: USER1 },
      reply: { text: TEXT, stopReason, ...(stopReason === 'tool_calls' ? { tools: [{ name: 'tool_alpha', args: {} }] } : {}) },
      check: ({ label, down, result }) => {
        const expected = expectations[stopReason][down]
        if (result.sse) {
          const frames = result.sse.map((frame) => frame.body).filter(Boolean)
          if (down === 'anthropic') {
            const delta = frames.find((body) => body.type === 'message_delta')
            assert.equal(delta?.delta?.stop_reason, expected, `${label}: anthropic stop_reason`)
          } else if (down === 'openai-chat') {
            const finished = frames.filter((body) => body.choices?.[0]?.finish_reason).at(-1)
            assert.equal(finished?.choices?.[0]?.finish_reason, expected, `${label}: chat finish_reason`)
          } else if (down === 'openai-responses') {
            const terminal = frames.at(-1)
            assert.equal(terminal?.response?.status, expected, `${label}: responses status`)
            if (expected === 'incomplete') assert.ok(terminal?.response?.incomplete_details?.reason, `${label}: incomplete reason`)
          } else {
            const terminal = frames.filter((body) => body.candidates?.[0]?.finishReason).at(-1)
            assert.equal(terminal?.candidates?.[0]?.finishReason, expected, `${label}: gemini finishReason`)
          }
          return
        }
        const body = result.json
        if (down === 'anthropic') assert.equal(body.stop_reason, expected, `${label}: anthropic stop_reason`)
        else if (down === 'openai-chat') assert.equal(body.choices?.[0]?.finish_reason, expected, `${label}: chat finish_reason`)
        else if (down === 'openai-responses') assert.equal(body.status, expected, `${label}: responses status`)
        else assert.equal(body.candidates?.[0]?.finishReason, expected, `${label}: gemini finishReason`)
      }
    })
  }
})

test('usage and cache counters survive every conversion', async (t) => {
  await matrix(t, {
    features: { user1: USER1 },
    reply: { text: TEXT, usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10 } },
    check: ({ label, down, result }) => {
      const usage = result.sse
        ? (() => {
            const frames = result.sse.map((frame) => frame.body).filter(Boolean)
            if (down === 'anthropic') {
              const start = frames.find((body) => body.type === 'message_start')?.message?.usage || {}
              const delta = frames.find((body) => body.type === 'message_delta')?.usage || {}
              return { ...start, ...delta }
            }
            if (down === 'openai-chat') return frames.findLast((body) => body.usage)?.usage
            if (down === 'openai-responses') return frames.at(-1)?.response?.usage
            return frames.at(-1)?.usageMetadata
          })()
        : (down === 'anthropic' ? result.json.usage
          : down === 'openai-chat' ? result.json.usage
            : down === 'openai-responses' ? result.json.usage
              : result.json.usageMetadata)
      assert.ok(usage, `${label}: usage must be present`)
      const input = usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokenCount
      const output = usage.output_tokens ?? usage.completion_tokens ?? usage.candidatesTokenCount
      assert.equal(output, 20, `${label}: output tokens`)
      assert.ok(input === 100 || input === 140 || input === 130, `${label}: input tokens (got ${input})`)
    }
  })
})

test('tool names longer than 64 characters round-trip through the upstream', async (t) => {
  const tool = { name: LONG_TOOL, description: TOOL_DESC, schema: SCHEMA }
  const shortened = []
  await matrix(t, {
    features: { user1: USER1, tools: true, tool },
    reply: { text: TEXT, tools: [{ id: 'call_long', name: LONG_TOOL, args: { q: 'x' } }] },
    check: ({ label, up, down, wire, result }) => {
      const parsed = JSON.parse(wire.text)
      const declared = up === 'anthropic' ? parsed.tools?.[0]?.name
        : up === 'openai-chat' ? parsed.tools?.[0]?.function?.name
          : up === 'openai-responses' ? parsed.tools?.[0]?.name
            : parsed.tools?.[0]?.functionDeclarations?.[0]?.name
      assert.ok(declared, `${label}: the tool must be declared upstream`)
      if (up === 'openai-chat' && down !== up) assert.ok(declared.length <= 64, `${label}: chat upstream name must fit 64 characters (got ${declared.length})`)
      const got = collectTools(down, result)
      assert.equal(got.length, 1, `${label}: tool call must survive`)
      assert.equal(got[0].name, LONG_TOOL, `${label}: the downstream must see the original tool name`)
      assert.deepEqual(got[0].args, { q: 'x' }, `${label}: tool arguments`)
      if (declared !== LONG_TOOL) shortened.push(`${label} (${declared.length} chars)`)
    }
  })
  t.diagnostic(`Long tool names are shortened for these upstreams and restored downstream: ${shortened.join(', ') || 'none'}`)
})

test('refusals are surfaced without breaking the response', async (t) => {
  await matrix(t, {
    features: { user1: USER1 },
    reply: { text: TEXT, refusal: REFUSAL, stopReason: 'content_filter' },
    check: ({ label, down, result }) => {
      assert.ok(result.text.includes(REFUSAL) || result.text.includes('refusal') || result.text.includes('SAFETY') || result.text.includes('content_filter'),
        `${label}: refusal must be visible in the downstream payload`)
      assert.equal(result.status, 200, `${label}: status`)
      assert.ok(!result.text.includes('sk-upstream-audit'), `${label}: no credential leak`)
      assert.ok(collectText(down, result) !== undefined)
    }
  })
})

test('empty and whitespace-only replies are handled without crashing', async (t) => {
  for (const text of ['', '   ']) {
    await matrix(t, {
      features: { user1: USER1 },
      reply: { text },
      check: ({ label, down, result }) => {
        assert.equal(result.status, 200, `${label}: status`)
        assert.equal(collectText(down, result), text, `${label}: text must be preserved`)
      }
    })
  }
})

test('FINDING: a malformed tool argument in an upstream reply cools the key down', async (t) => {
  const h = await createHarness()
  t.after(() => h.stop())
  const results = []
  for (const up of ['openai-chat', 'openai-responses']) {
    const upstream = await h.addUpstream(`up-${up}`, {
      protocol: up,
      responder: (record, res) => {
        const wantsStream = (() => { try { return JSON.parse(record.text || '{}').stream === true } catch { return false } })()
        const options = { text: TEXT, tools: [{ id: 'call_bad', name: 'tool_bad', args: '{"a": ' }] }
        res.writeHead(200, { 'content-type': wantsStream ? 'text/event-stream' : 'application/json' })
        res.end(wantsStream ? nativeSse(up, options) : JSON.stringify(nativeJson(up, options)))
      }
    })
    const platform = h.addPlatform({ name: `p-${up}`, upstream, protocol: up, models: [MODEL] })
    h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: platform.id })
    await h.start()
    // The first converted request reports the real problem.
    const first = await h.request('POST', entryPath('anthropic', platform.id, false), { body: build('anthropic', { user1: USER1 }) })
    assert.equal(first.status, 502, `${up}: a malformed tool argument must be reported as an upstream error`)
    assert.match(first.json?.error?.message || '', /工具参数不是有效 JSON/, `${up}: the message must name the problem`)
    results.push(`${up}: first=${first.status}`)
    // The key is now in cooldown even though the upstream answered 200 with a usable body.
    const before = h.wire.length
    const second = await h.request('POST', entryPath('anthropic', platform.id, false), { body: build('anthropic', { user1: USER1 }) })
    assert.equal(second.status, 503, `${up}: the next request is refused while the key cools down`)
    assert.equal(h.wire.length, before, `${up}: no upstream attempt during the cooldown`)
    const key = h.db.getData().platforms.find((item) => item.id === platform.id).keys[0]
    assert.equal(key.status, 'error', `${up}: the key is marked as failed`)
    assert.equal(key.errorStreak, 1, `${up}: the failure streak grows`)
    results.push(`${up}: second=${second.status} keyStatus=${key.status}`)
    // Native passthrough of the same malformed reply is untouched.
    const native = await h.request('POST', entryPath(up, platform.id, false), { body: build(up, { user1: USER1 }) })
    results.push(`${up}: native=${native.status}`)
    await h.proxy.stopProxy()
  }
  t.diagnostic(`A content-level conversion failure is treated as a provider fault: ${results.join(', ')}. A model that emits invalid tool JSON therefore takes a healthy key out of rotation (1 s, doubling to 60 s).`)
})

test('FINDING: a cumulative final Gemini snapshot duplicates the whole answer', async (t) => {
  const h = await createHarness()
  t.after(() => h.stop())
  const upstream = await h.addUpstream('snapshot', {
    protocol: 'gemini',
    responder: (record, res) => {
      const streaming = /:streamGenerateContent/.test(record.url)
      const full = nativeJson('gemini', { text: TEXT })
      if (!streaming) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(full)) }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ responseId: 'g', modelVersion: MODEL, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: TEXT }] } }] })}\n\n`)
      // Some Gemini-compatible relays repeat the accumulated text in the terminal frame.
      res.end(`data: ${JSON.stringify(full)}\n\n`)
    }
  })
  const platform = h.addPlatform({ upstream, protocol: 'gemini', models: [MODEL] })
  h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: platform.id })
  await h.start()
  const duplicated = []
  for (const down of PROTOCOLS) {
    for (const stream of [false, true]) {
      const label = `${down}/${stream ? 'sse' : 'json'}`
      const result = await h.request('POST', entryPath(down, platform.id, stream), { body: build(down, { user1: USER1, stream }) })
      assert.equal(result.status, 200, `${label}: status`)
      const text = collectText(down, result)
      // Cross-protocol requests always ask the upstream for a stream, so the repetition reaches non-streaming
      // clients too; only a native buffered Gemini reply carries the text once.
      const expected = down === 'gemini' && !stream ? TEXT : TEXT + TEXT
      assert.equal(text, expected, `${label}: current concatenation behaviour`)
      duplicated.push(label)
    }
  }
  t.diagnostic(`Every downstream protocol repeats the answer when the upstream's terminal Gemini frame carries the accumulated text (${duplicated.length} cases).`)
})

test('content after a Gemini finishReason never reaches a converted downstream', async (t) => {
  const h = await createHarness()
  t.after(() => h.stop())
  const upstream = await h.addUpstream('late', {
    protocol: 'gemini',
    responder: (record, res) => {
      const streaming = /:streamGenerateContent/.test(record.url)
      const full = nativeJson('gemini', { text: TEXT })
      if (!streaming) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(full)) }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ responseId: 'g', modelVersion: MODEL, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: TEXT }] }, finishReason: 'STOP' }], usageMetadata: full.usageMetadata })}\n\n`)
      res.end(`data: ${JSON.stringify({ responseId: 'g', modelVersion: MODEL, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'LATE_MARK' }] } }] })}\n\n`)
    }
  })
  const platform = h.addPlatform({ upstream, protocol: 'gemini', models: [MODEL] })
  h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: platform.id })
  await h.start()
  for (const down of PROTOCOLS) {
    const result = await h.request('POST', entryPath(down, platform.id, true), { body: build(down, { user1: USER1, stream: true }) })
    assert.equal(result.status, 200, `${down}: status`)
    if (down === 'gemini') {
      assert.ok(result.text.includes('LATE_MARK'), 'a native passthrough forwards the raw frames untouched')
      continue
    }
    assert.ok(!result.text.includes('LATE_MARK'), `${down}: post-terminal content must not be appended`)
    assert.equal(collectText(down, result), TEXT, `${down}: only the terminal text survives`)
  }
})
