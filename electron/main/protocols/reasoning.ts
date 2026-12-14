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
    if (display != null && display !== 'omitted' && display !== 'summarized') throw new ProtocolConversionError('thinking.display', '只支持 omitted 或 summarized')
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
    const field = protocol === 'openai-chat' ? 'reasoning_effort' : 'reasoning'
    if (body[field] == null) return undefined
    const config = protocol === 'openai-chat' ? { effort: body[field] } : asRecord(body[field], field)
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
  const level = rawLevel == null ? undefined : effort(String(rawLevel).toLowerCase(), 'generationConfig.thinkingConfig.thinkingLevel')
  const mode = budget === 0 ? 'disabled' : typeof budget === 'number' && budget > 0 ? 'enabled' : 'adaptive'
  return {
    mode,
    effort: level,
    ...(mode === 'enabled' ? { budgetTokens: budget as number } : {}),
    ...(includeThoughts === false && mode !== 'disabled' ? { display: 'omitted' as const } : {}),
    field: 'generationConfig.thinkingConfig'
  }
}

export function encodeReasoning(protocol: ApiProtocol, reasoning: IRReasoning | undefined, model = ''): Record<string, unknown> {
  if (!reasoning) return {}
  const { mode, effort: level, budgetTokens, display } = reasoning
  if (protocol === 'anthropic') {
    if (mode === 'disabled') return { thinking: { type: 'disabled' } }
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
    // Most non-GPT-5.1 OpenAI-compatible endpoints reject reasoning_effort='none'; omitting cleanly disables explicit reasoning.
    if (mode === 'disabled') return {}
    const mappedLevel = budgetTokens !== undefined
      ? budgetToEffort(budgetTokens)
      : level === 'max'
        ? 'high'
        : level ?? 'medium'
    if (protocol === 'openai-chat') return { reasoning_effort: mappedLevel }
    return { reasoning: { effort: mappedLevel } }
  }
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
