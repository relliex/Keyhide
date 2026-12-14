import { decodeReasoning, encodeReasoning } from './reasoning'
import type { ApiProtocol } from '../../shared/types'
import {
  GEMINI_THOUGHT_SIGNATURE_SKIP,
  ProtocolConversionError, asArray, asRecord, createToolCallIdNormalizer, createToolNameMapper,
  generatedToolCallId, lookupThoughtSignature, normalizeToolArguments, optionalNumber, optionalString,
  parseDataUrl, parseJsonValue,
  type IRContent, type IRMessage, type IRPart, type IRRequest, type IRResponseFormat, type IRTool, type IRToolChoice,
  type ToolNameMapper
} from './ir'

/* ------------------------------------------------------------------ */
/* 下游请求 → 中间表示                                                 */
/* ------------------------------------------------------------------ */

function rejectFields(body: Record<string, unknown>, fields: string[], prefix = ''): void {
  for (const field of fields) if (body[field] !== undefined && body[field] !== null) {
    throw new ProtocolConversionError(prefix + field, '该控制项无法跨协议等价表达；请使用同协议接口')
  }
}

/** 缓存断点/TTL 仅优化前缀处理；验证后不写入 IR，也不承诺目标供应商的缓存命中。 */
function validateAnthropicCacheHint(block: Record<string, unknown>, field: string): void {
  if (block.cache_control === undefined || block.cache_control === null) return
  const hint = asRecord(block.cache_control, field)
  for (const key of Object.keys(hint)) if (key !== 'type' && key !== 'ttl') {
    throw new ProtocolConversionError(`${field}.${key}`, '未知缓存控制项无法跨协议等价表达；请使用同协议接口')
  }
  if (hint.type !== 'ephemeral') throw new ProtocolConversionError(`${field}.type`, '只支持 ephemeral 缓存优化提示')
  if (Object.hasOwn(hint, 'ttl') && hint.ttl !== '5m' && hint.ttl !== '1h') {
    throw new ProtocolConversionError(`${field}.ttl`, '缓存 TTL 必须是 5m 或 1h')
  }
}

function tokenLimit(value: unknown, field: string): number | undefined {
  const limit = optionalNumber(value, field, true)
  if (limit !== undefined && !Number.isSafeInteger(limit)) throw new ProtocolConversionError(field, '必须是正整数')
  return limit
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new ProtocolConversionError(field, '必须是布尔值')
  return value
}

function optionalVerbosity(value: unknown, field: string): 'low' | 'medium' | 'high' | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !['low', 'medium', 'high'].includes(value)) {
    throw new ProtocolConversionError(field, '必须是 low、medium 或 high')
  }
  return value as 'low' | 'medium' | 'high'
}

function normalizeToolSchema(value: unknown, field: string): Record<string, unknown> {
  const schema = asRecord(value ?? { type: 'object', properties: {} }, field)
  if (!Object.keys(schema).length) return { type: 'object', properties: {} }
  if (schema.type === undefined && schema.anyOf === undefined && schema.oneOf === undefined && schema.allOf === undefined && schema.$ref === undefined) {
    return { type: 'object', properties: {}, ...schema }
  }
  return schema
}

function stripSchemaMeta(schema: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(schema, '$schema') && !Object.hasOwn(schema, '$id')) return schema
  const copy = { ...schema }
  delete copy.$schema
  delete copy.$id
  return copy
}

export function decodeRequest(protocol: ApiProtocol, body: unknown, modelFromPath: string): IRRequest {
  const record = asRecord(body, 'body')
  const reasoning = decodeReasoning(protocol, record)
  const request = protocol === 'anthropic' ? decodeAnthropicRequest(body, modelFromPath)
    : protocol === 'openai-chat' ? decodeChatRequest(body, modelFromPath)
      : protocol === 'openai-responses' ? decodeResponsesRequest(body, modelFromPath) : decodeGeminiRequest(body, modelFromPath)
  return { ...request, reasoning }
}

function requestModel(body: Record<string, unknown>, fallback: string): string {
  const model = optionalString(body.model, 'model') || fallback
  if (!model) throw new ProtocolConversionError('model', '缺少模型名称')
  return model
}

function requestStream(body: Record<string, unknown>, fallback = false): boolean {
  return body.stream === true || fallback
}

function decodeAnthropicFormat(value: unknown, field: string): IRResponseFormat | undefined {
  if (value === undefined || value === null) return undefined
  const format = asRecord(value, field)
  if (format.type === 'text') return undefined
  if (format.type === 'json_object') return { type: 'json_object' }
  if (format.type === 'json_schema') {
    const schema = asRecord(format.schema, `${field}.schema`)
    return {
      type: 'json_schema',
      name: optionalString(format.name, `${field}.name`) || 'response',
      schema,
      strict: optionalBoolean(format.strict, `${field}.strict`)
    }
  }
  throw new ProtocolConversionError(`${field}.type`, '不支持的结构化输出格式')
}

function decodeAnthropicRequest(value: unknown, modelFromPath: string): IRRequest {
  const body = asRecord(value, 'body')
  rejectFields(body, ['container'])
  if (body.mcp_servers !== undefined && body.mcp_servers !== null) {
    const servers = asArray(body.mcp_servers, 'mcp_servers')
    if (servers.length > 0) throw new ProtocolConversionError('mcp_servers', '该控制项无法跨协议等价表达；请使用同协议接口')
  }
  validateAnthropicCacheHint(body, 'cache_control')
  const outputConfig = body.output_config == null ? undefined : asRecord(body.output_config, 'output_config')
  const responseFormat = decodeAnthropicFormat(outputConfig?.format ?? body.output_format, outputConfig?.format != null ? 'output_config.format' : 'output_format')
  const system: string[] = []
  if (body.system !== undefined && body.system !== null) {
    if (typeof body.system === 'string') system.push(body.system)
    else for (const block of asArray(body.system, 'system')) {
      const item = asRecord(block, 'system')
      validateAnthropicCacheHint(item, 'system.cache_control')
      if (item.type !== 'text' || typeof item.text !== 'string') throw new ProtocolConversionError('system', '只支持文本 system 内容')
      system.push(item.text)
    }
  }
  const messages: IRMessage[] = []
  for (const raw of asArray(body.messages, 'messages')) {
    const message = asRecord(raw, 'messages')
    const role = message.role
    if (role === 'system' || role === 'developer') {
      system.push(...systemText(message.content, 'messages.content'))
      continue
    }
    if (role === 'tool' || role === 'function') {
      const toolCallId = optionalString(message.tool_call_id, 'messages.tool_call_id')
      if (!toolCallId) throw new ProtocolConversionError('messages.tool_call_id', '工具结果缺少 tool_call_id')
      messages.push({ role: 'user', parts: [{ type: 'tool_result', toolCallId, content: resultContent(message.content, 'messages.content') }] })
      continue
    }
    if (role !== 'user' && role !== 'assistant') throw new ProtocolConversionError('messages.role', `只支持 user/assistant 角色，收到 ${String(role)}`)
    messages.push({ role, parts: anthropicContent(message.content) })
  }
  const tools = anthropicTools(body.tools)
  const { toolChoice, parallelToolCalls } = anthropicToolChoice(body.tool_choice)
  return {
    model: requestModel(body, modelFromPath), system, messages: cleanMessages(messages), tools,
    toolChoice, parallelToolCalls, responseFormat, stream: requestStream(body),
    maxTokens: tokenLimit(body.max_tokens, 'max_tokens'),
    temperature: optionalNumber(body.temperature, 'temperature'),
    topP: optionalNumber(body.top_p, 'top_p'),
    topK: optionalNumber(body.top_k, 'top_k'),
    stop: stopSequences(body.stop_sequences), controlFields: { topK: 'top_k', stop: 'stop_sequences' }
  }
}

/** system/developer 文本并入顶层 system；非文本不能静默丢弃。 */
function systemText(value: unknown, field: string): string[] {
  if (typeof value === 'string') return [value]
  const texts: string[] = []
  for (const raw of asArray(value, field)) {
    const block = asRecord(raw, field)
    validateAnthropicCacheHint(block, `${field}.cache_control`)
    if (block.type !== 'text') throw new ProtocolConversionError(field, 'system 指令无法传递非文本内容')
    if (typeof block.text !== 'string') throw new ProtocolConversionError(`${field}.text`, '必须是字符串')
    texts.push(block.text)
  }
  return texts
}

/** 清理真正空的消息；有意义但不支持的历史在解码或目标编码阶段拒绝。 */
function cleanMessages(messages: IRMessage[]): IRMessage[] {
  const result: IRMessage[] = []
  for (const message of messages) {
    const parts = message.parts.filter(part => part.type !== 'text' || part.text !== '')
    if (parts.length) result.push({ role: message.role, parts })
  }
  return result
}

/** Coalesce adjacent same-role IRMessages so target role-alternation invariants always hold. */
function mergeConsecutiveMessages(messages: IRMessage[]): IRMessage[] {
  const merged: IRMessage[] = []
  for (const message of cleanMessages(messages)) {
    const previous = merged[merged.length - 1]
    if (previous && previous.role === message.role) previous.parts.push(...message.parts)
    else merged.push({ role: message.role, parts: [...message.parts] })
  }
  return merged
}

