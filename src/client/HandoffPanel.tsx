/**
 * Handoff settings in the shipped settings anatomy: the envelope strategy
 * (auto / summary / notes / minimal) as a cube row, then the tool-sharing
 * groups — always-injected handoff and remote tools first, then the
 * searchable DSH tool catalog (which includes the plugin-owned dsh_open_file).
 * @module dsh-federated-harness/client/HandoffPanel
 */

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './HandoffPanel.module.css'

const SETTINGS_ROUTE = '/federated-harness/api/remote-bridge/settings'

type HandoffMode = 'auto' | 'summary' | 'notes' | 'minimal'

interface BridgeSettings {
  readonly dshRemoteMode: 'native' | 'mcp'
  readonly handoff?: {
    readonly mode?: HandoffMode
  }
  readonly sharedTools?: Readonly<Record<string, boolean>>
}

const MODES: readonly HandoffMode[] = ['auto', 'summary', 'notes', 'minimal']
const CATALOG_ROUTE = '/federated-harness/api/shared-tools/catalog'

interface CatalogTool {
  readonly name: string
  readonly description: string
  readonly shared: boolean
}

/** One catalog group: a whole MCP server's tools, or the per-tool remainder. */
interface CatalogGroup {
  readonly id: string
  readonly kind: 'mcp' | 'core'
  readonly label?: string
  readonly tools: readonly CatalogTool[]
}

/** Fixed rows of tools the runtime injects on its own; never switchable. */
const AUTO_INJECTED: readonly { readonly label: string }[] = [
  { label: 'dsh_context_read' },
  { label: 'dsh_notes_read · dsh_notes_write · dsh_notes_append' },
  { label: 'dsh_open_file' },
  { label: 'dsh_goal_update' },
  { label: 'dsh_job_run' },
  { label: 'dsh_job_output · dsh_job_kill' },
]

/**
 * The handoff strategy row plus the tool-sharing groups, over the shared
 * settings document.
 * @param props - locale seat from the settings section.
 * @returns the rendered settings groups.
 */
