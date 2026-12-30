/**
 * Find the shipped running whale and put the routed Harness's mark in its
 * place. Kept DOM-only and free of React so the replacement rules are testable
 * without the slot runtime.
 *
 * The shipped UI draws its running indicator as a 14px box holding an animated
 * whale mask plus the static SVG fallback. A row may also draw that same whale
 * path on its own, so the whale is identified by both its box class and its
 * geometry — whichever container hosts it.
 * @module dsh-federated-harness/client/runMarkDom
 */

import { DEFAULT_APPEARANCE } from '../appearance.ts'
import type { HarnessId } from '../contracts.ts'
import { RUN_ANIMATION_ATTRIBUTE, RUN_HARNESS_ATTRIBUTE, RUN_MARK_ATTRIBUTE, harnessRunMark, type RunAnimation } from './RunMark.tsx'
import { runMarkSvg } from './runMarks.ts'

/** Marker attribute on the shipped whale parts this module hid. */
export const HIDDEN_ATTRIBUTE = 'data-federated-run-hidden'

/**
 * The running indicator's 14px box: the animated whale mask and its static
 * fallback live inside it, and no other element in the chat UI uses this class.
 */
const ICON_SELECTOR = '[class*="runningIcon"]'

/**
 * The indicator's whale variants by class name, for a row that hosts one
 * outside the indicator box.
 */
const WHALE_SELECTORS = ['[class*="runningWhale"]', ICON_SELECTOR] as const
const INDICATOR_SELECTOR = WHALE_SELECTORS.join(', ')

/**
 * The whale tail's own path data, as the shipped static fallback draws it. A
 * row that draws the whale without the indicator's box still draws this path,
 * so the geometry identifies it independently of its container.
 */
const WHALE_PATH_PREFIX = 'M8.844 13.742'

/**
 * Original geometry of a whale SVG this module redrew in place, so routing back
 * to DSH restores it exactly.
 */
const redrawn = new WeakMap<Element, string>()

/** One whale to replace, with the box its mark belongs in. */
export interface Whale {
  /** The replacement target: the indicator box, or a bare whale SVG. */
  readonly element: Element
  /** Whether the element is the indicator box that hosts both whale variants. */
  readonly box: boolean
}

/**
 * SVGs already inspected and found not to be the whale. A path cannot change
 * after mount, so a negative answer holds for the element's lifetime — which
 * keeps a transcript full of tool icons from being re-scanned on every render.
 */
const notWhale = new WeakSet<Element>()

/**
 * What a pass is allowed to look at.
 *
 * The class selectors are indexed, so a cheap pass can run on every mutation.
 * The geometry sweep reads a path per icon and needs a full SVG scan, so it
 * only runs on the layer's slower tick.
 */
export type Sweep = 'cheap' | 'full'

/**
 * @param root - document (or subtree) to search.
 * @param sweep - whether to also sweep SVG geometry for a whale no indicator
 * box hosts; defaults to the full search.
 * @returns every place the shipped UI draws its running whale.
 */
export function findWhales(root: ParentNode, sweep: Sweep = 'full'): readonly Whale[] {
  const found: Whale[] = []
  const seen = new Set<Element>()
  // The class selectors are indexed and cheap, so they run on every pass.
  for (const selector of WHALE_SELECTORS) {
    for (const node of root.querySelectorAll(selector)) {
      // The box is the replacement target; a variant inside it is covered by it.
      const box = node.closest(ICON_SELECTOR) ?? node
      if (seen.has(box)) continue
      seen.add(box)
      found.push({ element: box, box: box !== node || box.matches(ICON_SELECTOR) })
    }
  }
  if (sweep === 'cheap') return found
  // A whale this module already redrew no longer draws the whale path, so it is
  // re-found by its own marker; otherwise routing back to DSH could not restore
  // it.
  for (const redrawnElement of root.querySelectorAll(`[${RUN_MARK_ATTRIBUTE}][${RUN_HARNESS_ATTRIBUTE}]`)) {
    if (redrawnElement.closest(ICON_SELECTOR) !== null || seen.has(redrawnElement)) continue
    seen.add(redrawnElement)
    found.push({ element: redrawnElement, box: false })
  }
  // The geometry sweep catches a whale a row draws outside the indicator, and
  // costs one pass over the icons the first time each one appears.
  for (const svg of root.querySelectorAll('svg')) {
    if (seen.has(svg) || notWhale.has(svg)) continue
    const data = svg.querySelector('path')?.getAttribute('d') ?? ''
    if (!data.startsWith(WHALE_PATH_PREFIX)) {
      notWhale.add(svg)
      continue
    }
    // The indicator's own fallback SVG is already covered by its box.
    if (svg.closest(ICON_SELECTOR) !== null) continue
    seen.add(svg)
    found.push({ element: svg, box: false })
  }
  return found
}

