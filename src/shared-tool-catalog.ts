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

interface ToolEntryView {
  readonly name: string
  readonly description?: string
  readonly parameters?: unknown
}

/** Structural view of a DSH 0.3+ `ToolStep` snapshot captured for one turn. */
export interface ToolStepSnapshot {
  readonly agent: unknown
  readonly declarations: readonly ToolEntryView[]
  declares(definition: unknown): boolean
}

interface ToolStepClass {
  capture(tools: Pick<ToolSchemasView, 'getAll'>, agent: unknown): ToolStepSnapshot
}

interface ToolSchemasView {
  resolve?(context: { agent: unknown; modelSelection: NativeToolSelection; signal: AbortSignal }): Promise<ToolAdmission>
  schemas?(scope?: unknown, toolSet?: ToolAdmission): readonly ToolEntryView[]
  get?(name: string, scope?: unknown): unknown
  getAll?(scope?: unknown): readonly ToolEntryView[]
  setRoot?(registry: unknown): () => void
  guard?(guard: unknown): () => void
  /**
   * Execute a BATCH of calls. The service owns complete batch settlement: one
   * call is still a one-element batch, and the outcome arrives as
   * `results[].result` in model order.
   */
  execute(input: {
    calls: readonly ToolCallBlock[]
    agent?: unknown
    toolSet?: ToolAdmission
    toolStep?: ToolStepSnapshot
    signal: AbortSignal
  }): Promise<{ results: readonly SettledToolResult[] }>
}

const admissionOwners = new WeakMap<ToolAdmission, unknown>()

/**
 * Turn-scoped tool admission backed by a DSH 0.3+ `ToolStep` snapshot.
 * Binds both catalog enumeration and tool execution to the exact agent and
 * definitions captured when the turn began.
 */
export class StepAdmission implements ToolAdmission {
  constructor(readonly step: ToolStepSnapshot) {}

  view(): ReadonlyMap<string, unknown> {
    return new Map(this.step.declarations.map(entry => [entry.name, entry]))
  }

  /**
   * Return the captured step after verifying it belongs to the executing agent.
   * @param agent - Agent attempting to read or execute tools under this admission.
   * @returns The agent-bound tool step snapshot.
   */
  forAgent(agent: unknown): ToolStepSnapshot {
    if (this.step.agent !== agent) throw new Error('the DSH tool step belongs to another agent')
    return this.step
  }

  dispose(): void {
    admissionOwners.delete(this)
  }
}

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
  const toEntry = (schema: ToolEntryView): DshToolCatalogEntry => ({
    name: schema.name,
    description: schema.description ?? '',
    parameters: schema.parameters ?? { type: 'object', properties: {} },
  })
  if (toolSet !== undefined) {
    assertDshToolAdmission(lookup, toolSet)
    if (toolSet instanceof StepAdmission) return toolSet.forAgent(agent).declarations.map(toEntry)
    if (tools === undefined || typeof tools.schemas !== 'function') throw new Error('the DSH tool catalog is unavailable')
    return tools.schemas(agent, toolSet).map(toEntry)
  }
  if (tools === undefined) return []
  try {
    if (typeof tools.schemas === 'function') return tools.schemas(agent).map(toEntry)
    if (typeof tools.getAll === 'function') return tools.getAll(agent).map(toEntry)
    return []
  } catch {
    return []
  }
}

/** Test whether a `tools` service exposes the DSH 0.3+ root-registry contract. */
function isStepEnforcingToolsService(tools: ToolSchemasView, toolsCtor: unknown): boolean {
  if (typeof toolsCtor === 'function' && tools instanceof (toolsCtor as new (...args: never[]) => unknown)) return true
  return typeof tools.setRoot === 'function' && typeof tools.guard === 'function' && typeof tools.get === 'function'
}

