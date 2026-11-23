/**
 * Discovery and host-side execution of DSH's registered tools for sharing
 * with external harnesses over the federated MCP server.
 *
 * Discovery reads the tool registry's schemas; execution dispatches through
 * the registry's own pipeline (policy, gates, and approval included), so a
 * shared tool runs under exactly the same rules as a DSH-native call.
 * @module dsh-federated-harness/shared-tool-catalog
 */

import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ExternalHarnessId } from './contracts.ts'
import { historicalMcpResultText, mcpResultText } from './mcp-result.ts'
import type { ServiceLookup } from './permissions.ts'

/** One shareable DSH tool as discovered from the registry. */
export interface DshToolCatalogEntry {
  readonly name: string
  readonly description: string
  /** JSON schema of the tool's parameters, as registered. */
  readonly parameters: unknown
}

/** One entry of the batch a caller hands the tool service. */
interface ToolCallBlock {
  readonly id: string
  readonly name: string
  readonly arguments: unknown
}

/** One settled call of a batch, in model order. */
interface SettledToolResult {
  readonly callId: string
  readonly result: {
    readonly isError?: boolean
    readonly content?: { type: string; text?: string }[]
    readonly value?: unknown
    /** Presentation payload the tool's output declaration projected for its native card. */
    readonly meta?: JsonValue
  }
}

interface ToolSchemasView {
  schemas(scope?: unknown): { name: string; description?: string; parameters?: unknown }[]
  /**
   * Execute a BATCH of calls. The service owns complete batch settlement: one
   * call is still a one-element batch, and the outcome arrives as
   * `results[].result` in model order.
   */
  execute(input: {
    calls: readonly ToolCallBlock[]
    agent?: unknown
    signal: AbortSignal
  }): Promise<{ results: readonly SettledToolResult[] }>
}

/**
 * Enumerate every registered DSH tool with its schema. Order follows the
 * registry; an unavailable tool service yields an empty catalog.
 */
export function dshToolCatalog(lookup: ServiceLookup, agent?: unknown): DshToolCatalogEntry[] {
  const tools = (lookup as unknown as { get(name: string): unknown }).get('tools') as ToolSchemasView | undefined
  if (tools === undefined || typeof tools.schemas !== 'function') return []
  try {
    return tools.schemas(agent).map(schema => ({
      name: schema.name,
      description: schema.description ?? '',
      parameters: schema.parameters ?? { type: 'object', properties: {} },
    }))
  } catch {
    return []
  }
}

/**
 * Execute one DSH tool on behalf of a shared-tool request. The call flows
 * through the registry pipeline (policy, guards, gates), so sharing a tool
 * never bypasses the rules a DSH-native call would run under.
 * @param lookup - service store holding the DSH tool registry.
 * @param options - tool name, arguments, executing Agent, abort signal and call id.
 * @returns the flattened text of the tool's content blocks and, on success, the
 *   presentation `meta` the tool projected for its native card.
 */
export async function executeDshTool(
  lookup: ServiceLookup,
  options: {
    readonly name: string
    readonly arguments: unknown
    readonly agent?: unknown
    readonly signal: AbortSignal
    readonly callId: string
  },
): Promise<{ readonly ok: boolean; readonly text: string; readonly meta?: JsonValue }> {
  const tools = (lookup as unknown as { get(name: string): unknown }).get('tools') as ToolSchemasView | undefined
  if (tools === undefined || typeof tools.execute !== 'function') {
    return { ok: false, text: 'the DSH tool service is unavailable' }
  }
  // A shared call is a one-element batch: the service settles complete batches,
  // so passing a bare call left its `calls` member undefined and the scheduler
  // failed before dispatch.
  const settled = await tools.execute({
    calls: [{ id: options.callId, name: options.name, arguments: options.arguments }],
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    signal: options.signal,
  })
  const result = settled.results.find(entry => entry.callId === options.callId)?.result
  if (result === undefined) return { ok: false, text: 'the DSH tool service returned no result for this call' }
  const text = (result.content ?? [])
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
  if (result.isError === true) return { ok: false, text: text === '' ? 'tool failed' : text }
  const okText = text === '' ? JSON.stringify(result.value ?? null) : text
  return result.meta === undefined || result.meta === null
    ? { ok: true, text: okText }
    : { ok: true, text: okText, meta: result.meta }
}

/** Server names the federated MCP bridge is registered under: Codex/ZCode use `dsh_federated`, Claude `dsh-federated`. */
const SHARED_TOOL_PREFIXES = ['mcp__dsh_federated__dsh_tool_', 'mcp__dsh-federated__dsh_tool_'] as const

