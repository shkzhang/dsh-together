/**
 * Composer Harness seat: one chip showing the active Harness mark, model, and
 * reasoning effort. The card's top row switches Harness by icon and its body
 * lists that Harness's models, each with an inline effort slider that matches
 * the effort levels the model itself advertises.
 * @module dsh-federated-harness/client/HarnessSelector
 */

import {
  useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties,
} from 'react'
import { createPortal } from 'react-dom'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { ModelSelection, RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { FederatedHarnessProjection } from '../projection.ts'
import type { FederatedModelsResult } from '../invocations.ts'
import type { HarnessId, HarnessMode, HarnessModelInfo, HarnessReasoningEffort } from '../contracts.ts'
import { harnessIcon, modelIconFor } from './icons.ts'
import { seatPreviewing, seatRoute } from './decisions.ts'
import { Mark } from './Mark.tsx'
import { HarnessModelMark } from './HarnessModelMark.tsx'
import css from './HarnessSelector.module.css'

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
  readonly command: (line: string) => Promise<boolean>
  readonly loadModels: (harness: string, refresh: boolean) => Promise<FederatedModelsResult>
}

/** Runtime props, injected face, and the plugin's locale dictionaries. */
export type HarnessSelectorProps =
  PropsRuntime<'conversation.input.model'>
  & InjectFace<HarnessSelectorInjected>
  & PropsLocale<'federatedHarness'>

type ExternalHarness = Exclude<HarnessId, 'dsh'>

interface CatalogState {
  readonly status: 'loading' | 'ready' | 'error'
  readonly models: readonly HarnessModelInfo[]
  readonly source?: 'native' | 'profile'
  readonly fetchedAt?: string
  readonly error?: string
}

const MEASURE_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }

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

function modeLabel(mode: HarnessMode, t: HarnessSelectorProps['t']): string {
  return t(`mode.${mode}` as never)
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
 * One model row's effort slider. Moving the thumb previews the level under it
 * and releasing commits that level, which also selects the row's model — so a
 * single gesture picks both.
 */
function EffortSlider(
  { levels, value, disabled, onCommit }: {
    readonly levels: readonly HarnessReasoningEffort[]
    readonly value: string | undefined
    readonly disabled: boolean
    readonly onCommit: (effort: string) => void
  },
) {
  const selected = Math.max(0, levels.findIndex(level => level.id === value))
  const [index, setIndex] = useState(selected)
  const [dragging, setDragging] = useState(false)
  // A drag owns the thumb until it is released; otherwise the committed level
  // from the projection decides where it rests.
  useEffect(() => { if (!dragging) setIndex(selected) }, [selected, dragging])
  const level = levels[index]
  // Releasing the thumb (or a key) commits even when the level did not move:
  // clicking the displayed level is how the user selects that model+level
  // pair, and re-applying the pair is an idempotent /harness command.
  const commit = (): void => {
    if (level !== undefined) onCommit(level.id)
  }
  return (
    <span className={css.slider}>
      <span className={css.effortName} data-dragging={dragging}>
        {level?.name ?? ''}
      </span>
      <span className={css.track}>
        <input
          type="range"
          className={css.range}
          min={0}
          max={Math.max(0, levels.length - 1)}
          step={1}
          value={index}
          disabled={disabled || levels.length < 2}
          aria-label="reasoning effort"
          aria-valuetext={level?.name}
          onChange={event => setIndex(Number(event.target.value))}
          onPointerDown={() => setDragging(true)}
          onPointerUp={() => {
            setDragging(false)
            commit()
          }}
          onPointerCancel={() => setDragging(false)}
          onBlur={() => setDragging(false)}
          onKeyUp={event => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
            commit()
          }}
        />
        <span className={css.ticks} aria-hidden>
          {levels.map((candidate, position) => (
            <span key={candidate.id} className={css.tick} data-on={position <= index} />
          ))}
        </span>
      </span>
    </span>
  )
}

/**
 * Render the composer Harness seat.
 * @param props - runtime session seat, injected directory/command/Remote access, and locale.
 * @returns the trigger chip and, while open, the model card.
 */
