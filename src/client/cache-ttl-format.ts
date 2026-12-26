/**
 * Shared formatting helpers for Prompt Cache lifetime lower bounds (`> XXX`)
 * and historical cache hit rates across Settings and the composer dock pill.
 * @module dsh-federated-harness/client/cache-ttl-format
 */
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'

type Translate = PropsLocale<'federatedHarness'>['t']

/** Minimum verified hit interval (10 min) before surfacing a `> XXX` lower bound. */
export const OBSERVED_LONG_THRESHOLD_MS = 10 * 60_000

/**
 * Format a conservative lower-bound duration (always floored so `> XXX` never
 * exaggerates observed cache persistence).
 */
export function formatObservedFloor(ms: number, t: Translate): string {
  const totalMin = Math.max(1, Math.floor(ms / 60_000))
  if (totalMin < 60) {
    return t('cost.cacheTtl.unitMin', { value: String(totalMin) })
  }
  if (totalMin < 10 * 60) {
    const halfHours = Math.floor(totalMin / 30)
    const hours = halfHours / 2
    const value = Number.isInteger(hours) ? String(hours) : hours.toFixed(1)
    return t('cost.cacheTtl.unitHour', { value })
  }
  if (totalMin < 48 * 60) {
    return t('cost.cacheTtl.unitHour', { value: String(Math.floor(totalMin / 60)) })
  }
  return t('cost.cacheTtl.unitDay', { value: String(Math.floor(totalMin / (24 * 60))) })
}

/** Whether an infinite-TTL entry has a meaningful verified lower bound (`>= 10 min`). */
export function hasVerifiedLowerBound(
  estimatedTtlMs: number | null,
  observedMaxHitMs: number | null | undefined,
): observedMaxHitMs is number {
  return estimatedTtlMs === null
    && typeof observedMaxHitMs === 'number'
    && Number.isFinite(observedMaxHitMs)
    && observedMaxHitMs >= OBSERVED_LONG_THRESHOLD_MS
}

/** Format historical paired-turn cache hit rate (`hits / (hits + misses)`). */
export function formatCacheHitRate(hits: number, misses: number): string | null {
  const safeHits = Math.max(0, hits)
  const safeMisses = Math.max(0, misses)
  const total = safeHits + safeMisses
  if (total <= 0) return null
  if (safeHits === 0) return '0%'
  if (safeMisses === 0) return '100%'
  const pct = (safeHits / total) * 100
  if (pct >= 99.95) return '99.9%'
  if (pct >= 90 || pct < 10) return `${pct.toFixed(1)}%`
  return `${Math.round(pct)}%`
}

export type CacheHitRateTone = 'high' | 'medium' | 'low' | 'zero'

/** Semantic tone for historical cache hit rate. */
export function cacheHitRateTone(hits: number, misses: number): CacheHitRateTone | undefined {
  const safeHits = Math.max(0, hits)
  const safeMisses = Math.max(0, misses)
  const total = safeHits + safeMisses
  if (total <= 0) return undefined
  if (safeHits === 0) return 'zero'
  const ratio = safeHits / total
  if (ratio >= 0.8) return 'high'
  if (ratio >= 0.4) return 'medium'
  return 'low'
}
