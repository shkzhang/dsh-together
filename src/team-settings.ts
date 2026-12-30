/** Persisted member templates and immutable per-child instructions. */
import { z } from 'zod'
import { HARNESS_IDS } from './harness-ids.ts'

/** Official continuable backend used only by configured member launches. */
export const TEAM_PROVIDER = 'federated-member'

/** Tool ids added alongside, never in place of, the official tools. */
export const MEMBER_TOOLS = ['list_team_members', 'spawn_team_member', 'get_team_member_output'] as const
/** Interrupts a live instance even if its template has since been deleted. */
export const INTERRUPT_MEMBER_TOOL = 'interrupt_team_member'

/** Persistent template management is available even with an empty catalog. */
export const TEMPLATE_TOOLS = ['get_team_member_template', 'manage_team_member_template'] as const

/** @param hasMembers Whether any role can be launched. @returns Automatically bridged team tools. */
export function sharedMemberTools(hasMembers: boolean): readonly string[] {
  const always = [...TEMPLATE_TOOLS, INTERRUPT_MEMBER_TOOL]
  return hasMembers ? [...always, ...MEMBER_TOOLS, ...MEMBER_CONTROL_TOOLS] : always
}

/** Official DSH Agent Teams control policy. */
export type AgentTeamMode = 'disabled' | 'enabled' | 'manual'

/** Default policy keeps official Agent Teams disabled unless configured otherwise. */
export const DEFAULT_AGENT_TEAM_MODE: AgentTeamMode = 'disabled'

/** Validate official Agent Teams mode; unknown values read as absent. */
export function parseAgentTeamMode(value: unknown): AgentTeamMode | undefined {
  return value === 'disabled' || value === 'enabled' || value === 'manual' ? value : undefined
}

/** Official shared task-board tools admitted only while session Agent Teams mode is enabled. */
export const TEAM_TASK_TOOLS = ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'] as const

/** Official control tools remain usable by either side of the bridge. */
export const MEMBER_CONTROL_TOOLS = ['list_agents', 'send_message', 'wait_agent', 'interrupt_agent', ...TEAM_TASK_TOOLS] as const

/** Permission modes selectable by the user for a new member. */
export const teamPermissionModes = ['read-only', 'workspace-write', 'danger-full-access', 'auto-approve'] as const

/** A member's explicitly selected launch permission. */
export type TeamPermissionMode = typeof teamPermissionModes[number]

/** A delegated Kimi session needs an explicit preset that can answer native permission requests.
 * @param harness Member's engine.
 * @param mode User-selected permission, or the delegation default if absent.
 * @returns Whether the member can start with that permission.
 */
export function supportsMemberPermission(harness: TeamMemberConfig['harness'], mode: TeamPermissionMode | undefined): boolean {
  return harness !== 'kimi' || mode === 'auto-approve'
}

/** Default launch capacity for templates saved without a limit. */
export const DEFAULT_MEMBER_MAX_PARALLEL = 1

/** Member templates are independent from the instances in the official roster. */
export const teamMemberSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/u),
  name: z.string().trim().min(1).max(100),
  harness: z.enum(HARNESS_IDS),
  provider: z.string().trim().min(1).max(200).optional(),
  model: z.string().trim().min(1).max(200),
  effort: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().min(1).max(200),
  instructions: z.string().max(16000),
  permissionMode: z.enum(teamPermissionModes).optional(),
  maxParallel: z.number().int().positive().optional(),
}).strict().superRefine((member, ctx) => {
  if (member.harness === 'dsh' && member.provider === undefined) {
    ctx.addIssue({ code: 'custom', path: ['provider'], message: 'DSH members require a provider' })
  }
})

/** One reusable role configured by the user. */
export type TeamMemberConfig = z.infer<typeof teamMemberSchema>

const settingsSchema = z.object({
  members: z.array(teamMemberSchema).max(128).default([]),
  allowSubagents: z.boolean().default(false),
}).strict().superRefine((settings, ctx) => {
  const ids = new Set<string>()
  for (const member of settings.members) {
    if (ids.has(member.id)) ctx.addIssue({ code: 'custom', message: 'Member ids must be unique' })
    ids.add(member.id)
  }
})

/** Resolve an exact id first, then a unique exact display name; never choose among duplicates.
 * @param members Configured role catalog. @param reference Id or display name supplied by the caller.
 * @returns The selected role; unknown and ambiguous names fail before creating a child.
 */
