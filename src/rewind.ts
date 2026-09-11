/**
 * Rewrite the Session's last user turn in place. The Session log is
 * append-only, so an edit appends the edited message as a surface replacement
 * that shadows every node the previous turn produced — the same mechanism
 * compaction uses, which keeps earlier turns and the durable log intact.
 * @module dsh-federated-harness/rewind
 */

import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'

/** Content of the edited message: the new text first, then the attachments it carried. */
function editedContent(previous: UserMessage, text: string): readonly ContentBlock[] {
  return [
    { type: 'text', text },
    ...previous.content.filter(block => block.type !== 'text'),
  ]
}

/**
 * Replace the Session's last user turn with an edited copy of that message.
 * @param session - Session whose current surface is rewritten.
 * @param text - Replacement text for the message the user wrote.
 * @returns The edited message, or undefined when the Session has no surface user message.
 * @throws {Error} when the Session rejects the replacement.
 */
export function rewindLastUserMessage(session: Session, text: string): UserMessage | undefined {
  const nodes = [...session.surface.nodes].sort((left, right) => left - right)
  let start: SessionSeq | undefined
  for (const seq of nodes) {
    const event = session.eventAt(seq)
    // Context injections are user-role nodes too, but only the person's own
    // message is editable.
    if (event?.type === 'user/message' && event.data.source.kind === 'user') start = seq
  }
  if (start === undefined) return undefined
  const previous = session.eventAt(start)
  if (previous?.type !== 'user/message') return undefined
  const shadowed = nodes.filter(seq => seq >= start)
  const end = shadowed.at(-1)
  if (end === undefined) return undefined
  // A replacement must own a fresh identity: the surface would otherwise hold
  // two nodes claiming the same message id, which breaks client node pairing.
  const message: UserMessage = createUserMessage({
    content: [...editedContent(previous.data, text)],
    source: { kind: 'user' },
  })
  session.append('user/message', message, {
    surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
    sourceEventSeqs: [...shadowed],
  })
  return message
}
