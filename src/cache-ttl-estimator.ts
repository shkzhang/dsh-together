/**
 * Adaptive Prompt Cache TTL estimator per `(harness, provider, model)`.
 *
 * Design invariants:
 * 1. Cold-start prior is `Infinity` (`estimatedTtlMs: null`).
 * 2. Records BOTH hits and misses with inter-turn intervals; missing or zero
 *    `cacheReadTokens` on a paired turn is treated as a cache miss (0 hits, 0 TTL).
 * 3. Estimates TTL from time-decayed, weight-capped logarithmic interval buckets.
 * 4. Exposes short-conversation immunity (`< 4000` tokens or rebuild `< $0.005`),
 *    which naturally generates low-cost probes beyond the current TTL estimate.
 * 5. Prevents monotonic shrinking via exponential decay, capped bucket inertia,
 *    natural short-conversation probes, and periodic optimistic re-probe flags.
 *
 * @module dsh-together/cache-ttl-estimator
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { HarnessId } from './contracts.ts'
import type { CacheTtlEntry, CacheTtlStatus } from './cost-control.ts'

/** Upper boundaries (in ms) of logarithmic inter-turn interval buckets. */
export const CACHE_TTL_BUCKET_UPPER_MS = [
  3 * 60_000,    // 0: 0 – 3m
  6 * 60_000,    // 1: 3 – 6m
  12 * 60_000,   // 2: 6 – 12m
  25 * 60_000,   // 3: 12 – 25m
  45 * 60_000,   // 4: 25 – 45m
  75 * 60_000,   // 5: 45 – 75m
  150 * 60_000,  // 6: 75 – 150m
  360 * 60_000,  // 7: 150 – 360m
  Infinity,      // 8: > 360m
] as const

const HALF_LIFE_MS = 7 * 24 * 60 * 60_000
const MAX_BUCKET_WEIGHT = 20
const REPROBE_INTERVAL_MS = 7 * 24 * 60 * 60_000
const REPROBE_CALL_GAP = 20
const MIN_OBSERVABLE_PROMPT_TOKENS = 1500
const SHORT_CONVERSATION_TOKENS = 4000
const SHORT_CONVERSATION_REBUILD_USD = 0.005
const SESSION_ANCHOR_MAX_AGE_MS = 24 * 60 * 60_000
const MAX_PERSISTED_SESSIONS = 256
const MIN_WARM_PREDICTION_GAP_MS = 60_000
const MAX_HIT_RETENTION_MS = 30 * 24 * 60 * 60_000

/** Result returned by `CacheTtlEstimator.estimate(...)`. */
export interface CacheTtlEstimate {
  readonly key: string
  /** Estimated TTL in milliseconds, or `null` representing `Infinity` (prior / no expiry observed). */
  readonly estimatedTtlMs: number | null
  /** Longest inter-turn interval (ms) observed with a cache hit (conservative lower bound). */
  readonly observedMaxHitMs: number | null
  readonly confidence: 'prior' | 'low' | 'medium' | 'high'
  readonly telemetrySupported: boolean
  readonly status: CacheTtlStatus
  readonly totalObserved: number
  readonly totalHits: number
  readonly totalMisses: number
  readonly predictionTotal: number
  readonly predictionCorrect: number
  readonly falseExpired: number
  readonly falseWarm: number
  /** True when the estimator recommends allowing a probe beyond the current finite TTL. */
  readonly shouldProbeLonger: boolean
}

/** One persisted interval bucket with time-decayed hit/miss mass. */
interface BucketState {
  hits: number
  misses: number
  updatedAt: number
}

interface KeyState {
  harness: HarnessId
  provider: string
  model: string
  telemetrySupported: boolean
  buckets: BucketState[]
  totalObserved: number
  pairedChecks: number
  totalHits: number
  totalMisses: number
  maxHitIntervalMs: number
  maxHitUpdatedAt: number
  predictionTotal: number
  predictionCorrect: number
  falseExpired: number
  falseWarm: number
  callsSinceUpperProbe: number
  lastUpperProbeAt: number
  updatedAt: number
}

