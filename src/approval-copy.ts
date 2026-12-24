/**
 * User-facing localized approval prompt formatting across DSH and external
 * Harnesses. Replaces generic raw English boilerplate from external products
 * (such as "Tool has side effects and requires approval") with concise,
 * readable Chinese or English text that names the Harness, the action or tool,
 * and a bounded preview of the target.
 * @module dsh-federated-harness/approval-copy
 */

import type { ApprovalPromptLocale } from './auto-approve-prompt.ts'
import type { HarnessId } from './contracts.ts'
import { enToolTitles, zhToolTitles } from './tool-titles.ts'

/** Input to {@link formatApprovalReason}. */
export interface FormatApprovalReasonInput {
  /** Active user UI locale (`'zh'` or `'en'`). */
  readonly locale: ApprovalPromptLocale
  /** Harness requesting approval, when known. */
  readonly harness?: HarnessId
  /** Raw or normalized tool name. */
  readonly toolName: string
  /** Structured tool arguments for extracting a concise target preview. */
  readonly arguments?: unknown
  /** Optional raw reason supplied by the product or policy gate. */
  readonly rawReason?: string
}

const HARNESS_DISPLAY_NAMES: Readonly<Record<HarnessId, string>> = {
  dsh: 'DSH',
  codex: 'Codex',
  claude: 'Claude Code',
  zcode: 'ZCode',
  antigravity: 'Antigravity',
  copilot: 'GitHub Copilot',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  grok: 'Grok CLI',
  kimi: 'Kimi Code',
}

interface ActionCopy {
  readonly zhVerb: string
  readonly enVerb: string
}

const TOOL_ACTIONS: Readonly<Record<string, ActionCopy>> = {
  bash: { zhVerb: '运行命令', enVerb: 'run command' },
  pwsh: { zhVerb: '运行命令', enVerb: 'run command' },
  shell: { zhVerb: '运行命令', enVerb: 'run command' },
  execute: { zhVerb: '运行命令', enVerb: 'run command' },
  run_command: { zhVerb: '运行命令', enVerb: 'run command' },
  terminal: { zhVerb: '运行命令', enVerb: 'run command' },
  command_execution: { zhVerb: '运行命令', enVerb: 'run command' },
  edit: { zhVerb: '编辑文件', enVerb: 'edit file' },
  edit_file: { zhVerb: '编辑文件', enVerb: 'edit file' },
  multiedit: { zhVerb: '编辑文件', enVerb: 'edit file' },
  multi_edit: { zhVerb: '编辑文件', enVerb: 'edit file' },
  apply_patch: { zhVerb: '应用补丁', enVerb: 'apply patch' },
  file_change: { zhVerb: '修改文件', enVerb: 'modify file' },
  replace_file_content: { zhVerb: '编辑文件', enVerb: 'edit file' },
  multi_replace_file_content: { zhVerb: '编辑文件', enVerb: 'edit file' },
  str_replace_editor: { zhVerb: '编辑文件', enVerb: 'edit file' },
  insert_edit_into_file: { zhVerb: '编辑文件', enVerb: 'edit file' },
  notebookedit: { zhVerb: '编辑 Notebook', enVerb: 'edit notebook' },
  notebook_edit: { zhVerb: '编辑 Notebook', enVerb: 'edit notebook' },
  file_edit: { zhVerb: '编辑文件', enVerb: 'edit file' },
  write: { zhVerb: '写入文件', enVerb: 'write file' },
  write_file: { zhVerb: '写入文件', enVerb: 'write file' },
  create_file: { zhVerb: '创建文件', enVerb: 'create file' },
  write_to_file: { zhVerb: '写入文件', enVerb: 'write file' },
  file_write: { zhVerb: '写入文件', enVerb: 'write file' },
  delete: { zhVerb: '删除文件', enVerb: 'delete file' },
  delete_file: { zhVerb: '删除文件', enVerb: 'delete file' },
  remove_file: { zhVerb: '删除文件', enVerb: 'delete file' },
  move: { zhVerb: '移动文件', enVerb: 'move file' },
  move_file: { zhVerb: '移动文件', enVerb: 'move file' },
  rename_file: { zhVerb: '重命名文件', enVerb: 'rename file' },
  read: { zhVerb: '读取文件', enVerb: 'read file' },
  read_file: { zhVerb: '读取文件', enVerb: 'read file' },
  view_file: { zhVerb: '读取文件', enVerb: 'read file' },
  read_many_files: { zhVerb: '读取文件', enVerb: 'read file' },
  glob: { zhVerb: '搜索文件', enVerb: 'search files' },
  grep: { zhVerb: '搜索文件', enVerb: 'search files' },
  grep_search: { zhVerb: '搜索文件', enVerb: 'search files' },
  find_by_name: { zhVerb: '搜索文件', enVerb: 'search files' },
  list_dir: { zhVerb: '列出目录', enVerb: 'list directory' },
  ls: { zhVerb: '列出目录', enVerb: 'list directory' },
  search: { zhVerb: '搜索文件', enVerb: 'search files' },
  web_fetch: { zhVerb: '访问网页', enVerb: 'fetch URL' },
  webfetch: { zhVerb: '访问网页', enVerb: 'fetch URL' },
  fetch: { zhVerb: '访问网页', enVerb: 'fetch URL' },
  fetch_url: { zhVerb: '访问网页', enVerb: 'fetch URL' },
  read_url_content: { zhVerb: '访问网页', enVerb: 'fetch URL' },
  web_search: { zhVerb: '联网搜索', enVerb: 'search the web' },
  websearch: { zhVerb: '联网搜索', enVerb: 'search the web' },
  search_web: { zhVerb: '联网搜索', enVerb: 'search the web' },
  agent: { zhVerb: '启动子代理', enVerb: 'launch subagent' },
  task: { zhVerb: '启动子代理', enVerb: 'launch subagent' },
  subagent: { zhVerb: '启动子代理', enVerb: 'launch subagent' },
  subagent_task: { zhVerb: '启动子代理', enVerb: 'launch subagent' },
}

