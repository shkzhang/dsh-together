import { EXTERNAL_HARNESS_IDS, isAcpHarness } from '../harness-ids.ts'
/** Per-Harness enablement, native model defaults, and new-conversation memory. */
import { useCallback, useEffect, useId, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ExternalHarnessId, HarnessModelInfo } from '../contracts.ts'
import type { FederatedModelsResult, FederatedRuntimeStatus } from '../invocations.ts'
import { harnessAvailable, modelAvailable } from '../selection-availability.ts'
import { GLYPH_CHEVRON } from './glyphs.ts'
import type { DshModelCatalogLoader } from './TeamMembersPanel.tsx'
import { harnessIcon, modelIconFor } from './icons.ts'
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
  readonly loadDshModels: DshModelCatalogLoader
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
export function HarnessManagePanel({ t, model, loadModels, loadRuntime, loadDshModels }: Props) {
  const [catalogs, setCatalogs] = useState<Partial<Record<ExternalHarnessId, ModelState>>>({})
  const [runtimes, setRuntimes] = useState<Partial<Record<ExternalHarnessId, RuntimeState>>>({})
  const [lifetime, setLifetime] = useState<AbortSignal>()
  const [expanded, setExpanded] = useState<ExternalHarnessId | 'dsh'>()
  const detailsId = useId()
  const [dshCatalog, setDshCatalog] = useState<ModelState>()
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
    if (status.registered && probe) await loadCatalog(id, true, signal)
  }, [loadRuntime, loadCatalog])

  useEffect(() => {
    const controller = new AbortController()
    setLifetime(controller.signal)
    for (const id of EXTERNAL_HARNESS_IDS) void load(id, false, controller.signal)
    return () => { controller.abort() }
  }, [load])

  const modelRows = (id: ExternalHarnessId | 'dsh', models: readonly HarnessModelInfo[]) => (
    models.length === 0 ? null : <div className={css.manageModelList}>
      <div className={css.manageModelHeading}>{t('manage.availableModels')}</div>
      {models.map(item => (
        <div className={css.manageModelRow} key={item.id}>
          <div className={css.manageModelIdentity}>
            <Mark className={css.scopeMark} svg={modelIconFor(item, id)} />
            <span className={css.manageModelName}>{item.name}</span>
          </div>
          <Switch className={css.manageModelSwitch} checked={modelAvailable(settings, id, item.id)} disabled={disabled}
            label={`${t(`harness.${id}`)} · ${item.name}${item.name === item.id ? '' : ` · ${item.id}`}`}
            onChange={value => model.save({ modelAvailability: { [id]: { [item.id]: value } } })} />
        </div>
      ))}
    </div>
  )

  const loadDshCatalog = async () => {
    setDshCatalog(current => ({ models: current?.models ?? [], loading: true, failed: false }))
    try {
      const result = await loadDshModels()
      const unique = new Map(result.groups.flatMap(group => group.models.map(item => [item.id, { id: item.id, name: item.name }] as const)))
      if (lifetime?.aborted === false) setDshCatalog({ models: [...unique.values()], loading: false, failed: false })
    } catch (error) {
      if (lifetime?.aborted === false) setDshCatalog(current => ({ models: current?.models ?? [], loading: false, failed: true }))
    }
  }

  return (
    <section className={`${css.rows} ${css.manageList}`} aria-label={t('manage.heading')}>
      <div className={css.group}>{t('manage.heading')}</div>
      <div className={css.manageHarness} role="group" aria-label={t('harness.dsh')}>
        <div className={css.manageHeader}>
          <button type="button" className={css.manageDisclosure} aria-expanded={expanded === 'dsh'} aria-label={t('harness.dsh')}
            aria-controls={expanded === 'dsh' ? `${detailsId}-dsh` : undefined}
            onClick={() => {
              setExpanded(expanded === 'dsh' ? undefined : 'dsh')
              if (expanded !== 'dsh' && (dshCatalog === undefined || dshCatalog.failed)) void loadDshCatalog()
            }}>
            <Mark svg={GLYPH_CHEVRON} className={css.manageChevron} />
            <Mark svg={harnessIcon('dsh')} className={css.mark} />
            <span className={css.rowTitle}>{t('harness.dsh')}</span>
          </button>
          <span className={css.rowDesc}>{t('manage.nativeHarness')}</span>
        </div>
        {expanded !== 'dsh' ? null : <div id={`${detailsId}-dsh`} className={css.manageDetails} aria-busy={dshCatalog?.loading === true}>
          {dshCatalog?.failed ? <button type="button" className={css.textButton} onClick={() => { void loadDshCatalog() }}>{t('settings.retry')}</button> : null}
          {dshCatalog !== undefined && !dshCatalog.loading && !dshCatalog.failed && dshCatalog.models.length === 0
            ? <p className={css.rowDesc}>{t('catalog.empty')}</p> : null}
          {modelRows('dsh', dshCatalog?.models ?? [])}
        </div>}
      </div>
      {EXTERNAL_HARNESS_IDS.map(id => {
        const inspection = runtimes[id]
        const applied = inspection?.value
        const facts = applied?.runtime
        const enabled = applied?.profileEnabled !== false && harnessAvailable(settings, id)
        const current = applied === undefined ? undefined
          : !applied.profileEnabled ? 'profile-disabled'
            : !enabled ? 'disabled'
              : facts?.status === 'unavailable' ? 'missing-cli'
                : applied.registered ? 'registered' : 'not-registered'
        const selected = settings.defaults?.[id]?.model ?? ''
        const catalog = catalogs[id]
        const models = [...new Map((catalog?.models ?? []).map(item => [item.id, item])).values()]
        const configured = selected === '' ? applied?.profileModel : selected
        const toggleModels = configured !== undefined && !models.some(item => item.id === configured)
          ? [...models, { id: configured, name: configured }] : models
        return (
          <div key={id} className={css.manageHarness} role="group" aria-label={t(`harness.${id}`)}>
            <div className={css.manageHeader}>
              <button type="button" className={css.manageDisclosure} aria-expanded={expanded === id} aria-label={t(`harness.${id}`)}
                aria-controls={expanded === id ? `${detailsId}-${id}` : undefined}
                onClick={() => {
                  setExpanded(expanded === id ? undefined : id)
                  if (expanded !== id && lifetime !== undefined && applied?.registered === true && (catalog === undefined || catalog.failed)) {
                    void loadCatalog(id, false, lifetime)
                  }
                }}>
                <Mark svg={GLYPH_CHEVRON} className={css.manageChevron} />
                <Mark svg={harnessIcon(id)} className={css.mark} />
                <span className={css.rowText}>
                  <span className={css.rowTitle}>{t(`harness.${id}`)}</span>
                  <span className={css.rowDesc}>{inspection?.failed ? t('manage.runtimeError')
                    : current === undefined ? t('manage.runtime') : t(`manage.current.${current}`)}</span>
                </span>
              </button>
              <Switch checked={enabled} disabled={disabled || applied?.profileEnabled !== true} label={t(`harness.${id}`)}
                onChange={value => { void model.save({ disabled: { [id]: !value } }) }} />
            </div>
            {expanded !== id ? null : <div id={`${detailsId}-${id}`} className={css.manageDetails}>
              <div className={css.row} aria-busy={inspection?.loading === true || catalog?.loading === true}>
                <div className={css.rowText} role="status">
                  <span className={css.rowTitle}>
                    {t('manage.runtime')}
                  </span>
                  {isAcpHarness(id) ? <p className={css.rowDesc}>{t('manage.acpPermissions')}</p> : null}
                  {inspection?.failed === true ? <p className={css.rowDesc}>{t('manage.runtimeError')}</p> : null}
                  {applied?.transport === undefined ? null : <p className={css.rowDesc}>{t(`manage.transport.${applied.transport}`)}</p>}
                  {facts === undefined ? null : <p className={css.rowDesc}>
                    {t(`manage.runtime.${facts.status}`)}
                    {facts.source === undefined ? null : <> · {t(`manage.source.${facts.source}`)}</>}
                    {facts.version === undefined ? null : <> · <code className={css.mono}>{facts.version}</code></>}
                  </p>}
                  {facts?.executable === undefined ? null : <span className={`${css.rowDesc} ${css.mono}`}>{facts.executable}</span>}
                </div>
                {applied?.registered === true || inspection?.failed === true ? (
                  <button type="button" className={css.textButton}
                    aria-label={`${t(`harness.${id}`)} ${t('manage.check')}`}
                    disabled={lifetime === undefined || inspection?.loading === true || catalog?.loading === true}
                    onClick={() => { if (lifetime !== undefined) void load(id, true, lifetime) }}>{t('manage.check')}</button>
                ) : null}
              </div>
              <div className={css.row}>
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
                    {models.map(item => <option key={item.id} value={item.id} disabled={!modelAvailable(settings, id, item.id)}>{item.name}</option>)}
                    {selected !== '' && !models.some(item => item.id === selected)
                      ? <option value={selected}>{selected}</option> : null}
                  </select>}
                </div>
              </div>
              {modelRows(id, toggleModels)}
            </div>}
          </div>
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
