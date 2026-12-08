/**
 * Composer Harness seat: one chip showing the active Harness mark, model, and
 * reasoning effort. The card's top row switches Harness by icon and its body
 * lists that Harness's models, each with an inline effort slider that matches
 * the effort levels the model itself advertises.
 * @module dsh-federated-harness/client/HarnessSelector
 */

import {
  useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type PointerEvent as ReactPointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { IconRefreshOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { ModelSelection, RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { FederatedHarnessProjection } from '../projection.ts'
import type { RemoteBridgeSettings } from '../remote-bridge.ts'
import type { FederatedModelsResult, ModelCatalogRefresh } from '../invocations.ts'
import type { HarnessId, HarnessModelInfo, HarnessReasoningEffort } from '../contracts.ts'
import { BRIDGE_SETTINGS_ROUTE } from '../invocations.ts'
import { isAcpHarness } from '../harness-ids.ts'
import { harnessAvailable, modelAvailable, type SelectionAvailability } from '../selection-availability.ts'
import { HARNESS_SETTINGS_CHANGED } from './settingsState.ts'
import { harnessIcon, modelIconFor } from './icons.ts'
import { seatRoute } from './decisions.ts'
import { Mark } from './Mark.tsx'
import { HarnessModelMark } from './HarnessModelMark.tsx'
import type { NativeQuota } from '../native-quota.ts'
import type { SubscribeNativeCatalog } from './model-catalog-events.ts'
import { resolveAppearance, resolveHarnessOrder, resolveModelOrder } from '../appearance.ts'
import { HarnessQuota, type HarnessQuotaLoader } from './HarnessQuota.tsx'
import { modelInsightFitsBeside, useModelInsightPreview } from './ModelInsightCard.tsx'
import { ModelMenuOptions, type ModelMenuOptionsHost } from './ModelMenuOptions.tsx'
import css from './HarnessSelector.module.css'

/** Keys that move a range input's value. */
const SLIDER_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'])

/** Interval and bound for re-reading quota while the Host reports a running probe. */
const QUOTA_RETRY_MS = 1_500
const QUOTA_RETRY_LIMIT = 40

/** Services and Remote callbacks injected by the plugin's client half. */
/** The alpha.2 selection contract returns failures in a result envelope;
 * surface them through the same error strip thrown failures use. */
function assertSelectionOk(result: RemoteResult<void>): void {
  if (result.ok) return
  throw new Error(result.error.message)
}

export interface HarnessSelectorInjected {
  readonly directory: {
    store: { getSnapshot(): ModelDirectoryState; subscribe(listener: () => void): () => void }
    load(): Promise<ModelDirectoryState>
    select(selection: ModelSelection): Promise<RemoteResult<void>>
  }
  readonly loadQuota?: HarnessQuotaLoader
  readonly peekModels?: (harness: string) => FederatedModelsResult | undefined
  readonly subscribeNativeCatalog?: SubscribeNativeCatalog
  readonly refreshDshModels?: () => Promise<ModelDirectoryState['groups']>
  readonly command: (line: string) => Promise<boolean>
  readonly loadModels: (harness: string, refresh: ModelCatalogRefresh) => Promise<FederatedModelsResult>
  /** Last-used effort per `<harness>/<model-id>`; shown on sliders and applied on click. */
  readonly modelEfforts: Readonly<Record<string, string>>
  /** Optional reader for official `conversation.input.model.options` entries (e.g. Agent Teams toggle). */
  readonly modelOptions?: ModelMenuOptionsHost | undefined
}

/** Runtime props, injected face, and the plugin's locale dictionaries. */
export type HarnessSelectorProps =
  PropsRuntime<'conversation.input.model'>
  & InjectFace<HarnessSelectorInjected>
  & PropsLocale<'federatedHarness'>

type PickerPreferences = SelectionAvailability & Pick<RemoteBridgeSettings, 'defaults' | 'appearance'>

type ExternalHarness = Exclude<HarnessId, 'dsh'>

interface PickerModel extends HarnessModelInfo {
  readonly provider?: { readonly id: string; readonly name: string }
}

function insightIdentity(model: PickerModel, harness: HarnessId) {
  // ZCode exposes a provider-qualified picker ID and the raw request ID as its label.
  return { id: model.id, resolvedModel: model.resolvedModel
    ?? (harness === 'zcode' && model.providerId !== undefined ? model.name : undefined) }
}

function matchesPickerModel(model: PickerModel, id: string | undefined, provider: string | undefined): boolean {
  return matchesModel(model, id) && model.provider?.id === provider
}

interface CatalogState {
  readonly status: 'loading' | 'ready' | 'error'
  readonly models: readonly HarnessModelInfo[]
  readonly error?: string
}

const MEASURE_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }
const EFFORT_THUMB_SIZE = 13
const EFFORT_TRACK_STYLE = { '--effort-thumb-size': `${EFFORT_THUMB_SIZE}px` } as CSSProperties

const EFFORT_KEYS: Record<string, string> = {
  low: 'effort.low',
  medium: 'effort.medium',
  high: 'effort.high',
  xhigh: 'effort.xhigh',
  max: 'effort.max',
  ultra: 'effort.ultra',
}

function harnessLabel(id: HarnessId, t: HarnessSelectorProps['t']): string {
  return t(`harness.${id}` as never)
}

function effortLabel(id: string, t: HarnessSelectorProps['t']): string {
  const key = EFFORT_KEYS[id]
  return key === undefined ? id : t(key as never)
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/** Whether two labels are the same words once case and punctuation are ignored. */
function sameLabel(left: string, right: string): boolean {
  const fold = (value: string): string => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  return fold(left) === fold(right)
}

/**
 * Preview the level under the pointer without moving the slider's value.
 * Completing a drag or keyboard change commits both the model and level.
 */
function EffortSlider(
  { levels, value, disabled, onCommit, label }: {
    readonly levels: readonly HarnessReasoningEffort[]
    readonly value: string | undefined
    readonly disabled: boolean
    readonly onCommit: (effort: string) => void
    readonly label: string
  },
) {
  const selected = Math.max(0, levels.findIndex(level => level.id === value))
  const [index, setIndex] = useState(selected)
  const [dragging, setDragging] = useState(false)
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  // A drag owns the thumb until it is released; otherwise the committed level
  // from the projection decides where it rests.
  useEffect(() => { if (!dragging) setIndex(selected) }, [selected, dragging])
  const level = levels[index]
  const preview = !disabled && !dragging && hoverIndex !== null ? levels[hoverIndex] : undefined
  const previewAt = (event: ReactPointerEvent<HTMLSpanElement>): void => {
    if (disabled || dragging || event.pointerType !== 'mouse' || event.buttons !== 0) return
    const track = event.currentTarget.getBoundingClientRect()
    const travel = track.width - EFFORT_THUMB_SIZE
    if (travel <= 0) return
    const offset = event.clientX - track.left - EFFORT_THUMB_SIZE / 2
    setHoverIndex(Math.round(Math.min(1, Math.max(0, offset / travel)) * (levels.length - 1)))
  }
  // Releasing the thumb (or a key) commits even when the level did not move:
  // clicking the displayed level is how the user selects that model+level
  // pair, and re-applying the pair is an idempotent /harness command.
  const commit = (): void => {
    if (level !== undefined) onCommit(level.id)
  }
  return (
    <span className={css.slider}>
      <span className={css.effortName} data-previewing={preview !== undefined || dragging} aria-hidden="true">
        {preview?.name ?? level?.name ?? ''}
      </span>
      <span
        className={css.track}
        style={EFFORT_TRACK_STYLE}
        onPointerEnter={previewAt}
        onPointerMove={previewAt}
        onPointerLeave={() => setHoverIndex(null)}
      >
        <input
          type="range"
          className={css.range}
          min={0}
          max={Math.max(0, levels.length - 1)}
          step={1}
          value={index}
          disabled={disabled || levels.length < 2}
          aria-label={label}
          aria-valuetext={level?.name}
          onChange={event => setIndex(Number(event.target.value))}
          onPointerDown={() => {
            setHoverIndex(null)
            setDragging(true)
          }}
          onPointerUp={() => {
            setDragging(false)
            commit()
          }}
          onPointerCancel={() => setDragging(false)}
          onBlur={() => setDragging(false)}
          onKeyUp={event => {
            // Every key a range input steps with applies the level it lands on.
            if (!SLIDER_KEYS.has(event.key)) return
            commit()
          }}
        />
        <span className={css.ticks} aria-hidden>
          {levels.map((candidate, position) => (
            <span
              key={candidate.id}
              className={css.tick}
              data-on={position <= index}
              data-preview={candidate === preview}
            />
          ))}
        </span>
      </span>
    </span>
  )
}

function aliasEffort(model: HarnessModelInfo | undefined, id: string | undefined): string | undefined {
  return model?.reasoningModelAliases?.find(alias => alias.id === id)?.effort
}

function matchesModel(model: HarnessModelInfo, id: string | undefined): boolean {
  return model.id === id || aliasEffort(model, id) !== undefined
}

function levelAvailable(settings: SelectionAvailability, harness: HarnessId, model: HarnessModelInfo, effort: string): boolean {
  const alias = model.reasoningModelAliases?.find(candidate => candidate.effort === effort)
  return alias === undefined || modelAvailable(settings, harness, alias.id)
}

/**
 * Render the composer Harness seat.
 * @param props - runtime session seat, injected directory/command/Remote access, and locale.
 * @returns the trigger chip and, while open, the model card.
 */
export function HarnessSelector(
  { locked, sessionId, useProjection, directory, command, loadModels, loadQuota, peekModels, subscribeNativeCatalog, refreshDshModels, modelEfforts, modelOptions, t, ...runtime }: HarnessSelectorProps,
) {
  const projection = useProjection('federatedHarness') as FederatedHarnessProjection | undefined
  const [directoryState, setDirectoryState] = useState<ModelDirectoryState>(() => directory.store.getSnapshot())
  const [dshRefresh, setDshRefresh] = useState<{ base: ModelDirectoryState['groups']; groups: ModelDirectoryState['groups'] }>()
  const [dshRefreshing, setDshRefreshing] = useState(false)
  const [open, setOpen] = useState(false)
  const [availability, setAvailability] = useState<PickerPreferences>({})
  const { pickerLayout, quotaStyle, showQuota, showModelInsights, modelInsightLayout } = resolveAppearance(availability.appearance)
  const [preferencesReady, setPreferencesReady] = useState(false)
  const [previewHarness, setPreviewHarness] = useState<HarnessId | undefined>(undefined)
  const [catalogs, setCatalogs] = useState<Partial<Record<ExternalHarness, CatalogState>>>({})
  const [quota, setQuota] = useState<{ harness: HarnessId; value: NativeQuota }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => directory.store.subscribe(() => setDirectoryState(directory.store.getSnapshot())), [directory])
  useEffect(() => subscribeNativeCatalog?.(({ harness, result }) => {
    setCatalogs(current => ({ ...current, [harness]: { status: 'ready', models: result.models ?? [] } }))
  }), [subscribeNativeCatalog])

  const selected = projection?.selected ?? { harness: 'dsh' as const, mode: 'default' as const }
  const providers = projection?.providers ?? []
  const harnesses = useMemo<readonly HarnessId[]>(
    () => resolveHarnessOrder(availability.appearance).filter(id => id === 'dsh'
      || (harnessAvailable(availability, id) && providers.some(provider => provider.id === id))),
    [providers, availability],
  )
  const shown = seatRoute(selected, open, {
    ...(previewHarness === undefined ? {} : { harness: previewHarness }),
  })
  const activeHarness = open && !harnesses.includes(shown.harness) ? 'dsh' : shown.harness
  const external = activeHarness === 'dsh'
    ? undefined
    : providers.find(provider => provider.id === activeHarness)
  const catalog = activeHarness === 'dsh' ? undefined : catalogs[activeHarness]
  const dshGroups = dshRefresh !== undefined && dshRefresh.base === directoryState.groups ? dshRefresh.groups : directoryState.groups
  const dshModels = useMemo<readonly PickerModel[]>(
    () => dshGroups.flatMap(group => group.models.map(model => ({
      id: model.id,
      name: model.name,
      provider: { id: group.id, name: group.name || group.id },
      ...(model.reasoning === undefined ? {} : {
        reasoningEfforts: model.reasoning.efforts.map(effort => ({ id: effort.id, name: effort.name })),
        ...(model.reasoning.defaultEffort === undefined
          ? {}
          : { defaultReasoningEffort: model.reasoning.defaultEffort }),
      }),
    }))),
    [dshGroups],
  )
  const committedExternal = selected.harness === 'dsh'
    ? undefined
    : providers.find(provider => provider.id === selected.harness)
  const committedCatalog = selected.harness === 'dsh' ? undefined : catalogs[selected.harness]
  const committedModels: readonly PickerModel[] = selected.harness === 'dsh'
    ? dshModels
    : committedCatalog?.models ?? committedExternal?.models ?? []
  const committedModel = selected.harness === 'dsh'
    ? directoryState.current?.model
    : selected.model ?? committedExternal?.defaultModel ?? committedModels[0]?.id
  const committedProvider = selected.harness === 'dsh' ? directoryState.current?.provider : undefined
  const committedModelInfo = committedModels.find(model => matchesPickerModel(model, committedModel, committedProvider))
  const committedEffort = (selected.harness === 'dsh'
    ? directoryState.current?.reasoningEffort
    : selected.effort) ?? aliasEffort(committedModelInfo, committedModel) ?? committedModelInfo?.defaultReasoningEffort
  const catalogModels: readonly PickerModel[] = activeHarness === 'dsh' ? dshModels : catalog?.models ?? external?.models ?? []
  const configuredModel = activeHarness === 'dsh' ? undefined : availability.defaults?.[activeHarness]?.model ?? external?.defaultModel
  const offered = configuredModel !== undefined && !catalogModels.some(item => matchesModel(item, configuredModel))
    ? [...catalogModels, { id: configuredModel, name: configuredModel }] : catalogModels
  const visibleModels = offered.filter(item => modelAvailable(availability, activeHarness, item.id)
    && (!item.reasoningEfforts?.length || item.reasoningEfforts.some(level => levelAvailable(availability, activeHarness, item, level.id))))
  const models = resolveModelOrder(visibleModels, availability.appearance?.modelOrder?.[activeHarness])
  const insightModels = useMemo(() => models.map(model => insightIdentity(model, activeHarness)), [models, activeHarness])
  // Cost comparisons span every offered Harness, using whichever catalog the picker already holds.
  const supportedModels = useMemo(() => harnesses.flatMap(id => {
    if (id === 'dsh') return dshModels.map(model => insightIdentity(model, id))
    const cached = peekModels?.(id)
    const list = catalogs[id]?.models ?? (cached?.ok === true ? cached.models : undefined)
      ?? providers.find(provider => provider.id === id)?.models ?? []
    return list.map(model => insightIdentity(model, id))
  }), [harnesses, dshModels, catalogs, providers, peekModels])
  const insight = useModelInsightPreview({
    scope: JSON.stringify([sessionId, activeHarness]), enabled: open && preferencesReady && showModelInsights,
    layout: modelInsightLayout, anchor: menuRef, t, models: insightModels, supported: supportedModels,
  })
  // Aliases that resolve to one wire model repeat a display name; those rows
  // carry their selectable id so the duplicated names stay distinguishable.
  const repeatedNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const model of models) counts.set(model.name, (counts.get(model.name) ?? 0) + 1)
    return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name))
  }, [models])
  const previewModel = activeHarness === 'dsh'
    ? directoryState.current?.model
    : selected.harness === activeHarness
      ? selected.model ?? external?.defaultModel ?? visibleModels[0]?.id
      : visibleModels.some(item => matchesModel(item, configuredModel)) ? configuredModel : visibleModels[0]?.id
  const previewProvider = activeHarness === 'dsh' ? directoryState.current?.provider : undefined
  const previewModelInfo = models.find(model => matchesPickerModel(model, previewModel, previewProvider))
  // A selection omits the effort when the user never chose one; the knob then
  // shows the level the model itself would default to, which is what the Host
  // applies on the next request.
  const previewEffort = (activeHarness === 'dsh'
    ? directoryState.current?.reasoningEffort
    : selected.harness === activeHarness ? selected.effort : undefined) ?? aliasEffort(previewModelInfo, previewModel) ?? previewModelInfo?.defaultReasoningEffort
  const currentName = committedModelInfo?.name ?? committedModel

  const loadCatalog = async (harness: HarnessId, refresh: boolean): Promise<void> => {
    if (harness === 'dsh') {
      try {
        if (refresh && refreshDshModels !== undefined) {
          setDshRefreshing(true)
          setError(null)
          const groups = await refreshDshModels()
          setDshRefresh({ base: directory.store.getSnapshot().groups, groups })
        } else if (directoryState.status !== 'ready') {
          setDirectoryState(await directory.load())
        }
      } catch (reason: unknown) {
        setError(errorText(reason))
      } finally {
        if (refresh) setDshRefreshing(false)
      }
      return
    }
    const cached = peekModels?.(harness)
    const showCached = !refresh && cached?.ok === true
    if (refresh || catalogs[harness] === undefined && !showCached) {
      setCatalogs(previous => ({
        ...previous,
        [harness]: { status: 'loading', models: previous[harness]?.models ?? cached?.models ?? [] },
      }))
    } else if (peekModels === undefined && catalogs[harness]?.status === 'ready') {
      return
    }
    let result: FederatedModelsResult
    try {
      result = showCached ? cached : await loadModels(harness, refresh)
      if (!result.ok) throw new Error(result.error ?? t('catalog.error'))
      setCatalogs(previous => showCached && previous[harness]?.models === result.models
        ? previous : { ...previous, [harness]: { status: 'ready', models: result.models ?? [] } })
    } catch (reason: unknown) {
      setCatalogs(previous => ({
        ...previous,
        [harness]: {
          status: 'error',
          models: previous[harness]?.models ?? [],
          error: errorText(reason),
        },
      }))
      return
    }
    if (!result.needsRefresh) return
    try {
      const updated = await loadModels(harness, 'if-stale')
      if (updated.ok) setCatalogs(previous => previous[harness]?.status === 'ready' && previous[harness]?.models === result.models
        ? { ...previous, [harness]: { status: 'ready', models: updated.models ?? [] } } : previous)
    } catch (reason: unknown) {
      // A transport failure during background refresh leaves the restored rows usable.
      void reason
    }
  }

  useEffect(() => {
    if (!open || !preferencesReady) return
    void loadCatalog(activeHarness, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeHarness, preferencesReady])

  useEffect(() => {
    if (!open || !preferencesReady || !showQuota || activeHarness === 'dsh' || loadQuota === undefined) return
    let current = true
    let timer: number | undefined
    let attempts = 0
    // The Host answers with the previous result while a probe runs; ask again until it settles.
    const read = (): void => {
      void loadQuota(activeHarness).then(value => {
        if (!current) return
        setQuota({ harness: activeHarness, value })
        if ('refreshing' in value && value.refreshing === true && ++attempts < QUOTA_RETRY_LIMIT) {
          timer = window.setTimeout(read, QUOTA_RETRY_MS)
        }
      }, () => {
        if (current) setQuota({ harness: activeHarness, value: { status: 'unavailable' } })
      })
    }
    read()
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [open, preferencesReady, showQuota, activeHarness, catalog, loadQuota])

  useEffect(() => {
    const controller = new AbortController()
    const update = (event: Event) => {
      if (!(event instanceof CustomEvent)) return
      controller.abort()
      setAvailability(event.detail as PickerPreferences)
      setPreferencesReady(true)
    }
    window.addEventListener(HARNESS_SETTINGS_CHANGED, update)
    if (open) void (async () => {
      try {
        const response = await fetch(BRIDGE_SETTINGS_ROUTE, { signal: controller.signal })
        if (!response.ok) return
        const body = await response.json() as { settings: PickerPreferences }
        if (!controller.signal.aborted) setAvailability(body.settings)
      } catch (error) {
        // Keep the last confirmed policy when the settings route is unavailable.
      } finally {
        if (!controller.signal.aborted) setPreferencesReady(true)
      }
    })()
    return () => {
      controller.abort()
      window.removeEventListener(HARNESS_SETTINGS_CHANGED, update)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const trigger = triggerRef.current
    const menu = menuRef.current
    if (trigger === null || menu === null) return
    const position = () => {
      const rect = trigger.getBoundingClientRect()
      const width = menu.offsetWidth
      // The tab and gap widths match the CSS. Balance the row sizes before
      // measuring the menu's height so a lone tab cannot spill to a new row.
      if (width > 0 && harnesses.length > 0 && pickerLayout === 'stacked') {
        const capacity = Math.max(1, Math.floor((width - 20 + 4) / 40))
        const columns = Math.ceil(harnesses.length / Math.ceil(harnesses.length / capacity))
        menu.style.setProperty('--harness-row-width', `${columns * 40 - 4}px`)
      }
      const centered = rect.left + (rect.width - width) / 2
      const left = Math.min(Math.max(8, centered), Math.max(8, window.innerWidth - width - 8))
      // Reserve room without moving the picker once a user starts hovering,
      // unless the information card fits beside the picker.
      const clearance = window.getComputedStyle(document.documentElement).getPropertyValue('--dsh-frame-top-clearance')
      const safeTop = Math.max(8, Number.parseFloat(clearance) || 0)
      const availableAbove = rect.top - safeTop - 8
      const beside = modelInsightFitsBeside({ left, right: left + width }, window.innerWidth)
      if (showModelInsights && !beside && availableAbove >= 246) {
        const reserved = Math.min(182, availableAbove - 174)
        menu.style.setProperty('--picker-height-cap', `${availableAbove - reserved}px`)
      } else {
        menu.style.removeProperty('--picker-height-cap')
      }
      const height = menu.offsetHeight
      const above = rect.top - height - 8
      const top = above >= safeTop
        ? above
        : Math.min(rect.bottom + 8, Math.max(8, window.innerHeight - height - 8))
      menu.style.left = `${left}px`
      menu.style.top = `${top}px`
      menu.style.visibility = 'visible'
    }
    position()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(position)
    observer?.observe(menu)
    window.addEventListener('resize', position)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', position)
    }
  }, [open, catalog, activeHarness, availability, directoryState, preferencesReady, harnesses.length, pickerLayout, showModelInsights])

  useEffect(() => {
    if (!open) return
    const onMouseDown = (event: MouseEvent): void => {
      const target = event.target as Node
      if (triggerRef.current?.contains(target) === true || menuRef.current?.contains(target) === true
        || (target instanceof Element && target.closest('[data-together-quota-details], [data-model-insight], [role="tooltip"]') !== null)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  if (sessionId === undefined) return null

  const run = async (line: string): Promise<boolean> => {
    setBusy(true)
    setError(null)
    try {
      if (!await command(line)) throw new Error(t('error.select'))
      return true
    } catch (reason: unknown) {
      setError(errorText(reason))
      return false
    } finally {
      setBusy(false)
    }
  }

  const chooseHarness = (harness: HarnessId): void => {
    if (harness === activeHarness) return
    setError(null)
    setPreviewHarness(harness)
  }

  const chooseModel = (model: PickerModel): void => {
    insight.clear()
    // The row the user clicks is the row they see: the active row's displayed
    // level is the level to commit, not the model's default — otherwise
    // re-selecting a highlighted low row would silently become medium. For a
    // non-active row the last-used effort for this model wins over the
    // model's own default, so a remembered "max" follows the user back.
    const remembered = modelEfforts[`${activeHarness}/${model.id}`]
    const preferred = (matchesPickerModel(model, previewModel, previewProvider) ? previewEffort : undefined)
      ?? remembered
      ?? model.defaultReasoningEffort
      ?? (isAcpHarness(activeHarness) ? undefined : model.reasoningEfforts?.[0]?.id)
    const allowed = model.reasoningEfforts?.filter(level => levelAvailable(availability, activeHarness, model, level.id))
    const hasHiddenLevel = allowed?.length !== model.reasoningEfforts?.length
    const effort = preferred === undefined
      ? hasHiddenLevel ? allowed?.[0]?.id : undefined
      : levelAvailable(availability, activeHarness, model, preferred) ? preferred : allowed?.[0]?.id
    if (activeHarness === 'dsh') {
      const provider = model.provider?.id
      void (async () => {
        setBusy(true)
        setError(null)
        try {
          if (provider !== undefined) {
            assertSelectionOk(await directory.select({
              provider,
              model: model.id,
              ...(effort === undefined ? {} : { reasoningEffort: effort }),
            }))
          }
          if (!await command('/harness dsh')) throw new Error(t('error.select'))
        } catch (reason: unknown) {
          setError(errorText(reason))
        } finally {
          setBusy(false)
        }
      })()
      return
    }
    void (async () => {
      const fixedEffort = activeHarness === 'cursor' && !model.reasoningEfforts?.length
      const suffix = effort === undefined || fixedEffort ? (isAcpHarness(activeHarness) ? ' @native' : '') : ` ${effort}`
      // An unpreviewed mode stays unnamed: the server keeps the session's mode,
      // and the remembered default stops tracking a mode the user never chose.
      await run(`/harness ${activeHarness} ${model.id}${suffix}`)
    })()
  }

  const chooseEffort = (model: PickerModel, effort: string): void => {
    insight.clear()
    if (activeHarness === 'dsh') {
      const provider = model.provider?.id
      void (async () => {
        setBusy(true)
        setError(null)
        try {
          if (provider !== undefined) {
            assertSelectionOk(await directory.select({ provider, model: model.id, reasoningEffort: effort }))
          }
          await command('/harness dsh')
        } catch (reason: unknown) {
          setError(errorText(reason))
        } finally {
          setBusy(false)
        }
      })()
      return
    }
    void run(`/harness ${activeHarness} ${model.id} ${effort}`)
  }

  const status = activeHarness === 'dsh' ? (dshRefreshing ? 'loading' : directoryState.status) : catalog?.status

  const activeQuota = showQuota && quota?.harness === activeHarness && loadQuota !== undefined ? quota.value : undefined
  const quotaHint = activeQuota?.status === 'unavailable' && activeQuota.reason !== undefined
    ? t(`quota.${activeQuota.reason}`)
    : activeQuota === undefined || activeQuota.status === 'ready' ? undefined : t(`quota.${activeQuota.status}`)
  const refreshing = status === 'loading'
  const refreshLabel = t('menu.refresh')

  return (
    <div className={css.root}>
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        aria-label={t('trigger.aria')}
        disabled={locked || projection === undefined || busy}
        onClick={() => {
          if (open) {
            setOpen(false)
            return
          }
          // A fresh interaction previews nothing: absent previews render the
          // committed route (seatRoute), and the commit command stays
          // mode-less — re-seeding the current mode here made every model pick
          // re-cement an inherited or remembered mode as the new-conversation
          // default.
          setPreviewHarness(undefined)
          setOpen(true)
        }}
      >
        <HarnessModelMark
          harness={selected.harness}
          model={committedModel}
          modelName={committedModelInfo?.name}
        />
        <span className={css.triggerLabel}>{currentName ?? t('model.none')}</span>
        {committedEffort === undefined
          ? null
          : <span className={css.triggerEffort}>{effortLabel(committedEffort, t)}</span>}
        <span className={css.chevron} aria-hidden>⌄</span>
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          className={css.menu}
          style={MEASURE_STYLE}
          data-picker-layout={pickerLayout}
          role="dialog"
          aria-label={t('menu.title')}
        >
          <div className={css.pickerBody}>
            <div className={css.harnessPane}>
              <div className={css.harnessRow} role="tablist" aria-label={t('menu.harness')} aria-orientation={pickerLayout === 'sidebar' ? 'vertical' : 'horizontal'}>
                {(preferencesReady ? harnesses : []).map(id => {
                  const label = harnessLabel(id, t)
                  return (
                    <Tooltip key={id} label={label} side={pickerLayout === 'sidebar' ? 'right' : 'top'} portal>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={id === activeHarness}
                        aria-label={label}
                        className={css.harnessTab}
                        data-active={id === activeHarness}
                        disabled={busy}
                        onClick={() => chooseHarness(id)}
                      >
                        <Mark svg={harnessIcon(id)} className={css.harnessMark} />
                      </button>
                    </Tooltip>
                  )
                })}
              </div>
            </div>
            <div className={css.modelPane}>
              {error === null ? null : <div className={css.error} role="status">{error}</div>}
              {catalog?.status !== 'error' ? null : (
                <div className={css.error} role="status">{catalog.error ?? t('catalog.error')}</div>
              )}
              <div className={css.list} onScroll={insight.clear}>
                {!preferencesReady || (models.length === 0 && status === 'loading')
                  ? <div className={css.status} role="status">{t('catalog.loading')}</div>
                  : models.length === 0 && status !== 'error'
                  ? isAcpHarness(activeHarness) && offered.length === 0 && status === 'ready'
                    ? <button type="button" className={css.modelButton} disabled={busy}
                      onClick={() => { void run(`/harness ${activeHarness} @native @native`).then(ok => { if (ok) setOpen(false) }) }}>{t('manage.modelNative')}</button>
                    : <div className={css.status}>{t('catalog.empty')}</div>
                  : models.map(model => {
                    const levels = (model.reasoningEfforts ?? []).filter(level => levelAvailable(availability, activeHarness, model, level.id))
                    const active = matchesPickerModel(model, previewModel, previewProvider)
                    const providerLabel = dshGroups.length > 1 ? model.provider?.name : undefined
                    const candidate = providerLabel ?? (repeatedNames.has(model.name)
                      ? model.id
                      : model.description ?? model.resolvedModel)
                    // A meta line repeating the display name tells the user nothing.
                    const meta = candidate !== undefined && (providerLabel !== undefined || !sameLabel(candidate, model.name))
                      ? candidate
                      : undefined
                    const key = model.provider === undefined ? model.id : JSON.stringify([model.provider.id, model.id])
                    const icon = modelIconFor(model, activeHarness)
                    const preview = () => insight.preview(key, {
                      ...insightIdentity(model, activeHarness), name: model.name, icon,
                    })
                    return (
                      <div key={key} className={css.modelRow} data-active={active}
                        onPointerEnter={event => { if (event.pointerType === 'mouse' && event.buttons === 0 && !busy) preview() }}
                        onPointerLeave={insight.leave} onPointerDown={insight.clear}>
                        <button
                          type="button"
                          className={css.modelButton}
                          data-model-id={model.id}
                          title={showModelInsights ? undefined : model.id}
                          aria-describedby={insight.describedKey === key ? insight.id : undefined}
                          disabled={busy}
                          onFocus={event => { if (event.currentTarget.matches(':focus-visible')) preview() }}
                          onBlur={insight.clear}
                          onKeyDown={event => {
                            if (insight.describedKey !== key || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
                            event.preventDefault()
                            insight.cycleMetric(event.key === 'ArrowRight' ? 1 : -1)
                          }}
                          onClick={() => chooseModel(model)}
                        >
                          <Mark svg={icon} className={css.modelMark} />
                          <span className={css.modelCopy}>
                            <span className={css.modelName}>{model.name}</span>
                            {meta === undefined ? null : <span className={css.modelMeta}>{meta}</span>}
                          </span>
                        </button>
                        {levels.length < 2 ? (activeHarness === 'cursor' && model.defaultReasoningEffort !== undefined
                          ? <span className={css.effortName}>{effortLabel(model.defaultReasoningEffort, t)}</span> : null) : (
                          <EffortSlider
                            levels={levels}
                            label={t('menu.effort')}
                            value={active
                              ? previewEffort
                              : modelEfforts[`${activeHarness}/${model.id}`] ?? model.defaultReasoningEffort}
                            disabled={busy}
                            onCommit={effort => chooseEffort(model, effort)}
                          />
                        )}
                      </div>
                    )
                  })}
              </div>
            </div>
          </div>
          {modelOptions === undefined ? null : (
            <div className={css.options}>
              <ModelMenuOptions
                host={modelOptions}
                sessionId={String(sessionId)}
                runtime={{ ...runtime, useProjection }}
                owner={{
                  locked: locked || busy,
                  dismiss: () => {
                    insight.clear()
                    setOpen(false)
                    triggerRef.current?.focus()
                  },
                  reportFailure: message => { setError(message) },
                }}
              />
            </div>
          )}
          {!preferencesReady ? null : (
            <div className={css.footer}>
              {activeQuota?.status === 'ready'
                ? <HarnessQuota key={activeHarness} quota={activeQuota} style={quotaStyle} t={t} /> : null}
              <Tooltip label={quotaHint === undefined ? refreshLabel : `${refreshLabel} · ${quotaHint}`} side="top" portal>
                <button
                  type="button"
                  className={css.refresh}
                  aria-label={refreshLabel}
                  aria-description={quotaHint}
                  aria-busy={refreshing}
                  disabled={busy || refreshing}
                  onClick={() => { insight.clear(); void loadCatalog(activeHarness, true) }}
                >
                  <IconRefreshOutlineRegular size={15} />
                </button>
              </Tooltip>
            </div>
          )}
        </div>,
        document.body,
      )}
      {insight.card}
    </div>
  )
}
