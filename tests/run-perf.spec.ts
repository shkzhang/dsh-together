import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { findWhales, reconcileWhales } from '../src/client/runMarkDom.ts'

/**
 * A transcript-sized page must stay cheap to reconcile: the running row's clock
 * re-renders every second and streaming re-renders far more often, and the
 * layer reconciles on each of those.
 */
describe('reconcile cost', () => {
  it('reconciles a transcript full of icons without rescanning them', () => {
    const doc = new JSDOM('<body></body>', { url: 'http://localhost/' }).window.document
    for (let i = 0; i < 400; i++) {
      const row = doc.createElement('div')
      row.innerHTML = `<span class="icon"><svg viewBox="0 0 16 16"><path d="M${i} 1h4v4h-4z"/></svg></span><span>tool ${i}</span>`
      doc.body.appendChild(row)
    }
    const box = doc.createElement('span')
    box.className = 'tnXGgG_runningIcon'
    box.innerHTML = '<span class="tnXGgG_runningWhaleAnimated"></span><svg viewBox="0 0 16 16"><path d="M8.844 13.742C8.967 12.328"/></svg>'
    doc.body.appendChild(box)

    reconcileWhales(doc, 'claude')
    expect(findWhales(doc)).toHaveLength(1)
    // A cheap pass — what every mutation runs — touches only the indexed class
    // selectors, so it never reads a path in the transcript.
    const started = performance.now()
    for (let i = 0; i < 200; i++) reconcileWhales(doc, 'claude', 'cheap')
    const cheap = performance.now() - started
    expect(box.querySelectorAll('[data-federated-run-mark]')).toHaveLength(1)
    expect(cheap).toBeLessThan(1_000)

    // The geometry sweep stays affordable too, because icons ruled out once are
    // never read again.
    const fullStart = performance.now()
    for (let i = 0; i < 20; i++) reconcileWhales(doc, 'claude')
    expect(performance.now() - fullStart).toBeLessThan(2_000)
  })
})
