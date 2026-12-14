/// <reference lib="dom" />
import { contextBridge, ipcRenderer } from 'electron'
import { parseThemeSnapshot, resolveTheme } from '../shared/types'
import type { IpcApi, RequestLog, ToastMessage, ThemeSnapshot } from '../shared/types'

// Fetch at preload execution, not from BrowserWindow launch arguments or localStorage:
// both would be stale after a confirmed save followed by reload.
let theme: ThemeSnapshot = parseThemeSnapshot(ipcRenderer.sendSync('get-theme-snapshot')) || {
  preference: 'system', resolved: resolveTheme('system', matchMedia('(prefers-color-scheme: dark)').matches)
}
const themeListeners = new Set<(snapshot: ThemeSnapshot) => void>()
function applyTheme(): boolean {
  if (!document.documentElement) return false
  document.documentElement.dataset.theme = theme.resolved
  return true
}
// Preloads can run before the parser has created <html>. A mutation observer applies
// the snapshot as soon as it exists, before stylesheet parsing / the first paint.
if (!applyTheme()) {
  const observer = new MutationObserver(() => { if (applyTheme()) observer.disconnect() })
  observer.observe(document, { childList: true, subtree: true })
}
ipcRenderer.on('theme-changed', (_event, value: unknown) => {
  const snapshot = parseThemeSnapshot(value)
  if (!snapshot) return
  theme = snapshot
  applyTheme()
  for (const callback of themeListeners) callback({ ...theme })
})

const api: IpcApi = {
  getTheme: async () => ({ ...theme }),
  onThemeChanged: (callback) => {
    themeListeners.add(callback)
    return () => { themeListeners.delete(callback) }
  },
  getData: () => ipcRenderer.invoke('get-data'),
  savePlatform: (platform, original) => ipcRenderer.invoke('save-platform', platform, original),
  deletePlatform: (id) => ipcRenderer.invoke('delete-platform', id),
  saveModelAliases: (update) => ipcRenderer.invoke('save-model-aliases', update),
  saveProxyConfig: (config) => ipcRenderer.invoke('save-proxy-config', config),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  clearLogs: () => ipcRenderer.invoke('clear-logs'),
  resetStats: () => ipcRenderer.invoke('reset-stats'),
  clearAllData: () => ipcRenderer.invoke('clear-all-data'),
  startProxy: () => ipcRenderer.invoke('start-proxy'),
  stopProxy: () => ipcRenderer.invoke('stop-proxy'),
  fetchModels: (platformId) => ipcRenderer.invoke('fetch-models', platformId),
  testConnection: (platformId) => ipcRenderer.invoke('test-connection', platformId),
  exportConfig: () => ipcRenderer.invoke('export-config'),
  importConfig: (data) => ipcRenderer.invoke('import-config', data),
  previewRoute: (input) => ipcRenderer.invoke('preview-route', input),
  onDataChanged: (callback) => {
    const handler = () => callback()
    ipcRenderer.on('data-changed', handler)
    return () => ipcRenderer.removeListener('data-changed', handler)
  },
  onLogAdded: (callback: (log: RequestLog) => void) => {
    const handler = (_: unknown, log: RequestLog) => callback(log)
    ipcRenderer.on('log-added', handler)
    return () => ipcRenderer.removeListener('log-added', handler)
  },
  onProxyStatusChanged: (callback: (running: boolean) => void) => {
    const handler = (_: unknown, running: boolean) => callback(running)
    ipcRenderer.on('proxy-status-changed', handler)
    return () => ipcRenderer.removeListener('proxy-status-changed', handler)
  },
  onToast: (callback: (toast: ToastMessage) => void) => {
    const handler = (_: unknown, toast: ToastMessage) => callback(toast)
    ipcRenderer.on('toast', handler)
    return () => ipcRenderer.removeListener('toast', handler)
  }
}

// 额外的辅助 API
const extraApi = {
  createPlatform: () => ipcRenderer.invoke('create-platform'),
  createKey: (keyValue: string, label: string) => ipcRenderer.invoke('create-key', keyValue, label),
  regenerateMaskedKey: () => ipcRenderer.invoke('regenerate-masked-key'),
  clipboardWrite: (text: string) => ipcRenderer.invoke('clipboard-write', text),
  saveFileDialog: (defaultName: string, content: string) =>
    ipcRenderer.invoke('save-file-dialog', defaultName, content),
  openFileDialog: () => ipcRenderer.invoke('open-file-dialog')
}

contextBridge.exposeInMainWorld('api', api)
contextBridge.exposeInMainWorld('extraApi', extraApi)
