/** Root-only management of persisted role templates; instances retain their launch snapshot. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { readRemoteBridgeSettings, writeRemoteBridgeSettings } from './remote-bridge.ts'
import { parseTeamSettings, teamMemberSchema, type TeamSettings } from './team-settings.ts'

const { id, provider, effort, permissionMode: _userOnly, ...requiredFields } = teamMemberSchema.shape
const fields = z.strictObject({ ...requiredFields, provider: provider.nullable(), effort: effort.nullable() }).partial()
/** Exact persistent id, not an instance id or display name. */
export const templateReference = z.strictObject({ id })
/** Wire arguments shared by the DSH registry and managed MCP clients. */
export const templateMutation = z.strictObject({
  action: z.enum(['add', 'edit', 'delete']), id,
  fields: fields.optional().describe('Add: name, harness (dsh/codex/claude), model, description, instructions; DSH also needs provider. Optional maxParallel is a positive integer (default 1). Edit: only changed fields. Null clears provider or effort.'),
  expectedRevision: z.string().optional().describe('Required for edit and delete; copy revision from get_team_member_template.'),
})

/** @param value Parsed team or role. @returns Opaque content revision for stale-write checks. */
export function templateRevision(value: TeamSettings | z.infer<typeof teamMemberSchema> | undefined): string {
  return createHash('sha256').update(JSON.stringify(value ?? { members: [], allowSubagents: false })).digest('hex')
}

/** @param args Parsed exact id. @returns The selected template with its edit revision. */
export function getTemplate({ id }: z.infer<typeof templateReference>) {
  const member = readRemoteBridgeSettings().team?.members.find(role => role.id === id)
  if (!member) throw new Error(`Unknown team member template: ${id}`)
  return { member, revision: templateRevision(member) }
}

/** @param args Parsed mutation. @param persist Commit only after approval; revalidate on every call. @returns Bounded mutation receipt. */
export function changeTemplate(args: z.infer<typeof templateMutation>, persist: boolean) {
  const settings = readRemoteBridgeSettings()
  const team: TeamSettings = settings.team ?? { members: [], allowSubagents: false }
  const current = team.members.find(member => member.id === args.id)
  if (args.action === 'add') {
    if (current || args.expectedRevision !== undefined) throw new Error('Add requires a new id and no revision.')
  } else if (!current || args.expectedRevision !== templateRevision(current)) {
    throw new Error('Missing template or stale revision. Read the current template before editing or deleting it.')
  }
  if (args.action === 'delete' ? args.fields !== undefined : !args.fields || Object.keys(args.fields).length === 0) {
    throw new Error('Add and edit require fields; delete takes no fields.')
  }
  const values = { ...current, ...args.fields, id: args.id }
  const next = args.action === 'delete' ? undefined : teamMemberSchema.parse({ ...values, provider: values.provider ?? undefined, effort: values.effort ?? undefined })
  if (next?.harness === 'zcode') throw new Error('ZCode does not support configured member launches.')
  const members = !next ? team.members.filter(member => member.id !== args.id) : !current ? [...team.members, next] : team.members.map(member => member.id === args.id ? next : member)
  const validated = parseTeamSettings({ ...team, members })
  if (persist) writeRemoteBridgeSettings({ dshRemoteMode: settings.dshRemoteMode, team: validated })
  return { action: args.action, id: args.id, ...(next ? { revision: templateRevision(next) } : {}) }
}
