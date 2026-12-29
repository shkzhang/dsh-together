/**
 * Display projection of ACP tool calls onto the DSH tool cards. ACP agents
 * report each call with a human title, an optional standard `kind`, the files
 * it touches (`locations`), diff content and the product's raw input. The DSH
 * client keys its cards on its own wire names (`read`, `edit`, `bash`, …) and
 * their argument fields, so a call is presented through the card its facts
 * fit; the call id keeps the product's identity. Calls that fit no card keep
 * their title and raw input.
 * @module dsh-federated-harness/providers/acp-tools
 */
import { isAbsolute, resolve } from 'node:path'
import { unwrapFederatedProxyCall } from '../tool-exposure.ts'

/** ACP tool call fields accumulated over `tool_call` and `tool_call_update` frames. */
export interface AcpToolState {
  readonly title?: string
  readonly kind?: string
  readonly status?: string
  readonly locations?: readonly { readonly path: string; readonly line?: number }[]
  readonly rawInput?: unknown
  readonly content?: readonly unknown[]
}

/** One ACP call as the DSH cards read it. */
export interface AcpToolDisplay {
  readonly name: string
  readonly arguments: unknown
}

type Fields = Record<string, unknown>

function record(value: unknown): Fields | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function integer(value: unknown): number | undefined {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof number === 'number' && Number.isInteger(number) ? number : undefined
}

function first(input: Fields | undefined, keys: readonly string[]): unknown {
  for (const key of keys) if (input?.[key] !== undefined && input[key] !== null) return input[key]
  return undefined
}

/**
 * @param previous - Fields known so far.
 * @param update - One `tool_call` or `tool_call_update` frame.
 * @returns The call with every field the frame sets replacing the earlier value.
 */
export function mergeAcpTool(previous: AcpToolState | undefined, update: Fields): AcpToolState {
  const locations = Array.isArray(update.locations)
    ? update.locations.flatMap(item => {
      const entry = record(item)
      const path = text(entry?.path)
      const line = integer(entry?.line)
      return path === undefined ? [] : [{ path, ...(line === undefined ? {} : { line }) }]
    })
    : undefined
  const input = update.rawInput
  return {
    ...previous,
    ...(text(update.title) === undefined ? {} : { title: text(update.title)! }),
    ...(text(update.kind) === undefined ? {} : { kind: text(update.kind)! }),
    ...(text(update.status) === undefined ? {} : { status: text(update.status)! }),
    ...(locations === undefined || locations.length === 0 ? {} : { locations }),
    ...(input === undefined || input === null || (record(input) !== undefined && Object.keys(record(input)!).length === 0)
      ? {} : { rawInput: input }),
    ...(Array.isArray(update.content) && update.content.length > 0 ? { content: update.content } : {}),
  }
}

/**
 * @param state - Fields known so far.
 * @returns Whether the call can be shown: its input, files or diff arrived, or it is already running.
 * Agents that announce a call before its input send the input in a later update.
 */
export function acpToolReady(state: AcpToolState): boolean {
  return state.rawInput !== undefined || state.locations !== undefined || state.content !== undefined
    || (state.status !== undefined && state.status !== 'pending')
}

/** Titles of calls routed to an MCP server or another product-specific tool; never re-carded by their fields alone. */
const OPAQUE_TITLE = /^(?:Run |MCP:|Using )|mcp_|mcp__|\bdsh[-_]federated\b/iu

function absolute(path: string, cwd: string): string {
  return isAbsolute(path) || /^[A-Za-z]:[\\/]/u.test(path) ? path : resolve(cwd, path)
}

/** Generic ACP titles that carry no intent beyond the tool type itself. */
const GENERIC_ACP_EXECUTE_TITLE = /^(?:shell|bash|zsh|sh|terminal|command|run(?:[_ ]command)?|execute(?:[_ ]command)?|exec(?:[_ ]command)?|acp tool)$/iu

/**
 * Use ACP's top-level `title` as a bash description when `rawInput` omitted
 * one, skipping generic labels or verbatim echoes of the shell command.
 */
