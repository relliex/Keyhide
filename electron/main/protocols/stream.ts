import { StringDecoder } from 'string_decoder'
import type { ApiProtocol } from '../../shared/types'
import { upstreamErrorDetail, UpstreamResponseError, classifyUpstreamError, type ErrorMessageRedactor } from '../upstream/errors'
import { encodeErrorBody } from './responses'
import {
  ProtocolConversionError, aliasThoughtSignature, generatedToolCallId, asRecord, asArray, createToolCallIdNormalizer, deepEqualJson,
  normalizeStopReason, normalizeToolArguments, parseJsonObject, recordThoughtSignature, sanitizeResponseItemId,
  stopReasonToAnthropic, stopReasonToChat, stopReasonToGemini, stopReasonToResponsesStatus, emptyUsage,
  type IRError, type IRPart, type IRResponse, type IRStreamEvent, type IRUsage, type StopReason, type ToolNameMapper
} from './ir'

interface SSEFrame { event: string; data: string }
const MAX_LINE = 4 * 1024 * 1024
const MAX_EVENT = 8 * 1024 * 1024
const MAX_CONTENT = 16 * 1024 * 1024
const MAX_BLOCKS = 1024
const DEFAULT_KEEPALIVE_MS = 15_000

function fail(message: string): never { throw new ProtocolConversionError('stream', message) }
function bounded(text: string, delta: string): string {
  if (text.length + delta.length > MAX_CONTENT) fail('内容或工具参数超过 16 MiB 转换上限')
  return text + delta
}
function indexOf(value: unknown, field: string, fallback?: number): number {
  if ((value === undefined || value === null) && fallback !== undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value >= MAX_BLOCKS) fail(`${field} 必须是小于 ${MAX_BLOCKS} 的非负整数`)
  return value
}
function stringOf(value: unknown, field: string): string {
  if (typeof value !== 'string') fail(`${field} 必须是字符串`)
  return value
}
function errorOf(body: Record<string, unknown>, redactMessage?: ErrorMessageRedactor): never {
  throw new UpstreamResponseError(upstreamErrorDetail(body, '', true, { redactMessage })!)
}
function streamErrorDetail(event: Extract<IRStreamEvent, { type: 'error' }>): IRError {
  return { message: event.message, code: event.code, type: event.errorType, status: event.status }
}
function streamErrorEvent(error: IRError): Extract<IRStreamEvent, { type: 'error' }> {
  return { type: 'error', message: error.message, code: error.code, errorType: error.type, status: error.status }
}
function streamErrorBody(protocol: ApiProtocol, event: Extract<IRStreamEvent, { type: 'error' }>): Record<string, unknown> {
  const detail = streamErrorDetail(event)
  return encodeErrorBody(protocol, classifyUpstreamError(detail).status, detail)
}
function jsonFrame(frame: SSEFrame): Record<string, unknown> {
  let body: unknown
  try { body = JSON.parse(frame.data) } catch { fail('SSE data 不是有效 JSON') }
  return asRecord(body, 'stream.frame')
}
function eventType(frame: SSEFrame, body: Record<string, unknown>): string {
  const bodyType = typeof body.type === 'string' ? body.type : ''
  const frameEvent = frame.event === 'message' && bodyType ? '' : frame.event
  if (frameEvent && bodyType && frameEvent !== bodyType) fail('SSE event 与 data.type 不匹配')
  const type = bodyType || frameEvent
  if (!type) fail('缺少流事件类型')
  return type
}
function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
}
function isCompleteJsonObject(text: string): boolean {
  if (!text.trim()) return false
  try {
    const parsed = JSON.parse(text)
    return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch { return false }
}

/** SSE transport parser: fragmented UTF-8, CR/LF/CRLF, comments, multiline data and clean EOF flush. */
export async function* readSSE(source: AsyncIterable<Buffer | string>): AsyncGenerator<SSEFrame> {
  const decoder = new StringDecoder('utf8')
  let line = '', event = '', data: string[] = [], size = 0, afterCR = false
  const handleLine = (text: string): SSEFrame | null => {
    if (!text) {
      const result = data.length ? { event, data: data.join('\n') } : null
      event = ''; data = []; size = 0
      return result
    }
    if (text.startsWith(':')) return null
    const colon = text.indexOf(':')
    const key = colon < 0 ? text : text.slice(0, colon)
    const value = colon < 0 ? '' : text.slice(colon + 1).replace(/^ /, '')
    if (key === 'event') event = value
    if (key === 'data') {
      size += value.length + 1
      if (size > MAX_EVENT) fail('SSE 单帧超过 8 MiB 上限')
      data.push(value)
    }
    return null
  }
  const consume = function* (text: string): Generator<SSEFrame> {
    let from = 0
    for (let i = 0; i < text.length; i++) {
      const char = text[i]
      if (afterCR) {
        afterCR = false
        if (char === '\n') { from = i + 1; continue }
      }
      if (char !== '\n' && char !== '\r') continue
      line += text.slice(from, i)
      if (line.length > MAX_LINE) fail('SSE 单行超过 4 MiB 上限')
      const output = handleLine(line)
      line = ''; from = i + 1; afterCR = char === '\r'
      if (output) yield output
    }
    line += text.slice(from)
    if (line.length > MAX_LINE) fail('SSE 单行超过 4 MiB 上限')
  }
  for await (const chunk of source) yield* consume(typeof chunk === 'string' ? chunk : decoder.write(chunk))
  yield* consume(decoder.end())
  // Ignore trailing unterminated SSE comments (e.g. ': keepalive') and tolerate a bare final [DONE] without trailing blank line;
  // any truncated JSON or unterminated event frame still fails so partial upstream responses cannot pass as complete.
  if (line.startsWith(':')) line = ''
  if (line && /^data:\s*\[DONE\]\s*$/.test(line) && !event && !data.length) {
    yield { event: '', data: '[DONE]' }
    return
  }
  if (!line && !event && data.length === 1 && data[0].trim() === '[DONE]') {
    yield { event: '', data: '[DONE]' }
    return
  }
  if (line || data.length || event) fail('SSE 在帧结束前断开')
}

function usageFromAnthropic(value: unknown, target: IRUsage): void {
  if (value === undefined || value === null) return
  const usage = asRecord(value, 'stream.usage')
  const input = number(usage.input_tokens), output = number(usage.output_tokens)
  // message_delta often carries 0s for input/cache fields; never clobber positive message_start values.
  if (input !== undefined && (input > 0 || target.input === 0)) target.input = input
  if (output !== undefined) target.output = output
  const read = number(usage.cache_read_input_tokens), write = number(usage.cache_creation_input_tokens)
  if (read !== undefined && (read > 0 || !target.cacheRead)) target.cacheRead = read
  if (write !== undefined && (write > 0 || !target.cacheWrite)) target.cacheWrite = write
}
function usageFromOpenAI(value: unknown, target: IRUsage, chat = false): void {
  if (value === undefined || value === null) return
  const usage = asRecord(value, 'stream.usage')
  const prompt = number(usage[chat ? 'prompt_tokens' : 'input_tokens'])
  const details = usage[chat ? 'prompt_tokens_details' : 'input_tokens_details']
  const cached = details ? number(asRecord(details, 'stream.usage.details').cached_tokens) : undefined
  if (prompt !== undefined) target.input = Math.max(0, prompt - (cached || 0))
  if (cached !== undefined) target.cacheRead = cached
  target.output = number(usage[chat ? 'completion_tokens' : 'output_tokens']) ?? target.output
  const outputDetails = usage[chat ? 'completion_tokens_details' : 'output_tokens_details']
  if (outputDetails) target.reasoning = number(asRecord(outputDetails, 'stream.usage.details').reasoning_tokens) ?? target.reasoning
}

export async function* decodeStream(protocol: ApiProtocol, source: AsyncIterable<Buffer | string>, redactMessage?: ErrorMessageRedactor, toolNames?: ToolNameMapper): AsyncGenerator<IRStreamEvent> {
  const decoder = protocol === 'anthropic' ? decodeAnthropicStream(source, redactMessage) : protocol === 'openai-chat' ? decodeChatStream(source, redactMessage) : protocol === 'openai-responses' ? decodeResponsesStream(source, redactMessage) : decodeGeminiStream(source, redactMessage)
  let contentSize = 0, blockCount = 0
  const toolIds = new Set<string>()
  for await (const rawEvent of decoder) {
    let event = rawEvent
    if (rawEvent.type === 'tool_start' && toolNames?.active) {
      const restored = toolNames.fromWireDetail(rawEvent.name)
      if (restored.name !== rawEvent.name) aliasThoughtSignature(rawEvent.id, rawEvent.id, restored.name)
      event = { ...rawEvent, name: restored.name, ...(restored.namespace ? { namespace: restored.namespace } : {}) }
    }
    if (event.type === 'text_delta' || event.type === 'tool_args_delta') {
      contentSize += event.type === 'text_delta' ? event.text.length : event.delta.length
      if (contentSize > MAX_CONTENT) fail('累计响应超过 16 MiB 上限')
    }
    if (event.type === 'text_start' || event.type === 'tool_start') {
      if (++blockCount > MAX_BLOCKS) fail('响应内容块数量超限')
      if (event.type === 'tool_start') {
        if (!event.id || !event.name || toolIds.has(event.id)) fail('工具调用缺少 id/name 或重复 id')
        toolIds.add(event.id)
      }
    }
    if (event.type === 'finish' && event.stopReason === 'error') fail('上游生成失败')
    yield event
  }
}

async function* decodeAnthropicStream(source: AsyncIterable<Buffer | string>, redactMessage?: ErrorMessageRedactor): AsyncGenerator<IRStreamEvent> {
  let started = false, terminal = false, stop: StopReason | undefined, bufferedSize = 0
  const usage = emptyUsage()
  const blocks = new Map<number, { kind: 'text' | 'tool' | 'other'; args: string; closed: boolean; initial: string }>()
  const account = (delta: string): void => {
    bufferedSize += delta.length
    if (bufferedSize > MAX_CONTENT) fail('累计响应超过 16 MiB 上限')
  }
  for await (const frame of readSSE(source)) {
    if (!frame.data.trim()) continue
    const body = jsonFrame(frame)
    if (frame.event === 'error' || body.type === 'error' || body.error) errorOf(body, redactMessage)
    const type = eventType(frame, body)
    if (type === 'ping' || type === 'keepalive') continue
    if (terminal) fail('Anthropic 终态后仍有事件')
    if (type === 'message_start') {
      if (started) fail('重复 message_start')
      const message = asRecord(body.message, 'stream.message')
      started = true; usageFromAnthropic(message.usage, usage)
      yield { type: 'start', id: typeof message.id === 'string' ? message.id : '', model: typeof message.model === 'string' ? message.model : '', usage: { ...usage } }
      continue
    }
    if (!started) fail('Anthropic 事件缺少 message_start')
    if (type === 'content_block_start') {
      if (stop) fail('message_delta 后不能添加内容')
      const index = indexOf(body.index, 'index'), block = asRecord(body.content_block, 'stream.content_block')
      if (blocks.has(index)) fail('重复 content_block_start 索引')
      const state = { kind: 'other' as 'text' | 'tool' | 'other', args: '', closed: false, initial: '' }
      blocks.set(index, state)
      if (block.type === 'text') {
        state.kind = 'text'
        yield { type: 'text_start', index }
        const text = block.text == null ? '' : stringOf(block.text, 'content_block.text')
        if (text) { account(text); yield { type: 'text_delta', index, text } }
      } else if (block.type === 'tool_use') {
        state.kind = 'tool'
        const id = stringOf(block.id, 'tool_use.id'), name = stringOf(block.name, 'tool_use.name')
        if (!id || !name) fail('tool_use 缺少 id/name')
        const input = asRecord(block.input ?? {}, 'tool_use.input')
        state.initial = Object.keys(input).length ? JSON.stringify(input) : ''
        if (state.initial) account(state.initial)
        yield { type: 'tool_start', index, id, name }
      } else if (block.type !== 'thinking' && block.type !== 'redacted_thinking' && block.type !== 'compaction') {
        fail(`不支持的输出块 ${String(block.type)}`)
      }
    } else if (type === 'content_block_delta') {
      const index = indexOf(body.index, 'index'), state = blocks.get(index)
      if (!state || state.closed || stop) fail('content_block_delta 未绑定开放内容块')
      const delta = asRecord(body.delta, 'stream.delta')
      if (state.kind === 'text' && delta.type === 'text_delta') {
        const text = stringOf(delta.text, 'delta.text')
        account(text)
        yield { type: 'text_delta', index, text }
      } else if (state.kind === 'text' && delta.type === 'citations_delta') continue
      else if (state.kind === 'tool' && delta.type === 'input_json_delta') {
        const text = stringOf(delta.partial_json, 'delta.partial_json')
        if (!text || (!state.args && !text.trim())) continue
        if (state.initial) fail('工具初始参数与增量参数冲突')
        account(text)
        state.args = bounded(state.args, text)
        yield { type: 'tool_args_delta', index, delta: text }
      } else if (state.kind !== 'other' || typeof delta.type !== 'string' || delta.type === 'text_delta' || delta.type === 'input_json_delta' || !delta.type.endsWith('_delta')) {
        fail('内容块与 delta 类型不匹配')
      }
    } else if (type === 'content_block_stop') {
      const index = indexOf(body.index, 'index'), state = blocks.get(index)
      if (!state || state.closed) fail('content_block_stop 未绑定开放内容块')
      state.closed = true
      if (state.kind === 'tool') {
        const rawArgs = state.initial || state.args
        const args = normalizeToolArguments(rawArgs, 'tool_call.arguments')
        if (state.initial.trim() || state.args.trim()) {
          if (state.initial) yield { type: 'tool_args_delta', index, delta: args }
          yield { type: 'tool_end', index }
        }
      } else if (state.kind === 'text') yield { type: 'text_end', index }
    } else if (type === 'message_delta') {
      if ([...blocks.values()].some((state) => !state.closed)) fail('message_delta 前仍有开放内容块')
      const delta = asRecord(body.delta, 'stream.delta')
      if (delta.stop_reason !== undefined && delta.stop_reason !== null) {
        if (stop) fail('重复 stop_reason')
        stop = normalizeStopReason(stringOf(delta.stop_reason, 'delta.stop_reason'))
      }
      usageFromAnthropic(body.usage, usage)
    } else if (type === 'message_stop') {
      if (!stop || [...blocks.values()].some((state) => !state.closed)) fail('message_stop 缺少 stop_reason 或未关闭内容块')
      terminal = true
      break
    } else fail(`未知 Anthropic 事件 ${type}`)
  }
  if (!terminal || !stop) fail('Anthropic 流缺少 message_stop 终态')
  const hasToolBlocks = [...blocks.values()].some((state) => state.kind === 'tool')
  for (const [index, state] of blocks) if (state.kind === 'tool' && !state.initial.trim() && !state.args.trim()) {
    if (stop === 'length' || stop === 'content_filter' || stop === 'error') fail('空工具参数在截断终态中不能变成可运行输入')
    yield { type: 'tool_args_delta', index, delta: '{}' }
    yield { type: 'tool_end', index }
  }
  if (stop === 'stop' && hasToolBlocks) stop = 'tool_calls'
  yield { type: 'finish', stopReason: stop, usage }
}

function hasChatDeltaPayload(delta: Record<string, unknown>): boolean {
  if (delta.function_call != null || delta.audio != null) return true
  if (typeof delta.content === 'string' && delta.content.length > 0) return true
  if (Array.isArray(delta.content) && delta.content.length > 0) return true
  if (typeof delta.refusal === 'string' && delta.refusal.length > 0) return true
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true
  return false
}

async function* decodeChatStream(source: AsyncIterable<Buffer | string>, redactMessage?: ErrorMessageRedactor): AsyncGenerator<IRStreamEvent> {
  let started = false, terminal = false, stop: StopReason | undefined, id = '', model = '', textIndex = 0, nextIndex = 0, textOpen = false
  const usage = emptyUsage()
  const tools = new Map<number, { index: number; id: string; name: string; args: string }>()
  const indexToSlot = new Map<number, number>()
  const idToSlot = new Map<string, number>()
  const slotHasExplicitIndex = new Set<number>()
  let nextSlot = 0, lastSlot = -1
  let contentSize = 0
  const account = (delta: string): void => {
    contentSize += delta.length
    if (contentSize > MAX_CONTENT) fail('累计响应超过 16 MiB 上限')
  }
  const start = function* (): Generator<IRStreamEvent> {
    if (!started) { started = true; yield { type: 'start', id, model, usage: { ...usage } } }
  }
  const closeText = function* (): Generator<IRStreamEvent> {
    if (textOpen) { textOpen = false; yield { type: 'text_end', index: textIndex } }
  }
  for await (const frame of readSSE(source)) {
    if (!frame.data.trim()) continue
    if (terminal) fail('Chat [DONE] 后仍有数据')
    if (frame.data.trim() === '[DONE]') { if (!stop) fail('Chat [DONE] 缺少 finish_reason'); terminal = true; break }
    const body = jsonFrame(frame)
    const failure = upstreamErrorDetail(body, frame.event, false, { redactMessage })
    if (failure) throw new UpstreamResponseError(failure)
    const choices = asArray(body.choices ?? [], 'stream.choices')
    if (typeof body.id === 'string' && body.id && !id) id = body.id
    if (typeof body.model === 'string' && body.model) model = body.model
    usageFromOpenAI(body.usage, usage, true)
    if (choices.length > 1) fail('Chat 流只支持单个候选结果')
    if (!choices.length) continue
    const choice = asRecord(choices[0], 'stream.choice')
    if (choice.index != null && choice.index !== 0) fail('Chat choice.index 必须是 0')
    const delta = asRecord(choice.delta ?? {}, 'stream.delta')
    const rawFinish = choice.finish_reason !== undefined && choice.finish_reason !== null ? stringOf(choice.finish_reason, 'finish_reason') : ''
    if (stop && (hasChatDeltaPayload(delta) || rawFinish)) fail('Chat finish_reason 后仍有内容或重复终态')
    yield* start()
    if (delta.function_call != null || delta.audio != null) fail('无法转换旧式 function_call 或音频流')
    let text = ''
    if (delta.content !== undefined && delta.content !== null) {
      if (typeof delta.content === 'string') text = delta.content
      else for (const raw of asArray(delta.content, 'stream.delta.content')) {
        const part = asRecord(raw, 'stream.content')
        if (part.type === 'thinking' || part.type === 'reasoning') continue
        if (part.type !== 'text') fail('Chat 流只支持文本内容')
        text += stringOf(part.text, 'content.text')
      }
    }
    if (typeof delta.refusal === 'string') text += delta.refusal
    if (text) {
      account(text)
      if (!textOpen) {
        if (nextIndex >= MAX_BLOCKS) fail('响应内容块数量超限')
        textOpen = true; textIndex = nextIndex++; yield { type: 'text_start', index: textIndex }
      }
      yield { type: 'text_delta', index: textIndex, text }
    }
    if (delta.tool_calls != null) {
      const toolCalls = asArray(delta.tool_calls, 'stream.tool_calls')
      if (toolCalls.length) {
        yield* closeText()
        for (const raw of toolCalls) {
          const call = asRecord(raw, 'stream.tool_call')
          const fn = asRecord(call.function ?? {}, 'stream.tool_call.function')
          if (call.type != null && call.type !== '' && call.type !== 'function') fail('只支持 function 工具')
          const callId = call.id != null ? stringOf(call.id, 'tool_call.id') : ''
          const fnName = fn.name != null ? stringOf(fn.name, 'tool_call.function.name') : ''
          let slot: number
          if (call.index != null) {
            const ordinal = indexOf(call.index, 'tool_call.index')
            const existingSlot = indexToSlot.get(ordinal)
            if (existingSlot !== undefined) {
              const existing = tools.get(existingSlot)!
              if (callId && existing.id && callId !== existing.id) {
                // Only split reused index:0 into a new call if the prior call already holds complete JSON arguments and a name.
                if (existing.name && isCompleteJsonObject(existing.args) && fnName) {
                  slot = nextSlot++
                  indexToSlot.set(ordinal, slot)
                } else {
                  fail('同一工具索引的 id 改变')
                }
              } else {
                slot = existingSlot
              }
            } else if (callId && idToSlot.has(callId) && !slotHasExplicitIndex.has(idToSlot.get(callId)!)) {
              slot = idToSlot.get(callId)!
              indexToSlot.set(ordinal, slot)
              slotHasExplicitIndex.add(slot)
            } else {
              slot = nextSlot++
              indexToSlot.set(ordinal, slot)
              slotHasExplicitIndex.add(slot)
            }
          } else {
            if (callId && idToSlot.has(callId)) slot = idToSlot.get(callId)!
            else if (callId) slot = nextSlot++
            else if (lastSlot >= 0) {
              const prev = tools.get(lastSlot)
              slot = prev && prev.name && isCompleteJsonObject(prev.args) && fnName ? nextSlot++ : lastSlot
            } else slot = nextSlot++
          }
          lastSlot = slot
          if (callId) idToSlot.set(callId, slot)
          let state = tools.get(slot)
          if (!state) {
            if (nextIndex >= MAX_BLOCKS) fail('响应内容块数量超限')
            state = { index: nextIndex++, id: '', name: '', args: '' }
            tools.set(slot, state)
          }
          const fnArgs = fn.arguments != null
            ? (typeof fn.arguments === 'string'
                ? fn.arguments
                : (!state.args && typeof fn.arguments === 'object' && !Array.isArray(fn.arguments)
                    ? JSON.stringify(fn.arguments)
                    : stringOf(fn.arguments, 'function.arguments')))
            : ''
          if (callId) {
            if (state.id && callId !== state.id) fail('同一工具索引的 id 改变')
            if (!state.id) account(callId)
            state.id = callId
          }
          if (fnName) {
            account(fnName)
            // Deduplicate repeated full tool names only when corroborated by existing/incoming args or repeated callId.
            const repeated = state.name.length <= 256 && state.name && fnName === state.name && (state.args.length > 0 || fnArgs.length > 0 || (callId && callId === state.id))
            if (!repeated) {
              state.name = bounded(state.name, fnName)
            }
          }
          if (fnArgs) {
            account(fnArgs); state.args = bounded(state.args, fnArgs)
          }
        }
      }
    }
    if (rawFinish) stop = normalizeStopReason(rawFinish)
  }
  // Accept clean EOF once a valid finish_reason arrived (many OpenAI-compat relays omit [DONE]).
  if (!stop) fail('Chat 流缺少 finish_reason 或 [DONE]')
  if (stop === 'error') fail('上游生成失败')
  if (tools.size && (stop === 'length' || stop === 'content_filter')) fail('Chat 截断终态不能证明工具调用已完成')
  const reserved = new Set<string>()
  for (const state of tools.values()) {
    if (!state.name) fail('工具调用缺少名称')
    if (state.id && reserved.has(state.id)) fail('重复工具调用 id')
    if (state.id) reserved.add(state.id)
    state.args = normalizeToolArguments(state.args, 'tool_call.arguments')
  }
  if (stop === 'stop' && tools.size) stop = 'tool_calls'
  yield* closeText()
  for (const state of tools.values()) {
    if (!state.id) { state.id = generatedToolCallId(reserved); reserved.add(state.id) }
    yield { type: 'tool_start', index: state.index, id: state.id, name: state.name }
    yield { type: 'tool_args_delta', index: state.index, delta: state.args }
    yield { type: 'tool_end', index: state.index }
  }
  yield { type: 'finish', stopReason: stop, usage }
}

interface ResponsePart { index: number; text: string; textDone: boolean; closed: boolean }
interface ResponseItem {
  kind: 'text' | 'tool' | 'other'; id: string; hasExplicitId: boolean; callId: string; name: string; namespace?: string; args: string; argsDone: boolean; closed: boolean; status?: string
  parts: Map<number, ResponsePart>
}
function jsonArgumentsMatch(accumulated: string, finalArgs: string): boolean {
  const normAcc = normalizeToolArguments(accumulated, 'tool_call.arguments')
  const normFinal = normalizeToolArguments(finalArgs, 'tool_call.arguments')
  if (normAcc === normFinal) return true
  return deepEqualJson(parseJsonObject(normAcc, 'tool_call.arguments'), parseJsonObject(normFinal, 'tool_call.arguments'))
}
async function* decodeResponsesStream(source: AsyncIterable<Buffer | string>, redactMessage?: ErrorMessageRedactor): AsyncGenerator<IRStreamEvent> {
  let started = false, terminal = false, id = '', model = '', stop: StopReason = 'stop'
  const usage = emptyUsage(), items = new Map<number, ResponseItem>()
  const partIndex = (output: number, content: number): number => output * MAX_BLOCKS + content
  const matchOrBindItemId = (item: ResponseItem, incomingId: unknown, mismatchMessage: string): void => {
    if (incomingId == null || incomingId === '') return
    const explicit = stringOf(incomingId, 'item.id')
    if (!item.hasExplicitId) {
      if ([...items.values()].some((other) => other !== item && other.hasExplicitId && other.id === explicit)) fail('重复或空 item.id')
      item.id = explicit
      item.hasExplicitId = true
    } else if (explicit !== item.id) {
      fail(mismatchMessage)
    }
  }
  const bind = (body: Record<string, unknown>): [number, ResponseItem] => {
    const index = indexOf(body.output_index, 'output_index'), item = items.get(index)
    if (!item || item.closed) fail('事件未绑定开放 output_index')
    matchOrBindItemId(item, body.item_id, 'item_id 与 output_index 不匹配')
    return [index, item]
  }
  const ensurePart = function* (body: Record<string, unknown>, allowLegacy = false): Generator<IRStreamEvent, ResponsePart> {
    const [index, item] = bind(body)
    if (item.kind !== 'text') fail('文本事件绑定了非 message 项')
    const contentIndex = indexOf(body.content_index, 'content_index', 0)
    let part = item.parts.get(contentIndex)
    if (!part && allowLegacy && !item.parts.has(contentIndex)) {
      part = { index: partIndex(index, contentIndex), text: '', textDone: false, closed: false }; item.parts.set(contentIndex, part)
      yield { type: 'text_start', index: part.index }
    }
    if (!part || part.closed) fail('文本事件未绑定开放 content_index')
    return part
  }
  for await (const frame of readSSE(source)) {
    if (!frame.data.trim()) continue
    const body = jsonFrame(frame)
    const failure = upstreamErrorDetail(body, frame.event, false, { redactMessage })
    if (failure) throw new UpstreamResponseError(failure)
    const type = eventType(frame, body)
    if (type === 'ping' || type === 'keepalive') continue
    if (terminal) fail('Responses 终态后仍有事件')
    if (type === 'response.created' || type === 'response.in_progress' || type === 'response.queued') {
      const response = asRecord(body.response, 'stream.response')
      if (response.status != null && !['created', 'in_progress', 'queued'].includes(String(response.status))) fail('非终态事件 status 错误')
      if (typeof response.id === 'string' && response.id) { if (id && id !== response.id) fail('Responses id 改变'); id = response.id }
      if (typeof response.model === 'string' && response.model) model = response.model
      usageFromOpenAI(response.usage, usage)
      if (type === 'response.created' && started) fail('重复 response.created')
      if (!started) { started = true; yield { type: 'start', id, model, usage: { ...usage } } }
      continue
    }
    if (!started) fail('Responses 流缺少 response.created/in_progress')
    if (type === 'response.output_item.added') {
      const index = indexOf(body.output_index, 'output_index'), raw = asRecord(body.item, 'stream.item')
      if (items.has(index)) fail('重复 output_item 索引')
      const rawItemId = raw.id == null ? '' : stringOf(raw.id, 'item.id')
      const fallbackCallId = typeof raw.call_id === 'string' ? raw.call_id : ''
      const itemId = rawItemId || fallbackCallId || `item_${index}`
      const hasExplicitId = !!rawItemId
      if (hasExplicitId && [...items.values()].some((item) => item.hasExplicitId && item.id === itemId)) fail('重复或空 item.id')
      if (raw.status != null && raw.status !== 'in_progress' && raw.status !== 'completed') fail('output_item.added status 错误')
      const kind = raw.type === 'function_call' ? 'tool' : raw.type === 'message' ? 'text' : raw.type === 'reasoning' ? 'other' : fail(`无法转换输出项 ${String(raw.type)}`)
      const item: ResponseItem = { kind, id: itemId, hasExplicitId, callId: '', name: '', args: '', argsDone: false, closed: false, parts: new Map() }
      items.set(index, item)
      if (kind === 'tool') {
        item.callId = stringOf(raw.call_id, 'function_call.call_id'); item.name = stringOf(raw.name, 'function_call.name')
        item.namespace = typeof raw.namespace === 'string' && raw.namespace ? raw.namespace : undefined
        if (!item.callId || !item.name) fail('function_call 缺少 call_id/name')
        item.args = raw.arguments == null ? '' : stringOf(raw.arguments, 'function_call.arguments')
        yield { type: 'tool_start', index: partIndex(index, 0), id: item.callId, name: item.name, ...(item.namespace ? { namespace: item.namespace } : {}) }
        if (item.args) yield { type: 'tool_args_delta', index: partIndex(index, 0), delta: item.args }
      } else if (kind === 'text') {
        for (const [contentIndex, rawPart] of asArray(raw.content ?? [], 'item.content').entries()) {
          if (contentIndex >= MAX_BLOCKS) fail('message 内容块超限')
          const part = asRecord(rawPart, 'item.content')
          if (part.type !== 'output_text' && part.type !== 'text' && part.type !== 'refusal') fail('不支持的 message 内容')
          const rawText = part.type === 'refusal' ? part.refusal : part.text
          const text = rawText == null ? '' : stringOf(rawText, 'item.content.text')
          const state = { index: partIndex(index, contentIndex), text, textDone: false, closed: false }
          item.parts.set(contentIndex, state)
          yield { type: 'text_start', index: state.index }
          if (text) yield { type: 'text_delta', index: state.index, text }
        }
      }
    } else if (type === 'response.content_part.added') {
      const [index, item] = bind(body), contentIndex = indexOf(body.content_index, 'content_index')
      // Reasoning items legitimately emit content_part.added (e.g. type: 'reasoning_text'); ignore cleanly.
      if (item.kind === 'other') continue
      if (item.kind !== 'text') fail('重复或错误 content_part.added')
      const raw = asRecord(body.part, 'stream.part')
      if (raw.type !== 'output_text' && raw.type !== 'text' && raw.type !== 'refusal') fail('无法转换的 content_part')
      const rawText = raw.type === 'refusal' ? raw.refusal : raw.text
      const text = rawText == null ? '' : stringOf(rawText, 'part.text')
      const existing = item.parts.get(contentIndex)
      if (existing) {
        if (!existing.closed && existing.text === '' && text === '') continue
        fail('重复或错误 content_part.added')
      }
      const part = { index: partIndex(index, contentIndex), text, textDone: false, closed: false }
      item.parts.set(contentIndex, part)
      yield { type: 'text_start', index: part.index }
      if (text) yield { type: 'text_delta', index: part.index, text }
    } else if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
      const part = yield* ensurePart(body, true)
      if (part.textDone) fail('output_text.done 后仍有 delta')
      const delta = stringOf(body.delta, 'delta')
      part.text = bounded(part.text, delta)
      yield { type: 'text_delta', index: part.index, text: delta }
    } else if (type === 'response.output_text.done' || type === 'response.refusal.done') {
      const part = yield* ensurePart(body, true)
      if (part.textDone) fail('重复 output_text.done')
      const rawText = type === 'response.refusal.done' ? body.refusal : body.text
      if (rawText != null) {
        const text = stringOf(rawText, 'done.text')
        if (part.text !== text) {
          if (!text.startsWith(part.text)) fail('done 文本与增量内容不一致')
          const suffix = text.slice(part.text.length); part.text = bounded(part.text, suffix)
          if (suffix) yield { type: 'text_delta', index: part.index, text: suffix }
        }
      }
      part.textDone = true
    } else if (type === 'response.content_part.done') {
      const [, boundItem] = bind(body)
      if (boundItem.kind === 'other') continue
      const part = yield* ensurePart(body, true)
      const raw = asRecord(body.part, 'stream.part')
      const rawText = raw.type === 'refusal' ? raw.refusal : raw.text
      if (rawText != null) {
        const text = stringOf(rawText, 'part.text')
        if (text !== part.text) {
          if (!text.startsWith(part.text)) fail('content_part.done 内容与增量不一致')
          const suffix = text.slice(part.text.length); part.text = bounded(part.text, suffix)
          if (suffix) yield { type: 'text_delta', index: part.index, text: suffix }
        }
      }
      part.closed = true
      yield { type: 'text_end', index: part.index }
    } else if (type === 'response.function_call_arguments.delta') {
      const [index, item] = bind(body)
      if (item.kind !== 'tool' || item.argsDone) fail('参数 delta 未绑定开放 function_call')
      const delta = stringOf(body.delta, 'delta'); item.args = bounded(item.args, delta)
      yield { type: 'tool_args_delta', index: partIndex(index, 0), delta }
    } else if (type === 'response.function_call_arguments.done') {
      const [index, item] = bind(body)
      if (item.kind !== 'tool' || item.argsDone) fail('重复或错误 function_call_arguments.done')
      const rawArgs = body.arguments == null ? '' : stringOf(body.arguments, 'arguments')
      const args = normalizeToolArguments(rawArgs, 'tool_call.arguments')
      if (args.startsWith(item.args)) {
        const suffix = args.slice(item.args.length); item.args = bounded(item.args, suffix)
        if (suffix) yield { type: 'tool_args_delta', index: partIndex(index, 0), delta: suffix }
      } else if (!jsonArgumentsMatch(item.args, args)) {
        fail('最终工具参数与增量不一致')
      }
      item.argsDone = true
    } else if (type === 'response.output_item.done') {
      const [index, item] = bind(body), raw = asRecord(body.item, 'stream.item')
      matchOrBindItemId(item, raw.id, 'output_item.done id 不匹配')
      if (raw.status != null && raw.status !== 'completed' && raw.status !== 'incomplete') fail('output_item.done status 错误')
      item.status = typeof raw.status === 'string' ? raw.status : undefined
      if (item.kind === 'tool') {
        if (raw.status === 'incomplete') fail('未完成的 function_call 不能转换为可执行工具调用')
        if (raw.type !== 'function_call' || raw.call_id !== item.callId || raw.name !== item.name) fail('function_call.done 绑定改变')
        const providedArgs = raw.arguments == null ? item.args : stringOf(raw.arguments, 'arguments')
        const args = normalizeToolArguments(providedArgs, 'tool_call.arguments')
        if (!item.args) {
          item.args = args
          yield { type: 'tool_args_delta', index: partIndex(index, 0), delta: args }
        } else if (args.startsWith(item.args)) {
          const suffix = args.slice(item.args.length); item.args = bounded(item.args, suffix)
          if (suffix) yield { type: 'tool_args_delta', index: partIndex(index, 0), delta: suffix }
        } else if (!jsonArgumentsMatch(item.args, args)) {
          fail('output_item.done 参数不一致')
        }
        if (raw.status === 'completed') yield { type: 'tool_end', index: partIndex(index, 0) }
      } else if (item.kind === 'text') {
        if (raw.type !== 'message') fail('message.done 类型改变')
        const content = asArray(raw.content ?? [], 'item.content')
        for (const [contentIndex, rawPart] of content.entries()) {
          const record = asRecord(rawPart, 'item.content')
          const rawText = record.type === 'refusal' ? record.refusal : record.text
          const text = rawText == null ? '' : stringOf(rawText, 'item.content.text')
          let part = item.parts.get(contentIndex)
          if (!part) {
            part = { index: partIndex(index, contentIndex), text: '', textDone: false, closed: false }; item.parts.set(contentIndex, part)
            yield { type: 'text_start', index: part.index }
          }
          if (!text.startsWith(part.text) || (part.closed && text !== part.text)) fail('output_item.done 文本不一致')
          const suffix = text.slice(part.text.length); part.text = bounded(part.text, suffix)
          if (suffix) yield { type: 'text_delta', index: part.index, text: suffix }
          if (!part.closed) { part.closed = true; yield { type: 'text_end', index: part.index } }
        }
        if (item.parts.size !== content.length) {
          if (content.length === 0 && [...item.parts.values()].every((part) => part.text === '')) {
            for (const part of item.parts.values()) if (!part.closed) { part.closed = true; yield { type: 'text_end', index: part.index } }
          } else {
            fail('output_item.done 丢失内容块')
          }
        }
      }
      item.closed = true
    } else if (type === 'response.completed' || type === 'response.incomplete') {
      const response = asRecord(body.response, 'stream.response')
      if (response.error) errorOf(response, redactMessage)
      if (response.status !== (type === 'response.completed' ? 'completed' : 'incomplete')) fail('Responses 终态 envelope/status 不一致')
      if (typeof response.id === 'string' && response.id && id && response.id !== id) fail('Responses 终态 id 不一致')
      usageFromOpenAI(response.usage, usage)
      if ([...items.values()].some((item) => !item.closed)) fail('Responses 终态存在未结束 output_item')
      const visibleItems = [...items.entries()].sort(([a], [b]) => a - b).filter(([, item]) => item.kind !== 'other')
      const output = response.output == null ? [] : asArray(response.output, 'response.output')
      const visibleOutput = output.map((raw) => asRecord(raw, 'response.output')).filter((item) => item.type !== 'reasoning')
      // Only allow summary-only empty output on response.completed; response.incomplete must fail closed on unconfirmed tools.
      if (type === 'response.incomplete' && visibleItems.some(([, item]) => item.kind === 'tool' && item.status !== 'completed')) {
        fail('Responses 终态包含未完成或错误类型的工具项')
      }
      if (visibleOutput.length > 0 || visibleItems.length === 0 || type === 'response.incomplete') {
        if (visibleOutput.length > 0 && visibleItems.length !== visibleOutput.length) fail('Responses 终态 output 与已完成项数量不一致')
        if (visibleOutput.length > 0) for (const [ordinal, [, item]] of visibleItems.entries()) {
          const raw = visibleOutput[ordinal]
          matchOrBindItemId(item, raw.id, 'Responses 终态 output 顺序或 id 不一致')
          const statusMatches = raw.status === item.status
            || (type === 'response.completed' && (raw.status == null || raw.status === 'completed') && (item.status == null || item.status === 'completed'))
          if (!statusMatches) fail('Responses 终态 output status 与已结束项不一致')
          if (type === 'response.completed' && raw.status != null && raw.status !== 'completed') fail('completed 响应包含未完成项')
          if (item.kind === 'tool') {
            if (raw.type !== 'function_call' || raw.status === 'incomplete' || (type === 'response.incomplete' && raw.status !== 'completed')) fail('Responses 终态包含未完成或错误类型的工具项')
            const finalArgs = raw.arguments == null ? item.args : stringOf(raw.arguments, 'arguments')
            if (raw.call_id !== item.callId || raw.name !== item.name || !jsonArgumentsMatch(item.args, finalArgs)) fail('Responses 终态工具参数不一致')
          } else {
            const texts = asArray(raw.content ?? [], 'response.output.content').map((part) => { const value = asRecord(part, 'content'); return value.type === 'refusal' ? value.refusal : value.text })
            const allEmpty = texts.length === 0 && [...item.parts.values()].every((part) => part.text === '')
            if (!allEmpty && (texts.length !== item.parts.size || texts.some((text, i) => text !== item.parts.get(i)?.text))) fail('Responses 终态文本不一致')
          }
        }
      }
      if (type === 'response.incomplete') {
        const details = response.incomplete_details ? asRecord(response.incomplete_details, 'incomplete_details') : {}
        stop = details.reason === 'content_filter' ? 'content_filter' : 'length'
      } else {
        stop = visibleItems.some(([, item]) => item.kind === 'tool') ? 'tool_calls' : 'stop'
        for (const [index, item] of visibleItems) if (item.kind === 'tool' && item.status === undefined) yield { type: 'tool_end', index: partIndex(index, 0) }
      }
      terminal = true
      break
    } else if (type.startsWith('response.reasoning') || type.startsWith('response.output_text.annotation.') || type.startsWith('response.output_text.logprobs.')) {
      if (body.output_index != null) bind(body)
    } else fail(`未知 Responses 事件 ${type}`)
  }
  if (!terminal) fail('Responses 流缺少终态')
  yield { type: 'finish', stopReason: stop, usage }
}

