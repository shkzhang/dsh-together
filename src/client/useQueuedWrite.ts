/**
 * Serialized settings writes for panels that save as the person edits: typed
 * text waits for a pause, switches and picks go out at once, and one request
 * runs at a time so a later edit never lands before an earlier one.
 * @module dsh-federated-harness/client/useQueuedWrite
 */

import { useCallback, useEffect, useRef, useState } from 'react'

/** Idle delay before typed text is written, in milliseconds. */
export const TEXT_SAVE_DELAY_MS = 400

/** The queue a panel feeds and reads. */
export interface QueuedWrite<Value> {
  /** Whether a request is in flight or waiting. */
  readonly busy: boolean
  /** Whether a write failed and its value, folded with later failures, waits for a retry. */
  readonly failed: boolean
  /**
   * @param value - newest value; it replaces any value not yet sent.
   * @param delayMs - idle delay before sending; 0 sends immediately.
   */
  push(value: Value, delayMs?: number): void
  /** Send the pending value now. */
  flush(): void
  /** Send the value whose write failed. */
  retry(): void
}

/**
 * Hold the newest pending value and write it without overlapping requests.
 * @param send - request writer; keep its identity stable between renders.
 * @param onWritten - receives the document the server confirmed.
 * @param merge - folds a newer value onto one that has not been sent yet.
 * @returns queue state plus the three ways to feed it.
 */
export function useQueuedWrite<Value>(
  send: (value: Value) => Promise<Value>,
  onWritten: (value: Value) => void,
  merge: (pending: Value, next: Value) => Value = (_pending, next) => next,
): QueuedWrite<Value> {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const pending = useRef<Value | undefined>(undefined)
  const lost = useRef<Value | undefined>(undefined)
  const timer = useRef<number | undefined>(undefined)
  const running = useRef(false)
  const alive = useRef(true)
  const written = useRef(onWritten)
  const fold = useRef(merge)
  useEffect(() => {
    written.current = onWritten
    fold.current = merge
  })
  useEffect(() => () => {
    alive.current = false
    if (timer.current !== undefined) window.clearTimeout(timer.current)
  }, [])

  const run = useCallback(async (): Promise<void> => {
    if (running.current) return
    running.current = true
    setBusy(true)
    try {
      while (pending.current !== undefined) {
        const value = pending.current
        pending.current = undefined
        try {
          const confirmed = await send(value)
          if (!alive.current) return
          written.current(confirmed)
          // An earlier failed value stays reported until it is retried.
          if (lost.current === undefined) setFailed(false)
        } catch {
          // Closing the page aborts its request; only a live page reports it.
          if (!alive.current) return
          lost.current = lost.current === undefined ? value : fold.current(lost.current, value)
          setFailed(true)
        }
      }
    } finally {
      running.current = false
      if (alive.current) setBusy(false)
    }
  }, [send])

  const flush = useCallback((): void => {
    if (timer.current !== undefined) {
      window.clearTimeout(timer.current)
      timer.current = undefined
    }
    if (pending.current !== undefined) void run()
  }, [run])

  const push = useCallback((value: Value, delayMs = 0): void => {
    pending.current = pending.current === undefined ? value : fold.current(pending.current, value)
    if (timer.current !== undefined) {
      window.clearTimeout(timer.current)
      timer.current = undefined
    }
    if (delayMs > 0) {
      timer.current = window.setTimeout(() => {
        timer.current = undefined
        void run()
      }, delayMs)
      return
    }
    void run()
  }, [run])

  const retry = useCallback((): void => {
    if (lost.current === undefined) return
    // Values queued after the failure are newer and win over it.
    pending.current = pending.current === undefined ? lost.current : fold.current(lost.current, pending.current)
    lost.current = undefined
    setFailed(false)
    void run()
  }, [run])

  return { busy, failed, push, flush, retry }
}
