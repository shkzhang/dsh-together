import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_REMOTE_BRIDGE_SETTINGS,
  readRemoteBridgeSettings,
  remoteMcpEnvironment,
  remoteBridgeSettingsPath,
  remoteWorkspaceBridge,
  seedSelectionFrom,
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
    expect(readRemoteBridgeSettings(path)).toEqual({ ...DEFAULT_REMOTE_BRIDGE_SETTINGS, dshRemoteMode: 'mcp' })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ dshRemoteMode: 'mcp', unrelated: 42 })
  })

  it('restores appearance overrides and ignores malformed settings records', () => {
    const root = mkdtempSync(join(tmpdir(), 'fh-bridge-'))
    roots.push(root)
    const path = join(root, 'settings.json')
    const appearance = { showQuota: false, quotaStyle: 'bar', pickerLayout: 'sidebar', runAnimation: 'spin' } as const
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', appearance }, path)
    expect(readRemoteBridgeSettings(path).appearance).toEqual(appearance)
    writeFileSync(path, JSON.stringify({ appearance: { ...appearance, pickerLayout: 'invalid' } }))
    expect(readRemoteBridgeSettings(path).appearance).toBeUndefined()
  })

  it('places the document under DSH_HOME', () => {
    expect(remoteBridgeSettingsPath('/tmp/dsh-home')).toBe(join('/tmp/dsh-home', 'federated-harness', 'settings.json'))
  })

  it('reads the unified system-prompt fragment and drops malformed records', () => {
    const root = mkdtempSync(join(tmpdir(), 'fh-bridge-'))
    roots.push(root)
    const path = join(root, 'settings.json')
    writeFileSync(path, JSON.stringify({
      dshRemoteMode: 'native',
      systemPromptAppend: { enabled: true, text: '默认使用中文交互。' },
    }), 'utf8')
    expect(readRemoteBridgeSettings(path).systemPromptAppend)
      .toEqual({ enabled: true, text: '默认使用中文交互。' })
    writeFileSync(path, JSON.stringify({
      dshRemoteMode: 'native',
      systemPromptAppend: { enabled: 'yes' },
    }), 'utf8')
    expect(readRemoteBridgeSettings(path).systemPromptAppend).toEqual(DEFAULT_REMOTE_BRIDGE_SETTINGS.systemPromptAppend)
  })
})

describe('remoteWorkspaceBridge', () => {
  it('only adds Electron Node mode when the host is Electron', () => {
    expect(remoteMcpEnvironment(undefined)).toBeUndefined()
    expect(remoteMcpEnvironment('40.0.0')).toEqual({ ELECTRON_RUN_AS_NODE: '1' })
  })

  it('resolves the marker and the MCP launch line for a mirror cwd', () => {
    const root = mkdtempSync(join(tmpdir(), 'fh-mirror-'))
    roots.push(root)
    writeFileSync(join(root, '.remote-ssh.json'), JSON.stringify({
      profileId: 'p1', host: 'server', remotePath: '/srv/proj',
    }))
    const bridge = remoteWorkspaceBridge(root, '/plugins/dsh-remote-ssh')
    expect(bridge).not.toBeNull()
    expect(bridge?.mcp.args).toEqual([
      join('/plugins/dsh-remote-ssh', 'lib', 'mcp-server.js'),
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
    const overrides = codexMcpOverrides('dsh_remote_ssh', { command: '/usr/bin/node', args: ['/p/lib/mcp-server.js', '/mirror'] })
    expect(overrides).toEqual([
      '-c', 'mcp_servers.dsh_remote_ssh.command="/usr/bin/node"',
      '-c', 'mcp_servers.dsh_remote_ssh.args=["/p/lib/mcp-server.js","/mirror"]',
    ])
  })

  it('carries Electron Node mode into the MCP server environment', async () => {
    const { codexMcpOverrides } = await import('../src/providers/codex.ts')
    expect(codexMcpOverrides('dsh_remote_ssh', {
      command: '/Applications/DSH Desktop Beta Helper',
      args: ['/p/lib/mcp-server.js', '/mirror'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })).toContain('mcp_servers.dsh_remote_ssh.env={"ELECTRON_RUN_AS_NODE"="1"}')
  })
})

describe('seedSelectionFrom', () => {
  const defaults = { harness: 'dsh' as const, mode: 'default' as const }

  it('seeds from the remembered last selection over the static defaults', () => {
    expect(seedSelectionFrom({
      dshRemoteMode: 'native',
      lastSelection: { harness: 'codex', mode: 'plan', model: 'gpt-6-astra', effort: 'high' },
    }, defaults)).toEqual({ harness: 'codex', mode: 'plan', model: 'gpt-6-astra', effort: 'high' })
  })

  it('falls back to the static defaults when remembering is off', () => {
    expect(seedSelectionFrom({
      dshRemoteMode: 'native',
      rememberSelection: false,
      lastSelection: { harness: 'codex', mode: 'plan', model: 'gpt-6-astra' },
    }, defaults)).toEqual(defaults)
  })

  it('fills a missing model from the per-harness panel default', () => {
    expect(seedSelectionFrom({
      dshRemoteMode: 'native',
      lastSelection: { harness: 'claude', mode: 'default' },
      defaults: { claude: { model: 'claude-first', effort: 'high' } },
    }, defaults)).toEqual({ harness: 'claude', mode: 'default', model: 'claude-first', effort: 'high' })
    expect(seedSelectionFrom({
      dshRemoteMode: 'native',
      defaults: { codex: { model: 'gpt-6-astra' } },
    }, defaults)).toEqual({ harness: 'dsh', mode: 'default' })
  })

  it('keeps a last-selection effort when the panel default has none', () => {
    expect(seedSelectionFrom({
      dshRemoteMode: 'native',
      lastSelection: { harness: 'claude', mode: 'default', effort: 'high' },
      defaults: { claude: { model: 'claude-first' } },
    }, defaults)).toEqual({ harness: 'claude', mode: 'default', model: 'claude-first', effort: 'high' })
  })
})

describe('lastSelection persistence', () => {
  it('round-trips a stored selection and drops a malformed one', () => {
    const root = mkdtempSync(join(tmpdir(), 'fh-bridge-'))
    roots.push(root)
    const path = join(root, 'federated-harness', 'settings.json')
    mkdirSync(join(root, 'federated-harness'), { recursive: true })
    writeFileSync(path, JSON.stringify({
      dshRemoteMode: 'native',
      rememberSelection: true,
      lastSelection: { harness: 'zcode', mode: 'plan', model: 'glm-5.3' },
    }), 'utf8')
    expect(readRemoteBridgeSettings(path)).toEqual({
      ...DEFAULT_REMOTE_BRIDGE_SETTINGS,
      rememberSelection: true,
      lastSelection: { harness: 'zcode', mode: 'plan', model: 'glm-5.3' },
    })
    writeFileSync(path, JSON.stringify({
      dshRemoteMode: 'native',
      lastSelection: { harness: 'not-a-harness', mode: 'plan' },
    }), 'utf8')
    expect(readRemoteBridgeSettings(path).lastSelection).toBeUndefined()
  })
})
