import { describe, expect, it } from 'vitest'
import { resolveZcodeInterpreter } from '../src/providers/zcode.ts'

/**
 * The ZCode agent core derives every child it starts — MCP servers, the
 * workflow sandbox, shell calls — from its own `process.execPath`. Started
 * through Electron in Node mode that value is the desktop app binary, so a
 * descendant that loses the Node-mode marker launches the app instead of a
 * script and puts an application window on screen. The interpreter is therefore
 * chosen here, once, and never inherited from the host's own executable.
 *
 * These cases run under plain Node (no Electron), so only the pass-through arm
 * is reachable here; the Electron arm is exercised by the deployed probe.
 */
describe('ZCode interpreter', () => {
  it('runs the core with this process when the host is already plain Node', () => {
    expect(resolveZcodeInterpreter()).toBe(process.execPath)
  })

  it('ignores an override that names no file', () => {
    // A stale path must not become the interpreter of a working provider.
    expect(resolveZcodeInterpreter({ DSH_DESKTOP_NODE_EXECUTABLE: '/nonexistent/node' })).toBe(process.execPath)
  })
})
