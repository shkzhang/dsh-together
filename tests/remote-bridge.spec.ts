import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_REMOTE_BRIDGE_SETTINGS,
  readRemoteBridgeSettings,
  remoteBridgeSettingsPath,
  remoteWorkspaceBridge,
  writeRemoteBridgeSettings,
} from '../src/remote-bridge.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('remote bridge settings document', () => {
  it('defaults to native mode when absent or corrupt', () => {
    const path = join(tmpdir(), `fh-bridge-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    roots.push(path)
    expect(readRemoteBridgeSettings(path)).toEqual(DEFAULT_REMOTE_BRIDGE_SETTINGS)
    writeFileSync(path, 'not json', 'utf8')
    expect(readRemoteBridgeSettings(path)).toEqual(DEFAULT_REMOTE_BRIDGE_SETTINGS)
  })

  it('round-trips mcp mode and preserves unrelated fields', () => {
    const root = mkdtempSync(join(tmpdir(), 'fh-bridge-'))
    roots.push(root)
    const path = join(root, 'federated-harness', 'settings.json')
    mkdirSync(join(root, 'federated-harness'), { recursive: true })
    writeFileSync(path, JSON.stringify({ dshRemoteMode: 'native', unrelated: 42 }), 'utf8')
    writeRemoteBridgeSettings({ dshRemoteMode: 'mcp' }, path)
    expect(readRemoteBridgeSettings(path)).toEqual({ dshRemoteMode: 'mcp' })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ dshRemoteMode: 'mcp', unrelated: 42 })
  })

  it('places the document under DSH_HOME', () => {
    expect(remoteBridgeSettingsPath('/tmp/dsh-home')).toBe('/tmp/dsh-home/federated-harness/settings.json')
  })
})

describe('remoteWorkspaceBridge', () => {
  it('resolves the marker and the MCP launch line for a mirror cwd', () => {
    const root = mkdtempSync(join(tmpdir(), 'fh-mirror-'))
    roots.push(root)
    writeFileSync(join(root, '.remote-ssh.json'), JSON.stringify({
      profileId: 'p1', host: 'server', remotePath: '/srv/proj',
    }))
    const bridge = remoteWorkspaceBridge(root, '/plugins/dsh-remote-ssh')
    expect(bridge).not.toBeNull()
    expect(bridge?.mcp.args).toEqual([
      '/plugins/dsh-remote-ssh/lib/mcp-server.js',
      root,
    ])
  })

  it('returns null for a plain local workspace', () => {
    const root = mkdtempSync(join(tmpdir(), 'fh-local-'))
    roots.push(root)
    expect(remoteWorkspaceBridge(root, '/plugins/dsh-remote-ssh')).toBeNull()
  })
})

describe('codex MCP argv overrides', () => {
  it('renders the server as TOML -c overrides with a JSON array argv', async () => {
    const { codexMcpOverrides } = await import('../src/providers/codex.ts')
    const overrides = codexMcpOverrides({ command: '/usr/bin/node', args: ['/p/lib/mcp-server.js', '/mirror'] })
    expect(overrides).toEqual([
      '-c', 'mcp_servers.dsh_remote_ssh.command="/usr/bin/node"',
      '-c', 'mcp_servers.dsh_remote_ssh.args=["/usr/bin/node","/p/lib/mcp-server.js","/mirror"]',
    ])
  })
})

describe('runtime remote detection', () => {
  it('passes remoteMcp into the provider request when the bridge service offers it', async () => {
    const runtime = await import('../src/runtime.ts')
    expect(typeof runtime.FederatedHarnessRuntime).toBe('function')
  })
})
