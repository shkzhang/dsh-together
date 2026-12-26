import { codexSkillInput } from './codex-skills.ts'
import { nativeTodos } from '../native-tasks.ts'
import { nativeHarnessError } from '../harness-errors.ts'
import { bridgeReadRule, type ReadRule } from '../readonly-approval.ts'
import { mcpResultText } from '../mcp-result.ts'
import { CodexRolloutReader, type CodexRolloutTurn } from './codex-rollout.ts'
import { Buffer } from 'node:buffer'
import { realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { ToolCallId, type ContentBlock, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type {
  HarnessBinding,
  HarnessEvent,
  HarnessInteractionBridge,
  HarnessMode,
  HarnessSteerMessage,
  HarnessSteeringRegistrar,
  HarnessTurnImage,
  HarnessTurnRequest,
} from '../contracts.ts'
import {
  codexApprovalFor, codexSandboxPolicyFor, type HarnessPermission,
} from '../permissions.ts'


type JsonObject = Record<string, unknown>

/** Configuration applied when a Codex thread is created or resumed. */
export interface CodexProtocolConfig {
  readonly orbit?: HarnessTurnRequest['orbit']
  /** Disable native multi-agent tools for a restricted configured member. */
  readonly allowSubagents?: boolean
  /** Selected Codex executable’s version for the app-server handshake. */
  readonly clientVersion: string
  readonly cwd: string
  readonly model?: string
  /** Reasoning effort override applied to every turn of this thread. */
  readonly effort?: string
  /** Language for synthesized Codex command titles (`'zh'` or `'en'`, defaults to `'en'`). */
  readonly locale?: 'zh' | 'en'
  /**
   * Unified handoff prompt fragment carried as this thread's developer
   * instructions (`thread/start` / `thread/resume` `developerInstructions`).
   * Codex renders it as a developer-role contextual fragment, so it joins the
   * conversation context instead of replacing the base prompt.
   */
  readonly developerInstructions?: string
  readonly onDeveloperInstructions?: (text: string) => void
  readonly onPromptAccepted?: () => void
  readonly onMessage?: HarnessTurnRequest['onMessage']
  /** Permission snapshot this turn runs under; DSH owns the ceiling. */
  readonly permission: HarnessPermission
  readonly mode: HarnessMode
  readonly binding?: HarnessBinding
  readonly interaction: HarnessInteractionBridge
  readonly signal: AbortSignal
  readonly emit: (event: HarnessEvent) => void
  /**
   * How long the app-server may stay silent while a turn runs before the turn
   * record is consulted, in milliseconds.
   */
  readonly stallMs: number
  /** Failed record reads that mean the stream is gone, not merely quiet. */
  readonly streamAttempts: number
  /** Items a previous connection already delivered, so a reconnected one does not repeat them. */
  readonly delivered?: readonly string[]
  /** MCP server names this connection's argv injected; run() waits for their ready before turn/start. */
  readonly mcpServers?: readonly string[]
  /**
   * Called once right after `thread/start`/`thread/resume` answers, with the
   * thread identity the connection owns. The turn has not started yet; a turn
   * that fails afterwards still leaves this identity durable.
   */
  readonly onThread?: (facts: { readonly nativeSessionId: string; readonly model?: string; readonly transcriptPath?: string }) => void
}

/**
 * Raised when the app-server stopped answering while a turn was running. The
 * caller reconnects: the thread record still holds the turn, and DSH must never
 * wait on a stream that is gone.
 */
export class CodexStreamLostError extends Error {
  /**
   * @param message - What stopped answering, and for how long.
   * @param cause - The read failure that proved the stream was gone.
   */
  constructor(message: string, override readonly cause?: unknown) {
    super(message)
    this.name = 'CodexStreamLostError'
  }
}

/** Native identity returned after the app-server turn settles. */
export interface CodexProtocolResult {
  readonly nativeSessionId: string
  /** Native turn id this run produced, retained for a later edit. */
  readonly turnId: string
  readonly cursor: number
  readonly model?: string
  readonly transcriptPath?: string
  readonly status: 'completed' | 'interrupted'
}

function object(value: unknown, label: string): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`federated-harness: Codex returned invalid ${label}`)
  }
  return value as JsonObject
}

function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`federated-harness: Codex returned invalid ${label}`)
  }
  return value
}

/**
 * Strip ANSI terminal escape sequences from a string.
 *
 * Codex's `aggregatedOutput` carries the raw terminal stream — npm and other
 * CLIs write dim (`\u001b[2m`), red (`\u001b[31m`), and reset (`\u001b[0m`)
 * sequences. The DSH-native tool card renders the output verbatim and shows
 * these as mojibake, and the model sees them as noise; strip them here. The
 * plugin's own cards (FederatedToolCards) also strip via this function —
 * the AnsiText styled renderer only fires for tool types the plugin owns.
 * @param text - raw terminal output.
 * @returns the same text with all escape sequences removed.
 */
function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/gu, '')
    .replace(/\u001b./gu, '')
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function json(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? 'null'
  } catch {
    return String(value)
  }
}

/**
 * Compose the readable failure one Codex error notification carries: what the
 * product printed, plus the detail it attached when it attached one.
 * @param error - `error` field of an error notification.
 * @returns the text a retry row and the turn's own failure both use.
 */
function codexErrorMessage(error: JsonObject | undefined): string {
  const message = optionalString(error?.message) ?? 'Codex request failed'
  const details = optionalString(error?.additionalDetails)
  return details === undefined || details === '' || details === message
    ? message
    : `${message} — ${details}`
}

function stringifyToolResult(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  return json(value)
}

/**
 * Build the app-server user input for one prompt or mid-turn message.
 * @param text - Message text.
 * @param images - Attached images, already decoded.
 * @returns App-server input items; the server accepts inline data URLs, so
 *   attached images need no temporary files on disk.
 */
export function codexTurnInput(text: string, images: readonly HarnessTurnImage[]): JsonObject[] {
  return [
    { type: 'text', text, text_elements: [] },
    ...images.map(image => ({
      type: 'image',
      url: `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`,
    })),
  ]
}

/** Split one unified diff body into DSH's pre/post text pair. */
function unifiedDiffText(diff: string): { oldText: string; newText: string } {
  const oldLines: string[] = []
  const newLines: string[] = []
  for (const line of diff.split('\n')) {
    if (
      line.startsWith('@@')
      || line.startsWith('---')
      || line.startsWith('+++')
      || line.startsWith('diff ')
      || line.startsWith('index ')
      || line.startsWith('new file')
      || line.startsWith('deleted file')
    ) continue
    if (line.startsWith('+')) {
      newLines.push(line.slice(1))
      continue
    }
    if (line.startsWith('-')) {
      oldLines.push(line.slice(1))
      continue
    }
    const text = line.startsWith(' ') ? line.slice(1) : line
    oldLines.push(text)
    newLines.push(text)
  }
  return { oldText: oldLines.join('\n'), newText: newLines.join('\n') }
}

/** One Codex file change row, converted into the diff card's own hunk shape. */
function fileChangeHunk(change: unknown): { path: string; oldText: string | null; newText: string } | undefined {
  if (typeof change !== 'object' || change === null || Array.isArray(change)) return
  const entry = change as Record<string, unknown>
  const path = typeof entry.path === 'string' && entry.path !== '' ? entry.path : undefined
  if (path === undefined) return
  const kind = typeof entry.kind === 'object' && entry.kind !== null
    ? (entry.kind as Record<string, unknown>).type
    : undefined
  const text = unifiedDiffText(typeof entry.diff === 'string' ? entry.diff : '')
  return {
    path,
    oldText: kind === 'add' ? null : text.oldText,
    newText: kind === 'delete' ? '' : text.newText,
  }
}

/**
 * Project one Codex `fileChange` item onto DSH's `write`/`edit` card shape.
 * DSH's diff card keys on those tool names and reads `file_path` plus the
 * pre/post text, so the aggregates consumed here are per-change diffs.
 */
function fileChangeTool(item: JsonObject): { name: string; arguments: unknown } {
  const changes = Array.isArray(item.changes) ? item.changes : []
  const first = changes.map(fileChangeHunk).find(hunk => hunk !== undefined)
  if (first === undefined) {
    return { name: 'edit', arguments: { file_path: '', old_string: '', new_string: '' } }
  }
  return first.oldText === null
    ? { name: 'write', arguments: { file_path: first.path, content: first.newText } }
    : {
        name: 'edit',
        arguments: { file_path: first.path, old_string: first.oldText, new_string: first.newText },
      }
}

/** Shell invocations whose last argument is the script the model wrote. */
const SHELL_SCRIPT_FLAGS = new Set(['-c', '-lc', '-ic', '/c', '-Command'])

function shellCommandText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (!Array.isArray(value) || !value.every(part => typeof part === 'string')) return undefined
  const parts = value as string[]
  const flag = parts.at(-2)
  return parts.length >= 3 && flag !== undefined && SHELL_SCRIPT_FLAGS.has(flag) ? parts.at(-1) : parts.join(' ')
}

/**
 * Present one tool call recorded in a Codex rollout thread through the DSH
 * card its arguments fit, the way live Codex items are presented.
 * @param name - function or custom tool name the rollout recorded.
 * @param argumentsText - the recorded arguments: JSON text, or for a custom
 * tool the JSON encoding of its raw input.
 * @returns card-facing name and arguments; unknown tools keep a `codex.` name and their arguments.
 */
