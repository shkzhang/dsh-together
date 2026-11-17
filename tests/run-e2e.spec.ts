import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { reconcileWhales } from '../src/client/runMarkDom.ts'

/**
 * Drive the layer against a DOM shaped exactly like the shipped running row and
 * a tool row that draws the same whale, for every routed Harness. This is the
 * end-to-end check that the two placements and the restore path agree.
 */
describe('running row end to end', () => {
  /**
   * @returns a document carrying the shipped running row plus a tool row.
   */
  function shipped(): Document {
    const doc = new JSDOM(`<body>
      <div data-chat-running>
        <span class="tnXGgG_runningContent">
          <span class="tnXGgG_runningIcon" aria-hidden="true">
            <span class="tnXGgG_runningWhaleAnimated"></span>
            <svg class="tnXGgG_runningWhaleStill" viewBox="0 0 16 16" fill="none">
              <path d="M8.844 13.742C8.967 12.328 8.45 10.4 8.45 9.65" stroke="currentColor" stroke-width="1"/>
            </svg>
          </span>
          <span class="tnXGgG_runningText">深度求索中 3秒</span>
        </span>
      </div>
      <div class="row"><svg viewBox="0 0 16 16"><path d="M8.844 13.742C8.967 12.328"/></svg><span>查看 SSH 主机与 stash 35秒</span></div>
    </body>`, { url: 'http://localhost/' }).window.document
    return doc
  }

  it('marks both placements for every routed Harness and restores DSH', () => {
    const doc = shipped()
    const box = doc.querySelector('.tnXGgG_runningIcon')!
    const row = doc.querySelector('.row')!

    for (const harness of ['claude', 'codex', 'zcode'] as const) {
      reconcileWhales(doc, harness)
      const boxMark = box.querySelector('[data-federated-run-mark]')
      const rowMark = row.querySelector('[data-federated-run-mark]')
      expect(boxMark, `${harness} box mark`).not.toBeNull()
      expect(rowMark, `${harness} row mark`).not.toBeNull()
      expect(boxMark!.getAttribute('data-run-harness')).toBe(harness)
      expect(rowMark!.getAttribute('data-run-harness')).toBe(harness)
      // Exactly one mark per whale, and the shipped geometry is hidden rather
      // than removed so DSH's own reconciliation keeps working.
      expect(doc.querySelectorAll('[data-federated-run-mark]')).toHaveLength(2)
      expect(box.querySelector('[class*="runningWhaleAnimated"]')!.getAttribute('data-federated-run-hidden')).toBe('')
      // Neither the running label nor the tool row's own text moves.
      expect(doc.querySelector('.tnXGgG_runningText')!.textContent).toBe('深度求索中 3秒')
      expect(row.textContent).toContain('查看 SSH 主机与 stash 35秒')
    }

    reconcileWhales(doc, 'dsh')
    expect(doc.querySelectorAll('[data-federated-run-mark]')).toHaveLength(0)
    expect(box.querySelector('[class*="runningWhaleAnimated"]')!.getAttribute('data-federated-run-hidden')).toBeNull()
    expect(doc.querySelector('.row svg')!.getAttribute('data-federated-run-hidden')).toBeNull()
  })
})