function anthropicContent(value: unknown): IRPart[] {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  const parts: IRPart[] = []
  for (const raw of asArray(value, 'messages.content')) {
    const block = asRecord(raw, 'messages.content')
    validateAnthropicCacheHint(block, 'messages.content.cache_control')
    if (block.type === 'text') {
      if (typeof block.text !== 'string') throw new ProtocolConversionError('messages.content.text', '必须是字符串')
      parts.push({ type: 'text', text: block.text })
    } else if (block.type === 'image') {
      const source = asRecord(block.source, 'messages.content.image.source')
      if (source.type !== 'base64' || typeof source.data !== 'string' || typeof source.media_type !== 'string') {
        throw new ProtocolConversionError('messages.content.image', '只支持 base64 图片，不抓取外部图片 URL')
      }
      parts.push({ type: 'image', mediaType: source.media_type, data: source.data })
    } else if (block.type === 'tool_use') {
      const id = optionalString(block.id, 'tool_use.id')
      const name = optionalString(block.name, 'tool_use.name')
      if (!id || !name) throw new ProtocolConversionError('tool_use', '缺少 id 或 name')
      parts.push({ type: 'tool_call', id, name, arguments: JSON.stringify(asRecord(block.input ?? {}, 'tool_use.input')) })
    } else if (block.type === 'tool_result') {
      const toolCallId = optionalString(block.tool_use_id, 'tool_result.tool_use_id')
      if (!toolCallId) throw new ProtocolConversionError('tool_result', '缺少 tool_use_id')
      const isError = optionalBoolean(block.is_error, 'tool_result.is_error')
      parts.push({ type: 'tool_result', toolCallId, content: resultContent(block.content, 'tool_result.content'), ...(isError ? { isError: true } : {}) })
    } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      // Foreign provider thinking signatures are non-portable; strip during cross-protocol history decoding.
      continue
    } else if (block.type === 'server_tool_use' || block.type === 'web_search_tool_result' || block.type === 'mcp_tool_use' || block.type === 'mcp_tool_result') {
      throw new ProtocolConversionError('messages.content.type', `不能丢弃供应商历史块 ${String(block.type)}`)
    } else {
      throw new ProtocolConversionError('messages.content.type', `无法转换的内容类型 ${String(block.type)}`)
    }
  }
  return parts
}

function resultContent(value: unknown, field: string): IRContent[] {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  const parts: IRContent[] = []
  for (const raw of asArray(value, field)) {
    const block = asRecord(raw, field)
    validateAnthropicCacheHint(block, `${field}.cache_control`)
    if (block.type === 'text' && typeof block.text === 'string') parts.push({ type: 'text', text: block.text })
    else if (block.type === 'image') {
      const source = asRecord(block.source, `${field}.source`)
      if (source.type !== 'base64' || typeof source.data !== 'string' || typeof source.media_type !== 'string') throw new ProtocolConversionError(field, '只支持 base64 图片')
      parts.push({ type: 'image', mediaType: source.media_type, data: source.data })
    } else if (block.type === 'tool_reference') {
      const refName = optionalString(block.tool_name, `${field}.tool_name`) || optionalString(block.name, `${field}.name`) || 'unknown'
      parts.push({ type: 'text', text: `[tool_reference: ${refName}]` })
    } else throw new ProtocolConversionError(field, '只支持文本或 base64 图片')
  }
  return parts
}

function anthropicTools(value: unknown): IRTool[] {
  if (value === undefined || value === null) return []
  const tools: IRTool[] = []
  for (const raw of asArray(value, 'tools')) {
    const tool = asRecord(raw, 'tools')
    if (tool.type != null && tool.type !== 'custom') throw new ProtocolConversionError('tools.type', '跨协议只支持客户端 custom 函数工具')
    const strict = optionalBoolean(tool.strict, 'tools.strict')
    validateAnthropicCacheHint(tool, 'tools.cache_control')
    const name = optionalString(tool.name, 'tools.name')
    if (!name) throw new ProtocolConversionError('tools.name', '缺少名称')
    tools.push({
      name,
      description: optionalString(tool.description, 'tools.description') || '',
      parameters: normalizeToolSchema(tool.input_schema, 'tools.input_schema'),
      ...(strict !== undefined ? { strict } : {})
    })
  }
  return tools
}

function anthropicToolChoice(value: unknown): { toolChoice?: IRToolChoice; parallelToolCalls?: boolean } {
  if (value === undefined || value === null) return {}
  const choice = asRecord(value, 'tool_choice')
  const disableParallel = optionalBoolean(choice.disable_parallel_tool_use, 'tool_choice.disable_parallel_tool_use')
  const parallelToolCalls = disableParallel === undefined ? undefined : !disableParallel
  if (choice.type === 'auto') return { toolChoice: 'auto', parallelToolCalls }
  if (choice.type === 'any') return { toolChoice: 'required', parallelToolCalls }
  if (choice.type === 'none') return { toolChoice: 'none', parallelToolCalls }
  if (choice.type === 'tool') {
    const name = optionalString(choice.name, 'tool_choice.name')
    if (!name) throw new ProtocolConversionError('tool_choice.name', '缺少工具名称')
    return { toolChoice: { name }, parallelToolCalls }
  }
  throw new ProtocolConversionError('tool_choice.type', '不支持的工具选择方式')
}

function stopSequences(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return [value]
  return asArray(value, 'stop_sequences').map((item, index) => {
    if (typeof item !== 'string') throw new ProtocolConversionError(`stop_sequences.${index}`, '必须是字符串')
    return item
  })
}

function decodeOpenAIFormat(value: unknown, field: string, nestedJsonSchema: boolean): IRResponseFormat | undefined {
  if (value === undefined || value === null) return undefined
  const format = asRecord(value, field)
  if (format.type === 'text') return undefined
  if (format.type === 'json_object') return { type: 'json_object' }
  if (format.type === 'json_schema') {
    const spec = nestedJsonSchema ? asRecord(format.json_schema, `${field}.json_schema`) : format
    const schema = asRecord(spec.schema, `${field}.schema`)
    return {
      type: 'json_schema',
      name: optionalString(spec.name, `${field}.name`) || 'response',
      description: optionalString(spec.description, `${field}.description`),
      schema,
      strict: optionalBoolean(spec.strict, `${field}.strict`)
    }
  }
  throw new ProtocolConversionError(`${field}.type`, '不支持的结构化输出格式')
}

function decodeChatRequest(value: unknown, modelFromPath: string): IRRequest {
  const body = asRecord(value, 'body')
  rejectFields(body, ['prediction', 'functions', 'function_call'])
  if (body.n !== undefined && body.n !== null && body.n !== 1) throw new ProtocolConversionError('n', '跨协议只支持单个候选结果')
  if (body.audio !== undefined && body.audio !== null) throw new ProtocolConversionError('audio', '跨协议无法传递音频输出')
  if (body.modalities !== undefined && body.modalities !== null) {
    const modalities = asArray(body.modalities, 'modalities')
    if (modalities.some((item) => item !== 'text')) throw new ProtocolConversionError('modalities', '跨协议无法传递音频或多种模态输出')
  }
  if (body.web_search_options !== undefined && body.web_search_options !== null) throw new ProtocolConversionError('web_search_options', '跨协议无法传递供应商搜索工具')
  const responseFormat = decodeOpenAIFormat(body.response_format, 'response_format', true)
  const parallelToolCalls = optionalBoolean(body.parallel_tool_calls, 'parallel_tool_calls')
  const verbosity = optionalVerbosity(body.verbosity, 'verbosity')
  const rawMessages = asArray(body.messages, 'messages')
  const usedIds = new Set<string>()
  for (const raw of rawMessages) {
    const msg = asRecord(raw, 'messages')
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const rawCall of msg.tool_calls) {
        const call = asRecord(rawCall, 'tool_calls')
        if (typeof call.id === 'string' && call.id) usedIds.add(call.id)
      }
    }
  }
  const system: string[] = []
  const messages: IRMessage[] = []
  let lastAssistant: IRMessage | null = null
  for (const raw of rawMessages) {
    const message = asRecord(raw, 'messages')
    const role = message.role
    if (role === 'system' || role === 'developer') {
      for (const part of chatContent(message.content, 'system', false)) if (part.type === 'text') system.push(part.text)
      continue
    }
    if (role === 'tool' || role === 'function') {
      const toolCallId = optionalString(message.tool_call_id, 'messages.tool_call_id')
      if (!toolCallId) throw new ProtocolConversionError('messages.tool_call_id', '工具结果缺少 tool_call_id')
      const content = chatContent(message.content, 'messages.content', true).filter((part): part is IRContent => part.type === 'text' || part.type === 'image')
      messages.push({ role: 'user', parts: [{ type: 'tool_result', toolCallId, content: content.length ? content : [{ type: 'text', text: '' }] }] })
      lastAssistant = null
      continue
    }
    if (role !== 'user' && role !== 'assistant') throw new ProtocolConversionError('messages.role', `不支持的角色 ${String(role)}`)
    rejectFields(message, ['function_call', 'audio'], 'messages.')
    const parts = chatContent(message.content, 'messages.content', true)
    if (message.refusal != null) {
      if (role !== 'assistant') throw new ProtocolConversionError('messages.refusal', '只有 assistant 可以携带 refusal')
      parts.push({ type: 'text', text: optionalString(message.refusal, 'messages.refusal')! })
    }
    if (role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const rawCall of message.tool_calls) {
        const call = asRecord(rawCall, 'tool_calls')
        if (call.type != null && call.type !== '' && call.type !== 'function') throw new ProtocolConversionError('tool_calls.type', '只支持 function 工具')
        const fn = asRecord(call.function, 'tool_calls.function')
        const name = optionalString(fn.name, 'tool_calls.function.name')
        if (!name) throw new ProtocolConversionError('tool_calls.function.name', '缺少工具名称')
        const rawId = optionalString(call.id, 'tool_calls.id')
        const id = rawId || generatedToolCallId(usedIds)
        usedIds.add(id)
        const args = normalizeToolArguments(fn.arguments, 'tool_calls.function.arguments')
        parts.push({ type: 'tool_call', id, name, arguments: args })
      }
    }
    if (role === 'assistant' && lastAssistant) {
      lastAssistant.parts.push(...parts)
    } else {
      const messageItem: IRMessage = { role, parts }
      messages.push(messageItem)
      lastAssistant = role === 'assistant' ? messageItem : null
    }
  }
  let tools = chatTools(body.tools)
  const { toolChoice, allowedNames } = chatToolChoice(body.tool_choice)
  if (allowedNames) tools = tools.filter((tool) => allowedNames.has(tool.name))
  return {
    model: requestModel(body, modelFromPath), system, messages: cleanMessages(messages), tools,
    toolChoice, parallelToolCalls, responseFormat, verbosity, stream: requestStream(body),
    maxTokens: tokenLimit(body.max_completion_tokens ?? body.max_tokens, 'max_tokens'),
    temperature: optionalNumber(body.temperature, 'temperature'),
    topP: optionalNumber(body.top_p, 'top_p'),
    stop: stopSequences(body.stop), controlFields: { stop: 'stop' }
  }
}

