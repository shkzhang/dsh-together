/**
 * Centered system divider for Harness / model transitions and compact renderer
 * for `/harness` slash command rows (collapsing legacy/manual runs into a
 * single net transition and hiding effort-only or superseded rows).
 * @module dsh-federated-harness/client/RouteSwitchDivider
 */

import { useEffect, useMemo, useState } from 'react'
import type {
  AssistantChatData,
  AssistantMessageNode,
  ChatSnapshot,
  CommandNode,
} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { HarnessId, HarnessModelInfo } from '../contracts.ts'
import type { FederatedModelsResult } from '../invocations.ts'
import type { FederatedHarnessProjection } from '../projection.ts'
import { HarnessModelMark } from './HarnessModelMark.tsx'
import type { SubscribeNativeCatalog } from './model-catalog-events.ts'
import {
  isHarnessStatusQuery,
  parseHarnessCommandRoute,
  parseHarnessStatusDetails,
  ROUTE_SWITCH_NODE,
  sameModelRoute,
  type RouteEndpoint,
} from './route-switch-node.ts'
import { useEffectiveSelection, type SessionSelectionStore } from './session-selection.ts'
import css from './RouteSwitchDivider.module.css'

/** One model row the DSH directory currently offers. */
interface DirectoryModel {
  readonly id: string
  readonly name?: string
}

/** Directory state read by the route-switch views. */
interface DirectoryState {
  readonly current?: { readonly model?: string }
  readonly groups: readonly { readonly models: readonly DirectoryModel[] }[]
}

function directoryStoreOf(directory: unknown): {
  getSnapshot(): DirectoryState
  subscribe(listener: () => void): () => void
} {
  return (directory as { readonly store: ReturnType<typeof directoryStoreOf> }).store
}

function useDirectoryState(injectedDirectory: unknown): DirectoryState {
  const directory = directoryStoreOf(injectedDirectory)
  const [state, setState] = useState<DirectoryState>(() => directory.getSnapshot())
  useEffect(() => directory.subscribe(() => { setState(directory.getSnapshot()) }), [directory])
  return state
}

function useCatalogVersion(subscribeNativeCatalog?: SubscribeNativeCatalog): number {
  const [version, setVersion] = useState(0)
  useEffect(() => {
    if (subscribeNativeCatalog === undefined) return
    return subscribeNativeCatalog(() => { setVersion(current => current + 1) })
  }, [subscribeNativeCatalog])
  return version
}

function catalogModelsFor(
  harness: HarnessId,
  peekModels: ((harness: string) => FederatedModelsResult | undefined) | undefined,
  projection: FederatedHarnessProjection | undefined,
): readonly Pick<HarnessModelInfo, 'id' | 'name' | 'reasoningModelAliases'>[] | undefined {
  const live = peekModels?.(harness)
  if (live?.ok === true && live.models !== undefined && live.models.length > 0) return live.models
  const projected = projection?.providers.find(provider => provider.id === harness)?.models
  return projected !== undefined && projected.length > 0 ? projected : undefined
}

/** Resolve the user-facing model label for one route endpoint. */
export function resolveEndpointModelName(
  endpoint: RouteEndpoint,
  directoryState: DirectoryState,
  peekModels: ((harness: string) => FederatedModelsResult | undefined) | undefined,
  projection: FederatedHarnessProjection | undefined,
): string | undefined {
  if (endpoint.model === undefined || endpoint.model === '') return undefined
  if (endpoint.harness === 'dsh') {
    const found = directoryState.groups
      .flatMap(group => group.models)
      .find(candidate => candidate.id === endpoint.model)
    return found?.name ?? endpoint.model
  }
  const catalog = catalogModelsFor(endpoint.harness, peekModels, projection)
  const match = catalog?.find(row =>
    row.id === endpoint.model || row.reasoningModelAliases?.some(alias => alias.id === endpoint.model))
  return match?.name ?? match?.id ?? endpoint.model
}

function formatEndpointText(harnessLabel: string, modelName: string | undefined): string {
  return modelName === undefined || modelName === '' ? harnessLabel : `${harnessLabel} · ${modelName}`
}

function isHandoffSummarizeAssistant(finalNode: AssistantMessageNode): boolean {
  if (finalNode.blocks.length === 0) return false
  return finalNode.blocks.every(block => {
    if (block.kind !== 'tool-call' || block.name !== 'federated_handoff') return false
    try {
      const parsed: unknown = JSON.parse(block.argsRaw)
      return typeof parsed === 'object' && parsed !== null && (parsed as { phase?: unknown }).phase === 'summarize'
    } catch {
      return false
    }
  })
}

