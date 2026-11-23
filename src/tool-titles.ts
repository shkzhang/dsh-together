/** Chinese display titles shared by the DSH locale and outgoing MCP catalog. */
export const zhToolTitles = {
  'tool.dsh_session_query': '会话查询',
  'tool.dsh_context_read': '读取上下文',
  'tool.dsh_notes_read': '读取笔记',
  'tool.dsh_notes_write': '重写笔记',
  'tool.dsh_notes_append': '追加笔记',
  'tool.dsh_open_file': '打开文件',
  'tool.dsh_goal_update': '更新目标',
  'tool.dsh_skill_read': '读取技能',
  'tool.dsh_job_run': '启动后台作业',
  'tool.dsh_job_output': '查看作业输出',
  'tool.dsh_job_kill': '终止后台作业',
  'tool.dsh_tool_present': '交付文件',
  'tool.dsh_tool_list_team_members': '列出成员模板',
  'tool.dsh_tool_spawn_team_member': '启动团队成员',
  'tool.dsh_tool_get_team_member_output': '读取成员输出',
  'tool.dsh_tool_interrupt_team_member': '中断团队成员',
  'tool.dsh_tool_get_team_member_template': '查看成员模板',
  'tool.dsh_tool_manage_team_member_template': '管理成员模板',
  'tool.dsh_tool_list_agents': '查看团队名单',
  'tool.dsh_tool_send_message': '发送团队消息',
  'tool.dsh_tool_wait_agent': '等待团队成员',
  'tool.dsh_tool_interrupt_agent': '中断团队成员',
  'tool.dsh_tool_team_task_create': '创建团队任务',
  'tool.dsh_tool_team_task_list': '列出团队任务',
  'tool.dsh_tool_team_task_get': '查看团队任务',
  'tool.dsh_tool_team_task_update': '更新团队任务',
  'tool.dsh_tool_validate_dsh_ui': '校验界面',
  'tool.dsh_tool_render_ui': '渲染界面',
} as const

/** Metadata only for known bridge ids; other providers keep their own tool names. */
export function sharedToolTitle(name: string): { title?: string } {
  const key = `tool.dsh_tool_${name}`
  return Object.hasOwn(zhToolTitles, key) ? { title: zhToolTitles[key as keyof typeof zhToolTitles] } : {}
}
