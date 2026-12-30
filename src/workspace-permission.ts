/**
 * Deterministic, zero-LLM workspace permission gate shared by external Harness
 * adapters that do not enforce OS-level workspace sandboxing on every call.
 *
 * Policy summary:
 * - `danger-full-access` + `approval: 'never'`: allows every tool call.
 * - `read-only`: allows read-only operations inside the workspace and read-only
 *   DSH bridge tools; directly denies writes, commands, and other side effects
 *   with a clear reason instead of prompting the user.
 * - `workspace-write`: automatically allows strictly in-workspace file reads
 *   and writes (verified against canonical paths to block `..` traversal and
 *   symlink escapes) plus read-only DSH bridge tools; escalates out-of-workspace
 *   operations, shell commands, and special tools to user approval when
 *   `approval !== 'never'`, or directly denies them when `approval === 'never'`.
 * @module dsh-federated-harness/workspace-permission
 */

import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { HarnessPermission } from './permissions.ts'
import { unwrapFederatedProxyCall } from './tool-exposure.ts'

/** Facts one adapter supplies when asking the deterministic permission gate. */
export interface WorkspacePermissionInput {
  /** Active DSH permission snapshot for the turn. */
  readonly permission: HarnessPermission
  /** Canonical workspace root the turn operates inside. */
  readonly cwd: string
  /** Normalized or product tool name. */
  readonly toolName: string
  /** Optional raw ACP title when distinct from `toolName`. */
  readonly title?: string
  /** Optional ACP standard tool kind (`read`, `edit`, `execute`, ...). */
  readonly kind?: string
  /** Structured tool input / arguments. */
  readonly arguments?: unknown
  /** Optional ACP file locations attached to the tool call. */
  readonly locations?: readonly { readonly path: string }[]
  /** Optional ACP content blocks (for diff paths). */
  readonly content?: readonly unknown[]
}

/** Deterministic verdict from the workspace permission gate. */
export type WorkspacePermissionVerdict =
  | { readonly decision: 'allow' }
  | { readonly decision: 'ask' }
  | { readonly decision: 'deny'; readonly reason: string }

/** Denial message returned to the model when a read-only turn attempts a restricted tool. */
export const READ_ONLY_DENY_REASON =
  'Current session is in read-only mode. File modifications, commands, and side-effect tools are not allowed. Ask the user to switch permissions if changes are needed.'

/** Denial message returned when an unattended workspace-write turn targets outside the workspace. */
export const WORKSPACE_WRITE_OUTSIDE_DENY_REASON =
  'Current session is in workspace-write mode without approval prompts. Only file operations strictly inside the workspace are allowed automatically; ask the user to change permissions if access outside the workspace is required.'

/** Denial message returned when an unattended workspace-write turn attempts a command or special tool. */
export const WORKSPACE_WRITE_SPECIAL_DENY_REASON =
  'Current session is in workspace-write mode without approval prompts. Only in-workspace file operations are allowed automatically; ask the user to change permissions if shell commands or special tools are required.'

const READ_ONLY_DSH_TOOLS = new Set<string>([
  'dsh_notes_read',
  'dsh_context_read',
  'dsh_skill_read',
  'dsh_session_query',
  'dsh_tool_search',
  'list_harness_models',
  'list_team_members',
  'get_team_member_template',
  'get_team_member_output',
  'list_agents',
  'team_task_list',
  'team_task_get',
  'get_goal_plus',
  'job_status',
  'job_list',
])

const READ_TOOLS = new Set<string>([
  'read',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'ls',
  'glob',
  'find_by_name',
  'grep',
  'grep_search',
  'ripgrep',
  'search',
  'codebase_search',
  'file_search',
  'directory_tree',
  'read_many_files',
])

const WRITE_TOOLS = new Set<string>([
  'edit',
  'write',
  'multiedit',
  'multi_edit',
  'notebookedit',
  'notebook_edit',
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'str_replace_editor',
  'insert_edit_into_file',
  'file_write',
  'file_edit',
])

const SINGLE_PATH_KEYS: readonly string[] = [
  'file_path',
  'filePath',
  'path',
  'Path',
  'target_file',
  'TargetFile',
  'target_path',
  'targetPath',
  'notebook_path',
  'notebookPath',
  'directory',
  'Directory',
  'dir',
  'SearchPath',
  'search_path',
  'SearchDirectory',
  'AbsolutePath',
  'absolute_path',
  'source',
  'destination',
  'from',
  'to',
  'old_path',
  'new_path',
  'oldPath',
  'newPath',
]

const ARRAY_PATH_KEYS: readonly string[] = [
  'paths',
  'files',
  'file_paths',
  'filePaths',
]

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function canonicalizePath(target: string): string {
  const absolute = resolve(target)
  const tail: string[] = []
  let probe = absolute
  while (true) {
    try {
      const real = realpathSync(probe)
      return tail.length === 0 ? real : resolve(real, ...tail.reverse())
    } catch {
      const parent = dirname(probe)
      if (parent === probe) return absolute
      tail.push(probe.slice(parent.endsWith(sep) ? parent.length : parent.length + 1))
      probe = parent
    }
  }
}

/**
 * Determine whether `rawPath` resolves strictly inside `cwd`, resolving symlinks
 * along the existing ancestor chain so `..` traversal and symlink escapes fail closed.
 * @param rawPath - relative or absolute path supplied by a tool call.
 * @param cwd - workspace root directory.
 * @returns true only when the canonical target is `cwd` or a descendant of `cwd`.
 */
