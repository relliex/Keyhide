import type { ModelAlias, UpstreamPlatform } from './types'

type ModelIndex = {
  models: Set<string>
  byModel: Map<string, ModelAlias>
  exactAliases: Map<string, ModelAlias[]>
  strippedAliases: Map<string, ModelAlias[]>
  publicNames?: string[]
}
const modelIndexes = new WeakMap<UpstreamPlatform['models'], WeakMap<UpstreamPlatform['modelAliases'], ModelIndex>>()

function modelIndex(platform: UpstreamPlatform): ModelIndex {
  let byAliases = modelIndexes.get(platform.models)
  if (!byAliases) { byAliases = new WeakMap(); modelIndexes.set(platform.models, byAliases) }
  let index = byAliases.get(platform.modelAliases)
  if (index) return index
  index = { models: new Set(platform.models), byModel: new Map(), exactAliases: new Map(), strippedAliases: new Map() }
  for (const entry of platform.modelAliases) {
    if (!index.byModel.has(entry.model)) index.byModel.set(entry.model, entry)
    for (const alias of entry.aliases) {
      const exact = index.exactAliases.get(alias) || []
      if (!exact.includes(entry)) exact.push(entry)
      index.exactAliases.set(alias, exact)
      if (/\[1m\]$/i.test(alias)) {
        const base = alias.replace(/\[1m\]$/i, '')
        const stripped = index.strippedAliases.get(base) || []
        if (!stripped.includes(entry)) stripped.push(entry)
        index.strippedAliases.set(base, stripped)
      }
    }
  }
  byAliases.set(platform.modelAliases, index)
  return index
}

export function hasDeclaredModel(platform: UpstreamPlatform, model: string): boolean {
  return modelIndex(platform).models.has(model)
}

export function hasExactModelAlias(platform: UpstreamPlatform, model: string): boolean {
  return modelIndex(platform).exactAliases.has(model)
}

export function modelAliasEntry(platform: UpstreamPlatform, model: string): ModelAlias | undefined {
  return modelIndex(platform).byModel.get(model)
}

/** 精确声明优先；[1m] 只匹配已配置的别名，不改写任意真实模型名称。 */
export function requestedModelAliasEntries(platform: UpstreamPlatform, requested: string, aliasesEnabled: boolean, allowAliasSuffix = true): ModelAlias[] {
  if (!aliasesEnabled || !requested || hasDeclaredModel(platform, requested)) return []
  const index = modelIndex(platform)
  const exact = index.exactAliases.get(requested) || []
  if (exact.length || !allowAliasSuffix) return [...exact]
  if (/\[1m\]$/i.test(requested)) return [...(index.exactAliases.get(requested.replace(/\[1m\]$/i, '')) || [])]
  return [...(index.strippedAliases.get(requested) || [])]
}

/** 下游请求名称 → 实际路由模型；不在歧义别名之间猜测。 */
export function resolveRequestedModel(platform: UpstreamPlatform, requested: string, aliasesEnabled: boolean, allowAliasSuffix = true): string {
  const entries = requestedModelAliasEntries(platform, requested, aliasesEnabled, allowAliasSuffix)
  return entries.length === 1 ? entries[0].model : requested
}

/** 一个平台对下游公开的模型名称。失效映射（真实模型已不在目录）不会公开。 */
export function publicModelNames(platform: UpstreamPlatform, aliasesEnabled: boolean): string[] {
  const index = modelIndex(platform)
  if (!aliasesEnabled) return [...index.models].sort()
  if (index.publicNames) return [...index.publicNames]
  const names = new Set<string>()
  for (const model of platform.models) {
    const entry = index.byModel.get(model)
    if (!entry) { names.add(model); continue }
    for (const alias of entry.aliases) names.add(alias)
    if (entry.showOriginal) names.add(model)
  }
  index.publicNames = [...names].sort()
  return [...index.publicNames]
}

/** 一个平台里实际可用的模型（用于目录与路由）。 */
export function routableModelNames(platform: UpstreamPlatform, aliasesEnabled: boolean): string[] {
  return aliasesEnabled ? publicModelNames(platform, true) : platform.models
}

export function invalidAliasModels(platform: UpstreamPlatform): string[] {
  return platform.modelAliases.filter((entry) => !hasDeclaredModel(platform, entry.model)).map((entry) => entry.model)
}

/** 前端保存前的快速检查；后端仍有权威校验。 */
export function aliasValidationError(platform: UpstreamPlatform, model: string, aliases: string[]): string | null {
  const normalized = aliases.map((alias) => alias.trim()).filter(Boolean)
  const seen = new Set<string>()
  for (const alias of normalized) {
    if (alias.length > 512) return '别名不能超过 512 个字符'
    if (/[\u0000-\u001f\u007f]/.test(alias)) return '别名不能包含控制字符'
    if (/[/:]/.test(alias)) return '别名不能包含 / 或 :（避免与接口路径冲突）'
    if (seen.has(alias)) return `别名“${alias}”重复`
    seen.add(alias)
    if (alias === model) return '别名不能与真实模型同名'
    if (platform.models.some((name) => name !== model && name === alias)) return `别名“${alias}”与该平台的其他真实模型冲突`
    for (const entry of platform.modelAliases || []) {
      if (entry.model !== model && entry.aliases.includes(alias)) return `别名“${alias}”已用于模型“${entry.model}”`
    }
  }
  return null
}
