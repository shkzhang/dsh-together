import { EXTERNAL_HARNESS_IDS, isAcpHarness, isRuntimePathHarness } from '../harness-ids.ts'
/** Per-Harness enablement, native model defaults, and new-conversation memory. */
import { useCallback, useEffect, useId, useRef, useState, type DragEvent } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { resolveAppearance, resolveHarnessOrder, resolveModelOrder } from '../appearance.ts'
import type { ExternalHarnessId, HarnessId, HarnessModelInfo } from '../contracts.ts'
import { isLocalRuntimeEditorHost, type FederatedModelsResult, type FederatedRuntimeStatus, type ModelCatalogRefresh } from '../invocations.ts'
import { harnessAvailable, modelAvailable } from '../selection-availability.ts'
import type { NativeQuota } from '../native-quota.ts'
import { HarnessQuota, type HarnessQuotaLoader, type QuotaStyle } from './HarnessQuota.tsx'
import { GLYPH_CHEVRON } from './glyphs.ts'
import type { DshModelCatalogLoader } from './TeamMembersPanel.tsx'
import { harnessIcon, modelIconFor } from './icons.ts'
import { Mark } from './Mark.tsx'
import type { HarnessSettingsModel } from './settingsState.ts'
import css from './SettingsRows.module.css'

/** The same native model loader used by the conversation selector. */
export type HarnessModelLoader = (harness: string, refresh: ModelCatalogRefresh) => Promise<FederatedModelsResult>

/** Read loaded status or request a local version probe. */
export type HarnessRuntimeLoader = (harness: ExternalHarnessId, probe: boolean) => Promise<FederatedRuntimeStatus>

interface Props extends PropsLocale<'federatedHarness'> {
  readonly model: HarnessSettingsModel
  readonly active: boolean
  readonly loadModels: HarnessModelLoader
  readonly loadQuota: HarnessQuotaLoader
  readonly loadRuntime: HarnessRuntimeLoader
  readonly loadDshModels: DshModelCatalogLoader
}


interface ModelState {
  readonly models: readonly HarnessModelInfo[]
  readonly loading: boolean
  readonly failed: boolean
  readonly source?: FederatedModelsResult['source']
  readonly errorCode?: FederatedModelsResult['errorCode']
}

interface RuntimeState {
  readonly value?: FederatedRuntimeStatus | undefined
  readonly loading: boolean
  readonly failed: boolean
}

