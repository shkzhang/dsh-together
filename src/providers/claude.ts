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
  HarnessModelInfo,
  HarnessTurnImage,
  HarnessTurnRequest,
  HarnessTurnResult,
} from '../contracts.ts'
import { ManagedClaudeProcess, CollectedStderrTail, claudeSpawnSpec } from './claude-process.ts'
import { assertClaudeResult, claudeApiFailure, ClaudeMessageMapper } from './claude-protocol.ts'
import { claudeDisallowedToolsFor, claudePermissionModeFor } from '../permissions.ts'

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
 * Streaming prompt that stays open while one turn runs, so a message the user
 * sends mid-turn joins the same Claude Code query instead of waiting for the
 * next DSH step.
 */
export class ClaudeTurnInput implements AsyncIterable<SDKUserMessage> {
  private readonly queued: SDKUserMessage[] = []
  private wake: (() => void) | undefined
  private closed = false

  /**
   * @param first - The turn's own message, yielded before any steering.
   */
  constructor(private readonly first: SDKUserMessage) {}

  /**
   * Queue one mid-turn user message for the running query.
   * @param message - Message to hand the product.
   * @throws {Error} once the query stopped accepting input for this turn.
   */
  push(message: SDKUserMessage): void {
    if (this.closed) {
      throw new Error('federated-harness: Claude Code stopped accepting input for this turn')
    }
    this.queued.push(message)
    this.wake?.()
  }

