/**
 * Auto-approval settings panel: the reviewer model, its system prompt, the
 * allow and deny lists, and the review budget. The panel talks to the host's
 * control route, which owns validation and persistence.
 * @module dsh-federated-harness/client/AutoApprovePanel
 */

import { useCallback, useEffect, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { AUTO_APPROVE_SETTINGS_ROUTE } from '../invocations.ts'
import { draftIsDirty } from './decisions.ts'
import css from './AutoApprovePanel.module.css'

/** Settings document the reviewer stores, as the form edits it. */
interface AutoApproveSettings {
  readonly enabled: boolean
  readonly network: boolean
  readonly defaultSandbox?: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly provider: string
  readonly model: string
  readonly systemPrompt: string
  readonly allowList: readonly string[]
  readonly denyList: readonly string[]
  readonly timeoutMs: number
  readonly onError: 'allow' | 'deny' | 'ask'
  readonly maxTokens: number
}

/** Form state: the same document with its lists as line-separated text. */
interface Draft {
  enabled: boolean
  network: boolean
  defaultSandbox: string
  provider: string
  model: string
  systemPrompt: string
  allowList: string
  denyList: string
  timeoutMs: string
  onError: 'allow' | 'deny' | 'ask'
  maxTokens: string
}

function draftOf(settings: AutoApproveSettings): Draft {
  return {
    enabled: settings.enabled,
    network: settings.network,
    defaultSandbox: settings.defaultSandbox ?? '',
    provider: settings.provider,
    model: settings.model,
    systemPrompt: settings.systemPrompt,
    allowList: settings.allowList.join('\n'),
    denyList: settings.denyList.join('\n'),
    timeoutMs: String(settings.timeoutMs),
    maxTokens: String(settings.maxTokens),
    onError: settings.onError,
  }
}

function linesOf(value: string): readonly string[] {
  return value.split('\n').map(line => line.trim()).filter(line => line !== '')
}

/** One provider the host advertises for the reviewer, with its models. */
interface ProviderOption {
  readonly id: string
  readonly name: string
  readonly models: readonly { readonly id: string; readonly name: string }[]
}

/** One row of a select control. */
interface OptionRow {
  readonly id: string
  readonly label: string
}

/**
 * Rows for one select: the advertised values in host order, with the stored
 * value kept as its own row when the catalog does not carry it, so opening the
 * panel never drops a hand-configured provider or model.
 * @param values - advertised rows.
 * @param current - value the settings document holds.
 * @returns the option rows.
 */
function optionRows(
  values: readonly { readonly id: string; readonly name: string }[],
  current: string,
): readonly OptionRow[] {
  const rows = values.map(value => ({
    id: value.id,
    label: value.name === '' || value.name === value.id ? value.id : `${value.name} (${value.id})`,
  }))
  if (current !== '' && !rows.some(row => row.id === current)) {
    return [{ id: current, label: current }, ...rows]
  }
  return rows
}

/**
 * @param providers - advertised providers.
 * @param provider - provider the settings document names.
 * @returns the models that provider advertises.
 */
function modelsOf(providers: readonly ProviderOption[], provider: string): readonly {
  readonly id: string
  readonly name: string
}[] {
  return providers.find(candidate => candidate.id === provider)?.models ?? []
}

/** Props the settings section supplies to its panel. */
export type AutoApprovePanelProps = PropsLocale<'federatedHarness'>

/**
 * Render the auto-approval settings panel.
 * @param props - locale dictionary bound by the settings shell.
 * @returns the panel, or its loading state.
 */
export function AutoApprovePanel({ t }: AutoApprovePanelProps) {
  const [draft, setDraft] = useState<Draft | undefined>(undefined)
  const [savedDraft, setSavedDraft] = useState<Draft | undefined>(undefined)
  const [defaults, setDefaults] = useState<AutoApproveSettings | undefined>(undefined)
  const [providers, setProviders] = useState<readonly ProviderOption[]>([])
  const [error, setError] = useState<string | undefined>(undefined)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    setError(undefined)
    try {
      const response = await fetch(AUTO_APPROVE_SETTINGS_ROUTE, { headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error(String(response.status))
      const body = await response.json() as {
        settings: AutoApproveSettings
        defaults: AutoApproveSettings
        providers?: readonly ProviderOption[]
      }
      const loaded = draftOf(body.settings)
      setDraft(loaded)
      setSavedDraft(loaded)
      setSaved(false)
      setDefaults(body.defaults)
      setProviders(body.providers ?? [])
    } catch {
      setError(t('autoApprove.error'))
    }
  }, [t])

  useEffect(() => {
    void load()
  }, [load])

  const save = useCallback((): void => {
    if (draft === undefined) return
    void (async () => {
      setBusy(true)
      setSaved(false)
      setError(undefined)
      try {
        const response = await fetch(AUTO_APPROVE_SETTINGS_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            enabled: draft.enabled,
            network: draft.network,
            ...(draft.defaultSandbox === '' ? {} : { defaultSandbox: draft.defaultSandbox }),
            provider: draft.provider,
            model: draft.model,
            systemPrompt: draft.systemPrompt,
            allowList: linesOf(draft.allowList),
            denyList: linesOf(draft.denyList),
            timeoutMs: Number.parseInt(draft.timeoutMs, 10),
            maxTokens: Number.parseInt(draft.maxTokens, 10),
            onError: draft.onError,
          }),
        })
        if (!response.ok) throw new Error(String(response.status))
        const stored = draftOf(await response.json() as AutoApproveSettings)
        setDraft(stored)
        setSavedDraft(stored)
        setSaved(true)
      } catch {
        setError(t('autoApprove.error'))
      } finally {
        setBusy(false)
      }
    })()
  }, [draft, t])

  if (draft === undefined) {
    return <div className={css.panel}><p className={css.hint}>{error ?? t('autoApprove.loading')}</p></div>
  }
  const update = <Key extends keyof Draft>(key: Key, value: Draft[Key]): void => {
    setDraft(current => (current === undefined ? current : { ...current, [key]: value }))
    setSaved(false)
  }
  const dirty = draftIsDirty(draft, savedDraft)
  return (
    <div className={css.panel}>
      <section className={css.card}>
        <h3 className={css.cardTitle}>{t('perm.sandbox.title')}</h3>
        <p className={css.hint}>{t('perm.sandbox.hint')}</p>
        <div className={css.cardRow}>
          <label className={css.fieldLabel} htmlFor="federated-default-sandbox">
            {t('perm.sandbox.default')}
          </label>
          <select
            id="federated-default-sandbox"
            className={css.fieldSelect}
            value={draft.defaultSandbox}
            disabled={busy}
            onChange={event => { update('defaultSandbox', event.target.value) }}
          >
            <option value="">{t('perm.sandbox.option.follow')}</option>
            <option value="read-only">{t('perm.sandbox.option.readOnly')}</option>
            <option value="workspace-write">{t('perm.sandbox.option.workspaceWrite')}</option>
            <option value="danger-full-access">{t('perm.sandbox.option.fullAccess')}</option>
          </select>
        </div>
        <div className={css.toggle}>
          <Switch
            checked={draft.network}
            onChange={next => { update('network', next) }}
            label={t('perm.sandbox.network')}
          />
          <span>{t('perm.sandbox.network')}</span>
        </div>
      </section>
      <section className={css.card}>
        <h3 className={css.cardTitle}>{t('perm.auto.title')}</h3>
        <p className={css.hint}>{t('autoApprove.description')}</p>
      <div className={css.toggle}>
        <Switch
          checked={draft.enabled}
          onChange={next => { update('enabled', next) }}
          label={t('autoApprove.enabled')}
        />
        <span>{t('autoApprove.enabled')}</span>
      </div>
      <div className={css.row}>
        <label className={css.field}>
          <span>{t('autoApprove.provider')}</span>
          <select
            value={draft.provider}
            onChange={event => { update('provider', event.target.value) }}
          >
            {optionRows(providers, draft.provider).map(option => (
              <option key={option.id} value={option.id}>{option.label}</option>
            ))}
          </select>
        </label>
        <label className={css.field}>
          <span>{t('autoApprove.model')}</span>
          <select
            value={draft.model}
            onChange={event => { update('model', event.target.value) }}
          >
            {optionRows(modelsOf(providers, draft.provider), draft.model).map(option => (
              <option key={option.id} value={option.id}>{option.label}</option>
            ))}
          </select>
        </label>
      </div>
      <div className={css.row}>
        <label className={css.field}>
          <span>{t('autoApprove.timeout')}</span>
          <input value={draft.timeoutMs} onChange={event => { update('timeoutMs', event.target.value) }} />
        </label>
        <label className={css.field}>
          <span>{t('autoApprove.maxTokens')}</span>
          <input value={draft.maxTokens} onChange={event => { update('maxTokens', event.target.value) }} />
        </label>
      </div>
      <label className={css.field}>
        <span>{t('autoApprove.onError')}</span>
        <select value={draft.onError} onChange={event => {
          const onError = event.target.value
          if (onError === 'allow' || onError === 'deny' || onError === 'ask') {
            setDraft({ ...draft, onError })
            setSaved(false)
          }
        }}>
          <option value="ask">{t('autoApprove.onErrorAsk')}</option>
          <option value="deny">{t('autoApprove.onErrorDeny')}</option>
          <option value="allow">{t('autoApprove.onErrorAllow')}</option>
        </select>
      </label>
      <label className={css.field}>
        <span>{t('autoApprove.systemPrompt')}</span>
        <textarea
          rows={12}
          value={draft.systemPrompt}
          onChange={event => { update('systemPrompt', event.target.value) }}
        />
      </label>
      <div className={css.row}>
        <label className={css.field}>
          <span>{t('autoApprove.allowList')}</span>
          <textarea
            rows={5}
            value={draft.allowList}
            onChange={event => { update('allowList', event.target.value) }}
          />
        </label>
        <label className={css.field}>
          <span>{t('autoApprove.denyList')}</span>
          <textarea
            rows={5}
            value={draft.denyList}
            onChange={event => { update('denyList', event.target.value) }}
          />
        </label>
      </div>
      <div className={css.actions}>
        <button type="button" className={css.primary} disabled={busy} onClick={save}>
          {t('autoApprove.save')}
        </button>
        <button
          type="button"
          disabled={defaults === undefined}
          onClick={() => {
            if (defaults === undefined) return
            update('systemPrompt', defaults.systemPrompt)
          }}
        >
          {t('autoApprove.resetPrompt')}
        </button>
        <button
          type="button"
          disabled={defaults === undefined || busy}
          onClick={() => {
            if (defaults === undefined) return
            setDraft(draftOf(defaults))
            setSaved(false)
          }}
        >
          {t('autoApprove.resetDefaults')}
        </button>
        <span aria-live="polite">
          {saved ? <span className={css.saved}>{t('autoApprove.saved')}</span> : null}
          {!saved && dirty ? <span className={css.unsaved}>{t('autoApprove.unsaved')}</span> : null}
          {error === undefined ? null : <span className={css.error}>{error}</span>}
        </span>
      </div>
      </section>
    </div>
  )
}