function chatContent(value: unknown, field: string, allowImages: boolean): IRPart[] {
  if (value === null || value === undefined) return []
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  if (!Array.isArray(value)) throw new ProtocolConversionError(field, '必须是字符串或内容数组')
  const parts: IRPart[] = []
  for (const raw of value) {
    const part = typeof raw === 'string' ? { type: 'text', text: raw } : asRecord(raw, field)
    if (part.type === 'text') {
      if (typeof part.text !== 'string') throw new ProtocolConversionError(`${field}.text`, '必须是字符串')
      parts.push({ type: 'text', text: part.text })
    } else if (part.type === 'image_url') {
      if (!allowImages) throw new ProtocolConversionError(field, '该角色不支持图片内容')
      const url = typeof part.image_url === 'string' ? part.image_url : asRecord(part.image_url, `${field}.image_url`).url
      if (typeof url !== 'string') throw new ProtocolConversionError(`${field}.image_url.url`, '缺少图片地址')
      let detail: 'low' | 'high' | undefined
      if (part.image_url && typeof part.image_url === 'object') {
        const image = asRecord(part.image_url, `${field}.image_url`)
        if (image.detail === 'low' || image.detail === 'high') detail = image.detail
        else if (image.detail != null && image.detail !== 'auto') throw new ProtocolConversionError(`${field}.image_url.detail`, '不支持的图片分辨率选项')
      }
      const decoded = parseDataUrl(url, `${field}.image_url`)
      parts.push({ type: 'image', mediaType: decoded.mediaType, data: decoded.data, ...(detail ? { detail } : {}) })
    } else if (part.type === 'refusal' && typeof part.refusal === 'string') {
      parts.push({ type: 'text', text: part.refusal })
    } else {
      throw new ProtocolConversionError(`${field}.type`, `无法转换的内容类型 ${String(part.type)}`)
    }
  }
  return parts
}

function chatTools(value: unknown): IRTool[] {
  if (value === undefined || value === null) return []
  const tools: IRTool[] = []
  for (const raw of asArray(value, 'tools')) {
    const tool = asRecord(raw, 'tools')
    if (tool.type !== 'function') throw new ProtocolConversionError('tools.type', '跨协议只支持 function 工具')
    const fn = asRecord(tool.function, 'tools.function')
    const strict = optionalBoolean(fn.strict, 'tools.function.strict')
    const name = optionalString(fn.name, 'tools.function.name')
    if (!name) throw new ProtocolConversionError('tools.function.name', '缺少工具名称')
    tools.push({
      name,
      description: optionalString(fn.description, 'tools.function.description') || '',
      parameters: normalizeToolSchema(fn.parameters, 'tools.function.parameters'),
      ...(strict !== undefined ? { strict } : {})
    })
  }
  return tools
}

function chatToolChoice(value: unknown): { toolChoice?: IRToolChoice; allowedNames?: Set<string> } {
  if (value === undefined || value === null) return {}
  if (typeof value === 'string') {
    if (value === 'auto' || value === 'none' || value === 'required') return { toolChoice: value }
    throw new ProtocolConversionError('tool_choice', '不支持的工具选择方式')
  }
  const choice = asRecord(value, 'tool_choice')
  if (choice.type === 'function') {
    const fn = asRecord(choice.function, 'tool_choice.function')
    const name = optionalString(fn.name, 'tool_choice.function.name')
    if (!name) throw new ProtocolConversionError('tool_choice.function.name', '缺少工具名称')
    return { toolChoice: { name } }
  }
  if (choice.type === 'allowed_tools') {
    const spec = asRecord(choice.allowed_tools ?? choice, 'tool_choice.allowed_tools')
    const mode = spec.mode === 'required' ? 'required' : 'auto'
    const names = new Set<string>()
    for (const raw of asArray(spec.tools ?? [], 'tool_choice.allowed_tools.tools')) {
      const item = asRecord(raw, 'tool_choice.allowed_tools.tools')
      const fnName = item.type === 'function' ? optionalString(asRecord(item.function ?? item, 'tool_choice.allowed_tools').name, 'tool_choice.allowed_tools.name') : undefined
      if (fnName) names.add(fnName)
    }
    return { toolChoice: names.size === 1 && mode === 'required' ? { name: [...names][0] } : mode, allowedNames: names.size ? names : undefined }
  }
  throw new ProtocolConversionError('tool_choice.type', '不支持的工具选择方式')
}

function decodeResponsesRequest(value: unknown, modelFromPath: string): IRRequest {
  const body = asRecord(value, 'body')
  if (body.input === undefined && body.messages !== undefined) throw new ProtocolConversionError('messages', 'Responses 接口应使用 input 而非 messages')
  rejectFields(body, ['prompt', 'stop'])
  if (body.previous_response_id !== undefined && body.previous_response_id !== null) throw new ProtocolConversionError('previous_response_id', '跨协议不支持服务端会话续接')
  if (body.background === true) throw new ProtocolConversionError('background', '跨协议不支持后台任务')
  if (body.conversation !== undefined && body.conversation !== null) throw new ProtocolConversionError('conversation', '跨协议不支持服务端会话对象')
  let responseFormat: IRResponseFormat | undefined
  let verbosity: 'low' | 'medium' | 'high' | undefined
  if (body.text !== undefined && body.text !== null) {
    const text = asRecord(body.text, 'text')
    verbosity = optionalVerbosity(text.verbosity, 'text.verbosity')
    responseFormat = decodeOpenAIFormat(text.format, 'text.format', false)
  }
  const parallelToolCalls = optionalBoolean(body.parallel_tool_calls, 'parallel_tool_calls')
  const system: string[] = []
  if (typeof body.instructions === 'string') system.push(body.instructions)
  else if (body.instructions !== undefined && body.instructions !== null) throw new ProtocolConversionError('instructions', '必须是字符串')
  const messages: IRMessage[] = []
  if (typeof body.input === 'string') {
    messages.push({ role: 'user', parts: [{ type: 'text', text: body.input }] })
  } else if (body.input !== undefined && body.input !== null) {
    for (const raw of asArray(body.input, 'input')) {
      const item = asRecord(raw, 'input')
      const itemType = item.type === undefined ? 'message' : item.type
      if (itemType === 'message') {
        const role = item.role
        if (role === 'system' || role === 'developer') {
          for (const part of responsesContent(item.content, 'input.content', false)) if (part.type === 'text') system.push(part.text)
          continue
        }
        if (role !== 'user' && role !== 'assistant') throw new ProtocolConversionError('input.role', `不支持的角色 ${String(role)}`)
        const parts = responsesContent(item.content, 'input.content', true)
        const previous = messages[messages.length - 1]
        if (role === 'assistant' && previous?.role === 'assistant') previous.parts.push(...parts)
        else messages.push({ role, parts })
      } else if (itemType === 'reasoning') {
        // Foreign reasoning items cannot be replayed across providers; strip cleanly in cross-protocol history.
        continue
      } else if (itemType === 'item_reference' || itemType === 'compaction' || itemType === 'compaction_summary') {
        throw new ProtocolConversionError('input.type', `不能丢弃服务端状态项 ${String(itemType)}`)
      } else if (itemType === 'function_call') {
        const callId = optionalString(item.call_id, 'input.call_id')
        const name = optionalString(item.name, 'input.name')
        if (!callId || !name) throw new ProtocolConversionError('input.function_call', '缺少 call_id 或 name')
        const part: IRPart = { type: 'tool_call', id: callId, name, arguments: normalizeToolArguments(item.arguments, 'input.function_call.arguments') }
        const previous = messages[messages.length - 1]
        if (previous?.role === 'assistant') previous.parts.push(part)
        else messages.push({ role: 'assistant', parts: [part] })
      } else if (itemType === 'function_call_output') {
        const callId = optionalString(item.call_id, 'input.call_id')
        if (!callId) throw new ProtocolConversionError('input.function_call_output', '缺少 call_id')
        messages.push({ role: 'user', parts: [{ type: 'tool_result', toolCallId: callId, content: responsesOutputContent(item.output) }] })
      } else {
        throw new ProtocolConversionError('input.type', `无法转换的输入项 ${String(item.type)}`)
      }
    }
  }
  let tools = responsesTools(body.tools)
  const { toolChoice, allowedNames } = responsesToolChoice(body.tool_choice)
  if (allowedNames) tools = tools.filter((tool) => allowedNames.has(tool.name))
  return {
    model: requestModel(body, modelFromPath), system, messages: cleanMessages(messages),
    tools, toolChoice, parallelToolCalls, responseFormat, verbosity,
    stream: requestStream(body),
    maxTokens: tokenLimit(body.max_output_tokens, 'max_output_tokens'),
    temperature: optionalNumber(body.temperature, 'temperature'),
    topP: optionalNumber(body.top_p, 'top_p'),
    stop: undefined
  }
}