/**
 * The elements that draw the shipped whale for one target.
 * @param whale - the whale to inspect.
 * @returns the box's own children, or the bare SVG itself.
 */
function shippedParts(whale: Whale): readonly Element[] {
  if (!whale.box) return [whale.element]
  return [...whale.element.children].filter(child => !child.hasAttribute(RUN_MARK_ATTRIBUTE))
}

/**
 * The mark this module placed for one whale, if any.
 * @param whale - the whale to inspect.
 * @returns the mark element, or null when the whale carries none.
 */
export function markOf(whale: Whale): Element | null {
  // A redrawn bare SVG carries the mark itself; do not report it as a separate
  // element, or the swap check would try to remove the whale.
  if (!whale.box && whale.element.hasAttribute(RUN_MARK_ATTRIBUTE)) return null
  const inside = whale.element.querySelector(`[${RUN_MARK_ATTRIBUTE}]`)
  if (inside !== null) return inside
  const sibling = whale.element.nextElementSibling
  return sibling?.hasAttribute(RUN_MARK_ATTRIBUTE) === true ? sibling : null
}

/**
 * Hide the shipped whale parts without removing them.
 *
 * Hiding the indicator box instead would hide the mark inside it too, and
 * removing the parts would fight DSH's own reconciliation of that subtree.
 *
 * @param whale - the whale whose parts to hide.
 */
function hideWhale(whale: Whale): void {
  for (const part of shippedParts(whale)) {
    if (part.getAttribute(HIDDEN_ATTRIBUTE) !== '') part.setAttribute(HIDDEN_ATTRIBUTE, '')
    const style = (part as HTMLElement).style
    if (style.visibility !== 'hidden') style.visibility = 'hidden'
  }
}

/**
 * An indicator may itself be inserted, or the host may replace its children.
 * Resolve ownership after all moves in the batch, including nested conversations.
 * @param root - owning conversation.
 * @param records - mutations since the previous delivery.
 * @param harness - selected product.
 * @param animation - current motion preference.
 */
export function reconcileChangedWhales(root: Element, records: readonly MutationRecord[], harness: HarnessId, animation: RunAnimation): void {
  const targets = new Set<Element>()
  const collect = (node: Element): void => {
    targets.add(node.closest(ICON_SELECTOR) ?? node)
  }
  for (const record of records) {
    if (!(record.target instanceof Element)) continue
    if (record.type === 'attributes' && !record.target.matches(INDICATOR_SELECTOR)) continue
    const owner = record.target.closest(INDICATOR_SELECTOR)
    if (owner !== null) collect(owner)
    for (const node of record.addedNodes) {
      if (!(node instanceof Element)) continue
      if (node.matches(INDICATOR_SELECTOR)) collect(node)
      if (node.childElementCount === 0 || node.hasAttribute(RUN_MARK_ATTRIBUTE)) continue
      for (const child of node.querySelectorAll(INDICATOR_SELECTOR)) collect(child)
    }
  }
  for (const element of targets) {
    if (element.closest('[data-conversation-content]') !== root) continue
    replaceWhale({ element, box: element.matches(ICON_SELECTOR) }, harness, animation)
  }
}

/**
 * Restore every shipped whale part this module hid.
 * @param whale - the whale to restore.
 */
function restoreWhale(whale: Whale): void {
  const parts = whale.box
    ? [whale.element, ...whale.element.children]
    : [whale.element, ...whale.element.parentElement?.children ?? []]
  for (const part of parts) {
    if (!part.hasAttribute(HIDDEN_ATTRIBUTE)) continue
    part.removeAttribute(HIDDEN_ATTRIBUTE)
    ;(part as HTMLElement).style.visibility = ''
  }
}

