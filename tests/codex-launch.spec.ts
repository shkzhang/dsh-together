import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { resolveCodexLaunch } from '../src/providers/codex-launch.ts'

const system = { launchMode: 'system', env: {} } as const
const host = { platform: 'linux', env: { PATH: '/host/bin' }, execPath: '/host/node', versions: process.versions } as const

describe('Codex launch resolution', () => {
  it('prefers an explicit executable without searching PATH and preserves spaces', async () => {
    const canExecute = vi.fn(async () => true)
    const launch = await resolveCodexLaunch({ ...system, binaryPath: '/Tools With Spaces/codex', home: '/isolated' }, host, canExecute)
    expect(launch).toEqual({ source: 'explicit', executable: '/Tools With Spaces/codex', argv: ['/Tools With Spaces/codex'], env: { CODEX_HOME: '/isolated' } })
    expect(canExecute.mock.calls).toHaveLength(1)
  })

  it('preserves an explicit deployment environment without adding identity variables', async () => {
    const env = { CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'profile-integration', SAMPLE: 'value' }
    const launch = await resolveCodexLaunch({ ...system, env }, host, async () => true)
    expect(launch.env).toEqual(env)
  })

  it('checks only absolute entries of the configured Host PATH; does not fall back to the bundling', async () => {
    const canExecute = vi.fn(async (path: string) => path === '/second/codex')
    const settings = { ...system, env: { PATH: ':/first:relative:/second' } }
    await expect(resolveCodexLaunch(settings, host, canExecute)).resolves.toMatchObject({ source: 'path', argv: ['/second/codex'] })
    expect(canExecute.mock.calls).toEqual([['/first/codex'], ['/second/codex']])
    await expect(resolveCodexLaunch({ ...system, env: { PATH: '' } }, host, canExecute)).rejects.toThrow('was not found on the DSH Host PATH')
  })

  it('uses Windows Path, quoted entries and native executables without a shell', async () => {
    const windows = { ...host, platform: 'win32', env: { Path: '"C:\\Program Files\\Codex";C:\\Other' } } as const
    const canExecute = vi.fn(async () => true)
    await expect(resolveCodexLaunch(system, windows, canExecute)).resolves.toMatchObject({
      source: 'path', argv: ['C:\\Program Files\\Codex\\codex.exe'],
    })
    await expect(resolveCodexLaunch({ ...system, binaryPath: 'C:\\Codex\\codex.cmd' }, windows, canExecute)).rejects.toThrow('native .exe')
    await expect(resolveCodexLaunch({ ...system, binaryPath: '\\Codex\\codex.exe' }, windows, canExecute)).rejects.toThrow('absolute path')
  })

  it.skipIf(process.platform === 'win32')('rejects a non-executable file, then accepts it with execute permission', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-together-launch-'))
    const binaryPath = join(dir, 'codex')
    try {
      await writeFile(binaryPath, '', { mode: 0o600 })
      await expect(resolveCodexLaunch({ ...system, binaryPath })).rejects.toThrow('missing or not executable')
      await chmod(binaryPath, 0o700)
      await expect(resolveCodexLaunch({ ...system, binaryPath })).resolves.toMatchObject({ argv: [binaryPath] })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
