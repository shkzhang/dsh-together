/**
 * Unit tests for deterministic workspace-write and read-only permission gating,
 * including canonical path confinement against `..` traversal and symlink escapes.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  READ_ONLY_DENY_REASON,
  WORKSPACE_WRITE_OUTSIDE_DENY_REASON,
  WORKSPACE_WRITE_SPECIAL_DENY_REASON,
  evaluateWorkspacePermission,
  isPathInsideWorkspace,
} from '../src/workspace-permission.ts'
import {
  federatedBuiltinToolName,
  sharedDshToolName,
  sharedToolWireName,
  unwrapSharedToolWireName,
} from '../src/shared-tool-catalog.ts'
import type { HarnessPermission } from '../src/permissions.ts'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function makeTempWorkspace(): Promise<{ readonly workspace: string; readonly outside: string }> {
  const base = await mkdtemp(join(tmpdir(), 'dsh-ws-perm-'))
  tempDirs.push(base)
  const workspace = join(base, 'workspace')
  const outside = join(base, 'outside')
  await mkdir(workspace, { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(workspace, 'inside.txt'), 'ok', 'utf8')
  await writeFile(join(outside, 'secret.txt'), 'nope', 'utf8')
  await symlink(outside, join(workspace, 'escape-link'))
  return { workspace, outside }
}

function perm(overrides: Partial<HarnessPermission> = {}): HarnessPermission {
  return { sandbox: 'workspace-write', approval: 'ask', network: false, autoApprove: false, ...overrides }
}

describe('isPathInsideWorkspace', () => {
  it('allows workspace files and new nested files, while rejecting traversal, sibling prefixes, and symlink escapes', async () => {
    const { workspace, outside } = await makeTempWorkspace()
    expect(isPathInsideWorkspace('./inside.txt', workspace)).toBe(true)
    expect(isPathInsideWorkspace('new-dir/brand-new.ts', workspace)).toBe(true)
    expect(isPathInsideWorkspace(join(workspace, 'inside.txt'), workspace)).toBe(true)
    expect(isPathInsideWorkspace(workspace, workspace)).toBe(true)
    expect(isPathInsideWorkspace('..filename', workspace)).toBe(true)

    expect(isPathInsideWorkspace('../outside/secret.txt', workspace)).toBe(false)
    expect(isPathInsideWorkspace(join(outside, 'secret.txt'), workspace)).toBe(false)
    expect(isPathInsideWorkspace(`${workspace}-sibling/file.txt`, workspace)).toBe(false)
    expect(isPathInsideWorkspace('escape-link/secret.txt', workspace)).toBe(false)
    expect(isPathInsideWorkspace('escape-link/new-file.txt', workspace)).toBe(false)
    expect(isPathInsideWorkspace('', workspace)).toBe(false)
  })
})

describe('evaluateWorkspacePermission', () => {
  it('allows all tools in danger-full-access + approval: never', async () => {
    const { workspace, outside } = await makeTempWorkspace()
    const full = perm({ sandbox: 'danger-full-access', approval: 'never' })
    expect(evaluateWorkspacePermission({ permission: full, cwd: workspace, toolName: 'Bash', arguments: { command: 'rm -rf /' } }))
      .toEqual({ decision: 'allow' })
    expect(evaluateWorkspacePermission({ permission: full, cwd: workspace, toolName: 'Write', arguments: { file_path: join(outside, 'x') } }))
      .toEqual({ decision: 'allow' })
  })

  it('enforces read-only by allowing workspace reads and read-only DSH tools while directly denying writes and commands', async () => {
    const { workspace, outside } = await makeTempWorkspace()
    const readOnly = perm({ sandbox: 'read-only', approval: 'ask' })

    expect(evaluateWorkspacePermission({ permission: readOnly, cwd: workspace, toolName: 'Read', arguments: { file_path: './inside.txt' } }))
      .toEqual({ decision: 'allow' })
    expect(evaluateWorkspacePermission({ permission: readOnly, cwd: workspace, toolName: 'Glob', arguments: { pattern: '**/*.ts' } }))
      .toEqual({ decision: 'allow' })
    expect(evaluateWorkspacePermission({ permission: readOnly, cwd: workspace, toolName: 'mcp__dsh_federated__dsh_notes_read' }))
      .toEqual({ decision: 'allow' })

    expect(evaluateWorkspacePermission({ permission: readOnly, cwd: workspace, toolName: 'Edit', arguments: { file_path: './inside.txt' } }))
      .toEqual({ decision: 'deny', reason: READ_ONLY_DENY_REASON })
    expect(evaluateWorkspacePermission({ permission: readOnly, cwd: workspace, toolName: 'Bash', arguments: { command: 'ls' } }))
      .toEqual({ decision: 'deny', reason: READ_ONLY_DENY_REASON })
    expect(evaluateWorkspacePermission({ permission: readOnly, cwd: workspace, toolName: 'Read', arguments: { file_path: join(outside, 'secret.txt') } }))
      .toEqual({ decision: 'deny', reason: READ_ONLY_DENY_REASON })
  })

  it('auto-allows in-workspace edits in workspace-write and escalates outside edits and shell commands when approval is ask', async () => {
    const { workspace, outside } = await makeTempWorkspace()
    const interactive = perm({ sandbox: 'workspace-write', approval: 'ask' })

    expect(evaluateWorkspacePermission({ permission: interactive, cwd: workspace, toolName: 'Write', arguments: { file_path: 'src/new.ts' } }))
      .toEqual({ decision: 'allow' })
    expect(evaluateWorkspacePermission({ permission: interactive, cwd: workspace, toolName: 'Edit', kind: 'edit', locations: [{ path: './inside.txt' }] }))
      .toEqual({ decision: 'allow' })
    expect(evaluateWorkspacePermission({ permission: interactive, cwd: workspace, toolName: 'mcp__dsh-federated__dsh_context_read' }))
      .toEqual({ decision: 'allow' })

    // Symlink escape, outside path, missing path, and shell commands escalate to ask.
    expect(evaluateWorkspacePermission({ permission: interactive, cwd: workspace, toolName: 'Write', arguments: { file_path: 'escape-link/new.txt' } }))
      .toEqual({ decision: 'ask' })
    expect(evaluateWorkspacePermission({ permission: interactive, cwd: workspace, toolName: 'Write', arguments: { file_path: join(outside, 'new.txt') } }))
      .toEqual({ decision: 'ask' })
    expect(evaluateWorkspacePermission({ permission: interactive, cwd: workspace, toolName: 'Edit', arguments: {} }))
      .toEqual({ decision: 'ask' })
    expect(evaluateWorkspacePermission({ permission: interactive, cwd: workspace, toolName: 'Bash', arguments: { command: 'pnpm test' } }))
      .toEqual({ decision: 'ask' })
  })

  it('auto-allows in-workspace edits and directly denies outside edits and commands when workspace-write has approval: never', async () => {
    const { workspace, outside } = await makeTempWorkspace()
    const unattended = perm({ sandbox: 'workspace-write', approval: 'never' })

    expect(evaluateWorkspacePermission({ permission: unattended, cwd: workspace, toolName: 'Write', arguments: { file_path: './inside.txt' } }))
      .toEqual({ decision: 'allow' })
    expect(evaluateWorkspacePermission({ permission: unattended, cwd: workspace, toolName: 'Write', arguments: { file_path: join(outside, 'x.txt') } }))
      .toEqual({ decision: 'deny', reason: WORKSPACE_WRITE_OUTSIDE_DENY_REASON })
    expect(evaluateWorkspacePermission({ permission: unattended, cwd: workspace, toolName: 'Bash', arguments: { command: 'pnpm test' } }))
      .toEqual({ decision: 'deny', reason: WORKSPACE_WRITE_SPECIAL_DENY_REASON })
  })

  it('recognizes compact dt_/dm_ and legacy dsh_tool_ wire names across MCP server prefixes', async () => {
    const { workspace } = await makeTempWorkspace()
    const readOnly = perm({ sandbox: 'read-only', approval: 'ask' })

    expect(sharedToolWireName('read')).toBe('dt_read')
    expect(sharedToolWireName('mcp__paper_library__get_paper_page_image')).toBe('dm_paper_library__get_paper_page_image')
    expect(unwrapSharedToolWireName('dt_read')).toBe('read')
    expect(unwrapSharedToolWireName('dm_paper_library__get_paper_page_image')).toBe('mcp__paper_library__get_paper_page_image')
    expect(unwrapSharedToolWireName('dsh_tool_read')).toBe('read')
    expect(unwrapSharedToolWireName('dsh_tool_mcp__paper_library__get_paper_page_image')).toBe('mcp__paper_library__get_paper_page_image')

    expect(sharedDshToolName('codex', 'mcp__dsh__dt_read')).toBe('read')
    expect(sharedDshToolName('antigravity', 'mcp_dsh_dt_read')).toBe('read')
    expect(sharedDshToolName('antigravity', 'Run mcp_dsh_dm_paper_library__get_paper_page_image')).toBe('mcp__paper_library__get_paper_page_image')
    expect(sharedDshToolName('codex', 'mcp__dsh_federated__dt_read')).toBe('read')
    expect(sharedDshToolName('antigravity', 'mcp_dsh-federated_dt_read')).toBe('read')
    expect(sharedDshToolName('antigravity', 'mcp_dsh-federated_dm_paper_library__get_paper_page_image')).toBe('mcp__paper_library__get_paper_page_image')
    expect(sharedDshToolName('claude', 'mcp__dsh-federated__dsh_tool_read')).toBe('read')
    expect(sharedDshToolName('zcode', 'dt_read')).toBe('read')
    expect(federatedBuiltinToolName('Run mcp_dsh_dsh_session_query')).toBe('dsh_session_query')
    expect(federatedBuiltinToolName('Run mcp_dsh-federated_dsh_skill_read')).toBe('dsh_skill_read')
    expect(federatedBuiltinToolName('mcp__dsh__dsh_notes_read')).toBe('dsh_notes_read')
    expect(federatedBuiltinToolName('Run mcp_dsh_dt_read')).toBeUndefined()

    expect(evaluateWorkspacePermission({ permission: readOnly, cwd: workspace, toolName: 'mcp__dsh__dt_list_harness_models' }))
      .toEqual({ decision: 'allow' })
    expect(evaluateWorkspacePermission({ permission: readOnly, cwd: workspace, toolName: 'mcp_dsh_dt_list_team_members' }))
      .toEqual({ decision: 'allow' })
    expect(evaluateWorkspacePermission({ permission: readOnly, cwd: workspace, toolName: 'mcp__dsh__dt_job_status' }))
      .toEqual({ decision: 'allow' })
    expect(evaluateWorkspacePermission({ permission: readOnly, cwd: workspace, toolName: 'Run mcp_dsh_dsh_session_query' }))
      .toEqual({ decision: 'allow' })
    expect(evaluateWorkspacePermission({ permission: readOnly, cwd: workspace, toolName: 'mcp_dsh-federated_dt_list_team_members' }))
      .toEqual({ decision: 'allow' })
    expect(evaluateWorkspacePermission({ permission: readOnly, cwd: workspace, toolName: 'mcp__dsh_federated__dt_job_status' }))
      .toEqual({ decision: 'allow' })
    expect(evaluateWorkspacePermission({ permission: readOnly, cwd: workspace, toolName: 'mcp__dsh_federated__dsh_tool_list_team_members' }))
      .toEqual({ decision: 'allow' })
    expect(evaluateWorkspacePermission({ permission: readOnly, cwd: workspace, toolName: 'mcp_dsh-federated_dsh_session_query' }))
      .toEqual({ decision: 'allow' })
  })
})
