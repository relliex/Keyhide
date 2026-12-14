import type { AppData } from './types'
import { modelAliasEntry, resolveRequestedModel } from './models'
import { modelRouteCandidates } from './model-routing'

/** Every possible route must have a known limit before advertising a shared capacity. */
export function configuredContextTokens(data: AppData, requested: string, platformId?: string): number | undefined {
  const route = modelRouteCandidates(data, requested, data.settings.routeMode, data.settings.defaultPlatformId, platformId)
  const limits: number[] = []
  for (const platform of route.platforms) {
    const real = resolveRequestedModel(platform, requested, route.aliasesEnabled, route.allowAliasSuffix)
    const limit = modelAliasEntry(platform, real)?.maxContextTokens
    if (limit === undefined) return undefined
    limits.push(limit)
  }
  return limits.length ? Math.min(...limits) : undefined
}
