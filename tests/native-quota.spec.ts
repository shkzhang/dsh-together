import { describe, expect, it } from 'vitest'
import { NativeQuotaCache, antigravityQuota, claudeQuota, codexQuota, copilotQuota, grokQuota, openCodeQuota, parseNativeQuota } from '../src/native-quota.ts'

const resetSeconds = 1_796_000_000

it('reads provider-defined Codex windows and credits without duplicating the default pool', () => {
  const codex = { limitId: 'codex', primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: resetSeconds },
    secondary: { usedPercent: 100, windowDurationMins: 10_080 }, credits: { unlimited: false, balance: '0.00' } }
  expect(codexQuota({ rateLimits: codex, rateLimitsByLimitId: { codex,
    spark: { limitName: 'Spark', primary: { windowDurationMins: 43_200, resetsAt: resetSeconds } },
  } })).toEqual({ windows: [
    { minutes: 300, usedPercent: 0, resetsAt: resetSeconds * 1000 },
    { minutes: 10_080, usedPercent: 100 },
    { label: 'Spark', minutes: 43_200, resetsAt: resetSeconds * 1000 },
  ], credits: { unlimited: false, balance: 0 } })
})

it('omits invalid readings and does not turn missing or disabled Claude windows into zeros', () => {
  expect(codexQuota({ rateLimits: { primary: { usedPercent: null, resetsAt: 'soon' }, credits: { balance: ' ' } } })).toEqual({ windows: [] })
  expect(claudeQuota({ rate_limits_available: false, rate_limits: { five_hour: { utilization: 0 } } })).toEqual({ windows: [] })
  expect(claudeQuota({ rate_limits_available: true, rate_limits: {
    seven_day_sonnet: { utilization: null, resets_at: new Date(resetSeconds * 1000).toISOString() },
    model_scoped: [{ display_name: 'Fable', utilization: 23.5 }],
    extra_usage: { is_enabled: true, utilization: 4, currency: 'USD', used_credits: 2000 },
  }, session: { total_cost_usd: 5 } })).toEqual({ windows: [
    { pool: 'sonnet', minutes: 10_080, resetsAt: resetSeconds * 1000 },
    { label: 'Fable', minutes: 10_080, usedPercent: 23.5 },
    { pool: 'extra', usedPercent: 4 },
  ] })
})

it('keeps only display fields in the quota Remote result', () => {
  const now = resetSeconds * 1000
  expect(parseNativeQuota({ status: 'ready', observedAt: now, windows: [{ usedPercent: 0, accountId: 'discard' }], token: 'discard' }))
    .toEqual({ status: 'ready', observedAt: now, windows: [{ usedPercent: 0 }] })
  expect(() => parseNativeQuota({ status: 'ready', observedAt: now, windows: [{ usedPercent: -1 }] })).toThrow('Invalid quota window')
})

