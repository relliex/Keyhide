import type { ApiProtocol } from '../../shared/types'
import { upstreamErrorDetail, UpstreamResponseError, boundedErrorMessage, errorType, googleErrorStatus, type ErrorMessageRedactor } from '../upstream/errors'
import {
  ProtocolConversionError, aliasThoughtSignature, generatedToolCallId, asArray, asRecord, createToolCallIdNormalizer, emptyUsage,
  normalizeStopReason, normalizeToolArguments, parseJsonObject, recordThoughtSignature, sanitizeResponseItemId,
  stopReasonToAnthropic, stopReasonToChat, stopReasonToGemini, stopReasonToResponsesStatus, usageTotal,
  type IRError, type IRResponse, type IRPart, type IRUsage, type StopReason, type ToolNameMapper
} from './ir'

/* ------------------------------------------------------------------ */
/* 上游响应 → 中间表示                                                 */
/* ------------------------------------------------------------------ */

export function decodeResponse(protocol: ApiProtocol, value: unknown, modelHint: string, redactMessage?: ErrorMessageRedactor, toolNames?: ToolNameMapper): IRResponse {
  const body = asRecord(value, 'response')
  const failure = upstreamErrorDetail(body, '', false, { redactMessage })
  if (failure) throw new UpstreamResponseError(failure)
  const response = protocol === 'anthropic' ? decodeAnthropicResponse(value, modelHint) : protocol === 'openai-chat' ? decodeChatResponse(value, modelHint) : protocol === 'openai-responses' ? decodeResponsesResponse(value, modelHint) : decodeGeminiResponse(value, modelHint)
  if (response.stopReason === 'error') throw new ProtocolConversionError('response.stop_reason', '上游生成失败')
  const ids = new Set<string>()
  for (const part of response.content) if (part.type === 'tool_call') {
    if (toolNames?.active) {
      const restored = toolNames.fromWireDetail(part.name)
      if (restored.name !== part.name) aliasThoughtSignature(part.id, part.id, restored.name, part.arguments)
      part.name = restored.name
      if (restored.namespace) part.namespace = restored.namespace
    }
    if (!part.id || !part.name || ids.has(part.id)) throw new ProtocolConversionError('tool_call', '工具调用缺少 id/name 或重复 id')
    ids.add(part.id)
    part.arguments = normalizeToolArguments(part.arguments, 'tool_call.arguments')
  }
  return response
}

function decodeAnthropicResponse(value: unknown, modelHint: string): IRResponse {
  const body = asRecord(value, 'response')
  if (typeof body.stop_reason !== 'string' || !body.stop_reason) throw new ProtocolConversionError('response.stop_reason', '缺少终态停止原因')
  const rawContent = asArray(body.content, 'response.content')
  const reserved = new Set<string>()
  for (const raw of rawContent) {
    const block = asRecord(raw, 'response.content')
    if (block.type === 'tool_use' && typeof block.id === 'string' && block.id) reserved.add(block.id)
  }
  const content: IRPart[] = []
  for (const raw of rawContent) {
    const block = asRecord(raw, 'response.content')
    if (block.type === 'text') {
      if (block.text != null && typeof block.text !== 'string') throw new ProtocolConversionError('response.content.text', '必须是字符串')
      if (typeof block.text === 'string' && block.text) content.push({ type: 'text', text: block.text })
    } else if (block.type === 'tool_use') {
      const id = typeof block.id === 'string' && block.id ? block.id : generatedToolCallId(reserved)
      reserved.add(id)
      const args = normalizeToolArguments(block.input ?? {}, 'tool_use.input')
      content.push({ type: 'tool_call', id, name: typeof block.name === 'string' ? block.name : '', arguments: args })
    } else if (block.type === 'thinking' || block.type === 'redacted_thinking' || block.type === 'compaction') {
      continue
    } else {
      throw new ProtocolConversionError('response.content.type', `无法转换的输出内容 ${String(block.type)}`)
    }
  }
  const usage = asRecord(body.usage ?? {}, 'response.usage')
  const cacheRead = numberOrUndefined(usage.cache_read_input_tokens)
  const cacheWrite = numberOrUndefined(usage.cache_creation_input_tokens)
  const normalized = normalizeStopReason(body.stop_reason)
  const stopReason = normalized === 'stop' && content.some((part) => part.type === 'tool_call') ? 'tool_calls' : normalized
  return {
    id: typeof body.id === 'string' ? body.id : '', model: typeof body.model === 'string' ? body.model : modelHint,
    created: Date.now(), content, stopReason,
    usage: { input: numberOrZero(usage.input_tokens), output: numberOrZero(usage.output_tokens), cacheRead, cacheWrite }
  }
}

