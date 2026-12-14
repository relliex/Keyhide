import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders } from 'http'
import https from 'https'
import { decodeBoundedErrorBody, upstreamErrorDetail, isQuotaError } from './errors'
import type { ApiProtocol, UpstreamPlatform, UpstreamKey } from '../../shared/types'
import { protocolFromRoutePrefix } from '../../shared/protocols'
import { APP_VERSION } from '../../shared/version'

export const BACKEND_VERSION = APP_VERSION
const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])
const protocolHeaders = ['anthropic-version', 'anthropic-beta', 'anthropic-dangerous-direct-browser-access', 'openai-beta', 'openai-organization', 'openai-project', 'x-stainless-arch', 'x-stainless-lang', 'x-stainless-os', 'x-stainless-package-version', 'x-stainless-retry-count', 'x-stainless-runtime', 'x-stainless-runtime-version', 'x-stainless-timeout', 'x-goog-api-key']

function filteredHeaders(original: IncomingHttpHeaders | Record<string, string>): OutgoingHttpHeaders {
  const connection = original.connection
  const omitted = new Set([...hopByHop, ...String(connection || '').split(',').map((value) => value.trim().toLowerCase())])
  const result: OutgoingHttpHeaders = {}
  for (const [name, value] of Object.entries(original)) {
    if (value !== undefined && !omitted.has(name.toLowerCase())) result[name.toLowerCase()] = value
  }
  return result
}

export function buildUpstreamHeaders(platform: UpstreamPlatform, key: UpstreamKey, original: IncomingHttpHeaders = {}, body: Buffer | null = null, crossProtocol = false): OutgoingHttpHeaders {
  const headers = filteredHeaders(original)
  for (const name of ['host', 'authorization', 'x-api-key', 'x-goog-api-key', 'content-length', 'expect', ...(crossProtocol ? protocolHeaders : [])]) delete headers[name]
  if (crossProtocol) {
    delete headers.accept
    delete headers['accept-encoding']
    delete headers['content-type']
    headers.accept = platform.upstreamProtocol === 'gemini' ? 'application/json' : '*/*'
    headers['content-type'] = 'application/json'
  }
  headers['user-agent'] ||= `keyhide/${BACKEND_VERSION}`
  for (const [name, value] of Object.entries(platform.customHeaders)) headers[name.toLowerCase()] = value
  const protocol = platform.upstreamProtocol || (platform.type === 'anthropic' ? 'anthropic' : 'openai-chat')
  if (protocol === 'anthropic') {
    if (!headers['x-api-key']) headers['x-api-key'] = key.key
    headers['anthropic-version'] ||= '2023-06-01'
  } else if (protocol === 'gemini') {
    if (!headers['x-goog-api-key']) headers['x-goog-api-key'] = key.key
  } else if (platform.type !== 'custom' || (!headers.authorization && !headers['x-api-key'])) {
    headers.authorization = `Bearer ${key.key}`
  }
  if (body !== null) headers['content-length'] = String(body.length)
  return headers
}

export function responseHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders { return filteredHeaders(headers) }

export interface SplitProxyPath {
  /** 转发给上游的标准路径，已去掉 /chat、/responses、/claude、/gemini 等下游命名空间。 */
  upstreamPath: string
  platformId?: string
  /** 下游路径显式指定的协议；旧版 /v1 路径为空，仍按端点识别。 */
  namespaceProtocol?: ApiProtocol
}

