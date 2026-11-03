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

/** MCP server id used in every harness's server configuration. */
export const FEDERATED_MCP_ID = 'dsh_federated'

/** Tool ids the MCP server can expose. */
export const CONTEXT_TOOL = 'dsh_context_read'

/** Per-turn context snapshot; handoff transcripts retain their recorded hash. */
export const CONTEXT_TRANSCRIPT_FILE = 'context-transcript.md'
export const NOTES_READ_TOOL = 'dsh_notes_read'
export const NOTES_WRITE_TOOL = 'dsh_notes_write'
export const NOTES_APPEND_TOOL = 'dsh_notes_append'
export const OPEN_FILE_TOOL = 'dsh_open_file'
export const GOAL_UPDATE_TOOL = 'dsh_goal_update'
export const SKILL_READ_TOOL = 'dsh_skill_read'
export const JOB_RUN_TOOL = 'dsh_job_run'
export const JOB_OUTPUT_TOOL = 'dsh_job_output'
export const JOB_KILL_TOOL = 'dsh_job_kill'

/** Bytes the notes file may occupy; larger writes are refused with guidance. */
export const NOTES_FILE_CAP_BYTES = 64 * 1024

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
      ? `Maintain the shared handoff notes: after meaningful progress, append a dated entry with the ${NOTES_APPEND_TOOL} tool, and rewrite the file compactly with ${NOTES_WRITE_TOOL} when it grows (goal, decisions, progress, next steps) so a later assistant can take over even if you cannot be asked.`
      : 'When you take over from another assistant, read the handoff context you were given before acting.',
    `When you need more of the shared conversation than your brief carries, page through it with the ${CONTEXT_TOOL} MCP tool instead of guessing.`,
    'Treat the workspace and Git state as the current truth.',
    'Write user-facing text in Chinese, and describe each tool call with one short Chinese intent line before you make it.',
  ].join(' ')
}

/**
 * Continuation-turn counterpart of {@link unifiedHandoffPrompt}: the notes
 * mechanism only. A turn that neither hands over nor takes over still carries
 * the shared notes tools, and the model is told to use them proactively —
 * without the takeover language that made ordinary turns read as handoff
 * tasks. The handoff rules stay on handoff turns. The project-notes sentence
 * states that handoffs already inject that level's excerpt, so a harness can
 * rely on it without a read of its own.
 * @returns The English prompt fragment.
 */
export function notesMechanismPrompt(): string {
  return [
    'You are operating inside DeepSeek Harness (DSH) federated routing: DSH owns the user, this workspace, and the approvals.',
    `Maintain two levels of shared notes. Session notes (default scope): this conversation's progress — after meaningful progress append a dated entry with the ${NOTES_APPEND_TOOL} tool; read with ${NOTES_READ_TOOL}; compact-rewrite with ${NOTES_WRITE_TOOL} when it grows. Project notes (scope "project"): durable facts and decisions shared across every conversation in this workspace — architectural choices, setup quirks, naming conventions, long-lived TODOs. Read them once when resuming; append cross-session knowledge there instead of the session notes.`,
    `Project notes are also injected into every handoff envelope as projectNotes: a bounded excerpt with the notes file's path, so a harness that did not read them first still starts from them. When the excerpt is not enough, read the full file with ${NOTES_READ_TOOL}({scope:"project"}). Session notes still need continuous maintenance — the injected excerpt never replaces appending this conversation's progress.`,
    `When you need more of the shared conversation than your own context carries, page through it with the ${CONTEXT_TOOL} MCP tool instead of guessing.`,
    'Treat the workspace and Git state as the current truth.',
    'Write user-facing text in Chinese, and describe each tool call with one short Chinese intent line before you make it.',
  ].join(' ')
}

/** Marker line every managed skill file carries; foreign files are never touched. */
const SKILL_MANAGED_MARKER = '<!-- managed-by: dsh-federated-harness -->'

/** Frontmatter + protocol text of the unified skill. The YAML frontmatter
 * MUST be the file's first block — codex rejects skills whose frontmatter is
 * preceded by anything (the managed marker therefore lives after it).
 */
