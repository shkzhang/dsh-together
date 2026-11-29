/** Project one display-only instruction trace node after the opening human input. */
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'

/** Chat renderer and Definition key for the local diagnostic. */
export const INSTRUCTION_TRACE_NODE = 'federated-instruction-trace'

interface TracePosition {
  readonly turn: number
  readonly live: boolean
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    [INSTRUCTION_TRACE_NODE]: TracePosition
  }
}

interface Anchor {
  readonly turn: number
  readonly first: boolean
}

/** A single node per human-started turn, outside the answer's process disclosure. */
export const instructionTraceDefinition: ConversationNodeDefinition<Anchor | null> = {
  kind: INSTRUCTION_TRACE_NODE,
  target: 'chat',
  match: event => event.type === 'user/message' && event.data.source.kind === 'user' && event.surfaceOp === 'append'
    ? { id: String(event.seq), role: 'start' }
    : null,
  start: (_context, { location }, reader) => {
    if (location.kind !== 'step' || location.step.step !== 1) return null
    const turn = location.turn.turn
    return { turn, first: reader.previous<Anchor | null>(INSTRUCTION_TRACE_NODE)?.state?.turn !== turn }
  },
  update: context => context.state,
  buildViewNode: ({ key, id, start, state }) => {
    if (state == null || start?.location.kind !== 'step') return null
    const location = start.location
    const node: ChatNode<typeof INSTRUCTION_TRACE_NODE> = {
      key, id, target: 'chat', kind: INSTRUCTION_TRACE_NODE,
      anchorSeq: start.event.seq + 0.5,
      location: { kind: 'session' },
      visibility: state.first ? 'visible' : 'hidden',
      data: { turn: state.turn, live: location.turn.status === 'open' },
    }
    return node
  },
}