const GENERIC_REASON_PATTERNS: readonly RegExp[] = [
  /^tool has side effects and requires approval\.?$/iu,
  /^a gated .+ call is about to run\.?$/iu,
  /^.+ needs a dsh decision before it runs(?:\s*[—-].*)?$/iu,
  /^requires?\s+(?:user\s+)?approval\.?$/iu,
  /^permission\s+required\.?$/iu,
  /^approval\s+required\.?$/iu,
]

const MAX_PREVIEW_CHARS = 140
const MAX_REASON_CHARS = 160

function compact(text: string, limit: number): string {
  const singleLine = text.replace(/\s+/gu, ' ').trim()
  if (singleLine.length <= limit) return singleLine
  return `${singleLine.slice(0, limit - 1)}\u2026`
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string')) {
      const joined = value.join(' ').trim()
      if (joined !== '') return joined
    }
  }
  return undefined
}

function extractPreview(args: unknown): string | undefined {
  if (typeof args === 'string') {
    const trimmed = args.trim()
    return trimmed === '' ? undefined : compact(trimmed, MAX_PREVIEW_CHARS)
  }
  const record = asRecord(args)
  if (record === undefined) return undefined

  const command = firstString(record, ['command', 'CommandLine', 'commandLine', 'cmd'])
  if (command !== undefined) return compact(command, MAX_PREVIEW_CHARS)

  const from = firstString(record, ['old_path', 'oldPath', 'source', 'from'])
  const to = firstString(record, ['new_path', 'newPath', 'destination', 'to'])
  if (from !== undefined && to !== undefined) {
    return compact(`${from} -> ${to}`, MAX_PREVIEW_CHARS)
  }

  const file = firstString(record, [
    'file_path', 'filePath', 'path', 'Path', 'target_file', 'TargetFile',
    'target_path', 'targetPath', 'notebook_path', 'notebookPath',
    'AbsolutePath', 'absolute_path', 'directory', 'Directory', 'dir',
  ])
  if (file !== undefined) return compact(file, MAX_PREVIEW_CHARS)

  const url = firstString(record, ['url', 'Url', 'uri'])
  if (url !== undefined) return compact(url, MAX_PREVIEW_CHARS)

  const query = firstString(record, ['query', 'Query', 'pattern', 'Pattern'])
  if (query !== undefined) return compact(query, MAX_PREVIEW_CHARS)

  const summary = firstString(record, ['description', 'Description', 'title', 'task', 'prompt', 'Prompt'])
  if (summary !== undefined) return compact(summary, MAX_PREVIEW_CHARS)

  return undefined
}

