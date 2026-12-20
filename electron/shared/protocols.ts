import type { ApiProtocol, LogProtocol } from './types'

export const PROTOCOL_LABELS: Record<LogProtocol, string> = {
  anthropic: 'Anthropic Messages',
  'openai-chat': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  gemini: 'Gemini generateContent',
  // 1.0.1 遗留日志值
  openai: 'OpenAI Chat Completions'
}

export const PROTOCOL_SHORT_LABELS: Record<LogProtocol, string> = {
  anthropic: 'Anthropic',
  'openai-chat': 'Chat',
  'openai-responses': 'Responses',
  gemini: 'Gemini',
  openai: 'Chat'
}

export const PROTOCOL_OPTIONS: { value: ApiProtocol; label: string }[] = [
  { value: 'anthropic', label: 'Anthropic Messages' },
  { value: 'openai-chat', label: 'OpenAI Chat Completions' },
  { value: 'openai-responses', label: 'OpenAI Responses API' },
  { value: 'gemini', label: 'Gemini Native generateContent' }
]

/** 四个下游协议各自使用独立路径前缀，避免客户端把 Chat 与 Responses 混在同一个 /v1 入口。 */
export const PROTOCOL_ROUTE_PREFIX: Record<ApiProtocol, string> = {
  anthropic: 'claude',
  'openai-chat': 'chat',
  'openai-responses': 'responses',
  gemini: 'gemini'
}

/** 供 UI 展示的基础地址路径，四个输出模式各自对应独立简洁前缀。 */
export const PROTOCOL_BASE_PATH: Record<ApiProtocol, string> = {
  anthropic: '/claude',
  'openai-chat': '/chat',
  'openai-responses': '/responses',
  gemini: '/gemini'
}

/** 统一给所有客户端与 SDK 使用的接入地址；后端自动兼容省略/携带/重复 /v1 及直连 POST。 */
export const PROTOCOL_SDK_BASE_PATH: Record<ApiProtocol, string> = {
  anthropic: '/claude',
  'openai-chat': '/chat',
  'openai-responses': '/responses',
  gemini: '/gemini'
}

/** 实际生成端点的路径，例如 /chat/v1/chat/completions。 */
export const PROTOCOL_ENDPOINT_PATH: Record<ApiProtocol, string> = {
  anthropic: '/claude/v1/messages',
  'openai-chat': '/chat/v1/chat/completions',
  'openai-responses': '/responses/v1/responses',
  gemini: '/gemini/v1beta/models/{model}:generateContent'
}

export function protocolFromRoutePrefix(prefix: string): ApiProtocol | null {
  for (const [protocol, value] of Object.entries(PROTOCOL_ROUTE_PREFIX)) {
    if (value === prefix) return protocol as ApiProtocol
  }
  return null
}

export function protocolLabel(value: string | null | undefined): string {
  if (!value) return '未记录'
  return PROTOCOL_LABELS[value as LogProtocol] || value
}

/** 从下游路径识别生成接口；只有这四种生成端点参与跨协议转换。 */
export function detectGenerationProtocol(pathname: string): ApiProtocol | null {
  if (pathname === '/v1/messages') return 'anthropic'
  if (pathname === '/v1/chat/completions') return 'openai-chat'
  if (pathname === '/v1/responses') return 'openai-responses'
  const gemini = geminiModelAction(pathname)
  if (gemini && ['generateContent', 'streamGenerateContent'].includes(gemini.action)) return 'gemini'
  return null
}

/** 从下游路径识别 Token 计数接口（Anthropic count_tokens 与 Gemini :countTokens）。 */
export function detectCountTokensProtocol(pathname: string): 'anthropic' | 'gemini' | null {
  if (pathname === '/v1/messages/count_tokens') return 'anthropic'
  const gemini = geminiModelAction(pathname)
  if (gemini && gemini.action === 'countTokens') return 'gemini'
  return null
}

const GEMINI_MODEL_ACTIONS = new Set([
  'generateContent',
  'streamGenerateContent',
  'countTokens',
  'embedContent',
  'batchEmbedContents',
  'asyncBatchEmbedContent',
  'predict',
  'predictLongRunning',
  'generateAnswer',
  'generateText',
  'generateMessage',
  'countTextTokens',
  'countMessageTokens',
  'embedText',
  'batchEmbedText'
])

