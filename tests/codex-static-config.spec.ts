import { chmod, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensureStaticMcpConfig } from '../src/providers/codex.ts'

describe('static Codex MCP config', () => {
  let root: string
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'together-codex-config-')) })
  afterEach(async () => {
    await chmod(join(root, 'home'), 0o700).catch(() => {})
    await rm(root, { recursive: true, force: true })
  })

  it('adds the managed block once and keeps the user settings', async () => {
    const home = join(root, 'home')
    await mkdir(home)
    await writeFile(join(home, 'config.toml'), 'model = "gpt-6.2-sol"\n')
    ensureStaticMcpConfig(home, join(root, 'sessions'))
    const first = await readFile(join(home, 'config.toml'), 'utf8')
    expect(first.startsWith('model = "gpt-6.2-sol"\n')).toBe(true)
    expect(first).toContain('[mcp_servers.dsh_federated]')
    ensureStaticMcpConfig(home, join(root, 'sessions'))
    expect(await readFile(join(home, 'config.toml'), 'utf8')).toBe(first)
  })

  it('leaves an unreadable config untouched and does not fail on a read-only directory', async () => {
    const home = join(root, 'home')
    await mkdir(home)
    await mkdir(join(home, 'config.toml'))
    expect(() => ensureStaticMcpConfig(home, join(root, 'sessions'))).not.toThrow()
    await rm(join(home, 'config.toml'), { recursive: true })
    await chmod(home, 0o500)
    expect(() => ensureStaticMcpConfig(home, join(root, 'sessions'))).not.toThrow()
  })

  it('updates the target of a symlinked config without replacing the link', async () => {
    const home = join(root, 'home')
    await mkdir(home)
    await writeFile(join(root, 'real.toml'), 'approval_policy = "never"\n')
    await symlink(join(root, 'real.toml'), join(home, 'config.toml'))
    ensureStaticMcpConfig(home, join(root, 'sessions'))
    expect(await readlink(join(home, 'config.toml'))).toBe(join(root, 'real.toml'))
    expect(await readFile(join(root, 'real.toml'), 'utf8')).toContain('[mcp_servers.dsh_federated]')
  })
})
