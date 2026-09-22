/**
 * Harness management panel: per-product enablement, starting model/effort,
 * new-conversation selection memory, and install facts. One card per product
 * with the enable Switch on the card head follows the shipped plugin-manager
 * card pattern; enablement and defaults are deployment settings — they apply
 * when the host reloads, which the copy states.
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
  readonly rememberSelection?: boolean
  readonly lastSelection?: {
    readonly harness: string
    readonly mode: string
    readonly model?: string
    readonly effort?: string
  }
  readonly systemPromptAppend?: {
    readonly enabled?: boolean
    readonly text?: string
  }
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
 * One management card per external harness, plus the new-conversation memory
 * card and install/model facts.
 * @param props - locale seat from the settings section.
 * @returns the rendered management panel.
 */
export function HarnessManagePanel({ t }: PropsLocale<'federatedHarness'>) {
  const [settings, setSettings] = useState<BridgeSettings>({ dshRemoteMode: 'native' })
  const [providers, setProviders] = useState<readonly ProviderInfo[]>([])
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [promptDraft, setPromptDraft] = useState<string | null>(null)
  const [promptSaved, setPromptSaved] = useState(false)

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

  const toggleRemember = (value: boolean) => {
    persist({ ...settings, rememberSelection: value })
  }

  const toggleSystemPrompt = (value: boolean) => {
    persist({ ...settings, systemPromptAppend: { ...(settings.systemPromptAppend ?? {}), enabled: value } })
  }

  const saveSystemPrompt = () => {
    if (promptDraft === null) return
    persist({ ...settings, systemPromptAppend: { ...(settings.systemPromptAppend ?? {}), text: promptDraft } })
    setPromptSaved(true)
    window.setTimeout(() => { setPromptSaved(false) }, 1_500)
  }

  const harnesses = providers.length > 0
    ? providers
    : ['codex', 'claude', 'zcode'].map(id => ({ id, label: HARNESS_LABELS[id] ?? id, installed: true, models: [] }))

  const remember = settings.rememberSelection !== false
  const last = settings.lastSelection

  return (
    <section className={css.panel}>
      <h3 className={css.cardTitle}>{t('manage.heading')}</h3>
      <p className={css.hint}>{t('manage.hint')}</p>
      {harnesses.map(harness => {
        const enabled = !(settings.disabled?.[harness.id] ?? false)
        const model = settings.defaults?.[harness.id]?.model ?? ''
        return (
          <div key={harness.id} className={css.card} data-disabled={!enabled}>
            <div className={css.cardHead}>
              <span className={css.cardTitle}>{HARNESS_LABELS[harness.id] ?? harness.label}</span>
              <Switch checked={enabled} disabled={!loaded || busy} label={t('manage.heading')} onChange={value => { toggleHarness(harness.id, value) }} />
            </div>
            <div className={css.cardRow}>
              <label className={css.fieldLabel} htmlFor={`federated-default-model-${domKey(harness.id)}`}>
                {t('manage.defaultModel')}
              </label>
              <select
                id={`federated-default-model-${domKey(harness.id)}`}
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
      <div className={css.card}>
        <div className={css.cardHead}>
          <span className={css.cardTitle}>{t('manage.memory.title')}</span>
          <Switch checked={remember} disabled={!loaded || busy} label={t('manage.memory.title')} onChange={toggleRemember} />
        </div>
        <p className={css.hint}>{t('manage.memory.hint')}</p>
        {last === undefined
          ? null
          : (
            <div className={css.cardRow}>
              <span className={css.fieldLabel}>{t('manage.memory.last')}</span>
              <span className={css.lastSelection}>
                {harnessLabelOf(last.harness, t)} · {modeLabelOf(last.mode, t)}
                {last.model === undefined ? '' : ` · ${last.model}`}
                {last.effort === undefined ? '' : ` · ${last.effort}`}
              </span>
            </div>
          )}
      </div>
      <div className={css.card}>
        <div className={css.cardHead}>
          <span className={css.cardTitle}>{t('manage.systemPrompt.title')}</span>
          <Switch
            checked={settings.systemPromptAppend?.enabled === true}
            disabled={!loaded || busy}
            label={t('manage.systemPrompt.enabled')}
            onChange={toggleSystemPrompt}
          />
        </div>
        <p className={css.hint}>{t('manage.systemPrompt.hint')}</p>
        <textarea
          className={css.promptArea}
          rows={4}
          placeholder={t('manage.systemPrompt.placeholder')}
          value={promptDraft ?? settings.systemPromptAppend?.text ?? ''}
          disabled={!loaded || busy}
          onChange={event => { setPromptDraft(event.target.value) }}
        />
        <div className={css.cardRow}>
          <button
            type="button"
            className={css.promptSave}
            disabled={!loaded || busy || promptDraft === null}
            onClick={saveSystemPrompt}
          >
            {promptSaved ? t('manage.systemPrompt.saved') : t('manage.systemPrompt.save')}
          </button>
        </div>
      </div>
      <p className={css.hint}>{t('manage.reloadNote')}</p>
    </section>
  )
}

function harnessLabelOf(id: string, t: PropsLocale<'federatedHarness'>['t']): string {
  const key = `harness.${id}` as Parameters<typeof t>[0]
  const label = t(key)
  return label === key ? (HARNESS_LABELS[id] ?? id) : label
}

function modeLabelOf(mode: string, t: PropsLocale<'federatedHarness'>['t']): string {
  const key = `mode.${mode}` as Parameters<typeof t>[0]
  const label = t(key)
  return label === key ? mode : label
}

/** DOM id safe spelling of a harness id. */
function domKey(id: string): string {
  return id.replace(/[^a-z0-9-]/giu, '-')
}

/** Model ids without the effort suffix duplicates, stable order. */
function uniqueModels(harness: ProviderInfo): string[] {
  return [...new Set(harness.models.map(candidate => candidate.id))].sort()
}
