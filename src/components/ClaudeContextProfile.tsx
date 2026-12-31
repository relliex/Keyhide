import { useState } from 'react'
import { useAppStore } from '../stores/app'
import { Button, Card, CopyButton, Input, Select } from './ui'
import { aliasValidationError, publicModelNames } from '../../electron/shared/models'
import { claudeContextProfile, claudePowerShellLaunch, claudeShellLaunch, contextRequestAlias } from '../../electron/shared/claude-context'
import { clientBaseUrl, errorMessage, usableKeys } from '../lib/utils'

export function ClaudeContextProfile() {
  const data = useAppStore((state) => state.data)
  const saveAliases = useAppStore((state) => state.saveModelAliases)
  const saveSettings = useAppStore((state) => state.saveSettings)
  const toast = useAppStore((state) => state.showToast)
  const [selected, setSelected] = useState('')
  const [mode, setMode] = useState('exact')
  const [output, setOutput] = useState('8192')
  const [busy, setBusy] = useState(false)
  const options = (data?.platforms || []).filter((platform) => platform.enabled && usableKeys(platform).length).flatMap((platform) => platform.models.filter((model) => platform.modelAliases.find((entry) => entry.model === model)?.maxContextTokens !== undefined).map((model) => ({ platform, model, value: JSON.stringify([platform.id, model]), label: `${platform.name} · ${model}` })))
  const current = options.find((option) => option.value === selected) || options[0]
  if (!data) return null
  const entry = current?.platform.modelAliases.find((item) => item.model === current.model)
  const alias = current ? contextRequestAlias(current.platform.id, current.model) : ''
  const exact = mode === 'exact'
  const requestModel = current ? exact ? alias : publicModelNames({ ...current.platform, models: [current.model] }, data.settings.enableModelAliases)[0] || current.model : ''
  const ready = !!current && (!exact || (data.settings.enableModelAliases && entry?.aliases.includes(alias)))
  const profile = current ? claudeContextProfile(current.platform, current.model, requestModel, clientBaseUrl(data.proxy), exact, Number(output)) : {}
  const config = ready && profile.config ? JSON.stringify(profile.config, null, 2) : ''
  const powershell = ready && profile.config ? claudePowerShellLaunch((profile.config as { env: Record<string, string> }).env, requestModel) : ''
  const shell = ready && profile.config ? claudeShellLaunch((profile.config as { env: Record<string, string> }).env, requestModel) : ''
  const prepare = async () => {
    if (!current || !entry || busy) return
    setBusy(true)
    try {
      const aliases = [...new Set([...entry.aliases, alias])]
      const problem = aliasValidationError(current.platform, current.model, aliases)
      if (problem) throw new Error(problem)
      if (aliases.length > 64) throw new Error('该模型已有 64 个别名，请删除一个不需要的别名再创建。')
      await saveAliases({ platformId: current.platform.id, model: current.model, aliases, showOriginal: entry.showOriginal, expectedAliases: entry.aliases, expectedShowOriginal: entry.showOriginal, expectedMaxContextTokens: entry.maxContextTokens ?? null })
      if (!data.settings.enableModelAliases) await saveSettings({ enableModelAliases: true })
      toast({ type: 'success', message: '已创建精确窗口请求别名，原有伪装名称保留。' })
    } catch (error) { toast({ type: 'error', message: errorMessage(error) }) }
    finally { setBusy(false) }
  }
  return <Card>
    <div className="section-heading"><h2>Claude Code 上下文接入</h2></div>
    <p className="mb-4 text-xs leading-relaxed text-text-muted">Claude Code 按模型名称推断窗口，不保证读取代理的容量元数据。先在模型目录填写真实容量，再选择下面的接入方式；不会修改你电脑上的 Claude 配置。</p>
    {!current ? <p className="text-xs text-text-secondary">还没有已配置最大上下文的可用模型，请先在「模型目录」设置。</p> : <>
      <div className="grid gap-4 sm:grid-cols-2"><Select label="上下文配置模型" value={current.value} onChange={setSelected} options={options.map(({ value, label }) => ({ value, label }))} /><Select label="Claude Code 窗口模式" value={mode} onChange={setMode} options={[{ value: 'exact', label: '精确窗口 · 自定义请求别名' }, { value: 'disguise', label: '保留伪装名 · 提前压缩' }]} /></div>
      <div className="mt-4"><Input label="Claude Code 最大输出预留（Token）" type="number" min={1} max={(entry?.maxContextTokens || 1) - 1} value={output} onChange={(event) => setOutput(event.target.value)} hint="按上游实际输出限制填写；不是上下文大小。" /></div>
      <p className="mt-4 text-xs leading-relaxed text-text-secondary">{exact ? `保留已有名称，另加不包含 Claude 模型名的请求别名 ${alias}；使用实际容量 ${entry?.maxContextTokens} tokens，并保留自动压缩。生成的地址固定到当前平台，避免相同别名跨平台容量不同。` : '保留当前请求名称，关闭 Claude Code 的 1M 推断并设置提前压缩窗口。Claude 名称仍按 200K 显示，不能宣称显示为任意真实容量；小于 100K 的模型请使用精确窗口模式。'}</p>
      {exact && !ready && <div className="mt-4"><Button variant="secondary" loading={busy} onClick={() => void prepare()}>创建精确窗口别名并启用</Button></div>}
      {profile.error && <p role="alert" className="mt-3 text-xs text-danger">{profile.error}</p>}
      {config && <>
        <div className="section-heading mt-5"><h3 className="text-sm font-medium">客户端设置片段</h3><CopyButton text={config} label="复制上下文配置" /></div><pre className="code-block" data-testid="claude-context-config">{config}</pre>
        <p className="mt-3 text-xs leading-relaxed text-text-muted">将 env 与设置项合并到你使用的 Claude Code 客户端配置，而不是覆盖整个文件。将 YOUR_KEYHIDE_KEY 替换为本地接入 Key，并重新启动；已有 modelOverrides、behavesAs 或模型白名单可能覆盖或过滤自定义名称。</p>
        <details className="mt-4"><summary className="cursor-pointer text-xs text-text-secondary">Windows PowerShell 单次启动方式</summary><div className="mt-3 flex justify-end"><CopyButton text={powershell} label="复制 PowerShell 启动配置" /></div><pre className="code-block mt-2" data-testid="claude-context-powershell">{powershell}</pre></details>
        <details className="mt-4"><summary className="cursor-pointer text-xs text-text-secondary">macOS / Linux 终端（bash / zsh）单次启动方式</summary><div className="mt-3 flex justify-end"><CopyButton text={shell} label="复制终端启动配置" /></div><pre className="code-block mt-2" data-testid="claude-context-shell">{shell}</pre></details>
        <p className="mt-3 text-xs leading-relaxed text-text-muted">最大上下文是当前会话的单个值，不会随 /model 切换自动改容量；不同容量使用不同启动配置。压缩阈值受输出预留影响，不等于填满窗口才压缩。不要使用 DISABLE_COMPACT，它会关闭全部压缩。启动脚本只支持独立 CLI；嵌入式客户端可能由宿主管理模型。</p>
      </>}
    </>}
  </Card>
}
