import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { randomBytes, timingSafeEqual } from 'crypto'
import { pipeline } from 'stream/promises'
import { Transform } from 'stream'
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders } from 'http'
import { gunzipSync, inflateSync, brotliDecompressSync, createGunzip, createInflate, createBrotliDecompress } from 'zlib'
import type { RequestLog, UpstreamPlatform, UpstreamKey, ApiProtocol, LogProtocol } from '../shared/types'
import { loadData, addLog, updatePlatformModels, setProxyRunning, setProxyStarting, flushData } from './database'
import { validateId, validateModels } from './config-validation'
import { selectUpstream, selectKey, markKeySuccess, markKeyError, recordPartialUsage, getAllAvailableModels, selectionIdentity, previewRoute, type RoutePreview, type SelectionResult } from './upstream/manager'
import { BACKEND_VERSION, buildUpstreamHeaders, buildUpstreamUrl, splitProxyPath, stripClientCredentialQuery, responseHeaders, openUpstream, collectResponse, canRetry, retryAfterMilliseconds, hasQuotaError, UpstreamTimeoutError, ClientAbortError, type SplitProxyPath } from './upstream/http'
import { requestMetadata, responseTokenUsage, UsageTracker, type TokenUsage } from './upstream/usage'
import { boundedErrorMessage, classifyUpstreamError, decodeBoundedErrorBody, isQuotaError, UpstreamResponseError, type ErrorMessageRedactor } from './upstream/errors'
import { detectGenerationProtocol, detectCountTokensProtocol, geminiModelAction, retargetSameProtocolPath, targetGenerationPath, PROTOCOL_LABELS } from '../shared/protocols'
import { decodeRequest, decodeCountTokensRequest, estimateRequestTokens, encodeRequestWithContext, decodeResponse, encodeResponse, decodeError, encodeErrorBody, pipeConvertedStream, aggregateStream, ProtocolConversionError, usageTotal, type IRRequest, type IRResponse, type IRUsage, type IRStreamEvent, type ToolNameMapper } from './protocols/index'
import { createStreamEncoder } from './protocols/stream'
import { retargetJsonModel } from './model-body'
import { configuredContextTokens } from '../shared/model-context'

let server: FastifyInstance | null = null
let starting: Promise<{ success: boolean; message: string }> | null = null
let stopping: Promise<{ success: boolean; message: string }> | null = null
const activeRequests = new Set<AbortController>()
let emitLog: ((log: RequestLog) => void) | null = null
let emitStatus: ((running: boolean) => void) | null = null
let emitData: (() => void) | undefined
const MAX_ATTEMPTS = 8
const ERROR_CAPTURE_LIMIT = 128 * 1024
const CONVERSION_CAPTURE_LIMIT = 10 * 1024 * 1024

class ConversionRequestError extends Error {
  constructor(message: string) { super(message); this.name = 'ConversionRequestError' }
}
class ConversionUpstreamError extends Error {
  constructor(message: string) { super(message); this.name = 'ConversionUpstreamError' }
}

export function setEmitCallbacks(logFn: (log: RequestLog) => void, statusFn: (running: boolean) => void, dataFn?: () => void): void {
  emitLog = logFn; emitStatus = statusFn; emitData = dataFn
}
function statusChanged(running: boolean): void {
  try { setProxyRunning(running) } catch (error) { console.error('Could not update runtime status:', error) }
  try { emitStatus?.(running) } catch (error) { console.error('Proxy status callback failed:', error) }
}

function validateApiKey(req: FastifyRequest): boolean {
  const bearer = typeof req.headers.authorization === 'string' ? /^Bearer\s+(\S+)$/i.exec(req.headers.authorization.trim())?.[1] : undefined
  const apiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : undefined
  const googleKey = typeof req.headers['x-goog-api-key'] === 'string' ? req.headers['x-goog-api-key'].trim() : undefined
  let queryKey: string | undefined
  try {
    for (const [name, value] of new URL(req.url, 'http://localhost').searchParams) {
      if (name.toLowerCase() === 'key' && value) queryKey ||= value
    }
  } catch { queryKey = undefined }
  const supplied = Buffer.from(bearer || apiKey || googleKey || queryKey || '')
  const expected = Buffer.from(loadData().proxy.maskedApiKey)
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

function logSecrets(selection: SelectionResult | null = null): string[] {
  const data = loadData()
  return [...new Set([data.proxy.maskedApiKey, ...data.platforms.flatMap((platform) => [...platform.keys.map((key) => key.key), ...Object.values(platform.customHeaders)]), ...(selection ? [selection.key.key, ...Object.values(selection.platform.customHeaders)] : [])])].filter(Boolean).sort((a, b) => b.length - a.length)
}

function encodeLogComponent(text: string): string {
  // Configuration accepts lone UTF-16 surrogates. Match URLSearchParams' repair
  // without ever allowing optional log encoding to throw URIError.
  return encodeURIComponent(text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, (part) => part.length === 2 ? part : '�'))
}

/** Longest suffix matching a credential prefix, with linear work and no retained cache. */
function clippedSecretLength(text: string, secret: string): number {
  if (secret.length < 2) return 0
  const prefix = new Uint32Array(secret.length)
  for (let index = 1, matched = 0; index < secret.length; index++) {
    while (matched && secret[index] !== secret[matched]) matched = prefix[matched - 1]
    if (secret[index] === secret[matched]) matched++
    prefix[index] = matched
  }
  let matched = 0
  const tail = text.slice(-(secret.length - 1))
  for (let index = 0; index < tail.length; index++) {
    const char = tail[index]
    while (matched && char !== secret[matched]) matched = prefix[matched - 1]
    if (char === secret[matched]) matched++
  }
  return matched
}

function redactText(text: string, secrets: string[], truncated = false): string {
  const replace = (value: string, insensitive = false): void => {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    text = insensitive ? text.replace(new RegExp(escaped, 'gi'), '[REDACTED]') : text.split(value).join('[REDACTED]')
    if (truncated && !text.endsWith('[REDACTED]')) {
      // A byte-bounded UTF-8 capture can finish inside a character. Disregard
      // decoder replacement characters only when a preceding key prefix matches.
      const repairedTail = /�+$/.exec(text)?.[0].length || 0
      const captured = repairedTail ? text.slice(0, -repairedTail) : text
      const length = clippedSecretLength(insensitive ? captured.toLowerCase() : captured, insensitive ? value.toLowerCase() : value)
      if (length) text = text.slice(0, -(length + repairedTail)) + '[REDACTED]'
    }
  }
  for (const secret of secrets) {
    replace(secret)
    const jsonEncoded = JSON.stringify(secret).slice(1, -1)
    if (jsonEncoded !== secret) replace(jsonEncoded)
    const encoded = encodeLogComponent(secret)
    if (encoded !== secret) {
      replace(encoded, true)
      replace(encoded.replace(/%20/g, '+'), true)
    }
  }
  return text
}

function messageRedactor(selection: SelectionResult | null = null): ErrorMessageRedactor {
  return (text, truncated) => {
    try { return redactText(text, logSecrets(selection), truncated) }
    catch { return '错误摘要不可用' } // Fail closed if optional diagnostic metadata is unavailable.
  }
}
function redactError(error: unknown, selection: SelectionResult | null = null): string {
  try { return boundedErrorMessage(error instanceof Error ? error.message : String(error), messageRedactor(selection)) }
  catch { return '错误摘要不可用' }
}

function logPath(path: string, secrets: string[]): string {
  const index = path.indexOf('?')
  if (index < 0) return redactText(path, secrets).slice(0, 16384)
  const sensitive = /^(?:api[-_]?key|key|token|access[-_]?token|auth|authorization|credentials?|password|secret|signature|client[-_]?secret)$/i
  const query = [...new URLSearchParams(path.slice(index + 1))].map(([name, value]) => {
    const redacted = sensitive.test(name) ? '[REDACTED]' : redactText(value, secrets)
    return `${encodeLogComponent(redactText(name, secrets))}=${encodeLogComponent(redacted).replace(/%5BREDACTED%5D/g, '[REDACTED]')}`
  }).join('&')
  return `${redactText(path.slice(0, index), secrets)}?${query}`.slice(0, 16384)
}

