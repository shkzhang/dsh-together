/**
 * One shared sidecar tool-summary feed per visible Session.
 *
 * Uses HTTP ETag / `If-None-Match` (`304 Not Modified`), structural equality
 * deduping, `document.hidden` pause/resume, adaptive idle backoff, and complete
 * shutdown when disabled with no stored summaries — avoiding unnecessary polls
 * and React re-renders.
 * @module dsh-federated-harness/client/use-session-tool-summaries
 */
import { useCallback, useRef, useSyncExternalStore } from 'react'
import { TOOL_SUMMARY_ITEMS_ROUTE } from '../invocations.ts'
import type { ToolSummaryRecord } from '../tool-summary-store.ts'
import { clientLocaleHeaders } from './client-locale-header.ts'

export type { ToolSummaryRecord } from '../tool-summary-store.ts'

export interface SessionToolSummaryState {
  readonly enabled: boolean
  readonly summarizeThinking: boolean
  readonly items: readonly ToolSummaryRecord[]
}

const EMPTY_ITEMS: readonly ToolSummaryRecord[] = []
const EMPTY_STATE: SessionToolSummaryState = { enabled: false, summarizeThinking: false, items: EMPTY_ITEMS }

const FAST_MS = 1_500
const IDLE_BACKOFF_MS = [1_500, 5_000, 15_000, 30_000] as const

/** Broadcast event fired whenever the user changes tool summary settings or clears cache. */
export const TOOL_SUMMARY_SETTINGS_CHANGED_EVENT = 'dsh-together:tool-summary-settings-changed'

/** Notify all mounted session feeds to re-sync immediately (e.g. after toggling settings or clearing cache). */
export function notifyToolSummarySettingsChanged(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(TOOL_SUMMARY_SETTINGS_CHANGED_EVENT))
}

function sameItem(a: ToolSummaryRecord, b: ToolSummaryRecord): boolean {
  return a.callId === b.callId
    && a.summary === b.summary
    && a.locale === b.locale
    && a.toolName === b.toolName
    && a.createdAt === b.createdAt
}

export function sameToolSummaries(
  left: readonly ToolSummaryRecord[],
  right: readonly ToolSummaryRecord[],
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (!sameItem(left[i]!, right[i]!)) return false
  }
  return true
}

interface Subscriber {
  readonly notify: () => void
  readonly isLive: () => boolean
}

class ToolSummaryFeed {
  private readonly subscribers = new Set<Subscriber>()
  private readonly controller = new AbortController()
  private timer: ReturnType<typeof setTimeout> | undefined
  private etag: string | undefined
  private idlePolls = 0
  private inFlight = false
  private lastPollStartedAt = 0
  state: SessionToolSummaryState = EMPTY_STATE

  private readonly onVisibility = (): void => {
    if (typeof document !== 'undefined' && document.hidden) {
      clearTimeout(this.timer)
      this.timer = undefined
      return
    }
    if (this.controller.signal.aborted || this.subscribers.size === 0) return
    if (!this.state.enabled && this.state.items.length === 0 && this.etag !== undefined) return
    this.wake()
  }

  private readonly onSettingsChanged = (): void => {
    if (this.controller.signal.aborted || this.subscribers.size === 0) return
    this.etag = undefined
    this.wake()
  }

  constructor(private readonly sessionId: string) {}

  subscribe(subscriber: Subscriber): () => void {
    this.subscribers.add(subscriber)
    if (this.subscribers.size === 1) {
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', this.onVisibility)
      }
      if (typeof window !== 'undefined') {
        window.addEventListener(TOOL_SUMMARY_SETTINGS_CHANGED_EVENT, this.onSettingsChanged)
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
      if (typeof window !== 'undefined') {
        window.removeEventListener(TOOL_SUMMARY_SETTINGS_CHANGED_EVENT, this.onSettingsChanged)
      }
      feeds.delete(this.sessionId)
    }
  }

  private wake(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.idlePolls = 0
    if (!this.inFlight) void this.poll()
  }

