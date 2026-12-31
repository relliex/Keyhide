'use strict'
// Real SDK conformance: drive the proxy with the official openai / @anthropic-ai/sdk / @google/genai clients
// so that real URL construction, auth headers and response parsing are exercised against every upstream protocol.
// The SDKs are optional; the suite skips itself when they are not installed.
//   KEYHIDE_AUDIT_SDK_DIR=/path/with/node_modules node --test tests/audit/sdk.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHarness } = require('./harness.cjs')

const SDK_DIR = process.env.KEYHIDE_AUDIT_SDK_DIR || '/tmp/keyhide-audit-sdk'
const PROTOCOLS = ['anthropic', 'openai-chat', 'openai-responses', 'gemini']
const MODEL = 'real-model'
const TEXT = 'SDK_OK_回答'
const TOOL = { id: 'call_sdk', name: 'sdk_tool', args: { q: 'SDK_ARG' } }

function loadSdk(name) {
  const target = path.join(SDK_DIR, 'node_modules', name)
  return fs.existsSync(target) ? require(target) : null
}

const openaiSdk = loadSdk('openai')
const anthropicSdk = loadSdk('@anthropic-ai/sdk')
const genaiSdk = loadSdk('@google/genai')
const available = Boolean(openaiSdk && anthropicSdk && genaiSdk)

async function withPlatform(t, upProtocol, reply) {
  const h = await createHarness()
  t.after(() => h.stop())
  const upstream = await h.addUpstream('up', { protocol: upProtocol, reply })
  const platform = h.addPlatform({ upstream, protocol: upProtocol, models: [MODEL] })
  h.db.saveSettings({ routeMode: 'by-path', defaultPlatformId: platform.id })
  await h.start()
  return { h, base: `http://127.0.0.1:${h.port}`, platform }
}

const reply = { text: TEXT, tools: [TOOL] }

test('real SDKs: openai chat completions against every upstream protocol', { skip: available ? false : 'SDKs not installed' }, async (t) => {
  for (const up of PROTOCOLS) {
    for (const suffix of ['/chat', '/chat/v1']) {
      const { h, base } = await withPlatform(t, up, reply)
      const client = new openaiSdk({ apiKey: h.key, baseURL: `${base}${suffix}` })
      const before = h.wire.length
      const result = await client.chat.completions.create({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] })
      assert.equal(result.choices[0].message.content, TEXT, `${up} ${suffix}: text`)
      assert.equal(result.choices[0].message.tool_calls?.[0]?.function?.name, TOOL.name, `${up} ${suffix}: tool name`)
      assert.deepEqual(JSON.parse(result.choices[0].message.tool_calls[0].function.arguments), TOOL.args, `${up} ${suffix}: tool args`)
      assert.equal(result.usage?.completion_tokens, 5, `${up} ${suffix}: usage`)
      assert.equal(h.wire[before].url.split('?')[0].endsWith('/v1/chat/completions') || h.wire[before].url.includes(':streamGenerateContent') || h.wire[before].url.endsWith('/v1/messages') || h.wire[before].url.endsWith('/v1/responses'), true, `${up} ${suffix}: upstream path ${h.wire[before].url}`)

      const stream = await client.chat.completions.create({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: true })
      let text = ''
      let toolName = null
      for await (const chunk of stream) {
        text += chunk.choices?.[0]?.delta?.content || ''
        const call = chunk.choices?.[0]?.delta?.tool_calls?.[0]
        if (call?.function?.name) toolName = call.function.name
      }
      assert.equal(text, TEXT, `${up} ${suffix}: streamed text`)
      assert.equal(toolName, TOOL.name, `${up} ${suffix}: streamed tool name`)
      await h.proxy.stopProxy()
    }
  }
})

