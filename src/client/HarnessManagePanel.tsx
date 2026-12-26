import { SetupCenter, canPrepare } from './SetupCenter.tsx'
import { isCliHarness } from '../cli-install-contract.ts'
import { CliInstallControl } from './CliInstallControl.tsx'
import { ClaudeRuntimeControl, RuntimeComponentSection, RuntimePathEntry, RuntimeSetupHint, modelCheckMessage, runtimePathNeedsAttention } from './RuntimeComponentSection.tsx'
import { isAntigravityDesktop } from '../antigravity-path.ts'
import { EXTERNAL_HARNESS_IDS, isAcpHarness, isRuntimePathHarness } from '../harness-ids.ts'
/** Per-Harness enablement, native model defaults, and new-conversation memory. */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { resolveAppearance, resolveHarnessOrder, resolveModelOrder } from '../appearance.ts'
import type { ExternalHarnessId, HarnessId, HarnessModelInfo } from '../contracts.ts'
import { isDesktopRuntimeEditor, isLocalRuntimeEditorHost, type FederatedModelsResult, type FederatedRuntimeStatus, type ModelCatalogRefresh } from '../invocations.ts'
import { harnessAvailable, modelAvailable } from '../selection-availability.ts'
import type { NativeQuota } from '../native-quota.ts'
import { HarnessQuota, type HarnessQuotaLoader, type QuotaStyle } from './HarnessQuota.tsx'
import { GLYPH_CHEVRON } from './glyphs.ts'
import type { DshModelCatalogLoader } from './TeamMembersPanel.tsx'
import type { SubscribeNativeCatalog } from './model-catalog-events.ts'
import { harnessIcon, modelIconFor } from './icons.ts'
import { Mark } from './Mark.tsx'
import type { HarnessSettingsModel } from './settingsState.ts'
import { SettingsSubviewLead } from './SettingsSubviewLead.tsx'
import subview from './ExtensionsPanel.module.css'
import css from './SettingsRows.module.css'

/** The same native model loader used by the conversation selector. */
export type HarnessModelLoader = (harness: string, refresh: ModelCatalogRefresh) => Promise<FederatedModelsResult>

/** Read loaded status or request a local version probe. */
export type HarnessRuntimeLoader = (harness: ExternalHarnessId, probe: boolean) => Promise<FederatedRuntimeStatus>

interface Props extends PropsLocale<'federatedHarness'> {
  readonly children: ReactNode
  readonly model: HarnessSettingsModel
  readonly active: boolean
  readonly loadModels: HarnessModelLoader
  readonly loadQuota: HarnessQuotaLoader
  readonly loadRuntime: HarnessRuntimeLoader
  readonly loadDshModels: DshModelCatalogLoader
  readonly subscribeNativeCatalog?: SubscribeNativeCatalog | undefined
}


export interface ModelState {
  readonly checked?: boolean
  readonly invalidated?: boolean
  readonly models: readonly HarnessModelInfo[]
  readonly loading: boolean
  readonly failed: boolean
  readonly source?: FederatedModelsResult['source']
  readonly errorCode?: FederatedModelsResult['errorCode']
}

