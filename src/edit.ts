/**
 * Ranges and messages for editing the last user turn. The edited message is
 * itself the surface replacement — one node has to carry the new text and
 * shadow the rows the old turn produced, which is how compaction's own
 * replacement works. Appending a separate replacement node instead leaves two
 * nodes claiming one message identity, and the chat surface renders that
 * duplicate as its own row while the model reads the message twice.
 * @module dsh-federated-harness/edit
 */

import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'

/** Surface range one edit replaces, with every node the replacement shadows. */
export interface EditableRange {
  readonly startSeq: SessionSeq
  readonly endSeq: SessionSeq
  readonly shadowed: readonly SessionSeq[]
}

/**
 * Find the range this Session's most recent user turn occupies.
 * @param session - Session whose surface is read.
 * @returns The range, or undefined when the Session has no user message.
 */
export function lastUserTurnRange(session: Session): EditableRange | undefined {
  const nodes = [...session.surface.nodes].sort((left, right) => left - right)
  let start: SessionSeq | undefined
  for (const seq of nodes) {
    const event = session.eventAt(seq)
    // Injected context is user-role too, but only the person's own message
    // starts a turn.
    if (event?.type === 'user/message' && event.data.source.kind === 'user') start = seq
  }
  if (start === undefined) return undefined
  const shadowed = nodes.filter(seq => seq >= start)
  const end = shadowed.at(-1)
  return end === undefined ? undefined : { startSeq: start, endSeq: end, shadowed }
}

/**
 * Copy one user message with replacement text and a fresh identity.
 * @param previous - Message being edited.
 * @param text - Replacement text.
 * @returns The edited message; attachments ride along unchanged.
 */
export function editedUserMessage(previous: UserMessage, text: string): UserMessage {
  const content: ContentBlock[] = [
    { type: 'text', text },
    ...previous.content.filter(block => block.type !== 'text'),
  ]
  return createUserMessage({ content, source: { kind: 'user' } })
}
