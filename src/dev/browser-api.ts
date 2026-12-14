import { isThemePreference, resolveTheme } from '../../electron/shared/types'
import type { AppData, UpstreamKey, UpstreamPlatform, ThemeSnapshot } from '../../electron/shared/types'

export function installBrowserPreview(): void {
  const key = (label: string, status: UpstreamKey['status'] = 'active'): UpstreamKey => ({ id: crypto.randomUUID(), label, key: `preview-only-${label}`, status, requestCount: 24, lastUsedAt: Date.now(), lastError: null, errorStreak: 0, weight: 1, priority: 0, quotaLimit: 0, quotaUsed: 2400, createdAt: Date.now() })
  const platform = (): UpstreamPlatform => ({ id: crypto.randomUUID(), name: '', type: 'openai', upstreamProtocol: 'openai-chat', baseUrl: '', models: [], modelAliases: [], keys: [], strategy: 'round-robin', enabled: true, customHeaders: {}, createdAt: Date.now(), updatedAt: Date.now() })
  const now = Date.now()
  const examplePlatforms: UpstreamPlatform[] = [
    { ...platform(), id: 'preview-development', name: '开发环境', baseUrl: 'https://api.example.com', keys: [key('主账户'), key('备用账户')], models: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'o3', 'text-embedding-3-small'] },
    { ...platform(), id: 'preview-anthropic', name: 'Anthropic 工作空间', type: 'anthropic', upstreamProtocol: 'anthropic', baseUrl: 'https://api.anthropic.com', keys: [key('工作账户')], models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'] },
    { ...platform(), id: 'preview-local', name: '本地兼容服务', type: 'custom', baseUrl: 'http://127.0.0.1:11434', keys: [key('本地开发', 'disabled')], models: ['local-model'], enabled: false }
  ]
  const storageKey = 'keyhide-interface-preview-v1'
  const initial: AppData = { platforms: examplePlatforms, proxy: { host: '127.0.0.1', port: 7860, maskedApiKey: 'sk-keyhide-preview-not-a-real-credential', running: false, cors: false, timeout: 120000, logRequests: true, maxLogs: 1000 }, settings: { routeMode: 'auto', defaultPlatformId: 'preview-development', enableModelAliases: false, autoStartProxy: false, minimizeToTray: true, keyErrorPolicy: 'cooldown', theme: 'system' }, logs: Array.from({ length: 124 }, (_, index) => ({ id: `preview-log-${index}`, timestamp: now - index * 45000, method: 'POST', path: index % 3 === 0 ? '/v1/messages' : '/v1/chat/completions', format: index % 3 === 0 ? 'anthropic' : 'openai-chat', model: index % 3 === 0 ? 'claude-sonnet-5-5' : index % 2 ? 'gpt-4.1-mini' : 'gpt-4.1', resolvedModel: index % 3 === 0 ? 'claude-sonnet-5-5' : index % 2 ? 'gpt-4.1-mini' : 'gpt-4.1', upstreamProtocol: index % 3 === 0 ? 'anthropic' : 'openai-chat', platformId: index % 3 === 0 ? 'preview-anthropic' : 'preview-development', platformName: index % 3 === 0 ? 'Anthropic 工作空间' : '开发环境', keyLabel: index % 3 === 0 ? '工作账户' : '主账户', statusCode: index % 11 === 0 ? 429 : 200, duration: 640 + index * 17 % 1300, promptTokens: 128 + index * 8, completionTokens: index % 11 === 0 ? 0 : 320 + index * 3, stream: index % 2 === 0, error: index % 11 === 0 ? 'HTTP 429：请求频率超过上游限制' : null, clientIp: '127.0.0.1' })) }
  let data: AppData = structuredClone(initial)
  try {
    const stored = localStorage.getItem(storageKey)
    if (stored) {
      const parsed = JSON.parse(stored)
      const theme = parsed.settings?.theme === undefined ? 'system' : parsed.settings.theme
      if (!isThemePreference(theme)) throw new Error('预览外观偏好无效')
      data = { ...initial, ...parsed, settings: { ...initial.settings, ...parsed.settings, theme } }
    }
  } catch { data = structuredClone(initial) }
  const listeners = new Set<() => void>()
  const statusListeners = new Set<(running: boolean) => void>()
  const themeListeners = new Set<(snapshot: ThemeSnapshot) => void>()
  const systemTheme = matchMedia('(prefers-color-scheme: dark)')
  const themeSnapshot = (): ThemeSnapshot => ({ preference: data.settings.theme, resolved: resolveTheme(data.settings.theme, systemTheme.matches) })
  let lastTheme = themeSnapshot()
  document.documentElement.dataset.theme = lastTheme.resolved
  const publishTheme = () => {
    const snapshot = themeSnapshot()
    if (snapshot.preference === lastTheme.preference && snapshot.resolved === lastTheme.resolved) return
    lastTheme = snapshot
    document.documentElement.dataset.theme = snapshot.resolved
    themeListeners.forEach((listener) => listener({ ...snapshot }))
  }
  systemTheme.addEventListener('change', () => { if (data.settings.theme === 'system') publishTheme() })
  const persist = (next = data) => {
    localStorage.setItem(storageKey, JSON.stringify(next))
    data = next // Publish only after storage confirms the write.
    publishTheme()
    listeners.forEach((listener) => listener())
  }
  const clone = <T,>(value: T): T => structuredClone(value)
  window.api = {
    getTheme: async () => ({ ...themeSnapshot() }),
    onThemeChanged: (callback) => { themeListeners.add(callback); return () => { themeListeners.delete(callback) } },
    getData: async () => clone(data),
    savePlatform: async (value) => { const index = data.platforms.findIndex((item) => item.id === value.id); if (index >= 0) data.platforms[index] = clone(value); else data.platforms.push(clone(value)); persist(); return clone(value) },
    saveModelAliases: async (update) => {
      const platform = data.platforms.find((item) => item.id === update.platformId)
      if (!platform) throw new Error('平台不存在')
      const current = platform.modelAliases.find((entry) => entry.model === update.model)
      if (update.expectedAliases && JSON.stringify(current?.aliases || []) !== JSON.stringify(update.expectedAliases)) throw new Error('该模型的别名已被其他操作修改，请刷新后重试')
      if (update.expectedShowOriginal !== undefined && (current?.showOriginal ?? true) !== update.expectedShowOriginal) throw new Error('该模型的显示原名设置已被其他操作修改，请刷新后重试')
      if (update.expectedMaxContextTokens !== undefined && (current?.maxContextTokens ?? null) !== update.expectedMaxContextTokens) throw new Error('该模型的上下文设置已被其他操作修改，请刷新后重试')
      const aliases = [...new Set(update.aliases.map((alias) => alias.trim()).filter(Boolean))]
      const maxContextTokens = update.maxContextTokens === undefined ? current?.maxContextTokens : update.maxContextTokens ?? undefined
      if (maxContextTokens !== undefined && (!Number.isInteger(maxContextTokens) || maxContextTokens < 1 || maxContextTokens > 100000000)) throw new Error('最大上下文必须是 1–100000000 之间的整数')
      const next = aliases.length || !update.showOriginal || maxContextTokens !== undefined ? { model: update.model, aliases, showOriginal: update.showOriginal, maxContextTokens } : null
      platform.modelAliases = next ? current ? platform.modelAliases.map((entry) => entry.model === update.model ? next : entry) : [...platform.modelAliases, next] : platform.modelAliases.filter((entry) => entry.model !== update.model)
      persist()
      return clone(platform)
    },
    deletePlatform: async (id) => { data.platforms = data.platforms.filter((value) => value.id !== id); if (data.settings.defaultPlatformId === id) data.settings.defaultPlatformId = null; persist() },
    saveProxyConfig: async (value) => { data.proxy = { ...data.proxy, ...value }; persist(); return clone(data.proxy) },
    saveSettings: async (value) => {
      if (value.theme !== undefined && !isThemePreference(value.theme)) throw new Error('外观偏好无效')
      const settings = { ...data.settings, ...value, theme: value.theme ?? data.settings.theme }
      persist({ ...data, settings })
      return clone(settings)
    },
    clearLogs: async () => { data.logs = []; persist() },
    resetStats: async () => { data.logs = []; for (const p of data.platforms) p.keys = p.keys.map((k) => ({ ...k, requestCount: 0, quotaUsed: 0, errorStreak: 0, lastError: null, lastUsedAt: null, status: k.status === 'disabled' ? 'disabled' : 'active' })); persist() },
    clearAllData: async () => { const next = clone(initial); next.platforms = []; next.logs = []; next.proxy.maskedApiKey = data.proxy.maskedApiKey; next.settings.defaultPlatformId = null; persist(next); return clone(data) },
    startProxy: async () => { data.proxy.running = true; statusListeners.forEach((callback) => callback(true)); persist(); return { success: true, message: '预览状态已切换，未启动真实服务' } },
    stopProxy: async () => { data.proxy.running = false; statusListeners.forEach((callback) => callback(false)); persist(); return { success: true, message: '预览状态已停止' } },
    fetchModels: async (id) => clone(data.platforms.find((value) => value.id === id)?.models || []),
    testConnection: async () => ({ success: true, message: '仅界面预览，未进行真实连接测试' }),
    exportConfig: async () => JSON.stringify({ platforms: data.platforms, proxy: data.proxy, settings: data.settings }, null, 2),
    importConfig: async (content) => {
      try {
        const imported = JSON.parse(content)
        const theme = imported.settings?.theme === undefined ? data.settings.theme : imported.settings.theme
        if (!isThemePreference(theme)) throw new Error('外观偏好无效')
        persist({ ...data, ...imported, proxy: { ...data.proxy, ...imported.proxy }, settings: { ...data.settings, ...imported.settings, theme }, logs: data.logs })
        return { success: true, message: '预览配置已导入', data: clone(data) }
      } catch (error) { return { success: false, message: error instanceof Error ? error.message : '预览导入失败' } }
    },
    previewRoute: async (input) => { const explicit = input.path.split('/')[1]; const selected = data.platforms.find((p) => p.id === explicit) || (data.settings.routeMode === 'by-path' ? data.platforms.find((p) => p.id === data.settings.defaultPlatformId) : data.platforms.find((p) => p.enabled && p.models.includes(input.model))); const usable = selected?.enabled && selected.keys.some((k) => k.status === 'active'); return { platformId: usable ? selected!.id : null, platformName: usable ? selected!.name : null, reason: '仅预览模拟数据。实际路由由桌面代理判断。', error: usable ? undefined : '没有匹配的可用模拟平台' } },
    onLogAdded: () => () => {},
    onProxyStatusChanged: (callback) => { statusListeners.add(callback); return () => { statusListeners.delete(callback) } },
    onToast: () => () => {},
    onDataChanged: (callback) => { listeners.add(callback); return () => { listeners.delete(callback) } }
  }
  window.extraApi = {
    createPlatform: async () => platform(),
    createKey: async (value, label) => ({ ...key(label), key: value, requestCount: 0, quotaUsed: 0 }),
    regenerateMaskedKey: async () => { data.proxy.maskedApiKey = `sk-keyhide-preview-${crypto.randomUUID()}`; persist(); return clone(data.proxy) },
    clipboardWrite: async (value) => navigator.clipboard.writeText(value),
    saveFileDialog: async (name, content) => { const objectUrl = URL.createObjectURL(new Blob([content], { type: 'application/json' })); const anchor = document.createElement('a'); anchor.href = objectUrl; anchor.download = name; anchor.click(); setTimeout(() => URL.revokeObjectURL(objectUrl), 1000); return { success: true, path: name } },
    openFileDialog: async () => ({ success: false })
  }
}
