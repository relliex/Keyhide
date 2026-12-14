import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode, type TextareaHTMLAttributes } from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertTriangle, Boxes, ChevronLeft, ChevronRight, Network, RotateCcw, Save, Search, Settings2 } from 'lucide-react'
import { useAppStore } from '../stores/app'
import { Badge, Button, ConfirmDialog, CopyButton, EmptyState, Input, Modal, Select, Toggle } from '../components/ui'
import { UnsavedChangesGuard } from '../components/UnsavedChangesGuard'
import type { UpstreamPlatform } from '../../electron/shared/types'
import { invalidAliasModels } from '../../electron/shared/models'
import { errorMessage, formatCount, usableKeys } from '../lib/utils'
import { useModelFilterParams } from '../lib/model-filter-params'
import {
  buildModelCatalog, discardModelEdit, draftPublicNames, initialModelSelection, missingModelEdits, modelEditConflicts,
  modelIdentityKey, modelSaveRequest, savedModelDraft, updateModelEdit,
  type ModelCatalogEntry, type ModelDraft, type ModelEdits, type ModelIdentity, type ModelSelection
} from '../lib/model-workspace'
import '../styles/model-workspace.css'

const narrowQuery = '(max-width: 1100px)'
const protocolNames: Record<UpstreamPlatform['upstreamProtocol'], string> = {
  'openai-chat': 'Chat', 'openai-responses': 'Responses', anthropic: 'Messages', gemini: 'Gemini'
}

function useNarrowModelWorkspace() {
  const [narrow, setNarrow] = useState(() => window.matchMedia(narrowQuery).matches)
  useEffect(() => {
    const media = window.matchMedia(narrowQuery)
    const update = () => setNarrow(media.matches)
    media.addEventListener('change', update)
    update()
    return () => media.removeEventListener('change', update)
  }, [])
  return narrow
}

function selectionFor(entry: ModelCatalogEntry): ModelSelection {
  return { platformId: entry.platformId, model: entry.model, platformName: entry.platform.name }
}