/** Optional test/host hook to load the DSH 0.3+ ToolStep constructor. */
async function loadToolStepApi(): Promise<{ readonly toolsCtor?: unknown; readonly toolStep?: ToolStepClass }> {
  // Keep dynamic module specifiers opaque to tsc so building against DSH 0.1/0.2
  // (which lack `./pipeline` or `ToolStep`) remains type-safe.
  const toolsPkg = '@deepseek-ai/dsh-tools'
  const pipelinePkg = '@deepseek-ai/dsh-tools/pipeline'
  const [api, pipeline] = await Promise.all([
    import(toolsPkg).catch(() => undefined) as Promise<{ ToolsService?: unknown } | undefined>,
    import(pipelinePkg).catch(() => undefined) as Promise<{ ToolStep?: ToolStepClass } | undefined>,
  ])
  return {
    ...(api?.ToolsService === undefined ? {} : { toolsCtor: api.ToolsService }),
    ...(pipeline?.ToolStep === undefined ? {} : { toolStep: pipeline.ToolStep }),
  }
}

/**
 * Capture native admission for one turn: uses `tools.resolve()` on DSH 0.2.x,
 * or captures a `ToolStep` snapshot on DSH 0.3+, and disables registry sharing
 * on pre-admission hosts that expose neither contract.
 * @param lookup Optional registry service store.
 * @param agent Agent owning this external turn.
 * @param selection Captured native route, required only when admission is supported.
 * @param signal Turn cancellation signal.
 * @returns An owned native set, or undefined when the service/API is absent.
 * @throws When an available admission API fails or returns an invalid set.
 */
export async function resolveDshToolAdmission(
  lookup: ServiceLookup,
  agent: unknown,
  selection: Partial<NativeToolSelection> | undefined,
  signal: AbortSignal,
  loader: () => Promise<{ readonly toolsCtor?: unknown; readonly toolStep?: ToolStepClass }> = loadToolStepApi,
): Promise<ToolAdmission | undefined> {
  const tools = (lookup as unknown as { get(name: string): unknown }).get('tools') as ToolSchemasView | undefined
  signal.throwIfAborted()
  if (tools === undefined) return undefined
  if (tools.resolve === undefined) {
    // Only capture a step when the host service enforces step declarations.
    if (agent === undefined || typeof tools.getAll !== 'function' || typeof tools.execute !== 'function') return undefined
    const { toolsCtor, toolStep } = await loader()
    signal.throwIfAborted()
    if (typeof toolStep?.capture !== 'function' || !isStepEnforcingToolsService(tools, toolsCtor)) return undefined
    let captured: ToolStepSnapshot
    try {
      captured = toolStep.capture(tools, agent)
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'ToolRegistryUnavailableError') return undefined
      throw error
    }
    const admission = new StepAdmission(captured)
    admissionOwners.set(admission, serviceIdentity(tools))
    return admission
  }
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
    ...(options.toolSet instanceof StepAdmission
      ? { toolStep: options.toolSet.forAgent(options.agent) }
      : options.toolSet === undefined ? {} : { toolSet: options.toolSet }),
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

/** Wire prefix for shared DSH native/plugin tools (`<prefix><name>`). */
export const SHARED_TOOL_PREFIX = 'dt_'

/** Wire prefix for shared DSH-bridged MCP tools (`mcp__<rest>` -> `dm_<rest>`). */
export const SHARED_MCP_TOOL_PREFIX = 'dm_'

/** Legacy wire prefix kept readable for older sessions, manifests, and approval logs. */
export const LEGACY_SHARED_TOOL_PREFIX = 'dsh_tool_'

/**
 * Encode one DSH tool name onto the federated MCP wire using compact prefixes
 * (`dt_<name>` for regular tools, `dm_<rest>` for `mcp__<rest>`) to stay below
 * 64-character provider tool-name limits.
 * @param dshTool - bare DSH tool name.
 * @returns the wire tool name exposed by `dsh-federated`.
 */
export function sharedToolWireName(dshTool: string): string {
  return dshTool.startsWith('mcp__') && dshTool.length > 'mcp__'.length
    ? `${SHARED_MCP_TOOL_PREFIX}${dshTool.slice('mcp__'.length)}`
    : `${SHARED_TOOL_PREFIX}${dshTool}`
}

