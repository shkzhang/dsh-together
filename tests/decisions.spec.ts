import { describe, expect, it } from 'vitest'
import { draftIsDirty, seatPreviewing, seatRoute } from '../src/client/decisions.ts'

describe('Harness seat route', () => {
  const committed = { harness: 'dsh', mode: 'default' } as const

  it('shows what the Session holds while the menu is closed', () => {
    // A pending preview must not survive the menu: closing it drops the route.
    expect(seatRoute(committed, false, { harness: 'codex', mode: 'plan' })).toEqual(committed)
  })

  it('previews the pending route while the menu is open and commits nothing', () => {
    const shown = seatRoute(committed, true, { harness: 'codex', mode: 'plan' })
    expect(shown).toEqual({ harness: 'codex', mode: 'plan' })
    // The Session is untouched: the seat only reports that it is previewing.
    expect(seatPreviewing(committed, shown)).toBe(true)
    expect(seatPreviewing(committed, seatRoute(committed, true, { harness: 'dsh' }))).toBe(false)
  })

  it('keeps the committed mode when only the Harness is being previewed', () => {
    expect(seatRoute(committed, true, { harness: 'claude' })).toEqual({ harness: 'claude', mode: 'default' })
    expect(seatRoute(committed, true, {})).toEqual(committed)
  })
})

describe('Auto-approval draft state', () => {
  const saved = { enabled: true, network: false, timeoutMs: 120_000 }

  it('reports an unsaved draft before the first save and after every edit', () => {
    expect(draftIsDirty(saved, undefined)).toBe(true)
    expect(draftIsDirty(saved, saved)).toBe(false)
    expect(draftIsDirty({ ...saved, network: true }, saved)).toBe(true)
    expect(draftIsDirty({ ...saved, timeoutMs: 60_000 }, saved)).toBe(true)
  })
})
