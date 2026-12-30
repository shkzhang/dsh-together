/** Browser-safe wire contract for read-only Codex observations. */
import { z } from 'zod'

export interface NativeContextView {
  readonly state: 'unknown' | 'compacted' | 'sample'
  readonly compactionObserved?: true | undefined
  readonly contextTokens?: number | undefined
  readonly contextWindow?: number | undefined
}
export const nativeContextSchema = z.object({
  state: z.enum(['unknown', 'compacted', 'sample']),
  compactionObserved: z.literal(true).optional(),
  contextTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  contextWindow: z.number().finite().positive().optional(),
}).strict().refine(value => value.state === 'sample' ? value.contextTokens !== undefined
  : value.contextTokens === undefined && value.contextWindow === undefined)
  .refine(value => value.state !== 'unknown' || value.compactionObserved === undefined)