/**
 * Resolve the DSH tool a harness-reported call name invokes through the
 * federated bridge. Codex reports `mcp__dsh_federated__dsh_tool_<x>`, Claude
 * Code `mcp__dsh-federated__dsh_tool_<x>`, and ZCode the bare `dsh_tool_<x>`.
 * @param harness - harness that reported the call; only ZCode reports the bare form.
 * @param name - call name as the harness reported it.
 * @returns the bare DSH tool name, or `undefined` when the call is not a shared DSH tool.
 */
export function sharedDshToolName(harness: ExternalHarnessId | 'dsh', name: string): string | undefined {
  for (const prefix of SHARED_TOOL_PREFIXES) {
    if (name.startsWith(prefix) && name.length > prefix.length) return name.slice(prefix.length)
  }
  return harness === 'zcode' && name.startsWith('dsh_tool_') && name.length > 'dsh_tool_'.length
    ? name.slice('dsh_tool_'.length)
    : undefined
}

/** One successful shared result whose tool projected presentation metadata. */
interface SharedResultMetaEntry {
  readonly tool: string
  /** First line of the model-facing text; the harness echoes it in the call's output. */
  readonly firstLine: string
  readonly meta: JsonValue
}

/** Entries kept per Session; older ones are dropped first. */
const SHARED_RESULT_META_PER_SESSION = 16
/** Sessions kept; the least recently recorded Session is dropped first. */
const SHARED_RESULT_META_SESSIONS = 64

/**
 * Presentation metadata of recent shared-tool results, kept per Session until
 * the harness reports the matching call as completed. The bridge executes a
 * shared call before the harness reports its output, and the harness relays
 * only the text, so the projector recovers the metadata here by matching the
 * text's first line. Both the per-Session entries and the Session count are
 * bounded; a matched entry is consumed.
 */
export class SharedResultMetaLog {
  readonly #sessions = new Map<string, SharedResultMetaEntry[]>()

  /**
   * Record one successful shared result that carries metadata.
   * @param sessionKey - DSH Session the call ran for.
   * @param tool - bare DSH tool name.
   * @param text - model-facing text the bridge returned to the harness.
   * @param meta - presentation metadata the tool projected.
   */
  record(sessionKey: string, tool: string, text: string, meta: JsonValue): void {
    const firstLine = text.split('\n', 1)[0]?.trim() ?? ''
    if (firstLine === '') return
    const entries = this.#sessions.get(sessionKey) ?? []
    this.#sessions.delete(sessionKey)
    entries.push({ tool, firstLine, meta })
    this.#sessions.set(sessionKey, entries.slice(-SHARED_RESULT_META_PER_SESSION))
    for (const oldest of this.#sessions.keys()) {
      if (this.#sessions.size <= SHARED_RESULT_META_SESSIONS) break
      this.#sessions.delete(oldest)
    }
  }

  /**
   * Take the metadata of the newest recorded result of `tool` whose first
   * line appears in the harness-reported output.
   * @param sessionKey - DSH Session the call ran for.
   * @param tool - bare DSH tool name.
   * @param output - call output as the harness reported it, plain or as a serialized MCP result.
   * @returns the recorded metadata, or `undefined` when no recorded result matches.
   */
  take(sessionKey: string, tool: string, output: string): JsonValue | undefined {
    const entries = this.#sessions.get(sessionKey)
    if (entries === undefined) return undefined
    const text = sharedOutputText(output)
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]
      if (entry === undefined || entry.tool !== tool || !text.includes(entry.firstLine)) continue
      entries.splice(index, 1)
      if (entries.length === 0) this.#sessions.delete(sessionKey)
      return entry.meta
    }
    return undefined
  }
}

/**
 * Readable text of a harness-reported shared-call output: Codex reports the
 * plain text, Claude Code a serialized content-block array, ZCode a serialized
 * MCP result.
 * @param output - call output as the harness reported it.
 * @returns the decoded text, or the output unchanged when it is not serialized MCP content.
 */
function sharedOutputText(output: string): string {
  const trimmed = output.trimStart()
  if (!trimmed.startsWith('[')) return historicalMcpResultText(output)
  let decoded: unknown
  try {
    decoded = JSON.parse(trimmed)
  } catch (error) {
    // Plain text that merely starts with a bracket is the tool's authored output.
    return output
  }
  return Array.isArray(decoded) ? mcpResultText({ content: decoded }) : output
}
