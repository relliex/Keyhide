import type { AppData, UpstreamPlatform } from './types'
import { hasDeclaredModel, hasExactModelAlias, requestedModelAliasEntries, resolveRequestedModel } from './models'

export function modelRouteCandidates(data: AppData, model: string, routeMode: AppData['settings']['routeMode'], defaultPlatformId: string | null, preferredPlatformId?: string): { platforms: UpstreamPlatform[]; reason: string; aliasesEnabled: boolean; allowAliasSuffix: boolean } {
  const aliasesEnabled = data.settings.enableModelAliases
  const pinnedId = preferredPlatformId || (routeMode === 'by-path' ? defaultPlatformId : null)
  const scoped = preferredPlatformId || routeMode === 'by-path' ? data.platforms.filter((platform) => platform.id === pinnedId) : data.platforms
  const enabled = scoped.filter((platform) => platform.enabled)
  const allowAliasSuffix = !scoped.some((platform) => hasDeclaredModel(platform, model) || (aliasesEnabled && hasExactModelAlias(platform, model)))
  const aliasEntries = (platform: UpstreamPlatform) => requestedModelAliasEntries(platform, model, aliasesEnabled, allowAliasSuffix)
  const resolve = (platform: UpstreamPlatform): string => resolveRequestedModel(platform, model, aliasesEnabled, allowAliasSuffix)
  const unambiguous = (platform: UpstreamPlatform): boolean => aliasEntries(platform).length <= 1
  if (preferredPlatformId) {
    return { platforms: enabled.filter(unambiguous), reason: '请求路径明确指定平台（不会切换到其他平台）', aliasesEnabled, allowAliasSuffix }
  }
  if (routeMode === 'by-path') {
    return { platforms: enabled.filter(unambiguous), reason: '按路径模式使用默认平台（未设置默认平台时不自动兜底）', aliasesEnabled, allowAliasSuffix }
  }
  const aliasOwners = scoped.filter((platform) => aliasEntries(platform).length > 0)
  // A configured alias cannot fail over to an unrelated platform with its public name unchanged.
  const candidates = aliasOwners.length ? aliasOwners : scoped
  const platforms = candidates.filter((platform) => {
    if (!platform.enabled || !unambiguous(platform)) return false
    const real = resolve(platform)
    if (routeMode === 'by-model') return !!model && hasDeclaredModel(platform, real)
    return !real || platform.models.length === 0 || hasDeclaredModel(platform, real)
  })
  platforms.sort((a, b) => Number(hasDeclaredModel(b, resolve(b))) - Number(hasDeclaredModel(a, resolve(a))))
  if (routeMode === 'auto' && defaultPlatformId) {
    const index = platforms.findIndex((platform) => platform.id === defaultPlatformId)
    if (index > 0) platforms.unshift(platforms.splice(index, 1)[0])
  }
  const reason = aliasOwners.length ? '按已配置的模型别名匹配真实模型（不向无关平台兜底）' : !model ? '请求没有 model，使用默认/首个可用平台' : routeMode === 'auto' ? '自动匹配模型，支持该模型的默认平台优先' : '严格按平台模型列表精确匹配（空模型列表不参与匹配）'
  return { platforms, reason, aliasesEnabled, allowAliasSuffix }
}
