import type { ModelAliasUpdate, UpstreamPlatform } from '../../electron/shared/types'
import { aliasValidationError, modelAliasEntry } from '../../electron/shared/models'
import { usableKeys } from './utils'

export type ModelIdentity = { platformId: string; model: string }
export type ModelSelection = ModelIdentity & { platformName: string }
export type ModelDraft = { aliases: string; showOriginal: boolean; maxContextTokens: string }
export type ModelEdit = ModelSelection & { draft: ModelDraft; original: ModelDraft }
export type ModelEdits = Record<string, ModelEdit>
export type ModelCatalogEntry = ModelIdentity & {
  key: string
  platform: UpstreamPlatform
  available: boolean
  publicNames: string[]
  configuredAliases: string[]
  showOriginal: boolean
  maxContextTokens?: number
}
export type ModelCatalogFilter = { query: string; platformId: string; availableOnly: boolean }

export function initialModelSelection(platforms: UpstreamPlatform[], aliasesEnabled: boolean, filter: ModelCatalogFilter, requestedModel: string | null): ModelSelection | null {
  if (requestedModel) {
    // An explicit owner must never fall back to another platform with the same model.
    const owner = filter.platformId !== 'all'
      ? platforms.find((platform) => platform.id === filter.platformId)
      : platforms.find((platform) => platform.models.includes(requestedModel))
    if (owner) return { platformId: owner.id, platformName: owner.name, model: requestedModel }
    if (filter.platformId !== 'all') return { platformId: filter.platformId, platformName: '已移除的平台', model: requestedModel }
  }
  const first = buildModelCatalog(platforms, aliasesEnabled, filter)[0]
  return first ? { platformId: first.platformId, platformName: first.platform.name, model: first.model } : null
}

// A real name is not a unique object: ownership is always platform ID + real model.
export function modelIdentityKey(identity: ModelIdentity): string {
  return JSON.stringify([identity.platformId, identity.model])
}

export function parseAliases(value: string): string[] {
  return [...new Set(value.split(/[\r\n,]+/).map((alias) => alias.trim()).filter(Boolean))]
}

export function savedModelDraft(platform: UpstreamPlatform, model: string): ModelDraft {
  const entry = modelAliasEntry(platform, model)
  return {
    aliases: entry?.aliases.join('\n') || '',
    showOriginal: entry?.showOriginal ?? true,
    maxContextTokens: entry?.maxContextTokens === undefined ? '' : String(entry.maxContextTokens)
  }
}

export function draftChanged(draft: ModelDraft, original: ModelDraft): boolean {
  // Preserve raw separators in the controlled editor so users can append another alias.
  return draft.aliases !== original.aliases
    || draft.showOriginal !== original.showOriginal
    || draft.maxContextTokens !== original.maxContextTokens
}

export function draftPublicNames(model: string, draft: ModelDraft, aliasesEnabled: boolean): string[] {
  if (!aliasesEnabled) return [model]
  return [...new Set([...parseAliases(draft.aliases), ...(draft.showOriginal ? [model] : [])])]
}

export function buildModelCatalog(platforms: UpstreamPlatform[], aliasesEnabled: boolean, filter: ModelCatalogFilter): ModelCatalogEntry[] {
  const query = filter.query.trim().toLowerCase()
  const result: ModelCatalogEntry[] = []
  for (const platform of platforms) {
    if (filter.platformId !== 'all' && platform.id !== filter.platformId) continue
    const available = platform.enabled && usableKeys(platform).length > 0
    if (filter.availableOnly && !available) continue
    for (const model of new Set(platform.models)) {
      const entry = modelAliasEntry(platform, model)
      const configuredAliases = [...new Set(entry?.aliases || [])]
      // Inactive aliases remain searchable, but are not presented as routable names.
      if (query && ![model, ...configuredAliases, platform.name, platform.id, platform.type, platform.upstreamProtocol].join(' ').toLowerCase().includes(query)) continue
      result.push({
        key: modelIdentityKey({ platformId: platform.id, model }), platformId: platform.id, model, platform, available,
        configuredAliases, showOriginal: entry?.showOriginal ?? true, maxContextTokens: entry?.maxContextTokens,
        publicNames: !aliasesEnabled || !entry ? [model] : [...new Set([...configuredAliases, ...(entry.showOriginal ? [model] : [])])]
      })
    }
  }
  return result.sort((a, b) => a.platform.name.localeCompare(b.platform.name) || a.platformId.localeCompare(b.platformId) || a.model.localeCompare(b.model))
}

export function updateModelEdit(edits: ModelEdits, platform: UpstreamPlatform, model: string, patch: Partial<ModelDraft>): ModelEdits {
  if (!platform.models.includes(model)) return edits
  const key = modelIdentityKey({ platformId: platform.id, model })
  // Never rebase a dirty edit when a refresh, filter or selection change occurs.
  const original = edits[key]?.original || savedModelDraft(platform, model)
  const draft = { ...(edits[key]?.draft || original), ...patch }
  const next = { ...edits }
  if (draftChanged(draft, original)) next[key] = { platformId: platform.id, platformName: platform.name, model, draft, original }
  else delete next[key]
  return next
}

export function discardModelEdit(edits: ModelEdits, identity: ModelIdentity): ModelEdits {
  const next = { ...edits }
  delete next[modelIdentityKey(identity)]
  return next
}

export function missingModelEdits(edits: ModelEdits, platforms: UpstreamPlatform[]): ModelEdit[] {
  return Object.values(edits).filter((edit) => !platforms.find((platform) => platform.id === edit.platformId)?.models.includes(edit.model))
}

export function modelEditConflicts(edit: ModelEdit, platform: UpstreamPlatform): boolean {
  return draftChanged(savedModelDraft(platform, edit.model), edit.original)
}

export function modelSaveRequest(platform: UpstreamPlatform | undefined, selection: ModelIdentity, edit: ModelEdit | undefined): { ok: true; update: ModelAliasUpdate } | { ok: false; error: string } {
  if (!platform || platform.id !== selection.platformId || !platform.models.includes(selection.model)) {
    return { ok: false, error: '该真实模型或平台已不在目录中。草稿仍保留；恢复模型后再保存，或单独撤销此草稿。' }
  }
  if (!edit || modelIdentityKey(edit) !== modelIdentityKey(selection)) return { ok: false, error: '当前模型没有未保存的配置修改。' }
  const aliases = parseAliases(edit.draft.aliases)
  const maxContextTokens = edit.draft.maxContextTokens.trim() ? Number(edit.draft.maxContextTokens) : null
  const problem = aliasValidationError(platform, selection.model, aliases)
    || (maxContextTokens !== null && (!Number.isInteger(maxContextTokens) || maxContextTokens < 1 || maxContextTokens > 100000000)
      ? '最大上下文必须是 1–100000000 之间的整数，留空表示未配置' : null)
  if (problem) return { ok: false, error: problem }
  return { ok: true, update: {
    platformId: platform.id, model: selection.model, aliases, showOriginal: edit.draft.showOriginal, maxContextTokens,
    expectedAliases: parseAliases(edit.original.aliases), expectedShowOriginal: edit.original.showOriginal,
    expectedMaxContextTokens: edit.original.maxContextTokens.trim() ? Number(edit.original.maxContextTokens) : null
  } }
}
