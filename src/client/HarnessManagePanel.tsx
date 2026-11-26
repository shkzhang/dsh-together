import { EXTERNAL_HARNESS_IDS, isAcpHarness } from '../harness-ids.ts'
/** Per-Harness enablement, native model defaults, and new-conversation memory. */
import { Fragment, useCallback, useEffect, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ExternalHarnessId, HarnessModelInfo } from '../contracts.ts'
import type { FederatedModelsResult, FederatedRuntimeStatus } from '../invocations.ts'
import { harnessIcon } from './icons.ts'
import { Mark } from './Mark.tsx'
import type { HarnessSettingsModel } from './settingsState.ts'
import css from './SettingsRows.module.css'

/** The same native model loader used by the conversation selector. */
export type HarnessModelLoader = (harness: string, refresh: boolean) => Promise<FederatedModelsResult>

/** Read loaded status or request a local version probe. */
export type HarnessRuntimeLoader = (harness: ExternalHarnessId, probe: boolean) => Promise<FederatedRuntimeStatus>

interface Props extends PropsLocale<'federatedHarness'> {
  readonly model: HarnessSettingsModel
  readonly loadModels: HarnessModelLoader
  readonly loadRuntime: HarnessRuntimeLoader
}


interface ModelState {
  readonly models: readonly HarnessModelInfo[]
  readonly loading: boolean
  readonly failed: boolean
  readonly source?: FederatedModelsResult['source']
}

interface RuntimeState {
  readonly value?: FederatedRuntimeStatus | undefined
  readonly loading: boolean
  readonly failed: boolean
}

/**
 * @param props Locale, confirmed settings, and the host catalog and runtime services.
 * @returns The Harness management controls.
 */