export function HandoffPanel({ t }: PropsLocale<'federatedHarness'>) {
  const [mode, setMode] = useState<HandoffMode>('auto')
  const [groups, setGroups] = useState<readonly CatalogGroup[]>([])
  const [query, setQuery] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void fetch(SETTINGS_ROUTE, { signal: controller.signal })
      .then(async response => (response.ok ? await response.json() as { settings?: BridgeSettings } : undefined))
      .then(async settingsBody => {
        if (settingsBody?.settings !== undefined) {
          setMode(settingsBody.settings.handoff?.mode ?? 'auto')
        }
        setLoaded(true)
        return await fetch(CATALOG_ROUTE, { signal: controller.signal })
          .then(async catalogResponse => (catalogResponse.ok ? await catalogResponse.json() as { groups?: CatalogGroup[] } : undefined))
          .then(catalogBody => { if (catalogBody?.groups !== undefined) setGroups(catalogBody.groups) })
      })
      .catch(() => { setLoaded(true) })
    return () => { controller.abort() }
  }, [])

  const persist = useCallback((patch: {
    readonly handoff?: { readonly mode: HandoffMode }
    readonly sharedTools?: Readonly<Record<string, boolean>>
  }) => {
    setBusy(true)
    void fetch(SETTINGS_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    })
      .then(async response => (response.ok ? await response.json() as BridgeSettings : undefined))
      .then(async saved => {
        if (saved?.handoff?.mode !== undefined) setMode(saved.handoff.mode)
        // The settings document is the shared state truth; re-read the catalog
        // so a group flip elsewhere (or clamped writes) shows as it landed.
        return await fetch(CATALOG_ROUTE, { signal: new AbortController().signal })
          .then(async catalogResponse => (catalogResponse.ok ? await catalogResponse.json() as { groups?: CatalogGroup[] } : undefined))
          .then(catalogBody => { if (catalogBody?.groups !== undefined) setGroups(catalogBody.groups) })
      })
      .finally(() => { setBusy(false) })
  }, [])

  const chooseMode = useCallback((next: HandoffMode) => {
    setMode(next)
    persist({ handoff: { mode: next } })
  }, [persist])

  const toggleGroup = useCallback((group: CatalogGroup, value: boolean) => {
    persist({ sharedTools: Object.fromEntries(group.tools.map(tool => [tool.name, value])) })
  }, [persist])

  const toggleSharedTool = useCallback((tool: string, value: boolean) => {
    persist({ sharedTools: { [tool]: value } })
  }, [persist])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return groups
    return groups
      .map(group => ({
        ...group,
        tools: group.tools.filter(tool =>
          tool.name.toLowerCase().includes(needle) || tool.description.toLowerCase().includes(needle)
          || (group.kind === 'mcp' && group.label !== undefined && group.label.toLowerCase().includes(needle))),
      }))
      .filter(group => group.tools.length > 0)
  }, [groups, query])

  return (
    <section className={css.section}>
      <div className={css.group}>
        <div className={css.title}>{t('handoff.heading')}</div>
        <div className={css.modeRow} role="radiogroup" aria-label={t('handoff.heading')}>
          {MODES.map(candidate => (
            <button
              key={candidate}
              type="button"
              role="radio"
              aria-checked={mode === candidate}
              disabled={!loaded || busy}
              className={mode === candidate ? `${css.modeCube} ${css.selected}` : css.modeCube}
              onClick={() => { chooseMode(candidate) }}
            >
              {t(`handoff.mode.${candidate}`)}
            </button>
          ))}
        </div>
        <div className={css.desc}>{t('handoff.hint')}</div>
        <div className={css.desc}>{t(`handoff.detail.${mode}`)}</div>
      </div>
      <div className={css.group}>
        <div className={css.title}>{t('handoff.tools.title')}</div>
        <div className={css.desc}>{t('handoff.tools.hint')}</div>
        <div className={css.title}>{t('handoff.tools.autoInjected')}</div>
        <div className={css.toolList}>
          {AUTO_INJECTED.map(entry => (
            <div key={entry.label} className={css.row}>
              <div className={css.rowText}>
                <span className={css.rowLabel}>{entry.label}</span>
                <span className={css.rowNote}>{t('handoff.tools.autoInjectedNote')}</span>
              </div>
              <Switch checked disabled label={t('handoff.tools.autoInjectedNote')} onChange={() => {}} />
            </div>
          ))}
          <div className={css.row}>
            <div className={css.rowText}>
              <span className={css.rowLabel}>{t('handoff.tools.remoteRow')}</span>
              <span className={css.rowNote}>{t('handoff.tools.remoteNote')}</span>
            </div>
            <Switch checked disabled label={t('handoff.tools.remoteNote')} onChange={() => {}} />
          </div>
        </div>
        <div className={css.title}>{t('handoff.tools.catalogTitle')}</div>
        <div className={css.desc}>{t('handoff.tools.catalogHint')}</div>
        <input
          type="search"
          className={css.search}
          placeholder={t('handoff.tools.search')}
          value={query}
          onChange={event => { setQuery(event.target.value) }}
        />
        <div className={`${css.toolList} ${css.catalogList}`}>
          {groups.length === 0
            ? <span className={css.rowNote}>{t('handoff.tools.catalogEmpty')}</span>
            : filtered.length === 0
              ? <span className={css.rowNote}>{t('handoff.tools.searchEmpty')}</span>
              : filtered.map(group => group.kind === 'mcp' ? (
                <div key={group.id} className={css.row}>
                  <div className={css.rowText}>
                    <span className={css.rowLabel}>{group.label}</span>
                    <span className={css.rowNote}>
                      {`${String(group.tools.length)} ${t('handoff.tools.groupCount')} · ${t('handoff.tools.groupNote')}`}
                    </span>
                  </div>
                  <Switch
                    checked={group.tools.every(tool => tool.shared)}
                    disabled={!loaded || busy}
                    label={group.label ?? group.id}
                    onChange={value => { toggleGroup(group, value) }}
                  />
                </div>
              ) : (
                <Fragment key={group.id}>
                  <div className={css.title}>{t('handoff.tools.coreTitle')}</div>
                  {group.tools.map(tool => (
                    <div key={tool.name} className={css.row}>
                      <div className={css.rowText}>
                        <span className={css.rowLabel}>{tool.name}</span>
                        {tool.description === '' ? null : <span className={css.rowNote}>{tool.description}</span>}
                      </div>
                      <Switch
                        checked={tool.shared}
                        disabled={!loaded || busy}
                        label={tool.name}
                        onChange={value => { toggleSharedTool(tool.name, value) }}
                      />
                    </div>
                  ))}
                </Fragment>
              ))}
        </div>
      </div>
    </section>
  )
}
