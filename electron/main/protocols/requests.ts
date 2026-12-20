import { decodeReasoning, encodeReasoning } from './reasoning'
import type { ApiProtocol } from '../../shared/types'
import {
  GEMINI_THOUGHT_SIGNATURE_SKIP,
  ProtocolConversionError, asArray, asRecord, createToolCallIdNormalizer, createToolNameMapper,
  generatedToolCallId, inferMediaTypeFromUrl, isHttpUrl, lookupThoughtSignature, normalizeToolArguments,
  optionalNumber, optionalString, parseDataUrl, parseJsonValue,
  type IRContent, type IRFilePart, type IRImagePart, type IRImageUrlPart, type IRMessage, type IRPart,
  type IRRequest, type IRResponseFormat, type IRTool, type IRToolChoice,
  type ToolNameMapper, type ToolNameRef
} from './ir'

/* ------------------------------------------------------------------ */
/* 下游请求 → 中间表示                                                 */
/* ------------------------------------------------------------------ */

/** 缓存断点/TTL 仅优化前缀处理；校验为合法对象后不写入 IR，也不承诺目标供应商的缓存命中。 */
function validateAnthropicCacheHint(block: Record<string, unknown>, field: string): void {
  if (block.cache_control === undefined || block.cache_control === null) return
  const hint = asRecord(block.cache_control, field)
  if (Object.hasOwn(hint, 'type') && hint.type !== undefined && hint.type !== null && typeof hint.type !== 'string') {
    throw new ProtocolConversionError(`${field}.type`, '必须是字符串')
  }
  if (Object.hasOwn(hint, 'ttl') && hint.ttl !== undefined && hint.ttl !== null && typeof hint.ttl !== 'string') {
    throw new ProtocolConversionError(`${field}.ttl`, '必须是字符串')
  }
}

function decodeUrlOrDataImage(url: string, field: string, detail?: 'low' | 'high'): IRImagePart | IRImageUrlPart {
  const trimmed = url.trim()
  if (isHttpUrl(trimmed)) {
    return { type: 'image_url', url: trimmed, mediaType: inferMediaTypeFromUrl(trimmed, 'image/png'), ...(detail ? { detail } : {}) }
  }
  const decoded = parseDataUrl(trimmed, field)
  return { type: 'image', mediaType: decoded.mediaType, data: decoded.data, ...(detail ? { detail } : {}) }
}

function decodeAnthropicDocument(block: Record<string, unknown>, field: string): IRPart[] {
  const source = asRecord(block.source, `${field}.source`)
  const filename = optionalString(block.title, `${field}.title`)
  if (source.type === 'base64') {
    if (typeof source.data !== 'string' || typeof source.media_type !== 'string') {
      throw new ProtocolConversionError(`${field}.source`, 'base64 文档缺少 data 或 media_type')
    }
    return [{ type: 'file', mediaType: source.media_type, data: source.data, ...(filename ? { filename } : {}) }]
  }
  if (source.type === 'text') {
    if (typeof source.data !== 'string') throw new ProtocolConversionError(`${field}.source.data`, '必须是字符串')
    const mediaType = optionalString(source.media_type, `${field}.source.media_type`) || 'text/plain'
    return [{ type: 'file', mediaType, text: source.data, ...(filename ? { filename } : {}) }]
  }
  if (source.type === 'url') {
    if (typeof source.url !== 'string' || !isHttpUrl(source.url)) {
      throw new ProtocolConversionError(`${field}.source.url`, '只支持 http(s) 文档地址')
    }
    const mediaType = optionalString(source.media_type, `${field}.source.media_type`) || inferMediaTypeFromUrl(source.url, 'application/pdf')
    return [{ type: 'file', mediaType, url: source.url.trim(), ...(filename ? { filename } : {}) }]
  }
  if (source.type === 'content' && Array.isArray(source.content)) {
    const parts: IRPart[] = []
    for (const nested of source.content) {
      const item = asRecord(nested, `${field}.source.content`)
      if (item.type === 'text' && typeof item.text === 'string' && item.text) parts.push({ type: 'text', text: item.text })
      else if (item.type === 'image') {
        const imgSrc = asRecord(item.source, `${field}.source.content.image`)
        if (imgSrc.type === 'base64' && typeof imgSrc.data === 'string' && typeof imgSrc.media_type === 'string') {
          parts.push({ type: 'image', mediaType: imgSrc.media_type, data: imgSrc.data })
        } else if (imgSrc.type === 'url' && typeof imgSrc.url === 'string') {
          parts.push(decodeUrlOrDataImage(imgSrc.url, `${field}.source.content.image.url`))
        }
      }
    }
    return parts.length ? parts : [{ type: 'file', mediaType: 'text/plain', text: '', ...(filename ? { filename } : {}) }]
  }
  if (source.type === 'file') {
    const fileId = optionalString(source.file_id, `${field}.source.file_id`)
    return [{ type: 'file', mediaType: 'application/octet-stream', filename: filename || fileId || 'file' }]
  }
  throw new ProtocolConversionError(`${field}.source`, '不支持的文档来源类型')
}

function formatFilePlaceholder(file: IRFilePart): string {
  if (file.text !== undefined) {
    return file.filename ? `[Attachment: ${file.filename}]\n${file.text}` : file.text
  }
  const label = file.filename || file.mediaType || 'file'
  return file.url ? `[Attachment: ${label} (${file.url})]` : `[Attachment: ${label}]`
}

function summarizeVendorBlock(label: string, block: Record<string, unknown>): string {
  const pieces: string[] = []
  const name = typeof block.name === 'string' && block.name ? block.name : ''
  const title = name ? `${label}:${name}` : label
  for (const key of ['text', 'summary', 'content', 'output', 'result', 'query'] as const) {
    const val = block[key]
    if (typeof val === 'string' && val.trim()) pieces.push(val.trim())
  }
  if (!pieces.length) {
    const detail = block.input ?? block.action ?? block.arguments ?? block.content ?? block.output ?? block.result ?? block.queries
    if (detail !== undefined && detail !== null) {
      try {
        const serialized = typeof detail === 'string' ? detail : JSON.stringify(detail)
        if (serialized && serialized !== '{}' && serialized !== '[]') pieces.push(serialized.slice(0, 4000))
      } catch { /* ignore unserializable detail */ }
    }
  }
  return pieces.length ? `[${title}] ${pieces.join('\n')}` : `[${title}]`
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

function stripSchemaMetaValue(value: unknown, depth = 0): unknown {
  if (depth > 64 || !value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => stripSchemaMetaValue(item, depth + 1))
  const record = value as Record<string, unknown>
  let changed = false
  const copy: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(record)) {
    if (key === '$schema' || key === '$id') { changed = true; continue }
    const next = stripSchemaMetaValue(entry, depth + 1)
    if (next !== entry) changed = true
    copy[key] = next
  }
  return changed ? copy : record
}

