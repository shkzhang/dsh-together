/** One review feed per visible Session, shared by the transcript and member steps. */
import { useCallback, useRef, useSyncExternalStore } from 'react'
import { AUTO_APPROVE_REVIEWS_ROUTE } from '../invocations.ts'
import type { ReviewRecord } from './ReviewStrip.tsx'

const EMPTY: readonly ReviewRecord[] = []
const FAST_MS = 1_500
const IDLE_MS = 5_000

interface Subscriber {
  readonly notify: () => void
  readonly isLive: () => boolean
}

class ReviewFeed {
  private readonly subscribers = new Set<Subscriber>()
  private readonly controller = new AbortController()
  private timer?: ReturnType<typeof setTimeout>
  records = EMPTY

  constructor(private readonly sessionId: string) {}

  subscribe(subscriber: Subscriber): () => void {
    this.subscribers.add(subscriber)
    if (this.subscribers.size === 1) void this.poll()
    return () => {
      this.subscribers.delete(subscriber)
      if (this.subscribers.size > 0) return
      this.controller.abort()
      clearTimeout(this.timer)
      feeds.delete(this.sessionId)
    }
  }

  private async poll(): Promise<void> {
    const { signal } = this.controller
    try {
      const url = `${AUTO_APPROVE_REVIEWS_ROUTE}?sessionId=${encodeURIComponent(this.sessionId)}`
      const response = await fetch(url, { headers: { accept: 'application/json' }, signal })
      if (response.ok) {
        const body = await response.json() as { reviews?: readonly ReviewRecord[] }
        if (!signal.aborted) {
          this.records = body.reviews ?? EMPTY
          for (const subscriber of this.subscribers) subscriber.notify()
        }
      }
    } catch (error) {
      // Keep the previous verdicts through a disconnected or aborted poll.
    }
    if (signal.aborted) return
    const live = this.records.some(review => review.status === 'reviewing')
      || [...this.subscribers].some(subscriber => subscriber.isLive())
    this.timer = setTimeout(() => { void this.poll() }, live ? FAST_MS : IDLE_MS)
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
