/**
 * Auto-approval settings panel: the reviewer model, its system prompt, the
 * allow and deny lists, and the review budget. The panel talks to the host's
 * control route, which owns validation and persistence.
 * @module dsh-federated-harness/client/AutoApprovePanel
 */

import { useCallback, useEffect, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { AUTO_APPROVE_SETTINGS_ROUTE } from '../invocations.ts'
import css from './AutoApprovePanel.module.css'

/** Settings document the reviewer stores, as the form edits it. */
interface AutoApproveSettings {
  readonly enabled: boolean
  readonly network: boolean
  readonly provider: string
  readonly model: string
  readonly systemPrompt: string
  readonly allowList: readonly string[]
  readonly denyList: readonly string[]
  readonly timeoutMs: number
  readonly maxTokens: number
}

/** Form state: the same document with its lists as line-separated text. */
interface Draft {
  enabled: boolean
  network: boolean
  provider: string
  model: string
  systemPrompt: string
  allowList: string
  denyList: string
  timeoutMs: string
  maxTokens: string
}

function draftOf(settings: AutoApproveSettings): Draft {
  return {
    enabled: settings.enabled,
    network: settings.network,
    provider: settings.provider,
    model: settings.model,
    systemPrompt: settings.systemPrompt,
    allowList: settings.allowList.join('\n'),
    denyList: settings.denyList.join('\n'),
    timeoutMs: String(settings.timeoutMs),
    maxTokens: String(settings.maxTokens),
  }
}

function linesOf(value: string): readonly string[] {
  return value.split('\n').map(line => line.trim()).filter(line => line !== '')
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
  const [defaults, setDefaults] = useState<AutoApproveSettings | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    setError(undefined)
    try {
      const response = await fetch(AUTO_APPROVE_SETTINGS_ROUTE, { headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error(String(response.status))
      const body = await response.json() as { settings: AutoApproveSettings; defaults: AutoApproveSettings }
      setDraft(draftOf(body.settings))
      setDefaults(body.defaults)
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
            provider: draft.provider,
            model: draft.model,
            systemPrompt: draft.systemPrompt,
            allowList: linesOf(draft.allowList),
            denyList: linesOf(draft.denyList),
            timeoutMs: Number.parseInt(draft.timeoutMs, 10),
            maxTokens: Number.parseInt(draft.maxTokens, 10),
          }),
        })
        if (!response.ok) throw new Error(String(response.status))
        setDraft(draftOf(await response.json() as AutoApproveSettings))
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
  return (
    <div className={css.panel}>
      <section className={css.card}>
        <h3 className={css.cardTitle}>{t('perm.sandbox.title')}</h3>
        <label className={css.check}>
          <input
            type="checkbox"
            checked={draft.network}
            onChange={event => { update('network', event.target.checked) }}
          />
          <span>{t('perm.sandbox.network')}</span>
        </label>
      </section>
      <section className={css.card}>
        <h3 className={css.cardTitle}>{t('perm.auto.title')}</h3>
        <p className={css.hint}>{t('autoApprove.description')}</p>
      <label className={css.check}>
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={event => { update('enabled', event.target.checked) }}
        />
        <span>{t('autoApprove.enabled')}</span>
      </label>
      <div className={css.row}>
        <label className={css.field}>
          <span>{t('autoApprove.provider')}</span>
          <input value={draft.provider} onChange={event => { update('provider', event.target.value) }} />
        </label>
        <label className={css.field}>
          <span>{t('autoApprove.model')}</span>
          <input value={draft.model} onChange={event => { update('model', event.target.value) }} />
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
        {saved ? <span className={css.saved}>{t('autoApprove.saved')}</span> : null}
        {error === undefined ? null : <span className={css.error}>{error}</span>}
      </div>
      </section>
    </div>
  )
}
