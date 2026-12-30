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
import type { HarnessId, HarnessModelInfo, HarnessReasoningEffort, HarnessSelection } from '../contracts.ts'
import { useEffectiveSelection, type SessionSelectionStore } from './session-selection.ts'
import { BRIDGE_SETTINGS_ROUTE } from '../invocations.ts'
import { clientLocaleHeaders } from './client-locale-header.ts'
import { isAcpHarness } from '../harness-ids.ts'
import { harnessAvailable, modelAvailable, type SelectionAvailability } from '../selection-availability.ts'
import { HARNESS_SETTINGS_CHANGED } from './settingsState.ts'
import { harnessIcon, modelIconFor } from './icons.ts'
import { seatRoute } from './decisions.ts'
import { effortLabel } from './effort-label.ts'
import { Mark } from './Mark.tsx'
import { HarnessModelMark } from './HarnessModelMark.tsx'
import type { FederatedHarnessKey } from './locales.ts'
import type { NativeQuota } from '../native-quota.ts'
import type { SubscribeNativeCatalog } from './model-catalog-events.ts'
import { isCcSwitchReady, openCcSwitchModal, watchCcSwitchReady } from './model-catalog-events.ts'
import { resolveAppearance, resolveHarnessOrder, resolveModelOrder } from '../appearance.ts'
import { HarnessQuota, type HarnessQuotaLoader } from './HarnessQuota.tsx'
import { modelInsightFitsBeside, useModelInsightPreview } from './ModelInsightCard.tsx'
import { ModelMenuOptions, type ModelMenuOptionsHost } from './ModelMenuOptions.tsx'
import type { DshModelCatalogGroup } from './TeamMembersPanel.tsx'
import {
  computeStackedHarnessRowWidth,
  groupPickerRows,
  matchesModelSearch,
  MAX_PICKER_HEIGHT_RATIO,
  MAX_PICKER_WIDTH_RATIO,
  MIN_PICKER_HEIGHT,
  MIN_PICKER_WIDTH,
  pickerSizeBucket,
  readPickerSizeMap,
  resolveModelProvider,
  resolveStoredPickerSize,
  scoreModelSearch,
  writePickerSizeRatio,
  type PickerModel,
  type PickerRow,
  type PickerSizeRatio,
  type ProviderGroup,
} from './picker-helpers.ts'
import css from './HarnessSelector.module.css'

export {
  computeStackedHarnessRowWidth,
  groupPickerRows,
  matchesModelSearch,
  pickerSizeBucket,
  resolveModelProvider,
  resolveStoredPickerSize,
  scoreModelSearch,
}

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
  readonly refreshDshModels?: () => Promise<readonly DshModelCatalogGroup[]>
  readonly command: (line: string) => Promise<boolean>
  /** Silent Remote selection; when provided, picker clicks update sidecar state without logging `/harness`. */
  readonly selectHarness?: (args: string) => Promise<HarnessSelection>
  /** Authoritative sidecar reader to reconcile cold or reloaded sessions against older `/harness` logs. */
  readonly readSelection?: () => Promise<HarnessSelection | null>
  /** Shared client selection overlay synced with silent switches. */
  readonly selectionStore?: SessionSelectionStore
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
const SEARCH_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7" cy="7" r="4.6"/><path d="M10.5 10.5 14 14"/></svg>'
const CLEAR_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5"/></svg>'
const CHEVRON_SVG = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.25 6 7.75 9.5 4.25"/></svg>'
const COLLAPSED_GROUPS_STORAGE = 'dsh-together.picker-collapsed-groups'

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

function readCollapsedGroups(): ReadonlySet<string> {
  if (typeof window === 'undefined') return new Set()
  try {
    const raw = window.localStorage.getItem(COLLAPSED_GROUPS_STORAGE)
    if (raw === null) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item !== ''))
  } catch (error) {
    // Storage can be unavailable in hardened renderers; fall back to all groups expanded.
    void error
    return new Set()
  }
}

function writeCollapsedGroups(keys: ReadonlySet<string>): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(COLLAPSED_GROUPS_STORAGE, JSON.stringify([...keys]))
  } catch (error) {
    // Storage can be unavailable in hardened renderers; keep the in-memory collapse state.
    void error
  }
}

type ResizeEdge = 'top' | 'left' | 'right' | 'top-left' | 'top-right'

interface ActiveResize {
  readonly edge: ResizeEdge
  readonly startX: number
  readonly startY: number
  readonly startWidth: number
  readonly startHeight: number
  readonly startLeft: number
  readonly startBottom: number
  readonly safeTop: number
  readonly maxVisibleHeight: number
  readonly bucket: string
  width: number
  height: number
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
  readonly status: 'loading' | 'ready' | 'error' | 'invalidated' | 'switching'
  readonly models: readonly HarnessModelInfo[]
  readonly error?: string
}

const MEASURE_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }
const EFFORT_THUMB_SIZE = 13
const EFFORT_TRACK_STYLE = { '--effort-thumb-size': `${EFFORT_THUMB_SIZE}px` } as CSSProperties