function decodeChatResponse(value: unknown, modelHint: string): IRResponse {
  const body = asRecord(value, 'response')
  const choices = asArray(body.choices, 'response.choices')
  if (choices.length !== 1) throw new ProtocolConversionError('response.choices', '跨协议只支持单个候选结果')
  const choice = asRecord(choices[0] ?? {}, 'response.choices')
  if (typeof choice.finish_reason !== 'string' || !choice.finish_reason) throw new ProtocolConversionError('response.finish_reason', '缺少终态停止原因')
  const message = asRecord(choice.message, 'response.choices.message')
  if (message.function_call != null || message.audio != null) throw new ProtocolConversionError('response.message', '无法转换旧式工具或音频输出')
  const content: IRPart[] = []
  const text = chatMessageText(message.content)
  if (text) content.push({ type: 'text', text })
  if (typeof message.refusal === 'string' && message.refusal) content.push({ type: 'text', text: message.refusal })
  const rawCalls = asArray(message.tool_calls ?? [], 'response.choices.message.tool_calls')
  const reserved = new Set<string>()
  for (const raw of rawCalls) {
    const call = asRecord(raw, 'tool_calls')
    if (typeof call.id === 'string' && call.id) reserved.add(call.id)
  }
  for (const raw of rawCalls) {
    const call = asRecord(raw, 'tool_calls')
    if (call.type != null && call.type !== '' && call.type !== 'function') throw new ProtocolConversionError('tool_calls.type', '只支持 function 工具')
    const fn = asRecord(call.function, 'tool_calls.function')
    const args = normalizeToolArguments(fn.arguments, 'tool_call.arguments')
    const id = typeof call.id === 'string' && call.id ? call.id : generatedToolCallId(reserved)
    reserved.add(id)
    content.push({ type: 'tool_call', id, name: typeof fn.name === 'string' ? fn.name : '', arguments: args })
  }
  const usage = asRecord(body.usage ?? {}, 'response.usage')
  const prompt = numberOrZero(usage.prompt_tokens)
  const cached = numberOrZero(asRecord(usage.prompt_tokens_details ?? {}, 'prompt_tokens_details').cached_tokens)
  const normalized = normalizeStopReason(choice.finish_reason)
  if (rawCalls.length && (normalized === 'length' || normalized === 'content_filter')) {
    throw new ProtocolConversionError('response.finish_reason', 'Chat 截断终态不能证明工具调用已完成')
  }
  // Many OpenAI-compatible relays emit finish_reason:'stop' alongside tool_calls; promote so Anthropic clients execute tools.
  const stopReason = normalized === 'stop' && content.some((part) => part.type === 'tool_call') ? 'tool_calls' : normalized
  return {
    id: typeof body.id === 'string' ? body.id : '', model: typeof body.model === 'string' ? body.model : modelHint,
    created: typeof body.created === 'number' ? body.created * 1000 : Date.now(), content,
    stopReason,
    usage: { input: Math.max(0, prompt - cached), output: numberOrZero(usage.completion_tokens), cacheRead: cached || undefined, reasoning: numberOrZero(asRecord(usage.completion_tokens_details ?? {}, 'completion_tokens_details').reasoning_tokens) || undefined }
  }
}

function chatMessageText(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  return asArray(value, 'response.message.content').map((raw) => {
    const part = asRecord(raw, 'response.message.content')
    if (part.type === 'thinking' || part.type === 'reasoning') return ''
    if (part.type !== 'text' || typeof part.text !== 'string') throw new ProtocolConversionError('response.message.content', '只支持可见文本内容')
    return part.text
  }).join('')
}

