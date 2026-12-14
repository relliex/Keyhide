import { useEffect, useId, useState } from 'react'
import { Eye, EyeOff, KeyRound, RefreshCw, ExternalLink } from 'lucide-react'
import type { ApiProtocol, AppData } from '../../electron/shared/types'
import { PROTOCOL_ENDPOINT_PATH, PROTOCOL_SDK_BASE_PATH } from '../../electron/shared/protocols'
import { clientBaseUrl } from '../lib/utils'
import { Button, CopyButton } from './ui'

const formats: { value: ApiProtocol; label: string }[] = [
  { value: 'openai-chat', label: 'Chat Completions' },
  { value: 'openai-responses', label: 'Responses' },
  { value: 'anthropic', label: 'Messages' },
  { value: 'gemini', label: 'Gemini Native' }
]

export function ConnectionDetails({ data, format, onFormatChange, model, models, onModelChange, onChooseModel, onRegenerate, compact = false }: {
  data: AppData
  format: ApiProtocol
  onFormatChange: (format: ApiProtocol) => void
  model?: string
  models?: string[]
  onModelChange?: (model: string) => void
  onChooseModel: () => void
  onRegenerate?: () => void
  compact?: boolean
}) {
  const group = useId()
  const [showKey, setShowKey] = useState(false)
  useEffect(() => { setShowKey(false) }, [data.proxy.maskedApiKey])
  useEffect(() => {
    const conceal = () => setShowKey(false)
    const onVisibilityChange = () => { if (document.hidden) conceal() }
    window.addEventListener('blur', conceal)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('blur', conceal)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])
  const url = clientBaseUrl(data.proxy)
  const selected = formats.find(option => option.value === format)!
  const keyField = <div className="connection-key">
    <div className="connection-field-heading"><h3><KeyRound className="h-3.5 w-3.5" />本地接入 Key</h3><div className="flex items-center gap-1"><Button variant="ghost" size="sm" aria-label={showKey ? '隐藏接入 Key' : '显示接入 Key'} onClick={() => setShowKey(!showKey)}>{showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}{showKey ? '隐藏' : '显示'}</Button>{onRegenerate && <Button variant="ghost" size="sm" onClick={onRegenerate} aria-label="重新生成接入 Key"><RefreshCw className="h-4 w-4" /></Button>}</div></div>
    <div className="credential-row"><code>{showKey ? data.proxy.maskedApiKey : compact ? '••••••••••••••••' : '••••••••••••••••••••••••'}</code><CopyButton text={data.proxy.maskedApiKey} label="复制 Key" ariaLabel="复制本地接入 Key" /></div>
    {!compact && <p className="mt-2 text-xs leading-relaxed text-text-muted">四个入口共用此 Key。持有它的人可以使用你的代理额度，请勿公开分享。</p>}
  </div>
  const modelField = <div className="connection-model">
    <div className="connection-model-heading"><h3>{compact ? '请求模型' : model ? '可用模型示例' : '尚未配置可用模型'}</h3><Button variant="ghost" size="sm" onClick={onChooseModel}>{compact ? '配置模型' : '模型目录'}{compact && <ExternalLink className="h-3 w-3" />}</Button></div>
    {compact ? <div className="connection-model-value">{models?.length && onModelChange ? <select className="input" aria-label="接入模型" value={model || ''} onChange={event => onModelChange(event.target.value)}>{models.map(name => <option value={name} key={name}>{name}</option>)}</select> : <span className="text-xs text-text-muted">先配置上游模型</span>}{model && <CopyButton text={model} label="" ariaLabel="复制示例模型名称" />}</div> : <div className="flex min-w-0 items-center justify-between gap-3">{model && <code className="block min-w-0 break-all text-sm">{model}</code>}{model && <CopyButton text={model} label="" ariaLabel="复制示例模型名称" />}</div>}
  </div>
  return <section className={`card connection-details${compact ? ' connection-details--compact' : ''}`} aria-label="本地客户端接入信息">
    <div className="section-heading"><div><h2>接入你的应用</h2>{compact && <p className="connection-subtitle">选择接口，复制地址与 Key；模型可直接选择。</p>}</div><span className="connection-saved-label">使用已保存的配置</span></div>
    {!compact && <p className="mb-3 text-sm text-text-secondary">选择客户端格式，复制对应的基础地址。</p>}
    <fieldset className={compact ? 'connection-formats' : 'sdk-addresses'}>
      <legend className="sr-only">客户端接口格式</legend>
      {formats.map(option => compact ? <label key={option.value} className={`connection-format${format === option.value ? ' selected' : ''}`}><input type="radio" name={group} value={option.value} checked={format === option.value} onChange={() => onFormatChange(option.value)} /><span>{option.label}</span></label> : <div key={option.value} className={`sdk-address-row${format === option.value ? ' selected' : ''}`}>
        <label className="sdk-format-label"><input type="radio" name={group} value={option.value} checked={format === option.value} onChange={() => onFormatChange(option.value)} /><span>{option.label}</span></label>
        <code>{url}{PROTOCOL_SDK_BASE_PATH[option.value]}</code>
        <CopyButton text={`${url}${PROTOCOL_SDK_BASE_PATH[option.value]}`} label="" ariaLabel={`复制 ${option.label} SDK 地址`} />
      </div>)}
    </fieldset>
    {compact ? <div className="connection-fields">
      <div className="connection-address"><div className="connection-field-heading"><h3>SDK 基础地址</h3><span>{selected.label}</span></div><div className="connection-address-value"><code>{url}{PROTOCOL_SDK_BASE_PATH[format]}</code><CopyButton text={`${url}${PROTOCOL_SDK_BASE_PATH[format]}`} label="复制地址" ariaLabel={`复制 ${selected.label} SDK 地址`} /></div></div>
      {keyField}{modelField}
    </div> : <p className="sdk-endpoint-hint">{selected.label} 实际请求端点：<code>{PROTOCOL_ENDPOINT_PATH[format]}</code></p>}
    {format === 'openai-responses' && <div className={compact ? 'connection-responses-note' : 'mt-3 rounded-lg border border-warning/40 p-3 text-sm leading-relaxed'} role="note"><div><p>{compact ? <>CC Switch：选择 <strong>Responses API</strong>，完整 URL 模式填写下方端点。</> : <>Responses 必须调用 <code>/responses</code>，不是 <code>/chat/completions</code>。CC Switch 等客户端如默认追加 Chat 路径，请开启「完整 URL 模式」并填写下面的完整端点，同时选择 Responses API。</>}</p><div className="connection-full-endpoint"><code>{url}{PROTOCOL_ENDPOINT_PATH[format]}</code><CopyButton text={`${url}${PROTOCOL_ENDPOINT_PATH[format]}`} label="复制完整端点" ariaLabel="复制 Responses 完整端点" /></div></div></div>}
    {compact ? <div className="connection-footnote"><p className="sdk-endpoint-hint">实际请求端点：<code>{PROTOCOL_ENDPOINT_PATH[format]}</code></p><p>Key 仅供本地接入，请勿公开分享。</p></div> : <>{keyField}{modelField}</>}
  </section>
}
