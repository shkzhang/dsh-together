/**
 * Client-side decisions shared by the Harness seat and the auto-approval panel,
 * kept apart from their React components so the semantics a person depends on —
 * a preview commits nothing, an edit is unsaved until it is saved — stay
 * checkable without a DOM.
 * @module dsh-federated-harness/client/decisions
 */

import type { HarnessId, HarnessMode } from '../contracts.ts'

/** One route: the Harness that runs a turn and the mode it runs under. */
export interface HarnessRoute {
  readonly harness: HarnessId
  readonly mode: HarnessMode
}

/** Route an open seat is previewing; absent fields keep the committed value. */
export interface HarnessPreview {
  readonly harness?: HarnessId
  readonly mode?: HarnessMode
}

/**
 * Route the seat shows. An open menu shows the pending preview, a closed one
 * shows what the Session actually holds — which is why opening the menu and
 * picking a Harness cannot change the Session by itself.
 * @param committed - Route the Session holds.
 * @param open - Whether the selector menu is open.
 * @param preview - Route the open menu is showing.
 * @returns The route to render and act on.
 */
export function seatRoute(committed: HarnessRoute, open: boolean, preview: HarnessPreview): HarnessRoute {
  if (!open) return committed
  return {
    harness: preview.harness ?? committed.harness,
    mode: preview.mode ?? committed.mode,
  }
}

/**
 * Whether the seat is showing a route the Session has not committed.
 * @param committed - Route the Session holds.
 * @param shown - Route the seat shows.
 * @returns True while the shown route differs from the committed one.
 */
export function seatPreviewing(committed: HarnessRoute, shown: HarnessRoute): boolean {
  return shown.harness !== committed.harness || shown.mode !== committed.mode
}

/**
 * Whether a settings draft carries edits the last save did not write.
 * @param draft - Values the panel currently holds.
 * @param saved - Values the last successful save wrote, absent before any save.
 * @returns True when the panel has unsaved edits to offer.
 */
export function draftIsDirty(draft: unknown, saved: unknown): boolean {
  return saved === undefined || JSON.stringify(draft) !== JSON.stringify(saved)
}
