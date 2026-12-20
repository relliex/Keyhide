import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders } from 'http'
import https from 'https'
import { decodeBoundedErrorBody, upstreamErrorDetail, isQuotaError } from './errors'
import type { ApiProtocol, UpstreamPlatform, UpstreamKey } from '../../shared/types'
import { protocolFromRoutePrefix } from '../../shared/protocols'
import { APP_VERSION } from '../../shared/version'

export const BACKEND_VERSION = APP_VERSION
const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])
const protocolHeaders = ['anthropic-version', 'anthropic-beta', 'anthropic-dangerous-direct-browser-access', 'openai-beta', 'openai-organization', 'openai-project', 'originator', 'session-id', 'thread-id', 'x-client-request-id', 'x-stainless-arch', 'x-stainless-lang', 'x-stainless-os', 'x-stainless-package-version', 'x-stainless-retry-count', 'x-stainless-runtime', 'x-stainless-runtime-version', 'x-stainless-timeout', 'x-goog-api-key', 'x-goog-api-client']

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
    for (const name of Object.keys(headers)) {
      if (name.startsWith('x-codex-')) delete headers[name]
    }
    delete headers.accept
    delete headers['accept-encoding']
    delete headers['content-type']
    headers.accept = platform.upstreamProtocol === 'gemini' ? 'text/event-stream, application/json' : '*/*'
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

const unversionedV1Roots = new Set(['chat', 'responses', 'messages', 'complete', 'models', 'embeddings', 'completions', 'audio', 'files', 'uploads', 'images', 'batches', 'vector_stores', 'containers'])

