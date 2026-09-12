/**
 * Ranges and messages for editing the last user turn. An edit appends the
 * message the person rewrote and then one empty replacement node that shadows
 * the rows its previous turn produced. The replacement carries no model
 * message, so the transcript keeps the edited message as an ordinary row while
 * the model stops reading both versions of the turn.
 * @module dsh-federated-harness/edit
 */

import { createSystemMessage, createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'

/** Source stamped on the replacement an edit appends. */
export const EDIT_SOURCE = 'dsh-federated-harness'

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

/**
 * Append the replacement that drops the rows an edited turn produced. The node
 * holds an empty system message, so it projects to no model message and draws
 * no row: the edited message the person can see is the row the edit keeps.
 * @param session - Session receiving the replacement.
 * @param turn - Turn the replacement belongs to.
 * @param step - Step the replacement belongs to.
 * @param range - Surface range this edit rewrote.
 */
export function appendEditReplacement(
  session: Session,
  turn: number,
  step: number,
  range: EditableRange,
): void {
  session.append('system/message', {
    turn,
    step,
    message: createSystemMessage('', EDIT_SOURCE),
  }, {
    surfaceOp: { op: 'replace', startSeq: range.startSeq, endSeq: range.endSeq },
    sourceEventSeqs: [...range.shadowed],
  })
}