function harnessLabel(id: HarnessId, t: (key: FederatedHarnessKey) => string): string {
  return t(`harness.${id}` as never)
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
    <span className={css.slider} data-effort-tone={tone} data-previewing={preview !== undefined || dragging} data-dragging={dragging}>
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
export function HarnessSelector(props: HarnessSelectorProps) {
  const projection = props.useProjection('federatedHarness') as FederatedHarnessProjection | undefined
  const {
    directory, command, selectHarness, readSelection, selectionStore, modelOptions,
    locked, sessionId, useProjection, t, ...runtime
  } = props
  const effectiveSelected = useEffectiveSelection(selectionStore, sessionId, projection?.selected)
  const effectiveProjection = useMemo(() => {
    if (projection === undefined && effectiveSelected === undefined) return undefined
    return {
      selected: effectiveSelected ?? projection?.selected ?? { harness: 'dsh' as const, mode: 'default' as const },
      providers: projection?.providers ?? [],
    }
  }, [projection, effectiveSelected])
  return <SharedModelPicker {...runtime} conversation={{
    directory,
    command,
    ...(selectHarness === undefined ? {} : { selectHarness }),
    ...(readSelection === undefined ? {} : { readSelection }),
    ...(selectionStore === undefined ? {} : { selectionStore }),
    rawProjectionSelected: projection?.selected,
    ...(modelOptions === undefined ? {} : { modelOptions }),
    runtime: { ...runtime, useProjection },
  }}
    t={t} sessionId={sessionId} locked={locked} projection={effectiveProjection} />
}

export type PickerCatalog = Pick<HarnessSelectorInjected, 'loadModels' | 'loadQuota' | 'peekModels' | 'subscribeNativeCatalog' | 'refreshDshModels'>
interface PickerProps extends PickerCatalog {
  projection: { selected: FederatedHarnessProjection['selected']; providers: readonly Pick<FederatedHarnessProjection['providers'][number], 'id' | 'models' | 'defaultModel'>[] } | undefined
  sessionId: string | undefined
  t: (key: FederatedHarnessKey) => string
  locked: boolean
  modelEfforts: HarnessSelectorInjected['modelEfforts']
  conversation?: Pick<HarnessSelectorInjected, 'directory' | 'command' | 'selectHarness' | 'readSelection' | 'selectionStore' | 'modelOptions'> & {
    readonly rawProjectionSelected?: HarnessSelection | undefined
    readonly runtime: Readonly<Record<string, unknown>>
  }
  orbit?: {
    groups: readonly DshModelCatalogGroup[]
    current: ModelSelection | null
    automatic: boolean
    select(harness: HarnessId | '', model?: PickerModel, effort?: string): Promise<boolean>
  }
}

/** One visual model picker. The Orbit seat never invokes a conversation command or changes its model. */
export function SharedModelPicker({ locked, sessionId, projection, conversation, orbit, loadModels, loadQuota, peekModels, subscribeNativeCatalog, refreshDshModels, modelEfforts, t }: PickerProps) {
  const { directory, command, selectHarness, readSelection, selectionStore, rawProjectionSelected, modelOptions } = conversation ?? {}
  const rawProjectionRef = useRef(rawProjectionSelected)
  rawProjectionRef.current = rawProjectionSelected
  const [snapshot, setDirectoryState] = useState(() => directory?.store.getSnapshot())
  const directoryState = snapshot ?? { groups: orbit?.groups ?? [], current: orbit?.current, status: 'ready' }
  const [dshRefresh, setDshRefresh] = useState<{ base: readonly DshModelCatalogGroup[]; groups: readonly DshModelCatalogGroup[] }>()
  const [dshRefreshing, setDshRefreshing] = useState(false)
  const [open, setOpen] = useState(false)
  const [availability, setAvailability] = useState<PickerPreferences>({})
  const [localEfforts, setLocalEfforts] = useState<Readonly<Record<string, string>>>({})
  const [localFavorites, setLocalFavorites] = useState<readonly FavoriteModel[] | undefined>(undefined)
  const [localPickerTab, setLocalPickerTab] = useState<'favorites' | 'harness' | undefined>(undefined)
  const {
    pickerLayout, pickerStyle, quotaStyle, quotaPosition, showQuota, refreshOnQuotaHover, showModelInsights, modelInsightLayout,
  } = resolveAppearance(availability.appearance)
  const agentTeamMode = availability.agentTeamMode ?? DEFAULT_AGENT_TEAM_MODE
  const [preferencesReady, setPreferencesReady] = useState(false)
  const [previewTab, setPreviewTab] = useState<PickerTab | undefined>(undefined)
  const [searchQuery, setSearchQuery] = useState('')
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => readCollapsedGroups())
  const [sizeMap, setSizeMap] = useState<Record<string, PickerSizeRatio>>(() => readPickerSizeMap())
  const [catalogs, setCatalogs] = useState<Partial<Record<ExternalHarness, CatalogState>>>({})
  const [quota, setQuota] = useState<{ harness: HarnessId; value: NativeQuota }>()
  const [quotaRefreshNonce, setQuotaRefreshNonce] = useState(0)
  const [favoriteHover, setFavoriteHover] = useState<HarnessId>()
  // A replayed switch must block same-commit effects before React renders the new catalog state.
  const catalogEpoch = useRef(new Map<HarnessId, { switching: boolean }>())
  const [spinHold, setSpinHold] = useState(false)
  const spinTimerRef = useRef<number | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [ccSwitchReady, setCcSwitchReady] = useState(() => isCcSwitchReady(typeof window === 'undefined' ? undefined : window))
  const [error, setError] = useState<string | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const scrollTrackRef = useRef<HTMLDivElement | null>(null)
  const scrollThumbRef = useRef<HTMLDivElement | null>(null)
  const scrollDragRef = useRef<{
    readonly startY: number
    readonly startScrollTop: number
    readonly maxScroll: number
    readonly maxOffset: number
  } | null>(null)
  const scrollPulseTimerRef = useRef<number | undefined>(undefined)
  const groupedListRef = useRef(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const resizingRef = useRef<ActiveResize | null>(null)
  const isDesktopApp = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent)

  const syncScrollbar = (pulse = false): void => {
    const list = listRef.current
    const track = scrollTrackRef.current
    const thumb = scrollThumbRef.current
    if (list === null || track === null || thumb === null) return
    const { scrollHeight, clientHeight, scrollTop } = list
    const maxScroll = scrollHeight - clientHeight
    const overflowing = clientHeight > 0 && maxScroll > 1
    list.dataset.scrollable = String(overflowing)
    list.dataset.fadeTop = String(overflowing && !groupedListRef.current && scrollTop > 2)
    list.dataset.fadeBottom = String(overflowing && maxScroll - scrollTop > 2)
    track.dataset.visible = String(overflowing)
    if (!overflowing) {
      delete track.dataset.scrolling
      return
    }
    if (pulse) {
      track.dataset.scrolling = 'true'
      if (scrollPulseTimerRef.current !== undefined) window.clearTimeout(scrollPulseTimerRef.current)
      scrollPulseTimerRef.current = window.setTimeout(() => {
        scrollPulseTimerRef.current = undefined
        if (scrollTrackRef.current !== null) delete scrollTrackRef.current.dataset.scrolling
      }, 700)
    }
    const trackHeight = track.clientHeight || Math.max(0, clientHeight - 8)
    const thumbHeight = Math.max(24, Math.min(trackHeight, Math.round((clientHeight / scrollHeight) * trackHeight)))
    const maxOffset = Math.max(0, trackHeight - thumbHeight)
    const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0
    const offset = Math.round(ratio * maxOffset)
    thumb.style.height = `${thumbHeight}px`
    thumb.style.transform = `translateY(${offset}px)`
  }

  useEffect(() => directory?.store.subscribe(() => setDirectoryState(directory.store.getSnapshot())), [directory])
  useEffect(() => {
    if (sessionId === undefined || readSelection === undefined || selectionStore === undefined) return
    let cancelled = false
    const startRevision = selectionStore.revision(sessionId)
    void readSelection().then(confirmed => {
      if (cancelled || confirmed === null) return
      if (selectionStore.revision(sessionId) !== startRevision) return
      selectionStore.set(sessionId, confirmed, rawProjectionRef.current)
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [sessionId, readSelection, selectionStore])
  useEffect(() => {
    if (typeof window === 'undefined') return
    setCcSwitchReady(isCcSwitchReady(window))
    return watchCcSwitchReady(window, setCcSwitchReady)
  }, [])
  useEffect(() => {
    if (typeof window === 'undefined' || refreshDshModels === undefined) return
    let generation = 0
    const onSwitch = (event: Event) => {
      if (event instanceof CustomEvent && event.detail === 'dsh') {
        const current = ++generation
        setDshRefreshing(true)
        void refreshDshModels().then(groups => {
          if (current === generation) setDshRefresh({ base: directory?.store.getSnapshot().groups ?? directoryGroups, groups })
        }).catch(() => undefined).finally(() => { if (current === generation) setDshRefreshing(false) })
      }
    }
    window.addEventListener('dsh:cc-switch:changed', onSwitch)
    return () => { window.removeEventListener('dsh:cc-switch:changed', onSwitch) }
  }, [directory, refreshDshModels])
  useEffect(() => subscribeNativeCatalog?.(({ harness, result, refreshing }) => {
    if (result === null) {
      catalogEpoch.current.set(harness, { switching: Boolean(refreshing) })
      lastQuotaHoverRefreshAt.delete(harness)
      setQuota(current => current?.harness === harness ? undefined : current)
    } else if (catalogEpoch.current.get(harness)?.switching) {
      catalogEpoch.current.set(harness, { switching: false })
    }
    setCatalogs(current => ({ ...current, [harness]: result === null
      ? { status: refreshing ? 'switching' : 'invalidated', models: [] } : { status: 'ready', models: result.models ?? [] } }))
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
  const directoryGroups = directoryState.groups as readonly DshModelCatalogGroup[]
  const dshGroups: readonly DshModelCatalogGroup[] = dshRefresh !== undefined && dshRefresh.base === directoryGroups ? dshRefresh.groups : directoryGroups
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
  const displayRows = useMemo<readonly PickerRow[]>(
    () => viewingFavorites
      ? favoriteEntries.map(entry => ({ harness: entry.harness, model: entry.model }))
      : models.map(model => ({ harness: activeHarness, model })),
    [viewingFavorites, favoriteEntries, models, activeHarness],
  )
  const searching = searchQuery.trim() !== ''
  const allHarnessRows = useMemo<readonly PickerRow[]>(() => {
    if (!searching) return []
    const rows: PickerRow[] = []
    for (const id of harnesses) {
      let baseModels: readonly PickerModel[]
      if (id === 'dsh') {
        baseModels = dshModels
      } else {
        const providerInfo = providers.find(provider => provider.id === id)
        const cached = peekModels?.(id)
        const catalogList = catalogs[id]?.models ?? (cached?.ok === true ? cached.models : undefined) ?? providerInfo?.models ?? []
        const configured = availability.defaults?.[id]?.model ?? providerInfo?.defaultModel
        baseModels = configured !== undefined && !catalogList.some(item => matchesModel(item, configured))
          ? [...catalogList, { id: configured, name: configured }]
          : catalogList
      }
      const visible = baseModels.filter(item => modelAvailable(availability, id, item.id)
        && (!item.reasoningEfforts?.length || item.reasoningEfforts.some(level => levelAvailable(availability, id, item, level.id))))
      const ordered = resolveModelOrder(visible, availability.appearance?.modelOrder?.[id])
      for (const model of ordered) rows.push({ harness: id, model })
    }
    return rows
  }, [searching, harnesses, dshModels, providers, peekModels, catalogs, availability])
  const filteredDisplayRows = useMemo<readonly PickerRow[]>(() => {
    if (!searching) return displayRows
    const scored: { readonly row: PickerRow; readonly score: number; readonly index: number }[] = []
    allHarnessRows.forEach((row, index) => {
      const score = scoreModelSearch(row, searchQuery, harnessLabel(row.harness, t))
      if (score > 0) scored.push({ row, score, index })
    })
    scored.sort((a, b) => (b.score - a.score) || (a.index - b.index))
    return scored.map(entry => entry.row)
  }, [searching, displayRows, allHarnessRows, searchQuery, t])
  const groupedDisplay = useMemo(
    () => viewingFavorites || searching
      ? { grouped: false, groups: [] as readonly ProviderGroup[] }
      : groupPickerRows(activeHarness, displayRows, filteredDisplayRows),
    [viewingFavorites, searching, activeHarness, displayRows, filteredDisplayRows],
  )
  groupedListRef.current = groupedDisplay.grouped
  const insightRows = searching ? filteredDisplayRows : displayRows
  const insightModels = useMemo(
    () => insightRows.map(({ harness, model }) => insightIdentity(model, harness)),
    [insightRows],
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
    scope: JSON.stringify([sessionId, searching ? 'search' : viewingFavorites ? 'favorites' : activeHarness]),
    enabled: open && preferencesReady && showModelInsights,
    loadCatalog: open,
    layout: modelInsightLayout, anchor: menuRef, t, models: insightModels, supported: supportedModels,
  })
  const quotaInCard = quotaPosition === 'card' && showModelInsights
  const quotaHarness = quotaInCard ? insight.shownHarness
    : searching ? undefined : viewingFavorites ? favoriteHover ?? activeHarness : activeHarness
  const quotaCatalog = quotaHarness && quotaHarness !== 'dsh' ? catalogs[quotaHarness] : undefined
  useEffect(() => { setFavoriteHover(undefined) }, [open, viewingFavorites, searching, sessionId])
  // Aliases that resolve to one wire model repeat a display name; those rows
  // carry their selectable id so the duplicated names stay distinguishable.
  // When grouped by provider, only duplicates within the same provider repeat.
  const repeatedNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const { harness, model } of insightRows) {
      const scope = groupedDisplay.grouped ? `${harness}:${resolveModelProvider(model)?.id ?? ''}` : `${harness}`
      const key = `${scope}\0${model.name}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return new Set([...counts].filter(([, count]) => count > 1).map(([key]) => key))
  }, [insightRows, groupedDisplay.grouped])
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
          setDshRefresh({ base: directory?.store.getSnapshot().groups ?? directoryGroups, groups })
        } else if (directory && directoryState.status !== 'ready') {
          setDirectoryState(await directory.load())
        }
      } catch (reason: unknown) {
        setError(errorText(reason))
      } finally {
        if (refresh) setDshRefreshing(false)
      }
      return
    }
    const epoch = catalogEpoch.current.get(harness)
    if (epoch?.switching) return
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
      if (epoch !== catalogEpoch.current.get(harness)) return
      if (!result.ok) throw new Error(result.error ?? t('catalog.error'))
      setCatalogs(previous => showCached && previous[harness]?.models === result.models
        ? previous : { ...previous, [harness]: { status: 'ready', models: result.models ?? [] } })
    } catch (reason: unknown) {
      if (epoch !== catalogEpoch.current.get(harness)) return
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
      if (!directory || directoryState.status === 'ready') return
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
    if (searching) {
      for (const id of harnesses) {
        if (id === 'dsh') {
          if (directory && directoryState.status !== 'ready') void loadCatalog('dsh', false)
        } else if (catalogs[id] === undefined && peekModels?.(id)?.ok !== true) {
          void loadCatalog(id, false)
        }
      }
      return
    }
    if (viewingFavorites) {
      const targets = new Set(favoriteEntries.map(entry => entry.harness))
      for (const h of targets) void loadCatalog(h, false)
      return
    }
    void loadCatalog(activeHarness, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeHarness, viewingFavorites, searching, preferencesReady])

  useEffect(() => {
    if (!open || !preferencesReady || !showQuota || !quotaHarness || quotaHarness === 'dsh' || loadQuota === undefined) return
    if (quotaCatalog?.status === 'invalidated' || quotaCatalog?.status === 'switching') return
    let current = true
    let timer: number | undefined
    let attempts = 0
    // The Host answers with the previous result while a probe runs; ask again until it settles.
    const read = (): void => {
      void loadQuota(quotaHarness).then(value => {
        if (!current) return
        setQuota({ harness: quotaHarness, value })
        if ('refreshing' in value && value.refreshing === true && ++attempts < QUOTA_RETRY_LIMIT) {
          timer = window.setTimeout(read, QUOTA_RETRY_MS)
        }
      }, () => {
        if (current) setQuota({ harness: quotaHarness, value: { status: 'unavailable' } })
      })
    }
    read()
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [open, preferencesReady, showQuota, quotaHarness, quotaCatalog, loadQuota, quotaRefreshNonce])

  useEffect(() => {
    if (open) return
    setSearchQuery('')
    if (spinTimerRef.current !== undefined) {
      window.clearTimeout(spinTimerRef.current)
      spinTimerRef.current = undefined
    }
    setSpinHold(false)
  }, [open])

  useEffect(() => {
    if (!open || !preferencesReady) return
    searchInputRef.current?.focus({ preventScroll: true })
  }, [open, preferencesReady])

  useEffect(() => () => {
    if (spinTimerRef.current !== undefined) {
      window.clearTimeout(spinTimerRef.current)
      spinTimerRef.current = undefined
    }
    if (scrollPulseTimerRef.current !== undefined) {
      window.clearTimeout(scrollPulseTimerRef.current)
      scrollPulseTimerRef.current = undefined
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
        const response = await fetch(BRIDGE_SETTINGS_ROUTE, { headers: clientLocaleHeaders(), signal: controller.signal })
        if (!response.ok) return
        const body = await response.json() as { settings: PickerPreferences }
        if (!controller.signal.aborted) {
          setAvailability(body.settings ?? {})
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
      if (resizingRef.current !== null) return
      const rect = trigger.getBoundingClientRect()
      const clearance = window.getComputedStyle(document.documentElement).getPropertyValue('--dsh-frame-top-clearance')
      const safeTop = Math.max(8, Number.parseFloat(clearance) || 0)
      const availableAbove = rect.top - safeTop - 8
      const availableBelow = window.innerHeight - rect.bottom - 8
      const maxVisibleHeight = Math.max(availableAbove, availableBelow)
      const bucket = pickerSizeBucket(window.innerWidth, pickerLayout, pickerStyle, isDesktopApp)
      const resolvedSize = resolveStoredPickerSize(sizeMap[bucket], {
        width: window.innerWidth,
        height: window.innerHeight,
        maxVisibleHeight,
      })
      if (resolvedSize !== undefined) {
        menu.style.width = `${resolvedSize.width}px`
        menu.style.height = `${resolvedSize.height}px`
        menu.style.maxHeight = `${maxVisibleHeight}px`
        menu.dataset.customSize = 'true'
      } else {
        menu.style.removeProperty('width')
        menu.style.removeProperty('height')
        menu.style.removeProperty('max-height')
        delete menu.dataset.customSize
      }
      const width = menu.offsetWidth
      // Account for the Favorites divider so a small set of tabs stays on one row,
      // and only constrain the row width when tabs must wrap onto multiple rows.
      const tabCount = harnesses.length + (hasFavorites ? 1 : 0)
      if (width > 0 && tabCount > 0 && pickerLayout === 'stacked' && !searching) {
        const balancedWidth = computeStackedHarnessRowWidth(width, tabCount, hasFavorites)
        if (balancedWidth === undefined) menu.style.removeProperty('--harness-row-width')
        else menu.style.setProperty('--harness-row-width', `${balancedWidth}px`)
      } else {
        menu.style.removeProperty('--harness-row-width')
      }
      const centered = rect.left + (rect.width - width) / 2
      const left = Math.min(Math.max(8, centered), Math.max(8, window.innerWidth - width - 8))
      // Reserve room without moving the picker once a user starts hovering,
      // unless the information card fits beside the picker or the user pinned a custom size.
      const beside = modelInsightFitsBeside({ left, right: left + width }, window.innerWidth)
      if (resolvedSize === undefined && showModelInsights && !beside && availableAbove >= 420) {
        const reserved = Math.min(182, availableAbove - 300)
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
      syncScrollbar()
    }
    position()
    const raf = window.requestAnimationFrame(() => syncScrollbar())
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(position)
    observer?.observe(menu)
    if (listRef.current !== null) observer?.observe(listRef.current)
    window.addEventListener('resize', position)
    return () => {
      window.cancelAnimationFrame(raf)
      observer?.disconnect()
      window.removeEventListener('resize', position)
    }
  }, [open, catalog, activeHarness, viewingFavorites, searching, availability, directoryState, preferencesReady, harnesses.length, hasFavorites, pickerLayout, pickerStyle, showModelInsights, searchQuery, collapsedGroups, sizeMap, isDesktopApp])

  useEffect(() => {
    if (!open) return
    const onMouseDown = (event: MouseEvent): void => {
      const target = event.target as Node
      if (triggerRef.current?.contains(target) === true || menuRef.current?.contains(target) === true
        || (target instanceof Element && target.closest('[data-together-quota-details], [data-model-insight], [role="tooltip"]') !== null)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      if (searchQuery !== '') {
        event.preventDefault()
        setSearchQuery('')
        searchInputRef.current?.focus({ preventScroll: true })
        return
      }
      setOpen(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, searchQuery])

  if (sessionId === undefined) return null

  const commitHarnessLine = async (line: string): Promise<boolean> => {
    if (selectHarness !== undefined && line.startsWith('/harness ')) {
      const confirmed = await selectHarness(line.slice('/harness '.length))
      selectionStore?.set(sessionId, confirmed, rawProjectionRef.current)
      return true
    }
    return Boolean(command && await command(line))
  }

  const run = async (line: string): Promise<boolean> => {
    setBusy(true)
    setError(null)
    try {
      if (!await commitHarnessLine(line)) throw new Error(t('error.select'))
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
        headers: { 'content-type': 'application/json', ...clientLocaleHeaders() },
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

  const selectOrbit = async (harness: HarnessId | '', model?: PickerModel, effort?: string, close = true) => {
    if (!orbit || locked || busy) return
    setBusy(true)
    setError(null)
    try {
      if (!await orbit.select(harness, model, effort)) throw new Error(t('error.select'))
      if (close) setOpen(false)
    } catch (reason) {
      setError(errorText(reason))
    } finally { setBusy(false) }
  }

  const chooseModel = (harness: HarnessId, model: PickerModel): void => {
    insight.clear()
    // The row the user clicks is the row they see: the active row's displayed
    // level is the level to commit, not the model's default. For a non-active
    // row, the remembered per-model effort wins over the model's own default.
    const remembered = lookupRememberedEffort(effectiveEfforts, harness, model)
    const isActiveRow = viewingFavorites || searching
      ? harness === selected.harness && matchesPickerModel(model, committedModel, committedProvider)
      : harness === activeHarness && matchesPickerModel(model, previewModel, previewProvider)
    const activeEffort = viewingFavorites || searching ? committedEffort : previewEffort
    const preferred = (isActiveRow ? activeEffort : undefined)
      ?? remembered
      ?? model.defaultReasoningEffort
      ?? (isAcpHarness(harness) ? undefined : model.reasoningEfforts?.[0]?.id)
    const allowed = model.reasoningEfforts?.filter(level => levelAvailable(availability, harness, model, level.id))
    const hasHiddenLevel = allowed?.length !== model.reasoningEfforts?.length
    const effort = harness === 'kimi' && allowed?.length && !allowed.some(level => level.id === preferred)
      ? model.defaultReasoningEffort
      : preferred === undefined
      ? hasHiddenLevel ? allowed?.[0]?.id : undefined
      : levelAvailable(availability, harness, model, preferred) ? preferred : allowed?.[0]?.id
    if (orbit) return void selectOrbit(harness, model, effort)
    const fromFavorites = viewingFavorites && !searching
    if (effort !== undefined || rememberedPickerTab !== (fromFavorites ? 'favorites' : 'harness')) {
      rememberSelectionMeta(harness, model, effort, fromFavorites)
    }
    if (harness === 'dsh') {
      const provider = model.provider?.id
      void (async () => {
        setBusy(true)
        setError(null)
        try {
          if (provider !== undefined && directory) {
            assertSelectionOk(await directory.select({
              provider,
              model: model.id,
              ...(effort === undefined ? {} : { reasoningEffort: effort }),
            }))
          }
          if (!await commitHarnessLine('/harness dsh')) throw new Error(t('error.select'))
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
    if (orbit) return void selectOrbit(harness, model, effort, false)
    rememberSelectionMeta(harness, model, effort, viewingFavorites)
    if (harness === 'dsh') {
      const provider = model.provider?.id
      void (async () => {
        setBusy(true)
        setError(null)
        try {
          if (provider !== undefined && directory) {
            assertSelectionOk(await directory.select({ provider, model: model.id, reasoningEffort: effort }))
          }
          await commitHarnessLine('/harness dsh')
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

  const status = viewingFavorites || searching
    ? 'ready'
    : activeHarness === 'dsh' ? (dshRefreshing ? 'loading' : directoryState.status) : catalog?.status

  const activeQuota = showQuota && quota && quota.harness === quotaHarness && loadQuota !== undefined ? quota.value : undefined
  const quotaHint = activeQuota?.status === 'unavailable' && activeQuota.reason !== undefined
    ? t(`quota.${activeQuota.reason}`)
    : activeQuota === undefined || activeQuota.status === 'ready' ? undefined : t(`quota.${activeQuota.status}`)
  const refreshing = status === 'loading' || spinHold || catalog?.status === 'switching'
    || ((viewingFavorites || searching) && (dshRefreshing || insightRows.some(row => row.harness !== 'dsh' && catalogs[row.harness]?.status === 'switching')))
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
    if (!refreshOnQuotaHover || busy || refreshing || !loadQuota || !quotaHarness || quotaHarness === 'dsh') return
    const last = lastQuotaHoverRefreshAt.get(quotaHarness)
    if (last !== undefined && Date.now() - last < QUOTA_HOVER_COOLDOWN_MS) return
    lastQuotaHoverRefreshAt.set(quotaHarness, Date.now())
    void loadQuota(quotaHarness, 'auto').then(() => setQuotaRefreshNonce(value => value + 1), () => {
      // Keep the last snapshot visible when the background request fails.
      lastQuotaHoverRefreshAt.delete(quotaHarness)
    })
  }
  const quotaView = activeQuota?.status === 'ready'
    ? <HarnessQuota key={quotaHarness} quota={activeQuota} style={quotaStyle} t={t} embedded={quotaInCard}
        onOpen={refreshOnQuotaHover ? handleQuotaHoverOpen : undefined} /> : null

  const toggleGroup = (groupKey: string): void => {
    insight.clear()
    setCollapsedGroups(previous => {
      const next = new Set(previous)
      if (next.has(groupKey)) next.delete(groupKey)
      else next.add(groupKey)
      writeCollapsedGroups(next)
      return next
    })
  }

  const beginResize = (edge: ResizeEdge) => (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    const menu = menuRef.current
    const trigger = triggerRef.current
    if (menu === null || trigger === null) return
    event.preventDefault()
    event.stopPropagation()
    insight.clear()
    const menuRect = menu.getBoundingClientRect()
    const triggerRect = trigger.getBoundingClientRect()
    const clearance = window.getComputedStyle(document.documentElement).getPropertyValue('--dsh-frame-top-clearance')
    const safeTop = Math.max(8, Number.parseFloat(clearance) || 0)
    const availableAbove = triggerRect.top - safeTop - 8
    const availableBelow = window.innerHeight - triggerRect.bottom - 8
    const maxVisibleHeight = Math.max(MIN_PICKER_HEIGHT, Math.max(availableAbove, availableBelow))
    const bucket = pickerSizeBucket(window.innerWidth, pickerLayout, pickerStyle, isDesktopApp)
    resizingRef.current = {
      edge,
      startX: event.clientX,
      startY: event.clientY,
      startWidth: menuRect.width,
      startHeight: menuRect.height,
      startLeft: menuRect.left,
      startBottom: menuRect.bottom,
      safeTop,
      maxVisibleHeight,
      bucket,
      width: menuRect.width,
      height: menuRect.height,
    }
    menu.dataset.resizing = 'true'
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  const moveResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const active = resizingRef.current
    const menu = menuRef.current
    if (active === null || menu === null) return
    const vw = window.innerWidth
    const vh = window.innerHeight
    const maxW = Math.max(MIN_PICKER_WIDTH, Math.min(vw - 16, Math.floor(vw * MAX_PICKER_WIDTH_RATIO)))
    const maxH = Math.max(MIN_PICKER_HEIGHT, Math.min(active.maxVisibleHeight, Math.floor(vh * MAX_PICKER_HEIGHT_RATIO)))
    let nextW = active.startWidth
    let nextH = active.startHeight
    let nextLeft = active.startLeft
    const dx = event.clientX - active.startX
    const dy = event.clientY - active.startY
    if (active.edge === 'right' || active.edge === 'top-right') {
      nextW = Math.min(maxW, Math.max(MIN_PICKER_WIDTH, Math.round(active.startWidth + dx)))
      nextLeft = Math.min(Math.max(8, active.startLeft), Math.max(8, vw - nextW - 8))
    } else if (active.edge === 'left' || active.edge === 'top-left') {
      nextW = Math.min(maxW, Math.max(MIN_PICKER_WIDTH, Math.round(active.startWidth - dx)))
      const rightEdge = active.startLeft + active.startWidth
      nextLeft = Math.min(Math.max(8, rightEdge - nextW), Math.max(8, vw - nextW - 8))
    }
    if (active.edge === 'top' || active.edge === 'top-left' || active.edge === 'top-right') {
      nextH = Math.min(maxH, Math.max(MIN_PICKER_HEIGHT, Math.round(active.startHeight - dy)))
    }
    const nextTop = Math.min(
      Math.max(active.safeTop, active.startBottom - nextH),
      Math.max(8, vh - nextH - 8),
    )
    active.width = nextW
    active.height = nextH
    menu.style.width = `${nextW}px`
    menu.style.height = `${nextH}px`
    menu.style.maxHeight = `${active.maxVisibleHeight}px`
    menu.style.left = `${nextLeft}px`
    menu.style.top = `${nextTop}px`
    menu.dataset.customSize = 'true'
    syncScrollbar()
  }

  const endResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const active = resizingRef.current
    if (active === null) return
    resizingRef.current = null
    if (menuRef.current !== null) delete menuRef.current.dataset.resizing
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
    const vw = Math.max(1, window.innerWidth)
    const vh = Math.max(1, window.innerHeight)
    const ratio: PickerSizeRatio = {
      widthRatio: Number((active.width / vw).toFixed(4)),
      heightRatio: Number((active.height / vh).toFixed(4)),
    }
    writePickerSizeRatio(active.bucket, ratio)
    setSizeMap(previous => ({ ...previous, [active.bucket]: ratio }))
  }

  const resetResize = (): void => {
    const bucket = pickerSizeBucket(window.innerWidth, pickerLayout, pickerStyle, isDesktopApp)
    writePickerSizeRatio(bucket, undefined)
    setSizeMap(previous => {
      if (!(bucket in previous)) return previous
      const next = { ...previous }
      delete next[bucket]
      return next
    })
  }

  const onScrollTrackPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || event.target !== scrollTrackRef.current) return
    const list = listRef.current
    const track = scrollTrackRef.current
    const thumb = scrollThumbRef.current
    if (list === null || track === null || thumb === null) return
    const maxScroll = list.scrollHeight - list.clientHeight
    if (maxScroll <= 1) return
    event.preventDefault()
    event.stopPropagation()
    const trackRect = track.getBoundingClientRect()
    const thumbHeight = thumb.offsetHeight || 24
    const maxOffset = Math.max(1, trackRect.height - thumbHeight)
    const targetOffset = Math.min(maxOffset, Math.max(0, event.clientY - trackRect.top - thumbHeight / 2))
    list.scrollTop = Math.round((targetOffset / maxOffset) * maxScroll)
    syncScrollbar()
  }

  const onScrollThumbPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    const list = listRef.current
    const track = scrollTrackRef.current
    const thumb = scrollThumbRef.current
    if (list === null || track === null || thumb === null) return
    const maxScroll = list.scrollHeight - list.clientHeight
    if (maxScroll <= 1) return
    event.preventDefault()
    event.stopPropagation()
    const trackHeight = track.clientHeight || Math.max(1, list.clientHeight - 8)
    const thumbHeight = thumb.offsetHeight || 24
    scrollDragRef.current = {
      startY: event.clientY,
      startScrollTop: list.scrollTop,
      maxScroll,
      maxOffset: Math.max(1, trackHeight - thumbHeight),
    }
    track.dataset.dragging = 'true'
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  const onScrollThumbPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = scrollDragRef.current
    const list = listRef.current
    if (drag === null || list === null) return
    const dy = event.clientY - drag.startY
    list.scrollTop = Math.min(drag.maxScroll, Math.max(0, drag.startScrollTop + (dy / drag.maxOffset) * drag.maxScroll))
    syncScrollbar()
  }

  const onScrollThumbPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (scrollDragRef.current === null) return
    scrollDragRef.current = null
    if (scrollTrackRef.current !== null) delete scrollTrackRef.current.dataset.dragging
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
  }

  const isRowActive = (rowHarness: HarnessId, model: PickerModel): boolean => viewingFavorites || searching
    ? rowHarness === selected.harness && matchesPickerModel(model, committedModel, committedProvider)
    : matchesPickerModel(model, previewModel, previewProvider)

  const renderModelRow = ({ harness: rowHarness, model }: PickerRow, groupName?: string) => {
    const offeredLevels = (model.reasoningEfforts ?? []).filter(level => levelAvailable(availability, rowHarness, model, level.id))
    const levels = rowHarness === 'kimi'
      ? offeredLevels.map(level => ({ ...level, name: effortLabel(level.id, t, level.name) })) : offeredLevels
    const active = isRowActive(rowHarness, model)
    const provider = resolveModelProvider(model)
    const repeatScope = groupedDisplay.grouped ? `${rowHarness}:${provider?.id ?? ''}` : `${rowHarness}`
    const isRepeated = repeatedNames.has(`${repeatScope}\0${model.name}`)
    const providerLabel = !groupedDisplay.grouped && rowHarness === 'dsh' && dshGroups.length > 1 ? model.provider?.name : undefined
    const rawDescription = groupName !== undefined && model.description !== undefined && sameLabel(model.description, groupName)
      ? undefined
      : model.description
    const candidate = providerLabel ?? (isRepeated
      ? model.id
      : rawDescription ?? model.resolvedModel)
    // A meta line repeating the display name tells the user nothing;
    // when no Harness metadata applies, fall back to Model Insights description.
    const primaryMeta = candidate !== undefined && (providerLabel !== undefined || !sameLabel(candidate, model.name))
      ? candidate
      : undefined
    const meta = pickerStyle === 'compact'
      ? (searching ? providerLabel ?? (isRepeated ? model.id : undefined) : (isRepeated ? model.id : undefined))
      : (primaryMeta ?? insight.describeModel(insightIdentity(model, rowHarness)))
    const key = model.provider === undefined
      ? `${rowHarness}:${model.id}`
      : JSON.stringify([rowHarness, model.provider.id, model.id])
    const icon = modelIconFor(model, rowHarness)
    const favorited = isFavorited(rowHarness, model)
    const remembered = lookupRememberedEffort(effectiveEfforts, rowHarness, model)
    const preferredEffort = active
      ? (viewingFavorites || searching ? committedEffort : previewEffort) ?? remembered ?? model.defaultReasoningEffort
      : remembered ?? model.defaultReasoningEffort
    const sliderValue = rowHarness === 'kimi' && !levels.some(level => level.id === preferredEffort)
      ? model.defaultReasoningEffort : preferredEffort
    const fixedEffort = rowHarness === 'kimi' && levels.length === 1 ? levels[0]?.id
      : levels.length < 2 && rowHarness === 'cursor' && model.defaultReasoningEffort !== undefined
      ? model.defaultReasoningEffort
      : undefined
    const showHarnessBadge = viewingFavorites || searching
    const hasFoot = levels.length >= 2 || fixedEffort !== undefined || showHarnessBadge
    const preview = () => {
      if (viewingFavorites && !quotaInCard) setFavoriteHover(rowHarness)
      insight.preview(key, {
        ...insightIdentity(model, rowHarness), name: model.name, icon, harnessId: rowHarness,
        ...(rowHarness === 'kimi' ? { kimi: model } : {}),
      })
    }
    return (
      <div key={key} className={css.modelRow} data-active={active} data-favorited={favorited} data-in-favorites={viewingFavorites} data-in-search={searching}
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
            {showHarnessBadge ? (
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
                {fixedEffort === 'on' && model.nativeFeatures?.includes('always_thinking')
                  ? t('insight.always_thinking') : effortLabel(fixedEffort, t)}
              </span>
            ) : null}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className={css.root}>
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        aria-label={orbit ? t('picker.externalModel') : t('trigger.aria')}
        aria-haspopup="dialog" aria-expanded={open}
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
          data-picker-style={pickerStyle}
          data-searching={searching}
          role="dialog"
          aria-label={t('menu.title')}
        >
          <div
            className={`${css.resizeHandle} ${css.resizeTop}`}
            data-resize-handle="top"
            title={t('menu.resizeHandle')}
            onPointerDown={beginResize('top')}
            onPointerMove={moveResize}
            onPointerUp={endResize}
            onPointerCancel={endResize}
            onDoubleClick={resetResize}
          />
          <div
            className={`${css.resizeHandle} ${css.resizeLeft}`}
            data-resize-handle="left"
            title={t('menu.resizeHandle')}
            onPointerDown={beginResize('left')}
            onPointerMove={moveResize}
            onPointerUp={endResize}
            onPointerCancel={endResize}
            onDoubleClick={resetResize}
          />
          <div
            className={`${css.resizeHandle} ${css.resizeRight}`}
            data-resize-handle="right"
            title={t('menu.resizeHandle')}
            onPointerDown={beginResize('right')}
            onPointerMove={moveResize}
            onPointerUp={endResize}
            onPointerCancel={endResize}
            onDoubleClick={resetResize}
          />
          <div
            className={`${css.resizeHandle} ${css.resizeTopLeft}`}
            data-resize-handle="top-left"
            title={t('menu.resizeHandle')}
            onPointerDown={beginResize('top-left')}
            onPointerMove={moveResize}
            onPointerUp={endResize}
            onPointerCancel={endResize}
            onDoubleClick={resetResize}
          />
          <div
            className={`${css.resizeHandle} ${css.resizeTopRight}`}
            data-resize-handle="top-right"
            title={t('menu.resizeHandle')}
            onPointerDown={beginResize('top-right')}
            onPointerMove={moveResize}
            onPointerUp={endResize}
            onPointerCancel={endResize}
            onDoubleClick={resetResize}
          />
          <div className={css.pickerBody}>
            {searching ? null : (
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
            )}
            <div className={css.modelPane}>
              {error === null ? null : <div className={css.error} role="status">{error}</div>}
              {!viewingFavorites && !searching && catalog?.status === 'error' ? (
                <div className={css.error} role="status">{catalog.error ?? t('catalog.error')}</div>
              ) : null}
              {preferencesReady ? (
                <div className={css.searchBar} data-picker-search="true" data-active={searching}>
                  <Mark svg={SEARCH_SVG} className={css.searchIcon} />
                  <input
                    ref={searchInputRef}
                    type="text"
                    role="searchbox"
                    className={css.searchInput}
                    value={searchQuery}
                    placeholder={t('menu.searchPlaceholder')}
                    aria-label={t('menu.searchPlaceholder')}
                    disabled={busy}
                    onChange={event => {
                      insight.clear()
                      setSearchQuery(event.target.value)
                    }}
                  />
                  {searchQuery === '' ? null : (
                    <button
                      type="button"
                      className={css.searchClear}
                      aria-label={t('menu.searchClear')}
                      title={t('menu.searchClear')}
                      onClick={() => {
                        setSearchQuery('')
                        searchInputRef.current?.focus({ preventScroll: true })
                      }}
                    >
                      <Mark svg={CLEAR_SVG} className={css.searchClearIcon} />
                    </button>
                  )}
                </div>
              ) : null}
              <div className={css.listViewport}>
                <div
                  ref={listRef}
                  className={css.list}
                  onScroll={() => {
                    insight.clear()
                    syncScrollbar(true)
                  }}
                >
                  {!preferencesReady || (!viewingFavorites && !searching && displayRows.length === 0 && (status === 'loading' || status === 'switching'))
                    ? <div className={css.status} role="status">{t('catalog.loading')}</div>
                    : !searching && displayRows.length === 0 && (viewingFavorites || status !== 'error')
                    ? viewingFavorites
                      ? <div className={css.status}>{t('menu.favoritesEmpty')}</div>
                      : isAcpHarness(activeHarness) && offered.length === 0 && status === 'ready'
                        ? <button type="button" className={css.modelButton} disabled={busy}
                          onClick={() => { if (orbit) return void selectOrbit(activeHarness); void run(`/harness ${activeHarness} @native @native`).then(ok => { if (ok) setOpen(false) }) }}>{t('manage.modelNative')}</button>
                        : <div className={css.status}>{t('catalog.empty')}</div>
                    : filteredDisplayRows.length === 0
                    ? <div className={css.status} role="status">{t('menu.searchNoMatch')}</div>
                    : groupedDisplay.grouped
                    ? groupedDisplay.groups.map(group => {
                      const collapsed = collapsedGroups.has(group.key)
                      const hasActive = group.rows.some(row => isRowActive(row.harness, row.model))
                      return (
                        <div key={group.key} className={css.providerGroup} data-provider-group={group.id} data-collapsed={collapsed}>
                          <button
                            type="button"
                            className={css.providerHeader}
                            aria-expanded={!collapsed}
                            aria-label={t('menu.providerGroupToggle').replace('{name}', group.name)}
                            data-has-active={hasActive}
                            onClick={() => toggleGroup(group.key)}
                          >
                            <Mark svg={CHEVRON_SVG} className={css.providerChevron} />
                            <span className={css.providerName} title={group.name}>{group.name}</span>
                            {hasActive ? <span className={css.providerActiveDot} aria-hidden="true" /> : null}
                            <span className={css.providerCount}>{group.rows.length}</span>
                          </button>
                          {collapsed ? null : (
                            <div className={css.providerRows}>
                              {group.rows.map(row => renderModelRow(row, group.name))}
                            </div>
                          )}
                        </div>
                      )
                    })
                    : filteredDisplayRows.map(row => renderModelRow(row))}
                </div>
                <div
                  ref={scrollTrackRef}
                  className={css.scrollbarTrack}
                  data-picker-scrollbar="true"
                  aria-hidden="true"
                  onPointerDown={onScrollTrackPointerDown}
                >
                  <div
                    ref={scrollThumbRef}
                    className={css.scrollbarThumb}
                    data-picker-scrollbar-thumb="true"
                    onPointerDown={onScrollThumbPointerDown}
                    onPointerMove={onScrollThumbPointerMove}
                    onPointerUp={onScrollThumbPointerUp}
                    onPointerCancel={onScrollThumbPointerUp}
                  />
                </div>
              </div>
            </div>
          </div>
          {modelOptions === undefined || !conversation ? null : (
            <div className={css.options}>
              <ModelMenuOptions
                host={modelOptions}
                sessionId={String(sessionId)}
                runtime={conversation.runtime}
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
              {orbit && <button type="button" className={css.automatic} aria-pressed={orbit.automatic}
                title={t('picker.autoDesc')} disabled={busy || locked} onClick={() => void selectOrbit('')}>{t('picker.auto')}</button>}
              {!quotaInCard && quotaView}
              {!ccSwitchReady ? null : (
                <Tooltip label={t('menu.ccSwitch')} side="top" portal>
                  <button
                    type="button"
                    className={css.refresh}
                    aria-label={t('menu.ccSwitch')}
                    disabled={busy}
                    onClick={() => {
                      insight.clear()
                      setOpen(false)
                      openCcSwitchModal(typeof window === 'undefined' ? undefined : window, viewingFavorites ? selected.harness : activeHarness)
                    }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" aria-hidden="true">
                      <path d="M12.6 2.6 11.4 9.5" />
                      <path d="M7.6 3.5 10.6 9.8" />
                      <path d="M18.3 5.2 13.7 10.5" />
                      <path d="M21.4 10.2 14.4 12.1" />
                      <path d="M21.3 15.2 14.4 13.6" />
                      <path d="M18.5 19.6 13.5 14.9" />
                      <path d="M13.5 21.4 12.2 15.2" />
                      <path d="M9.1 21.3 10.2 15.1" />
                      <path d="M5.2 18.8 9.2 14.3" />
                      <path d="M2.8 14.6 8.9 12.9" />
                      <path d="M2.9 9.7 9.1 10.9" />
                      <path d="M5.1 6.1 9.6 9.9" />
                    </svg>
                  </button>
                </Tooltip>
              )}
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
      {insight.renderCard(quotaInCard ? quotaView : null)}
    </div>
  )
}
