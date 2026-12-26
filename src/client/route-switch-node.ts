/**
 * Conversation node definitions and pure route-comparison helpers for
 * rendering one centered system divider whenever the active Harness or model
 * changes between turns (ignoring reasoning-effort-only changes).
 * @module dsh-federated-harness/client/route-switch-node
 */

import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { HarnessId, HarnessModelInfo } from '../contracts.ts'
import { EXTERNAL_HARNESS_IDS, isHarness } from '../harness-ids.ts'
import { TEAM_PROVIDER } from '../team-settings.ts'

/** State-only context recording the durable answering route of each step. */
export const TURN_ROUTE_NODE = 'federated-turn-route'

/** Chat node rendering the centered route-switch divider before a turn. */
export const ROUTE_SWITCH_NODE = 'federated-route-switch'

/** One endpoint of a route switch (reasoning effort is intentionally omitted). */
export interface RouteEndpoint {
  readonly harness: HarnessId
  readonly model?: string | undefined
}

/** Payload passed to the `federated-route-switch` Chat node renderer. */
export interface RouteSwitchNodeData {
  readonly turn: number
  readonly from: RouteEndpoint
  readonly to?: RouteEndpoint | undefined
  readonly open: boolean
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    [ROUTE_SWITCH_NODE]: RouteSwitchNodeData
  }
}

interface TurnRouteState {
  readonly route: RouteEndpoint
}

interface RouteSwitchState {
  readonly turn: number
  readonly from?: RouteEndpoint | undefined
  readonly to?: RouteEndpoint | undefined
  readonly open: boolean
}

/** Whether an assistant message is solely the synthetic handoff-summarize card. */
export function isHandoffSummarizeContent(
  content: readonly { readonly type: string; readonly name?: unknown; readonly arguments?: unknown }[],
): boolean {
  if (content.length === 0) return false
  return content.every(block => {
    if (block.type !== 'tool-call' || block.name !== 'federated_handoff') return false
    if (typeof block.arguments !== 'string') return false
    try {
      const parsed: unknown = JSON.parse(block.arguments)
      return typeof parsed === 'object' && parsed !== null && (parsed as { phase?: unknown }).phase === 'summarize'
    } catch {
      return false
    }
  })
}

/** Extract the durable `{ harness, model }` route from an assistant/message or request/header event. */
export function routeFromSessionEvent(
  event: Parameters<ConversationNodeDefinition['match']>[0],
): RouteEndpoint | undefined {
  if (event.type === 'assistant/message') {
    const message = event.data.message
    const { provider, model } = message.source
    if (model === '' || provider.startsWith(`${TEAM_PROVIDER}:`)) return undefined
    if (Array.isArray(message.content) && isHandoffSummarizeContent(message.content)) return undefined
    if (!provider.startsWith('federated/')) return { harness: 'dsh', model }
    const harness = EXTERNAL_HARNESS_IDS.find(id => provider === `federated/${id}`)
    return harness === undefined ? undefined : { harness, model }
  }
  if (event.type === 'request/header') {
    const { provider, model } = event.data.header.config
    if (model === '' || provider.startsWith(`${TEAM_PROVIDER}:`) || provider.startsWith('federated/')) {
      return undefined
    }
    return { harness: 'dsh', model }
  }
  return undefined
}

/**
 * Resolve an alias model id (e.g. Antigravity effort-suffixed alias) back to
 * its base model id using known catalog rows, so effort-only changes compare
 * equal.
 */
export function canonicalModelId(
  modelId: string | undefined,
  catalogModels?: readonly Pick<HarnessModelInfo, 'id' | 'reasoningModelAliases'>[],
): string | undefined {
  if (modelId === undefined || modelId === '') return undefined
  if (catalogModels !== undefined) {
    const base = catalogModels.find(row =>
      row.id === modelId || row.reasoningModelAliases?.some(alias => alias.id === modelId))
    if (base !== undefined) return base.id
  }
  return modelId
}

/**
 * Compare two routes by Harness and canonical model id, ignoring reasoning
 * effort and mode differences.
 */
export function sameModelRoute(
  left: RouteEndpoint | undefined,
  right: RouteEndpoint | undefined,
  modelsForHarness?: (harness: HarnessId) => readonly Pick<HarnessModelInfo, 'id' | 'reasoningModelAliases'>[] | undefined,
): boolean {
  if (left === undefined || right === undefined) return false
  if (left.harness !== right.harness) return false
  const catalog = modelsForHarness?.(left.harness)
  const leftModel = canonicalModelId(left.model, catalog)
  const rightModel = canonicalModelId(right.model, catalog)
  return leftModel === rightModel
}

function parseCommandArgs(raw: string | null | undefined): {
  readonly harness: HarnessId
  readonly model?: string
} | undefined {
  const parts = (raw ?? '').trim().split(/\s+/u).filter(Boolean)
  const harness = parts[0]
  if (!isHarness(harness)) return undefined
  const rest = parts.slice(1)
  if (rest[0] === 'default' || rest[0] === 'plan') rest.shift()
  const model = rest[0]
  return {
    harness,
    ...(model === undefined || model === '@native' ? {} : { model }),
  }
}

