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
import { TOOL_CALL_TOOL, TOOL_SEARCH_TOOL, type ToolExposureMode } from './tool-exposure.ts'

export { TOOL_CALL_TOOL, TOOL_SEARCH_TOOL }

/** MCP server id used in every harness's server configuration. */
export const FEDERATED_MCP_ID = 'dsh'

/** Legacy MCP server ids kept readable for older sessions, approvals, and static configs. */
export const LEGACY_FEDERATED_MCP_IDS = ['dsh_federated', 'dsh-federated'] as const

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
      ? `Load dsh-federated-notes before substantive work and maintain a compact session checkpoint; promote only verified reusable facts to project notes. Load dsh-team-members before authorized delegation.`
      : 'When you take over from another assistant, read the handoff context you were given before acting.',
    `When you need more of the shared conversation than your brief carries, page through it with the ${CONTEXT_TOOL} MCP tool instead of guessing.`,
    'Treat the workspace and Git state as the current truth.',
    'Write user-facing text in Chinese, and describe each tool call with one short Chinese intent line before you make it.',
  ].join(' ')
}

/**
 * Continuation-turn counterpart of {@link unifiedHandoffPrompt}: the notes
 * mechanism and skill-loading cues without takeover language. Detailed
 * ownership, pagination, and capacity rules live in the managed skills.
 * @returns The English prompt fragment.
 */
