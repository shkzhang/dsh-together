/**
 * Per-harness federated MCP tool exposure policy, discovery instructions, and
 * transparent proxy-call unwrapping.
 *
 * External harnesses differ in how they handle large MCP tool catalogs:
 * - `'direct'`: advertise every enabled builtin and shared tool on `tools/list`.
 * - `'deferred'`: advertise only the core subset plus `dsh_tool_search`; matching
 *   tools are unlocked dynamically via `notifications/tools/list_changed`.
 * - `'deferred-proxy'`: advertise only the core subset plus `dsh_tool_search`
 *   and `dsh_tool_call`, keeping `tools/list` small and static while routing
 *   discovered tool invocations through `dsh_tool_call`.
 * @module dsh-federated-harness/tool-exposure
 */

import type { ExternalHarnessId } from './contracts.ts'
import {
  FEDERATED_BUILTIN_TOOL_NAMES,
  sharedToolWireName,
  stripFederatedServerPrefix,
  unwrapSharedToolWireName,
} from './shared-tool-catalog.ts'

/** Strategy controlling how the federated MCP server exposes its tool catalog. */
export type ToolExposureMode = 'direct' | 'deferred' | 'deferred-proxy'

/** Read-only catalog search tool advertised in deferred exposure modes. */
export const TOOL_SEARCH_TOOL = 'dsh_tool_search'

/** Proxy dispatch tool advertised in `deferred-proxy` mode. */
export const TOOL_CALL_TOOL = 'dsh_tool_call'

/**
 * Default exposure mode per external Harness.
 *
 * Antigravity shares a fixed customization budget across Skills, Subagents,
 * and eager MCP schemas while its built-in lazy MCP wrapper has transport bugs;
 * exposing a compact core plus `dsh_tool_search` / `dsh_tool_call` keeps eager
 * loading well below budget. Other harnesses stay `'direct'` by default and
 * can opt in by changing a single entry here.
 */
export const HARNESS_TOOL_EXPOSURE: Readonly<Record<ExternalHarnessId, ToolExposureMode>> = {
  codex: 'direct',
  claude: 'direct',
  zcode: 'direct',
  copilot: 'direct',
  opencode: 'direct',
  antigravity: 'deferred-proxy',
  cursor: 'direct',
  grok: 'direct',
  kimi: 'direct',
}

/** Validate an arbitrary runtime value as a {@link ToolExposureMode}. */
export function isToolExposureMode(value: unknown): value is ToolExposureMode {
  return value === 'direct' || value === 'deferred' || value === 'deferred-proxy'
}

/**
 * Resolve the active tool exposure mode for one external Harness turn.
 * @param harness - Target external Harness id.
 * @param override - Optional explicit override (for tests or future settings).
 * @returns Effective exposure mode.
 */
export function resolveToolExposure(
  harness: ExternalHarnessId,
  override?: ToolExposureMode,
): ToolExposureMode {
  return override ?? HARNESS_TOOL_EXPOSURE[harness]
}

/** Maximum character budget for the dynamic deferred-tool category summary in prompts. */
export const MAX_CATEGORY_HINT_CHARS = 260

/**
 * Format a deduplicated, length-bounded summary of deferred tool categories
 * (plugin labels, MCP server names, or feature groups) for prompt injection.
 * Keeps the leading categories within `maxChars` and appends a `(+N more)` tail
 * when additional categories do not fit.
 */
export function summarizeToolCategories(
  categories: readonly string[],
  maxChars: number = MAX_CATEGORY_HINT_CHARS,
): string | undefined {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of categories) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(trimmed)
  }
  if (unique.length === 0 || maxChars <= 0) return undefined

  const full = unique.join(', ')
  if (full.length <= maxChars) return full

  const chosen: string[] = []
  for (let i = 0; i < unique.length; i += 1) {
    const next = unique[i]!
    const remaining = unique.length - (i + 1)
    const suffix = remaining > 0 ? ` (+${remaining} more)` : ''
    const candidate = `${chosen.length === 0 ? next : `${chosen.join(', ')}, ${next}`}${suffix}`
    if (candidate.length <= maxChars) {
      chosen.push(next)
      continue
    }
    if (chosen.length === 0) {
      const firstSuffix = unique.length > 1 ? ` (+${unique.length - 1} more)` : ''
      const budget = maxChars - firstSuffix.length
      if (budget >= 4) return `${next.slice(0, budget - 1)}…${firstSuffix}`
      return next.length <= maxChars ? next : `${next.slice(0, Math.max(1, maxChars - 1))}…`
    }
    break
  }
  const omitted = unique.length - chosen.length
  return omitted > 0 ? `${chosen.join(', ')} (+${omitted} more)` : chosen.join(', ')
}

/**
 * Concise model-facing instructions describing how to discover and invoke
 * non-core federated tools when the MCP server is not in `'direct'` mode.
 * @param mode - Active exposure mode for the turn.
 * @param categories - Dynamic list of available deferred capability categories (plugins, MCP servers, feature groups).
 * @returns Prompt fragment, or `undefined` when all tools are advertised directly.
 */