function acpTitleAsDescription(title: string | undefined, command: string): string | undefined {
  if (title === undefined) return undefined
  const trimmed = title.trim()
  if (trimmed === '' || GENERIC_ACP_EXECUTE_TITLE.test(trimmed)) return undefined
  const normalizedTitle = trimmed.replace(/\s+/gu, ' ')
  const normalizedCommand = command.trim().replace(/\s+/gu, ' ')
  if (normalizedTitle === normalizedCommand) return undefined
  if (/^(?:run|exec(?:ute)?)\s+/iu.test(normalizedTitle) && normalizedTitle.replace(/^(?:run|exec(?:ute)?)\s+/iu, '') === normalizedCommand) {
    return undefined
  }
  return trimmed.length <= 120 ? trimmed : `${trimmed.slice(0, 119)}…`
}

function commandOf(input: Fields | undefined): string | undefined {
  const value = first(input, ['command', 'CommandLine', 'commandLine', 'cmd'])
  if (Array.isArray(value)) return value.every(item => typeof item === 'string') ? value.join(' ') : undefined
  return text(value)
}

function diffOf(content: readonly unknown[] | undefined): { path?: string; oldText?: string; newText: string } | undefined {
  for (const item of content ?? []) {
    const entry = record(item)
    if (entry?.type !== 'diff' || typeof entry.newText !== 'string') continue
    return { newText: entry.newText,
      ...(text(entry.path) === undefined ? {} : { path: text(entry.path)! }),
      ...(typeof entry.oldText === 'string' ? { oldText: entry.oldText } : {}) }
  }
  return undefined
}

function readRange(input: Fields | undefined, line: number | undefined): Fields {
  const start = integer(first(input, ['StartLine', 'startLine', 'start_line']))
  const end = integer(first(input, ['EndLine', 'endLine', 'end_line']))
  const range = Array.isArray(input?.view_range) ? input.view_range.map(integer) : []
  const offset = start ?? integer(input?.offset) ?? range[0] ?? line
  const limit = start !== undefined && end !== undefined && end >= start ? end - start + 1
    : integer(input?.limit) ?? (range[0] !== undefined && range[1] !== undefined && range[1] >= range[0] ? range[1] - range[0] + 1 : undefined)
  return { ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }) }
}

/** Titles of calls that hand work to the product's own subagent. */
const DELEGATION_TITLE = /^(?:task|agent|subagent|delegate)\b|\bsub-?agent\b/iu

/**
 * A product subagent launch, shown in DSH's subagent group. ACP reports only
 * the launching call and its final result, not the subagent's own steps.
 */
function delegationOf(state: AcpToolState, input: Fields | undefined): AcpToolDisplay | undefined {
  const agent = text(first(input, ['subagent_type', 'subagentType', 'agent_type', 'agentType', 'agent']))
  const prompt = text(first(input, ['prompt', 'Prompt', 'task', 'instructions']))
  const description = text(first(input, ['description', 'Description', 'toolSummary']))
  if (agent === undefined && !(DELEGATION_TITLE.test(state.title ?? '') && (prompt !== undefined || description !== undefined))) return undefined
  return { name: 'subagent_task', arguments: {
    ...(description === undefined ? {} : { description }),
    ...(prompt === undefined ? {} : { prompt }),
    ...(agent === undefined ? {} : { subagent_type: agent }),
  } }
}

type Card = 'read' | 'edit' | 'execute' | 'search' | 'fetch'

function cardOf(state: AcpToolState, input: Fields | undefined, path: string | undefined): Card | undefined {
  switch (state.kind) {
    case 'read': case 'edit': case 'execute': case 'search': case 'fetch': return state.kind
    case 'delete': case 'move': case 'think': case 'switch_mode': return undefined
    default:
  }
  if (OPAQUE_TITLE.test(state.title ?? '')) return undefined
  if (diffOf(state.content) !== undefined || first(input, ['Target', 'old_string', 'oldString', 'Replacement', 'new_string', 'newString']) !== undefined) return 'edit'
  if (commandOf(input) !== undefined) return 'execute'
  if (path !== undefined && first(input, ['Content', 'content', 'file_text']) !== undefined) return 'edit'
  if (path !== undefined && /^(?:read|view|file)\b|read_file|^viewing\b/iu.test(state.title ?? '')) return 'read'
  return undefined
}