export function isPathInsideWorkspace(rawPath: string, cwd: string): boolean {
  const trimmed = rawPath.trim()
  if (trimmed === '' || trimmed.includes('\0') || cwd.trim() === '') return false
  const root = canonicalizePath(cwd)
  const target = canonicalizePath(resolve(cwd, trimmed))
  const normalizedRoot = process.platform === 'win32' ? root.toLowerCase() : root
  const normalizedTarget = process.platform === 'win32' ? target.toLowerCase() : target
  const rel = relative(normalizedRoot, normalizedTarget)
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel)
}

function normalizeBridgeToolName(raw: string): string {
  let name = raw.trim().toLowerCase()
  name = name.replace(/^(?:run\s+|mcp:\s*|using\s+|dsh[-_]federated:\s*|dsh:\s*)/u, '')
  name = name.replace(/^mcp__dsh(?:[-_]federated)?__/u, '')
  name = name.replace(/^mcp_dsh(?:[-_]federated)?_/u, '')
  name = name.replace(/^dsh(?:[-_]federated)?__/u, '')
  if (READ_ONLY_DSH_TOOLS.has(name)) return name
  if (name.startsWith('dm_') && name.length > 3) name = `mcp__${name.slice(3)}`
  else name = name.replace(/^(?:dsh_tool_|dt_)/u, '')
  return name.trim()
}

function isReadOnlyDshTool(toolName: string, title?: string): boolean {
  if (READ_ONLY_DSH_TOOLS.has(normalizeBridgeToolName(toolName))) return true
  if (title !== undefined && READ_ONLY_DSH_TOOLS.has(normalizeBridgeToolName(title))) return true
  return false
}

function extractTargetPaths(input: WorkspacePermissionInput): readonly string[] {
  const paths: string[] = []
  const push = (value: unknown) => {
    if (typeof value === 'string' && value.trim() !== '') paths.push(value.trim())
  }
  if (Array.isArray(input.locations)) {
    for (const location of input.locations) push(location.path)
  }
  if (Array.isArray(input.content)) {
    for (const item of input.content) {
      const entry = asRecord(item)
      if (entry?.type === 'diff') push(entry.path)
    }
  }
  const args = asRecord(input.arguments)
  if (args !== undefined) {
    for (const key of SINGLE_PATH_KEYS) push(args[key])
    for (const key of ARRAY_PATH_KEYS) {
      const list = args[key]
      if (Array.isArray(list)) for (const item of list) push(item)
    }
  }
  return paths
}

type ToolCategory = 'read' | 'write' | 'special'

function classifyTool(toolName: string, title: string | undefined, kind: string | undefined): ToolCategory {
  switch (kind) {
    case 'read':
    case 'search':
    case 'think':
      return 'read'
    case 'edit':
    case 'delete':
    case 'move':
      return 'write'
    case 'execute':
    case 'fetch':
    case 'switch_mode':
      return 'special'
    default:
  }
  const candidates = [toolName, title]
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
    .map(value => value.trim().toLowerCase())
  for (const name of candidates) {
    if (READ_TOOLS.has(name)) return 'read'
    if (WRITE_TOOLS.has(name)) return 'write'
  }
  return 'special'
}

/**
 * Evaluate a single external tool permission request against the active DSH
 * permission snapshot without invoking an LLM or showing redundant prompts.
 * @param input - tool metadata, arguments, workspace root, and DSH permission snapshot.
 * @returns deterministic `allow`, `deny` (with model-facing reason), or `ask`.
 */
export function evaluateWorkspacePermission(input: WorkspacePermissionInput): WorkspacePermissionVerdict {
  const { permission, cwd } = input
  if (permission.sandbox === 'danger-full-access' && permission.approval === 'never') {
    return { decision: 'allow' }
  }
  const unwrapped = unwrapFederatedProxyCall(input.toolName, input.arguments)
    ?? unwrapFederatedProxyCall(input.title, input.arguments)
  const effective: WorkspacePermissionInput = unwrapped === undefined
    ? input
    : {
        permission: input.permission,
        cwd: input.cwd,
        toolName: unwrapped.name,
        arguments: unwrapped.arguments,
        ...(input.locations === undefined ? {} : { locations: input.locations }),
        ...(input.content === undefined ? {} : { content: input.content }),
      }
  if (isReadOnlyDshTool(effective.toolName, effective.title)) {
    return { decision: 'allow' }
  }

  const category = classifyTool(effective.toolName, effective.title, effective.kind)
  const paths = extractTargetPaths(effective)
  const allInside = paths.every(target => isPathInsideWorkspace(target, cwd))

  if (permission.sandbox === 'read-only') {
    if (category === 'read' && (paths.length === 0 || allInside)) {
      return { decision: 'allow' }
    }
    return { decision: 'deny', reason: READ_ONLY_DENY_REASON }
  }

  if (permission.sandbox === 'workspace-write') {
    if (category === 'read' && (paths.length === 0 || allInside)) {
      return { decision: 'allow' }
    }
    if (category === 'write' && paths.length > 0 && allInside) {
      return { decision: 'allow' }
    }
    if (permission.approval === 'never') {
      return {
        decision: 'deny',
        reason: category === 'write' || (category === 'read' && paths.length > 0)
          ? WORKSPACE_WRITE_OUTSIDE_DENY_REASON
          : WORKSPACE_WRITE_SPECIAL_DENY_REASON,
      }
    }
    return { decision: 'ask' }
  }

  return permission.approval === 'never'
    ? { decision: 'allow' }
    : { decision: 'ask' }
}
