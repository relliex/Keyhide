import { gunzipSync, inflateSync, brotliDecompressSync } from 'zlib'

/** Provider diagnostics, kept separately from the HTTP status already sent downstream. */
export interface UpstreamErrorDetail {
  message: string
  type?: string
  code?: string
  status?: number | string
}

export class UpstreamResponseError extends Error {
  constructor(readonly detail: UpstreamErrorDetail) {
    super(detail.message)
    this.name = 'UpstreamResponseError'
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
function diagnostic(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value.slice(0, 4096) : undefined
}
export type ErrorMessageRedactor = (message: string, truncated: boolean) => string
export interface ErrorDetailOptions { generation?: boolean; redactMessage?: ErrorMessageRedactor }

/** Keep only a bounded input, redact it (including a clipped tail), then cap the stored summary. */
export function boundedErrorMessage(message: string, redact?: ErrorMessageRedactor, truncated = false): string {
  const captured = message.slice(0, 128 * 1024)
  return (redact ? redact(captured, truncated || captured.length < message.length) : captured).slice(0, 4096)
}
function messageString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}
function httpStatus(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d{3}$/.test(value) ? Number(value) : NaN
  return Number.isInteger(number) && number >= 400 && number <= 599 ? number : undefined
}

/** Inspect only explicit error envelopes/failed terminals, not arbitrary generated text. */
export function upstreamErrorDetail(value: unknown, event = '', force = false, options: ErrorDetailOptions = {}): UpstreamErrorDetail | null {
  // Gemini streamGenerateContent HTTP errors are often wrapped in a 1-element JSON array: [{"error":{...}}].
  const unwrapped = Array.isArray(value) && value.length === 1 && record(value[0]) ? value[0] : value
  const body = record(unwrapped)
  if (!body) return force && typeof value === 'string' ? { message: boundedErrorMessage(value, options.redactMessage) } : null
  const response = record(body.response)
  const nested = body.error ?? response?.error
  const failed = options.generation !== false && (['failed', 'cancelled'].includes(String(body.status)) || ['failed', 'cancelled'].includes(String(response?.status)) || body.type === 'response.failed')
  if (!force && !nested && body.type !== 'error' && event !== 'error' && !failed) return null
  const error = record(nested) || (response && failed ? response : body)
  const rawType = error.type === 'error' ? error.error_type : error.type
  const type = diagnostic(rawType)
  const code = diagnostic(error.code) || (typeof error.code === 'number' && Number.isFinite(error.code) ? String(error.code) : undefined)
  const status = typeof error.status === 'number' && Number.isFinite(error.status) ? error.status : diagnostic(error.status)
  return {
    message: boundedErrorMessage(messageString(error.message) || messageString(nested) || messageString(error.error) || (type && type !== 'error' ? messageString(rawType) : undefined) || messageString(error.code) || code || (failed ? '上游响应失败或已取消' : '上游返回错误'), options.redactMessage),
    ...(type && type !== 'error' && type !== 'response.failed' ? { type } : {}),
    ...(code ? { code } : {}), ...(status !== undefined ? { status } : {})
  }
}

const quotaCodes = new Set(['insufficient_quota', 'quota_exhausted', 'billing_hard_limit_reached', 'credit_balance_too_low'])
export function isQuotaError(error: UpstreamErrorDetail): boolean {
  return [error.code, error.type].some((value) => !!value && quotaCodes.has(value.toLowerCase()))
}

export interface ErrorClassification { status: number; kind: 'request' | 'authentication' | 'permission' | 'rate_limit' | 'upstream' }
const statusNames: Record<string, number> = {
  invalid_request: 400, invalid_request_error: 400, context_length_exceeded: 400, invalid_argument: 400,
  authentication_error: 401, invalid_api_key: 401, unauthenticated: 401,
  permission_error: 403, permission_denied: 403, access_denied: 403,
  not_found: 404, request_too_large: 413, request_too_large_error: 413, payload_too_large: 413,
  unprocessable_entity: 422,
  rate_limit_error: 429, rate_limit_exceeded: 429, rate_limit: 429, resource_exhausted: 429,
  insufficient_quota: 429, quota_exhausted: 429, billing_hard_limit_reached: 429, credit_balance_too_low: 429,
  api_error: 500, server_error: 500, internal_server_error: 500, internal: 500,
  overloaded_error: 529, unavailable: 503, deadline_exceeded: 504
}

/** Message-only fallback is deliberately limited to explicit context/token-limit excess. */
function contextExceeded(message: string): boolean {
  const maximum = /\bmaximum context length is (\d[\d,]*) tokens\b[\s\S]*\b(?:requested|resulted in) (\d[\d,]*) tokens\b/i.exec(message)
  const prompt = /\bprompt is too long:\s*(\d[\d,]*) tokens\s*>\s*(\d[\d,]*) maximum\b/i.exec(message)
  const count = (value: string): number => Number(value.replace(/,/g, ''))
  return !!maximum && count(maximum[2]) > count(maximum[1])
    || !!prompt && count(prompt[1]) > count(prompt[2])
    || /\bcontext (?:length|window) (?:is |was |has been )?exceeded\b/i.test(message)
    || /\b(?:exceeds?|exceeded) (?:the )?(?:maximum |max(?:imum)? allowed )?context (?:length|window)\b/i.test(message)
    || /\binput token count\b[\s\S]*\bexceeds? (?:the )?maximum (?:number of tokens|token (?:count|limit))\b/i.test(message)
}

export function classifyUpstreamError(error: UpstreamErrorDetail, transportStatus?: number): ErrorClassification {
  // A real HTTP error is authoritative. In-band errors on HTTP 2xx need their own
  // status; unknown errors stay gateway failures, never fabricated client 400s.
  let status = httpStatus(transportStatus) ?? httpStatus(error.status) ?? httpStatus(error.code)
  if (status === undefined) {
    for (const value of [error.code, error.status, error.type]) {
      if (typeof value === 'string' && Object.hasOwn(statusNames, value.toLowerCase())) { status = statusNames[value.toLowerCase()]; break }
    }
  }
  status ??= contextExceeded(error.message) ? 400 : 502
  const kind = status === 401 ? 'authentication' : status === 403 ? 'permission' : status === 429 ? 'rate_limit' : status < 500 ? 'request' : 'upstream'
  return { status, kind }
}

export function errorType(error: UpstreamErrorDetail, status: number): string {
  if (error.type) return error.type
  const kind = classifyUpstreamError(error, status).kind
  return kind === 'request' ? 'invalid_request_error' : kind === 'authentication' ? 'authentication_error' : kind === 'permission' ? 'permission_error' : kind === 'rate_limit' ? 'rate_limit_error' : 'upstream_error'
}

const googleStatuses: Record<number, string> = {
  400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND',
  408: 'DEADLINE_EXCEEDED', 409: 'ABORTED', 413: 'INVALID_ARGUMENT', 415: 'INVALID_ARGUMENT', 422: 'INVALID_ARGUMENT',
  429: 'RESOURCE_EXHAUSTED', 499: 'CANCELLED', 500: 'INTERNAL', 501: 'UNIMPLEMENTED',
  502: 'UNAVAILABLE', 503: 'UNAVAILABLE', 504: 'DEADLINE_EXCEEDED', 529: 'UNAVAILABLE'
}
const googleNames = new Set(Object.values(googleStatuses))
export function googleErrorStatus(error: UpstreamErrorDetail, status: number): string {
  for (const value of [error.status, error.code]) if (typeof value === 'string' && googleNames.has(value)) return value
  return googleStatuses[status] || (status < 500 ? 'INVALID_ARGUMENT' : 'INTERNAL')
}

/** Optional diagnostics have their own input/output cap, independent of native forwarding. */
export function decodeBoundedErrorBody(body: Buffer, contentEncoding?: string, limit = 128 * 1024): Buffer | null {
  if (body.length > limit) return null
  const encoding = (contentEncoding || '').trim().toLowerCase()
  const options = { maxOutputLength: limit }
  try {
    return !encoding || encoding === 'identity' ? body
      : encoding === 'gzip' ? gunzipSync(body, options)
      : encoding === 'deflate' ? inflateSync(body, options)
      : encoding === 'br' ? brotliDecompressSync(body, options) : null
  } catch { return null }
}
