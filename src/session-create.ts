/**
 * Session creation.
 *
 * The model-facing `create_session` tool opens a new independent Session of
 * this Host and hands it a first task. It reuses the Session-domain routing
 * that already owns ordinary Sessions (`ctx.sessionController`) and the Agent
 * inbox (`agent.followup`), so the result is what the user gets from "New
 * Session" plus the first message: the same profile, credentials, workspace
 * and browser approval channel as this Host.
 *
 * Unlike plain New Session, the caller may name the execution Harness and
 * model for the new conversation, because Together is the one place that
 * knows every configured Harness and its native model catalog. A native `dsh`
 * route is selected through DSH's own Agent model API; an external route goes
 * through the same `FederatedHarnessRuntime.select` the Harness picker and
 * `/harness` command use. The selection is validated and applied before the
 * first task is delivered, so the very first turn already runs on the
 * requested Harness.
 *
 * By default the user must explicitly authorize each new Session. The
 * tool therefore blocks on `ctx.userQuestions.ask()` with the fixed approval
 * presentation: a human answers in the running Client, and the AI auto-review
 * used by the auto-approve preset cannot grant it. Without a human grant the
 * tool fails closed and nothing is created.
 *
 * The delivered message is durably attributed: its `session-create` source
 * carries the creator Session id and the idempotency key, which is also what a
 * retry inside this process reads back to avoid opening a second Session.
 *
 * @module dsh-together/session-create
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import type { HarnessId } from './contracts.ts'
import { HARNESS_IDS, isExternalHarness } from './harness-ids.ts'
import type { FederatedHarnessRuntime } from './runtime.ts'
import { selectMemberModel } from './team-official.ts'
import type { TogetherHostApi } from './together-host-api.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'session-create': {
      readonly kind: 'session-create'
      readonly form: 'relay'
      readonly senderSessionId: string
      readonly targetSessionId: string
      readonly requestId: string
    }
  }
}

/** Deployment policy for the Session-creation tool; overridable from the profile patch. */
export interface SessionCreateConfig {
  /** Offer the `create_session` tool. Defaults to true. */
  readonly enabled?: boolean
  /** Require the user's explicit answer before any Session is created. Defaults to true. */
  readonly requireUserAuthorization?: boolean
  /** Allow subagent senders where the host permits their authorization flow. */
  readonly allowSubagentSenders?: boolean
  /** Allow copying or explicitly setting the new Session's permission preset. */
  readonly inheritPermissionPreset?: boolean
  /** Upper bound on the first task text, in characters. */
  readonly maxTaskChars?: number
}

/** Resolved Session-creation policy. */
export type SessionCreatePolicy = Readonly<Required<SessionCreateConfig>>

/** Default deployment policy; overridable from `cordis.patch.yml`. */
export const DEFAULT_SESSION_CREATE_POLICY: SessionCreatePolicy = Object.freeze({
  enabled: true,
  requireUserAuthorization: true,
  allowSubagentSenders: false,
  inheritPermissionPreset: true,
  maxTaskChars: 24_000,
})

/**
 * Resolve the deployment policy from a loader-supplied config object.
 * @param config - row config from the profile patch.
 * @returns the resolved policy.
 */
export function resolveSessionCreatePolicy(config?: SessionCreateConfig): SessionCreatePolicy {
  const maxTaskChars = config?.maxTaskChars
  return {
    enabled: config?.enabled ?? DEFAULT_SESSION_CREATE_POLICY.enabled,
    requireUserAuthorization: config?.requireUserAuthorization ?? DEFAULT_SESSION_CREATE_POLICY.requireUserAuthorization,
    allowSubagentSenders: config?.allowSubagentSenders ?? DEFAULT_SESSION_CREATE_POLICY.allowSubagentSenders,
    inheritPermissionPreset: config?.inheritPermissionPreset ?? DEFAULT_SESSION_CREATE_POLICY.inheritPermissionPreset,
    maxTaskChars: typeof maxTaskChars === 'number' && Number.isSafeInteger(maxTaskChars) && maxTaskChars > 0
      ? maxTaskChars
      : DEFAULT_SESSION_CREATE_POLICY.maxTaskChars,
  }
}

/** Bare name used by the host registry and the always-available tools list. */
export const SESSION_CREATE_TOOL = 'create_session'
const QUESTION_ID = 'create-session'
const APPROVE_LABEL = '允许创建'
const REJECT_LABEL = '拒绝'
const REQUEST_ID_PATTERN = /^[\w.:-]{1,200}$/u
const TASK_PREVIEW_CHARS = 800

/** Reject one tool argument with a caller-readable message. */
function invalid(message: string): Error {
  const error = new Error(message)
  error.name = 'ToolArgsError'
  return error
}

interface SessionControllerLike {
  create(request: { cwd?: string; workspaceId?: string; agentPreset?: string }): Promise<{ sessionId: unknown }>
  resolveAgent(sessionId: string): Promise<{ agent?: Agent; error?: { message: string; code?: string } }>
}

interface WorkspaceRow {
  readonly id: string
  readonly title?: string
  readonly path?: string
  readonly sessionIds?: readonly string[]
  readonly defaultEnvironmentId?: string
}

interface WorkspaceRegistryLike {
  get?: (workspaceId: string) => WorkspaceRow | undefined
  list?: () => readonly WorkspaceRow[]
  resolveBySession?: (sessionId: string) => WorkspaceRow | undefined
  readonly environments?: { mainDirectory(environmentId: string): string }
}

interface PermissionPresetsLike {
  readonly names: readonly string[]
  current(session: Agent['session']): string | undefined
  set(session: Agent['session'], name: string): void
}

interface AgentPresetsLike {
  presetForSession?(session: Agent['session']): string | null
}

