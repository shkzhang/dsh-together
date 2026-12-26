import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CacheTtlEstimator, isShortConversation } from '../src/cache-ttl-estimator.ts'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'together-cache-ttl-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const MIN = 60_000
const DAY = 24 * 60 * MIN

describe('CacheTtlEstimator', () => {
  it('defaults to Infinity prior and treats missing cacheReadTokens on paired turns as cache misses with 0 TTL', () => {
    const est = new CacheTtlEstimator(tempDir())
    const initial = est.estimate('claude', 'relay', 'claude-sonnet-4-5')
    expect(initial.estimatedTtlMs).toBeNull()
    expect(initial.confidence).toBe('prior')

    // Missing/zero cacheReadTokens on turn 2 -> recorded as miss (0 hits, 0 TTL)
    const t0 = 1_700_000_000_000
    est.observe({ sessionId: 's1', harness: 'claude', provider: 'relay', model: 'claude-sonnet-4-5', at: t0, usage: { inputTokens: 10_000, outputTokens: 200 } })
    const o2 = est.observe({ sessionId: 's1', harness: 'claude', provider: 'relay', model: 'claude-sonnet-4-5', at: t0 + 4 * MIN, usage: { inputTokens: 11_000, outputTokens: 200 } })
    expect(o2).toBe('miss')
    const afterMiss = est.estimate('claude', 'relay', 'claude-sonnet-4-5', t0 + 4 * MIN)
    expect(afterMiss.status).toBe('ready')
    expect(afterMiss.estimatedTtlMs).toBe(0)
    expect(afterMiss.totalHits).toBe(0)
    expect(afterMiss.totalMisses).toBe(1)
  })

  it('learns finite TTL from hit/miss interval distribution and persists across restarts', () => {
    const dir = tempDir()
    const est = new CacheTtlEstimator(dir)
    let t = 1_700_000_000_000

    // Seed hits at 2m and 4m (buckets 0..1: 0-3m, 3-6m), misses at 8m (bucket 2: 6-12m)
    for (let i = 0; i < 4; i += 1) {
      const sid = `hit-${i}`
      est.observe({ sessionId: sid, harness: 'claude', provider: 'anthropic', model: 'claude-sonnet', at: t, usage: { inputTokens: 10_000, outputTokens: 100 } })
      expect(est.observe({ sessionId: sid, harness: 'claude', provider: 'anthropic', model: 'claude-sonnet', at: t + 4 * MIN, usage: { inputTokens: 1_000, cacheReadTokens: 9_000, outputTokens: 100 } })).toBe('hit')
      t += 10 * MIN
    }
    for (let i = 0; i < 3; i += 1) {
      const sid = `miss-${i}`
      est.observe({ sessionId: sid, harness: 'claude', provider: 'anthropic', model: 'claude-sonnet', at: t, usage: { inputTokens: 10_000, outputTokens: 100 } })
      expect(est.observe({ sessionId: sid, harness: 'claude', provider: 'anthropic', model: 'claude-sonnet', at: t + 8 * MIN, usage: { inputTokens: 10_500, cacheReadTokens: 0, outputTokens: 100 } })).toBe('miss')
      t += 15 * MIN
    }

    const learned = est.estimate('claude', 'anthropic', 'claude-sonnet', t)
    expect(learned.estimatedTtlMs).toBe(6 * MIN)
    expect(learned.telemetrySupported).toBe(true)
    expect(learned.totalHits).toBe(4)
    expect(learned.totalMisses).toBe(3)

    // Reload from disk
    const reloaded = new CacheTtlEstimator(dir)
    const afterReload = reloaded.estimate('claude', 'anthropic', 'claude-sonnet', t)
    expect(afterReload.estimatedTtlMs).toBe(6 * MIN)
  })

  it('ignores cache after compaction so prefix resets do not poison TTL', () => {
    const est = new CacheTtlEstimator(tempDir())
    const t0 = 1_700_000_000_000
    est.observe({ sessionId: 's1', harness: 'codex', provider: 'openai', model: 'gpt-5', at: t0, usage: { inputTokens: 2000, cacheReadTokens: 8000, outputTokens: 100 } })
    est.markCompaction('s1')
    const afterCompact = est.observe({ sessionId: 's1', harness: 'codex', provider: 'openai', model: 'gpt-5', at: t0 + 2 * MIN, usage: { inputTokens: 9000, cacheReadTokens: 0, outputTokens: 100 } })
    expect(afterCompact).toBe('ignored')
  })

  it('adapts upward when upstream TTL increases and avoids monotonic shrinking', () => {
    const est = new CacheTtlEstimator(tempDir())
    let t = 1_700_000_000_000

    // Initial regime: ~5m TTL (hits at 4m, misses at 8m)
    for (let i = 0; i < 3; i += 1) {
      est.observe({ sessionId: `a-${i}`, harness: 'claude', provider: 'anthropic', model: 'claude-opus', at: t, usage: { inputTokens: 8000, outputTokens: 100 } })
      est.observe({ sessionId: `a-${i}`, harness: 'claude', provider: 'anthropic', model: 'claude-opus', at: t + 4 * MIN, usage: { inputTokens: 1000, cacheReadTokens: 7000, outputTokens: 100 } })
      t += 10 * MIN
    }
    for (let i = 0; i < 4; i += 1) {
      est.observe({ sessionId: `b-${i}`, harness: 'claude', provider: 'anthropic', model: 'claude-opus', at: t, usage: { inputTokens: 8000, outputTokens: 100 } })
      est.observe({ sessionId: `b-${i}`, harness: 'claude', provider: 'anthropic', model: 'claude-opus', at: t + 8 * MIN, usage: { inputTokens: 8500, cacheReadTokens: 0, outputTokens: 100 } })
      t += 15 * MIN
    }
    expect(est.estimate('claude', 'anthropic', 'claude-opus', t).estimatedTtlMs).toBe(6 * MIN)

    // Advance 8 days -> misses partially decayed, finite TTL still active, shouldProbeLonger flips true
    t += 8 * DAY
    const stale = est.estimate('claude', 'anthropic', 'claude-opus', t)
    expect(stale.estimatedTtlMs).toBe(6 * MIN)
    expect(stale.shouldProbeLonger).toBe(true)

    // Advance 30 days with no new misses -> decays gracefully back to Infinity prior
    expect(est.estimate('claude', 'anthropic', 'claude-opus', t + 30 * DAY).estimatedTtlMs).toBeNull()

    // Upstream upgraded TTL to 60m: probes at 8m and 30m now HIT, 80m misses
    for (let i = 0; i < 4; i += 1) {
      est.observe({ sessionId: `c-${i}`, harness: 'claude', provider: 'anthropic', model: 'claude-opus', at: t, usage: { inputTokens: 8000, outputTokens: 100 } })
      est.observe({ sessionId: `c-${i}`, harness: 'claude', provider: 'anthropic', model: 'claude-opus', at: t + 8 * MIN, usage: { inputTokens: 1000, cacheReadTokens: 7000, outputTokens: 100 } })
      t += 15 * MIN
    }
    for (let i = 0; i < 3; i += 1) {
      est.observe({ sessionId: `d-${i}`, harness: 'claude', provider: 'anthropic', model: 'claude-opus', at: t, usage: { inputTokens: 8000, outputTokens: 100 } })
      est.observe({ sessionId: `d-${i}`, harness: 'claude', provider: 'anthropic', model: 'claude-opus', at: t + 30 * MIN, usage: { inputTokens: 1000, cacheReadTokens: 7000, outputTokens: 100 } })
      t += 40 * MIN
    }
    for (let i = 0; i < 3; i += 1) {
      est.observe({ sessionId: `e-${i}`, harness: 'claude', provider: 'anthropic', model: 'claude-opus', at: t, usage: { inputTokens: 8000, outputTokens: 100 } })
      est.observe({ sessionId: `e-${i}`, harness: 'claude', provider: 'anthropic', model: 'claude-opus', at: t + 80 * MIN, usage: { inputTokens: 8500, cacheReadTokens: 0, outputTokens: 100 } })
      t += 90 * MIN
    }

    const upgraded = est.estimate('claude', 'anthropic', 'claude-opus', t)
    expect(upgraded.estimatedTtlMs).toBe(45 * MIN)
  })

  it('identifies short conversations where cache expiry should be ignored', () => {
    expect(isShortConversation(undefined)).toBe(true)
    expect(isShortConversation(2000)).toBe(true)
    expect(isShortConversation(8000, 0.002)).toBe(true)
    expect(isShortConversation(20_000, 0.05)).toBe(false)
  })

  it('persists session anchors across restarts and records 0-hit misses as 0 TTL', () => {
    const dir = tempDir()
    const now = Date.now()
    const est1 = new CacheTtlEstimator(dir)
    // First turn on relay with no cacheReadTokens -> awaiting_next_turn
    est1.observe({
      sessionId: 's-relay',
      harness: 'dsh',
      provider: 'sub2api',
      model: 'qwen4-35b-a3b-ultra',
      at: now - 5 * MIN,
      usage: { inputTokens: 8000, outputTokens: 200 },
    })
    expect(est1.estimate('dsh', 'sub2api', 'qwen4-35b-a3b-ultra', now - 5 * MIN).status).toBe('awaiting_next_turn')

    // First turn on codex with cacheReadTokens -> awaiting_next_turn until turn 2
    est1.observe({
      sessionId: 's-codex',
      harness: 'codex',
      provider: 'ibrain',
      model: 'gpt-5',
      at: now - 4 * MIN,
      usage: { inputTokens: 2000, cacheReadTokens: 6000, outputTokens: 200 },
    })
    expect(est1.estimate('codex', 'ibrain', 'gpt-5', now - 4 * MIN).status).toBe('awaiting_next_turn')

    // Simulate process restart: reload from disk
    const est2 = new CacheTtlEstimator(dir)
    // Second turn on relay without cache telemetry -> miss with 0 TTL
    expect(est2.observe({
      sessionId: 's-relay',
      harness: 'dsh',
      provider: 'sub2api',
      model: 'qwen4-35b-a3b-ultra',
      at: now - 3 * MIN,
      usage: { inputTokens: 9000, outputTokens: 200 },
    })).toBe('miss')
    const relaySnap = est2.estimate('dsh', 'sub2api', 'qwen4-35b-a3b-ultra', now - 3 * MIN)
    expect(relaySnap.status).toBe('ready')
    expect(relaySnap.estimatedTtlMs).toBe(0)
    expect(relaySnap.totalHits).toBe(0)
    expect(relaySnap.totalMisses).toBe(1)
    expect(relaySnap.totalObserved).toBe(2)

    // Second turn on codex after restart -> persisted anchor enables hit detection!
    expect(est2.observe({
      sessionId: 's-codex',
      harness: 'codex',
      provider: 'ibrain',
      model: 'gpt-5',
      at: now - 1 * MIN,
      usage: { inputTokens: 1000, cacheReadTokens: 7000, outputTokens: 200 },
    })).toBe('hit')
    const codexSnap = est2.estimate('codex', 'ibrain', 'gpt-5', now - 1 * MIN)
    expect(codexSnap.status).toBe('ready')
    expect(codexSnap.totalHits).toBe(1)

    const sessionEst = est2.getSessionEstimate('s-codex', now)
    expect(sessionEst).not.toBeNull()
    expect(sessionEst?.lastCallAt).toBe(now - 1 * MIN)
    expect(sessionEst?.lastCacheReadTokens).toBe(7000)
    expect(sessionEst?.promptTokens).toBe(8000)
    expect(sessionEst?.estimate.totalHits).toBe(1)
  })

  it('records finite TTL immediately after a single clean miss while ignoring noisy misses in hit-heavy buckets', () => {
    const est = new CacheTtlEstimator(tempDir())
    let t = 1_700_000_000_000

    // 3 hits in 12-25m bucket (bucket 3 -> upper 25m)
    for (let i = 0; i < 3; i += 1) {
      const sid = `agy-hit-${i}`
      est.observe({ sessionId: sid, harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t, usage: { inputTokens: 100_000, outputTokens: 200 } })
      expect(est.observe({ sessionId: sid, harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t + 15 * MIN, usage: { inputTokens: 5_000, cacheReadTokens: 95_000, outputTokens: 200 } })).toBe('hit')
      t += 20 * MIN
    }
    expect(est.estimate('antigravity', 'relay', 'gemini-4-neon', t).estimatedTtlMs).toBeNull()

    // One noisy miss in the same 12-25m hit-heavy bucket (3 hits, 1 miss -> posterior 0.73 >= 0.45) must NOT trigger expiry
    est.observe({ sessionId: 'agy-noise', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t, usage: { inputTokens: 100_000, outputTokens: 200 } })
    expect(est.observe({ sessionId: 'agy-noise', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t + 15 * MIN, usage: { inputTokens: 102_000, cacheReadTokens: 0, outputTokens: 200 } })).toBe('miss')
    expect(est.estimate('antigravity', 'relay', 'gemini-4-neon', t + 15 * MIN).estimatedTtlMs).toBeNull()

    // Single clean miss after 8 hours (bucket 8 -> 0 hits, 1 miss -> posterior 0.40 < 0.45) immediately records finite TTL (25m)
    t += 30 * MIN
    est.observe({ sessionId: 'agy-cold', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t, usage: { inputTokens: 120_000, outputTokens: 200 } })
    expect(est.observe({ sessionId: 'agy-cold', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t + 8 * 60 * MIN, usage: { inputTokens: 124_957, cacheReadTokens: 0, outputTokens: 320 } })).toBe('miss')

    const afterCleanMiss = est.estimate('antigravity', 'relay', 'gemini-4-neon', t + 8 * 60 * MIN)
    expect(afterCleanMiss.estimatedTtlMs).toBe(25 * MIN)
    expect(afterCleanMiss.confidence).toBe('low')
    expect(afterCleanMiss.totalHits).toBe(3)
    expect(afterCleanMiss.totalMisses).toBe(2)
    // Before this miss, estimatedTtlMs was null, so no prediction was evaluated yet
    expect(afterCleanMiss.predictionTotal).toBe(0)
  })

  it('tracks prediction accuracy once a finite TTL exists, counting false-expired hits as failures and ignoring rapid tool loops', () => {
    const dir = tempDir()
    const est = new CacheTtlEstimator(dir)
    let t = 1_700_000_000_000

    // Establish a stable 6m TTL: hits at 4m, 3 misses at 8m
    est.observe({ sessionId: 'init-h', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t, usage: { inputTokens: 10_000, outputTokens: 100 } })
    est.observe({ sessionId: 'init-h', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t + 4 * MIN, usage: { inputTokens: 1_000, cacheReadTokens: 9_000, outputTokens: 100 } })
    t += 10 * MIN
    for (let i = 0; i < 3; i += 1) {
      est.observe({ sessionId: `init-m-${i}`, harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t, usage: { inputTokens: 10_000, outputTokens: 100 } })
      est.observe({ sessionId: `init-m-${i}`, harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t + 8 * MIN, usage: { inputTokens: 10_500, cacheReadTokens: 0, outputTokens: 100 } })
      t += 15 * MIN
    }

    const baseline = est.estimate('antigravity', 'relay', 'gemini-4-neon', t)
    expect(baseline.estimatedTtlMs).toBe(6 * MIN)
    // First miss established the 6m TTL; the next 2 misses at 8m already verified as accurate predictions
    expect(baseline.predictionTotal).toBe(2)
    expect(baseline.predictionCorrect).toBe(2)

    // 1. Predicted expired (10m >= 6m), but actual turn HIT cache -> prediction FAILURE (falseExpired = 1)
    est.observe({ sessionId: 'p1', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t, usage: { inputTokens: 10_000, outputTokens: 100 } })
    expect(est.observe({ sessionId: 'p1', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t + 10 * MIN, usage: { inputTokens: 1_000, cacheReadTokens: 9_000, outputTokens: 100 } })).toBe('hit')
    t += 15 * MIN

    // 2. Rapid 5-second automated tool-loop hit should NOT inflate predictionTotal
    est.observe({ sessionId: 'p1-loop', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t, usage: { inputTokens: 10_000, outputTokens: 100 } })
    expect(est.observe({ sessionId: 'p1-loop', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t + 5_000, usage: { inputTokens: 1_000, cacheReadTokens: 9_000, outputTokens: 100 } })).toBe('hit')
    t += 15 * MIN

    // 3. Predicted expired (15m >= 6m) and actual turn MISSED -> prediction SUCCESS
    est.observe({ sessionId: 'p2', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t, usage: { inputTokens: 10_000, outputTokens: 100 } })
    expect(est.observe({ sessionId: 'p2', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t + 15 * MIN, usage: { inputTokens: 10_500, cacheReadTokens: 0, outputTokens: 100 } })).toBe('miss')
    t += 20 * MIN

    // 4. Meaningful warm interval (2m < 6m) that HIT -> prediction SUCCESS
    est.observe({ sessionId: 'p3', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t, usage: { inputTokens: 10_000, outputTokens: 100 } })
    expect(est.observe({ sessionId: 'p3', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t + 2 * MIN, usage: { inputTokens: 1_000, cacheReadTokens: 9_000, outputTokens: 100 } })).toBe('hit')
    t += 10 * MIN

    // 5. Unexpected early miss (2m < 6m) -> prediction FAILURE (falseWarm = 1)
    est.observe({ sessionId: 'p4', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t, usage: { inputTokens: 10_000, outputTokens: 100 } })
    expect(est.observe({ sessionId: 'p4', harness: 'antigravity', provider: 'relay', model: 'gemini-4-neon', at: t + 2 * MIN, usage: { inputTokens: 10_500, cacheReadTokens: 0, outputTokens: 100 } })).toBe('miss')

    const after = est.estimate('antigravity', 'relay', 'gemini-4-neon', t + 2 * MIN)
    expect(after.predictionTotal).toBe(6)
    expect(after.predictionCorrect).toBe(4)
    expect(after.falseExpired).toBe(1)
    expect(after.falseWarm).toBe(1)

    // Persists across reload and surfaces in snapshot()
    const reloaded = new CacheTtlEstimator(dir)
    const snap = reloaded.snapshot(t + 2 * MIN).find(e => e.model === 'gemini-4-neon')
    expect(snap?.predictionTotal).toBe(6)
    expect(snap?.predictionCorrect).toBe(4)
    expect(snap?.falseExpired).toBe(1)
    expect(snap?.falseWarm).toBe(1)
  })

  it('tracks longest observed cache hit interval as a conservative lower bound for long-lived models', () => {
    const dir = tempDir()
    const est = new CacheTtlEstimator(dir)
    const now = Date.now()
    let t = now - 220 * MIN

    // Hit at 20m, then hit at 165m (2.75h), no misses observed -> estimatedTtlMs stays null, observedMaxHitMs = 165m
    est.observe({ sessionId: 'c1', harness: 'codex', provider: 'relay', model: 'gpt-6.3-astra', at: t, usage: { inputTokens: 10_000, outputTokens: 100 } })
    expect(est.observe({ sessionId: 'c1', harness: 'codex', provider: 'relay', model: 'gpt-6.3-astra', at: t + 20 * MIN, usage: { inputTokens: 1_000, cacheReadTokens: 9_000, outputTokens: 100 } })).toBe('hit')
    t += 30 * MIN
    est.observe({ sessionId: 'c2', harness: 'codex', provider: 'relay', model: 'gpt-6.3-astra', at: t, usage: { inputTokens: 10_000, outputTokens: 100 } })
    expect(est.observe({ sessionId: 'c2', harness: 'codex', provider: 'relay', model: 'gpt-6.3-astra', at: t + 165 * MIN, usage: { inputTokens: 1_000, cacheReadTokens: 9_000, outputTokens: 100 } })).toBe('hit')

    const checkAt = t + 165 * MIN
    const current = est.estimate('codex', 'relay', 'gpt-6.3-astra', checkAt)
    expect(current.estimatedTtlMs).toBeNull()
    expect(current.observedMaxHitMs).toBe(165 * MIN)

    // Persists across reload and appears in snapshot() and getSessionEstimate()
    const reloaded = new CacheTtlEstimator(dir)
    expect(reloaded.estimate('codex', 'relay', 'gpt-6.3-astra', checkAt).observedMaxHitMs).toBe(165 * MIN)
    expect(reloaded.snapshot(checkAt).find(e => e.model === 'gpt-6.3-astra')?.observedMaxHitMs).toBe(165 * MIN)
    expect(reloaded.getSessionEstimate('c2', checkAt)?.estimate.observedMaxHitMs).toBe(165 * MIN)
  })
})