function isSettledSwitchCommandNode(node: ReturnType<ChatSnapshot['nodes']['get']>): node is {
  readonly key: string
  readonly id: string
  readonly target: 'chat'
  readonly kind: 'command'
  readonly anchorSeq: number
  readonly location: { readonly kind: 'session' }
  readonly visibility: 'visible'
  readonly data: CommandNode
} {
  if (node === undefined || node.visibility === 'hidden' || node.kind !== 'command') return false
  const data = node.data as CommandNode
  return data.name === 'harness'
    && !isHarnessStatusQuery(data.args)
    && data.outcome !== null
    && data.outcome.kind !== 'error'
}

/** Presentation decision for one `/harness` command row inside the Chat transcript. */
export type HarnessCommandPresentation =
  | { readonly kind: 'suppressed' }
  | { readonly kind: 'running' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'status'; readonly details: ReturnType<typeof parseHarnessStatusDetails> }
  | {
    readonly kind: 'switch'
    readonly from?: RouteEndpoint | undefined
    readonly to: RouteEndpoint
    readonly mergedCount: number
    readonly details?: string | undefined
  }

/**
 * Determine how one `/harness` command node should render given its neighbors
 * in the Chat timeline. Contiguous switch runs collapse onto their final node,
 * runs immediately preceding a `federated-route-switch` node yield to that
 * turn-level divider, and effort-only / no-op switches are suppressed.
 */
export function analyzeHarnessCommandRun(
  chat: Pick<ChatSnapshot, 'order' | 'nodes'>,
  command: CommandNode,
  projection: FederatedHarnessProjection | undefined,
  modelsForHarness?: (harness: HarnessId) => readonly Pick<HarnessModelInfo, 'id' | 'reasoningModelAliases'>[] | undefined,
  dshCurrentModel?: string | undefined,
): HarnessCommandPresentation {
  if (command.outcome === null) return { kind: 'running' }
  if (command.outcome.kind === 'error') {
    return { kind: 'error', message: command.outcome.text ?? '' }
  }
  if (isHarnessStatusQuery(command.args)) {
    return { kind: 'status', details: parseHarnessStatusDetails(command.outcome.text) }
  }

  const order = chat.order
  let index = -1
  for (let i = 0; i < order.length; i += 1) {
    const candidate = chat.nodes.get(order[i]!)
    if (candidate?.kind !== 'command') continue
    const data = candidate.data as CommandNode
    if (data.commandId === command.commandId || data.seq === command.seq) {
      index = i
      break
    }
  }

  const rawTo = parseHarnessCommandRoute(command.args, command.outcome.text)
  if (rawTo === undefined) {
    return { kind: 'status', details: parseHarnessStatusDetails(command.outcome.text) }
  }
  const enrichDsh = (endpoint: RouteEndpoint): RouteEndpoint =>
    endpoint.harness === 'dsh' && endpoint.model === undefined && dshCurrentModel !== undefined
      ? { harness: 'dsh', model: dshCurrentModel }
      : endpoint

  if (index === -1) {
    return {
      kind: 'switch',
      to: enrichDsh(rawTo),
      mergedCount: 1,
      ...(command.outcome.text === undefined ? {} : { details: command.outcome.text }),
    }
  }

  // Locate the contiguous run of settled switch `/harness` commands containing this row.
  const run: CommandNode[] = [command]
  let runStart = index
  let runEnd = index
  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = chat.nodes.get(order[i]!)
    if (candidate === undefined || candidate.visibility === 'hidden') continue
    if (!isSettledSwitchCommandNode(candidate)) break
    run.unshift(candidate.data)
    runStart = i
  }
  for (let i = index + 1; i < order.length; i += 1) {
    const candidate = chat.nodes.get(order[i]!)
    if (candidate === undefined || candidate.visibility === 'hidden') continue
    if (!isSettledSwitchCommandNode(candidate)) break
    run.push(candidate.data)
    runEnd = i
  }

  // Only the final row in a contiguous switch run represents the merged transition.
  if (index !== runEnd) return { kind: 'suppressed' }

  // If the next visible chat node is a turn-level route-switch divider, yield
  // to it so we never render two dividers (or show a no-op transition).
  for (let i = runEnd + 1; i < order.length; i += 1) {
    const candidate = chat.nodes.get(order[i]!)
    if (candidate === undefined || candidate.visibility === 'hidden') continue
    if (candidate.kind === ROUTE_SWITCH_NODE) return { kind: 'suppressed' }
    break
  }

  // Find the last answered route (or earlier switch) before this contiguous run.
  let priorRoute: RouteEndpoint | undefined
  for (let i = runStart - 1; i >= 0; i -= 1) {
    const candidate = chat.nodes.get(order[i]!)
    if (candidate === undefined || candidate.visibility === 'hidden') continue
    if (candidate.kind === 'assistant-step') {
      const assistant = candidate.data as AssistantChatData
      const finalNode = assistant.finalNode
      if (finalNode?.messageId !== undefined && !isHandoffSummarizeAssistant(finalNode)) {
        const answer = projection?.answers[String(finalNode.messageId)]
        if (answer !== undefined) {
          priorRoute = { harness: answer.harness, model: answer.model }
          break
        }
      }
      continue
    }
    if (isSettledSwitchCommandNode(candidate)) {
      const priorCmd = parseHarnessCommandRoute(candidate.data.args, candidate.data.outcome?.text)
      if (priorCmd !== undefined) {
        priorRoute = priorCmd
        break
      }
    }
  }

  if (priorRoute !== undefined) {
    // `/harness dsh` while already on DSH does not change harness or model.
    if (rawTo.harness === 'dsh' && rawTo.model === undefined && priorRoute.harness === 'dsh') {
      return { kind: 'suppressed' }
    }
    const effectiveTo = enrichDsh(rawTo)
    if (sameModelRoute(priorRoute, effectiveTo, modelsForHarness)) {
      return { kind: 'suppressed' }
    }
    return {
      kind: 'switch',
      from: priorRoute,
      to: effectiveTo,
      mergedCount: run.length,
      ...(command.outcome.text === undefined ? {} : { details: command.outcome.text }),
    }
  }

  // Before Turn 1 (no prior answered turn): collapse multi-step runs into
  // `first → last` when they differ, or a single target divider otherwise.
  const effectiveTo = enrichDsh(rawTo)
  const firstCommand = run[0]
  const firstRoute = firstCommand === undefined
    ? undefined
    : parseHarnessCommandRoute(firstCommand.args, firstCommand.outcome?.text)
  if (run.length > 1 && firstRoute !== undefined) {
    const effectiveFirst = enrichDsh(firstRoute)
    if (!sameModelRoute(effectiveFirst, effectiveTo, modelsForHarness)) {
      return {
        kind: 'switch',
        from: effectiveFirst,
        to: effectiveTo,
        mergedCount: run.length,
        ...(command.outcome.text === undefined ? {} : { details: command.outcome.text }),
      }
    }
  }
  return {
    kind: 'switch',
    to: effectiveTo,
    mergedCount: run.length,
    ...(command.outcome.text === undefined ? {} : { details: command.outcome.text }),
  }
}

function ArrowRightIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
      <path
        d="M2.25 6h7.5M6.75 3L9.75 6l-3 3"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

interface EndpointChipProps {
  readonly endpoint: RouteEndpoint
  readonly harnessLabel: string
  readonly modelName: string | undefined
  readonly role: 'from' | 'to'
}

function EndpointChip({ endpoint, harnessLabel, modelName, role }: EndpointChipProps) {
  return (
    <span
      className={`${css.endpoint} ${role === 'from' ? css.endpointFrom : css.endpointTo}`}
      data-harness={endpoint.harness}
    >
      <HarnessModelMark
        harness={endpoint.harness}
        model={endpoint.model}
        modelName={modelName}
        className={css.mark}
      />
      <span className={css.harnessName}>{harnessLabel}</span>
      {modelName === undefined || modelName === '' ? null : (
        <>
          <span className={css.dot} aria-hidden>·</span>
          <span className={css.modelName}>{modelName}</span>
        </>
      )}
    </span>
  )
}

export interface RouteSwitchDividerProps {
  readonly from?: RouteEndpoint | undefined
  readonly to: RouteEndpoint
  readonly fromModelName?: string | undefined
  readonly toModelName?: string | undefined
  readonly mergedCount?: number | undefined
  readonly details?: string | undefined
  readonly t: PropsLocale<'federatedHarness'>['t']
}