export function splitProxyPath(path: string): SplitProxyPath {
  const queryIndex = path.indexOf('?')
  const pathname = queryIndex < 0 ? path : path.slice(0, queryIndex)
  const query = queryIndex < 0 ? '' : path.slice(queryIndex)
  if (pathname.includes('\\')) throw new Error('请求路径包含非法分隔符')
  const segments = pathname.split('/').filter(Boolean)
  for (const segment of segments) {
    let decoded: string
    try { decoded = decodeURIComponent(segment) } catch { throw new Error('请求路径编码无效') }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      throw new Error('请求路径不允许包含目录穿越段')
    }
  }
  const decodePlatformId = (value: string): string => {
    const platformId = decodeURIComponent(value)
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(platformId)) throw new Error('平台 ID 无效')
    return platformId
  }
  const namespaced = (start: number, platformId?: string): SplitProxyPath | null => {
    const protocol = protocolFromRoutePrefix(segments[start] || '')
    if (!protocol) return null
    const version = segments[start + 1]
    // Gemini 原生 API 同时存在 v1 与 v1beta 路径，其他协议只接受 v1。
    const accepted = protocol === 'gemini' ? ['v1', 'v1beta'] : ['v1']
    if (!accepted.includes(version || '')) throw new Error(`协议入口 /${segments[start]} 只接受 /${accepted.join(' 或 /')} 路径`)
    const rest = segments.slice(start + 1)
    return { upstreamPath: `/${rest.join('/')}${query}`, platformId, namespaceProtocol: protocol }
  }
  // /chat/...、/responses/...、/claude/...、/gemini/...
  const rootNamespace = namespaced(0)
  if (rootNamespace) return rootNamespace
  // /{platformId}/chat/... 等形式，保留显式平台绑定；不能把旧版 /v1/chat/completions 误判为平台前缀。
  if (segments.length >= 3 && !['v1', 'v1beta'].includes(segments[0]) && protocolFromRoutePrefix(segments[1])) {
    const platformId = decodePlatformId(segments[0])
    const platformNamespace = namespaced(1, platformId)
    if (platformNamespace) return platformNamespace
  }
  // 旧版 /v1 与 /v1beta 路径继续兼容，但无法区分 OpenAI Chat 与 Responses。
  if (pathname === '/v1' || pathname.startsWith('/v1/') || pathname === '/v1beta' || pathname.startsWith('/v1beta/')) return { upstreamPath: path }
  const match = /^\/([^/]+)(?=\/(?:v1|v1beta)(?:\/|$))/.exec(pathname)
  if (!match) throw new Error('请求路径必须以 /chat、/responses、/claude、/gemini、/v1、/v1beta 或 /{platformId}/... 开头')
  return { upstreamPath: path.slice(match[0].length), platformId: decodePlatformId(match[1]) }
}

/** 移除下游 Gemini query key，绝不把它转发给上游；无此参数时保持原始编码字节。 */
export function stripClientCredentialQuery(path: string): string {
  const index = path.indexOf('?')
  if (index < 0) return path
  const query = path.slice(index + 1)
  const retained = query.split('&').filter((part) => {
    const name = part.split('=', 1)[0]
    try { return decodeURIComponent(name.replace(/\+/g, ' ')).toLowerCase() !== 'key' }
    catch { return true }
  })
  if (retained.length === query.split('&').length) return path
  const next = retained.join('&')
  return `${path.slice(0, index)}${next ? `?${next}` : ''}`
}

/** Keep base prefixes, avoid /v1/v1, and carry both base and incoming query parameters. */
export function buildUpstreamUrl(baseUrl: string, incomingPath: string): URL {
  const url = new URL(baseUrl)
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP(S) upstream URLs are supported')
  const queryIndex = incomingPath.indexOf('?')
  let path = queryIndex < 0 ? incomingPath : incomingPath.slice(0, queryIndex)
  const query = queryIndex < 0 ? '' : incomingPath.slice(queryIndex + 1)
  const basePath = url.pathname.replace(/\/+$/, '')
  const targetRoot = /^\/(v1beta|v1)(?:\/|$)/.exec(path)?.[1]
  const baseRoot = /(?:^|\/)(v1beta|v1)$/.exec(basePath)?.[1]
  let expectedPrefix = basePath
  if (targetRoot && baseRoot === targetRoot) {
    path = path.slice(targetRoot.length + 1)
    url.pathname = `${basePath}${path || '/'}`
  } else if (targetRoot && baseRoot && baseRoot !== targetRoot) {
    // Avoid doubling /v1/v1beta/... when a Gemini platform baseUrl specifies /v1 and generation targets /v1beta.
    const parent = basePath.slice(0, -(baseRoot.length + 1))
    expectedPrefix = `${parent}/${targetRoot}`
    url.pathname = `${parent}${path}`
  } else {
    url.pathname = `${basePath}${path || '/'}`
  }
  if (expectedPrefix && url.pathname !== expectedPrefix && !url.pathname.startsWith(`${expectedPrefix}/`)) {
    throw new Error('上游路径越界')
  }
  const baseQuery = url.search.slice(1)
  url.search = baseQuery && query ? `${baseQuery}&${query}` : baseQuery || query
  return url
}

