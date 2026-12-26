/** Evidence that a seeded DSH fork can continue as an independent Codex thread. */
import { readFile } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import type { Session } from '@deepseek-ai/dsh-session'

interface CodexRolloutLine {
  readonly type?: unknown
  readonly payload?: {
    readonly type?: unknown
    readonly turn_id?: unknown
    readonly item?: { readonly id?: unknown }
  }
}

/**
 * Native Codex message that closes a seeded fork's inherited history when that
 * history ends exactly at a completed (or blocked) turn boundary.
 *
 * Only a final Codex answer can name the last turn: an open turn, a commentary
 * or DSH-owned answer, or earlier native tool work would need history the new
 * thread cannot be cut at, so the caller keeps the handoff fallback.
 *
 * @param session - Seeded DSH Session whose inherited prefix is being adopted.
 * @returns The last Codex native message id, or undefined for a cut that is not exact.
 */
export function codexForkSeedItem(session: Session): string | undefined {
  if (!session.header.isSeeded) return undefined
  const count = Number(session.inheritedEventCount)
  if (!Number.isSafeInteger(count) || count <= 0) return undefined
  const events = session.snapshotEvents()
  if (count > events.length) return undefined
  // A branch that already produced its own turns after the seed cannot fork
  // from the earlier inherited Codex prefix without dropping those turns.
  for (let index = count; index < events.length; index += 1) {
    const type = events[index]?.type
    if (type === 'assistant/message' || type === 'tool/call') return undefined
  }
  const cut = events[count - 1]
  if (cut?.type !== 'turn/end') return undefined
  const reason = (cut.data as { readonly reason?: { readonly kind?: unknown } }).reason?.kind
  if (reason !== 'completed' && reason !== 'blocked') return undefined
  // Walk to the last native item; trailing tool work means DSH has not shown
  // the whole turn the Codex thread would copy.
  let index = count - 1
  while (index >= 0 && events[index]?.type !== 'assistant/message') {
    if (events[index]?.type === 'tool/call') return undefined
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
  if (source?.kind !== 'model' || source.provider !== 'federated/codex') return undefined
  const replay = source.replayState
  if (replay?.harness !== 'codex' || replay.phase !== 'final') return undefined
  const id = replay.nativeMessageId
  if (typeof id !== 'string' || id === '' || id.startsWith('synthetic-') || id.startsWith('codex:')) return undefined
  return id
}

/**
 * Find the turn that completed one native item in a Codex rollout.
 *
 * `thread/fork.lastTurnId` is inclusive and copied turns keep their ids, so a
 * completed item gives the exact cut even when the parent has continued past
 * it since the DSH fork was made.
 *
 * @param transcriptPath - Absolute Codex rollout path recorded on the binding.
 * @param threadId - Native thread named by the binding; the rollout file carries its id.
 * @param nativeItemId - DSH-visible native item id.
 * @returns The completed turn id containing the item, or undefined.
 */
export async function codexTurnForNativeItem(
  transcriptPath: string,
  threadId: string,
  nativeItemId: string,
): Promise<string | undefined> {
  const name = basename(transcriptPath)
  if (!isAbsolute(transcriptPath) || nativeItemId === ''
    || !name.startsWith('rollout-') || !name.endsWith(`-${threadId}.jsonl`)) return undefined
  let raw: Buffer
  try {
    raw = await readFile(transcriptPath)
  } catch {
    return undefined
  }
  // Rollouts can be very large; search raw bytes and parse only matching lines.
  const needle = Buffer.from(nativeItemId, 'utf8')
  let found: string | undefined
  for (let hit = raw.indexOf(needle); hit !== -1;) {
    const start = raw.lastIndexOf(0x0a, hit) + 1
    const end = raw.indexOf(0x0a, hit)
    hit = end !== -1 ? raw.indexOf(needle, end + 1) : -1
    try {
      const row = JSON.parse(raw.toString('utf8', start, end === -1 ? raw.length : end)) as CodexRolloutLine
      const payload = row.payload
      if (row.type === 'event_msg' && payload?.type === 'item_completed' && payload.item?.id === nativeItemId
        && typeof payload.turn_id === 'string' && payload.turn_id !== '') {
        // One native item belongs to one turn. Conflicting evidence is not a boundary.
        if (found !== undefined && found !== payload.turn_id) return undefined
        found = payload.turn_id
      }
    } catch {
      // Prose or a partial record is not evidence.
    }
  }
  return found
}