/** Parse one `/harness` command's settled output (or raw args) into a route endpoint. */
export function parseHarnessCommandRoute(
  args: string | null | undefined,
  outcomeText: string | undefined,
): RouteEndpoint | undefined {
  if (outcomeText !== undefined) {
    let harness: HarnessId | undefined
    let model: string | undefined
    for (const rawLine of outcomeText.split(/\r?\n/u)) {
      const line = rawLine.trim()
      if (line.startsWith('Current Harness:')) {
        const candidate = line.slice('Current Harness:'.length).trim()
        if (isHarness(candidate)) harness = candidate
      } else if (line.startsWith('Model:')) {
        const candidate = line.slice('Model:'.length).trim()
        if (candidate !== '') model = candidate
      }
    }
    if (harness !== undefined) {
      return harness === 'dsh'
        ? { harness }
        : { harness, ...(model === undefined ? {} : { model }) }
    }
  }
  const parsed = parseCommandArgs(args)
  if (parsed === undefined) return undefined
  return parsed.harness === 'dsh'
    ? { harness: 'dsh' }
    : { harness: parsed.harness, ...(parsed.model === undefined ? {} : { model: parsed.model }) }
}

/** Parse `/harness` diagnostic text into structured key-value fields for the status view. */
export function parseHarnessStatusDetails(outcomeText: string | undefined): {
  readonly harness?: HarnessId
  readonly mode?: string
  readonly model?: string
  readonly effort?: string
  readonly raw: string
} | undefined {
  if (outcomeText === undefined || outcomeText.trim() === '') return undefined
  let harness: HarnessId | undefined
  let mode: string | undefined
  let model: string | undefined
  let effort: string | undefined
  for (const rawLine of outcomeText.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.startsWith('Current Harness:')) {
      const candidate = line.slice('Current Harness:'.length).trim()
      if (isHarness(candidate)) harness = candidate
    } else if (line.startsWith('Mode:')) {
      mode = line.slice('Mode:'.length).trim() || undefined
    } else if (line.startsWith('Model:')) {
      model = line.slice('Model:'.length).trim() || undefined
    } else if (line.startsWith('Reasoning effort:')) {
      effort = line.slice('Reasoning effort:'.length).trim() || undefined
    }
  }
  return {
    ...(harness === undefined ? {} : { harness }),
    ...(mode === undefined ? {} : { mode }),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    raw: outcomeText,
  }
}

/** Whether a `/harness` command argument string is a read-only status query. */
export function isHarnessStatusQuery(args: string | null | undefined): boolean {
  const trimmed = (args ?? '').trim()
  return trimmed === '' || trimmed === 'status'
}

/** State-only Definition recording each durable route event in log order. */
export const turnRouteDefinition: ConversationNodeDefinition<TurnRouteState | null> = {
  kind: TURN_ROUTE_NODE,
  match: event => routeFromSessionEvent(event) !== undefined
    ? { id: String(event.seq), role: 'start' }
    : null,
  start: (_context, match) => {
    const route = routeFromSessionEvent(match.event)
    return route === undefined ? null : { route }
  },
  update: context => context.state,
}

/**
 * Chat node Definition emitting one divider anchor at the start of each turn
 * that has a prior answered route. Anchors right before the turn's user bubble
 * and uses session location so it stays outside turn-process folding.
 */
export const routeSwitchDefinition: ConversationNodeDefinition<RouteSwitchState | null> = {
  kind: ROUTE_SWITCH_NODE,
  target: 'chat',
  match: event => {
    if (event.type === 'turn/start') return { id: String(event.data.turn), role: 'start' }
    if (event.type === 'turn/end' || event.type === 'assistant/message') {
      return { id: String(event.data.turn), role: 'update' }
    }
    return null
  },
  start: (_context, match, reader) => {
    if (match.event.type !== 'turn/start') return null
    const previous = reader.previous<TurnRouteState | null>(TURN_ROUTE_NODE)?.state
    return {
      turn: match.event.data.turn,
      ...(previous?.route === undefined ? {} : { from: previous.route }),
      open: true,
    }
  },
  update: (context, match) => {
    const state = context.state
    if (state === null) return null
    if (match.event.type === 'turn/end') {
      return state.open ? { ...state, open: false } : state
    }
    if (match.event.type === 'assistant/message') {
      const route = routeFromSessionEvent(match.event)
      if (route === undefined) return state
      if (state.to?.harness === route.harness && state.to?.model === route.model) return state
      return { ...state, to: route }
    }
    return state
  },
  buildViewNode: ({ key, id, start, state, current }) => {
    const existing = current.get('chat')
    if (state == null || start == null || state.from === undefined) {
      return existing == null ? null : { ...existing, visibility: 'hidden' }
    }
    if (!state.open && state.to === undefined) {
      return existing == null ? null : { ...existing, visibility: 'hidden' }
    }
    if (state.to !== undefined
      && state.from.harness === state.to.harness
      && state.from.model === state.to.model) {
      return existing == null ? null : { ...existing, visibility: 'hidden' }
    }
    const node: ChatNode<typeof ROUTE_SWITCH_NODE> = {
      key,
      id,
      target: 'chat',
      kind: ROUTE_SWITCH_NODE,
      anchorSeq: start.event.seq + 0.01,
      location: { kind: 'session' },
      visibility: 'visible',
      data: {
        turn: state.turn,
        from: state.from,
        ...(state.to === undefined ? {} : { to: state.to }),
        open: state.open,
      },
    }
    return node
  },
}
