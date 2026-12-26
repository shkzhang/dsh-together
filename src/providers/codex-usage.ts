import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { addUsage } from '../token-usage.ts'

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
}

function count(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
}

/** Older servers can omit the combined counter. Only a cumulative report identifies a replay. */
function threadCursor(value: unknown): number | undefined {
  const total = record(value)
  if (total === undefined) return
  const combined = count(total.totalTokens ?? total.total_tokens)
  if (combined !== undefined) return combined
  const input = count(total.inputTokens ?? total.input_tokens)
  const output = count(total.outputTokens ?? total.output_tokens)
  if (input !== undefined && output !== undefined) return count(input + output)
}

/** Codex includes cache hits in input and reasoning in output. DSH separates the input buckets. */
export function codexUsage(value: unknown): TokenUsage | undefined {
  const raw = record(value)
  if (raw === undefined) return
  const input = count(raw.inputTokens ?? raw.input_tokens)
  const outputTokens = count(raw.outputTokens ?? raw.output_tokens)
  if (input === undefined || outputTokens === undefined) return
  const read = count(raw.cachedInputTokens ?? raw.cached_input_tokens) ?? 0
  const written = count(raw.cacheWriteInputTokens ?? raw.cache_write_input_tokens) ?? 0
  const reasoning = count(raw.reasoningOutputTokens ?? raw.reasoning_output_tokens)
  const total = count(raw.totalTokens ?? raw.total_tokens)
  return {
    inputTokens: Math.max(0, input - read - written),
    outputTokens,
    ...(read === 0 ? {} : { cacheReadTokens: read }),
    ...(written === 0 ? {} : { cacheWriteTokens: written }),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
    ...(total === undefined ? {} : { totalTokens: total }),
  }
}

/** One native turn, shared by its live connection and any reconnect. */
export class CodexTurnUsage {
  private readonly seen = new Set<number>()
  private pending: TokenUsage | undefined
  private delivered: TokenUsage | undefined

  /** The thread total identifies a report but includes unrelated earlier turns. */
  observe(value: unknown): void {
    const root = record(value)
    const usage = codexUsage(root?.last ?? root)
    if (usage === undefined) return
    const cursor = threadCursor(root?.total)
    if (cursor !== undefined) {
      if (this.seen.has(cursor)) return
      this.seen.add(cursor)
    }
    this.pending = addUsage(this.pending, usage)
  }

  /** Drain the reports since the previous newly delivered item. */
  take(): TokenUsage | undefined {
    const usage = this.pending
    if (usage === undefined) return
    this.delivered = addUsage(this.delivered, usage)
    this.pending = undefined
    return usage
  }

  /** Recover missing notifications only when this turn's rollout has caught up. */
  reconcile(turn: TokenUsage): void {
    const remaining = { ...turn }
    if (this.delivered !== undefined && this.delivered.totalTokens === undefined) delete remaining.totalTokens
    for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens'] as const) {
      const value = remaining[key]
      if (value === undefined) {
        // A partial snapshot cannot split cached and uncached input reliably.
        if (key !== 'totalTokens' && (this.delivered?.[key] || this.pending?.[key])) return
        continue
      }
      const difference = value - (this.delivered?.[key] ?? 0)
      if (difference < (this.pending?.[key] ?? 0)) return
      remaining[key] = difference
    }
    if (remaining.inputTokens || remaining.outputTokens || remaining.cacheReadTokens || remaining.cacheWriteTokens) {
      this.pending = remaining
    }
  }
}