function logRequest(req: FastifyRequest, selection: SelectionResult | null, model: string, format: LogProtocol, statusCode: number, start: number, stream: boolean, error: string | null, tokens: TokenUsage = { prompt: 0, completion: 0 }): void {
  // Include metadata, redaction and construction in the optional-log boundary,
  // not just persistence/callbacks after the response has already completed.
  try {
    try { emitData?.() } catch (failure) { console.error('Could not refresh proxy statistics:', failure) }
    if (!loadData().proxy.logRequests) return
    const secrets = logSecrets(selection)
    const log: RequestLog = {
      id: randomBytes(12).toString('hex'), timestamp: Date.now(), method: redactText(req.method, secrets).slice(0, 32), path: logPath(req.url, secrets),
      format, model: redactText(model, secrets).slice(0, 512),
      resolvedModel: redactText(selection?.resolvedModel || '', secrets).slice(0, 512),
      upstreamProtocol: selection?.platform.upstreamProtocol,
      platformId: selection && secrets.includes(selection.platform.id) ? '[REDACTED]' : selection?.platform.id || '', platformName: redactText(selection?.platform.name || '', secrets).slice(0, 256),
      keyLabel: redactText(selection?.key.label || '', secrets).slice(0, 256), statusCode, duration: Math.max(0, Date.now() - start),
      promptTokens: tokens.prompt, completionTokens: tokens.completion, stream,
      error: error ? boundedErrorMessage(error, (text, truncated) => redactText(text, secrets, truncated)) : null, clientIp: req.ip || ''
    }
    addLog(log); emitLog?.(log)
  } catch (failure) {
    try { console.error('Failed to record proxy request:', failure) } catch { /* Diagnostics must also remain optional. */ }
  }
}

function requestFormat(path: string): LogProtocol {
  const pathname = path.split('?')[0]
  return /^\/v1\/(?:messages(?:\/|$)|complete(?:\/|$))/.test(pathname) ? 'anthropic' : 'openai-chat'
}

/** Infer the actual client endpoint even before a body parser or route handler runs. */
function clientProtocol(req: FastifyRequest): ApiProtocol {
  try {
    const path = splitProxyPath(stripClientCredentialQuery(req.url))
    const pathname = path.upstreamPath.split('?')[0]
    return detectGenerationProtocol(pathname) || detectCountTokensProtocol(pathname) || path.namespaceProtocol || (requestFormat(path.upstreamPath) === 'anthropic' ? 'anthropic' : 'openai-chat')
  } catch { return 'openai-chat' }
}

function localErrorBody(protocol: ApiProtocol, status: number, message: string, type: string): Record<string, unknown> {
  // Local failures have no upstream status to preserve. Supply Google's native
  // status explicitly without changing the shared provider error codec.
  const nativeStatus: Record<number, string> = {
    400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND',
    405: 'UNIMPLEMENTED', 408: 'DEADLINE_EXCEEDED', 409: 'ABORTED', 413: 'RESOURCE_EXHAUSTED',
    415: 'INVALID_ARGUMENT', 422: 'INVALID_ARGUMENT', 429: 'RESOURCE_EXHAUSTED', 499: 'CANCELLED',
    500: 'INTERNAL', 501: 'UNIMPLEMENTED', 502: 'UNAVAILABLE', 503: 'UNAVAILABLE', 504: 'DEADLINE_EXCEEDED'
  }
  return encodeErrorBody(protocol, status, { message, type, ...(protocol === 'gemini' ? { code: nativeStatus[status] || (status < 500 ? 'INVALID_ARGUMENT' : 'INTERNAL') } : {}) })
}

export function previewProxyRoute(input: { model: string; path: string; format?: LogProtocol }): RoutePreview {
  if (!input || typeof input.model !== 'string' || input.model.length > 512 || typeof input.path !== 'string' || input.path.length > 16384 || (input.format !== undefined && !PROTOCOL_LABELS[input.format])) {
    return { platformId: null, platformName: null, reason: '路由预览参数无效', error: '请填写合法的 model、path 和 format' }
  }
  try {
    const path = splitProxyPath(input.path)
    const detected = detectGenerationProtocol(path.upstreamPath.split('?')[0])
    const downstream = detected || path.namespaceProtocol
    const model = input.model || requestMetadata(null, '', path.upstreamPath).model
    return previewRoute(model, path.platformId, downstream || undefined)
  } catch (error) {
    return { platformId: null, platformName: null, reason: '请求路径无效', error: redactError(error) }
  }
}

function capturedError(protocol: ApiProtocol, status: number, body: Buffer, headers: IncomingHttpHeaders, selection: SelectionResult) {
  const decoded = decodeBoundedErrorBody(body, headers['content-encoding'])
  const detail = decodeError(protocol, status, decoded || Buffer.alloc(0), String(headers['content-type'] || ''), messageRedactor(selection))
  return { detail, summary: `HTTP ${status}: ${detail.message}`, quota: isQuotaError(detail) }
}

function responseProtocolFor(path: string): ApiProtocol | null {
  return detectGenerationProtocol(path.split('?')[0])
}

/**
 * Resolve the effective downstream generation protocol and canonical upstream path.
 * Supports:
 * 1) Unified bare output URLs (POST /chat, /responses, /claude, /gemini, with or without /v1 or /v1beta)
 * 2) Clients like CC Switch that append /v1/chat/completions onto /responses while sending a Responses payload (input)
 * 3) Single-chat /chat/completions with a Chat messages payload
 */
function resolveEffectiveDownstream(
  method: string,
  path: SplitProxyPath,
  metadata: { model: string; stream: boolean; bodyShape?: { hasMessages: boolean; hasInput: boolean; hasContents: boolean; hasPrompt: boolean } }
): { downstream: ApiProtocol | null; upstreamPath: string; stream: boolean; stripGeminiBodyMeta: boolean } {
  if (method !== 'POST') return { downstream: null, upstreamPath: path.upstreamPath, stream: metadata.stream, stripGeminiBodyMeta: false }
  const queryIndex = path.upstreamPath.indexOf('?')
  const pathname = queryIndex < 0 ? path.upstreamPath : path.upstreamPath.slice(0, queryIndex)
  const query = queryIndex < 0 ? '' : path.upstreamPath.slice(queryIndex)
  const pathProtocol = responseProtocolFor(path.upstreamPath)
  const shape = metadata.bodyShape
  // 1) Bare protocol entry POST (/chat, /chat/v1, /responses, /responses/v1, /claude, /claude/v1, /gemini, /gemini/v1beta)
  if (!pathProtocol && path.namespaceProtocol && (pathname === '/v1' || pathname === '/v1beta')) {
    if (path.namespaceProtocol === 'openai-chat') {
      if (shape?.hasInput && !shape.hasMessages) return { downstream: 'openai-responses', upstreamPath: `/v1/responses${query}`, stream: metadata.stream, stripGeminiBodyMeta: false }
      return { downstream: 'openai-chat', upstreamPath: `/v1/chat/completions${query}`, stream: metadata.stream, stripGeminiBodyMeta: false }
    }
    if (path.namespaceProtocol === 'openai-responses') {
      if (shape?.hasMessages && !shape.hasInput) return { downstream: 'openai-chat', upstreamPath: `/v1/chat/completions${query}`, stream: metadata.stream, stripGeminiBodyMeta: false }
      return { downstream: 'openai-responses', upstreamPath: `/v1/responses${query}`, stream: metadata.stream, stripGeminiBodyMeta: false }
    }
    if (path.namespaceProtocol === 'anthropic') {
      return { downstream: 'anthropic', upstreamPath: `/v1/messages${query}`, stream: metadata.stream, stripGeminiBodyMeta: false }
    }
    if (path.namespaceProtocol === 'gemini' && shape?.hasContents && metadata.model) {
      const sse = metadata.stream || /(?:^|[?&])alt=sse(?:&|$)/i.test(query)
      return { downstream: 'gemini', upstreamPath: targetGenerationPath('gemini', metadata.model, sse), stream: sse, stripGeminiBodyMeta: true }
    }
  }
  // 2) Client sent Responses JSON ({ input }) to /responses/(v1/)chat/completions (e.g. CC Switch without Full URL mode)
  if (pathProtocol === 'openai-chat' && path.namespaceProtocol === 'openai-responses' && shape?.hasInput && !shape.hasMessages) {
    return { downstream: 'openai-responses', upstreamPath: `/v1/responses${query}`, stream: metadata.stream, stripGeminiBodyMeta: false }
  }
  // 3) Client sent Chat JSON ({ messages }) to /chat/(v1/)responses
  if (pathProtocol === 'openai-responses' && path.namespaceProtocol === 'openai-chat' && shape?.hasMessages && !shape.hasInput) {
    return { downstream: 'openai-chat', upstreamPath: `/v1/chat/completions${query}`, stream: metadata.stream, stripGeminiBodyMeta: false }
  }
  // 4) Single-prefix /chat/completions with Chat messages payload (not legacy prompt completions)
  if (!pathProtocol && pathname === '/v1/completions' && path.namespaceProtocol === 'openai-chat' && shape?.hasMessages && !shape.hasPrompt) {
    return { downstream: 'openai-chat', upstreamPath: `/v1/chat/completions${query}`, stream: metadata.stream, stripGeminiBodyMeta: false }
  }
  return { downstream: pathProtocol, upstreamPath: path.upstreamPath, stream: metadata.stream, stripGeminiBodyMeta: false }
}

