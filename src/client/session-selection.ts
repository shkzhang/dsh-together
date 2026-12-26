/**
 * Per-session client override store for silent Harness selections made via
 * Remote RPC (without logging `/harness` command rows into the transcript).
 * Reconciles with durable `federatedHarness` projection updates so manual
 * `/harness` commands and `/plan` mode toggles continue to take effect.
 * @module dsh-federated-harness/client/session-selection
 */

import { useCallback, useSyncExternalStore } from 'react'
import type { HarnessSelection } from '../contracts.ts'

interface OverrideEntry {
  readonly selection: HarnessSelection
  readonly baseProjection: HarnessSelection | undefined
  readonly revision: number
}

function sameRoute(left: HarnessSelection | undefined, right: HarnessSelection | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.harness === right.harness
    && left.model === right.model
    && left.effort === right.effort
}

function sameSelection(left: HarnessSelection | undefined, right: HarnessSelection | undefined): boolean {
  return sameRoute(left, right) && left?.mode === right?.mode
}

/** Reactive per-session selection overlay shared across selector, layers, and slash menus. */
export interface SessionSelectionStore {
  /** Record a confirmed silent selection against the projection snapshot seen at commit time. */
  set(sessionId: string, selection: HarnessSelection, baseProjection?: HarnessSelection): number
  /** Current revision for one session (monotonically increases per `set`). */
  revision(sessionId: string): number
  /** Resolve the effective selection by overlaying a still-current silent pick over the projection. */
  resolve(sessionId: string, projectionSelected: HarnessSelection | undefined): HarnessSelection | undefined
  /** Read the raw stored override, if any. */
  peek(sessionId: string): HarnessSelection | undefined
  /** Subscribe to updates for one session. */
  subscribe(sessionId: string, listener: () => void): () => void
  /** Clear all overrides (e.g. on connection reset). */
  clear(): void
}

/** Create one client-lifetime selection store. */
export function createSessionSelectionStore(): SessionSelectionStore {
  const entries = new Map<string, OverrideEntry>()
  const listeners = new Map<string, Set<() => void>>()
  let nextRevision = 1

  const notify = (sessionId: string): void => {
    const set = listeners.get(sessionId)
    if (set === undefined) return
    for (const listener of [...set]) listener()
  }

  return {
    set(sessionId, selection, baseProjection) {
      const revision = nextRevision++
      const existing = entries.get(sessionId)
      if (existing !== undefined
        && sameSelection(existing.selection, selection)
        && sameSelection(existing.baseProjection, baseProjection)) {
        return existing.revision
      }
      entries.set(sessionId, { selection, baseProjection, revision })
      notify(sessionId)
      return revision
    },

    revision(sessionId) {
      return entries.get(sessionId)?.revision ?? 0
    },

    resolve(sessionId, projectionSelected) {
      const entry = entries.get(sessionId)
      if (entry === undefined) return projectionSelected
      if (projectionSelected !== undefined && entry.baseProjection !== undefined
        && !sameRoute(projectionSelected, entry.baseProjection)) {
        return projectionSelected
      }
      if (projectionSelected !== undefined && projectionSelected.mode !== entry.selection.mode
        && (entry.baseProjection === undefined || projectionSelected.mode !== entry.baseProjection.mode)) {
        return { ...entry.selection, mode: projectionSelected.mode }
      }
      return entry.selection
    },

    peek(sessionId) {
      return entries.get(sessionId)?.selection
    },

    subscribe(sessionId, listener) {
      let set = listeners.get(sessionId)
      if (set === undefined) {
        set = new Set()
        listeners.set(sessionId, set)
      }
      set.add(listener)
      return () => {
        set.delete(listener)
        if (set.size === 0) listeners.delete(sessionId)
      }
    },

    clear() {
      const affected = [...entries.keys()]
      entries.clear()
      for (const id of affected) notify(id)
    },
  }
}

/** Subscribe a React component to the effective Harness selection for one session. */
export function useEffectiveSelection(
  store: SessionSelectionStore | undefined,
  sessionId: string | undefined,
  projectionSelected: HarnessSelection | undefined,
): HarnessSelection | undefined {
  const subscribe = useCallback((onStoreChange: () => void) => {
    if (store === undefined || sessionId === undefined) return () => {}
    return store.subscribe(sessionId, onStoreChange)
  }, [store, sessionId])
  const getSnapshot = useCallback(
    () => store === undefined || sessionId === undefined ? 0 : store.revision(sessionId),
    [store, sessionId],
  )
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  if (store === undefined || sessionId === undefined) return projectionSelected
  return store.resolve(sessionId, projectionSelected)
}