export function resolveTeamMember(members: readonly TeamMemberConfig[], reference: string): TeamMemberConfig {
  const byId = members.find(member => member.id === reference)
  if (byId !== undefined) return byId
  const matches = members.filter(member => member.name === reference)
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) throw new Error(`Ambiguous configured member name: ${reference}. Use one of these ids: ${matches.map(member => member.id).join(', ')}`)
  throw new Error(`Unknown configured member: ${reference}. Call list_team_members and use its exact id.`)
}

/** Saved member catalog; recursion is denied unless explicitly enabled. */
export type TeamSettings = z.infer<typeof settingsSchema>

/** Optional per-launch context policy; omitted snapshots retain normal context. */
export const teamContextModeSchema = z.enum(['default', 'task-only'])
export type TeamContextMode = z.infer<typeof teamContextModeSchema>

const snapshotSchema = z.object({
  schema: z.literal('dsh.team-member.v1'),
  member: teamMemberSchema,
  allowSubagents: z.boolean(),
  maxDepth: z.number().int().min(1),
  contextMode: teamContextModeSchema.optional(),
}).strict()

/** Configuration captured before a child receives its first task. */
export type TeamMemberSnapshot = z.infer<typeof snapshotSchema>

const SNAPSHOT_START = '<dsh-team-member>\n'
const SNAPSHOT_END = '\n</dsh-team-member>\n'

/** @param value HTTP or stored settings. @returns Validated settings; rejects malformed or duplicate members. */
export function parseTeamSettings(value: unknown): TeamSettings {
  return settingsSchema.parse(value)
}

/** @param value Stored launch data. @returns A validated immutable launch snapshot. */
export function parseMemberSnapshot(value: unknown): TeamMemberSnapshot {
  return snapshotSchema.parse(value)
}

/** @param snapshot Captured role. @param task Initial task. @returns A logged, recoverable first message. */
export function memberTask(snapshot: TeamMemberSnapshot, task: string): string {
  return SNAPSHOT_START + JSON.stringify(snapshot) + SNAPSHOT_END + '\n' + task
}

/** @param text First delegated task. @returns Its validated role snapshot, or undefined for ordinary text. */
export function memberSnapshotFromTask(text: string): TeamMemberSnapshot | undefined {
  if (!text.startsWith(SNAPSHOT_START)) return undefined
  const end = text.indexOf(SNAPSHOT_END, SNAPSHOT_START.length)
  if (end < 0) throw new Error('federated-harness: member launch snapshot is incomplete')
  return parseMemberSnapshot(JSON.parse(text.slice(SNAPSHOT_START.length, end)))
}

/** @param text Admitted task text. @returns Task text without the machine-readable launch record. */
export function stripMemberSnapshot(text: string): string {
  if (!text.startsWith(SNAPSHOT_START)) return text
  const end = text.indexOf(SNAPSHOT_END, SNAPSHOT_START.length)
  return end < 0 ? text : text.slice(end + SNAPSHOT_END.length).trimStart()
}

/** @param name Addressable instance name. @param snapshot Captured role. @returns Child-only appended instructions. */
export function memberInstructions(name: string, snapshot: TeamMemberSnapshot): string {
  return [
    'You are the team member "' + name + '" with the role "' + snapshot.member.name + '".',
    `Execution Harness: ${snapshot.member.harness}; configured model: ${snapshot.member.model}${snapshot.member.provider === undefined ? '' : `; DSH provider: ${snapshot.member.provider}`}; reasoning effort: ${snapshot.member.effort ?? 'native default'}. DSH owns orchestration, not your native Harness identity. Report this as the configured route, not independent provider attestation.`,
    'Work on the delegated task. The working directory and files are shared; respect the assigned write scope. Return findings to the lead; the lead consolidates project notes.',
    snapshot.allowSubagents
      ? 'Delegation is permitted only within the configured depth limit.'
      : 'Do not create subagents or teammates. Perform this task yourself; messaging and reporting remain available.',
    snapshot.member.harness === 'dsh' ? '' : 'Your lifecycle is managed as an official DSH child, while execution uses the Harness stated above. Use the provided DSH send_message tool for parent or Team communication; do not invent a separate Team. Native delegation is disabled. When delegation is permitted, use the provided DSH member tools so the official depth limit is enforced.',
    snapshot.member.instructions,
  ].filter(Boolean).join('\n\n')
}
