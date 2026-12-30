/** Persistent bottom-left update pill registered in official `sidebar.footer.action`. */
import { useSyncExternalStore } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SuiteUpdateStore } from './update-checker-store.ts'
import css from './UpdateSidebarPill.module.css'

export interface UpdateSidebarPillProps extends PropsLocale<'federatedHarness'> {
  readonly wide?: boolean
  readonly store: SuiteUpdateStore
}

/**
 * Render a quiet update pill above Settings when automatic update checking is
 * enabled and at least one mature (>=24h) update is available.
 * Adapts to both expanded (`wide = true`) and collapsed rail (`wide = false`) widths.
 */
export function UpdateSidebarPill({ wide = true, store, t }: UpdateSidebarPillProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  if (!state.autoCheckEnabled || state.availableUpdates.length === 0) return null

  const count = state.availableUpdates.length
  const onlyTogether = count === 1 && state.availableUpdates[0]?.id === 'together'
  const label = onlyTogether
    ? t('updates.pill.together')
    : t('updates.pill.count', { count: String(count) })

  if (!wide) {
    return (
      <button
        type="button"
        className={css.railBtn}
        title={label}
        aria-label={label}
        data-together-update-pill="rail"
        onClick={() => { store.openCenter() }}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 19V5" />
          <path d="m5 12 7-7 7 7" />
        </svg>
        <span className={css.railBadge} aria-hidden="true">{count}</span>
      </button>
    )
  }

  return (
    <button
      type="button"
      className={css.pill}
      title={label}
      aria-label={label}
      data-together-update-pill="wide"
      onClick={() => { store.openCenter() }}
    >
      <span className={css.leading}>
        <span className={css.dot} aria-hidden="true" />
        <span className={css.label}>{label}</span>
      </span>
      <svg className={css.chevron} width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M6 3.5 10.5 8 6 12.5" />
      </svg>
    </button>
  )
}
