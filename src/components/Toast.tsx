import { useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useAppStore } from '../stores/app'
import { useLocation } from 'react-router-dom'
import { CheckCircle2, XCircle, AlertTriangle, Info, X } from 'lucide-react'

const icons = { success: CheckCircle2, error: XCircle, warning: AlertTriangle, info: Info }
const colors = { success: 'text-success', error: 'text-danger', warning: 'text-warning', info: 'text-accent' }

export function ToastContainer() {
  const toasts = useAppStore((state) => state.toasts)
  const removeToast = useAppStore((state) => state.removeToast)
  const modelPage = useLocation().pathname === '/models'
  const [inlineTarget, setInlineTarget] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const syncTarget = () => {
      const modelTarget = document.getElementById('model-config-feedback')
      const dialogTarget = document.querySelector<HTMLElement>('[role="dialog"]:not([inert]) [data-toast-slot]')
      setInlineTarget(modelPage && modelTarget && !modelTarget.closest('[inert]')
        ? modelTarget : dialogTarget || (!modelPage ? document.getElementById('workspace-feedback') : null))
    }
    syncTarget()
    const observer = new MutationObserver(syncTarget)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['inert'] })
    return () => observer.disconnect()
  }, [modelPage])
  if (!toasts.length) return null
  const target = inlineTarget?.isConnected ? inlineTarget : null
  const stack = <div className={`toast-stack${target ? ' toast-stack--inline' : modelPage ? ' toast-stack--model' : ''}`} aria-label="操作反馈">
    {[...toasts].reverse().map((toast) => {
      const Icon = icons[toast.type]
      return <div key={toast.id} className="toast pointer-events-auto" role={toast.type === 'error' ? 'alert' : 'status'}><Icon className={`mt-0.5 h-5 w-5 flex-shrink-0 ${colors[toast.type]}`} /><p className="flex-1 break-words text-sm leading-relaxed">{toast.message}</p><button onClick={() => removeToast(toast.id)} aria-label="关闭通知" className="rounded p-1 text-text-muted hover:text-text-primary"><X className="h-4 w-4" /></button></div>
    })}
  </div>
  return target ? createPortal(stack, target) : stack
}
