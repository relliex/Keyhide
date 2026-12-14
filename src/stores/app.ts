import { create } from 'zustand'
import type { AppData, UpstreamPlatform, ProxyConfig, AppSettings, RequestLog, ToastMessage, ModelAliasUpdate } from '../../electron/shared/types'
import { errorMessage } from '../lib/utils'

type ToastEntry = ToastMessage & { id: string }

interface AppState {
  data: AppData | null
  loading: boolean
  refreshing: boolean
  error: string | null
  proxyRunning: boolean
  proxyBusy: boolean
  toasts: ToastEntry[]
  loadData: () => Promise<void>
  savePlatform: (platform: UpstreamPlatform, original?: UpstreamPlatform) => Promise<void>
  saveModelAliases: (update: ModelAliasUpdate) => Promise<void>
  deletePlatform: (id: string) => Promise<void>
  saveProxyConfig: (config: Partial<ProxyConfig>) => Promise<void>
  saveSettings: (settings: Partial<AppSettings>) => Promise<void>
  clearLogs: () => Promise<void>
  resetStats: () => Promise<void>
  clearAllData: () => Promise<void>
  importConfig: (content: string) => Promise<void>
  startProxy: () => Promise<{ success: boolean; message: string }>
  stopProxy: () => Promise<{ success: boolean; message: string }>
  addLog: (log: RequestLog) => void
  setProxyRunning: (running: boolean) => void
  showToast: (toast: ToastMessage) => void
  removeToast: (id: string) => void
}

let dataRequest = 0
let mutationQueue: Promise<unknown> = Promise.resolve()
const toastTimers = new Map<string, ReturnType<typeof setTimeout>>()

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = mutationQueue.then(operation)
  mutationQueue = result.catch(() => undefined)
  return result
}

export const useAppStore = create<AppState>((set, get) => {
  let eligibilityTimer: ReturnType<typeof setTimeout> | undefined
  const refresh = async () => {
    const request = ++dataRequest
    try {
      const data = await window.api.getData()
      if (request === dataRequest) {
        clearTimeout(eligibilityTimer)
        set({ data, proxyRunning: data.proxy.running, error: null })
        const retryTimes = data.platforms.flatMap((platform) => platform.keys.map((key) => key.retryAt)).filter((time): time is number => time !== undefined && time > Date.now())
        if (retryTimes.length) eligibilityTimer = setTimeout(() => void get().loadData(), Math.max(1, Math.min(...retryTimes) - Date.now() + 20))
      }
    } catch (error) {
      if (request === dataRequest) set({ error: errorMessage(error) })
    }
  }
  const publishData = (data: AppData) => {
    clearTimeout(eligibilityTimer)
    set({ data, proxyRunning: data.proxy.running, error: null })
  }
  const publishPlatform = (platform: UpstreamPlatform) => set((state) => {
    if (!state.data) return {}
    const currentKeys = new Map(state.data.platforms.find((item) => item.id === platform.id)?.keys.map((key) => [key.id, key]))
    const saved = { ...platform, keys: platform.keys.map((key) => {
      const current = currentKeys.get(key.id)
      // Save IPC omits runtime cooldowns; only carry a still-valid routing fingerprint.
      return current?.retryAt !== undefined && current.retryAt > Date.now()
        && key.status === 'error' && current.status === key.status && current.key === key.key
        && current.lastError === key.lastError && current.errorStreak === key.errorStreak
        ? { ...key, retryAt: current.retryAt } : key
    }) }
    return { data: { ...state.data, platforms: state.data.platforms.some((item) => item.id === platform.id)
      ? state.data.platforms.map((item) => item.id === platform.id ? saved : item)
      : [...state.data.platforms, saved] } }
  })
  const mutate = <T,>(operation: () => Promise<T>, publish?: (result: T) => void) => enqueue(async () => {
    const result = await operation() // A rejected write must still reject the save action.
    ++dataRequest // Invalidate reads started before the confirmed write.
    publish?.(result)
    await refresh() // Read failures are warnings, not rejected confirmed writes.
  })
  const controlProxy = async (start: boolean) => {
    if (get().proxyBusy) return { success: false, message: '服务正在切换状态，请稍候' }
    set({ proxyBusy: true })
    try {
      const result = await (start ? window.api.startProxy() : window.api.stopProxy())
      if (result.success) {
        ++dataRequest
        set((state) => ({ proxyRunning: start, data: state.data ? { ...state.data, proxy: { ...state.data.proxy, running: start } } : null }))
        await refresh()
      }
      get().showToast({ type: result.success ? 'success' : 'error', message: result.message })
      return result
    } catch (error) {
      const result = { success: false, message: errorMessage(error) }
      get().showToast({ type: 'error', message: result.message })
      return result
    } finally {
      set({ proxyBusy: false })
    }
  }

  return {
    data: null,
    loading: true,
    refreshing: false,
    error: null,
    proxyRunning: false,
    proxyBusy: false,
    toasts: [],
    loadData: async () => {
      const initial = !get().data
      set({ loading: initial, refreshing: !initial })
      try {
        await refresh()
      } finally {
        set({ loading: false, refreshing: false })
      }
    },
    savePlatform: (platform, original) => mutate(() => window.api.savePlatform(platform, original), publishPlatform),
    saveModelAliases: (update) => mutate(() => window.api.saveModelAliases(update), publishPlatform),
    deletePlatform: (id) => mutate(() => window.api.deletePlatform(id), () => set((state) => state.data ? {
      data: { ...state.data, platforms: state.data.platforms.filter(platform => platform.id !== id),
        settings: { ...state.data.settings, defaultPlatformId: state.data.settings.defaultPlatformId === id ? null : state.data.settings.defaultPlatformId } }
    } : {})),
    saveProxyConfig: (config) => mutate(() => window.api.saveProxyConfig(config), (proxy) => set((state) => state.data ? { data: { ...state.data, proxy }, proxyRunning: proxy.running } : {})),
    saveSettings: (settings) => mutate(() => window.api.saveSettings(settings), (saved) => set((state) => state.data ? { data: { ...state.data, settings: saved } } : {})),
    clearLogs: () => mutate(() => window.api.clearLogs()),
    resetStats: () => mutate(() => window.api.resetStats()),
    clearAllData: () => mutate(() => window.api.clearAllData(), publishData),
    importConfig: (content) => mutate(async () => {
      const result = await window.api.importConfig(content)
      if (!result.success) throw new Error(result.message)
      if (!result.data) throw new Error('配置已导入，但未收到已确认的配置快照')
      return result.data
    }, publishData),
    startProxy: () => controlProxy(true),
    stopProxy: () => controlProxy(false),
    addLog: (log) => set((state) => state.data ? {
      data: { ...state.data, logs: [log, ...state.data.logs.filter((entry) => entry.id !== log.id)].slice(0, state.data.proxy.maxLogs) }
    } : {}),
    setProxyRunning: (running) => set((state) => ({
      proxyRunning: running,
      data: state.data ? { ...state.data, proxy: { ...state.data.proxy, running } } : null
    })),
    showToast: (toast) => {
      const id = crypto.randomUUID()
      set((state) => ({ toasts: [...state.toasts.slice(-3), { ...toast, id }] }))
      toastTimers.set(id, setTimeout(() => get().removeToast(id), toast.type === 'error' ? 7000 : 4000))
    },
    removeToast: (id) => {
      clearTimeout(toastTimers.get(id))
      toastTimers.delete(id)
      set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }))
    }
  }
})