function decodeResponsesResponse(value: unknown, modelHint: string): IRResponse {
  const body = asRecord(value, 'response')
  const content: IRPart[] = []
  if (body.status !== 'completed' && body.status !== 'incomplete') throw new ProtocolConversionError('response.status', `非终态或失败响应 ${String(body.status)}`)
  let stopReason = body.status === 'incomplete' ? 'length' as StopReason : 'stop' as StopReason
  const rawOutput = asArray(body.output ?? [], 'response.output')
  const reserved = new Set<string>()
  for (const raw of rawOutput) {
    const item = asRecord(raw, 'response.output')
    if (item.type === 'function_call') {
      const explicit = (typeof item.call_id === 'string' && item.call_id) || (typeof item.id === 'string' && item.id) || ''
      if (explicit) reserved.add(explicit)
    }
  }
  for (const raw of rawOutput) {
    const item = asRecord(raw, 'response.output')
    if (body.status === 'completed' && item.status != null && item.status !== 'completed') throw new ProtocolConversionError('response.output.status', 'completed 响应包含非终态输出项')
    if (item.type === 'message') {
      for (const rawPart of asArray(item.content ?? [], 'response.output.content')) {
        const part = asRecord(rawPart, 'output.content')
        if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') content.push({ type: 'text', text: part.text })
        else if (part.type === 'refusal' && typeof part.refusal === 'string') content.push({ type: 'text', text: part.refusal })
        else throw new ProtocolConversionError('output.content', `无法转换的内容类型 ${String(part.type)}`)
      }
    } else if (item.type === 'function_call') {
      if (item.status === 'incomplete' || (body.status === 'incomplete' && item.status !== 'completed')) throw new ProtocolConversionError('response.output.status', '未完成的 function_call 不能转换为可执行工具调用')
      const args = normalizeToolArguments(item.arguments, 'tool_call.arguments')
      const id = (typeof item.call_id === 'string' && item.call_id) || (typeof item.id === 'string' && item.id) || generatedToolCallId(reserved)
      const namespace = typeof item.namespace === 'string' && item.namespace ? item.namespace : undefined
      reserved.add(id)
      content.push({ type: 'tool_call', id, name: typeof item.name === 'string' ? item.name : '', ...(namespace ? { namespace } : {}), arguments: args })
      if (body.status === 'completed') stopReason = 'tool_calls'
    } else {
      if (item.type !== 'reasoning') throw new ProtocolConversionError('response.output.type', `无法转换供应商内置输出 ${String(item.type)}`)
    }
  }
  const incomplete = body.incomplete_details === undefined || body.incomplete_details === null ? null : asRecord(body.incomplete_details, 'incomplete_details')
  if (body.status === 'incomplete' && incomplete && typeof incomplete.reason === 'string') {
    stopReason = incomplete.reason === 'content_filter' ? 'content_filter' : 'length'
  }
  const usage = asRecord(body.usage ?? {}, 'response.usage')
  const input = numberOrZero(usage.input_tokens)
  const cached = numberOrZero(asRecord(usage.input_tokens_details ?? {}, 'input_tokens_details').cached_tokens)
  return {
    id: typeof body.id === 'string' ? body.id : '', model: typeof body.model === 'string' ? body.model : modelHint,
    created: typeof body.created_at === 'number' ? body.created_at * 1000 : Date.now(), content, stopReason,
    usage: { input: Math.max(0, input - cached), output: numberOrZero(usage.output_tokens), cacheRead: cached || undefined, reasoning: numberOrZero(asRecord(usage.output_tokens_details ?? {}, 'output_tokens_details').reasoning_tokens) || undefined }
  }
}

