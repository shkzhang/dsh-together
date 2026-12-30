/** Display metadata for the bridge-owned tools; wire ids stay unchanged. */
import {
  IconAgentPresetOutlineRegular,
  IconBrowseOutlineRegular,
  IconCheckCircleOutlineRegular,
  IconChecklistOutlineRegular,
  IconClockOutlineRegular,
  IconCloseOutlineRegular,
  IconCodeOutlineRegular,
  IconContextInjectionOutlineRegular,
  IconEditOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconGoalOutlineRegular,
  IconInspectOutlineRegular,
  IconListPenOutlineRegular,
  IconPanelLeftOutlineRegular,
  IconPauseOutlineRegular,
  IconPlayOutlineRegular,
  IconPlusOutlineRegular,
  IconSendOutlineRegular,
  IconShareOutlineRegular,
  IconSkillOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconUserOutlineRegular,
  IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { FederatedHarnessKey } from './locales.ts'

const PREFIX = 'mcp__dsh__'
const SERVER_PREFIXES = [
  'mcp__dsh__',
  'Run mcp_dsh_',
  'mcp_dsh_',
  'mcp__dsh_federated__',
  'mcp__dsh-federated__',
  'Run mcp_dsh-federated_',
  'mcp_dsh-federated_',
  'Run mcp_dsh_federated_',
  'mcp_dsh_federated_',
] as const
const CUA_TOOL = 'mcp__cua_repl__js'
const tools = {
  dsh_session_query: [IconContextInjectionOutlineRegular, ['action', 'query', 'scope', 'cwd', 'sessionId', 'role']],
  dsh_context_read: [IconContextInjectionOutlineRegular, ['offset', 'limit']],
  dsh_notes_read: [IconBrowseOutlineRegular, ['query', 'scope']],
  dsh_notes_write: [IconEditOutlineRegular, ['scope', 'content']],
  dsh_notes_append: [IconListPenOutlineRegular, ['heading', 'entry']],
  dsh_open_file: [IconFolderOpenOutlineRegular, ['path']],
  dsh_goal_update: [IconGoalOutlineRegular, ['action']],
  dsh_skill_read: [IconSkillOutlineRegular, ['resource', 'name']],
  dsh_job_run: [IconPlayOutlineRegular, ['description', 'command']],
  dsh_job_output: [IconCodeOutlineRegular, ['job_id']],
  dsh_job_kill: [IconCloseOutlineRegular, ['job_id']],
  dsh_tool_search: [IconInspectOutlineRegular, ['query']],
  dsh_tool_call: [IconCodeOutlineRegular, ['name']],
  dsh_tool_present: [IconShareOutlineRegular, []],
  dsh_tool_list_harness_models: [IconInspectOutlineRegular, ['harness', 'provider', 'model', 'query']],
  dsh_tool_create_session: [IconPlusOutlineRegular, ['title', 'workspaceId', 'harness']],
  dsh_tool_list_team_members: [IconUsersOutlineRegular, []],
  dsh_tool_spawn_team_member: [IconUserOutlineRegular, ['member']],
  dsh_tool_get_team_member_output: [IconBrowseOutlineRegular, ['id']],
  dsh_tool_interrupt_team_member: [IconPauseOutlineRegular, ['id']],
  dsh_tool_get_team_member_template: [IconAgentPresetOutlineRegular, ['id']],
  dsh_tool_manage_team_member_template: [IconSlidersTwoOutlineRegular, ['id']],
  dsh_tool_list_agents: [IconUsersOutlineRegular, []],
  dsh_tool_send_message: [IconSendOutlineRegular, ['target']],
  dsh_tool_wait_agent: [IconClockOutlineRegular, []],
  dsh_tool_interrupt_agent: [IconPauseOutlineRegular, ['target']],
  dsh_tool_team_task_create: [IconPlusOutlineRegular, ['subject']],
  dsh_tool_team_task_list: [IconChecklistOutlineRegular, ['owner']],
  dsh_tool_team_task_get: [IconInspectOutlineRegular, ['task_id']],
  dsh_tool_team_task_update: [IconListPenOutlineRegular, ['task_id']],
  dsh_tool_validate_dsh_ui: [IconCheckCircleOutlineRegular, []],
  dsh_tool_render_ui: [IconPanelLeftOutlineRegular, []],
  dsh_tool_get_goal_plus: [IconGoalOutlineRegular, []],
  dsh_tool_create_goal_plus: [IconGoalOutlineRegular, ['objective']],
  dsh_tool_update_goal_plus: [IconGoalOutlineRegular, ['action']],
  dsh_tool_submit_goal_plus_verification: [IconCheckCircleOutlineRegular, ['passed']],
} as const

type ToolId = keyof typeof tools
const nativeTeamIds = new Set(['list_team_members', 'spawn_team_member', 'get_team_member_output', 'interrupt_team_member', 'get_team_member_template', 'manage_team_member_template'])

/** Builtin tools whose wire ids begin with `dsh_tool_` rather than wrapping a shared DSH tool. */
const BUILTIN_DSH_TOOL_PREFIX_IDS = new Set(['dsh_tool_search', 'dsh_tool_call'])

/** Exact keyed views owned by the plugin; host-specialized cards stay registered by their owners. */
export const registeredToolIds = [CUA_TOOL, ...Object.keys(tools).flatMap(wire => {
  if (!wire.startsWith('dsh_tool_') || BUILTIN_DSH_TOOL_PREFIX_IDS.has(wire)) {
    return [wire, ...SERVER_PREFIXES.map(prefix => prefix + wire)]
  }
  const native = wire.slice('dsh_tool_'.length)
  const compact = `dt_${native}`
  return [
    compact, ...SERVER_PREFIXES.map(prefix => prefix + compact),
    wire, ...SERVER_PREFIXES.map(prefix => prefix + wire),
    ...(nativeTeamIds.has(native) ? [native] : []),
  ]
})]

function stripServerPrefix(name: string): string {
  for (const prefix of SERVER_PREFIXES) {
    if (name.startsWith(prefix)) return name.slice(prefix.length)
  }
  return name
}

/** Resolve exact tool names, never a suffix from another MCP server. */
export function toolDisplay(name: string) {
  if (name === CUA_TOOL) return { Icon: IconPanelLeftOutlineRegular, keys: ['title', 'code'], title: 'tool.cua' as const, imageOutput: true }
  const bare = stripServerPrefix(name)
  const wire = bare.startsWith('dt_') && bare.length > 3
    ? `dsh_tool_${bare.slice(3)}`
    : nativeTeamIds.has(bare) ? `dsh_tool_${bare}` : bare
  if (!Object.hasOwn(tools, wire)) return undefined
  const id = wire as ToolId
  const [Icon, keys] = tools[id]
  return { Icon, keys, title: `tool.${id}` as const satisfies FederatedHarnessKey, imageOutput: false }
}

/** External projectors prefix durable call ids even when their provider omits the MCP namespace. */
export function viaBridge(name: string, callId: string): boolean {
  return name.startsWith(PREFIX)
    || SERVER_PREFIXES.some(prefix => name.startsWith(prefix))
    || ((name.startsWith('dsh_') || name.startsWith('dt_') || name.startsWith('dm_')) && /^(codex|claude|zcode|acp):/u.test(callId))
}
