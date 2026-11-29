/** Resolve newly installed CLI entries without restarting a long-lived Windows Host. */
import { describe, expect, it, vi } from 'vitest'
import { resolveHostExecutable } from '../src/providers/codex-launch.ts'

const host = { platform: 'win32', env: { Path: 'C:\\Windows\\System32' } } as const
const cli = 'E:\\New CLI\\opencode.exe'
const canExecute = async (file: string) => file === cli

describe('Windows PATH lookup', () => {
  it('rechecks persisted PATH after a miss and does not mutate the inherited environment', async () => {
    const readPath = vi.fn<() => Promise<string>>()
      .mockResolvedValueOnce('C:\\Windows\\System32;relative')
      .mockResolvedValueOnce('C:\\Windows\\System32;"E:\\New CLI"')
    await expect(resolveHostExecutable('opencode', undefined, {}, host, canExecute, readPath)).rejects.toThrow('not found')
    await expect(resolveHostExecutable('opencode', undefined, {}, host, canExecute, readPath)).resolves.toEqual({ source: 'path', executable: cli })
    expect(host.env.Path).toBe('C:\\Windows\\System32')
    expect(readPath).toHaveBeenCalledTimes(2)
  })

  it('does not consult persisted PATH when a usable inherited executable or an explicit override exists', async () => {
    const readPath = vi.fn(async () => 'E:\\New CLI')
    const installed = { ...host, env: { Path: 'E:\\New CLI' } }
    await expect(resolveHostExecutable('opencode', undefined, {}, installed, canExecute, readPath)).resolves.toMatchObject({ executable: cli })
    await expect(resolveHostExecutable('opencode', undefined, { PATH: '' }, installed, canExecute, readPath)).rejects.toThrow('not found')
    await expect(resolveHostExecutable('opencode', cli, {}, host, canExecute, readPath)).resolves.toMatchObject({ source: 'explicit' })
    await expect(resolveHostExecutable('opencode', undefined, {}, { platform: 'linux', env: {} }, canExecute, readPath)).rejects.toThrow('not found')
    expect(readPath).not.toHaveBeenCalled()
  })
})
