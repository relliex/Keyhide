import { StringDecoder } from 'string_decoder'
import { gunzipSync, inflateSync, brotliDecompressSync, createGunzip, createInflate, createBrotliDecompress } from 'zlib'
import type { Transform } from 'stream'
import { geminiModelAction } from '../../shared/protocols'
import { upstreamErrorDetail, type UpstreamErrorDetail, type ErrorDetailOptions } from './errors'

export interface TokenUsage { prompt: number; completion: number }
const CAPTURE_LIMIT = 512 * 1024
const BODY_CAPTURE_LIMIT = 5 * 1024 * 1024
function count(value: unknown): number { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value)) : 0 }

/** Usage is independent of response validity: failed generation can still consume quota. */
export function responseTokenUsage(body: any): TokenUsage {
  const gemini = body?.usageMetadata
  if (gemini && typeof gemini === 'object') return {
    prompt: count(gemini.promptTokenCount),
    completion: Math.min(Number.MAX_SAFE_INTEGER, count(gemini.candidatesTokenCount) + count(gemini.thoughtsTokenCount))
  }
  const usage = body?.usage || body?.message?.usage || body?.response?.usage || body?.delta?.usage
  if (!usage || typeof usage !== 'object') return { prompt: 0, completion: 0 }
  return {
    prompt: Math.min(Number.MAX_SAFE_INTEGER, count(usage.prompt_tokens ?? usage.input_tokens) + (usage.prompt_tokens === undefined ? count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens) : 0)),
    completion: count(usage.completion_tokens ?? usage.output_tokens)
  }
}

/** Observe usage without buffering an unbounded binary response or SSE transcript. */
export class UsageTracker {
  private readonly decoder = new StringDecoder('utf8')
  private chunks: Buffer[] = []
  private bytes = 0
  private pendingLine = ''
  private eventData: string[] = []
  private eventBytes = 0
  private skipLine = false
  private afterCR = false
  readonly tokens: TokenUsage = { prompt: 0, completion: 0 }
  readonly stream: boolean
  private readonly json: boolean
  private readonly encoding: string
  private readonly compressionDecoder: Transform | null
  private compressionFailed = false
  private decodingEnded = false
  private finished = false
  private completion?: Promise<TokenUsage>
  errorDetail: UpstreamErrorDetail | null = null
  get error(): string | null { return this.errorDetail?.message ?? null }
  private eventName = ''

  constructor(contentType: string, contentEncoding?: string, private readonly errorOptions: ErrorDetailOptions = {}) {
    const encoding = (contentEncoding || '').trim().toLowerCase()
    this.encoding = encoding === 'identity' ? '' : encoding
    this.stream = /text\/event-stream/i.test(contentType)
    this.json = /(?:application\/(?:[\w.+-]*\+)?json)/i.test(contentType)
    // A streaming decoder bounds retained output to its chunks and our SSE event
    // limit, not the lifetime transcript. Await observe() for compressed streams.
    this.compressionDecoder = this.stream
      ? this.encoding === 'gzip' ? createGunzip()
        : this.encoding === 'deflate' ? createInflate()
        : this.encoding === 'br' ? createBrotliDecompress() : null
      : null
    this.compressionDecoder?.on('data', (chunk: Buffer) => this.readLines(this.decoder.write(chunk)))
    this.compressionDecoder?.on('error', () => { this.compressionFailed = true })
  }

  observe(chunk: Buffer): void | Promise<void> {
    if (this.finished || this.decodingEnded) return
    if (this.compressionDecoder) {
      const decoder = this.compressionDecoder
      if (this.compressionFailed || decoder.destroyed) return
      // Serialize observation with native forwarding, preventing a slow decoder
      // from accumulating an unbounded side queue. Decode errors are optional.
      return new Promise((resolve) => {
        const done = (): void => {
          decoder.removeListener('error', done)
          decoder.removeListener('close', done)
          resolve()
        }
        // Some zlib failures destroy the transform without invoking its pending
        // write callback. Neither corruption nor cancellation may stall native I/O.
        decoder.once('error', done)
        decoder.once('close', done)
        decoder.write(chunk, done)
      })
    }
    if (this.stream && !this.encoding) { this.readLines(this.decoder.write(chunk)); return }
    if (!this.json || this.stream) return
    this.bytes += chunk.length
    if (this.bytes <= BODY_CAPTURE_LIMIT) this.chunks.push(chunk)
    else this.chunks = []
  }

