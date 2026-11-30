import { win32 } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { findMacZcodeCore, findWindowsZcodeCore } from '../src/providers/zcode-discovery.ts'

describe('macOS ZCode discovery', () => {
  it('prefers standard locations to Spotlight without starting a query', () => {
    const indexed = vi.fn()
    const homeApp = '/Users/test/Applications/ZCode.app'
    expect(findMacZcodeCore('/Users/test', indexed, path => path === homeApp))
      .toBe(`${homeApp}/Contents/Resources/glm/zcode.cjs`)
    expect(indexed).not.toHaveBeenCalled()
  })

  it('uses a signed app at a nonstandard path and skips unverifiable indexed matches', () => {
    const custom = '/Volumes/Apps With Spaces/ZCode Preview.app'
    const unverified = '/Downloads/ZCode.app'
    const usable = vi.fn((path: string) => path === custom || path === unverified)
    const signed = vi.fn((path: string) => path === custom)
    expect(findMacZcodeCore('/Users/test', () => ['ZCode.app', '/unmounted/ZCode.app', unverified, custom], usable, signed))
      .toBe(`${custom}/Contents/Resources/glm/zcode.cjs`)
    expect(usable).not.toHaveBeenCalledWith('ZCode.app')
    expect(signed.mock.calls).toEqual([[unverified, expect.any(Number)], [custom, expect.any(Number)]])
    expect(findMacZcodeCore('/Users/test', () => [unverified], usable, signed)).toBeUndefined()
  })
})

const env = { LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local', ProgramFiles: 'C:\\Program Files' }
const userInstall = win32.join(env.LOCALAPPDATA, 'Programs', 'ZCode')
const sharedInstall = win32.join(env.ProgramFiles, 'ZCode')
const customInstall = 'E:\\开发工具\\ZCode'
const core = (path: string) => win32.join(path, 'resources', 'glm', 'zcode.cjs')
const app = (path: string) => win32.join(path, 'ZCode.exe')
const installed = (...paths: string[]) => (path: string) => paths.includes(path)

describe('Windows ZCode discovery', () => {
  it('uses the per-user default before the machine install without reading the registry', () => {
    const registered = vi.fn(() => [customInstall])
    expect(findWindowsZcodeCore(env, registered, installed(app(sharedInstall), core(sharedInstall), app(userInstall), core(userInstall))))
      .toBe(core(userInstall))
    expect(registered).not.toHaveBeenCalled()
  })

  it('uses the machine install when the per-user install is incomplete', () => {
    const registered = vi.fn(() => [customInstall])
    expect(findWindowsZcodeCore(env, registered, installed(app(sharedInstall), core(sharedInstall), core(userInstall))))
      .toBe(core(sharedInstall))
    expect(registered).not.toHaveBeenCalled()
  })

  it('resolves an installed core from a registered custom directory on another drive', () => {
    const registered = vi.fn(() => ['E:\\removed', `${customInstall}\\`])
    expect(findWindowsZcodeCore(env, registered, installed(app(customInstall), core(customInstall))))
      .toBe(core(customInstall))
    expect(registered).toHaveBeenCalledTimes(1)
  })

  it('ignores non-local locations and registry rows without both app files', () => {
    const isFile = vi.fn(installed(core(customInstall)))
    expect(findWindowsZcodeCore({}, () => ['relative', '\\\\server\\apps', 'E:relative', customInstall], isFile)).toBeUndefined()
    expect(isFile.mock.calls).toEqual([[app(customInstall)]])
  })
})
