import { createHash, randomBytes } from 'crypto'
import type { ApiProtocol } from '../../shared/types'
import type { UpstreamErrorDetail } from '../upstream/errors'

export const GEMINI_THOUGHT_SIGNATURE_SKIP = 'skip_thought_signature_validator'
const THOUGHT_SIGNATURE_LIMIT = 2048
const MAX_THOUGHT_SIGNATURE_CHARS = 64 * 1024
const thoughtSignaturesById = new Map<string, string>()
const thoughtSignaturesByCall = new Map<string, string>()

function touchMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
}

function callSignatureKey(name: string, args: string): string {
  let payload: string
  try { payload = `${name}\0${canonicalJson(JSON.parse(args || '{}'))}` }
  catch { payload = `${name}\0${args || '{}'}` }
  // Hash to a fixed 64-byte digest so large tool arguments can never pin megabytes in the global LRU cache.
  return createHash('sha256').update(payload).digest('hex')
}

export function recordThoughtSignature(id: string, name: string, args: string, signature: string): void {
  if (!signature || signature.length > MAX_THOUGHT_SIGNATURE_CHARS) return
  if (id) touchMap(thoughtSignaturesById, id, signature, THOUGHT_SIGNATURE_LIMIT)
  if (name) touchMap(thoughtSignaturesByCall, callSignatureKey(name, args), signature, THOUGHT_SIGNATURE_LIMIT)
}

export function aliasThoughtSignature(fromId: string, toId: string, altName?: string, args?: string): void {
  if (!fromId) return
  const signature = thoughtSignaturesById.get(fromId)
  if (!signature) return
  if (toId && toId !== fromId) touchMap(thoughtSignaturesById, toId, signature, THOUGHT_SIGNATURE_LIMIT)
  if (altName) touchMap(thoughtSignaturesByCall, callSignatureKey(altName, args || '{}'), signature, THOUGHT_SIGNATURE_LIMIT)
}

export function lookupThoughtSignature(id: string, name: string, args: string): string | undefined {
  if (id && thoughtSignaturesById.has(id)) {
    const value = thoughtSignaturesById.get(id)!
    touchMap(thoughtSignaturesById, id, value, THOUGHT_SIGNATURE_LIMIT)
    return value
  }
  if (name) {
    const key = callSignatureKey(name, args)
    if (thoughtSignaturesByCall.has(key)) {
      const value = thoughtSignaturesByCall.get(key)!
      touchMap(thoughtSignaturesByCall, key, value, THOUGHT_SIGNATURE_LIMIT)
      return value
    }
  }
  return undefined
}

export function clearThoughtSignatures(): void {
  thoughtSignaturesById.clear()
  thoughtSignaturesByCall.clear()
}

/** Generate a 37-char ASCII tool call ID that fits OpenAI Chat (<=40), Anthropic (<=64) and Responses (<=64). */
export function generatedToolCallId(used: Set<string>): string {
  let id: string
  do { id = `keyhide_call_${randomBytes(12).toString('hex')}` } while (used.has(id))
  return id
}

function shortDigest(input: string, length = 10): string {
  return createHash('sha256').update(input).digest('hex').slice(0, length)
}

export function toolCallIdMaxLength(protocol: ApiProtocol): number {
  return protocol === 'openai-chat' ? 40 : 64
}

export function isValidToolCallId(id: string, protocol: ApiProtocol): boolean {
  if (!id || id.length > toolCallIdMaxLength(protocol)) return false
  if (protocol === 'anthropic') return /^[a-zA-Z0-9_-]+$/.test(id)
  if (protocol === 'openai-responses') return !/\s/.test(id)
  return true
}

export function createToolCallIdNormalizer(protocol: ApiProtocol): (id: string) => string {
  const max = toolCallIdMaxLength(protocol)
  const forward = new Map<string, string>()
  const used = new Set<string>()
  return (raw: string): string => {
    const existing = forward.get(raw)
    if (existing !== undefined) return existing
    let candidate = raw
    if (!isValidToolCallId(candidate, protocol) || used.has(candidate)) {
      const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '')
      const digest = shortDigest(raw, 10)
      const suffix = `_${digest}`
      const prefixBase = cleaned || 'call'
      const prefix = prefixBase.slice(0, Math.max(1, max - suffix.length))
      candidate = `${prefix}${suffix}`
      let salt = 0
      while (used.has(candidate)) {
        const extra = `_${shortDigest(`${raw}#${++salt}`, 10)}`
        candidate = `${prefixBase.slice(0, Math.max(1, max - extra.length))}${extra}`
      }
    }
    forward.set(raw, candidate)
    used.add(candidate)
    return candidate
  }
}