interface SessionTitleLike {
  rename(session: Agent['session'], title: string): { title: string }
}

interface FullAuthorityDelegationLike {
  canDelegate(agent: Agent): boolean
  recordCreation(sender: Agent, target: Agent, requestId: string): Promise<boolean>
  appendGrant(session: Agent['session'], data: Record<string, unknown>): void
}

interface UserQuestionAnswer {
  readonly id: string
  readonly selected?: readonly string[]
}

interface UserQuestionsLike {
  ask(request: {
    agent: Agent
    signal?: AbortSignal
    questions: readonly {
      id: string
      header: string
      question: string
      detail: string
      options: readonly { label: string; description: string }[]
      intent: { kind: 'approval'; approve: string; reject: string }
    }[]
  }): Promise<{ answers?: readonly UserQuestionAnswer[] } | undefined>
}

interface LlmCatalogLike {
  listProviders(): readonly { id: string; name?: string }[]
  isModelInCatalog(provider: string, model: string): Promise<boolean>
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<{
    reasoning?: { readonly efforts: readonly { readonly id: string }[]; readonly defaultEffort?: string }
  }>
}

/**
 * Normalized model-visible arguments.
 */
interface NormalizedArgs {
  readonly task: string
  readonly title?: string
  readonly cwd?: string
  readonly workspaceId?: string
  readonly agentPreset?: string
  readonly permissionPreset?: string
  readonly requestId?: string
  readonly harness?: HarnessId
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
}

/** Harness/model selection for the new Session, validated against live catalogs and read back after applying. */
interface ResolvedSelection {
  readonly harness: HarnessId
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
}

const createSessionArguments = z.strictObject({
  task: z.string().describe('The first message the new Session receives: the task to start on. Non-whitespace text.'),
  title: z.string().optional().describe('Optional Session title, such as "意图词表改动实施". Omit to let the automatic title pick one.'),
  cwd: z.string().optional().describe('Optional target directory: the calling Session\'s cwd or a registered workspace main directory. Mutually exclusive with "workspaceId". When both are omitted, inherit the caller\'s workspace main directory, or its cwd if unowned.'),
  workspaceId: z.string().optional().describe('Optional registered workspace id; creates in its default environment main directory. Mutually exclusive with "cwd". Use the id to distinguish workspaces sharing a directory.'),
  agentPreset: z.string().optional().describe('Optional Agent preset name for the new Session; defaults to the calling Session\'s recorded preset.'),
  permissionPreset: z.string().optional().describe('Optional permission preset (for example "workspace-write"); defaults to the calling Session\'s current preset.'),
  requestId: z.string().optional().describe('Idempotency key, 1-200 characters of [A-Za-z0-9._:-]. Reuse it to retry without a second Session; omit to mint one and read it from the result.'),
  harness: z.enum(HARNESS_IDS).optional().describe('Optional execution engine for the new Session: "dsh" for the native DSH model loop, or an external Harness id configured in this profile (for example "codex", "claude", "antigravity"). Omit to keep the profile\'s default selection.'),
  provider: z.string().optional().describe('Optional DSH provider route, only for the native "dsh" harness together with "model". Omit when the model id is advertised by a single configured provider.'),
  model: z.string().optional().describe('Optional model id from the selected harness catalog. For "dsh" it is a model advertised by a configured provider; for an external Harness it is that product\'s native model id.'),
  reasoningEffort: z.string().optional().describe('Optional reasoning effort id the selected model supports, for example "low", "medium", "high", or "max". Requires "model".'),
})

const createSessionOutputSchema = z.object({
  created: z.boolean(),
  sessionId: z.string(),
  cwd: z.string(),
  workspaceId: z.string().optional(),
  messageId: z.string(),
  requestId: z.string(),
  duplicate: z.boolean(),
  title: z.string().optional(),
  permissionPreset: z.string().optional(),
  harness: z.enum(HARNESS_IDS).optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
})

/** Canonical tool value returned to the caller. */
type CreateSessionValue = z.infer<typeof createSessionOutputSchema>

/**
 * Validate and normalize model-visible arguments.
 * @param raw - parsed tool arguments.
 * @param policy - resolved deployment policy.
 * @returns normalized arguments.
 * @throws Error for every violation the tool must report rather than act on.
 */
