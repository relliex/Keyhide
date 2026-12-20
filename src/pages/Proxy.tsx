import { useState } from 'react'
import { UnsavedChangesGuard } from '../components/UnsavedChangesGuard'
import { ClaudeContextProfile } from '../components/ClaudeContextProfile'
import { ConnectionDetails } from '../components/ConnectionDetails'
import { PageSections, usePageSection } from '../components/PageSections'
import { useNavigate } from 'react-router-dom'
import { Server, Play, Square, Info, Circle, CheckCircle2, Network, Cable, Settings2, Code2, ScrollText, Timer } from 'lucide-react'
import { useAppStore } from '../stores/app'
import { Badge, Button, Card, ConfirmDialog, CopyButton, Input, PageHeader, Select, SettingRow, Toggle } from '../components/ui'
import type { ApiProtocol } from '../../electron/shared/types'
import { PROTOCOL_OPTIONS, PROTOCOL_ENDPOINT_PATH } from '../../electron/shared/protocols'
import { publicModelNames } from '../../electron/shared/models'
import { clientBaseUrl, errorMessage, usableKeys } from '../lib/utils'
import { parseProxyTimeout } from '../lib/proxy-timeout'
import { modelConfigurationTarget } from '../lib/model-config-target'

interface ProxyDraft { host: string; port: string; timeout: string; maxLogs: string; cors: boolean; logRequests: boolean }
const sectionValues = ['connect', 'service', 'examples'] as const

function exampleBody(format: ApiProtocol, model: string, stream: boolean): Record<string, unknown> {
  if (format === 'anthropic') return { model, max_tokens: 128, messages: [{ role: 'user', content: 'Hello' }], stream }
  if (format === 'openai-responses') return { model, input: 'Hello', stream }
  if (format === 'gemini') return { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] }
  return { model, messages: [{ role: 'user', content: 'Hello' }], stream }
}