it('reads Grok prepaid money separately and does not infer use from a billing period', () => {
  const result = grokQuota({ config: { currentPeriod: { type: 'MONTHLY', start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' },
    prepaidBalance: { val: 127 }, session: { tokens: 100 } } })
  expect(result).toEqual({ windows: [{ period: 'month', resetsAt: Date.UTC(2026, 11, 1) }], prepaidUsd: 1.27 })
  expect(parseNativeQuota({ status: 'ready', observedAt: Date.UTC(2026, 10, 28), ...result })).toMatchObject(result)
  expect(grokQuota({ config: { currentPeriod: { type: 'weekly', start: '2026-11-28T00:00:00Z', end: '2026-12-05T00:00:00Z' }, creditUsagePercent: 0 } }))
    .toEqual({ windows: [{ minutes: 10_080, usedPercent: 0, resetsAt: Date.UTC(2026, 11, 5) }] })
  expect(grokQuota({ usage: { onDemand: 100 } })).toEqual({ windows: [] })
})

it('preserves Antigravity model pools and ignores the epoch-zero reset and non-allowance rows', () => {
  expect(antigravityQuota([
    'Gemini Models\tWeekly Limit Remaining\t90%\t2026-12-05T04:56:18Z',
    'Claude and GPT models\tWeekly Limit Remaining\t0%\t1970-01-01T00:00:00Z',
    'Gemini Models\tFive Hour Limit Remaining\t95%\t2026-12-05T04:56:18Z',
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
    'Unrelated model\tWeekly Limit Remaining\t120%\t2026-12-05T04:56:18Z',
    'Token usage\t42%',
  ].join('\n'))).toEqual({ windows: [
    { label: 'Gemini Models', minutes: 300, usedPercent: 5, resetsAt: Date.parse('2026-12-05T04:56:18Z') },
    { label: 'Gemini Models', minutes: 10_080, usedPercent: 10, resetsAt: Date.parse('2026-12-05T04:56:18Z') },
    { label: 'Claude and GPT models', minutes: 300, usedPercent: 0 },
    { label: 'Claude and GPT models', minutes: 10_080, usedPercent: 100 },
  ] })
})

it('reads Copilot entitlement buckets and keeps unlimited apart from numeric remaining percentage', () => {
  expect(copilotQuota({ quotaSnapshots: {
    chat: { hasQuota: true, isUnlimitedEntitlement: true, remainingPercentage: 0 },
    premium_interactions: { hasQuota: true, remainingPercentage: 52.5, resetDate: '2026-12-01T00:00:00Z' },
    other: { hasQuota: false, remainingPercentage: 0 }, unset: { usedRequests: 15 },
  } })).toEqual({ windows: [
    { label: 'chat', unlimited: true },
    { label: 'premium interactions', usedPercent: 47.5, resetsAt: Date.UTC(2026, 11, 1) },
  ] })
})

it('reads OpenCode Go windows without exposing workspace data or treating budgets as quota', () => {
  const resetsAt = resetSeconds * 1000
  expect(openCodeQuota({ data: { workspace: { id: 'private' }, go: {
    rolling: { percent: 0, resetsAt }, weekly: { percent: 64, resetsAt }, monthly: { percent: 100, resetsAt },
  }, budgets: [{ spent: 99, limit: 100 }] } })).toEqual({ windows: [
    { label: 'OpenCode Go', minutes: 300, usedPercent: 0, resetsAt },
    { label: 'OpenCode Go', minutes: 10_080, usedPercent: 64, resetsAt },
    { label: 'OpenCode Go', period: 'month', usedPercent: 100, resetsAt },
  ] })
  expect(openCodeQuota({ data: null })).toEqual({ windows: [], reason: 'opencode-console-required' })
  expect(openCodeQuota({ data: { go: { rolling: { percent: 101, resetsAt }, weekly: { resetsAt } } } })).toEqual({ windows: [] })
})

describe('native quota cache', () => {
  it('preserves the Console sign-in requirement across the cache and client decoder', async () => {
    const cache = new NativeQuotaCache()
    await cache.collect(async () => openCodeQuota({ data: null }), new AbortController().signal)
    expect(parseNativeQuota(await cache.read())).toEqual({ status: 'unavailable', reason: 'opencode-console-required' })
    expect(parseNativeQuota({ status: 'unavailable', reason: 'unrecognized' })).toEqual({ status: 'unavailable' })
  })

  it('keeps the newest probe even when an older one finishes last', async () => {
    const cache = new NativeQuotaCache()
    const controller = new AbortController()
    let complete: (() => void) | undefined
    const first = cache.collect(() => new Promise(resolve => { complete = () => resolve({ windows: [{ usedPercent: 1 }] }) }), controller.signal)
    const earlierRead = cache.read()
    await cache.collect(async () => ({ windows: [{ usedPercent: 2 }] }), controller.signal)
    complete?.()
    await first
    await expect(earlierRead).resolves.toMatchObject({ status: 'ready', windows: [{ usedPercent: 2 }] })
  })

  it('settles the cache when a quota read fails or reaches the model probe deadline', async () => {
    const cache = new NativeQuotaCache()
    const controller = new AbortController()
    await cache.collect(async () => ({ windows: [{ usedPercent: 100 }] }), controller.signal)
    await cache.collect(async () => { throw new Error('signed out') }, controller.signal)
    await expect(cache.read()).resolves.toEqual({ status: 'unavailable' })
    const pending = cache.collect(() => new Promise(() => {}), controller.signal)
    await Promise.resolve()
    controller.abort()
    await expect(pending).resolves.toEqual({ status: 'unavailable' })
  })
})
