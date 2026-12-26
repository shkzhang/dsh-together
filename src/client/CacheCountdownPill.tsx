/**
 * Opt-in composer-dock prompt cache countdown pill (`conversation.composer.dock`).
 *
 * Disabled by default; when enabled in Cost Control settings, displays the
 * estimated remaining prompt cache window for the current conversation and
 * opens a compact anchored detail popover on click.
 *
 * @module dsh-federated-harness/client/CacheCountdownPill
 */
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { IconClockOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionCacheStatus } from '../cost-control.ts'
import { CACHE_SESSION_STATUS_ROUTE } from '../invocations.ts'
import {
  formatCacheHitRate,
  formatObservedFloor,
  hasVerifiedLowerBound,
} from './cache-ttl-format.ts'
import { CACHE_REMINDER_CHANGED } from './CostControlPanel.tsx'
import css from './CacheCountdownPill.module.css'

/** Props for the composer-dock cache countdown pill. */
export type CacheCountdownPillProps =
  PropsRuntime<'conversation.composer.dock'>
  & PropsLocale<'federatedHarness'>

const RING_RADIUS = 5.5
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS
const POLL_INTERVAL_MS = 30_000
const EXPIRING_CAP_MS = 3 * 60_000
const POPOVER_GAP_PX = 8
const POPOVER_MARGIN_PX = 12
const MEASURE_STYLE = { visibility: 'hidden' as const, top: 0, left: 0 }

interface PopoverCoords {
  readonly top: number
  readonly left: number
}

/**
 * Self-contained fixed-position popover placement above an anchor element
 * (falls back below if viewport top space is insufficient). Avoids depending
 * on internal DSH UI-primitive positioning hooks that vary across releases.
 */
function computePopoverCoords(
  anchorRect: DOMRect,
  panelWidth: number,
  panelHeight: number,
): PopoverCoords {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
  const vh = typeof window !== 'undefined' ? window.innerHeight : 768
  const preferredTop = anchorRect.top - panelHeight - POPOVER_GAP_PX
  const belowTop = anchorRect.bottom + POPOVER_GAP_PX
  const top = preferredTop >= POPOVER_MARGIN_PX
    ? preferredTop
    : Math.max(POPOVER_MARGIN_PX, Math.min(belowTop, vh - panelHeight - POPOVER_MARGIN_PX))
  const centeredLeft = anchorRect.left + (anchorRect.width - panelWidth) / 2
  const maxLeft = Math.max(POPOVER_MARGIN_PX, vw - panelWidth - POPOVER_MARGIN_PX)
  const left = Math.max(POPOVER_MARGIN_PX, Math.min(centeredLeft, maxLeft))
  return { top, left }
}

export type CacheCountdownTone =
  | 'remaining'
  | 'expiring'
  | 'expired'
  | 'warm-long'
  | 'warm-beyond'
  | 'warm'
  | 'none'

export interface ComputedCacheCountdown {
  readonly tone: CacheCountdownTone
  readonly elapsedMs: number
  readonly remainingMs: number | null
  readonly remainingRatio: number | null
  readonly expiresAt: number | null
  /** Verified conservative lower-bound TTL (ms) when no expiry has been observed yet. */
  readonly observedFloorMs: number | null
}