/**
 * @param state - The call's accumulated fields.
 * @param cwd - Workspace a relative path resolves against.
 * @returns The card-facing name and arguments; calls that fit no card keep their title and input.
 */
export function acpToolDisplay(state: AcpToolState, cwd: string): AcpToolDisplay {
  const unwrappedProxy = unwrapFederatedProxyCall(state.title, state.rawInput)
  if (unwrappedProxy !== undefined) {
    return { name: unwrappedProxy.name, arguments: unwrappedProxy.arguments }
  }
  const input = record(state.rawInput)
  const location = state.locations?.[0]
  const diff = diffOf(state.content)
  const rawPath = text(location?.path) ?? text(diff?.path)
    ?? text(first(input, ['Path', 'path', 'file_path', 'filePath', 'target_file', 'TargetFile', 'AbsolutePath', 'file', 'filename']))
  const path = rawPath === undefined ? undefined : absolute(rawPath, cwd)
  const fallback = { name: state.title ?? 'ACP tool', arguments: state.rawInput ?? {} }
  const delegated = state.kind === 'read' || state.kind === 'edit' || state.kind === 'execute' || state.kind === 'search'
    || state.kind === 'fetch' || OPAQUE_TITLE.test(state.title ?? '') ? undefined : delegationOf(state, input)
  if (delegated !== undefined) return delegated
  switch (cardOf(state, input, path)) {
    case 'read':
      return path === undefined ? fallback : { name: 'read', arguments: { file_path: path, ...readRange(input, location?.line) } }
    case 'edit': {
      if (path === undefined) return fallback
      const written = diff === undefined ? text(first(input, ['Content', 'content', 'file_text'])) : undefined
      if (diff !== undefined && (diff.oldText === undefined || diff.oldText === '')) return { name: 'write', arguments: { file_path: path, content: diff.newText } }
      if (diff !== undefined) return { name: 'edit', arguments: { file_path: path, old_string: diff.oldText, new_string: diff.newText } }
      const oldText = first(input, ['Target', 'old_string', 'oldString', 'TargetContent'])
      const newText = first(input, ['Replacement', 'new_string', 'newString', 'ReplacementContent'])
      if (typeof oldText === 'string' && typeof newText === 'string') {
        return { name: 'edit', arguments: { file_path: path, old_string: oldText, new_string: newText } }
      }
      if (written !== undefined) return { name: 'write', arguments: { file_path: path, content: written } }
      return { name: 'edit', arguments: { file_path: path } }
    }
    case 'execute': {
      const command = commandOf(input)
      if (command === undefined) return fallback
      const description = text(first(input, ['description', 'Description', 'toolSummary', 'explanation', 'Explanation', 'summary', 'Summary']))
        ?? acpTitleAsDescription(state.title, command)
      const workdir = text(first(input, ['cwd', 'workdir', 'Cwd']))
      return { name: 'bash', arguments: { command,
        ...(description === undefined ? {} : { description }), ...(workdir === undefined ? {} : { workdir }) } }
    }
    case 'search': {
      const pattern = text(first(input, ['pattern', 'Pattern', 'query', 'Query', 'regex']))
      if (pattern === undefined) return fallback
      if (/\bweb\b/iu.test(state.title ?? '')) return { name: 'web_search', arguments: { queries: [pattern] } }
      const where = text(first(input, ['path', 'Path', 'SearchPath', 'directory'])) ?? location?.path
      const scope = where === undefined ? {} : { path: absolute(where, cwd) }
      const glob = /^(?:find|glob|list)\b/iu.test(state.title ?? '') || input?.glob !== undefined
      return glob ? { name: 'glob', arguments: { pattern, ...scope } }
        : { name: 'grep', arguments: { pattern, ...scope, ...(text(input?.include) === undefined ? {} : { include: text(input?.include)! }) } }
    }
    case 'fetch': {
      const url = text(first(input, ['url', 'Url', 'URL']))
      if (url !== undefined) return { name: 'web_fetch', arguments: { url } }
      const query = text(first(input, ['query', 'Query', 'q']))
      return query === undefined ? fallback : { name: 'web_search', arguments: { queries: [query] } }
    }
    case undefined:
      return fallback
  }
}
