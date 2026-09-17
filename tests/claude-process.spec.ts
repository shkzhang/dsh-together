import { describe, expect, it } from 'vitest'
import { CollectedStderrTail, claudeSpawnSpec } from '../src/providers/claude-process.ts'
import type { SubprocessHandle, SubprocessOutputReader } from '@deepseek-ai/dsh-subprocess'

/** Reader over a text buffer the test appends to, offset-read like the seam. */
function fakeReader(): { readonly reader: SubprocessOutputReader; append(text: string): void } {
  let emitted = ''
  return {
    append: (text: string) => { emitted += text },
    reader: {
      readFrom: (fromByte: number) => ({
        text: emitted.slice(Math.min(fromByte, emitted.length)),
        nextOffset: emitted.length,
        lossy: false,
      }),
    },
  }
}

function handleWith(reader: SubprocessOutputReader | undefined): Pick<SubprocessHandle, 'collected'> {
  return { collected: { ...(reader === undefined ? {} : { stderr: reader }) } }
}

describe('CollectedStderrTail', () => {
  it('accumulates deltas from the followed child without repeating bytes', () => {
    const tail = new CollectedStderrTail()
    expect(tail.refresh()).toBe('')

    const first = fakeReader()
    tail.follow(handleWith(first.reader))
    first.append('api error: 500\n')
    expect(tail.refresh()).toBe('api error: 500\n')
    // The delta since the last read, not the whole stream again.
    first.append('retrying in 2s\n')
    expect(tail.refresh()).toBe('api error: 500\nretrying in 2s\n')
    // Nothing new: the same tail.
    expect(tail.refresh()).toBe('api error: 500\nretrying in 2s\n')

    const second = fakeReader()
    tail.follow(handleWith(second.reader))
    second.append('overloaded_error\n')
    expect(tail.refresh()).toBe('api error: 500\nretrying in 2s\noverloaded_error\n')
  })

  it('drops the oldest bytes past the 4000-byte tail bound', () => {
    const tail = new CollectedStderrTail()
    const emitted = fakeReader()
    tail.follow(handleWith(emitted.reader))
    emitted.append(`${'x'.repeat(4_500)}\nrate limit exceeded\n`)
    const refreshed = tail.refresh()
    expect(refreshed.length).toBe(4_000)
    expect(refreshed.endsWith('rate limit exceeded\n')).toBe(true)
  })

  it('stays empty when the child collected no stderr or none is followed', () => {
    const tail = new CollectedStderrTail()
    tail.follow(handleWith(undefined))
    expect(tail.refresh()).toBe('')
  })
})

describe('claudeSpawnSpec', () => {
  it('collects stderr so the CLI diagnostics come from the collected reader', () => {
    const spec = claudeSpawnSpec({
      command: 'claude',
      args: ['--print'],
      cwd: '/w',
      env: {},
    } as never, 2_500)
    expect(spec.stdio).toEqual({ stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 64 * 1024 } })
    expect(spec.graceMs).toBe(2_500)
  })
})