function responsesContent(value: unknown, field: string, allowImages: boolean): IRPart[] {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  const parts: IRPart[] = []
  for (const raw of asArray(value, field)) {
    const part = asRecord(raw, field)
    if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
      if (typeof part.text !== 'string') throw new ProtocolConversionError(`${field}.text`, '必须是字符串')
      parts.push({ type: 'text', text: part.text })
    } else if (part.type === 'refusal') {
      const refusal = optionalString(part.refusal, `${field}.refusal`) ?? optionalString(part.text, `${field}.text`)
      if (refusal === undefined) throw new ProtocolConversionError(`${field}.refusal`, '必须是字符串')
      parts.push({ type: 'text', text: refusal })
    } else if (part.type === 'input_image') {
      let detail: 'low' | 'high' | undefined
      if (part.detail === 'low' || part.detail === 'high') detail = part.detail
      else if (part.detail != null && part.detail !== 'auto') throw new ProtocolConversionError(`${field}.detail`, '不支持的图片分辨率选项')
      if (!allowImages) throw new ProtocolConversionError(field, '该角色不支持图片内容')
      const url = typeof part.image_url === 'string' ? part.image_url
        : part.image_url && typeof part.image_url === 'object' && typeof (part.image_url as Record<string, unknown>).url === 'string' ? (part.image_url as Record<string, unknown>).url as string
          : undefined
      if (!url) throw new ProtocolConversionError(`${field}.image_url`, '只支持 data URL 图片')
      const decoded = parseDataUrl(url, `${field}.image_url`)
      parts.push({ type: 'image', mediaType: decoded.mediaType, data: decoded.data, ...(detail ? { detail } : {}) })
    } else {
      throw new ProtocolConversionError(`${field}.type`, `无法转换的内容类型 ${String(part.type)}`)
    }
  }
  return parts
}

function responsesOutputContent(value: unknown): IRContent[] {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  if (Array.isArray(value)) return responsesContent(value, 'input.function_call_output.output', true) as IRContent[]
  throw new ProtocolConversionError('input.function_call_output.output', '必须是字符串或内容数组')
}

function responsesTools(value: unknown): IRTool[] {
  if (value === undefined || value === null) return []
  const tools: IRTool[] = []
  for (const raw of asArray(value, 'tools')) {
    const tool = asRecord(raw, 'tools')
    if (tool.type !== 'function') throw new ProtocolConversionError('tools.type', '跨协议只支持 function 工具')
    const strict = optionalBoolean(tool.strict, 'tools.strict')
    const name = optionalString(tool.name, 'tools.name')
    if (!name) throw new ProtocolConversionError('tools.name', '缺少工具名称')
    tools.push({
      name,
      description: optionalString(tool.description, 'tools.description') || '',
      parameters: normalizeToolSchema(tool.parameters, 'tools.parameters'),
      ...(strict !== undefined ? { strict } : {})
    })
  }
  return tools
}

function responsesToolChoice(value: unknown): { toolChoice?: IRToolChoice; allowedNames?: Set<string> } {
  if (value === undefined || value === null) return {}
  if (typeof value === 'string') {
    if (value === 'auto' || value === 'none' || value === 'required') return { toolChoice: value }
    throw new ProtocolConversionError('tool_choice', '不支持的工具选择方式')
  }
  const choice = asRecord(value, 'tool_choice')
  if (choice.type === 'function') {
    const name = optionalString(choice.name, 'tool_choice.name')
    if (!name) throw new ProtocolConversionError('tool_choice.name', '缺少工具名称')
    return { toolChoice: { name } }
  }
  if (choice.type === 'allowed_tools') {
    const mode = choice.mode === 'required' ? 'required' : 'auto'
    const names = new Set<string>()
    for (const raw of asArray(choice.tools ?? [], 'tool_choice.tools')) {
      const item = asRecord(raw, 'tool_choice.tools')
      if (item.type === 'function' && typeof item.name === 'string' && item.name) names.add(item.name)
    }
    return { toolChoice: names.size === 1 && mode === 'required' ? { name: [...names][0] } : mode, allowedNames: names.size ? names : undefined }
  }
  throw new ProtocolConversionError('tool_choice.type', '不支持的工具选择方式')
}