export function Models() {
  const data = useAppStore((state) => state.data)
  const saveModelAliases = useAppStore((state) => state.saveModelAliases)
  const saveSettings = useAppStore((state) => state.saveSettings)
  const showToast = useAppStore((state) => state.showToast)
  const refreshWarning = useAppStore((state) => state.error)
  const [params, updateParams] = useModelFilterParams()
  const navigate = useNavigate()
  const narrow = useNarrowModelWorkspace()
  const wasNarrow = useRef(narrow)
  const formId = useId()
  const panelId = useId()
  const query = params.get('q') || ''
  const platformId = params.get('platform') || 'all'
  const availableOnly = params.get('available') !== 'false'
  const requestedPage = Math.max(1, Math.floor(Number(params.get('page')) || 1))
  const aliasesEnabled = !!data?.settings.enableModelAliases
  const [selection, setSelection] = useState<ModelSelection | null>(() => initialModelSelection(data?.platforms || [], aliasesEnabled, { query, platformId, availableOnly }, params.get('model')))
  const [editorOpen, setEditorOpen] = useState(() => !!params.get('model'))
  const [edits, setEdits] = useState<ModelEdits>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState<string | null>(null)
  const saveLock = useRef(false)
  const [enablingAliases, setEnablingAliases] = useState(false)
  const [enableDialogOpen, setEnableDialogOpen] = useState(false)
  const [pendingSelection, setPendingSelection] = useState<ModelSelection | null>(null)
  const [savedNotice, setSavedNotice] = useState<{ key: string; warning: string | null } | null>(null)
  const catalog = useMemo(() => buildModelCatalog(data?.platforms || [], aliasesEnabled, { query, platformId, availableOnly }), [data?.platforms, aliasesEnabled, query, platformId, availableOnly])
  const pages = Math.max(1, Math.ceil(catalog.length / 30))
  const page = Math.min(Number.isFinite(requestedPage) ? requestedPage : 1, pages)
  const shown = catalog.slice((page - 1) * 30, page * 30)
  const groups = new Map<string, { platform: UpstreamPlatform; entries: ModelCatalogEntry[] }>()
  for (const entry of shown) {
    const group = groups.get(entry.platformId) || { platform: entry.platform, entries: [] }
    group.entries.push(entry)
    groups.set(entry.platformId, group)
  }
  const platforms = data?.platforms || []
  const currentPlatform = platforms.find((platform) => platform.id === selection?.platformId)
  const selectedKey = selection ? modelIdentityKey(selection) : ''
  const selectedEdit = edits[selectedKey]
  const selectedDraft = selectedEdit?.draft || (currentPlatform && selection ? savedModelDraft(currentPlatform, selection.model) : { aliases: '', showOriginal: true, maxContextTokens: '' })
  const selectedExists = !!(selection && currentPlatform?.models.includes(selection.model))
  const dirtyCount = Object.keys(edits).length
  const missingDrafts = missingModelEdits(edits, platforms)
  const staleConfigurations = platforms.flatMap((platform) => invalidAliasModels(platform).map((model) => ({ platform, model })))
  const busy = !!saving || enablingAliases
  const selectedFilteredOut = !!selection && !catalog.some((entry) => entry.key === selectedKey)

  // Filters and external snapshots must not replace a meaningful selection or its draft.
  useEffect(() => {
    if (!selection && catalog[0]) setSelection(selectionFor(catalog[0]))
  }, [catalog, selection])
  useEffect(() => {
    if (narrow && !wasNarrow.current) setEditorOpen(!!selectedEdit)
    wasNarrow.current = narrow
  }, [narrow, selectedEdit])

  const changeFilter = (key: string, value: string) => updateParams((next) => {
    if (value && !(key === 'platform' && value === 'all')) next.set(key, value); else next.delete(key)
    next.delete('page')
  })
  const clearFilters = () => updateParams((next) => {
    next.delete('q'); next.delete('platform'); next.delete('page')
    next.set('available', 'false')
  })
  const setPage = (value: number) => updateParams((next) => {
    next.set('page', String(value))
  })
  const applySelection = (next: ModelSelection) => {
    setSelection(next)
    setEditorOpen(true)
  }
  const requestSelection = (next: ModelSelection) => {
    if (busy || saveLock.current) return
    if (selection && next.platformId !== selection.platformId && dirtyCount) setPendingSelection(next)
    else applySelection(next)
  }
  const changeEditorPlatform = (id: string) => {
    const platform = platforms.find((item) => item.id === id)
    if (!platform || id === selection?.platformId) return
    const model = platform.models.includes(selection?.model || '') ? selection!.model : platform.models[0]
    if (model) requestSelection({ platformId: id, model, platformName: platform.name })
  }
  const reset = (identity: ModelIdentity) => {
    if (busy || saveLock.current) return
    setEdits((previous) => discardModelEdit(previous, identity))
    setErrors((previous) => { const next = { ...previous }; delete next[modelIdentityKey(identity)]; return next })
    setSavedNotice(null)
  }
  const updateDraft = (patch: Partial<ModelDraft>) => {
    if (!selection || !currentPlatform || busy || saveLock.current) return
    setEdits((previous) => updateModelEdit(previous, currentPlatform, selection.model, patch))
    setErrors((previous) => { const next = { ...previous }; delete next[selectedKey]; return next })
    setSavedNotice(null)
  }
  const save = async () => {
    if (!selection || busy || saveLock.current) return
    const identity = { ...selection }
    const key = modelIdentityKey(identity)
    // Validate against the latest catalog, but submit the three first-edit baselines.
    const platform = useAppStore.getState().data?.platforms.find((item) => item.id === identity.platformId)
    const request = modelSaveRequest(platform, identity, edits[key])
    if (!request.ok) { setErrors((previous) => ({ ...previous, [key]: request.error })); return }
    saveLock.current = true
    setSaving(key)
    setSavedNotice(null)
    try {
      await saveModelAliases(request.update)
      // This resolves only after IPC confirms the write. A refresh warning is not a save failure.
      setEdits((previous) => discardModelEdit(previous, identity))
      setErrors((previous) => { const next = { ...previous }; delete next[key]; return next })
      setSavedNotice({ key, warning: useAppStore.getState().error })
      showToast({ type: 'success', message: `已保存 ${identity.model} 的上下文与别名` })
    } catch (error) {
      const message = errorMessage(error)
      setErrors((previous) => ({ ...previous, [key]: message }))
      showToast({ type: 'error', message })
    } finally { saveLock.current = false; setSaving(null) }
  }
  const enableAliases = async () => {
    if (busy || saveLock.current) return
    setEnablingAliases(true)
    try {
      await saveSettings({ enableModelAliases: true })
      setEnableDialogOpen(false)
      showToast({ type: 'success', message: '已启用模型别名，目录与路由使用已保存的公开名称' })
    } catch (error) { showToast({ type: 'error', message: errorMessage(error) }) }
    finally { setEnablingAliases(false) }
  }

  if (!data) return null
  const configFooter = selection ? <ModelConfigFooter formId={formId} selection={selection} dirty={!!selectedEdit} exists={selectedExists} busy={busy} saving={saving === selectedKey} otherDrafts={Math.max(0, dirtyCount - (selectedEdit ? 1 : 0))} onReset={() => reset(selection)} /> : null
  const configForm = selection ? <ModelConfigForm
    formId={formId} selection={selection} platform={currentPlatform} platforms={platforms} draft={selectedDraft}
    aliasesEnabled={aliasesEnabled} dirty={!!selectedEdit} exists={selectedExists} busy={busy}
    filteredOut={selectedFilteredOut} conflict={!!(selectedEdit && currentPlatform && selectedExists && modelEditConflicts(selectedEdit, currentPlatform))}
    error={errors[selectedKey]} saved={savedNotice?.key === selectedKey ? { warning: refreshWarning } : null}
    onChange={updateDraft} onPlatformChange={changeEditorPlatform} onSave={save} onManage={() => navigate(`/platforms?selected=${encodeURIComponent(selection.platformId)}`)}
    footer={narrow ? null : configFooter}
  /> : null
  return <div className="models-shell model-page" data-layout={narrow ? 'compact' : 'split'}>
    <UnsavedChangesGuard dirty={dirtyCount > 0} busy={busy} />
    <ConfirmDialog open={pendingSelection !== null} busy={busy} onClose={() => setPendingSelection(null)} title="切换平台前放弃修改？"
      description={`当前编辑平台有 ${dirtyCount} 个模型的修改尚未保存。只有确认后才会放弃这些草稿；取消将保留所选模型和修改。目录筛选不会放弃草稿。`}
      confirmLabel="放弃并切换" onConfirm={() => {
        if (!pendingSelection || busy || saveLock.current) return
        const next = pendingSelection
        setEdits({}); setErrors({}); setSavedNotice(null); setPendingSelection(null)
        applySelection(next)
      }} />
    <ConfirmDialog open={enableDialogOpen} busy={enablingAliases} onClose={() => setEnableDialogOpen(false)} title="启用模型别名？" variant="primary" confirmLabel="启用已保存别名"
      description="启用后，所有平台已保存的公开名称将参与目录与请求路由；关闭「显示原名」的模型不再在目录公开原名。当前未保存的草稿不会生效。" onConfirm={() => void enableAliases()} />
    <header className="model-page-header">
      <div><h1>模型目录</h1><p>先找到模型，再在旁边配置。公开名称可直接复制到客户端。</p></div>
      <div className="model-page-actions">
        <span className={`model-alias-status${aliasesEnabled ? ' is-enabled' : ''}`}><span className="model-status-marker" aria-hidden="true" />别名{aliasesEnabled ? '已启用' : '未启用'}</span>
        {!aliasesEnabled && <Button variant="secondary" size="sm" disabled={busy} onClick={() => setEnableDialogOpen(true)}>启用别名</Button>}
        <Button variant="ghost" disabled={busy} onClick={() => navigate('/platforms')}><Network aria-hidden="true" />管理平台与获取模型</Button>
      </div>
    </header>
    <div className="model-catalog-filters">
      <div className="model-search"><Input label="搜索模型或平台" value={query} placeholder="搜索真实模型、公开名称或平台" onChange={(event) => changeFilter('q', event.target.value)} /></div>
      <Select label="所属平台" value={platformId} onChange={(value) => changeFilter('platform', value)} options={[
        { value: 'all', label: '全部平台' }, ...platforms.map((platform) => ({ value: platform.id, label: platform.name })),
        ...(platformId !== 'all' && !platforms.some((platform) => platform.id === platformId) ? [{ value: platformId, label: '平台已移除', disabled: true }] : [])
      ]} />
      <label className="model-availability-filter"><input type="checkbox" checked={availableOnly} onChange={(event) => changeFilter('available', String(event.target.checked))} />仅可用平台</label>
    </div>
    <div className="model-directory-summary"><span>{catalog.length} 个真实模型{availableOnly ? '，来自已启用且有可用 Key 的平台' : '，包含不可用平台'}。目录只反映已保存配置。</span>{dirtyCount > 0 && <span className="model-unsaved-count" role="status">{dirtyCount} 个模型未保存{missingDrafts.length ? `，其中 ${missingDrafts.length} 个已不在目录` : ''}</span>}</div>
    {narrow && selection && <div className="model-selected-summary"><div><span>所选模型{selectedEdit ? ' · 未保存' : ''}</span><code>{selection.model}</code><small>{currentPlatform?.name || selection.platformName}</small></div><Button variant="secondary" disabled={busy} onClick={() => setEditorOpen(true)} aria-label={`配置所选模型 ${selection.model} · ${currentPlatform?.name || selection.platformName}`}><Settings2 aria-hidden="true" />{selectedEdit ? '继续配置' : '配置所选模型'}</Button></div>}
    <div className="model-workspace" data-testid="model-workspace">
      <section className="model-catalog" data-testid="model-catalog" aria-labelledby={`${panelId}-catalog-title`}>
        <header className="model-workspace-heading"><h2 id={`${panelId}-catalog-title`}>模型与公开名称</h2><span>真实模型 → 客户端名称</span></header>
        <div className="model-catalog-scroll" tabIndex={0} aria-label="模型目录，可滚动">
          {dirtyCount > 0 && <section className="model-draft-tray" aria-label="未保存的模型草稿">
            <h3>未保存的草稿</h3><p>切换同平台模型、筛选或关闭配置都不会丢失。撤销只影响指定模型。</p>
            <ul>{Object.values(edits).map((edit) => {
              const platform = platforms.find((item) => item.id === edit.platformId)
              const missing = !platform?.models.includes(edit.model)
              return <li key={modelIdentityKey(edit)}><button type="button" className="model-draft-select" disabled={busy} onClick={() => requestSelection(edit)} aria-label={`继续编辑 ${edit.model} · ${platform?.name || edit.platformName}`}><code>{edit.model}</code><span>{platform?.name || edit.platformName}{missing ? ' · 已不在目录' : ''}</span></button><Button variant="ghost" size="sm" disabled={busy} onClick={() => reset(edit)} aria-label={`撤销 ${edit.model} 的草稿 · ${platform?.name || edit.platformName}`}><RotateCcw aria-hidden="true" />撤销此草稿</Button></li>
            })}</ul>
          </section>}
          {staleConfigurations.length > 0 && <div className="model-stale-configurations" role="status"><AlertTriangle aria-hidden="true" /><div><p>失效模型配置仍保留，但不会公开</p><ul>{staleConfigurations.map(({ platform, model }) => <li key={modelIdentityKey({ platformId: platform.id, model })}><code>{model}</code><span>（{platform.name}）</span></li>)}</ul><p>在平台管理中重新获取模型或恢复真实名称后可继续使用。</p></div></div>}
          {shown.length ? [...groups.values()].map(({ platform, entries }) => <section key={platform.id} className="model-platform-group" aria-label={`平台 ${platform.name}`}>
            <header className="model-platform-heading"><h3>{platform.name}</h3><span>{protocolNames[platform.upstreamProtocol]}</span><Button variant="ghost" size="sm" disabled={busy} onClick={() => navigate(`/platforms?selected=${encodeURIComponent(platform.id)}`)} aria-label={`管理 ${platform.name} · ${platform.id}`}>管理平台</Button></header>
            <ul>{entries.map((entry) => <CatalogModel key={entry.key} entry={entry} selected={entry.key === selectedKey} dirty={!!edits[entry.key]} aliasesEnabled={aliasesEnabled} busy={busy} panelId={!narrow ? panelId : undefined} onSelect={() => requestSelection(selectionFor(entry))} />)}</ul>
          </section>) : <EmptyState icon={query ? <Search aria-hidden="true" /> : <Boxes aria-hidden="true" />} title={query || platformId !== 'all' || data.platforms.some((platform) => platform.models.length) ? '没有匹配的模型' : '模型目录暂时为空'}
            description={query || platformId !== 'all' || data.platforms.some((platform) => platform.models.length) ? '调整搜索或显示全部平台。当前配置与未保存草稿仍保留。' : '在上游平台获取模型列表，或手动添加真实模型名称。'}
            action={query || platformId !== 'all' || data.platforms.some((platform) => platform.models.length) ? <Button variant="secondary" onClick={clearFilters}>清除筛选并显示全部</Button> : <Button disabled={busy} onClick={() => navigate('/platforms')}>配置上游平台</Button>} />}
        </div>
        <footer className="model-catalog-footer"><span>第 {page} / {pages} 页</span><div><Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft aria-hidden="true" />上一页</Button><Button variant="secondary" size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>下一页<ChevronRight aria-hidden="true" /></Button></div></footer>
      </section>
      {!narrow && <section id={panelId} className="model-config-panel" data-testid="model-config-panel" aria-label={selection ? `所选模型配置 ${selection.model} · ${currentPlatform?.name || selection.platformName} · 平台 ID ${selection.platformId}` : '所选模型配置'}>
        <header className="model-workspace-heading"><h2>所选模型配置</h2><span>按真实模型保存</span></header>
        {configForm || <EmptyState icon={<Settings2 aria-hidden="true" />} title="选择一个真实模型" description="点击目录里的模型名称或「配置」，在这里设置实际容量与公开名称。" />}
      </section>}
    </div>
    {narrow && <Modal open={editorOpen && !!selection && !pendingSelection && !enableDialogOpen} onClose={() => setEditorOpen(false)} title="所选模型配置" width="720px" busy={busy}
      footer={<div className="models-shell model-dialog-footer"><div id="model-config-feedback" className="model-config-feedback" />{configFooter}</div>}>
      <section id={panelId} className="models-shell model-config-panel model-dialog-panel" data-testid="model-config-panel" aria-label={selection ? `所选模型配置 ${selection.model} · ${currentPlatform?.name || selection.platformName} · 平台 ID ${selection.platformId}` : '所选模型配置'}>{configForm}</section>
    </Modal>}
  </div>
}