function useReorder<Id extends string>(order: readonly Id[], disabled: boolean, t: Props['t'], save: (ids: Id[]) => void) {
  const drag = useRef<Id | undefined>(undefined)
  const [dropPosition, setDropPosition] = useState<{ id: Id; side: 'before' | 'after' }>()

  const finishDrag = () => {
    drag.current = undefined
    setDropPosition(undefined)
  }
  const move = (source: Id, target: Id, side: 'before' | 'after') => {
    if (disabled || source === target || !order.includes(source)) return
    const next = order.filter(id => id !== source)
    const targetIndex = next.indexOf(target)
    if (targetIndex < 0) return
    next.splice(targetIndex + (side === 'after' ? 1 : 0), 0, source)
    if (next.some((id, index) => id !== order[index])) save(next)
  }
  const dropSide = (event: DragEvent<HTMLDivElement>) => {
    const { top, height } = event.currentTarget.getBoundingClientRect()
    return event.clientY < top + height / 2 ? 'before' : 'after'
  }
  const rowProps = (id: Id) => ({
    'data-reorder-drop': dropPosition?.id === id ? dropPosition.side : undefined,
    onDragOver(event: DragEvent<HTMLDivElement>) {
      if (disabled || drag.current === undefined) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      if (drag.current === id) setDropPosition(undefined)
      else {
        const side = dropSide(event)
        setDropPosition(previous => previous?.id === id && previous.side === side ? previous : { id, side })
      }
    },
    onDragLeave(event: DragEvent<HTMLDivElement>) {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
      setDropPosition(previous => previous?.id === id ? undefined : previous)
    },
    onDrop(event: DragEvent<HTMLDivElement>) {
      if (drag.current === undefined) return
      event.preventDefault()
      move(drag.current, id, dropSide(event))
      finishDrag()
    },
  })
  const dragHandle = (id: Id, name: string) => {
    const label = t('manage.reorder').replace('{name}', () => name)
    return <button type="button" className={css.manageDragHandle} draggable={!disabled} title={label} aria-label={label}
      aria-disabled={disabled}
      onDragStart={event => {
        if (disabled) { event.preventDefault(); return }
        drag.current = id
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('text/plain', name)
      }} onDragEnd={finishDrag}
      onKeyDown={event => {
        if (disabled || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
        event.preventDefault()
        const upwards = event.key === 'ArrowUp'
        const neighbor = order[order.indexOf(id) + (upwards ? -1 : 1)]
        if (neighbor !== undefined) move(id, neighbor, upwards ? 'before' : 'after')
      }}><span aria-hidden="true" /></button>
  }
  return { rowProps, dragHandle }
}

interface ModelRowsProps extends Pick<Props, 't' | 'model'> {
  readonly id: HarnessId
  readonly models: readonly HarnessModelInfo[]
  readonly disabled: boolean
}

function ModelRows({ id, models, t, model, disabled }: ModelRowsProps) {
  const { settings } = model
  const stored = settings.appearance?.modelOrder?.[id]
  const ordered = resolveModelOrder(models, stored)
  const ids = ordered.map(item => item.id)
  const { rowProps, dragHandle } = useReorder(ids, disabled, t, next => {
    // Keep saved IDs that a partial catalog no longer advertises.
    const present = new Set(ids)
    const saved = [...next, ...(stored?.filter(modelId => !present.has(modelId)) ?? [])]
    model.save({ appearance: { modelOrder: { [id]: saved } } })
  })
  return ordered.length === 0 ? null : <div className={css.manageModelList}>
    <div className={css.manageModelHeading}>{t('manage.availableModels')}</div>
    {ordered.map(item => (
      <div className={css.manageModelRow} key={item.id} {...rowProps(item.id)}>
        <div className={css.manageModelIdentity}>
          {ordered.length > 1 ? dragHandle(item.id, item.name) : null}
          <Mark className={css.scopeMark} svg={modelIconFor(item, id)} />
          <span className={css.manageModelName}>{item.name}</span>
        </div>
        <Switch className={css.manageModelSwitch} checked={modelAvailable(settings, id, item.id)} disabled={disabled}
          label={`${t(`harness.${id}`)} · ${item.name}${item.name === item.id ? '' : ` · ${item.id}`}`}
          onChange={value => model.save({ modelAvailability: { [id]: { [item.id]: value } } })} />
      </div>
    ))}
  </div>
}

function RuntimePathEditor({ t, label, saved, applied, kind, disabled, failed, save }: {
  readonly t: Props['t']
  readonly label: string
  readonly saved: string
  readonly applied: string
  readonly kind: 'zcode' | 'cursor' | 'cli'
  readonly disabled: boolean
  readonly failed: boolean
  readonly save: (path: string) => void
}) {
  const inputId = useId()
  const [draft, setDraft] = useState(saved)
  const [submitted, setSubmitted] = useState(false)
  const value = draft.trim()
  const invalid = failed && submitted && value !== saved
  const canSave = !disabled && value !== saved
  const submit = () => {
    if (!canSave) return
    setSubmitted(true)
    save(value)
  }
  return <div className={`${css.row} ${css.runtimePathRow}`}>
    <label className={css.rowTitle} htmlFor={inputId}>{t('manage.runtimePath')}</label>
    <div className={css.runtimePathControls}>
      <input id={inputId} type="text" className={`${css.plate} ${css.runtimePathInput}`} value={draft}
        autoComplete="off" spellCheck={false} aria-label={label} aria-describedby={`${inputId}-hint`}
        placeholder={t('manage.runtimePathAuto')} disabled={disabled} aria-invalid={invalid || undefined}
        onChange={event => { setDraft(event.currentTarget.value); setSubmitted(false) }}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); submit() }
        }} />
      <button type="button" className={css.textButton} disabled={!canSave} onClick={submit}>{t('manage.runtimePathSave')}</button>
    </div>
    <p id={`${inputId}-hint`} className={css.rowDesc}>{t(kind === 'zcode' ? 'manage.runtimePathCoreHint' : kind === 'cursor' ? 'manage.runtimePathCursorHint' : 'manage.runtimePathCliHint')}</p>
    {invalid ? <p className={css.rowDesc} role="alert">{t('manage.runtimePathError')}</p> : null}
    {saved !== applied ? <p className={css.rowDesc} role="status">{t('manage.runtimePathRestart')}</p> : null}
  </div>
}

