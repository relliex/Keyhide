import type { AppData } from '../../electron/shared/types'
import { modelRouteCandidates } from '../../electron/shared/model-routing'
import { resolveRequestedModel } from '../../electron/shared/models'
import { usableKeys } from './utils'

export function modelConfigurationTarget(data: AppData, model: string): { platformId: string; model: string } | null {
  const candidates = modelRouteCandidates(data, model, data.settings.routeMode, data.settings.defaultPlatformId)
  for (const platform of candidates.platforms) {
    if (!usableKeys(platform).length) continue
    const resolved = resolveRequestedModel(platform, model, candidates.aliasesEnabled, candidates.allowAliasSuffix)
    if (platform.models.includes(resolved)) return { platformId: platform.id, model: resolved }
  }
  return null
}
