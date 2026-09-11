/**
 * Composer Harness seat: one chip showing the active Harness, model, and
 * reasoning effort, opening a DSH-styled card whose rows drill into the
 * Harness, mode, model, and effort lists. Model rows come from each product's
 * native catalog through the Host Remote namespace; DSH rows keep using the
 * shared model directory.
 * @module dsh-federated-harness/client/HarnessSelector
 */

import {
  useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties,
} from 'react'
import { createPortal } from 'react-dom'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'
import type { FederatedHarnessProjection } from '../projection.ts'
import type { FederatedModelsResult } from '../invocations.ts'
import type { HarnessId, HarnessMode, HarnessModelInfo } from '../contracts.ts'
import css from './HarnessSelector.module.css'

/** Services and Remote callbacks injected by the plugin's client half. */
export interface HarnessSelectorInjected {
  readonly directory: {
    store: { getSnapshot(): ModelDirectoryState; subscribe(listener: () => void): () => void }
    load(): Promise<ModelDirectoryState>
    select(selection: ModelSelection): Promise<void>
  }
  readonly command: (line: string) => Promise<boolean>
  readonly loadModels: (harness: string, refresh: boolean) => Promise<FederatedModelsResult>
}

/** Runtime props, injected face, and the plugin's locale dictionaries. */
export type HarnessSelectorProps =
  PropsRuntime<'conversation.input.model'>
  & InjectFace<HarnessSelectorInjected>
  & PropsLocale<'federatedHarness'>

type Pane = 'root' | 'harness' | 'mode' | 'model' | 'effort'
type ExternalHarness = Exclude<HarnessId, 'dsh'>

/** One Harness catalog as the selector sees it. */
interface CatalogState {
  readonly status: 'loading' | 'ready' | 'error'
  readonly models: readonly HarnessModelInfo[]
  readonly source?: 'native' | 'profile'
  readonly fetchedAt?: string
  readonly error?: string
}

/** Unplaced portal card: hidden at the origin so offsetWidth/offsetHeight are real. */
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

/**
 * Render the composer Harness seat.
 * @param props - runtime session seat, injected directory/command/Remote access, and locale.
 * @returns the trigger chip and, while open, the drilling selection card.
 */
