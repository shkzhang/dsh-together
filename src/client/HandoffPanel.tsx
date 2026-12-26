/** Handoff strategy and tool sharing; every choice applies as it is picked. */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { SESSION_SEARCH_ROUTE, SHARED_TOOLS_CATALOG_ROUTE } from '../invocations.ts'
import type { SessionSearchStatus } from '../session-search-config.ts'
import { GLYPH_RELAY } from './glyphs.ts'
import { toolDisplay } from './toolDisplay.ts'
import { Mark } from './Mark.tsx'
import type { HarnessSettingsModel } from './settingsState.ts'
import css from './SettingsRows.module.css'

type HandoffMode = 'auto' | 'summary' | 'notes' | 'minimal'
const MODES: readonly HandoffMode[] = ['auto', 'summary', 'notes', 'minimal']

/**
 * One glyph per mode, so the four choices read as pictures instead of another
 * row of equal-width labels: a sparkle for the automatic pick, a document for
 * the written summary, stacked cards for the notes, an arrow for the pointer.
 */
const MODE_MARKS: Record<HandoffMode, string> = {
  auto: '<svg fill="none" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M12 4.2l1.85 5.95L19.8 12l-5.95 1.85L12 19.8l-1.85-5.95L4.2 12l5.95-1.85z" stroke="currentColor" stroke-linejoin="round" stroke-width="1.7"/></svg>',
  summary: '<svg fill="none" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><rect height="15" rx="2.6" stroke="currentColor" stroke-width="1.7" width="14" x="5" y="4.5"/><path d="M8.6 9.2h6.8M8.6 12.2h6.8M8.6 15.2h4.2" stroke="currentColor" stroke-linecap="round" stroke-width="1.7"/></svg>',
  notes: '<svg fill="none" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><rect height="12.4" rx="2.4" stroke="currentColor" stroke-width="1.7" width="12.4" x="4.2" y="7.4"/><path d="M8 4.4h9.6A2.4 2.4 0 0 1 20 6.8v9.6" stroke="currentColor" stroke-linecap="round" stroke-width="1.7"/></svg>',
  minimal: '<svg fill="none" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M5.5 12h10M12.2 7.6 16.6 12l-4.4 4.4" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7"/></svg>',
}

interface CatalogTool {
  readonly name: string
  readonly description: string
  readonly shared: boolean
}

interface CatalogGroup {
  readonly id: string
  readonly kind: 'mcp' | 'core'
  readonly label?: string
  readonly tools: readonly CatalogTool[]
}

export const AUTO_INJECTED = [
  'dsh_context_read', 'dsh_session_query', 'dsh_notes_read', 'dsh_notes_write', 'dsh_notes_append',
  'dsh_open_file', 'dsh_goal_update', 'dsh_skill_read', 'dsh_job_run', 'dsh_job_output', 'dsh_job_kill',
  'dt_present',
] as const

interface Props extends PropsLocale<'federatedHarness'> {
  readonly model: HarnessSettingsModel
}

/**
 * Context handoff strategy cards and optional SQLite session full-text search
 * toggle, rendered inside the General settings tab.
 */