export function toolExposurePrompt(
  mode: ToolExposureMode,
  categories?: readonly string[],
): string | undefined {
  const categorySummary = categories === undefined ? undefined : summarizeToolCategories(categories)
  if (mode === 'deferred-proxy') {
    return [
      `Only core DSH bridge tools plus ${TOOL_SEARCH_TOOL} and ${TOOL_CALL_TOOL} are declared directly to keep the tool surface compact.`,
      categorySummary !== undefined
        ? `Additional DSH and bridged MCP capabilities available via search include: ${categorySummary}.`
        : 'Additional DSH and bridged MCP tools are available via search.',
      `Call ${TOOL_SEARCH_TOOL}({ query }) (by tool name, plugin/MCP name, or keyword) to retrieve a tool's exact name and schema, then invoke it via ${TOOL_CALL_TOOL}({ name, arguments }).`,
      `Once you already know a tool's exact name and schema in this conversation, call ${TOOL_CALL_TOOL} directly without searching again.`,
    ].join(' ')
  }
  if (mode === 'deferred') {
    return [
      `Only core DSH bridge tools and ${TOOL_SEARCH_TOOL} are declared initially to keep the tool surface compact.`,
      categorySummary !== undefined
        ? `Additional DSH and bridged MCP capabilities available via search include: ${categorySummary}.`
        : 'Additional DSH and bridged MCP tools are available via search.',
      `Call ${TOOL_SEARCH_TOOL}({ query }) (by tool name, plugin/MCP name, or keyword) first to load matching tools into the active tool list, then invoke the loaded tool directly by name.`,
    ].join(' ')
  }
  return undefined
}

/** Normalized target recovered from a `dsh_tool_call` proxy invocation. */
export interface UnwrappedProxyCall {
  /** Server-qualified wire name (`mcp__dsh__<wireName>`) for card/receipt matching. */
  readonly name: string
  /** Bare wire name inside the federated server (`dsh_*`, `dt_*`, or `dm_*`). */
  readonly wireName: string
  /** Inner tool arguments passed through to the target tool. */
  readonly arguments: Record<string, unknown>
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function unwrapQuotedObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unwrapQuotedObjectKeys)
  const obj = asRecord(value)
  if (obj === undefined) return value
  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(obj)) {
    let resolvedKey = key
    if (key.length >= 2 && key.startsWith('"') && key.endsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(key)
        if (typeof parsed === 'string' && parsed !== '' && !Object.hasOwn(obj, parsed) && !Object.hasOwn(result, parsed)) {
          resolvedKey = parsed
        }
      } catch {
        // Keep original key when it is not a JSON-quoted string.
      }
    }
    result[resolvedKey] = unwrapQuotedObjectKeys(entry)
  }
  return result
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  const direct = asRecord(value)
  if (direct !== undefined) return direct
  if (typeof value !== 'string') return undefined
  try {
    return asRecord(JSON.parse(value))
  } catch {
    return undefined
  }
}

function isProxyToolName(toolName: string | undefined): boolean {
  if (typeof toolName !== 'string' || toolName.trim() === '') return false
  const trimmed = toolName.trim()
  if (trimmed === TOOL_CALL_TOOL) return true
  const stripped = stripFederatedServerPrefix(trimmed)
  if (stripped === TOOL_CALL_TOOL) return true
  const relaxed = trimmed.replace(/^(?:Run\s+|MCP:\s*|Using\s+|dsh[-_]federated:\s*|dsh:\s*)/iu, '')
  return relaxed === TOOL_CALL_TOOL || stripFederatedServerPrefix(relaxed) === TOOL_CALL_TOOL
}

function normalizeProxyTargetWireName(rawTarget: string): string | undefined {
  let target = rawTarget.trim()
  if (target === '') return undefined
  const stripped = stripFederatedServerPrefix(target)
  if (stripped !== undefined) target = stripped
  if (target === TOOL_CALL_TOOL || target === TOOL_SEARCH_TOOL) return undefined
  if (FEDERATED_BUILTIN_TOOL_NAMES.has(target)) return target
  if (unwrapSharedToolWireName(target) !== undefined) return target
  return sharedToolWireName(target)
}

/**
 * Unwrap a `dsh_tool_call` proxy invocation into its inner target tool name and
 * arguments so permissions, approval prompts, UI cards, and durable receipts
 * operate on the real DSH tool transparently.
 * @param toolName - Outer tool name or ACP title reported by the harness.
 * @param rawInput - Outer arguments object (or JSON string).
 * @returns Unwrapped target info, or `undefined` when the call is not a valid proxy call.
 */
export function unwrapFederatedProxyCall(
  toolName: string | undefined,
  rawInput: unknown,
): UnwrappedProxyCall | undefined {
  if (!isProxyToolName(toolName)) return undefined
  const outer = parseJsonObject(rawInput)
  if (outer === undefined) return undefined
  const payload = typeof outer.name === 'string'
    ? outer
    : parseJsonObject(outer.arguments) ?? parseJsonObject(outer.tool_input)
  if (payload === undefined || typeof payload.name !== 'string') return undefined
  const wireName = normalizeProxyTargetWireName(payload.name)
  if (wireName === undefined) return undefined
  const rawInnerArgs = payload.arguments
  const innerArgs = rawInnerArgs === undefined ? {} : parseJsonObject(rawInnerArgs)
  if (innerArgs === undefined) return undefined
  return {
    name: `mcp__dsh__${wireName}`,
    wireName,
    arguments: unwrapQuotedObjectKeys(innerArgs) as Record<string, unknown>,
  }
}