function patchModelBody(body: Buffer | null, model: string, requested: string): Buffer | null {
  if (!body || model === requested) return body
  try {
    return retargetJsonModel(body, model)
  } catch (error) {
    throw new ConversionRequestError(error instanceof Error ? error.message : '模型改名需要有效 JSON 对象')
  }
}

function convertedHeaders(headers: IncomingHttpHeaders, mode: 'json' | 'sse'): OutgoingHttpHeaders {
  const result = responseHeaders(headers)
  for (const name of ['content-type', 'content-length', 'content-encoding', 'etag', 'content-md5', 'accept-ranges', 'content-range', 'last-modified']) delete result[name]
  result['content-type'] = mode === 'sse' ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8'
  if (mode === 'sse') result['cache-control'] = 'no-cache'
  return result
}

function writeHead(reply: FastifyReply, status: number, headers: OutgoingHttpHeaders): void {
  reply.hijack()
  reply.raw.writeHead(status, { ...reply.getHeaders(), ...headers } as OutgoingHttpHeaders)
}

async function collectWithTimeout(response: IncomingMessage, limit: number, timeoutMs: number): Promise<Buffer> {
  const timer = setTimeout(() => response.destroy(new UpstreamTimeoutError()), Math.max(1, timeoutMs))
  try { return await collectResponse(response, limit) } finally { clearTimeout(timer) }
}

function streamSource(response: IncomingMessage): AsyncIterable<Buffer | string> {
  const encoding = String(response.headers['content-encoding'] || '').toLowerCase().trim()
  if (!encoding || encoding === 'identity') return response
  const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'deflate' ? createInflate() : encoding === 'br' ? createBrotliDecompress() : null
  if (!decoder) throw new ConversionUpstreamError(`不支持压缩编码 ${encoding}`)
  const onResponseError = (error: Error): void => { decoder.destroy(error) }
  const onResponseAborted = (): void => { decoder.destroy(new ConversionUpstreamError('上游压缩流意外中断')) }
  response.once('error', onResponseError)
  response.once('aborted', onResponseAborted)
  decoder.once('close', () => {
    response.removeListener('error', onResponseError)
    response.removeListener('aborted', onResponseAborted)
    response.unpipe(decoder)
    if (!response.complete) response.destroy()
  })
  response.pipe(decoder)
  return decoder
}

