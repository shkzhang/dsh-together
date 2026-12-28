/**
 * Draw the routed Harness's mark over DSH's running whale tail.
 *
 * The running indicator is one component in the shipped chat UI: a 14px box
 * holding an animated whale mask and a static SVG fallback. It carries no slot
 * and no product identity, so it keeps showing DSH's whale while Claude Code,
 * Codex, or ZCode works the turn. This layer finds each whale and draws the
 * running product's own brand glyph in its place — the glyph the selector and
 * the answer badge already use.
 *
 * A DSH turn is left exactly as shipped: the whale is DSH's own mark, so
 * replacing it would only lose the product's own animation. Decoration only: a
 * missing or renamed whale leaves the transcript untouched.
 * @module dsh-federated-harness/client/HarnessRunLayer
 */

import { useEffect, useRef, useState } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { FederatedHarnessProjection } from '../projection.ts'
import type { HarnessId } from '../contracts.ts'
import { DEFAULT_APPEARANCE } from '../appearance.ts'
import { BRIDGE_SETTINGS_ROUTE } from '../invocations.ts'
import type { RemoteBridgeSettings } from '../remote-bridge.ts'
import { clientLocaleHeaders } from './client-locale-header.ts'
import type { RunAnimation } from './RunMark.tsx'
import { HARNESS_SETTINGS_CHANGED } from './settingsState.ts'
import { useEffectiveSelection, type SessionSelectionStore } from './session-selection.ts'
import { reconcileWhales } from './runMarkDom.ts'

/** Props of the running-mark layer: the Session projection hook and the dictionary. */
export type HarnessRunLayerProps =
  PropsRuntime<'conversation.input.left'>
  & PropsLocale<'federatedHarness'>
  & { readonly selectionStore?: SessionSelectionStore }

/** Timers and observers cannot see a Session switch, so the layer also polls. */
const RECONCILE_MS = 1_000

/**
 * Draw the running Harness's mark in place of the shipped whale tail.
 * @param props - the Session projection hook and the dictionary.
 * @returns a hidden anchor identifying the owning conversation subtree.
 */
export function HarnessRunLayer({ sessionId, useProjection, selectionStore }: HarnessRunLayerProps) {
  const anchor = useRef<HTMLSpanElement>(null)
  const projection = useProjection('federatedHarness') as FederatedHarnessProjection | undefined
  const effectiveSelected = useEffectiveSelection(selectionStore, sessionId, projection?.selected)
  const harness: HarnessId = effectiveSelected?.harness ?? 'dsh'

  const external = harness !== 'dsh'
  const [animation, setAnimation] = useState<RunAnimation>(DEFAULT_APPEARANCE.runAnimation)

  useEffect(() => {
    if (!external) return
    const controller = new AbortController()
    const apply = (settings: Pick<RemoteBridgeSettings, 'appearance'>): void => {
      setAnimation(settings.appearance?.runAnimation ?? DEFAULT_APPEARANCE.runAnimation)
    }
    const changed = (event: Event): void => {
      if (!(event instanceof CustomEvent)) return
      controller.abort()
      apply(event.detail as RemoteBridgeSettings)
    }
    window.addEventListener(HARNESS_SETTINGS_CHANGED, changed)
    void fetch(BRIDGE_SETTINGS_ROUTE, { headers: clientLocaleHeaders(), signal: controller.signal }).then(async response => {
      if (!response.ok) return
      const { settings } = await response.json() as { settings: RemoteBridgeSettings }
      if (!controller.signal.aborted) apply(settings)
    }).catch((error: unknown) => { void error /* Keep the last displayed motion on read failure. */ })
    return () => {
      controller.abort()
      window.removeEventListener(HARNESS_SETTINGS_CHANGED, changed)
    }
  }, [external])

  useEffect(() => {
    if (!external) return
    const root = anchor.current?.closest('[data-conversation-content]')
    if (root === undefined || root === null) return
    // This layer's own insertions reach the observer; the guard keeps one
    // reconcile from queueing the next.
    let running = false
    const decorate = (sweep: 'cheap' | 'full'): void => {
      if (running) return
      running = true
      try {
        reconcileWhales(root, harness, sweep, animation)
      } finally {
        running = false
      }
    }
    decorate('full')
    // A running row mounts, unmounts, and re-renders on its own clock, and
    // streaming re-renders far more often than that, so a mutation may only
    // mean a label changed. Those get the indexed class selectors alone; the
    // geometry sweep waits for the slower tick, which is also what catches a
    // whale that appeared without a mutation this layer observes.
    const observer = new MutationObserver(() => { decorate('cheap') })
    observer.observe(root, { childList: true, subtree: true })
    const timer = setInterval(() => { decorate('full') }, RECONCILE_MS)
    return () => {
      observer.disconnect()
      clearInterval(timer)
      reconcileWhales(root, 'dsh')
    }
  }, [external, harness, animation])

  return <span ref={anchor} hidden aria-hidden />
}