export function sanitizeResponseItemId(prefix: 'msg' | 'fc', rawId: string, suffix: string | number): string {
  const cleaned = rawId.replace(/[^a-zA-Z0-9_-]/g, '_')
  const stripped = cleaned.startsWith(`${prefix}_`) ? cleaned.slice(prefix.length + 1) : cleaned
  const base = `${prefix}_${stripped || 'item'}_${suffix}`
  if (base.length <= 64) return base
  const digest = shortDigest(`${prefix}:${rawId}:${suffix}`, 12)
  const tail = `_${suffix}_${digest}`
  const head = `${prefix}_${(stripped || 'item').slice(0, Math.max(1, 64 - prefix.length - 1 - tail.length))}`
  return `${head}${tail}`.slice(0, 64)
}

export interface ToolNameRef { name: string; namespace?: string }

export interface ToolNameMapper {
  readonly active: boolean
  toWire(name: string, namespace?: string): string
  fromWire(name: string): string
  fromWireDetail(name: string): ToolNameRef
}

function isValidToolName(name: string, protocol: ApiProtocol): boolean {
  if (!name) return false
  if (protocol === 'anthropic') return /^[a-zA-Z0-9_-]{1,128}$/.test(name)
  if (protocol === 'gemini') return /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,63}$/.test(name)
  return /^[a-zA-Z0-9_-]{1,64}$/.test(name)
}

export function createToolNameMapper(protocol: ApiProtocol, names: Iterable<string | ToolNameRef>): ToolNameMapper {
  const max = protocol === 'anthropic' ? 128 : 64
  const forward = new Map<string, string>()
  const reverse = new Map<string, ToolNameRef>()
  const used = new Set<string>()
  let active = false
  const keyOf = (name: string, namespace?: string): string => namespace ? `${namespace}\0${name}` : name
  const register = (original: string, namespace?: string): string => {
    const key = keyOf(original, namespace)
    const mapped = forward.get(key)
    if (mapped !== undefined) return mapped
    if (!namespace) {
      if (isValidToolName(original, protocol) && !used.has(original)) {
        forward.set(key, original)
        reverse.set(original, { name: original })
        used.add(original)
        return original
      }
    } else if (protocol === 'openai-responses') {
      if (isValidToolName(original, protocol) && !used.has(key)) {
        forward.set(key, original)
        reverse.set(original, { name: original, namespace })
        used.add(key)
        return original
      }
    }
    active = true
    const rawCombined = namespace && protocol !== 'openai-responses' ? `${namespace}__${original}` : original
    if (namespace && protocol !== 'openai-responses' && isValidToolName(rawCombined, protocol) && !used.has(rawCombined)) {
      forward.set(key, rawCombined)
      reverse.set(rawCombined, { name: original, namespace })
      used.add(rawCombined)
      return rawCombined
    }
    let cleaned = protocol === 'gemini'
      ? rawCombined.replace(/[^a-zA-Z0-9_.:-]/g, '_')
      : rawCombined.replace(/[^a-zA-Z0-9_-]/g, '_')
    if (protocol === 'gemini' && !/^[a-zA-Z_]/.test(cleaned)) cleaned = `t_${cleaned}`
    if (!cleaned) cleaned = 'tool'
    const makeCandidate = (salt: number): string => {
      const digest = shortDigest(salt ? `${key}#${salt}` : key, 10)
      const suffix = `_${digest}`
      return `${cleaned.slice(0, Math.max(1, max - suffix.length))}${suffix}`
    }
    let salt = 0
    let candidate = makeCandidate(0)
    while (used.has(candidate)) candidate = makeCandidate(++salt)
    forward.set(key, candidate)
    reverse.set(candidate, namespace ? { name: original, namespace } : { name: original })
    used.add(candidate)
    return candidate
  }
  for (const entry of names) {
    if (typeof entry === 'string') { if (entry) register(entry) }
    else if (entry.name) register(entry.name, entry.namespace)
  }
  return {
    get active() { return active },
    toWire(name: string, namespace?: string): string { return name ? register(name, namespace) : name },
    fromWire(name: string): string { return reverse.get(name)?.name ?? name },
    fromWireDetail(name: string): ToolNameRef { return reverse.get(name) ?? { name } }
  }
}

export function deepEqualJson(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== typeof right || left === null || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => deepEqualJson(item, right[index]))
  }
  if (typeof left === 'object') {
    const a = left as Record<string, unknown>, b = right as Record<string, unknown>
    const keysA = Object.keys(a).filter((key) => a[key] !== undefined)
    const keysB = Object.keys(b).filter((key) => b[key] !== undefined)
    if (keysA.length !== keysB.length) return false
    return keysA.every((key) => Object.hasOwn(b, key) && deepEqualJson(a[key], b[key]))
  }
  return false
}

