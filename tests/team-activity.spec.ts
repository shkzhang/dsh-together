import { describe, expect, it } from 'vitest'
import { memberActivityFromReplay, MemberActivity, parseMemberActivityRows } from '../src/team-activity.ts'
import { toolResultMeta } from '../src/tool-cards.ts'

describe('member activity records', () => {
  it('keeps the native call id and derives the same card metadata as the root transcript', () => {
    const activity = new MemberActivity()
    const args = { file_path: '/w/a.ts' }
    activity.accept({ type: 'tool-started', id: 'claude:t1', name: 'read', arguments: args })
    activity.accept({ type: 'tool-completed', id: 'claude:t1', output: '     1→first\n     2→second', isError: false })
    activity.accept({ type: 'tool-started', id: 'claude:t2', name: 'bash', arguments: { command: 'ls' } })
    activity.accept({ type: 'tool-completed', id: 'claude:t2', output: 'denied', isError: true, meta: { exitCode: 1 } })
    const [read, bash] = activity.process(false)
    const expected = toolResultMeta('read', JSON.stringify(args, null, 2), '     1→first\n     2→second', false)
    expect(expected).toMatchObject({ path: '/w/a.ts', lines: [{ number: 1, text: 'first' }, { number: 2, text: 'second' }] })
    expect(read).toEqual({ kind: 'tool', id: 'claude:t1', name: 'read', args: JSON.stringify(args, null, 2),
      output: '     1→first\n     2→second', isError: false, meta: expected })
    expect(bash).toMatchObject({ id: 'claude:t2', isError: true, meta: { exitCode: 1 } })
  })

  it('reads saved rows with and without the newer fields', () => {
    expect(parseMemberActivityRows([
      { kind: 'tool', name: 'read', args: '{}', output: 'x' },
      { kind: 'tool', id: 'a', name: 'read', args: '{}', output: 'x', meta: { path: '/p' } },
      { kind: 'tool', name: 'read', args: '{}', meta: null },
    ])).toEqual([
      { kind: 'tool', name: 'read', args: '{}', output: 'x' },
      { kind: 'tool', id: 'a', name: 'read', args: '{}', output: 'x', meta: { path: '/p' } },
      { kind: 'tool', name: 'read', args: '{}' },
    ])
    expect(memberActivityFromReplay({ schema: 'dsh.team-native-turn.v1', process: [{ kind: 'text', text: 'hi' }] }))
      .toEqual([{ kind: 'text', text: 'hi' }])
  })
})