function normalizeArgs(raw: unknown, policy: SessionCreatePolicy): NormalizedArgs {
  let parsed: z.infer<typeof createSessionArguments>
  try {
    parsed = createSessionArguments.parse(raw)
  } catch (error: unknown) {
    if (error instanceof z.ZodError) {
      const detail = error.issues.map(issue => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ')
      throw invalid(`${SESSION_CREATE_TOOL} arguments are invalid: ${detail}`)
    }
    throw error
  }
  const task = parsed.task.trim()
  if (task === '') throw invalid(`${SESSION_CREATE_TOOL} requires non-whitespace text in "task"`)
  if (task.length > policy.maxTaskChars) {
    throw invalid(`"task" exceeds the ${policy.maxTaskChars}-character limit of this deployment`)
  }
  const title = parsed.title?.trim()
  if (parsed.title !== undefined && (title === undefined || title === '')) throw invalid('"title" must be non-whitespace text')
  if (title !== undefined && title.length > 200) throw invalid('"title" exceeds the 200-character limit of this deployment')
  const cwd = parsed.cwd?.trim()
  if (parsed.cwd !== undefined && cwd === '') throw invalid('"cwd" must be a non-empty absolute path')
  const workspaceId = parsed.workspaceId?.trim()
  if (workspaceId === '') throw invalid('"workspaceId" must be non-empty')
  if (workspaceId !== undefined && cwd !== undefined) throw invalid('"workspaceId" and "cwd" are mutually exclusive')
  if (parsed.requestId !== undefined && !REQUEST_ID_PATTERN.test(parsed.requestId)) {
    throw invalid('"requestId" must be 1-200 characters of [A-Za-z0-9._:-]')
  }
  const provider = parsed.provider?.trim()
  const model = parsed.model?.trim()
  const reasoningEffort = parsed.reasoningEffort?.trim()
  if (provider === '') throw invalid('"provider" must be non-empty')
  if (model === '') throw invalid('"model" must be non-empty')
  if (reasoningEffort === '') throw invalid('"reasoningEffort" must be non-empty')
  if (parsed.harness === undefined && (provider !== undefined || model !== undefined || reasoningEffort !== undefined)) {
    throw invalid('"harness" is required when "provider", "model", or "reasoningEffort" is given')
  }
  if (parsed.reasoningEffort !== undefined && model === undefined) {
    throw invalid('"reasoningEffort" requires "model"')
  }
  if (provider !== undefined && parsed.harness !== 'dsh') throw invalid('"provider" applies only to the "dsh" harness')
  if (provider !== undefined && model === undefined) throw invalid('"provider" is accepted only together with "model"')
  return {
    task,
    ...title === undefined ? {} : { title },
    ...cwd === undefined ? {} : { cwd },
    ...workspaceId === undefined ? {} : { workspaceId },
    ...parsed.agentPreset === undefined ? {} : { agentPreset: parsed.agentPreset.trim() },
    ...parsed.permissionPreset === undefined ? {} : { permissionPreset: parsed.permissionPreset.trim() },
    ...parsed.requestId === undefined ? {} : { requestId: parsed.requestId },
    ...parsed.harness === undefined ? {} : { harness: parsed.harness },
    ...provider === undefined ? {} : { provider },
    ...model === undefined ? {} : { model },
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
  }
}

/**
 * Resolve the target workspace and its main directory, defaulting to the
 * caller's owner; an explicit cwd preserves directory-based targeting.
 * @param ctx - Host context carrying the Workspace registry.
 * @param args - normalized arguments.
 * @param sender - calling Agent.
 * @returns the location and its workspace row when known.
 */
function resolveLocation(ctx: Context, args: NormalizedArgs, sender: Agent): { cwd: string; workspace?: WorkspaceRow } {
  const callerCwd = sender.session.header.cwd
  const registry = ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
  const mainDirectory = (workspace: WorkspaceRow): string => {
    let directory: string | undefined
    try {
      directory = workspace.defaultEnvironmentId === undefined
        ? workspace.path
        : registry?.environments?.mainDirectory(workspace.defaultEnvironmentId)
    } catch {
      throw invalid(`could not resolve the main directory of workspace "${workspace.id}"`)
    }
    if (typeof directory !== 'string' || directory.trim() === '') {
      throw invalid(`could not resolve the main directory of workspace "${workspace.id}"`)
    }
    return directory
  }
  if (args.workspaceId !== undefined) {
    let workspace: WorkspaceRow | undefined
    try {
      workspace = registry?.get !== undefined
        ? registry.get(args.workspaceId)
        : registry?.list?.().find(row => row.id === args.workspaceId)
    } catch {
      throw invalid(`could not confirm workspaceId "${args.workspaceId}"`)
    }
    if (workspace === undefined || workspace.id !== args.workspaceId) throw invalid(`could not confirm workspaceId "${args.workspaceId}"`)
    return { cwd: mainDirectory(workspace), workspace }
  }
  const sessionId = String(sender.session.id)
  // DSH 0.3 exposes membership on each workspace. A shared path does not establish ownership.
  const owner = registry?.resolveBySession === undefined && args.cwd === undefined
    ? registry?.list?.().find(row => row.sessionIds?.includes(sessionId))
    : registry?.resolveBySession?.(sessionId)
  if (args.cwd === undefined && owner !== undefined) return { cwd: mainDirectory(owner), workspace: owner }
  if (typeof callerCwd !== 'string' || callerCwd === '') {
    throw new Error('the calling Session has no working directory, so a new Session cannot inherit one')
  }
  const cwd = args.cwd ?? callerCwd
  if (args.cwd === undefined) return { cwd }
  if (registry?.environments !== undefined && cwd === callerCwd) {
    return { cwd, ...owner !== undefined && mainDirectory(owner) === cwd ? { workspace: owner } : {} }
  }
  let workspaces: readonly WorkspaceRow[] = []
  try {
    const listed = registry?.list?.()
    if (Array.isArray(listed)) workspaces = listed
  } catch {
    // A registry that has not published its rows yet cannot widen the location;
    // the caller's own cwd still identifies the target directory.
    workspaces = []
  }
  const matches = workspaces.filter(candidate => candidate !== undefined && mainDirectory(candidate) === cwd)
  if (matches.length > 1) throw invalid('"cwd" matches multiple registered workspaces; the target is ambiguous')
  const workspace = matches[0]
  if (args.cwd !== undefined && args.cwd !== callerCwd && workspace === undefined) {
    throw invalid('"cwd" must be the calling Session\'s working directory or a registered workspace path')
  }
  return { cwd, ...workspace === undefined ? {} : { workspace } }
}

/**
 * Resolve the permission preset the new Session should start under.
 * @param ctx - Host context.
 * @param policy - resolved deployment policy.
 * @param args - normalized arguments.
 * @param sender - calling Agent.
 * @returns a preset name from the process catalog.
 */
function resolvePermissionPreset(ctx: Context, policy: SessionCreatePolicy, args: NormalizedArgs, sender: Agent): string | undefined {
  const presets = policy.inheritPermissionPreset
    ? ctx.get('permissionPresets') as PermissionPresetsLike | undefined
    : undefined
  if (typeof presets?.set !== 'function') {
    if (args.permissionPreset !== undefined) throw invalid('this deployment cannot apply an explicit permission preset')
    return undefined
  }
  const wanted = args.permissionPreset ?? presets.current(sender.session)
  if (!wanted || wanted === 'custom' || wanted === 'auto' || !presets.names.includes(wanted)) {
    if (args.permissionPreset !== undefined) {
      throw invalid(`unknown permission preset ${JSON.stringify(wanted)} (available: ${presets.names.join(', ')})`)
    }
    return undefined
  }
  return wanted
}

/** A caller can delegate full authority only while it has the recorded grant. */
function requireDelegablePreset(ctx: Context, sender: Agent, preset: string | undefined): FullAuthorityDelegationLike | undefined {
  if (preset !== 'full-authority') return undefined
  const delegation = ctx.get('fullAuthorityDelegation') as FullAuthorityDelegationLike | undefined
  if (typeof delegation?.canDelegate !== 'function' || typeof delegation.recordCreation !== 'function'
    || typeof delegation.appendGrant !== 'function' || !delegation.canDelegate(sender)) {
    throw new Error('full-authority inheritance requires the creator to hold a delegable full-authority grant')
  }
  return delegation
}

/**
 * Validate a requested external-Harness selection against the live catalog.
 * @param host - Together's Host capability facade (availability and model catalog).
 * @param harness - requested external Harness id.
 * @param args - normalized arguments.
 * @returns the resolved selection.
 */
async function resolveExternalSelection(host: TogetherHostApi, harness: Exclude<HarnessId, 'dsh'>, args: NormalizedArgs): Promise<ResolvedSelection> {
  let detected: readonly HarnessId[] | undefined
  try {
    detected = await host.listLocalHarnesses()
  } catch {
    detected = undefined
  }
  if (!host.isHarnessAvailable(harness, detected)) {
    throw invalid(`harness "${harness}" is not enabled in this profile or is not available on this machine`)
  }
  // A cold process may not have probed the product yet; a persisted catalog is
  // enough to validate a request, and refreshing it would be a side effect
  // this tool does not need. An empty catalog still fails closed for an
  // explicit model, with advice to refresh.
  if (args.model !== undefined && (host.getExternalModels(harness)?.models.length ?? 0) === 0) {
    await host.restoreExternalCatalog(harness).catch(() => undefined)
  }
  const catalog = host.getExternalModels(harness)
  const models = catalog?.models ?? []
  const requested = args.model
  if (requested !== undefined) {
    const row = models.find(candidate => candidate.id === requested
      || candidate.reasoningModelAliases?.some(alias => alias.id === requested))
    if (row === undefined) {
      if (models.length === 0) {
        throw invalid(`the "${harness}" harness advertises no model catalog yet, so model "${requested}" cannot be validated; omit "model" or refresh its catalog first`)
      }
      throw invalid(`unknown model "${requested}" for harness "${harness}" (available: ${models.map(model => model.id).join(', ')})`)
    }
    if (!host.isModelAvailable(harness, requested) || !host.isModelAvailable(harness, row.id)) {
      throw invalid(`model "${requested}" is disabled for harness "${harness}" in Harness settings`)
    }
    if (args.reasoningEffort !== undefined) {
      const levels = row.reasoningEfforts ?? []
      if (levels.length > 0 && !levels.some(level => level.id === args.reasoningEffort)) {
        throw invalid(`reasoningEffort "${args.reasoningEffort}" is not supported by ${harness}/${requested} (available: ${levels.map(level => level.id).join(', ')})`)
      }
    }
  }
  return {
    harness,
    ...args.model === undefined ? {} : { model: args.model },
    ...args.reasoningEffort === undefined ? {} : { reasoningEffort: args.reasoningEffort },
  }
}

/**
 * Validate a requested native-DSH selection against the LLM provider catalog.
 * @param ctx - Host context carrying the LLM registry.
 * @param args - normalized arguments.
 * @param signal - tool cancellation.
 * @returns the resolved selection.
 */
async function resolveDshSelection(ctx: Context, args: NormalizedArgs, signal: AbortSignal): Promise<ResolvedSelection> {
  if (args.model === undefined) return { harness: 'dsh' }
  const llm = ctx.get('llm') as LlmCatalogLike | undefined
  if (llm === undefined) throw invalid('the "dsh" harness cannot resolve a model because this deployment has no llm service')
  const model = args.model
  if (typeof llm.isModelInCatalog !== 'function') {
    throw invalid('this DSH version lacks isModelInCatalog; omit "model" or update DSH')
  }
  const providers = args.provider === undefined ? llm.listProviders() : [{ id: args.provider }]
  const matches: string[] = []
  for (const { id } of providers) {
    signal.throwIfAborted()
    try {
      if (await llm.isModelInCatalog(id, model)) matches.push(id)
    } catch {
      throw new Error(`could not read the model catalog of DSH provider "${id}"`)
    }
  }
  const [provider] = matches
  if (provider === undefined) {
    throw invalid(args.provider === undefined
      ? `model "${model}" is not advertised by any configured DSH provider`
      : `model "${model}" is not advertised by DSH provider "${args.provider}"`)
  }
  if (matches.length > 1) {
    throw invalid(`model "${model}" is advertised by several DSH providers (${matches.join(', ')}); pass "provider"`)
  }
  if (args.reasoningEffort !== undefined) {
    let info: Awaited<ReturnType<LlmCatalogLike['resolveModelInfo']>>
    try {
      info = await llm.resolveModelInfo(provider, model, signal)
    } catch (error: unknown) {
      throw invalid(`could not resolve DSH model ${provider}/${model}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const levels = info.reasoning?.efforts ?? []
    const defaultEffort = info.reasoning?.defaultEffort
    const supported = levels.length === 0 && defaultEffort !== undefined && defaultEffort.trim() !== ''
      ? [defaultEffort]
      : levels.map(level => level.id)
    if (!supported.includes(args.reasoningEffort)) {
      throw invalid(`reasoningEffort "${args.reasoningEffort}" is not supported by dsh ${provider}/${model} (available: ${supported.join(', ') || 'none'})`)
    }
  }
  return {
    harness: 'dsh',
    provider,
    model,
    ...args.reasoningEffort === undefined ? {} : { reasoningEffort: args.reasoningEffort },
  }
}

/**
 * Validate the optional Harness selection before anything is created.
 * @param ctx - Host context.
 * @param host - Together's Host capability facade.
 * @param args - normalized arguments.
 * @param signal - tool cancellation.
 * @returns the resolved selection, or undefined when the caller named none.
 */
async function resolveSelection(ctx: Context, host: TogetherHostApi, args: NormalizedArgs, signal: AbortSignal): Promise<ResolvedSelection | undefined> {
  if (args.harness === undefined) return undefined
  if (isExternalHarness(args.harness)) {
    return await resolveExternalSelection(host, args.harness, args)
  }
  return resolveDshSelection(ctx, args, signal)
}

/** Read the native DSH Agent model choice, when this DSH exposes it. */
function nativeModelSelection(agent: Agent): { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | undefined {
  const model = (agent as Agent & {
    readonly model?: { current?(): { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | undefined }
  }).model
  try {
    return model?.current?.()
  } catch {
    return undefined
  }
}

/**
 * Install the validated Harness/model selection on the new, still idle Session.
 * @param runtime - Together Harness router.
 * @param agent - the new Session's Agent.
 * @param selection - validated selection.
 * @returns what was actually selected.
 */
async function applySelection(runtime: FederatedHarnessRuntime, agent: Agent, selection: ResolvedSelection): Promise<ResolvedSelection> {
  let applied: ResolvedSelection
  if (selection.harness === 'dsh') {
    if (selection.model !== undefined && selection.provider !== undefined) {
      selectMemberModel(agent, {
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(selection.reasoningEffort) },
      })
    }
    const { selected } = await runtime.select(agent, 'dsh', 'default')
    const native = nativeModelSelection(agent)
    if (selection.model !== undefined && native === undefined) {
      throw new Error('the native DSH model selection could not be read back')
    }
    applied = {
      harness: selected.harness,
      ...native?.provider === undefined ? {} : { provider: native.provider },
      ...native?.model === undefined ? {} : { model: native.model },
      ...native?.reasoningEffort === undefined ? {} : { reasoningEffort: native.reasoningEffort },
    }
  } else {
    // The first turn records the effort. A rejected fallback must not change chat preferences.
    const { selected } = await runtime.withEphemeralEffort(agent.session, () => runtime.select(
      agent, selection.harness, 'default', selection.model, selection.model === undefined,
      selection.reasoningEffort, selection.reasoningEffort === undefined,
    ))
    applied = {
      harness: selected.harness,
      ...selected.model === undefined ? {} : { model: selected.model },
      ...selected.effort === undefined ? {} : { reasoningEffort: selected.effort },
    }
  }
  if (applied.harness !== selection.harness
    || (selection.provider !== undefined && applied.provider !== selection.provider)
    || (selection.model !== undefined && applied.model !== selection.model)
    || (selection.reasoningEffort !== undefined && applied.reasoningEffort !== selection.reasoningEffort)) {
    throw new Error(`the applied selection does not match the request (read back: ${selectionLine(applied)})`)
  }
  return applied
}

/** One-line description of a requested Harness selection for the authorization card. */
function selectionLine(selection: ResolvedSelection | undefined): string {
  if (selection === undefined) return '使用 Host 默认设置'
  return [
    selection.harness,
    ...selection.provider === undefined ? [] : [selection.provider],
    ...selection.model === undefined ? [] : [selection.model],
    ...selection.reasoningEffort === undefined ? [] : [selection.reasoningEffort],
  ].join(' / ')
}

/**
 * Build the durable, model-visible body of the new Session's first message.
 * @param senderSessionId - creating Session id.
 * @param requestId - idempotency key recorded on the message.
 * @param task - caller-authored task text.
 * @returns the delivered text.
 */
function firstMessageText(senderSessionId: string, requestId: string, task: string): string {
  return [
    '[新建会话任务]',
    `from: ${senderSessionId}`,
    `requestId: ${requestId}`,
    '这条任务由上述会话通过 create_session 工具转交，不是用户在本会话输入。',
    `如需向创建者回传结论，使用本 Host 的 send_session_message 工具（可用时）指向 ${senderSessionId}。`,
    '---',
    task,
  ].join('\n')
}

/**
 * Render the authorization question body: who creates what, and for which task.
 * @param sender - calling Agent.
 * @param args - normalized arguments.
 * @param location - target location.
 * @param permissionPreset - preset the user will authorize.
 * @param selection - requested Harness selection, when any.
 * @returns the question detail.
 */
function authorizationDetail(
  sender: Agent,
  args: NormalizedArgs,
  location: { cwd: string; workspace?: WorkspaceRow },
  permissionPreset: string | undefined,
  selection: ResolvedSelection | undefined,
): string {
  const preview = args.task.length > TASK_PREVIEW_CHARS
    ? `${args.task.slice(0, TASK_PREVIEW_CHARS)}\n…（已截断，共 ${args.task.length} 字）`
    : args.task
  return [
    `创建者会话：${sender.id}`,
    location.workspace === undefined
      ? '目标：独立目录（无工作区归属）'
      : `目标工作区：${location.workspace.title === undefined ? '' : `${location.workspace.title} / `}${location.workspace.id}`,
    `工作目录：${location.cwd}`,
    `新会话权限档：${permissionPreset ?? '使用 Host 默认设置'}`,
    `新会话 Harness：${selectionLine(selection)}`,
    ...permissionPreset === 'full-authority' ? [
      '新会话将获得完全权限，可在工作区外读写、自动批准工具调用，并向后续子会话授予相同权限。',
      '新会话独立运行。创建后若需撤销，请在该会话中切换权限档。',
    ] : [],
    ...args.title === undefined ? [] : [`会话标题：${args.title}`],
    '',
    '新会话会收到的第一条任务：',
    preview,
  ].join('\n')
}

/**
 * Block until the human user grants or refuses this creation.
 * @param ctx - Host context carrying the user-questions seam.
 * @param policy - resolved deployment policy.
 * @param sender - calling Agent.
 * @param args - normalized arguments.
 * @param location - target location.
 * @param permissionPreset - preset shown on the creation card.
 * @param selection - requested Harness selection, when any.
 * @param signal - tool cancellation.
 * @returns resolves only on an explicit grant.
 * @throws Error when the user refuses, skips, or no answerer is available.
 */
async function authorize(
  ctx: Context,
  policy: SessionCreatePolicy,
  sender: Agent,
  args: NormalizedArgs,
  location: { cwd: string; workspace?: WorkspaceRow },
  permissionPreset: string | undefined,
  selection: ResolvedSelection | undefined,
  signal: AbortSignal,
): Promise<void> {
  if (!policy.requireUserAuthorization) return
  const userQuestions = ctx.get('userQuestions') as UserQuestionsLike | undefined
  if (userQuestions === undefined) throw new Error('Session creation requires a user-questions answerer; nothing was created')
  let answer
  try {
    answer = await userQuestions.ask({
      agent: sender,
      signal,
      questions: [{
        id: QUESTION_ID,
        header: '新建会话授权',
        question: '允许新建一个独立 DSH 会话，并把下面的任务交给它立即开始吗？',
        detail: authorizationDetail(sender, args, location, permissionPreset, selection),
        options: [
          { label: APPROVE_LABEL, description: '在本 Host 内新建会话，并把任务作为它的第一条消息。' },
          { label: REJECT_LABEL, description: '不创建任何会话。' },
        ],
        intent: { kind: 'approval', approve: APPROVE_LABEL, reject: REJECT_LABEL },
      }],
    })
  } catch (error: unknown) {
    if ((error as { code?: string } | undefined)?.code === 'NO_PROVIDER') {
      throw new Error('creating a Session needs the user\'s explicit authorization, but this deployment has '
        + 'no user-questions answerer connected; nothing was created')
    }
    throw error
  }
  const item = answer?.answers?.length === 1 ? answer.answers[0] : undefined
  if (item?.id !== QUESTION_ID || !Array.isArray(item.selected) || item.selected.length !== 1 || item.selected[0] !== APPROVE_LABEL) {
    throw new Error('the user did not authorize creating this Session; nothing was created')
  }
}

interface CreationOperation {
  creationStarted: boolean
  promise?: Promise<CreateSessionValue>
}

/** Apply the same caller policy to external tool sharing and direct execution. */
function canCreateSession(agent: Agent, policy: SessionCreatePolicy): boolean {
  return policy.allowSubagentSenders || agent.session.header.origin !== 'subagent'
}

/**
 * Create one Session after the configured authorization checks and hand it the first task.
 * @param ctx - Host context carrying Session routing, Agents, and user questions.
 * @param runtime - Together Harness router.
 * @param policy - resolved deployment policy.
 * @param requests - per-caller in-process creation operations.
 * @param args - raw model-supplied arguments.
 * @param exec - tool execution identity, caller, and cancellation.
 * @returns the canonical tool value.
 */
async function createSession(
  ctx: Context,
  runtime: FederatedHarnessRuntime,
  policy: SessionCreatePolicy,
  requests: Map<string, CreationOperation>,
  args: unknown,
  exec: ToolRunContext,
): Promise<CreateSessionValue> {
  const sender = exec.agent
  if (sender === undefined) {
    throw new Error(`${SESSION_CREATE_TOOL} requires a calling Agent (exec.agent was undefined)`)
  }
  const senderSessionId = String(sender.id)
  if (!canCreateSession(sender, policy)) {
    throw new Error(`${SESSION_CREATE_TOOL} is a root-Session capability; a subagent opens Sessions through its own `
      + 'runtime, not as a new top-level conversation')
  }
  const normalized = normalizeArgs(args, policy)
  const requestId = normalized.requestId ?? `xsc-${randomUUID()}`
  exec.signal.throwIfAborted()

  const key = JSON.stringify([senderSessionId, requestId])
  const known = requests.get(key)
  if (known?.promise !== undefined) {
    return { ...await waitForCreation(known.promise, exec.signal), duplicate: true }
  }

  const operation: CreationOperation = { creationStarted: false }
  // Reserve before any service or authorization callback can yield or reenter.
  operation.promise = Promise.resolve().then(() => createAuthorizedSession(
    ctx, runtime, policy, normalized, exec, sender, requestId, operation,
  ))
  requests.set(key, operation)
  try {
    return await operation.promise
  } catch (error) {
    // Authorization/validation failures can be retried with fresh consent.
    // Once create() is entered its outcome may be uncertain: retain the failure
    // so a timeout or post-creation error cannot silently create another Session.
    if (!operation.creationStarted && requests.get(key) === operation) requests.delete(key)
    throw error
  }
}

/**
 * Await a shared creation without letting a duplicate caller cancel its owner.
 * @param promise - the reserved creation operation.
 * @param signal - only this duplicate caller's cancellation.
 * @returns the original result, or this caller's cancellation.
 */
function waitForCreation(promise: Promise<CreateSessionValue>, signal: AbortSignal): Promise<CreateSessionValue> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const aborted = () => { reject(signal.reason) }
    signal.addEventListener('abort', aborted, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', aborted); resolve(value) },
      error => { signal.removeEventListener('abort', aborted); reject(error) },
    )
  })
}

/** Perform the sole authorized creation owned by one reserved request. */
async function createAuthorizedSession(
  ctx: Context,
  runtime: FederatedHarnessRuntime,
  policy: SessionCreatePolicy,
  normalized: NormalizedArgs,
  exec: ToolRunContext,
  sender: Agent,
  requestId: string,
  operation: CreationOperation,
): Promise<CreateSessionValue> {
  const senderSessionId = String(sender.id)
  const sessionController = ctx.get('sessionController') as SessionControllerLike
  const location = resolveLocation(ctx, normalized, sender)
  if (location.workspace !== undefined) {
    // Snapshot primitive values before authorization; registry rows may expose
    // live getters for workspace identity and the default environment.
    const { id, title, defaultEnvironmentId } = location.workspace
    location.workspace = {
      id,
      ...title === undefined ? {} : { title },
      ...defaultEnvironmentId === undefined ? {} : { defaultEnvironmentId },
    }
  }
  const permissionPreset = resolvePermissionPreset(ctx, policy, normalized, sender)
  requireDelegablePreset(ctx, sender, permissionPreset)
  exec.signal.throwIfAborted()
  const host = ctx.get('togetherHost') as TogetherHostApi
  const selection = await resolveSelection(ctx, host, normalized, exec.signal)
  exec.signal.throwIfAborted()
  await authorize(ctx, policy, sender, normalized, location, permissionPreset, selection, exec.signal)
  requireDelegablePreset(ctx, sender, permissionPreset)
  exec.signal.throwIfAborted()

  const agentPresets = ctx.get('agentPresets') as AgentPresetsLike | undefined
  let agentPreset = normalized.agentPreset
  if (agentPreset === undefined) {
    try {
      const recorded = agentPresets?.presetForSession?.(sender.session)
      if (typeof recorded === 'string' && recorded !== '') agentPreset = recorded
    } catch {
      agentPreset = undefined
    }
  }
  if (agentPreset === '') throw invalid('"agentPreset" must be non-empty')

  let confirmedLocation: ReturnType<typeof resolveLocation>
  try {
    confirmedLocation = resolveLocation(ctx, normalized, sender)
  } catch {
    throw new Error('the Session creation target is unavailable after authorization; nothing was created; start a new request')
  }
  if (confirmedLocation.cwd !== location.cwd || confirmedLocation.workspace?.id !== location.workspace?.id
    || confirmedLocation.workspace?.defaultEnvironmentId !== location.workspace?.defaultEnvironmentId) {
    throw new Error('the Session creation target changed after authorization; nothing was created; start a new request')
  }

  operation.creationStarted = true
  const created = await sessionController.create({
    ...location.workspace === undefined ? { cwd: location.cwd } : { workspaceId: String(location.workspace.id) },
    ...agentPreset === undefined ? {} : { agentPreset },
  })
  const newSessionId = String(created.sessionId)
  exec.signal.throwIfAborted()
  const found = await sessionController.resolveAgent(newSessionId)
  if (found.error !== undefined) {
    throw new Error(`the new Session ${JSON.stringify(newSessionId)} is unreachable: ${found.error.message}`
      + (found.error.code === undefined ? '' : ` [${found.error.code}]`))
  }
  const target = found.agent
  if (target === undefined) throw new Error(`the new Session ${JSON.stringify(newSessionId)} did not resolve an Agent`)

  exec.signal.throwIfAborted()
  if (permissionPreset !== undefined) {
    const presets = ctx.get('permissionPresets') as PermissionPresetsLike | undefined
    try {
      const delegation = requireDelegablePreset(ctx, sender, permissionPreset)
      if (delegation !== undefined) {
        if (!await delegation.recordCreation(sender, target, requestId)) {
          throw new Error('full-authority delegation could not be audited')
        }
        exec.signal.throwIfAborted()
        requireDelegablePreset(ctx, sender, permissionPreset)
      }
      if (presets === undefined) throw new Error('the permissionPresets service is unavailable')
      presets.set(target.session, permissionPreset)
      if (delegation !== undefined) {
        delegation.appendGrant(target.session, { preset: permissionPreset, via: SESSION_CREATE_TOOL, parentSessionId: senderSessionId, requestId })
      }
    } catch (error: unknown) {
      throw new Error(`Session ${JSON.stringify(newSessionId)} was created, but its permission preset `
        + `${JSON.stringify(permissionPreset)} could not be applied (${String(error)}); nothing was delivered`)
    }
  }

  let applied: ResolvedSelection | undefined
  if (selection !== undefined) {
    try {
      applied = await applySelection(runtime, target, selection)
    } catch (error: unknown) {
      throw new Error(`Session ${JSON.stringify(newSessionId)} was created, but its Harness selection `
        + `${JSON.stringify(selectionLine(selection))} could not be applied (${String(error)}); nothing was delivered`)
    }
  }

  exec.signal.throwIfAborted()
  let title: string | undefined
  if (normalized.title !== undefined) {
    const titles = ctx.get('sessionTitle') as SessionTitleLike | undefined
    if (titles !== undefined) {
      try {
        title = titles.rename(target.session, normalized.title).title
      } catch (error: unknown) {
        ctx.logger.warn(`session-create: Session ${newSessionId} was created but the title was rejected: ${String(error)}`)
      }
    }
  }

  const message = createUserMessage({
    content: [{ type: 'text', text: firstMessageText(senderSessionId, requestId, normalized.task) }],
    source: {
      kind: 'session-create',
      form: 'relay',
      senderSessionId,
      targetSessionId: newSessionId,
      requestId,
    },
  })
  // The routing service may dispose the Agent while an asynchronous resume
  // settles; an inbox write to an unowned Agent would be lost.
  if (ctx.agents.get(target.id) !== target) {
    throw new Error(`the new Session ${JSON.stringify(newSessionId)} was disposed before its first task was delivered`)
  }
  try {
    target.followup(message)
  } catch (error: unknown) {
    throw new Error(`Session ${JSON.stringify(newSessionId)} was created, but the first task was not delivered: ${String(error)}`)
  }

  return {
    created: true,
    sessionId: newSessionId,
    cwd: location.cwd,
    ...location.workspace === undefined ? {} : { workspaceId: location.workspace.id },
    messageId: String(message.id),
    requestId,
    duplicate: false,
    ...title === undefined ? {} : { title },
    ...permissionPreset === undefined ? {} : { permissionPreset },
    ...applied === undefined ? {} : { harness: applied.harness },
    ...applied?.provider === undefined ? {} : { provider: applied.provider },
    ...applied?.model === undefined ? {} : { model: applied.model },
    ...applied?.reasoningEffort === undefined ? {} : { reasoningEffort: applied.reasoningEffort },
  }
}

/**
 * Project the Zod result schema into DSH's enforced JSON Schema subset. The
 * projection would otherwise carry the root `$schema` keyword; DSH accepts
 * only the subset plus its own annotation keywords.
 * @returns the tool's raw output schema.
 */
function createSessionOutputJsonSchema(): ToolDefinition['output']['schema'] {
  const schema = { ...z.toJSONSchema(createSessionOutputSchema) }
  delete schema.$schema
  return schema as ToolDefinition['output']['schema']
}

const createSessionOutput: ToolDefinition['output'] = {
  schema: createSessionOutputJsonSchema(),
  render(_args, value) {
    const parsed = createSessionOutputSchema.parse(value)
    const verdict = parsed.duplicate ? 'reused the Session already created' : 'created Session'
    const route = parsed.harness === undefined
      ? ''
      : ` on ${parsed.harness}${parsed.model === undefined ? '' : `/${parsed.model}`}${parsed.reasoningEffort === undefined ? '' : ` (effort ${parsed.reasoningEffort})`}`
    return [{
      type: 'text',
      text: `${verdict} ${parsed.sessionId} in ${parsed.cwd}${route}; first task accepted as message `
        + `${parsed.messageId} (request ${parsed.requestId}`
        + `${parsed.workspaceId === undefined ? '' : `, workspace ${parsed.workspaceId}`}`
        + `${parsed.permissionPreset === undefined ? '' : `, preset ${parsed.permissionPreset}`})`,
    }]
  },
}

/**
 * Register the Session-creation tool and share it with eligible external Harness turns.
 * @param ctx - Host context carrying tools, Session routing, Agents, and user questions.
 * @param runtime - Together Harness router.
 * @param config - resolved Session-creation policy.
 * @returns a disposer for both sharing and tool registration.
 */
export function installSessionCreate(ctx: Context, runtime: FederatedHarnessRuntime, config: SessionCreatePolicy): () => void {
  if (!config.enabled) return () => {}
  let existing: ToolDefinition | undefined
  try {
    existing = ctx.tools.get(SESSION_CREATE_TOOL)
  } catch (error) {
    // Tools can register before the host mounts its root registry, but lookup needs a root.
    if (!(error instanceof Error && error.name === 'ToolRegistryUnavailableError')) throw error
  }
  if (existing !== undefined) {
    ctx.logger.warn(
      `session-create: a "${SESSION_CREATE_TOOL}" tool is already registered; Together leaves it in place and does not register its own`,
    )
    return () => {}
  }
  const requests = new Map<string, CreationOperation>()
  const unregister = ctx.tools.register({
    name: SESSION_CREATE_TOOL,
    description:
      'Open a new independent DSH Session in this Host and hand it a first task, exactly as if the user '
      + 'clicked New Session and sent that message: same profile, credentials and workspace. The new '
      + 'Session starts working immediately and is shown in the sidebar. '
      + (config.requireUserAuthorization ? 'The user must explicitly authorize each creation through an approval card in the Client. ' : '')
      + 'Use it when the user asks to start a separate conversation, hand a long independent task '
      + 'to a fresh Session, or work in parallel; use send_session_message for an existing Session and '
      + 'send_message for subagent trees. Text only. Returns the new Session id and the accepted message id. '
      + 'Concurrent retries by the same caller with the same requestId share one authorization and creation. '
      + 'By default inherit the caller\'s workspace main directory, or its cwd if unowned. Pass "workspaceId" '
      + 'to choose another registered workspace, or "cwd" for directory-based targeting; these are mutually exclusive. '
      + 'Optionally name the execution engine with "harness": "dsh" selects the native DSH model loop, while an '
      + 'external Harness id such as "codex", "claude", or "antigravity" selects that product. "model" and '
      + '"reasoningEffort" take ids from the chosen Harness catalog; for "dsh" pass "provider" too when the '
      + 'model id is advertised by more than one provider. Leaving the selection out keeps the profile default.',
    parameters: { ...z.toJSONSchema(createSessionArguments) },
    output: createSessionOutput,
    async execute(args, exec) {
      return createSession(ctx, runtime, config, requests, args, exec)
    },
  })
  try {
    const unshare = runtime.registerAlwaysSharedTools([SESSION_CREATE_TOOL], {
      when: agent => canCreateSession(agent, config),
    })
    return () => {
      try { unshare() } finally { unregister() }
    }
  } catch (error) {
    unregister()
    throw error
  }
}
