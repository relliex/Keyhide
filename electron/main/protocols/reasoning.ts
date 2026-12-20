import type { ApiProtocol } from '../../shared/types'
import { asRecord, ProtocolConversionError, type IRReasoning } from './ir'

function effort(value: unknown, field: string): IRReasoning['effort'] {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(value)) {
    throw new ProtocolConversionError(field, '不支持的思考档位')
  }
  return value as IRReasoning['effort']
}

function budgetToEffort(budget: number): 'low' | 'medium' | 'high' {
  if (budget <= 2048) return 'low'
  if (budget <= 8192) return 'medium'
  return 'high'
}

function effortToGeminiBudget(level: NonNullable<IRReasoning['effort']>): number {
  switch (level) {
    case 'minimal': return 512
    case 'low': return 1024
    case 'medium': return 8192
    case 'high':
    case 'xhigh':
    case 'max': return 24576
  }
}

export function decodeReasoning(protocol: ApiProtocol, body: Record<string, unknown>): IRReasoning | undefined {
  if (protocol === 'anthropic') {
    const config = body.output_config == null ? {} : asRecord(body.output_config, 'output_config')
    const level = effort(config.effort, 'output_config.effort')
    if (body.thinking == null) return level ? { mode: 'adaptive', effort: level, field: 'output_config.effort' } : undefined
    const thinking = asRecord(body.thinking, 'thinking')
    if (!['adaptive', 'enabled', 'disabled'].includes(String(thinking.type))) throw new ProtocolConversionError('thinking.type', '必须是 adaptive、enabled 或 disabled')
    const mode = thinking.type as IRReasoning['mode']
    const display = thinking.display
    if (display != null && (typeof display !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(display))) {
      throw new ProtocolConversionError('thinking.display', '必须是有效的显示模式字符串（如 omitted、summarized、updates）')
    }
    if (mode === 'disabled') return { mode: 'disabled', field: 'thinking' }
    const budget = thinking.budget_tokens
    if (mode !== 'enabled' && budget != null) throw new ProtocolConversionError('thinking.budget_tokens', '只有 enabled 模式支持固定预算')
    if (mode === 'enabled') {
      if (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget < 1) {
        throw new ProtocolConversionError('thinking.budget_tokens', '预算须为正整数')
      }
      if (typeof body.max_tokens === 'number' && budget >= body.max_tokens) {
        throw new ProtocolConversionError('thinking.budget_tokens', '预算须小于 max_tokens')
      }
    }
    return {
      mode,
      effort: level,
      ...(mode === 'enabled' ? { budgetTokens: budget as number } : {}),
      // Summary display is degraded cross-protocol rather than aborting agent tool loops.
      ...(display === 'omitted' ? { display } : {}),
      field: 'thinking'
    }
  }
  if (protocol === 'openai-chat' || protocol === 'openai-responses') {
    const useReasoningObj = protocol === 'openai-responses' || (body.reasoning_effort == null && body.reasoning != null)
    const field = useReasoningObj ? 'reasoning' : 'reasoning_effort'
    if (body[field] == null) return undefined
    const config = field === 'reasoning_effort' ? { effort: body[field] } : asRecord(body[field], field)
    const disabled = config.effort === 'none'
    const level = disabled ? undefined : effort(config.effort, `${field}.effort`)
    if (!disabled && !level) return undefined
    return { mode: disabled ? 'disabled' : 'adaptive', effort: level, field }
  }
  const rawGen = body.generationConfig ?? body.generation_config
  const generation = rawGen == null ? {} : asRecord(rawGen, 'generationConfig')
  const rawThinking = generation.thinkingConfig ?? generation.thinking_config
  if (rawThinking == null) return undefined
  const config = asRecord(rawThinking, 'generationConfig.thinkingConfig')
  const budget = config.thinkingBudget ?? config.thinking_budget
  const rawLevel = config.thinkingLevel ?? config.thinking_level
  const includeThoughts = config.includeThoughts ?? config.include_thoughts
  if (budget != null && rawLevel != null) throw new ProtocolConversionError('generationConfig.thinkingConfig', 'thinkingBudget 与 thinkingLevel 不能并存')
  if (budget != null && (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget < -1)) throw new ProtocolConversionError('generationConfig.thinkingConfig.thinkingBudget', '须为 -1、0 或正整数')
  if (includeThoughts != null && typeof includeThoughts !== 'boolean') throw new ProtocolConversionError('generationConfig.thinkingConfig.includeThoughts', '必须是布尔值')
  const normalizedRawLevel = rawLevel == null ? undefined : String(rawLevel).toLowerCase()
  const levelDisabled = normalizedRawLevel === 'none'
  const level = normalizedRawLevel == null || normalizedRawLevel === 'thinking_level_unspecified' || levelDisabled
    ? undefined
    : effort(normalizedRawLevel, 'generationConfig.thinkingConfig.thinkingLevel')
  const mode = budget === 0 || levelDisabled ? 'disabled' : typeof budget === 'number' && budget > 0 ? 'enabled' : 'adaptive'
  return {
    mode,
    effort: level,
    ...(mode === 'enabled' ? { budgetTokens: budget as number } : {}),
    ...(includeThoughts === false && mode !== 'disabled' ? { display: 'omitted' as const } : {}),
    field: 'generationConfig.thinkingConfig'
  }
}

