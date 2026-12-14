import { parseThemeSnapshot } from '../../electron/shared/types'

/** Keep appearance outside React's page lifecycle, so drafts and portals stay mounted. */
export function startThemeSync(): () => void {
  let generation = 0
  let disposed = false
  const apply = (value: unknown) => {
    const snapshot = parseThemeSnapshot(value)
    if (!disposed && snapshot) document.documentElement.dataset.theme = snapshot.resolved
  }
  const unsubscribe = window.api.onThemeChanged((snapshot) => {
    ++generation
    apply(snapshot)
  })
  const requested = generation
  void window.api.getTheme().then((snapshot) => {
    if (requested === generation) apply(snapshot)
  }).catch(() => { /* Keep the preload's confirmed first-paint snapshot on read failure. */ })
  return () => { disposed = true; unsubscribe() }
}
