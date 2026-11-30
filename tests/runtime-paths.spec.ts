import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isRuntimePath, zcodeCorePath } from '../src/runtime-paths.ts'

describe('manual runtime paths', () => {
  it('accepts Windows drive paths with spaces and rejects wrappers and device or network paths', () => {
    expect(isRuntimePath('codex', 'C:\\Program Files\\Codex\\codex.EXE', 'win32')).toBe(true)
    expect(isRuntimePath('zcode', 'D:/Program Files/ZCode/zcode.cjs', 'win32')).toBe(true)
    for (const value of ['C:codex.exe', '\\codex.exe', 'C:\\codex.cmd', 'C:\\codex.bat', '\\\\server\\codex.exe', '\\\\?\\C:\\codex.exe', 'C:\\foo:codex.exe']) {
      expect(isRuntimePath('codex', value, 'win32')).toBe(false)
    }
  })

  it('accepts only the official Cursor shim names as Windows script paths', () => {
    expect(isRuntimePath('cursor', 'D:\\Cursor CLI\\agent.cmd', 'win32')).toBe(true)
    expect(isRuntimePath('cursor', 'D:\\Cursor CLI\\CURSOR-AGENT.CMD', 'win32')).toBe(true)
    for (const name of ['agent.bat', 'cursor.cmd', 'setup.cmd']) {
      expect(isRuntimePath('cursor', `D:\\Cursor CLI\\${name}`, 'win32')).toBe(false)
    }
    expect(isRuntimePath('opencode', 'D:\\Cursor CLI\\agent.cmd', 'win32')).toBe(false)
  })

  it('accepts a macOS ZCode app bundle or core, but requires a core on other platforms', () => {
    expect(isRuntimePath('cursor', '/opt/Cursor CLI/agent', 'linux')).toBe(true)
    expect(isRuntimePath('zcode', '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs', 'darwin')).toBe(true)
    expect(isRuntimePath('zcode', '/My Apps/ZCode Preview.app', 'darwin')).toBe(true)
    expect(isRuntimePath('zcode', '/My Apps/ZCode Preview.app/', 'darwin')).toBe(true)
    expect(zcodeCorePath('/My Apps/ZCode Preview.app/'))
      .toBe(join('/My Apps/ZCode Preview.app', 'Contents', 'Resources', 'glm', 'zcode.cjs'))
    expect(isRuntimePath('zcode', '/Applications/ZCode.app', 'linux')).toBe(false)
    expect(isRuntimePath('zcode', 'ZCode.app', 'darwin')).toBe(false)
    expect(isRuntimePath('grok', './bin/grok', 'linux')).toBe(false)
    expect(isRuntimePath('grok', '/bin/grok\u0000ignored', 'linux')).toBe(false)
  })
})