/** 跨协议无法等价表达时抛出，调用方返回字段级 400 或网关错误。 */
export class ProtocolConversionError extends Error {
  readonly field: string
  constructor(field: string, message: string) {
    super(`${field}: ${message}`)
    this.name = 'ProtocolConversionError'
    this.field = field
  }
}

export type StopReason = 'stop' | 'length' | 'tool_calls' | 'stop_sequence' | 'content_filter' | 'error'

export interface IRTextPart { type: 'text'; text: string }
export interface IRImagePart { type: 'image'; mediaType: string; data: string; detail?: 'low' | 'high' }
export interface IRImageUrlPart { type: 'image_url'; url: string; mediaType?: string; detail?: 'low' | 'high' }
export interface IRFilePart { type: 'file'; mediaType: string; data?: string; text?: string; url?: string; filename?: string }
export interface IRToolCallPart { type: 'tool_call'; id: string; name: string; namespace?: string; arguments: string }
export interface IRToolResultPart { type: 'tool_result'; toolCallId: string; name?: string; content: IRContent[]; isError?: boolean }
export type IRContent = IRTextPart | IRImagePart | IRImageUrlPart | IRFilePart
export type IRPart = IRContent | IRToolCallPart | IRToolResultPart

export type IRRole = 'user' | 'assistant'
export interface IRMessage { role: IRRole; parts: IRPart[] }

export interface IRTool { name: string; namespace?: string; description: string; parameters: Record<string, unknown>; strict?: boolean }
export type IRToolChoice = 'auto' | 'none' | 'required' | { name: string; namespace?: string }

export interface IRResponseFormat {
  type: 'text' | 'json_object' | 'json_schema'
  name?: string
  description?: string
  schema?: Record<string, unknown>
  strict?: boolean
}

export interface IRReasoning {
  mode: 'adaptive' | 'enabled' | 'disabled'
  effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  budgetTokens?: number
  display?: 'omitted' | 'summarized'
  field: string
}

export interface IRRequest {
  model: string
  system: string[]
  messages: IRMessage[]
  tools: IRTool[]
  toolChoice?: IRToolChoice
  parallelToolCalls?: boolean
  responseFormat?: IRResponseFormat
  verbosity?: 'low' | 'medium' | 'high'
  reasoning?: IRReasoning
  maxTokens?: number
  temperature?: number
  topP?: number
  topK?: number
  stop?: string[]
  /** Original field names used for precise capability-boundary errors. */
  controlFields?: { topK?: string; stop?: string }
  stream: boolean
}

export interface IRUsage { input: number; output: number; cacheRead?: number; cacheWrite?: number; reasoning?: number }

export interface IRResponse {
  id: string
  model: string
  created: number
  content: IRPart[]
  stopReason: StopReason
  usage: IRUsage
}

export interface IRError extends UpstreamErrorDetail {}

export type IRStreamEvent =
  | { type: 'start'; id: string; model: string; usage?: Partial<IRUsage> }
  | { type: 'text_start'; index: number }
  | { type: 'text_delta'; index: number; text: string }
  | { type: 'text_end'; index: number }
  | { type: 'tool_start'; index: number; id: string; name: string; namespace?: string }
  | { type: 'tool_args_delta'; index: number; delta: string }
  | { type: 'tool_end'; index: number }
  | { type: 'finish'; stopReason: StopReason; usage: IRUsage }
  | ({ type: 'error' } & Omit<IRError, 'type'> & { errorType?: string })

export const PROTOCOL_FIELDS = ['anthropic', 'openai-chat', 'openai-responses', 'gemini'] as const

export function protocolName(protocol: ApiProtocol): string {
  return protocol === 'openai-chat' ? 'OpenAI Chat' : protocol === 'openai-responses' ? 'OpenAI Responses' : protocol === 'anthropic' ? 'Anthropic' : 'Gemini'
}

export function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProtocolConversionError(field, '必须是 JSON 对象')
  return value as Record<string, unknown>
}

export function asArray(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new ProtocolConversionError(field, '必须是数组')
  return value
}

export function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new ProtocolConversionError(field, '必须是字符串')
  return value
}

export function optionalNumber(value: unknown, field: string, positive = false): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || (positive && value <= 0)) throw new ProtocolConversionError(field, '必须是有效数字')
  return value
}

export function textParts(text: string): IRTextPart[] {
  return [{ type: 'text', text }]
}

