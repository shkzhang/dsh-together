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

const PREFIX = 'mcp__dsh_federated__'
const CUA_TOOL = 'mcp__cua_repl__js'
const tools = {
  dsh_session_query: [IconContextInjectionOutlineRegular, ['action', 'query', 'sessionId', 'role']],
  dsh_context_read: [IconContextInjectionOutlineRegular, ['offset', 'limit']],
  dsh_notes_read: [IconBrowseOutlineRegular, ['query', 'scope']],
  dsh_notes_write: [IconEditOutlineRegular, ['scope', 'content']],
  dsh_notes_append: [IconListPenOutlineRegular, ['heading', 'entry']],
  dsh_open_file: [IconFolderOpenOutlineRegular, ['path']],
  dsh_goal_update: [IconGoalOutlineRegular, ['action']],
  dsh_skill_read: [IconSkillOutlineRegular, ['name']],
  dsh_job_run: [IconPlayOutlineRegular, ['description', 'command']],
  dsh_job_output: [IconCodeOutlineRegular, ['job_id']],
  dsh_job_kill: [IconCloseOutlineRegular, ['job_id']],
  dsh_tool_present: [IconShareOutlineRegular, []],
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
} as const

type ToolId = keyof typeof tools
const nativeTeamIds = new Set(['list_team_members', 'spawn_team_member', 'get_team_member_output', 'interrupt_team_member', 'get_team_member_template', 'manage_team_member_template'])

/** Exact keyed views owned by the plugin; host-specialized cards stay registered by their owners. */
export const registeredToolIds = [CUA_TOOL, ...Object.keys(tools).flatMap(wire => {
  const native = wire.slice('dsh_tool_'.length)
  return [wire, PREFIX + wire, ...(wire.startsWith('dsh_tool_') && nativeTeamIds.has(native) ? [native] : [])]
})]

/** Resolve exact tool names, never a suffix from another MCP server. */
export function toolDisplay(name: string) {
  if (name === CUA_TOOL) return { Icon: IconPanelLeftOutlineRegular, keys: ['title', 'code'], title: 'tool.cua' as const, imageOutput: true }
  const wire = name.startsWith(PREFIX) ? name.slice(PREFIX.length) : nativeTeamIds.has(name) ? `dsh_tool_${name}` : name
  if (!Object.hasOwn(tools, wire)) return undefined
  const id = wire as ToolId
  const [Icon, keys] = tools[id]
  return { Icon, keys, title: `tool.${id}` as const satisfies FederatedHarnessKey, imageOutput: false }
}

/** External projectors prefix durable call ids even when their provider omits the MCP namespace. */
export function viaBridge(name: string, callId: string): boolean {
  return name.startsWith(PREFIX) || (name.startsWith('dsh_') && /^(codex|claude|zcode):/u.test(callId))
}