function stripSchemaMeta(schema: Record<string, unknown>): Record<string, unknown> {
  return stripSchemaMetaValue(schema) as Record<string, unknown>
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
  // Server-side vendor controls (container, mcp_servers) degrade cleanly cross-protocol.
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
      if (source.type === 'base64') {
        if (typeof source.data !== 'string' || typeof source.media_type !== 'string') {
          throw new ProtocolConversionError('messages.content.image', 'base64 图片缺少 data 或 media_type')
        }
        parts.push({ type: 'image', mediaType: source.media_type, data: source.data })
      } else if (source.type === 'url') {
        if (typeof source.url !== 'string') throw new ProtocolConversionError('messages.content.image.source.url', '缺少图片地址')
        parts.push(decodeUrlOrDataImage(source.url, 'messages.content.image.source.url'))
      } else {
        throw new ProtocolConversionError('messages.content.image', '只支持 base64 或 http(s) URL 图片')
      }
    } else if (block.type === 'document') {
      parts.push(...decodeAnthropicDocument(block, 'messages.content.document'))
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
    } else if (block.type === 'compaction') {
      if (typeof block.content === 'string' && block.content.trim()) parts.push({ type: 'text', text: block.content })
    } else if (
      typeof block.type === 'string' && (
        block.type === 'server_tool_use' || block.type === 'web_search_tool_result' || block.type === 'web_fetch_tool_result'
        || block.type === 'mcp_tool_use' || block.type === 'mcp_tool_result' || block.type === 'container_upload'
        || block.type.endsWith('_tool_use') || block.type.endsWith('_tool_result')
      )
    ) {
      // Preserve vendor server-tool history as readable assistant/user context across protocols.
      parts.push({ type: 'text', text: summarizeVendorBlock(block.type, block) })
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
      if (source.type === 'base64') {
        if (typeof source.data !== 'string' || typeof source.media_type !== 'string') throw new ProtocolConversionError(field, 'base64 图片缺少 data 或 media_type')
        parts.push({ type: 'image', mediaType: source.media_type, data: source.data })
      } else if (source.type === 'url' && typeof source.url === 'string') {
        parts.push(decodeUrlOrDataImage(source.url, `${field}.source.url`))
      } else {
        throw new ProtocolConversionError(field, '只支持 base64 或 http(s) URL 图片')
      }
    } else if (block.type === 'document') {
      for (const decoded of decodeAnthropicDocument(block, `${field}.document`)) {
        if (decoded.type === 'text' || decoded.type === 'image' || decoded.type === 'image_url' || decoded.type === 'file') parts.push(decoded)
      }
    } else if (block.type === 'tool_reference') {
      const refName = optionalString(block.tool_name, `${field}.tool_name`) || optionalString(block.name, `${field}.name`) || 'unknown'
      parts.push({ type: 'text', text: `[tool_reference: ${refName}]` })
    } else if (block.type === 'search_result') {
      parts.push({ type: 'text', text: summarizeVendorBlock('search_result', block) })
    } else throw new ProtocolConversionError(field, '只支持文本、图片或文档工具结果')
  }
  return parts
}