async function* decodeGeminiStream(source: AsyncIterable<Buffer | string>, redactMessage?: ErrorMessageRedactor): AsyncGenerator<IRStreamEvent> {
  let started = false, terminal = false, id = '', model = '', nextIndex = 0, textIndex = 0, textOpen = false, stop: StopReason = 'stop', candidatesTokens = 0, cachedTokens = 0, promptTokens = 0, hasPromptTokens = false
  const usage = emptyUsage(), callIds = new Set<string>()
  const start = function* (): Generator<IRStreamEvent> {
    if (!started) { started = true; yield { type: 'start', id, model, usage: { ...usage } } }
  }
  const closeText = function* (): Generator<IRStreamEvent> {
    if (textOpen) { textOpen = false; yield { type: 'text_end', index: textIndex } }
  }
  for await (const frame of readSSE(source)) {
    const trimmed = frame.data.trim()
    if (!trimmed) continue
    // Some Gemini-compatible relays append a trailing OpenAI-style [DONE] marker after finishReason.
    if (trimmed === '[DONE]') {
      if (terminal) break
      fail('Gemini 流缺少 finishReason 或阻断反馈')
    }
    const parsed = jsonFrame(frame)
    const failure = upstreamErrorDetail(parsed, frame.event, false, { redactMessage })
    if (failure) throw new UpstreamResponseError(failure)
    if (typeof parsed.responseId === 'string' && parsed.responseId && !id) id = parsed.responseId
    if (typeof parsed.modelVersion === 'string' && parsed.modelVersion) model = parsed.modelVersion
    let terminalUsageComplete = false
    if (parsed.usageMetadata) {
      const value = asRecord(parsed.usageMetadata, 'usageMetadata')
      const prompt = number(value.promptTokenCount)
      const cached = number(value.cachedContentTokenCount)
      if (prompt !== undefined) { promptTokens = prompt; hasPromptTokens = true }
      if (cached !== undefined) { cachedTokens = cached; usage.cacheRead = cached || undefined }
      if (hasPromptTokens) usage.input = Math.max(0, promptTokens - cachedTokens)
      candidatesTokens = number(value.candidatesTokenCount) ?? candidatesTokens
      usage.reasoning = number(value.thoughtsTokenCount) ?? usage.reasoning
      usage.output = candidatesTokens + (usage.reasoning || 0)
      terminalUsageComplete = value.candidatesTokenCount != null || value.thoughtsTokenCount != null || value.totalTokenCount != null
    }
    const candidates = asArray(parsed.candidates ?? [], 'candidates')
    if (terminal) {
      // Absorb trailing usageMetadata-only chunks cleanly, while rejecting post-terminal content or tools.
      const hasMoreContent = candidates.some((raw) => {
        const candidate = asRecord(raw, 'candidate')
        const parts = candidate.content ? asArray(asRecord(candidate.content, 'candidate.content').parts ?? [], 'candidate.parts') : []
        return parts.some((p) => {
          const item = asRecord(p, 'part')
          return (typeof item.text === 'string' && item.text && item.thought !== true) || item.functionCall != null || item.function_call != null
        })
      })
      if (hasMoreContent) fail('Gemini 终态后仍有数据')
      continue
    }
    yield* start()
    if (candidates.length > 1) fail('Gemini 流只支持单个候选结果')
    if (!candidates.length) {
      if (parsed.promptFeedback) {
        const feedback = asRecord(parsed.promptFeedback, 'promptFeedback')
        if (feedback.blockReason && feedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
          terminal = true; stop = 'content_filter'; yield* closeText()
        }
      }
      continue
    }
    const candidate = asRecord(candidates[0], 'candidate')
    if (candidate.index != null && candidate.index !== 0) fail('Gemini candidate.index 必须是 0')
    const content = candidate.content ? asRecord(candidate.content, 'candidate.content') : {}
    const nativeParts = asArray(content.parts ?? [], 'candidate.parts')
    const reserved = new Set(callIds)
    for (const raw of nativeParts) {
      const part = asRecord(raw, 'part')
      const fnCall = part.functionCall ?? part.function_call
      if (fnCall != null) {
        const call = asRecord(fnCall, 'functionCall')
        if (typeof call.id === 'string' && call.id) reserved.add(call.id)
      }
    }
    for (const raw of nativeParts) {
      const part = asRecord(raw, 'part')
      const fnCall = part.functionCall ?? part.function_call
      const signature = typeof part.thoughtSignature === 'string' ? part.thoughtSignature : typeof part.thought_signature === 'string' ? part.thought_signature : ''
      let handled = false
      if (typeof part.text === 'string') {
        if (part.thought !== true && part.text) {
          if (!textOpen) { textOpen = true; textIndex = nextIndex++; yield { type: 'text_start', index: textIndex } }
          yield { type: 'text_delta', index: textIndex, text: part.text }
        }
        handled = true
      }
      if (fnCall != null) {
        yield* closeText()
        const call = asRecord(fnCall, 'functionCall'), name = stringOf(call.name, 'functionCall.name')
        if (!name) fail('functionCall 缺少名称')
        const callId = typeof call.id === 'string' && call.id ? call.id : generatedToolCallId(reserved)
        reserved.add(callId)
        if (callIds.has(callId) || callIds.size >= MAX_BLOCKS) fail('重复或过多 functionCall.id')
        callIds.add(callId)
        const args = JSON.stringify(asRecord(call.args ?? {}, 'functionCall.args')), index = nextIndex++
        if (args.length > MAX_CONTENT) fail('工具参数超限')
        if (signature) recordThoughtSignature(callId, name, args, signature)
        yield { type: 'tool_start', index, id: callId, name }
        yield { type: 'tool_args_delta', index, delta: args }
        yield { type: 'tool_end', index }
        handled = true
      }
      if (!handled) {
        if (Object.keys(part).every((key) => key === 'thoughtSignature' || key === 'thought_signature' || key === 'thought' || part[key] == null)) continue
        fail('无法转换 Gemini 输出内容块')
      }
    }
    if (candidate.finishReason != null && candidate.finishReason !== '' && candidate.finishReason !== 'FINISH_REASON_UNSPECIFIED') {
      const reason = stringOf(candidate.finishReason, 'finishReason')
      stop = normalizeStopReason(reason)
      if (stop === 'error') fail(`Gemini 生成失败: ${reason}`)
      if (stop === 'stop' && callIds.size) stop = 'tool_calls'
      yield* closeText()
      terminal = true
      // Finish immediately before HTTP EOF when terminal usageMetadata already includes final output counts;
      // otherwise allow a trailing usage-only frame to arrive.
      if (terminalUsageComplete) break
    }
  }
  if (!terminal) fail('Gemini 流缺少 finishReason 或阻断反馈')
  yield { type: 'finish', stopReason: stop, usage }
}