export function codexRolloutTool(name: string, argumentsText: string): { name: string; arguments: unknown } {
  let parsed: unknown
  try {
    parsed = JSON.parse(argumentsText)
  } catch {
    parsed = argumentsText
  }
  const args = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as JsonObject : {}
  const text = (key: string): string | undefined => typeof args[key] === 'string' && args[key] !== '' ? args[key] as string : undefined
  switch (name) {
    case 'exec_command':
    case 'shell':
    case 'local_shell':
    case 'shell_command':
    case 'container.exec': {
      const command = shellCommandText(args.cmd ?? args.command)
      if (command === undefined) break
      const description = text('justification') ?? text('description')
      const workdir = text('workdir') ?? text('cwd')
      return { name: 'bash', arguments: { command,
        ...(description === undefined ? {} : { description: fitDescription(description) }),
        ...(workdir === undefined ? {} : { workdir }) } }
    }
    case 'apply_patch': {
      const input = typeof parsed === 'string' ? parsed : text('input') ?? text('patch')
      if (input !== undefined) return { name: 'apply_patch', arguments: { input } }
      break
    }
    case 'web_search':
      if (text('query') !== undefined) return { name: 'web_search', arguments: { queries: [text('query')] } }
      break
    default:
  }
  return { name: `codex.${name}`, arguments: typeof parsed === 'object' && parsed !== null ? parsed : { input: parsed } }
}

/** Longest command description one DSH card title carries. */
const MAX_COMMAND_DESCRIPTION_CHARS = 120

/** Fit one description into a card title. */
function fitDescription(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= MAX_COMMAND_DESCRIPTION_CHARS
    ? trimmed
    : `${trimmed.slice(0, MAX_COMMAND_DESCRIPTION_CHARS - 1)}…`
}

/**
 * Summarize Codex's own reading of a command. The `commandExecution` item
 * carries no model-authored description — `commandActions`, its best-effort
 * parse of what the command touches, is the only human-readable account the
 * app-server sends — so the card title is built from those actions.
 * @param actions - the item's `commandActions` array.
 * @param locale - target display language (`'en'` or `'zh'`).
 * @returns one summary per parsed action that names a target, in order.
 */
function commandActionSummaries(actions: unknown, locale: 'zh' | 'en' = 'en'): string[] {
  if (!Array.isArray(actions)) return []
  const summaries: string[] = []
  for (const action of actions) {
    if (typeof action !== 'object' || action === null || Array.isArray(action)) continue
    const entry = action as JsonObject
    const type = optionalString(entry.type)
    const path = optionalString(entry.path)
    switch (type) {
      case 'read': {
        const target = optionalString(entry.name) ?? path
        summaries.push(locale === 'zh'
          ? (target === undefined ? '读取文件' : `读取 ${target}`)
          : `Read ${target ?? 'a file'}`)
        break
      }
      case 'listFiles':
        summaries.push(locale === 'zh'
          ? (path === undefined ? '列出文件' : `列出 ${path} 中的文件`)
          : (path === undefined ? 'List files' : `List files in ${path}`))
        break
      case 'search': {
        const query = optionalString(entry.query)
        if (locale === 'zh') {
          const where = path === undefined ? '' : `在 ${path} 中`
          summaries.push(query === undefined ? `${where}搜索` : `${where}搜索 "${query}"`)
        } else {
          const where = path === undefined ? '' : ` in ${path}`
          summaries.push(query === undefined ? `Search${where}` : `Search "${query}"${where}`)
        }
        break
      }
      case 'unknown':
        // An unparsed command names no target; the command itself is the title.
        break
      default:
        break
    }
  }
  return summaries
}

/** Strip Codex's shell wrapper so an unparsed command reads as itself. */
function unwrapShellCommand(command: string): string {
  const body = /^\S*\/(?:zsh|bash|sh)\s+-\w*c\s+([\s\S]+)$/u.exec(command.trim())?.[1]
  if (body === undefined) return command.trim()
  const quote = body[0]
  return body.length > 1 && (quote === '"' || quote === "'") && body.endsWith(quote)
    ? body.slice(1, -1)
    : body
}

/**
 * Concise localized descriptions for common unparsed shell commands when
 * `locale === 'zh'`. English stays conservative to keep protocol test output
 * stable (`Run pnpm test`, `Run rg -n freeze`, etc.).
 */
