import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Activity, Network, Play, Square, Plus, Boxes, CheckCircle2, Circle, Server, ArrowUpRight, Settings2 } from 'lucide-react'
import { useAppStore } from '../stores/app'
import { publicModelNames } from '../../electron/shared/models'
import { modelConfigurationTarget } from '../lib/model-config-target'
import { PROTOCOL_SHORT_LABELS } from '../../electron/shared/protocols'
import type { ApiProtocol } from '../../electron/shared/types'
import { ConnectionDetails } from '../components/ConnectionDetails'
import { Button, Badge, PageHeader, StatCard } from '../components/ui'
import { usableKeys, formatCount, formatDuration } from '../lib/utils'

export function Dashboard() {
  const navigate = useNavigate()
  const data = useAppStore((state) => state.data)
  const running = useAppStore((state) => state.proxyRunning)
  const busy = useAppStore((state) => state.proxyBusy)
  const start = useAppStore((state) => state.startProxy)
  const stop = useAppStore((state) => state.stopProxy)
  const [format, setFormat] = useState<ApiProtocol>('openai-chat')
  const [selectedModel, setSelectedModel] = useState('')
  const [shortWindow, setShortWindow] = useState(() => window.matchMedia('(max-height: 900px)').matches)
  useEffect(() => {
    const media = window.matchMedia('(max-height: 900px)')
    const update = () => setShortWindow(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  const recentLimit = shortWindow ? 3 : 4
  const publicNames = useMemo(() => new Map((data?.platforms || []).map(platform => [platform.id, publicModelNames(platform, data?.settings.enableModelAliases || false)])), [data?.platforms, data?.settings.enableModelAliases])
  if (!data) return null
  const ready = data.platforms.filter((platform) => platform.enabled && usableKeys(platform).length > 0)
  const keys = ready.reduce((sum, platform) => sum + usableKeys(platform).length, 0)
  const modelNames = [...new Set(ready.flatMap(platform => publicNames.get(platform.id) || []))]
  const logs = data.logs
  const success = logs.filter((log) => log.statusCode >= 200 && log.statusCode < 300 && !log.error).length
  const preferred = ready.find((platform) => platform.id === data.settings.defaultPlatformId) || ready[0]
  const model = modelNames.includes(selectedModel) ? selectedModel : (preferred && publicNames.get(preferred.id)?.[0]) || modelNames[0]
  const routeName = data.settings.routeMode === 'by-model' ? '按模型精确匹配' : data.settings.routeMode === 'by-path' ? '默认平台转发' : '自动选择匹配平台'
  const defaultPlatform = data.platforms.find(platform => platform.id === data.settings.defaultPlatformId)
  const configureModel = () => {
    const target = model && modelConfigurationTarget(data, model)
    navigate(target ? `/models?${new URLSearchParams({ platform: target.platformId, model: target.model })}` : '/models')
  }
  return <div className="page-shell dashboard-shell">
    <PageHeader title="工作台" description="连接应用、管理上游，随时掌握本地服务的运行情况。" action={<>
      <section className="dashboard-service-control" aria-label="本地服务状态"><Badge variant={running ? 'success' : 'default'}>{running ? <CheckCircle2 className="h-3.5 w-3.5" /> : <Circle className="h-3.5 w-3.5" />}{running ? '服务运行中' : '服务已停止'}</Badge><Button variant={running ? 'secondary' : 'primary'} loading={busy} disabled={!running && !ready.length} onClick={() => void (running ? stop() : start())}>{running ? <Square className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}{running ? '停止服务' : '启动服务'}</Button></section>
      <Button variant="ghost" onClick={() => navigate('/platforms?new=1')}><Plus className="h-3.5 w-3.5" />添加平台</Button>
    </>} />
    <section className="stat-strip dashboard-snapshot" aria-label="当前配置与保留日志统计"><StatCard label="可用上游平台" value={ready.length} icon={<Network />} trend={`${keys} 个可用 Key`} /><StatCard label="可路由模型" value={modelNames.length} icon={<Boxes />} trend="公开名称，跨平台去重" /><StatCard label="保留请求记录" value={formatCount(logs.length)} icon={<Activity />} trend={logs.length ? `成功率 ${Math.round(success / logs.length * 100)}%` : '等待第一条请求'} /><StatCard label="保留日志 Token" value={formatCount(logs.reduce((sum, log) => sum + log.promptTokens + log.completionTokens, 0))} icon={<Server />} trend="仅统计当前保留日志" /></section>
    {!ready.length && <div className="dashboard-setup-notice"><Network className="h-4 w-4" /><p>先添加一个已启用、含有可用 Key 的上游平台，再启动服务。</p><Button variant="secondary" size="sm" onClick={() => navigate('/platforms?new=1')}>配置上游平台</Button></div>}
    <ConnectionDetails compact data={data} format={format} onFormatChange={setFormat} model={model} models={modelNames} onModelChange={setSelectedModel} onChooseModel={configureModel} />
    <div className="dashboard-activity-grid">
      <section className="card dashboard-requests" aria-label="最近请求"><div className="section-heading"><div><h2>最近请求</h2><p className="dashboard-section-subtitle">{`最近 ${recentLimit} 条记录，点击查看完整日志。`}</p></div><Button variant="ghost" size="sm" onClick={() => navigate('/logs')}>全部日志<ArrowUpRight className="h-3.5 w-3.5" /></Button></div>
        {!logs.length ? <div className="dashboard-request-empty"><Activity className="h-7 w-7" /><h3>等待第一条请求</h3><p>{data.proxy.logRequests ? running ? '从应用调用本地地址后，这里会显示请求结果。' : '先复制接入信息并启动服务，再从应用发起请求。' : '请求日志已关闭，开启后可在这里查看请求。'}</p>{!data.proxy.logRequests && <Button variant="secondary" size="sm" onClick={() => navigate('/proxy?tab=service')}>开启日志</Button>}</div> : <div className="dashboard-request-list">{logs.slice(0, recentLimit).map(log => <button key={log.id} onClick={() => navigate(`/logs?search=${encodeURIComponent(log.model || log.path)}`)} className="dashboard-request-row" aria-label={`查看 ${log.model || log.path} 的请求日志`}>
          <div className="dashboard-request-identity"><span>{log.model || log.path}</span><span>{log.platformName || '未匹配平台'}{log.keyLabel ? ` · ${log.keyLabel}` : ''}</span></div>
          <span className="dashboard-request-protocol">{PROTOCOL_SHORT_LABELS[log.format]}{log.upstreamProtocol && log.upstreamProtocol !== log.format ? ` / ${PROTOCOL_SHORT_LABELS[log.upstreamProtocol]}` : ''}</span><span className="dashboard-request-duration">{formatDuration(log.duration)}</span><Badge variant={log.statusCode >= 200 && log.statusCode < 300 && !log.error ? 'success' : 'danger'}>{log.statusCode || '连接失败'}</Badge>
        </button>)}</div>}
      </section>
      <section className="card dashboard-route" aria-label="当前路由与可用平台"><div className="section-heading"><h2>当前路由</h2><Button variant="ghost" size="sm" onClick={() => navigate('/settings')} aria-label="配置路由规则"><Settings2 className="h-4 w-4" /></Button></div>
        <dl className="dashboard-route-rule"><div><dt>匹配规则</dt><dd>{routeName}</dd></div><div><dt>默认平台</dt><dd>{defaultPlatform?.name || '未指定'}</dd></div></dl>
        <div className="dashboard-route-actions"><Button variant="secondary" size="sm" onClick={() => navigate('/settings')}>预览路由</Button><Button variant="ghost" size="sm" onClick={() => navigate('/proxy?tab=service')}>服务设置</Button></div>
        <div className="dashboard-platform-heading"><h3>可用上游</h3><span>{ready.length} 个平台</span></div>
        {ready.length ? <div className="dashboard-platforms">{ready.slice(0, 3).map(platform => <button key={platform.id} onClick={() => navigate(`/platforms?selected=${encodeURIComponent(platform.id)}`)} aria-label={`管理平台 ${platform.name}`} className="dashboard-platform"><span className="dashboard-platform-icon"><Network className="h-4 w-4" /></span><span className="dashboard-platform-name"><strong>{platform.name}</strong><span>{PROTOCOL_SHORT_LABELS[platform.upstreamProtocol]} · {platform.models.length} 个真实模型</span></span><ArrowUpRight className="h-3.5 w-3.5" /></button>)}</div> : <p className="dashboard-route-empty">尚无可用上游。平台和 Key 就绪后，客户端可选择任意公共接口。</p>}
        {ready.length > 3 && <Button variant="ghost" size="sm" className="mt-2 self-start" onClick={() => navigate('/platforms')}>其余 {ready.length - 3} 个平台</Button>}
      </section>
    </div>
  </div>
}