/**
 * Decode a bare federated wire tool name (`dt_*`, `dm_*`, or legacy `dsh_tool_*`)
 * back to its original DSH tool name.
 * @param wireName - wire name without an MCP server prefix.
 * @returns the bare DSH tool name, or `undefined` when `wireName` is not a shared tool.
 */
export function unwrapSharedToolWireName(wireName: string): string | undefined {
  if (FEDERATED_BUILTIN_TOOL_NAMES.has(wireName)) return undefined
  if (wireName.startsWith(SHARED_MCP_TOOL_PREFIX) && wireName.length > SHARED_MCP_TOOL_PREFIX.length) {
    return `mcp__${wireName.slice(SHARED_MCP_TOOL_PREFIX.length)}`
  }
  if (wireName.startsWith(SHARED_TOOL_PREFIX) && wireName.length > SHARED_TOOL_PREFIX.length) {
    return wireName.slice(SHARED_TOOL_PREFIX.length)
  }
  if (wireName.startsWith(LEGACY_SHARED_TOOL_PREFIX) && wireName.length > LEGACY_SHARED_TOOL_PREFIX.length) {
    return wireName.slice(LEGACY_SHARED_TOOL_PREFIX.length)
  }
  return undefined
}

/** Server prefixes harnesses attach to federated MCP tool names (`dsh` and legacy `dsh-federated`/`dsh_federated`). */
const FEDERATED_SERVER_PREFIXES = [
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

/** Builtin bridge tool names exposed directly without a `dt_`/`dm_` prefix. */
export const FEDERATED_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  'dsh_session_query',
  'dsh_context_read',
  'dsh_notes_read',
  'dsh_notes_write',
  'dsh_notes_append',
  'dsh_open_file',
  'dsh_goal_update',
  'dsh_skill_read',
  'dsh_job_run',
  'dsh_job_output',
  'dsh_job_kill',
  'dsh_tool_search',
  'dsh_tool_call',
])

/**
 * Strip a federated MCP server prefix (`mcp__dsh__`, `Run mcp_dsh_`, and legacy
 * `dsh-federated`/`dsh_federated` forms) from a harness-reported tool name.
 * @param name - call name as the harness reported it.
 * @returns the wire tool name inside the federated server, or `undefined` when unprefixed.
 */
export function stripFederatedServerPrefix(name: string): string | undefined {
  for (const prefix of FEDERATED_SERVER_PREFIXES) {
    if (name.startsWith(prefix) && name.length > prefix.length) return name.slice(prefix.length)
  }
  return undefined
}

/**
 * Resolve a builtin federated bridge tool (`dsh_session_query`, `dsh_skill_read`, …)
 * from a server-qualified call name so the transcript renders its DSH card in place.
 * @param name - call name as the harness reported it.
 * @returns the bare builtin `dsh_*` tool name, or `undefined` when not a prefixed builtin.
 */
export function federatedBuiltinToolName(name: string): string | undefined {
  const bare = stripFederatedServerPrefix(name)
  return bare !== undefined && FEDERATED_BUILTIN_TOOL_NAMES.has(bare) ? bare : undefined
}

/**
 * Resolve the DSH tool a harness-reported call name invokes through the
 * federated bridge. Accepts both compact (`dt_*`, `dm_*`) and legacy
 * (`dsh_tool_*`) wire names across Codex, Claude Code, ACP, and ZCode.
 * @param harness - harness that reported the call; only ZCode reports the bare form.
 * @param name - call name as the harness reported it.
 * @returns the bare DSH tool name, or `undefined` when the call is not a shared DSH tool.
 */
export function sharedDshToolName(harness: ExternalHarnessId | 'dsh', name: string): string | undefined {
  const bare = stripFederatedServerPrefix(name)
  if (bare !== undefined) return unwrapSharedToolWireName(bare)
  return harness === 'zcode' ? unwrapSharedToolWireName(name) : undefined
}