async function* observeConvertedSource(source: AsyncIterable<Buffer | string>, onUsage: (tokens: TokenUsage) => void): AsyncGenerator<Buffer | string> {
  const tracker = new UsageTracker('text/event-stream')
  try {
    for await (const chunk of source) {
      tracker.observe(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      onUsage({ ...tracker.tokens })
      yield chunk
    }
  } finally { onUsage({ ...tracker.finish() }) }
}

function tokenUsageFromIR(usage: IRUsage): TokenUsage {
  return { prompt: usage.input + (usage.cacheRead || 0) + (usage.cacheWrite || 0), completion: usage.output }
}

async function writeFrame(reply: FastifyReply, frame: string, signal: AbortSignal): Promise<void> {
  if (reply.raw.destroyed || reply.raw.writableEnded || signal.aborted) throw new ClientAbortError()
  if (reply.raw.write(frame)) return
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      reply.raw.removeListener('drain', onDrain)
      reply.raw.removeListener('close', onClose)
      reply.raw.removeListener('error', onClose)
      signal.removeEventListener('abort', onAbort)
    }
    const onDrain = (): void => { cleanup(); resolve() }
    const onClose = (): void => { cleanup(); reject(new ClientAbortError()) }
    const onAbort = (): void => { cleanup(); reject(new ClientAbortError()) }
    reply.raw.once('drain', onDrain)
    reply.raw.once('close', onClose)
    reply.raw.once('error', onClose)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function buildSyntheticStreamFrames(protocol: ApiProtocol, response: IRResponse, model: string): string[] {
  const encoder = createStreamEncoder(protocol, model)
  const events: IRStreamEvent[] = [{ type: 'start', id: response.id, model: response.model, usage: response.usage }]
  const parts: { type: 'text' | 'tool'; index: number; part: any }[] = []
  for (const [index, part] of response.content.entries()) {
    if (part.type === 'text' || part.type === 'tool_call') parts.push({ type: part.type === 'tool_call' ? 'tool' : 'text', index, part })
    else throw new ConversionUpstreamError('上游响应包含无法转换的内容块')
  }
  for (const item of parts) {
    if (item.type === 'text') {
      events.push({ type: 'text_start', index: item.index }, { type: 'text_delta', index: item.index, text: item.part.text }, { type: 'text_end', index: item.index })
    } else {
      events.push({ type: 'tool_start', index: item.index, id: item.part.id, name: item.part.name, ...(item.part.namespace ? { namespace: item.part.namespace } : {}) }, { type: 'tool_args_delta', index: item.index, delta: item.part.arguments || '{}' }, { type: 'tool_end', index: item.index })
    }
  }
  events.push({ type: 'finish', stopReason: response.stopReason, usage: response.usage })
  const frames: string[] = []
  for (const event of events) frames.push(...encoder.push(event))
  frames.push(...encoder.end())
  return frames
}

async function handleProxy(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const start = Date.now()
  const data = loadData()
  const incomingPath = stripClientCredentialQuery(req.url)
  const body = Buffer.isBuffer(req.body) ? req.body : null
  let path: SplitProxyPath
  try { path = splitProxyPath(incomingPath) }
  catch (error) {
    const message = redactError(error)
    reply.code(400).send(encodeErrorBody('openai-chat', 400, { message, type: 'invalid_request_error' }))
    logRequest(req, null, '', 'openai-chat', 400, start, false, message)
    return
  }
  const normalizedPathname = path.upstreamPath.split('?')[0]
  if (req.method === 'GET' && (normalizedPathname === '/v1/models' || normalizedPathname === '/v1beta/models')) {
    const kind: ModelListKind = path.namespaceProtocol === 'gemini' || normalizedPathname === '/v1beta/models'
      ? 'gemini'
      : path.namespaceProtocol === 'anthropic'
        ? 'anthropic'
        : path.namespaceProtocol
          ? 'openai'
          : 'auto'
    sendModelList(req, reply, kind, path.platformId)
    return
  }
  const metadata = requestMetadata(body, String(req.headers['content-type'] || ''), path.upstreamPath)
  const resolved = resolveEffectiveDownstream(req.method, path, metadata)
  const downstream = resolved.downstream
  const effectiveUpstreamPath = resolved.upstreamPath
  const countTokensProtocol = !downstream && req.method === 'POST' ? detectCountTokensProtocol(normalizedPathname) : null
  // 实际端点格式优先于入口前缀：入口只是接入提示，任意下游格式都应能自动转换到上游协议。
  const format: LogProtocol = downstream || countTokensProtocol || path.namespaceProtocol || requestFormat(effectiveUpstreamPath)
  const errorProtocol: ApiProtocol = downstream || countTokensProtocol || path.namespaceProtocol || 'openai-chat'
  const controller = new AbortController()
  let upstreamFailed = false
  let stream = resolved.stream
  let ir: IRRequest | null = null
  let countTokensIR: IRRequest | null = null
  const abort = (): void => { if (!reply.raw.writableFinished && !upstreamFailed) controller.abort() }
  req.raw.once('aborted', abort)
  reply.raw.once('close', abort)
  activeRequests.add(controller)
  const excluded = new Set<string>()
  let selection: SelectionResult | null = null
  let statusCode = 503
  let reportedError: string | null = null
  let usage: TokenUsage = { prompt: 0, completion: 0 }
  const completedAttemptUsage: TokenUsage = { prompt: 0, completion: 0 }
  let keyRecorded = false
  const remainingTime = (): number => data.proxy.timeout - (Date.now() - start)
  const getIR = (): IRRequest => {
    if (ir) return ir
    if (!downstream) throw new ConversionRequestError('该端点不支持跨协议转换')
    if (!body) throw new ConversionRequestError('跨协议转换需要 JSON 请求体')
    let parsed: unknown
    try { parsed = JSON.parse(body.toString('utf8')) } catch { throw new ConversionRequestError('请求体不是有效 JSON，无法进行跨协议转换') }
    try {
      ir = decodeRequest(downstream, parsed, metadata.model)
    } catch (error) {
      if (error instanceof ProtocolConversionError) throw new ConversionRequestError(error.message)
      throw error
    }
    stream = stream || ir.stream
    ir.stream = stream
    return ir
  }
  const getCountTokensIR = (): IRRequest => {
    if (countTokensIR) return countTokensIR
    if (!countTokensProtocol) throw new ConversionRequestError('该端点不支持 Token 计数转换')
    if (!body) throw new ConversionRequestError('Token 计数请求需要 JSON 请求体')
    let parsed: unknown
    try { parsed = JSON.parse(body.toString('utf8')) } catch { throw new ConversionRequestError('请求体不是有效 JSON，无法进行 Token 计数转换') }
    try {
      countTokensIR = decodeCountTokensRequest(countTokensProtocol, parsed, metadata.model)
    } catch (error) {
      if (error instanceof ProtocolConversionError) throw new ConversionRequestError(error.message)
      throw error
    }
    return countTokensIR
  }
  try {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (controller.signal.aborted) throw new ClientAbortError()
      selection = selectUpstream(metadata.model, data.settings.routeMode, data.settings.defaultPlatformId, path.platformId, excluded)
      if (!selection) break
      completedAttemptUsage.prompt += usage.prompt
      completedAttemptUsage.completion += usage.completion
      usage = { prompt: 0, completion: 0 }
      keyRecorded = false
      excluded.add(selectionIdentity(selection))
      const { platform, key } = selection
      const upstreamProtocol = platform.upstreamProtocol
      const converting = !!downstream && upstreamProtocol !== downstream
      const resolvedModel = selection.resolvedModel
      const remaining = remainingTime()
      if (remaining <= 0) throw new UpstreamTimeoutError()
      upstreamFailed = false
      if (countTokensProtocol && upstreamProtocol !== countTokensProtocol) {
        const countIR = getCountTokensIR()
        const sendCount = (count: number, headers: IncomingHttpHeaders = {}): void => {
          const payload = countTokensProtocol === 'anthropic' ? { input_tokens: count } : { totalTokens: count }
          statusCode = 200
          reportedError = null
          writeHead(reply, 200, convertedHeaders(headers, 'json'))
          reply.raw.end(JSON.stringify(payload))
        }
        if (upstreamProtocol === 'openai-chat' || upstreamProtocol === 'openai-responses' || !countIR.messages.length) {
          sendCount(estimateRequestTokens(countIR))
          return
        }
        let countTargetPath: string
        let countOutBody: Buffer
        try {
          const encoded = encodeRequestWithContext(upstreamProtocol, { ...countIR, model: resolvedModel, stream: false }).body
          if (upstreamProtocol === 'anthropic') {
            countTargetPath = '/v1/messages/count_tokens'
            const payload = { ...encoded }
            for (const key of ['stream', 'max_tokens', 'temperature', 'top_p', 'top_k', 'stop_sequences']) delete payload[key]
            countOutBody = Buffer.from(JSON.stringify(payload))
          } else {
            const cleanModel = resolvedModel.replace(/^models\//, '') || resolvedModel
            countTargetPath = `/v1beta/models/${encodeURIComponent(cleanModel)}:countTokens`
            const payload = { ...encoded }
            delete payload.generationConfig
            const wrapped = payload.systemInstruction != null || payload.tools != null || payload.toolConfig != null
              ? { generateContentRequest: { model: `models/${cleanModel}`, ...payload } }
              : { contents: payload.contents }
            countOutBody = Buffer.from(JSON.stringify(wrapped))
          }
        } catch (error) {
          if (error instanceof ProtocolConversionError) throw new ConversionRequestError(error.message)
          throw error
        }
        let upstreamResponse: IncomingMessage | undefined
        try {
          const target = buildUpstreamUrl(platform.baseUrl, countTargetPath)
          const headers = buildUpstreamHeaders(platform, key, req.headers, countOutBody, true)
          const upstream = await openUpstream('POST', target, headers, countOutBody, remaining, controller.signal)
          const response = upstream.response
          upstreamResponse = response
          statusCode = response.statusCode || 502
          const retryable = canRetry('POST', statusCode, req.headers)
          const alternate = retryable && attempt + 1 < MAX_ATTEMPTS && selectUpstream(metadata.model, data.settings.routeMode, data.settings.defaultPlatformId, path.platformId, excluded, true)
          if (alternate) {
            let errorBody: Buffer = Buffer.alloc(0)
            try { errorBody = await collectWithTimeout(response, ERROR_CAPTURE_LIMIT, remainingTime()) } catch { response.destroy() }
            finally { upstream.release() }
            const failure = capturedError(upstreamProtocol, statusCode, errorBody, response.headers, selection)
            markKeyError(platform.id, key.id, redactError(failure.summary, selection), statusCode, retryAfterMilliseconds(response.headers['retry-after']), failure.quota, key.key)
            keyRecorded = true
            continue
          }
          if (statusCode === 404 || statusCode === 405 || statusCode === 501) {
            response.resume()
            upstream.release()
            sendCount(estimateRequestTokens(countIR))
            return
          }
          if (statusCode >= 400 && statusCode !== 499) {
            let errorBody: Buffer = Buffer.alloc(0)
            try { errorBody = await collectWithTimeout(response, ERROR_CAPTURE_LIMIT, remainingTime()) } catch { response.destroy() }
            finally { upstream.release() }
            const failure = capturedError(upstreamProtocol, statusCode, errorBody, response.headers, selection)
            reportedError = failure.summary
            writeHead(reply, statusCode, convertedHeaders(response.headers, 'json'))
            reply.raw.end(JSON.stringify(encodeErrorBody(countTokensProtocol, statusCode, failure.detail)))
            markKeyError(platform.id, key.id, redactError(reportedError, selection), statusCode, retryAfterMilliseconds(response.headers['retry-after']), failure.quota, key.key)
            keyRecorded = true
            return
          }
          let responseBody: Buffer
          try { responseBody = await collectWithTimeout(response, CONVERSION_CAPTURE_LIMIT, remainingTime()) }
          finally { upstream.release() }
          let count: number | null = null
          try {
            const parsed = JSON.parse(decodeModelResponse(responseBody, response.headers['content-encoding']).toString('utf8')) as Record<string, unknown>
            const rawCount = upstreamProtocol === 'anthropic' ? parsed.input_tokens : parsed.totalTokens
            if (typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0) count = Math.floor(rawCount)
          } catch { /* fall back to local estimate */ }
          markKeySuccess(platform.id, key.id, 0, key.key)
          keyRecorded = true
          sendCount(count ?? estimateRequestTokens(countIR), response.headers)
          return
        } catch (error) {
          if (error instanceof ClientAbortError || controller.signal.aborted) throw error
          if (error instanceof ConversionRequestError) throw error
          statusCode = error instanceof UpstreamTimeoutError ? 504 : 502
          reportedError = redactError(error, selection)
          if (!keyRecorded) { markKeyError(platform.id, key.id, reportedError, statusCode, undefined, false, key.key); keyRecorded = true }
          if (reply.raw.headersSent || !canRetry('POST', statusCode, req.headers, error)) throw error
          if (attempt + 1 >= MAX_ATTEMPTS || !selectUpstream(metadata.model, data.settings.routeMode, data.settings.defaultPlatformId, path.platformId, excluded, true)) throw error
          void upstreamResponse
          continue
        }
      }
      let targetPath = effectiveUpstreamPath
      let outBody: Buffer | null = body
      let toolNames: ToolNameMapper | undefined
      if (downstream) {
        if (!converting) {
          if (upstreamProtocol === 'gemini') {
            if (resolvedModel !== metadata.model) targetPath = retargetSameProtocolPath(effectiveUpstreamPath, upstreamProtocol, resolvedModel)
            if (resolved.stripGeminiBodyMeta && body) {
              try {
                const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>
                delete parsed.model
                delete parsed.stream
                outBody = Buffer.from(JSON.stringify(parsed))
              } catch { /* keep raw body */ }
            }
          } else {
            outBody = patchModelBody(body, resolvedModel, metadata.model)
          }
        } else {
          // 跨协议统一请求上游流式：适配只支持流式或长任务较慢的供应商；
          // 下游要求非流式时再聚合为完整 JSON。
          const request = { ...getIR(), model: resolvedModel, stream: true }
          targetPath = targetGenerationPath(upstreamProtocol, resolvedModel, true)
          try {
            const encoded = encodeRequestWithContext(upstreamProtocol, request)
            outBody = Buffer.from(JSON.stringify(encoded.body))
            toolNames = encoded.toolNames
          } catch (error) {
            if (error instanceof ProtocolConversionError) throw new ConversionRequestError(error.message)
            throw error
          }
        }
      } else if (resolvedModel !== metadata.model) {
        // Model-bearing support endpoints also need alias retargeting, but must not
        // enter generation conversion or reserialize unrelated native payloads.
        const pathname = path.upstreamPath.split('?')[0]
        if (geminiModelAction(pathname)) {
          targetPath = retargetSameProtocolPath(path.upstreamPath, 'gemini', resolvedModel)
        } else if (req.method === 'POST' && pathname === '/v1/messages/count_tokens') {
          outBody = patchModelBody(body, resolvedModel, metadata.model)
        } else if (['GET', 'HEAD'].includes(req.method) && /^\/v1\/models\/.+$/.test(pathname)) {
          const query = path.upstreamPath.slice(pathname.length)
          targetPath = `/v1/models/${encodeURIComponent(resolvedModel)}${query}`
        }
      }
      let upstreamResponse: IncomingMessage | undefined
      try {
        const target = buildUpstreamUrl(platform.baseUrl, targetPath)
        const headers = buildUpstreamHeaders(platform, key, req.headers, outBody, converting)
        const upstream = await openUpstream(converting ? 'POST' : req.method, target, headers, outBody, remaining, controller.signal)
        const response = upstream.response
        upstreamResponse = response
        upstreamFailed = false
        response.once('error', () => { upstreamFailed = true })
        response.once('aborted', () => { upstreamFailed = true })
        statusCode = response.statusCode || 502
        const upstreamContentType = String(response.headers['content-type'] || '')
        const retryable = canRetry(converting ? 'POST' : req.method, statusCode, req.headers)
        const alternate = retryable && attempt + 1 < MAX_ATTEMPTS && selectUpstream(metadata.model, data.settings.routeMode, data.settings.defaultPlatformId, path.platformId, excluded, true)
        if (alternate) {
          // Only discarded retry responses are buffered, and even those are strictly bounded.
          let errorBody: Buffer = Buffer.alloc(0)
          const timer = setTimeout(() => response.destroy(new UpstreamTimeoutError()), Math.max(1, remainingTime()))
          try { errorBody = await collectResponse(response, ERROR_CAPTURE_LIMIT) } catch { response.destroy() }
          finally { clearTimeout(timer); upstream.release() }
          const failure = capturedError(upstreamProtocol, statusCode, errorBody, response.headers, selection)
          markKeyError(platform.id, key.id, redactError(failure.summary, selection), statusCode, retryAfterMilliseconds(response.headers['retry-after']), failure.quota, key.key)
          keyRecorded = true
          continue
        }

        if (converting && downstream) {
          if (statusCode >= 400 && statusCode !== 499) {
            let errorBody: Buffer = Buffer.alloc(0)
            try { errorBody = await collectWithTimeout(response, ERROR_CAPTURE_LIMIT, remainingTime()) } catch { response.destroy() }
            finally { upstream.release() }
            const failure = capturedError(upstreamProtocol, statusCode, errorBody, response.headers, selection)
            reportedError = failure.summary
            const payload = encodeErrorBody(downstream, statusCode, failure.detail)
            writeHead(reply, statusCode, convertedHeaders(response.headers, 'json'))
            reply.raw.end(JSON.stringify(payload))
            markKeyError(platform.id, key.id, redactError(reportedError, selection), statusCode, retryAfterMilliseconds(response.headers['retry-after']), failure.quota, key.key)
            keyRecorded = true
            return
          }
          if (statusCode < 200 || statusCode >= 300) {
            response.destroy()
            upstream.release()
            throw new ConversionUpstreamError(`上游 ${upstreamProtocol} 返回 HTTP ${statusCode}，不是有效生成响应`)
          }
          const wantsStream = stream
          const upstreamIsSSE = /text\/event-stream/i.test(upstreamContentType)
          if (wantsStream && upstreamIsSSE) {
            // Validate Content-Encoding decompression before committing HTTP 200 headers.
            let decodedSource: AsyncIterable<Buffer | string>
            try {
              decodedSource = streamSource(response)
            } catch (error) {
              response.destroy()
              upstream.release()
              throw error
            }
            const headers = convertedHeaders(response.headers, 'sse')
            writeHead(reply, statusCode, headers)
            let result: Awaited<ReturnType<typeof pipeConvertedStream>> | null = null
            try {
              result = await pipeConvertedStream({
                source: observeConvertedSource(decodedSource, (tokens) => { usage = tokens }), upstreamProtocol, downstreamProtocol: downstream, model: resolvedModel,
                redactMessage: messageRedactor(selection),
                toolNames,
                write: (frame) => writeFrame(reply, frame, controller.signal)
              })
            } catch (error) {
              if (error instanceof ClientAbortError || controller.signal.aborted) throw new ClientAbortError()
              if (error instanceof ProtocolConversionError) throw new ConversionUpstreamError(error.message)
              // Headers are already sent; emit a protocol-formatted SSE error frame and close cleanly with end().
              const detail = { message: redactError(error, selection), status: error instanceof UpstreamTimeoutError ? 504 : 502 }
              const fallbackEncoder = createStreamEncoder(downstream, resolvedModel)
              try {
                for (const frame of fallbackEncoder.push({ type: 'error', message: detail.message, status: detail.status })) {
                  await writeFrame(reply, frame, controller.signal)
                }
                if (!reply.raw.destroyed && !reply.raw.writableFinished) reply.raw.end()
              } catch { /* client already gone */ }
              throw error
            } finally { upstream.release(); if (!response.complete) response.destroy() }
            if (!result) throw new ConversionUpstreamError('上游流转换失败')
            if (result.error) {
              const detail = result.errorDetail || { message: result.error }
              statusCode = classifyUpstreamError(detail).status
              reportedError = redactError(detail.message, selection)
              recordPartialUsage(platform.id, key.id, Math.max(usage.prompt + usage.completion, usageTotal(result.usage)), key.key)
              // Do not penalize or disable a healthy upstream Key when failure came from local protocol conversion.
              if (!result.localConversionError) {
                markKeyError(platform.id, key.id, reportedError, statusCode, retryAfterMilliseconds(response.headers['retry-after']), isQuotaError(detail), key.key)
              }
            } else {
              markKeySuccess(platform.id, key.id, usageTotal(result.usage), key.key)
            }
            keyRecorded = true
            usage = { prompt: Math.max(usage.prompt, tokenUsageFromIR(result.usage).prompt), completion: Math.max(usage.completion, result.usage.output) }
            if (!response.complete) response.destroy()
            if (!reply.raw.writableFinished) reply.raw.end()
            return
          }
          if (!wantsStream && upstreamIsSSE) {
            let aggregated: IRResponse
            const aggregateTimer = setTimeout(() => response.destroy(new UpstreamTimeoutError()), Math.max(1, remainingTime()))
            try {
              aggregated = await aggregateStream(upstreamProtocol, observeConvertedSource(streamSource(response), (tokens) => { usage = tokens }), resolvedModel, messageRedactor(selection), toolNames)
            } catch (error) {
              if (error instanceof ClientAbortError || controller.signal.aborted) throw new ClientAbortError()
              if (error instanceof ProtocolConversionError) throw new ConversionUpstreamError(error.message)
              throw error
            } finally { clearTimeout(aggregateTimer); upstream.release(); if (!response.complete) response.destroy() }
            usage = tokenUsageFromIR(aggregated.usage)
            let payload: string
            try { payload = JSON.stringify(encodeResponse(downstream, aggregated)) }
            catch (error) {
              if (error instanceof ProtocolConversionError) throw new ConversionUpstreamError(error.message)
              throw error
            }
            writeHead(reply, statusCode, convertedHeaders(response.headers, 'json'))
            reply.raw.end(payload)
            markKeySuccess(platform.id, key.id, usageTotal(aggregated.usage), key.key)
            keyRecorded = true
            return
          }
          // Buffered JSON conversion for normal responses; HTTP errors were handled above.
          let responseBody: Buffer
          try { responseBody = await collectWithTimeout(response, CONVERSION_CAPTURE_LIMIT, remainingTime()) }
          finally { upstream.release() }
          let decodedBytes: Buffer
          try { decodedBytes = decodeModelResponse(responseBody, response.headers['content-encoding']) }
          catch { throw new ConversionUpstreamError('上游压缩响应无法解压') }
          const decodedText = decodedBytes.toString('utf8')
          // Sniff SSE payloads served under non-standard Content-Type (e.g. text/plain or omitted), including id:/retry: and bare CR endings.
          const sniffedSSE = /^(?:[\t ﻿]*(?::|(?:event|data|id|retry):)[^\r\n]*(?:\r\n|\n|\r))+/.test(decodedText) && /(?:^|\r|\n)data:/.test(decodedText)
          let decodedResponse: IRResponse
          if (sniffedSSE) {
            try {
              decodedResponse = await aggregateStream(upstreamProtocol, (async function* () { yield decodedBytes })(), resolvedModel, messageRedactor(selection), toolNames)
            } catch (error) {
              if (error instanceof UpstreamResponseError) throw error
              if (error instanceof ProtocolConversionError) throw new ConversionUpstreamError(error.message)
              throw new ConversionUpstreamError('上游返回了无法解析的流式响应')
            }
          } else {
            try {
              const parsed = JSON.parse(decodedText)
              if (upstreamProtocol === 'gemini' && Array.isArray(parsed)) {
                // Gemini streamGenerateContent without ?alt=sse (or relays ignoring alt=sse) returns a JSON array of chunks.
                decodedResponse = await aggregateStream('gemini', (async function* () {
                  for (const item of parsed) yield `data: ${JSON.stringify(item)}\n\n`
                })(), resolvedModel, messageRedactor(selection), toolNames)
              } else {
                usage = responseTokenUsage(parsed)
                decodedResponse = decodeResponse(upstreamProtocol, parsed, resolvedModel, messageRedactor(selection), toolNames)
              }
            } catch (error) {
              if (error instanceof UpstreamResponseError) throw error
              if (error instanceof ProtocolConversionError) throw new ConversionUpstreamError(error.message)
              throw new ConversionUpstreamError('上游返回了无法解析的 JSON 响应')
            }
          }
          usage = tokenUsageFromIR(decodedResponse.usage)
          let payload: string | null = null
          let syntheticFrames: string[] | null = null
          if (!wantsStream) {
            try { payload = JSON.stringify(encodeResponse(downstream, decodedResponse)) }
            catch (error) {
              if (error instanceof ProtocolConversionError) throw new ConversionUpstreamError(error.message)
              throw error
            }
          } else {
            try { syntheticFrames = buildSyntheticStreamFrames(downstream, decodedResponse, resolvedModel) }
            catch (error) {
              if (error instanceof ProtocolConversionError) throw new ConversionUpstreamError(error.message)
              throw error
            }
          }
          if (wantsStream && syntheticFrames) {
            writeHead(reply, statusCode, convertedHeaders(response.headers, 'sse'))
            for (const frame of syntheticFrames) await writeFrame(reply, frame, controller.signal)
            reply.raw.end()
          } else {
            writeHead(reply, statusCode, convertedHeaders(response.headers, 'json'))
            reply.raw.end(payload)
          }
          markKeySuccess(platform.id, key.id, usageTotal(decodedResponse.usage), key.key)
          keyRecorded = true
          return
        }

        // Same protocol (or non-generation endpoint): raw passthrough.
        const tracker = new UsageTracker(String(response.headers['content-type'] || ''), response.headers['content-encoding'], { generation: !!downstream, redactMessage: messageRedactor(selection) })
        stream ||= tracker.stream
        const errorChunks: Buffer[] = []
        let errorBytes = 0
        const observer = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            if (statusCode >= 400) {
              errorBytes += chunk.length
              if (errorBytes <= ERROR_CAPTURE_LIMIT) errorChunks.push(chunk)
              else errorChunks.length = 0
            }
            // Await only the bounded usage side decoder; the native chunk is never
            // decoded/re-encoded and writable backpressure propagates upstream.
            Promise.resolve(tracker.observe(chunk)).then(() => done(null, chunk), (error) => done(error))
          },
          flush(done) {
            tracker.finishAsync().then(() => done(), (error) => done(error))
          }
        })
        // Raw passthrough preserves binary bodies, SSE, content type, encoding, status and cookies.
        writeHead(reply, statusCode, responseHeaders(response.headers))
        try { await pipeline(response, observer, reply.raw) } finally { upstream.release(); usage = await tracker.finishAsync() }
        if (downstream && tracker.errorDetail && statusCode >= 200 && statusCode < 400) {
          statusCode = classifyUpstreamError(tracker.errorDetail).status
          reportedError = redactError(tracker.errorDetail.message, selection)
          recordPartialUsage(platform.id, key.id, usage.prompt + usage.completion, key.key)
          markKeyError(platform.id, key.id, reportedError, statusCode, retryAfterMilliseconds(response.headers['retry-after']), isQuotaError(tracker.errorDetail), key.key)
        } else if (statusCode >= 200 && statusCode < 400) {
          reportedError = null
          markKeySuccess(platform.id, key.id, usage.prompt + usage.completion, key.key)
        } else {
          const failure = capturedError(upstreamProtocol, statusCode, Buffer.concat(errorChunks), response.headers, selection)
          reportedError = failure.summary
          markKeyError(platform.id, key.id, redactError(reportedError, selection), statusCode, retryAfterMilliseconds(response.headers['retry-after']), failure.quota, key.key)
        }
        keyRecorded = true
        return
      } catch (error) {
        recordPartialUsage(platform.id, key.id, usage.prompt + usage.completion, key.key)
        if (error instanceof ClientAbortError || controller.signal.aborted) throw error
        if (error instanceof ConversionRequestError) throw error
        if (error instanceof UpstreamResponseError) {
          const detail = error.detail
          statusCode = classifyUpstreamError(detail).status
          reportedError = redactError(detail.message, selection)
          markKeyError(platform.id, key.id, reportedError, statusCode, retryAfterMilliseconds(upstreamResponse?.headers['retry-after']), isQuotaError(detail), key.key)
          keyRecorded = true
          // Generation bytes have already been consumed. Do not replay an in-band
          // failure, or treat it as success just because transport was HTTP 200.
          if (!reply.raw.headersSent) {
            writeHead(reply, statusCode, convertedHeaders(upstreamResponse?.headers || {}, 'json'))
            reply.raw.end(JSON.stringify(encodeErrorBody(downstream || 'openai-chat', statusCode, detail)))
          } else if (!reply.raw.writableFinished) reply.raw.end()
          return
        }
        statusCode = error instanceof UpstreamTimeoutError ? 504 : error instanceof ConversionUpstreamError ? 502 : 502
        reportedError = redactError(error, selection)
        if (!keyRecorded) { markKeyError(platform.id, key.id, reportedError, statusCode, undefined, false, key.key); keyRecorded = true }
        if (reply.raw.headersSent || !canRetry(converting ? 'POST' : req.method, statusCode, req.headers, error)) throw error
        if (attempt + 1 >= MAX_ATTEMPTS || !selectUpstream(metadata.model, data.settings.routeMode, data.settings.defaultPlatformId, path.platformId, excluded, true)) throw error
      }
    }
    reportedError = '没有符合路由规则的可用上游平台或 Key'
    statusCode = 503
    reply.code(statusCode).send(encodeErrorBody(errorProtocol, statusCode, { message: reportedError, type: 'server_error' }))
  } catch (error) {
    if (error instanceof ConversionRequestError) {
      statusCode = 400
      reportedError = redactError(error, selection)
      if (!reply.raw.headersSent) reply.code(400).send(encodeErrorBody(errorProtocol, 400, { message: reportedError, type: 'invalid_request_error' }))
      else if (!reply.raw.destroyed) reply.raw.destroy()
    } else if (error instanceof ConversionUpstreamError) {
      statusCode = 502
      reportedError = redactError(error, selection)
      if (!reply.raw.headersSent) reply.code(502).send(encodeErrorBody(errorProtocol, 502, { message: reportedError, type: 'upstream_error' }))
      else if (!reply.raw.destroyed) reply.raw.destroy()
    } else {
      const aborted = error instanceof ClientAbortError || controller.signal.aborted
      statusCode = aborted ? 499 : error instanceof UpstreamTimeoutError ? 504 : 502
      reportedError = aborted ? '客户端断开连接或服务已停止' : redactError(error, selection)
      if (!aborted && !reply.raw.headersSent && !reply.raw.destroyed) reply.code(statusCode).send(encodeErrorBody(errorProtocol, statusCode, { message: reportedError, type: 'upstream_error' }))
      else if (!reply.raw.destroyed && !reply.raw.writableFinished) reply.raw.destroy()
    }
  } finally {
    req.raw.removeListener('aborted', abort)
    reply.raw.removeListener('close', abort)
    activeRequests.delete(controller)
    logRequest(req, selection, metadata.model, format, statusCode, start, stream, reportedError, {
      prompt: completedAttemptUsage.prompt + usage.prompt,
      completion: completedAttemptUsage.completion + usage.completion
    })
  }
}

