import { describe, expect, it } from 'vitest'
import { seedSelectionFrom } from '../src/remote-bridge.ts'
import { harnessAvailable, modelAvailable } from '../src/selection-availability.ts'

const base = { dshRemoteMode: 'native' } as const
const dsh = { harness: 'dsh', mode: 'default' } as const
const last = { harness: 'cursor', model: 'shared-name', mode: 'default' } as const

describe('Harness and model availability', () => {
  it('requires opt-in for the three new adapters and keeps the built-in Harness usable', () => {
    for (const id of ['antigravity', 'cursor', 'grok'] as const) {
      expect(harnessAvailable({}, id)).toBe(false)
      expect(harnessAvailable({ disabled: { [id]: false } }, id)).toBe(true)
    }
    expect(harnessAvailable({ disabled: { dsh: true } }, 'dsh')).toBe(true)
  })

  it('offers detected Harnesses without overriding explicit settings', () => {
    const detected = { detectedHarnesses: ['cursor', 'claude'] as const }
    expect(harnessAvailable(detected, 'cursor')).toBe(true)
    expect(harnessAvailable(detected, 'codex')).toBe(false)
    expect(harnessAvailable({ ...detected, disabled: { cursor: true } }, 'cursor')).toBe(false)
    expect(harnessAvailable({ ...detected, disabled: { codex: false } }, 'codex')).toBe(true)
    expect(seedSelectionFrom({ ...base, ...detected, lastSelection: last }, dsh)).toEqual(last)
  })

  it('does not seed a disabled Harness or model, or hide the same model ID from a different Harness', () => {
    expect(seedSelectionFrom({ ...base, lastSelection: last }, dsh)).toEqual(dsh)
    expect(seedSelectionFrom({ ...base, lastSelection: last, disabled: { cursor: false } }, dsh)).toEqual(last)
    const settings = { ...base, lastSelection: last, disabled: { cursor: false }, modelAvailability: { cursor: { 'shared-name': false } } }
    expect(seedSelectionFrom(settings, dsh)).toEqual(dsh)
    expect(modelAvailable(settings, 'grok', 'shared-name')).toBe(true)
  })
})
