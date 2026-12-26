import { describe, expect, it } from 'vitest'
import { CodexTurnUsage } from '../src/providers/codex-usage.ts'

describe('Codex turn usage', () => {
  it('keeps distinct equal reports and ignores a replay when the thread only gives input and output totals', () => {
    const usage = new CodexTurnUsage()
    const last = { input_tokens: 20, cached_input_tokens: 12, output_tokens: 4 }
    const first = { last, total: { input_tokens: 100, output_tokens: 15 } }
    usage.observe(first)
    usage.observe({ last, total: { input_tokens: 120, output_tokens: 19 } })
    usage.observe(first)
    expect(usage.take()).toEqual({ inputTokens: 16, cacheReadTokens: 24, outputTokens: 8 })
    expect(usage.take()).toBeUndefined()
  })

  it('keeps live counters when the rollout lags or lacks the cache and reasoning breakdown', () => {
    const usage = new CodexTurnUsage()
    usage.observe({ last: { inputTokens: 20, cachedInputTokens: 12, outputTokens: 4, reasoningOutputTokens: 2 } })
    usage.observe({ last: { inputTokens: 8, outputTokens: -1 } })
    usage.reconcile({ inputTokens: 8, cacheReadTokens: 12, outputTokens: 2, reasoningTokens: 1 })
    usage.reconcile({ inputTokens: 20, outputTokens: 4 })
    expect(usage.take()).toEqual({ inputTokens: 8, cacheReadTokens: 12, outputTokens: 4, reasoningTokens: 2 })
  })
})