  /** Stop accepting input; the query finishes after the queued messages. */
  close(): void {
    this.closed = true
    this.wake?.()
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    yield this.first
    for (;;) {
      const next = this.queued.shift()
      if (next !== undefined) {
        yield next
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

/** Resumable Claude Code provider over the official Agent SDK. */
export class ClaudeManagedProvider implements HarnessProvider {
  readonly info: HarnessProviderInfo
  /** Last upstream failure line the CLI printed, shown with the retry it caused. */
  private cliError: string | undefined

  constructor(
    private readonly ctx: Context,
    private readonly config: ClaudeProviderConfig,
  ) {
    this.info = claudeProviderInfo(config.models, config.model)
  }

  /**
   * Child environment for the Claude CLI: the scrubbed parent environment plus
   * deployment config. `CLAUDE_AGENT_SDK_CLIENT_APP` stays unset — the CLI
   * appends it to every upstream User-Agent, and the official Agent SDK's own
   * client fingerprint is what a forwarded Claude Code client must keep.
   */
  private childEnv(): Record<string, string> {
    return { ...scrubbedParentEnv(), ...this.config.env }
  }

  /** Read the signed-in account's Claude Code model catalog from the Agent SDK. */
  async listModels(): Promise<readonly HarnessModelInfo[]> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(new Error('federated-harness: Claude model probe timed out')), MODEL_PROBE_TIMEOUT_MS)
    const children: SubprocessHandle[] = []
    const { query } = await loadClaudeAgentSdk()
    const handle = query({
      prompt: (async function* () { await new Promise(() => {}) })(),
      options: {
        abortController: controller,
        cwd: process.cwd(),
        permissionMode: 'default',
        env: this.childEnv(),
        spawnClaudeCodeProcess: (spawn: SpawnOptions) => {
          const spawned = this.ctx.subprocess.spawn(claudeSpawnSpec(spawn, this.config.disposeGraceMs))
          children.push(spawned)
          return new ManagedClaudeProcess(spawned)
        },
      },
    })
    try {
      return claudeModelsFromSupported(await handle.supportedModels())
    } finally {
      clearTimeout(timeout)
      await dispose(handle, children).catch(() => {})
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
    const controller = new AbortController()
    // The CLI prints the upstream failure to stderr before it schedules the
    // retry, so the retry row carries the concrete error instead of a status.
    const mapper = new ClaudeMessageMapper({ lastProductError: () => this.cliError })
    // The CLI prints the upstream failure to stderr before it schedules the
    // retry, so the retry row carries the concrete error instead of a status.
    // The spawn collects that stderr, so the tail comes from delta reads of
    // the collected reader — the raw stderr stream never exists in collect
    // mode.
    const stderrTail = new CollectedStderrTail()
    const refreshCliError = (): void => {
      const line = stderrTail.refresh().split('\n').reverse().find(candidate => CLI_ERROR_LINE.test(candidate))
      if (line !== undefined) this.cliError = line.trim().slice(0, 400)
    }
    const promptUuid = randomUUID()
    const children: SubprocessHandle[] = []
    let queryHandle: Query | undefined
    const onAbort = (): void => {
      if (!controller.signal.aborted) controller.abort(request.signal.reason)
    }
    request.signal.addEventListener('abort', onAbort, { once: true })
    if (request.signal.aborted) onAbort()
    // The DSH knobs own the ceiling, so the mode is derived per turn instead of
    // pinned in the deployment config; a read-only Session also removes the
    // write tools outright, which no pre-approval rule can then re-enable.
    const permissionMode: PermissionMode = claudePermissionModeFor(request.permission, request.mode)
    const disallowedTools = claudeDisallowedToolsFor(request.permission)
    const effort = claudeEffort(request.effort ?? this.config.effort)
    const options: Options = {
      abortController: controller,
      cwd: request.cwd,
      persistSession: true,
      includePartialMessages: true,
      includeHookEvents: true,
      forwardSubagentText: true,
      permissionMode,
      tools: { type: 'preset', preset: 'claude_code' },
      ...(disallowedTools.length === 0 ? {} : { disallowedTools: [...disallowedTools] }),
      env: this.childEnv(),
      ...((request.model ?? this.config.model) === undefined ? {} : { model: request.model ?? this.config.model }),
      ...(effort === undefined ? {} : { effort }),
      ...(request.binding === undefined
        ? {}
        : { resume: request.binding.nativeSessionId, ...(truncation ?? {}) }),
      ...(permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {
        canUseTool: async (toolName, input, details) => {
          mapper.markToolStarted(details.toolUseID)
          request.emit({ type: 'tool-started', id: details.toolUseID, name: toolName, arguments: input })
          const reason = details.title ?? details.decisionReason ?? details.description
          const allowed = await request.interaction.approve({
            nativeCallId: details.toolUseID,
            toolName,
            arguments: input,
            ...(reason === undefined ? {} : { reason }),
            signal: details.signal,
          })
          return allowed
            ? { behavior: 'allow', updatedInput: input, toolUseID: details.toolUseID }
            : { behavior: 'deny', message: 'Rejected by the DeepSeek Harness approval policy.', toolUseID: details.toolUseID }
        },
      }),
      onElicitation: (elicitation, details) => handleElicitation(elicitation, request, details.signal),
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
        const append = [request.unifiedPrompt, request.customSystemPrompt]
          .filter((part): part is string => part !== undefined && part.trim() !== '')
          .join('\n\n')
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

    let terminal: SDKResultMessage | undefined
    const input = new ClaudeTurnInput(claudeUserMessage(request.prompt, request.images, promptUuid))
    // A fresh conversation reports its session id the moment the stream names
    // it, so a turn that dies later still leaves the resume handle durable. A
    // resumed conversation (binding present) already is durable, and a
    // truncating fork would name a fork id the fallback path abandons.
    let reportedSession = false
    const reportSession = (): void => {
      if (reportedSession || request.binding !== undefined) return
      const sessionId = mapper.sessionId
      if (sessionId === undefined) return
      reportedSession = true
      request.onBinding?.({
        nativeSessionId: sessionId,
        cursor: 0,
        updatedAt: new Date().toISOString(),
      })
    }
    try {
      request.steering(async (message) => {
        input.push(claudeUserMessage(message.text, message.images, randomUUID()))
      })
      const { query } = await loadClaudeAgentSdk()
      queryHandle = query({ prompt: input, options })
      for await (const message of queryHandle) {
        refreshCliError()
        // A gateway rejection is the turn's failure, not an answer: reading it
        // before the mapper keeps the CLI's notice out of the transcript, where
        // it would repeat the failure row word for word.
        const failure = claudeApiFailure(message)
        if (failure !== undefined) {
          input.close()
          throw new Error(failure)
        }
        for (const event of mapper.accept(message)) request.emit(event)
        reportSession()
        if (message.type !== 'result') continue
        terminal = message
        // This turn is done: input pushed after the result belongs to the next
        // DSH step, which is why the sink refuses it from here on.
        input.close()
      }
      if (terminal === undefined) {
        throw new Error('federated-harness: Claude Code ended without a terminal result')
      }
      const refusal = resumeRefusal(terminal)
      if (refusal !== undefined) return { refusal }
      const status = assertClaudeResult(terminal)
      const nativeSessionId = mapper.sessionId ?? request.binding?.nativeSessionId
      if (nativeSessionId === undefined) {
        throw new Error('federated-harness: Claude Code did not report a native session id')
      }
      return {
        result: {
          status,
          binding: {
            nativeSessionId,
            cursor: (request.binding?.cursor ?? 0) + mapper.cursor,
            updatedAt: new Date().toISOString(),
            promptUuid,
            // The entry before this prompt is where a later edit forks, and the
            // last entry this turn produces becomes the next fork point.
            ...(request.binding?.lastUuid === undefined
              ? {}
              : { rewindToUuid: request.binding.lastUuid }),
            ...(mapper.chainUuid === undefined ? {} : { lastUuid: mapper.chainUuid }),
            ...(mapper.model === undefined ? {} : { model: mapper.model }),
          },
        },
      }
    } finally {
      request.signal.removeEventListener('abort', onAbort)
      await dispose(queryHandle, children)
    }
  }
}
