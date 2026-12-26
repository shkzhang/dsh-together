/** Exact-tail eligibility check for native ACP `session/fork`. */
import type { Session } from '@deepseek-ai/dsh-session'
import type { ExternalHarnessId } from './contracts.ts'

/**
 * ACP `session/fork` copies a native session at its current tail without a
 * turn- or message-level truncation boundary. Therefore it is only safe when:
 * 1. The fork is seeded and has not already run turns of its own past the seed.
 * 2. The inherited prefix matches the parent binding's latest projected
 *    position (only closing `step/end` / `turn/end` rows may follow it).
 * 3. The inherited prefix ends at a completed/blocked turn authored by the
 *    same ACP harness with no trailing tool call or user message.
 *
 * Mid-history cuts (or a parent that has since advanced past the fork point)
 * return false so the caller keeps the safe handoff fallback.
 *
 * @param session - Seeded DSH Session whose inherited prefix is being adopted.
 * @param harness - Selected ACP harness id.
 * @param parentProjectedEvents - `projectedEvents` watermark recorded on the parent's binding.
 * @returns True when native ACP tail fork is exact and lossless.
 */
export function acpTailForkReady(
  session: Session,
  harness: ExternalHarnessId,
  parentProjectedEvents: number,
): boolean {
  if (!session.header.isSeeded) return false
  const count = Number(session.inheritedEventCount)
  if (!Number.isSafeInteger(count) || count <= 0) return false
  if (!Number.isSafeInteger(parentProjectedEvents) || parentProjectedEvents <= 0) return false
  // Parent has advanced past the fork point, so its native tail contains later
  // turns that this branch must not see.
  if (parentProjectedEvents > count) return false
  const events = session.snapshotEvents()
  if (count > events.length) return false
  // Branch already produced turns of its own after the seed boundary.
  for (let index = count; index < events.length; index += 1) {
    const type = events[index]?.type
    if (type === 'assistant/message' || type === 'tool/call') return false
  }
  // Only turn-closing rows may sit between `parentProjectedEvents` (written
  // right before `preStep` returns `reject`) and the inherited cut.
  for (let index = parentProjectedEvents; index < count; index += 1) {
    const type = events[index]?.type
    if (type !== 'turn/end' && type !== 'step/end') return false
  }
  const cut = events[count - 1]
  if (cut?.type !== 'turn/end') return false
  const reason = (cut.data as { readonly reason?: { readonly kind?: unknown } }).reason?.kind
  if (reason !== 'completed' && reason !== 'blocked') return false
  let index = count - 1
  while (index >= 0 && events[index]?.type !== 'assistant/message') {
    const type = events[index]?.type
    if (type === 'tool/call' || type === 'user/message') return false
    index -= 1
  }
  const answer = events[index]
  if (answer?.type !== 'assistant/message') return false
  const message = answer.data.message as { readonly source?: unknown } | undefined
  const source = message?.source as { readonly kind?: unknown; readonly provider?: unknown } | undefined
  return source?.kind === 'model' && source.provider === `federated/${harness}`
}