/** Centered independent system divider showing one Harness / model transition. */
export function RouteSwitchDivider({
  from,
  to,
  fromModelName,
  toModelName,
  mergedCount,
  details,
  t,
}: RouteSwitchDividerProps) {
  const [expanded, setExpanded] = useState(false)
  const fromHarnessLabel = from === undefined ? undefined : t(`harness.${from.harness}`)
  const toHarnessLabel = t(`harness.${to.harness}`)
  const toText = formatEndpointText(toHarnessLabel, toModelName)
  const fromText = fromHarnessLabel === undefined ? undefined : formatEndpointText(fromHarnessLabel, fromModelName)
  const ariaLabel = fromText === undefined
    ? t('switch.ariaSingle', { to: toText })
    : t('switch.aria', { from: fromText, to: toText })
  const title = mergedCount !== undefined && mergedCount > 1
    ? `${ariaLabel} · ${t('switch.mergedCount', { count: mergedCount })}`
    : ariaLabel
  const expandable = details !== undefined && details.trim() !== ''

  const pillInner = (
    <>
      {from !== undefined && fromHarnessLabel !== undefined ? (
        <>
          <EndpointChip endpoint={from} harnessLabel={fromHarnessLabel} modelName={fromModelName} role="from" />
          <span className={css.arrow} aria-hidden><ArrowRightIcon /></span>
        </>
      ) : (
        <span className={css.prefixLabel}>{t('switch.switchedTo')}</span>
      )}
      <EndpointChip endpoint={to} harnessLabel={toHarnessLabel} modelName={toModelName} role="to" />
      {mergedCount !== undefined && mergedCount > 1 ? (
        <span className={css.countBadge} aria-hidden>×{mergedCount}</span>
      ) : null}
    </>
  )

  return (
    <div className={css.dividerRow} role="separator" aria-label={ariaLabel} data-together-route-switch="">
      <div className={css.dividerLine}>
        <span className={css.ruleLeft} aria-hidden />
        {expandable ? (
          <button
            type="button"
            className={`${css.pill} ${css.pillButton}`}
            aria-expanded={expanded}
            title={title}
            onClick={() => { setExpanded(open => !open) }}
          >
            {pillInner}
          </button>
        ) : (
          <span className={css.pill} title={title}>{pillInner}</span>
        )}
        <span className={css.ruleRight} aria-hidden />
      </div>
      {expandable && expanded ? <pre className={css.details}>{details}</pre> : null}
    </div>
  )
}

/** Dependencies injected into `RouteSwitchNodeView`. */
export interface RouteSwitchNodeInjected {
  readonly directory: unknown
  readonly selectionStore?: SessionSelectionStore | undefined
  readonly peekModels?: ((harness: string) => FederatedModelsResult | undefined) | undefined
  readonly subscribeNativeCatalog?: SubscribeNativeCatalog | undefined
}

export type RouteSwitchNodeViewProps =
  PropsRuntime<'conversation.chat.node', typeof ROUTE_SWITCH_NODE>
  & InjectFace<RouteSwitchNodeInjected>
  & PropsLocale<'federatedHarness'>

/** Chat node renderer for turn-level Harness / model switch dividers. */
export function RouteSwitchNodeView({
  sessionId,
  node,
  directory,
  selectionStore,
  peekModels,
  subscribeNativeCatalog,
  useProjection,
  t,
}: RouteSwitchNodeViewProps) {
  const directoryState = useDirectoryState(directory)
  useCatalogVersion(subscribeNativeCatalog)
  const projection = useProjection('federatedHarness') as FederatedHarnessProjection | undefined
  const effectiveSelected = useEffectiveSelection(selectionStore, sessionId, projection?.selected)

  const { from, to, open } = node.data
  const effectiveTo = useMemo<RouteEndpoint | undefined>(() => {
    if (to !== undefined) return to
    if (!open) return undefined
    const harness: HarnessId = effectiveSelected?.harness ?? 'dsh'
    if (harness === 'dsh') {
      return { harness: 'dsh', ...(directoryState.current?.model === undefined ? {} : { model: directoryState.current.model }) }
    }
    const providerDefault = projection?.providers.find(provider => provider.id === harness)?.defaultModel
    const model = effectiveSelected?.model ?? providerDefault
    return { harness, ...(model === undefined ? {} : { model }) }
  }, [to, open, effectiveSelected, directoryState.current?.model, projection?.providers])

  const modelsForHarness = (harness: HarnessId) => catalogModelsFor(harness, peekModels, projection)
  if (effectiveTo === undefined) return null
  if (effectiveTo.harness === 'dsh' && effectiveTo.model === undefined && from.harness === 'dsh') return null
  if (sameModelRoute(from, effectiveTo, modelsForHarness)) return null

  return (
    <RouteSwitchDivider
      from={from}
      to={effectiveTo}
      fromModelName={resolveEndpointModelName(from, directoryState, peekModels, projection)}
      toModelName={resolveEndpointModelName(effectiveTo, directoryState, peekModels, projection)}
      t={t}
    />
  )
}

