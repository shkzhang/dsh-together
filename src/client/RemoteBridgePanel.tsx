/**
 * Remote-workspace settings row: how DSH's own sessions operate remote SSH
 * workspaces — the native `remote_ssh_*` tool mapping (方案1) or the unified
 * MCP tool surface (方案2). Third-party harnesses are always MCP-injected,
 * which the row states as fixed copy.
 * @module dsh-federated-harness/client/RemoteBridgePanel
 */

import { useCallback, useEffect, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './AutoApprovePanel.module.css'

const REMOTE_BRIDGE_SETTINGS_ROUTE = '/federated-harness/api/remote-bridge/settings'

interface BridgeSettings {
  readonly dshRemoteMode: 'native' | 'mcp'
}

/**
 * One segmented row over the remote-bridge control route.
 * @param props - locale seat from the settings section.
 * @returns the rendered settings row.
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
    <section className={css.group}>
      <h3 className={css.heading}>{t('remoteBridge.heading')}</h3>
      <p className={css.hint}>{t('remoteBridge.hint')}</p>
      <div className={css.row} role="radiogroup" aria-label={t('remoteBridge.heading')}>
        {(['native', 'mcp'] as const).map(candidate => (
          <button
            key={candidate}
            type="button"
            role="radio"
            aria-checked={mode === candidate}
            disabled={!loaded || busy}
            className={mode === candidate ? css.segmentActive : css.segment}
            onClick={() => { choose(candidate) }}
          >
            {t(`remoteBridge.mode.${candidate}`)}
          </button>
        ))}
      </div>
      <p className={css.hint}>{t('remoteBridge.thirdParty')}</p>
    </section>
  )
}
