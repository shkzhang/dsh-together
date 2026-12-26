/** Evidence that a seeded DSH fork can continue as an independent Claude Code session. */
import type { Session } from '@deepseek-ai/dsh-session'

const CLAUDE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

/**
 * Check whether a native identifier is a valid UUID accepted by the Claude
 * Agent SDK's `forkSession(sessionId, { upToMessageId })`.
 * @param value - Candidate session or transcript message identifier.
 * @returns True when `value` is a canonical UUID string.
 */
export function isClaudeUuid(value: unknown): value is string {
  return typeof value === 'string' && CLAUDE_UUID.test(value)
}

/**
 * Native Claude message UUID that closes a seeded fork's inherited history when
 * that history ends cleanly at a completed (or blocked) turn boundary and the
 * branch has not already produced turns of its own.
 *
 * Unlike Codex, Claude Code's settled main-chain `assistant` messages are
 * projected with `phase: 'unknown'` and carry the exact transcript UUID in
 * `replayState.nativeMessageId`. Passing that UUID as `upToMessageId` to the
 * official SDK `forkSession` slices the native `.jsonl` transcript inclusively
 * and remaps every UUID into an independent session file.
 *
 * @param session - Seeded DSH Session whose inherited prefix is being adopted.
 * @returns The closing Claude transcript message UUID, or undefined for an inexact cut.
 */
export function claudeForkSeedItem(session: Session): string | undefined {
  if (!session.header.isSeeded) return undefined
  const count = Number(session.inheritedEventCount)
  if (!Number.isSafeInteger(count) || count <= 0) return undefined
  const events = session.snapshotEvents()
  if (count > events.length) return undefined
  // If this branch already produced a turn on another harness (for example DSH)
  // after the seed boundary, forking from the inherited Claude prefix would drop
  // that intermediate turn; require a handoff instead.
  for (let index = count; index < events.length; index += 1) {
    const type = events[index]?.type
    if (type === 'assistant/message' || type === 'tool/call') return undefined
  }
  const cut = events[count - 1]
  if (cut?.type !== 'turn/end') return undefined
  const reason = (cut.data as { readonly reason?: { readonly kind?: unknown } }).reason?.kind
  if (reason !== 'completed' && reason !== 'blocked') return undefined
  // Walk to the closing assistant message; trailing tool calls or user input
  // mean the cut does not land cleanly on a Claude assistant boundary.
  let index = count - 1
  while (index >= 0 && events[index]?.type !== 'assistant/message') {
    const type = events[index]?.type
    if (type === 'tool/call' || type === 'user/message') return undefined
    index -= 1
  }
  const answer = events[index]
  if (answer?.type !== 'assistant/message') return undefined
  const message = answer.data.message as { readonly source?: unknown } | undefined
  const source = message?.source as {
    readonly kind?: unknown
    readonly provider?: unknown
    readonly replayState?: { readonly harness?: unknown; readonly phase?: unknown; readonly nativeMessageId?: unknown }
  } | undefined
  if (source?.kind !== 'model' || source.provider !== 'federated/claude') return undefined
  const replay = source.replayState
  if (replay?.harness !== 'claude') return undefined
  if (replay.phase !== 'unknown' && replay.phase !== 'final') return undefined
  const id = replay.nativeMessageId
  if (!isClaudeUuid(id)) return undefined
  return id
}