/** Gemini 原生路径中的模型与动作，例如 /v1beta/models/gemini-2.0:generateContent，支持含 / 与 : 的模型名。 */
export function geminiModelAction(pathname: string): { version: 'v1' | 'v1beta'; model: string; action: string; stream: boolean } | null {
  const match = /^\/(v1|v1beta)\/models\/(.+):([A-Za-z]+)$/.exec(pathname)
  if (!match || !GEMINI_MODEL_ACTIONS.has(match[3])) return null
  let model = ''
  try { model = decodeURIComponent(match[2]) } catch { return null }
  if (!model || model.startsWith('/') || model.endsWith('/') || model.includes('\\') || /[\u0000-\u001f\u007f]/.test(model)) return null
  const parts = model.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) return null
  // Gemini clients that echo catalog names ("models/<id>") may double the prefix as /v1beta/models/models/<id>:action.
  if (parts.length >= 2 && parts[0] === 'models') model = parts.slice(1).join('/')
  if (!model) return null
  return { version: match[1] as 'v1' | 'v1beta', model, action: match[3], stream: match[3] === 'streamGenerateContent' }
}

/** 生成目标路径：跨协议转换时使用上游协议的标准端点。 */
export function targetGenerationPath(protocol: ApiProtocol, model: string, stream: boolean): string {
  switch (protocol) {
    case 'anthropic': return '/v1/messages'
    case 'openai-chat': return '/v1/chat/completions'
    case 'openai-responses': return '/v1/responses'
    case 'gemini': {
      const cleanModel = model.replace(/^models\//, '') || model
      return `/v1beta/models/${encodeURIComponent(cleanModel)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`
    }
  }
}

/** 同协议转发时替换 Gemini 路径中的模型名；其他协议的模型在 JSON body 中。 */
export function retargetSameProtocolPath(pathname: string, protocol: ApiProtocol, model: string): string {
  if (protocol !== 'gemini') return pathname
  const info = geminiModelAction(pathname.split('?')[0])
  if (!info) return pathname
  const query = pathname.includes('?') ? pathname.slice(pathname.indexOf('?')) : ''
  const cleanModel = model.replace(/^models\//, '') || model
  return `/${info.version}/models/${encodeURIComponent(cleanModel)}:${info.action}${query}`
}

/** 显式入口和实际生成端点冲突时给出提示，不能把 Chat 请求伪装成 Responses。 */
export function protocolEntryMismatch(path: string, format: LogProtocol): string | null {
  const segments = path.split('?')[0].split('/').filter(Boolean)
  const rootPrefix = protocolFromRoutePrefix(segments[0])
  const namespace = rootPrefix || protocolFromRoutePrefix(segments[1] || '')
  const actual = format === 'openai' ? 'openai-chat' : format
  if (!namespace || namespace === actual) return null
  const tail = segments.slice(rootPrefix ? 1 : 2)
  let normalized = tail
  if (namespace === 'gemini') {
    if (tail[0] === 'v1' || tail[0] === 'v1beta') {
      let idx = 0
      while (idx + 1 < tail.length && (tail[idx + 1] === 'v1' || tail[idx + 1] === 'v1beta')) idx++
      normalized = tail.slice(idx)
    } else if (tail[0] === 'models') {
      normalized = ['v1beta', ...tail]
    }
  } else {
    if (tail[0] === 'v1') {
      let idx = 0
      while (idx + 1 < tail.length && tail[idx + 1] === 'v1') idx++
      normalized = tail.slice(idx)
    } else if (['chat', 'responses', 'messages', 'complete', 'models'].includes(tail[0] || '')) {
      normalized = ['v1', ...tail]
    }
  }
  const endpoint = detectGenerationProtocol(`/${normalized.join('/')}`)
  if (!endpoint || endpoint !== actual) return null
  const fullPath = `${segments[0] === PROTOCOL_ROUTE_PREFIX[namespace] ? '' : `/${segments[0]}`}${PROTOCOL_ENDPOINT_PATH[namespace]}`
  return `入口选择了 ${protocolLabel(namespace)}，但客户端实际发送了 ${protocolLabel(actual)} 请求。若要使用 ${protocolLabel(namespace)}，请在客户端选择对应 API 并使用完整端点 ${fullPath}；仅修改基础地址不会改变请求格式。`
}

export function protocolAuthLabel(protocol: ApiProtocol): string {
  switch (protocol) {
    case 'anthropic': return 'x-api-key'
    case 'gemini': return 'x-goog-api-key'
    default: return 'Authorization: Bearer'
  }
}
