import { describe, expect, it } from 'vitest'
import { federatedMcpLaunch } from '../src/federated-mcp.ts'

describe('federated MCP launch under Electron', () => {
  it('passes the electron env so the child runs as node, not a new app instance', () => {
    const launch = federatedMcpLaunch({
      handoffDirectory: '/tmp/h',
      sessionId: 's1',
      tools: ['dsh_notes_read'],
      electron: true,
    })
    // process.execPath under Electron is the Electron binary itself; without
    // this variable each spawn opens an app window instead of running a script.
    expect(launch?.env?.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(launch?.command).toBe(process.execPath)
  })

  it('omits the electron env outside Electron', () => {
    const launch = federatedMcpLaunch({ handoffDirectory: '/tmp/h', sessionId: 's1', tools: ['t'] })
    expect(launch?.env?.ELECTRON_RUN_AS_NODE).toBeUndefined()
  })
})
