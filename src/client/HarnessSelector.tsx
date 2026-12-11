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
import type { FavoriteModel, RemoteBridgeSettings } from '../remote-bridge.ts'
import { DEFAULT_AGENT_TEAM_MODE } from '../team-settings.ts'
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

/** Minimum interval between automatic quota-hover refreshes per Harness. */
export const QUOTA_HOVER_COOLDOWN_MS = 5 * 60 * 1_000
const lastQuotaHoverRefreshAt = new Map<HarnessId, number>()

/** Clear per-Harness hover-refresh cooldowns (used by tests). */
export function resetQuotaHoverCooldown(): void {
  lastQuotaHoverRefreshAt.clear()
}

type PickerPreferences = SelectionAvailability & Pick<
  RemoteBridgeSettings,
  'defaults' | 'appearance' | 'modelEfforts' | 'agentTeamMode' | 'favoriteModels' | 'lastPickerTab'
>

type PickerTab = HarnessId | 'favorites'
type ExternalHarness = Exclude<HarnessId, 'dsh'>
export type EffortTone = 'off' | 'low' | 'medium' | 'high' | 'max'

const STAR_FILLED_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.6c.42 0 .8.24.98.62l2.33 4.86 5.34.74c.88.12 1.23 1.2.6 1.82l-3.88 3.74.94 5.31c.15.88-.77 1.54-1.56 1.12L12 18.27l-4.75 2.54c-.79.42-1.71-.24-1.56-1.12l.94-5.31-3.88-3.74c-.63-.62-.28-1.7.6-1.82l5.34-.74 2.33-4.86c.18-.38.56-.62.98-.62Z"/></svg>'
const STAR_OUTLINE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.2l2.44 5.06 5.56.77-4.05 3.9.98 5.52L12 15.8l-4.93 2.65.98-5.52-4.05-3.9 5.56-.77L12 3.2Z"/></svg>'

/** Map a reasoning effort id/position to a semantic visual color tone. */
export function effortTone(levelId: string | undefined, index = 0, total = 1): EffortTone {
  const id = levelId?.trim().toLowerCase() ?? ''
  if (id === 'off' || id === 'none' || id === '0' || id === 'disabled') return 'off'
  if (id === 'minimal' || id === 'low' || id === 'fast') return 'low'
  if (id === 'medium' || id === 'med' || id === 'normal' || id === 'default' || id === 'auto') return 'medium'
  if (id === 'high') return 'high'
  if (id === 'xhigh' || id === 'max' || id === 'ultra' || id === 'extreme' || id === 'highest') return 'max'
  const ratio = total <= 1 ? 0.5 : index / (total - 1)
  if (ratio <= 0.25) return 'low'
  if (ratio <= 0.55) return 'medium'
  if (ratio <= 0.8) return 'high'
  return 'max'
}

/** Candidate storage keys for one model's remembered reasoning effort. */
export function effortMemoryKeys(harness: HarnessId, modelId: string, providerId?: string): readonly string[] {
  return providerId !== undefined && providerId !== ''
    ? [`${harness}/${providerId}/${modelId}`, `${harness}/${modelId}`]
    : [`${harness}/${modelId}`]
}

