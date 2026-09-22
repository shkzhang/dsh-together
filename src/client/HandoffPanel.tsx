/**
 * Handoff settings in the shipped settings anatomy: the envelope strategy
 * (auto / summary / notes / minimal) as a cube row, then the DSH tool
 * sharing card with the mode-locked injected rows.
 * @module dsh-federated-harness/client/HandoffPanel
 */

import { useCallback, useEffect, useState } from 'react'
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
const INJECTED_TOOLS: readonly string[] = ['dsh_context_read', 'dsh_notes_read / dsh_notes_write']

/**
 * The handoff strategy row plus the tool-sharing rows, over the shared
 * settings document.
 * @param props - locale seat from the settings section.
 * @returns the rendered settings groups.
 */
export function HandoffPanel({ t }: PropsLocale<'federatedHarness'>) {
  const [mode, setMode] = useState<HandoffMode>('auto')
  const [openFile, setOpenFile] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void fetch(SETTINGS_ROUTE, { signal: controller.signal })
      .then(async response => (response.ok ? await response.json() as { settings?: BridgeSettings } : undefined))
      .then(body => {
        if (body?.settings !== undefined) {
          setMode(body.settings.handoff?.mode ?? 'auto')
          setOpenFile(body.settings.sharedTools?.dsh_open_file === true)
        }
        setLoaded(true)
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
      .then(saved => {
        if (saved?.handoff?.mode !== undefined) setMode(saved.handoff.mode)
        if (saved?.sharedTools !== undefined) setOpenFile(saved.sharedTools.dsh_open_file === true)
      })
      .finally(() => { setBusy(false) })
  }, [])

  const chooseMode = useCallback((next: HandoffMode) => {
    setMode(next)
    persist({ handoff: { mode: next } })
  }, [persist])

  const toggleOpenFile = useCallback((value: boolean) => {
    setOpenFile(value)
    persist({ sharedTools: { dsh_open_file: value } })
  }, [persist])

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
        <div className={css.toolList}>
          <div className={css.row}>
            <div className={css.rowText}>
              <span className={css.rowLabel}>{t('handoff.tools.openFile')}</span>
            </div>
            <Switch
              checked={openFile}
              disabled={!loaded || busy}
              label={t('handoff.tools.openFile')}
              onChange={toggleOpenFile}
            />
          </div>
          {INJECTED_TOOLS.map(tool => (
            <div key={tool} className={css.row}>
              <div className={css.rowText}>
                <span className={css.rowLabel}>{tool}</span>
                <span className={css.rowNote}>{t('handoff.tools.injected')}</span>
              </div>
              <Switch checked disabled label={t('handoff.tools.injected')} onChange={() => {}} />
            </div>
          ))}
        </div>
        <div className={css.desc}>{t('handoff.tools.lockedOn')}</div>
      </div>
    </section>
  )
}
