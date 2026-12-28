/**
 * Settings section for opt-in sidecar AI tool-call summaries.
 *
 * Lets the user enable/disable summaries, pick any registered DSH LLM provider
 * and model (or follow DSH's automatic fast model), choose whether to summarize
 * all tools, supplement missing descriptions, or supplement & translate foreign
 * descriptions, configure max parallel requests, and clear the local SQLite
 * summary cache.
 * @module dsh-federated-harness/client/ToolSummaryPanel
 */
import { useCallback, useEffect, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ReviewModel } from '../review-model.ts'
import { TOOL_SUMMARY_SETTINGS_ROUTE } from '../invocations.ts'
import type { ToolSummaryLanguage, ToolSummaryMode, ToolSummarySettings } from '../tool-summary.ts'
import { clientLocaleHeaders } from './client-locale-header.ts'
import { notifyToolSummarySettingsChanged } from './use-session-tool-summaries.ts'
import { TEXT_SAVE_DELAY_MS, useQueuedWrite } from './useQueuedWrite.ts'
import css from './SettingsRows.module.css'

interface ProviderOption {
  readonly id: string
  readonly name: string
  readonly models: readonly { readonly id: string; readonly name: string }[]
}

interface Draft {
  enabled: boolean
  summarizeThinking: boolean
  provider: string
  model: string
  mode: ToolSummaryMode
  language: ToolSummaryLanguage
  timeoutMs: number
  maxConcurrency: string
}

function draftOf(settings: ToolSummarySettings): Draft {
  return {
    enabled: settings.enabled,
    summarizeThinking: settings.summarizeThinking,
    provider: settings.provider,
    model: settings.model,
    mode: settings.mode,
    language: settings.language,
    timeoutMs: settings.timeoutMs,
    maxConcurrency: String(settings.maxConcurrency),
  }
}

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

export interface ToolSummaryPanelProps extends PropsLocale<'federatedHarness'> {
  readonly subscribeCatalog?: ((listener: () => void) => () => void) | undefined
}