export function HarnessManagePanel({ t, model, loadModels, loadRuntime }: Props) {
  const [catalogs, setCatalogs] = useState<Partial<Record<ExternalHarnessId, ModelState>>>({})
  const [runtimes, setRuntimes] = useState<Partial<Record<ExternalHarnessId, RuntimeState>>>({})
  const [lifetime, setLifetime] = useState<AbortSignal>()
  const { settings } = model
  const disabled = model.loading || model.saving || model.error === 'load'

  const loadCatalog = useCallback(async (id: ExternalHarnessId, refresh: boolean, signal: AbortSignal) => {
    setCatalogs(current => ({ ...current, [id]: { models: [], ...current[id], loading: true, failed: false } }))
    try {
      const result = await loadModels(id, refresh)
      if (!result.ok) throw new Error(result.error ?? 'model catalog unavailable')
      if (!signal.aborted) setCatalogs(current => ({
        ...current, [id]: { models: result.models ?? [], loading: false, failed: false, source: result.source },
      }))
    } catch (failure: unknown) {
      // Keep the last successful rows and their source when refresh fails.
      if (!signal.aborted) setCatalogs(current => ({ ...current, [id]: { models: [], ...current[id], loading: false, failed: true } }))
    }
  }, [loadModels])

  const load = useCallback(async (id: ExternalHarnessId, probe: boolean, signal: AbortSignal) => {
    setRuntimes(current => ({ ...current, [id]: { value: current[id]?.value, loading: true, failed: false } }))
    let status: FederatedRuntimeStatus
    try {
      status = await loadRuntime(id, probe)
    } catch (failure: unknown) {
      // A transport failure is not an adapter failure or a change in enablement.
      if (!signal.aborted) setRuntimes(current => ({ ...current, [id]: { value: current[id]?.value, loading: false, failed: true } }))
      return
    }
    if (signal.aborted) return
    setRuntimes(current => ({ ...current, [id]: { value: status, loading: false, failed: false } }))
    if (status.registered) await loadCatalog(id, probe, signal)
  }, [loadRuntime, loadCatalog])

  useEffect(() => {
    const controller = new AbortController()
    setLifetime(controller.signal)
    for (const id of EXTERNAL_HARNESS_IDS) void load(id, false, controller.signal)
    return () => { controller.abort() }
  }, [load])

  return (
    <section className={css.rows} aria-label={t('manage.heading')}>
      <div className={css.group}>{t('manage.heading')}</div>
      {EXTERNAL_HARNESS_IDS.map(id => {
        const inspection = runtimes[id]
        const applied = inspection?.value
        const facts = applied?.runtime
        const enabled = applied?.profileEnabled !== false && settings.disabled?.[id] !== true
        const pending = applied !== undefined && enabled !== applied.enabledAtLoad
        const current = applied === undefined ? undefined
          : !applied.profileEnabled ? 'profile-disabled'
            : !applied.enabledAtLoad ? 'disabled'
              : applied.registered ? 'registered' : 'not-registered'
        const selected = settings.defaults?.[id]?.model ?? ''
        const catalog = catalogs[id]
        const models = [...new Map((catalog?.models ?? []).map(item => [item.id, item])).values()]
        return (
          <Fragment key={id}>
            <div className={css.row}>
              <div className={css.rowText}>
                <span className={css.rowTitle}>
                  <Mark svg={harnessIcon(id)} className={css.mark} />
                  {t(`harness.${id}`)}
                </span>
                {isAcpHarness(id) ? <p className={css.rowDesc}>{t('manage.acpPermissions')}</p> : null}
              </div>
              <Switch checked={enabled} disabled={disabled || applied?.profileEnabled !== true} label={t(`harness.${id}`)}
                onChange={value => { void model.save({ disabled: { [id]: !value } }) }} />
            </div>
            <div className={`${css.row} ${css.rowSub}`} aria-busy={inspection?.loading === true || catalog?.loading === true}>
              <div className={css.rowText} role="status">
                <span className={css.rowTitle}>
                  {current === undefined ? t('manage.runtime') : t(`manage.current.${current}`)}
                </span>
                {pending ? <p className={css.rowDesc}>{t('manage.pendingReload')}</p> : null}
                {inspection?.failed === true ? <p className={css.rowDesc}>{t('manage.runtimeError')}</p> : null}
                {applied?.transport === undefined ? null : <p className={css.rowDesc}>{t(`manage.transport.${applied.transport}`)}</p>}
                {facts === undefined ? null : <p className={css.rowDesc}>
                  {t(`manage.runtime.${facts.status}`)}
                  {facts.source === undefined ? null : <> · {t(`manage.source.${facts.source}`)}</>}
                  {facts.version === undefined ? null : <> · <code className={css.mono}>{facts.version}</code></>}
                </p>}
                {facts?.executable === undefined ? null : <code className={`${css.rowDesc} ${css.mono}`}>{facts.executable}</code>}
              </div>
              {applied?.registered === true || inspection?.failed === true ? (
                <button type="button" className={css.textButton}
                  aria-label={`${t(`harness.${id}`)} ${t('manage.check')}`}
                  disabled={lifetime === undefined || inspection?.loading === true || catalog?.loading === true}
                  onClick={() => { if (lifetime !== undefined) void load(id, true, lifetime) }}>{t('manage.check')}</button>
              ) : null}
            </div>
            <div className={`${css.row} ${css.rowSub}`}>
              <div className={css.rowText}>
                <span className={css.rowTitle}>{t('manage.defaultModel')}</span>
                {catalog?.failed === true ? <p className={css.rowDesc}>{t('manage.modelsError')}</p> : null}
                {catalog?.source === undefined ? null : <p className={css.rowDesc}>{t(`manage.catalog.${catalog.source}`)}</p>}
              </div>
              <div className={css.rowControl}>
                {isAcpHarness(id) && models.length === 0 ? (
                  <input key={`${id}:${selected}`} id={`federated-default-${id}`} className={`${css.plate} ${css.select}`}
                    defaultValue={selected} aria-label={`${t(`harness.${id}`)} ${t('manage.defaultModel')}`}
                    placeholder={applied?.profileModel ?? t('manage.modelIdPlaceholder')}
                    disabled={disabled || applied?.profileEnabled !== true}
                    onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur() }}
                    onBlur={event => {
                      const value = event.currentTarget.value.trim()
                      event.currentTarget.value = value
                      if (value === selected) return
                      const next = { ...settings.defaults?.[id] }
                      if (value === '') delete next.model
                      else next.model = value
                      void model.save({ defaults: { [id]: next } })
                    }} />
                ) : <select id={`federated-default-${id}`} className={`${css.plate} ${css.select}`} value={selected}
                  aria-label={`${t(`harness.${id}`)} ${t('manage.defaultModel')}`}
                  disabled={disabled} onChange={event => {
                    const next = { ...settings.defaults?.[id] }
                    if (event.target.value === '') delete next.model
                    else next.model = event.target.value
                    void model.save({ defaults: { [id]: next } })
                  }}>
                  <option value="">{applied?.profileModel === undefined
                    ? t('manage.modelNative') : `${t('manage.modelProfile')}: ${applied.profileModel}`}</option>
                  {models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                  {selected !== '' && !models.some(item => item.id === selected)
                    ? <option value={selected}>{selected}</option> : null}
                </select>}
              </div>
            </div>
          </Fragment>
        )
      })}
      <div className={css.group}>{t('manage.memory.title')}</div>
      <div className={css.row}>
        <div className={css.rowText}>
          <span className={css.rowTitle}>{t('manage.memory.rowTitle')}</span>
        </div>
        <Switch checked={settings.rememberSelection !== false} disabled={disabled}
          label={t('manage.memory.rowTitle')}
          onChange={value => { void model.save({ rememberSelection: value }) }} />
      </div>
    </section>
  )
}