function decodeGeminiRequest(value: unknown, modelFromPath: string): IRRequest {
  const body = asRecord(value, 'body')
  const cachedContent = body.cachedContent ?? body.cached_content
  if (cachedContent !== undefined && cachedContent !== null) throw new ProtocolConversionError('cachedContent', '跨协议不支持缓存内容引用')
  const rawGenConfig = body.generationConfig ?? body.generation_config
  const config = rawGenConfig == null ? {} : asRecord(rawGenConfig, 'generationConfig')
  let responseFormat: IRResponseFormat | undefined
  if (rawGenConfig != null) {
    rejectFields(config, ['speechConfig', 'speech_config', 'audioTimestamp', 'audio_timestamp'], 'generationConfig.')
    const modalities = config.responseModalities ?? config.response_modalities
    if (modalities != null) {
      const list = asArray(modalities, 'generationConfig.responseModalities')
      if (list.some((item) => String(item).toUpperCase() !== 'TEXT')) throw new ProtocolConversionError('generationConfig.responseModalities', '跨协议无法传递音频或多种模态输出')
    }
    const candidateCount = config.candidateCount ?? config.candidate_count
    if (candidateCount != null && candidateCount !== 1) throw new ProtocolConversionError('generationConfig.candidateCount', '跨协议只支持单个候选结果')
    const mimeType = optionalString(config.responseMimeType ?? config.response_mime_type, 'generationConfig.responseMimeType')
    const rawJsonSchema = config.responseJsonSchema ?? config.response_json_schema
    const rawNativeSchema = config.responseSchema ?? config.response_schema
    if (rawJsonSchema != null || rawNativeSchema != null) {
      const schema = rawJsonSchema != null ? asRecord(rawJsonSchema, 'generationConfig.responseJsonSchema') : geminiSchema(rawNativeSchema, 'generationConfig.responseSchema')
      responseFormat = { type: 'json_schema', name: 'response', schema }
    } else if (mimeType === 'application/json') {
      responseFormat = { type: 'json_object' }
    } else if (mimeType != null && mimeType !== 'text/plain') {
      throw new ProtocolConversionError('generationConfig.responseMimeType', `跨协议不支持结构化输出 MIME 类型 ${mimeType}`)
    }
  }
  const system: string[] = []
  const rawSys = body.systemInstruction ?? body.system_instruction
  if (rawSys != null) {
    const instruction = asRecord(rawSys, 'systemInstruction')
    for (const part of geminiParts(instruction.parts ?? [], 'systemInstruction.parts', false)) if (part.type === 'text') system.push(part.text)
  }
  const messages: IRMessage[] = []
  const callIds = new Map<string, string[]>()
  const pendingIds = new Map<string, { name: string; explicit: boolean }>()
  const usedIds = new Set<string>()
  const contents = asArray(body.contents, 'contents')
  for (const raw of contents) for (const rawPart of asArray(asRecord(raw, 'contents').parts ?? [], 'contents.parts')) {
    const part = asRecord(rawPart, 'contents.parts')
    const fnCall = part.functionCall ?? part.function_call
    if (fnCall != null) {
      const id = optionalString(asRecord(fnCall, 'functionCall').id, 'functionCall.id')
      if (id) {
        if (usedIds.has(id)) throw new ProtocolConversionError('functionCall.id', '重复工具调用 id')
        usedIds.add(id)
      }
    }
  }
  let callCounter = 0
  for (const raw of contents) {
    const content = asRecord(raw, 'contents')
    const role = content.role == null ? 'user' : content.role
    if (role !== 'user' && role !== 'model') throw new ProtocolConversionError('contents.role', '只支持 user/model 角色')
    const parts: IRPart[] = []
    for (const rawPart of asArray(content.parts ?? [], 'contents.parts')) {
      const part = asRecord(rawPart, 'contents.parts')
      if (part.thought != null && typeof part.thought !== 'boolean') throw new ProtocolConversionError('contents.parts.thought', '必须是布尔值')
      if (part.thought === true) continue
      const inlineData = part.inlineData ?? part.inline_data
      const fnCall = part.functionCall ?? part.function_call
      const fnResp = part.functionResponse ?? part.function_response
      const fileData = part.fileData ?? part.file_data
      const executableCode = part.executableCode ?? part.executable_code
      const codeExecutionResult = part.codeExecutionResult ?? part.code_execution_result
      if (fileData != null || executableCode != null || codeExecutionResult != null) {
        throw new ProtocolConversionError('contents.parts', '跨协议无法传递文件、代码执行或供应商内置内容')
      }
      let handled = false
      if (part.text != null) {
        if (typeof part.text !== 'string') throw new ProtocolConversionError('contents.parts.text', '必须是字符串')
        if (part.text) parts.push({ type: 'text', text: part.text })
        handled = true
      }
      if (inlineData != null) {
        const data = asRecord(inlineData, 'contents.parts.inlineData')
        const mimeType = data.mimeType ?? data.mime_type
        if (typeof data.data !== 'string' || typeof mimeType !== 'string' || !mimeType.startsWith('image/')) throw new ProtocolConversionError('contents.parts.inlineData', '只支持 base64 图片')
        parts.push({ type: 'image', mediaType: mimeType, data: data.data })
        handled = true
      }
      if (fnCall != null) {
        const call = asRecord(fnCall, 'contents.parts.functionCall')
        const name = optionalString(call.name, 'functionCall.name')
        if (!name) throw new ProtocolConversionError('functionCall.name', '缺少工具名称')
        const explicitId = optionalString(call.id, 'functionCall.id')
        let id = explicitId
        if (!id) {
          do { id = `keyhide_call_${++callCounter}` } while (usedIds.has(id))
          usedIds.add(id)
        }
        if (pendingIds.has(id)) throw new ProtocolConversionError('functionCall.id', '重复工具调用 id')
        pendingIds.set(id, { name, explicit: !!explicitId })
        const queue = callIds.get(name) || []
        queue.push(id)
        callIds.set(name, queue)
        parts.push({ type: 'tool_call', id, name, arguments: JSON.stringify(asRecord(call.args ?? {}, 'functionCall.args')) })
        handled = true
      }
      if (fnResp != null) {
        const result = asRecord(fnResp, 'contents.parts.functionResponse')
        const name = optionalString(result.name, 'functionResponse.name')
        if (!name) throw new ProtocolConversionError('functionResponse.name', '缺少工具名称')
        const rawResp = result.response
        const isError = rawResp != null && typeof rawResp === 'object' && !Array.isArray(rawResp) && Object.hasOwn(rawResp, 'error') && !Object.hasOwn(rawResp, 'result')
        const text = rawResp === undefined || rawResp === null ? '' : typeof rawResp === 'string' ? rawResp : JSON.stringify(rawResp)
        const resultParts: IRContent[] = text ? [{ type: 'text', text }] : []
        for (const nested of asArray(result.parts ?? [], 'functionResponse.parts')) {
          const item = asRecord(nested, 'functionResponse.parts')
          const nestedInline = item.inlineData ?? item.inline_data
          if (nestedInline == null || Object.keys(item).some((key) => key !== 'inlineData' && key !== 'inline_data')) {
            throw new ProtocolConversionError('functionResponse.parts', '只支持 base64 图片工具结果')
          }
          const data = asRecord(nestedInline, 'functionResponse.parts.inlineData')
          const mimeType = data.mimeType ?? data.mime_type
          if (typeof data.data !== 'string' || typeof mimeType !== 'string' || !mimeType.startsWith('image/')) throw new ProtocolConversionError('functionResponse.parts.inlineData', '只支持 base64 图片')
          resultParts.push({ type: 'image', mediaType: mimeType, data: data.data })
        }
        const queue = callIds.get(name)
        const explicitId = optionalString(result.id, 'functionResponse.id')
        let matchedId: string | undefined
        if (explicitId) {
          const pending = pendingIds.get(explicitId)
          if (!pending || pending.name !== name) throw new ProtocolConversionError('functionResponse.id', 'id 与未完成工具调用不匹配')
          matchedId = explicitId
        } else {
          // Standard Gemini clients often omit functionResponse.id even when echoing functionCall.id; match FIFO by function name.
          matchedId = queue?.[0]
        }
        if (!matchedId) throw new ProtocolConversionError('functionResponse', '没有匹配的工具调用')
        pendingIds.delete(matchedId)
        if (queue) {
          const pos = queue.indexOf(matchedId)
          if (pos >= 0) queue.splice(pos, 1)
        }
        parts.push({ type: 'tool_result', toolCallId: matchedId, name, content: resultParts, ...(isError ? { isError: true } : {}) })
        handled = true
      }
      if (!handled) {
        if (part.thoughtSignature != null || part.thought_signature != null || Object.keys(part).every((key) => part[key] == null || key === 'thought')) continue
        throw new ProtocolConversionError('contents.parts', '无法识别的内容块')
      }
    }
    messages.push({ role: role === 'model' ? 'assistant' : 'user', parts })
  }
  let tools = geminiTools(body.tools)
  const { toolChoice, allowedNames } = geminiToolChoice(body.toolConfig ?? body.tool_config)
  if (allowedNames) tools = tools.filter((tool) => allowedNames.has(tool.name))
  return {
    model: requestModel(body, modelFromPath), system, messages: cleanMessages(messages),
    tools, toolChoice, responseFormat,
    stream: requestStream(body),
    maxTokens: tokenLimit(config.maxOutputTokens ?? config.max_output_tokens, 'generationConfig.maxOutputTokens'),
    temperature: optionalNumber(config.temperature, 'generationConfig.temperature'),
    topP: optionalNumber(config.topP ?? config.top_p, 'generationConfig.topP'),
    topK: optionalNumber(config.topK ?? config.top_k, 'generationConfig.topK'),
    stop: stopSequences(config.stopSequences ?? config.stop_sequences), controlFields: { topK: 'generationConfig.topK', stop: 'generationConfig.stopSequences' }
  }
}

function geminiParts(value: unknown, field: string, allowImages: boolean): IRPart[] {
  const parts: IRPart[] = []
  for (const raw of asArray(value, field)) {
    const part = asRecord(raw, field)
    const inlineData = part.inlineData ?? part.inline_data
    if (part.text != null) {
      if (typeof part.text !== 'string') throw new ProtocolConversionError(`${field}.text`, '必须是字符串')
      parts.push({ type: 'text', text: part.text })
    } else if (inlineData != null && allowImages) {
      const data = asRecord(inlineData, `${field}.inlineData`)
      const mimeType = data.mimeType ?? data.mime_type
      if (typeof data.data !== 'string' || typeof mimeType !== 'string' || !mimeType.startsWith('image/')) throw new ProtocolConversionError(field, '只支持 base64 图片')
      parts.push({ type: 'image', mediaType: mimeType, data: data.data })
    } else {
      throw new ProtocolConversionError(field, 'system 指令只支持文本')
    }
  }
  return parts
}

