import { useCallback, useEffect } from 'react'
import { useBeforeUnload, useBlocker } from 'react-router-dom'
import { ConfirmDialog } from './ui'

export function UnsavedChangesGuard({ dirty, busy = false }: { dirty: boolean; busy?: boolean }) {
  useBeforeUnload(useCallback((event: BeforeUnloadEvent) => {
    if (dirty || busy) { event.preventDefault(); event.returnValue = '' }
  }, [dirty, busy]))
  const blocker = useBlocker(({ currentLocation, nextLocation }) => (dirty || busy) && currentLocation.pathname !== nextLocation.pathname)
  useEffect(() => {
    if (blocker.state === 'blocked' && !dirty && !busy) blocker.proceed()
  }, [blocker, dirty, busy])
  return <ConfirmDialog open={blocker.state === 'blocked'} busy={busy} onClose={() => { if (blocker.state === 'blocked') blocker.reset() }} title="离开前放弃修改？" description={busy ? '正在保存，请等待保存完成后再离开。' : '当前页面有尚未保存的设置。离开后这些修改会丢失，已保存的配置不受影响。'} confirmLabel="放弃并离开" onConfirm={() => { if (blocker.state === 'blocked') blocker.proceed() }} />
}