  /** Drain available decompressed bytes, including complete frames before a bad trailer. */
  finishAsync(): Promise<TokenUsage> {
    if (!this.completion) this.completion = (async () => {
      const decoder = this.compressionDecoder
      if (decoder && !decoder.destroyed && !decoder.readableEnded) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            decoder.removeListener('end', done)
            decoder.removeListener('error', done)
            decoder.removeListener('close', done)
            resolve()
          }
          decoder.once('end', done)
          decoder.once('error', done)
          decoder.once('close', done)
          decoder.end()
        })
      }
      this.decodingEnded = true
      return this.finish()
    })()
    return this.completion
  }

  finish(): TokenUsage {
    // Synchronous callers are used for uncompressed sources. Compressed SSE
    // callers await finishAsync(); early finish() still exposes observed totals.
    if (this.finished || (this.compressionDecoder && !this.decodingEnded)) return this.tokens
    this.finished = true
    if (this.stream) {
      this.readLines(this.decoder.end())
      if (this.pendingLine) this.processLine(this.pendingLine.replace(/\r$/, ''))
      this.processEvent()
    } else if (this.encoding) {
      if (this.bytes <= BODY_CAPTURE_LIMIT && this.json) {
        try {
          const buffer = Buffer.concat(this.chunks)
          const options = { maxOutputLength: BODY_CAPTURE_LIMIT }
          const decoded = this.encoding === 'gzip' ? gunzipSync(buffer, options) : this.encoding === 'deflate' ? inflateSync(buffer, options) : this.encoding === 'br' ? brotliDecompressSync(buffer, options) : null
          if (decoded) this.parse(decoded.toString('utf8'))
        } catch { /* Malformed or oversized compression must not interrupt passthrough. */ }
      }
    } else if (this.json && this.bytes <= BODY_CAPTURE_LIMIT) {
      this.parse(Buffer.concat(this.chunks).toString('utf8'))
    }
    this.chunks = []
    return this.tokens
  }

  private readLines(text: string): void {
    const append = (part: string): void => {
      if (this.skipLine) return
      if (this.pendingLine.length + part.length > CAPTURE_LIMIT) {
        this.pendingLine = ''; this.skipLine = true; this.eventData = []; this.eventBytes = 0
      } else this.pendingLine += part
    }
    let from = 0
    for (let index = 0; index < text.length; index++) {
      const char = text[index]
      if (this.afterCR) {
        this.afterCR = false
        if (char === '\n') { from = index + 1; continue }
      }
      if (char !== '\r' && char !== '\n') continue
      append(text.slice(from, index))
      if (!this.skipLine) this.processLine(this.pendingLine)
      this.pendingLine = ''; this.skipLine = false
      this.afterCR = char === '\r'; from = index + 1
    }
    append(text.slice(from))
  }

  private processLine(line: string): void {
    if (!line) { this.processEvent(); return }
    if (line.startsWith('event:')) { this.eventName = line.slice(6).trim().slice(0, 128); return }
    if (!line.startsWith('data:')) return
    const data = line.slice(5).replace(/^ /, '')
    this.eventBytes += data.length
    if (this.eventBytes <= CAPTURE_LIMIT) this.eventData.push(data)
    else this.eventData = []
  }

  private processEvent(): void {
    if (this.eventBytes <= CAPTURE_LIMIT) this.parse(this.eventData.join('\n'), this.eventName)
    this.eventData = []; this.eventBytes = 0; this.eventName = ''
  }

  private parse(text: string, event = ''): void {
    if (!text || text === '[DONE]') return
    try {
      const body = JSON.parse(text)
      const failure = upstreamErrorDetail(body, event, false, this.errorOptions)
      if (failure) this.errorDetail = failure
      const usage = responseTokenUsage(body)
      this.tokens.prompt = Math.max(this.tokens.prompt, usage.prompt)
      this.tokens.completion = Math.max(this.tokens.completion, usage.completion)
    } catch { /* Usage is optional; malformed events must never interfere with forwarding. */ }
  }
}

export interface RequestBodyShape {
  hasMessages: boolean
  hasInput: boolean
  hasContents: boolean
  hasPrompt: boolean
}

/** Metadata inspection never changes the bytes sent upstream. */
export function requestMetadata(body: Buffer | null, contentType: string, requestUrl: string): { model: string; stream: boolean; bodyShape?: RequestBodyShape } {
  let model = ''
  let stream = false
  let bodyShape: RequestBodyShape | undefined
  if (body && /(?:json|^\s*$)/i.test(contentType) && body.length <= 50 * 1024 * 1024) {
    try {
      const parsed = JSON.parse(body.toString('utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        model = typeof parsed.model === 'string' ? parsed.model.slice(0, 512) : ''
        stream = parsed.stream === true
        bodyShape = {
          hasMessages: Array.isArray(parsed.messages),
          hasInput: parsed.input !== undefined && parsed.input !== null,
          hasContents: Array.isArray(parsed.contents),
          hasPrompt: parsed.prompt !== undefined && parsed.prompt !== null
        }
      }
    } catch { /* Upstream decides how to handle non-JSON or malformed JSON. */ }
  } else if (body && /multipart\/form-data/i.test(contentType)) {
    // Inspect only small text model fields, never reserialize uploaded files/binary payloads.
    const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
    const marker = boundary && Buffer.from(`--${boundary[1] || boundary[2]}`)
    if (marker && marker.length <= 204) {
      let offset = 0
      while ((offset = body.indexOf(marker, offset)) >= 0) {
        const start = offset + marker.length
        const headerEnd = body.indexOf('\r\n\r\n', start)
        offset = start
        if (headerEnd < 0 || headerEnd - start > 8192) continue
        const header = body.subarray(start, headerEnd).toString('utf8')
        if (!/\bname="model"/i.test(header) || /\bfilename=/i.test(header)) continue
        const end = body.indexOf(marker, headerEnd + 4)
        if (end < 0 || end - headerEnd > 1028) break
        model = body.subarray(headerEnd + 4, end - 2).toString('utf8').slice(0, 512)
        break
      }
    }
  }
  try {
    const url = new URL(requestUrl, 'http://localhost')
    const gemini = geminiModelAction(url.pathname)
    if (gemini) {
      // Gemini 的模型与流式动作在 URL 路径中，必须优先于 body 元数据。
      model = gemini.model.slice(0, 512)
      stream = gemini.stream
    } else if (!model) {
      model = (url.searchParams.get('model') || '').slice(0, 512)
      const singleModel = /^\/v1\/models\/(.+)$/.exec(url.pathname)
      if (!model && singleModel) model = decodeURIComponent(singleModel[1]).slice(0, 512)
    }
  } catch { /* Bad paths are handled by routing, not metadata inspection. */ }
  return { model, stream, ...(bodyShape ? { bodyShape } : {}) }
}