function decodeGeminiResponse(value: unknown, modelHint: string): IRResponse {
  const body = asRecord(value, 'response')
  const candidates = asArray(body.candidates ?? [], 'candidates')
  if (candidates.length > 1) throw new ProtocolConversionError('candidates', '跨协议只支持单个候选结果')
  const parts: IRPart[] = []
  let stopReason: StopReason = 'stop'
  if (candidates.length) {
    const candidate = asRecord(candidates[0], 'candidates')
    if (typeof candidate.finishReason !== 'string' || !candidate.finishReason || candidate.finishReason === 'FINISH_REASON_UNSPECIFIED') throw new ProtocolConversionError('candidate.finishReason', '缺少有效终态')
    const content = asRecord(candidate.content ?? {}, 'candidate.content')
    const nativeParts = asArray(content.parts ?? [], 'candidate.content.parts')
    const reserved = new Set<string>()
    for (const raw of nativeParts) {
      const part = asRecord(raw, 'parts')
      const fnCall = part.functionCall ?? part.function_call
      if (fnCall != null) {
        const call = asRecord(fnCall, 'functionCall')
        if (typeof call.id === 'string' && call.id) reserved.add(call.id)
      }
    }
    for (const raw of nativeParts) {
      const part = asRecord(raw, 'parts')
      const fnCall = part.functionCall ?? part.function_call
      const signature = typeof part.thoughtSignature === 'string' ? part.thoughtSignature : typeof part.thought_signature === 'string' ? part.thought_signature : ''
      let handled = false
      if (typeof part.text === 'string') {
        if (part.thought !== true && part.text) parts.push({ type: 'text', text: part.text })
        handled = true
      }
      if (fnCall != null) {
        const call = asRecord(fnCall, 'functionCall')
        const id = typeof call.id === 'string' && call.id ? call.id : generatedToolCallId(reserved)
        reserved.add(id)
        const name = typeof call.name === 'string' ? call.name : ''
        const args = JSON.stringify(asRecord(call.args ?? {}, 'functionCall.args'))
        if (signature) recordThoughtSignature(id, name, args, signature)
        parts.push({ type: 'tool_call', id, name, arguments: args })
        stopReason = 'tool_calls'
        handled = true
      }
      if (!handled) {
        if (Object.keys(part).every((key) => key === 'thoughtSignature' || key === 'thought_signature' || key === 'thought' || part[key] == null)) continue
        throw new ProtocolConversionError('candidate.content.parts', '无法转换图片、代码执行或其他输出内容')
      }
    }
    if (typeof candidate.finishReason === 'string') {
      const normalized = normalizeStopReason(candidate.finishReason)
      stopReason = normalized === 'stop' && parts.some((part) => part.type === 'tool_call') ? 'tool_calls' : normalized
    }
  } else {
    const feedback = asRecord(body.promptFeedback ?? {}, 'promptFeedback')
    if (!feedback.blockReason || feedback.blockReason === 'BLOCK_REASON_UNSPECIFIED') throw new ProtocolConversionError('candidates', '缺少候选结果或阻断反馈')
    stopReason = 'content_filter'
  }
  const usage = asRecord(body.usageMetadata ?? {}, 'usageMetadata')
  const prompt = numberOrZero(usage.promptTokenCount)
  const cached = numberOrZero(usage.cachedContentTokenCount)
  return {
    id: typeof body.responseId === 'string' ? body.responseId : '', model: typeof body.modelVersion === 'string' ? body.modelVersion : modelHint,
    created: Date.now(), content: parts, stopReason,
    usage: { input: Math.max(0, prompt - cached), output: numberOrZero(usage.candidatesTokenCount) + numberOrZero(usage.thoughtsTokenCount), cacheRead: cached || undefined, reasoning: numberOrZero(usage.thoughtsTokenCount) || undefined }
  }
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

function numberOrUndefined(value: unknown): number | undefined {
  const result = numberOrZero(value)
  return result || undefined
}

/* ------------------------------------------------------------------ */
/* 中间表示 → 下游响应                                                 */
/* ------------------------------------------------------------------ */

export function encodeResponse(protocol: ApiProtocol, response: IRResponse): Record<string, unknown> {
  if (response.stopReason === 'error') throw new ProtocolConversionError('response.stopReason', '上游生成失败')
  for (const part of response.content) if (part.type === 'tool_call') parseJsonObject(part.arguments || '{}', 'tool_call.arguments')
  if (protocol === 'anthropic') return encodeAnthropicResponse(response)
  if (protocol === 'openai-chat') return encodeChatResponse(response)
  if (protocol === 'openai-responses') return encodeResponsesResponse(response)
  return encodeGeminiResponse(response)
}

function textOfParts(content: IRPart[]): string {
  return content.filter((part) => part.type === 'text').map((part) => part.text).join('')
}

function encodeAnthropicResponse(response: IRResponse): Record<string, unknown> {
  const normalizeId = createToolCallIdNormalizer('anthropic')
  const content: Record<string, unknown>[] = []
  let hasTool = false
  for (const part of response.content) {
    if (part.type === 'text') {
      if (part.text) content.push({ type: 'text', text: part.text })
    } else if (part.type === 'tool_call') {
      hasTool = true
      const wireId = normalizeId(part.id)
      if (wireId !== part.id) aliasThoughtSignature(part.id, wireId, part.name, part.arguments)
      content.push({ type: 'tool_use', id: wireId, name: part.name, input: parseToolInput(part.arguments || '{}') })
    } else throw new ProtocolConversionError('response.content', '无法编码的响应内容类型')
  }
  const effectiveStop = response.stopReason === 'stop' && hasTool ? 'tool_calls' : response.stopReason
  return {
    id: response.id || `msg_${Date.now().toString(36)}`, type: 'message', role: 'assistant', model: response.model,
    content, stop_reason: stopReasonToAnthropic(effectiveStop), stop_sequence: null,
    usage: { input_tokens: response.usage.input, output_tokens: response.usage.output, ...(response.usage.cacheRead ? { cache_read_input_tokens: response.usage.cacheRead } : {}), ...(response.usage.cacheWrite ? { cache_creation_input_tokens: response.usage.cacheWrite } : {}) }
  }
}

function parseToolInput(argumentsText: string): unknown {
  return parseJsonObject(argumentsText, 'tool_call.arguments')
}

function encodeChatResponse(response: IRResponse): Record<string, unknown> {
  const normalizeId = createToolCallIdNormalizer('openai-chat')
  const calls = response.content.filter((part) => part.type === 'tool_call')
  const text = textOfParts(response.content)
  const prompt = usageTotal({ input: response.usage.input, output: 0, cacheRead: response.usage.cacheRead, cacheWrite: response.usage.cacheWrite })
  const effectiveStop = response.stopReason === 'stop' && calls.length ? 'tool_calls' : response.stopReason
  return {
    id: response.id || `chatcmpl_${Date.now().toString(36)}`, object: 'chat.completion', created: Math.floor(response.created / 1000),
    model: response.model,
    choices: [{
      index: 0, finish_reason: stopReasonToChat(effectiveStop),
      message: { role: 'assistant', content: text || (calls.length ? null : ''), ...(calls.length ? { tool_calls: calls.map((part) => {
        const wireId = normalizeId(part.id)
        if (wireId !== part.id) aliasThoughtSignature(part.id, wireId, part.name, part.arguments)
        return { id: wireId, type: 'function', function: { name: part.name, arguments: part.arguments || '{}' } }
      }) } : {}) }
    }],
    usage: { prompt_tokens: prompt, completion_tokens: response.usage.output, total_tokens: prompt + response.usage.output, ...(response.usage.cacheRead ? { prompt_tokens_details: { cached_tokens: response.usage.cacheRead } } : {}), ...(response.usage.reasoning ? { completion_tokens_details: { reasoning_tokens: response.usage.reasoning } } : {}) }
  }
}

function encodeResponsesResponse(response: IRResponse): Record<string, unknown> {
  const normalizeId = createToolCallIdNormalizer('openai-responses')
  const output: Record<string, unknown>[] = []
  const status = stopReasonToResponsesStatus(response.stopReason)
  for (const part of response.content) {
    if (part.type === 'text') output.push({ id: sanitizeResponseItemId('msg', response.id || 'out', output.length), type: 'message', status, role: 'assistant', content: [{ type: 'output_text', text: part.text, annotations: [] }] })
    else if (part.type === 'tool_call') {
      const callId = normalizeId(part.id)
      if (callId !== part.id) aliasThoughtSignature(part.id, callId, part.name, part.arguments)
      output.push({ id: sanitizeResponseItemId('fc', callId, output.length), type: 'function_call', status: 'completed', call_id: callId, name: part.name, ...(part.namespace ? { namespace: part.namespace } : {}), arguments: part.arguments || '{}' })
    } else throw new ProtocolConversionError('response.content', '无法编码的助手内容')
  }
  const prompt = usageTotal({ input: response.usage.input, output: 0, cacheRead: response.usage.cacheRead, cacheWrite: response.usage.cacheWrite })
  return {
    id: response.id || `resp_${Date.now().toString(36)}`, object: 'response', created_at: Math.floor(response.created / 1000), status, model: response.model,
    output, ...(status === 'incomplete' ? { incomplete_details: { reason: response.stopReason === 'content_filter' ? 'content_filter' : 'max_output_tokens' } } : {}),
    usage: { input_tokens: prompt, output_tokens: response.usage.output, total_tokens: prompt + response.usage.output, ...(response.usage.cacheRead ? { input_tokens_details: { cached_tokens: response.usage.cacheRead } } : {}), ...(response.usage.reasoning ? { output_tokens_details: { reasoning_tokens: response.usage.reasoning } } : {}) }
  }
}

function encodeGeminiResponse(response: IRResponse): Record<string, unknown> {
  const parts: Record<string, unknown>[] = []
  for (const part of response.content) {
    if (part.type === 'text') parts.push({ text: part.text })
    else if (part.type === 'tool_call') parts.push({ functionCall: { id: part.id, name: part.name, args: parseJsonObject(part.arguments || '{}', 'tool_call.arguments') } })
    else throw new ProtocolConversionError('response.content', '无法编码的助手内容')
  }
  const prompt = usageTotal({ input: response.usage.input, output: 0, cacheRead: response.usage.cacheRead, cacheWrite: response.usage.cacheWrite })
  return {
    candidates: [{ content: { role: 'model', parts }, index: 0, finishReason: stopReasonToGemini(response.stopReason) }],
    ...(response.id ? { responseId: response.id } : {}),
    modelVersion: response.model,
    usageMetadata: { promptTokenCount: prompt, candidatesTokenCount: Math.max(0, response.usage.output - (response.usage.reasoning || 0)), totalTokenCount: prompt + response.usage.output, ...(response.usage.cacheRead ? { cachedContentTokenCount: response.usage.cacheRead } : {}), ...(response.usage.reasoning ? { thoughtsTokenCount: response.usage.reasoning } : {}) }
  }
}

/* ------------------------------------------------------------------ */
/* 错误转换                                                            */
/* ------------------------------------------------------------------ */

export function decodeError(_protocol: ApiProtocol, status: number, raw: Buffer, _contentType: string, redactMessage?: ErrorMessageRedactor): IRError {
  const text = raw.toString('utf8')
  try {
    const error = upstreamErrorDetail(JSON.parse(text), '', true, { redactMessage })
    if (error) return error
  } catch { /* 非 JSON 错误正文按文本返回 */ }
  return { message: boundedErrorMessage(text.trim() || `上游返回 HTTP ${status}`, redactMessage, true) }
}

export function encodeErrorBody(protocol: ApiProtocol, status: number, error: IRError): Record<string, unknown> {
  const message = error.message || `上游返回 HTTP ${status}`
  const type = errorType(error, status)
  if (protocol === 'anthropic') {
    return {
      type: 'error',
      error: {
        type: error.type || (status >= 500 ? 'api_error' : type),
        message,
        ...(error.code ? { code: error.code } : {}),
        ...(error.status !== undefined ? { status: error.status } : {})
      }
    }
  }
  if (protocol === 'gemini') return { error: { code: status, message, status: googleErrorStatus(error, status) } }
  return { error: { message, type, code: error.code || String(status), param: null, ...(error.status !== undefined ? { status: error.status } : {}) } }
}

export function emptyIRUsage(): IRUsage { return emptyUsage() }
