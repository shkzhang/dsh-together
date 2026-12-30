/** Read-only Codex telemetry, independent of the billing cursor. */
import type { HarnessEvent } from '../contracts.ts'

type RecordValue = Record<string, unknown>
function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined
}

/** Old manual acknowledgements omit id/status; live observations require an id. */
export function completedCompactionItem(value: unknown, requireId = true): boolean {
  const item = record(value)
  return item?.type === 'contextCompaction'
    && ((!requireId && item.id === undefined) || (typeof item.id === 'string' && item.id.trim() !== ''))
    && (item.status === undefined || item.status === 'completed')
    && (item.error === undefined || item.error === null)
}

/** One confirmed live turn; notification order is retained until turn/start confirms identity. */
export class CodexContextObserver {
  private pending: { method: string; params: RecordValue }[] = []
  private accepting = false
  private turnId: string | undefined
  private readonly ids = new Set<string>()
  private legacySeen = false
  private legacy = 0
  private modern = 0
  private overflow = false
  constructor(private readonly emit: (event: HarnessEvent) => void) {}
  start(): void { this.accepting = true }
  confirm(threadId: string, turnId: string): void {
    this.turnId = turnId
    for (const event of this.pending) this.observe(event.method, event.params, threadId)
    this.pending = []
    if (this.overflow) this.publish({ type: 'native-context', threadId, state: 'unknown' })
  }
  private publish(event: HarnessEvent): void {
    try { this.emit(event) } catch { /* Telemetry must never break the native turn. */ }
  }
  observe(method: string, params: RecordValue, threadId: string | undefined): void {
    if (!this.accepting || threadId === undefined || params.threadId !== threadId
      || !['thread/tokenUsage/updated', 'thread/compacted', 'item/completed'].includes(method)) return
    if (method === 'item/completed' && !completedCompactionItem(params.item)) return
    if (this.turnId === undefined) {
      if (this.pending.length < 256) this.pending.push({ method, params })
      else this.overflow = true
      return
    }
    if (params.turnId !== this.turnId) return
    if (method === 'thread/tokenUsage/updated') {
      const usage = record(params.tokenUsage)
      const tokens = record(usage?.last)?.inputTokens
      if (typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens < 0) return
      const window = usage?.modelContextWindow
      this.publish({ type: 'native-context', threadId, state: 'sample', contextTokens: tokens,
        ...(typeof window === 'number' && Number.isFinite(window) && window > 0 ? { contextWindow: window } : {}) })
      return
    }
    if (params.error != null || (params.status !== undefined && params.status !== 'completed')) return
    if (method === 'thread/compacted') {
      if (this.legacySeen) return
      this.legacySeen = true
      if (this.modern > 0) { this.modern--; return }
      // shortcut: legacy reports lack operation IDs; accept one per turn until Codex supplies IDs.
      if (this.legacy > 0) return
      this.legacy++
    } else {
      const id = String(record(params.item)!.id)
      if (this.ids.has(id)) return
      if (this.ids.size >= 256) { this.publish({ type: 'native-context', threadId, state: 'unknown' }); return }
      this.ids.add(id)
      if (this.legacy > 0) { this.legacy--; return }
      this.modern++
    }
    this.publish({ type: 'native-context', threadId, state: 'compacted' })
  }
}
