import type { UpstreamPlatform } from './types'

/** Opaque IDs avoid Claude Code's name-based native Claude window detection. */
export function contextRequestAlias(platformId: string, model: string): string {
  const text = `${platformId}\0${model}`
  let first = 2166136261, second = 5381
  for (let index = 0; index < text.length; index++) {
    first = Math.imul(first ^ text.charCodeAt(index), 16777619)
    second = Math.imul(second, 33) ^ text.charCodeAt(index)
  }
  return `keyhide-${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`
}

export function claudePowerShellLaunch(env: Record<string, string>, requestModel: string): string {
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`
  return Object.entries(env).map(([name, value]) => `$env:${name} = ${quote(value)}`).join('\n') + `\nclaude --model ${quote(requestModel)}`
}

/** POSIX shell (bash/zsh) equivalent for Linux and macOS terminals. */
export function claudeShellLaunch(env: Record<string, string>, requestModel: string): string {
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
  return Object.entries(env).map(([name, value]) => `export ${name}=${quote(value)}`).join('\n') + `\nclaude --model ${quote(requestModel)}`
}

export function claudeContextProfile(platform: UpstreamPlatform, model: string, requestModel: string, baseUrl: string, exactWindow: boolean, maxOutputTokens: number): { config?: Record<string, unknown>; error?: string } {
  const context = platform.modelAliases.find((entry) => entry.model === model)?.maxContextTokens
  if (context === undefined) return { error: '请先在模型目录保存该真实模型的最大上下文。' }
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens >= context) return { error: '输出预留必须是大于 0 且小于最大上下文的整数，并且不能超过上游实际输出限制。' }
  if (!exactWindow && context < 100000) return { error: 'Claude 名称模式的压缩窗口最低为 100000；该模型请使用精确窗口模式。' }
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: `${baseUrl}/${platform.id}/claude`,
    ANTHROPIC_AUTH_TOKEN: 'YOUR_KEYHIDE_KEY',
    ANTHROPIC_MODEL: requestModel,
    ANTHROPIC_CUSTOM_MODEL_OPTION: requestModel,
    ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: `${model} · Keyhide`,
    ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: `实际上下文 ${context} tokens；通过 Keyhide 路由`,
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(Math.max(100000, Math.min(1000000, context))),
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxOutputTokens)
  }
  if (exactWindow) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(context)
  else env.CLAUDE_CODE_DISABLE_1M_CONTEXT = '1'
  return { config: { model: requestModel, autoCompactEnabled: true, env } }
}