function ManageQuota({ id, active, catalog, loadModels, loadQuota, style, t }: {
  readonly id: ExternalHarnessId
  readonly active: boolean
  readonly catalog: ModelState | undefined
  readonly loadModels: HarnessModelLoader
  readonly loadQuota: HarnessQuotaLoader
  readonly style: QuotaStyle
  readonly t: Props['t']
}) {
  const [quota, setQuota] = useState<NativeQuota>()
  useEffect(() => {
    if (!active || catalog?.loading) return
    let current = true
    void (async () => {
      try {
        let next = await loadQuota(id)
        if (current && next.status === 'not-loaded') {
          await loadModels(id, 'if-stale')
          if (current) next = await loadQuota(id)
        }
        if (current) setQuota(next)
      } catch (error) {
        // A transport failure does not invalidate the last reported quota.
        void error
      }
    })()
    return () => { current = false }
  }, [id, active, catalog, loadModels, loadQuota])
  if (quota?.status !== 'ready') return null
  return <div className={css.manageQuota}><HarnessQuota quota={quota} style={style} t={t} /></div>
}

/**
 * @param props Locale, tab visibility, confirmed settings, and the host catalog, quota, and runtime services.
 * @returns The Harness management controls.
 */
export function HarnessManagePanel({ t, model, active, loadModels, loadQuota, loadRuntime, loadDshModels }: Props) {
  const [catalogs, setCatalogs] = useState<Partial<Record<ExternalHarnessId, ModelState>>>({})
  const [runtimes, setRuntimes] = useState<Partial<Record<ExternalHarnessId, RuntimeState>>>({})
  const [lifetime, setLifetime] = useState<AbortSignal>()
  const [expanded, setExpanded] = useState<ExternalHarnessId | 'dsh'>()
  const detailsId = useId()
  const headingId = `${detailsId}-heading`
  const [dshCatalog, setDshCatalog] = useState<ModelState>()
  const { settings } = model
  const { showQuota, quotaStyle } = resolveAppearance(settings.appearance)
  const disabled = model.loading || model.saving || model.error === 'load'
  const order = resolveHarnessOrder(settings.appearance)
  const { rowProps: cardDrag, dragHandle } = useReorder(order, disabled, t,
    next => model.save({ appearance: { harnessOrder: next } }))

  const loadCatalog = useCallback(async (id: ExternalHarnessId, refresh: boolean, signal: AbortSignal) => {
    setCatalogs(current => ({ ...current, [id]: { models: [], ...current[id], loading: true, failed: false, errorCode: undefined } }))
    try {
      const result = await loadModels(id, refresh)
      if (!result.ok) {
        if (!signal.aborted) setCatalogs(current => ({ ...current, [id]: {
          models: [], ...current[id], loading: false, failed: true, errorCode: result.errorCode,
        } }))
        return
      }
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
    if (status.registered && probe && status.runtime?.status !== 'unavailable') await loadCatalog(id, true, signal)
  }, [loadRuntime, loadCatalog])

  useEffect(() => {
    const controller = new AbortController()
    setLifetime(controller.signal)
    for (const id of EXTERNAL_HARNESS_IDS) void load(id, false, controller.signal)
    return () => { controller.abort() }
  }, [load])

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
    <section className={`${css.rows} ${css.manageList}`} aria-labelledby={headingId}>
      <h3 className={css.manageHeading} id={headingId}>{t('manage.heading')}</h3>
      {order.map(id => {
        if (id === 'dsh') return <div key={id} className={css.manageHarness} role="group" aria-label={t('harness.dsh')} {...cardDrag(id)}>
          <div className={css.manageHeader}>
            {dragHandle(id, t(`harness.${id}`))}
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
            <ModelRows id="dsh" models={dshCatalog?.models ?? []} t={t} model={model} disabled={disabled} />
          </div>}
        </div>
        const inspection = runtimes[id]
        const applied = inspection?.value
        const facts = applied?.runtime
        const enabled = applied?.profileEnabled !== false && (settings.disabled?.[id] === undefined && facts !== undefined
          ? facts.status !== 'unavailable' : harnessAvailable(settings, id))
        const current = applied === undefined ? undefined
          : !applied.profileEnabled ? 'profile-disabled'
            : settings.disabled?.[id] === true ? 'disabled'
              : facts?.status === 'unavailable' ? 'missing-cli'
                : !enabled ? 'disabled'
                  : applied.registered ? 'registered' : 'not-registered'
        const selected = settings.defaults?.[id]?.model ?? ''
        const catalog = catalogs[id]
        const models = [...new Map((catalog?.models ?? []).map(item => [item.id, item])).values()]
        const configured = selected === '' ? applied?.profileModel : selected
        const toggleModels = configured !== undefined && !models.some(item => item.id === configured)
          ? [...models, { id: configured, name: configured }] : models
        return (
          <div key={id} className={css.manageHarness} role="group" aria-label={t(`harness.${id}`)} {...cardDrag(id)}>
            <div className={css.manageHeader}>
              {dragHandle(id, t(`harness.${id}`))}
              <button type="button" className={css.manageDisclosure} aria-expanded={expanded === id} aria-label={t(`harness.${id}`)}
                aria-controls={expanded === id ? `${detailsId}-${id}` : undefined}
                onClick={() => {
                  setExpanded(expanded === id ? undefined : id)
                  if (expanded !== id && lifetime !== undefined && applied?.registered === true && facts?.status !== 'unavailable'
                    && (catalog === undefined || catalog.failed)) {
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
              {showQuota && model.error !== 'load' && applied?.registered === true && facts?.status !== 'unavailable' ? (
                <ManageQuota id={id} active={active} catalog={catalog}
                  loadModels={loadModels} loadQuota={loadQuota} style={quotaStyle} t={t} />
              ) : null}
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
                <button type="button" className={css.textButton}
                  aria-label={`${t(`harness.${id}`)} ${t('manage.check')}`}
                  disabled={applied?.profileEnabled === false || lifetime === undefined || inspection?.loading === true || catalog?.loading === true}
                  onClick={() => { if (lifetime !== undefined) void load(id, true, lifetime) }}>{t('manage.check')}</button>
              </div>
              {isRuntimePathHarness(id) && applied?.runtimePathEditable === true && isLocalRuntimeEditorHost(window.location.hostname) ? (
                <RuntimePathEditor key={settings.runtimePaths?.[id] ?? ''} t={t}
                  label={`${t(`harness.${id}`)} ${t('manage.runtimePath')}`}
                  saved={settings.runtimePaths?.[id] ?? ''} applied={applied.appliedRuntimePath ?? ''}
                  kind={id === 'zcode' || id === 'cursor' ? id : 'cli'} disabled={disabled} failed={model.error === 'save'}
                  save={path => model.save({ runtimePaths: { [id]: path } })} />
              ) : null}
              <div className={css.row}>
                <div className={css.rowText}>
                  <span className={css.rowTitle}>{t('manage.defaultModel')}</span>
                  {catalog?.failed === true ? <p className={css.rowDesc}>{t(catalog.errorCode === 'authentication-required' ? 'manage.modelsAuthRequired' : 'manage.modelsError')}</p> : null}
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
              <ModelRows id={id} models={toggleModels} t={t} model={model} disabled={disabled} />
            </div>}
          </div>
        )
      })}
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