/** Resolve the remembered reasoning effort for one Harness/model pair. */
export function lookupRememberedEffort(
  efforts: Readonly<Record<string, string>>,
  harness: HarnessId,
  model: { readonly id: string; readonly provider?: { readonly id: string } | undefined },
): string | undefined {
  for (const key of effortMemoryKeys(harness, model.id, model.provider?.id)) {
    const value = efforts[key]
    if (value !== undefined && value !== '') return value
  }
  return undefined
}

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
  const shownIndex = preview !== undefined && hoverIndex !== null ? hoverIndex : index
  const shownLevel = preview ?? level
  const tone = effortTone(shownLevel?.id, shownIndex, levels.length)
  return (
    <span className={css.slider} data-effort-tone={tone} data-previewing={preview !== undefined || dragging}>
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
  const [localEfforts, setLocalEfforts] = useState<Readonly<Record<string, string>>>({})
  const [localFavorites, setLocalFavorites] = useState<readonly FavoriteModel[] | undefined>(undefined)
  const [localPickerTab, setLocalPickerTab] = useState<'favorites' | 'harness' | undefined>(undefined)
  const { pickerLayout, quotaStyle, showQuota, refreshOnQuotaHover, showModelInsights, modelInsightLayout } = resolveAppearance(availability.appearance)
  const agentTeamMode = availability.agentTeamMode ?? DEFAULT_AGENT_TEAM_MODE
  const [preferencesReady, setPreferencesReady] = useState(false)
  const [previewTab, setPreviewTab] = useState<PickerTab | undefined>(undefined)
  const [catalogs, setCatalogs] = useState<Partial<Record<ExternalHarness, CatalogState>>>({})
  const [quota, setQuota] = useState<{ harness: HarnessId; value: NativeQuota }>()
  const [quotaRefreshNonce, setQuotaRefreshNonce] = useState(0)
  const [spinHold, setSpinHold] = useState(false)
  const spinTimerRef = useRef<number | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => directory.store.subscribe(() => setDirectoryState(directory.store.getSnapshot())), [directory])
  useEffect(() => subscribeNativeCatalog?.(({ harness, result }) => {
    setCatalogs(current => ({ ...current, [harness]: { status: 'ready', models: result.models ?? [] } }))
  }), [subscribeNativeCatalog])

  const effectiveEfforts = useMemo<Readonly<Record<string, string>>>(() => ({
    ...modelEfforts,
    ...availability.modelEfforts,
    ...localEfforts,
  }), [modelEfforts, availability.modelEfforts, localEfforts])

  const selected = projection?.selected ?? { harness: 'dsh' as const, mode: 'default' as const }
  const providers = projection?.providers ?? []
  const harnesses = useMemo<readonly HarnessId[]>(
    () => resolveHarnessOrder(availability.appearance).filter(id => id === 'dsh'
      || (harnessAvailable(availability, id) && providers.some(provider => provider.id === id))),
    [providers, availability],
  )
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
  const rawFavorites = localFavorites ?? availability.favoriteModels ?? []
  const favoriteEntries = useMemo(() => {
    const resolved: { readonly harness: HarnessId; readonly model: PickerModel; readonly favorite: FavoriteModel }[] = []
    for (const fav of rawFavorites) {
      if (!harnesses.includes(fav.harness) || !modelAvailable(availability, fav.harness, fav.id)) continue
      let list: readonly PickerModel[]
      if (fav.harness === 'dsh') {
        list = dshModels
      } else {
        const cached = peekModels?.(fav.harness)
        list = catalogs[fav.harness]?.models ?? (cached?.ok === true ? cached.models : undefined)
          ?? providers.find(provider => provider.id === fav.harness)?.models ?? []
      }
      const matched = list.find(item => matchesPickerModel(item, fav.id, fav.harness === 'dsh' ? fav.provider : undefined))
      const model: PickerModel = matched ?? {
        id: fav.id,
        name: fav.name ?? fav.id,
        ...(fav.provider === undefined ? {} : { provider: { id: fav.provider, name: fav.provider } }),
      }
      if (matched !== undefined && matched.reasoningEfforts?.length
        && !matched.reasoningEfforts.some(level => levelAvailable(availability, fav.harness, matched, level.id))) {
        continue
      }
      resolved.push({ harness: fav.harness, model, favorite: fav })
    }
    return resolved
  }, [rawFavorites, harnesses, availability, dshModels, catalogs, providers, peekModels])
  const committedExternal = selected.harness === 'dsh'
    ? undefined
    : providers.find(provider => provider.id === selected.harness)
  const committedCatalog = selected.harness === 'dsh' ? undefined : catalogs[selected.harness]
  const committedCached = selected.harness === 'dsh' ? undefined : peekModels?.(selected.harness)
  const committedModels: readonly PickerModel[] = selected.harness === 'dsh'
    ? dshModels
    : committedCatalog?.models ?? (committedCached?.ok === true ? committedCached.models : undefined) ?? committedExternal?.models ?? []
  const committedModel = selected.harness === 'dsh'
    ? directoryState.current?.model
    : selected.model ?? committedExternal?.defaultModel ?? committedModels[0]?.id
  const committedProvider = selected.harness === 'dsh' ? directoryState.current?.provider : undefined
  const committedModelInfo = committedModels.find(model => matchesPickerModel(model, committedModel, committedProvider))
  const committedEffort = (selected.harness === 'dsh'
    ? directoryState.current?.reasoningEffort
    : selected.effort) ?? aliasEffort(committedModelInfo, committedModel) ?? committedModelInfo?.defaultReasoningEffort
  const hasFavorites = favoriteEntries.length > 0
  const rememberedPickerTab = localPickerTab ?? availability.lastPickerTab
  const committedInFavorites = favoriteEntries.some(entry =>
    entry.harness === selected.harness && matchesPickerModel(entry.model, committedModel, committedProvider),
  )
  const defaultToFavorites = hasFavorites && committedInFavorites && rememberedPickerTab === 'favorites'
  const viewingFavorites = open && hasFavorites && (previewTab === 'favorites' || (previewTab === undefined && defaultToFavorites))
  const previewHarness: HarnessId | undefined = previewTab === 'favorites' ? undefined : previewTab
  const shown = seatRoute(selected, open, {
    ...(previewHarness === undefined ? {} : { harness: previewHarness }),
  })
  const activeHarness = open && !harnesses.includes(shown.harness) ? 'dsh' : shown.harness
  const external = activeHarness === 'dsh'
    ? undefined
    : providers.find(provider => provider.id === activeHarness)
  const catalog = activeHarness === 'dsh' ? undefined : catalogs[activeHarness]
  const catalogModels: readonly PickerModel[] = activeHarness === 'dsh' ? dshModels : catalog?.models ?? external?.models ?? []
  const configuredModel = activeHarness === 'dsh' ? undefined : availability.defaults?.[activeHarness]?.model ?? external?.defaultModel
  const offered = configuredModel !== undefined && !catalogModels.some(item => matchesModel(item, configuredModel))
    ? [...catalogModels, { id: configuredModel, name: configuredModel }] : catalogModels
  const visibleModels = offered.filter(item => modelAvailable(availability, activeHarness, item.id)
    && (!item.reasoningEfforts?.length || item.reasoningEfforts.some(level => levelAvailable(availability, activeHarness, item, level.id))))
  const models = resolveModelOrder(visibleModels, availability.appearance?.modelOrder?.[activeHarness])
  const displayRows = useMemo(
    () => viewingFavorites
      ? favoriteEntries.map(entry => ({ harness: entry.harness, model: entry.model }))
      : models.map(model => ({ harness: activeHarness, model })),
    [viewingFavorites, favoriteEntries, models, activeHarness],
  )
  const insightModels = useMemo(
    () => displayRows.map(({ harness, model }) => insightIdentity(model, harness)),
    [displayRows],
  )
  // Cost comparisons span every offered Harness, using whichever catalog the picker already holds.
  const supportedModels = useMemo(() => harnesses.flatMap(id => {
    if (id === 'dsh') return dshModels.map(model => insightIdentity(model, id))
    const cached = peekModels?.(id)
    const list = catalogs[id]?.models ?? (cached?.ok === true ? cached.models : undefined)
      ?? providers.find(provider => provider.id === id)?.models ?? []
    return list.map(model => insightIdentity(model, id))
  }), [harnesses, dshModels, catalogs, providers, peekModels])
  const insight = useModelInsightPreview({
    scope: JSON.stringify([sessionId, viewingFavorites ? 'favorites' : activeHarness]),
    enabled: open && preferencesReady && showModelInsights,
    loadCatalog: open,
    layout: modelInsightLayout, anchor: menuRef, t, models: insightModels, supported: supportedModels,
  })
  // Aliases that resolve to one wire model repeat a display name; those rows
  // carry their selectable id so the duplicated names stay distinguishable.
  const repeatedNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const { model } of displayRows) counts.set(model.name, (counts.get(model.name) ?? 0) + 1)
    return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name))
  }, [displayRows])
  const previewModel = activeHarness === 'dsh'
    ? directoryState.current?.model
    : selected.harness === activeHarness
      ? selected.model ?? external?.defaultModel ?? visibleModels[0]?.id
      : visibleModels.some(item => matchesModel(item, configuredModel)) ? configuredModel : visibleModels[0]?.id
  const previewProvider = activeHarness === 'dsh' ? directoryState.current?.provider : undefined
  const previewModelInfo = models.find(model => matchesPickerModel(model, previewModel, previewProvider))
  // A selection omits the effort when the user never chose one; the knob then
  // shows the remembered level (or model default), matching what commits on click.
  const previewEffort = (activeHarness === 'dsh'
    ? directoryState.current?.reasoningEffort
    : selected.harness === activeHarness ? selected.effort : undefined)
    ?? aliasEffort(previewModelInfo, previewModel)
    ?? (previewModelInfo === undefined ? undefined : lookupRememberedEffort(effectiveEfforts, activeHarness, previewModelInfo))
    ?? previewModelInfo?.defaultReasoningEffort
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

  // Resolve the committed model's display name even before the user opens the
  // picker, so external Harnesses (such as ZCode) show "GLM-5.4" instead of the
  // raw provider-qualified model id on initial load.
  useEffect(() => {
    if (committedModel === undefined || committedModelInfo !== undefined) return
    if (selected.harness === 'dsh') {
      if (directoryState.status === 'ready') return
      let active = true
      void directory.load().then(next => { if (active) setDirectoryState(next) }).catch(() => {})
      return () => { active = false }
    }
    if (catalogs[selected.harness] !== undefined) return
    void loadCatalog(selected.harness, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected.harness, committedModel, committedModelInfo, directoryState.status])

  useEffect(() => {
    if (!open || !preferencesReady) return
    if (viewingFavorites) {
      const targets = new Set(favoriteEntries.map(entry => entry.harness))
      for (const h of targets) void loadCatalog(h, false)
      return
    }
    void loadCatalog(activeHarness, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeHarness, viewingFavorites, preferencesReady])

  useEffect(() => {
    if (!open || !preferencesReady || !showQuota || viewingFavorites || activeHarness === 'dsh' || loadQuota === undefined) return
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
  }, [open, preferencesReady, showQuota, viewingFavorites, activeHarness, catalog, loadQuota, quotaRefreshNonce])

  useEffect(() => {
    if (open) return
    if (spinTimerRef.current !== undefined) {
      window.clearTimeout(spinTimerRef.current)
      spinTimerRef.current = undefined
    }
    setSpinHold(false)
  }, [open])

  useEffect(() => () => {
    if (spinTimerRef.current !== undefined) {
      window.clearTimeout(spinTimerRef.current)
      spinTimerRef.current = undefined
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const update = (event: Event) => {
      if (!(event instanceof CustomEvent)) return
      controller.abort()
      setAvailability(event.detail as PickerPreferences)
      setLocalFavorites(undefined)
      setLocalEfforts({})
      setLocalPickerTab(undefined)
      setPreferencesReady(true)
    }
    window.addEventListener(HARNESS_SETTINGS_CHANGED, update)
    if (open) void (async () => {
      try {
        const response = await fetch(BRIDGE_SETTINGS_ROUTE, { signal: controller.signal })
        if (!response.ok) return
        const body = await response.json() as { settings: PickerPreferences }
        if (!controller.signal.aborted) {
          setAvailability(body.settings)
          setLocalFavorites(undefined)
          setLocalEfforts({})
          setLocalPickerTab(undefined)
        }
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
      const tabCount = harnesses.length + (hasFavorites ? 1 : 0)
      if (width > 0 && tabCount > 0 && pickerLayout === 'stacked') {
        const capacity = Math.max(1, Math.floor((width - 20 + 4) / 40))
        const columns = Math.ceil(tabCount / Math.ceil(tabCount / capacity))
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
  }, [open, catalog, activeHarness, viewingFavorites, availability, directoryState, preferencesReady, harnesses.length, hasFavorites, pickerLayout, showModelInsights])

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

  const persistBridgePatch = async (patch: Partial<RemoteBridgeSettings>): Promise<void> => {
    try {
      const response = await fetch(BRIDGE_SETTINGS_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      })
      if (!response.ok) return
      const confirmed = await response.json() as PickerPreferences
      setAvailability(confirmed)
      setLocalFavorites(undefined)
      setLocalEfforts({})
      setLocalPickerTab(undefined)
      window.dispatchEvent(new CustomEvent(HARNESS_SETTINGS_CHANGED, { detail: confirmed }))
    } catch {
      // Keep local optimistic state when settings route is temporarily unreachable.
    }
  }

  const rememberSelectionMeta = (
    harness: HarnessId,
    model: PickerModel,
    effort: string | undefined,
    fromFavorites: boolean,
  ): void => {
    const patch: { modelEfforts?: Record<string, string>; lastPickerTab?: 'favorites' | 'harness' } = {}
    if (effort !== undefined) {
      const key = effortMemoryKeys(harness, model.id, model.provider?.id)[0]!
      if (effectiveEfforts[key] !== effort) {
        setLocalEfforts(previous => ({ ...previous, [key]: effort }))
        patch.modelEfforts = { [key]: effort }
      }
    }
    const nextTab: 'favorites' | 'harness' = fromFavorites ? 'favorites' : 'harness'
    if (rememberedPickerTab !== nextTab) {
      setLocalPickerTab(nextTab)
      patch.lastPickerTab = nextTab
    }
    if (patch.modelEfforts !== undefined || patch.lastPickerTab !== undefined) {
      void persistBridgePatch(patch)
    }
  }

  const isFavorited = (harness: HarnessId, model: PickerModel): boolean =>
    rawFavorites.some(fav => fav.harness === harness
      && (harness !== 'dsh' || fav.provider === undefined || model.provider?.id === undefined || fav.provider === model.provider.id)
      && (fav.id === model.id || matchesModel(model, fav.id)))

  const toggleFavorite = (harness: HarnessId, model: PickerModel): void => {
    const exists = isFavorited(harness, model)
    const next: FavoriteModel[] = exists
      ? rawFavorites.filter(fav => !(fav.harness === harness
        && (harness !== 'dsh' || fav.provider === undefined || model.provider?.id === undefined || fav.provider === model.provider.id)
        && (fav.id === model.id || matchesModel(model, fav.id))))
      : [...rawFavorites, {
        harness,
        id: model.id,
        ...(model.provider?.id === undefined ? {} : { provider: model.provider.id }),
        name: model.name,
      }]
    setLocalFavorites(next)
    if (exists && viewingFavorites && next.length === 0) setPreviewTab(undefined)
    void persistBridgePatch({ favoriteModels: next })
  }

  const chooseTab = (tab: PickerTab): void => {
    if (tab === 'favorites') {
      if (viewingFavorites) return
      setError(null)
      setPreviewTab('favorites')
      return
    }
    if (!viewingFavorites && tab === activeHarness) return
    setError(null)
    setPreviewTab(tab)
  }

  const chooseModel = (harness: HarnessId, model: PickerModel): void => {
    insight.clear()
    // The row the user clicks is the row they see: the active row's displayed
    // level is the level to commit, not the model's default. For a non-active
    // row, the remembered per-model effort wins over the model's own default.
    const remembered = lookupRememberedEffort(effectiveEfforts, harness, model)
    const isActiveRow = viewingFavorites
      ? harness === selected.harness && matchesPickerModel(model, committedModel, committedProvider)
      : harness === activeHarness && matchesPickerModel(model, previewModel, previewProvider)
    const activeEffort = viewingFavorites ? committedEffort : previewEffort
    const preferred = (isActiveRow ? activeEffort : undefined)
      ?? remembered
      ?? model.defaultReasoningEffort
      ?? (isAcpHarness(harness) ? undefined : model.reasoningEfforts?.[0]?.id)
    const allowed = model.reasoningEfforts?.filter(level => levelAvailable(availability, harness, model, level.id))
    const hasHiddenLevel = allowed?.length !== model.reasoningEfforts?.length
    const effort = preferred === undefined
      ? hasHiddenLevel ? allowed?.[0]?.id : undefined
      : levelAvailable(availability, harness, model, preferred) ? preferred : allowed?.[0]?.id
    if (effort !== undefined || rememberedPickerTab !== (viewingFavorites ? 'favorites' : 'harness')) {
      rememberSelectionMeta(harness, model, effort, viewingFavorites)
    }
    if (harness === 'dsh') {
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
      const fixedEffort = harness === 'cursor' && !model.reasoningEfforts?.length
      const suffix = effort === undefined || fixedEffort ? (isAcpHarness(harness) ? ' @native' : '') : ` ${effort}`
      // An unpreviewed mode stays unnamed: the server keeps the session's mode,
      // and the remembered default stops tracking a mode the user never chose.
      await run(`/harness ${harness} ${model.id}${suffix}`)
    })()
  }

  const chooseEffort = (harness: HarnessId, model: PickerModel, effort: string): void => {
    insight.clear()
    rememberSelectionMeta(harness, model, effort, viewingFavorites)
    if (harness === 'dsh') {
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
    void run(`/harness ${harness} ${model.id} ${effort}`)
  }

  const status = viewingFavorites
    ? 'ready'
    : activeHarness === 'dsh' ? (dshRefreshing ? 'loading' : directoryState.status) : catalog?.status

  const activeQuota = !viewingFavorites && showQuota && quota?.harness === activeHarness && loadQuota !== undefined ? quota.value : undefined
  const quotaHint = activeQuota?.status === 'unavailable' && activeQuota.reason !== undefined
    ? t(`quota.${activeQuota.reason}`)
    : activeQuota === undefined || activeQuota.status === 'ready' ? undefined : t(`quota.${activeQuota.status}`)
  const refreshing = status === 'loading' || spinHold
  const refreshLabel = t('menu.refresh')

  const triggerRefresh = (harness: HarnessId): void => {
    lastQuotaHoverRefreshAt.set(harness, Date.now())
    if (spinTimerRef.current !== undefined) window.clearTimeout(spinTimerRef.current)
    setSpinHold(true)
    spinTimerRef.current = window.setTimeout(() => {
      spinTimerRef.current = undefined
      setSpinHold(false)
    }, 800)
    void loadCatalog(harness, true)
    if (harness !== 'dsh') setQuotaRefreshNonce(value => value + 1)
  }

  const triggerFavoritesRefresh = (): void => {
    if (spinTimerRef.current !== undefined) window.clearTimeout(spinTimerRef.current)
    setSpinHold(true)
    spinTimerRef.current = window.setTimeout(() => {
      spinTimerRef.current = undefined
      setSpinHold(false)
    }, 800)
    const targets = new Set(favoriteEntries.map(entry => entry.harness))
    for (const h of targets) void loadCatalog(h, true)
  }

  const handleQuotaHoverOpen = (): void => {
    if (!refreshOnQuotaHover || busy || refreshing || viewingFavorites || activeHarness === 'dsh') return
    const last = lastQuotaHoverRefreshAt.get(activeHarness)
    if (last !== undefined && Date.now() - last < QUOTA_HOVER_COOLDOWN_MS) return
    triggerRefresh(activeHarness)
  }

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
          setPreviewTab(undefined)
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
                {preferencesReady && hasFavorites ? (
                  <>
                    <Tooltip label={t('menu.favorites')} side={pickerLayout === 'sidebar' ? 'right' : 'top'} portal>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={viewingFavorites}
                        aria-label={t('menu.favorites')}
                        className={css.harnessTab}
                        data-active={viewingFavorites}
                        data-favorites-tab="true"
                        disabled={busy}
                        onClick={() => chooseTab('favorites')}
                      >
                        <Mark svg={STAR_FILLED_SVG} className={css.favoriteTabMark} />
                      </button>
                    </Tooltip>
                    <span className={css.harnessDivider} aria-hidden="true" />
                  </>
                ) : null}
                {(preferencesReady ? harnesses : []).map(id => {
                  const label = harnessLabel(id, t)
                  const tabActive = !viewingFavorites && id === activeHarness
                  return (
                    <Tooltip key={id} label={label} side={pickerLayout === 'sidebar' ? 'right' : 'top'} portal>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={tabActive}
                        aria-label={label}
                        className={css.harnessTab}
                        data-active={tabActive}
                        disabled={busy}
                        onClick={() => chooseTab(id)}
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
              {!viewingFavorites && catalog?.status === 'error' ? (
                <div className={css.error} role="status">{catalog.error ?? t('catalog.error')}</div>
              ) : null}
              <div className={css.list} onScroll={insight.clear}>
                {!preferencesReady || (!viewingFavorites && displayRows.length === 0 && status === 'loading')
                  ? <div className={css.status} role="status">{t('catalog.loading')}</div>
                  : displayRows.length === 0 && (viewingFavorites || status !== 'error')
                  ? viewingFavorites
                    ? <div className={css.status}>{t('menu.favoritesEmpty')}</div>
                    : isAcpHarness(activeHarness) && offered.length === 0 && status === 'ready'
                      ? <button type="button" className={css.modelButton} disabled={busy}
                        onClick={() => { void run(`/harness ${activeHarness} @native @native`).then(ok => { if (ok) setOpen(false) }) }}>{t('manage.modelNative')}</button>
                      : <div className={css.status}>{t('catalog.empty')}</div>
                  : displayRows.map(({ harness: rowHarness, model }) => {
                    const levels = (model.reasoningEfforts ?? []).filter(level => levelAvailable(availability, rowHarness, model, level.id))
                    const active = viewingFavorites
                      ? rowHarness === selected.harness && matchesPickerModel(model, committedModel, committedProvider)
                      : matchesPickerModel(model, previewModel, previewProvider)
                    const providerLabel = rowHarness === 'dsh' && dshGroups.length > 1 ? model.provider?.name : undefined
                    const candidate = providerLabel ?? (repeatedNames.has(model.name)
                      ? model.id
                      : model.description ?? model.resolvedModel)
                    // A meta line repeating the display name tells the user nothing;
                    // when no Harness metadata applies, fall back to Model Insights description.
                    const primaryMeta = candidate !== undefined && (providerLabel !== undefined || !sameLabel(candidate, model.name))
                      ? candidate
                      : undefined
                    const meta = primaryMeta ?? insight.describeModel(insightIdentity(model, rowHarness))
                    const key = model.provider === undefined
                      ? `${rowHarness}:${model.id}`
                      : JSON.stringify([rowHarness, model.provider.id, model.id])
                    const icon = modelIconFor(model, rowHarness)
                    const favorited = isFavorited(rowHarness, model)
                    const remembered = lookupRememberedEffort(effectiveEfforts, rowHarness, model)
                    const sliderValue = active
                      ? (viewingFavorites ? committedEffort : previewEffort) ?? remembered ?? model.defaultReasoningEffort
                      : remembered ?? model.defaultReasoningEffort
                    const fixedEffort = levels.length < 2 && rowHarness === 'cursor' && model.defaultReasoningEffort !== undefined
                      ? model.defaultReasoningEffort
                      : undefined
                    const hasFoot = levels.length >= 2 || fixedEffort !== undefined || viewingFavorites
                    const preview = () => insight.preview(key, {
                      ...insightIdentity(model, rowHarness), name: model.name, icon,
                    })
                    return (
                      <div key={key} className={css.modelRow} data-active={active} data-favorited={favorited} data-in-favorites={viewingFavorites}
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
                          onClick={() => chooseModel(rowHarness, model)}
                        >
                          <Mark svg={icon} className={css.modelMark} />
                          <span className={css.modelCopy}>
                            <span className={css.modelName}>{model.name}</span>
                            {meta === undefined ? null : <span className={css.modelMeta} title={meta}>{meta}</span>}
                          </span>
                        </button>
                        <button
                          type="button"
                          className={css.favoriteBtn}
                          data-favorited={favorited}
                          aria-label={t(favorited ? 'menu.favoriteRemove' : 'menu.favoriteAdd')}
                          aria-pressed={favorited}
                          title={t(favorited ? 'menu.favoriteRemove' : 'menu.favoriteAdd')}
                          disabled={busy}
                          onPointerDown={event => { event.stopPropagation() }}
                          onClick={event => {
                            event.stopPropagation()
                            toggleFavorite(rowHarness, model)
                          }}
                        >
                          <Mark svg={favorited ? STAR_FILLED_SVG : STAR_OUTLINE_SVG} className={css.favoriteIcon} />
                        </button>
                        {!hasFoot ? null : (
                          <div className={css.modelFoot}>
                            {viewingFavorites ? (
                              <span className={css.favoriteHarness} data-favorite-harness={rowHarness}>
                                <Mark svg={harnessIcon(rowHarness)} className={css.favoriteHarnessMark} />
                                <span className={css.favoriteHarnessLabel}>{harnessLabel(rowHarness, t)}</span>
                              </span>
                            ) : null}
                            {levels.length >= 2 ? (
                              <EffortSlider
                                levels={levels}
                                label={t('menu.effort')}
                                value={sliderValue}
                                disabled={busy}
                                onCommit={effort => chooseEffort(rowHarness, model, effort)}
                              />
                            ) : fixedEffort !== undefined ? (
                              <span className={css.effortBadge} data-effort-tone={effortTone(fixedEffort)}>
                                {effortLabel(fixedEffort, t)}
                              </span>
                            ) : null}
                          </div>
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
                excludeIds={agentTeamMode === 'manual' ? undefined : ['agent-team']}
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
                ? <HarnessQuota key={activeHarness} quota={activeQuota} style={quotaStyle} t={t}
                    onOpen={refreshOnQuotaHover ? handleQuotaHoverOpen : undefined} /> : null}
              <Tooltip label={quotaHint === undefined ? refreshLabel : `${refreshLabel} · ${quotaHint}`} side="top" portal>
                <button
                  type="button"
                  className={css.refresh}
                  aria-label={refreshLabel}
                  aria-description={quotaHint}
                  aria-busy={refreshing}
                  disabled={busy || refreshing}
                  onClick={() => {
                    insight.clear()
                    if (viewingFavorites) triggerFavoritesRefresh()
                    else triggerRefresh(activeHarness)
                  }}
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