function modelList(): string[] { return getAllAvailableModels() }

function contextMetadata(id: string, platformId?: string): Record<string, unknown> {
  const maxInputTokens = configuredContextTokens(loadData(), id, platformId)
  return maxInputTokens === undefined ? {} : { max_input_tokens: maxInputTokens }
}

function openAIModelList(models: string[], platformId?: string): Record<string, unknown> {
  return { object: 'list', data: models.map((id) => ({ id, object: 'model', created: 0, owned_by: 'keyhide', ...contextMetadata(id, platformId) })), has_more: false, first_id: models[0] || null, last_id: models[models.length - 1] || null }
}

function anthropicModelList(models: string[], platformId?: string): Record<string, unknown> {
  return {
    data: models.map((id) => ({ id, type: 'model', display_name: id, created_at: new Date(0).toISOString(), ...contextMetadata(id, platformId) })),
    has_more: false, first_id: models[0] || null, last_id: models[models.length - 1] || null
  }
}

function geminiModelList(models: string[], platformId?: string): Record<string, unknown> {
  return { models: models.map((id) => {
    const limit = configuredContextTokens(loadData(), id, platformId)
    return { name: `models/${id}`, displayName: id, description: '', version: '', supportedGenerationMethods: ['generateContent', 'streamGenerateContent'], ...(limit === undefined ? {} : { inputTokenLimit: limit }) }
  }) }
}