function CatalogModel({ entry, selected, dirty, aliasesEnabled, busy, panelId, onSelect }: { entry: ModelCatalogEntry; selected: boolean; dirty: boolean; aliasesEnabled: boolean; busy: boolean; panelId?: string; onSelect: () => void }) {
  return <li className={`model-catalog-entry${selected ? ' is-selected' : ''}`} data-platform-id={entry.platformId} data-catalog-model={entry.model}>
    <div className="model-catalog-model-heading"><button type="button" className="model-configure-button" disabled={busy} title={`配置 ${entry.model} · ${entry.platform.name}`} aria-label={`配置 ${entry.model} · ${entry.platform.name}`} aria-pressed={selected} aria-controls={panelId} onClick={onSelect}><code>{entry.model}</code><span><Settings2 aria-hidden="true" />配置</span></button><div className="model-entry-state">{dirty && <Badge variant="warning">未保存</Badge>}<Badge variant={entry.available ? 'success' : 'default'}>{entry.available ? '可用' : entry.platform.enabled ? '暂无可用 Key' : '平台已禁用'}</Badge></div></div>
    <div className="model-entry-context"><span>真实模型</span><span>最大上下文：{entry.maxContextTokens === undefined ? '未知' : `${formatCount(entry.maxContextTokens)} Token`}</span></div>
    <div className="model-public-names"><span className="model-public-label">公开名称</span>{entry.publicNames.length ? <ul>{entry.publicNames.map((name) => <li key={name}><button type="button" className="model-public-name" disabled={busy} onClick={onSelect} aria-label={`配置公开名称 ${name} 的真实模型 ${entry.model} · ${entry.platform.name}`}><code>{name}</code>{name === entry.model && <span>原名</span>}</button><CopyButton text={name} label="复制" ariaLabel={`复制公开名称 ${name} · ${entry.platform.name}`} /></li>)}</ul> : <p className="model-no-public-names">未公开名称。配置别名或开启显示原名。</p>}</div>
    {!aliasesEnabled && entry.configuredAliases.length > 0 && <div className="model-inactive-aliases"><span>待启用别名</span>{entry.configuredAliases.map((alias) => <code key={alias}>{alias}</code>)}</div>}
  </li>
}

