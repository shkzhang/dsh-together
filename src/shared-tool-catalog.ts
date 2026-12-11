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
import { symbols } from '@deepseek-ai/cordis'
import type { AgentTeamMode } from './remote-bridge.ts'
import type { ExternalHarnessId } from './contracts.ts'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SharedToolResult } from './shared-tool-results.ts'
import type { ServiceLookup } from './permissions.ts'
import { nativeToolSelection, type NativeToolSelection, type ToolAdmission } from './shared-tool-turn.ts'
import { withSharedToolReview } from './shared-tool-review.ts'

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
    readonly content?: readonly ContentBlock[]
    readonly value?: unknown
    /** Presentation payload the tool's output declaration projected for its native card. */
    readonly meta?: JsonValue
  }
}

interface ToolSchemasView {
  resolve?(context: { agent: unknown; modelSelection: NativeToolSelection; signal: AbortSignal }): Promise<ToolAdmission>
  schemas(scope?: unknown, toolSet?: ToolAdmission): { name: string; description?: string; parameters?: unknown }[]
  /**
   * Execute a BATCH of calls. The service owns complete batch settlement: one
   * call is still a one-element batch, and the outcome arrives as
   * `results[].result` in model order.
   */
  execute(input: {
    calls: readonly ToolCallBlock[]
    agent?: unknown
    toolSet?: ToolAdmission
    signal: AbortSignal
  }): Promise<{ results: readonly SettledToolResult[] }>
}

const admissionOwners = new WeakMap<ToolAdmission, unknown>()

function serviceIdentity(service: unknown): unknown {
  // Cordis creates caller-scoped proxies; only the original identifies a service.
  return service !== null && (typeof service === 'object' || typeof service === 'function')
    ? Reflect.get(service, symbols.original) ?? service : service
}

/**
 * Reject registry replacement rather than reuse an admission from another service.
 * @param lookup Service store of the executing turn.
 * @param admission Native set captured before the external provider started.
 */
export function assertDshToolAdmission(lookup: ServiceLookup, admission: ToolAdmission): void {
  if (!admissionOwners.has(admission) || admissionOwners.get(admission) !== serviceIdentity(lookup.get('tools'))) {
    throw new Error('the DSH tool service changed during this turn; retry in a new turn')
  }
}

interface OfficialAgentTeamsService {
  readonly isEnabled?: (caller: unknown) => boolean
  readonly setEnabled?: (agent: unknown, enabled: boolean) => Promise<void> | void
}

/**
 * Synchronize official Agent Teams session state with the configured mode.
 * `manual` leaves per-session toggles untouched; `enabled` and `disabled` apply
 * idempotently and degrade cleanly on older hosts without `setEnabled`.
 * @param lookup - Service store that may carry `agentTeams`.
 * @param agent - Root Agent whose official Team mode should be synchronized.
 * @param mode - Configured official Agent Teams policy.
 */
export async function syncAgentTeamMode(
  lookup: ServiceLookup,
  agent: unknown,
  mode: AgentTeamMode,
): Promise<void> {
  if (mode === 'manual') return
  const teams = (lookup as unknown as { get(name: string): unknown }).get('agentTeams') as OfficialAgentTeamsService | undefined
  if (typeof teams?.setEnabled !== 'function') return
  const want = mode === 'enabled'
  try {
    if (typeof teams.isEnabled === 'function' && teams.isEnabled(agent) === want) return
    await teams.setEnabled(agent, want)
  } catch {
    // Non-lead agents or older/incompatible hosts degrade cleanly without blocking turns.
  }
}

/**
 * Read whether official Agent Teams is enabled for this Agent, degrading cleanly to false on older hosts.
 * @param lookup - Service store that may carry `agentTeams`.
 * @param agent - Agent owning the current external turn.
 * @param mode - Optional configured Agent Teams mode; `'disabled'` always returns `false`.
 * @returns `true` only when allowed by `mode` and `agentTeams.isEnabled(agent)` exists and returns `true`.
 */
export function isAgentTeamEnabled(
  lookup: ServiceLookup,
  agent: unknown,
  mode: AgentTeamMode = 'manual',
): boolean {
  if (mode === 'disabled') return false
  const teams = (lookup as unknown as { get(name: string): unknown }).get('agentTeams') as OfficialAgentTeamsService | undefined
  if (typeof teams?.isEnabled !== 'function') return false
  try { return teams.isEnabled(agent) === true }
  catch { return false }
}

/**
 * Enumerate every registered DSH tool with its schema. Order follows the
 * registry; an unavailable tool service yields an empty catalog.
 */
