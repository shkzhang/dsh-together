/**
 * Remote-workspace settings row in the shipped settings anatomy: how DSH's
 * own sessions operate remote SSH workspaces — the native `remote_ssh_*`
 * tool mapping (方案1) or the unified MCP tool surface (方案2). Third-party
 * harnesses are always MCP-injected, which the row states as fixed copy.
 * @module dsh-federated-harness/client/RemoteBridgePanel
 */

import { useCallback, useEffect, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './HandoffPanel.module.css'

const REMOTE_BRIDGE_SETTINGS_ROUTE = '/federated-harness/api/remote-bridge/settings'

interface BridgeSettings {
  readonly dshRemoteMode: 'native' | 'mcp'
}

/**
 * One strategy row over the remote-bridge control route.
 * @param props - locale seat from the settings section.
 * @returns the rendered settings group.
 */
export function RemoteBridgePanel({ t }: PropsLocale<'federatedHarness'>) {
  const [mode, setMode] = useState<'native' | 'mcp'>('native')
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void fetch(REMOTE_BRIDGE_SETTINGS_ROUTE, { signal: controller.signal })
      .then(async response => (response.ok ? await response.json() as { settings?: BridgeSettings } : undefined))
      .then(body => {
        if (body?.settings !== undefined) setMode(body.settings.dshRemoteMode)
        setLoaded(true)
      })
      .catch(() => { setLoaded(true) })
    return () => { controller.abort() }
  }, [])

  const choose = useCallback((next: 'native' | 'mcp') => {
    setBusy(true)
    void fetch(REMOTE_BRIDGE_SETTINGS_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dshRemoteMode: next }),
    })
      .then(async response => (response.ok ? await response.json() as BridgeSettings : undefined))
      .then(saved => { if (saved !== undefined) setMode(saved.dshRemoteMode) })
      .finally(() => { setBusy(false) })
  }, [])

  return (
    <section className={css.section}>
      <div className={css.group}>
        <div className={css.title}>{t('remoteBridge.heading')}</div>
        <div className={css.modeRow} role="radiogroup" aria-label={t('remoteBridge.heading')}>
          {(['native', 'mcp'] as const).map(candidate => (
            <button
              key={candidate}
              type="button"
              role="radio"
              aria-checked={mode === candidate}
              disabled={!loaded || busy}
              className={mode === candidate ? `${css.modeCube} ${css.selected}` : css.modeCube}
              onClick={() => { choose(candidate) }}
            >
              {t(`remoteBridge.mode.${candidate}`)}
            </button>
          ))}
        </div>
        <div className={css.desc}>{t('remoteBridge.hint')}</div>
        <div className={css.desc}>{t('remoteBridge.thirdParty')}</div>
      </div>
    </section>
  )
}
