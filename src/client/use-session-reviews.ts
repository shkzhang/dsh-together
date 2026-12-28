/** One review feed per visible Session, shared by the transcript and member steps. */
import { useCallback, useRef, useSyncExternalStore } from 'react'
import { AUTO_APPROVE_REVIEWS_ROUTE } from '../invocations.ts'
import { clientLocaleHeaders } from './client-locale-header.ts'
import type { ReviewRecord } from './ReviewStrip.tsx'

const EMPTY: readonly ReviewRecord[] = []
const FAST_MS = 1_500
const IDLE_BACKOFF_MS = [5_000, 15_000, 30_000] as const

interface Subscriber {
  readonly notify: () => void
  readonly isLive: () => boolean
}

function sameReview(a: ReviewRecord, b: ReviewRecord): boolean {
  return a.callId === b.callId
    && a.status === b.status
    && a.source === b.source
    && a.rationale === b.rationale
    && a.risk === b.risk
    && a.model === b.model
}

export function sameReviews(left: readonly ReviewRecord[], right: readonly ReviewRecord[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (!sameReview(left[i]!, right[i]!)) return false
  }
  return true
}

class ReviewFeed {
  private readonly subscribers = new Set<Subscriber>()
  private readonly controller = new AbortController()
  private timer: ReturnType<typeof setTimeout> | undefined
  private etag?: string
  private idlePolls = 0
  private readonly onVisibility = (): void => {
    if (typeof document !== 'undefined' && document.hidden) {
      clearTimeout(this.timer)
      this.timer = undefined
      return
    }
    if (this.controller.signal.aborted || this.subscribers.size === 0) return
    clearTimeout(this.timer)
    this.timer = undefined
    this.idlePolls = 0
    void this.poll()
  }
  records = EMPTY

  constructor(private readonly sessionId: string) {}

  subscribe(subscriber: Subscriber): () => void {
    this.subscribers.add(subscriber)
    if (this.subscribers.size === 1) {
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', this.onVisibility)
      }
      if (typeof document === 'undefined' || !document.hidden) void this.poll()
    }
    return () => {
      this.subscribers.delete(subscriber)
      if (this.subscribers.size > 0) return
      this.controller.abort()
      clearTimeout(this.timer)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', this.onVisibility)
      }
      feeds.delete(this.sessionId)
    }
  }

  private async poll(): Promise<void> {
    const { signal } = this.controller
    let changed = false
    try {
      const url = `${AUTO_APPROVE_REVIEWS_ROUTE}?sessionId=${encodeURIComponent(this.sessionId)}`
      const headers: Record<string, string> = { accept: 'application/json', ...clientLocaleHeaders() }
      if (this.etag !== undefined) headers['if-none-match'] = this.etag
      const response = await fetch(url, { headers, signal })
      if (response.status === 304) {
        // Server confirmed nothing changed; skip JSON parsing and subscriber re-renders.
      } else if (response.ok) {
        const nextEtag = response.headers?.get?.('etag') ?? undefined
        if (nextEtag !== undefined && nextEtag !== '') this.etag = nextEtag
        const body = await response.json() as { reviews?: readonly ReviewRecord[] }
        if (!signal.aborted) {
          const next = body.reviews ?? EMPTY
          if (!sameReviews(this.records, next)) {
            this.records = next
            changed = true
            for (const subscriber of this.subscribers) subscriber.notify()
          }
        }
      }
    } catch {
      // Keep the previous verdicts through a disconnected or aborted poll.
    }
    if (signal.aborted) return
    if (typeof document !== 'undefined' && document.hidden) return
    const live = this.records.some(review => review.status === 'reviewing')
      || [...this.subscribers].some(subscriber => subscriber.isLive())
    if (live || changed) {
      this.idlePolls = 0
    } else {
      this.idlePolls += 1
    }
    const delay = live
      ? FAST_MS
      : IDLE_BACKOFF_MS[Math.min(Math.max(this.idlePolls - 1, 0), IDLE_BACKOFF_MS.length - 1)]!
    this.timer = setTimeout(() => { void this.poll() }, delay)
  }
}

const feeds = new Map<string, ReviewFeed>()

/** @param sessionId - Session whose reviews are displayed. @param isLive - Whether its displayed calls are running. @returns Shared review records. */
export function useSessionReviews(sessionId: string | undefined, isLive: () => boolean): readonly ReviewRecord[] {
  const live = useRef(isLive)
  live.current = isLive
  const subscribe = useCallback((notify: () => void) => {
    if (sessionId === undefined) return () => {}
    let feed = feeds.get(sessionId)
    if (feed === undefined) {
      feed = new ReviewFeed(sessionId)
      feeds.set(sessionId, feed)
    }
    return feed.subscribe({ notify, isLive: () => live.current() })
  }, [sessionId])
  const snapshot = () => sessionId === undefined ? EMPTY : feeds.get(sessionId)?.records ?? EMPTY
  return useSyncExternalStore(subscribe, snapshot, () => EMPTY)
}
