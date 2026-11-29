/** Replay Cursor's native usage panel with no account or installed CLI. */
import { readdir } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { parseNativeQuota } from '../src/native-quota.ts'
import { parseCursorQuota, readCursorCliQuota } from '../src/providers/cursor-quota.ts'

const report = [
  ' Usage • Plus                                     Resets Dec 8',
  ' Monthly plan and on-demand usage',
  ' Included    33.5% used       ███████░░░░',
  '   Auto      20% used         ███░░░░░░░░',
  '   API       0% used          ░░░░░░░░░░░',
  ' On-Demand   Disabled',
].join('\r\n')
const config = { models: [], env: {}, startupTimeoutMs: 5000, steerCancelTimeoutMs: 100, quotaWarmupMs: 0, disposeGraceMs: 50 }

function fixture(respond: (input: string) => string | undefined) {
  const output = new PassThrough()
  const write = vi.fn(async (input: string) => {
    const response = respond(input)
    if (response !== undefined) output.write(response)
  })
  const terminate = vi.fn(async () => { output.end() })
  const spawnTerminal = vi.fn(async (_spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> => {
    output.write('Ask\x1b[2m (shift+tab to cycle)\x1b[0m')
    return { pid: 1, output, done: Promise.resolve({ exitCode: 0, signal: null }), write, terminate,
      resize: async () => {}, inspectForeground: async () => undefined,
      inspectActivity: async () => ({ state: 'unknown', revision: 0 }), signalForeground: async () => 1 }
  })
  const ctx = { subprocess: { spawnTerminal } } as Context
  return { ctx, spawnTerminal, write, terminate }
}

describe('Cursor CLI quota', () => {
  it('runs the packaged Windows runtime prefix instead of invoking the command shim', async () => {
    const f = fixture(input => input === '/usage' ? '→ /usage Show plan and on-demand usage' : report)
    const argv = ['D:\\Cursor CLI\\node.exe', 'D:\\Cursor CLI\\index.js'] as const
    await readCursorCliQuota(f.ctx, argv, { ...config, env: { CURSOR_INVOKED_AS: 'agent.cmd' } }, AbortSignal.timeout(500))
    expect(f.spawnTerminal).toHaveBeenCalledWith(expect.objectContaining({
      argv: [...argv, '--trust', '--mode', 'ask'], env: expect.objectContaining({ CURSOR_INVOKED_AS: 'agent.cmd' }),
    }))
  })

  it('submits a confirmed native command and returns only reported rows and a calendar day', async () => {
    const f = fixture(input => input === '/usage' ? '   → /usage  \x1b[2mShow plan and on-demand usage\x1b[0m' : report)
    const result = await readCursorCliQuota(f.ctx, ['/bin/cursor-agent'], config, AbortSignal.timeout(500))
    expect(f.write.mock.calls).toEqual([['/usage'], ['\r']])
    const spec = f.spawnTerminal.mock.calls[0]![0]
    expect(spec.argv).toEqual(['/bin/cursor-agent', '--trust', '--mode', 'ask'])
    expect(spec.cwd).toContain('dsh-cursor-quota-')
    expect(f.terminate).toHaveBeenCalledOnce()
    await expect(readdir(spec.cwd)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(result.windows).toEqual([
      { pool: 'cursorIncluded', period: 'month', usedPercent: 33.5, resetsOn: { month: 12, day: 8 } },
      { pool: 'cursorAuto', period: 'month', usedPercent: 20, resetsOn: { month: 12, day: 8 } },
      { pool: 'cursorApi', period: 'month', usedPercent: 0, resetsOn: { month: 12, day: 8 } },
    ])
    expect(parseNativeQuota({ status: 'ready', observedAt: 123, ...result })).toEqual({ status: 'ready', observedAt: 123, ...result })
  })

  it('cancels during input warmup without typing a command', async () => {
    const controller = new AbortController()
    const f = fixture(() => undefined)
    const read = readCursorCliQuota(f.ctx, ['/bin/cursor-agent'], { ...config, quotaWarmupMs: 5000 }, controller.signal)
    try {
      await vi.waitFor(() => expect(f.spawnTerminal).toHaveBeenCalledOnce())
    } finally {
      const reason = new Error('cancelled during warmup')
      controller.abort(reason)
      await expect(read).rejects.toMatchObject({ name: 'AbortError', cause: reason })
    }
    expect(f.write).not.toHaveBeenCalled()
    expect(f.terminate).toHaveBeenCalledOnce()
    await expect(readdir(f.spawnTerminal.mock.calls[0]![0].cwd)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not press Enter for a different completion and terminates on cancellation', async () => {
    const controller = new AbortController()
    const f = fixture(() => { queueMicrotask(() => controller.abort(new Error('cancelled'))); return '→ /usage-custom   Custom prompt' })
    await expect(readCursorCliQuota(f.ctx, ['/bin/cursor-agent'], config, controller.signal)).rejects.toThrow('cancelled')
    expect(f.write.mock.calls).toEqual([['/usage']])
    expect(f.terminate).toHaveBeenCalledOnce()
  })

  it('leaves account variants and unavailable dates or rows out of the result', () => {
    expect(parseCursorQuota('Usage • Enterprise\nMonthly enterprise usage').windows).toEqual([])
    expect(parseCursorQuota(report.replace('Dec 8', 'Feb 30').replace(/^ +Auto.*\r\n/mu, '')).windows).toEqual([
      { pool: 'cursorIncluded', period: 'month', usedPercent: 33.5 },
      { pool: 'cursorApi', period: 'month', usedPercent: 0 },
    ])
  })
})
