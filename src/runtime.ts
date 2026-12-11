import { SharedToolEventMapper, SharedToolReceipts, recordSharedToolResult } from './shared-tool-results.ts'
import { PersistedNativeTasks } from './native-task-state.ts'
import { federatedError } from './harness-errors.ts'
import { harnessAvailable, modelAvailable } from './selection-availability.ts'
import { EXTERNAL_HARNESS_IDS, HARNESS_IDS, isHarness } from './harness-ids.ts'
import { beginHandoffDelivery } from './handoff-delivery.ts'
/**
 * Session-scoped Harness selection and external-turn projection into DSH.
 * @module dsh-together/runtime
 */

import { SESSION_QUERY_TOOL } from './session-query-tool.ts'
import { modelReferenceMessage, originalReferenceMessage } from './session-mentions.ts'
import { productApproval } from './approval-origin.ts'
import { sharedToolTitle } from './tool-titles.ts'
import { Service, type Context } from '@deepseek-ai/cordis'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Agent, AssistantStreamFrame, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import { LlmError, ToolCallId, type UserMessage, type GenerateOptions, type LlmCallConfig } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-plan-mode'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'
import type {
  ExternalHarnessId,
  FederatedSessionState,
  HarnessId,
  HarnessInteractionBridge,
  HarnessMode,
  HarnessProvider,
  HarnessProviderInfo,
  HarnessSelection,
  HarnessSteerSink,
  HarnessBinding,
  HarnessEvent,
  HarnessTurnImage,
  HarnessTurnRequest,
  NewConversationDefaults,
} from './contracts.ts'
import type { HarnessCatalog } from './catalog.ts'
import {
  createHandoffEnvelope, DEFAULT_HANDOFF_LIMITS, ENVELOPE_FILE, handoffV2ContextPrompt, handoffV2Prompt,
  ATTACHMENTS_DIR, MAX_EXPORTED_ATTACHMENTS, mediaExtension, NOTES_FILE, readNotes, readProjectNotes,
  renderTranscript, replaceHandoffFiles, TRANSCRIPT_FILE, writeTranscriptExport,
  type HandoffAttachment, type HandoffEnvelope, type HandoffLimits, type HandoffMode,
  type HandoffStrategy,
} from './handoff-v2.ts'
import { HandoffSummarizeProjector, HANDOFF_TOOL_NAME, logHandoffDeliverCard } from './handoff-projector.ts'
import {
  CONTEXT_TOOL, CONTEXT_TRANSCRIPT_FILE, federatedMcpLaunch, GOAL_UPDATE_TOOL, JOB_KILL_TOOL, JOB_OUTPUT_TOOL,
  JOB_RUN_TOOL, NOTES_APPEND_TOOL, NOTES_READ_TOOL, NOTES_WRITE_TOOL, notesMechanismPrompt, OPEN_FILE_TOOL,
  SKILL_READ_TOOL, unifiedHandoffPrompt,
} from './federated-mcp.ts'
import { executeGoalUpdate } from './goal-update.ts'
import { executeSharedJobTool } from './job-tools.ts'
import { attachmentPathNote, saveTurnImages } from './image-files.ts'
import { lookupDshSkill, managedSkillMarkdown, materializeDshSkill, readDshSkill } from './skill-access.ts'
import { boundSummary, summarizeHandoffPrompt } from './summarize.ts'
import { NativeHandoffCompaction } from './native-handoff.ts'
import { assertDshToolAdmission, dshToolCatalog, executeDshTool, isAgentTeamEnabled, resolveDshToolAdmission, syncAgentTeamMode } from './shared-tool-catalog.ts'
import { SharedToolLease, publishTurnManifest, runAdmittedTurn, sharedPlanExitNote, type NativeToolSelection } from './shared-tool-turn.ts'
import { recordOpenFile } from './shared-tools.ts'
import { DshTurnProjector } from './projector.ts'
import { observedAnswerSelection, parseArgs } from './projection.ts'
import { ExternalSubagentProjector } from './sidechain.ts'
import {
  permissionDefaultsFrom, permissionPresetReaderFrom, readPermission,
  type HarnessPermission, type ServiceLookup,
} from './permissions.ts'
import { DEFAULT_AGENT_TEAM_MODE, readRemoteBridgeSettings, writeRemoteBridgeSettings } from './remote-bridge.ts'
import { systemPromptFor, type DshPromptSelections } from './system-prompts.ts'
import { readInstructionTraces, recordInstructionTrace } from './instruction-trace.ts'
import type { InstructionTrace } from './invocations.ts'
import { federatedRoot, projectNotesFile } from './notes-paths.ts'
import { DEFAULT_HANDOFF_ROOT, FederatedStateStore } from './state.ts'
import { memberInstructions, stripMemberSnapshot, sharedMemberTools, TEAM_TASK_TOOLS, TEMPLATE_TOOLS, type TeamMemberSnapshot } from './team-settings.ts'
import { isFederatedMember } from './team-launch-log.ts'
import type { MemberTurnResult } from './team-adapter.ts'
import { memberToolCallId, type MemberActivity, type MemberActivitySnapshot } from './team-activity.ts'
import { actionText } from './tool-gate.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    federatedHarness: FederatedHarnessRuntime
  }
}

/** Resolved runtime settings independent from either product adapter. */
export interface FederatedHarnessRuntimeConfig {
  /** Absolute or workspace-relative handoff root; default lives under $DSH_HOME. */
  readonly handoffRoot?: string
  readonly newConversationDefaults: NewConversationDefaults
  readonly maxHistoryMessages: number
  /** Replace session links with ids and lookup instructions in external prompts. Defaults to true. */
  readonly lightweightSessionReferences?: boolean
  /** Deployment default handoff mode; the settings document may override. */
  readonly handoffMode?: HandoffMode
  /** Deployment handoff limits; the settings document may tighten them. */
  readonly handoffLimits?: HandoffLimits
  /**
   * Fallback route for a DSH-authored handoff when no DSH request has been
   * recorded. It is independent of the approval reviewer.
   */
  readonly handoffLlm?: () => { readonly provider: string; readonly model: string } | undefined
  /** Preset keys whose approvals the plugin's own reviewer answers. */
  readonly autoApprovePresets?: readonly string[]
  /** Deployment default for "a sandboxed turn may reach the network". */
  readonly network?: () => boolean
  /** Sandbox a Session without its own override runs external turns under. */
  readonly defaultSandbox?: () => 'read-only' | 'workspace-write' | 'danger-full-access' | undefined
  /** Selection a Session without sidecar state starts with. */
  readonly seedSelection?: () => Pick<HarnessSelection, 'harness' | 'mode' | 'model' | 'effort'>
  /** Settings document the last selection is recorded to; default resolves `$DSH_HOME`. */
  readonly remoteSettingsPath?: string
  /** Local discovery to await before accepting a new Harness selection. */
  readonly localHarnesses?: () => Promise<readonly HarnessId[]>
  /** Native model catalog used to validate one model and effort pair when it is available. */
  readonly catalog?: HarnessCatalog
  /**
   * Codex rollout root (`CODEX_HOME/sessions`), resolved from the Codex
   * provider's home. The external-subagent projection reads subagent threads
   * from it; absent, Codex subagents are not projected.
   */
  readonly codexSessionsRoot?: () => string | undefined
  /**
   * Harness skill homes (e.g. `~/.codex`) the materializer copies named DSH
   * skills into, one directory per enabled provider. Absent disables
   * materialization; the settings document names the skills.
   */
  readonly skillHomes?: () => readonly string[]
  /** Collect rendered DSH prompt sections enabled for an external Harness turn. */
  readonly collectDshSections?: (
    agent: Agent | undefined,
    selections: DshPromptSelections | undefined,
    harness: HarnessId,
  ) => Promise<readonly string[]>
}

interface PreStepPayload {
  readonly agent: Agent
  readonly messages: UserMessage[]
  readonly turn: number
  readonly step: number
  readonly signal: AbortSignal
  /** Fixed selection exposed by the official Desktop loop before request admission. */
  readonly modelSelection?: Pick<LlmCallConfig, 'provider' | 'model' | 'reasoningEffort'>
}

/**
 * Tool names whose successful completion means the product's model left plan
 * mode through its own native mechanism. DSH needs no entry (its
 * `exit_plan_mode` IS the logged authority); Codex drives plan through the
 * collaboration mode the runtime restates, so it has no native exit signal and
 * takes the bridged `dsh_tool_exit_plan_mode` on plan turns instead.
 */
const PLAN_EXIT_TOOLS: Readonly<Record<ExternalHarnessId, readonly string[]>> = {
  codex: [],
  claude: ['ExitPlanMode'],
  zcode: ['exit_plan_mode', 'ExitPlanMode'],
  copilot: [],
  opencode: [],
  antigravity: [],
  cursor: [],
  grok: [],
}

/**
 * Native tools whose successful start puts the product itself into plan mode.
 * ZCode's model calls `EnterPlanMode`; the DSH seat never chose that mode, so
 * without the logged enter event the transcript shows the product planning
 * while the composer stays in default mode and the native exit never logs its
 * matching inactive event.
 */
const PLAN_ENTER_TOOLS: Readonly<Record<ExternalHarnessId, readonly string[]>> = {
  codex: [],
  claude: [],
  zcode: ['EnterPlanMode'],
  copilot: [],
  opencode: [],
  antigravity: [],
  cursor: [],
  grok: [],
}

/** Join the text blocks of the accepted user messages into one prompt. */
function userMessageText(messages: readonly UserMessage[]): string {
  const parts: string[] = []
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'text') parts.push(block.text)
    }
  }
  return parts.join('\n\n')
}

/** How far back the transcript scan for the newest native item id looks. */
const NATIVE_ITEM_SCAN_LIMIT = 2_000
/** How far back the pre-step scan for the newest logged plan state looks. */
const PLAN_MODE_SCAN_LIMIT = 5_000
/**
 * Newest-character cap of the transcript evidence a DSH-authored summary
 * sees, so a long session cannot turn the summarize call into an unbounded
 * request.
 */
const DSH_SUMMARY_EVIDENCE_CHARS = 48_000

/**
 * Newest native item one Session already shows for a Harness. Assistant rows
 * carry the product's own item id in their replay state and tool rows carry it
 * in the call id, so a resumed thread knows where DSH stopped without a second
 * bookkeeping file that could drift from the transcript.
 * @param session - Session whose transcript is scanned.
 * @param harness - Harness whose native ids that transcript carries.
 * @returns The native item id, or undefined when the Session shows none yet.
 */
export function lastProjectedNativeItem(
  session: Agent['session'],
  harness: ExternalHarnessId,
): string | undefined {
  const events = session.snapshotEvents()
  const first = Math.max(0, events.length - NATIVE_ITEM_SCAN_LIMIT)
  for (let index = events.length - 1; index >= first; index -= 1) {
    const event = events[index]
    if (event === undefined) continue
    if (event.type === 'tool/call') {
      // The handoff summarization card is a DSH-synthesized row: it names no
      // native item, so the resume scan must not mistake it for one.
      if (event.data.name === HANDOFF_TOOL_NAME) continue
      const callId = String(event.data.callId)
      if (callId.startsWith(`${harness}:`)) return callId.slice(harness.length + 1)
      continue
    }
    if (event.type !== 'assistant/message') continue
    const source = event.data.message.source as {
      readonly replayState?: { readonly nativeMessageId?: unknown }
    } | undefined
    const native = source?.replayState?.nativeMessageId
    if (typeof native !== 'string' || native.startsWith('synthetic-')) continue
    if (native.startsWith(`${harness}:`)) continue
    return native
  }
  return undefined
}

/**
 * Read the Codex rows already stored in the Session, independent of DSH row order.
 * @param session - Session whose transcript owns the displayed rows.
 * @returns Native ids for recorded assistant messages and tool calls.
 */
export function codexProjectedItemIds(session: Agent['session']): ReadonlySet<string> {
  const projected = new Set<string>()
  const prefix = 'codex:'
  for (const event of session.snapshotEvents()) {
    if (event.type === 'assistant/message') {
      const source = event.data.message.source
      if (source?.kind !== 'model' || source.provider !== 'federated/codex') continue
      const state = source.replayState as { readonly nativeMessageId?: unknown } | undefined
      const native = state?.nativeMessageId
      if (typeof native === 'string' && !native.startsWith('synthetic-') && !native.startsWith(prefix)) {
        projected.add(native)
      }
    } else if (event.type === 'tool/call') {
      const id = String(event.data.callId)
      if (id.startsWith(prefix) && event.data.name !== HANDOFF_TOOL_NAME) projected.add(id.slice(prefix.length))
    }
  }
  return projected
}

/**
 * Recover a Session without a sidecar from its explicit Harness commands or,
 * if it has none, its most recent recorded answer.
 * @param session - Session whose log supplies the route.
 * @param providers - Registered external providers and their default models.
 * @param seedMode - Collaboration mode before the first logged choice.
 * @returns The recovered selection, or undefined for a log with no route evidence.
 */
export function inheritedHarnessSelection(
  session: Agent['session'],
  providers: ReadonlyMap<Exclude<HarnessId, 'dsh'>, HarnessProvider>,
  seedMode: HarnessMode = 'default',
): HarnessSelection | undefined {
  let selected: HarnessSelection | undefined
  let mode = seedMode
  let explicit = false
  for (const event of session.snapshotEvents()) {
    if (event.type === 'plan/mode') {
      mode = event.data.active ? 'plan' : 'default'
      if (selected !== undefined) selected = { ...selected, mode }
      continue
    }
    if (!explicit && event.type === 'assistant/message') {
      selected = observedAnswerSelection(event.data.message.source, mode) ?? selected
      continue
    }
    if (event.type !== 'command/run' || event.data.name !== 'harness') continue
    const parsed = parseArgs(event.data.args)
    if (parsed === undefined) continue
    const model = parsed.harness === 'dsh'
      ? undefined
      : parsed.resetModel
        ? undefined
        : parsed.model ?? (selected?.harness === parsed.harness
          ? selected?.model
          : defaultExternalModel(parsed.harness, providers))
    const effort = parsed.harness === 'dsh' || parsed.resetEffort
      ? undefined
      : parsed.effort ?? (selected?.harness === parsed.harness ? selected?.effort : undefined)
    // A command that named no mode keeps the mode so far, mirroring select().
    mode = parsed.mode ?? mode
    explicit = true
    selected = {
      harness: parsed.harness,
      mode,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(selected === undefined ? {} : { previousHarness: selected.harness }),
    }
  }
  return selected
}

function defaultExternalModel(
  harness: Exclude<HarnessId, 'dsh'>,
  providers: ReadonlyMap<Exclude<HarnessId, 'dsh'>, HarnessProvider>,
): string | undefined {
  const provider = providers.get(harness)
  return provider?.info.defaultModel ?? provider?.info.models?.[0]?.id
}

/**
 * Newest logged plan-mode state, or undefined when the log names none. The
 * first hit of a bounded reverse scan is the current state: plan/mode is a
 * whole-value replace whose events are rare next to turn traffic.
 */
function loggedPlanMode(session: Agent['session']): boolean | undefined {
  const events = session.snapshotEvents()
  const first = Math.max(0, events.length - PLAN_MODE_SCAN_LIMIT)
  for (let index = events.length - 1; index >= first; index -= 1) {
    const event = events[index]
    if (event === undefined || event.type !== 'plan/mode') continue
    return event.data.active
  }
  return undefined
}