test('real SDKs: openai responses API against every upstream protocol', { skip: available ? false : 'SDKs not installed' }, async (t) => {
  for (const up of PROTOCOLS) {
    for (const suffix of ['/responses', '/responses/v1']) {
      const { h, base } = await withPlatform(t, up, reply)
      const client = new openaiSdk({ apiKey: h.key, baseURL: `${base}${suffix}` })
      const result = await client.responses.create({ model: MODEL, input: 'hi' })
      assert.equal(result.output_text, TEXT, `${up} ${suffix}: output_text`)
      const call = result.output.find((item) => item.type === 'function_call')
      assert.equal(call?.name, TOOL.name, `${up} ${suffix}: tool name`)
      assert.deepEqual(JSON.parse(call.arguments), TOOL.args, `${up} ${suffix}: tool args`)
      assert.equal(result.status, 'completed', `${up} ${suffix}: status`)

      const stream = await client.responses.create({ model: MODEL, input: 'hi', stream: true })
      let text = ''
      let toolName = null
      for await (const event of stream) {
        if (event.type === 'response.output_text.delta') text += event.delta
        if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') toolName = event.item.name
      }
      assert.equal(text, TEXT, `${up} ${suffix}: streamed text`)
      assert.equal(toolName, TOOL.name, `${up} ${suffix}: streamed tool name`)
      await h.proxy.stopProxy()
    }
  }
})

test('real SDKs: anthropic messages against every upstream protocol', { skip: available ? false : 'SDKs not installed' }, async (t) => {
  for (const up of PROTOCOLS) {
    for (const suffix of ['/claude', '/claude/v1']) {
      const { h, base } = await withPlatform(t, up, reply)
      const client = new anthropicSdk({ apiKey: h.key, baseURL: `${base}${suffix}` })
      const result = await client.messages.create({ model: MODEL, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] })
      assert.equal(result.content.find((block) => block.type === 'text')?.text, TEXT, `${up} ${suffix}: text`)
      const tool = result.content.find((block) => block.type === 'tool_use')
      assert.equal(tool?.name, TOOL.name, `${up} ${suffix}: tool name`)
      assert.deepEqual(tool?.input, TOOL.args, `${up} ${suffix}: tool input`)
      assert.equal(result.stop_reason, 'tool_use', `${up} ${suffix}: stop reason`)

      const stream = await client.messages.create({ model: MODEL, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }], stream: true })
      let text = ''
      let toolName = null
      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') text += event.delta.text
        if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') toolName = event.content_block.name
      }
      assert.equal(text, TEXT, `${up} ${suffix}: streamed text`)
      assert.equal(toolName, TOOL.name, `${up} ${suffix}: streamed tool name`)
      await h.proxy.stopProxy()
    }
  }
})

test('real SDKs: google genai against every upstream protocol', { skip: available ? false : 'SDKs not installed' }, async (t) => {
  for (const up of PROTOCOLS) {
    const { h, base } = await withPlatform(t, up, reply)
    const client = new genaiSdk.GoogleGenAI({ apiKey: h.key, httpOptions: { baseUrl: `${base}/gemini`, apiVersion: 'v1beta' } })
    const result = await client.models.generateContent({ model: MODEL, contents: [{ role: 'user', parts: [{ text: 'hi' }] }] })
    assert.equal(result.text, TEXT, `${up}: text`)
    assert.equal(result.functionCalls?.[0]?.name, TOOL.name, `${up}: tool name`)
    assert.deepEqual(result.functionCalls?.[0]?.args, TOOL.args, `${up}: tool args`)

    const stream = await client.models.generateContentStream({ model: MODEL, contents: [{ role: 'user', parts: [{ text: 'hi' }] }] })
    let text = ''
    let toolName = null
    for await (const chunk of stream) {
      text += chunk.text || ''
      if (chunk.functionCalls?.[0]?.name) toolName = chunk.functionCalls[0].name
    }
    assert.equal(text, TEXT, `${up}: streamed text`)
    assert.equal(toolName, TOOL.name, `${up}: streamed tool name`)
    await h.proxy.stopProxy()
  }
})

test('real SDKs: a wrong key is rejected with a parsable error', { skip: available ? false : 'SDKs not installed' }, async (t) => {
  const { h, base } = await withPlatform(t, 'openai-chat', reply)
  const client = new openaiSdk({ apiKey: 'sk-wrong', baseURL: `${base}/chat`, maxRetries: 0 })
  await assert.rejects(() => client.chat.completions.create({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }), (error) => {
    assert.equal(error.status, 401, 'status')
    assert.match(String(error.message), /Invalid API key/)
    return true
  })
})
