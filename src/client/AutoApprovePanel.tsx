/**
 * Auto-approval settings: the sandbox the routed turns run in, the reviewer
 * model and its rules. Every edit is stored as it is made — switches and picks
 * at once, typed text after a short pause.
 * @module dsh-federated-harness/client/AutoApprovePanel
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReviewModel } from '../review-model.ts'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { AUTO_APPROVE_ATTEMPTS, AUTO_APPROVE_SETTINGS_ROUTE } from '../invocations.ts'
import { approvalSystemPromptFor } from '../auto-approve-prompt.ts'
import { ApprovalToolPicker } from './ApprovalToolPicker.tsx'
import { clientLocaleHeaders } from './client-locale-header.ts'
import { GLYPH_SHIELD } from './glyphs.ts'
import { Mark } from './Mark.tsx'
import { TEXT_SAVE_DELAY_MS, useQueuedWrite } from './useQueuedWrite.ts'
import css from './SettingsRows.module.css'

/** Settings document the reviewer stores, as the form edits it. */
interface AutoApproveSettings {
  readonly enabled: boolean
  readonly trigger: 'native-request' | 'proactive'
  readonly network: boolean
  readonly defaultSandbox?: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly provider: string
  readonly model: string
  readonly systemPrompt: string
  readonly allowedDshTools: readonly string[]
  readonly allowList: readonly string[]
  readonly denyList: readonly string[]
  readonly timeoutMs: number
  readonly maxAttempts: number
  readonly onError: 'allow' | 'deny' | 'ask'
  readonly maxTokens: number
}

/** Form state: the same document with its lists as line-separated text. */
interface Draft {
  enabled: boolean
  trigger: AutoApproveSettings['trigger']
  network: boolean
  defaultSandbox: string
  provider: string
  model: string
  systemPrompt: string
  allowedDshTools: readonly string[]
  allowList: string
  denyList: string
  timeoutMs: string
  maxAttempts: number
  onError: 'allow' | 'deny' | 'ask'
  maxTokens: string
}

/** One provider the host advertises for the reviewer, with its models. */
interface ProviderOption {
  readonly id: string
  readonly name: string
  readonly models: readonly { readonly id: string; readonly name: string }[]
}

function draftOf(settings: AutoApproveSettings): Draft {
  return {
    enabled: settings.enabled,
    trigger: settings.trigger,
    network: settings.network,
    defaultSandbox: settings.defaultSandbox ?? '',
    provider: settings.provider,
    model: settings.model,
    systemPrompt: settings.systemPrompt,
    allowedDshTools: settings.allowedDshTools ?? [],
    allowList: settings.allowList.join('\n'),
    denyList: settings.denyList.join('\n'),
    timeoutMs: String(settings.timeoutMs),
    maxAttempts: settings.maxAttempts ?? AUTO_APPROVE_ATTEMPTS.default,
    maxTokens: String(settings.maxTokens),
    onError: settings.onError,
  }
}

/**
 * Turn a form draft into the stored document.
 * @param draft - form values.
 * @returns the document, or undefined while a numeric field is not a number yet.
 */
/** Numbers last written; a field being retyped keeps its value so other edits still save. */
interface WrittenNumbers {
  readonly timeoutMs: number
  readonly maxTokens: number
}

function numberOr(text: string, previous: number | undefined): number | undefined {
  const value = Number.parseInt(text, 10)
  return Number.isFinite(value) ? value : previous
}

function bodyOf(draft: Draft, written?: WrittenNumbers): AutoApproveSettings | undefined {
  const timeoutMs = numberOr(draft.timeoutMs, written?.timeoutMs)
  const maxTokens = numberOr(draft.maxTokens, written?.maxTokens)
  if (timeoutMs === undefined || maxTokens === undefined) return undefined
  return {
    enabled: draft.enabled,
    trigger: draft.trigger,
    network: draft.network,
    ...(draft.defaultSandbox === ''
      ? {}
      : { defaultSandbox: draft.defaultSandbox as 'read-only' | 'workspace-write' | 'danger-full-access' }),
    provider: draft.provider,
    model: draft.model,
    systemPrompt: draft.systemPrompt,
    allowedDshTools: draft.allowedDshTools,
    allowList: draft.allowList.split('\n').map(line => line.trim()).filter(line => line !== ''),
    denyList: draft.denyList.split('\n').map(line => line.trim()).filter(line => line !== ''),
    timeoutMs,
    maxAttempts: draft.maxAttempts,
    maxTokens,
    onError: draft.onError,
  }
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
): readonly { readonly id: string; readonly label: string }[] {
  const rows = values.map(value => ({
    id: value.id,
    label: value.name === '' || value.name === value.id ? value.id : value.name,
  }))
  if (current !== '' && !rows.some(row => row.id === current)) return [{ id: current, label: current }, ...rows]
  return rows
}

