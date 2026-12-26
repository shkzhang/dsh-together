import type { TokenUsage } from '@deepseek-ai/dsh-llm'

/** Combine disjoint reports, preserving unknown optional counters. */
export function addUsage(left: TokenUsage | undefined, right: TokenUsage): TokenUsage {
  if (left === undefined) return right
  const result: TokenUsage = {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    ...(left.totalTokens !== undefined && right.totalTokens !== undefined
      ? { totalTokens: left.totalTokens + right.totalTokens } : {}),
  }
  for (const key of ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
    if (left[key] !== undefined || right[key] !== undefined) {
      result[key] = (left[key] ?? 0) + (right[key] ?? 0)
    }
  }
  return result
}