type ModelListKind = 'openai' | 'anthropic' | 'gemini' | 'auto'

function sendModelList(req: FastifyRequest, reply: FastifyReply, kind: ModelListKind, platformId?: string): void {
  const models = platformId ? getAllAvailableModels(platformId) : modelList()
  // 模型目录始终由 Keyhide 返回，忽略分页/查询参数，避免不同上游协议在模型列表路径上返回 404。
  const actual = kind === 'auto' ? (typeof req.headers['anthropic-version'] === 'string' ? 'anthropic' : 'openai') : kind
  reply.send(actual === 'gemini' ? geminiModelList(models, platformId) : actual === 'anthropic' ? anthropicModelList(models, platformId) : openAIModelList(models, platformId))
}

function createServer(): FastifyInstance {
  const data = loadData()
  const Fastify = require('fastify') as typeof import('fastify').default
  const cors = data.proxy.cors ? require('@fastify/cors') as typeof import('@fastify/cors').default : undefined
  const app = Fastify({ logger: false, bodyLimit: 50 * 1024 * 1024, forceCloseConnections: true })
  if (cors) app.register(cors, { origin: '*', methods: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'], allowedHeaders: '*' })
  // Raw parsing supports JSON, multipart uploads, audio and vendor-specific formats without rewriting.
  app.removeAllContentTypeParsers()
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body))
  app.addHook('onRequest', async (req, reply) => {
    if (req.url.split('?')[0] === '/health' || (req.method === 'OPTIONS' && data.proxy.cors)) return
    if (!validateApiKey(req)) {
      const format = clientProtocol(req)
      reply.code(401).send(localErrorBody(format, 401, 'Invalid API key', 'authentication_error'))
      logRequest(req, null, '', format, 401, Date.now(), false, 'Invalid API key')
    }
  })
  const listRoute = (kind: ModelListKind, prefix?: string) => async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    sendModelList(req, reply, kind, prefix)
  }
  const platformListRoute = (kind: ModelListKind) => async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const platformId = (req.params as { platformId?: string }).platformId
    await listRoute(kind, platformId)(req, reply)
  }
  app.get('/v1/models', listRoute('auto'))
  app.get('/v1beta/models', listRoute('gemini'))
  app.get('/:platformId/v1/models', platformListRoute('auto'))
  app.get('/:platformId/v1beta/models', platformListRoute('gemini'))
  app.get('/chat/models', listRoute('openai'))
  app.get('/chat/v1/models', listRoute('openai'))
  app.get('/responses/models', listRoute('openai'))
  app.get('/responses/v1/models', listRoute('openai'))
  app.get('/claude/models', listRoute('anthropic'))
  app.get('/claude/v1/models', listRoute('anthropic'))
  app.get('/gemini/models', listRoute('gemini'))
  app.get('/gemini/v1/models', listRoute('gemini'))
  app.get('/gemini/v1beta/models', listRoute('gemini'))
  app.get('/:platformId/chat/models', platformListRoute('openai'))
  app.get('/:platformId/chat/v1/models', platformListRoute('openai'))
  app.get('/:platformId/responses/models', platformListRoute('openai'))
  app.get('/:platformId/responses/v1/models', platformListRoute('openai'))
  app.get('/:platformId/claude/models', platformListRoute('anthropic'))
  app.get('/:platformId/claude/v1/models', platformListRoute('anthropic'))
  app.get('/:platformId/gemini/models', platformListRoute('gemini'))
  app.get('/:platformId/gemini/v1/models', platformListRoute('gemini'))
  app.get('/:platformId/gemini/v1beta/models', platformListRoute('gemini'))
  app.all('/v1', handleProxy)
  app.all('/v1/*', handleProxy)
  app.all('/v1beta', handleProxy)
  app.all('/v1beta/*', handleProxy)
  app.all('/upload/v1/*', handleProxy)
  app.all('/upload/v1beta/*', handleProxy)
  app.all('/:platformId/v1', handleProxy)
  app.all('/:platformId/v1/*', handleProxy)
  app.all('/:platformId/v1beta', handleProxy)
  app.all('/:platformId/v1beta/*', handleProxy)
  app.all('/:platformId/upload/v1/*', handleProxy)
  app.all('/:platformId/upload/v1beta/*', handleProxy)
  for (const prefix of ['chat', 'responses', 'claude', 'gemini']) {
    app.all(`/${prefix}`, handleProxy)
    app.all(`/${prefix}/*`, handleProxy)
    app.all(`/:platformId/${prefix}`, handleProxy)
    app.all(`/:platformId/${prefix}/*`, handleProxy)
  }
  app.get('/health', async (_req, reply) => reply.send({ status: 'ok', service: 'keyhide', version: BACKEND_VERSION }))
  app.setErrorHandler((error, req, reply) => {
    const code = error && typeof error === 'object' && 'statusCode' in error ? error.statusCode : undefined
    const status = typeof code === 'number' && Number.isInteger(code) && code >= 400 && code < 600 ? code : 500
    const message = status === 500 ? 'Proxy internal error' : redactError(error instanceof Error ? error : 'Invalid request')
    const format = clientProtocol(req)
    reply.code(status).send(localErrorBody(format, status, message, status < 500 ? 'invalid_request_error' : 'server_error'))
    logRequest(req, null, '', format, status, Date.now(), false, message)
  })
  return app
}