/** Props the settings section supplies to its panel. */
export interface AutoApprovePanelProps extends PropsLocale<'federatedHarness'> {
  readonly subscribeCatalog?: ((listener: () => void) => () => void) | undefined
}

/**
 * Render the auto-approval settings panel.
 * @param props - locale dictionary bound by the settings shell.
 * @returns the panel, its loading state, or its failure state.
 */
export function AutoApprovePanel({ t, subscribeCatalog }: AutoApprovePanelProps) {
  const [draft, setDraft] = useState<Draft | undefined>(undefined)
  const written = useRef<WrittenNumbers | undefined>(undefined)
  const [automaticModel, setAutomaticModel] = useState<ReviewModel | undefined>(undefined)
  const [providers, setProviders] = useState<readonly ProviderOption[]>([])
  const [loadFailed, setLoadFailed] = useState(false)
  const [revision, setRevision] = useState(0)

  const send = useCallback(async (body: AutoApproveSettings): Promise<AutoApproveSettings> => {
    const response = await fetch(AUTO_APPROVE_SETTINGS_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...clientLocaleHeaders() },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw new Error(String(response.status))
    return await response.json() as AutoApproveSettings
  }, [])
  // A write acknowledgement must not replace a newer edit still in the draft.
  const queue = useQueuedWrite(send, () => {})

  useEffect(() => {
    let initialized = false
    let request: AbortController | undefined
    const load = async () => {
      request?.abort()
      const controller = new AbortController()
      request = controller
      if (!initialized) setLoadFailed(false)
      try {
        const response = await fetch(AUTO_APPROVE_SETTINGS_ROUTE, {
          headers: { accept: 'application/json', ...clientLocaleHeaders() }, signal: controller.signal,
        })
        if (!response.ok) throw new Error(String(response.status))
        const body = await response.json() as {
          settings: AutoApproveSettings
          defaults: AutoApproveSettings
          providers?: readonly ProviderOption[]
          automaticModel?: ReviewModel
        }
        if (controller.signal.aborted) return
        if (!initialized) {
          initialized = true
          written.current = { timeoutMs: body.settings.timeoutMs, maxTokens: body.settings.maxTokens }
          setDraft(draftOf(body.settings))
        }
        setProviders(body.providers ?? [])
        setAutomaticModel(body.automaticModel)
      } catch (error) {
        if (!initialized && !controller.signal.aborted) setLoadFailed(true)
      }
    }
    const unsubscribe = subscribeCatalog?.(() => { void load() })
    void load()
    return () => { request?.abort(); unsubscribe?.() }
  }, [revision, subscribeCatalog])

  if (draft === undefined) {
    return <div className={css.rows}>
      {loadFailed ? <div className={css.actions} role="alert">
        <span className={`${css.status} ${css.statusError}`}>{t('autoApprove.error')}</span>
        <button type="button" className={css.textButton} onClick={() => { setRevision(value => value + 1) }}>
          {t('settings.retry')}
        </button>
      </div> : <div className={css.empty}>
        <Mark svg={GLYPH_SHIELD} className={css.emptyMark} />
        <span className={css.emptyText}>{t('autoApprove.loading')}</span>
      </div>}
    </div>
  }
  const commit = (next: Draft, typed = false): void => {
    setDraft(next)
    const body = bodyOf(next, written.current)
    if (body === undefined) return
    written.current = { timeoutMs: body.timeoutMs, maxTokens: body.maxTokens }
    if (typed) queue.push(body, TEXT_SAVE_DELAY_MS)
    else queue.push(body)
  }
  const update = <Key extends keyof Draft>(key: Key, value: Draft[Key], typed = false): void => {
    commit({ ...draft, [key]: value }, typed)
  }
  const usingAutomatic = draft.provider === '' && draft.model === ''
  const displayedProvider = usingAutomatic ? automaticModel?.provider ?? '' : draft.provider
  const displayedModel = usingAutomatic ? automaticModel?.model ?? '' : draft.model
  const models = providers.find(candidate => candidate.id === displayedProvider)?.models ?? []
  return (
    <div className={css.sectionStack}>
      <section className={css.sectionGroup} aria-label={t('perm.sandbox.title')}>
        <div className={css.sectionHeader}>
          <div>
            <h3 className={css.sectionTitle}>{t('perm.sandbox.title')}</h3>
            <p className={css.sectionSub}>{t('perm.sandbox.desc')}</p>
          </div>
        </div>
        <div className={css.sectionCard}>
          <div className={css.row}>
            <div className={css.rowText}>
              <label className={css.rowTitle} htmlFor="federated-default-sandbox">{t('perm.sandbox.default')}</label>
            </div>
            <div className={css.rowControl}>
              <select id="federated-default-sandbox" className={`${css.plate} ${css.select}`}
                value={draft.defaultSandbox}
                onChange={event => { update('defaultSandbox', event.target.value) }}>
                <option value="">{t('perm.sandbox.option.follow')}</option>
                <option value="read-only">{t('perm.sandbox.option.readOnly')}</option>
                <option value="workspace-write">{t('perm.sandbox.option.workspaceWrite')}</option>
                <option value="danger-full-access">{t('perm.sandbox.option.fullAccess')}</option>
              </select>
            </div>
          </div>
          <div className={css.row}>
            <div className={css.rowText}>
              <span className={css.rowTitle}>{t('perm.sandbox.networkTitle')}</span>
            </div>
            <Switch checked={draft.network} onChange={next => { update('network', next) }}
              label={t('perm.sandbox.networkTitle')} />
          </div>
        </div>
      </section>

      <section className={css.sectionGroup} aria-label={t('perm.auto.title')}>
        <div className={css.sectionHeader}>
          <div>
            <h3 className={css.sectionTitle}>{t('perm.auto.title')}</h3>
            <p className={css.sectionSub}>{t('perm.auto.desc')}</p>
          </div>
        </div>
        <div className={css.sectionCard}>
          <div className={css.row}>
            <div className={css.rowText}>
              <label className={css.rowTitle} htmlFor="federated-approval-trigger">{t('autoApprove.trigger')}</label>
            </div>
            <div className={css.rowControl}>
              <select id="federated-approval-trigger" className={`${css.plate} ${css.select}`} value={draft.trigger}
                onChange={event => { update('trigger', event.target.value === 'proactive' ? 'proactive' : 'native-request') }}>
                <option value="native-request">{t('autoApprove.trigger.native')}</option>
                <option value="proactive">{t('autoApprove.trigger.proactive')}</option>
              </select>
            </div>
          </div>
          <div className={`${css.row} ${css.reviewerRow}`}>
            <span className={`${css.rowTitle} ${css.reviewerTitle}`}>{t('autoApprove.model')}</span>
            <div className={css.reviewerControls}>
              <select className={`${css.plate} ${css.select}`} value={draft.enabled ? `provider:${displayedProvider}` : 'manual'}
                aria-label={t('autoApprove.provider')}
                onChange={event => {
                  const value = event.target.value
                  if (value === 'manual') { update('enabled', false); return }
                  if (value === 'automatic') { commit({ ...draft, enabled: true, provider: '', model: '' }); return }
                  const provider = value.slice('provider:'.length)
                  const model = provider === draft.provider ? draft.model : providers.find(item => item.id === provider)?.models[0]?.id ?? ''
                  commit({ ...draft, enabled: true, provider, model })
                }}>
                <option value="manual">{t('autoApprove.manual')}</option>
                {(!usingAutomatic || !draft.enabled) ? <option value="automatic">{t('autoApprove.automaticModel')}</option> : null}
                {displayedProvider === '' ? <option value="provider:" disabled>{t('autoApprove.unconfigured')}</option> : null}
                {optionRows(providers, displayedProvider).map(option => (
                  <option key={option.id} value={`provider:${option.id}`}>{option.label}</option>
                ))}
              </select>
              <select className={`${css.plate} ${css.select}`} value={displayedModel} disabled={!draft.enabled}
                aria-label={t('autoApprove.model')}
                onChange={event => { commit({ ...draft, provider: displayedProvider, model: event.target.value }) }}>
                {displayedModel === '' ? <option value="">{t('autoApprove.unconfigured')}</option> : null}
                {optionRows(models, displayedModel).map(option => (
                  <option key={option.id} value={option.id}>{option.label}</option>
                ))}
              </select>
            </div>
          </div>
          <div className={css.row}>
            <div className={css.rowText}>
              <span className={css.rowTitle}>{t('autoApprove.onError')}</span>
            </div>
            <div className={css.rowControl}>
              <select className={`${css.plate} ${css.select}`} value={draft.onError}
                aria-label={t('autoApprove.onError')}
                onChange={event => {
                  const onError = event.target.value
                  if (onError === 'allow' || onError === 'deny' || onError === 'ask') update('onError', onError)
                }}>
                <option value="ask">{t('autoApprove.onErrorAsk')}</option>
                <option value="deny">{t('autoApprove.onErrorDeny')}</option>
                <option value="allow">{t('autoApprove.onErrorAllow')}</option>
              </select>
            </div>
          </div>
          <div className={css.row}>
            <div className={css.rowText}>
              <label className={css.rowTitle} htmlFor="federated-review-attempts">{t('autoApprove.maxAttempts')}</label>
            </div>
            <div className={css.rowControl}>
              <select id="federated-review-attempts" className={`${css.plate} ${css.select}`} value={draft.maxAttempts}
                onChange={event => { update('maxAttempts', Number(event.target.value)) }}>
                {Array.from({ length: AUTO_APPROVE_ATTEMPTS.max }, (_, index) => index + 1).map(attempts => (
                  <option key={attempts} value={attempts}>{attempts}</option>
                ))}
              </select>
            </div>
          </div>
          <div className={css.row}>
            <div className={css.rowText}>
              <span className={css.rowTitle}>{t('autoApprove.timeout')}</span>
            </div>
            <div className={css.rowControl}>
              <input className={`${css.plate} ${css.number}`} inputMode="numeric" value={draft.timeoutMs}
                aria-label={t('autoApprove.timeout')}
                onChange={event => { update('timeoutMs', event.target.value, true) }}
                onBlur={() => { queue.flush() }} />
            </div>
          </div>
          <div className={css.row}>
            <div className={css.rowText}>
              <span className={css.rowTitle}>{t('autoApprove.maxTokens')}</span>
            </div>
            <div className={css.rowControl}>
              <input className={`${css.plate} ${css.number}`} inputMode="numeric" value={draft.maxTokens}
                aria-label={t('autoApprove.maxTokens')}
                onChange={event => { update('maxTokens', event.target.value, true) }}
                onBlur={() => { queue.flush() }} />
            </div>
          </div>
        </div>
      </section>

      <section className={css.sectionGroup} aria-label={t('autoApprove.lists.title')}>
        <div className={css.sectionHeader}>
          <div>
            <h3 className={css.sectionTitle}>{t('autoApprove.lists.title')}</h3>
            <p className={css.sectionSub}>{t('autoApprove.lists.desc')}</p>
          </div>
        </div>
        <div className={css.sectionCardBody}>
          <div className={css.field}>
            <ApprovalToolPicker t={t} selected={draft.allowedDshTools} onChange={ids => update('allowedDshTools', ids)}
              rules={draft.allowList} onRulesChange={value => update('allowList', value, true)} onRulesBlur={() => queue.flush()} />
            {queue.failed && <div className={css.actions} role="alert">{t('autoApprove.error')}
              <button type="button" className={css.textButton} onClick={() => commit(draft)}>{t('settings.retry')}</button>
            </div>}
          </div>
          <div className={css.field}>
            <label className={css.fieldLabel} htmlFor="federated-auto-deny">{t('autoApprove.denyList')}</label>
            <textarea className={`${css.textarea} ${css.textareaMono}`} id="federated-auto-deny" rows={4}
              value={draft.denyList} placeholder={t('autoApprove.lists.placeholder')}
              onChange={event => { update('denyList', event.target.value, true) }}
              onBlur={() => { queue.flush() }} />
          </div>
        </div>
      </section>

      <section className={css.sectionGroup} aria-label={t('autoApprove.systemPrompt')}>
        <div className={css.sectionHeader}>
          <div className={css.readonlyPromptHeader}>
            <h3 className={css.sectionTitle}>{t('autoApprove.systemPrompt')}</h3>
            <span className={css.readonlyPromptBadge}>{t('autoApprove.systemPromptBadge')}</span>
          </div>
        </div>
        <div className={css.sectionCardBody}>
          <p className={css.fieldNote}>{t('autoApprove.systemPromptHint')}</p>
          <pre className={css.readonlyPrompt} aria-label={t('autoApprove.systemPrompt')}>
            {approvalSystemPromptFor(t('locale.code'))}
          </pre>
        </div>
      </section>
    </div>
  )
}