export function splitProxyPath(path: string): SplitProxyPath {
  const queryIndex = path.indexOf('?')
  const pathname = queryIndex < 0 ? path : path.slice(0, queryIndex)
  const query = queryIndex < 0 ? '' : path.slice(queryIndex)
  if (pathname.includes('\\')) throw new Error('请求路径包含非法分隔符')
  const segments = pathname.split('/').filter(Boolean)
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]
    let decoded: string
    try { decoded = decodeURIComponent(segment) } catch { throw new Error('请求路径编码无效') }
    if (decoded === '.' || decoded === '..' || decoded.includes('\\')) {
      throw new Error('请求路径不允许包含目录穿越段')
    }
    if (decoded.includes('/')) {
      // Allow percent-encoded '/' only in a model-name segment directly under /models/<model>,
      // while rejecting any empty, '.' or '..' components to preserve path-traversal safety.
      const prev = segments[index - 1]
      const parts = decoded.split('/')
      if (prev !== 'models' || parts.some((part) => !part || part === '.' || part === '..')) {
        throw new Error('请求路径不允许包含目录穿越段')
      }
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
    const tail = segments.slice(start + 1)
    if (!tail.length) {
      // Bare protocol roots (/chat, /responses, /claude, /gemini) are valid unified output URLs for direct POST / full-URL clients.
      return { upstreamPath: `${protocol === 'gemini' ? '/v1beta' : '/v1'}${query}`, platformId, namespaceProtocol: protocol }
    }
    if (protocol === 'gemini') {
      if (tail[0] === 'v1' || tail[0] === 'v1beta') {
        // Collapse duplicated version prefixes such as /gemini/v1beta/v1beta/models/... or /gemini/v1/v1beta/models/...
        let versionIndex = 0
        while (versionIndex + 1 < tail.length && (tail[versionIndex + 1] === 'v1' || tail[versionIndex + 1] === 'v1beta')) versionIndex++
        return { upstreamPath: `/${tail.slice(versionIndex).join('/')}${query}`, platformId, namespaceProtocol: protocol }
      }
      // Gemini Files API upload path: /gemini/upload/v1beta/files or /gemini/upload/v1/files
      if (tail[0] === 'upload' && (tail[1] === 'v1' || tail[1] === 'v1beta')) {
        return { upstreamPath: `/${tail.join('/')}${query}`, platformId, namespaceProtocol: protocol }
      }
      // Clients such as @ai-sdk/google append /models/... or /files directly to baseURL /gemini.
      if (tail[0] === 'models' || tail[0] === 'files') {
        return { upstreamPath: `/v1beta/${tail.join('/')}${query}`, platformId, namespaceProtocol: protocol }
      }
      throw new Error(`协议入口 /${segments[start]} 只接受 /v1、/v1beta、/upload/v1beta、/models 或 /files 路径`)
    }
    if (tail[0] === 'v1') {
      // Collapse duplicated /v1/v1/... when clients append /v1/... to a /chat/v1 or /claude/v1 baseURL.
      let versionIndex = 0
      while (versionIndex + 1 < tail.length && tail[versionIndex + 1] === 'v1') versionIndex++
      return { upstreamPath: `/${tail.slice(versionIndex).join('/')}${query}`, platformId, namespaceProtocol: protocol }
    }
    // Clients such as @ai-sdk/anthropic or unversioned OpenAI setups append /messages, /chat/completions, /responses or /models directly.
    if (unversionedV1Roots.has(tail[0])) {
      return { upstreamPath: `/v1/${tail.join('/')}${query}`, platformId, namespaceProtocol: protocol }
    }
    throw new Error(`协议入口 /${segments[start]} 只接受 /v1 路径`)
  }
  // /chat/...、/responses/...、/claude/...、/gemini/...
  const rootNamespace = namespaced(0)
  if (rootNamespace) return rootNamespace
  // /{platformId}/chat、/{platformId}/responses/... 等形式，保留显式平台绑定；不能把旧版 /v1/chat/completions 误判为平台前缀。
  if (segments.length >= 2 && !['v1', 'v1beta', 'upload'].includes(segments[0]) && protocolFromRoutePrefix(segments[1])) {
    const platformId = decodePlatformId(segments[0])
    const platformNamespace = namespaced(1, platformId)
    if (platformNamespace) return platformNamespace
  }
  const collapseVersions = (list: string[]): string => {
    let versionIndex = 0
    while (versionIndex + 1 < list.length && (list[versionIndex + 1] === 'v1' || list[versionIndex + 1] === 'v1beta')) versionIndex++
    return `/${list.slice(versionIndex).join('/')}${query}`
  }
  // 旧版 /v1、/v1beta 与 Gemini /upload/v1beta 路径继续兼容。
  if (pathname === '/v1' || pathname.startsWith('/v1/') || pathname === '/v1beta' || pathname.startsWith('/v1beta/') || pathname.startsWith('/upload/v1/') || pathname.startsWith('/upload/v1beta/')) {
    if (segments.length >= 2 && (segments[1] === 'v1' || segments[1] === 'v1beta') && segments[0] !== 'upload') {
      return { upstreamPath: collapseVersions(segments) }
    }
    return { upstreamPath: path }
  }
  const match = /^\/([^/]+)(?=\/(?:v1|v1beta|upload\/v1|upload\/v1beta)(?:\/|$))/.exec(pathname)
  if (!match) throw new Error('请求路径必须以 /chat、/responses、/claude、/gemini、/v1、/v1beta 或 /{platformId}/... 开头')
  const tail = segments.slice(1)
  const upstreamPath = tail.length >= 2 && tail[0] !== 'upload' && (tail[1] === 'v1' || tail[1] === 'v1beta')
    ? collapseVersions(tail)
    : path.slice(match[0].length)
  return { upstreamPath, platformId: decodePlatformId(match[1]) }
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
  const uploadRoot = /^\/upload\/(v1beta|v1)(?:\/|$)/.exec(path)?.[1]
  const baseRoot = /(?:^|\/)(v1beta|v1)$/.exec(basePath)?.[1]
  const customOpenAIVersionBase = targetRoot === 'v1' && (/(?:^|\/)v[2-9]\d*$/.test(basePath) || /(?:^|\/)(?:v1|v1beta)\/openai$/i.test(basePath))
  let expectedPrefix = basePath
  if ((targetRoot && baseRoot === targetRoot) || customOpenAIVersionBase) {
    path = path.slice((targetRoot || 'v1').length + 1)
    url.pathname = `${basePath}${path || '/'}`
  } else if (uploadRoot && baseRoot) {
    // Gemini upload endpoint lives at <parent>/upload/v1beta/..., not <parent>/v1beta/upload/v1beta/...
    const parent = basePath.slice(0, -(baseRoot.length + 1))
    expectedPrefix = `${parent}/upload/${uploadRoot}`
    url.pathname = `${parent}${path}`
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
