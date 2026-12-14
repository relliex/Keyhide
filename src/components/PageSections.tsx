import { useId, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'

type Section = { value: string; label: string; icon?: ReactNode; count?: number }

export function usePageSection(values: readonly string[], fallback: string) {
  const [params, setParams] = useSearchParams()
  const requested = params.get('tab') || ''
  const current = values.includes(requested) ? requested : fallback
  const select = (value: string) => {
    if (!values.includes(value)) return
    setParams(previous => {
      const next = new URLSearchParams(previous)
      if (value === fallback) next.delete('tab')
      else next.set('tab', value)
      return next
    }, { replace: true })
  }
  return [current, select] as const
}

export function PageSections({ label, sections, value, onChange, children }: {
  label: string
  sections: Section[]
  value: string
  onChange: (value: string) => void
  children: Record<string, ReactNode>
}) {
  const id = useId()
  return <>
    <div className="page-tabs" role="tablist" aria-label={label}>{sections.map((section, index) => <button key={section.value} type="button" role="tab" id={`${id}-${section.value}-tab`} aria-controls={`${id}-${section.value}-panel`} aria-selected={value === section.value} tabIndex={value === section.value ? 0 : -1} className="page-tab" onClick={() => onChange(section.value)} onKeyDown={event => {
      const targetIndex = event.key === 'ArrowRight' ? (index + 1) % sections.length : event.key === 'ArrowLeft' ? (index - 1 + sections.length) % sections.length : event.key === 'Home' ? 0 : event.key === 'End' ? sections.length - 1 : -1
      if (targetIndex < 0) return
      event.preventDefault()
      const target = sections[targetIndex]
      onChange(target.value)
      document.getElementById(`${id}-${target.value}-tab`)?.focus()
    }}>{section.icon}{section.label}{!!section.count && <span className="page-tab-count" aria-label={`${section.count} 项未保存`}>{section.count}</span>}</button>)}</div>
    {sections.map(section => <section className="tab-panel" key={section.value} role="tabpanel" id={`${id}-${section.value}-panel`} aria-labelledby={`${id}-${section.value}-tab`} hidden={value !== section.value}>{children[section.value]}</section>)}
  </>
}
