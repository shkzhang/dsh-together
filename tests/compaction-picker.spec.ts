import { describe, expect, it, vi } from 'vitest'
import { installCompactPicker } from '../src/client/compact-command.ts'
import { en, zh } from '../src/client/locales.ts'

describe('Codex context in existing compaction picker', () => {
  it.each([en, zh])('preserves every mode, default ordering and localized observations', async dictionary => {
    let spec: any
    let harness = 'codex'
    let observation: any = { state: 'sample', contextTokens: 123, contextWindow: 2000 }
    const command = vi.fn(async () => ({ ok: true, value: { matched: true } }))
    const sessions = { binding: () => ({ session: { command, projections: { faceOf: () => ({ getSnapshot: () => ({ selected: { harness }, nativeContext: observation }) }) } } }) }
    const ctx = { get: () => ({ decorate: (value: unknown) => { spec = value; return () => {} } }), effect: (fn: () => void) => fn() }
    installCompactPicker(ctx as never, sessions as never, key => dictionary[key], undefined, async () => observation ?? { state: 'unknown' })
    const session = { sessionId: 'session' }
    const options = await spec.ui.options(session)
    expect(options.map((option: any) => option.id)).toEqual(['codex:auto', 'codex:summary', 'codex:notes', 'codex:minimal', 'codex:native', 'codex:status', 'codex:cancel'])
    expect(options.find((option: any) => option.id === 'codex:status').detail).toContain('123 tokens / 2000')
    observation = { ...observation, compactionObserved: true }
    expect((await spec.ui.options(session)).find((option: any) => option.id.endsWith(':status')).detail).toContain(dictionary['compact.context.observed'])
    observation = { state: 'compacted' }
    expect((await spec.ui.options(session)).find((option: any) => option.id.endsWith(':status')).detail).toContain(dictionary['compact.context.compacted'])
    observation = undefined
    expect((await spec.ui.options(session)).find((option: any) => option.id.endsWith(':status')).detail).toContain(dictionary['compact.context.unknown'])
    await spec.ui.onSelect(options[0], session); expect(command).toHaveBeenCalledWith('/hcompact auto')
    harness = 'dsh'
    expect((await spec.ui.options(session)).map((option: any) => option.id)).toEqual(['dsh:auto', 'dsh:summary', 'dsh:notes', 'dsh:minimal', 'dsh:status'])
    expect((await spec.ui.options(session)).find((option: any) => option.id.endsWith(':status')).detail).toBe(`status · ${dictionary['compact.status.detail']}`)
    harness = 'claude'
    expect((await spec.ui.options(session)).find((option: any) => option.id.endsWith(':status')).detail).toBe(`status · ${dictionary['compact.status.detail']}`)
    await expect(spec.ui.onSelect(options[0], session)).rejects.toThrow()
  })
  it('hides stale projection counts if the live read is absent or rejects', async () => {
    for (const read of [undefined, async () => { throw Error('offline') }]) {
      let spec: any
      const ctx = { get: () => ({ decorate: (value: unknown) => { spec = value; return () => {} } }), effect: (fn: () => void) => fn() }
      const sessions = { binding: () => ({ session: { projections: { faceOf: () => ({ getSnapshot: () => ({ selected: { harness: 'codex' }, nativeContext: { state: 'sample', contextTokens: 999 } }) }) } } }) }
      installCompactPicker(ctx as never, sessions as never, key => en[key], undefined, read)
      const status = (await spec.ui.options({ sessionId: 'session' })).find((option: any) => option.id.endsWith(':status'))
      expect(status.detail).not.toContain('999')
      expect(status.detail).toContain(en['compact.context.unknown'])
    }
  })
  it('does nothing without the optional command UI capability', () => {
    expect(() => installCompactPicker({ get: () => undefined } as never, {} as never, key => key)).not.toThrow()
  })
})