/* SSE aggregation and downstream encoders follow. */
export async function aggregateStream(protocol: ApiProtocol, source: AsyncIterable<Buffer | string>, modelFallback = '', redactMessage?: ErrorMessageRedactor, toolNames?: ToolNameMapper): Promise<IRResponse> {
  let id = ''
  let model = modelFallback
  let stop: StopReason = 'stop'
  let completed = false, contentSize = 0
  const usage = emptyUsage()
  const blocks = new Map<number, { kind: 'text' | 'tool'; text: string; id: string; name: string; namespace?: string }>()
  for await (const event of decodeStream(protocol, source, redactMessage, toolNames)) {
    if (event.type === 'text_delta' || event.type === 'tool_args_delta') {
      contentSize += event.type === 'text_delta' ? event.text.length : event.delta.length
      if (contentSize > MAX_CONTENT) fail('累计内容超过 16 MiB 上限')
    }
    if (event.type === 'start') {
      if (event.id) id = event.id
      if (event.model) model = event.model
      if (event.usage) {
        usage.input = event.usage.input || usage.input
        if (event.usage.cacheRead !== undefined) usage.cacheRead = event.usage.cacheRead
        if (event.usage.cacheWrite !== undefined) usage.cacheWrite = event.usage.cacheWrite
      }
    } else if (event.type === 'text_start') {
      blocks.set(event.index, { kind: 'text', text: '', id: '', name: '' })
    } else if (event.type === 'text_delta') {
      const block = blocks.get(event.index)
      if (block) block.text += event.text
    } else if (event.type === 'tool_start') {
      blocks.set(event.index, { kind: 'tool', text: '', id: event.id, name: event.name, namespace: event.namespace })
    } else if (event.type === 'tool_args_delta') {
      const block = blocks.get(event.index)
      if (block) block.text += event.delta
    } else if (event.type === 'finish') {
      completed = true
      stop = event.stopReason
      usage.input = event.usage.input || usage.input
      usage.output = event.usage.output
      if (event.usage.cacheRead !== undefined) usage.cacheRead = event.usage.cacheRead
      if (event.usage.cacheWrite !== undefined) usage.cacheWrite = event.usage.cacheWrite
      if (event.usage.reasoning !== undefined) usage.reasoning = event.usage.reasoning
    } else if (event.type === 'error') {
      throw new UpstreamResponseError({ message: event.message, code: event.code, type: event.errorType, status: event.status })
    }
  }
  if (!completed) fail('缺少成功终态')
  const content: IRPart[] = []
  const ordered = [...blocks.entries()].sort((a, b) => a[0] - b[0])
  for (const [, block] of ordered) {
    if (block.kind === 'text') {
      if (block.text) content.push({ type: 'text', text: block.text })
    } else {
      const args = normalizeToolArguments(block.text, 'tool_call.arguments')
      content.push({ type: 'tool_call', id: block.id || 'call_unknown', name: block.name, ...(block.namespace ? { namespace: block.namespace } : {}), arguments: args })
    }
  }
  return { id, model, created: Date.now(), content, stopReason: stop, usage }
}