export class UpstreamTimeoutError extends Error {
  constructor() { super('上游响应超时'); this.name = 'UpstreamTimeoutError' }
}
export class ClientAbortError extends Error {
  constructor() { super('客户端已断开连接'); this.name = 'ClientAbortError' }
}

export interface OpenResponse { response: IncomingMessage; release: () => void }

/** Timeout before headers is absolute; thereafter it is an idle timeout, suitable for long SSE streams. */
export function openUpstream(method: string, target: URL, headers: OutgoingHttpHeaders, body: Buffer | null, timeoutMs: number, signal: AbortSignal): Promise<OpenResponse> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new ClientAbortError()); return }
    let response: IncomingMessage | undefined
    let settled = false
    let headerTimer: NodeJS.Timeout | undefined
    const request = (target.protocol === 'https:' ? https : http).request(target, { method, headers })
    const abort = (): void => { request.destroy(new ClientAbortError()); response?.destroy(new ClientAbortError()) }
    const release = (): void => {
      if (headerTimer) clearTimeout(headerTimer)
      request.setTimeout(0)
      signal.removeEventListener('abort', abort)
    }
    const fail = (error: Error): void => {
      if (!settled) { settled = true; release(); reject(error) }
      else response?.destroy(error)
    }
    signal.addEventListener('abort', abort, { once: true })
    headerTimer = setTimeout(() => request.destroy(new UpstreamTimeoutError()), Math.max(1, timeoutMs))
    request.setTimeout(Math.max(1, timeoutMs), () => request.destroy(new UpstreamTimeoutError()))
    request.on('error', fail)
    request.on('response', (incoming) => {
      response = incoming
      if (settled || signal.aborted) { incoming.destroy(); return }
      settled = true
      if (headerTimer) clearTimeout(headerTimer)
      headerTimer = undefined
      // Keep response errors handled even while the caller decides whether to retry.
      incoming.on('error', () => {})
      incoming.once('close', release)
      resolve({ response: incoming, release })
    })
    request.end(body ?? undefined)
  })
}

export async function collectResponse(response: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > limit) {
      response.destroy()
      throw new Error('上游响应超过允许的缓冲大小')
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks, size)
}

export function retryAfterMilliseconds(value: string | string[] | undefined): number | undefined {
  if (!value) return undefined
  const text = Array.isArray(value) ? value[0] : value
  const seconds = Number(text)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const date = Date.parse(text)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined
}

export function hasQuotaError(body: Buffer, contentEncoding?: string): boolean {
  const decoded = decodeBoundedErrorBody(body, contentEncoding)
  if (!decoded) return false
  try {
    const error = upstreamErrorDetail(JSON.parse(decoded.toString('utf8')))
    return !!error && isQuotaError(error)
  } catch { return false }
}

export function canRetry(method: string, statusCode: number, _headers: IncomingHttpHeaders, error?: unknown): boolean {
  // Idempotency keys belong to an upstream's own domain, not arbitrary platforms
  // or credentials chosen by failover. Never replay a possibly completed POST.
  if ([401, 403, 429].includes(statusCode)) return true
  const safe = ['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())
  if (error) return safe || ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes((error as NodeJS.ErrnoException).code || '')
  return safe && statusCode >= 500 && statusCode <= 504
}