export function ProxyPage() {
  const data = useAppStore((state) => state.data)
  const running = useAppStore((state) => state.proxyRunning)
  const proxyBusy = useAppStore((state) => state.proxyBusy)
  const start = useAppStore((state) => state.startProxy)
  const stop = useAppStore((state) => state.stopProxy)
  const saveConfig = useAppStore((state) => state.saveProxyConfig)
  const showToast = useAppStore((state) => state.showToast)
  const navigate = useNavigate()
  const [section, setSection] = usePageSection(sectionValues, 'connect')
  const [regenerate, setRegenerate] = useState(false)
  const [saving, setSaving] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [streamExample, setStreamExample] = useState(false)
  const [format, setFormat] = useState<ApiProtocol>('openai-chat')
  const [selectedModel, setSelectedModel] = useState('')
  const saved: ProxyDraft = { host: data?.proxy.host || '127.0.0.1', port: String(data?.proxy.port || 7860), timeout: String((data?.proxy.timeout || 120000) / 1000), maxLogs: String(data?.proxy.maxLogs ?? 2000), cors: !!data?.proxy.cors, logRequests: data?.proxy.logRequests ?? true }
  const [draft, setDraft] = useState<ProxyDraft>(saved)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved)
  if (!data) return null
  const url = clientBaseUrl(data.proxy)
  const ready = data.platforms.filter((platform) => platform.enabled && usableKeys(platform).length)
  const preferred = ready.find((platform) => platform.id === data.settings.defaultPlatformId) || ready[0]
  const models = [...new Set(ready.flatMap(platform => publicModelNames(platform, data.settings.enableModelAliases)))]
  const availableModel = models.includes(selectedModel) ? selectedModel : (preferred ? publicModelNames(preferred, data.settings.enableModelAliases)[0] : '') || models[0]
  const model = availableModel || 'model-id'
  const configureModel = () => {
    const target = availableModel && modelConfigurationTarget(data, availableModel)
    navigate(target ? `/models?${new URLSearchParams({ platform: target.platformId, model: target.model })}` : '/models')
  }
  const body = exampleBody(format, model, streamExample)
  const endpoint = format === 'gemini'
    ? `${url}/gemini/v1beta/models/${encodeURIComponent(model)}:${streamExample ? 'streamGenerateContent?alt=sse' : 'generateContent'}`
    : `${url}${PROTOCOL_ENDPOINT_PATH[format]}`
  const authHeader = format === 'anthropic' ? 'x-api-key: YOUR_KEYHIDE_KEY' : format === 'gemini' ? 'x-goog-api-key: YOUR_KEYHIDE_KEY' : 'Authorization: Bearer YOUR_KEYHIDE_KEY'
  const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
  const snippet = `curl ${shellQuote(endpoint)} \\\n  -H ${shellQuote(authHeader)} \\\n${format === 'anthropic' ? "  -H 'anthropic-version: 2023-06-01' \\\n" : ''}  -H 'Content-Type: application/json' \\\n  -d ${shellQuote(JSON.stringify(body, null, 2))}`
  const save = async () => {
    const validation: Record<string, string> = {}
    if (!Number.isInteger(Number(draft.port)) || Number(draft.port) < 1 || Number(draft.port) > 65535) validation.port = '端口必须是 1–65535 之间的整数'
    if (!draft.host.trim() || /[\s/]/.test(draft.host.trim())) validation.host = '请输入有效的监听 IP 或主机名，不需要 http://'
    const timeout = parseProxyTimeout(draft.timeout)
    if (timeout === null) validation.timeout = '超时必须在 0.1–3600 秒之间，最多 3 位小数（毫秒精度）'
    if (!Number.isInteger(Number(draft.maxLogs)) || Number(draft.maxLogs) < 0 || Number(draft.maxLogs) > 20000) validation.maxLogs = '日志上限必须是 0–20000 之间的整数'
    setErrors(validation)
    if (Object.keys(validation).length || timeout === null) { setSection('service'); return }
    setSaving(true)
    try {
      await saveConfig({ host: draft.host.trim(), port: Number(draft.port), timeout, maxLogs: Number(draft.maxLogs), cors: draft.cors, logRequests: draft.logRequests })
      setDraft({ ...draft, host: draft.host.trim(), port: String(Number(draft.port)), timeout: String(timeout / 1000), maxLogs: String(Number(draft.maxLogs)) })
      showToast({ type: 'success', message: '代理配置已保存' })
    } catch (error) { showToast({ type: 'error', message: errorMessage(error) }) }
    finally { setSaving(false) }
  }
  const rotate = async () => {
    setRotating(true)
    try { await window.extraApi.regenerateMaskedKey(); await useAppStore.getState().loadData(); setRegenerate(false); showToast({ type: 'success', message: '已生成新的接入 Key，请同步更新你的应用' }) }
    catch (error) { showToast({ type: 'error', message: errorMessage(error) }) }
    finally { setRotating(false) }
  }
  return <div className="page-shell proxy-page">
    <UnsavedChangesGuard dirty={dirty} busy={saving || rotating} />
    <PageHeader title="代理服务" description="连接你的应用，管理本地服务。真实上游密钥不需要交给客户端。" action={<Button variant={running ? 'secondary' : 'primary'} loading={proxyBusy} disabled={saving || (!running && (!ready.length || dirty))} onClick={() => void (running ? stop() : start())}>{running ? <Square className="h-4 w-4" /> : <Play className="h-4 w-4" />}{running ? '停止服务' : '启动服务'}</Button>} />
    <section className="service-status" aria-label="本地服务状态"><div className="flex min-w-0 items-start gap-3"><Server className="mt-0.5 h-5 w-5 flex-shrink-0 text-text-secondary" /><div><div className="flex flex-wrap items-center gap-2"><h2 className="text-sm font-semibold">本地服务</h2><Badge variant={running ? 'success' : 'default'}>{running ? <CheckCircle2 className="h-3 w-3" /> : <Circle className="h-3 w-3" />}{running ? '运行中' : '已停止'}</Badge><code className="break-all text-xs text-text-muted">{url}</code></div><p className="mt-2 text-xs leading-relaxed text-text-secondary">{!ready.length ? '请先配置一个已启用、包含可用 Key 的上游平台。' : dirty ? '有未保存的服务设置；接入地址仍使用已保存值。' : running ? '请求通过已保存的配置进行转发。' : '接入信息可以先复制，发送请求前请启动服务。'}</p></div></div>{!ready.length && <Button variant="secondary" size="sm" onClick={() => navigate('/platforms?new=1')}><Network className="h-3.5 w-3.5" />配置平台</Button>}</section>
    <PageSections label="代理服务分组" value={section} onChange={setSection} sections={[{ value: 'connect', label: '应用接入', icon: <Cable size={15} /> }, { value: 'service', label: '服务设置', icon: <Settings2 size={15} />, count: dirty ? 1 : 0 }, { value: 'examples', label: '调用示例与指引', icon: <Code2 size={15} /> }]}>{ {
      connect: <>
        <div className="connection-grid"><ConnectionDetails data={data} format={format} onFormatChange={setFormat} model={availableModel} onChooseModel={configureModel} onRegenerate={() => setRegenerate(true)} /><Card><div className="section-intro"><Cable size={19} /><div><h2>只需替换三项配置</h2><p>选择应用支持的接口，然后把以下信息填入应用的供应商配置。</p></div></div><ol className="connection-instructions"><li><span>1</span><div><strong>基础地址</strong><p>复制左侧对应接口的 SDK 地址，不要使用上游真实地址。</p></div></li><li><span>2</span><div><strong>API Key</strong><p>使用本地接入 Key，真实密钥留在 Keyhide。</p></div></li><li><span>3</span><div><strong>模型名称</strong><p>从模型目录选择公开名称，拼写需要完全一致。</p></div></li></ol><div className="mt-5 border-t border-border pt-4"><Select label="接入模型" value={availableModel || ''} onChange={setSelectedModel} options={models.length ? models.map(name => ({ value: name, label: name })) : [{ value: '', label: '尚无可用模型，请先配置上游' }]} disabled={!models.length} /><div className="mt-4 flex flex-wrap gap-2"><Button variant="secondary" size="sm" onClick={() => setSection('examples')}><Code2 size={14} />查看调用示例</Button><Button variant="ghost" size="sm" onClick={() => navigate('/settings')}>配置路由规则</Button></div></div></Card></div>
        <div className="notice mt-5"><Info /><p>四个输出模式各自对应独立地址（/chat、/responses、/claude、/gemini），与上游协议解耦；支持四协议双向转换、多模态附件、工具调用、思考参数与跨协议 Token 计数。</p></div>
        {['0.0.0.0', '::'].includes(data.proxy.host) && <div className="notice notice-warning mt-3"><Info /><p>服务监听所有网络接口。其他设备请使用本机局域网 IP，并注意防火墙和密钥安全。</p></div>}
      </>,
      service: <div className="proxy-settings-grid">
        <Card className="proxy-settings">
          <div className="section-intro"><Network size={18} /><div><h2>网络与访问</h2><p>监听地址、端口与跨域设置需要先停止服务。</p></div></div>
          <div className="service-fields">
            <Input label="监听地址" value={draft.host} disabled={running || proxyBusy || saving} error={errors.host} onChange={(event) => setDraft({ ...draft, host: event.target.value })} hint="127.0.0.1 仅本机访问" />
            <Input label="监听端口" value={draft.port} type="number" min={1} max={65535} disabled={running || proxyBusy || saving} error={errors.port} onChange={(event) => setDraft({ ...draft, port: event.target.value })} />
          </div>
          <SettingRow title="允许浏览器跨域调用" description="持有 Key 的网页可调用代理；非浏览器客户端不需要。"><Toggle label="允许跨域调用" checked={draft.cors} disabled={running || proxyBusy || saving} onChange={(cors) => setDraft({ ...draft, cors })} /></SettingRow>
          {running && <p className="mt-3 text-xs text-text-muted">先点击右上角「停止服务」，再修改网络设置。</p>}
          <div className="mt-5 border-t border-border pt-5">
            <h3 className="mb-3 flex items-center gap-2 text-sm font-medium"><Timer size={15} className="text-text-muted" />上游响应等待</h3>
            <Input label="上游超时（秒）" type="number" min={0.1} max={3600} step={0.001} value={draft.timeout} disabled={saving || proxyBusy} error={errors.timeout} onChange={(event) => setDraft({ ...draft, timeout: event.target.value })} hint="支持 0.1–3600 秒，精确到毫秒。保存后用于新请求。" />
          </div>
        </Card>
        <Card>
          <div className="section-intro"><ScrollText size={18} /><div><h2>请求记录</h2><p>仅记录路由、状态、耗时与用量，不保存聊天正文。</p></div></div>
          <SettingRow title="记录请求日志" description="关闭后不再新增记录，现有记录仍保留。"><Toggle label="记录请求日志" checked={draft.logRequests} disabled={saving || proxyBusy} onChange={(logRequests) => setDraft({ ...draft, logRequests })} /></SettingRow>
          <div className="mt-4"><Input label="最多保留日志" type="number" min={0} max={20000} value={draft.maxLogs} disabled={saving || proxyBusy} error={errors.maxLogs} onChange={(event) => setDraft({ ...draft, maxLogs: event.target.value })} hint="达到上限后淘汰最早记录；日志统计不代表历史总量。" /></div>
          <Button variant="ghost" size="sm" className="mt-3" onClick={() => navigate('/logs')}>查看请求日志</Button>
        </Card>
      </div>,
      examples: <div className="space-y-4"><details open className="disclosure-panel" data-testid="request-example-details"><summary><span>调用示例</span><span className="disclosure-hint">Bash 请求与流式调用</span></summary><div className="disclosure-content"><div className="mb-4 flex flex-wrap items-end justify-between gap-3"><div className="min-w-0 flex-1"><Select label="示例请求格式" value={format} onChange={(value) => setFormat(value as ApiProtocol)} options={PROTOCOL_OPTIONS} /></div><CopyButton text={snippet} label="复制示例" /></div><div className="mb-4"><Select label="示例模型" value={availableModel || ''} onChange={setSelectedModel} options={models.length ? models.map(name => ({ value: name, label: name })) : [{ value: '', label: 'model-id（请替换为实际模型）' }]} disabled={!models.length} /></div><div className="mb-4 flex flex-wrap items-center gap-3"><Toggle label="流式示例" checked={streamExample} onChange={setStreamExample} /><span className="text-xs text-text-secondary">生成流式（SSE）示例</span></div><pre className="code-block" tabIndex={0}>{snippet}</pre><p className="mt-3 text-xs leading-relaxed text-text-muted">在 Bash 中执行前，将 YOUR_KEYHIDE_KEY 替换为本地接入 Key。{format === 'gemini' ? 'Gemini 原生格式将模型放在 URL 中。' : ''}示例不会自动发送请求。</p></div></details><details className="disclosure-panel" data-testid="claude-context-details"><summary><span>Claude Code 上下文接入</span><span className="disclosure-hint">配置容量与保留自动压缩</span></summary><div className="disclosure-content"><ClaudeContextProfile /></div></details><details className="disclosure-panel"><summary><span>客户端兼容性与旧版地址</span><span className="disclosure-hint">CC Switch、SDK 自动兼容与 /v1</span></summary><div className="disclosure-content space-y-3"><p className="text-sm leading-relaxed text-text-secondary">四个输出模式统一使用独立基础地址：<code>{`${url}/chat`}</code>、<code>{`${url}/responses`}</code>、<code>{`${url}/claude`}</code>、<code>{`${url}/gemini`}</code>，共用同一枚本地接入 Key。</p><div className="notice"><Info /><p>任意客户端（Claude Code、Codex CLI、OpenCode、Antigravity CLI、CC Switch 及各官方 SDK）直接填写上述基础地址即可；后端自动兼容省略或重复 <code>/v1</code>、直连 POST，以及客户端在 <code>/responses</code> 入口误拼 <code>/chat/completions</code> 的 Responses 请求，无需开启完整 URL 模式。旧版 <code>/chat/v1</code>、<code>/responses/v1</code> 与 <code>/v1</code> 地址继续完全兼容。</p></div></div></details></div>
    } }</PageSections>
    {(dirty || section === 'service') && <div className="settings-save-bar"><div className="flex items-center gap-2 text-xs text-text-secondary">{dirty && <Badge variant="warning">未保存</Badge>}<span>{dirty ? '服务设置尚未生效' : '服务设置已保存'}</span>{dirty && section !== 'service' && <Button variant="ghost" size="sm" onClick={() => setSection('service')}>查看修改</Button>}</div><div className="flex flex-wrap gap-2"><Button variant="ghost" disabled={saving || !dirty} onClick={() => { setDraft(saved); setErrors({}) }}>撤销修改</Button><Button onClick={() => void save()} loading={saving} disabled={proxyBusy || !dirty}>保存配置</Button></div></div>}
    <ConfirmDialog open={regenerate} onClose={() => setRegenerate(false)} title="重新生成接入 Key？" description="旧的接入 Key 将立即失效，已配置的应用需要同步更新。真实上游密钥不会改变。" confirmLabel="生成新 Key" variant="primary" busy={rotating} onConfirm={() => void rotate()} />
  </div>
}