function geminiSchema(value: unknown, field: string, depth = 0): Record<string, unknown> {
  if (depth > 64) throw new ProtocolConversionError(field, 'schema 嵌套超过转换上限')
  const schema = { ...asRecord(value, field) }
  delete schema.propertyOrdering
  if (typeof schema.type === 'string') {
    const type = schema.type.toLowerCase()
    if (type === 'type_unspecified') delete schema.type
    else if (!['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'].includes(type)) throw new ProtocolConversionError(field + '.type', '不支持的 schema 类型')
    else schema.type = type
  }
  for (const key of ['minItems', 'maxItems', 'minProperties', 'maxProperties', 'minLength', 'maxLength']) if (typeof schema[key] === 'string') {
    const num = Number(schema[key])
    if (!/^\d+$/.test(schema[key] as string) || !Number.isSafeInteger(num)) throw new ProtocolConversionError(field + '.' + key, 'schema 边界必须是非负整数')
    schema[key] = num
  }
  if (schema.properties != null) schema.properties = Object.fromEntries(Object.entries(asRecord(schema.properties, field + '.properties')).map(([key, entry]) => [key, geminiSchema(entry, `${field}.properties.${key}`, depth + 1)]))
  if (schema.items != null) schema.items = geminiSchema(schema.items, field + '.items', depth + 1)
  if (schema.prefixItems != null) schema.prefixItems = asArray(schema.prefixItems, field + '.prefixItems').map((entry, index) => geminiSchema(entry, `${field}.prefixItems.${index}`, depth + 1))
  for (const unionKey of ['anyOf', 'oneOf', 'allOf']) {
    if (schema[unionKey] != null) schema[unionKey] = asArray(schema[unionKey], `${field}.${unionKey}`).map((entry, index) => geminiSchema(entry, `${field}.${unionKey}.${index}`, depth + 1))
  }
  if (schema.not != null) schema.not = geminiSchema(schema.not, `${field}.not`, depth + 1)
  if (schema.additionalProperties != null && typeof schema.additionalProperties === 'object' && !Array.isArray(schema.additionalProperties)) {
    schema.additionalProperties = geminiSchema(schema.additionalProperties, `${field}.additionalProperties`, depth + 1)
  }
  for (const defKey of ['$defs', 'definitions']) {
    if (schema[defKey] != null) schema[defKey] = Object.fromEntries(Object.entries(asRecord(schema[defKey], `${field}.${defKey}`)).map(([key, entry]) => [key, geminiSchema(entry, `${field}.${defKey}.${key}`, depth + 1)]))
  }
  if (schema.format === 'enum') delete schema.format
  const nullable = schema.nullable
  delete schema.nullable
  if (nullable != null && typeof nullable !== 'boolean') throw new ProtocolConversionError(field + '.nullable', '必须是布尔值')
  return nullable ? { anyOf: [schema, { type: 'null' }] } : schema
}

function geminiTools(value: unknown): IRTool[] {
  if (value === undefined || value === null) return []
  const tools: IRTool[] = []
  for (const raw of asArray(value, 'tools')) {
    const tool = asRecord(raw, 'tools')
    for (const key of Object.keys(tool)) if (key !== 'functionDeclarations' && key !== 'function_declarations' && tool[key] != null) {
      throw new ProtocolConversionError(`tools.${key}`, '跨协议只支持函数声明')
    }
    const decls = tool.functionDeclarations ?? tool.function_declarations
    if (decls == null) throw new ProtocolConversionError('tools', '跨协议只支持函数工具声明')
    for (const rawFn of asArray(decls, 'tools.functionDeclarations')) {
      const fn = asRecord(rawFn, 'functionDeclarations')
      if (fn.behavior != null && fn.behavior !== 'BLOCKING') throw new ProtocolConversionError('functionDeclarations.behavior', '跨协议只支持同步函数工具')
      const paramsJson = fn.parametersJsonSchema ?? fn.parameters_json_schema
      if (fn.parameters != null && paramsJson != null) throw new ProtocolConversionError('functionDeclarations.parameters', 'parameters 与 parametersJsonSchema 不能并存')
      const name = optionalString(fn.name, 'functionDeclarations.name')
      if (!name) throw new ProtocolConversionError('functionDeclarations.name', '缺少工具名称')
      const parameters = paramsJson != null
        ? normalizeToolSchema(paramsJson, 'functionDeclarations.parametersJsonSchema')
        : normalizeToolSchema(fn.parameters != null ? geminiSchema(fn.parameters, 'functionDeclarations.parameters') : undefined, 'functionDeclarations.parameters')
      tools.push({ name, description: optionalString(fn.description, 'functionDeclarations.description') || '', parameters })
    }
  }
  return tools
}

function geminiToolChoice(value: unknown): { toolChoice?: IRToolChoice; allowedNames?: Set<string> } {
  if (value === undefined || value === null) return {}
  const config = asRecord(value, 'toolConfig')
  rejectFields(config, ['retrievalConfig', 'retrieval_config'], 'toolConfig.')
  const rawCalling = config.functionCallingConfig ?? config.function_calling_config
  if (rawCalling == null) return {}
  const calling = asRecord(rawCalling, 'functionCallingConfig')
  const rawNames = calling.allowedFunctionNames ?? calling.allowed_function_names
  const names = rawNames == null ? undefined : asArray(rawNames, 'functionCallingConfig.allowedFunctionNames').map((entry, index) => {
    if (typeof entry !== 'string' || !entry) throw new ProtocolConversionError(`allowedFunctionNames.${index}`, '必须是字符串数组')
    return entry
  })
  const mode = calling.mode
  if (mode == null || mode === 'MODE_UNSPECIFIED' || mode === 'AUTO') {
    return { toolChoice: mode === 'AUTO' ? 'auto' : undefined, allowedNames: names?.length ? new Set(names) : undefined }
  }
  if (mode === 'NONE') return { toolChoice: 'none' }
  if (mode === 'ANY' || mode === 'VALIDATED') {
    if (names?.length === 1 && mode === 'ANY') return { toolChoice: { name: names[0] } }
    return { toolChoice: mode === 'ANY' ? 'required' : 'auto', allowedNames: names?.length ? new Set(names) : undefined }
  }
  throw new ProtocolConversionError('functionCallingConfig.mode', '不支持的工具选择方式')
}

/* ------------------------------------------------------------------ */
/* 中间表示 → 上游请求                                                 */
/* ------------------------------------------------------------------ */

function isOpenAIReasoningModel(model: string): boolean {
  return /^(?:o[134](?:-|$)|gpt-5(?:\.|[-_]|$)|codex)/i.test(model)
}

function collectToolNames(request: IRRequest): string[] {
  const names: string[] = []
  for (const tool of request.tools) names.push(tool.name)
  if (request.toolChoice && typeof request.toolChoice === 'object') names.push(request.toolChoice.name)
  for (const message of request.messages) {
    for (const part of message.parts) {
      if (part.type === 'tool_call') names.push(part.name)
      else if (part.type === 'tool_result' && part.name) names.push(part.name)
    }
  }
  return names
}

function formatErrorToolText(text: string): string {
  if (!text) return '[Tool Error]'
  return text.startsWith('[Tool Error]') ? text : `[Tool Error]\n${text}`
}

export function encodeRequest(protocol: ApiProtocol, request: IRRequest): Record<string, unknown> {
  return encodeRequestWithContext(protocol, request).body
}

export function encodeRequestWithContext(protocol: ApiProtocol, request: IRRequest): { body: Record<string, unknown>; toolNames: ToolNameMapper } {
  tokenLimit(request.maxTokens, 'max_tokens')
  if (request.stop?.length && protocol === 'openai-responses') throw new ProtocolConversionError(request.controlFields?.stop || 'stop', 'Responses 不支持停止序列')
  const toolNames = createToolNameMapper(protocol, collectToolNames(request))
  const normalizeId = createToolCallIdNormalizer(protocol)
  const normalizedMessages = mergeConsecutiveMessages(request.messages).map((message) => ({
    role: message.role,
    parts: message.parts.map((part): IRPart => {
      if (part.type === 'tool_call') {
        const args = normalizeToolArguments(part.arguments, 'tool_call.arguments')
        return { ...part, id: normalizeId(part.id), name: toolNames.toWire(part.name), arguments: args }
      }
      if (part.type === 'tool_result') {
        return { ...part, toolCallId: normalizeId(part.toolCallId), ...(part.name ? { name: toolNames.toWire(part.name) } : {}) }
      }
      return part
    })
  }))
  const normalizedTools = request.tools.map((tool) => ({ ...tool, name: toolNames.toWire(tool.name), parameters: normalizeToolSchema(tool.parameters, 'tools.parameters') }))
  const normalizedChoice: IRToolChoice | undefined = !normalizedTools.length
    ? undefined
    : request.toolChoice && typeof request.toolChoice === 'object'
      ? { name: toolNames.toWire(request.toolChoice.name) }
      : request.toolChoice
  const prepared: IRRequest = { ...request, messages: normalizedMessages, tools: normalizedTools, toolChoice: normalizedChoice }

  // Preserve original IDs/names for Gemini thoughtSignature lookup before wire rewriting.
  const originalCallLookup = new Map<string, { id: string; name: string; args: string }>()
  for (const message of request.messages) {
    for (const part of message.parts) {
      if (part.type === 'tool_call') {
        const args = normalizeToolArguments(part.arguments, 'tool_call.arguments')
        originalCallLookup.set(normalizeId(part.id), { id: part.id, name: part.name, args })
      }
    }
  }

  // Anthropic forbids thinking alongside forced tool_choice (any / tool); drop thinking on forced tool turns.
  const forcedToolChoice = normalizedChoice === 'required' || (typeof normalizedChoice === 'object' && normalizedChoice !== null)
  const effectiveReasoning = protocol === 'anthropic' && prepared.reasoning && prepared.reasoning.mode !== 'disabled' && forcedToolChoice
    ? undefined
    : prepared.reasoning

  let effectiveMaxTokens = prepared.maxTokens
  if (protocol === 'anthropic' && effectiveReasoning?.mode === 'enabled' && effectiveReasoning.budgetTokens !== undefined) {
    const budget = Math.max(1024, effectiveReasoning.budgetTokens)
    if (effectiveMaxTokens === undefined) effectiveMaxTokens = Math.max(8192, budget + 4096)
    else if (effectiveMaxTokens <= budget) {
      throw new ProtocolConversionError(effectiveReasoning.field, '思考预算必须小于实际 max_tokens；请配置更大的输出上限')
    }
  }

  const controls = encodeReasoning(protocol, effectiveReasoning, prepared.model)
  const anthropicThinkingActive = protocol === 'anthropic' && effectiveReasoning !== undefined && effectiveReasoning.mode !== 'disabled'
  const openaiReasoningActive = (protocol === 'openai-chat' || protocol === 'openai-responses') && effectiveReasoning !== undefined && effectiveReasoning.mode !== 'disabled' && isOpenAIReasoningModel(prepared.model)
  const adjusted: IRRequest = {
    ...prepared,
    maxTokens: effectiveMaxTokens,
    ...(anthropicThinkingActive ? { temperature: undefined, topK: undefined, topP: prepared.topP !== undefined && prepared.topP >= 0.95 ? prepared.topP : undefined } : {}),
    ...(openaiReasoningActive ? { temperature: undefined, topP: undefined } : {})
  }

  const body = protocol === 'anthropic' ? encodeAnthropicRequest(adjusted)
    : protocol === 'openai-chat' ? encodeChatRequest(adjusted, effectiveReasoning !== undefined && effectiveReasoning.mode !== 'disabled')
      : protocol === 'openai-responses' ? encodeResponsesRequest(adjusted)
        : encodeGeminiRequest(adjusted, originalCallLookup)

  if (protocol === 'gemini' && controls.generationConfig) {
    return {
      body: { ...body, ...controls, generationConfig: { ...asRecord(body.generationConfig ?? {}, 'generationConfig'), ...asRecord(controls.generationConfig, 'generationConfig') } },
      toolNames
    }
  }
  if (protocol === 'anthropic' && controls.output_config && body.output_config) {
    return {
      body: { ...body, ...controls, output_config: { ...asRecord(body.output_config, 'output_config'), ...asRecord(controls.output_config, 'output_config') } },
      toolNames
    }
  }
  return { body: { ...body, ...controls }, toolNames }
}