/** Pure computation of countdown tone, remaining ratio, and estimated expiry timestamp. */
export function computeCacheCountdown(
  session: NonNullable<SessionCacheStatus['session']>,
  now: number,
): ComputedCacheCountdown | null {
  const elapsedMs = Math.max(0, now - session.lastCallAt)
  const ttlMs = session.estimatedTtlMs

  if (ttlMs === 0) {
    return { tone: 'none', elapsedMs, remainingMs: 0, remainingRatio: 0, expiresAt: null, observedFloorMs: null }
  }

  if (ttlMs !== null && ttlMs > 0) {
    const expiresAt = session.lastCallAt + ttlMs
    const remainingMs = Math.max(0, ttlMs - elapsedMs)
    if (remainingMs <= 0) {
      return { tone: 'expired', elapsedMs, remainingMs: 0, remainingRatio: 0, expiresAt, observedFloorMs: null }
    }
    const expiringThreshold = Math.min(ttlMs * 0.25, EXPIRING_CAP_MS)
    const tone: CacheCountdownTone = remainingMs <= expiringThreshold ? 'expiring' : 'remaining'
    return {
      tone,
      elapsedMs,
      remainingMs,
      remainingRatio: Math.max(0, Math.min(1, remainingMs / ttlMs)),
      expiresAt,
      observedFloorMs: null,
    }
  }

  // Infinite / prior TTL: only display once cache has actually been observed or hit.
  if (session.lastCacheReadTokens > 0 || session.totalHits > 0) {
    if (hasVerifiedLowerBound(null, session.observedMaxHitMs)) {
      const floorMs = session.observedMaxHitMs
      return {
        tone: elapsedMs < floorMs ? 'warm-long' : 'warm-beyond',
        elapsedMs,
        remainingMs: null,
        remainingRatio: null,
        expiresAt: null,
        observedFloorMs: floorMs,
      }
    }
    return { tone: 'warm', elapsedMs, remainingMs: null, remainingRatio: null, expiresAt: null, observedFloorMs: null }
  }

  return null
}

function formatExpiryClock(ts: number): string {
  const date = new Date(ts)
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${hours}:${minutes}`
}

function formatDurationCompact(ms: number, t: CacheCountdownPillProps['t']): string {
  const totalSec = Math.max(0, Math.round(ms / 1000))
  if (totalSec < 60) {
    return t('cacheCountdown.time.sec', { sec: String(totalSec) })
  }
  const totalMin = Math.floor(totalSec / 60)
  const remSec = totalSec % 60
  if (totalMin < 5 && remSec > 0) {
    return t('cacheCountdown.time.minSec', { min: String(totalMin), sec: String(remSec) })
  }
  if (totalMin < 60) {
    return t('cacheCountdown.time.min', { min: String(Math.round(totalSec / 60)) })
  }
  const hour = Math.floor(totalMin / 60)
  const min = totalMin % 60
  return t('cacheCountdown.time.hourMin', { hour: String(hour), min: String(min) })
}

function formatTokensCompact(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`
  return String(tokens)
}

type TokenUsageLike = {
  readonly uncachedInputTokens?: number
  readonly cacheReadTokens?: number
  readonly outputTokens?: number
} | undefined