/** Dependencies injected into `HarnessCommandView`. */
export interface HarnessCommandViewInjected {
  readonly directory: unknown
  readonly peekModels?: ((harness: string) => FederatedModelsResult | undefined) | undefined
  readonly subscribeNativeCatalog?: SubscribeNativeCatalog | undefined
}

export type HarnessCommandViewProps =
  PropsRuntime<'conversation.chat.commandview'>
  & InjectFace<HarnessCommandViewInjected>
  & PropsLocale<'federatedHarness'>

/**
 * Custom renderer for `/harness` command rows in the Chat transcript.
 * Collapses contiguous legacy or manual switch commands into one centered
 * divider and hides intermediate, superseded, or effort-only rows cleanly.
 */
export function HarnessCommandView({
  node,
  directory,
  peekModels,
  subscribeNativeCatalog,
  useChat,
  useProjection,
  t,
}: HarnessCommandViewProps) {
  const [expanded, setExpanded] = useState(false)
  const directoryState = useDirectoryState(directory)
  useCatalogVersion(subscribeNativeCatalog)
  const chat = useChat(snapshot => snapshot)
  const projection = useProjection('federatedHarness') as FederatedHarnessProjection | undefined
  const modelsForHarness = (harness: HarnessId) => catalogModelsFor(harness, peekModels, projection)

  const presentation = analyzeHarnessCommandRun(
    chat,
    node,
    projection,
    modelsForHarness,
    directoryState.current?.model,
  )

  if (presentation.kind === 'suppressed') {
    return <span data-together-hidden-command-row="" hidden />
  }

  if (presentation.kind === 'running') {
    return (
      <div className={css.dividerRow} data-together-harness-status="running">
        <div className={css.dividerLine}>
          <span className={css.ruleLeft} aria-hidden />
          <span className={css.pill}>{t('switch.running')}</span>
          <span className={css.ruleRight} aria-hidden />
        </div>
      </div>
    )
  }

  if (presentation.kind === 'error') {
    const hasDetails = presentation.message.trim() !== ''
    return (
      <div className={css.dividerRow} data-together-harness-status="error">
        <div className={css.dividerLine}>
          <span className={css.ruleLeft} aria-hidden />
          {hasDetails ? (
            <button
              type="button"
              className={`${css.pill} ${css.pillButton} ${css.errorPill}`}
              aria-expanded={expanded}
              onClick={() => { setExpanded(open => !open) }}
            >
              {t('switch.error')}
            </button>
          ) : (
            <span className={`${css.pill} ${css.errorPill}`}>{t('switch.error')}</span>
          )}
          <span className={css.ruleRight} aria-hidden />
        </div>
        {hasDetails && expanded ? <pre className={css.details}>{presentation.message}</pre> : null}
      </div>
    )
  }

  if (presentation.kind === 'status') {
    const details = presentation.details
    const endpoint: RouteEndpoint | undefined = details?.harness === undefined
      ? undefined
      : { harness: details.harness, ...(details.model === undefined ? {} : { model: details.model }) }
    const modelName = endpoint === undefined
      ? undefined
      : resolveEndpointModelName(endpoint, directoryState, peekModels, projection)
    const hasRaw = details?.raw !== undefined && details.raw.trim() !== ''
    return (
      <div className={css.dividerRow} data-together-harness-status="ok">
        <div className={css.dividerLine}>
          <span className={css.ruleLeft} aria-hidden />
          <button
            type="button"
            className={`${css.pill} ${css.pillButton}`}
            aria-expanded={expanded}
            disabled={!hasRaw}
            onClick={() => { setExpanded(open => !open) }}
          >
            <span className={css.prefixLabel}>{t('switch.status')}</span>
            {endpoint !== undefined ? (
              <EndpointChip
                endpoint={endpoint}
                harnessLabel={t(`harness.${endpoint.harness}`)}
                modelName={modelName}
                role="to"
              />
            ) : null}
          </button>
          <span className={css.ruleRight} aria-hidden />
        </div>
        {hasRaw && expanded ? <pre className={css.details}>{details.raw}</pre> : null}
      </div>
    )
  }

  return (
    <RouteSwitchDivider
      from={presentation.from}
      to={presentation.to}
      fromModelName={presentation.from === undefined
        ? undefined
        : resolveEndpointModelName(presentation.from, directoryState, peekModels, projection)}
      toModelName={resolveEndpointModelName(presentation.to, directoryState, peekModels, projection)}
      mergedCount={presentation.mergedCount}
      details={presentation.details}
      t={t}
    />
  )
}