function encodeAnthropicRequest(request: IRRequest): Record<string, unknown> {
  const messages = request.messages.map((message) => ({ role: message.role, content: anthropicBlocks(message) })).filter((message) => message.content.length > 0)
  if (!messages.length) throw new ProtocolConversionError('messages', '缺少有效消息')
  if (messages[0].role !== 'user') messages.unshift({ role: 'user', content: [{ type: 'text', text: '.' }] })
  const body: Record<string, unknown> = {
    model: request.model,
    max_tokens: request.maxTokens ?? 8192,
    messages
  }
  if (request.system.length) body.system = request.system.join('\n\n')
  if (request.tools.length) {
    body.tools = request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
      ...(tool.strict === true ? { strict: true } : {})
    }))
    if (request.toolChoice !== undefined) {
      const choice = encodeAnthropicToolChoice(request.toolChoice)
      if (request.parallelToolCalls === false && request.toolChoice !== 'none') choice.disable_parallel_tool_use = true
      body.tool_choice = choice
    } else if (request.parallelToolCalls === false) {
      body.tool_choice = { type: 'auto', disable_parallel_tool_use: true }
    }
  }
  if (request.responseFormat && request.responseFormat.type !== 'text') {
    body.output_config = {
      format: {
        type: 'json_schema',
        schema: request.responseFormat.type === 'json_schema' && request.responseFormat.schema
          ? request.responseFormat.schema
          : { type: 'object', additionalProperties: true }
      }
    }
  }
  if (request.temperature !== undefined) body.temperature = request.temperature
  if (request.topP !== undefined) body.top_p = request.topP
  if (request.topK !== undefined) body.top_k = request.topK
  if (request.stop?.length) body.stop_sequences = request.stop
  body.stream = request.stream
  return body
}

function encodeAnthropicToolChoice(choice: IRToolChoice): Record<string, unknown> {
  if (choice === 'auto') return { type: 'auto' }
  if (choice === 'none') return { type: 'none' }
  if (choice === 'required') return { type: 'any' }
  return { type: 'tool', name: choice.name }
}

function anthropicBlocks(message: IRMessage): unknown[] {
  // Anthropic requires all tool_result blocks ahead of user text/image blocks in the same user turn.
  const ordered = message.role === 'user'
    ? [...message.parts.filter((part) => part.type === 'tool_result'), ...message.parts.filter((part) => part.type !== 'tool_result')]
    : message.parts
  const blocks: unknown[] = []
  for (const part of ordered) {
    if (part.type === 'text') {
      if (part.text) blocks.push({ type: 'text', text: part.text })
    } else if (part.type === 'image') {
      if (message.role === 'assistant') throw new ProtocolConversionError('messages.content.image', 'Anthropic 只支持 user 消息中的图片')
      blocks.push({ type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } })
    } else if (part.type === 'tool_call') {
      blocks.push({ type: 'tool_use', id: part.id, name: part.name, input: parseJsonValue(part.arguments || '{}', 'tool_call.arguments') })
    } else {
      const nonEmpty = part.content.filter((item) => item.type === 'image' || item.text !== '')
      const content = !nonEmpty.length ? ''
        : nonEmpty.length === 1 && nonEmpty[0].type === 'text' ? nonEmpty[0].text
          : nonEmpty.map((item) => item.type === 'text' ? { type: 'text', text: item.text } : { type: 'image', source: { type: 'base64', media_type: item.mediaType, data: item.data } })
      blocks.push({ type: 'tool_result', tool_use_id: part.toolCallId, content, ...(part.isError ? { is_error: true } : {}) })
    }
  }
  return blocks
}

function encodeChatRequest(request: IRRequest, hasReasoning: boolean): Record<string, unknown> {
  const messages: Record<string, unknown>[] = []
  if (request.system.length) messages.push({ role: 'system', content: request.system.join('\n\n') })
  for (const message of request.messages) {
    if (message.role === 'assistant') {
      const content = message.parts.filter((part) => part.type === 'text' || part.type === 'image')
      const calls = message.parts.filter((part) => part.type === 'tool_call')
      if (content.some((part) => part.type === 'image')) throw new ProtocolConversionError('messages.content.image', 'Chat Completions 不支持 assistant 图片')
      if (!content.length && !calls.length) continue
      const item: Record<string, unknown> = { role: 'assistant', content: content.length ? content.map((part) => part.type === 'text' ? part.text : '').join('') : null }
      if (calls.length) item.tool_calls = calls.map((part) => part.type === 'tool_call' ? { id: part.id, type: 'function', function: { name: part.name, arguments: part.arguments || '{}' } } : null).filter(Boolean)
      messages.push(item)
      continue
    }
    // OpenAI Chat requires every role:'tool' response to immediately follow assistant(tool_calls), ahead of any user text/images.
    const toolResults = message.parts.filter((part): part is Extract<IRPart, { type: 'tool_result' }> => part.type === 'tool_result')
    const userParts: IRPart[] = message.parts.filter((part) => part.type === 'text' || part.type === 'image')
    const toolImageFollowups: IRPart[] = []
    for (const part of toolResults) {
      const rawText = part.content.filter((item) => item.type === 'text').map((item) => item.text).join('')
      const images = part.content.filter((item): item is Extract<IRContent, { type: 'image' }> => item.type === 'image')
      let text = rawText
      if (images.length) {
        if (!text) text = '[Image tool result attached in following user message]'
        toolImageFollowups.push({ type: 'text', text: `[Image from tool_call_id=${part.toolCallId}]` }, ...images)
      }
      messages.push({ role: 'tool', tool_call_id: part.toolCallId, content: part.isError ? formatErrorToolText(text) : text })
    }
    const trailing = [...toolImageFollowups, ...userParts]
    if (trailing.length) {
      const singleText = trailing.length === 1 && trailing[0].type === 'text'
      if (singleText) {
        messages.push({ role: 'user', content: (trailing[0] as { text: string }).text })
      } else {
        const content = trailing.map((part) => part.type === 'text'
          ? { type: 'text', text: part.text }
          : part.type === 'image'
            ? { type: 'image_url', image_url: { url: `data:${part.mediaType};base64,${part.data}`, ...(part.detail ? { detail: part.detail } : {}) } }
            : null).filter(Boolean)
        messages.push({ role: 'user', content })
      }
    }
  }
  const body: Record<string, unknown> = { model: request.model, messages, stream: request.stream }
  if (request.stream) body.stream_options = { include_usage: true }
  if (request.maxTokens !== undefined) {
    if (hasReasoning || isOpenAIReasoningModel(request.model)) body.max_completion_tokens = request.maxTokens
    else body.max_tokens = request.maxTokens
  }
  if (request.temperature !== undefined) body.temperature = request.temperature
  if (request.topP !== undefined) body.top_p = request.topP
  if (request.stop?.length) body.stop = request.stop
  if (request.verbosity !== undefined) body.verbosity = request.verbosity
  if (request.responseFormat && request.responseFormat.type !== 'text') {
    body.response_format = request.responseFormat.type === 'json_object'
      ? { type: 'json_object' }
      : {
          type: 'json_schema',
          json_schema: {
            name: request.responseFormat.name || 'response',
            ...(request.responseFormat.description ? { description: request.responseFormat.description } : {}),
            schema: request.responseFormat.schema,
            ...(request.responseFormat.strict !== undefined ? { strict: request.responseFormat.strict } : {})
          }
        }
  }
  if (request.tools.length) {
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        ...(tool.strict === true ? { strict: true } : {})
      }
    }))
    if (request.toolChoice !== undefined) body.tool_choice = encodeChatToolChoice(request.toolChoice)
    if (request.parallelToolCalls !== undefined) body.parallel_tool_calls = request.parallelToolCalls
  }
  return body
}

