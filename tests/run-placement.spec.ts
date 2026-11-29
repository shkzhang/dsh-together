import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { reconcileWhales } from '../src/client/runMarkDom.ts'

/**
 * The indicator box clips its content (`overflow: hidden`) and is only 14px, so
 * a mark that is present in the DOM can still be invisible. These cases pin the
 * placement each mark declares, which is what the CSS keys its geometry off.
 *
 * The regression this guards: the sibling placement's negative margin applied
 * inside the box too, pushing the mark outside the clip region, so the running
 * row showed no icon at all for a routed Harness.
 */

/** The whale tail's path, as the shipped static fallback draws it. */
const WHALE = 'M8.844 13.742C8.967 12.328 8.45 10.4 8.45 9.65'

/**
 * @returns a document shaped like the shipped running row.
 */
function shipped(): Document {
  return new JSDOM(`<body>
    <div data-chat-running><span class="tnXGgG_runningContent">
      <span class="tnXGgG_runningIcon">
        <span class="tnXGgG_runningWhaleAnimated"></span>
        <svg class="tnXGgG_runningWhaleStill" viewBox="0 0 16 16"><path d="${WHALE}"/></svg>
      </span>
      <span>深度求索中 3秒</span>
    </span></div>
    <div class="row"><svg viewBox="0 0 16 16"><path d="${WHALE}"/></svg><span>工具行</span></div>
  </body>`, { url: 'http://localhost/' }).window.document
}

describe('mark placement', () => {
  it('puts the box mark inside the box with the box placement', () => {
    const doc = shipped()
    reconcileWhales(doc, 'claude')
    const box = doc.querySelector('.tnXGgG_runningIcon')!
    const mark = box.querySelector('[data-federated-run-mark]')
    expect(mark).not.toBeNull()
    // Both facts matter together: inside the box, and declaring the geometry
    // that keeps it inside the box's clip region.
    expect(mark!.parentElement).toBe(box)
    expect(mark!.getAttribute('data-federated-run-place')).toBe('box')
  })

  it('redraws a row’s own whale in place so the row’s flex line does not shift', () => {
    const doc = shipped()
    reconcileWhales(doc, 'claude')
    const row = doc.querySelector('.row')!
    const svg = row.querySelector('svg')!
    // The same element is kept: adding a sibling would inherit the row's flex
    // gap and push the row's text along with it.
    expect(svg.getAttribute('data-federated-run-mark')).toBe('')
    expect(svg.getAttribute('data-federated-run-place')).toBe('in-place')
    expect(svg.getAttribute('data-run-harness')).toBe('claude')
    expect(row.querySelectorAll(':scope > svg')).toHaveLength(1)
    expect(row.children).toHaveLength(2)
    expect(row.textContent).toContain('工具行')
  })

  it('keeps each placement stable across Harness switches', () => {
    const doc = shipped()
    for (const harness of ['claude', 'codex', 'zcode'] as const) {
      reconcileWhales(doc, harness)
      const boxMark = doc.querySelector('.tnXGgG_runningIcon [data-federated-run-mark]')!
      const rowSvg = doc.querySelector('.row svg')!
      expect(boxMark.getAttribute('data-federated-run-place')).toBe('box')
      expect(rowSvg.getAttribute('data-federated-run-place')).toBe('in-place')
      expect(boxMark.getAttribute('data-run-harness')).toBe(harness)
      expect(rowSvg.getAttribute('data-run-harness')).toBe(harness)
      expect(doc.querySelectorAll('.row > svg')).toHaveLength(1)
    }
  })

  it('updates both logo placements without altering the host SVG box', () => {
    const doc = shipped()
    const row = doc.querySelector('.row > svg')!
    const originalViewBox = row.getAttribute('viewBox')
    reconcileWhales(doc, 'codex', 'full', 'spin')
    const logo = row.querySelector('svg')!
    expect(logo.getAttribute('viewBox')).toBe('0 0 24 24')
    expect(row.getAttribute('viewBox')).toBe(originalViewBox)
    reconcileWhales(doc, 'codex', 'full', 'bounce')
    expect(row.querySelector('svg')).toBe(logo)
    expect([...doc.querySelectorAll('[data-run-animation]')].map(mark => mark.getAttribute('data-run-animation'))).toEqual(['bounce', 'bounce'])
    reconcileWhales(doc, 'dsh')
    expect(doc.querySelector('[data-run-animation]')).toBeNull()
    reconcileWhales(doc, 'claude', 'full', 'breathe')
    expect(row.getAttribute('data-run-animation')).toBe('breathe')
  })

  it('restores the row’s own whale when routing back to DSH', () => {
    const doc = shipped()
    const before = doc.querySelector('.row svg')!.innerHTML
    reconcileWhales(doc, 'claude')
    expect(doc.querySelector('.row svg')!.innerHTML).not.toBe(before)
    reconcileWhales(doc, 'dsh')
    const after = doc.querySelector('.row svg')!
    expect(after.innerHTML).toBe(before)
    expect(after.hasAttribute('data-federated-run-mark')).toBe(false)
  })
})
