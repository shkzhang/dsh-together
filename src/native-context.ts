/** Session-local Codex observations. These never enter model context or billing. */
import type { Session } from '@deepseek-ai/dsh-session'
import type { HarnessEvent } from './contracts.ts'

import type { NativeContextView } from './native-context-view.ts'
export type { NativeContextView } from './native-context-view.ts'

type Entry = { threadId?: string; seq: number; view: NativeContextView }

export class NativeContextStore {
  private readonly entries = new WeakMap<Session, Entry>()
  invalidate(session: Session): void {
    this.entries.set(session, { seq: Number(session.seq), view: { state: 'unknown' } })
  }
  accept(session: Session, event: Extract<HarnessEvent, { type: 'native-context' }>): void {
    const old = this.entries.get(session)
    const compactionObserved = event.state === 'compacted'
      || (event.state === 'sample' && old?.threadId === event.threadId && old.view.compactionObserved === true)
    this.entries.set(session, { threadId: event.threadId, seq: Number(session.seq),
      view: { state: event.state,
        ...(compactionObserved ? { compactionObserved: true as const } : {}),
        ...(event.state === 'sample' ? { contextTokens: event.contextTokens,
        ...(event.contextWindow === undefined ? {} : { contextWindow: event.contextWindow }) } : {}) } })
  }
  view(session: Session, harness: string, threadId?: string): NativeContextView {
    const entry = this.entries.get(session)
    if (entry && Number(session.seq) < entry.seq) { this.invalidate(session); return { state: 'unknown' } }
    return harness === 'codex' && entry !== undefined && threadId !== undefined
      && entry.threadId === threadId && Number(session.seq) >= entry.seq ? entry.view : { state: 'unknown' }
  }
}

/** Human status includes no thread identity or message content. */
export function nativeContextStatus(view: NativeContextView): string {
  if (view.state === 'compacted') return 'Codex · 已观测压缩完成，等待新输入样本。 / Compacted; awaiting a new input sample.'
  if (view.state !== 'sample') return 'Codex · 尚未观测最近输入。 / Recent input not observed.'
  return `Codex · 最近输入 / Recent input: ${view.contextTokens} tokens${view.contextWindow === undefined ? '' : ` / ${view.contextWindow}`}。${view.compactionObserved ? ' 已观测压缩完成。 / Compaction observed.' : ''}`
}