function zhCommandHeuristic(body: string): string | undefined {
  const trimmed = body.trim()
  const firstSegment = trimmed.split(/\s*(?:&&|\|\||;|\|)\s*/u)[0]?.trim() ?? trimmed
  if (/^git\s+status\b/u.test(firstSegment)) return '检查 Git 状态'
  if (/^git\s+diff\b/u.test(firstSegment)) return '查看 Git 变更'
  if (/^git\s+log\b/u.test(firstSegment)) return '查看 Git 提交历史'
  if (/^git\s+branch\b/u.test(firstSegment)) return '查看 Git 分支'
  if (/^git\s+(?:add|commit|checkout|switch|merge|rebase|stash|pull|push)\b/u.test(firstSegment)) {
    const sub = /^git\s+(\S+)/u.exec(firstSegment)?.[1] ?? ''
    return `执行 git ${sub}`
  }
  if (/^(?:(?:pnpm|npm|yarn|bun)\s+(?:run\s+|exec\s+)?(?:test|vitest|jest)\b|vitest\b|pytest\b|cargo\s+test\b|go\s+test\b)/u.test(firstSegment)) {
    return '运行测试'
  }
  if (/^(?:(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:typecheck|check-types)\b|tsc\b)/u.test(firstSegment)) {
    return '检查 TypeScript 类型'
  }
  if (/^(?:(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?build\b|cargo\s+build\b|go\s+build\b|make\b)/u.test(firstSegment)) {
    return '构建项目'
  }
  if (/^(?:(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?lint\b|eslint\b|oxlint\b|ruff\s+check\b)/u.test(firstSegment)) {
    return '运行代码检查'
  }
  if (/^(?:rg|grep|ag)\b/u.test(firstSegment)) return '搜索代码内容'
  if (/^(?:find|fd)\b/u.test(firstSegment)) return '查找文件'
  if (/^(?:ls|tree)\b/u.test(firstSegment)) return '列出目录文件'
  return undefined
}

/**
 * Card title for one Codex command. Codex parses what a command touches and
 * sends that as `commandActions`; when the parse names nothing, the command
 * itself answers with its shell wrapper removed.
 * @param item - Codex `commandExecution` item.
 * @param locale - target display language (`'en'` or `'zh'`).
 * @returns the title DSH's terminal card shows beside `Bash`.
 */
function codexCommandDescription(item: JsonObject, locale: 'zh' | 'en' = 'en'): string {
  const explicit = optionalString(item.justification) ?? optionalString(item.description)
  if (explicit !== undefined) return fitDescription(explicit)
  const summaries = commandActionSummaries(item.commandActions, locale)
  if (summaries.length > 0) return fitDescription(summaries.join(locale === 'zh' ? '；' : '; '))
  const command = optionalString(item.command)
  if (command === undefined) return locale === 'zh' ? 'Codex 命令' : 'Codex command'
  return commandFallbackSummary(unwrapShellCommand(command), locale)
}

/**
 * Short intent line for commands Codex parsed no actions for (heredoc scripts
 * and other unparsed shapes): the running program and its shape instead of
 * the raw text — the full command stays on the expanded terminal card.
 * @param body - the command with its shell wrapper removed.
 * @param locale - target display language (`'en'` or `'zh'`).
 * @returns the fallback title DSH's terminal card shows beside `Bash`.
 */
function commandFallbackSummary(body: string, locale: 'zh' | 'en' = 'en'): string {
  const program = (/^\S+/u.exec(body)?.[0] ?? 'shell').split('/').at(-1) ?? 'shell'
  if (/<<-?\s*['"]?\w+/u.test(body)) {
    return locale === 'zh' ? `运行内联 ${program} 脚本` : `Run inline ${program} script`
  }
  if (locale === 'zh') {
    const heuristic = zhCommandHeuristic(body)
    if (heuristic !== undefined) return heuristic
    return fitDescription(`运行 ${body.split(/\s+/u).filter(Boolean).slice(0, 3).join(' ')}`)
  }
  return fitDescription(`Run ${body.split(/\s+/u).filter(Boolean).slice(0, 3).join(' ')}`)
}

function commandTool(item: JsonObject, locale: 'zh' | 'en' = 'en'): { name: string; arguments: unknown } {
  switch (item.type) {
    case 'commandExecution':
      return {
        // DSH's own terminal card keys on `bash` and reads
        // `command`/`description`/`workdir`; matching that shape here is what
        // makes an external command render as the native card. The title has
        // no model-authored text to read: Codex sends its own parse instead.
        name: 'bash',
        arguments: {
          command: item.command,
          description: codexCommandDescription(item, locale),
          workdir: item.cwd,
        },
      }
    case 'fileChange':
      return fileChangeTool(item)
    case 'mcpToolCall':
      return {
        name: `mcp__${String(item.server)}__${String(item.tool)}`,
        arguments: item.arguments,
      }
    case 'dynamicToolCall':
      return {
        name: item.namespace == null
          ? `codex.${String(item.tool)}`
          : `codex.${String(item.namespace)}.${String(item.tool)}`,
        arguments: item.arguments,
      }
    case 'webSearch':
      // DSH's web card reads `queries` for the `web_search` tool name.
      return {
        name: 'web_search',
        arguments: {
          queries: typeof item.query === 'string' ? [item.query] : [],
          action: item.action,
        },
      }
    case 'imageView':
      // DSH's read card reads `file_path`.
      return { name: 'read', arguments: { file_path: item.path } }
    case 'imageGeneration':
      return {
        name: 'codex.image_generation',
        arguments: {
          ...(item.prompt === undefined ? {} : { prompt: item.prompt }),
          ...(item.revisedPrompt == null ? {} : { revisedPrompt: item.revisedPrompt }),
          ...(item.transparentBackground == null ? {} : { transparentBackground: item.transparentBackground }),
        },
      }
    case 'collabAgentToolCall':
      return {
        name: `codex.${String(item.tool)}`,
        arguments: {
          prompt: item.prompt,
          model: item.model,
          reasoningEffort: item.reasoningEffort,
          receiverThreadIds: item.receiverThreadIds,
        },
      }
    case 'subAgentActivity':
      return {
        // DSH's chat groups bucket `subagent_*` names; keeping the prefix
        // renders orchestrator activity in the subagents group instead of the
        // generic "已调用工具" bucket.
        name: 'subagent_codex_activity',
        arguments: {
          kind: item.kind,
          agentPath: item.agentPath,
          agentThreadId: item.agentThreadId,
        },
      }
    default:
      return { name: `codex.${String(item.type)}`, arguments: item }
  }
}

/** Map a Codex tool item to the provider-neutral start event. */
export function codexToolStarted(item: JsonObject, locale: 'zh' | 'en' = 'en'): HarnessEvent | undefined {
  if (typeof item.id !== 'string') return
  if (![
    'commandExecution',
    'fileChange',
    'mcpToolCall',
    'dynamicToolCall',
    'webSearch',
    'imageView',
    'imageGeneration',
    'collabAgentToolCall',
    'subAgentActivity',
  ].includes(String(item.type))) return
  const mapped = commandTool(item, locale)
  return {
    type: 'tool-started',
    id: item.id,
    name: mapped.name,
    arguments: mapped.arguments,
  }
}

/**
 * Facts a completed item's card cannot state itself. Codex's `fileChange` item
 * is exactly `{type,id,changes,status}` — the app-server sends no failure text
 * — so the reason behind an approval and the workspace bound that made the
 * write need one are supplied by the connection that saw them.
 */
export interface CodexItemContext {
  /** Session workspace root; a change resolving outside it explains a sandbox refusal. */
  readonly cwd?: string
  /** Reason Codex recorded with this item's approval request, when it asked for one. */
  readonly approvalReason?: string
  /** Target language for synthesized command titles. */
  readonly locale?: 'zh' | 'en'
}

/** Resolve one path through its nearest existing ancestor, so a new leaf still resolves. */
function resolveRealPath(path: string): string | undefined {
  const missing: string[] = []
  let current = resolve(path)
  for (;;) {
    try {
      const real = realpathSync(current)
      return missing.length === 0 ? real : join(real, ...missing)
    } catch {
      const parent = dirname(current)
      if (parent === current) return undefined
      missing.unshift(basename(current))
      current = parent
    }
  }
}

/** Whether one resolved path is the workspace root or lies inside it. */
function insideWorkspace(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`)
}

/**
 * Name every changed path whose real location is outside the Session
 * workspace. The sandbox resolves symlinks, so a path that reads like a
 * workspace file can still be a write outside it.
 * @param changes - `changes` array of one Codex file-change item.
 * @param cwd - Session workspace root, when the connection knows it.
 * @returns one line per escaping change, naming the real target when a symlink moved it.
 */
export function fileChangesOutsideWorkspace(changes: unknown, cwd: string | undefined): string[] {
  if (cwd === undefined || !Array.isArray(changes)) return []
  const root = resolveRealPath(cwd)
  if (root === undefined) return []
  const outside: string[] = []
  for (const change of changes) {
    if (typeof change !== 'object' || change === null || Array.isArray(change)) continue
    const path = optionalString((change as JsonObject).path)
    if (path === undefined) continue
    const real = resolveRealPath(path)
    if (real === undefined || insideWorkspace(root, real)) continue
    // A symlink is what makes the escape non-obvious, so name the real target
    // only when it differs from the path Codex edited.
    outside.push(path === real ? path : `${path} -> ${real}`)
  }
  return outside
}

/** Changed paths one card explains before it summarizes the rest. */
const MAX_OUTSIDE_PATHS = 5

/**
 * Explanation lines a Codex file-change card cannot carry itself: what Codex
 * reported, why it asked to write, and every target that resolves outside the
 * Session workspace.
 * @param item - completed Codex file-change item.
 * @param context - workspace root and the item's recorded approval reason.
 * @returns lines to print above the change list, empty when nothing needs explaining.
 */
function fileChangeNotes(item: JsonObject, context: CodexItemContext | undefined): string[] {
  const notes: string[] = []
  if (item.status === 'failed' || item.status === 'declined') {
    notes.push(`Codex reported this file change as ${item.status}.`)
  }
  if (context?.approvalReason !== undefined) {
    notes.push(`Codex asked to retry outside its sandbox: ${context.approvalReason}`)
  }
  const outside = fileChangesOutsideWorkspace(item.changes, context?.cwd)
  if (outside.length > 0) {
    const shown = outside.slice(0, MAX_OUTSIDE_PATHS)
    const rest = outside.length - shown.length
    notes.push(`Outside the Session workspace: ${shown.join('; ')}${rest === 0 ? '' : `; and ${rest} more`}`)
  }
  return notes
}

/** Map a completed Codex tool item to one DSH result card. */
export function codexToolCompleted(item: JsonObject, context?: CodexItemContext): HarnessEvent | undefined {
  if (typeof item.id !== 'string') return
  let output: string
  let isError = false
  let meta: Record<string, unknown> | undefined
  switch (item.type) {
    case 'commandExecution':
      output = stripAnsi(optionalString(item.aggregatedOutput) ?? '')
      isError = item.status === 'failed' || item.status === 'declined'
      meta = {
        federatedHarness: {
          harness: 'codex',
          exitCode: item.exitCode ?? null,
          durationMs: item.durationMs ?? null,
          cwd: item.cwd ?? null,
        },
      }
      break
    case 'fileChange': {
      const notes = fileChangeNotes(item, context)
      output = notes.length === 0
        ? json(item.changes ?? [])
        : `${notes.join('\n')}\n\n${json(item.changes ?? [])}`
      isError = item.status === 'failed' || item.status === 'declined'
      const diffs = (Array.isArray(item.changes) ? item.changes : [])
        .map(fileChangeHunk)
        .filter(hunk => hunk !== undefined)
      meta = {
        federatedHarness: { harness: 'codex', changes: item.changes ?? [] },
        ...(diffs.length === 0 ? {} : { diffs }),
      }
      break
    }
    case 'mcpToolCall':
      output = mcpResultText(item.error ?? item.result)
      isError = item.error != null || item.status === 'failed'
        || (typeof item.result === 'object' && item.result !== null && !Array.isArray(item.result) && 'isError' in item.result && item.result.isError === true)
      meta = { federatedHarness: { harness: 'codex', mcpResult: item.result ?? null, mcpError: item.error ?? null } }
      break
    case 'dynamicToolCall':
      output = stringifyToolResult(item.contentItems)
      isError = item.success === false || item.status === 'failed'
      break
    case 'webSearch':
      output = stringifyToolResult(item.results ?? item.action ?? item.query)
      break
    case 'imageView':
      output = `Viewed image ${String(item.path)}`
      meta = { federatedHarness: { harness: 'codex', artifact: { kind: 'image', path: item.path } } }
      break
    case 'imageGeneration': {
      const savedPath = optionalString(item.savedPath)
      // The wire result carries the whole PNG as base64; inlining it drowns
      // the transcript (and every later request) in a wall of data. The card
      // shows the saved path — a local link — and the portable facts only.
      const revised = optionalString(item.revisedPrompt)
      output = savedPath === undefined
        ? stringifyToolResult(item.failure)
        : `Generated image: ${savedPath}${revised === undefined ? '' : `\nRevised prompt: ${revised}`}`
      isError = item.failure != null || item.status === 'failed'
      meta = {
        federatedHarness: {
          harness: 'codex',
          artifact: savedPath === undefined ? null : { kind: 'image', path: savedPath },
          revisedPrompt: item.revisedPrompt ?? null,
        },
      }
      break
    }
    case 'collabAgentToolCall':
      output = json({ status: item.status, agentsStates: item.agentsStates })
      isError = item.status === 'failed' || item.status === 'interrupted'
      break
    case 'subAgentActivity':
      output = json({ kind: item.kind, agentPath: item.agentPath, agentThreadId: item.agentThreadId })
      break
    default:
      return
  }
  return {
    type: 'tool-completed',
    id: item.id,
    output,
    isError,
    ...(meta === undefined ? {} : { meta }),
  }
}

/** One turn as the app-server's read-only history reports it. */
export interface CodexTurnSnapshot {
  readonly id: string
  /** `inProgress` while the owner still runs the turn; otherwise terminal. */
  readonly status: string
  readonly items: readonly JsonObject[]
  /** Structured terminal failure retained for reconnect classification. */
  readonly error?: JsonObject
}

/**
 * Whether one app-server failure means another client already owns the
 * thread's writer, so this process can never resume it.
 * @param error - Failure raised by `thread/resume` or `thread/start`.
 * @returns Whether the message reports the active-writer conflict.
 */
export function isActiveWriterConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /active writer/iu.test(message)
}

/**
 * Project one item from a turn snapshot into transcript events. A user message
 * is omitted because the DSH loop already owns it, and a tool that is still
 * running reports only its start.
 * @param item - Item as `thread/turns/list` returned it.
 * @returns Ordered events for that item; empty when it carries no content.
 */
export function codexItemEvents(item: JsonObject, context?: CodexItemContext): readonly HarnessEvent[] {
  const id = optionalString(item.id)
  if (id === undefined || item.type === 'userMessage') return []
  const content = assistantContent(item)
  if (content !== undefined) {
    return [{ type: 'assistant', id, phase: assistantPhase(item.phase), content }]
  }
  const started = codexToolStarted(item, context?.locale)
  const events = started === undefined ? [] : [started]
  if (item.status === 'inProgress') return events
  const completed = codexToolCompleted(item, context)
  return completed === undefined ? events : [...events, completed]
}

function assistantContent(item: JsonObject, accumulated?: string): readonly ContentBlock[] | undefined {
  switch (item.type) {
    case 'agentMessage': {
      const text = optionalString(item.text) ?? accumulated
      return text === undefined ? undefined : [{ type: 'text', text }]
    }
    case 'reasoning': {
      const texts = [
        ...(Array.isArray(item.summary) ? item.summary : []),
        ...(Array.isArray(item.content) ? item.content : []),
      ].filter((value): value is string => typeof value === 'string')
      const text = texts.join('\n') || accumulated
      return text === undefined ? undefined : [{ type: 'reasoning', text }]
    }
    case 'plan': {
      const text = optionalString(item.text) ?? accumulated
      return text === undefined ? undefined : [{ type: 'text', text }]
    }
    default:
      return
  }
}

function assistantPhase(value: unknown): 'commentary' | 'final' | 'unknown' {
  if (value === 'commentary') return 'commentary'
  if (value === 'final_answer') return 'final'
  return 'unknown'
}

function usageFromThread(value: unknown): TokenUsage | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  const input = value as JsonObject
  const total = typeof input.last === 'object' && input.last !== null && !Array.isArray(input.last)
    ? input.last as JsonObject
    : input
  const aggregateInputTokens = typeof total.inputTokens === 'number'
    ? total.inputTokens
    : typeof total.input_tokens === 'number' ? total.input_tokens : undefined
  const outputTokens = typeof total.outputTokens === 'number'
    ? total.outputTokens
    : typeof total.output_tokens === 'number' ? total.output_tokens : undefined
  if (!Number.isFinite(aggregateInputTokens) || !Number.isFinite(outputTokens)) return
  const cacheReadTokens = typeof total.cachedInputTokens === 'number'
    ? total.cachedInputTokens
    : typeof total.cached_input_tokens === 'number' ? total.cached_input_tokens : undefined
  const cacheWriteTokens = typeof total.cacheWriteInputTokens === 'number'
    ? total.cacheWriteInputTokens
    : typeof total.cache_write_input_tokens === 'number' ? total.cache_write_input_tokens : undefined
  const reasoningTokens = typeof total.reasoningOutputTokens === 'number'
    ? total.reasoningOutputTokens
    : typeof total.reasoning_output_tokens === 'number' ? total.reasoning_output_tokens : undefined
  const providerTotal = typeof total.totalTokens === 'number'
    ? total.totalTokens
    : typeof total.total_tokens === 'number' ? total.total_tokens : undefined
  const read = Number.isFinite(cacheReadTokens) ? cacheReadTokens as number : 0
  const written = Number.isFinite(cacheWriteTokens) ? cacheWriteTokens as number : 0
  const inputTokens = Math.max(0, (aggregateInputTokens as number) - read - written)
  return {
    inputTokens,
    outputTokens: outputTokens as number,
    ...(providerTotal === undefined || !Number.isFinite(providerTotal)
      ? {}
      : { totalTokens: providerTotal }),
    ...(read === 0 ? {} : { cacheReadTokens: read }),
    ...(written === 0 ? {} : { cacheWriteTokens: written }),
    ...(reasoningTokens === undefined || !Number.isFinite(reasoningTokens)
      ? {}
      : { reasoningTokens }),
  }
}

/**
 * Stable fingerprint of the cumulative thread token counter in
 * `thread/tokenUsage/updated`. Codex may re-emit the same snapshot between
 * items without issuing a new model request; matching signatures are ignored
 * so the previous request's `last` usage is not re-armed and double-counted.
 */
function usageTotalSignature(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const root = value as JsonObject
  const total = typeof root.total === 'object' && root.total !== null && !Array.isArray(root.total)
    ? root.total as JsonObject
    : undefined
  if (total === undefined) return undefined
  const inp = total.inputTokens ?? total.input_tokens
  const out = total.outputTokens ?? total.output_tokens
  const cached = total.cachedInputTokens ?? total.cached_input_tokens ?? 0
  const written = total.cacheWriteInputTokens ?? total.cache_write_input_tokens ?? 0
  const tot = total.totalTokens ?? total.total_tokens ?? ''
  if (typeof inp !== 'number' || typeof out !== 'number') return undefined
  return `${inp}:${String(cached)}:${String(written)}:${out}:${String(tot)}`
}

/**
 * Context capacity the app-server reports alongside a thread's token usage.
 * Codex resolves the window inside its own model catalog, so this is the only
 * place a DSH-side reader can learn it for the running route.
 * @param value - `tokenUsage` member of `thread/tokenUsage/updated`.
 * @returns the advertised window, or undefined when the report omits it.
 */
function contextWindowFromThread(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  const root = value as JsonObject
  for (const candidate of [root, root.last, root.total]) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue
    const entry = candidate as JsonObject
    const raw = entry.modelContextWindow ?? entry.model_context_window
    const window = Number(raw)
    if (Number.isFinite(window) && window > 0) return window
  }
  return undefined
}

const CODEX_CLIENT_CAPABILITIES = {
  experimentalApi: true,
  requestAttestation: false,
} as const

/** Build the legacy app-server handshake used by the federation plugin.
 * @param clientVersion - Version of the selected Codex distribution.
 * @returns The initialize arguments; the Codex process generates its own request headers.
 */
export function codexInitializeParams(clientVersion: string) {
  return {
    clientInfo: { name: 'codex-tui', version: clientVersion },
    capabilities: CODEX_CLIENT_CAPABILITIES,
  }
}

/** Stateful Codex app-server client for one resumed or newly created thread. */
export class CodexAppServerProtocol {
  private readonly transport: JsonRpcLineTransport
  private readonly completed = Promise.withResolvers<JsonObject>()
  private interruptTimer: NodeJS.Timeout | undefined
  private readonly accumulated = new Map<string, string>()
  /** In-flight mcpToolCall item id per turn: MCP approval elicitations name no itemId of their own. */
  private readonly mcpItemsByTurn = new Map<string, string>()
  /**
   * Reason Codex gave for each file-change approval, keyed by native item id.
   * The completed item repeats no failure text, so this is the only account of
   * why a write needed approval at all.
   */
  private readonly fileChangeReasons = new Map<string, string>()
  /** Retries this turn has reported so far, so each one numbers its own row. */
  private retryCount = 0
  /** Last failure notification Codex sent, kept for the turn's own failure text. */
  private lastError: JsonObject | undefined
  private threadId: string | undefined
  private turnId: string | undefined
  private pendingTurnId: string | undefined
  private model: string | undefined
  private transcriptPath: string | undefined
  private cursor = 0
  private closed = false
  private turnActive = false
  private latestUsage: TokenUsage | undefined
  /** Last cumulative `tokenUsage.total` signature observed on this connection. */
  private lastUsageTotalSignature: string | undefined
  /** When the app-server last said anything about the running turn. */
  private lastActivityAt = Date.now()
  private watchdog: NodeJS.Timeout | undefined
  private recovering = false
  /** Consecutive record reads that failed since the last answered one. */
  private lostAttempts = 0
  /**
   * Items this connection already published, keyed `<item id>:<start|done>`.
   * A recovery read replays the whole turn record, so it needs to know which of
   * those facts DSH already has — including the ones a previous connection sent.
   */
  private readonly delivered = new Set<string>()
  /** Serialize short projection work, without holding the queue for an approval decision. */
  private projections = Promise.resolve()
  private readonly rolloutReader = new CodexRolloutReader()
  private streamLost = false
  /** The last possible answer stays unpublished until late rollout evidence can be placed. */
  private pendingAnswer: Extract<HarnessEvent, { type: 'assistant' }> | undefined

  constructor(
    input: Readable,
    output: Writable,
    private readonly config: CodexProtocolConfig,
  ) {
    for (const key of config.delivered ?? []) this.delivered.add(key)
    this.transport = new JsonRpcLineTransport(input, output)
    this.transport.onNotification((method, params) => {
      this.nextCursor()
      void this.queueProjection(() => this.onNotification(method, params))
        .catch((error: unknown) => { this.completed.reject(error) })
    })
    this.transport.onRequest((method, params) => this.onRequest(method, params))
  }

  /** Initialize app-server and attach the configured persistent thread. */
  async initialize(): Promise<void> {
    this.transport.start()
    await this.transport.request('initialize', codexInitializeParams(this.config.clientVersion), this.config.signal)
    this.transport.notify('initialized')
    await this.transport.flush()
    const binding = this.config.binding
    const { orbit } = this.config
    if (orbit) {
      // Older servers silently ignore unknown thread/start fields. Never send them Router input.
      const version = /^0\.(\d+)\.\d+$/u.exec(this.config.clientVersion)
      if (!version || Number(version[1]) < 179 || binding || !this.config.developerInstructions) {
        throw new Error('Orbit needs a fresh, isolated Codex thread (verified with Codex CLI 0.179.0+)')
      }
    }
    const instructions = orbit ? {
      isolatedDynamicTools: true, environments: [], baseInstructions: 'You are the Orbit Router.',
      developerInstructions: this.config.developerInstructions,
      dynamicTools: orbit.tools.map(({ name, description, parameters }) => ({ type: 'function', name, description, inputSchema: parameters, deferLoading: false })),
    } : {
      ...(this.config.developerInstructions === undefined ? {} : { developerInstructions: this.config.developerInstructions }),
      ...(this.config.allowSubagents === false ? { config: { 'features.multi_agent': false } } : {}),
    }
    const response = binding === undefined
      ? await this.transport.request('thread/start', {
          cwd: this.config.cwd,
          ephemeral: !!orbit,
          approvalPolicy: codexApprovalFor(this.config.permission),
          approvalsReviewer: 'user',
          sandbox: this.config.permission.sandbox,
          ...(this.config.model === undefined ? {} : { model: this.config.model }),
          ...instructions,
        }, this.config.signal)
      : await this.transport.request('thread/resume', {
          threadId: binding.nativeSessionId,
          cwd: this.config.cwd,
          excludeTurns: true,
          approvalPolicy: codexApprovalFor(this.config.permission),
          approvalsReviewer: 'user',
          sandbox: this.config.permission.sandbox,
          ...(this.config.model === undefined ? {} : { model: this.config.model }),
          ...instructions,
        }, this.config.signal)
    const thread = object(object(response, 'thread response').thread, 'thread')
    if (orbit && thread.ephemeral !== true) throw new Error('Codex did not create an ephemeral Orbit thread')
    this.threadId = string(thread.id, 'thread id')
    if (this.config.developerInstructions !== undefined) this.config.onDeveloperInstructions?.(this.config.developerInstructions)
    this.model = optionalString(thread.model) ?? this.config.model ?? binding?.model
    this.transcriptPath = optionalString(thread.path) ?? binding?.transcriptPath
    this.config.onThread?.({
      nativeSessionId: this.threadId,
      ...(this.model === undefined ? {} : { model: this.model }),
      ...(this.transcriptPath === undefined ? {} : { transcriptPath: this.transcriptPath }),
    })
  }

  /**
   * Wait until one MCP server reports ready, so the first model request's
   * tool capture includes it. A server the app-server never configured (no
   * injection this turn) resolves immediately; the bounded timeout keeps a
   * slow or failed startup from stalling the turn.
   * @param name - MCP server name to wait for.
   * @param timeoutMs - longest wait before continuing regardless.
   */
  private async waitForMcpReady(name: string, timeoutMs: number): Promise<void> {
    if (this.mcpReady.has(name)) return
    const ready = new Promise<void>(resolve => {
      const existing = this.mcpReadyWaiters.get(name) ?? []
      existing.push(resolve)
      this.mcpReadyWaiters.set(name, existing)
    })
    const timeout = new Promise<void>(resolve => { setTimeout(resolve, timeoutMs).unref?.() })
    await Promise.race([ready, timeout])
  }

  /**
   * Resolve the selected skill on the receiving server for both direct and owner-routed input.
   * @param prompt - Delivered text including any handoff.
   * @param images - Attached images.
   * @param userText - Current draft without the handoff preamble.
   * @returns Native text, image and optional skill items.
   */
  async turnInput(prompt: string, images: readonly HarnessTurnImage[], userText = prompt): Promise<JsonObject[]> {
    if (this.config.orbit) return codexTurnInput(prompt, images)
    const skills = await codexSkillInput(this.transport, this.config.cwd, userText, this.config.signal)
    return [...codexTurnInput(prompt, images), ...skills]
  }

  /**
   * Start one turn and wait for the matching terminal notification.
   * @param prompt - Turn prompt.
   * @param images - Attached images, already decoded.
   * @param steering - Registrar that receives the sink for mid-turn messages
   *   once the app server has issued the active turn id.
   * @param userText - Current draft without the handoff preamble.
   * @returns Native identity and terminal status of the turn.
   */
  async run(
    prompt: string,
    images: readonly HarnessTurnImage[] = [],
    steering?: HarnessSteeringRegistrar,
    userText = prompt,
  ): Promise<CodexProtocolResult> {
    const threadId = this.threadId
    if (threadId === undefined) throw new Error('federated-harness: Codex protocol was not initialized')
    for (const server of ['dsh', 'dsh_federated'] as const) {
      if (this.config.mcpServers?.includes(server) === true) {
        await this.waitForMcpReady(server, 10_000)
      }
    }
    const collaborationMode = this.config.mode === 'plan' && this.model !== undefined
      ? {
          collaborationMode: {
            mode: 'plan',
            settings: { model: this.model, developer_instructions: null },
          },
        }
      : {}
    const response = object(await this.transport.request('turn/start', {
      threadId,
      input: await this.turnInput(prompt, images, userText),
      // The knobs can change between turns, so every turn restates the ceiling
      // the DSH Session currently holds instead of relying on the thread's.
      sandboxPolicy: codexSandboxPolicyFor(this.config.permission.sandbox, this.config.permission.network),
      approvalPolicy: codexApprovalFor(this.config.permission),
      approvalsReviewer: 'user',
      ...collaborationMode,
      ...(this.config.effort === undefined ? {} : { effort: this.config.effort }),
    }, this.config.signal), 'turn/start response')
    const turn = object(response.turn, 'turn/start turn')
    const turnId = string(turn.id, 'turn id')
    this.config.onMessage?.([prompt], images)
    this.config.onPromptAccepted?.()
    this.commitTurnId(turnId)
    this.turnActive = true
    this.lastActivityAt = Date.now()
    this.startWatchdog()
    steering?.(message => this.steer(message))
    const terminal = await this.completed.promise.finally(() => {
      this.turnActive = false
      this.stopWatchdog()
    })
    this.publishAnswer()
    const status = terminal.status
    if (status !== 'completed' && status !== 'interrupted') {
      // The turn's own failure carries what Codex last said, so a failed turn
      // reads as the upstream reason rather than a bare status word.
      const error = typeof terminal.error === 'object' && terminal.error !== null ? terminal.error : this.lastError
      throw nativeHarnessError(`federated-harness: Codex turn ended with status ${String(status)}`
        + `: ${codexErrorMessage(object(error ?? {}, 'turn error'))}`, error)
    }
    return {
      nativeSessionId: threadId,
      turnId,
      cursor: this.cursor,
      status,
      ...(this.model === undefined ? {} : { model: this.model }),
      ...(this.transcriptPath === undefined ? {} : { transcriptPath: this.transcriptPath }),
    }
  }

  /**
   * Forward one user message into the active turn.
   * @param message - Mid-turn text and images.
   * @throws {Error} when the turn already settled, no turn is active, or the
   *   app server refuses same-turn input (for example a non-steerable turn).
   */
  async steer(message: HarnessSteerMessage): Promise<void> {
    const threadId = this.threadId
    const turnId = this.turnId ?? this.pendingTurnId
    if (this.closed || !this.turnActive || threadId === undefined || turnId === undefined) {
      throw new Error('federated-harness: Codex has no active turn to steer')
    }
    await this.transport.request('turn/steer', {
      threadId,
      expectedTurnId: turnId,
      input: await this.turnInput(message.text, message.images),
    }, this.config.signal)
    this.config.onMessage?.([message.text], message.images)
  }

  /**
   * Read a thread's newest turns through the app-server's history API. Reading
   * stays available while another Codex client owns the thread's writer, which
   * is what lets a follower project a turn its owner is running.
   * @param threadId - Thread to page.
   * @param limit - Maximum turns to return, newest first.
   * @returns Turns with their items; empty when the server reports none.
   */
  async readTurns(threadId: string, limit: number): Promise<readonly CodexTurnSnapshot[]> {
    const response = object(await this.transport.request('thread/turns/list', {
      threadId,
      limit,
      itemsView: 'full',
    }, this.config.signal), 'thread/turns/list response')
    if (!Array.isArray(response.data)) return []
    const turns: CodexTurnSnapshot[] = []
    for (const entry of response.data) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
      const turn = entry as JsonObject
      const id = optionalString(turn.id)
      if (id === undefined) continue
      turns.push({
        id,
        status: optionalString(turn.status) ?? 'inProgress',
        ...(typeof turn.error === 'object' && turn.error !== null && !Array.isArray(turn.error) ? { error: turn.error as JsonObject } : {}),
        items: Array.isArray(turn.items)
          ? turn.items.filter((item): item is JsonObject =>
              typeof item === 'object' && item !== null && !Array.isArray(item))
          : [],
      })
    }
    return turns
  }

  /**
   * Drop every turn from `beforeTurnId` onward, so the next turn replaces the
   * conversation from there instead of continuing it. File changes stay as they
   * are: Codex rewrites history, never the workspace.
   * @param threadId - Resumed thread whose durable history is rewritten.
   * @param beforeTurnId - Turn excluded from the replacement, with every later turn.
   */
  async revert(threadId: string, beforeTurnId: string): Promise<void> {
    await this.transport.request('thread/revert', { threadId, beforeTurnId }, this.config.signal)
  }

  /** Best-effort native interruption; local process cleanup remains authoritative. */
  interrupt(): void {
    if (this.closed) return
    const turnId = this.turnId ?? this.pendingTurnId
    if (this.threadId !== undefined && turnId !== undefined) {
      void this.transport.request('turn/interrupt', {
        threadId: this.threadId,
        turnId,
      }).catch(() => {})
    }
    // The server does not always answer an interrupt with a terminal
    // notification, and an early interrupt can arrive before the turn id
    // exists; settle the local turn so DSH never waits on it forever.
    this.interruptTimer ??= setTimeout(() => {
      this.completed.resolve({ status: 'interrupted' })
    }, INTERRUPT_GRACE_MS)
    this.interruptTimer.unref?.()
  }

  /**
   * Detach listeners, reject outstanding requests, and settle an active turn as
   * interrupted. An already settled turn keeps its original result.
   */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.stopWatchdog()
    if (this.interruptTimer !== undefined) clearTimeout(this.interruptTimer)
    this.interruptTimer = undefined
    this.transport.close()
    this.completed.resolve({ status: 'interrupted' })
  }

  /**
   * Replay the unread tail after the newest durable item in Codex history
   * order. A final answer can be written to DSH after newer native items.
   * @param projectedItemIds - Assistant and tool ids already represented in DSH.
   */
  async catchUp(projectedItemIds: ReadonlySet<string>): Promise<void> {
    const threadId = this.threadId
    if (threadId === undefined || projectedItemIds.size === 0) return
    const turns = await this.readTurns(threadId, RECOVERY_TURNS_PAGE)
    const items = [...turns].reverse().flatMap(turn => turn.items)
    const anchor = items.findLastIndex(item => typeof item.id === 'string' && projectedItemIds.has(item.id))
    // Unmatched history is indistinguishable from a new binding or an old page.
    if (anchor < 0) return
    for (const item of items.slice(anchor + 1)) {
      // A previous turn's open call cannot settle in the new projector.
      if (item.status === 'inProgress') continue
      for (const event of codexItemEvents(item, { cwd: this.config.cwd })) this.publishItemEvent(event)
    }
  }

  /**
   * Item keys this connection published. A successor connection seeds itself
   * with them, so a reconnect never repeats a fact DSH already has.
   * @returns Delivery keys of every item event this connection emitted.
   */
  deliveredKeys(): readonly string[] {
    return [...this.delivered]
  }

  /**
   * Turn this connection is running, as far as it got to know it.
   * @returns The committed or early-notified turn id, when there is one.
   */
  activeTurnId(): string | undefined {
    return this.turnId ?? this.pendingTurnId
  }

  private publishItemEvent(event: HarnessEvent): void {
    const key = deliveredKey(event)
    if (key === undefined || this.delivered.has(key)) return
    this.delivered.add(key)
    this.config.emit(event)
  }

  private queueProjection(work: () => void | Promise<void>): Promise<void> {
    const result = this.projections.then(() => { if (!this.closed && !this.streamLost) return work() })
    // The caller observes this work's failure; subsequent notifications still have a queue.
    this.projections = result.then(() => {}, (_error: unknown) => {})
    return result
  }

  private readRollout(turnId: string | undefined): Promise<CodexRolloutTurn> | undefined {
    if (turnId === undefined || this.threadId === undefined || this.transcriptPath === undefined) return
    return this.rolloutReader.read(this.transcriptPath, this.threadId, turnId)
  }

  private recoverFailedCommands(
    rollout: CodexRolloutTurn, before: string | undefined, preferNative?: ReadonlySet<string>,
  ): void {
    if (this.closed || rollout.failures.length === 0) return
    const anchor = before === undefined ? undefined : rollout.anchors.get(before)
    if (before !== undefined && anchor === undefined) return
    let lastPublished = -1
    if (anchor !== undefined) {
      for (const [id, position] of rollout.anchors) {
        if (this.delivered.has(`${id}:start`) || this.delivered.has(`${id}:done`)) lastPublished = Math.max(lastPublished, position)
      }
    }
    for (const command of rollout.failures) {
      if (this.delivered.has(`${command.id}:done`) || preferNative?.has(command.id)) continue
      const started = this.delivered.has(`${command.id}:start`)
      if (anchor !== undefined && (command.resultPosition >= anchor || (!started && lastPublished > command.callPosition))) continue
      // No reliable position remains for a missing card at settlement. Keep its
      // diagnostic separate from the command's original output and mark the card.
      const unplaced = anchor === undefined && !started
      const description = unplaced ? 'Recovered from Codex log (original position unavailable)' : `Run ${command.command}`
      if (!started) this.publishItemEvent({
        type: 'tool-started', id: command.id, name: 'bash', historyItem: false,
        arguments: { command: command.command, description, workdir: command.cwd ?? this.config.cwd },
      })
      const output = stripAnsi(command.output)
      this.publishItemEvent({
        type: 'tool-completed', id: command.id, output: unplaced ? `${description}\n\n${output}` : output, isError: true,
        meta: { federatedHarness: { harness: 'codex', exitCode: command.exitCode, cwd: command.cwd ?? null } },
      })
    }
  }

  private beforeItem(id: string, rollout?: CodexRolloutTurn, preferNative?: ReadonlySet<string>): void {
    if (this.pendingAnswer !== undefined && this.pendingAnswer.phase !== 'final' && this.pendingAnswer.id !== id) {
      if (rollout !== undefined) this.recoverFailedCommands(rollout, this.pendingAnswer.id, preferNative)
      this.publishAnswer()
    }
    if (rollout !== undefined) this.recoverFailedCommands(rollout, id, preferNative)
  }

  private publishAnswer(): void {
    if (this.pendingAnswer === undefined) return
    const answer = this.pendingAnswer
    this.pendingAnswer = undefined
    this.publishItemEvent(answer)
  }

  private settleProjection(rollout?: CodexRolloutTurn): void {
    if (this.closed) return
    if (rollout !== undefined) {
      if (this.pendingAnswer !== undefined) this.recoverFailedCommands(rollout, this.pendingAnswer.id)
      this.recoverFailedCommands(rollout, undefined)
    }
    this.publishAnswer()
  }

  private projectItemEvent(event: HarnessEvent, item: JsonObject): void {
    if (this.transcriptPath !== undefined && event.type === 'assistant' && item.type === 'agentMessage' && event.phase !== 'commentary') {
      if (this.pendingAnswer !== undefined && this.pendingAnswer.id !== event.id) this.publishAnswer()
      this.pendingAnswer ??= event
      return
    }
    this.publishItemEvent(event)
  }

  private async projectActiveSnapshot(turn: CodexTurnSnapshot): Promise<void> {
    const rollout = await this.readRollout(turn.id)
    if (this.closed) return
    const items = turn.items.map(item => ({ item, events: codexItemEvents(item, this.itemContext(optionalString(item.id) ?? '')) }))
    const preferNative = new Set(items.flatMap(({ events }) => events.flatMap(event => event.type === 'tool-completed' ? [event.id] : [])))
    for (const { item, events } of items) {
      const id = optionalString(item.id)
      if (id === undefined || !events.some(event => {
        const key = deliveredKey(event)
        return key !== undefined && !this.delivered.has(key)
      })) continue
      this.beforeItem(id, rollout, preferNative)
      for (const event of events) this.projectItemEvent(event, item)
    }
    if (turn.status !== 'inProgress') this.settleProjection(rollout)
  }

  /**
   * Follow one turn through the thread record until it ends. Used after a
   * reconnect, where the record is the only account of a turn whose live
   * stream is gone.
   * @param turnId - Turn the lost connection reported, when it got that far.
   * @param options - Poll interval and how long the follow may last.
   * @returns The status the record ended with, or `unknown` at the deadline.
   */
  async follow(
    turnId: string | undefined,
    options: { readonly pollMs: number; readonly deadlineMs: number },
  ): Promise<{ readonly status: CodexFollowedStatus; readonly turnId: string | undefined; readonly error?: JsonObject }> {
    const threadId = this.threadId
    if (threadId === undefined) throw new Error('federated-harness: Codex protocol was not initialized')
    const deadline = Date.now() + options.deadlineMs
    let current: CodexTurnSnapshot | undefined
    for (;;) {
      const turns = await this.readTurns(threadId, RECOVERY_TURNS_PAGE)
      const found = turnId === undefined ? turns[0] : turns.find(turn => turn.id === turnId)
      if (found !== undefined) {
        current = found
        await this.queueProjection(() => this.projectActiveSnapshot(found))
        if (found.status !== 'inProgress') {
          return { status: codexFollowedStatus(found.status), turnId: found.id, ...(found.error === undefined ? {} : { error: found.error }) }
        }
      }
      if (Date.now() >= deadline) return { status: 'unknown', turnId: current?.id ?? turnId }
      await delay(options.pollMs)
    }
  }

  /**
   * Keep one timer that notices an app-server which stopped talking while a
   * turn still runs. A record read stays available even then, so DSH catches up
   * on items that never arrived instead of waiting on a stream that is gone.
   */
  private startWatchdog(): void {
    this.watchdog ??= setInterval(() => { void this.recoverFromStream() }, this.config.stallMs)
    this.watchdog.unref?.()
  }

  private stopWatchdog(): void {
    if (this.watchdog !== undefined) clearInterval(this.watchdog)
    this.watchdog = undefined
  }

  /**
   * Re-read the running turn after the stream went quiet: publish what this
   * connection never delivered and settle the turn when the record already
   * ended. Reads that keep failing mean the stream is gone, which the turn then
   * reports as {@link CodexStreamLostError} instead of waiting forever.
   */
  private async recoverFromStream(): Promise<void> {
    if (this.closed || this.recovering || !this.turnActive) return
    if (Date.now() - this.lastActivityAt < this.config.stallMs) return
    const threadId = this.threadId
    if (threadId === undefined) return
    this.recovering = true
    try {
      const turns = await this.readTurns(threadId, RECOVERY_TURNS_PAGE)
      this.lastActivityAt = Date.now()
      this.lostAttempts = 0
      const current = this.currentRecordedTurn(turns)
      if (current === undefined) return
      await this.queueProjection(async () => {
        if (!this.turnActive) return
        await this.projectActiveSnapshot(current)
        if (current.status !== 'inProgress') this.completed.resolve({ id: current.id, status: current.status })
      })
    } catch (error: unknown) {
      this.lostAttempts += 1
      if (this.lostAttempts < this.config.streamAttempts) return
      await this.queueProjection(() => {
        if (!this.turnActive) return
        this.streamLost = true
        this.completed.reject(new CodexStreamLostError(
          `federated-harness: the Codex app-server stopped answering mid-turn after `
          + `${Math.round((Date.now() - this.lastActivityAt) / 1000)}s: `
          + `${error instanceof Error ? error.message : String(error)}`,
          error,
        ))
      })
    } finally {
      this.recovering = false
    }
  }

  /** The recorded turn this connection runs, or the newest one it never saw. */
  private currentRecordedTurn(turns: readonly CodexTurnSnapshot[]): CodexTurnSnapshot | undefined {
    const id = this.turnId ?? this.pendingTurnId
    if (id === undefined) return turns[0]
    return turns.find(turn => turn.id === id)
  }

  private nextCursor(): void {
    this.cursor += 1
    this.lastActivityAt = Date.now()
  }

  private validateIds(params: JsonObject): void {
    if (params.threadId !== this.threadId) {
      throw new Error('federated-harness: Codex request referenced another thread')
    }
    if (params.turnId === null || params.turnId === undefined) return
    const turnId = string(params.turnId, 'server request turn id')
    if (this.turnId === undefined) {
      if (this.pendingTurnId !== undefined && this.pendingTurnId !== turnId) {
        throw new Error('federated-harness: Codex referenced conflicting turns')
      }
      this.pendingTurnId = turnId
      return
    }
    if (turnId !== this.turnId) {
      throw new Error('federated-harness: Codex request referenced another turn')
    }
  }

  private commitTurnId(id: string): void {
    if (this.pendingTurnId !== undefined && this.pendingTurnId !== id) {
      throw new Error('federated-harness: Codex turn response disagreed with early notifications')
    }
    this.turnId = id
  }

  /** Codex's MCP approval metadata; ordinary server forms are not tool approvals. */
  private mcpApprovalMeta(params: JsonObject): JsonObject | undefined {
    const meta = params._meta
    if (typeof meta !== 'object' || meta === null) return undefined
    const fields = meta as JsonObject
    return fields.codex_approval_kind === 'mcp_tool_call' && fields.tool_params !== undefined ? fields : undefined
  }

  /** Identify a read only on the injected bridge; strict or sensitive reviews stay with the reviewer. */
  private bridgeReadFields(params: JsonObject, meta: JsonObject): { bridgeRead?: ReadRule } {
    const server = params.serverName === 'dsh' || params.serverName === 'dsh_federated' ? params.serverName : undefined
    if (server === undefined || !this.config.mcpServers?.includes(server) || params.mode !== 'form'
      || (meta.codex_sensitive_action !== undefined && meta.codex_sensitive_action !== false)
      || (meta.codex_strict_auto_review !== undefined && meta.codex_strict_auto_review !== false)) return {}
    const marker = typeof meta.tool_description === 'string'
      ? /^\[DSH reader: (dsh_[a-z_]+)\]\n/u.exec(meta.tool_description)?.[1] : undefined
    if (meta.tool_name !== undefined) {
      if (typeof meta.tool_name !== 'string' || (marker !== undefined && marker !== meta.tool_name)) return {}
      return bridgeReadRule(server, `mcp__${server}__${meta.tool_name}`)
    }
    if (marker === undefined || params.message !== `Allow the ${server} MCP server to run tool "${marker}"?`) return {}
    return bridgeReadRule(server, `mcp__${server}__${marker}`)
  }

  /** The in-flight mcpToolCall item id an elicitation asks about, when the turn streamed one. */
  private mcpItemFor(params: JsonObject): string | undefined {
    const turnId = optionalString(params.turnId)
    if (turnId === undefined) return undefined
    const itemId = this.mcpItemsByTurn.get(turnId)
    return itemId !== undefined && this.delivered.has(`${itemId}:start`) ? itemId : undefined
  }

  private async approval(params: JsonObject, name: string, argumentsValue: unknown, readFields: { bridgeRead?: ReadRule } = {}): Promise<boolean> {
    this.validateIds(params)
    await this.queueProjection(async () => {
      const itemId = string(params.itemId, 'approval item id')
      if (this.delivered.has(`${itemId}:start`)) return
      const rollout = await this.readRollout(optionalString(params.turnId) ?? this.activeTurnId())
      if (this.closed) return
      this.beforeItem(itemId, rollout)
      this.publishItemEvent({ type: 'tool-started', id: itemId, name, arguments: argumentsValue })
    })
    if (this.closed || this.streamLost) return false
    const reason = optionalString(params.reason)
    return await this.config.interaction.approve({
      nativeCallId: string(params.itemId, 'approval item id'),
      toolName: name,
      ...readFields,
      ...(reason === undefined ? {} : { reason }),
      arguments: argumentsValue,
      signal: this.config.signal,
    })
  }

  private async onRequest(method: string, params: JsonObject): Promise<unknown> {
    this.nextCursor()
    await this.projections
    if (this.closed || this.streamLost) throw new Error('federated-harness: Codex connection no longer active')
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const allowed = await this.approval(
          params,
          'codex.command_execution',
          { command: params.command, cwd: params.cwd, kind: params.kind },
        )
        return { decision: allowed ? 'accept' : 'decline' }
      }
      case 'item/fileChange/requestApproval': {
        // Codex asks only after its own sandboxed attempt failed, and the
        // completed item repeats none of that; keep the reason for its card.
        const itemId = optionalString(params.itemId)
        const reason = optionalString(params.reason)
        if (itemId !== undefined && reason !== undefined) this.fileChangeReasons.set(itemId, reason)
        const allowed = await this.approval(params, 'codex.file_change', { grantRoot: params.grantRoot })
        return { decision: allowed ? 'accept' : 'decline' }
      }
      case 'item/permissions/requestApproval': {
        const allowed = await this.approval(params, 'codex.permissions', params.permissions)
        return { permissions: allowed ? params.permissions ?? {} : {}, scope: 'turn' }
      }
      case 'item/tool/requestUserInput': {
        this.validateIds(params)
        const answers: Record<string, { answers: string[] }> = {}
        const questions = Array.isArray(params.questions) ? params.questions : []
        for (const raw of questions) {
          const question = object(raw, 'user-input question')
          const id = string(question.id, 'user-input question id')
          const options = Array.isArray(question.options)
            ? question.options.flatMap((option): string[] => {
                const value = object(option, 'user-input option').label
                return typeof value === 'string' ? [value] : []
              })
            : undefined
          const header = optionalString(question.header)
          const answer = await this.config.interaction.ask({
            id,
            question: string(question.question, 'user-input question'),
            ...(header === undefined ? {} : { header }),
            ...(options === undefined ? {} : { options }),
            signal: this.config.signal,
          })
          answers[id] = { answers: [...answer.selected, ...(answer.custom === undefined ? [] : [answer.custom])] }
        }
        return { answers }
      }
      case 'mcpServer/elicitation/request': {
        this.validateIds(params)
        // Codex routes MCP tool-call approvals through the elicitation channel:
        // the approval kind rides `_meta.codex_approval_kind`, and the ask names
        // the pending call through the item stream rather than an itemId. A
        // remaining form elicitation is a server question this adapter cannot
        // render, so it declines.
        const meta = this.mcpApprovalMeta(params)
        if (meta !== undefined) {
          const itemId = this.mcpItemFor(params) ?? `elicitation:${string(params.turnId, 'elicitation turn id')}`
          const message = optionalString(params.message)
          const allowed = await this.approval(
            { ...params, itemId, ...(message === undefined ? {} : { reason: message }) },
            'codex.mcpToolCall',
            meta.tool_params,
            this.bridgeReadFields(params, meta),
          )
          return { action: allowed ? 'accept' : 'decline', content: null, _meta: null }
        }
        return { action: 'decline', content: null, _meta: null }
      }
      case 'item/tool/call': {
        this.validateIds(params)
        const callId = string(params.callId, 'dynamic tool call id')
        const name = params.namespace == null
          ? `codex.${String(params.tool)}`
          : `codex.${String(params.namespace)}.${String(params.tool)}`
        this.publishItemEvent({ type: 'tool-started', id: callId, name, arguments: params.arguments })
        const orbit = this.config.orbit
        if (orbit && !this.config.signal.aborted && params.namespace == null && typeof params.tool === 'string'
          && orbit.tools.some(tool => tool.name === params.tool)) {
          const response = await orbit.execute(params.tool, object(params.arguments, 'Orbit arguments'))
          const output = JSON.stringify(response.result)
          this.delivered.add(`${callId}:done`)
          this.config.emit({ type: 'tool-completed', id: callId, output, isError: !!response.isError })
          return { success: !response.isError, contentItems: [{ type: 'inputText', text: output }] }
        }
        const output = 'This managed Codex adapter cannot execute host-supplied dynamic tools. Use an attached native host provider for desktop capabilities.'
        this.delivered.add(`${callId}:done`)
        this.config.emit({ type: 'tool-completed', id: callId, output, isError: true })
        return { success: false, contentItems: [{ type: 'inputText', text: output }] }
      }
      default: {
        // Codex adds review families a client never enumerated (network
        // access, MCP tool calls, later additions). Each one is an approval
        // ask, so it goes to the DSH decision point — where the reviewer
        // answers it — instead of failing the turn on an unknown method.
        if (method.endsWith('/requestApproval')) {
          const family = method.replace(/^item\//u, '').replace('/requestApproval', '')
          const allowed = await this.approval(params, `codex.${family}`, params)
          return { decision: allowed ? 'accept' : 'decline' }
        }
        throw new Error(`federated-harness: unsupported Codex server request ${JSON.stringify(method)}`)
      }
    }
  }

  private appendDelta(itemId: unknown, delta: unknown, channel?: 'reasoning'): void {
    if (typeof itemId !== 'string' || typeof delta !== 'string') return
    this.accumulated.set(itemId, `${this.accumulated.get(itemId) ?? ''}${delta}`)
    this.config.emit({
      type: 'assistant-delta',
      id: itemId,
      text: delta,
      ...(channel === undefined ? {} : { channel }),
    })
  }

  /**
   * Facts a completed item's card cannot state itself: the Session workspace
   * the sandbox is bounded by, and the reason recorded with this item's
   * approval request.
   * @param nativeId - the item's own protocol id.
   * @returns the projection context for this item.
   */
  private itemContext(nativeId: string): CodexItemContext {
    const approvalReason = this.fileChangeReasons.get(nativeId)
    return {
      cwd: this.config.cwd,
      ...(this.config.locale === undefined ? {} : { locale: this.config.locale }),
      ...(approvalReason === undefined ? {} : { approvalReason }),
    }
  }

  private async projectLiveItem(turnId: string | undefined, item: JsonObject, started: boolean): Promise<void> {
    const id = optionalString(item.id)
    if (id === undefined) return
    let event: HarnessEvent | undefined
    if (started) event = codexToolStarted(item, this.config.locale)
    else {
      const content = assistantContent(item, this.accumulated.get(id))
      this.accumulated.delete(id)
      event = content === undefined ? codexToolCompleted(item, this.itemContext(id)) : {
        type: 'assistant', id, phase: assistantPhase(item.phase), content,
        ...(this.model === undefined ? {} : { model: this.model }),
      }
    }
    if (event === undefined) return
    const key = deliveredKey(event)
    if (key === undefined || this.delivered.has(key)) return
    const rollout = await this.readRollout(turnId)
    if (this.closed) return
    this.beforeItem(id, rollout)
    if (event.type === 'tool-completed' && item.type === 'commandExecution' && !this.delivered.has(`${id}:start`)) {
      const start = codexToolStarted(item, this.config.locale)
      if (start !== undefined) this.publishItemEvent(start)
    }
    if (event.type === 'assistant' && this.latestUsage !== undefined) {
      // Consume each model request's usage once so later items in the same turn
      // do not re-attach and double-count the previous request's tokens.
      event = { ...event, usage: this.latestUsage }
      this.latestUsage = undefined
    }
    this.projectItemEvent(event, item)
  }

  private async projectDelta(params: JsonObject, channel?: 'reasoning'): Promise<void> {
    const id = optionalString(params.itemId)
    if (id === undefined || typeof params.delta !== 'string' || this.pendingAnswer?.id === id || this.delivered.has(`${id}:done`)) return
    if (!this.accumulated.has(id)) {
      const rollout = await this.readRollout(optionalString(params.turnId) ?? this.activeTurnId())
      if (this.closed) return
      this.beforeItem(id, rollout)
    }
    this.appendDelta(id, params.delta, channel)
  }

  /** MCP servers whose startupStatus reached ready on this connection. */
  private readonly mcpReady = new Set<string>()
  /** Waiters for one MCP server's ready notification. */
  private readonly mcpReadyWaiters = new Map<string, (() => void)[]>()

  private async onNotification(method: string, params: JsonObject): Promise<void> {
    if (params.threadId !== undefined && this.threadId !== undefined && params.threadId !== this.threadId) return
    switch (method) {
      case 'mcpServer/startupStatus/updated': {
        // The first model request captures the step's tool set; a server that
        // is still starting is omitted entirely (`omitting MCP server without
        // an exact ready client`). Recording readiness here lets run() hold
        // turn/start until the injected federated server is visible.
        const name = typeof params.name === 'string' ? params.name : undefined
        if (name !== undefined && params.status === 'ready') {
          this.mcpReady.add(name)
          for (const wake of this.mcpReadyWaiters.get(name) ?? []) wake()
          this.mcpReadyWaiters.delete(name)
        }
        return
      }
      case 'turn/plan/updated': {
        const todos = nativeTodos(Array.isArray(params.plan) ? params.plan.map(raw => {
          const entry = typeof raw === 'object' && raw !== null ? raw as JsonObject : undefined
          return entry === undefined ? raw : { ...entry, status: entry.status === 'inProgress' ? 'in_progress' : entry.status }
        }) : undefined)
        if (todos !== undefined) this.config.emit({ type: 'tasks', todos })
        return
      }
      case 'turn/started': {
        const turn = object(params.turn, 'turn/started turn')
        if (this.turnId === undefined) this.pendingTurnId = string(turn.id, 'turn/started id')
        return
      }
      case 'item/agentMessage/delta':
      case 'item/plan/delta':
        return this.projectDelta(params)
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        return this.projectDelta(params, 'reasoning')
      case 'item/started': {
        const item = object(params.item, 'started item')
        const turnId = optionalString(params.turnId)
        await this.projectLiveItem(turnId ?? this.activeTurnId(), item, true)
        if (turnId !== undefined && item.type === 'mcpToolCall') {
          this.mcpItemsByTurn.set(turnId, string(item.id, 'mcp tool call item id'))
        }
        return
      }
      case 'item/completed': {
        const item = object(params.item, 'completed item')
        const turnId = optionalString(params.turnId)
        await this.projectLiveItem(turnId ?? this.activeTurnId(), item, false)
        if (turnId !== undefined && item.type === 'mcpToolCall') this.mcpItemsByTurn.delete(turnId)
        return
      }
      case 'thread/tokenUsage/updated': {
        const signature = usageTotalSignature(params.tokenUsage)
        if (signature === undefined || signature !== this.lastUsageTotalSignature) {
          this.lastUsageTotalSignature = signature
          this.latestUsage = usageFromThread(params.tokenUsage)
        }
        const contextWindow = contextWindowFromThread(params.tokenUsage)
        if (contextWindow !== undefined) this.config.emit({ type: 'accounting', contextWindow })
        return
      }
      case 'turn/completed': {
        const turn = object(params.turn, 'turn/completed turn')
        const id = string(turn.id, 'turn/completed id')
        if (this.turnId === undefined) this.pendingTurnId = id
        if (this.turnId !== undefined && id !== this.turnId) return
        this.settleProjection(await this.readRollout(id))
        this.completed.resolve(turn)
        return
      }
      case 'error': {
        // Codex retries a transient upstream failure inside the turn and reports
        // each attempt here, so the retries become rows of their own; a terminal
        // error (willRetry false) fails the turn with the same words.
        const error = object(params.error, 'error notification')
        const message = codexErrorMessage(error)
        this.lastError = error
        if (params.willRetry !== true) return
        // The product states its own attempt budget in the message
        // (`Reconnecting... 5/5`); the row shows it as the denominator.
        const budget = /(\d+)\s*\/\s*(\d+)/u.exec(message)
        this.retryCount += 1
        this.config.emit({
          type: 'model-retry',
          phase: 'scheduled',
          retry: this.retryCount,
          delayMs: 0,
          ...(budget === null ? {} : { maxRetries: Number(budget[2]) }),
          failure: {
            message,
            code: 'codex_error',
          },
        })
        this.config.emit({ type: 'model-retry', phase: 'started', retry: this.retryCount })
        return
      }
      case 'warning':
      case 'guardianWarning':
      case 'configWarning':
        {
          const detail = optionalString(params.message)
        this.config.emit({
          type: 'status',
          status: method,
          ...(detail === undefined ? {} : { detail }),
        })
        return
        }
      default:
        return
    }
  }
}

/** Convert a native id to the same branded call id used by the DSH projector. */
export function codexCallId(nativeId: string): ToolCallId {
  return ToolCallId(`codex:${nativeId}`)
}

/** How a followed turn ended, as the thread record reports it. */
export type CodexFollowedStatus = 'completed' | 'interrupted' | 'failed' | 'unknown'

function codexFollowedStatus(status: string): CodexFollowedStatus {
  if (status === 'interrupted') return 'interrupted'
  if (status === 'failed') return 'failed'
  return 'completed'
}

/** Delivery key of one item event: one start and one completion per native item. */
function deliveredKey(event: HarnessEvent): string | undefined {
  switch (event.type) {
    case 'tool-started':
      return `${event.id}:start`
    case 'tool-completed':
      return `${event.id}:done`
    case 'assistant':
      return `${event.id}:done`
    default:
      return undefined
  }
}

/** Record entries one read asks for; the running turn is among the newest. */
const RECOVERY_TURNS_PAGE = 4

/** Wait between thread-record reads of a followed turn. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/** Time an interrupted turn may take to report its own terminal state. */
const INTERRUPT_GRACE_MS = 5_000