interface PersistedFile {
  version: 1
  entries: Record<string, KeyState>
  sessions?: Record<string, SessionAnchor>
}

interface SessionAnchor {
  at: number
  key: string
  promptTokens: number
  cacheReadTokens?: number
  compactionEpoch: number
}

/** Per-session prompt cache snapshot combining the latest turn anchor with model TTL estimate. */
export interface SessionCacheEstimate {
  readonly sessionId: string
  readonly harness: HarnessId
  readonly provider: string
  readonly model: string
  readonly lastCallAt: number
  readonly promptTokens: number
  readonly lastCacheReadTokens: number
  readonly estimate: CacheTtlEstimate
}

/** Canonical cache-TTL lookup key for `(harness, provider, model)`. */
export function cacheTtlKey(harness: HarnessId, provider: string, model: string): string {
  const norm = (s: string) => s.trim().toLowerCase() || 'default'
  return `${norm(harness)}::${norm(provider)}::${norm(model)}`
}

/**
 * Determine whether a conversation is short enough that prompt cache expiry
 * should be ignored during scheduling (low rebuild cost + free natural probing).
 */
export function isShortConversation(promptTokens: number | undefined, estRebuildUsd?: number): boolean {
  if (promptTokens === undefined || promptTokens < SHORT_CONVERSATION_TOKENS) return true
  if (estRebuildUsd !== undefined && estRebuildUsd < SHORT_CONVERSATION_REBUILD_USD) return true
  return false
}

function emptyBuckets(now: number): BucketState[] {
  return CACHE_TTL_BUCKET_UPPER_MS.map(() => ({ hits: 0, misses: 0, updatedAt: now }))
}

function decayBucket(b: BucketState, now: number): { hits: number; misses: number } {
  if (b.hits === 0 && b.misses === 0) return { hits: 0, misses: 0 }
  const elapsed = Math.max(0, now - b.updatedAt)
  if (elapsed === 0) return { hits: b.hits, misses: b.misses }
  const factor = Math.pow(0.5, elapsed / HALF_LIFE_MS)
  return { hits: b.hits * factor, misses: b.misses * factor }
}

function bucketIndexFor(deltaMs: number): number {
  for (let i = 0; i < CACHE_TTL_BUCKET_UPPER_MS.length; i += 1) {
    if (deltaMs < CACHE_TTL_BUCKET_UPPER_MS[i]!) return i
  }
  return CACHE_TTL_BUCKET_UPPER_MS.length - 1
}

function bucketLowerMs(index: number): number {
  if (index <= 0) return 0
  const prev = CACHE_TTL_BUCKET_UPPER_MS[index - 1]
  return prev !== undefined && Number.isFinite(prev) ? prev : 360 * 60_000
}

function totalPromptTokens(usage: TokenUsage): number {
  return Math.max(0, usage.inputTokens)
    + Math.max(0, usage.cacheReadTokens ?? 0)
    + Math.max(0, usage.cacheWriteTokens ?? 0)
}

const FILE_NAME = 'cache-ttl.v1.json'

/**
 * Online adaptive Prompt Cache TTL estimator persisted to `<dataRoot>/cache-ttl.v1.json`.
 */
export class CacheTtlEstimator {
  private readonly file: string
  private readonly entries = new Map<string, KeyState>()
  private readonly sessions = new Map<string, SessionAnchor>()
  private readonly compactionEpochs = new Map<string, number>()
  private loaded = false

  constructor(dataRoot: string) {
    this.file = join(dataRoot, FILE_NAME)
  }