export const CacheCountdownPill = memo(function CacheCountdownPill({
  sessionId,
  useSession,
  useProjection,
  t,
}: CacheCountdownPillProps) {
  const sid = String(sessionId ?? '')
  const running = useSession(s => s?.running ?? false)
  const tokenUsage = useProjection('tokenUsage' as never) as TokenUsageLike
  const usageFingerprint = tokenUsage === undefined
    ? ''
    : `${String(tokenUsage.uncachedInputTokens ?? 0)}:${String(tokenUsage.cacheReadTokens ?? 0)}:${String(tokenUsage.outputTokens ?? 0)}`

  const [status, setStatus] = useState<SessionCacheStatus | null>(null)
  const [clockOffsetMs, setClockOffsetMs] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<PopoverCoords | null>(null)

  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)

  const fetchStatus = useCallback(async (signal?: AbortSignal) => {
    if (!sid) {
      setStatus(null)
      return
    }
    try {
      const response = await fetch(
        `${CACHE_SESSION_STATUS_ROUTE}?sessionId=${encodeURIComponent(sid)}`,
        signal ? { signal } : undefined,
      )
      if (!response.ok) return
      const payload = await response.json() as SessionCacheStatus
      if (signal?.aborted) return
      const clientNow = Date.now()
      setClockOffsetMs(payload.now - clientNow)
      setNow(clientNow)
      setStatus(payload)
    } catch {
      // Best-effort status read; next trigger retries.
    }
  }, [sid])

  // Initial load & refresh on session switch or token usage / turn completion change.
  const prevRunning = useRef(running)
  useEffect(() => {
    const controller = new AbortController()
    void fetchStatus(controller.signal)
    return () => { controller.abort() }
  }, [fetchStatus, usageFingerprint])

  useEffect(() => {
    const wasRunning = prevRunning.current
    prevRunning.current = running
    if (wasRunning && !running) {
      void fetchStatus()
    }
  }, [running, fetchStatus])

  // React immediately when user toggles the reminder or resets TTL stats in Settings.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onChanged = () => { void fetchStatus() }
    window.addEventListener(CACHE_REMINDER_CHANGED, onChanged)
    return () => { window.removeEventListener(CACHE_REMINDER_CHANGED, onChanged) }
  }, [fetchStatus])

  // Close popover when switching sessions or turning the feature off.
  useEffect(() => {
    setOpen(false)
  }, [sid])

  const enabled = status?.enabled === true
  const session = status?.session

  useEffect(() => {
    if (!enabled) setOpen(false)
  }, [enabled])

  // Safety background poll only while the feature is enabled.
  useEffect(() => {
    if (!enabled || !sid) return
    const timer = setInterval(() => { void fetchStatus() }, POLL_INTERVAL_MS)
    return () => { clearInterval(timer) }
  }, [enabled, sid, fetchStatus])

  const effectiveNow = now + clockOffsetMs
  const computed = enabled && session ? computeCacheCountdown(session, effectiveNow) : null

  // Local countdown tick: 1s when under 2 minutes, 10s for active countdowns, 30s for long/beyond states.
  const fastTick = computed !== null && computed.remainingMs !== null && computed.remainingMs <= 120_000
  useEffect(() => {
    if (!enabled || !session || !computed) return
    const needsTick = open
      || computed.tone === 'expiring'
      || computed.tone === 'remaining'
      || computed.tone === 'warm-long'
      || computed.tone === 'warm-beyond'
    if (!needsTick) return
    const intervalMs = fastTick
      ? 1_000
      : (computed.tone === 'warm-long' || computed.tone === 'warm-beyond') && !open
        ? 30_000
        : 10_000
    const timer = setInterval(() => { setNow(Date.now()) }, intervalMs)
    return () => { clearInterval(timer) }
  }, [enabled, session, computed?.tone, fastTick, open])

  const available = Boolean(enabled && session && computed)
  const popoverOpen = open && available

  useLayoutEffect(() => {
    if (!popoverOpen) {
      setPosition(null)
      return
    }
    const updatePosition = () => {
      const anchor = anchorRef.current
      const panel = panelRef.current
      if (!anchor || !panel) return
      const rect = anchor.getBoundingClientRect()
      const panelRect = panel.getBoundingClientRect()
      setPosition(computePopoverCoords(
        rect,
        panelRect.width || panel.offsetWidth || 296,
        panelRect.height || panel.offsetHeight || 180,
      ))
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [popoverOpen, status?.session?.lastCallAt])

  useEffect(() => {
    if (!popoverOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    const onPointerDown = (e: Event) => {
      const target = e.target
      if (
        target instanceof Node
        && anchorRef.current?.contains(target) !== true
        && panelRef.current?.contains(target) !== true
      ) {
        setOpen(false)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [popoverOpen])

  if (!enabled || !session || !computed) return null

  const timeText = computed.remainingMs !== null && computed.remainingMs > 0
    ? formatDurationCompact(computed.remainingMs, t)
    : ''

  const expiryClock = computed.expiresAt !== null
    ? formatExpiryClock(computed.expiresAt)
    : ''

  const floorDuration = computed.observedFloorMs !== null
    ? formatObservedFloor(computed.observedFloorMs, t)
    : ''

  const elapsedCompact = formatDurationCompact(computed.elapsedMs, t)

  const pillText = (computed.tone === 'remaining' || computed.tone === 'expiring') && expiryClock
    ? t('cacheCountdown.pill.expiresAt', { at: expiryClock, time: timeText })
    : computed.tone === 'expired'
      ? t('cacheCountdown.pill.expired')
      : computed.tone === 'none'
        ? t('cacheCountdown.pill.none')
        : computed.tone === 'warm-long' && floorDuration
          ? t('cacheCountdown.pill.warmLong', { duration: floorDuration })
          : computed.tone === 'warm-beyond'
            ? t('cacheCountdown.pill.warmBeyond', { elapsed: elapsedCompact })
            : t('cacheCountdown.pill.warmPending')

  const headerValue = (computed.tone === 'remaining' || computed.tone === 'expiring') && expiryClock
    ? t('cacheCountdown.dialog.headerExpiresAt', { at: expiryClock })
    : computed.tone === 'expired'
      ? t('cacheCountdown.pill.expired')
      : computed.tone === 'none'
        ? t('cacheCountdown.pill.none')
        : computed.tone === 'warm-long' && floorDuration
          ? t('cacheCountdown.dialog.headerLong', { duration: floorDuration })
          : computed.tone === 'warm-beyond'
            ? t('cacheCountdown.dialog.headerBeyond')
            : t('cacheCountdown.dialog.headerPending')

  const expiresAtDisplay = (computed.tone === 'remaining' || computed.tone === 'expiring') && expiryClock
    ? t('cacheCountdown.dialog.expiresAtValue', { at: expiryClock, time: timeText })
    : computed.tone === 'expired' && expiryClock
      ? t('cacheCountdown.dialog.expiredAtValue', { at: expiryClock })
      : computed.tone === 'none'
        ? t('cacheCountdown.dialog.expiresNone')
        : computed.tone === 'warm-long' && floorDuration
          ? t('cacheCountdown.dialog.expiresLong', { duration: floorDuration })
          : computed.tone === 'warm-beyond' && floorDuration
            ? t('cacheCountdown.dialog.expiresBeyond', { duration: floorDuration })
            : t('cacheCountdown.dialog.expiresPending')

  const showRing = computed.remainingRatio !== null && (computed.tone === 'remaining' || computed.tone === 'expiring')
  const dashOffset = showRing
    ? RING_CIRCUMFERENCE * (1 - (computed.remainingRatio ?? 0))
    : 0

  const ttlDisplay = session.estimatedTtlMs === null
    ? (floorDuration
      ? t('cost.cacheTtl.greaterThan', { duration: floorDuration })
      : t('cost.cacheTtl.infinite'))
    : session.estimatedTtlMs <= 0
      ? t('cost.cacheTtl.zero')
      : t('cost.cacheTtl.minutes', { min: String(Math.round(session.estimatedTtlMs / 60_000)) })

  const lastActiveDisplay = computed.elapsedMs < 15_000
    ? t('cacheCountdown.dialog.justNow')
    : t('cacheCountdown.dialog.ago', { time: elapsedCompact })

  const hitPercent = session.promptTokens > 0
    ? Math.min(100, Math.round((session.lastCacheReadTokens / session.promptTokens) * 100))
    : 0
  const lastHitDisplay = session.lastCacheReadTokens > 0
    ? t('cacheCountdown.dialog.hitRate', {
      tokens: formatTokensCompact(session.lastCacheReadTokens),
      percent: String(hitPercent),
    })
    : t('cacheCountdown.dialog.noHit')

  const historyHitRate = formatCacheHitRate(session.totalHits, session.totalMisses)
  const samplesDisplay = historyHitRate !== null
    ? t('cacheCountdown.dialog.samplesSummary', {
      rate: historyHitRate,
      hits: String(session.totalHits),
      misses: String(session.totalMisses),
      conf: t(`cost.cacheTtl.conf.${session.confidence}`),
    })
    : `${session.totalHits} / ${session.totalMisses} · ${t(`cost.cacheTtl.conf.${session.confidence}`)}`

  const predTotal = session.predictionTotal ?? 0
  const predCorrect = session.predictionCorrect ?? 0
  const accPercent = session.estimatedTtlMs !== null && predTotal > 0
    ? Math.round((predCorrect / predTotal) * 100)
    : null
  const accTooltip = accPercent !== null
    ? t('cost.cacheTtl.accuracyTooltip', {
      total: String(predTotal),
      correct: String(predCorrect),
      falseExpired: String(session.falseExpired ?? 0),
      falseWarm: String(session.falseWarm ?? 0),
    })
    : undefined

  const hintText = computed.tone === 'expiring'
    ? t('cacheCountdown.dialog.expiringHint')
    : computed.tone === 'expired'
      ? t('cacheCountdown.dialog.expiredHint')
      : computed.tone === 'none'
        ? t('cacheCountdown.dialog.noneHint')
        : computed.tone === 'warm-long' && floorDuration
          ? t('cacheCountdown.dialog.longHint', { duration: floorDuration })
          : computed.tone === 'warm-beyond' && floorDuration
            ? t('cacheCountdown.dialog.beyondHint', { duration: floorDuration })
            : computed.tone === 'warm'
              ? t('cacheCountdown.dialog.warmHint')
              : null

  return (
    <span ref={anchorRef} className={css.anchor} data-cache-countdown>
      <button
        type="button"
        className={css.pill}
        data-tone={computed.tone}
        aria-label={t('cacheCountdown.pill.aria', { state: pillText })}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => { setOpen(v => !v) }}
      >
        {showRing ? (
          <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
            <circle className={css.ringTrack} cx="7" cy="7" r={RING_RADIUS} />
            <circle
              className={css.ringFill}
              cx="7"
              cy="7"
              r={RING_RADIUS}
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={dashOffset}
            />
          </svg>
        ) : (
          <IconClockOutlineRegular />
        )}
        <span className={css.label}>{pillText}</span>
      </button>
      {open && createPortal(
        <div
          ref={panelRef}
          className={css.panel}
          role="dialog"
          aria-label={t('cacheCountdown.dialog.title')}
          style={position ? { top: position.top, left: position.left } : MEASURE_STYLE}
        >
          <div className={css.title}>
            <span className={css.titleLabel}>
              <IconClockOutlineRegular />
              {t('cacheCountdown.dialog.title')}
            </span>
            <span className={css.titleValue} data-tone={computed.tone}>
              {headerValue}
            </span>
          </div>
          {session.estimatedTtlMs !== null && session.estimatedTtlMs > 0 && (
            <div className={css.bar} aria-hidden="true">
              <div
                className={css.barFill}
                data-tone={computed.tone}
                style={{ width: `${Math.round((computed.remainingRatio ?? 0) * 100)}%` }}
              />
            </div>
          )}
          <div className={css.rule} aria-hidden="true" />
          <dl className={css.details}>
            <dt>{t('cacheCountdown.dialog.model')}</dt>
            <dd title={`${session.harness} / ${session.provider} / ${session.model}`}>
              {t(`harness.${session.harness}`)} · {session.model}
            </dd>
            <dt>{t('cacheCountdown.dialog.expiresAt')}</dt>
            <dd>{expiresAtDisplay}</dd>
            <dt>{t('cacheCountdown.dialog.estimatedTtl')}</dt>
            <dd>{ttlDisplay}</dd>
            {accPercent !== null && (
              <>
                <dt>{t('cost.cacheTtl.accuracy')}</dt>
                <dd title={accTooltip}>
                  {accPercent}% ({predCorrect}/{predTotal})
                </dd>
              </>
            )}
            <dt>{t('cacheCountdown.dialog.lastActive')}</dt>
            <dd>{lastActiveDisplay}</dd>
            <dt>{t('cacheCountdown.dialog.lastHit')}</dt>
            <dd>{lastHitDisplay}</dd>
            <dt>{t('cacheCountdown.dialog.samples')}</dt>
            <dd>{samplesDisplay}</dd>
          </dl>
          {hintText && (
            <p className={css.hint} data-tone={computed.tone}>
              {hintText}
            </p>
          )}
        </div>,
        document.body,
      )}
    </span>
  )
})