function parseSelection(rawInput: string):
  | { readonly kind: 'show' }
  | {
      readonly kind: 'select'
      readonly harness: HarnessId
      readonly mode?: HarnessMode
      readonly model?: string
      readonly resetModel?: boolean
      readonly effort?: string
      readonly resetEffort?: boolean
    }
  | { readonly kind: 'error'; readonly message: string } {
  const trimmed = rawInput.trim()
  if (trimmed === '' || trimmed === 'status') return { kind: 'show' }
  const parts = trimmed.split(/\s+/u)
  if (parts.length > 4) {
    return { kind: 'error', message: `Usage: /harness [${HARNESS_IDS.join('|')}] [default|plan] [model|@native] [effort|@native]` }
  }
  const harness = parts[0]
  if (harness === undefined || !isHarness(harness)) {
    return { kind: 'error', message: `Harness must be one of: ${HARNESS_IDS.join(', ')}.` }
  }
  // The mode is a closed vocabulary, so the model may follow the harness
  // directly: a non-mode token in the mode slot shifts the rest one position.
  const rest = parts.slice(1)
  const head = rest[0]
  const rawMode: HarnessMode | undefined = head === 'default' || head === 'plan' ? head : undefined
  if (rawMode !== undefined) rest.shift()
  const rawModel = rest[0]
  const rawEffort = rest[1]
  return {
    kind: 'select',
    harness,
    ...(rawMode === undefined ? {} : { mode: rawMode }),
    ...(rawModel === '@native'
      ? { resetModel: true }
      : rawModel === undefined ? {} : { model: rawModel }),
    ...(rawEffort === '@native'
      ? { resetEffort: true }
      : rawEffort === undefined ? {} : { effort: rawEffort }),
  }
}

function bindingLine(id: ExternalHarnessId, state: FederatedSessionState): string {
  const binding = state.bindings[id]
  if (binding === undefined) return `- ${id}: no native session`
  const model = binding.model === undefined ? '' : `, model ${binding.model}`
  return `- ${id}: ${binding.nativeSessionId}${model}, cursor ${binding.cursor}`
}

/**
 * Absolute path of one workspace's project notes — the file every
 * conversation in that workspace shares, next to the per-session handoff
 * directories. The native notes tools and the control routes resolve the same
 * path, so a note written through any channel lands in the injected excerpt.
 * @param cwd - Session workspace root.
 * @param handoffRoot - Configured handoff root; the project directory sits
 * beside it, so a custom root keeps one notes location across every channel.
 * @returns `projects/<workspace>/notes.md` under the plugin's federated root.
 */
function workspaceProjectNotesFile(cwd: string, handoffRoot: string): string {
  return projectNotesFile(federatedRoot(handoffRoot), cwd)
}

/** Names admitted by the shared-tool manifest, including automatically bridged session tools. */
function sharedDisplayToolNames(
  settings: ReturnType<typeof readRemoteBridgeSettings>,
  published?: ReadonlySet<string>,
): ReadonlySet<string> {
  return new Set([
    ...Object.entries(settings.sharedTools ?? {}).filter(([, enabled]) => enabled).map(([name]) => name),
    'present', SESSION_QUERY_TOOL, ...sharedMemberTools((settings.team?.members.length ?? 0) > 0),
    ...(published ?? []),
  ])
}

/** Federated Harness controller mounted once in the DSH Host. */
interface SharedToolTurn {
  readonly lease: SharedToolLease
  readonly agent: Agent
  readonly directory: string
  readonly signal?: AbortSignal
  readonly runInDriver: ReturnType<typeof AsyncLocalStorage.snapshot>
}

/**
 * Flatten an execution failure into the text the federated MCP server relays.
 * A wrapped error names the wrapper only; its `cause` chain carries the reason
 * the tool actually failed, so every link is kept.
 * @param error - the thrown value, possibly wrapping its reason.
 * @returns one line naming each distinct message in the chain.
 */
function describeFailure(error: unknown): string {
  const seen: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    const message = current instanceof Error ? current.message : String(current)
    if (message !== '' && !seen.includes(message)) seen.push(message)
    current = current instanceof Error ? current.cause : undefined
  }
  return seen.length === 0 ? 'unknown error' : seen.join(' <- ')
}

export class FederatedHarnessRuntime extends Service {
  private readonly providers = new Map<ExternalHarnessId, HarnessProvider>()

  /**
   * @param sessionId - projected child session id.
   * @returns Whether a connected provider currently owns this child's run.
   */
  isProjectedSubagentRunning(sessionId: string): boolean {
    for (const provider of this.providers.values()) {
      if (provider.isProjectedSubagentRunning?.(sessionId) === true) return true
    }
    return false
  }
  private readonly state: FederatedStateStore
  private readonly catalog: HarnessCatalog | undefined
  private nativeCompaction: NativeHandoffCompaction | undefined
  /** Signals of admitted turn proposals that must not dispatch a native pressure summary. */
  private readonly handoffCompactionGuards = new Map<Agent['id'], AbortSignal>()
  /** Next frame revision per Agent: the stream contract counts across the lifecycle. */
  private readonly streamFrameRevisions = new WeakMap<Agent, number>()
  /** Sessions whose remembered permission preset this host lifetime already applied. */
  private readonly permissionApplied = new WeakSet<Agent['session']>()
  /**
   * Live external turns keyed by session id: the agent to execute shared-tool
   * requests against and the handoff directory carrying the request files.
   */
  private readonly turnAgents = new Map<string, SharedToolTurn>()
  private readonly memberActivities = new WeakMap<Agent, { turn: number; step: number; activity: MemberActivity }>()
  private toolRequestPoller: ReturnType<typeof setInterval> | undefined
  /** Shared-tool requests already dispatched (dedup while the poller runs). */
  private readonly inFlightToolRequests = new Set<string>()
  /**
   * Last prepared handoff per Session. A handoff whose target turn failed
   * leaves no target binding, so the retry would re-summarize on the source
   * harness; the memo reuses the envelope until the user's input, target, or
   * mode actually changes. One entry per Session keeps the map bounded.
   */
  private readonly handoffMemo = new Map<string, {
    readonly inputKey: string
    readonly envelope: HandoffEnvelope
    readonly prompt: string
  }>()

  /** @returns Display-only outgoing diagnostics for the requested Session turn. */
  instructionTraces(sessionId: string, turn: number): Promise<readonly InstructionTrace[]> {
    return readInstructionTraces(federatedRoot(this.config.handoffRoot), sessionId, turn)
  }

  /** @param agent - Official child. @param activity - Live projection owned by its adapter. */
  observeMemberActivity(agent: Agent, activity: MemberActivity): void {
    const step = agent.session.snapshotEvents().findLast(event => event.type === 'step/start')
    if (step !== undefined) this.memberActivities.set(agent, { ...step.data, activity })
  }

  /**
   * @param sessionId - Live configured child.
   * @param turn - Requested turn.
   * @param step - Requested model step.
   * @param after - Last received display revision.
   * @returns The changed live projection, or null for any other step.
   */
  memberActivity(sessionId: string, turn: number, step: number, after: number): MemberActivitySnapshot | null {
    const agent = this.ctx.agents.get(SessionId(sessionId))
    const active = agent === undefined ? undefined : this.memberActivities.get(agent)
    return active?.turn === turn && active.step === step ? active.activity.snapshot(after) : null
  }

  private outgoingTrace(agent: Agent, turn: number, harness: ExternalHarnessId, enabled?: boolean): Pick<HarnessTurnRequest, 'onInstructions' | 'onMessage'> {
    if (enabled !== true) return {}
    const record = (trace: InstructionTrace) => {
      try { recordInstructionTrace(federatedRoot(this.config.handoffRoot), String(agent.session.id), turn, trace) }
      catch (error) { this.ctx.logger.warn('federated-harness: could not save outgoing trace (%s)', (error as NodeJS.ErrnoException).code ?? 'unknown error') }
    }
    return {
      onInstructions: (channel, text) => { if (text.trim() !== '') record({ harness, channel, text }) },
      onMessage: (textBlocks, images) => record({ harness, channel: 'message', textBlocks,
        attachments: images.map(({ name, mediaType, data }) => ({ mediaType, sizeBytes: data.byteLength, ...(name === undefined ? {} : { name }) })),
      }),
    }
  }