/* ------------------------------------------------------------------ */
/* 中间事件 → 下游 SSE                                                 */
/* ------------------------------------------------------------------ */

interface StreamEncoder {
  push(event: IRStreamEvent): string[]
  end(): string[]
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function dataFrame(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`
}

function keepaliveFrame(protocol: ApiProtocol): string {
  return protocol === 'anthropic' ? frame('ping', { type: 'ping' }) : ': keepalive\n\n'
}

export function createStreamEncoder(protocol: ApiProtocol, modelFallback: string): StreamEncoder {
  const encoder = protocol === 'anthropic' ? anthropicEncoder(modelFallback) : protocol === 'openai-chat' ? chatEncoder(modelFallback) : protocol === 'openai-responses' ? responsesEncoder(modelFallback) : geminiEncoder(modelFallback)
  let started = false, ended = false, size = 0
  const blocks = new Map<number, { kind: 'text' | 'tool'; args: string; closed: boolean }>()
  const error = (detail: IRError): string[] => { ended = true; return encoder.push(streamErrorEvent(detail)) }
  return {
    push(event) {
      if (event.type === 'error') return error(streamErrorDetail(event))
      if (ended) fail('终态后不能编码事件')
      if (event.type === 'start') {
        if (started) fail('重复 start')
        started = true
      } else if (!started) fail('缺少 start')
      if (event.type === 'text_start' || event.type === 'tool_start') {
        if (blocks.has(event.index) || blocks.size >= MAX_BLOCKS) fail('重复或过多内容块')
        blocks.set(event.index, { kind: event.type === 'text_start' ? 'text' : 'tool', args: '', closed: false })
      }
      if (event.type === 'text_delta' || event.type === 'tool_args_delta') {
        const block = blocks.get(event.index)
        if (!block || block.closed || block.kind !== (event.type === 'text_delta' ? 'text' : 'tool')) fail('delta 未绑定开放内容块')
        const delta = event.type === 'text_delta' ? event.text : event.delta
        size += delta.length
        if (size > MAX_CONTENT) fail('累计内容超过 16 MiB 上限')
        if (block.kind === 'tool') block.args = bounded(block.args, delta)
      }
      if (event.type === 'text_end' || event.type === 'tool_end') {
        const block = blocks.get(event.index)
        if (!block || block.closed || block.kind !== (event.type === 'text_end' ? 'text' : 'tool')) fail('end 未绑定开放内容块')
        if (block.kind === 'tool') parseJsonObject(block.args || '{}', 'tool_call.arguments')
        block.closed = true
        block.args = ''
      }
      if (event.type === 'finish') {
        if (event.stopReason === 'error') return error({ message: '上游生成失败' })
        if ([...blocks.values()].some((block) => !block.closed)) fail('终态存在未关闭内容块')
        ended = true
      }
      return encoder.push(event)
    },
    end() { return ended ? [] : error({ message: '上游流缺少成功终态' }) }
  }
}

function anthropicEncoder(fallbackModel: string): Pick<StreamEncoder, 'push'> {
  let id = `msg_${Date.now().toString(36)}`
  let model = fallbackModel
  let inputTokens = 0
  let cacheRead: number | undefined
  let cacheWrite: number | undefined
  let hasToolCalls = false
  const normalizeId = createToolCallIdNormalizer('anthropic')
  const order = new Map<number, number>()
  let nextIndex = 0
  const blockIndex = (index: number): number => {
    if (!order.has(index)) order.set(index, nextIndex++)
    return order.get(index)!
  }
  return {
    push(event) {
      if (event.type === 'start') {
        if (event.id) id = event.id
        if (event.model) model = event.model
        inputTokens = event.usage?.input || 0
        cacheRead = event.usage?.cacheRead
        cacheWrite = event.usage?.cacheWrite
        return [frame('message_start', {
          type: 'message_start',
          message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 0, ...(cacheRead ? { cache_read_input_tokens: cacheRead } : {}), ...(cacheWrite ? { cache_creation_input_tokens: cacheWrite } : {}) } }
        })]
      }
      if (event.type === 'text_start') return [frame('content_block_start', { type: 'content_block_start', index: blockIndex(event.index), content_block: { type: 'text', text: '' } })]
      if (event.type === 'text_delta') return [frame('content_block_delta', { type: 'content_block_delta', index: blockIndex(event.index), delta: { type: 'text_delta', text: event.text } })]
      if (event.type === 'text_end') return [frame('content_block_stop', { type: 'content_block_stop', index: blockIndex(event.index) })]
      if (event.type === 'tool_start') {
        hasToolCalls = true
        const wireId = normalizeId(event.id)
        if (wireId !== event.id) aliasThoughtSignature(event.id, wireId, event.name)
        return [frame('content_block_start', { type: 'content_block_start', index: blockIndex(event.index), content_block: { type: 'tool_use', id: wireId, name: event.name, input: {} } })]
      }
      if (event.type === 'tool_args_delta') return [frame('content_block_delta', { type: 'content_block_delta', index: blockIndex(event.index), delta: { type: 'input_json_delta', partial_json: event.delta } })]
      if (event.type === 'tool_end') return [frame('content_block_stop', { type: 'content_block_stop', index: blockIndex(event.index) })]
      if (event.type === 'finish') {
        const input = event.usage.input || inputTokens
        const read = event.usage.cacheRead ?? cacheRead
        const write = event.usage.cacheWrite ?? cacheWrite
        const effectiveStop = event.stopReason === 'stop' && hasToolCalls ? 'tool_calls' : event.stopReason
        return [
          frame('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: stopReasonToAnthropic(effectiveStop), stop_sequence: null },
            usage: { input_tokens: input, output_tokens: event.usage.output, ...(read ? { cache_read_input_tokens: read } : {}), ...(write ? { cache_creation_input_tokens: write } : {}) }
          }),
          frame('message_stop', { type: 'message_stop' })
        ]
      }
      if (event.type === 'error') { return [frame('error', streamErrorBody('anthropic', event))] }
      return []
    }
  }
}

function chatEncoder(fallbackModel: string): Pick<StreamEncoder, 'push'> {
  let id = `chatcmpl_${Date.now().toString(36)}`
  let model = fallbackModel
  let created = Math.floor(Date.now() / 1000)
  let hasToolCalls = false
  const normalizeId = createToolCallIdNormalizer('openai-chat')
  const toolOrdinals = new Map<number, number>()
  let toolCounter = 0
  const chunk = (delta: unknown, finishReason: string | null, usage?: unknown): string => dataFrame({
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {})
  })
  return {
    push(event) {
      if (event.type === 'start') {
        if (event.id) id = event.id
        if (event.model) model = event.model
        created = Math.floor(Date.now() / 1000)
        return [chunk({ role: 'assistant', content: '' }, null)]
      }
      if (event.type === 'text_delta') return [chunk({ content: event.text }, null)]
      if (event.type === 'tool_start') {
        hasToolCalls = true
        if (!toolOrdinals.has(event.index)) toolOrdinals.set(event.index, toolCounter++)
        const wireId = normalizeId(event.id)
        if (wireId !== event.id) aliasThoughtSignature(event.id, wireId, event.name)
        return [chunk({ tool_calls: [{ index: toolOrdinals.get(event.index), id: wireId, type: 'function', function: { name: event.name, arguments: '' } }] }, null)]
      }
      if (event.type === 'tool_args_delta') {
        if (!toolOrdinals.has(event.index)) toolOrdinals.set(event.index, toolCounter++)
        return [chunk({ tool_calls: [{ index: toolOrdinals.get(event.index), function: { arguments: event.delta } }] }, null)]
      }
      if (event.type === 'finish') {
        const prompt = (event.usage.input || 0) + (event.usage.cacheRead || 0) + (event.usage.cacheWrite || 0)
        const usage = { prompt_tokens: prompt, completion_tokens: event.usage.output, total_tokens: prompt + event.usage.output, ...(event.usage.cacheRead ? { prompt_tokens_details: { cached_tokens: event.usage.cacheRead } } : {}), ...(event.usage.reasoning ? { completion_tokens_details: { reasoning_tokens: event.usage.reasoning } } : {}) }
        const effectiveStop = event.stopReason === 'stop' && hasToolCalls ? 'tool_calls' : event.stopReason
        return [chunk({}, stopReasonToChat(effectiveStop), usage), 'data: [DONE]\n\n']
      }
      if (event.type === 'error') { return [dataFrame(streamErrorBody('openai-chat', event))] }
      return []
    }
  }
}

function responsesEncoder(fallbackModel: string): Pick<StreamEncoder, 'push'> {
  let id = `resp_${Date.now().toString(36)}`
  let model = fallbackModel
  let created = Math.floor(Date.now() / 1000)
  const normalizeId = createToolCallIdNormalizer('openai-responses')
  const blocks = new Map<number, { kind: 'text' | 'tool'; itemId: string; callId: string; name: string; namespace?: string; text: string }>()
  const endedItems = new Map<number, Record<string, unknown>>()
  let sequence = 0
  const emit = (event: string, data: Record<string, unknown>): string => frame(event, { ...data, sequence_number: sequence++ })
  const order = new Map<number, number>()
  let nextIndex = 0
  const blockIndex = (index: number): number => {
    if (!order.has(index)) order.set(index, nextIndex++)
    return order.get(index)!
  }
  return {
    push(event) {
      if (event.type === 'start') {
        if (event.id) id = event.id
        if (event.model) model = event.model
        created = Math.floor(Date.now() / 1000)
        const response = { id, object: 'response', created_at: created, status: 'in_progress', model, output: [], usage: null }
        return [
          emit('response.created', { type: 'response.created', response }),
          emit('response.in_progress', { type: 'response.in_progress', response })
        ]
      }
      if (event.type === 'text_start') {
        const outIdx = blockIndex(event.index)
        const itemId = sanitizeResponseItemId('msg', id, outIdx)
        blocks.set(event.index, { kind: 'text', itemId, callId: '', name: '', text: '' })
        return [
          emit('response.output_item.added', { type: 'response.output_item.added', output_index: outIdx, item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] } }),
          emit('response.content_part.added', { type: 'response.content_part.added', item_id: itemId, output_index: outIdx, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
        ]
      }
      if (event.type === 'text_delta') {
        const block = blocks.get(event.index)
        if (block) block.text += event.text
        const outIdx = blockIndex(event.index)
        return [emit('response.output_text.delta', { type: 'response.output_text.delta', item_id: block?.itemId || sanitizeResponseItemId('msg', id, outIdx), output_index: outIdx, content_index: 0, delta: event.text })]
      }
      if (event.type === 'text_end') {
        const block = blocks.get(event.index)
        if (!block) return []
        blocks.delete(event.index)
        const outIdx = blockIndex(event.index)
        const item = { id: block.itemId, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: block.text, annotations: [] }] }
        endedItems.set(outIdx, item)
        return [
          emit('response.output_text.done', { type: 'response.output_text.done', item_id: block.itemId, output_index: outIdx, content_index: 0, text: block.text }),
          emit('response.content_part.done', { type: 'response.content_part.done', item_id: block.itemId, output_index: outIdx, content_index: 0, part: { type: 'output_text', text: block.text, annotations: [] } })
        ]
      }
      if (event.type === 'tool_start') {
        const outIdx = blockIndex(event.index)
        const callId = normalizeId(event.id)
        if (callId !== event.id) aliasThoughtSignature(event.id, callId, event.name)
        const itemId = sanitizeResponseItemId('fc', callId, outIdx)
        blocks.set(event.index, { kind: 'tool', itemId, callId, name: event.name, namespace: event.namespace, text: '' })
        return [emit('response.output_item.added', { type: 'response.output_item.added', output_index: outIdx, item: { id: itemId, type: 'function_call', status: 'in_progress', call_id: callId, name: event.name, ...(event.namespace ? { namespace: event.namespace } : {}), arguments: '' } })]
      }
      if (event.type === 'tool_args_delta') {
        const block = blocks.get(event.index)
        if (block) block.text += event.delta
        const outIdx = blockIndex(event.index)
        return [emit('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: block?.itemId || sanitizeResponseItemId('fc', 'call', outIdx), output_index: outIdx, delta: event.delta })]
      }
      if (event.type === 'tool_end') {
        const block = blocks.get(event.index)
        if (!block) return []
        blocks.delete(event.index)
        const outIdx = blockIndex(event.index)
        const item = { id: block.itemId, type: 'function_call', status: 'completed', call_id: block.callId, name: block.name, ...(block.namespace ? { namespace: block.namespace } : {}), arguments: block.text || '{}' }
        endedItems.set(outIdx, item)
        return [emit('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', item_id: block.itemId, output_index: outIdx, arguments: block.text || '{}' })]
      }
      if (event.type === 'finish') {
        const prompt = (event.usage.input || 0) + (event.usage.cacheRead || 0) + (event.usage.cacheWrite || 0)
        const status = stopReasonToResponsesStatus(event.stopReason)
        const output = [...endedItems.entries()].sort(([a], [b]) => a - b).map(([index, item]) => [index, { ...item, status: item.type === 'message' ? status : 'completed' }] as const)
        const result = output.map(([index, item]) => emit('response.output_item.done', { type: 'response.output_item.done', output_index: index, item }))
        const response = {
          id, object: 'response', created_at: created, status, model, output: output.map(([, item]) => item),
          ...(status === 'incomplete' ? { incomplete_details: { reason: event.stopReason === 'content_filter' ? 'content_filter' : 'max_output_tokens' } } : {}),
          usage: { input_tokens: prompt, output_tokens: event.usage.output, total_tokens: prompt + event.usage.output, ...(event.usage.cacheRead ? { input_tokens_details: { cached_tokens: event.usage.cacheRead } } : {}), ...(event.usage.reasoning ? { output_tokens_details: { reasoning_tokens: event.usage.reasoning } } : {}) }
        }
        result.push(emit(status === 'incomplete' ? 'response.incomplete' : 'response.completed', { type: status === 'incomplete' ? 'response.incomplete' : 'response.completed', response }))
        return result
      }
      if (event.type === 'error') {
        const error = streamErrorBody('openai-responses', event).error as Record<string, unknown>
        return [emit('error', { ...error, type: 'error', error_type: error.type })]
      }
      return []
    }
  }
}

function geminiEncoder(fallbackModel: string): Pick<StreamEncoder, 'push'> {
  let responseId = ''
  let modelVersion = fallbackModel
  const pendingTools = new Map<number, { id: string; name: string; args: string; ready: boolean }>()
  const usage = emptyUsage()
  const content = (parts: Record<string, unknown>[], finishReason?: string): Record<string, unknown> => ({
    candidates: [{ content: { role: 'model', parts }, index: 0, ...(finishReason ? { finishReason } : {}) }],
    ...(responseId ? { responseId } : {}),
    ...(modelVersion ? { modelVersion } : {}),
    ...(finishReason ? { usageMetadata: { promptTokenCount: (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0), candidatesTokenCount: Math.max(0, usage.output - (usage.reasoning || 0)), totalTokenCount: (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0) + usage.output, ...(usage.cacheRead ? { cachedContentTokenCount: usage.cacheRead } : {}), ...(usage.reasoning ? { thoughtsTokenCount: usage.reasoning } : {}) } } : {})
  })
  return {
    push(event) {
      if (event.type === 'start') {
        if (event.id) responseId = event.id
        if (event.model) modelVersion = event.model
        return []
      }
      if (event.type === 'text_delta') { return [dataFrame(content([{ text: event.text }]))] }
      if (event.type === 'tool_start') { pendingTools.set(event.index, { id: event.id, name: event.name, args: '', ready: false }); return [] }
      if (event.type === 'tool_args_delta') { const tool = pendingTools.get(event.index); if (tool) tool.args += event.delta; return [] }
      if (event.type === 'tool_end') {
        const tool = pendingTools.get(event.index)
        if (!tool) return []
        tool.ready = true
        const result: string[] = []
        for (const [index, pending] of [...pendingTools.entries()].sort(([a], [b]) => a - b)) {
          if (!pending.ready) break
          const args = parseJsonObject(pending.args || '{}', 'tool_call.arguments')
          result.push(dataFrame(content([{ functionCall: { id: pending.id, name: pending.name, args } }])))
          pendingTools.delete(index)
        }
        return result
      }
      if (event.type === 'finish') {
        usage.input = event.usage.input; usage.output = event.usage.output
        usage.cacheRead = event.usage.cacheRead; usage.cacheWrite = event.usage.cacheWrite
        usage.reasoning = event.usage.reasoning
        return [dataFrame(content([{ text: '' }], stopReasonToGemini(event.stopReason)))]
      }
      if (event.type === 'error') { return [dataFrame(streamErrorBody('gemini', event))] }
      return []
    }
  }
}

/* ------------------------------------------------------------------ */
/* 驱动：解码 + 编码，写入下游                                         */
/* ------------------------------------------------------------------ */

export interface ConvertStreamResult { usage: IRUsage; error: string | null; errorDetail: IRError | null; events: number; localConversionError?: boolean }

function isUpstreamStreamFault(message: string): boolean {
  return /不是有效 JSON|帧结束前断开|上游生成失败|缺少.*终态|缺少 finish_reason|缺少 finishReason|缺少 message_stop|生成失败|截断终态|超过.*上限/.test(message)
}

export async function pipeConvertedStream(options: {
  source: AsyncIterable<Buffer | string>
  upstreamProtocol: ApiProtocol
  downstreamProtocol: ApiProtocol
  model: string
  redactMessage?: ErrorMessageRedactor
  toolNames?: ToolNameMapper
  keepaliveMs?: number
  write: (frame: string) => Promise<void>
}): Promise<ConvertStreamResult> {
  const encoder = createStreamEncoder(options.downstreamProtocol, options.model)
  const usage = emptyUsage()
  let error: string | null = null
  let errorDetail: IRError | null = null
  let localConversionError = false
  let events = 0
  let lastWriteAt = Date.now()
  let writeChain: Promise<void> = Promise.resolve()
  let writeInFlight = false
  let started = false
  let stopped = false
  const keepaliveMs = options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS
  let timer: NodeJS.Timeout | undefined
  const stopKeepalive = (): void => {
    stopped = true
    if (timer) { clearInterval(timer); timer = undefined }
  }
  const enqueueWrite = (output: string, isKeepalive = false): Promise<void> => {
    const task = writeChain.then(async () => {
      if (isKeepalive && stopped) return
      writeInFlight = true
      try {
        await options.write(output)
        lastWriteAt = Date.now()
      } finally {
        writeInFlight = false
      }
    })
    // Keepalive failures must never poison writeChain for subsequent real or error frames.
    writeChain = isKeepalive ? task.catch(() => {}) : task
    return task
  }
  if (keepaliveMs > 0) {
    timer = setInterval(() => {
      if (stopped || writeInFlight || Date.now() - lastWriteAt < keepaliveMs) return
      const frameText = started ? keepaliveFrame(options.downstreamProtocol) : ': keepalive\n\n'
      void enqueueWrite(frameText, true)
    }, Math.min(keepaliveMs, 5000))
    timer.unref?.()
  }
  try {
    for await (const event of decodeStream(options.upstreamProtocol, options.source, options.redactMessage, options.toolNames)) {
      events++
      if (event.type === 'start') {
        started = true
        if (event.usage) {
          usage.input = event.usage.input || usage.input
          if (event.usage.cacheRead !== undefined) usage.cacheRead = event.usage.cacheRead
          if (event.usage.cacheWrite !== undefined) usage.cacheWrite = event.usage.cacheWrite
        }
      }
      if (event.type === 'finish') {
        stopKeepalive()
        usage.input = event.usage.input || usage.input
        usage.output = event.usage.output
        if (event.usage.cacheRead !== undefined) usage.cacheRead = event.usage.cacheRead
        if (event.usage.cacheWrite !== undefined) usage.cacheWrite = event.usage.cacheWrite
        if (event.usage.reasoning !== undefined) usage.reasoning = event.usage.reasoning
      }
      if (event.type === 'error') {
        stopKeepalive()
        error = event.message
        errorDetail = streamErrorDetail(event)
      }
      for (const output of encoder.push(event)) await enqueueWrite(output)
      if (event.type === 'error') {
        await writeChain
        return { usage, error, errorDetail, events, localConversionError }
      }
    }
    stopKeepalive()
    const trailing = encoder.end()
    if (trailing.length) {
      errorDetail = { message: '上游流缺少成功终态', status: 502 }
      error = errorDetail.message
      for (const output of trailing) await enqueueWrite(output)
    }
    await writeChain
    return { usage, error, errorDetail, events, localConversionError }
  } catch (failure) {
    stopKeepalive()
    if (failure instanceof UpstreamResponseError || failure instanceof ProtocolConversionError) {
      localConversionError = failure instanceof ProtocolConversionError && !isUpstreamStreamFault(failure.message)
      errorDetail = failure instanceof UpstreamResponseError ? failure.detail : { message: failure.message, status: 502 }
      error = errorDetail.message
      for (const output of encoder.push(streamErrorEvent(errorDetail))) await enqueueWrite(output)
      await writeChain
      return { usage, error, errorDetail, events, localConversionError }
    }
    await writeChain.catch(() => {})
    throw failure
  } finally {
    stopKeepalive()
  }
}

export { ProtocolConversionError }
