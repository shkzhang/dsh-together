/** Render settled Codex commentary inside the host's own turn disclosure. */
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { codexProgressOf, type CodexProgress } from '../codex-progress.ts'

export const CODEX_PROGRESS_NODE = 'federated-codex-progress'

interface ProgressState {
  readonly anchorSeq: number
  readonly rows: readonly CodexProgress[]
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    [CODEX_PROGRESS_NODE]: { readonly rows: readonly CodexProgress[] }
  }
}

/** Live chunks use the normal assistant renderer until their message replaces them. */
export const codexProgressDefinition: ConversationNodeDefinition<ProgressState | null> = {
  kind: CODEX_PROGRESS_NODE,
  target: 'chat',
  match: event => event.type === 'assistant/message' && event.surfaceOp === 'append'
    && event.data.message.source?.provider === 'federated/codex'
    ? { id: String(event.seq), role: 'start' } : null,
  start: (_, { event }, reader) => {
    if (event.type !== 'assistant/message') return null
    const rows = codexProgressOf(event.data.message).filter(row => row.text.trim() !== '')
    if (rows.length === 0) return null
    // A streamed reply keeps its first visible chunk's position after settlement.
    // On replay, the first visible event is the message or its following tool/call.
    const live = reader.previous('assistant-step')?.matches.find(({ event: candidate }) => {
      if (candidate.type !== 'assistant/live-chunk' || candidate.data.turn !== event.data.turn
        || candidate.data.step !== event.data.step) return false
      const chunk = candidate.data.chunk
      return (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.text.trim() !== ''
    })
    const callOnly = event.data.message.content.every(block => block.type === 'tool-call')
    const firstVisible = live?.event.seq ?? event.seq + (callOnly ? 1 : 0)
    // DSH anchors its disclosure 0.1 before the first visible event.
    return { rows, anchorSeq: firstVisible - 0.05 }
  },
  update: ({ state }) => state,
  buildViewNode: ({ key, id, start, state }) => {
    if (start?.location.kind !== 'step' || state == null) return null
    // `groupTree: 'process'` is consumed by DSH >=0.3.0-rc.4 to fold progress
    // rows under the Turn process disclosure; older ui-chat type declarations
    // omit the field while safely ignoring it at runtime.
    const node: ChatNode<typeof CODEX_PROGRESS_NODE> & { readonly groupTree?: 'process' } = {
      key, id, target: 'chat', kind: CODEX_PROGRESS_NODE,
      anchorSeq: state.anchorSeq,
      location: start.location, groupTree: 'process', visibility: 'visible',
      data: { rows: state.rows },
    }
    return node
  },
}