function anthropicTools(value: unknown): IRTool[] {
  if (value === undefined || value === null) return []
  const tools: IRTool[] = []
  for (const raw of asArray(value, 'tools')) {
    const tool = asRecord(raw, 'tools')
    validateAnthropicCacheHint(tool, 'tools.cache_control')
    if (tool.type != null && typeof tool.type !== 'string') throw new ProtocolConversionError('tools.type', '工具类型必须是字符串')
    if (tool.type != null && tool.type !== 'custom') {
      // Versioned client tools with explicit input_schema convert cleanly; server-only built-ins (e.g. web_search_20250305) degrade cleanly.
      if (tool.input_schema == null) continue
      const name = optionalString(tool.name, 'tools.name')
      if (!name) continue
      const strict = optionalBoolean(tool.strict, 'tools.strict')
      tools.push({
        name,
        description: optionalString(tool.description, 'tools.description') || '',
        parameters: normalizeToolSchema(tool.input_schema, 'tools.input_schema'),
        ...(strict !== undefined ? { strict } : {})
      })
      continue
    }
    const strict = optionalBoolean(tool.strict, 'tools.strict')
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
  // Advisory/vendor-only fields (prediction, n>1, audio output, modalities, web_search_options) degrade cleanly cross-protocol.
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
  const legacyCallIds = new Map<string, string[]>()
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
      const toolName = optionalString(message.name, 'messages.name')
      let toolCallId = optionalString(message.tool_call_id, 'messages.tool_call_id')
      if (!toolCallId && role === 'function' && toolName) {
        const queue = legacyCallIds.get(toolName)
        toolCallId = queue?.shift() || generatedToolCallId(usedIds)
        usedIds.add(toolCallId)
      }
      if (!toolCallId) throw new ProtocolConversionError('messages.tool_call_id', '工具结果缺少 tool_call_id')
      const content = chatContent(message.content, 'messages.content', true)
        .filter((part): part is IRContent => part.type === 'text' || part.type === 'image' || part.type === 'image_url' || part.type === 'file')
      messages.push({ role: 'user', parts: [{ type: 'tool_result', toolCallId, ...(toolName ? { name: toolName } : {}), content: content.length ? content : [{ type: 'text', text: '' }] }] })
      lastAssistant = null
      continue
    }
    if (role !== 'user' && role !== 'assistant') throw new ProtocolConversionError('messages.role', `不支持的角色 ${String(role)}`)
    const parts = chatContent(message.content, 'messages.content', true)
    if (message.audio != null && typeof message.audio === 'object' && !Array.isArray(message.audio)) {
      const transcript = (message.audio as Record<string, unknown>).transcript
      if (typeof transcript === 'string' && transcript && !parts.some((part) => part.type === 'text' && part.text)) {
        parts.push({ type: 'text', text: transcript })
      }
    }
    if (message.refusal != null) {
      if (role !== 'assistant') throw new ProtocolConversionError('messages.refusal', '只有 assistant 可以携带 refusal')
      parts.push({ type: 'text', text: optionalString(message.refusal, 'messages.refusal')! })
    }
    if (role === 'assistant' && message.function_call != null) {
      const fn = asRecord(message.function_call, 'messages.function_call')
      const name = optionalString(fn.name, 'messages.function_call.name')
      if (!name) throw new ProtocolConversionError('messages.function_call.name', '缺少工具名称')
      const id = generatedToolCallId(usedIds)
      usedIds.add(id)
      const queue = legacyCallIds.get(name) || []
      queue.push(id)
      legacyCallIds.set(name, queue)
      const args = normalizeToolArguments(fn.arguments, 'messages.function_call.arguments')
      parts.push({ type: 'tool_call', id, name, arguments: args })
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
  let tools = body.tools != null ? chatTools(body.tools) : legacyChatFunctions(body.functions)
  const { toolChoice, allowedNames } = body.tool_choice != null ? chatToolChoice(body.tool_choice) : legacyChatFunctionCall(body.function_call)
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

function legacyChatFunctions(value: unknown): IRTool[] {
  if (value === undefined || value === null) return []
  const tools: IRTool[] = []
  for (const raw of asArray(value, 'functions')) {
    const fn = asRecord(raw, 'functions')
    const name = optionalString(fn.name, 'functions.name')
    if (!name) throw new ProtocolConversionError('functions.name', '缺少工具名称')
    tools.push({
      name,
      description: optionalString(fn.description, 'functions.description') || '',
      parameters: normalizeToolSchema(fn.parameters, 'functions.parameters')
    })
  }
  return tools
}

function legacyChatFunctionCall(value: unknown): { toolChoice?: IRToolChoice; allowedNames?: Set<string> } {
  if (value === undefined || value === null) return {}
  if (value === 'auto' || value === 'none') return { toolChoice: value }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const name = optionalString((value as Record<string, unknown>).name, 'function_call.name')
    if (!name) throw new ProtocolConversionError('function_call.name', '缺少工具名称')
    return { toolChoice: { name } }
  }
  throw new ProtocolConversionError('function_call', '不支持的函数选择方式')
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
      parts.push(decodeUrlOrDataImage(url, `${field}.image_url`, detail))
    } else if (part.type === 'file') {
      if (!allowImages) throw new ProtocolConversionError(field, '该角色不支持文件内容')
      const fileObj = asRecord(part.file ?? part, `${field}.file`)
      const filename = optionalString(fileObj.filename, `${field}.file.filename`)
      const fileData = optionalString(fileObj.file_data, `${field}.file.file_data`)
      const fileId = optionalString(fileObj.file_id, `${field}.file.file_id`)
      if (fileData) {
        if (fileData.startsWith('data:')) {
          const decoded = parseDataUrl(fileData, `${field}.file.file_data`)
          parts.push({ type: 'file', mediaType: decoded.mediaType, data: decoded.data, ...(filename ? { filename } : {}) })
        } else if (isHttpUrl(fileData)) {
          parts.push({ type: 'file', mediaType: inferMediaTypeFromUrl(filename || fileData, 'application/pdf'), url: fileData.trim(), ...(filename ? { filename } : {}) })
        } else {
          parts.push({ type: 'file', mediaType: inferMediaTypeFromUrl(filename || '', 'application/pdf'), data: fileData, ...(filename ? { filename } : {}) })
        }
      } else if (fileId) {
        parts.push({ type: 'file', mediaType: inferMediaTypeFromUrl(filename || '', 'application/octet-stream'), filename: filename || fileId })
      } else {
        throw new ProtocolConversionError(`${field}.file`, '缺少文件内容')
      }
    } else if (part.type === 'input_audio') {
      if (!allowImages) throw new ProtocolConversionError(field, '该角色不支持音频内容')
      const audio = asRecord(part.input_audio, `${field}.input_audio`)
      const data = optionalString(audio.data, `${field}.input_audio.data`)
      const format = optionalString(audio.format, `${field}.input_audio.format`) || 'wav'
      if (!data) throw new ProtocolConversionError(`${field}.input_audio.data`, '缺少音频数据')
      const mediaType = format === 'mp3' ? 'audio/mpeg' : format.includes('/') ? format : `audio/${format}`
      parts.push({ type: 'file', mediaType, data })
    } else if (part.type === 'refusal' && typeof part.refusal === 'string') {
      parts.push({ type: 'text', text: part.refusal })
    } else if (allowImages && (part.type === 'thinking' || part.type === 'reasoning')) {
      // Foreign provider reasoning blocks in message history cannot be replayed across protocols; strip cleanly.
      continue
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
    if (tool.type != null && typeof tool.type !== 'string') throw new ProtocolConversionError('tools.type', '工具类型必须是字符串')
    if (tool.type !== 'function') continue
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
  // Advisory/server-state controls (prompt, stop, previous_response_id, background, conversation) degrade cleanly cross-protocol.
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
      } else if (itemType === 'reasoning' || itemType === 'item_reference') {
        // Foreign reasoning items and opaque server item references cannot be replayed across providers; skip cleanly.
        continue
      } else if (itemType === 'compaction' || itemType === 'compaction_summary') {
        const summary = typeof item.summary === 'string' && item.summary.trim() ? item.summary
          : typeof item.content === 'string' && item.content.trim() ? item.content : ''
        if (summary) {
          const previous = messages[messages.length - 1]
          if (previous?.role === 'assistant') previous.parts.push({ type: 'text', text: summary })
          else messages.push({ role: 'assistant', parts: [{ type: 'text', text: summary }] })
        }
      } else if (itemType === 'function_call') {
        const callId = optionalString(item.call_id, 'input.call_id')
        const name = optionalString(item.name, 'input.name')
        const namespace = optionalString(item.namespace, 'input.namespace')
        if (!callId || !name) throw new ProtocolConversionError('input.function_call', '缺少 call_id 或 name')
        const part: IRPart = { type: 'tool_call', id: callId, name, ...(namespace ? { namespace } : {}), arguments: normalizeToolArguments(item.arguments, 'input.function_call.arguments') }
        const previous = messages[messages.length - 1]
        if (previous?.role === 'assistant') previous.parts.push(part)
        else messages.push({ role: 'assistant', parts: [part] })
      } else if (itemType === 'function_call_output') {
        const callId = optionalString(item.call_id, 'input.call_id')
        const output = responsesOutputContent(item.output)
        if (callId) {
          messages.push({ role: 'user', parts: [{ type: 'tool_result', toolCallId: callId, content: output }] })
        } else {
          // Codex CLI injects synthetic named context items (e.g. namespace:'agent', name:'goal_objective') as call_id-less function_call_output.
          const name = optionalString(item.name, 'input.name')
          const namespace = optionalString(item.namespace, 'input.namespace')
          if (!name) throw new ProtocolConversionError('input.function_call_output', '缺少 call_id')
          const label = namespace ? `[${namespace}.${name}]` : `[${name}]`
          const text = output.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
          const media = output.filter((part) => part.type === 'image' || part.type === 'image_url' || part.type === 'file')
          messages.push({ role: 'user', parts: [{ type: 'text', text: text ? `${label}\n${text}` : label }, ...media] })
        }
      } else if (
        typeof itemType === 'string' && (
          itemType === 'web_search_call' || itemType === 'file_search_call' || itemType === 'code_interpreter_call'
          || itemType === 'image_generation_call' || itemType === 'mcp_call' || itemType === 'mcp_list_tools'
          || itemType === 'mcp_approval_request' || itemType === 'mcp_approval_response'
          || itemType.endsWith('_call') || itemType.endsWith('_call_output')
        )
      ) {
        const summaryRole: 'user' | 'assistant' = itemType.endsWith('_output') || itemType.endsWith('_response') ? 'user' : 'assistant'
        const part: IRPart = { type: 'text', text: summarizeVendorBlock(itemType, item) }
        const previous = messages[messages.length - 1]
        if (previous?.role === summaryRole) previous.parts.push(part)
        else messages.push({ role: summaryRole, parts: [part] })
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
    stop: stopSequences(body.stop)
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
      if (!url) {
        const fileId = optionalString(part.file_id, `${field}.file_id`)
        if (fileId) {
          parts.push({ type: 'file', mediaType: 'image/png', filename: fileId })
          continue
        }
        throw new ProtocolConversionError(`${field}.image_url`, '只支持 base64 data URL 或 http(s) 图片地址')
      }
      parts.push(decodeUrlOrDataImage(url, `${field}.image_url`, detail))
    } else if (part.type === 'input_file') {
      if (!allowImages) throw new ProtocolConversionError(field, '该角色不支持文件内容')
      const filename = optionalString(part.filename, `${field}.filename`)
      const fileData = optionalString(part.file_data, `${field}.file_data`)
      const fileUrl = optionalString(part.file_url, `${field}.file_url`)
      const fileId = optionalString(part.file_id, `${field}.file_id`)
      if (fileData) {
        if (fileData.startsWith('data:')) {
          const decoded = parseDataUrl(fileData, `${field}.file_data`)
          parts.push({ type: 'file', mediaType: decoded.mediaType, data: decoded.data, ...(filename ? { filename } : {}) })
        } else if (isHttpUrl(fileData)) {
          parts.push({ type: 'file', mediaType: inferMediaTypeFromUrl(filename || fileData, 'application/pdf'), url: fileData.trim(), ...(filename ? { filename } : {}) })
        } else {
          parts.push({ type: 'file', mediaType: inferMediaTypeFromUrl(filename || '', 'application/pdf'), data: fileData, ...(filename ? { filename } : {}) })
        }
      } else if (fileUrl) {
        if (!isHttpUrl(fileUrl)) throw new ProtocolConversionError(`${field}.file_url`, '只支持 http(s) 文件地址')
        parts.push({ type: 'file', mediaType: inferMediaTypeFromUrl(filename || fileUrl, 'application/pdf'), url: fileUrl.trim(), ...(filename ? { filename } : {}) })
      } else if (fileId) {
        parts.push({ type: 'file', mediaType: inferMediaTypeFromUrl(filename || '', 'application/octet-stream'), filename: filename || fileId })
      } else {
        throw new ProtocolConversionError(field, 'input_file 缺少文件数据或地址')
      }
    } else if (part.type === 'input_audio') {
      if (!allowImages) throw new ProtocolConversionError(field, '该角色不支持音频内容')
      const audio = part.input_audio != null ? asRecord(part.input_audio, `${field}.input_audio`) : part
      const data = optionalString(audio.data, `${field}.input_audio.data`)
      const format = optionalString(audio.format, `${field}.input_audio.format`) || 'wav'
      if (!data) throw new ProtocolConversionError(`${field}.input_audio.data`, '缺少音频数据')
      const mediaType = format === 'mp3' ? 'audio/mpeg' : format.includes('/') ? format : `audio/${format}`
      parts.push({ type: 'file', mediaType, data })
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
  if (typeof value === 'object') return [{ type: 'text', text: JSON.stringify(value) }]
  throw new ProtocolConversionError('input.function_call_output.output', '必须是字符串或内容数组')
}

function decodeResponsesFunctionTool(tool: Record<string, unknown>, field: string, namespace?: string): IRTool {
  const strict = optionalBoolean(tool.strict, `${field}.strict`)
  const name = optionalString(tool.name, `${field}.name`)
  if (!name) throw new ProtocolConversionError(`${field}.name`, '缺少工具名称')
  return {
    name,
    ...(namespace ? { namespace } : {}),
    description: optionalString(tool.description, `${field}.description`) || '',
    parameters: normalizeToolSchema(tool.parameters, `${field}.parameters`),
    ...(strict !== undefined ? { strict } : {})
  }
}

function responsesTools(value: unknown): IRTool[] {
  if (value === undefined || value === null) return []
  const tools: IRTool[] = []
  for (const raw of asArray(value, 'tools')) {
    const tool = asRecord(raw, 'tools')
    if (typeof tool.type !== 'string') throw new ProtocolConversionError('tools.type', '工具类型必须是字符串')
    if (tool.type === 'function') {
      tools.push(decodeResponsesFunctionTool(tool, 'tools'))
    } else if (tool.type === 'namespace') {
      // Responses namespace tools (e.g. Codex CLI) group client function tools under a shared namespace.
      const nsName = optionalString(tool.name, 'tools.name')
      if (!nsName) throw new ProtocolConversionError('tools.name', '命名空间工具缺少名称')
      for (const rawNested of asArray(tool.tools ?? [], 'tools.tools')) {
        const nested = asRecord(rawNested, 'tools.tools')
        if (nested.type !== 'function') continue
        tools.push(decodeResponsesFunctionTool(nested, 'tools.tools', nsName))
      }
    } else {
      // Server-side/built-in tools (web_search*, file_search, code_interpreter, image_generation, mcp, etc.) degrade cleanly cross-protocol.
      continue
    }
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
    const namespace = optionalString(choice.namespace, 'tool_choice.namespace')
    if (!name) throw new ProtocolConversionError('tool_choice.name', '缺少工具名称')
    return { toolChoice: namespace ? { name, namespace } : { name } }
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

function geminiImageDetail(value: unknown): 'low' | 'high' | undefined {
  if (value == null) return undefined
  const raw = typeof value === 'string'
    ? value
    : typeof value === 'object' && !Array.isArray(value) && typeof (value as Record<string, unknown>).level === 'string'
      ? (value as Record<string, unknown>).level as string
      : undefined
  if (!raw) return undefined
  const upper = raw.toUpperCase()
  if (upper.includes('LOW')) return 'low'
  if (upper.includes('HIGH')) return 'high'
  return undefined
}

function decodeGeminiFileData(fileData: unknown, field: string, detail?: 'low' | 'high'): IRImageUrlPart | IRFilePart {
  const fd = asRecord(fileData, field)
  const uri = optionalString(fd.fileUri ?? fd.file_uri, `${field}.fileUri`)
  const mimeType = optionalString(fd.mimeType ?? fd.mime_type, `${field}.mimeType`)
  if (!uri) throw new ProtocolConversionError(`${field}.fileUri`, '缺少文件地址')
  const trimmed = uri.trim()
  if (/^(?:file|javascript):/i.test(trimmed)) throw new ProtocolConversionError(`${field}.fileUri`, '不支持本地文件或脚本协议地址')
  if (isHttpUrl(trimmed)) {
    const resolvedMime = mimeType || inferMediaTypeFromUrl(trimmed, 'application/octet-stream')
    if (resolvedMime.startsWith('image/')) {
      return { type: 'image_url', url: trimmed, mediaType: resolvedMime, ...(detail ? { detail } : {}) }
    }
    return { type: 'file', mediaType: resolvedMime, url: trimmed }
  }
  return { type: 'file', mediaType: mimeType || 'application/octet-stream', filename: trimmed }
}

function decodeGeminiRequest(value: unknown, modelFromPath: string): IRRequest {
  const body = asRecord(value, 'body')
  // Advisory/vendor-only fields (cachedContent, speechConfig, audioTimestamp, responseModalities, candidateCount) degrade cleanly cross-protocol.
  const rawGenConfig = body.generationConfig ?? body.generation_config
  const config = rawGenConfig == null ? {} : asRecord(rawGenConfig, 'generationConfig')
  let responseFormat: IRResponseFormat | undefined
  if (rawGenConfig != null) {
    const mimeType = optionalString(config.responseMimeType ?? config.response_mime_type, 'generationConfig.responseMimeType')
    const rawJsonSchema = config.responseJsonSchema ?? config.response_json_schema
    const rawNativeSchema = config.responseSchema ?? config.response_schema
    if (rawJsonSchema != null || rawNativeSchema != null) {
      const schema = rawJsonSchema != null ? asRecord(rawJsonSchema, 'generationConfig.responseJsonSchema') : geminiSchema(rawNativeSchema, 'generationConfig.responseSchema')
      responseFormat = { type: 'json_schema', name: 'response', schema }
    } else if (mimeType === 'application/json') {
      responseFormat = { type: 'json_object' }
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
    if (role !== 'user' && role !== 'model' && role !== 'function' && role !== 'tool') throw new ProtocolConversionError('contents.role', '只支持 user/model/function/tool 角色')
    const baseRole: 'user' | 'assistant' = role === 'model' ? 'assistant' : 'user'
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
      let handled = false
      if (part.text != null) {
        if (typeof part.text !== 'string') throw new ProtocolConversionError('contents.parts.text', '必须是字符串')
        if (part.text) parts.push({ type: 'text', text: part.text })
        handled = true
      }
      if (inlineData != null) {
        const data = asRecord(inlineData, 'contents.parts.inlineData')
        const mimeType = data.mimeType ?? data.mime_type
        if (typeof data.data !== 'string' || typeof mimeType !== 'string') throw new ProtocolConversionError('contents.parts.inlineData', 'inlineData 缺少 data 或 mimeType')
        const detail = geminiImageDetail(part.mediaResolution ?? part.media_resolution)
        if (mimeType.startsWith('image/')) parts.push({ type: 'image', mediaType: mimeType, data: data.data, ...(detail ? { detail } : {}) })
        else parts.push({ type: 'file', mediaType: mimeType, data: data.data })
        handled = true
      }
      if (fileData != null) {
        const detail = geminiImageDetail(part.mediaResolution ?? part.media_resolution)
        parts.push(decodeGeminiFileData(fileData, 'contents.parts.fileData', detail))
        handled = true
      }
      if (executableCode != null) {
        const exec = asRecord(executableCode, 'contents.parts.executableCode')
        const lang = typeof exec.language === 'string' ? exec.language.toLowerCase() : ''
        const code = typeof exec.code === 'string' ? exec.code : ''
        parts.push({ type: 'text', text: code ? `\`\`\`${lang}\n${code}\n\`\`\`` : '[executableCode]' })
        handled = true
      }
      if (codeExecutionResult != null) {
        const execRes = asRecord(codeExecutionResult, 'contents.parts.codeExecutionResult')
        const outcome = typeof execRes.outcome === 'string' ? execRes.outcome : ''
        const out = typeof execRes.output === 'string' ? execRes.output : ''
        const header = outcome ? `[code_execution_result: ${outcome}]` : '[code_execution_result]'
        parts.push({ type: 'text', text: out ? `${header}\n${out}` : header })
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
        const allowedNestedKeys = new Set(['inlineData', 'inline_data', 'fileData', 'file_data', 'text', 'mediaResolution', 'media_resolution'])
        for (const nested of asArray(result.parts ?? [], 'functionResponse.parts')) {
          const item = asRecord(nested, 'functionResponse.parts')
          if (Object.keys(item).some((key) => item[key] != null && !allowedNestedKeys.has(key))) {
            throw new ProtocolConversionError('functionResponse.parts', '只支持文本、图片或文件工具结果')
          }
          const nestedInline = item.inlineData ?? item.inline_data
          const nestedFile = item.fileData ?? item.file_data
          const detail = geminiImageDetail(item.mediaResolution ?? item.media_resolution)
          let nestedHandled = false
          if (item.text != null) {
            if (typeof item.text !== 'string') throw new ProtocolConversionError('functionResponse.parts.text', '必须是字符串')
            if (item.text) resultParts.push({ type: 'text', text: item.text })
            nestedHandled = true
          }
          if (nestedInline != null) {
            const data = asRecord(nestedInline, 'functionResponse.parts.inlineData')
            const mimeType = data.mimeType ?? data.mime_type
            if (typeof data.data !== 'string' || typeof mimeType !== 'string') throw new ProtocolConversionError('functionResponse.parts.inlineData', 'inlineData 缺少 data 或 mimeType')
            if (mimeType.startsWith('image/')) resultParts.push({ type: 'image', mediaType: mimeType, data: data.data, ...(detail ? { detail } : {}) })
            else resultParts.push({ type: 'file', mediaType: mimeType, data: data.data })
            nestedHandled = true
          }
          if (nestedFile != null) {
            resultParts.push(decodeGeminiFileData(nestedFile, 'functionResponse.parts.fileData', detail))
            nestedHandled = true
          }
          if (!nestedHandled) throw new ProtocolConversionError('functionResponse.parts', '只支持文本、图片或文件工具结果')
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
    // Gemini SDKs (e.g. google-genai / Antigravity CLI) may place functionResponse under role:'model', 'function', or 'tool'.
    // Normalize semantic roles in IR so tool_call is always assistant and tool_result is always user across Anthropic/Chat/Responses.
    for (const part of parts) {
      const partRole: 'user' | 'assistant' = part.type === 'tool_result' ? 'user' : part.type === 'tool_call' ? 'assistant' : baseRole
      const previous = messages[messages.length - 1]
      if (previous && previous.role === partRole) previous.parts.push(part)
      else messages.push({ role: partRole, parts: [part] })
    }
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
    // Non-function server tools (googleSearch, codeExecution, urlContext, googleMaps, etc.) degrade cleanly cross-protocol.
    const decls = tool.functionDeclarations ?? tool.function_declarations
    if (decls == null) continue
    for (const rawFn of asArray(decls, 'tools.functionDeclarations')) {
      const fn = asRecord(rawFn, 'functionDeclarations')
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
  // Advisory retrievalConfig degrades cleanly cross-protocol.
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

function collectToolNames(request: IRRequest): ToolNameRef[] {
  const names: ToolNameRef[] = []
  for (const tool of request.tools) names.push({ name: tool.name, namespace: tool.namespace })
  if (request.toolChoice && typeof request.toolChoice === 'object') names.push({ name: request.toolChoice.name, namespace: request.toolChoice.namespace })
  for (const message of request.messages) {
    for (const part of message.parts) {
      if (part.type === 'tool_call') names.push({ name: part.name, namespace: part.namespace })
      else if (part.type === 'tool_result' && part.name) names.push({ name: part.name })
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
  // OpenAI Responses does not expose stop sequences; omit cleanly cross-protocol instead of failing 400.
  const toolNames = createToolNameMapper(protocol, collectToolNames(request))
  const normalizeId = createToolCallIdNormalizer(protocol)
  const normalizedMessages = mergeConsecutiveMessages(request.messages).map((message) => ({
    role: message.role,
    parts: message.parts.map((part): IRPart => {
      if (part.type === 'tool_call') {
        const args = normalizeToolArguments(part.arguments, 'tool_call.arguments')
        return { ...part, id: normalizeId(part.id), name: toolNames.toWire(part.name, part.namespace), arguments: args }
      }
      if (part.type === 'tool_result') {
        return { ...part, toolCallId: normalizeId(part.toolCallId), ...(part.name ? { name: toolNames.toWire(part.name) } : {}) }
      }
      return part
    })
  }))
  if (!normalizedMessages.length) throw new ProtocolConversionError('messages', '缺少有效消息')
  const normalizedTools = request.tools.map((tool) => ({ ...tool, name: toolNames.toWire(tool.name, tool.namespace), parameters: normalizeToolSchema(tool.parameters, 'tools.parameters') }))
  const normalizedChoice: IRToolChoice | undefined = !normalizedTools.length
    ? undefined
    : request.toolChoice && typeof request.toolChoice === 'object'
      ? { name: toolNames.toWire(request.toolChoice.name, request.toolChoice.namespace), ...(request.toolChoice.namespace ? { namespace: request.toolChoice.namespace } : {}) }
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

  // Anthropic forbids thinking alongside forced tool_choice (any / tool), AND requires prior assistant tool_use
  // turns to carry cryptographically signed thinking blocks. Cross-protocol histories never carry Anthropic
  // signatures, so omit thinking on Turn 2+ tool loops to prevent live Anthropic 400 errors.
  const forcedToolChoice = normalizedChoice === 'required' || (typeof normalizedChoice === 'object' && normalizedChoice !== null)
  const hasToolCallHistory = prepared.messages.some((message) => message.role === 'assistant' && message.parts.some((part) => part.type === 'tool_call'))
  const effectiveReasoning = protocol === 'anthropic' && prepared.reasoning && prepared.reasoning.mode !== 'disabled' && (forcedToolChoice || hasToolCallHistory)
    ? undefined
    : prepared.reasoning

  const controls = encodeReasoning(protocol, effectiveReasoning, prepared.model)
  let effectiveMaxTokens = prepared.maxTokens
  if (protocol === 'anthropic' && controls.thinking && typeof controls.thinking === 'object') {
    const thinkingObj = controls.thinking as Record<string, unknown>
    if (thinkingObj.type === 'enabled' && typeof thinkingObj.budget_tokens === 'number') {
      const budget = Math.max(1024, thinkingObj.budget_tokens)
      if (effectiveMaxTokens === undefined) {
        effectiveMaxTokens = Math.max(8192, budget + 4096)
      } else if (effectiveMaxTokens <= budget) {
        if (effectiveReasoning?.mode === 'enabled') {
          throw new ProtocolConversionError(effectiveReasoning.field, '思考预算必须小于实际 max_tokens；请配置更大的输出上限')
        }
        // Budget was synthesized from qualitative effort for a budget-only Claude model; fit within caller max_tokens.
        if (effectiveMaxTokens > 1024) {
          thinkingObj.budget_tokens = Math.max(1024, Math.min(budget, effectiveMaxTokens - 1))
        } else {
          delete controls.thinking
        }
      }
    }
  }

  const anthropicThinkingActive = protocol === 'anthropic' && Boolean(controls.thinking && (controls.thinking as Record<string, unknown>).type !== 'disabled')
  const openaiReasoningActive = (protocol === 'openai-chat' || protocol === 'openai-responses')
    && Boolean(controls.reasoning_effort !== undefined || controls.reasoning !== undefined)
    && isOpenAIReasoningModel(prepared.model)
  const chatHasReasoning = protocol === 'openai-chat' && controls.reasoning_effort !== undefined
  const adjusted: IRRequest = {
    ...prepared,
    maxTokens: effectiveMaxTokens,
    ...(anthropicThinkingActive ? { temperature: undefined, topK: undefined, topP: prepared.topP !== undefined && prepared.topP >= 0.95 ? prepared.topP : undefined } : {}),
    ...(openaiReasoningActive ? { temperature: undefined, topP: undefined } : {})
  }

  const body = protocol === 'anthropic' ? encodeAnthropicRequest(adjusted)
    : protocol === 'openai-chat' ? encodeChatRequest(adjusted, chatHasReasoning)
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

function encodeAnthropicContentPart(item: IRContent, allowMedia: boolean): Record<string, unknown> | null {
  if (item.type === 'text') return item.text ? { type: 'text', text: item.text } : null
  if (item.type === 'image') {
    if (!allowMedia) return { type: 'text', text: '[Assistant image attachment omitted]' }
    return { type: 'image', source: { type: 'base64', media_type: item.mediaType, data: item.data } }
  }
  if (item.type === 'image_url') {
    if (!allowMedia) return { type: 'text', text: `[Assistant image: ${item.url}]` }
    return { type: 'image', source: { type: 'url', url: item.url } }
  }
  if (!allowMedia) return { type: 'text', text: formatFilePlaceholder(item) }
  if (item.text !== undefined) {
    // Anthropic text document sources strictly accept media_type: 'text/plain'.
    return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: item.text }, ...(item.filename ? { title: item.filename } : {}) }
  }
  if (item.data !== undefined) {
    if (item.mediaType === 'application/pdf') {
      return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: item.data }, ...(item.filename ? { title: item.filename } : {}) }
    }
    if (item.mediaType.startsWith('text/') || item.mediaType === 'application/json') {
      return {
        type: 'document',
        source: { type: 'text', media_type: 'text/plain', data: Buffer.from(item.data, 'base64').toString('utf8') },
        ...(item.filename ? { title: item.filename } : {})
      }
    }
    return { type: 'text', text: formatFilePlaceholder(item) }
  }
  if (item.url !== undefined && item.mediaType === 'application/pdf') {
    return { type: 'document', source: { type: 'url', url: item.url }, ...(item.filename ? { title: item.filename } : {}) }
  }
  return { type: 'text', text: formatFilePlaceholder(item) }
}

function anthropicBlocks(message: IRMessage): unknown[] {
  // Anthropic requires all tool_result blocks ahead of user text/image blocks in the same user turn.
  const ordered = message.role === 'user'
    ? [...message.parts.filter((part) => part.type === 'tool_result'), ...message.parts.filter((part) => part.type !== 'tool_result')]
    : message.parts
  const allowMedia = message.role !== 'assistant'
  const blocks: unknown[] = []
  for (const part of ordered) {
    if (part.type === 'text' || part.type === 'image' || part.type === 'image_url' || part.type === 'file') {
      const encoded = encodeAnthropicContentPart(part, allowMedia)
      if (encoded) blocks.push(encoded)
    } else if (part.type === 'tool_call') {
      blocks.push({ type: 'tool_use', id: part.id, name: part.name, input: parseJsonValue(part.arguments || '{}', 'tool_call.arguments') })
    } else {
      const encodedItems = part.content.map((item) => encodeAnthropicContentPart(item, true)).filter((item): item is Record<string, unknown> => item !== null)
      const content = !encodedItems.length ? ''
        : encodedItems.length === 1 && encodedItems[0].type === 'text' ? encodedItems[0].text
          : encodedItems
      blocks.push({ type: 'tool_result', tool_use_id: part.toolCallId, content, ...(part.isError ? { is_error: true } : {}) })
    }
  }
  return blocks
}

function encodeChatUserPart(part: IRContent): Record<string, unknown> {
  if (part.type === 'text') return { type: 'text', text: part.text }
  if (part.type === 'image') {
    return { type: 'image_url', image_url: { url: `data:${part.mediaType};base64,${part.data}`, ...(part.detail ? { detail: part.detail } : {}) } }
  }
  if (part.type === 'image_url') {
    return { type: 'image_url', image_url: { url: part.url, ...(part.detail ? { detail: part.detail } : {}) } }
  }
  if (part.data !== undefined && part.mediaType.startsWith('audio/')) {
    const fmt = part.mediaType === 'audio/mpeg' || part.mediaType === 'audio/mp3' ? 'mp3' : part.mediaType.slice('audio/'.length)
    if (fmt === 'wav' || fmt === 'mp3') return { type: 'input_audio', input_audio: { data: part.data, format: fmt } }
  }
  if (part.data !== undefined) {
    const filename = part.filename || (part.mediaType === 'application/pdf' ? 'document.pdf' : 'attachment')
    return { type: 'file', file: { filename, file_data: `data:${part.mediaType};base64,${part.data}` } }
  }
  return { type: 'text', text: formatFilePlaceholder(part) }
}

function encodeChatRequest(request: IRRequest, hasReasoning: boolean): Record<string, unknown> {
  const messages: Record<string, unknown>[] = []
  if (request.system.length) messages.push({ role: 'system', content: request.system.join('\n\n') })
  for (const message of request.messages) {
    if (message.role === 'assistant') {
      const contentParts = message.parts.filter((part): part is IRContent => part.type === 'text' || part.type === 'image' || part.type === 'image_url' || part.type === 'file')
      const calls = message.parts.filter((part) => part.type === 'tool_call')
      const text = contentParts.map((part) => {
        if (part.type === 'text') return part.text
        if (part.type === 'image') return '[Assistant image attachment omitted]'
        if (part.type === 'image_url') return `[Assistant image: ${part.url}]`
        return formatFilePlaceholder(part)
      }).join('')
      if (!text && !calls.length) continue
      const item: Record<string, unknown> = { role: 'assistant', content: text || null }
      if (calls.length) item.tool_calls = calls.map((part) => part.type === 'tool_call' ? { id: part.id, type: 'function', function: { name: part.name, arguments: part.arguments || '{}' } } : null).filter(Boolean)
      messages.push(item)
      continue
    }
    // OpenAI Chat requires every role:'tool' response to immediately follow assistant(tool_calls), ahead of any user text/images.
    const toolResults = message.parts.filter((part): part is Extract<IRPart, { type: 'tool_result' }> => part.type === 'tool_result')
    const userParts: IRContent[] = message.parts.filter((part): part is IRContent => part.type === 'text' || part.type === 'image' || part.type === 'image_url' || part.type === 'file')
    const toolMediaFollowups: IRContent[] = []
    for (const part of toolResults) {
      const textChunks: string[] = []
      const mediaItems: IRContent[] = []
      for (const item of part.content) {
        if (item.type === 'text') { if (item.text) textChunks.push(item.text) }
        else if (item.type === 'file' && item.text !== undefined) textChunks.push(formatFilePlaceholder(item))
        else mediaItems.push(item)
      }
      let text = textChunks.join('')
      if (mediaItems.length) {
        const onlyImages = mediaItems.every((item) => item.type === 'image' || item.type === 'image_url')
        if (!text) text = onlyImages ? '[Image tool result attached in following user message]' : '[Attachment tool result attached in following user message]'
        toolMediaFollowups.push({ type: 'text', text: onlyImages ? `[Image from tool_call_id=${part.toolCallId}]` : `[Attachment from tool_call_id=${part.toolCallId}]` }, ...mediaItems)
      }
      messages.push({ role: 'tool', tool_call_id: part.toolCallId, content: part.isError ? formatErrorToolText(text) : text })
    }
    const trailing = [...toolMediaFollowups, ...userParts]
    if (trailing.length) {
      const first = trailing[0]
      if (trailing.length === 1 && first.type === 'text') {
        messages.push({ role: 'user', content: first.text })
      } else {
        messages.push({ role: 'user', content: trailing.map(encodeChatUserPart) })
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

function encodeResponsesContentPart(part: IRContent, role: 'user' | 'assistant'): Record<string, unknown> {
  const textType = role === 'assistant' ? 'output_text' : 'input_text'
  if (part.type === 'text') return { type: textType, text: part.text }
  if (part.type === 'image') {
    if (role === 'assistant') return { type: 'output_text', text: '[Assistant image attachment omitted]' }
    return { type: 'input_image', image_url: `data:${part.mediaType};base64,${part.data}`, ...(part.detail ? { detail: part.detail } : {}) }
  }
  if (part.type === 'image_url') {
    if (role === 'assistant') return { type: 'output_text', text: `[Assistant image: ${part.url}]` }
    return { type: 'input_image', image_url: part.url, ...(part.detail ? { detail: part.detail } : {}) }
  }
  if (role === 'assistant') return { type: 'output_text', text: formatFilePlaceholder(part) }
  if (part.data !== undefined && part.mediaType.startsWith('audio/')) {
    // OpenAI Responses /v1/responses does not accept input_audio on standard models; degrade to placeholder text.
    return { type: 'input_text', text: formatFilePlaceholder(part) }
  }
  if (part.data !== undefined) {
    const filename = part.filename || (part.mediaType === 'application/pdf' ? 'document.pdf' : 'attachment')
    return { type: 'input_file', filename, file_data: `data:${part.mediaType};base64,${part.data}` }
  }
  if (part.url !== undefined) {
    return { type: 'input_file', file_url: part.url }
  }
  return { type: 'input_text', text: formatFilePlaceholder(part) }
}

function encodeResponsesRequest(request: IRRequest): Record<string, unknown> {
  const input: Record<string, unknown>[] = []
  for (const message of request.messages) {
    let pending: IRContent[] = []
    const flush = (): void => {
      if (!pending.length) return
      input.push({
        type: 'message', role: message.role,
        content: pending.map((part) => encodeResponsesContentPart(part, message.role))
      })
      pending = []
    }
    const ordered = message.role === 'user'
      ? [...message.parts.filter((part) => part.type === 'tool_result'), ...message.parts.filter((part) => part.type !== 'tool_result')]
      : message.parts
    for (const part of ordered) {
      if (part.type === 'text' || part.type === 'image' || part.type === 'image_url' || part.type === 'file') pending.push(part)
      else if (part.type === 'tool_call') {
        flush()
        input.push({ type: 'function_call', call_id: part.id, name: part.name, ...(part.namespace ? { namespace: part.namespace } : {}), arguments: part.arguments || '{}' })
      } else {
        flush()
        const hasRichMedia = part.content.some((item) => item.type === 'image' || item.type === 'image_url' || (item.type === 'file' && (item.data !== undefined || item.url !== undefined)))
        if (hasRichMedia) {
          const items = part.content
            .filter((item) => item.type !== 'text' || item.text !== '')
            .map((item) => encodeResponsesContentPart(item, 'user'))
          if (part.isError) items.unshift({ type: 'input_text', text: '[Tool Error]' })
          input.push({ type: 'function_call_output', call_id: part.toolCallId, output: items })
        } else {
          const text = part.content.map((item) => item.type === 'text' ? item.text : item.type === 'file' ? formatFilePlaceholder(item) : '').join('')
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
  return typeof choice === 'string' ? choice : { type: 'function', name: choice.name, ...(choice.namespace ? { namespace: choice.namespace } : {}) }
}

function encodeGeminiContentPart(part: IRContent): Record<string, unknown> {
  if (part.type === 'text') return { text: part.text }
  if (part.type === 'image') return { inlineData: { mimeType: part.mediaType, data: part.data } }
  if (part.type === 'image_url') return { fileData: { mimeType: part.mediaType || inferMediaTypeFromUrl(part.url, 'image/png'), fileUri: part.url } }
  if (part.data !== undefined) return { inlineData: { mimeType: part.mediaType, data: part.data } }
  if (part.url !== undefined) return { fileData: { mimeType: part.mediaType, fileUri: part.url } }
  return { text: formatFilePlaceholder(part) }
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
      if (part.type === 'text' || part.type === 'image' || part.type === 'image_url' || part.type === 'file') {
        parts.push(encodeGeminiContentPart(part))
      } else if (part.type === 'tool_call') {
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
        const name = toolNames.get(part.toolCallId) || part.name
        if (!name) throw new ProtocolConversionError('tool_result.toolCallId', '缺少历史工具调用，无法确定函数名称')
        const textChunks: string[] = []
        const mediaItems: IRContent[] = []
        for (const item of part.content) {
          if (item.type === 'text') { if (item.text) textChunks.push(item.text) }
          else if (item.type === 'file' && item.data === undefined && item.url === undefined) textChunks.push(formatFilePlaceholder(item))
          else mediaItems.push(item)
        }
        const text = textChunks.join('')
        parts.push({
          functionResponse: {
            id: part.toolCallId,
            name,
            response: part.isError ? { error: text || 'Tool execution failed' } : { result: text },
            ...(mediaItems.length ? { parts: mediaItems.map(encodeGeminiContentPart) } : {})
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

/** 解码 Anthropic count_tokens 或 Gemini :countTokens（支持顶层 contents 与 generateContentRequest 包装）。 */
export function decodeCountTokensRequest(protocol: 'anthropic' | 'gemini', body: unknown, modelFromPath: string): IRRequest {
  const record = asRecord(body, 'body')
  if (protocol === 'gemini') {
    const wrapped = record.generateContentRequest ?? record.generate_content_request
    if (record.contents == null && wrapped != null) {
      const inner = asRecord(wrapped, 'generateContentRequest')
      const innerModel = typeof inner.model === 'string' && inner.model ? inner.model.replace(/^models\//, '') : modelFromPath
      return decodeRequest('gemini', inner, innerModel)
    }
  }
  return decodeRequest(protocol, record, modelFromPath)
}

function estimateTextTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let otherNonAscii = 0
  let ascii = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) ascii++
    else if ((code >= 0x3000 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af) || (code >= 0xf900 && code <= 0xfaff)) cjk++
    else otherNonAscii++
  }
  return Math.ceil(cjk * 0.7 + otherNonAscii * 0.6 + ascii * 0.25)
}

function estimateContentTokens(item: IRContent): number {
  if (item.type === 'text') return estimateTextTokens(item.text)
  if (item.type === 'image' || item.type === 'image_url') return item.detail === 'low' ? 256 : 768
  if (item.text !== undefined) return estimateTextTokens(item.text)
  if (item.data !== undefined) return Math.max(128, Math.min(8192, Math.ceil(item.data.length / 64)))
  return 128
}

/** 无原生计数接口（如 OpenAI Chat / Responses）时的确定性本地 Token 估算。 */
export function estimateRequestTokens(request: IRRequest): number {
  let total = 0
  if (request.system.length) {
    total += 4
    for (const text of request.system) total += estimateTextTokens(text)
  }
  for (const message of request.messages) {
    total += 4
    for (const part of message.parts) {
      if (part.type === 'text' || part.type === 'image' || part.type === 'image_url' || part.type === 'file') {
        total += estimateContentTokens(part)
      } else if (part.type === 'tool_call') {
        total += 8 + estimateTextTokens(part.name) + estimateTextTokens(part.arguments)
      } else {
        total += 6
        for (const item of part.content) total += estimateContentTokens(item)
      }
    }
  }
  for (const tool of request.tools) {
    total += 12 + estimateTextTokens(tool.name) + estimateTextTokens(tool.description)
    try { total += estimateTextTokens(JSON.stringify(tool.parameters)) } catch { /* ignore */ }
  }
  return Math.max(1, Math.round(total))
}
