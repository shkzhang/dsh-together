/**
 * Remote-workspace settings and the third-party MCP injection seam.
 *
 * One JSON document under `$DSH_HOME/federated-harness/settings.json` chooses
 * how remote SSH workspaces reach every harness:
 * - `native` (方案1): DSH sessions keep dsh-remote-ssh's own `remote_ssh_*`
 *   tool mapping.
 * - `mcp` (方案2): DSH sessions switch to the unified MCP tool surface
 *   (`remote_exec` & co), matching what third-party harnesses always see.
 *
 * Third-party providers (codex / claude / zcode) are ALWAYS injected with the
 * dsh-remote-ssh MCP server when the turn's workspace is a remote mirror —
 * that part is not a setting.
 * @module dsh-federated-harness/remote-bridge
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Default model/effort a harness starts with when a session picks it. */
export interface HarnessDefaults {
  readonly model?: string
  readonly effort?: string
}

/** The stored settings shape; unknown fields survive a round-trip. */
export interface RemoteBridgeSettings {
  /** How DSH's own sessions operate remote workspaces. */
  dshRemoteMode: 'native' | 'mcp'
  /** Product adapters the runtime should leave unregistered (host reload applies). */
  readonly disabled?: Readonly<Record<string, boolean>>
  /** Per-harness starting model/effort (host reload applies). */
  readonly defaults?: Readonly<Record<string, HarnessDefaults>>
}

export const DEFAULT_REMOTE_BRIDGE_SETTINGS: RemoteBridgeSettings = { dshRemoteMode: 'native' }

/** Marker file dsh-remote-ssh leaves in every mirror workspace. */
export interface RemoteSshMarker {
  readonly profileId?: string
  readonly host?: string
  readonly port?: number
  readonly user?: string
  readonly keyPath?: string
  readonly proxyJump?: string
  readonly remotePath?: string
}

/** Absolute path of the settings document. */
export function remoteBridgeSettingsPath(dshHome?: string): string {
  const root = dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(root, 'federated-harness', 'settings.json')
}

/** Read the settings, filling defaults for absent or corrupt fields. */
export function readRemoteBridgeSettings(path: string = remoteBridgeSettingsPath()): RemoteBridgeSettings {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return { ...DEFAULT_REMOTE_BRIDGE_SETTINGS }
    const mode = (parsed as { dshRemoteMode?: unknown }).dshRemoteMode
    return {
      dshRemoteMode: mode === 'mcp' ? 'mcp' : 'native',
      ...(typeof (parsed as { disabled?: unknown }).disabled === 'object' && (parsed as { disabled: object }).disabled !== null
        ? { disabled: (parsed as { disabled: Record<string, boolean> }).disabled }
        : {}),
      ...(typeof (parsed as { defaults?: unknown }).defaults === 'object' && (parsed as { defaults: object }).defaults !== null
        ? { defaults: (parsed as { defaults: Record<string, HarnessDefaults> }).defaults }
        : {}),
    }
  } catch {
    return { ...DEFAULT_REMOTE_BRIDGE_SETTINGS }
  }
}

/** Persist the settings (creating the directory on demand). */
export function writeRemoteBridgeSettings(settings: RemoteBridgeSettings, path: string = remoteBridgeSettingsPath()): void {
  const merged: RemoteBridgeSettings & Record<string, unknown> = { ...readRawDocument(path), ...settings }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
}

function readRawDocument(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? { ...(parsed as Record<string, unknown>) } : {}
  } catch {
    return {}
  }
}

/** The MCP server launch dsh-remote-ssh exposes for a mirror workspace. */
export interface RemoteMcpCommand {
  readonly command: string
  readonly args: readonly string[]
}

/** Resolve the marker + server command for a workspace cwd, or null when local. */
export function remoteWorkspaceBridge(cwd: string, pluginRoot: string): RemoteSshMarker & { mcp: RemoteMcpCommand } | null {
  try {
    const markerPath = join(cwd, '.remote-ssh.json')
    if (!existsSync(markerPath)) return null
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as RemoteSshMarker
    return {
      ...marker,
      mcp: { command: process.execPath, args: [join(pluginRoot, 'lib', 'mcp-server.js'), cwd] },
    }
  } catch {
    return null
  }
}
