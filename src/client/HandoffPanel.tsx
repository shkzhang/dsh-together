/**
 * Handoff settings: the envelope strategy (auto / summary / notes / minimal)
 * and the shareable DSH tools offered to third-party harnesses. The injected
 * handoff tools of the MCP surface are listed too, but their switches are
 * locked on — they follow the selected mode and cannot be turned off here.
 * @module dsh-federated-harness/client/HandoffPanel
 */

import { useCallback, useEffect, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './AutoApprovePanel.module.css'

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
const INJECTED_TOOLS: readonly { readonly id: string }[] = [
  { id: 'dsh_context_read' },
  { id: 'dsh_notes_read / dsh_notes_write' },
]

function modeCarriesTools(mode: HandoffMode): boolean {
  return mode === 'auto' || mode === 'notes' || mode === 'minimal'
}

/**
 * One segmented mode row over the handoff settings, plus the tool-sharing
 * card.
 * @param props - locale seat from the settings section.
 * @returns the rendered settings rows.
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

  const carries = modeCarriesTools(mode)

  return (
    <section className={css.group}>
      <h3 className={css.heading}>{t('handoff.heading')}</h3>
      <p className={css.hint}>{t('handoff.hint')}</p>
      <div className={css.row} role="radiogroup" aria-label={t('handoff.heading')}>
        {MODES.map(candidate => (
          <button
            key={candidate}
            type="button"
            role="radio"
            aria-checked={mode === candidate}
            disabled={!loaded || busy}
            className={mode === candidate ? css.segmentActive : css.segment}
            onClick={() => { chooseMode(candidate) }}
          >
            {t(`handoff.mode.${candidate}`)}
          </button>
        ))}
      </div>
      <p className={css.hint}>{t(`handoff.detail.${mode}`)}</p>
      <div className={css.card}>
        <div className={css.cardHead}>
          <span className={css.cardTitle}>{t('handoff.tools.title')}</span>
        </div>
        <p className={css.hint}>{t('handoff.tools.hint')}</p>
        <div className={css.cardRow}>
          <label className={css.fieldLabel} htmlFor="federated-shared-open-file">
            {t('handoff.tools.openFile')}
          </label>
          <Switch
            checked={openFile}
            disabled={!loaded || busy}
            label={t('handoff.tools.openFile')}
            onChange={toggleOpenFile}
          />
        </div>
        {INJECTED_TOOLS.map(tool => (
          <div key={tool.id} className={css.cardRow}>
            <span className={css.fieldLabel}>{tool.id}</span>
            <Switch checked={carries} disabled label={t('handoff.tools.injected')} onChange={() => {}} />
          </div>
        ))}
        <p className={css.hint}>{carries ? t('handoff.tools.lockedOn') : t('handoff.tools.lockedOff')}</p>
      </div>
    </section>
  )
}