export function HarnessSelector(
  { locked, sessionId, useProjection, directory, command, loadModels, t }: HarnessSelectorProps,
) {
  const projection = useProjection('federatedHarness') as FederatedHarnessProjection | undefined
  const [directoryState, setDirectoryState] = useState<ModelDirectoryState>(() => directory.store.getSnapshot())
  const [open, setOpen] = useState(false)
  const [pane, setPane] = useState<Pane>('root')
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
  const external = selected.harness === 'dsh'
    ? undefined
    : providers.find(provider => provider.id === selected.harness)
  const catalog = selected.harness === 'dsh' ? undefined : catalogs[selected.harness]
  const dshModels = useMemo<readonly HarnessModelInfo[]>(
    () => directoryState.groups.flatMap(group => group.models.map(model => ({
      id: model.id,
      name: model.name,
      description: group.name,
    }))),
    [directoryState.groups],
  )
  const models = selected.harness === 'dsh'
    ? dshModels
    : catalog?.models ?? external?.models ?? []
  const currentModel = selected.harness === 'dsh'
    ? directoryState.current?.model
    : selected.model ?? external?.defaultModel ?? models[0]?.id
  const currentModelInfo = models.find(model => model.id === currentModel)
  const efforts = currentModelInfo?.reasoningEfforts ?? []
  const currentEffort = selected.effort ?? currentModelInfo?.defaultReasoningEffort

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
    void loadCatalog(selected.harness, false)
    // The catalog refreshes only when the card opens or the route changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, selected.harness])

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
  }, [open, pane, catalogs, selected.harness])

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

  const apply = async (line: string): Promise<boolean> => {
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
    if (harness === selected.harness) {
      setPane('model')
      return
    }
    // The card stays open and moves straight to the model list: the projection
    // update that follows the command re-runs the catalog load for this Harness.
    void (async () => {
      if (await apply(`/harness ${harness} ${selected.mode}`)) setPane('model')
    })()
  }

  const chooseMode = (mode: HarnessMode): void => {
    void (async () => {
      if (await apply(`/harness ${selected.harness} ${mode}`)) setPane('root')
    })()
  }

  const chooseModel = (model: string | undefined): void => {
    if (selected.harness === 'dsh') {
      if (model === undefined) {
        setPane('root')
        return
      }
      const group = directoryState.groups.find(candidate => candidate.models.some(item => item.id === model))
      setBusy(true)
      setError(null)
      void (async () => {
        try {
          if (group !== undefined) await directory.select({ provider: group.id, model })
          if (!await command(`/harness dsh ${selected.mode}`)) throw new Error(t('error.select'))
          setOpen(false)
          setPane('root')
        } catch (reason: unknown) {
          setError(errorText(reason))
        } finally {
          setBusy(false)
        }
      })()
      return
    }
    void (async () => {
      if (await apply(`/harness ${selected.harness} ${selected.mode} ${model ?? '@native'}`)) {
        setOpen(false)
        setPane('root')
      }
    })()
  }

  const chooseEffort = (effort: string | undefined): void => {
    const model = currentModel ?? '@native'
    void (async () => {
      if (await apply(`/harness ${selected.harness} ${selected.mode} ${model} ${effort ?? '@native'}`)) {
        setOpen(false)
        setPane('root')
      }
    })()
  }

  const back = (): React.JSX.Element => (
    <div className={css.header}>
      <button type="button" className={css.back} aria-label={t('menu.back')} onClick={() => setPane('root')}>‹</button>
      <span className={css.title}>{t('menu.title')}</span>
    </div>
  )

  const optionRow = (
    key: string,
    name: string,
    selectedRow: boolean,
    onSelect: () => void,
    meta?: string,
  ): React.JSX.Element => (
    <button key={key} type="button" className={css.option} disabled={busy} onClick={onSelect}>
      <span className={css.optionCopy}>
        <span className={css.optionName}>{name}</span>
        {meta === undefined ? null : <span className={css.optionMeta}>{meta}</span>}
      </span>
      <span className={css.check} aria-hidden>{selectedRow ? '✓' : ''}</span>
    </button>
  )

  const renderPane = (): React.JSX.Element => {
    if (pane === 'harness') {
      return (
        <>
          {back()}
          <div className={css.list}>
            {harnesses.map(id => optionRow(
              id,
              harnessLabel(id, t),
              id === selected.harness,
              () => chooseHarness(id),
            ))}
          </div>
        </>
      )
    }
    if (pane === 'mode') {
      return (
        <>
          {back()}
          <div className={css.list}>
            {(['default', 'plan'] as const).map(mode => optionRow(
              mode,
              modeLabel(mode, t),
              mode === selected.mode,
              () => chooseMode(mode),
            ))}
          </div>
        </>
      )
    }
    if (pane === 'model') {
      const status = catalog?.status
      return (
        <>
          {back()}
          {status === 'error' && catalog?.error !== undefined
            ? <div className={css.error} role="status">{t('catalog.error')}: {catalog.error}</div>
            : null}
          <div className={css.list}>
            {selected.harness !== 'dsh' && optionRow(
              '@native',
              t('model.native'),
              selected.model === undefined,
              () => chooseModel(undefined),
              external?.name,
            )}
            {status === 'loading' && models.length === 0
              ? <div className={css.status}>{t('catalog.loading')}</div>
              : models.length === 0
                ? <div className={css.status}>{t('catalog.empty')}</div>
                : models.map(model => optionRow(
                  model.id,
                  model.name,
                  model.id === currentModel,
                  () => chooseModel(model.id),
                  model.resolvedModel === undefined
                    ? model.description
                    : `${model.description ?? ''} → ${model.resolvedModel}`.trim(),
                ))}
          </div>
        </>
      )
    }
    if (pane === 'effort') {
      return (
        <>
          {back()}
          <div className={css.list}>
            {optionRow(
              '@native',
              t('effort.native'),
              selected.effort === undefined,
              () => chooseEffort(undefined),
            )}
            {efforts.map(effort => optionRow(
              effort.id,
              effortLabel(effort.id, t),
              selected.effort === effort.id,
              () => chooseEffort(effort.id),
              effort.description,
            ))}
          </div>
        </>
      )
    }
    return (
      <div className={css.list}>
        <button type="button" className={css.cell} onClick={() => setPane('harness')}>
          <span className={css.cellLabel}>{t('menu.harness')}</span>
          <span className={css.cellValue}>{harnessLabel(selected.harness, t)}</span>
          <span className={css.cellChevron} aria-hidden>›</span>
        </button>
        <button type="button" className={css.cell} onClick={() => setPane('mode')}>
          <span className={css.cellLabel}>{t('menu.mode')}</span>
          <span className={css.cellValue}>{modeLabel(selected.mode, t)}</span>
          <span className={css.cellChevron} aria-hidden>›</span>
        </button>
        <button type="button" className={css.cell} onClick={() => setPane('model')}>
          <span className={css.cellLabel}>{t('menu.model')}</span>
          <span className={css.cellValue}>{currentModel ?? t('model.native')}</span>
          <span className={css.cellChevron} aria-hidden>›</span>
        </button>
        <button
          type="button"
          className={css.cell}
          disabled={efforts.length === 0}
          onClick={() => setPane('effort')}
        >
          <span className={css.cellLabel}>{t('menu.effort')}</span>
          <span className={css.cellValue}>
            {currentEffort === undefined ? t('effort.native') : effortLabel(currentEffort, t)}
          </span>
          <span className={css.cellChevron} aria-hidden>›</span>
        </button>
      </div>
    )
  }

  return (
    <div className={css.root}>
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        aria-label={t('trigger.aria')}
        disabled={locked || projection === undefined || busy}
        onClick={() => setOpen(value => !value)}
      >
        <span className={css.triggerHarness}>{harnessLabel(selected.harness, t)}</span>
        <span className={css.triggerDivider} aria-hidden>·</span>
        <span className={css.triggerLabel}>{currentModel ?? t('model.none')}</span>
        {currentEffort === undefined
          ? null
          : <span className={css.triggerEffort}>{effortLabel(currentEffort, t)}</span>}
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
          {renderPane()}
          {error === null ? null : <div className={css.error} role="status">{error}</div>}
          <div className={css.footer}>
            <span className={css.source}>
              {catalog === undefined
                ? selected.harness === 'dsh'
                  ? `${t('catalog.dsh')} · ${models.length}`
                  : t('catalog.pending')
                : catalog.status === 'ready'
                  ? `${catalog.source === 'profile' ? t('catalog.profile') : t('catalog.native')} · ${catalog.models.length}${catalog.fetchedAt === undefined ? '' : ` · ${catalog.fetchedAt.slice(11, 16)}`}`
                  : catalog.status === 'loading'
                    ? t('catalog.loading')
                    : `${t('catalog.error')}${catalog.error === undefined ? '' : `: ${catalog.error}`}`}
            </span>
            {selected.harness === 'dsh'
              ? null
              : (
                <button
                  type="button"
                  className={css.refresh}
                  disabled={busy || catalog?.status === 'loading'}
                  onClick={() => { void loadCatalog(selected.harness, true) }}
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