export function HandoffSettingsSection({ t, model, active = true }: Props & { active?: boolean }) {
  const [sessionSearch, setSessionSearch] = useState<SessionSearchStatus | null>(null)
  const [sessionSearchSaving, setSessionSearchSaving] = useState(false)
  const [sessionSearchError, setSessionSearchError] = useState<string | null>(null)
  const lifecycle = useRef<AbortController | undefined>(undefined)
  const disabled = model.loading || model.error === 'load'
  const mode = model.settings.handoff?.mode ?? 'auto'

  const loadSessionSearch = useCallback(async () => {
    const signal = lifecycle.current?.signal
    if (signal === undefined || signal.aborted) return
    try {
      const response = await fetch(SESSION_SEARCH_ROUTE, { signal })
      if (!response.ok) return
      const body = await response.json() as SessionSearchStatus
      if (!signal.aborted) {
        setSessionSearch(body)
        setSessionSearchError(null)
      }
    } catch {
      // Leave the toggle hidden if the host route is unavailable on an older backend.
    }
  }, [])

  const toggleSessionSearch = useCallback(async (enabled: boolean) => {
    setSessionSearchSaving(true)
    setSessionSearchError(null)
    try {
      const response = await fetch(SESSION_SEARCH_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled }),
      })
      const body = await response.json().catch(() => ({})) as SessionSearchStatus & { error?: string }
      if (!response.ok) {
        throw new Error(typeof body.error === 'string' && body.error !== '' ? body.error : `status ${String(response.status)}`)
      }
      setSessionSearch(body)
    } catch (failure: unknown) {
      setSessionSearchError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSessionSearchSaving(false)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    lifecycle.current = controller
    void loadSessionSearch()
    return () => { controller.abort() }
  }, [active, loadSessionSearch])

  return (
    <>
      <div className={css.sectionGroup}>
        <div className={css.sectionHeader}>
          <div>
            <h3 className={css.sectionTitle}>{t('handoff.heading')}</h3>
            <p className={css.sectionSub}>{t('handoff.headingDesc')}</p>
          </div>
        </div>
        <div className={css.sectionCardBody}>
          <div className={css.modeCards} role="radiogroup" aria-label={t('handoff.heading')}>
            {MODES.map(candidate => (
              <button key={candidate} type="button" role="radio" aria-checked={mode === candidate}
                className={css.modeCard} disabled={disabled}
                onClick={() => { model.save({ handoff: { mode: candidate } }) }}>
                <Mark svg={MODE_MARKS[candidate]} className={css.modeMark} />
                <span className={css.modeCardCopy}>
                  <span className={css.modeCardTitle}>{t(`handoff.mode.${candidate}`)}</span>
                  <span className={css.modeCardDesc}>{t(`handoff.detail.${candidate}`)}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {sessionSearch !== null ? (
        <section className={css.sectionGroup} aria-label={t('handoff.sessionSearch.title')}>
          <div className={css.sectionCard}>
            <div className={css.row}>
              <div className={css.rowText}>
                <span className={css.rowTitle}>{t('handoff.sessionSearch.title')}</span>
                <span className={css.rowDesc}>{t('handoff.sessionSearch.desc')}</span>
                {sessionSearch.restartRequired ? (
                  <span className={css.rowDesc}>{t('handoff.sessionSearch.restartRequired')}</span>
                ) : null}
                {!sessionSearch.configurable && sessionSearch.reason !== undefined ? (
                  <span className={css.rowDesc}>{t(`handoff.sessionSearch.reason.${sessionSearch.reason}`)}</span>
                ) : null}
                {sessionSearchError !== null ? (
                  <span className={`${css.status} ${css.statusError}`} role="alert">
                    {t('handoff.sessionSearch.error')} ({sessionSearchError})
                  </span>
                ) : null}
              </div>
              <Switch
                checked={sessionSearch.enabled}
                disabled={disabled || sessionSearchSaving || !sessionSearch.configurable}
                label={t('handoff.sessionSearch.title')}
                onChange={value => { void toggleSessionSearch(value) }}
              />
            </div>
          </div>
        </section>
      ) : null}
    </>
  )
}

/**
 * Render the handoff strategy and optional tool catalog with explicit failure states.
 * @param props Locale and confirmed settings.
 * @returns Strategy controls, automatic tools, and searchable sharing controls.
 */
export function HandoffPanel({ t, model, active = true }: Props & { active?: boolean }) {
  const [groups, setGroups] = useState<readonly CatalogGroup[]>([])
  const [automaticallyShared, setAutomaticallyShared] = useState<readonly string[]>([])
  const [sessionSearch, setSessionSearch] = useState<SessionSearchStatus | null>(null)
  const [sessionSearchSaving, setSessionSearchSaving] = useState(false)
  const [sessionSearchError, setSessionSearchError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [showAlways, setShowAlways] = useState(false)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const lifecycle = useRef<AbortController | undefined>(undefined)
  const disabled = model.loading || model.error === 'load'
  const mode = model.settings.handoff?.mode ?? 'auto'

  const loadSessionSearch = useCallback(async () => {
    const signal = lifecycle.current?.signal
    if (signal === undefined || signal.aborted) return
    try {
      const response = await fetch(SESSION_SEARCH_ROUTE, { signal })
      if (!response.ok) return
      const body = await response.json() as SessionSearchStatus
      if (!signal.aborted) {
        setSessionSearch(body)
        setSessionSearchError(null)
      }
    } catch {
      // Leave the toggle hidden if the host route is unavailable on an older backend.
    }
  }, [])

  const toggleSessionSearch = useCallback(async (enabled: boolean) => {
    setSessionSearchSaving(true)
    setSessionSearchError(null)
    try {
      const response = await fetch(SESSION_SEARCH_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled }),
      })
      const body = await response.json().catch(() => ({})) as SessionSearchStatus & { error?: string }
      if (!response.ok) {
        throw new Error(typeof body.error === 'string' && body.error !== '' ? body.error : `status ${String(response.status)}`)
      }
      setSessionSearch(body)
    } catch (failure: unknown) {
      setSessionSearchError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSessionSearchSaving(false)
    }
  }, [])

  const loadCatalog = useCallback(async () => {
    const signal = lifecycle.current?.signal
    if (signal === undefined || signal.aborted) return
    setLoading(true)
    try {
      const response = await fetch(SHARED_TOOLS_CATALOG_ROUTE, { signal })
      if (!response.ok) throw new Error(`tool catalog failed: ${String(response.status)}`)
      const body = await response.json() as { groups: CatalogGroup[]; automaticallyShared?: string[] }
      if (!signal.aborted) { setGroups(body.groups); setAutomaticallyShared(body.automaticallyShared ?? []); setFailed(false) }
    } catch (failure: unknown) {
      // Retain the last catalog when a refresh fails; unmounted panels stay silent.
      if (!signal.aborted) setFailed(true)
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    lifecycle.current = controller
    void loadCatalog()
    void loadSessionSearch()
    return () => { controller.abort() }
  }, [active, loadCatalog, loadSessionSearch, model.settings.team])

  const toggleTools = (tools: readonly CatalogTool[], enabled: boolean): void => {
    model.save({ sharedTools: Object.fromEntries(tools.map(tool => [tool.name, enabled])) })
    setGroups(current => current.map(group => ({
      ...group,
      tools: group.tools.map(tool => tools.some(changed => changed.name === tool.name) ? { ...tool, shared: enabled } : tool),
    })))
    window.setTimeout(() => { void loadCatalog() }, 600)
  }

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return groups
    return groups.map(group => ({
      ...group,
      tools: group.label?.toLowerCase().includes(needle) ? group.tools : group.tools.filter(tool =>
        tool.name.toLowerCase().includes(needle) || tool.description.toLowerCase().includes(needle)),
    })).filter(group => group.tools.length > 0)
  }, [groups, query])

  /** Every tool the current filter shows; an MCP row switches its whole group. */
  const visibleTools = useMemo(() => filtered.flatMap(group => {
    const whole = groups.find(candidate => candidate.id === group.id) ?? group
    return group.kind === 'mcp' ? whole.tools : group.tools
  }), [filtered, groups])

  return (
    <section className={css.sectionStack} aria-label={t('handoff.heading')}>
      <div className={css.sectionGroup}>
        <div className={css.sectionHeader}>
          <div>
            <h3 className={css.sectionTitle}>{t('handoff.heading')}</h3>
            <p className={css.sectionSub}>{t('handoff.headingDesc')}</p>
          </div>
        </div>
        <div className={css.sectionCardBody}>
          <div className={css.modeCards} role="radiogroup" aria-label={t('handoff.heading')}>
            {MODES.map(candidate => (
              <button key={candidate} type="button" role="radio" aria-checked={mode === candidate}
                className={css.modeCard} disabled={disabled}
                onClick={() => { model.save({ handoff: { mode: candidate } }) }}>
                <Mark svg={MODE_MARKS[candidate]} className={css.modeMark} />
                <span className={css.modeCardCopy}>
                  <span className={css.modeCardTitle}>{t(`handoff.mode.${candidate}`)}</span>
                  <span className={css.modeCardDesc}>{t(`handoff.detail.${candidate}`)}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {sessionSearch !== null ? (
        <section className={css.sectionGroup} aria-label={t('handoff.sessionSearch.title')}>
          <div className={css.sectionCard}>
            <div className={css.row}>
              <div className={css.rowText}>
                <span className={css.rowTitle}>{t('handoff.sessionSearch.title')}</span>
                <span className={css.rowDesc}>{t('handoff.sessionSearch.desc')}</span>
                {sessionSearch.restartRequired ? (
                  <span className={css.rowDesc}>{t('handoff.sessionSearch.restartRequired')}</span>
                ) : null}
                {!sessionSearch.configurable && sessionSearch.reason !== undefined ? (
                  <span className={css.rowDesc}>{t(`handoff.sessionSearch.reason.${sessionSearch.reason}`)}</span>
                ) : null}
                {sessionSearchError !== null ? (
                  <span className={`${css.status} ${css.statusError}`} role="alert">
                    {t('handoff.sessionSearch.error')} ({sessionSearchError})
                  </span>
                ) : null}
              </div>
              <Switch
                checked={sessionSearch.enabled}
                disabled={disabled || sessionSearchSaving || !sessionSearch.configurable}
                label={t('handoff.sessionSearch.title')}
                onChange={value => { void toggleSessionSearch(value) }}
              />
            </div>
          </div>
        </section>
      ) : null}

      <section className={css.sectionGroup} aria-label={t('handoff.tools.catalogTitle')}>
        <div className={css.sectionHeader}>
          <div>
            <h3 className={css.sectionTitle}>{t('handoff.tools.catalogTitle')}</h3>
            <p className={css.sectionSub}>{t('handoff.tools.catalogDesc')}</p>
          </div>
        </div>
        <div className={css.catalogCard}>
          <div className={css.searchRow}>
            <input type="search" className={`${css.plate} ${css.search}`} placeholder={t('handoff.tools.search')}
              aria-label={t('handoff.tools.search')} value={query} onChange={event => { setQuery(event.target.value) }} />
            {failed ? (
              <div className={css.actions} role="alert">
                <span className={`${css.status} ${css.statusError}`}>{t('handoff.tools.catalogError')}</span>
                <button type="button" className={css.textButton} disabled={loading}
                  onClick={() => { void loadCatalog() }}>{t('settings.retry')}</button>
              </div>
            ) : null}
            <div className={css.searchActions}>
              <button type="button" className={css.textButton}
                disabled={loading || disabled || visibleTools.length === 0}
                onClick={() => { toggleTools(visibleTools, true) }}>
                {`${t('handoff.tools.selectAll')} (${String(visibleTools.length)})`}
              </button>
              <button type="button" className={css.textButton}
                disabled={loading || disabled || visibleTools.length === 0}
                onClick={() => { toggleTools(visibleTools, false) }}>
                {t('handoff.tools.selectNone')}
              </button>
            </div>
          </div>
          <div className={css.catalog}>
            {loading && groups.length === 0 ? <p className={css.notice}>{t('settings.loading')}</p>
              : groups.length === 0 ? <p className={css.notice}>{t('handoff.tools.catalogEmpty')}</p>
                : filtered.length === 0 ? <p className={css.notice}>{t('handoff.tools.searchEmpty')}</p>
                  : filtered.map(group => {
                    const whole = groups.find(candidate => candidate.id === group.id) ?? group
                    return group.kind === 'mcp' ? (
                      <div key={group.id} className={css.row}>
                        <div className={css.rowText}>
                          <span className={css.rowTitle}>{group.label}</span>
                          <span className={css.rowDesc}>
                            {String(whole.tools.length)} {t('handoff.tools.groupCount')}
                          </span>
                        </div>
                        <Switch checked={whole.tools.every(tool => tool.shared)} disabled={disabled || loading}
                          label={group.label ?? group.id} onChange={value => { toggleTools(whole.tools, value) }} />
                      </div>
                    ) : (
                      <Fragment key={group.id}>
                        <div className={css.group}>{t('handoff.tools.coreTitle')}</div>
                        {group.tools.map(tool => (
                          <div key={tool.name} className={css.row}>
                            <div className={css.rowText}>
                              <span className={`${css.rowTitle} ${css.mono}`}>{tool.name}</span>
                              {tool.description === ''
                                ? null : <span className={css.rowDesc}>{tool.description}</span>}
                            </div>
                            <Switch checked={tool.shared} disabled={disabled || loading} label={tool.name}
                              onChange={value => { toggleTools([tool], value) }} />
                          </div>
                        ))}
                      </Fragment>
                    )
                  })}
          </div>
          <div className={css.row}>
            <div className={css.rowText}>
              <span className={css.rowTitle}>
                <Mark svg={GLYPH_RELAY} className={css.mark} />
                {t('handoff.tools.autoInjected')}
              </span>
            </div>
            <button type="button" className={css.textButton} aria-expanded={showAlways}
              onClick={() => { setShowAlways(value => !value) }}>
              {showAlways ? t('handoff.tools.hideAlways') : t('handoff.tools.showAlways')}
            </button>
          </div>
          {showAlways ? <div className={css.chips}>
            {[...AUTO_INJECTED, ...automaticallyShared].map(name => {
              const spec = toolDisplay(name)
              return <span key={name} className={css.chip} title={name}>{spec ? <><spec.Icon size={14} />{t(spec.title)}</> : name}</span>
            })}
          </div> : null}
        </div>
      </section>
    </section>
  )
}
