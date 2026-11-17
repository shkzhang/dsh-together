import { describe, expect, it } from 'vitest'
import { harnessRunMark, isRunMarkFor, RUN_HARNESS_ATTRIBUTE, RUN_MARK_ATTRIBUTE } from '../src/client/RunMark.tsx'
import { runMarkSvg } from '../src/client/runMarks.ts'
import type { HarnessId } from '../src/contracts.ts'

/** Harnesses the layer draws a mark for. */
const EXTERNAL: readonly HarnessId[] = ['claude', 'codex', 'zcode']

describe('harnessRunMark', () => {
  it('leaves a DSH turn to DSH’s own mark', () => {
    // The running whale IS the DSH glyph, so replacing it would only lose the
    // product's own animation.
    expect(harnessRunMark('dsh')).toBe('')
  })

  it('draws the product glyph each external Harness already uses elsewhere', () => {
    for (const harness of EXTERNAL) {
      const markup = harnessRunMark(harness)
      expect(markup).toContain(RUN_MARK_ATTRIBUTE)
      // The glyph is the product's own drawing for the indicator's 14px box.
      expect(markup).toContain(runMarkSvg(harness))
      expect(markup).toContain(`${RUN_HARNESS_ATTRIBUTE}="${harness}"`)
      expect(isRunMarkFor(markup, harness)).toBe(true)
    }
  })

  it('gives every external Harness a distinct mark', () => {
    const marks = EXTERNAL.map(harness => harnessRunMark(harness))
    expect(new Set(marks).size).toBe(marks.length)
  })

  it('does not mistake one Harness’s mark for another’s', () => {
    const claude = harnessRunMark('claude')
    expect(isRunMarkFor(claude, 'codex')).toBe(false)
    expect(isRunMarkFor(claude, 'zcode')).toBe(false)
  })

  it('ignores markup this module did not inject', () => {
    expect(isRunMarkFor('<span class="runningIcon"></span>', 'claude')).toBe(false)
  })
})
