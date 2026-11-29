import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { HIDDEN_ATTRIBUTE, findWhales, markOf, reconcileWhales, replaceWhale } from '../src/client/runMarkDom.ts'

/**
 * The layer's real DOM rules, exercised against JSDOM. The React component
 * needs the slot runtime, which the test environment does not compose; what the
 * tests pin is the DOM behavior it delegates to, so they run the shipped
 * selectors and the shipped mark markup rather than a stand-in.
 */

/** The whale tail's path, as the shipped static fallback draws it. */
const WHALE_PATH = 'M8.844 13.742C8.967 12.328 8.45 10.4 8.45 9.65'

/**
 * @param body - initial document body markup.
 * @returns the document under test.
 */
function page(body = ''): Document {
  return new JSDOM(`<body>${body}</body>`, { url: 'http://localhost/' }).window.document
}

/**
 * The shipped running indicator: a 14px box holding the animated whale mask and
 * its static SVG fallback.
 * @param doc - document to build the box in.
 * @returns the box.
 */
function indicator(doc: Document): Element {
  const box = doc.createElement('span')
  box.className = 'tnXGgG_runningIcon'
  box.innerHTML = `
    <span class="tnXGgG_runningWhaleAnimated"></span>
    <svg viewBox="0 0 16 16"><path d="${WHALE_PATH}" stroke="currentColor"/></svg>`
  doc.body.appendChild(box)
  return box
}

describe('running-mark replacement', () => {
  it('isolates adjacent and nested conversations, including restoration', () => {
    const doc = page('<div data-conversation-content id="parent"></div><div data-conversation-content id="sibling"></div>')
    const parent = doc.getElementById('parent')!
    const sibling = doc.getElementById('sibling')!
    const child = doc.createElement('div')
    child.setAttribute('data-conversation-content', '')
    parent.append(child)
    const parentMark = indicator(doc)
    const childMark = indicator(doc)
    const siblingMark = indicator(doc)
    parent.append(parentMark)
    child.append(childMark)
    sibling.append(siblingMark)
    reconcileWhales(child, 'codex')
    reconcileWhales(parent, 'claude')
    reconcileWhales(sibling, 'zcode')
    const harness = (box: Element) => box.querySelector('[data-run-harness]')?.getAttribute('data-run-harness')
    expect([harness(parentMark), harness(childMark), harness(siblingMark)]).toEqual(['claude', 'codex', 'zcode'])
    reconcileWhales(parent, 'dsh')
    expect([harness(parentMark), harness(childMark), harness(siblingMark)]).toEqual([undefined, 'codex', 'zcode'])
    reconcileWhales(child, 'dsh')
    expect(harness(siblingMark)).toBe('zcode')
  })
  it('finds the indicator once even though it holds both whale variants', () => {
    const doc = page()
    indicator(doc)
    expect(findWhales(doc)).toHaveLength(1)
  })

  it('replaces the indicator whale with the routed Harness’s mark', () => {
    const doc = page()
    const box = indicator(doc)
    const [whale] = findWhales(doc)
    expect(whale?.box).toBe(true)
    replaceWhale(whale!, 'codex')
    const placed = markOf(whale!)
    expect(placed).not.toBeNull()
    // The mark lives inside the box, which keeps its own children mounted: the
    // shipped whale is hidden, never removed.
    expect(box.contains(placed!)).toBe(true)
    // The mark must be laid out inside the box, not merely present: the box
    // clips (`overflow: hidden`), so a mark pushed out by the sibling
    // placement's negative margin would be invisible while still passing an
    // existence check.
    expect(placed!.getAttribute('data-federated-run-place')).toBe('box')
    expect(box.querySelector('svg')).not.toBeNull()
    // The box itself stays visible — hiding it would hide the mark too — and
    // only the shipped whale parts are hidden.
    expect(box.getAttribute(HIDDEN_ATTRIBUTE)).toBeNull()
    expect(box.querySelector('[class*="runningWhale"]')?.getAttribute(HIDDEN_ATTRIBUTE)).toBe('')
    expect(box.querySelector('svg')?.getAttribute(HIDDEN_ATTRIBUTE)).toBe('')
  })

  it('finds a bare whale SVG a tool row draws outside the indicator', () => {
    const doc = page('<div class="row"><span class="t">查看 SSH 主机与 stash</span><svg viewBox="0 0 16 16"><path d="' + WHALE_PATH + '"/></svg></div>')
    const found = findWhales(doc)
    expect(found).toHaveLength(1)
    expect(found[0]?.box).toBe(false)
    replaceWhale(found[0]!, 'claude')
    // The row's own SVG is redrawn in place: the element and its slot in the
    // flex line are unchanged, so the row's text cannot shift.
    const svg = found[0]!.element
    expect(svg.getAttribute('data-federated-run-mark')).toBe('')
    expect(svg.getAttribute('data-federated-run-place')).toBe('in-place')
    expect(doc.querySelectorAll('.row > svg')).toHaveLength(1)
    expect(doc.querySelector('.row')?.textContent).toContain('查看 SSH 主机与 stash')
  })

  it('restores the shipped whale when the route returns to DSH', () => {
    const doc = page()
    const box = indicator(doc)
    const [whale] = findWhales(doc)
    replaceWhale(whale!, 'claude')
    expect(box.querySelector('[data-federated-run-mark]')).not.toBeNull()
    replaceWhale(whale!, 'dsh')
    expect(box.querySelector('[data-federated-run-mark]')).toBeNull()
    expect(box.querySelector('[class*="runningWhale"]')?.getAttribute(HIDDEN_ATTRIBUTE)).toBeNull()
    expect(box.querySelector('svg')?.getAttribute(HIDDEN_ATTRIBUTE)).toBeNull()
  })

  it('swaps the mark when the Session switches to another Harness', () => {
    const doc = page()
    const box = indicator(doc)
    const [whale] = findWhales(doc)
    replaceWhale(whale!, 'claude')
    const first = markOf(whale!)
    replaceWhale(whale!, 'codex')
    // One mark at a time: the previous product's glyph does not accumulate.
    expect(box.querySelectorAll('[data-federated-run-mark]')).toHaveLength(1)
    expect(markOf(whale!)).not.toBe(first)
    expect(markOf(whale!)?.getAttribute('data-run-harness')).toBe('codex')
    // The shipped parts stay hidden across the switch.
    expect(box.querySelector('svg')?.getAttribute(HIDDEN_ATTRIBUTE)).toBe('')
  })

  it('replaces every whale on the page, not only the first', () => {
    const doc = page('<div class="row"><svg viewBox="0 0 16 16"><path d="' + WHALE_PATH + '"/></svg></div>')
    indicator(doc)
    reconcileWhales(doc, 'zcode')
    expect(findWhales(doc)).toHaveLength(2)
    expect(doc.querySelectorAll('[data-federated-run-mark]')).toHaveLength(2)
  })

  it('leaves an unrelated SVG alone', () => {
    const doc = page('<svg viewBox="0 0 16 16"><path d="M0 0h8v8H0z"/></svg>')
    expect(findWhales(doc)).toEqual([])
  })

  it('keeps a DSH Session on the shipped whale', () => {
    const doc = page()
    const box = indicator(doc)
    reconcileWhales(doc, 'dsh')
    expect(box.querySelector('[data-federated-run-mark]')).toBeNull()
    expect(box.querySelector('[class*="runningWhale"]')?.getAttribute(HIDDEN_ATTRIBUTE)).toBeNull()
    expect(box.querySelector('svg')?.getAttribute(HIDDEN_ATTRIBUTE)).toBeNull()
  })
})
