import { NativeQuotaCache, claudeQuota, type NativeQuotaSlot } from '../native-quota.ts'
import { readFile } from 'node:fs/promises'
import { bridgeReadRule } from '../readonly-approval.ts'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import type {
  ElicitationRequest,
  ElicitationResult,
  Options,
  PermissionMode,
  Query,
  SDKUserMessage,
  SDKResultMessage,
  SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk'
import type { Context } from '@deepseek-ai/cordis'
import { scrubbedParentEnv, type SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { claudeModelsFromSupported } from '../catalog.ts'
import type {
  HarnessProvider,
  HarnessProviderInfo,
  HarnessRuntimeDetails,
  HarnessModelInfo,
  HarnessTurnImage,
  HarnessTurnRequest,
  HarnessTurnResult,
  HarnessContinuationId,
} from '../contracts.ts'
import { ManagedClaudeProcess, CollectedStderrTail, claudeSpawnSpec } from './claude-process.ts'
import { CLAUDE_ASK_TOOL, claudeAskDecision } from './claude-ask.ts'
import { assertClaudeResult } from './claude-protocol.ts'
import { claudeDisallowedToolsFor, claudePermissionModeFor } from '../permissions.ts'
import { ExternalSubagentProjector } from '../sidechain.ts'
import { ClaudeSubagents } from './claude-subagents.ts'
import { ClaudeQuerySession } from './claude-session.ts'
import { ClaudeTaskJobs, type ClaudeTaskJobRegistry } from './claude-task-jobs.ts'

/**
 * The Claude Code Agent SDK loads on first use. The provider's catalog and
 * settings must stay importable — and a deployment that only routes to Codex
 * must be able to load this plugin — without the SDK installed.
 * @returns the SDK module, loaded once per Host process.
 */
let claudeAgentSdk: Promise<typeof import('@anthropic-ai/claude-agent-sdk')> | undefined
function loadClaudeAgentSdk(): Promise<typeof import('@anthropic-ai/claude-agent-sdk')> {
  claudeAgentSdk ??= import('@anthropic-ai/claude-agent-sdk')
  return claudeAgentSdk
}

/** Deployment-owned Claude Code process and permission settings. */
export interface ClaudeProviderConfig {
  /** Claude Code `modelOverrides` for gateway model IDs, scoped to this provider. */
  readonly modelOverrides?: Record<string, string>
  readonly model?: string
  readonly effort?: string
  readonly models: readonly HarnessModelInfo[]
  readonly env: Record<string, string>
  readonly disposeGraceMs: number
}

export function claudeProviderInfo(models: readonly HarnessModelInfo[], defaultModel?: string): HarnessProviderInfo {
  return {
  id: 'claude',
  name: 'Claude Code',
  transport: 'managed-sdk',
  capabilities: [
    { id: 'native-session-resume', availability: 'native', detail: 'Claude session ids are persisted and resumed by the official Agent SDK.' },
    { id: 'shell-and-file-tools', availability: 'native', detail: 'Claude Code keeps its built-in tools, hooks, skills, and project settings.' },
    { id: 'mcp', availability: 'native', detail: 'Claude Code loads its own MCP configuration from native settings.' },
    { id: 'remote-exec', availability: 'bridged', detail: 'Remote-SSH mirror workspaces inject the dsh-remote-ssh MCP server per turn (--mcp-config).' },
    { id: 'approvals', availability: 'bridged', detail: 'canUseTool requests use the DSH approval UI and audit log.' },
    { id: 'mcp-elicitation', availability: 'bridged', detail: 'Form and URL elicitations are presented through DSH user questions.' },
    { id: 'user-input', availability: 'bridged', detail: 'AskUserQuestion and native dialogs are presented through DSH user questions, and the answer is returned to the product.' },
    { id: 'subagents', availability: 'native', detail: 'Claude Task/subagent activity stays inside the native session and its tool lifecycle is projected.' },
    { id: 'mid-turn-steering', availability: 'native', detail: 'A message sent while a turn runs joins the active Claude Code query.' },
    { id: 'native-dialogs', availability: 'conditional', detail: 'Unknown native dialog kinds remain fail-closed until a typed DSH renderer is registered.' },
  ],
  models,
  ...(defaultModel === undefined ? {} : { defaultModel }),
  }
}

type ElicitationContent = Record<string, string | number | boolean | string[]>

/** Effort levels the Claude Agent SDK accepts; other products' levels are ignored. */
const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

type ClaudeEffort = (typeof CLAUDE_EFFORT_LEVELS)[number]

function claudeEffort(value: string | undefined): ClaudeEffort | undefined {
  return value !== undefined && (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(value)
    ? value as ClaudeEffort
    : undefined
}

/** Upper bound for one SDK model probe, covering CLI start and the control request. */
const MODEL_PROBE_TIMEOUT_MS = 30_000
/** stderr line that carries the upstream failure behind a retry or a refusal. */
const CLI_ERROR_LINE = /API Error|api_error|selection failed|overloaded|rate limit/iu

/**
 * Build one SDK user message carrying a prompt and any attached images.
 * @param text - Message text.
 * @param images - Attached images, already decoded.
 * @returns The SDK user message for this input.
 */
/** Client-minted identity the product stamps on one prompt message. */
type ClaudePromptUuid = NonNullable<SDKUserMessage['uuid']>

function claudeUserMessage(
  text: string,
  images: readonly HarnessTurnImage[],
  uuid: ClaudePromptUuid,
): SDKUserMessage {
  return {
    type: 'user',
    parent_tool_use_id: null,
    uuid,
    message: {
      role: 'user',
      content: [
        { type: 'text' as const, text },
        ...images.map(image => ({
          type: 'image' as const,
          source: {
            type: 'base64' as const,
            media_type: image.mediaType as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
            data: Buffer.from(image.data).toString('base64'),
          },
        })),
      ],
    },
  }
}

/** Result text the CLI reports when it refuses a truncating resume. */
const RESUME_REFUSAL_PREFIX = 'Resume rejected by --resume-drops-turn:'

/**
 * Resume options that drop the turn one edit rewrites. The CLI forks at the
 * entry before the replaced prompt and validates that everything past it
 * belongs to that turn, so a session carrying entries this plugin never
 * observed refuses the resume instead of silently dropping them.
 * @param request - turn being run, including the identity of the turn it replaces.
 * @returns the truncating resume pair, or undefined when the product keeps the session.
 */
function claudeTruncation(
  request: HarnessTurnRequest,
): { readonly resumeSessionAt: string; readonly resumeDropsTurn: string } | undefined {
  if (request.binding === undefined) return undefined
  if (request.replacesPromptUuid === undefined || request.rewindToUuid === undefined) return undefined
  return { resumeSessionAt: request.rewindToUuid, resumeDropsTurn: request.replacesPromptUuid }
}

/**
 * @param terminal - terminal SDK result of one attempt.
 * @returns the refusal text when the CLI rejected a truncating resume.
 */
function resumeRefusal(terminal: SDKResultMessage): string | undefined {
  if (terminal.subtype === 'success' && !terminal.is_error) return undefined
  if (!('errors' in terminal)) return undefined
  return terminal.errors.find((error: string) => error.startsWith(RESUME_REFUSAL_PREFIX))
}

/** Outcome of one Claude Code query: a settled turn, or a refused truncating resume. */
interface ClaudeAttempt {
  readonly result?: HarnessTurnResult
  readonly refusal?: string
}

/**
 * Streaming prompt owned by a Claude connection. Turn settlement leaves it
 * open for future input and native permission replies; only teardown ends it.
 */
export class ClaudeTurnInput implements AsyncIterable<SDKUserMessage> {
  private readonly queued: { message: SDKUserMessage; onYield: (() => void) | undefined }[] = []
  private wake: (() => void) | undefined
  private closed = false

  /**
   * @param first - The turn's own message, yielded before any steering.
   * @param onFirstYield - Called when the SDK reads the first message.
   */
  constructor(private readonly first: SDKUserMessage, private readonly onFirstYield?: () => void) {}

  /**
   * Queue one mid-turn user message for the running query.
   * @param message - Message to hand the product.
   * @param onYield - Called when the SDK reads this message.
   * @throws {Error} once the query stopped accepting input for this turn.
   */
  push(message: SDKUserMessage, onYield?: () => void): void {
    if (this.closed) {
      throw new Error('federated-harness: Claude Code stopped accepting input for this turn')
    }
    this.queued.push({ message, onYield })
    this.wake?.()
  }

  /** Stop accepting input; the query finishes after the queued messages. */
  close(): void {
    this.closed = true
    this.wake?.()
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    this.onFirstYield?.()
    yield this.first
    for (;;) {
      const next = this.queued.shift()
      if (next !== undefined) {
        next.onYield?.()
        yield next.message
        continue
      }
      if (this.closed) return
      await new Promise<void>(resolve => { this.wake = resolve })
      this.wake = undefined
    }
  }
}

function parseJsonObject(value: string | undefined): ElicitationContent | undefined {
  if (value === undefined || value.trim() === '') return
  const parsed: unknown = JSON.parse(value)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('federated-harness: MCP elicitation answer must be a JSON object')
  }
  const result: ElicitationContent = {}
  for (const [key, member] of Object.entries(parsed)) {
    if (typeof member === 'string' || typeof member === 'boolean') {
      result[key] = member
      continue
    }
    if (typeof member === 'number' && Number.isFinite(member)) {
      result[key] = member
      continue
    }
    if (Array.isArray(member) && member.every(item => typeof item === 'string')) {
      result[key] = member
      continue
    }
    throw new Error(`federated-harness: MCP elicitation field ${JSON.stringify(key)} has an unsupported value`)
  }
  return result
}

async function handleElicitation(
  request: ElicitationRequest,
  turn: HarnessTurnRequest,
  signal: AbortSignal,
): Promise<ElicitationResult> {
  if (request.mode === 'url') {
    const answer = await turn.interaction.ask({
      id: request.elicitationId ?? `mcp-${request.serverName}`,
      header: request.title ?? request.displayName ?? 'MCP authorization',
      question: request.message,
      ...(request.url === undefined ? {} : { detail: request.url }),
      options: ['Accept', 'Decline'],
      signal,
    })
    return answer.selected.includes('Accept') ? { action: 'accept' } : { action: 'decline' }
  }
  const answer = await turn.interaction.ask({
    id: request.elicitationId ?? `mcp-${request.serverName}`,
    header: request.title ?? request.displayName ?? 'MCP input',
    question: request.message,
    ...(request.requestedSchema === undefined ? {} : {
      detail: `Respond with a JSON object matching this schema:\n${JSON.stringify(request.requestedSchema, null, 2)}`,
    }),
    signal,
  })
  try {
    const content = parseJsonObject(answer.custom ?? answer.selected[0])
    return content === undefined ? { action: 'decline' } : { action: 'accept', content }
  } catch {
    return { action: 'decline' }
  }
}

async function dispose(queryHandle: Query | undefined, children: readonly SubprocessHandle[]): Promise<void> {
  const failures: Error[] = []
  try {
    queryHandle?.close()
  } catch (error: unknown) {
    failures.push(error instanceof Error ? error : new Error(String(error)))
  }
  for (const child of children) child.terminate()
  for (const child of children) {
    try {
      await child.waitForExit()
    } catch (error: unknown) {
      failures.push(error instanceof Error ? error : new Error(String(error)))
    }
    await child.done.catch(() => {})
  }
  if (failures.length === 1) throw failures[0]!
  if (failures.length > 1) throw new AggregateError(failures, 'Claude Code teardown failed')
}

/**
 * The host job registry this composition supplies, when it loads one.
 *
 * `ctx.get` is the lookup that answers `undefined` for a service this context
 * never injected; reading `ctx.jobs` goes through the Cordis proxy and throws
 * `cannot get property "jobs" without inject`, which would fail a turn in any
 * composition without the job service.
 * @param ctx - host context serving the turn.
 * @returns the registry, or undefined when the deployment has no job service.
 */
export function connectionJobs(ctx: Pick<Context, 'get'>): ClaudeTaskJobRegistry | undefined {
  const registry = ctx.get('jobs')
  return typeof registry === 'object' && registry !== null && typeof registry.start === 'function'
    ? registry as ClaudeTaskJobRegistry
    : undefined
}

/** Resumable Claude Code provider over the official Agent SDK. */export class ClaudeManagedProvider implements HarnessProvider {
  readonly info: HarnessProviderInfo
  /** Connections outlive foreground turns until settings or session ownership change. */
  private readonly sessions = new Map<string, {
    readonly settings: string
    sharedToolsSignature: string | undefined
    readonly runner: ClaudeQuerySession
    readonly subagentProjection: ExternalSubagentProjector
  }>()
  private disposed = false

  constructor(
    private readonly ctx: Context,
    private readonly config: ClaudeProviderConfig,
  ) {
    this.info = claudeProviderInfo(config.models, config.model)
  }

  hasContinuation(sessionId: HarnessTurnRequest['dshSessionId'], continuation: HarnessContinuationId): boolean {
    const runner = this.sessions.get(String(sessionId))?.runner
    return runner?.continuation === continuation && (runner.reusable || runner.hasPending)
  }

  /**
   * @param sessionId - child projection session id.
   * @returns Whether Claude currently owns the running child.
   */
  isProjectedSubagentRunning(sessionId: string): boolean {
    return [...this.sessions.values()].some(owned => owned.subagentProjection.isRunning(sessionId))
  }

  async closeSession(sessionId: HarnessTurnRequest['dshSessionId']): Promise<void> {
    const key = String(sessionId)
    const owned = this.sessions.get(key)
    if (owned === undefined) return
    try {
      await owned.runner.stop()
    } finally {
      if (this.sessions.get(key) === owned) this.sessions.delete(key)
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const sessions = [...this.sessions.values()]
    const outcomes = await Promise.allSettled(sessions.map(owned => owned.runner.stop()))
    this.sessions.clear()
    const failures = outcomes.flatMap(outcome => outcome.status === 'rejected' ? [outcome.reason] : [])
    if (failures.length > 0) throw new AggregateError(failures, 'Claude Code teardown failed')
  }

  /**
   * Pass the scrubbed parent environment and deployment overrides to the SDK.
   * The plugin does not set an SDK entrypoint or client-app marker.
   */
  private childEnv(): Record<string, string> {
    return { ...scrubbedParentEnv(), ...this.config.env }
  }

  private modelSettings(): Pick<Options, 'settings'> {
    const { modelOverrides } = this.config
    return modelOverrides === undefined || Object.keys(modelOverrides).length === 0 ? {} : { settings: { modelOverrides } }
  }

  /** @returns SDK availability and installed SDK version without starting Claude Code. */
  async inspectRuntime(): Promise<HarnessRuntimeDetails> {
    try {
      const entry = import.meta.resolve('@anthropic-ai/claude-agent-sdk')
      const manifest: unknown = JSON.parse(await readFile(new URL('./package.json', entry), 'utf8'))
      const version = typeof manifest === 'object' && manifest !== null && 'version' in manifest
        && typeof manifest.version === 'string' ? manifest.version : undefined
      return { status: 'resolved', source: 'sdk', ...(version === undefined ? {} : { version }) }
    } catch (error) {
      this.ctx.logger.debug('Claude Agent SDK inspection failed: %s', error)
      return { status: 'unavailable', source: 'sdk' }
    }
  }

  private readonly quota = new NativeQuotaCache()

  /** @returns Limits collected by the latest model probe, without another native request. */
  readQuota() { return this.quota.read() }

  /** @param slot - Durable storage for this Harness's last quota result. */
  persistQuota(slot: NativeQuotaSlot): void {
    this.quota.persist(slot)
  }

  /** Read the signed-in account's Claude Code model catalog from the Agent SDK. */
  async listModels(): Promise<readonly HarnessModelInfo[]> {
    const controller = new AbortController()
    const children: SubprocessHandle[] = []
    const { query } = await loadClaudeAgentSdk()
    const handle = query({
      prompt: (async function* () { await new Promise(() => {}) })(),
      options: {
        abortController: controller,
        cwd: process.cwd(),
        permissionMode: 'default',
        env: this.childEnv(),
        ...this.modelSettings(),
        spawnClaudeCodeProcess: (spawn: SpawnOptions) => {
          const spawned = this.ctx.subprocess.spawn(claudeSpawnSpec(spawn, this.config.disposeGraceMs))
          children.push(spawned)
          return new ManagedClaudeProcess(spawned)
        },
      },
    })
    const timeout = setTimeout(() => controller.abort(new Error('federated-harness: Claude model probe timed out')), MODEL_PROBE_TIMEOUT_MS)
    const close = async (): Promise<void> => {
      clearTimeout(timeout)
      await dispose(handle, children).catch(error => this.ctx.logger.debug('Claude model probe cleanup failed: %s', error))
    }
    try {
      const models = claudeModelsFromSupported(await handle.supportedModels(), this.config.modelOverrides)
      if (typeof handle.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== 'function') {
        await close()
        return models
      }
      void this.quota.collect(async () => claudeQuota(await handle.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })), controller.signal)
        .then(close).catch(error => this.ctx.logger.debug('Claude model probe cleanup failed: %s', error))
      return models
    } catch (error) {
      await close()
      throw error
    }
  }

  async runTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    const truncation = claudeTruncation(request)
    if (truncation === undefined) return await this.requiredTurn(request)
    const attempt = await this.runQuery(request, truncation)
    if (attempt.result !== undefined) return attempt.result
    // A refusal is deterministic, so re-sending the same fork fails forever.
    // The documented recovery is to resume plainly, which keeps the entry the
    // CLI protected — and therefore the replaced turn — and to report why.
    this.ctx.logger.warn(
      'federated-harness: Claude Code refused the truncating resume, continuing on the full session: %s',
      String(attempt.refusal),
    )
    return await this.requiredTurn(request)
  }

  /**
   * Run one query and require a settled turn.
   * @param request - turn to run.
   * @returns the settled turn result.
   * @throws when the product refused a resume this call did not truncate.
   */
  private async requiredTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    const attempt = await this.runQuery(request)
    if (attempt.result !== undefined) return attempt.result
    throw new Error(`federated-harness: Claude Code refused the resume: ${String(attempt.refusal)}`)
  }

  /**
   * Run one Claude Code query for this turn.
   * @param request - turn to run.
   * @param truncation - truncating resume pair when this turn rewrites a turn.
   * @returns the settled turn, or the refusal that stopped a truncating resume.
   */
  private async runQuery(
    request: HarnessTurnRequest,
    truncation?: { readonly resumeSessionAt: string; readonly resumeDropsTurn: string },
  ): Promise<ClaudeAttempt> {
    const sdk = await loadClaudeAgentSdk()
    request.signal.throwIfAborted()
    if (this.disposed) throw new Error('federated-harness: Claude provider is disposed')
    const key = String(request.dshSessionId)
    const settings = JSON.stringify([
      request.cwd, request.mode, request.permission, request.model ?? this.config.model,
      claudeEffort(request.effort ?? this.config.effort), request.remoteMcp, request.federatedMcp,
      request.unifiedPrompt, request.customSystemPrompt,
    ])
    let owned = this.sessions.get(key)
    if (owned?.runner.busy) throw new Error('federated-harness: Claude session already has an active turn')
    if (request.continuation !== undefined && owned?.runner.continuation !== request.continuation) {
      throw new Error('federated-harness: stale Claude background continuation')
    }
    const sharedToolsChanged = owned !== undefined
      && request.continuation === undefined
      && !owned.runner.hasPending
      && owned.sharedToolsSignature !== request.sharedToolsSignature
    if (owned !== undefined && (owned.settings !== settings || sharedToolsChanged || truncation !== undefined
      || (request.binding !== undefined && owned.runner.nativeSessionId !== request.binding.nativeSessionId)
      || (!owned.runner.reusable && !owned.runner.hasPending))) {
      await this.closeSession(request.dshSessionId)
      owned = undefined
    }
    if (request.continuation !== undefined && owned === undefined) {
      throw new Error('federated-harness: Claude background connection settings changed')
    }
    if (owned === undefined) {
      owned = { settings, sharedToolsSignature: request.sharedToolsSignature, ...this.createSession(request, sdk, truncation) }
      this.sessions.set(key, owned)
    } else {
      owned.sharedToolsSignature = request.sharedToolsSignature
    }
    try {
      const outcome = await owned.runner.runTurn(request)
      if (outcome.terminal !== undefined) {
        const refusal = resumeRefusal(outcome.terminal)
        if (refusal !== undefined) {
          await this.closeSession(request.dshSessionId)
          return { refusal }
        }
      }
      const status = outcome.terminal === undefined ? 'completed' : assertClaudeResult(outcome.terminal, outcome.failure)
      return { result: { status, binding: outcome.binding } }
    } catch (error: unknown) {
      try {
        await this.closeSession(request.dshSessionId)
      } catch (cleanupError: unknown) {
        throw new AggregateError([error, cleanupError], 'Claude Code turn and teardown failed')
      }
      throw error
    }
  }

  /** Create a connection whose callbacks acquire the current DSH turn on demand. */
  private createSession(
    request: HarnessTurnRequest,
    sdk: typeof import('@anthropic-ai/claude-agent-sdk'),
    truncation?: { readonly resumeSessionAt: string; readonly resumeDropsTurn: string },
  ): { readonly runner: ClaudeQuerySession; readonly subagentProjection: ExternalSubagentProjector } {
    let session: ClaudeQuerySession
    let cliError: string | undefined
    // The CLI prints the upstream failure to stderr before it schedules the
    // retry, so the retry row carries the concrete error instead of a status.
    // The spawn collects that stderr, so the tail comes from delta reads of
    // the collected reader — the raw stderr stream never exists in collect
    // mode.
    const stderrTail = new CollectedStderrTail()
    const refreshCliError = (): void => {
      const line = stderrTail.refresh().split('\n').reverse().find(candidate => CLI_ERROR_LINE.test(candidate))
      if (line !== undefined) cliError = line.trim().slice(0, 400)
    }
    const promptUuid = randomUUID()
    const children: SubprocessHandle[] = []
    // The DSH knobs own the ceiling, so the mode is derived per turn instead of
    // pinned in the deployment config; a read-only Session also removes the
    // write tools outright, which no pre-approval rule can then re-enable.
    const permissionMode: PermissionMode = claudePermissionModeFor(request.permission, request.mode)
    const disallowedTools = [...claudeDisallowedToolsFor(request.permission), ...(request.allowSubagents === false ? ['Agent', 'Task'] : [])]
    const effort = claudeEffort(request.effort ?? this.config.effort)
    const instructions = [request.unifiedPrompt, request.customSystemPrompt]
      .filter((part): part is string => part !== undefined && part.trim() !== '')
      .join('\n\n')
    const options: Options = {
      cwd: request.cwd,
      persistSession: true,
      includePartialMessages: true,
      includeHookEvents: true,
      forwardSubagentText: true,
      permissionMode,
      tools: { type: 'preset', preset: 'claude_code' },
      ...(disallowedTools.length === 0 ? {} : { disallowedTools: [...disallowedTools] }),
      env: this.childEnv(),
      ...this.modelSettings(),
      ...((request.model ?? this.config.model) === undefined ? {} : { model: request.model ?? this.config.model }),
      ...(effort === undefined ? {} : { effort }),
      ...(request.binding === undefined
        ? {}
        : { resume: request.binding.nativeSessionId, ...(truncation ?? {}) }),
      // `bypassPermissions` still consults the callback for a tool that requires
      // user interaction, and `AskUserQuestion` is one: skipping the callback in
      // this mode left the question unanswered in exactly the preset users run
      // most (full access without prompts). The mode's own semantics are kept
      // below — every other tool is allowed without an approval request.
      ...(permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
      canUseTool: async (toolName, input, details) => {
        if (request.allowSubagents === false && (toolName === 'Agent' || toolName === 'Task')) {
          return { behavior: 'deny', message: 'Further delegation is disabled for this configured member.' }
        }
        const turn = await session.current(details.signal)
        const signal = AbortSignal.any([details.signal, turn.signal, session.controller.signal])
        signal.throwIfAborted()
        // Subagent results stay in the sidechain; only main-thread callbacks
        // may open a tool call on the parent transcript.
        if (details.agentID === undefined) {
          session.mapper.markToolStarted(details.toolUseID)
          turn.emit({ type: 'tool-started', id: details.toolUseID, name: toolName, arguments: input })
        }
        // `AskUserQuestion` reaches this callback as a permission request, but
        // the human's answer IS the decision: answering it through the approval
        // chain alone approves running the tool while leaving `answers` empty,
        // which the product reads as "the user did not answer". Ask the real
        // question instead, then hand the answer back in the shape the
        // product's own tool reads.
        if (toolName === CLAUDE_ASK_TOOL) {
          return await claudeAskDecision(input, details.toolUseID, signal, ask => turn.interaction.ask(ask))
        }
        // The mode already decided every other tool: this branch exists only so
        // a question can reach the human, and asking for an approval the mode
        // says is unnecessary would contradict it.
        if (permissionMode === 'bypassPermissions') {
          return { behavior: 'allow', updatedInput: input, toolUseID: details.toolUseID }
        }
        const reason = details.title ?? details.decisionReason ?? details.description
        const allowed = await turn.interaction.approve({
          nativeCallId: details.toolUseID,
          ...(turn.federatedMcp && bridgeReadRule('dsh-federated', toolName)),
          toolName,
          arguments: input,
          ...(reason === undefined ? {} : { reason }),
          signal,
        })
        return allowed
          ? { behavior: 'allow', updatedInput: input, toolUseID: details.toolUseID }
          : { behavior: 'deny', message: 'Rejected by the DeepSeek Harness approval policy.', toolUseID: details.toolUseID }
      },
      onElicitation: async (elicitation, details) => {
        const turn = await session.current(details.signal)
        return await handleElicitation(elicitation, turn, AbortSignal.any([details.signal, turn.signal, session.controller.signal]))
      },
      // Remote-workspace turns carry the dsh-remote-ssh MCP server (方案2);
      // handoff-carrying turns also carry the federated bridge. The SDK turns
      // both into the process's --mcp-config.
      ...(request.remoteMcp === undefined && request.federatedMcp === undefined ? {} : {
        mcpServers: {
          ...(request.remoteMcp === undefined ? {} : {
            'dsh-remote-ssh': {
              command: request.remoteMcp.command,
              args: [...request.remoteMcp.args],
              ...(request.remoteMcp.env === undefined ? {} : { env: { ...request.remoteMcp.env } }),
            },
          }),
          ...(request.federatedMcp === undefined ? {} : {
            'dsh-federated': {
              command: request.federatedMcp.command,
              args: [...request.federatedMcp.args],
              ...(request.federatedMcp.env === undefined ? {} : { env: { ...request.federatedMcp.env } }),
            },
          }),
        },
      }),
      // The unified handoff rules and the user-configured system-prompt
      // fragment append to Claude Code's own prompt; the preset stays intact
      // so every shipped behavior keeps its instructions.
      ...(() => {
        const append = instructions
        return append === '' ? {} : {
          systemPrompt: { type: 'preset', preset: 'claude_code', append },
        }
      })(),
      spawnClaudeCodeProcess: (spawn: SpawnOptions) => {
        const spawned = this.ctx.subprocess.spawn(claudeSpawnSpec(spawn, this.config.disposeGraceMs))
        children.push(spawned)
        stderrTail.follow(spawned)
        return new ManagedClaudeProcess(spawned)
      },
    }

    const input = new ClaudeTurnInput(claudeUserMessage(request.prompt, request.images, promptUuid),
      request.onMessage === undefined ? undefined : () => request.onMessage?.([request.prompt], request.images))
    // The roster outlives a single turn: a native task keeps running across
    // wakes, so its job record is settled only by the task itself or by this
    // connection's teardown.
    const tasks = new ClaudeTaskJobs(
      connectionJobs(this.ctx),
      request.dshSessionId,
      taskId => { session.stopTask(taskId) },
      message => { this.ctx.logger.warn('%s', message) },
    )
    const subagentProjection = new ExternalSubagentProjector(this.ctx, request.agent, { harness: 'claude',
      ...(request.sharedToolResults === undefined ? {} : {
        sharedReceipts: request.sharedToolResults.receipts, sharedToolNames: request.sharedToolResults.names,
      }),
    })
    const subagents = new ClaudeSubagents(
      subagentProjection,
      (sessionId, agentId, offset, limit) => sdk.getSubagentMessages(sessionId, agentId, { dir: request.cwd, offset, limit }),
      error => this.ctx.logger.warn('federated-harness: Claude subagent transcript read failed: %s', String(error)),
    )
    session = new ClaudeQuerySession(request, promptUuid, input, {
      start: runner => sdk.query({ prompt: input, options: { ...options, abortController: runner.controller } }),
      promptSubmitted: (current, first) => {
        if (instructions !== '') current.onInstructions?.(first ? 'system' : 'retained', instructions)
        for (const text of current.promptInstructions ?? []) current.onInstructions?.('prefix', text)
      },
      cleanup: handle => dispose(handle, children),
      message: (text, images, uuid) => claudeUserMessage(text, images, uuid as ClaudePromptUuid),
      lastProductError: () => { refreshCliError(); return cliError },
      reportError: error => this.ctx.logger.warn('federated-harness: Claude session cleanup failed: %s', String(error)),
      taskFrame: frame => { tasks.frame(frame); subagents.task(frame) },
      observeEvent: (event, sessionId) => subagents.event(event, sessionId),
      closeObservers: async () => {
        tasks.stopAll('Claude Code connection closed')
        await subagents.close()
      },
    })
    return { runner: session, subagentProjection }
  }
}
