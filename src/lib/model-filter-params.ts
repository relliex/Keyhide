import { useLayoutEffect, useRef, useState } from 'react'
import { useLocation, useNavigationType, useSearchParams } from 'react-router-dom'

// RouterProvider can defer a URL render in a transition. useSearchParams' setter
// (including its functional form) reads that render's snapshot, not a queued state.
// Keep controlled inputs on the latest intent and serialize its URL replacements;
// an earlier URL acknowledgement must not roll back later input or pagination.
export function useModelFilterParams() {
  const [urlParams, setUrlParams] = useSearchParams()
  const location = useLocation()
  const action = useNavigationType()
  const [params, setParams] = useState(urlParams)
  const state = useRef({ params: urlParams, key: location.key, search: urlParams.toString(), pending: null as string | null })

  const publish = () => {
    const current = state.current
    const search = current.params.toString()
    if (current.pending !== null || search === current.search) return
    current.pending = search
    setUrlParams(current.params, { replace: true })
  }

  useLayoutEffect(() => {
    const current = state.current
    const search = urlParams.toString()
    // Native hash entries can share the "default" key; the search is part of URL identity.
    if (current.key === location.key && current.search === search) return
    current.key = location.key
    const acknowledgement = action === 'REPLACE' && current.pending === search
    current.search = search
    current.pending = null
    // Back/forward (POP) is authoritative even when it matches the pending URL.
    // Neither external navigation nor our URL echoes reset model editor state.
    if (!acknowledgement) {
      current.params = urlParams
      setParams(urlParams)
    }
    publish()
  }, [location.key, urlParams, action, setUrlParams])

  const updateParams = (update: (next: URLSearchParams) => void) => {
    const next = new URLSearchParams(state.current.params)
    update(next)
    state.current.params = next
    setParams(next)
    publish()
  }
  // Expose an external URL in its first render, before the layout effect syncs
  // local state, so catalog/selection effects never see the previous filters.
  const urlChanged = state.current.key !== location.key || state.current.search !== urlParams.toString()
  const visibleParams = urlChanged && (action !== 'REPLACE' || state.current.pending !== urlParams.toString()) ? urlParams : params
  return [visibleParams, updateParams] as const
}