export interface RuntimeState {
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
        // Only warm a cold directory. Quota reads must never retry a check or replace its error.
        if (current && next.status === 'not-loaded' && !catalog && id !== 'antigravity') {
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
export function HarnessManagePanel({ t, model, active, loadModels, loadQuota, loadRuntime, loadDshModels, subscribeNativeCatalog, children }: Props) {
  const [catalogs, setCatalogs] = useState<Partial<Record<ExternalHarnessId, ModelState>>>({})
  const [runtimes, setRuntimes] = useState<Partial<Record<ExternalHarnessId, RuntimeState>>>({})
  const [lifetime, setLifetime] = useState<AbortSignal>()
  const [expanded, setExpanded] = useState<ExternalHarnessId | 'dsh'>()
  const detailsId = useId()
  const [inGuide, setInGuide] = useState(false)
  const panel = useRef<HTMLElement>(null)
  const pendingFocus = useRef<'navigation' | 'engine' | null>(null)
  const navigate = (guide: boolean, focus: 'navigation' | 'engine' = 'navigation') => {
    pendingFocus.current = focus
    setInGuide(guide)
  }
  useLayoutEffect(() => {
    if (!pendingFocus.current) return
    const selector = pendingFocus.current === 'engine' ? 'button[aria-expanded="true"]' : 'button'
    pendingFocus.current = null
    panel.current?.querySelector<HTMLButtonElement>(selector)?.focus()
  }, [inGuide])
  const [dshCatalog, setDshCatalog] = useState<ModelState>()
  const { settings } = model
  const { showQuota, quotaStyle } = resolveAppearance(settings.appearance)
  const savedPath = useCallback((id: ExternalHarnessId) => id === 'claude'
    ? settings.claudeRuntime?.source === 'custom' ? settings.claudeRuntime.path : ''
    : settings.runtimePaths?.[id] ?? '', [settings.claudeRuntime, settings.runtimePaths])
  const [drafts, setDrafts] = useState<Partial<Record<ExternalHarnessId, { value: string; submitted: boolean } | undefined>>>({})
  const savePath = (id: ExternalHarnessId, value: string) => {
    setDrafts(current => ({ ...current, [id]: { value, submitted: true } }))
    model.save(id === 'claude' ? { claudeRuntime: { source: 'custom', path: value } } : { runtimePaths: { [id]: value } })
  }
  const pathRevision = useRef<Partial<Record<ExternalHarnessId, number>>>({})
  const disabled = model.loading || model.saving || model.error === 'load'
  const order = resolveHarnessOrder(settings.appearance)
  const { rowProps: cardDrag, dragHandle } = useReorder(order, disabled, t,
    next => model.save({ appearance: { harnessOrder: next } }))

  useEffect(() => subscribeNativeCatalog?.(({ harness, result }) => {
    setCatalogs(current => {
      if (result === null) return { ...current, [harness]: { models: [], loading: false, failed: false, invalidated: true } }
      // A background directory cannot supersede an explicit check.
      const previous = current[harness]
      if (previous?.loading || previous?.failed || (previous?.invalidated && result.needsRefresh)) return current
      return { ...current, [harness]: {
        models: result.models ?? [], loading: false, failed: false, source: result.source,
        checked: previous?.checked === true && result.source === 'native' && !result.needsRefresh,
      } }
    })
  }), [subscribeNativeCatalog])

  const loadCatalog = useCallback(async (id: ExternalHarnessId, refresh: boolean, signal: AbortSignal) => {
    const revision = pathRevision.current[id]
    const stale = () => signal.aborted || revision !== pathRevision.current[id]
    setCatalogs(current => ({ ...current, [id]: { models: [], ...current[id], loading: true, failed: false, invalidated: false, errorCode: undefined } }))
    try {
      const result = await loadModels(id, refresh)
      if (!result.ok) {
        if (!stale()) setCatalogs(current => ({ ...current, [id]: {
          models: [], ...current[id], loading: false, failed: true, errorCode: result.errorCode,
        } }))
        return
      }
      if (!stale()) setCatalogs(current => ({
        ...current, [id]: { models: result.models ?? [], loading: false, failed: false, source: result.source, checked: refresh && result.source === 'native' && !result.needsRefresh },
      }))
    } catch (failure: unknown) {
      // Keep the last successful rows and their source when refresh fails.
      if (!stale()) setCatalogs(current => ({ ...current, [id]: { models: [], ...current[id], loading: false, failed: true } }))
    }
  }, [loadModels])

  const load = useCallback(async (id: ExternalHarnessId, probe: boolean, signal: AbortSignal) => {
    const revision = (pathRevision.current[id] ?? 0) + 1
    pathRevision.current[id] = revision
    const stale = () => signal.aborted || revision !== pathRevision.current[id]
    setRuntimes(current => ({ ...current, [id]: { value: current[id]?.value, loading: true, failed: false } }))
    let status: FederatedRuntimeStatus
    try {
      status = await loadRuntime(id, probe)
    } catch (failure: unknown) {
      // A transport failure is not an adapter failure or a change in enablement.
      if (stale()) return
      setRuntimes(current => ({ ...current, [id]: { value: current[id]?.value, loading: false, failed: true } }))
      setCatalogs(current => {
        const previous = current[id]
        return previous?.loading ? { ...current, [id]: { ...previous, loading: false, checked: false } } : current
      })
      return
    }
    if (stale()) return
    setRuntimes(current => ({ ...current, [id]: { value: status, loading: false, failed: false } }))
    if (!probe) return
    void model.refreshDiscovery()
    if (!status.registered || status.runtime?.status === 'unavailable' || status.runtime?.status === 'probe-failed') {
      setCatalogs(current => ({ ...current, [id]: { models: [], loading: false, failed: false, invalidated: true } }))
      return
    }
    await loadCatalog(id, true, signal)
  }, [loadRuntime, loadCatalog, model.refreshDiscovery])

  useEffect(() => {
    const controller = new AbortController()
    setLifetime(controller.signal)
    for (const id of EXTERNAL_HARNESS_IDS) void load(id, false, controller.signal)
    return () => { controller.abort() }
  }, [load])

  const claudeKey = JSON.stringify(settings.claudeRuntime ?? { source: 'sdk' })
  const lastClaudeKey = useRef<string | undefined>(undefined)
  // Only a confirmed write may start the selected executable. Initial settings reads never run it.
  useEffect(() => {
    if (!lifetime || lifetime.aborted || model.loading || model.saving || model.error) return
    const claudeChanged = lastClaudeKey.current !== undefined && lastClaudeKey.current !== claudeKey
    lastClaudeKey.current = claudeKey
    for (const id of EXTERNAL_HARNESS_IDS) {
      const draft = drafts[id]
      const confirmed = draft?.submitted && draft.value === savedPath(id)
      if (!confirmed && !(id === 'claude' && claudeChanged)) continue
      setDrafts(current => ({ ...current, [id]: undefined }))
      setCatalogs(current => ({ ...current, [id]: { models: [], loading: false, failed: false, invalidated: true } }))
      void load(id, !!confirmed, lifetime)
    }
  }, [drafts, savedPath, claudeKey, lifetime, load, model.loading, model.saving, model.error])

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

  const expand = (id: HarnessId) => {
    setExpanded(id)
    if (id === 'dsh') {
      if (!dshCatalog || dshCatalog.failed) void loadDshCatalog()
      return
    }
    const applied = runtimes[id]?.value
    const status = applied?.runtime?.status
    const catalog = catalogs[id]
    if (lifetime && applied?.registered && status !== 'unavailable' && status !== 'probe-failed' && !catalog) {
      void loadCatalog(id, false, lifetime)
    }
  }

  if (inGuide) return <section ref={panel} className={subview.subview} aria-label={t('setup.guide')}>
    <div className={subview.subviewHeader}>
      <SettingsSubviewLead parent={t('settings.tab.general')} backLabel={t('setup.backGeneral')}
        title={t('setup.guide')} onBack={() => navigate(false)} />
    </div>
    <div className={`${subview.subviewBody} ${css.rows} ${css.manageList}`}>
      <SetupCenter t={t} model={model} order={order} runtimes={runtimes} catalogs={{ ...catalogs, dsh: dshCatalog }}
        manage={id => { expand(id); navigate(false, 'engine') }}
        disabled={disabled || !lifetime} probe={id => {
          if (id === 'dsh') void loadDshCatalog()
          else if (lifetime && !lifetime.aborted) void load(id, true, lifetime)
        }} />
    </div>
  </section>

  return <>
    <section ref={panel} className={`${css.rows} ${css.manageList}`} aria-labelledby={`${detailsId}-heading`}>
      <div className={css.manageHeading}>
        <h3 id={`${detailsId}-heading`}>{t('setup.manage')}</h3>
        <Button size="sm" variant="outline" onClick={() => navigate(true)}>{t('setup.guide')}</Button>
      </div>
      {order.map(id => {
        if (id === 'dsh') return <div key={id} className={css.manageHarness} role="group" aria-label={t('harness.dsh')} {...cardDrag(id)}>
          <div className={css.manageHeader}>
            {dragHandle(id, t(`harness.${id}`))}
            <button type="button" className={css.manageDisclosure} aria-expanded={expanded === 'dsh'} aria-label={t('harness.dsh')}
              aria-controls={expanded === 'dsh' ? `${detailsId}-dsh` : undefined}
              onClick={() => expanded === 'dsh' ? setExpanded(undefined) : expand(id)}>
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
        const canInstall = isCliHarness(id) && canPrepare(id, applied, settings)
        const enabled = applied?.profileEnabled !== false && (settings.disabled?.[id] === undefined && facts !== undefined
          ? facts.status !== 'unavailable' : harnessAvailable(settings, id))
        const current = applied === undefined ? undefined
          : !applied.profileEnabled ? 'profile-disabled'
            : settings.disabled?.[id] === true ? 'disabled'
              : facts?.status === 'unavailable' ? canInstall ? 'setup' : 'missing-cli'
                : !enabled ? 'disabled'
                  : applied.registered ? 'registered' : 'not-registered'
        const selected = settings.defaults?.[id]?.model ?? ''
        const catalog = catalogs[id]
        const draft = drafts[id]
        const saved = savedPath(id)
        const edit = { value: draft?.value ?? saved, submitted: !!draft?.submitted,
          change: (value: string) => setDrafts(current => ({ ...current, [id]: { value, submitted: false } })) }
        const path = edit.value.trim()
        const edited = path !== saved
        const desktop = id === 'antigravity' && isAntigravityDesktop(facts?.executable)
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
                onClick={() => expanded === id ? setExpanded(undefined) : expand(id)}>
                <Mark svg={GLYPH_CHEVRON} className={css.manageChevron} />
                <Mark svg={harnessIcon(id)} className={css.mark} />
                <span className={css.rowText}>
                  <span className={css.rowTitle}>{t(`harness.${id}`)}</span>
                  <span className={css.rowDesc}>{inspection?.failed ? t('manage.runtimeError')
                    : facts?.windowsWrapper && applied?.profileEnabled && current !== 'disabled' ? t('manage.wrapperFound')
                    : current === undefined ? t('manage.runtime') : t(`manage.current.${current}`)}</span>
                </span>
              </button>
              {showQuota && !catalog?.invalidated && model.error !== 'load' && applied?.registered === true
                && !inspection?.loading && !inspection?.failed && facts?.status !== 'unavailable' && facts?.status !== 'probe-failed' ? (
                <ManageQuota id={id} active={active} catalog={catalog}
                  loadModels={loadModels} loadQuota={loadQuota} style={quotaStyle} t={t} />
              ) : null}
              <Switch checked={enabled} disabled={disabled || applied?.profileEnabled !== true} label={t(`harness.${id}`)}
                onChange={value => { void model.save({ disabled: { [id]: !value } }) }} />
            </div>
            {expanded !== id ? null : <div id={`${detailsId}-${id}`} className={css.manageDetails}>
              <RuntimeComponentSection t={t} harness={t(`harness.${id}`)} status={applied}
                loading={inspection?.loading === true || catalog?.loading === true} failed={inspection?.failed === true}
                nativePermissions={isAcpHarness(id)}
                checkDisabled={disabled || applied?.profileEnabled === false || lifetime === undefined
                  || (id === 'antigravity' && isAntigravityDesktop(applied?.runtimePathEditable ? path : facts?.executable))
                  || (id === 'claude' && draft !== undefined && path === '')
                  || (!edited && (inspection?.loading === true || catalog?.loading === true))}
                onCheck={() => {
                  if (edited) savePath(id, path)
                  else if (lifetime !== undefined) void load(id, true, lifetime)
                }}>
                {desktop && !applied?.runtimePathEditable && <p className={css.rowDesc} role="alert">{t('manage.agyProfile')}</p>}
                {facts?.windowsWrapper && <p className={css.rowDesc}>{t('manage.wrapperHint')}</p>}
                {id === 'claude' && applied?.runtimePathEditable === true
                  && (isLocalRuntimeEditorHost(window.location.hostname) || isDesktopRuntimeEditor(window.location)) ? (
                  <ClaudeRuntimeControl key={claudeKey} t={t} saved={settings.claudeRuntime} canInstall={applied.cliInstallEnabled === true}
                    missingSdk={facts?.status === 'unavailable' && facts.source === 'sdk'}
                    wrapper={facts?.windowsWrapper === true}
                    edit={edit} editing={!!draft} disabled={disabled} failed={model.error === 'save'}
                    save={claudeRuntime => {
                      if (claudeRuntime.source === 'custom') return savePath(id, claudeRuntime.path)
                      setDrafts(current => ({ ...current, claude: undefined }))
                      model.save({ claudeRuntime })
                    }} />
                ) : null}
                {canInstall ? (
                  <CliInstallControl id={id} t={t} missing={facts?.status === 'unavailable'}
                    disabled={disabled || lifetime === undefined || inspection?.loading === true || catalog?.loading === true}
                    onReady={() => {
                      if (lifetime !== undefined && !lifetime.aborted) {
                        void load(id, true, lifetime)
                      }
                    }} />
                ) : null}
                {isRuntimePathHarness(id) && applied?.runtimePathEditable === true
                  && (isLocalRuntimeEditorHost(window.location.hostname) || isDesktopRuntimeEditor(window.location)) ? (
                  <RuntimePathEntry t={t}
                    label={`${t(`harness.${id}`)} ${t('manage.runtimePath')}`}
                    saved={saved} edit={edit}
                    attention={!canInstall && runtimePathNeedsAttention(settings.runtimePaths?.[id] ?? '', facts?.status)}
                    kind={id === 'zcode' || id === 'cursor' || id === 'antigravity' ? id : 'cli'} disabled={disabled} failed={model.error === 'save'}
                    save={value => savePath(id, value)} />
                ) : null}
                {applied?.profileEnabled && facts && facts.status !== 'unavailable' && facts.status !== 'probe-failed' ? <RuntimeSetupHint t={t} id={id}
                  needsAuth={catalog?.errorCode === 'authentication-required'} /> : null}
              </RuntimeComponentSection>
              <div className={css.row}>
                <div className={css.rowText}>
                  <span className={css.rowTitle}>{t('manage.defaultModel')}</span>
                  {catalog?.failed === true && (catalog.errorCode !== 'authentication-required' || !facts || facts.status === 'unavailable') ? <p className={css.rowDesc} role="alert">{t(modelCheckMessage(catalog.errorCode))}</p> : null}
                  {catalog && !catalog.loading && !catalog.failed && !catalog.invalidated && models.length === 0 ? <p className={css.rowDesc}>{t('catalog.empty')}</p> : null}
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
      <div className={css.sectionGroup}>
        <div className={css.sectionHeader}>
          <h3 className={css.sectionTitle}>{t('manage.memory.title')}</h3>
        </div>
        <div className={css.sectionCard}>
          <div className={css.row}>
            <div className={css.rowText}>
              <span className={css.rowTitle}>{t('manage.memory.rowTitle')}</span>
              <span className={css.rowDesc}>{t('manage.memory.rowDesc')}</span>
            </div>
            <Switch checked={settings.rememberSelection !== false} disabled={disabled}
              label={t('manage.memory.rowTitle')}
              onChange={value => { void model.save({ rememberSelection: value }) }} />
          </div>
        </div>
      </div>
    </section>
    {children}
  </>
}