function normalizeToolKey(toolName: string): string {
  const trimmed = toolName.trim()
  const lower = trimmed.toLowerCase()
  if (lower.startsWith('codex.')) return lower.slice('codex.'.length)
  return lower
}

function dshTitleFor(toolName: string, locale: ApprovalPromptLocale): string | undefined {
  let bare = toolName.trim().toLowerCase()
  bare = bare.replace(/^(?:run\s+|mcp:\s*|using\s+|dsh[-_]federated:\s*|dsh:\s*)/u, '')
  bare = bare.replace(/^mcp__dsh(?:[-_]federated)?__/u, '')
  bare = bare.replace(/^mcp_dsh(?:[-_]federated)?_/u, '')
  bare = bare.replace(/^dsh(?:[-_]federated)?__/u, '')
  const normalized = bare.startsWith('dt_') && bare.length > 3 ? `dsh_tool_${bare.slice(3)}` : bare
  const directKey = `tool.${normalized}`
  const toolKey = normalized.startsWith('dsh_tool_') ? directKey : `tool.dsh_tool_${normalized}`
  const table = locale === 'zh' ? zhToolTitles : enToolTitles
  if (Object.hasOwn(table, directKey)) return table[directKey as keyof typeof zhToolTitles]
  if (Object.hasOwn(table, toolKey)) return table[toolKey as keyof typeof zhToolTitles]
  return undefined
}

function readableToolName(toolName: string): string {
  const trimmed = toolName.trim()
  const mcpMatch = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/u.exec(trimmed)
  if (mcpMatch !== null) return `${mcpMatch[1]}/${mcpMatch[2]}`
  if (trimmed.startsWith('codex.')) return trimmed.slice('codex.'.length)
  return trimmed === '' ? 'tool' : trimmed
}

function meaningfulReason(rawReason: string | undefined, toolName: string): string | undefined {
  if (rawReason === undefined) return undefined
  const trimmed = rawReason.trim()
  if (trimmed === '') return undefined
  if (trimmed.toLowerCase() === toolName.trim().toLowerCase()) return undefined
  if (GENERIC_REASON_PATTERNS.some(pattern => pattern.test(trimmed))) return undefined
  return compact(trimmed, MAX_REASON_CHARS)
}

/**
 * Build a user-readable, locale-aware headline for a DSH approval card.
 * @param input - locale, optional harness, tool name, arguments, and raw reason.
 * @returns a concise localized string suitable for the approval card headline.
 */
export function formatApprovalReason(input: FormatApprovalReasonInput): string {
  const { locale, harness, toolName } = input
  const actor = harness === undefined ? undefined : HARNESS_DISPLAY_NAMES[harness]
  const normalized = normalizeToolKey(toolName)
  const action = TOOL_ACTIONS[normalized]
  const preview = extractPreview(input.arguments)
  const detail = meaningfulReason(input.rawReason, toolName)

  let headline: string
  if (action !== undefined) {
    if (locale === 'zh') {
      const subject = actor === undefined ? `请求${action.zhVerb}` : `${actor} 请求${action.zhVerb}`
      headline = preview === undefined ? subject : `${subject}：${preview}`
    } else {
      const subject = actor === undefined ? `Request to ${action.enVerb}` : `${actor} requests to ${action.enVerb}`
      headline = preview === undefined ? subject : `${subject}: ${preview}`
    }
  } else {
    const label = dshTitleFor(toolName, locale) ?? readableToolName(toolName)
    if (locale === 'zh') {
      const subject = actor === undefined ? `请求使用工具「${label}」` : `${actor} 请求使用工具「${label}」`
      headline = preview === undefined ? subject : `${subject}：${preview}`
    } else {
      const subject = actor === undefined ? `Request to use tool "${label}"` : `${actor} requests to use tool "${label}"`
      headline = preview === undefined ? subject : `${subject}: ${preview}`
    }
  }

  if (detail === undefined) return headline
  if (preview !== undefined && detail.includes(preview)) return headline
  return locale === 'zh' ? `${headline}（${detail}）` : `${headline} (${detail})`
}