export function notesMechanismPrompt(): string {
  return [
    'DSH owns this shared conversation, workspace, and approvals; preserve your native Harness identity.',
    'For substantive work, load dsh-federated-notes before the first checkpoint; keep progress in session notes, only verified reusable facts in project notes, and compact before capacity is exhausted.',
    'Before authorized delegation, load dsh-team-members. Use the available skill loader (dsh_skill_read on external routes); do not infer skill bodies from summaries.',
    'Use dsh_context_read when history is insufficient. Treat workspace and Git state as current truth.',
    'Write user-facing text in Chinese; describe each tool call with one short Chinese intent line.',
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

- Load dsh-federated-notes for checkpoint ownership, scope selection, pagination and compaction. Do not duplicate its rules here.
- Before authorized delegation, load dsh-team-members.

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
description: Maintain compact DSH session checkpoints and curated project knowledge. Use proactively during substantive work, handoff, recovery, or notes-capacity warnings when dsh_notes tools are available; skip trivial stateless replies.
---

${SKILL_MANAGED_MARKER}

# DSH shared notes

## Ownership and scope

The lead owns the conversation checkpoint and project curation. Teammates return evidence to the lead; do not concurrently rewrite the shared project file. Keep any necessary teammate-local recovery notes in that teammate's session.

- Session (default): current goal, decisions, changed paths, verified results, blockers and next action. Include deployment/activation status and evidence paths when relevant. Use dsh_notes_append for a short new checkpoint or dsh_notes_write to replace a fully read checkpoint. Record one compact checkpoint after meaningful progress and before handoff or stopping; not every tool call or repeated unchanged status.
- Project (explicit scope="project"): only verified, reusable facts that future unrelated conversations need, such as lasting constraints, architecture decisions and recurring environment pitfalls. Read relevant entries first; merge an existing topic rather than append duplicates. Transient errors, test counts, screenshots, deployment hashes, today's TODOs and task narratives belong in session notes or linked artifacts, not project notes.
- Repository documentation owns maintained product facts. Notes should link to it, not copy it. Never store secrets, full logs, transcripts or large code blocks. User-requested durable preferences can be retained with their scope.

## Read and compact

Use dsh_notes_read for the chosen scope. Reads are byte-paged (maximum 16384 bytes), not whole-file reads. Follow nextOffset when returned, otherwise offset + returned, until hasMore=false. A query filters entries and is not a complete file. Before a full rewrite, read every page without query; preserve other contributors' current facts, unresolved work and evidence links. A bounded handoff excerpt is not enough to rewrite from.

Prefer a short current-state summary to a growing diary. At compactRecommended=true, or when another append would approach the reported cap, compact first with dsh_notes_write using the same scope. Aim for a few KiB, not the 64 KiB ceiling. Merge repeated topics; replace superseded status; preserve unresolved constraints. Keep detailed history in artifacts and retain links. Do not silently truncate, delete unknown sections, or discard evidence to force a write through. If writers overlap, coordinate a single curator and reread immediately before replacing; the store does not promise compare-and-swap protection.

Check each write result. A cap rejection means nothing was saved: read all pages, compact and retry once with a smaller complete replacement. Do not retry the same oversized append. In substantive work, ensure a session checkpoint exists even if a project fact was also promoted.

## Recovery

Verify notes against current files and Git state; label stale or unverified claims. Use dsh_context_read for missing conversation history. If notes tools are absent, use a concise handoff in the reply; do not invent calls or claim persistence. No notes update is needed for trivial Q&A without a lasting decision.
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

/** Managed workflow for configured cross-Harness members. */
export const TEAM_SKILL_MARKDOWN = `---
name: dsh-team-members
description: Use configured DSH team members for explicitly authorized delegation, parallel work, follow-up, and result verification across Harnesses. Manage saved role templates only on explicit user request.
---

${SKILL_MANAGED_MARKER}

# DSH team members

Only call get_team_member_template or manage_team_member_template when the user explicitly requests team member template management. Delegation and missing roles are not permission. Use an exact id; read the revision before editing or deleting. Changes affect future launches, not existing agents.

## Choose and assign

Keep the immediate blocking task local. Delegate only a bounded independent task that advances the user's request. Call list_team_members (dt_list_team_members on a bridge) and follow hasMore/nextCursor. These are configured templates, not running agents. Choose by description and route; copy the exact id into spawn_team_member.member. A unique exact display name is accepted, but duplicate names require an id. Never guess ids or silently substitute a different Harness/model.

Write a self-contained task with objective, required context, owned files, excluded files, checks and expected deliverables. Tell writers they share the workspace and must preserve others' changes. Read-only tasks must say so. Do not overlap write scopes. A spawned task must not merely repeat your own work.

For blind review or explicit context isolation, use spawn_team_member with contextMode: "task-only" and put all anonymized materials and the rubric directly in task. Choose a configured native DSH model. Codex, Claude and ZCode cannot run in this mode; do not retry without isolation. The child has no tools, workspace access through tools or approval; read its answer with get_team_member_output and send any follow-up as explicit text.

## Track and reuse

Keep the returned id for get_team_member_output and interrupt_team_member, and target for send_message. Interruption stops the current turn without deleting the session or queued messages. Each template limits new launches in the same team (default 1); wait for capacity instead of launching through a different route. list_agents shows the live roster; inactive means no turn is executing, not task success. Reuse an existing member for related follow-ups. Use the DSH-provided tools when available; bridge names have a dt_ prefix (or dm_ for bridged MCP tools). Do not confuse them with a native Harness's unrelated team.

While members work, do other non-overlapping work. wait_agent waits for a change; it does not start idle members or prove completion. After a completion notice or wait, read the member's bounded output and lastOutcome; follow cursor/hasMore as needed. Inspect changed files and run relevant checks before integrating or marking work complete. Report failed, cancelled and partial results honestly.

Use the shared task board for multi-owner or dependency-heavy work, not ceremonial bookkeeping. Read the latest task/revision before claim, edit or complete; refresh on a stale revision. Task status is separate from execution status.

## Identity, permissions and notes

DSH is the orchestrator. The selected execution Harness and configured model are separate facts; a model's self-description is not routing evidence. Use spawn metadata, the logged member snapshot and native request/binding evidence when diagnosing a mismatch. Report configured route versus verified execution separately.

Children inherit fixed permissions and cannot obtain new approvals. A legitimate denial goes back to the lead; do not switch tools, widen permissions or bypass the denial. Load skills through the provided skill loader. Recursive delegation is disabled unless the configured policy and user authorization permit it; ZCode members are unsupported and must not be silently rerouted.

Return findings, files, checks and unresolved risks to the lead. The lead maintains the shared session checkpoint and curates project facts using dsh-federated-notes; teammates must not race to rewrite project notes. Do not close or terminate user-owned sessions merely to tidy up.
`

/** @param skillPath Destination SKILL.md. @returns Managed write outcome without replacing foreign skills. */
export async function materializeTeamSkill(skillPath: string): Promise<'written' | 'foreign'> {
  return materializeManagedSkill(skillPath, TEAM_SKILL_MARKDOWN)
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
  /** Exposure strategy applied to the federated MCP tool catalog. */
  readonly toolExposure?: ToolExposureMode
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
  /** Optional catalog exposure strategy (`direct`, `deferred`, or `deferred-proxy`). */
  readonly toolExposure?: ToolExposureMode
}): FederatedMcpLaunch | undefined {
  if (input.tools.length === 0) return undefined
  const script = join(dirname(fileURLToPath(import.meta.url)), 'federated-mcp.js')
  const env: Record<string, string> = {}
  if (input.httpOrigin !== undefined) env.DSH_FEDERATED_HTTP = input.httpOrigin
  if (input.electron) env.ELECTRON_RUN_AS_NODE = '1'
  const toolExposure = input.toolExposure
  return {
    command: process.execPath,
    args: [
      script,
      '--handoff', input.handoffDirectory,
      '--session', input.sessionId,
      '--tools', input.tools.join(','),
      ...(input.cwd === undefined ? [] : ['--cwd', input.cwd]),
      ...(toolExposure === undefined || toolExposure === 'direct' ? [] : ['--tool-exposure', toolExposure]),
    ],
    tools: [...input.tools],
    ...(toolExposure === undefined || toolExposure === 'direct' ? {} : { toolExposure }),
    ...(Object.keys(env).length === 0 ? {} : { env }),
  }
}