export function ToolSummaryPanel({ t, subscribeCatalog }: ToolSummaryPanelProps) {
  const [draft, setDraft] = useState<Draft | undefined>(undefined)
  const [providers, setProviders] = useState<readonly ProviderOption[]>([])
  const [automaticModel, setAutomaticModel] = useState<ReviewModel | undefined>(undefined)
  const [detectedLocale, setDetectedLocale] = useState<'zh' | 'en' | undefined>(undefined)
  const [loadFailed, setLoadFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const [clearedNotice, setClearedNotice] = useState(false)
  const [clearing, setClearing] = useState(false)

  const send = useCallback(async (body: ToolSummarySettings): Promise<ToolSummarySettings> => {
    const response = await fetch(TOOL_SUMMARY_SETTINGS_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...clientLocaleHeaders() },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw new Error(String(response.status))
    const saved = await response.json() as ToolSummarySettings
    notifyToolSummarySettingsChanged()
    return saved
  }, [])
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
        const response = await fetch(TOOL_SUMMARY_SETTINGS_ROUTE, {
          headers: { accept: 'application/json', ...clientLocaleHeaders() },
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(String(response.status))
        const body = await response.json() as {
          settings: ToolSummarySettings
          providers?: readonly ProviderOption[]
          automaticModel?: ReviewModel
          detectedLocale?: 'zh' | 'en'
        }
        if (controller.signal.aborted) return
        if (!initialized) {
          initialized = true
          setDraft(draftOf(body.settings))
        }
        setProviders(body.providers ?? [])
        setAutomaticModel(body.automaticModel)
        setDetectedLocale(body.detectedLocale)
      } catch {
        if (!initialized && !controller.signal.aborted) setLoadFailed(true)
      }
    }
    const unsubscribe = subscribeCatalog?.(() => { void load() })
    void load()
    return () => { request?.abort(); unsubscribe?.() }
  }, [revision, subscribeCatalog])

  const clearCache = useCallback(async () => {
    if (clearing) return
    setClearing(true)
    setClearedNotice(false)
    try {
      const response = await fetch(TOOL_SUMMARY_SETTINGS_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...clientLocaleHeaders() },
        body: JSON.stringify({ action: 'clear-cache' }),
      })
      if (response.ok) {
        setClearedNotice(true)
        notifyToolSummarySettingsChanged()
      }
    } finally {
      setClearing(false)
    }
  }, [clearing])

  if (draft === undefined) {
    if (!loadFailed) return null
    return (
      <section className={css.sectionGroup} aria-label={t('toolSummary.title')}>
        <div className={css.sectionHeader}>
          <div>
            <h3 className={css.sectionTitle}>{t('toolSummary.title')}</h3>
            <p className={css.sectionSub}>{t('toolSummary.desc')}</p>
          </div>
        </div>
        <div className={css.sectionCard}>
          <div className={css.actions} role="alert">
            <span className={`${css.status} ${css.statusError}`}>{t('toolSummary.error')}</span>
            <button type="button" className={css.textButton} onClick={() => { setRevision(v => v + 1) }}>
              {t('settings.retry')}
            </button>
          </div>
        </div>
      </section>
    )
  }

  const commit = (next: Draft, typed = false): void => {
    setDraft(next)
    const parsedConcurrency = Number.parseInt(next.maxConcurrency, 10)
    if (!Number.isFinite(parsedConcurrency) || parsedConcurrency < 1) return
    const body: ToolSummarySettings = {
      enabled: next.enabled,
      summarizeThinking: next.summarizeThinking,
      provider: next.provider,
      model: next.model,
      mode: next.mode,
      language: next.language,
      timeoutMs: next.timeoutMs,
      maxConcurrency: Math.min(8, parsedConcurrency),
    }
    if (typed) queue.push(body, TEXT_SAVE_DELAY_MS)
    else queue.push(body)
  }

  const usingAutomatic = draft.provider === '' && draft.model === ''
  const displayedProvider = usingAutomatic ? automaticModel?.provider ?? '' : draft.provider
  const displayedModel = usingAutomatic ? automaticModel?.model ?? '' : draft.model
  const models = providers.find(candidate => candidate.id === displayedProvider)?.models ?? []

  return (
    <section className={css.sectionGroup} aria-label={t('toolSummary.title')}>
      <div className={css.sectionHeader}>
        <div>
          <h3 className={css.sectionTitle}>{t('toolSummary.title')}</h3>
          <p className={css.sectionSub}>{t('toolSummary.desc')}</p>
        </div>
      </div>
      <div className={css.sectionCard}>
        <div className={css.row}>
          <div className={css.rowText}>
            <span className={css.rowTitle}>{t('toolSummary.enable')}</span>
            <span className={css.rowDesc}>{t('toolSummary.enableDesc')}</span>
          </div>
          <Switch
            checked={draft.enabled}
            label={t('toolSummary.enable')}
            onChange={enabled => { commit({ ...draft, enabled }) }}
          />
        </div>

        {draft.enabled ? (
          <>
            <div className={css.row}>
              <div className={css.rowText}>
                <span className={css.rowTitle}>{t('toolSummary.thinking')}</span>
                <span className={css.rowDesc}>{t('toolSummary.thinkingDesc')}</span>
              </div>
              <Switch
                checked={draft.summarizeThinking}
                label={t('toolSummary.thinking')}
                onChange={summarizeThinking => { commit({ ...draft, summarizeThinking }) }}
              />
            </div>

            <div className={`${css.row} ${css.reviewerRow}`}>
              <div className={`${css.rowText} ${css.reviewerTitle}`}>
                <span className={css.rowTitle}>{t('toolSummary.model')}</span>
                <span className={css.rowDesc}>{t('toolSummary.modelDesc')}</span>
              </div>
              <div className={css.reviewerControls}>
                <select
                  className={`${css.plate} ${css.select}`}
                  aria-label={t('toolSummary.provider')}
                  value={usingAutomatic ? 'automatic' : `provider:${draft.provider}`}
                  onChange={event => {
                    const value = event.target.value
                    if (value === 'automatic') {
                      commit({ ...draft, provider: '', model: '' })
                      return
                    }
                    const provider = value.slice('provider:'.length)
                    const model = provider === draft.provider
                      ? draft.model
                      : providers.find(item => item.id === provider)?.models[0]?.id ?? ''
                    commit({ ...draft, provider, model })
                  }}
                >
                  <option value="automatic">
                    {automaticModel !== undefined
                      ? `${t('toolSummary.automatic')} (${automaticModel.model})`
                      : t('toolSummary.automatic')}
                  </option>
                  {optionRows(providers, draft.provider).map(option => (
                    <option key={option.id} value={`provider:${option.id}`}>{option.label}</option>
                  ))}
                </select>
                <select
                  className={`${css.plate} ${css.select}`}
                  aria-label={t('toolSummary.model')}
                  value={displayedModel}
                  disabled={displayedProvider === '' && models.length === 0}
                  onChange={event => {
                    commit({ ...draft, provider: displayedProvider, model: event.target.value })
                  }}
                >
                  {displayedModel === '' ? <option value="">{t('toolSummary.unconfigured')}</option> : null}
                  {optionRows(models, displayedModel).map(option => (
                    <option key={option.id} value={option.id}>{option.label}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className={css.row}>
              <div className={css.rowText}>
                <label className={css.rowTitle} htmlFor="federated-tool-summary-mode">
                  {t('toolSummary.mode')}
                </label>
                <span className={css.rowDesc}>{t('toolSummary.modeDesc')}</span>
              </div>
              <div className={css.rowControl}>
                <select
                  id="federated-tool-summary-mode"
                  className={`${css.plate} ${css.select}`}
                  value={draft.mode}
                  onChange={event => {
                    const value = event.target.value
                    const mode: ToolSummaryMode = value === 'missing-only' || value === 'missing-or-translate'
                      ? value
                      : 'all'
                    commit({ ...draft, mode })
                  }}
                >
                  <option value="all">{t('toolSummary.mode.all')}</option>
                  <option value="missing-only">{t('toolSummary.mode.missingOnly')}</option>
                  <option value="missing-or-translate">{t('toolSummary.mode.missingOrTranslate')}</option>
                </select>
              </div>
            </div>

            <div className={css.row}>
              <div className={css.rowText}>
                <label className={css.rowTitle} htmlFor="federated-tool-summary-language">
                  {t('toolSummary.language')}
                </label>
                <span className={css.rowDesc}>{t('toolSummary.languageDesc')}</span>
              </div>
              <div className={css.rowControl}>
                <select
                  id="federated-tool-summary-language"
                  className={`${css.plate} ${css.select}`}
                  value={draft.language}
                  onChange={event => {
                    const value = event.target.value
                    const language: ToolSummaryLanguage = value === 'zh' || value === 'en' ? value : 'auto'
                    commit({ ...draft, language })
                  }}
                >
                  <option value="auto">
                    {detectedLocale !== undefined
                      ? `${t('toolSummary.language.auto')} (${t(detectedLocale === 'zh' ? 'toolSummary.language.zh' : 'toolSummary.language.en')})`
                      : t('toolSummary.language.auto')}
                  </option>
                  <option value="zh">{t('toolSummary.language.zh')}</option>
                  <option value="en">{t('toolSummary.language.en')}</option>
                </select>
              </div>
            </div>

            <div className={css.row}>
              <div className={css.rowText}>
                <label className={css.rowTitle} htmlFor="federated-tool-summary-concurrency">
                  {t('toolSummary.maxConcurrency')}
                </label>
                <span className={css.rowDesc}>{t('toolSummary.maxConcurrencyDesc')}</span>
              </div>
              <div className={css.rowControl}>
                <input
                  id="federated-tool-summary-concurrency"
                  type="number"
                  min={1}
                  max={8}
                  className={`${css.plate} ${css.number}`}
                  value={draft.maxConcurrency}
                  onChange={event => { commit({ ...draft, maxConcurrency: event.target.value }, true) }}
                />
              </div>
            </div>
          </>
        ) : null}

        <div className={css.row}>
          <div className={css.rowText}>
            <span className={css.rowTitle}>{t('toolSummary.cacheTitle')}</span>
            <span className={css.rowDesc}>{t('toolSummary.cacheDesc')}</span>
          </div>
          <div className={css.rowControl}>
            {clearedNotice ? <span className={css.status}>{t('toolSummary.cacheCleared')}</span> : null}
            <button
              type="button"
              className={css.textButton}
              disabled={clearing}
              onClick={() => { void clearCache() }}
            >
              {t('toolSummary.clearCache')}
            </button>
          </div>
        </div>
      </div>
    </section>
  )
}