export function dshToolCatalog(lookup: ServiceLookup, agent?: unknown, toolSet?: ToolAdmission): DshToolCatalogEntry[] {
  const tools = (lookup as unknown as { get(name: string): unknown }).get('tools') as ToolSchemasView | undefined
  if (toolSet !== undefined) {
    assertDshToolAdmission(lookup, toolSet)
    if (tools === undefined || typeof tools.schemas !== 'function') throw new Error('the DSH tool catalog is unavailable')
    return tools.schemas(agent, toolSet).map(schema => ({ name: schema.name, description: schema.description ?? '',
      parameters: schema.parameters ?? { type: 'object', properties: {} } }))
  }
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
 * Capture native admission, or disable registry sharing on pre-admission hosts.
 * @param lookup Optional registry service store.
 * @param agent Agent owning this external turn.
 * @param selection Captured native route, required only when admission is supported.
 * @param signal Turn cancellation signal.
 * @returns An owned native set, or undefined when the service/API is absent.
 * @throws When an available admission API fails or returns an invalid set.
 */
export async function resolveDshToolAdmission(lookup: ServiceLookup, agent: unknown, selection: Partial<NativeToolSelection> | undefined, signal: AbortSignal): Promise<ToolAdmission | undefined> {
  const tools = (lookup as unknown as { get(name: string): unknown }).get('tools') as ToolSchemasView | undefined
  signal.throwIfAborted()
  // Old registries retain ordinary provider work, never no-toolSet tool execution.
  if (tools === undefined || tools.resolve === undefined) return undefined
  if (typeof tools.resolve !== 'function') throw new Error('invalid DSH tools.resolve API; update the host before sharing tools')
  const admitted = await tools.resolve({ agent, modelSelection: nativeToolSelection(selection), signal })
  if (typeof admitted?.view !== 'function' || typeof admitted?.dispose !== 'function') throw new Error('invalid native tool admission result')
  if (signal.aborted) { admitted.dispose(); signal.throwIfAborted() }
  admissionOwners.set(admitted, serviceIdentity(tools))
  return admitted
}

/**
 * Execute one DSH tool on behalf of a shared-tool request. The call flows
 * through the registry pipeline (policy, guards, gates), so sharing a tool
 * never bypasses the rules a DSH-native call would run under.
 * @param lookup - service store holding the DSH tool registry.
 * @param options - tool name, arguments, executing Agent, abort signal and call id.
 * @returns The model-facing text, original content blocks, and presentation metadata on either outcome.
 */
export async function executeDshTool(
  lookup: ServiceLookup,
  options: {
    readonly name: string
    readonly arguments: unknown
    readonly agent?: unknown
    readonly toolSet?: ToolAdmission
    readonly signal: AbortSignal
    readonly callId: string
  },
): Promise<SharedToolResult> {
  const tools = (lookup as unknown as { get(name: string): unknown }).get('tools') as ToolSchemasView | undefined
  if (tools === undefined || typeof tools.execute !== 'function') {
    return { ok: false, text: 'the DSH tool service is unavailable' }
  }
  if (options.toolSet !== undefined) assertDshToolAdmission(lookup, options.toolSet)
  // A shared call is a one-element batch: the service settles complete batches,
  // so passing a bare call left its `calls` member undefined and the scheduler
  // failed before dispatch.
  const settled = await withSharedToolReview(options, () => tools.execute({
    calls: [{ id: options.callId, name: options.name, arguments: options.arguments }],
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    ...(options.toolSet === undefined ? {} : { toolSet: options.toolSet }),
    signal: options.signal,
  }))
  const result = settled.results.find(entry => entry.callId === options.callId)?.result
  if (result === undefined) return { ok: false, text: 'the DSH tool service returned no result for this call' }
  const text = (result.content ?? [])
    .flatMap(block => block.type === 'text' ? [block.text] : [])
    .join('\n')
  return {
    ok: result.isError !== true,
    text: text === '' ? (result.isError === true ? 'tool failed' : JSON.stringify(result.value ?? null)) : text,
    ...(result.content === undefined ? {} : { content: result.content }),
    ...(result.meta === undefined ? {} : { meta: result.meta }),
  }
}

/** Server names the federated MCP bridge is registered under: Codex/ZCode use `dsh_federated`, Claude `dsh-federated`. */
const SHARED_TOOL_PREFIXES = ['mcp__dsh_federated__dsh_tool_', 'mcp__dsh-federated__dsh_tool_',
  'Run mcp_dsh-federated_dsh_tool_', 'mcp_dsh-federated_dsh_tool_',
  'Run mcp_dsh_federated_dsh_tool_', 'mcp_dsh_federated_dsh_tool_'] as const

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