  constructor(ctx: Context, private readonly config: FederatedHarnessRuntimeConfig) {
    super(ctx, 'federatedHarness')
    this.catalog = config.catalog
    ctx.isolate('compaction').inject(['tokenMeter'], (scope) => {
      const engine = new NativeHandoffCompaction(scope)
      this.nativeCompaction = engine
      scope.effect(() => () => {
        if (this.nativeCompaction === engine) this.nativeCompaction = undefined
      })
    })
    this.state = new FederatedStateStore(
      config.handoffRoot ?? DEFAULT_HANDOFF_ROOT,
      config.newConversationDefaults,
      undefined,
      config.seedSelection,
    )
        // Prepend makes this the outermost pre-step listener among those
    // registered at boot, but ordering is not a soundness guarantee anymore:
    // a fiber that re-inits after this plugin loaded re-registers itself in
    // FRONT (observed with time-context after a mid-leg plugin-manager
    // operation), and Cordis 4.1.0's hook registry records every hook under
    // the root context, so the old "detect outer listeners by ctx identity"
    // guard can no longer see anyone. The leg therefore ends its turn with
    // `reject`: pre-step listeners pass a reject through untouched (an empty
    // `enter` is what time-context repopulates), and the loop ends the turn
    // without opening a native step, whose numbering from 1 over the
    // projector's steps corrupted the stored log (session-bb8b8cb2,
    // 2026-11-08, repaired by renumbering).
    this.rearmPreStepListener()
    ctx.on('llm/stream', (options, next) => {
      if (options.purpose !== 'compaction' || options.sessionId === undefined
        || options.signal === undefined || this.handoffCompactionGuards.get(options.sessionId) !== options.signal) return next()
      // No per-turn policy hook exists on the official compactor. Reject this
      // auxiliary request before it reaches a provider; keep the other pre-step
      // listeners and the official compactor's transaction/error handling.
      return (async function* () {
        throw new LlmError('Together: the selected Harness owns context for this turn', 'TOGETHER_COMPACTION_SKIPPED')
      })()
    }, { global: true, prepend: true })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/end') this.handoffCompactionGuards.delete(session.id)
    })
    ctx.effect(() => () => {
      if (this.toolRequestPoller !== undefined) clearInterval(this.toolRequestPoller)
      this.toolRequestPoller = undefined
    }, 'federated-harness: shared tool request poller')
    ctx.effect(() => ctx.on('agent/created', async ({ agent, signal }) => {
      try {
        if (agent.session.header.parentSession === undefined) {
          const teamMode = readRemoteBridgeSettings(this.config.remoteSettingsPath).agentTeamMode ?? DEFAULT_AGENT_TEAM_MODE
          await syncAgentTeamMode(this.ctx as unknown as ServiceLookup, agent, teamMode)
        }
        if ((await this.state.read(agent.session)).selected.harness === 'dsh') {
          await this.initializeNativeEffort(agent, signal)
        }
      } catch (error: unknown) {
        if (!signal?.aborted) this.ctx.logger.debug('federated-harness: native reasoning initialization failed: %s', String(error))
      }
      return undefined
    }), 'federated-harness: initialize native reasoning effort')
    // 会话创建即应用记住的权限预设：选择器在首条消息之前就显示记住的值。
    // 应用要落 `permission/preset`（以及沙箱、审批两条事件），而 Session 在
    // 自己的 `session/created` 派发期间拒绝追加 —— 0.2 起的存储层用这个窗口
    // 保证「监听器抛错则整条创建回滚」。所以这里推迟一个微任务：派发同步
    // 结束、announce 置为 complete 之后才写，选择器仍然在首条消息之前更新。
    ctx.on('session/created', (session) => {
      queueMicrotask(() => { this.applyRememberedPermission(session) })
    }, { global: true })
    // 原生计划状态（/plan、计划评审退出）与 Harness 座位是同一个协作模式的
    // 两个入口：plan/mode 落日志即回写 sidecar，路由与座位都跟着走。本调用
    // 经 select() 触发的追加在此处读到相等值，天然无环。
    ctx.on('session/event', (session, event) => {
      if (event.type === 'plan/mode') {
        void this.reconcileLoggedPlanMode(session, event.data.active)
      } else if (event.type === 'sandbox/mode' || event.type === 'approval/policy') {
        void Promise.all([...this.providers.values()].map(provider => provider.closeSession?.(session.id)))
          .catch(error => this.ctx.logger.warn('federated-harness: permission-change cleanup failed: %s', String(error)))
      }
    }, { global: true })
    ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      const source = message.source
      if (agent.status !== 'idle' || source.kind !== 'federated-background' || source.continuation === undefined
        || source.harness === 'dsh') return
      const provider = this.providers.get(source.harness)
      if (!provider?.hasContinuation?.(agent.session.id, source.continuation)) return
      void provider.closeSession?.(agent.session.id)
        .catch(error => this.ctx.logger.warn('federated-harness: discarded background wake cleanup failed: %s', String(error)))
    }, { global: true })
    ctx.on('agent/disposed', async ({ agent }) => {
      await Promise.all([...this.providers.values()].map(provider => provider.closeSession?.(agent.session.id)))
        .catch(error => this.ctx.logger.warn('federated-harness: session cleanup failed: %s', String(error)))
    }, { global: true })
    ctx.inject(['commands'], (commandCtx) => {
      commandCtx.commands.register({
        name: 'harness',
        description: 'Show or select the Harness and mode',
        input: { hint: `[${HARNESS_IDS.join('|')}] [default|plan] [model|@native] [effort|@native]` },
        handler: async ({ agent, rawInput }) => {
          const parsed = parseSelection(rawInput)
          if (parsed.kind === 'error') return { kind: 'error', text: parsed.message }
          try {
            if (parsed.kind === 'show') {
              return { kind: 'success', text: this.describe(agent, await this.state.read(agent.session)) }
            }
            const mode = parsed.mode ?? (await this.state.read(agent.session)).selected.mode
            const state = await this.select(
              agent, parsed.harness, mode, parsed.model, parsed.resetModel, parsed.effort, parsed.resetEffort,
            )
            if (!isFederatedMember(agent.session)) {
              this.recordLastSelection(state.selected, parsed.mode !== undefined && parsed.mode === state.selected.mode)
            }
            return { kind: 'success', text: this.describe(agent, state) }
          } catch (error: unknown) {
            return {
              kind: 'error',
              text: error instanceof Error ? error.message : String(error),
            }
          }
        },
      })
    })
  }

  /**
   * Register one external Harness for this plugin fiber.
   * @param provider Product adapter and capability metadata.
   * @returns Effect disposer that removes this exact adapter.
   */
  register(provider: HarnessProvider): () => void {
    return this.ctx.effect(() => {
      if (this.providers.has(provider.info.id)) {
        throw new Error(`federated-harness: provider "${provider.info.id}" is already registered`)
      }
      this.providers.set(provider.info.id, provider)
      return async () => {
        if (this.providers.get(provider.info.id) === provider) {
          this.providers.delete(provider.info.id)
        }
        // Unloading a provider stops the product work it still drives: a turn
        // that outlives its Session keeps spending quota unseen.
        await Promise.resolve(provider.dispose?.()).catch((error: unknown) => {
          this.ctx.logger.warn(
            'federated-harness: %s did not stop cleanly: %s',
            provider.info.id,
            error instanceof Error ? error.message : String(error),
          )
        })
      }
    }, `federatedHarness.register(${JSON.stringify(provider.info.id)})`)
  }

  /** Return immutable provider metadata in stable Harness order. */
  list(): readonly HarnessProviderInfo[] {
    return EXTERNAL_HARNESS_IDS
      .flatMap(id => {
        const provider = this.providers.get(id as ExternalHarnessId)
        return provider === undefined ? [] : [provider.info]
      })
  }

  /** Return one registered provider so a catalog probe can reach its product interface. */
  provider(id: ExternalHarnessId): HarnessProvider | undefined {
    return this.providers.get(id)
  }

  /**
   * Select the backend used by the next turn.
   * @param agent Exact Session owner.
   * @param harness DSH or one registered external Harness.
   * @param mode Default or plan collaboration mode.
   * @param model Optional native model override.
   * @param resetModel Drop the carried model when true.
   * @param effort Optional native reasoning-effort override.
   * @param resetEffort Drop the carried effort when true.
   * @returns Persisted sidecar state after the selection.
   */
  async select(
    agent: Agent,
    harness: HarnessId,
    mode: HarnessMode,
    model?: string,
    resetModel = false,
    effort?: string,
    resetEffort = false,
  ): Promise<FederatedSessionState> {
    if (harness !== 'dsh' && !this.providers.has(harness)) {
      throw new Error(`federated-harness: ${harness} is not enabled in this profile`)
    }
    // Plan mode is an Agent-scoped service. The Host context owns this
    // router, while the selected Agent context owns the session controller.
    const planMode = agent.ctx.get('planMode')
    // A deployment without the plan-mode plugin must not brick the switch to
    // DSH: the selection lands with the default mode and the miss is named in
    // the log. The remembered-mode rule below keeps this fallback from being
    // re-recorded as a choice.
    let selectedMode = mode
    if (harness === 'dsh' && mode === 'plan' && planMode === undefined) {
      selectedMode = 'default'
      this.ctx.logger.warn(
        'federated-harness: DSH plan mode requires @deepseek-ai/dsh-plan-mode, which this deployment does not load; selecting DSH with the default mode',
      )
    }
    const current = await this.state.read(agent.session)
    const sameHarness = current.selected.harness === harness
    const detectedHarnesses = await this.config.localHarnesses?.()
    const availability = {
      ...readRemoteBridgeSettings(this.config.remoteSettingsPath),
      ...(detectedHarnesses === undefined ? {} : { detectedHarnesses }),
    }
    if (!harnessAvailable(availability, harness) && (!sameHarness || model !== undefined || resetModel)) {
      throw new Error(`federated-harness: ${harness} is disabled in Harness settings`)
    }
    const selectedModel = harness === 'dsh'
      ? undefined
      : resetModel
        ? undefined
        : model ?? (sameHarness
          ? current.selected.model
          : defaultExternalModel(harness, this.providers))
    if (selectedModel !== undefined && (!sameHarness || model !== undefined) && !modelAvailable(availability, harness, selectedModel)) {
      throw new Error(`federated-harness: ${harness} model ${selectedModel} is disabled in Harness settings`)
    }
    // Effort resolution: an explicit token wins; staying on the same harness
    // carries the session's prior effort; otherwise the per-model memory from
    // the last turn that actually ran with this model fills the gap; the
    // model's own default is the final fallback inside supportedEffort.
    const rememberedEffort = harness === 'dsh' || resetEffort || selectedModel === undefined
      ? undefined
      : readRemoteBridgeSettings(this.config.remoteSettingsPath).modelEfforts?.[`${harness}/${selectedModel}`]
    const requestedEffort = harness === 'dsh'
      ? undefined
      : resetEffort
        ? undefined
        : effort ?? (sameHarness ? current.selected.effort : undefined) ?? rememberedEffort
    const selectedEffort = this.supportedEffort(harness, selectedModel, requestedEffort)
    if (harness !== 'dsh' && selectedModel !== undefined && (!sameHarness || model !== undefined)) {
      const rows = this.catalog?.peek(harness)?.models ?? []
      const base = rows.find(row => row.id === selectedModel || row.reasoningModelAliases?.some(alias => alias.id === selectedModel))
      const level = base?.reasoningModelAliases?.find(alias => alias.effort === selectedEffort)
      if (base !== undefined && (!modelAvailable(availability, harness, base.id)
        || level !== undefined && !modelAvailable(availability, harness, level.id))) {
        throw new Error(`federated-harness: ${harness} model ${selectedModel} or its selected effort is disabled in Harness settings`)
      }
    }
    if (harness === 'dsh') await this.initializeNativeEffort(agent)
    const selected = current.selected.harness === harness
      && current.selected.mode === selectedMode
      && current.selected.model === selectedModel
      && current.selected.effort === selectedEffort
      ? current
      : await this.state.select(agent.session, harness, selectedMode, selectedModel, selectedEffort)
    if (effort !== undefined && selected.selected.harness !== 'dsh' && selected.selected.model !== undefined && selected.selected.effort !== undefined) {
      this.recordModelEffort(selected.selected)
    }
    if (agent.status === 'idle' && current.selected.harness !== 'dsh'
      && (current.selected.harness !== harness || current.selected.mode !== selectedMode
        || current.selected.model !== selectedModel || current.selected.effort !== selectedEffort)) {
      await this.providers.get(current.selected.harness)?.closeSession?.(agent.session.id)
    }
    // Every Harness mirrors its plan selection into the DSH plan service, so
    // the built-in plan UI (composer placeholder, plan chip) shows the mode
    // the next turn runs — including external Harnesses, whose own product
    // side enforces plan independently. `plan/mode` appends from this call
    // reconcile back into the sidecar through the session/event listener.
    if (planMode !== undefined) {
      planMode.set(agent, selectedMode === 'plan')
      // The official service commits a set() only at an in-turn boundary, and
      // an external leg never runs one — a remembered plan preselection then
      // sits pending forever: the log names no plan state, the composer's exit
      // toggle queues behind a boundary that never comes, and the residual
      // degrade refuses while pending. The log is the plan authority, so an
      // explicit selection commits its event right here (between turns, the
      // same place the official service itself commits).
      const logged = loggedPlanMode(agent.session)
      const target = selectedMode === 'plan'
      if ((target && logged !== true) || (!target && logged === true)) {
        agent.session.append('plan/mode', { active: target })
      }
    }
    return selected
  }

  /**
   * Persist the committed selection as the settings document's `lastSelection`,
   * so a new conversation preselects the Harness, mode, and model the user last
   * chose. Remembering is a settings toggle; a write failure must not fail the
   * selection that already landed in the Session state. The mode is remembered
   * only from selections that named it explicitly: unnamed modes belong to the Session,
   * not to the new-conversation default.
   */
  private recordLastSelection(
    selected: FederatedSessionState['selected'],
    explicitMode: boolean,
  ): void {
    const path = this.config.remoteSettingsPath
    try {
      const settings = readRemoteBridgeSettings(path)
      if (settings.rememberSelection === false) return
      writeRemoteBridgeSettings({
        dshRemoteMode: settings.dshRemoteMode,
        lastSelection: {
          harness: selected.harness,
          mode: explicitMode || settings.lastSelection === undefined
            ? selected.mode
            : settings.lastSelection.mode,
          ...(selected.model === undefined ? {} : { model: selected.model }),
          ...(selected.effort === undefined ? {} : { effort: selected.effort }),
        },
      }, path)
    } catch (error: unknown) {
      this.ctx.logger.debug(
        'federated-harness: could not record the last selection: %s',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  /**
   * Remember the effort this model last ran with, so re-selecting the model
   * without naming an effort restores it instead of the model's own default.
   * Only an explicit effort is recorded: a turn that ran on the model default
   * leaves any earlier explicit memory in place.
   * @param selected - the selection the turn is about to run with.
   */
  private recordModelEffort(selected: FederatedSessionState['selected']): void {
    if (selected.harness === 'dsh' || selected.model === undefined || selected.effort === undefined) return
    const path = this.config.remoteSettingsPath
    const key = `${selected.harness}/${selected.model}`
    try {
      const settings = readRemoteBridgeSettings(path)
      if (settings.modelEfforts?.[key] === selected.effort) return
      writeRemoteBridgeSettings({
        dshRemoteMode: settings.dshRemoteMode,
        modelEfforts: { ...settings.modelEfforts, [key]: selected.effort },
      }, path)
    } catch (error: unknown) {
      this.ctx.logger.debug(
        'federated-harness: could not record the model effort: %s',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  /**
   * Fold one logged plan-mode state into the sidecar selection: the native
   * `/plan` command and the plan review own the collaboration mode the same
   * way the Harness seat does, so whichever moved last wins and the routing
   * sidecar follows it without changing the remembered Harness and model.
   * If the sidecar write fails, the next pre-step reconciles from the log.
   */
  private async reconcileLoggedPlanMode(session: Agent['session'], active: boolean): Promise<void> {
    const mode: HarnessMode = active ? 'plan' : 'default'
    try {
      const current = await this.state.read(session)
      if (current.selected.mode === mode) return
      await this.state.select(
        session,
        current.selected.harness,
        mode,
        current.selected.model,
        current.selected.effort,
      )
    } catch (error: unknown) {
      this.ctx.logger.debug(
        'federated-harness: could not reconcile plan mode %s into the sidecar: %s',
        mode,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  /**
   * Drop an effort the selected model does not accept, falling back to that
   * model's default. Unknown catalogs keep the requested value because the
   * product interface stays authoritative for unlisted models.
   */
  private supportedEffort(
    harness: HarnessId,
    model: string | undefined,
    effort: string | undefined,
  ): string | undefined {
    if (harness === 'dsh' || effort === undefined) return undefined
    const entry = this.catalog?.peek(harness)
    const info = entry?.models.find(candidate => candidate.id === model)
    const levels = info?.reasoningEfforts
    if (levels === undefined || levels.length === 0) return effort
    return levels.some(level => level.id === effort) ? effort : info?.defaultReasoningEffort
  }

  /** Resolve the native route before the official loop snapshots its model selection. */
  private async initializeNativeEffort(agent: Agent, signal?: AbortSignal): Promise<void> {
    // The official desktop exposes Agent.model; earlier host builds and some
    // delegated agents do not, or expose only part of it.
    type Selection = Pick<LlmCallConfig, 'provider' | 'model' | 'reasoningEffort'>
    const controller = (agent as Agent & { readonly model?: {
      current?(): Selection | undefined
      select?(selection: Selection): void
    } }).model
    const llm = this.ctx.get('llm')
    if (typeof controller?.current !== 'function' || typeof controller.select !== 'function' || llm === undefined) return
    const selected = controller.current()
    if (selected === undefined) return

    let reasoning
    try {
      reasoning = (await llm.resolveModelInfo(selected.provider, selected.model, signal)).reasoning
    } catch (error: unknown) {
      if (!signal?.aborted) {
        this.ctx.logger.debug('federated-harness: cannot resolve native reasoning effort for %s/%s: %s',
          selected.provider, selected.model, String(error))
      }
      return
    }
    const effort = selected.reasoningEffort
    if (effort !== undefined && reasoning?.efforts.some(level => level.id === effort)) return
    const fallback = reasoning?.defaultEffort
    if (effort === fallback || signal?.aborted) return
    const latest = controller.current()
    if (latest?.provider !== selected.provider || latest.model !== selected.model || latest.reasoningEffort !== effort) return
    controller.select({
      provider: selected.provider,
      model: selected.model,
      ...(fallback === undefined ? {} : { reasoningEffort: fallback }),
    })
  }

  private describe(agent: Agent, state: FederatedSessionState): string {
    const available = ['dsh', ...this.list().map(provider => provider.id)]
    const lines = [
      `Current Harness: ${state.selected.harness}`,
      `Mode: ${state.selected.mode}`,
      ...(state.selected.model === undefined ? [] : [`Model: ${state.selected.model}`]),
      ...(state.selected.effort === undefined ? [] : [`Reasoning effort: ${state.selected.effort}`]),
      `Available: ${available.join(', ')}`,
      'Native sessions:',
      ...EXTERNAL_HARNESS_IDS.map(id => bindingLine(id, state)),

    ]
    const cwd = agent.session.header.cwd
    if (cwd !== undefined) {
      lines.push(`Handoff directory: ${this.state.handoffDirectoryFor(cwd, agent.session.id)}`)
    }
    for (const provider of this.list()) {
      lines.push(
        `${provider.name} capabilities: ${provider.capabilities
          .map(capability => `${capability.id}=${capability.availability}`)
          .join(', ')}`,
      )
    }
    return lines.join('\n')
  }

  /**
   * Fold the Session's permission knobs over this deployment's defaults.
   * The two knobs are log-only events owned by the sandbox-policy and approval
   * services, so a missing service simply leaves the deployment default.
   * @param session - Session the next turn belongs to.
   * @returns the snapshot every provider translates into native controls.
   */
  private permission(session: Agent['session']): HarnessPermission {
    const lookup = this.ctx as unknown as ServiceLookup
    const defaults = permissionDefaultsFrom(lookup)
    const sandbox = this.config.defaultSandbox?.()
    // The panel's sandbox default overrides the deployment service value: it is
    // the explicit per-deployment choice for external turns (read-only makes
    // every external write an approval ask), while the service value is the
    // generic fallback. A Session's own logged knob still overrides both.
    return readPermission(
      session,
      sandbox === undefined ? defaults : { ...defaults, sandbox },
      permissionPresetReaderFrom(lookup),
      this.config.autoApprovePresets,
    )
  }
  private interaction(agent: Agent, callIdFor: (nativeId: string) => ToolCallId | undefined, memberWithoutApproval = false): HarnessInteractionBridge {
    return {
      approve: async (input) => {
        if (memberWithoutApproval) return false
        // The provider already published this call from its own item stream
        // before it asked. Publishing it again here is what let one native call
        // reach the projector twice, and a replay that landed after the call
        // settled held every later fact back.
        const approval = this.ctx.get('approval')
        if (approval === undefined) return false
        const callId = callIdFor(input.nativeCallId)
        const outcome = await approval.request(productApproval({
          agent,
          toolName: input.toolName,
          ...(callId === undefined ? {} : { callId }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          signal: input.signal,
        }, { bridgeRead: input.bridgeRead, action: actionText(input.arguments, Infinity) }))
        return outcome === 'allowed-once'
      },
      ask: async (input) => {
        const userQuestions = this.ctx.get('userQuestions')
        if (userQuestions === undefined) {
          throw new Error('federated-harness: no user-questions provider is available')
        }
        const askedAt = Date.now()
        this.ctx.logger.info(
          'federated-harness: ask %s opened for session %s: %s',
          input.id,
          String(agent.session.id),
          input.question.slice(0, 80),
        )
        const answer = await userQuestions.ask({
          questions: [{
            id: input.id,
            question: input.question,
            ...(input.header === undefined ? {} : { header: input.header }),
            ...(input.detail === undefined ? {} : { detail: input.detail }),
            ...(input.options === undefined ? {} : {
              options: input.options.map(option => typeof option === 'string'
                ? { label: option }
                : {
                    label: option.label,
                    ...(option.description === undefined || option.description.trim() === ''
                      ? {}
                      : { description: option.description }),
                  }),
            }),
            ...(input.multiSelect === undefined ? {} : { multiSelect: input.multiSelect }),
          }],
          agent,
          signal: input.signal,
        })
        const item = answer.answers.find(candidate => candidate.id === input.id)
        this.ctx.logger.info(
          'federated-harness: ask %s answered in %sms: selected=%s custom=%s',
          input.id,
          String(Date.now() - askedAt),
          JSON.stringify(item?.selected ?? []),
          JSON.stringify(item?.custom ?? ''),
        )
        return item === undefined
          ? { selected: [] }
          : {
              selected: [...item.selected],
              ...(item.custom === undefined ? {} : { custom: item.custom }),
            }
      },
    }
  }

  /** Decode every image attached to this turn through the attachment service. */
  private async collectImages(
    messages: readonly UserMessage[],
    signal: AbortSignal,
  ): Promise<readonly HarnessTurnImage[]> {
    const store = this.ctx.get('attachments')
    const images: HarnessTurnImage[] = []
    for (const message of messages) {
      for (const block of message.content) {
        if (block.type !== 'image') continue
        if (store === undefined) {
          throw new Error('federated-harness: this Session received an image but no attachment service is mounted')
        }
        const stored = await store.readImage(block.attachment, signal)
        images.push({
          mediaType: stored.ref.mediaType,
          data: stored.data,
          ...(stored.ref.name === undefined ? {} : { name: stored.ref.name }),
        })
      }
    }
    return images
  }

  private preStepDisposer: (() => void) | undefined

  /**
   * Register the pre-step listener at the head of the chain. Prepend order is
   * registration order, so base fibers that boot after this plugin compose
   * inside `next()`; their appends ride the leg prompt and its logged rows.
   * The leg's ending no longer depends on this position: a settled leg ends
   * its turn with `reject`, which every pre-step listener passes through
   * unchanged.
   */
  private rearmPreStepListener(): void {
    this.preStepDisposer?.()
    const listener = (payload: PreStepPayload, next: () => Promise<PreStepDecision>) =>
      this.preStep(payload, next)
    this.preStepDisposer = this.ctx.on('agent/pre-step', listener, { prepend: true })
  }

  private async preStep(
    payload: PreStepPayload,
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> {
    if (isFederatedMember(payload.agent.session)) return next()
    let state = await this.state.read(payload.agent.session)
    if (this.state.isUnpersisted(payload.agent.session)) {
      const recovered = inheritedHarnessSelection(payload.agent.session, this.providers, state.selected.mode)
      if (recovered !== undefined) {
        state = await this.state.adoptInheritedSelection(payload.agent.session, recovered)
      }
    }
    // A plan state logged outside this plugin while the sidecar lagged — a
    // session last run by an older host, or an append no live listener
    // observed — reconciles here, before the turn routes on a stale mode.
    const planActive = loggedPlanMode(payload.agent.session)
    if (planActive !== undefined && planActive !== (state.selected.mode === 'plan')) {
      await this.reconcileLoggedPlanMode(payload.agent.session, planActive)
      state = await this.state.read(payload.agent.session)
    }
    // A sidecar plan with no logged plan state behind it is a leftover from
    // the retired selector switch (its plan wrote the sidecar while the
    // official plan service never committed the event): the log is the plan
    // authority, so the seat follows it back to the default mode instead of
    // running plan turns no shipped UI can leave. A plan the service still
    // holds as pending (an explicit `/harness … plan` queued behind an open
    // turn) is a live choice and stays — and a deployment without the
    // plan-mode service keeps the command's plan as its only mechanism.
    if (planActive === undefined && state.selected.mode === 'plan') {
      const planMode = payload.agent.ctx.get('planMode') as
        | { get(agent: Agent): { active: boolean; pending?: boolean } }
        | undefined
      const planState = planMode?.get(payload.agent)
      if (planMode !== undefined && planState?.pending !== true) {
        await this.state.select(
          payload.agent.session,
          state.selected.harness,
          'default',
          state.selected.model,
          state.selected.effort,
        )
        state = await this.state.read(payload.agent.session)
        this.ctx.logger.info(
          'federated-harness: session %s carried a sidecar plan with no logged plan state; routing the default mode',
          String(payload.agent.session.id),
        )
      }
    }
    this.syncRememberedPermission(payload.agent.session)
    if (payload.agent.session.header.parentSession === undefined) {
      const teamMode = readRemoteBridgeSettings(this.config.remoteSettingsPath).agentTeamMode ?? DEFAULT_AGENT_TEAM_MODE
      await syncAgentTeamMode(this.ctx as unknown as ServiceLookup, payload.agent, teamMode)
    }
    const harness = state.selected.harness
    const permission = this.permission(payload.agent.session)
    // Older versions dropped lastRunHarness before the first native request,
    // even when that request overflowed. Only visible assistant output can
    // establish that a native turn has actually superseded the external leg.
    if (harness === 'dsh' && state.lastRunHarness === undefined) {
      const lastAssistant = payload.agent.session.deriveMessages().findLast(message => message.role === 'assistant')
      if (lastAssistant?.role === 'assistant') {
        const source = lastAssistant.source.provider
        const previous = EXTERNAL_HARNESS_IDS.find(id => source === `federated/${id}`)
        if (previous !== undefined) state = { ...state, lastRunHarness: previous }
      }
    }
    // A previous native header can make downstream pressure listeners try a
    // full-prefix summary. Bound the external history before delegating.
    const returningNative = harness === 'dsh' && state.lastRunHarness !== undefined
    const prepareNative = returningNative && payload.messages.length > 0 && !payload.signal.aborted
      && !payload.messages.some(message => message.source.kind === 'federated-background')
    // External turns still run DSH's pre-step policies. An incoming native
    // handoff owns the first request's historical context instead of charging
    // a second model for the same transition.
    const guard = harness !== 'dsh' || returningNative
    if (guard) this.handoffCompactionGuards.set(payload.agent.session.id, payload.signal)
    else this.handoffCompactionGuards.delete(payload.agent.session.id)
    let decision: PreStepDecision | undefined
    try {
      if (prepareNative) await this.prepareNativeHandoff(payload, state, payload.messages)
      decision = await next()
    } finally {
      // External turns never enter the native request loop.
      if (harness !== 'dsh' || decision?.kind !== 'enter' || payload.signal.aborted) {
        this.handoffCompactionGuards.delete(payload.agent.session.id)
      }
    }
    this.ctx.logger.info(
      'federated-harness: pre-step session %s turn %s step %s: downstream decision kind=%s messages=%s',
      String(payload.agent.session.id), String(payload.turn), String(payload.step),
      decision.kind, String(decision.kind === 'enter' ? decision.messages.length : 'n/a'),
    )
    if (decision.kind === 'reject' || payload.signal.aborted || decision.messages.length === 0) return decision
    const backgroundSource = decision.messages.find(message =>
      message.source.kind === 'federated-background' && message.source.continuation !== undefined)?.source
    const continuation = backgroundSource?.kind === 'federated-background' ? backgroundSource.continuation : undefined
    if (continuation !== undefined && (harness === 'dsh' || backgroundSource?.kind !== 'federated-background'
      || backgroundSource.harness !== harness
      || !this.providers.get(harness)?.hasContinuation?.(payload.agent.session.id, continuation))) {
      return { kind: 'reject' }
    }
    if (payload.step === 1) this.recordModelEffort(state.selected)
    // The native loop owns its steps and admitted input. An external leg's
    // oversized surface is replaced before returning, without synthetic steps.
    if (harness === 'dsh') {
      if (state.lastRunHarness !== undefined) {
        if (!prepareNative) await this.prepareNativeHandoff(payload, state, decision.messages)
        payload.signal.throwIfAborted()
        await this.state.dropLastRun(payload.agent.session)
      } else {
        for (const other of this.providers.values()) await other.closeSession?.(payload.agent.session.id)
      }
      return decision
    }
    for (const [id, other] of this.providers) {
      if (id !== harness) await other.closeSession?.(payload.agent.session.id)
    }
    const loggedMessages = decision.messages.map(originalReferenceMessage)
    const modelMessages = decision.messages.map(message => this.modelInput(message))
    const provider = this.providers.get(harness)
    if (provider === undefined) {
      throw new Error(`federated-harness: selected Harness "${harness}" is not enabled`)
    }
    const cwd = payload.agent.session.header.cwd
    if (cwd === undefined) {
      throw new Error('federated-harness: external Harness turns require a Session workspace')
    }
    // A seeded fork inherits its parent's transcript but no sidecar, so it has
    // no native binding of its own. When the fork point is that parent's last
    // projected native item, the fork simply continues the same native thread
    // and the empty binding must not be read as "the product never saw this
    // conversation" — otherwise continuing a Claude Code conversation inside
    // Claude Code would build a handoff and start a second native session.
    if (state.bindings[harness] === undefined && payload.agent.session.header.isSeeded) {
      const nativeItem = lastProjectedNativeItem(payload.agent.session, harness)
      const inherited = nativeItem === undefined
        ? undefined
        : await this.state.inheritedBinding(payload.agent.session, harness, nativeItem)
      if (inherited !== undefined) {
        state = await this.state.adoptInheritedBinding(payload.agent.session, harness, inherited)
        this.ctx.logger.info(
          'federated-harness: fork session %s continues native session %s from its parent',
          String(payload.agent.session.id), inherited.nativeSessionId,
        )
      }
    }
    // A restore or rewind feature can move the DSH log back past the turns a
    // native thread produced. Reusing that binding would continue a
    // conversation this Session can no longer show, so drop it and hand off.
    let binding = state.bindings[harness]
    if (binding?.projectedEvents !== undefined && Number(payload.agent.session.seq) < binding.projectedEvents) {
      this.ctx.logger.warn(
        "federated-harness: %s binding rewound with the log (%s < %s events); starting a fresh %s session",
        harness, String(payload.agent.session.seq), String(binding.projectedEvents), harness,
      )
      state = await this.state.dropBinding(payload.agent.session, harness)
      binding = undefined
    }
    const projectedItems = binding !== undefined && harness === 'codex'
      ? codexProjectedItemIds(payload.agent.session) : undefined
    // Native identity of the turn a DSH-owned edit rewrites, when the product
    // has an edit service that queued one: the plugin reads it off the binding
    // the rewritten turn left behind, and the product drops that turn before
    // the next request.
    const coreEdit = this.ctx.get('messageEdit')?.pending(payload.agent.session) !== undefined
    const rewrite = coreEdit ? binding : undefined
    // A continue-in-place turn forwards the user's own message. A handoff is
    // needed when the route changed or the product has never seen this
    // conversation — except on an empty Session, where there is nothing to
    // hand over and the first turn is a plain message. The current input is
    // not on the surface yet; the projector appends it below.
    const priorHistory = binding === undefined
      ? payload.agent.session.deriveMessages().length
      : 0
    const freshOnEmptySession = binding === undefined && priorHistory === 0
    const needsHandoff = !freshOnEmptySession
      && (state.handoffRequired === true || binding === undefined)
    const handoffDirectory = this.state.handoffDirectoryFor(cwd, payload.agent.session.id)
    const images = await this.collectImages(decision.messages, payload.signal)
    // Vision alone cannot place an image in a document: the bytes also land as
    // files beside the handoff state, and the prompt names the paths so the
    // harness can copy them into its work. Same content maps to one file, so
    // re-sends overwrite instead of piling up.
    const imageNote = attachmentPathNote(
      await saveTurnImages(images, handoffDirectory).catch((error: unknown) => {
        this.ctx.logger.warn(
          'federated-harness: could not save the turn images as files: %s',
          error instanceof Error ? error.message : String(error),
        )
        return []
      }),
    )
    // Live frames ride the agent's scoped dispatcher: the stream event is
    // scope-routed, and a plain ctx.emit never reaches the session controller's
    // listeners (the carrier would be missing entirely). Frame revisions count
    // across the whole Agent lifecycle — the client's follow validates strict
    // continuity, so a per-turn restart would break the stream every turn.
    let frameRevision = this.streamFrameRevisions.get(payload.agent) ?? 0
    const agentDispatch = agentEvents(this.ctx, payload.agent)
    const emitFrame = (frame: AssistantStreamFrame): void => {
      agentDispatch.emit('agent/assistant-stream', { frame })
    }
    const nextRevision = (): number => ++frameRevision
    const limits = this.resolveHandoffLimits()
    const requestedMode = this.resolveHandoffMode()
    // Shared instructions precede this Harness's addition; native instructions
    // remain owned by its provider. DSH uses the registered prompt section.
    const turnSettings = readRemoteBridgeSettings(this.config.remoteSettingsPath)
    const presentation: unknown = this.ctx.get('genuiAnswerPresentation' as never)
    const selectedDshSections = this.config.collectDshSections === undefined
      ? []
      : await this.config.collectDshSections(payload.agent, turnSettings.dshPromptSections, harness)
    const configuredPrompt = systemPromptFor(turnSettings, harness, { dshSections: selectedDshSections })
    const guidance = presentation !== null && typeof presentation === 'object' && 'guidance' in presentation
      && typeof presentation.guidance === 'string' ? presentation.guidance : undefined
    const customSystemPrompt = [configuredPrompt, guidance && !configuredPrompt?.includes(guidance.trim()) ? guidance : undefined]
      .filter(Boolean).join('\n\n') || undefined
    // The federated MCP server (context read, notes, shared DSH tools) and the
    // unified rules ride every external turn of a carrying mode, not only
    // handoffs: the notes stay fresh exactly because the tools are present
    // while one harness keeps serving the conversation.
    const webOrigin = this.webOrigin()
    const toolTurn = await this.prepareSharedToolTurn(payload.agent, handoffDirectory, payload.signal,
      payload.modelSelection, state.selected.mode === 'plan' ? { harness } : undefined)
    return await runAdmittedTurn<SharedToolTurn, PreStepDecision>(toolTurn, async () => {
    this.materializeDshSkills(payload.agent, payload.signal)
    // 活跃会话记录：静态配置的 MCP 服务器按此文件动态解析当前会话目录。
    const sessionsRoot = dirname(handoffDirectory)
    void mkdir(sessionsRoot, { recursive: true, mode: 0o700 })
      .then(() => writeFile(join(sessionsRoot, 'active-session.json'),
        `${JSON.stringify({ sessionId: String(payload.agent.session.id), handoffDir: handoffDirectory, ...(cwd === undefined ? {} : { cwd }) }, null, 2)}\n`, 'utf8'))
      .catch((error: unknown) => {
        this.ctx.logger.warn('federated-harness: could not write the active-session record: %s',
          error instanceof Error ? error.message : String(error))
      })
    this.startToolRequestPoller()
    const federatedTools = this.federatedToolIds()
    const federatedMcp = federatedMcpLaunch({
      handoffDirectory,
      sessionId: String(payload.agent.session.id),
      tools: federatedTools,
      ...(webOrigin === undefined ? {} : { httpOrigin: webOrigin }),
      electron: process.versions.electron !== undefined,
      // The workspace root lets the MCP server resolve project-scope notes.
      ...(cwd === undefined ? {} : { cwd }),
    })
    this.ctx.logger.warn(
      'federated-harness: %s turn — shared MCP tools injected: %s',
      harness,
      federatedMcp === undefined ? '(none)' : federatedTools.join(', '),
    )
    // 交接规则只在真正交接的回合出现；续接回合只带笔记机制指引——
    // 模型可以主动维护共享笔记，但不会把普通回合当成交接任务。
    const unifiedPrompt = needsHandoff ? unifiedHandoffPrompt(true) : notesMechanismPrompt()
    // Preparing a handoff may run a summarization turn on the source harness
    // first; it consumes steps of this same DSH turn, so it runs before the
    // target's own projector exists and reports the step offset.
    // A handoff turn logs the user's rows before any handoff activity so the
    // transcript reads in the order the user experienced it: message, then
    // the summarization card, then the target's answer.
    let preLoggedSteps = 0
    if (needsHandoff) {
      const rowsProjector = new DshTurnProjector(
        payload.agent.session,
        payload.turn,
        payload.step,
        harness,
        state.selected.model ?? `${harness}:native`,
        { emitFrame, nextRevision },
      )
      rowsProjector.logUserRows(loggedMessages)
      preLoggedSteps = 1
    }
    let handoff: { readonly envelope: HandoffEnvelope; readonly prompt: string; readonly steps: number } | undefined
    if (needsHandoff) {
      handoff = await this.prepareHandoff({
        agent: payload.agent,
        turn: payload.turn,
        firstStep: payload.step + preLoggedSteps,
        parentSignal: payload.signal,
        state,
        target: harness,
        currentMessages: modelMessages,
        limits,
        requestedMode,
        directory: handoffDirectory,
        // The workspace root keys the project notes every conversation in it
        // shares; the handoff injects a bounded excerpt of them.
        workspaceCwd: cwd,
        emitFrame,
        nextRevision,
        contextTool: federatedMcp?.tools.includes(CONTEXT_TOOL) === true,
      })
      // The delivery card shows the user exactly what the target harness is
      // about to receive — the full handoff prompt, strategy, and carrier
      // facts — as one closed tool card before the target's first answer.
      const deliverProjector = new DshTurnProjector(
        payload.agent.session,
        payload.turn,
        payload.step + preLoggedSteps + handoff.steps,
        harness,
        state.selected.model ?? `${harness}:native`,
        { emitFrame, nextRevision, toolOnlyFinish: true },
      )
      logHandoffDeliverCard(deliverProjector, {
        phase: 'deliver',
        from: handoff.envelope.route.from,
        to: harness,
        strategy: handoff.envelope.handoff.mode,
        prompt: handoff.prompt,
        briefChars: handoff.envelope.brief?.length ?? 0,
        transcriptBytes: handoff.envelope.transcript.bytes,
        directory: handoffDirectory,
      })
      handoff = { ...handoff, steps: handoff.steps + 1 }
    }
    // Codex replays its rollout at turn end. Claude's retained SDK connection
    // owns its projection because background agents can outlive this turn.
    const codexSessionsRoot = this.config.codexSessionsRoot?.()
    const sidechainSink = harness === 'claude' ? undefined : new ExternalSubagentProjector(this.ctx, payload.agent, {
      harness,
      ...(codexSessionsRoot === undefined ? {} : { codexSessionsRoot }),
      sharedReceipts: new SharedToolReceipts(handoffDirectory, String(payload.agent.session.id), payload.turn),
      sharedToolNames: sharedDisplayToolNames(turnSettings),
    })
    const sessionKey = String(payload.agent.session.id)
    let nativeTaskSource = binding?.nativeSessionId
    const sharedEvents = new SharedToolEventMapper(harness,
      sharedDisplayToolNames(turnSettings),
      new SharedToolReceipts(handoffDirectory, sessionKey, payload.turn), sessionKey)
    const projector = new DshTurnProjector(
      payload.agent.session,
      payload.turn,
      payload.step + preLoggedSteps + (handoff?.steps ?? 0),
      harness,
      // A product message that names no model — a synthetic notice, say — still
      // records the model the turn was asked for, so the reply keeps its own
      // brand rather than falling back to the Harness.
      state.selected.model ?? `${harness}:native`,
      {
        ...(state.selected.effort === undefined ? {} : { effort: state.selected.effort }),
        emitFrame,
        nextRevision,
        nativeTasks: new PersistedNativeTasks(handoffDirectory, harness, () => nativeTaskSource,
          error => this.ctx.logger.warn('federated-harness: native task state unavailable: %s', String(error))),
        ...(sidechainSink === undefined ? {} : { sidechain: sidechainSink }),
        toolOnlyFinish: continuation !== undefined,
        // The client classifies a mid-turn `user/message` as steering only when
        // the durable log claims it for the running turn — an inbox splice
        // without the `canceled` outcome. Log that claim here, at the live
        // pending index, immediately before the projector writes the row.
        claimSteer: (message) => {
          const index = payload.agent.inbox.nextStep.findIndex(pending => pending.id === message.id)
          if (index < 0) return
          payload.agent.session.append('agent/inbox/spliced', {
            target: 'next-step',
            start: index,
            removedCount: 1,
            inserted: [],
          })
        },
      },
    )
    // Held facts must surface even when the product goes quiet behind one
    // unanswered call — a suspended ask is exactly that silence, and without
    // the timer the whole turn stays invisible until the settle replays it.
    projector.startStallTimer()
    // A message the user sends while this turn runs arrives as next-step
    // inbox input. A product that accepts steering takes it inside the same
    // turn: the message stays pending until the projector lands its row, where
    // the claim splice above removes it from the inbox and classifies the row
    // as steering. A product that refuses it stays queued and the next step
    // runs it as its own turn.
    let steer: HarnessSteerSink | undefined
    const pendingSteers = new Set<Promise<void>>()
    // One plan-exit log per turn: the native exit call may replay through both
    // the live stream and a timeline catch-up, and one inactive append moves
    // every seat. Started call names back the completion's id-only shape.
    let planExitLogged = false
    // The enter twin of that flag, set when the product's own enter tool put
    // it into plan mode mid-turn.
    let planEnterLogged = false
    const startedToolNames = new Map<string, string>()
    const forwardSteer = (sink: HarnessSteerSink): void => { steer = sink }
    const watchSteer = this.ctx.on('agent/inbox/inserted', (event) => {
      if (event.agent !== payload.agent) return
      const sink = steer
      if (sink === undefined) return
      const message = event.message
      if (!payload.agent.inbox.nextStep.some(pending => pending.id === message.id)) return
      const forwarding = (async () => {
        try {
          const images = await this.collectImages([message], payload.signal)
          const steerNote = attachmentPathNote(
            await saveTurnImages(images, handoffDirectory).catch((error: unknown) => {
              this.ctx.logger.warn(
                'federated-harness: could not save the steering image as a file: %s',
                error instanceof Error ? error.message : String(error),
              )
              return []
            }),
          )
          await sink({ text: userMessageText([this.modelInput(message)]) + steerNote, images })
          projector.steer(message)
        } catch (error: unknown) {
          // A refused or already finished native turn must not swallow input:
          // the message was never taken out of the inbox, so it stays queued
          // and runs as its own turn.
          this.ctx.logger.warn(
            'federated-harness: %s did not accept mid-turn input: %s',
            harness,
            error instanceof Error ? error.message : String(error),
          )
        }
      })()
      pendingSteers.add(forwarding)
      void forwarding.finally(() => pendingSteers.delete(forwarding))
    })
    try {
      projector.begin(
        needsHandoff ? [] : loggedMessages,
        `This Session was started under the federated ${provider.info.name} Harness.`,
      )
      if (federatedMcp?.tools.includes(CONTEXT_TOOL) === true) {
        await writeTranscriptExport(
          join(handoffDirectory, CONTEXT_TRANSCRIPT_FILE),
          payload.agent.session,
          limits.transcriptTailKiB,
        )
      }
      // A Codex plan turn has no native plan-exit the runtime could observe,
      // so its model submits the plan through DSH's own review tool instead.
      const planExitNote = sharedPlanExitNote(state.selected.mode, harness, toolTurn.lease)
      const handoffInstructions = handoff === undefined ? ''
        : handoffV2ContextPrompt(handoffDirectory, handoff.envelope, federatedMcp?.tools.includes(CONTEXT_TOOL) === true)
      const turnInstructions = imageNote + planExitNote
      const prompt = (handoff?.prompt ?? userMessageText(modelMessages)) + turnInstructions
      // Only the instruction portions of the payload belong in diagnostics.
      const promptInstructions = [handoffInstructions, turnInstructions].filter(Boolean)
      const importHistory = harness === 'zcode' && binding === undefined && handoff !== undefined
        ? {
          title: `DSH handoff to ZCode (${handoff.envelope.handoff.mode})`,
          messages: [{
            role: 'user' as const,
            content: [
              handoff.envelope.brief === undefined
                ? 'No handoff brief was carried: page the shared transcript with the dsh_context_read tool before acting.'
                : 'Handoff brief from the previous assistant:',
              handoff.envelope.brief ?? '',
            ].join('\n'),
          }],
        }
        : undefined
      const result = await provider.runTurn({
        agent: payload.agent,
        ...this.outgoingTrace(payload.agent, payload.turn, harness, turnSettings.debugOutgoingInstructions),
        ...(promptInstructions.length === 0 ? {} : { promptInstructions }),
        dshSessionId: payload.agent.session.id,
        ...(continuation === undefined ? {} : { continuation }),
        cwd,
        mode: state.selected.mode,
        permission,
        ...(customSystemPrompt === undefined ? {} : { customSystemPrompt }),
        ...(federatedMcp === undefined ? {} : { federatedMcp }),
        sharedToolsSignature: [...toolTurn.lease.publishedTools].sort().join(','),
        ...(importHistory === undefined ? {} : { importHistory }),
        ...(unifiedPrompt === undefined ? {} : { unifiedPrompt }),
        ...(state.selected.model === undefined ? {} : { model: state.selected.model }),
        ...(state.selected.effort === undefined ? {} : { effort: state.selected.effort }),
        ...(rewrite?.turnId === undefined ? {} : { replacesTurnId: rewrite.turnId }),
        ...(rewrite?.promptUuid === undefined ? {} : { replacesPromptUuid: rewrite.promptUuid }),
        ...(rewrite?.rewindToUuid === undefined ? {} : { rewindToUuid: rewrite.rewindToUuid }),
        prompt,
        images,
        currentMessages: modelMessages,
        ...(handoff === undefined ? {} : { handoffPath: join(handoffDirectory, ENVELOPE_FILE), structuredHandoff: {
          context: handoffInstructions + turnInstructions,
          userText: userMessageText(modelMessages),
          recordAttempt: nativeSessionId => beginHandoffDelivery({
            directory: handoffDirectory, harness, turn: payload.turn, sequence: Number(payload.agent.session.header.isSeeded ? payload.agent.session.inheritedEventCount : 0),
            nativeSessionId, transcriptDigest: handoff.envelope.transcript.sha256,
          }),
        } }),
        ...(binding === undefined ? {} : { binding }),
        // The binding lands the moment the product owns its native session, so
        // a turn that fails afterwards still leaves the resume handle behind
        // and the next message continues the same thread instead of handing
        // off to a fresh one. The settled turn re-commits the full binding.
        persistBinding: async early => {
          nativeTaskSource = early.nativeSessionId
          await this.state.bindAllocated(payload.agent.session, harness, early, handoff !== undefined)
        },
        onPromptAccepted: async accepted => {
          nativeTaskSource = accepted.nativeSessionId
          await this.state.bind(payload.agent.session, harness, {
            ...accepted,
            projectedEvents: Number(payload.agent.session.seq),
          })
        },
        onBinding: early => {
          nativeTaskSource = early.nativeSessionId
          void this.state.bind(payload.agent.session, harness, early).catch((error: unknown) => {
            this.ctx.logger.warn(
              'federated-harness: could not persist the early %s binding: %s',
              harness,
              error instanceof Error ? error.message : String(error),
            )
          })
        },
        ...(projectedItems === undefined ? {} : { codexProjectedItemIds: projectedItems }),
        signal: payload.signal,
        interaction: this.interaction(payload.agent, id => projector.callIdFor(id)),
        sharedToolResults: {
          receipts: new SharedToolReceipts(handoffDirectory, sessionKey,
            () => payload.agent.session.snapshotEvents().findLast(event => event.type === 'turn/start')?.data.turn ?? 0),
          names: sharedDisplayToolNames(turnSettings, toolTurn.lease.publishedTools),
        },
        emit: event => {
          // A successful native plan-exit call is the product's own way out of
          // plan mode: log the official inactive event once, and the existing
          // plan/mode listener reconciles every seat — the composer UI and the
          // next turn's mode — without teaching the model any DSH-side tool.
          // Completion carries only the call id, so the wrapper remembers each
          // started call's name and decides on the settled result.
          if (event.type === 'tool-started') {
            startedToolNames.set(event.id, event.name)
            // The mirror case: the product's own enter call plans while the
            // DSH seat still holds default mode. The logged active event moves
            // every seat, and the flag keeps the exit branch below armed even
            // though `state` here is the pre-turn snapshot.
            if (!planExitLogged && !planEnterLogged
              && PLAN_ENTER_TOOLS[harness].includes(event.name)) {
              planEnterLogged = true
              try {
                payload.agent.session.append('plan/mode', { active: true })
                this.ctx.logger.info(
                  'federated-harness: %s entered plan mode through its native %s; the seat follows',
                  harness,
                  event.name,
                )
              } catch (error: unknown) {
                this.ctx.logger.warn(
                  'federated-harness: could not log the native plan enter: %s',
                  error instanceof Error ? error.message : String(error),
                )
              }
            }
          }
          if (event.type === 'tool-completed' && !event.isError
            && (state.selected.mode === 'plan' || planEnterLogged) && !planExitLogged) {
            const exitTool = startedToolNames.get(event.id) ?? ''
            if (PLAN_EXIT_TOOLS[harness].includes(exitTool)) {
              planExitLogged = true
              startedToolNames.clear()
              try {
                payload.agent.session.append('plan/mode', { active: false })
                this.ctx.logger.info(
                  'federated-harness: %s exited plan mode through its native %s; the seat follows',
                  harness,
                  exitTool,
                )
              } catch (error: unknown) {
                this.ctx.logger.warn(
                  'federated-harness: could not log the native plan exit: %s',
                  error instanceof Error ? error.message : String(error),
                )
              }
            }
          }
          for (const projected of sharedEvents.accept(event)) projector.accept(projected)
        },
        steering: forwardSteer,
      })
      steer = undefined
      await Promise.all(pendingSteers)
      payload.signal.throwIfAborted()
      if (result.status === 'interrupted') {
        throw new LlmError(`federated-harness: ${provider.info.name} interrupted the turn`, 'FEDERATED_HARNESS_INTERRUPTED')
      }
      projector.finish()
      // The log position is what a later rewind is measured against: a log
      // that sits below it no longer holds the turns this thread produced.
      await this.state.bind(payload.agent.session, harness, {
        ...result.binding,
        projectedEvents: Number(payload.agent.session.seq),
      })
      payload.signal.throwIfAborted()
      if (presentation !== null && typeof presentation === 'object' && 'completed' in presentation
        && typeof presentation.completed === 'function') {
        await presentation.completed(payload.agent.session, payload.turn, payload.signal)
        payload.signal.throwIfAborted()
      }
      // The loop treats a zero-message pre-step result as "turn complete" and
      // returns without the queue-continuation check (the step-0 early return
      // in agent.ts, still present in rc.2) — the external leg runs inside
      // this pre-step, so queued messages would never auto-send after it.
      // Once this driver winds down, re-enqueue the next queued message as a
      // fresh followup: the wake opens the next turn, which routes back here.
      if (payload.agent.inbox.nextTurn.length > 0 && !payload.signal.aborted) {
        const agent = payload.agent
        void (async () => {
          try {
            await agent.whenIdle()
            const next = agent.inbox.nextTurn[0]
            if (next === undefined) return
            agent.inbox.remove(next.id)
            agent.followup(next)
          } catch (error: unknown) {
            this.ctx.logger.warn(
              'federated-harness: queued-message wake failed: %s',
              error instanceof Error ? error.message : String(error),
            )
          }
        })()
      }
      this.ctx.logger.info(
        'federated-harness: external leg finished for session %s turn %s; ending the turn as rejected',
        String(payload.agent.session.id), String(payload.turn),
      )
      // End with `reject` unconditionally: the empty `enter` this returned
      // before is repopulated by any pre-step listener that re-registered in
      // front (time-context after a mid-leg plugin reload), and the loop then
      // opens a native step numbered from 1 over the projector's steps,
      // corrupting the stored turn. A reject passes every pre-step listener
      // through unchanged whatever the ordering, and the loop ends the turn
      // the same way it ends the empty-enter one — no native model step, the
      // queue-continuation wake above still carries queued messages.
      return { kind: 'reject' }
    } catch (error: unknown) {
      steer = undefined
      await Promise.all(pendingSteers)
      let failure = payload.signal.aborted ? error : federatedError(error)
      try {
        await provider.closeSession?.(payload.agent.session.id)
      } catch (cleanupError: unknown) {
        failure = payload.signal.aborted ? error : federatedError(new AggregateError([failure, cleanupError], 'federated-harness: turn and connection cleanup failed'))
      }
      try {
        projector.fail(failure)
      } catch (projectionError: unknown) {
        throw payload.signal.aborted ? failure : federatedError(new AggregateError(
          [failure, projectionError],
          'federated-harness: external turn and projection cleanup both failed',
        ))
      }
      // Accepted steering is projected during failure cleanup as well. Its
      // event position must prevent a later fork from resuming past its cut.
      try {
        await this.state.update(payload.agent.session, current => {
          const failedBinding = current.bindings[harness]
          if (failedBinding === undefined) return current
          return {
            ...current,
            bindings: { ...current.bindings, [harness]: { ...failedBinding, projectedEvents: Number(payload.agent.session.seq) } },
          }
        })
      } catch (stateError: unknown) {
        if (!payload.signal.aborted) failure = federatedError(new AggregateError(
          [failure, stateError], 'federated-harness: turn and binding persistence failed',
        ))
      }
      throw failure
    } finally {
      // The next turn continues this Agent's frame-revision sequence.
      this.streamFrameRevisions.set(payload.agent, frameRevision)
      watchSteer()
      // Close out subagent children the turn leaves unsettled (abort, failure).
      sidechainSink?.dispose()
    }
    }, turn => this.closeSharedToolTurn(turn))
  }

  /** Deployment handoff mode folded with the settings document's override. */
  private resolveHandoffMode(): HandoffMode {
    const stored = readRemoteBridgeSettings(this.config.remoteSettingsPath).handoff?.mode
    return stored ?? this.config.handoffMode ?? 'auto'
  }

  /** Deployment handoff limits tightened by the settings document. */
  private resolveHandoffLimits(): HandoffLimits {
    const deployment = this.config.handoffLimits ?? DEFAULT_HANDOFF_LIMITS
    const stored = readRemoteBridgeSettings(this.config.remoteSettingsPath).handoff
    return {
      summaryBudgetTokens: Math.min(
        stored?.summaryBudgetTokens ?? deployment.summaryBudgetTokens,
        deployment.summaryBudgetTokens,
      ),
      summaryTurnTimeoutMs: Math.min(
        stored?.summaryTurnTimeoutMs ?? deployment.summaryTurnTimeoutMs,
        deployment.summaryTurnTimeoutMs,
      ),
      notesFreshnessMs: stored?.notesFreshnessMs ?? deployment.notesFreshnessMs,
      transcriptTailKiB: Math.min(
        stored?.transcriptTailKiB ?? deployment.transcriptTailKiB,
        deployment.transcriptTailKiB,
      ),
      envelopeCapKiB: Math.min(
        stored?.envelopeCapKiB ?? deployment.envelopeCapKiB,
        deployment.envelopeCapKiB,
      ),
    }
  }

  /**
   * Run a native configured member inside one official model step.
   * @param agent Official child.
   * @param snapshot Captured role and delegation policy.
   * @param options Logged model request.
   * @param emit Native execution facts for adapter replay metadata.
   * @param recordRequest Capture request additions before native work, including failed turns.
   * @returns The native binding and terminal status.
   */
  async runMemberTurn(agent: Agent, snapshot: TeamMemberSnapshot, options: GenerateOptions, emit: (event: HarnessEvent) => void,
    recordRequest: (request: MemberTurnResult['request']) => void): Promise<MemberTurnResult> {
    const harness = snapshot.member.harness
    if (harness === 'dsh') throw new Error('DSH members use their selected DSH adapter directly.')
    const provider = this.provider(harness)
    if (provider === undefined) throw new Error(`Member Harness is unavailable: ${harness}`)
    const position = this.memberActivities.get(agent)
    const signal = options.signal ?? new AbortController().signal
    signal.throwIfAborted()
    const cwd = agent.session.header.cwd
    if (cwd === undefined) throw new Error('A native member requires a workspace directory.')
    const directory = this.state.handoffDirectoryFor(cwd, agent.id)
    const lastAssistant = options.messages.findLastIndex(message => message.role === 'assistant')
    const messages = options.messages.slice(lastAssistant + 1).filter((message): message is UserMessage => message.role === 'user' && message.source !== undefined)
    const modelMessages = messages.map(message => this.modelInput(message))
    const prompt = modelMessages.map(message => stripMemberSnapshot(message.content.filter(block => block.type === 'text').map(block => block.text).join('\n'))).join('\n\n')
    const state = await this.state.read(agent.session)
    const binding = state.bindings[harness]
    let nativeTaskSource = binding?.nativeSessionId
    const turn = await this.prepareSharedToolTurn(agent, directory, signal, options)
    let bindingWrite = Promise.resolve()
    return await runAdmittedTurn<SharedToolTurn, MemberTurnResult>(turn, async () => {
    try {
      await writeTranscriptExport(join(directory, CONTEXT_TRANSCRIPT_FILE), agent.session, this.config.handoffLimits?.transcriptTailKiB ?? DEFAULT_HANDOFF_LIMITS.transcriptTailKiB)
      this.startToolRequestPoller()
      const settings = readRemoteBridgeSettings(this.config.remoteSettingsPath)
      const httpOrigin = this.webOrigin()
      const federatedMcp = federatedMcpLaunch({
        handoffDirectory: directory, sessionId: String(agent.id), cwd,
        tools: this.federatedToolIds(), electron: process.versions.electron !== undefined,
        ...(httpOrigin === undefined ? {} : { httpOrigin }),
      })
      const source = messages.find(message => message.source.kind === 'federated-background')?.source
      const continuation = source?.kind === 'federated-background' ? source.continuation : undefined
      const selectedDshSections = this.config.collectDshSections === undefined
        ? []
        : await this.config.collectDshSections(agent, settings.dshPromptSections, harness)
      const customSystemPrompt = [
        systemPromptFor(settings, harness, { dshSections: selectedDshSections }),
        memberInstructions(String(agent.id), snapshot),
      ].filter(Boolean).join('\n\n')
      const { model, effort } = snapshot.member
      const nativeSelection = { model, ...(effort === undefined ? {} : { effort }) }
      const request: MemberTurnResult['request'] = {
        ...nativeSelection, prompt, systemPrompt: customSystemPrompt,
        sharedTools: JSON.parse(await readFile(join(directory, 'shared-tools.json'), 'utf8')),
      }
      recordRequest(request)
      const permission = this.permission(agent.session)
      const memberTurn = settings.debugOutgoingInstructions === true
        ? this.ctx.get('sessionProjections')?.stateOf(agent.session, 'turnBoundary')?.lastTurn : undefined
      const nativeTasks = new PersistedNativeTasks(directory, harness, () => nativeTaskSource,
        error => this.ctx.logger.warn('federated-harness: member task state unavailable: %s', String(error)))
      const sharedEvents = new SharedToolEventMapper(harness,
        sharedDisplayToolNames(settings, turn.lease.publishedTools),
        new SharedToolReceipts(directory, String(agent.id), position?.turn ?? 0), String(agent.id))
      const result = await provider.runTurn({
        ...(memberTurn === undefined ? {} : this.outgoingTrace(agent, memberTurn, harness, true)),
        agent, dshSessionId: agent.id, cwd, mode: 'default',
        permission, ...nativeSelection,
        allowSubagents: false,
        ...(binding === undefined ? {} : { binding }),
        ...(continuation === undefined ? {} : { continuation }),
        ...(federatedMcp === undefined ? {} : { federatedMcp }),
        sharedToolsSignature: [...turn.lease.publishedTools].sort().join(','),
        customSystemPrompt,
        prompt, currentMessages: modelMessages, images: await this.collectImages(messages, signal),
        onBinding: early => {
          nativeTaskSource = early.nativeSessionId
          bindingWrite = bindingWrite.then(async () => { await this.state.bind(agent.session, harness, early) })
          // The final await propagates failure; handle rejection while native work is still running.
          void bindingWrite.catch((error: unknown) => { this.ctx.logger.warn('federated-harness: member binding write failed: %s', String(error)) })
        },
        signal, interaction: this.interaction(agent,
          id => position === undefined ? undefined : ToolCallId(memberToolCallId(position.turn, position.step, id)),
          snapshot.member.permissionMode !== undefined && permission.approval === 'never'),
        emit: event => {
          for (const projected of sharedEvents.accept(event)) {
            const todos = nativeTasks.accept(projected)
            if (todos !== undefined) agent.session.append('todo/write', { todos })
            emit(projected)
          }
        }, steering: () => {},
      })
      await bindingWrite
      await this.state.bind(agent.session, harness, result.binding)
      return { ...result, request }
    } catch (error: unknown) {
      try { await bindingWrite }
      catch (bindingError) { throw new AggregateError([error, bindingError], 'Member turn and binding write failed') }
      throw error
    }
    }, turn => this.closeSharedToolTurn(turn))
  }

  private async prepareSharedToolTurn(agent: Agent, directory: string, signal: AbortSignal,
    selection: Partial<NativeToolSelection> | undefined, planTurn?: { readonly harness: ExternalHarnessId }): Promise<SharedToolTurn> {
    const sessionId = String(agent.session.id)
    if (this.turnAgents.has(sessionId)) throw new Error('an external shared-tool turn is already active for this session')
    const lease = new SharedToolLease(sessionId, directory)
    const turn: SharedToolTurn = { agent, directory, signal, lease, runInDriver: AsyncLocalStorage.snapshot() }
    this.turnAgents.set(sessionId, turn)
    try {
      lease.admission = await resolveDshToolAdmission(this.ctx as unknown as ServiceLookup, agent, selection, signal)
      await this.writeSharedToolsManifest(directory, planTurn, agent, lease)
      signal.throwIfAborted()
      lease.accepting = true
      return turn
    } catch (error) { await this.closeSharedToolTurn(turn); throw error }
  }

  private async closeSharedToolTurn(turn: SharedToolTurn): Promise<void> {
    try { await turn.lease.close() }
    finally {
      if (this.turnAgents.get(turn.lease.sessionId) === turn) this.turnAgents.delete(turn.lease.sessionId)
    }
  }

  private federatedToolIds(): string[] {
    return [
      CONTEXT_TOOL, NOTES_READ_TOOL, NOTES_WRITE_TOOL, NOTES_APPEND_TOOL, OPEN_FILE_TOOL, GOAL_UPDATE_TOOL,
      SKILL_READ_TOOL, JOB_RUN_TOOL, JOB_OUTPUT_TOOL, JOB_KILL_TOOL, SESSION_QUERY_TOOL,
    ]
  }

  /**
   * Copy the settings' named DSH skills into every harness skill home, so the
   * harnesses read them as their own native skills (the catalog's one-line
   * descriptions name them; the bodies carry the vocabularies). Runs each
   * external turn: a plugin update or a settings change applies on the next
   * turn, and the managed-marker policy never touches a foreign file.
   */
  private materializeDshSkills(agent: Agent, signal: AbortSignal): void {
    const homes = this.config.skillHomes?.() ?? []
    if (homes.length === 0) return
    const names = readRemoteBridgeSettings(this.config.remoteSettingsPath).materializedSkills ?? []
    for (const name of names) {
      void lookupDshSkill(this.ctx, name, { cwd: agent.session.header.cwd, scope: agent, signal })
        .then(async found => {
          if (!found.ok) {
            this.ctx.logger.warn('federated-harness: DSH skill "%s" not materialized: %s', name, found.reason)
            return
          }
          const markdown = managedSkillMarkdown(found.skill)
          for (const home of homes) {
            const outcome = await materializeDshSkill(home, name, markdown)
            if (outcome === 'foreign') {
              this.ctx.logger.warn(
                'federated-harness: a foreign skill occupies %s/skills/%s; the DSH skill stays unwritten',
                home,
                name,
              )
            }
          }
        })
        .catch((error: unknown) => {
          this.ctx.logger.warn(
            'federated-harness: could not materialize the DSH skill "%s": %s',
            name,
            error instanceof Error ? error.message : String(error),
          )
        })
    }
  }

  /**
   * Write the shared-tools manifest the federated MCP server reads on every
   * tools/list: available delivery and opt-in tools with their registered
   * schemas, plus the bridged plan exit on a Codex plan turn (Codex has no
   * native exit signal the runtime could observe, so its model submits the
   * plan through DSH's own review tool). Rewritten each external turn so
   * settings changes apply at the next turn without a reload.
   */
  private async writeSharedToolsManifest(
    directory: string,
    planTurn: { readonly harness: ExternalHarnessId } | undefined,
    agent: Agent,
    lease: SharedToolLease,
  ): Promise<void> {
    const settings = readRemoteBridgeSettings(this.config.remoteSettingsPath)
    const shared = settings.sharedTools ?? {}
    // Read the catalog as the turn's own agent: execution dispatches with that
    // same scope, so a global-only listing would offer the model tools its
    // agent cannot run.
    const catalog = lease.admission === undefined ? []
      : dshToolCatalog(this.ctx as unknown as ServiceLookup, agent, lease.admission)
    const memberTools: readonly string[] = sharedMemberTools((settings.team?.members.length ?? 0) > 0)
    const teamMode = settings.agentTeamMode ?? DEFAULT_AGENT_TEAM_MODE
    if (agent.session.header.parentSession === undefined) {
      await syncAgentTeamMode(this.ctx as unknown as ServiceLookup, agent, teamMode)
    }
    const teamTaskBridge = isAgentTeamEnabled(this.ctx as unknown as ServiceLookup, agent, teamMode)
    const enabled = new Set(catalog.filter(tool =>
      tool.name === 'present'
      || memberTools.includes(tool.name)
      || (teamTaskBridge && (TEAM_TASK_TOOLS as readonly string[]).includes(tool.name))
      || shared[tool.name] === true,
    ).map(tool => tool.name))
    const bridgedPlanExit = planTurn !== undefined && planTurn.harness === 'codex'
    if (bridgedPlanExit) enabled.add('exit_plan_mode')
    const entries = catalog
      .filter(tool => enabled.has(tool.name) && !(agent.session.header.parentSession !== undefined && TEMPLATE_TOOLS.some(name => name === tool.name)))
      .map(tool => ({
        name: `dsh_tool_${tool.name}`,
        ...sharedToolTitle(tool.name),
        description: tool.description === '' ? `DSH tool: ${tool.name}` : tool.description,
        inputSchema: tool.parameters,
        dshTool: tool.name,
      }))
    publishTurnManifest(directory, lease.sessionId, lease.turnId, entries)
    lease.publishedTools = new Set(entries.map(entry => entry.dshTool))
  }

  /**
   * Start the shared-tool request poller once. Each tick scans the live
   * turns' handoff directories for request files the federated MCP server
   * wrote, dispatches them through the DSH tool registry with the turn's own
   * agent, and writes the response file the server polls for.
   */
  private startToolRequestPoller(): void {
    if (this.toolRequestPoller !== undefined) return
    this.toolRequestPoller = setInterval(() => { void this.drainToolRequests() }, 300)
    this.toolRequestPoller.unref?.()
  }

  private async drainToolRequests(): Promise<void> {
    for (const [sessionKey, turn] of this.turnAgents) {
      if (!turn.lease.accepting) continue
      const requestsDir = join(turn.directory, 'dsh-tool-requests')
      let files: string[]
      try {
        files = (await readdir(requestsDir)).filter(name => name.endsWith('.request.json'))
      } catch {
        continue
      }
      for (const file of files) {
        if (!turn.lease.accepting) break
        const id = file.replace(/\.request\.json$/u, '')
        const requestKey = `${sessionKey}/${turn.lease.turnId}/${id}`
        if (this.inFlightToolRequests.has(requestKey)) continue
        this.inFlightToolRequests.add(requestKey)
        // The process-wide poller can inherit a different turn's initiator.
        void turn.lease.track(() => turn.runInDriver(() => this.executeSharedToolRequest(
          sessionKey, turn, join(requestsDir, file), join(requestsDir, `${id}.response.json`),
        )))
          .catch(error => { this.ctx.logger.warn('federated-harness: shared request failed: %s', String(error)) })
          .finally(() => { this.inFlightToolRequests.delete(requestKey) })
      }
    }
  }

  private async executeSharedToolRequest(
    sessionKey: string,
    turn: SharedToolTurn,
    requestPath: string,
    responsePath: string,
  ): Promise<void> {
    try {
      const request = JSON.parse(await readFile(requestPath, 'utf8')) as {
        readonly id: string
        readonly sessionId?: unknown
        readonly turnId?: unknown
        readonly source?: unknown
        readonly tool: string
        readonly arguments?: unknown
      }
      if (this.turnAgents.get(sessionKey) !== turn) throw new Error('the external tool turn has ended')
      turn.lease.assertAcceptedRequest(request)
      if (request.source !== 'session-bound' && request.source !== 'static') throw new Error('shared tool request has no known MCP connection source')
      turn.signal?.throwIfAborted()
      if (request.tool === 'dsh_open_file') {
        // UI 动作：交给该会话的 Web 客户端执行（打开侧栏预览），不经工具管道。
        // 自动注入组不受共享开关约束。
        const path = String((request.arguments as { path?: unknown })?.path ?? '')
        recordOpenFile(sessionKey, path)
        await writeFile(responsePath, `${JSON.stringify({ ok: true, text: '已在 DSH 中请求打开该文件' }, null, 2)}\n`, 'utf8')
        await rm(requestPath, { force: true }).catch(() => {})
        return
      }
      if (request.tool === GOAL_UPDATE_TOOL) {
        if (turn.lease.admission === undefined) throw new Error('registry tools were unavailable when this external turn started')
        assertDshToolAdmission(this.ctx as ServiceLookup, turn.lease.admission)
        // 目标回报：解析当前 goal 后走注册表里的 update_goal，授权规则与
        // DSH 原生模型调用完全一致（open turn + direct-human 或精确轮次）。
        // 自动注入组不受共享开关约束。
        const outcome = await executeGoalUpdate(this.ctx as unknown as ServiceLookup, {
          agent: turn.agent,
          args: request.arguments ?? {},
          signal: turn.signal ?? new AbortController().signal,
          callId: `dsh-shared-${request.id}`,
        })
        await writeFile(responsePath, `${JSON.stringify(outcome, null, 2)}\n`, 'utf8')
        return
      }
      if (request.tool === SKILL_READ_TOOL) {
        // 技能全文读取：目录行只带一句话描述，工具按名字取完整技能体。
        const name = String((request.arguments as { name?: unknown } | undefined)?.name ?? '')
        const outcome = await readDshSkill(this.ctx, name, {
          cwd: turn.agent.session.header.cwd, scope: turn.agent, signal: turn.signal,
        })
        await writeFile(responsePath, `${JSON.stringify(outcome, null, 2)}\n`, 'utf8')
        return
      }
      // An absent service at admission cannot be replaced mid-turn to acquire registry access.
      // The remaining branches (including job proxies) all dispatch through that registry.
      if (turn.lease.admission === undefined) throw new Error('registry tools were unavailable when this external turn started')
      assertDshToolAdmission(this.ctx as ServiceLookup, turn.lease.admission)
      const jobOutcome = await executeSharedJobTool(this.ctx as unknown as ServiceLookup, {
        tool: request.tool,
        args: request.arguments ?? {},
        agent: turn.agent,
        signal: turn.signal ?? new AbortController().signal,
        callId: `dsh-shared-${request.id}`,
      })
      if (jobOutcome !== undefined) {
        // 后台作业三件套：run 经注册表 bash 的 background 形态启动 DSH 侧作
        // 业（owner = 本回合 agent），完成通知由 tool-jobs 投递并唤醒本会话；
        // output/kill 透传注册表作业工具。自动注入组不受共享开关约束。
        await writeFile(responsePath, `${JSON.stringify(jobOutcome, null, 2)}\n`, 'utf8')
        return
      }
      const settings = readRemoteBridgeSettings(this.config.remoteSettingsPath)
      // The bridged plan exit rides plan turns without a settings switch: a
      // Codex plan turn's manifest offers it (Codex has no native exit signal),
      // and a session that left plan mode no longer accepts it.
      const planExitBridge = request.tool === 'exit_plan_mode'
        && (await this.state.read(turn.agent.session)).selected.mode === 'plan'
      const memberTools: readonly string[] = sharedMemberTools((settings.team?.members.length ?? 0) > 0)
      const teamMode = settings.agentTeamMode ?? DEFAULT_AGENT_TEAM_MODE
      const teamTaskBridge = (TEAM_TASK_TOOLS as readonly string[]).includes(request.tool)
        && isAgentTeamEnabled(this.ctx as unknown as ServiceLookup, turn.agent, teamMode)
      if (request.tool !== 'present' && request.tool !== SESSION_QUERY_TOOL && !memberTools.includes(request.tool) && settings.sharedTools?.[request.tool] !== true && !planExitBridge && !teamTaskBridge) {
        throw new Error(`tool "${request.tool}" is not shared to this harness`)
      }
      const controller = new AbortController()
      const outcome = await executeDshTool(this.ctx as unknown as ServiceLookup, {
        name: request.tool,
        arguments: request.arguments ?? {},
        agent: turn.agent,
        // Static global-pointer calls retain the original no-toolSet semantics.
        ...(request.source === 'session-bound' ? { toolSet: turn.lease.admission } : {}),
        signal: turn.signal ?? controller.signal,
        callId: `dsh-shared-${request.id}`,
      })
      // Persist before answering so a new process can resolve the exact result.
      const receipt = recordSharedToolResult(turn.directory, sessionKey,
        turn.agent.session.snapshotEvents().findLast(event => event.type === 'turn/start')?.data.turn ?? 0,
        request.tool, request.arguments ?? {}, outcome)
      await writeFile(responsePath, `${JSON.stringify({ ok: outcome.ok, text: `${outcome.text}\n\n${receipt}` }, null, 2)}\n`, 'utf8')
    } catch (error: unknown) {
      // An overlapping drain already answered and removed this request; its
      // response must not be replaced by a failure.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && (error as NodeJS.ErrnoException).path === requestPath) return
      // The registry wraps a drained batch in `ToolBatchExecutionError`, whose
      // own message names only the wrapper; the tool's real failure rides on
      // `cause`. Reporting just `error.message` told the harness "Tool batch
      // execution failed" and nothing about what went wrong.
      await writeFile(responsePath, `${JSON.stringify({ ok: false, error: describeFailure(error) }, null, 2)}\n`, 'utf8')
        .catch(() => {})
    } finally {
      await rm(requestPath, { force: true }).catch(() => {})
    }
  }

  /**
   * Apply the remembered permission preset to a freshly created session, so
   * the composer's selector shows it before the first message. Runs once per
   * session; a preset the user picks in the composer afterwards always wins.
   */
  private applyRememberedPermission(session: Agent['session']): void {
    if (session.header.parentSession !== undefined) return
    if (this.permissionApplied.has(session)) return
    this.permissionApplied.add(session)
    const presets = (this.ctx as unknown as ServiceLookup).get('permissionPresets') as
      | {
          current(session: Agent['session']): string
          set(session: Agent['session'], name: string): void
          resolve(name: string): unknown
        }
      | undefined
    if (presets === undefined) return
    const remembered = readRemoteBridgeSettings(this.config.remoteSettingsPath).lastPermissionPreset
    if (remembered === undefined || remembered === presets.current(session)) return
    try {
      presets.resolve(remembered)
    } catch (error: unknown) {
      this.ctx.logger.warn(
        'federated-harness: remembered permission preset %s no longer exists: %s',
        remembered,
        error instanceof Error ? error.message : String(error),
      )
      return
    }
    try {
      presets.set(session, remembered)
    } catch (error: unknown) {
      // A Session that still refuses the write keeps the deployment default;
      // the next created Session retries, so a transient refusal is not fatal.
      this.ctx.logger.warn(
        'federated-harness: could not apply the remembered permission preset %s: %s',
        remembered,
        error instanceof Error ? error.message : String(error),
      )
      return
    }
    this.ctx.logger.info(
      'federated-harness: applied the remembered permission preset %s to session %s',
      remembered,
      String(session.id),
    )
  }

  /**
   * Remember the session permission preset the user last chose: a session
   * carrying two or more preset events was re-presetted after boot, and the
   * latest choice updates the settings document.
   */
  private syncRememberedPermission(session: Agent['session']): void {
    if (session.header.parentSession !== undefined) return
    const presets = (this.ctx as unknown as ServiceLookup).get('permissionPresets') as
      | {
          current(session: Agent['session']): string
          set(session: Agent['session'], name: string): void
          resolve(name: string): unknown
        }
      | undefined
    if (presets === undefined) return
    // Backwards scan: the latest preset event, and whether a second one
    // exists (the boot default is the first event a session ever logs).
    let latest: string | undefined
    let newerThanLatest = false
    let scanned = 0
    const events = session.snapshotEvents()
    for (let index = events.length - 1; index >= 0 && scanned < 5_000; index -= 1) {
      scanned += 1
      // The preset event type belongs to the permission-presets package; the
      // plugin reads it structurally off the session log.
      const event = events[index] as { type: string; data?: { preset?: unknown } } | undefined
      if (event === undefined || event.type !== 'permission/preset') continue
      const name = String(event.data?.preset ?? '')
      if (latest === undefined) latest = name
      else { newerThanLatest = true; break }
    }
    if (latest !== undefined && newerThanLatest) {
      const stored = readRemoteBridgeSettings(this.config.remoteSettingsPath)
      if (stored.lastPermissionPreset !== latest) {
        writeRemoteBridgeSettings(
          { dshRemoteMode: stored.dshRemoteMode, lastPermissionPreset: latest },
          this.config.remoteSettingsPath,
        )
      }
    }
  }

  /** Loopback origin of this host's web server, when one is listening. */
  private webOrigin(): string | undefined {
    const webServer = (this.ctx.get as unknown as (name: string) => unknown)('webServer') as
      | { readonly port?: number }
      | undefined
    return typeof webServer?.port === 'number' ? `http://127.0.0.1:${String(webServer.port)}` : undefined
  }

  /** Project a stored draft for an external Harness. */
  private modelInput(message: UserMessage): UserMessage {
    return modelReferenceMessage(message, this.config.lightweightSessionReferences !== false)
  }

  /** Replace an external history before native pressure policy runs; never opens a model step. */
  private async prepareNativeHandoff(
    payload: PreStepPayload,
    state: FederatedSessionState,
    messages: readonly UserMessage[],
  ): Promise<void> {
    try {
      const cwd = payload.agent.session.header.cwd
      if (cwd === undefined) throw new Error('native handoff: the Session has no workspace')
      if (this.nativeCompaction === undefined) throw new Error('native handoff: the tokenMeter service is required')
      const source = state.lastRunHarness
      const position = source === undefined ? undefined : state.bindings[source]?.projectedEvents
      if (source !== undefined && position !== undefined && Number(payload.agent.session.seq) < position) {
        state = { ...await this.state.dropBinding(payload.agent.session, source), lastRunHarness: source }
      }
      const limits = this.resolveHandoffLimits()
      const budget = await this.nativeCompaction.checkpointBudget(payload.agent, payload.modelSelection, messages, limits.summaryBudgetTokens, payload.signal)
      await this.nativeCompaction.handoff(payload.agent, budget, async () => {
        const handoff = await this.prepareHandoff({
          agent: payload.agent, turn: payload.turn, firstStep: payload.step,
          parentSignal: payload.signal, state, target: 'dsh', currentMessages: messages.map(message => this.modelInput(message)),
          limits: { ...limits, summaryBudgetTokens: Math.min(limits.summaryBudgetTokens, budget) },
          requestedMode: this.resolveHandoffMode(),
          directory: this.state.handoffDirectoryFor(cwd, payload.agent.session.id),
          workspaceCwd: cwd, emitFrame: () => {}, nextRevision: () => 0,
          contextTool: false, recordCard: false,
        })
        return handoff.envelope
      }, payload.signal)
    } finally {
      for (const other of this.providers.values()) await other.closeSession?.(payload.agent.session.id)
    }
  }

  /**
   * Prepare one handoff: resolve the strategy, let the source harness write
   * the summary when the strategy is `summary`, and fall back to the
   * deterministic digest whenever that fails — a dead, quota-exhausted, or
   * slow source harness can never block the target turn. The workspace
   * project notes ride as a bounded excerpt; the memo is keyed on their
   * modification time so an edited notes file always yields a fresh envelope.
   * @param input - Session facts, limits, and the live-frame hooks the
   * summarization turn shares with the target turn.
   * @returns The envelope, its transfer prompt, and the steps consumed.
   */
  private async prepareHandoff(input: {
    readonly agent: Agent
    readonly turn: number
    readonly firstStep: number
    readonly parentSignal: AbortSignal
    readonly state: FederatedSessionState
    readonly target: HarnessId
    readonly currentMessages: readonly UserMessage[]
    readonly limits: HandoffLimits
    readonly requestedMode: HandoffMode
    readonly directory: string
    /** Session workspace root; keys the project notes injected into the envelope. */
    readonly workspaceCwd: string
    readonly emitFrame: (frame: AssistantStreamFrame) => void
    readonly nextRevision: () => number
    readonly contextTool: boolean
    /** Native DSH records the summary in compaction events, not synthetic model steps. */
    readonly recordCard?: boolean
  }): Promise<{ readonly envelope: HandoffEnvelope; readonly prompt: string; readonly steps: number }> {
    // The workspace's project notes ride every handoff as a bounded excerpt.
    // A missing or unreadable file is ordinary absence — readProjectNotes
    // reports it as undefined, and the handoff proceeds without the carrier.
    const projectNotes = await readProjectNotes(
      workspaceProjectNotesFile(input.workspaceCwd, this.config.handoffRoot ?? DEFAULT_HANDOFF_ROOT),
    )
    const memoKey = [
      input.target,
      input.requestedMode,
      String(input.limits.summaryBudgetTokens),
      userMessageText(input.currentMessages),
      // Conversation-progress fingerprint: the same user text at two different
      // transcript positions is two different handoffs, and reusing the earlier
      // envelope would hand the target a brief the newer turns already
      // superseded. Event count is monotonic per Session and cheap to read.
      String(input.agent.session.snapshotEvents().length),
      // Project-notes freshness: the envelope quotes the file, so an edit
      // between turns must not be masked by a memoized envelope that carries
      // the previous excerpt.
      projectNotes?.updatedAt ?? 'no-project-notes',
    ].join('|')
    const memo = this.handoffMemo.get(String(input.agent.session.id))
    if (memo !== undefined && memo.inputKey === memoKey) {
      return { envelope: memo.envelope, prompt: memo.prompt, steps: 0 }
    }
    const notes = await readNotes(join(input.directory, NOTES_FILE))
    // Auto walks the ladder: fresh notes carry the handoff on their own;
    // anything else routes through the source harness's summary, whose digest
    // floor keeps the envelope bounded even when no harness can be asked.
    const source = this.summarySource(input.state, input.target)
    const strategy: HandoffStrategy = input.requestedMode === 'auto'
      ? notes !== undefined && !this.notesStale(notes, input.limits)
        ? 'notes'
        : 'summary'
      : input.requestedMode
    let summary: string | undefined
    let steps = 0
    let fellBackFrom: HandoffStrategy | undefined
    let fallbackReason: string | undefined
    if (strategy === 'summary' && source !== undefined) {
      const attempt = await this.runSummarizeTurn({
        ...input,
        source,
      })
      steps = attempt.steps
      if (attempt.summary !== undefined) {
        summary = attempt.summary
      } else {
        fellBackFrom = 'summary'
        fallbackReason = attempt.reason
      }
    } else if (strategy === 'summary' && input.state.lastRunHarness === undefined && input.target !== 'dsh') {
      // The conversation's latest turns were served by DSH itself: the DSH
      // model authors the brief from a bounded transcript excerpt through the
      // llm service — the same short-prompt shape the external sources get,
      // minus the native session they have and DSH lacks here.
      const attempt = await this.runDshSummarizeTurn(input)
      steps = attempt.steps
      if (attempt.summary !== undefined) {
        summary = attempt.summary
      } else {
        fellBackFrom = 'summary'
        fallbackReason = attempt.reason
      }
    } else if (strategy === 'summary') {
      fellBackFrom = 'summary'
      fallbackReason = 'the source harness has no available native session for summarization'
    }
    // Conversation images ride the handoff as exported files next to the
    // envelope; the transcript references them so the target can open the
    // ones the request depends on.
    const exported = await this.exportHandoffAttachments(input.agent, join(input.directory, ATTACHMENTS_DIR))
    const attachmentPaths = new Map(exported.map(a => [a.id, a.path]))
    const transcript = await writeTranscriptExport(
      join(input.directory, TRANSCRIPT_FILE),
      input.agent.session,
      input.limits.transcriptTailKiB,
      attachmentPaths,
    )
    const envelope = createHandoffEnvelope({
      session: input.agent.session,
      state: input.state,
      target: input.target,
      currentMessages: input.currentMessages,
      projectUser: message => this.modelInput(message),
      providers: this.list(),
      limits: input.limits,
      requestedMode: input.requestedMode,
      strategy,
      ...(summary === undefined ? {} : { summary }),
      ...((strategy === 'notes' || input.requestedMode === 'auto') && notes !== undefined ? { notes } : {}),
      ...(projectNotes === undefined ? {} : { projectNotes }),
      transcript,
      ...(exported.length === 0 ? {} : { attachments: exported }),
      ...(fellBackFrom === undefined ? {} : { fellBackFrom }),
      ...(fallbackReason === undefined ? {} : { fallbackReason }),
    })
    await replaceHandoffFiles(input.directory, envelope)
    const prompt = handoffV2Prompt(input.directory, envelope, input.contextTool)
    this.handoffMemo.set(String(input.agent.session.id), { inputKey: memoKey, envelope, prompt })
    return { envelope, prompt, steps }
  }

  /**
   * Export the newest conversation images into the handoff directory so the
   * target harness can open the files its request depends on. Reading goes
   * through the attachment service; the copies live beside the envelope,
   * never in the workspace. Bounded to MAX_EXPORTED_ATTACHMENTS — a long
   * image-heavy session must not bloat a handoff.
   * @returns Export facts for the envelope, oldest first.
   */
  private async exportHandoffAttachments(
    agent: Agent,
    directory: string,
  ): Promise<HandoffAttachment[]> {
    const store = (this.ctx as unknown as ServiceLookup).get('attachments') as
      | { readImage(ref: { attachmentId: string }, signal?: AbortSignal): Promise<{ ref: { mediaType: string }; data: Uint8Array }> }
      | undefined
    if (store === undefined) return []
    const refs = new Map<string, { readonly attachmentId: string; readonly mediaType: string; readonly name?: string }>()
    for (const message of agent.session.deriveMessages()) {
      for (const block of message.content) {
        if (block.type !== 'image') continue
        refs.set(String(block.attachment.attachmentId), block.attachment)
      }
    }
    const newest = [...refs.keys()].slice(-MAX_EXPORTED_ATTACHMENTS)
    const exported: HandoffAttachment[] = []
    for (const [index, id] of newest.entries()) {
      const ref = refs.get(id)
      if (ref === undefined) continue
      try {
        const stored = await store.readImage(ref, new AbortController().signal)
        const extension = mediaExtension(stored.ref.mediaType)
        const name = `image-${String(index + 1)}${extension === undefined ? '' : `.${extension}`}`
        const path = join(directory, name)
        await mkdir(directory, { recursive: true, mode: 0o700 })
        await writeFile(path, stored.data)
        exported.push({
          id,
          path,
          mediaType: stored.ref.mediaType,
          ...(ref.name === undefined ? {} : { name: ref.name }),
        })
      } catch (error: unknown) {
        // One unreadable image must not sink the handoff: the transcript
        // still marks its existence, so the target knows something was there.
        this.ctx.logger.warn(
          'federated-harness: could not export conversation image %s: %s',
          id,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
    return exported
  }

  private notesStale(notes: { readonly updatedAt: string }, limits: HandoffLimits): boolean {
    const at = Date.parse(notes.updatedAt)
    return Number.isNaN(at) || Date.now() - at > limits.notesFreshnessMs
  }

  /**
   * The harness that can author the summary: the external one that actually
   * served the latest external turn, when it is still registered and bound and
   * is not the turn's own target. Without it, native DSH uses the deterministic
   * digest; an external target can request a DSH-authored brief.
   */
  private summarySource(
    state: FederatedSessionState,
    target: HarnessId,
  ): { readonly harness: ExternalHarnessId; readonly provider: HarnessProvider; readonly binding: HarnessBinding } | undefined {
    const last = state.lastRunHarness
    if (last === undefined || last === target) return undefined
    const binding = state.bindings[last]
    const provider = this.providers.get(last)
    if (binding === undefined || provider === undefined) return undefined
    return { harness: last, provider, binding }
  }

  /**
   * Run the source-side summarization turn: a short prompt on the source
   * harness's own bound session. External targets record one streaming
   * `federated_handoff` card; native DSH collects the text without opening a
   * synthetic step. A timeout or source failure returns a fallback reason;
   * the native compaction caller separately enforces parent cancellation.
   */
  private async runSummarizeTurn(input: {
    readonly agent: Agent
    readonly target: HarnessId
    readonly turn: number
    readonly firstStep: number
    readonly parentSignal: AbortSignal
    readonly currentMessages: readonly UserMessage[]
    readonly limits: HandoffLimits
    readonly requestedMode: HandoffMode
    readonly directory: string
    readonly emitFrame: (frame: AssistantStreamFrame) => void
    readonly nextRevision: () => number
    readonly recordCard?: boolean
    readonly source: {
      readonly harness: ExternalHarnessId
      readonly provider: HarnessProvider
      readonly binding: HarnessBinding
    }
  }): Promise<{ readonly summary?: string; readonly reason?: string; readonly steps: number }> {
    const summarizePrompt = summarizeHandoffPrompt(
      input.limits.summaryBudgetTokens,
      input.target === 'dsh' ? 'DeepSeek Harness' : this.providers.get(input.target)?.info.name ?? input.target,
    )
    const projector = input.recordCard === false ? undefined : new DshTurnProjector(
      input.agent.session,
      // The summarization turn shares the target turn's turn number; its steps
      // precede the target projector's, which offsets by `stepsConsumed`.
      input.turn,
      input.firstStep,
      input.source.harness,
      input.source.binding.model ?? `${input.source.harness}:native`,
      { emitFrame: input.emitFrame, nextRevision: input.nextRevision, toolOnlyFinish: true },
    )
    const card = new HandoffSummarizeProjector(projector, {
      phase: 'summarize',
      source: input.source.harness,
      requestedMode: input.requestedMode,
      strategy: 'summary',
      prompt: summarizePrompt,
    })
    card.begin()
    const controller = new AbortController()
    const onParentAbort = (): void => {
      controller.abort(input.parentSignal.reason)
    }
    input.parentSignal.addEventListener('abort', onParentAbort, { once: true })
    if (input.parentSignal.aborted) onParentAbort()
    const timer = setTimeout(
      () => { controller.abort(new Error(`handoff summarization timed out after ${String(input.limits.summaryTurnTimeoutMs)}ms`)) },
      input.limits.summaryTurnTimeoutMs,
    )
    timer.unref?.()
    try {
      const result = await input.source.provider.runTurn({
        agent: input.agent,
        dshSessionId: input.agent.session.id,
        cwd: input.agent.session.header.cwd ?? input.directory,
        mode: 'default',
        permission: this.permission(input.agent.session),
        unifiedPrompt: unifiedHandoffPrompt(true),
        promptInstructions: [summarizePrompt],
        ...this.outgoingTrace(input.agent, input.turn, input.source.harness,
          readRemoteBridgeSettings(this.config.remoteSettingsPath).debugOutgoingInstructions),
        prompt: summarizePrompt,
        images: [],
        currentMessages: [],
        binding: input.source.binding,
        ...(input.source.harness === 'codex' ? { codexProjectedItemIds: codexProjectedItemIds(input.agent.session) } : {}),
        signal: controller.signal,
        interaction: {
          approve: async (ask) => {
            const approval = this.ctx.get('approval')
            if (approval === undefined) return false
            const outcome = await approval.request(productApproval({
              agent: input.agent,
              toolName: ask.toolName,
              callId: ToolCallId(`${input.source.harness}:${ask.nativeCallId}`),
              ...(ask.reason === undefined ? {} : { reason: ask.reason }),
              signal: ask.signal,
            }, { bridgeRead: ask.bridgeRead, action: actionText(ask.arguments, Infinity) }))
            return outcome === 'allowed-once'
          },
          ask: async () => ({ selected: [] }),
        },
        emit: event => { card.accept(event) },
        steering: () => {},
      })
      controller.signal.throwIfAborted()
      card.finish()
      // The source harness's binding advanced with the summarization turn;
      // committing it keeps the next resume from replaying the summary.
      await this.state.bind(input.agent.session, input.source.harness, result.binding)
      const text = boundSummary(card.summaryText(), input.limits)
      if (result.status === 'interrupted' || text.trim() === '') {
        return {
          reason: result.status === 'interrupted'
            ? 'the source harness interrupted its summarization turn'
            : 'the source harness returned an empty summary',
          steps: card.stepsConsumed(),
        }
      }
      return { summary: text, steps: card.stepsConsumed() }
    } catch (error: unknown) {
      try {
        card.fail(error)
      } catch {
        // The card already explained the failure; the fallback continues.
      }
      return {
        reason: error instanceof Error ? error.message : String(error),
        steps: card.stepsConsumed(),
      }
    } finally {
      clearTimeout(timer)
      input.parentSignal.removeEventListener('abort', onParentAbort)
    }
  }

  /**
   * Run the DSH-authored summarization for a conversation whose latest turns
   * the DSH model served: a short summarize prompt plus a bounded transcript
   * excerpt, through the llm service. The whole turn folds into the same
   * `federated_handoff` card the external sources get, so the log stays the
   * single place the summary is reconstructable from. Every failure degrades
   * to the deterministic digest.
   */
  private async runDshSummarizeTurn(input: {
    readonly agent: Agent
    readonly turn: number
    readonly firstStep: number
    readonly parentSignal: AbortSignal
    readonly limits: HandoffLimits
    readonly requestedMode: HandoffMode
    readonly emitFrame: (frame: AssistantStreamFrame) => void
    readonly nextRevision: () => number
    readonly recordCard?: boolean
  }): Promise<{ readonly summary?: string; readonly reason?: string; readonly steps: number }> {
    const llm = (this.ctx as unknown as ServiceLookup).get('llm') as
      | { stream(options: {
          readonly provider: string
          readonly model: string
          readonly messages: readonly unknown[]
          readonly system: string
          readonly temperature: number
          readonly maxTokens: number
          readonly signal: AbortSignal
        }): AsyncIterable<{ type: string; text?: unknown; reason?: { readonly kind?: string; readonly failure?: { readonly message?: string } } }> }
      | undefined
    // The Session's own DSH route authors the brief, mirroring the external
    // source that uses its own last model: a summary is part of the
    // conversation being carried, so it runs on the model this conversation
    // actually uses rather than on a reviewer configured elsewhere. The
    // configured fallback covers a Session with no routed request yet.
    const header = input.agent.session.requestHeader()?.config
    const route = header !== undefined && header.provider.length > 0 && header.model.length > 0
      ? { provider: header.provider, model: header.model }
      : this.config.handoffLlm?.()
    if (llm === undefined || route === undefined) {
      return {
        reason: 'no DSH summary model is configured; the brief falls back to the deterministic digest',
        steps: 0,
      }
    }
    const instruction = summarizeHandoffPrompt(input.limits.summaryBudgetTokens, 'the next assistant')
    // Newest-first excerpt cap: the DSH model has no native session to draw
    // on here, so the evidence rides the prompt — bounded, unlike v1.
    const full = renderTranscript(input.agent.session, undefined, message => this.modelInput(message))
    const excerpt = full.length <= DSH_SUMMARY_EVIDENCE_CHARS
      ? full
      : `[... older conversation omitted ...]\n\n${full.slice(-DSH_SUMMARY_EVIDENCE_CHARS)}`
    const projector = input.recordCard === false ? undefined : new DshTurnProjector(
      input.agent.session,
      input.turn,
      input.firstStep,
      'dsh',
      route.model,
      { emitFrame: input.emitFrame, nextRevision: input.nextRevision, toolOnlyFinish: true },
    )
    const card = new HandoffSummarizeProjector(projector, {
      phase: 'summarize',
      source: 'dsh',
      requestedMode: input.requestedMode,
      strategy: 'summary',
      prompt: instruction,
    })
    card.begin()
    const controller = new AbortController()
    const onParentAbort = (): void => { controller.abort(input.parentSignal.reason) }
    input.parentSignal.addEventListener('abort', onParentAbort, { once: true })
    if (input.parentSignal.aborted) onParentAbort()
    const timer = setTimeout(
      () => { controller.abort(new Error(`DSH handoff summarization timed out after ${String(input.limits.summaryTurnTimeoutMs)}ms`)) },
      input.limits.summaryTurnTimeoutMs,
    )
    timer.unref?.()
    try {
      let text = ''
      for await (const chunk of llm.stream({
        provider: route.provider,
        model: route.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: [instruction, '', 'Shared conversation evidence (plain-text export):', excerpt].join('\n') }] }],
        system: 'You summarize a coding conversation so another assistant can resume it. Output only the summary.',
        temperature: 0,
        maxTokens: input.limits.summaryBudgetTokens,
        signal: controller.signal,
      })) {
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text
          card.accept({ type: 'assistant-delta', id: 'dsh-summary', text: chunk.text })
        } else if (chunk.type === 'finish') {
          const reason = chunk.reason
          if (reason?.kind === 'error' || reason?.kind === 'aborted') {
            throw new Error(reason.failure?.message ?? reason.kind)
          }
        }
      }
      controller.signal.throwIfAborted()
      card.accept({
        type: 'assistant',
        id: 'dsh-summary',
        phase: 'final',
        content: [{ type: 'text', text }],
        model: route.model,
      })
      card.finish()
      const summary = boundSummary(text, input.limits)
      if (summary.trim() === '') {
        return { reason: 'the DSH model returned an empty summary', steps: card.stepsConsumed() }
      }
      return { summary, steps: card.stepsConsumed() }
    } catch (error: unknown) {
      try {
        card.fail(error)
      } catch {
        // The card already explained the failure; the fallback continues.
      }
      return {
        reason: error instanceof Error ? error.message : String(error),
        steps: card.stepsConsumed(),
      }
    } finally {
      clearTimeout(timer)
      input.parentSignal.removeEventListener('abort', onParentAbort)
    }
  }
}