export async function startProxy(): Promise<{ success: boolean; message: string }> {
  if (stopping) await stopping
  if (starting) return starting
  if (server) return { success: false, message: '服务已在运行' }
  setProxyStarting(true)
  starting = (async () => {
    let app: FastifyInstance | null = null
    try {
      const { proxy } = loadData()
      app = createServer()
      await app.listen({ port: proxy.port, host: proxy.host })
      server = app
      statusChanged(true)
      return { success: true, message: `代理服务已启动: http://${proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host}:${proxy.port}` }
    } catch (error) {
      if (app) await app.close().catch(() => {})
      server = null; statusChanged(false)
      return { success: false, message: `启动失败: ${redactError(error)}` }
    }
  })()
  try { return await starting } finally { starting = null; setProxyStarting(false) }
}

export async function stopProxy(): Promise<{ success: boolean; message: string }> {
  if (starting) await starting
  if (stopping) return stopping
  if (!server) return { success: false, message: '服务未运行' }
  const app = server
  stopping = (async () => {
    try {
      for (const controller of activeRequests) controller.abort()
      await app.close()
      server = null; statusChanged(false)
      try { flushData() } catch (error) { return { success: true, message: `代理服务已停止；统计保存失败: ${redactError(error)}` } }
      return { success: true, message: '代理服务已停止' }
    } catch (error) { return { success: false, message: `停止失败: ${redactError(error)}` } }
  })()
  try { return await stopping } finally { stopping = null }
}