function AliasNamesInput({ label, accessory, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string; accessory?: ReactNode }) {
  const id = useId()
  return <div className="model-alias-field"><div className="model-alias-heading"><label htmlFor={id} className="field-label">{label}</label>{accessory}</div><textarea id={id} className="input" rows={4} {...props} /></div>
}

function ModelConfigForm({ formId, selection, platform, platforms, draft, aliasesEnabled, dirty, exists, busy, filteredOut, conflict, error, saved, onChange, onPlatformChange, onSave, onManage, footer }: {
  formId: string; selection: ModelSelection; platform?: UpstreamPlatform; platforms: UpstreamPlatform[]; draft: ModelDraft;
  aliasesEnabled: boolean; dirty: boolean; exists: boolean; busy: boolean; filteredOut: boolean; conflict: boolean;
  error?: string; saved: { warning: string | null } | null; onChange: (patch: Partial<ModelDraft>) => void;
  onPlatformChange: (id: string) => void; onSave: () => Promise<void>; onManage: () => void; footer: ReactNode
}) {
  const model = selection.model
  const descriptionId = useId()
  const available = !!(platform?.enabled && usableKeys(platform).length)
  const publicNames = draftPublicNames(model, draft, aliasesEnabled)
  const submit = (event: FormEvent) => { event.preventDefault(); void onSave() }
  return <form id={formId} className="model-config-form" data-model={model} data-platform-id={selection.platformId} aria-label={`配置真实模型 ${model} · 平台 ID ${selection.platformId}`} onSubmit={submit}>
    <div className="model-config-scroll" tabIndex={0} aria-label="所选模型配置，可滚动">
      <div className="model-selected-identity"><div><span>真实模型</span>{dirty && <Badge variant="warning">未保存</Badge>}</div><h3><code>{model}</code></h3><Select label="编辑平台" value={selection.platformId} disabled={busy} onChange={onPlatformChange} options={[
        ...platforms.map((item) => ({ value: item.id, label: item.name || '未命名平台', disabled: !item.models.length })),
        ...(!platform ? [{ value: selection.platformId, label: `${selection.platformName}（平台已移除）`, disabled: true }] : [])
      ]} /><p className="model-object-id">平台 ID <code>{selection.platformId}</code>{platform && <span>{protocolNames[platform.upstreamProtocol]} · {available ? '可用' : '当前不可用'}</span>}</p></div>
      {!exists && <div className="model-config-notice is-warning" role="alert"><AlertTriangle aria-hidden="true" /><div><strong>真实模型或平台已不在目录中</strong><p>{dirty ? '草稿与原始保存基线仍保留，恢复目录后可继续保存。也可在下方单独撤销此草稿。' : '未选择其他模型替代它。恢复目录或从列表选择另一个真实模型。'}</p><Button variant="ghost" size="sm" disabled={busy} onClick={onManage}>管理平台与恢复模型</Button></div></div>}
      {exists && filteredOut && <p className="model-config-hint">所选模型被当前目录筛选隐藏，配置与草稿仍保留。</p>}
      {conflict && <div className="model-config-notice is-warning" role="status"><AlertTriangle aria-hidden="true" /><div><strong>已保存配置在编辑期间发生变化</strong><p>保留了你的草稿与首次编辑基线；保存将检查冲突，不会直接覆盖。撤销此模型修改可载入最新已保存配置。</p></div></div>}
      <div className="model-config-fields">
        <Input label="最大上下文（Token）" aria-label={`最大上下文（Token） · ${model}`} type="number" min={1} max={100000000} step={1} value={draft.maxContextTokens} placeholder="未配置，例如 128000" disabled={busy || !exists} onChange={(event) => onChange({ maxContextTokens: event.target.value })} hint="填写供应商公布的实际 token 数。留空表示未知，不推断为 1M。" />
        <AliasNamesInput label="公开名称（逗号或换行分隔）" accessory={<div className="model-original-inline"><span>显示原名</span><Toggle label={`${model} 显示原名`} checked={draft.showOriginal} disabled={busy || !exists} onChange={(showOriginal) => onChange({ showOriginal })} /></div>} aria-label={`公开名称（逗号或换行分隔） · ${model}`} value={draft.aliases} placeholder="每行一个公开名称，例如：my-model" disabled={busy || !exists} aria-describedby={`${descriptionId}-aliases`} onChange={(event) => onChange({ aliases: event.target.value })} />
        <p id={`${descriptionId}-aliases`} className="model-config-hint">客户端使用公开名称，Keyhide 转发时仍使用上面的真实模型。不填写接口地址。</p>
      </div>
      {!aliasesEnabled && <p className="model-config-notice">模型别名当前关闭，公开名称不会参与路由；最大上下文仍可单独配置。启用别名后才会使用已保存的公开名称。</p>}
      <section className="model-name-preview" aria-labelledby={`${descriptionId}-preview`}><h4 id={`${descriptionId}-preview`}>客户端名称预览{dirty ? '（保存后）' : ''}</h4><p>{dirty ? '这是未保存预览，不会改变当前目录或路由。' : '使用已保存配置；复制名称请用左侧目录。'}</p>{publicNames.length ? <ul>{publicNames.map((name) => <li key={name}><code>{name}</code>{name === model && <span>原名</span>}</li>)}</ul> : <p className="model-no-public-names">没有公开名称。保存后客户端目录不会列出此模型。</p>}</section>
      <p className="model-config-hint model-capacity-note">容量用于模型目录与客户端配置，不伪造用量，也不截断请求。Claude Code 接入还需在「代理服务」应用客户端配置并重新启动。</p>
      {error && <p className="model-save-error" role="alert">{error} 草稿未丢失。</p>}
      {saved && <div className={`model-save-result${saved.warning ? ' has-warning' : ''}`} role="status"><p>已保存 {model} 的配置。</p>{saved.warning && <p>保存已确认，但刷新目录失败：{saved.warning}。已确认的配置仍保留，可在页面刷新提示中重试。</p>}</div>}
    </div>
    {footer}
  </form>
}

function ModelConfigFooter({ formId, selection, dirty, exists, busy, saving, otherDrafts, onReset }: { formId: string; selection: ModelSelection; dirty: boolean; exists: boolean; busy: boolean; saving: boolean; otherDrafts: number; onReset: () => void }) {
  return <div className="model-config-footer"><div className="model-footer-state"><span>{saving ? '正在保存配置…' : dirty ? exists ? '当前模型有未保存修改' : '目录缺失，草稿已保留' : '当前模型配置已保存'}</span>{otherDrafts > 0 && <small>另有 {otherDrafts} 个模型草稿</small>}</div><div className="model-footer-actions"><Button variant="ghost" disabled={!dirty || busy} onClick={onReset} aria-label={`撤销 ${selection.model} 的配置修改`}><RotateCcw aria-hidden="true" />撤销</Button><Button type="submit" form={formId} disabled={!dirty || !exists || busy} loading={saving} aria-label={`保存配置 · ${selection.model}`}><Save aria-hidden="true" />保存配置</Button></div></div>
}