/**
 * Replace one whale with the given Harness's mark, or restore the shipped one.
 *
 * The indicator box keeps its children mounted and hides them, hosting the mark
 * absolutely. A bare whale SVG is hidden in place with the mark following it,
 * pulled back over the space the SVG still occupies. Both keep the box, so the
 * row's text never shifts.
 *
 * @param whale - the whale to replace.
 * @param harness - Harness the running turn is routed through; `dsh` restores
 * the shipped whale, which is DSH's own mark.
 * @param animation - motion used by the external mark.
 */
export function replaceWhale(whale: Whale, harness: HarnessId, animation: RunAnimation = DEFAULT_APPEARANCE.runAnimation): void {
  const current = markOf(whale)
  if (harness === 'dsh') {
    current?.remove()
    restoreWhale(whale)
    restoreRedrawn(whale.element)
    return
  }
  // A mark animating the previous product must not survive the switch.
  if (current !== null && current.getAttribute(RUN_HARNESS_ATTRIBUTE) !== harness) current.remove()
  if (whale.box) {
    if (markOf(whale) === null) {
      const holder = whale.element.ownerDocument.createElement('span')
      holder.innerHTML = harnessRunMark(harness, 'box', animation)
      const next = holder.firstElementChild
      if (next === null) return
      whale.element.appendChild(next)
    }
    const mark = markOf(whale)
    if (mark?.getAttribute(RUN_ANIMATION_ATTRIBUTE) !== animation) mark?.setAttribute(RUN_ANIMATION_ATTRIBUTE, animation)
    hideWhale(whale)
    return
  }
  // A whale a row draws itself is a bare SVG in that row's flex line. Adding a
  // sibling would inherit the line's gap and shift the row's text, so the glyph
  // is redrawn inside the SVG instead: same element, same box, same layout.
  redrawWhale(whale.element, harness)
  if (whale.element.getAttribute(RUN_ANIMATION_ATTRIBUTE) !== animation) whale.element.setAttribute(RUN_ANIMATION_ATTRIBUTE, animation)
}

/**
 * Redraw a bare whale SVG in place with the given Harness's mark.
 * @param element - the whale SVG.
 * @param harness - Harness the running turn is routed through.
 */
function redrawWhale(element: Element, harness: HarnessId): void {
  const svg = runMarkSvg(harness)
  if (svg === '') return
  if (!redrawn.has(element)) redrawn.set(element, element.innerHTML)
  if (element.getAttribute(RUN_HARNESS_ATTRIBUTE) === harness) return
  // A nested SVG scales each product's own viewBox into the original glyph's box.
  const nested = svg.replace(/<svg\b[^>]*>/u, tag => tag.replace(/\s(?:width|height)="[^"]*"/gu, '').replace('<svg', '<svg width="100%" height="100%"'))
  element.setAttribute(RUN_MARK_ATTRIBUTE, '')
  element.setAttribute(RUN_HARNESS_ATTRIBUTE, harness)
  element.setAttribute('data-federated-run-place', 'in-place')
  element.innerHTML = nested
}

/**
 * Put back the whale geometry a bare SVG had before this module redrew it.
 * @param element - the SVG this module may have redrawn.
 */
function restoreRedrawn(element: Element): void {
  const original = redrawn.get(element)
  if (original === undefined) return
  redrawn.delete(element)
  element.removeAttribute(RUN_MARK_ATTRIBUTE)
  element.removeAttribute(RUN_HARNESS_ATTRIBUTE)
  element.removeAttribute(RUN_ANIMATION_ATTRIBUTE)
  element.removeAttribute('data-federated-run-place')
  element.innerHTML = original
}

/**
 * Reconcile every whale under a root with the routed Harness.
 * @param root - document or subtree to reconcile.
 * @param harness - Harness the running turn is routed through.
 * @param sweep - whether to also sweep SVG geometry; defaults to the full search.
 * @param animation - motion used by the external marks.
 */
export function reconcileWhales(root: ParentNode, harness: HarnessId, sweep: Sweep = 'full', animation: RunAnimation = DEFAULT_APPEARANCE.runAnimation): void {
  for (const whale of findWhales(root, sweep)) {
    // Nested conversations own their own running marks, including on cleanup.
    if ('matches' in root && (root as Element).matches('[data-conversation-content]')
      && whale.element.closest('[data-conversation-content]') !== root) continue
    replaceWhale(whale, harness, animation)
  }
}
