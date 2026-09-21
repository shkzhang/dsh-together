/**
 * Host side of the federated MCP surface: the unified prompt injected at the
 * start of every external conversation, the unified skill materialized into
 * each harness's own skills directory, the launch line of the stdio MCP
 * server (`lib/federated-mcp.js`), and the shareable DSH tool catalog.
 *
 * The MCP server is the read channel and the notes carrier of the handoff:
 * `dsh_context_read` pages through the exported transcript, `dsh_notes_*`
 * maintain the cross-harness notes file, and the shared tools (for example
 * `dsh_open_file`) let the external harness drive DSH itself. Injection is
 * mode-driven: notes/minimal (and auto) carry the handoff tools, summary
 * does not unless a shared tool is enabled — the settings page mirrors that
 * coupling and refuses to decouple it by hand.
 * @module dsh-federated-harness/federated-mcp
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { HandoffMode } from './handoff-v2.ts'

/** MCP server id used in every harness's server configuration. */
export const FEDERATED_MCP_ID = 'dsh_federated'

/** Tool ids the MCP server can expose. */
export const CONTEXT_TOOL = 'dsh_context_read'
export const NOTES_READ_TOOL = 'dsh_notes_read'
export const NOTES_WRITE_TOOL = 'dsh_notes_write'
export const OPEN_FILE_TOOL = 'dsh_open_file'

/** One shareable DSH tool row the settings page offers. */
export interface SharedDshTool {
  readonly id: string
  /** Default enablement; the settings document is the live truth. */
  readonly defaultEnabled: boolean
}

/** Tools a third-party harness may drive inside DSH. */
export const SHARED_DSH_TOOLS: readonly SharedDshTool[] = [
  { id: OPEN_FILE_TOOL, defaultEnabled: false },
]

/** Bytes the notes file may occupy; larger writes are refused with guidance. */
export const NOTES_FILE_CAP_BYTES = 64 * 1024

/** Whether a handoff mode carries the federated MCP server's handoff tools. */
export function modeInjectsHandoffTools(mode: HandoffMode): boolean {
  return mode === 'auto' || mode === 'notes' || mode === 'minimal'
}

/**
 * Unified system-prompt fragment injected at the start of every external
 * conversation. Short by design — it states the operating rules and points at
 * the tools; the skill file carries the longer protocol text.
 * @param notes - Whether the notes tools are on this conversation's harness.
 * @returns The English prompt fragment.
 */
export function unifiedHandoffPrompt(notes: boolean): string {
  return [
    'You are operating inside DeepSeek Harness (DSH) federated routing: DSH owns the user, this workspace, and the approvals; your native session is one leg of one shared conversation that may continue on another assistant.',
    notes
      ? `Maintain the shared handoff notes: after meaningful progress, update them with the ${NOTES_WRITE_TOOL} tool (goal, decisions, progress, next steps) so a later assistant can take over even if you cannot be asked.`
      : 'When you take over from another assistant, read the handoff context you were given before acting.',
    `When you need more of the shared conversation than your brief carries, page through it with the ${CONTEXT_TOOL} MCP tool instead of guessing.`,
    'Treat the workspace and Git state as the current truth.',
  ].join(' ')
}

/** Marker line every managed skill file carries; foreign files are never touched. */
const SKILL_MANAGED_MARKER = '<!-- managed-by: dsh-federated-harness -->'

/** Frontmatter + protocol text of the unified skill. */
export const UNIFIED_SKILL_MARKDOWN = `${SKILL_MANAGED_MARKER}
---
name: dsh-federated-handoff
description: Rules for sessions routed by DeepSeek Harness (DSH) federated routing - handoff context, shared notes, and DSH tool usage. Use when the system prompt mentions DSH federated routing or the dsh_ MCP tools are present.
---

# DSH federated handoff

You are one assistant inside a shared conversation that DSH routes across
several coding assistants (Codex, Claude Code, ZCode, DSH itself). The user,
the workspace, and the approvals live on the DSH side.

## Taking over

- Start from the handoff brief you were given; page the exported shared
  transcript with \`${CONTEXT_TOOL}\` when the brief is not enough.
- The workspace and Git state are the current truth: verify before acting on
  conversation claims that may lag.

## Handing over and continuity

- After meaningful progress (a decision, a landed change, a failed attempt
  worth remembering), update the shared notes with \`${NOTES_WRITE_TOOL}\`:
  goal, key decisions, progress so far, open problems, next steps.
- Keep the notes file within its size cap: rewrite it compactly, newest
  detail first, instead of appending forever.

## DSH-side tools

- \`${OPEN_FILE_TOOL}\` opens a file in the DSH workspace viewer for the user.
- Tools named \`remote_*\` reach a remote SSH workspace when one is mounted.
`

/**
 * Materialize the unified skill into one harness skills directory. A file the
 * plugin did not write (no managed marker) is never overwritten — the foreign
 * skill wins and the conflict is reported.
 * @param skillPath - Destination `skills/dsh-federated-handoff/SKILL.md`.
 * @returns 'written' when the file was created or refreshed, 'foreign' when a
 * non-managed file occupies the path.
 */
export async function materializeUnifiedSkill(skillPath: string): Promise<'written' | 'foreign'> {
  try {
    const existing = await readFile(skillPath, 'utf8')
    if (!existing.includes(SKILL_MANAGED_MARKER)) return 'foreign'
    if (existing === UNIFIED_SKILL_MARKDOWN) return 'written'
  } catch {
    // Absent file: the write below creates it.
  }
  await mkdir(dirname(skillPath), { recursive: true, mode: 0o755 })
  await writeFile(skillPath, UNIFIED_SKILL_MARKDOWN, 'utf8')
  return 'written'
}

/** Launch line of the federated MCP server for one external turn. */
export interface FederatedMcpLaunch {
  readonly command: string
  readonly args: readonly string[]
  /** Environment entries required by the launch command. */
  readonly env?: Readonly<Record<string, string>>
  /** Tool ids the server exposes this turn. */
  readonly tools: readonly string[]
}

/**
 * Resolve the launch line of the federated MCP server.
 * @param input - Session facts the server needs on its command line.
 * @returns The launch line, or undefined when no tool is enabled.
 */
export function federatedMcpLaunch(input: {
  readonly handoffDirectory: string
  readonly sessionId: string
  readonly tools: readonly string[]
  /** Web origin the shared tools call back into; absent disables them. */
  readonly httpOrigin?: string
  /** Electron hosts need Node mode for the child. */
  readonly electron?: boolean
}): FederatedMcpLaunch | undefined {
  if (input.tools.length === 0) return undefined
  const script = join(dirname(fileURLToPath(import.meta.url)), 'federated-mcp.js')
  const env: Record<string, string> = {}
  if (input.httpOrigin !== undefined) env.DSH_FEDERATED_HTTP = input.httpOrigin
  if (input.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return {
    command: process.execPath,
    args: [
      script,
      '--handoff', input.handoffDirectory,
      '--session', input.sessionId,
      '--tools', input.tools.join(','),
    ],
    tools: [...input.tools],
    ...(Object.keys(env).length === 0 ? {} : { env }),
  }
}
