import { describe, expect, it } from 'vitest'
import { deriveResultMeta } from '../src/tool-cards.ts'

describe('deriveResultMeta', () => {
  it('derives a read card from Claude Code numbered output', () => {
    const meta = deriveResultMeta(
      'read',
      JSON.stringify({ file_path: '/tmp/a.ts' }),
      '     1→first\n     2→second\n     3→third',
    )
    expect(meta).toEqual({
      path: '/tmp/a.ts',
      offset: 1,
      totalLines: 3,
      lines: [
        { number: 1, text: 'first' },
        { number: 2, text: 'second' },
        { number: 3, text: 'third' },
      ],
    })
  })

  it('honors the argument offset and skips unnumbered reminder lines', () => {
    const meta = deriveResultMeta(
      'read',
      JSON.stringify({ file_path: '/tmp/a.ts', offset: 10 }),
      '<system-reminder>noise</system-reminder>\n  10→ten\n  11→eleven',
    )
    expect(meta).toMatchObject({ offset: 10, totalLines: 11 })
  })

  it('returns nothing for read output without numbered lines', () => {
    expect(deriveResultMeta('read', JSON.stringify({ file_path: '/tmp/a' }), 'plain blob')).toBeUndefined()
  })

  it('derives a grep matches card from path:line:content hits', () => {
    const meta = deriveResultMeta('grep', JSON.stringify({ pattern: 'x' }), '/a.ts:3:hit one\n/a.ts:9:hit two\n/b.ts:4:other')
    expect(meta).toEqual({
      shape: 'matches',
      truncated: false,
      total: 3,
      files: [
        { path: '/a.ts', matches: [{ lineNumber: 3, line: 'hit one' }, { lineNumber: 9, line: 'hit two' }] },
        { path: '/b.ts', matches: [{ lineNumber: 4, line: 'other' }] },
      ],
    })
  })

  it('derives a paths card for glob output', () => {
    expect(deriveResultMeta('glob', JSON.stringify({ pattern: '*.ts' }), '/a.ts\n/b.ts')).toEqual({
      shape: 'paths',
      truncated: false,
      total: 2,
      paths: ['/a.ts', '/b.ts'],
    })
  })

  it('leaves other tool names to the provider metadata', () => {
    expect(deriveResultMeta('bash', JSON.stringify({ command: 'ls' }), 'file\nfile2')).toBeUndefined()
    expect(deriveResultMeta('codex.web_search', '{}', 'results')).toBeUndefined()
  })
})