  private ensureLoaded(): void {
    if (this.loaded) return
    this.loaded = true
    if (!existsSync(this.file)) return
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<PersistedFile>
      if (raw?.version !== 1 || !raw.entries || typeof raw.entries !== 'object') return
      for (const [key, state] of Object.entries(raw.entries)) {
        if (!state || typeof state !== 'object' || !Array.isArray(state.buckets)) continue
        const buckets = CACHE_TTL_BUCKET_UPPER_MS.map((_, idx) => {
          const b = state.buckets[idx]
          return {
            hits: typeof b?.hits === 'number' && Number.isFinite(b.hits) && b.hits >= 0 ? b.hits : 0,
            misses: typeof b?.misses === 'number' && Number.isFinite(b.misses) && b.misses >= 0 ? b.misses : 0,
            updatedAt: typeof b?.updatedAt === 'number' && Number.isFinite(b.updatedAt) ? b.updatedAt : Date.now(),
          }
        })
        const totalHits = typeof state.totalHits === 'number' ? state.totalHits : 0
        let totalMisses = typeof state.totalMisses === 'number' ? state.totalMisses : 0
        const totalObserved = typeof state.totalObserved === 'number' && state.totalObserved >= 0
          ? state.totalObserved
          : Math.max(1, totalHits + totalMisses)
        const pairedChecks = typeof state.pairedChecks === 'number' && state.pairedChecks >= 0
          ? state.pairedChecks
          : totalHits + totalMisses
        const updatedAt = typeof state.updatedAt === 'number' ? state.updatedAt : Date.now()
        // Backfill legacy entries whose paired checks were ignored before missing cacheRead counted as miss.
        if (!state.telemetrySupported && totalHits === 0 && totalMisses === 0 && pairedChecks > 0) {
          totalMisses = pairedChecks
          const firstBucket = buckets[0]
          if (firstBucket) {
            firstBucket.misses = Math.min(MAX_BUCKET_WEIGHT, pairedChecks)
            firstBucket.updatedAt = updatedAt
          }
        }
        const predictionTotal = typeof state.predictionTotal === 'number' && Number.isFinite(state.predictionTotal) && state.predictionTotal >= 0
          ? Math.trunc(state.predictionTotal)
          : 0
        const predictionCorrect = typeof state.predictionCorrect === 'number' && Number.isFinite(state.predictionCorrect) && state.predictionCorrect >= 0
          ? Math.min(predictionTotal, Math.trunc(state.predictionCorrect))
          : 0
        const falseExpired = typeof state.falseExpired === 'number' && Number.isFinite(state.falseExpired) && state.falseExpired >= 0
          ? Math.trunc(state.falseExpired)
          : 0
        const falseWarm = typeof state.falseWarm === 'number' && Number.isFinite(state.falseWarm) && state.falseWarm >= 0
          ? Math.trunc(state.falseWarm)
          : 0
        const maxHitIntervalMs = typeof state.maxHitIntervalMs === 'number' && Number.isFinite(state.maxHitIntervalMs) && state.maxHitIntervalMs >= 0
          ? state.maxHitIntervalMs
          : 0
        const maxHitUpdatedAt = typeof state.maxHitUpdatedAt === 'number' && Number.isFinite(state.maxHitUpdatedAt) && state.maxHitUpdatedAt >= 0
          ? state.maxHitUpdatedAt
          : (maxHitIntervalMs > 0 ? updatedAt : 0)
        this.entries.set(key, {
          harness: state.harness,
          provider: state.provider || 'default',
          model: state.model || 'default',
          telemetrySupported: Boolean(state.telemetrySupported),
          buckets,
          totalObserved,
          pairedChecks,
          totalHits,
          totalMisses,
          maxHitIntervalMs,
          maxHitUpdatedAt,
          predictionTotal,
          predictionCorrect,
          falseExpired,
          falseWarm,
          callsSinceUpperProbe: typeof state.callsSinceUpperProbe === 'number' ? state.callsSinceUpperProbe : 0,
          lastUpperProbeAt: typeof state.lastUpperProbeAt === 'number' ? state.lastUpperProbeAt : 0,
          updatedAt,
        })
      }
      if (raw.sessions && typeof raw.sessions === 'object') {
        const cutoff = Date.now() - SESSION_ANCHOR_MAX_AGE_MS
        for (const [sid, anchor] of Object.entries(raw.sessions)) {
          if (
            !anchor
            || typeof anchor !== 'object'
            || typeof anchor.at !== 'number'
            || typeof anchor.key !== 'string'
            || typeof anchor.promptTokens !== 'number'
            || anchor.at < cutoff
          ) continue
          this.sessions.set(sid, {
            at: anchor.at,
            key: anchor.key,
            promptTokens: anchor.promptTokens,
            ...(typeof anchor.cacheReadTokens === 'number' && Number.isFinite(anchor.cacheReadTokens)
              ? { cacheReadTokens: Math.max(0, anchor.cacheReadTokens) }
              : {}),
            compactionEpoch: typeof anchor.compactionEpoch === 'number' ? anchor.compactionEpoch : 0,
          })
        }
      }
    } catch {
      // Ignore corrupt cache stats; fall back to clean Infinity prior.
    }
  }

  private pruneSessions(now: number): void {
    const cutoff = now - SESSION_ANCHOR_MAX_AGE_MS
    for (const [sid, anchor] of this.sessions) {
      if (anchor.at < cutoff) this.sessions.delete(sid)
    }
    if (this.sessions.size > MAX_PERSISTED_SESSIONS) {
      const sorted = [...this.sessions.entries()].sort((a, b) => a[1].at - b[1].at)
      const removeCount = this.sessions.size - MAX_PERSISTED_SESSIONS
      for (let i = 0; i < removeCount; i += 1) {
        const sid = sorted[i]?.[0]
        if (sid !== undefined) this.sessions.delete(sid)
      }
    }
  }

  private persist(now = Date.now()): void {
    try {
      this.pruneSessions(now)
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      const payload: PersistedFile = {
        version: 1,
        entries: Object.fromEntries(this.entries),
        sessions: Object.fromEntries(this.sessions),
      }
      const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
      try { chmodSync(tmp, 0o600) } catch { /* ignore */ }
      renameSync(tmp, this.file)
    } catch {
      // Best-effort persistence; estimation stays live in memory.
    }
  }

  /** Notify the estimator that a session compacted or reset its prompt prefix. */
  markCompaction(sessionId: string): void {
    this.compactionEpochs.set(sessionId, (this.compactionEpochs.get(sessionId) ?? 0) + 1)
    this.sessions.delete(sessionId)
  }

  /**
   * Observe one completed model call in a session and update hit/miss interval buckets.
   */
  observe(args: {
    readonly sessionId: string
    readonly harness: HarnessId
    readonly provider: string
    readonly model: string
    readonly usage: TokenUsage
    readonly at?: number
  }): 'hit' | 'miss' | 'ignored' {
    this.ensureLoaded()
    const now = args.at ?? Date.now()
    const key = cacheTtlKey(args.harness, args.provider, args.model)
    const promptTokens = totalPromptTokens(args.usage)
    const cacheRead = Math.max(0, args.usage.cacheReadTokens ?? 0)
    const cacheWrite = Math.max(0, args.usage.cacheWriteTokens ?? 0)
    const input = Math.max(0, args.usage.inputTokens)
    const compactionEpoch = this.compactionEpochs.get(args.sessionId) ?? 0

    let state = this.entries.get(key)
    if (!state) {
      state = {
        harness: args.harness,
        provider: args.provider || 'default',
        model: args.model || 'default',
        telemetrySupported: false,
        buckets: emptyBuckets(now),
        totalObserved: 0,
        pairedChecks: 0,
        totalHits: 0,
        totalMisses: 0,
        maxHitIntervalMs: 0,
        maxHitUpdatedAt: 0,
        predictionTotal: 0,
        predictionCorrect: 0,
        falseExpired: 0,
        falseWarm: 0,
        callsSinceUpperProbe: 0,
        lastUpperProbeAt: 0,
        updatedAt: now,
      }
      this.entries.set(key, state)
    }

    state.totalObserved += 1
    state.updatedAt = now
    if (cacheRead > 0 && !state.telemetrySupported) {
      state.telemetrySupported = true
    }

    const prev = this.sessions.get(args.sessionId)
    // Update session anchor for the next turn before returning
    this.sessions.set(args.sessionId, {
      at: now,
      key,
      promptTokens,
      cacheReadTokens: cacheRead,
      compactionEpoch,
    })

    if (!prev || prev.key !== key || prev.compactionEpoch !== compactionEpoch) {
      this.persist(now)
      return 'ignored'
    }

    const deltaMs = now - prev.at
    if (deltaMs <= 0 || prev.promptTokens < MIN_OBSERVABLE_PROMPT_TOKENS) {
      this.persist(now)
      return 'ignored'
    }

    state.pairedChecks += 1

    const hitRatio = cacheRead / Math.max(1, prev.promptTokens)
    let outcome: 'hit' | 'miss' | 'ignored' = 'ignored'

    if (cacheRead > 0 && hitRatio >= 0.45) {
      outcome = 'hit'
    } else if (
      hitRatio < 0.10
      && (input + cacheWrite) >= prev.promptTokens * 0.7
    ) {
      outcome = 'miss'
    }

    if (outcome === 'ignored') {
      this.persist(now)
      return 'ignored'
    }

    const prevEst = this.computeEstimate(state, now)

    // Evaluate prediction accuracy once a finite TTL estimate already exists.
    // Ignore rapid intra-turn tool-loop hits (< 1 min) so automated bursts do
    // not inflate accuracy, while always counting predicted-expired checks and
    // unexpected early misses.
    if (prevEst.estimatedTtlMs !== null) {
      const predictedExpired = deltaMs >= prevEst.estimatedTtlMs
      const actualExpired = outcome === 'miss'
      const minWarmGap = Math.min(MIN_WARM_PREDICTION_GAP_MS, prevEst.estimatedTtlMs * 0.5)
      if (predictedExpired || actualExpired || deltaMs >= minWarmGap) {
        state.predictionTotal += 1
        if (predictedExpired === actualExpired) {
          state.predictionCorrect += 1
        } else if (predictedExpired) {
          state.falseExpired += 1
        } else {
          state.falseWarm += 1
        }
      }
    }

    const idx = bucketIndexFor(deltaMs)
    const bucket = state.buckets[idx]!
    const decayed = decayBucket(bucket, now)

    let nextHits = decayed.hits + (outcome === 'hit' ? 1 : 0)
    let nextMisses = decayed.misses + (outcome === 'miss' ? 1 : 0)
    // Cap total inertia per bucket so upstream TTL shifts (shorter or longer) adapt swiftly
    const totalWeight = nextHits + nextMisses
    if (totalWeight > MAX_BUCKET_WEIGHT) {
      const scale = MAX_BUCKET_WEIGHT / totalWeight
      nextHits *= scale
      nextMisses *= scale
    }
    bucket.hits = nextHits
    bucket.misses = nextMisses
    bucket.updatedAt = now

    if (outcome === 'hit') {
      state.totalHits += 1
      if (
        state.maxHitUpdatedAt === 0
        || (now - state.maxHitUpdatedAt) > MAX_HIT_RETENTION_MS
        || deltaMs >= state.maxHitIntervalMs
      ) {
        state.maxHitIntervalMs = deltaMs
        state.maxHitUpdatedAt = now
      }
    } else {
      state.totalMisses += 1
    }

    if (prevEst.estimatedTtlMs !== null && deltaMs >= prevEst.estimatedTtlMs) {
      state.lastUpperProbeAt = now
      state.callsSinceUpperProbe = 0
    } else if (prevEst.estimatedTtlMs !== null) {
      state.callsSinceUpperProbe += 1
    }

    state.updatedAt = now
    this.persist(now)
    return outcome
  }

  private computeEstimate(state: KeyState, now: number): CacheTtlEstimate {
    const key = cacheTtlKey(state.harness, state.provider, state.model)
    const predictionStats = {
      predictionTotal: state.predictionTotal,
      predictionCorrect: state.predictionCorrect,
      falseExpired: state.falseExpired,
      falseWarm: state.falseWarm,
    }
    if (state.totalHits + state.totalMisses === 0) {
      return {
        key,
        estimatedTtlMs: null,
        observedMaxHitMs: null,
        confidence: 'prior',
        telemetrySupported: state.telemetrySupported,
        status: 'awaiting_next_turn',
        totalObserved: state.totalObserved,
        totalHits: state.totalHits,
        totalMisses: state.totalMisses,
        ...predictionStats,
        shouldProbeLonger: false,
      }
    }

    const decayed = state.buckets.map(b => decayBucket(b, now))
    let firstMissIdx = -1
    let totalDecayedHits = 0
    let totalDecayedMisses = 0
    let bucketObservedWarmMs = 0

    for (let i = 0; i < decayed.length; i += 1) {
      const { hits, misses } = decayed[i]!
      const weight = hits + misses
      totalDecayedHits += hits
      totalDecayedMisses += misses
      const posterior = (hits + 1.0) / (weight + 1.5)
      if (hits >= 0.5 && posterior >= 0.55) {
        bucketObservedWarmMs = Math.max(bucketObservedWarmMs, bucketLowerMs(i))
      }
      if (firstMissIdx === -1) {
        // Optimistic Beta(1.0, 0.5) prior: a single clean, uncontradicted miss
        // (0 hits, 1 miss -> posterior 0.40 < 0.45) records expiry immediately,
        // while contested buckets (e.g. 1 hit + 1 miss -> posterior 0.57) remain warm.
        if (misses >= 0.9 && posterior < 0.45) {
          firstMissIdx = i
        }
      }
    }

    const recordedWarmMs = state.maxHitIntervalMs > 0
      && state.maxHitUpdatedAt > 0
      && (now - state.maxHitUpdatedAt) <= MAX_HIT_RETENTION_MS
      ? state.maxHitIntervalMs
      : 0
    const maxObservedWarmMs = Math.max(bucketObservedWarmMs, recordedWarmMs)
    const observedMaxHitMs = maxObservedWarmMs > 0 ? maxObservedWarmMs : null

    const totalDecayedMass = totalDecayedHits + totalDecayedMisses
    const staleUpperProbe = state.lastUpperProbeAt === 0
      || (now - state.lastUpperProbeAt) >= REPROBE_INTERVAL_MS
      || state.callsSinceUpperProbe >= REPROBE_CALL_GAP

    // Only misses observed and zero hits -> treat effective prompt cache TTL as 0
    if (totalDecayedHits === 0 && totalDecayedMisses >= 0.5) {
      const confidence: CacheTtlEstimate['confidence'] = totalDecayedMisses >= 6
        ? 'high'
        : totalDecayedMisses >= 2.5
          ? 'medium'
          : 'low'
      return {
        key,
        estimatedTtlMs: 0,
        observedMaxHitMs: null,
        confidence,
        telemetrySupported: state.telemetrySupported,
        status: 'ready',
        totalObserved: state.totalObserved,
        totalHits: state.totalHits,
        totalMisses: state.totalMisses,
        ...predictionStats,
        shouldProbeLonger: staleUpperProbe,
      }
    }

    // No bucket has shown expiry yet → keep Infinity prior (never guess a low cap from only short-interval hits)
    if (firstMissIdx === -1) {
      return {
        key,
        estimatedTtlMs: null,
        observedMaxHitMs,
        confidence: totalDecayedMass >= 5 ? 'medium' : 'prior',
        telemetrySupported: state.telemetrySupported,
        status: 'ready',
        totalObserved: state.totalObserved,
        totalHits: state.totalHits,
        totalMisses: state.totalMisses,
        ...predictionStats,
        shouldProbeLonger: false,
      }
    }

    // Find the highest bucket below `firstMissIdx` that showed strong hit evidence
    let highestHitUpperMs: number | undefined
    for (let i = firstMissIdx - 1; i >= 0; i -= 1) {
      const { hits, misses } = decayed[i]!
      const posterior = (hits + 1.0) / (hits + misses + 1.5)
      if (hits >= 0.8 && posterior >= 0.55) {
        const upper = CACHE_TTL_BUCKET_UPPER_MS[i]!
        if (Number.isFinite(upper)) {
          highestHitUpperMs = upper
          break
        }
      }
    }

    const missLower = bucketLowerMs(firstMissIdx)
    const estimatedTtlMs = highestHitUpperMs !== undefined
      ? highestHitUpperMs
      : missLower > 0
        ? missLower
        : totalDecayedHits === 0
          ? 0
          : Math.round(CACHE_TTL_BUCKET_UPPER_MS[0]! * 0.5)

    const boundaryMass = (decayed[firstMissIdx]?.misses ?? 0)
      + (firstMissIdx > 0 ? (decayed[firstMissIdx - 1]?.hits ?? 0) : 0)
    const confidence: CacheTtlEstimate['confidence'] = boundaryMass >= 6
      ? 'high'
      : boundaryMass >= 2.5
        ? 'medium'
        : 'low'

    return {
      key,
      estimatedTtlMs,
      observedMaxHitMs,
      confidence,
      telemetrySupported: state.telemetrySupported,
      status: 'ready',
      totalObserved: state.totalObserved,
      totalHits: state.totalHits,
      totalMisses: state.totalMisses,
      ...predictionStats,
      shouldProbeLonger: staleUpperProbe,
    }
  }

  /** Estimate current prompt cache TTL for a `(harness, provider, model)`. */
  estimate(
    harness: HarnessId,
    provider = 'default',
    model = 'default',
    now = Date.now(),
  ): CacheTtlEstimate {
    this.ensureLoaded()
    const key = cacheTtlKey(harness, provider, model)
    const state = this.entries.get(key)
    if (!state) {
      return {
        key,
        estimatedTtlMs: null,
        observedMaxHitMs: null,
        confidence: 'prior',
        telemetrySupported: false,
        status: 'awaiting_next_turn',
        totalObserved: 0,
        totalHits: 0,
        totalMisses: 0,
        predictionTotal: 0,
        predictionCorrect: 0,
        falseExpired: 0,
        falseWarm: 0,
        shouldProbeLonger: false,
      }
    }
    return this.computeEstimate(state, now)
  }

  /** Look up the latest observed turn anchor and TTL estimate for a specific session. */
  getSessionEstimate(sessionId: string, now = Date.now()): SessionCacheEstimate | null {
    this.ensureLoaded()
    const anchor = this.sessions.get(sessionId)
    if (!anchor) return null
    if (now - anchor.at > SESSION_ANCHOR_MAX_AGE_MS) return null
    const state = this.entries.get(anchor.key)
    if (state) {
      return {
        sessionId,
        harness: state.harness,
        provider: state.provider,
        model: state.model,
        lastCallAt: anchor.at,
        promptTokens: anchor.promptTokens,
        lastCacheReadTokens: anchor.cacheReadTokens ?? 0,
        estimate: this.computeEstimate(state, now),
      }
    }
    const parts = anchor.key.split('::')
    const harness = (parts[0] || 'dsh') as HarnessId
    const provider = parts[1] || 'default'
    const model = parts.slice(2).join('::') || 'default'
    return {
      sessionId,
      harness,
      provider,
      model,
      lastCallAt: anchor.at,
      promptTokens: anchor.promptTokens,
      lastCacheReadTokens: anchor.cacheReadTokens ?? 0,
      estimate: this.estimate(harness, provider, model, now),
    }
  }

  /** Return all observed entries for UI and Orbit host snapshots. */
  snapshot(now = Date.now()): readonly CacheTtlEntry[] {
    this.ensureLoaded()
    const out: CacheTtlEntry[] = []
    for (const state of this.entries.values()) {
      const est = this.computeEstimate(state, now)
      out.push({
        key: est.key,
        harness: state.harness,
        provider: state.provider,
        model: state.model,
        estimatedTtlMs: est.estimatedTtlMs,
        observedMaxHitMs: est.observedMaxHitMs,
        confidence: est.confidence,
        telemetrySupported: est.telemetrySupported,
        status: est.status,
        totalObserved: est.totalObserved,
        totalHits: est.totalHits,
        totalMisses: est.totalMisses,
        predictionTotal: est.predictionTotal,
        predictionCorrect: est.predictionCorrect,
        falseExpired: est.falseExpired,
        falseWarm: est.falseWarm,
        shouldProbeLonger: est.shouldProbeLonger,
        updatedAt: state.updatedAt,
      })
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt)
    return out
  }

  /** Reset all learned TTL entries or one specific key. */
  reset(key?: string): void {
    this.ensureLoaded()
    if (key) {
      this.entries.delete(key)
    } else {
      this.entries.clear()
      this.sessions.clear()
    }
    this.persist()
  }
}
