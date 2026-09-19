/**
 * Harness management panel: per-product enablement, starting model/effort,
 * and install facts. Shape follows cc-switch / CodexPlusPlus's client
 * managers (one card per product, inline model picker), rendered with the
 * host's theme tokens. Enablement and defaults are deployment settings —
 * they apply when the host reloads, which the copy states.
 * @module dsh-federated-harness/client/HarnessManagePanel
 */

import { useCallback, useEffect, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './AutoApprovePanel.module.css'

const REMOTE_BRIDGE_SETTINGS_ROUTE = '/federated-harness/api/remote-bridge/settings'
const AUTO_APPROVE_SETTINGS_ROUTE_GET = '/federated-harness/api/auto-approve/settings'

interface HarnessDefaults {
  readonly model?: string
  readonly effort?: string
}

interface BridgeSettings {
  readonly dshRemoteMode: 'native' | 'mcp'
  readonly disabled?: Readonly<Record<string, boolean>>
  readonly defaults?: Readonly<Record<string, HarnessDefaults>>
}

interface ProviderInfo {
  readonly id: string
  readonly label: string
  readonly installed: boolean
  readonly models: readonly { readonly id: string, readonly name: string }[]
}

const HARNESS_LABELS: Readonly<Record<string, string>> = {
  codex: 'Codex',
  claude: 'Claude Code',
  zcode: 'ZCode',
}

/**
 * One management card per external harness plus install/model facts.
 * @param props - locale seat from the settings section.
 * @returns the rendered management panel.
 */
export function HarnessManagePanel({ t }: PropsLocale<'federatedHarness'>) {
  const [settings, setSettings] = useState<BridgeSettings>({ dshRemoteMode: 'native' })
  const [providers, setProviders] = useState<readonly ProviderInfo[]>([])
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      try {
        const [bridge, approve] = await Promise.all([
          fetch(REMOTE_BRIDGE_SETTINGS_ROUTE, { signal: controller.signal }).then(async r => r.ok ? await r.json() as { settings?: BridgeSettings } : undefined),
          fetch(AUTO_APPROVE_SETTINGS_ROUTE_GET, { signal: controller.signal }).then(async r => r.ok ? await r.json() as { providers?: unknown } : undefined),
        ])
        if (bridge?.settings !== undefined) setSettings(bridge.settings)
        const listed = Array.isArray(approve?.providers) ? approve.providers as ProviderInfo[] : []
        setProviders(listed)
      } catch { /* the panel renders with defaults */ }
      setLoaded(true)
    })()
    return () => { controller.abort() }
  }, [])

  const persist = useCallback((next: BridgeSettings) => {
    setBusy(true)
    void fetch(REMOTE_BRIDGE_SETTINGS_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(next),
    })
      .then(async response => (response.ok ? await response.json() as BridgeSettings : undefined))
      .then(saved => { if (saved !== undefined) setSettings(saved) })
      .finally(() => { setBusy(false) })
  }, [])

  const toggleHarness = (id: string, enabled: boolean) => {
    persist({
      ...settings,
      disabled: { ...(settings.disabled ?? {}), [id]: !enabled },
    })
  }

  const chooseModel = (id: string, model: string) => {
    const current = settings.defaults ?? {}
    const existing = current[id] ?? {}
    const next = { ...existing }
    if (model === '') delete next.model
    else next.model = model
    persist({ ...settings, defaults: { ...current, [id]: next } })
  }

  const harnesses = providers.length > 0
    ? providers
    : ['codex', 'claude', 'zcode'].map(id => ({ id, label: HARNESS_LABELS[id] ?? id, installed: true, models: [] }))

  return (
    <section className={css.panel}>
      <h3 className={css.cardTitle}>{t('manage.heading')}</h3>
      <p className={css.hint}>{t('manage.hint')}</p>
      {harnesses.map(harness => {
        const enabled = !(settings.disabled?.[harness.id] ?? false)
        const model = settings.defaults?.[harness.id]?.model ?? ''
        return (
          <div key={harness.id} className={css.card}>
            <div className={css.row}>
              <span className={css.cardTitle}>{HARNESS_LABELS[harness.id] ?? harness.label}</span>
              <Switch checked={enabled} disabled={!loaded || busy} label={t('manage.heading')} onChange={value => { toggleHarness(harness.id, value) }} />
            </div>
            <div className={css.row}>
              <label className={css.fieldLabel} htmlFor={`federated-default-model-${harassmentKey(harness.id)}`}>
                {t('manage.defaultModel')}
              </label>
              <select
                id={`federated-default-model-${harassmentKey(harness.id)}`}
                className={css.fieldSelect}
                value={model}
                disabled={!loaded || busy}
                onChange={event => { chooseModel(harness.id, event.target.value) }}
              >
                <option value="">{t('manage.modelNative')}</option>
                {uniqueModels(harness).map(candidate => (
                  <option key={candidate} value={candidate}>{candidate}</option>
                ))}
                {model !== '' && !uniqueModels(harness).includes(model)
                  ? <option value={model}>{model}</option>
                  : null}
              </select>
            </div>
            {!enabled ? <p className={css.hint}>{t('manage.disabledNote')}</p> : null}
          </div>
        )
      })}
      <p className={css.hint}>{t('manage.reloadNote')}</p>
    </section>
  )
}

/** DOM id safe spelling of a harness id. */
function harassmentKey(id: string): string {
  return id.replace(/[^a-z0-9-]/giu, '-')
}

/** Model ids without the effort suffix duplicates, stable order. */
function uniqueModels(harness: ProviderInfo): string[] {
  return [...new Set(harness.models.map(candidate => candidate.id))].sort()
}