export function HarnessSelector(
  { locked, sessionId, useProjection, directory, command, loadModels, t }: HarnessSelectorProps,
) {
  const projection = useProjection('federatedHarness') as FederatedHarnessProjection | undefined
  const [directoryState, setDirectoryState] = useState<ModelDirectoryState>(() => directory.store.getSnapshot())
  const [open, setOpen] = useState(false)
  const [previewHarness, setPreviewHarness] = useState<HarnessId | undefined>(undefined)
  const [previewMode, setPreviewMode] = useState<HarnessMode | undefined>(undefined)
  const [catalogs, setCatalogs] = useState<Partial<Record<ExternalHarness, CatalogState>>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [menuPos, setMenuPos] = useState<CSSProperties | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => directory.store.subscribe(() => setDirectoryState(directory.store.getSnapshot())), [directory])

  const selected = projection?.selected ?? { harness: 'dsh' as const, mode: 'default' as const }
  const providers = projection?.providers ?? []
  const harnesses = useMemo<readonly HarnessId[]>(
    () => ['dsh', ...providers.map(provider => provider.id)],
    [providers],
  )
  const shown = seatRoute(selected, open, {
    ...(previewHarness === undefined ? {} : { harness: previewHarness }),
    ...(previewMode === undefined ? {} : { mode: previewMode }),
  })
  const activeHarness = shown.harness
  const activeMode = shown.mode
  // A mode the user previewed in THIS interaction is an explicit choice and
  // rides the commit command; anything else stays unnamed, so the server keeps
  // the session's mode instead of re-cementing an inherited one as remembered.
  const explicitModeArg = previewMode === undefined ? '' : ` ${previewMode}`
  const previewing = seatPreviewing(selected, shown)

  const external = activeHarness === 'dsh'
    ? undefined
    : providers.find(provider => provider.id === activeHarness)
  const catalog = activeHarness === 'dsh' ? undefined : catalogs[activeHarness]
  const dshModels = useMemo<readonly HarnessModelInfo[]>(
    () => directoryState.groups.flatMap(group => group.models.map(model => ({
      id: model.id,
      name: model.name,
      // The provider name only tells the rows apart while several providers
      // contribute models; alone it would repeat on every row.
      ...(directoryState.groups.length > 1 ? { description: group.name } : {}),
      ...(model.reasoning === undefined ? {} : {
        reasoningEfforts: model.reasoning.efforts.map(effort => ({ id: effort.id, name: effort.name })),
        ...(model.reasoning.defaultEffort === undefined
          ? {}
          : { defaultReasoningEffort: model.reasoning.defaultEffort }),
      }),
    }))),
    [directoryState.groups],
  )
  const committedExternal = selected.harness === 'dsh'
    ? undefined
    : providers.find(provider => provider.id === selected.harness)
  const committedCatalog = selected.harness === 'dsh' ? undefined : catalogs[selected.harness]
  const committedModels = selected.harness === 'dsh'
    ? dshModels
    : committedCatalog?.models ?? committedExternal?.models ?? []
  const committedModel = selected.harness === 'dsh'
    ? directoryState.current?.model
    : selected.model ?? committedExternal?.defaultModel ?? committedModels[0]?.id
  const committedModelInfo = committedModels.find(model => model.id === committedModel)
  const committedEffort = (selected.harness === 'dsh'
    ? directoryState.current?.reasoningEffort
    : selected.effort) ?? committedModelInfo?.defaultReasoningEffort
  const models = activeHarness === 'dsh' ? dshModels : catalog?.models ?? external?.models ?? []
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
      ? selected.model ?? external?.defaultModel ?? models[0]?.id
      : external?.defaultModel ?? models[0]?.id
  const previewModelInfo = models.find(model => model.id === previewModel)
  // A selection omits the effort when the user never chose one; the knob then
  // shows the level the model itself would default to, which is what the Host
  // applies on the next request.
  const previewEffort = (activeHarness === 'dsh'
    ? directoryState.current?.reasoningEffort
    : selected.harness === activeHarness ? selected.effort : undefined) ?? previewModelInfo?.defaultReasoningEffort
  const currentName = committedModelInfo?.name ?? committedModel

  const loadCatalog = async (harness: HarnessId, refresh: boolean): Promise<void> => {
    if (harness === 'dsh') {
      try {
        setDirectoryState(await directory.load())
      } catch (reason: unknown) {
        setError(errorText(reason))
      }
      return
    }
    setCatalogs(previous => ({
      ...previous,
      [harness]: { status: 'loading', models: previous[harness]?.models ?? [] },
    }))
    try {
      const result = await loadModels(harness, refresh)
      if (!result.ok) throw new Error(result.error ?? t('catalog.error'))
      setCatalogs(previous => ({
        ...previous,
        [harness]: {
          status: 'ready',
          models: result.models ?? [],
          ...(result.source === undefined ? {} : { source: result.source }),
          ...(result.fetchedAt === undefined ? {} : { fetchedAt: result.fetchedAt }),
        },
      }))
    } catch (reason: unknown) {
      setCatalogs(previous => ({
        ...previous,
        [harness]: {
          status: 'error',
          models: previous[harness]?.models ?? [],
          error: errorText(reason),
        },
      }))
    }
  }

  useEffect(() => {
    if (!open) return
    void loadCatalog(activeHarness, false)
    // Catalog loads follow the card opening and the previewed Harness only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeHarness])

  useEffect(() => {
    if (selected.harness === 'dsh') return
    // Warm the selected Harness's catalog so the chip shows the product's own
    // display name before the card is ever opened.
    void loadCatalog(selected.harness, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected.harness])

  useLayoutEffect(() => {
    if (!open) {
      setMenuPos(null)
      return
    }
    const trigger = triggerRef.current
    const menu = menuRef.current
    if (trigger === null || menu === null) return
    const rect = trigger.getBoundingClientRect()
    const width = menu.offsetWidth
    const height = menu.offsetHeight
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8))
    const above = rect.top - height - 8
    const top = above >= 8
      ? above
      : Math.min(rect.bottom + 8, Math.max(8, window.innerHeight - height - 8))
    setMenuPos({ left, top })
  }, [open, catalogs, activeHarness])

  useEffect(() => {
    if (!open) return
    const onMouseDown = (event: MouseEvent): void => {
      const target = event.target as Node
      if (triggerRef.current?.contains(target) === true || menuRef.current?.contains(target) === true) return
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

  const chooseMode = (mode: HarnessMode): void => {
    if (mode === activeMode) return
    setPreviewMode(mode)
  }

  const chooseModel = (model: HarnessModelInfo): void => {
    // The row the user clicks is the row they see: the active row's displayed
    // level is the level to commit, not the model's default — otherwise
    // re-selecting a highlighted low row would silently become medium.
    const effort = (model.id === previewModel ? previewEffort : undefined)
      ?? model.defaultReasoningEffort
      ?? model.reasoningEfforts?.[0]?.id
    if (activeHarness === 'dsh') {
      const group = directoryState.groups.find(candidate =>
        candidate.models.some(item => item.id === model.id))
      void (async () => {
        setBusy(true)
        setError(null)
        try {
          if (group !== undefined) {
            assertSelectionOk(await directory.select({
              provider: group.id,
              model: model.id,
              ...(effort === undefined ? {} : { reasoningEffort: effort }),
            }))
          }
          if (!await command(`/harness dsh${explicitModeArg}`)) throw new Error(t('error.select'))
        } catch (reason: unknown) {
          setError(errorText(reason))
        } finally {
          setBusy(false)
        }
      })()
      return
    }
    void (async () => {
      const suffix = effort === undefined ? '' : ` ${effort}`
      // An unpreviewed mode stays unnamed: the server keeps the session's mode,
      // and the remembered default stops tracking a mode the user never chose.
      await run(`/harness ${activeHarness}${explicitModeArg} ${model.id}${suffix}`)
    })()
  }

  const chooseEffort = (model: HarnessModelInfo, effort: string): void => {
    if (activeHarness === 'dsh') {
      const group = directoryState.groups.find(candidate =>
        candidate.models.some(item => item.id === model.id))
      void (async () => {
        setBusy(true)
        setError(null)
        try {
          if (group !== undefined) {
            assertSelectionOk(await directory.select({ provider: group.id, model: model.id, reasoningEffort: effort }))
          }
          await command(`/harness dsh${explicitModeArg}`)
        } catch (reason: unknown) {
          setError(errorText(reason))
        } finally {
          setBusy(false)
        }
      })()
      return
    }
    void run(`/harness ${activeHarness}${explicitModeArg} ${model.id} ${effort}`)
  }

  const status = catalog?.status
  const sourceLabel = activeHarness === 'dsh'
    ? `${t('catalog.dsh')} · ${models.length}`
    : status === 'loading'
      ? t('catalog.loading')
      : status === 'error'
        ? `${t('catalog.error')}${catalog?.error === undefined ? '' : `: ${catalog.error}`}`
        : status === 'ready'
          ? `${catalog?.source === 'profile' ? t('catalog.profile') : t('catalog.native')} · ${models.length}`
          : t('catalog.pending')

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
          setPreviewHarness(selected.harness)
          setPreviewMode(selected.mode)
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
          style={menuPos ?? MEASURE_STYLE}
          role="dialog"
          aria-label={t('menu.title')}
        >
          <div className={css.harnessRow} role="tablist" aria-label={t('menu.harness')}>
            {harnesses.map(id => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={id === activeHarness}
                aria-label={harnessLabel(id, t)}
                title={harnessLabel(id, t)}
                className={css.harnessTab}
                data-active={id === activeHarness}
                disabled={busy}
                onClick={() => chooseHarness(id)}
              >
                <Mark svg={harnessIcon(id)} className={css.harnessMark} />
              </button>
            ))}
            <span className={css.modeGroup}>
              {(['default', 'plan'] as const).map(mode => (
                <button
                  key={mode}
                  type="button"
                  className={css.modeButton}
                  data-active={mode === activeMode}
                  disabled={busy}
                  onClick={() => chooseMode(mode)}
                >
                  {modeLabel(mode, t)}
                </button>
              ))}
            </span>
          </div>
          {error === null ? null : <div className={css.error} role="status">{error}</div>}
          <div className={css.list}>
            {models.length === 0 && status !== 'loading'
              ? <div className={css.status}>{t('catalog.empty')}</div>
              : models.map(model => {
                const levels = model.reasoningEfforts ?? []
                const active = model.id === previewModel
                const candidate = repeatedNames.has(model.name)
                  ? model.id
                  : model.description ?? model.resolvedModel
                // A meta line repeating the display name tells the user nothing.
                const meta = candidate !== undefined && !sameLabel(candidate, model.name)
                  ? candidate
                  : undefined
                return (
                  <div key={model.id} className={css.modelRow} data-active={active}>
                    <button
                      type="button"
                      className={css.modelButton}
                      title={model.id}
                      disabled={busy}
                      onClick={() => chooseModel(model)}
                    >
                      <Mark svg={modelIconFor(model, activeHarness)} className={css.modelMark} />
                      <span className={css.modelCopy}>
                        <span className={css.modelName}>{model.name}</span>
                        {meta === undefined ? null : <span className={css.modelMeta}>{meta}</span>}
                      </span>
                    </button>
                    {levels.length === 0 ? null : (
                      <EffortSlider
                        levels={levels}
                        value={active ? previewEffort : model.defaultReasoningEffort}
                        disabled={busy}
                        onCommit={effort => chooseEffort(model, effort)}
                      />
                    )}
                  </div>
                )
              })}
          </div>
          <div className={css.footer}>
            {previewing ? <span className={css.preview}>{t('menu.preview')}</span> : null}
            <span className={css.source}>{sourceLabel}</span>
            {activeHarness === 'dsh'
              ? null
              : (
                <button
                  type="button"
                  className={css.refresh}
                  disabled={busy || status === 'loading'}
                  onClick={() => { void loadCatalog(activeHarness, true) }}
                >
                  {t('menu.refresh')}
                </button>
              )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