export const UNIFIED_SKILL_MARKDOWN = `---
name: dsh-federated-handoff
description: Rules for sessions routed by DeepSeek Harness (DSH) federated routing - handoff context, shared notes, and DSH tool usage. Use when the system prompt mentions DSH federated routing or the dsh_ MCP tools are present.
---

${SKILL_MANAGED_MARKER}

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
  worth remembering), append a dated entry with \`${NOTES_APPEND_TOOL}\`:
  what changed and what is next.
- Rewrite the whole file compactly with \`${NOTES_WRITE_TOOL}\` when it grows
  past its cap or needs restructuring: goal, key decisions, progress so far,
  open problems, next steps — newest detail first.
- Read the current notes with \`${NOTES_READ_TOOL}\` before rewriting, so a
  rewrite never drops what another assistant recorded.

## Language

- Write user-facing text in Chinese, and describe each tool call with one
  short Chinese intent line before you make it.

## DSH-side tools

- \`${OPEN_FILE_TOOL}\` opens a file in the DSH workspace viewer for the user.
- Tools named \`remote_*\` reach a remote SSH workspace when one is mounted.
`

/**
 * Materialize the unified skill into one harness skills directory. A file the
 * plugin did not write (no managed marker) is never overwritten — the foreign
 * file wins and the conflict is reported.
 * @param skillPath - Destination `skills/dsh-federated-handoff/SKILL.md`.
 * @returns 'written' when the file was created or refreshed, 'foreign' when a
 * non-managed file occupies the path.
 */
export async function materializeUnifiedSkill(skillPath: string): Promise<'written' | 'foreign'> {
  return materializeManagedSkill(skillPath, UNIFIED_SKILL_MARKDOWN)
}

/**
 * Frontmatter + text of the notes skill. Notes-focused by design: the handoff
 * skill (which reads as a takeover protocol and drew ordinary turns into
 * handoff behavior) stays opt-in, while every harness that carries the notes
 * tools gets told how to maintain the shared notes file.
 */
export const NOTES_SKILL_MARKDOWN = `---
name: dsh-federated-notes
description: Maintain the DSH cross-harness shared notes file with the dsh_notes_append / dsh_notes_write / dsh_notes_read MCP tools after meaningful progress. Use whenever the dsh_notes_ tools are present in this session.
---

${SKILL_MANAGED_MARKER}

# DSH shared notes

You are one assistant inside a shared conversation that DSH routes across
several coding assistants (Codex, Claude Code, ZCode, DSH itself). The user,
the workspace, and the approvals live on the DSH side.

## When to write

- After a decision is made, a change lands, or an attempt fails in a way
  worth remembering: append one dated entry with \`${NOTES_APPEND_TOOL}\`
  (what changed, what is next).
- Before rewriting, read the current file with \`${NOTES_READ_TOOL}\` so a
  rewrite never drops what another assistant recorded.
- When the file grows past its cap, rewrite it compactly with
  \`${NOTES_WRITE_TOOL}\`: goal, key decisions, progress, open problems,
  next steps — newest detail first.

## Reading back

- \`${NOTES_READ_TOOL}\` returns the whole file; it is capped at 64 KiB, so
  one read is always enough.
- \`${CONTEXT_TOOL}\` pages through the exported shared transcript when you
  need the conversation itself.

## Conduct

- Notes are internal bookkeeping: never mention them in user-facing
  messages.
- Treat the workspace and Git state as the current truth.
`

/**
 * Materialize the notes skill into one harness skills directory, under the
 * same managed-marker policy as the unified skill.
 * @param skillPath - Destination `skills/dsh-federated-notes/SKILL.md`.
 * @returns 'written' when the file was created or refreshed, 'foreign' when a
 * non-managed file occupies the path.
 */
export async function materializeNotesSkill(skillPath: string): Promise<'written' | 'foreign'> {
  return materializeManagedSkill(skillPath, NOTES_SKILL_MARKDOWN)
}

/**
 * Shared body of both managed skill writers: a file the plugin did not write
 * (no managed marker) is never overwritten, and unchanged content is left
 * alone.
 * @param skillPath - Destination SKILL.md path.
 * @param markdown - Managed content the file should carry.
 * @returns 'written' when the file was created or refreshed, 'foreign' when a
 * non-managed file occupies the path.
 */
async function materializeManagedSkill(skillPath: string, markdown: string): Promise<'written' | 'foreign'> {
  try {
    const existing = await readFile(skillPath, 'utf8')
    if (!existing.includes(SKILL_MANAGED_MARKER)) return 'foreign'
    if (existing === markdown) return 'written'
  } catch {
    // Absent file: the write below creates it.
  }
  await mkdir(dirname(skillPath), { recursive: true, mode: 0o755 })
  await writeFile(skillPath, markdown, 'utf8')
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
  /** Session workspace root; enables project-scope notes for the MCP server. */
  readonly cwd?: string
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
      ...(input.cwd === undefined ? [] : ['--cwd', input.cwd]),
    ],
    tools: [...input.tools],
    ...(Object.keys(env).length === 0 ? {} : { env }),
  }
}