function effortToAnthropicBudget(level: IRReasoning['effort']): number {
  switch (level) {
    case 'minimal': return 1024
    case 'low': return 2048
    case 'medium': return 8192
    case 'high':
    case 'xhigh':
    case 'max': return 16384
    default: return 8192
  }
}

function stripModelVendorPrefix(model: string): string {
  const idx = model.lastIndexOf('/')
  return idx >= 0 ? model.slice(idx + 1) : model
}

export function isExplicitlyNonReasoningOpenAIModel(model: string): boolean {
  const name = stripModelVendorPrefix(model).toLowerCase()
  if (!name) return false
  return /^(?:gpt-4o(?:$|[-_.:])|gpt-4\.1(?:$|[-_.:])|gpt-4-turbo(?:$|[-_.:])|gpt-4(?:$|[-_.:]\d)|gpt-4$|gpt-3\.5|deepseek-chat(?:$|[-_.:])|deepseek-v3(?:$|[-_.:])|qwen-(?:turbo|plus|max)(?:$|[-_.:]))/.test(name)
}

export function isExplicitlyNonThinkingGeminiModel(model: string): boolean {
  const name = stripModelVendorPrefix(model).toLowerCase()
  if (!name || name.includes('thinking')) return false
  return /^gemini-(?:1\.0|1\.5|2\.0)(?:$|[-_.:])/.test(name)
}

export function isExplicitlyNonThinkingAnthropicModel(model: string): boolean {
  const name = stripModelVendorPrefix(model).toLowerCase()
  if (!name) return false
  return /^claude-3(?:[-.](?:0|5))?-(?:haiku|sonnet|opus)(?:$|[-_.:])/.test(name)
}

export function isBudgetOnlyAnthropicModel(model: string): boolean {
  const name = stripModelVendorPrefix(model).toLowerCase()
  if (!name) return false
  return /^claude-(?:3[-.]7-|sonnet-4(?:$|[-.](?:2025|0|1|5))|opus-4(?:$|[-.](?:2025|0|1|5))|haiku-4[-.]5|4[-.](?:0|1|5)-)/.test(name)
}

export function encodeReasoning(protocol: ApiProtocol, reasoning: IRReasoning | undefined, model = ''): Record<string, unknown> {
  if (!reasoning) return {}
  const { mode, effort: level, budgetTokens, display } = reasoning
  if (protocol === 'anthropic') {
    if (isExplicitlyNonThinkingAnthropicModel(model)) return {}
    if (mode === 'disabled') return { thinking: { type: 'disabled' } }
    if (mode === 'adaptive' && isBudgetOnlyAnthropicModel(model)) {
      return {
        thinking: {
          type: 'enabled',
          budget_tokens: effortToAnthropicBudget(level)
        }
      }
    }
    const mappedLevel = level === 'minimal' ? 'low' : level === 'xhigh' ? 'max' : level
    const budget = mode === 'enabled' ? Math.max(1024, budgetTokens ?? 1024) : undefined
    return {
      thinking: {
        type: mode,
        ...(budget === undefined ? {} : { budget_tokens: budget }),
        ...(display === 'omitted' ? { display } : {})
      },
      ...(mappedLevel ? { output_config: { effort: mappedLevel } } : {})
    }
  }
  if (protocol === 'openai-chat' || protocol === 'openai-responses') {
    // Most non-GPT-5.1 OpenAI-compatible endpoints reject reasoning_effort='none', and non-reasoning models (e.g. gpt-4o, gpt-4.1, deepseek-chat) reject reasoning_effort outright.
    if (mode === 'disabled' || isExplicitlyNonReasoningOpenAIModel(model)) return {}
    const mappedLevel = budgetTokens !== undefined
      ? budgetToEffort(budgetTokens)
      : level === 'max'
        ? 'high'
        : level ?? 'medium'
    if (protocol === 'openai-chat') return { reasoning_effort: mappedLevel }
    return { reasoning: { effort: mappedLevel } }
  }
  if (isExplicitlyNonThinkingGeminiModel(model)) return {}
  if (mode === 'disabled') {
    // Gemini 2.5 Pro forbids thinkingBudget: 0 (minimum is 128).
    if (/gemini-2\.5-pro/i.test(model)) return {}
    return { generationConfig: { thinkingConfig: { thinkingBudget: 0 } } }
  }
  if (budgetTokens !== undefined) {
    return { generationConfig: { thinkingConfig: { thinkingBudget: budgetTokens, ...(display === 'omitted' ? { includeThoughts: false } : {}) } } }
  }
  if (level) {
    // Gemini 2.5 models use thinkingBudget rather than thinkingLevel.
    if (/gemini-2\.5/i.test(model)) {
      return { generationConfig: { thinkingConfig: { thinkingBudget: effortToGeminiBudget(level), ...(display === 'omitted' ? { includeThoughts: false } : {}) } } }
    }
    const clamped = level === 'xhigh' || level === 'max' ? 'HIGH' : level.toUpperCase()
    return { generationConfig: { thinkingConfig: { thinkingLevel: clamped, ...(display === 'omitted' ? { includeThoughts: false } : {}) } } }
  }
  return { generationConfig: { thinkingConfig: { thinkingBudget: -1, ...(display === 'omitted' ? { includeThoughts: false } : {}) } } }
}