function encodeChatToolChoice(choice: IRToolChoice): unknown {
  return typeof choice === 'string' ? choice : { type: 'function', function: { name: choice.name } }
}

function encodeResponsesRequest(request: IRRequest): Record<string, unknown> {
  const input: Record<string, unknown>[] = []
  for (const message of request.messages) {
    let pending: IRPart[] = []
    const flush = (): void => {
      if (!pending.length) return
      input.push({
        type: 'message', role: message.role,
        content: pending.map((part) => {
          if (part.type === 'text') return { type: message.role === 'assistant' ? 'output_text' : 'input_text', text: part.text }
          if (part.type === 'image') {
            if (message.role === 'assistant') throw new ProtocolConversionError('messages.content.image', 'Responses 不支持 assistant 图片')
            return { type: 'input_image', image_url: `data:${part.mediaType};base64,${part.data}`, ...(part.detail ? { detail: part.detail } : {}) }
          }
          throw new ProtocolConversionError('messages.content', '无法编码的响应输入内容')
        })
      })
      pending = []
    }
    const ordered = message.role === 'user'
      ? [...message.parts.filter((part) => part.type === 'tool_result'), ...message.parts.filter((part) => part.type !== 'tool_result')]
      : message.parts
    for (const part of ordered) {
      if (part.type === 'text' || part.type === 'image') pending.push(part)
      else if (part.type === 'tool_call') {
        flush()
        input.push({ type: 'function_call', call_id: part.id, name: part.name, arguments: part.arguments || '{}' })
      } else {
        flush()
        const hasImage = part.content.some((item) => item.type === 'image')
        if (hasImage) {
          const items = part.content.filter((item) => item.type === 'image' || item.text !== '').map((item) => item.type === 'text'
            ? { type: 'input_text', text: item.text }
            : { type: 'input_image', image_url: `data:${item.mediaType};base64,${item.data}`, ...(item.detail ? { detail: item.detail } : {}) })
          if (part.isError) items.unshift({ type: 'input_text', text: '[Tool Error]' })
          input.push({ type: 'function_call_output', call_id: part.toolCallId, output: items })
        } else {
          const text = part.content.map((item) => item.type === 'text' ? item.text : '').join('')
          input.push({ type: 'function_call_output', call_id: part.toolCallId, output: part.isError ? formatErrorToolText(text) : text })
        }
      }
    }
    flush()
  }
  const body: Record<string, unknown> = { model: request.model, input, stream: request.stream }
  if (request.system.length) body.instructions = request.system.join('\n\n')
  if (request.maxTokens !== undefined) body.max_output_tokens = request.maxTokens
  if (request.temperature !== undefined) body.temperature = request.temperature
  if (request.topP !== undefined) body.top_p = request.topP
  if (request.verbosity !== undefined || (request.responseFormat && request.responseFormat.type !== 'text')) {
    const textObj: Record<string, unknown> = {}
    if (request.verbosity !== undefined) textObj.verbosity = request.verbosity
    if (request.responseFormat && request.responseFormat.type !== 'text') {
      textObj.format = request.responseFormat.type === 'json_object'
        ? { type: 'json_object' }
        : {
            type: 'json_schema',
            name: request.responseFormat.name || 'response',
            ...(request.responseFormat.description ? { description: request.responseFormat.description } : {}),
            schema: request.responseFormat.schema,
            ...(request.responseFormat.strict !== undefined ? { strict: request.responseFormat.strict } : {})
          }
    }
    body.text = textObj
  }
  if (request.tools.length) {
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: tool.strict ?? false
    }))
    if (request.toolChoice !== undefined) body.tool_choice = encodeResponsesToolChoice(request.toolChoice)
    if (request.parallelToolCalls !== undefined) body.parallel_tool_calls = request.parallelToolCalls
  }
  return body
}

function encodeResponsesToolChoice(choice: IRToolChoice): unknown {
  return typeof choice === 'string' ? choice : { type: 'function', name: choice.name }
}

function encodeGeminiRequest(request: IRRequest, originalCallLookup: Map<string, { id: string; name: string; args: string }>): Record<string, unknown> {
  const toolNames = new Map<string, string>()
  for (const message of request.messages) for (const part of message.parts) if (part.type === 'tool_call') toolNames.set(part.id, part.name)
  const isGemini3 = /gemini-3/i.test(request.model)
  const contents: Record<string, unknown>[] = []
  for (const message of request.messages) {
    const parts: Record<string, unknown>[] = []
    const ordered = message.role === 'user'
      ? [...message.parts.filter((part) => part.type === 'tool_result'), ...message.parts.filter((part) => part.type !== 'tool_result')]
      : message.parts
    let turnHasSignature = false
    for (const part of ordered) {
      if (part.type === 'text') parts.push({ text: part.text })
      else if (part.type === 'image') parts.push({ inlineData: { mimeType: part.mediaType, data: part.data } })
      else if (part.type === 'tool_call') {
        const origin = originalCallLookup.get(part.id)
        const cachedSignature = lookupThoughtSignature(origin?.id ?? part.id, origin?.name ?? part.name, origin?.args ?? part.arguments)
          || lookupThoughtSignature(part.id, part.name, part.arguments)
        const signature = cachedSignature || (isGemini3 && !turnHasSignature ? GEMINI_THOUGHT_SIGNATURE_SKIP : undefined)
        if (signature) turnHasSignature = true
        parts.push({
          functionCall: { id: part.id, name: part.name, args: parseJsonValue(part.arguments || '{}', 'tool_call.arguments') as Record<string, unknown> },
          ...(signature ? { thoughtSignature: signature } : {})
        })
      } else {
        const name = part.name || toolNames.get(part.toolCallId)
        if (!name) throw new ProtocolConversionError('tool_result.toolCallId', '缺少历史工具调用，无法确定函数名称')
        const text = part.content.filter((item) => item.type === 'text').map((item) => item.text).join('')
        const images = part.content.filter((item): item is Extract<IRContent, { type: 'image' }> => item.type === 'image')
        parts.push({
          functionResponse: {
            id: part.toolCallId,
            name,
            response: part.isError ? { error: text || 'Tool execution failed' } : { result: text },
            ...(images.length ? { parts: images.map((item) => ({ inlineData: { mimeType: item.mediaType, data: item.data } })) } : {})
          }
        })
      }
    }
    if (!parts.length) continue
    const role = message.role === 'assistant' ? 'model' : 'user'
    const previous = contents[contents.length - 1]
    if (previous && previous.role === role) (previous.parts as Record<string, unknown>[]).push(...parts)
    else contents.push({ role, parts })
  }
  if (!contents.length) throw new ProtocolConversionError('messages', '缺少有效消息')
  if (contents[0].role !== 'user') contents.unshift({ role: 'user', parts: [{ text: '.' }] })
  const body: Record<string, unknown> = { contents }
  if (request.system.length) body.systemInstruction = { parts: request.system.map((text) => ({ text })) }
  if (request.tools.length) {
    body.tools = [{ functionDeclarations: request.tools.map((tool) => ({ name: tool.name, description: tool.description, parametersJsonSchema: stripSchemaMeta(tool.parameters) })) }]
    if (request.toolChoice !== undefined) body.toolConfig = { functionCallingConfig: encodeGeminiToolChoice(request.toolChoice) }
  }
  const generationConfig: Record<string, unknown> = {}
  if (request.maxTokens !== undefined) generationConfig.maxOutputTokens = request.maxTokens
  if (request.temperature !== undefined) generationConfig.temperature = request.temperature
  if (request.topP !== undefined) generationConfig.topP = request.topP
  if (request.topK !== undefined) generationConfig.topK = request.topK
  if (request.stop?.length) generationConfig.stopSequences = request.stop
  if (request.responseFormat && request.responseFormat.type !== 'text') {
    generationConfig.responseMimeType = 'application/json'
    if (request.responseFormat.type === 'json_schema' && request.responseFormat.schema) {
      generationConfig.responseJsonSchema = stripSchemaMeta(request.responseFormat.schema)
    }
  }
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig
  return body
}

function encodeGeminiToolChoice(choice: IRToolChoice): Record<string, unknown> {
  if (choice === 'auto') return { mode: 'AUTO' }
  if (choice === 'none') return { mode: 'NONE' }
  if (choice === 'required') return { mode: 'ANY' }
  return { mode: 'ANY', allowedFunctionNames: [choice.name] }
}
