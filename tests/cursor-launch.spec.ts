/** Resolve official Windows Cursor packages without a shell or a signed-in account. */
import { win32 } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { resolveCursorLaunch } from '../src/providers/cursor-launch.ts'

const root = 'D:\\Harnesses\\Cursor CLI'
const host = { platform: 'win32', env: { Path: `"${root}"` } } as const
const shim = win32.join(root, 'agent.cmd')
const filenameCheck = (...files: string[]) => (file: string) => files.includes(file)

describe('Cursor Windows launcher', () => {
  it('discovers the official PATH shim and launches the bundled runtime directly', async () => {
    const argv = [win32.join(root, 'node.exe'), win32.join(root, 'index.js')]
    const isFile = filenameCheck(shim, win32.join(root, 'cursor-agent.ps1'), ...argv)
    const readVersions = vi.fn(async () => [])
    const env = { WORKSPACE_FLAG: '1' }
    await expect(resolveCursorLaunch(undefined, env, host, isFile, readVersions)).resolves.toEqual({
      source: 'path', executable: shim, argv, env: { ...env, CURSOR_INVOKED_AS: 'agent.cmd' },
    })
    expect(readVersions).not.toHaveBeenCalled()
  })

  it('accepts the alternate explicit shim and finds the newest complete installed version', async () => {
    const entry = win32.join(root, 'cursor-agent.cmd')
    const complete = win32.join(root, 'versions', '2026.11.9-08-00-00-abcd')
    const argv = [win32.join(complete, 'node.exe'), win32.join(complete, 'index.js')]
    const isFile = filenameCheck(entry, win32.join(root, 'cursor-agent.ps1'), ...argv)
    const readVersions = vi.fn(async () => ['2026.11.9-08-00-00-abcd', '2026.11.10-aa', '..\\foreign'])
    await expect(resolveCursorLaunch(entry, {}, host, isFile, readVersions)).resolves.toEqual({
      source: 'explicit', executable: entry, argv, env: { CURSOR_INVOKED_AS: 'cursor-agent.cmd' },
    })
    expect(readVersions).toHaveBeenCalledWith(win32.join(root, 'versions'))
  })

  it('prefers a native exe in the same PATH directory and does not use the shim environment', async () => {
    const exe = win32.join(root, 'cursor-agent.exe')
    await expect(resolveCursorLaunch(undefined, {}, host, filenameCheck(shim, exe))).resolves.toEqual({
      source: 'path', executable: exe, argv: [exe], env: {},
    })
  })

  it('does not run arbitrary wrappers or an incomplete official installation', async () => {
    const readVersions = async () => []
    await expect(resolveCursorLaunch(shim, {}, host, filenameCheck(shim), readVersions)).rejects.toThrow('not executable')
    await expect(resolveCursorLaunch(shim, {}, host, filenameCheck(shim, win32.join(root, 'cursor-agent.ps1'), win32.join(root, 'node.exe')), readVersions)).rejects.toThrow('not executable')
    await expect(resolveCursorLaunch(win32.join(root, 'agent.bat'), {}, host, () => true, readVersions)).rejects.toThrow('native .exe')
  })
})