export function textOf(parts: IRPart[]): string {
  return parts.filter((part): part is IRTextPart => part.type === 'text').map((part) => part.text).join('')
}

export function hasImages(parts: IRPart[]): boolean {
  return parts.some((part) => part.type === 'image' || part.type === 'image_url' || (part.type === 'tool_result' && part.content.some((item) => item.type === 'image' || item.type === 'image_url')))
}

export function isHttpUrl(url: string): boolean {
  return /^https?:\/\/\S+$/i.test(url.trim())
}

export function inferMediaTypeFromUrl(url: string, fallback = 'image/png'): string {
  const clean = url.split(/[?#]/, 1)[0].toLowerCase()
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg'
  if (clean.endsWith('.webp')) return 'image/webp'
  if (clean.endsWith('.gif')) return 'image/gif'
  if (clean.endsWith('.png')) return 'image/png'
  if (clean.endsWith('.pdf')) return 'application/pdf'
  if (clean.endsWith('.txt') || clean.endsWith('.md')) return 'text/plain'
  if (clean.endsWith('.mp3')) return 'audio/mpeg'
  if (clean.endsWith('.wav')) return 'audio/wav'
  return fallback
}

export function parseDataUrl(url: string, field: string): { mediaType: string; data: string } {
  const match = /^data:([^;,]+)(?:;[^;,]*)*;base64,(.*)$/si.exec(url)
  if (!match) throw new ProtocolConversionError(field, '只支持 base64 data URL 或 http(s) 图片地址')
  return { mediaType: match[1].trim(), data: match[2] }
}

export function parseJsonObject(value: string, field: string): Record<string, unknown> {
  const parsed = parseJsonValue(value, field)
  return asRecord(parsed, field)
}

export function parseJsonValue(value: string, field: string): unknown {
  try { return JSON.parse(value) } catch { throw new ProtocolConversionError(field, '工具参数不是有效 JSON') }
}

/** Normalize absent or empty-string tool arguments to '{}'; malformed or non-object JSON still throws. */
export function normalizeToolArguments(value: unknown, field: string): string {
  if (value === undefined || value === null) return '{}'
  if (typeof value === 'string') {
    if (!value.trim()) return '{}'
    parseJsonObject(value, field)
    return value
  }
  return JSON.stringify(asRecord(value, field))
}

export function usageTotal(usage: IRUsage | Partial<IRUsage> | undefined): number {
  if (!usage) return 0
  return (usage.input || 0) + (usage.output || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0)
}

export function emptyUsage(): IRUsage { return { input: 0, output: 0 } }

export function normalizeStopReason(value: string | undefined | null): StopReason {
  switch (value) {
    case 'length':
    case 'max_tokens':
    case 'MAX_TOKENS':
    case 'max_output_tokens':
    case 'model_context_window_exceeded':
      return 'length'
    case 'tool_calls':
    case 'tool_use':
    case 'toolUse':
    case 'function_call':
      return 'tool_calls'
    case 'stop_sequence':
      return 'stop_sequence'
    case 'content_filter':
    case 'SAFETY':
    case 'RECITATION':
    case 'refusal':
    case 'PROHIBITED_CONTENT':
    case 'BLOCKLIST':
    case 'SPII':
    case 'IMAGE_SAFETY':
    case 'IMAGE_PROHIBITED_CONTENT':
    case 'IMAGE_RECITATION':
    case 'MODEL_ARMOR':
      return 'content_filter'
    case 'error':
    case 'FAILED':
    case 'MALFORMED_FUNCTION_CALL':
    case 'UNEXPECTED_TOOL_CALL':
    case 'OTHER':
      return 'error'
    default:
      return 'stop'
  }
}

export function stopReasonToAnthropic(reason: StopReason): string {
  return reason === 'length' ? 'max_tokens' : reason === 'tool_calls' ? 'tool_use' : reason === 'content_filter' ? 'refusal' : reason === 'stop_sequence' ? 'stop_sequence' : 'end_turn'
}

export function stopReasonToChat(reason: StopReason): string {
  return reason === 'length' ? 'length' : reason === 'tool_calls' ? 'tool_calls' : reason === 'content_filter' ? 'content_filter' : 'stop'
}

export function stopReasonToGemini(reason: StopReason): string {
  return reason === 'length' ? 'MAX_TOKENS' : reason === 'content_filter' ? 'SAFETY' : reason === 'tool_calls' ? 'STOP' : 'STOP'
}

export function stopReasonToResponsesStatus(reason: StopReason): 'completed' | 'incomplete' {
  return reason === 'length' || reason === 'content_filter' ? 'incomplete' : 'completed'
}