export function isProxyRunning(): boolean { return server !== null }

function decodeModelResponse(buffer: Buffer, encoding?: string): Buffer {
  const normalized = (encoding || '').trim().toLowerCase()
  const options = { maxOutputLength: CONVERSION_CAPTURE_LIMIT }
  if (normalized === 'gzip') return gunzipSync(buffer, options)
  if (normalized === 'deflate') return inflateSync(buffer, options)
  if (normalized === 'br') return brotliDecompressSync(buffer, options)
  return buffer
}

export async function fetchUpstreamModels(platformId: string): Promise<string[]> {
  validateId(platformId)
  const data = loadData()
  const platform = data.platforms.find((item) => item.id === platformId)
  if (!platform) throw new Error('平台不存在')
  const controller = new AbortController()
  activeRequests.add(controller)
  const started = Date.now()
  const models: string[] = []
  let cursor = ''
  const seenCursors = new Set<string>()
  const gemini = platform.upstreamProtocol === 'gemini'
  try {
    for (let page = 0; page < 20; page++) {
      const excluded = new Set<string>()
      let pageBody: any = null
      let lastError: unknown = new Error('平台没有可用的 API Key')
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const key = selectKey(platform, excluded)
        if (!key) break
        excluded.add(`${platform.id}:${key.id}`)
        const remaining = data.proxy.timeout - (Date.now() - started)
        if (remaining <= 0) throw new UpstreamTimeoutError()
        try {
          const target = gemini
            ? buildUpstreamUrl(platform.baseUrl, `/v1beta/models${cursor ? `?pageToken=${encodeURIComponent(cursor)}` : ''}`)
            : buildUpstreamUrl(platform.baseUrl, `/v1/models${cursor ? `?after_id=${encodeURIComponent(cursor)}` : ''}`)
          const upstream = await openUpstream('GET', target, buildUpstreamHeaders(platform, key), null, remaining, controller.signal)
          const timer = setTimeout(() => upstream.response.destroy(new UpstreamTimeoutError()), remaining)
          let responseBody: Buffer
          try { responseBody = await collectResponse(upstream.response, 5 * 1024 * 1024) }
          finally { clearTimeout(timer); upstream.release() }
          const status = upstream.response.statusCode || 502
          if (status < 200 || status >= 300) {
            markKeyError(platform.id, key.id, `HTTP ${status}`, status, retryAfterMilliseconds(upstream.response.headers['retry-after']), hasQuotaError(responseBody, upstream.response.headers['content-encoding']), key.key)
            lastError = new Error(`上游返回 HTTP ${status}`)
            if (canRetry('GET', status, {})) continue
            throw lastError
          }
          pageBody = JSON.parse(decodeModelResponse(responseBody, upstream.response.headers['content-encoding']).toString('utf8'))
          const list = gemini
            ? Array.isArray(pageBody.models) ? pageBody.models : null
            : Array.isArray(pageBody.data) ? pageBody.data : Array.isArray(pageBody.models) ? pageBody.models : null
          if (!list) throw new Error('上游模型列表缺少 data/models 数组')
          const pageModels = list.map((item: any) => {
            if (typeof item === 'string') return item
            if (gemini && typeof item?.name === 'string') return item.name.replace(/^models\//, '')
            return item?.id || item?.name
          }).filter((model: unknown) => typeof model === 'string' && model.trim())
          models.push(...validateModels(pageModels))
          if (models.length > 20000) throw new Error('上游模型列表超过 20000 个，原模型列表保持不变')
          if (list.length && !pageModels.length) throw new Error('上游模型列表没有有效的模型 ID')
          markKeySuccess(platform.id, key.id, 0, key.key)
          break
        } catch (error) {
          lastError = error
          if (controller.signal.aborted) throw new ClientAbortError()
          if (!(error instanceof UpstreamTimeoutError) && !(error as NodeJS.ErrnoException).code) throw error
          // Only transport failures reach this retry branch; ordinary 4xx/invalid JSON are not replayed.
          markKeyError(platform.id, key.id, redactError(error), error instanceof UpstreamTimeoutError ? 504 : 502, undefined, false, key.key)
        }
      }
      if (!pageBody) throw lastError
      if (gemini ? !pageBody.nextPageToken : pageBody.has_more !== true) {
        const result = validateModels(models)
        const current = loadData().platforms.find((item) => item.id === platformId)
        const source = (item: UpstreamPlatform) => JSON.stringify([item.baseUrl, item.type, item.upstreamProtocol, item.customHeaders, item.keys.map((key) => key.key)])
        if (!current || source(current) !== source(platform)) throw new Error('平台配置已改变，旧的模型获取结果未保存，请重新获取')
        updatePlatformModels(platformId, result)
        return result
      }
      cursor = gemini ? pageBody.nextPageToken : pageBody.last_id || models[models.length - 1]
      if (typeof cursor !== 'string' || !cursor || seenCursors.has(cursor)) throw new Error('上游模型分页游标无效')
      seenCursors.add(cursor)
    }
    throw new Error('上游模型分页超过 20 页，原模型列表保持不变')
  } finally { activeRequests.delete(controller) }
}

export async function testConnection(platformId: string): Promise<{ success: boolean; message: string }> {
  try {
    const models = await fetchUpstreamModels(platformId)
    return { success: true, message: `连接成功，共获取到 ${models.length} 个模型` }
  } catch (error) { return { success: false, message: `连接失败: ${redactError(error)}` } }
}
