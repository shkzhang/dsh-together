/** Chat nodes that anchor reported member activity before the ordinary answer. */
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationMatch, ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { memberActivityFromReplay, type MemberActivityRow } from '../team-activity.ts'

/** Key shared by the conversation definition and renderer. */
export const MEMBER_ACTIVITY_NODE = 'federated-member-activity'
const MEMBER_ROUTE_NODE = 'federated-member-route'

interface MemberActivityPosition {
  readonly turn: number
  readonly step: number
  readonly live: boolean
  readonly rows: readonly MemberActivityRow[] | null
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    [MEMBER_ACTIVITY_NODE]: MemberActivityPosition
  }
}

/** Identify a native member from its latest logged model selection or request route. */
export const memberRouteDefinition: ConversationNodeDefinition<boolean> = {
  kind: MEMBER_ROUTE_NODE,
  match: event => String(event.type) === 'model/selection' || event.type === 'request/context'
    ? { id: String(event.seq), role: 'start' } : null,
  start: (_, { event }) => {
    const data = event.data
    return typeof data === 'object' && data !== null && 'provider' in data
      && typeof data.provider === 'string' && data.provider.startsWith('federated-member:')
  },
  update: ({ state }) => state,
}

function savedRows({ event }: ConversationMatch): readonly MemberActivityRow[] | null {
  if (event.type === 'assistant/message') {
    const replay = event.data.message.source.replayState
    return typeof replay === 'object' && replay !== null && 'response' in replay ? memberActivityFromReplay(replay.response) : null
  }
  if (event.type !== 'assistant/attempt') return null
  const finish = event.data.stream.findLast(record => record.type === 'chunk' && record.chunk.type === 'finish')
  return finish?.type === 'chunk' && finish.chunk.type === 'finish'
    ? memberActivityFromReplay(finish.chunk.replayState?.response) : null
}

/** A read-only timeline for native members, in the same step as their model reply. */
export const memberActivityDefinition: ConversationNodeDefinition<MemberActivityPosition | null> = {
  kind: MEMBER_ACTIVITY_NODE,
  target: 'chat',
  match: event => {
    if (event.type === 'assistant/live-chunk' && (event.data.chunk.type !== 'block-start' || event.data.chunk.index !== 0)) return null
    if (event.type !== 'assistant/live-chunk' && event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return null
    return { id: `${event.data.turn}/${event.data.step}`, role: 'start' }
  },
  start: (_, match, reader) => {
    if (match.location.kind !== 'step') return null
    const { turn, step } = match.location.step
    const rows = savedRows(match)
    if (rows === null && reader.previous<boolean>(MEMBER_ROUTE_NODE)?.state !== true) return null
    return { turn, step, live: match.location.step.status === 'open', rows }
  },
  update: ({ state }, match) => {
    if (match.location.kind !== 'step') return state
    const rows = savedRows(match)
    if (rows === null) return state
    return { turn: match.location.step.turn, step: match.location.step.step, live: false, rows }
  },
  buildViewNode: ({ key, id, start, state }) => {
    if (state == null || start?.location.kind !== 'step' || state.rows?.length === 0) return null
    const node: ChatNode<typeof MEMBER_ACTIVITY_NODE> = {
      key, id, target: 'chat', kind: MEMBER_ACTIVITY_NODE,
      anchorSeq: start.event.seq - 0.01,
      location: { kind: 'session' },
      visibility: 'visible',
      data: { ...state, live: start.location.step.status === 'open' && state.rows === null },
    }
    return node
  },
}