  /**
   * Prompt an idling feed to poll soon (e.g. right after a tool or thinking row
   * settles in the DOM) without exceeding the `FAST_MS` cadence.
   */
  nudge(): void {
    if (this.controller.signal.aborted || this.subscribers.size === 0) return
    if (typeof document !== 'undefined' && document.hidden) return
    if (!this.state.enabled || this.idlePolls <= 1) return
    const elapsed = Date.now() - this.lastPollStartedAt
    const waitMs = Math.max(0, FAST_MS - elapsed)
    clearTimeout(this.timer)
    this.idlePolls = 0
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (!this.inFlight) void this.poll()
    }, waitMs)
  }

  private async poll(): Promise<void> {
    if (this.inFlight) return
    const { signal } = this.controller
    this.inFlight = true
    this.lastPollStartedAt = Date.now()
    let changed = false
    let serverResponded = false
    try {
      const url = `${TOOL_SUMMARY_ITEMS_ROUTE}?sessionId=${encodeURIComponent(this.sessionId)}`
      const headers: Record<string, string> = { accept: 'application/json', ...clientLocaleHeaders() }
      if (this.etag !== undefined) headers['if-none-match'] = this.etag
      const response = await fetch(url, { headers, signal })
      if (response.status === 304) {
        serverResponded = true
      } else if (response.ok) {
        serverResponded = true
        const nextEtag = response.headers?.get?.('etag') ?? undefined
        if (nextEtag !== undefined && nextEtag !== '') this.etag = nextEtag
        const body = await response.json() as {
          enabled?: boolean
          summarizeThinking?: boolean
          items?: readonly ToolSummaryRecord[]
        }
        if (!signal.aborted) {
          const nextEnabled = body.enabled === true
          const nextSummarizeThinking = body.summarizeThinking === true
          const nextItems = Array.isArray(body.items) ? body.items : EMPTY_ITEMS
          if (nextEnabled !== this.state.enabled
            || nextSummarizeThinking !== this.state.summarizeThinking
            || !sameToolSummaries(this.state.items, nextItems)) {
            this.state = {
              enabled: nextEnabled,
              summarizeThinking: nextSummarizeThinking,
              items: nextItems,
            }
            changed = true
            for (const subscriber of this.subscribers) subscriber.notify()
          }
        }
      }
    } catch {
      // Preserve last known summaries across transient disconnects or aborts.
    } finally {
      this.inFlight = false
    }

    if (signal.aborted) return
    if (typeof document !== 'undefined' && document.hidden) return

    // Stop polling completely when the feature is disabled and this session has
    // no stored summaries; toggling settings wakes the feed via window event.
    if (serverResponded && !this.state.enabled && this.state.items.length === 0) return

    // When disabled with historical summaries already loaded, no new summaries
    // will be generated until the user re-enables the feature.
    if (serverResponded && !this.state.enabled) return

    const live = [...this.subscribers].some(subscriber => subscriber.isLive())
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

const feeds = new Map<string, ToolSummaryFeed>()

/** Nudge one active session feed out of slow idle backoff after new DOM activity settles. */
export function wakeSessionToolSummaries(sessionId: string | undefined): void {
  if (sessionId === undefined || sessionId === '') return
  feeds.get(sessionId)?.nudge()
}

/** Subscribe to sidecar AI tool summaries for one Session. */
export function useSessionToolSummaries(
  sessionId: string | undefined,
  isLive: () => boolean,
): SessionToolSummaryState {
  const live = useRef(isLive)
  live.current = isLive
  const subscribe = useCallback((notify: () => void) => {
    if (sessionId === undefined || sessionId === '') return () => {}
    let feed = feeds.get(sessionId)
    if (feed === undefined) {
      feed = new ToolSummaryFeed(sessionId)
      feeds.set(sessionId, feed)
    }
    return feed.subscribe({ notify, isLive: () => live.current() })
  }, [sessionId])
  const snapshot = () => (sessionId === undefined || sessionId === ''
    ? EMPTY_STATE
    : feeds.get(sessionId)?.state ?? EMPTY_STATE)
  return useSyncExternalStore(subscribe, snapshot, () => EMPTY_STATE)
}
