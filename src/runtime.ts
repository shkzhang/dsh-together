import { NativeContextStore, nativeContextStatus, type NativeContextView } from './native-context.ts'
import { SIDE_TOOL, sideContext, sidePrompt, sideToolEnabled } from './side-chat.ts'
import { resolveToolBundleHints, type SharedBundleRegistration, type ToolBundleHint } from './plugin-bundles.ts'
import { harnessProgressOf } from './harness-progress.ts'
import { executionReminder, executionSelection, HARNESS_MODELS_TOOL, harnessModelsDefinition, isHarnessModelsTool, nativeModelSelection } from './harness-models.ts'
import { DeliveredMemberReads } from './member-settlement.ts'
import { SharedToolEventMapper, SharedToolReceipts, recordSharedToolResult } from './shared-tool-results.ts'
import { PersistedNativeTasks } from './native-task-state.ts'
import { createLlmError, federatedError } from './harness-errors.ts'
import { harnessAvailable, modelAvailable } from './selection-availability.ts'
import { EXTERNAL_HARNESS_IDS, HARNESS_IDS, isAcpHarness, isHarness } from './harness-ids.ts'
import { beginHandoffDelivery } from './handoff-delivery.ts'
import { acpTailForkReady } from './acp-fork.ts'
import { claudeForkSeedItem } from './claude-fork.ts'
import { codexForkSeedItem } from './codex-fork.ts'
/**
 * Session-scoped Harness selection and external-turn projection into DSH.
 * @module dsh-together/runtime
 */

import { SESSION_QUERY_TOOL } from './session-query-tool.ts'
import { modelReferenceMessage, originalReferenceMessage } from './session-mentions.ts'
import { isIsolatedAgent } from './isolated-session.ts'
import { productApproval } from './approval-origin.ts'
import { formatApprovalReason } from './approval-copy.ts'
import { resolveApprovalLocale } from './auto-approve.ts'
import { sharedToolTitle } from './tool-titles.ts'
import { Service, type Context } from '@deepseek-ai/cordis'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Agent, AssistantStreamFrame, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import { ToolCallId, createAssistantMessage, createUserMessage, type UserMessage, type GenerateOptions, type LlmCallConfig, type RequestMessage, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { NativeCommandDirectory } from './command-directory.ts'
import { clearCompaction, currentThread, isCompactMode, type CommandDiscovery, type NativeCommand } from './session-commands.ts'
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
import { AutoQuota } from './auto-quota.ts'
import { AccountGate } from './account-gate.ts'
import {
  createHandoffEnvelope, DEFAULT_HANDOFF_LIMITS, ENVELOPE_FILE, handoffV2ContextPrompt, handoffV2Prompt,
  ATTACHMENTS_DIR, MAX_EXPORTED_ATTACHMENTS, mediaExtension, NOTES_FILE, readNotes, readProjectNotes,
  renderTranscript, replaceHandoffFiles, TRANSCRIPT_FILE, writeTranscriptExport,
  type HandoffAttachment, type HandoffEnvelope, type HandoffLimits, type HandoffMode,
  type HandoffStrategy,
} from './handoff-v2.ts'
import { HandoffSummarizeProjector, HANDOFF_TOOL_NAME, logHandoffDeliverCard } from './handoff-projector.ts'
import { SyntheticToolProjector } from './synthetic-projector.ts'
import {
  isSyntheticToolAllowed,
  syntheticToolPolicyGuardrail,
  type SyntheticPromptOptions,
  type SyntheticTurnResult,
  type TurnPromptHook,
  type TurnSuffixContext,
} from './synthetic-prompts.ts'
import {
  CONTEXT_TOOL, CONTEXT_TRANSCRIPT_FILE, federatedMcpLaunch, GOAL_UPDATE_TOOL, JOB_KILL_TOOL, JOB_OUTPUT_TOOL,
  JOB_RUN_TOOL, NOTES_APPEND_TOOL, NOTES_READ_TOOL, NOTES_WRITE_TOOL, notesMechanismPrompt, OPEN_FILE_TOOL,
  SKILL_READ_TOOL, unifiedHandoffPrompt,
} from './federated-mcp.ts'
import { resolveToolExposure, toolExposurePrompt } from './tool-exposure.ts'
import { executeGoalUpdate } from './goal-update.ts'
import { executeSharedJobTool } from './job-tools.ts'
import { attachmentPathNote, saveTurnImages } from './image-files.ts'
import { lookupDshSkill, managedSkillMarkdown, materializeDshSkill, readDshSkill } from './skill-access.ts'
import { boundSummary, SUMMARIZE_SYSTEM_PROMPT, summarizeHandoffPrompt } from './summarize.ts'
import { NativeHandoffCompaction, nativeHandoffInject } from './native-handoff.ts'
import { assertDshToolAdmission, dshToolCatalog, executeDshTool, isAgentTeamEnabled, resolveDshToolAdmission, sharedToolWireName, StepAdmission, syncAgentTeamMode } from './shared-tool-catalog.ts'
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
import { resolveDshSectionState, systemPromptFor, type DshPromptCatalog, type DshPromptSelections } from './system-prompts.ts'
import { readInstructionTraces, recordInstructionTrace } from './instruction-trace.ts'
import type { InstructionTrace } from './invocations.ts'
import { federatedRoot, projectNotesFile } from './notes-paths.ts'
import { DEFAULT_HANDOFF_ROOT, FederatedStateStore, readPersistedSelection } from './state.ts'
import { memberInstructions, stripMemberSnapshot, sharedMemberTools, TEAM_TASK_TOOLS, TEMPLATE_TOOLS, type TeamMemberSnapshot } from './team-settings.ts'
import { isFederatedMember } from './team-launch-log.ts'
import type { MemberTurnResult } from './team-adapter.ts'
import { memberToolCallId, type MemberActivity, type MemberActivitySnapshot } from './team-activity.ts'
import { actionText } from './tool-gate.ts'

/**
 * Async DSH subsystem notices injected into `inbox.nextStep` with `wakeup = false`
 * while an external turn is active. They must not interrupt in-flight external
 * turns via mid-turn steering; instead they wake a clean follow-up turn once
 * the current external turn settles. Only these next-step notice kinds wake a turn;
 * passive context such as federated-harness approval notices stays queued.
 */
const ASYNC_WAKE_NOTICE_KINDS: ReadonlySet<string> = new Set([
  'tool-jobs', 'subagent', 'schedule',
  'agent-message', 'subagent-settled', 'team-message',
])

function pendingAsyncWakeNotice(agent: Agent): UserMessage | undefined {
  const step = agent.inbox.nextStep
  for (let index = step.length - 1; index >= 0; index--) {
    const candidate = step[index]!
    if (ASYNC_WAKE_NOTICE_KINDS.has(candidate.source?.kind ?? '')) return candidate
  }
  return undefined
}

/** A hidden request consumes only its own prompt. Return admitted inbox notices
 * ahead of later arrivals, not context added by downstream pre-step listeners. */
function returnSyntheticNotices(payload: PreStepPayload, admitted: readonly UserMessage[]): void {
  const notices = payload.messages.filter(message => ASYNC_WAKE_NOTICE_KINDS.has(message.source.kind))
  if (notices.length === 0) return
  const { inbox } = payload.agent
  const remaining = new Set(admitted.map(message => message.id))
  for (const message of inbox.nextStep) remaining.delete(message.id)
  for (const message of inbox.nextTurn) remaining.delete(message.id)
  const deferred = notices.filter(message => remaining.delete(message.id))
  if (deferred.length > 0) inbox.splice('next-step', 0, 0, deferred)
}

/**
 * Identify pending `next-turn` / `next-step` inbox message IDs that leaked
 * across a DSH fork boundary (`session/end-seed` with `inherited: true`).
 * Messages inserted or edited after the seed marker belong to the forked child
 * and are never returned.
 *
 * @param session - Session to inspect.
 * @returns Message IDs still left pending from the parent's pre-fork inbox.
 */
export function inheritedPendingInboxIds(session: Agent['session']): ReadonlySet<string> {
  if (!session.header.isSeeded || typeof session.snapshotEvents !== 'function') {
    return new Set()
  }
  const events = session.snapshotEvents()
  const endSeedIndex = events.findIndex(
    event => event.type === 'session/end-seed' && event.data.inherited === true,
  )
  if (endSeedIndex < 0) return new Set()

  const queues: Record<'next-turn' | 'next-step', string[]> = {
    'next-turn': [],
    'next-step': [],
  }
  for (let i = 0; i < endSeedIndex; i++) {
    const event = events[i]
    if (event?.type !== 'agent/inbox/spliced') continue
    const target = event.data.target
    if (target !== 'next-turn' && target !== 'next-step') continue
    const queue = queues[target]
    const start = event.data.start
    const removedCount = event.data.removedCount ?? 0
    if (!Number.isSafeInteger(start) || start < 0 || start > queue.length
      || !Number.isSafeInteger(removedCount) || removedCount < 0
      || start + removedCount > queue.length) {
      return new Set()
    }
    queue.splice(start, removedCount, ...event.data.inserted.map(message => message.id))
  }

  const inherited = new Set<string>([...queues['next-turn'], ...queues['next-step']])
  if (inherited.size === 0) return inherited

  for (let i = endSeedIndex + 1; i < events.length; i++) {
    const event = events[i]
    if (event?.type !== 'agent/inbox/spliced') continue
    for (const message of event.data.inserted) {
      inherited.delete(message.id)
    }
  }
  return inherited
}

/**
 * Remove residual parent-queued inbox items inherited by an idle forked Agent,
 * working around DSH 0.4's inbox projection resetting `claim` but not `queues`
 * at `session/end-seed`.
 *
 * @param agent - Newly created or resumed Agent.
 * @returns Number of leaked inherited inbox items removed.
 */
export function clearInheritedForkInbox(agent: Agent): number {
  if (agent.status !== 'idle') return 0
  const inbox = agent.inbox
  if (inbox === undefined || typeof inbox.remove !== 'function') return 0
  const leaked = inheritedPendingInboxIds(agent.session)
  if (leaked.size === 0) return 0

  const toRemove: UserMessage['id'][] = []
  for (const list of [inbox.nextTurn, inbox.nextStep]) {
    if (!Array.isArray(list)) continue
    for (const message of list) {
      if (leaked.has(message.id)) toRemove.push(message.id)
    }
  }
  let removed = 0
  for (const id of toRemove) {
    if (inbox.remove(id)) removed += 1
  }
  return removed
}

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
    reserved: Pick<ReadonlyMap<string, ExtensionPrompt>, 'has'>,
  ) => Promise<readonly string[]>
  /** Resolve tool and prompt section names owned by enabled Together companion extensions. */
  readonly resolveCompanionCapabilities?: () => {
    readonly tools: ReadonlySet<string>
    readonly prompts: ReadonlySet<string>
  }
  /** Attribute enabled DSH tools to their owning plugin / MCP / feature group and keywords. */
  readonly resolveToolBundleHints?: (
    tools: readonly { readonly name: string; readonly description: string }[],
  ) => ReadonlyMap<string, ToolBundleHint>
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
  kimi: [],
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
  kimi: [],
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
      // The handoff summarization card and synthetic prompt cards are DSH-synthesized
      // rows: they name no native item, so the resume scan must not mistake them for one.
      if (event.data.name === HANDOFF_TOOL_NAME) continue
      const callId = String(event.data.callId)
      if (callId.startsWith(`${harness}:synthetic-`)) continue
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
      for (const progress of harnessProgressOf(event.data.message)) projected.add(progress.id)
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

/** A live extension owns its external instructions and optional answer hook. */
export interface ExtensionPrompt {
  /** Same stable key as the native DSH section, so both settings views agree. */
  readonly id: string
  readonly label: string
  /** Static prompt text, or a dynamic getter evaluated on each turn/catalog read. */
  readonly text: string | (() => string)
  /** Keep this section enabled while registered, including in the native DSH prompt. */
  readonly alwaysShared?: boolean
  /** Runs after projection even if external instructions are disabled. */
  readonly completed?: (session: Agent['session'], turn: number, signal: AbortSignal) => void | Promise<void>
}

interface PendingSyntheticRequest {
  readonly id: string
  readonly options: SyntheticPromptOptions
  readonly resolve: (result: SyntheticTurnResult) => void
  readonly reject: (error: unknown) => void
}

const MAX_AFTER_TURN_HOOKS = 3
const DEFAULT_SYNTHETIC_TIMEOUT_MS = 90_000

function resolveExtensionPromptText(prompt: ExtensionPrompt): string {
  if (typeof prompt.text === 'function') {
    try {
      const value = prompt.text()
      return typeof value === 'string' ? value.trim() : ''
    } catch {
      return ''
    }
  }
  return prompt.text.trim()
}

/** Registration options for extension-contributed always-available DSH tools. */
export interface AlwaysSharedToolsOptions {
  /** Optional per-turn predicate deciding whether the tool is injected for a given Agent. */
  readonly when?: (agent: Agent) => boolean
}

/** Input passed to a plugin's custom approval classifier for one DSH tool call. */
export interface PluginToolApprovalContext {
  /** Bare DSH tool name being executed. */
  readonly toolName: string
  /** Raw parsed tool arguments supplied by the model. */
  readonly arguments: unknown
  /** Active session workspace directory, when known. */
  readonly cwd: string | null
  /** Effective DSH permission snapshot (`sandbox`, `approval`, `autoApprove`, etc.). */
  readonly permission: HarnessPermission | undefined
}

/** Verdict returned by a plugin approval classifier. */
export interface PluginToolApprovalDecision {
  readonly decision: 'allow' | 'ask' | 'deny'
  readonly reason?: string
}

/**
 * Generic per-tool approval rule registered by an external plugin so Together
 * can honor its safe read-only / in-jail calls across DSH permission modes
 * without hardcoding plugin tool names inside Together.
 */
export interface PluginToolApprovalRule {
  /** Exact DSH tool name owned by the registering plugin. */
  readonly toolName: string
  /** Classify whether this invocation is safe (`allow`), escalating (`ask`), or refused (`deny`). */
  readonly classify: (
    context: PluginToolApprovalContext,
  ) => PluginToolApprovalDecision | undefined | Promise<PluginToolApprovalDecision | undefined>
}

/** Context passed to an `openFile` URI/path resolver for `dsh_open_file`. */
export interface OpenFileResolveContext {
  readonly path: string
  readonly sessionId: string
  readonly cwd: string | undefined
  readonly signal?: AbortSignal
}

/**
 * Generic path/URI resolver for `dsh_open_file` (e.g. translating a plugin
 * URI scheme such as `remote://<device>/<path>` into a local previewable path).
 * Return a non-empty local path to handle the request, or `undefined` to pass.
 */
export type OpenFileResolver = (
  context: OpenFileResolveContext,
) => string | undefined | Promise<string | undefined>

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
  private liveAgents: Pick<Context['agents'], 'get'> | undefined
  private readonly accounts = { codex: new AccountGate(), claude: new AccountGate() }

  private async forgetAccount(id: 'codex' | 'claude') {
    await this.providers.get(id)?.prepareAccountSwitch?.()
    this.autoQuota.forget(id)
    this.invalidateCommandPreviews(id)
    await this.catalog?.forget(id)
  }

  /**
   * @param id - Native engine whose shared profile can change externally.
   * @param read - Opaque active profile fingerprint, absent for unmanaged configurations.
   * @returns A disposer for the optional account source.
   */
  watchAccount(id: 'codex' | 'claude', read: () => Promise<string | undefined>): () => void {
    return this.accounts[id].watch(read, async () => {
      try { await this.forgetAccount(id) } catch (error) {
        if (!(error instanceof Error && error.message === 'HARNESS_CUSTOM_HOME')) throw error
      }
    })
  }

  /** Coordinate host profile changes without rewriting a conversation's native binding. */
  async withAccountSwitch<T>(id: 'codex' | 'claude', work: () => Promise<T>): Promise<T> {
    return this.accounts[id].change(async () => {
      await this.forgetAccount(id)
      return work()
    })
  }

  /** Hold the profile until the model probe and its disk cache write have finished. */
  withAccount<T>(id: ExternalHarnessId, work: () => Promise<T>): Promise<T> {
    return id === 'codex' || id === 'claude' ? this.accounts[id].use(work) : work()
  }

  private async runProfileTurn(provider: HarnessProvider, request: Parameters<HarnessProvider['runTurn']>[0], internalSummary = false) {
    const session = request.agent?.session
    if (provider.info.id !== 'codex' || !session) return this.withAccount(provider.info.id, () => provider.runTurn(request))
    if (internalSummary || !request.binding || request.replacesTurnId || request.nativeCommand
      || this.nativeContext.view(session, 'codex', request.binding.nativeSessionId).state === 'unknown') {
      this.nativeContext.invalidate(session)
    }
    try {
      const result = await this.withAccount(provider.info.id, () => provider.runTurn({ ...request, emit: event => {
        if (event.type === 'native-context') {
          if (!internalSummary) this.nativeContext.accept(session, event)
        } else request.emit(event)
      } }))
      if (result.status === 'interrupted' || request.signal.aborted
        || this.nativeContext.view(session, 'codex', result.binding.nativeSessionId).state === 'unknown') {
        this.nativeContext.invalidate(session)
      }
      return result
    } catch (error) {
      this.nativeContext.invalidate(session)
      throw error
    }
  }
  private readonly providers = new Map<ExternalHarnessId, HarnessProvider>()
  readonly autoQuota = new AutoQuota(this.providers, id => {
    const settings = readRemoteBridgeSettings(this.config.remoteSettingsPath)
    return settings.appearance?.refreshOnQuotaHover === true && settings.appearance.showQuota !== false
      && settings.disabled?.[id] !== true
  }, (id, work) => this.withAccount(id, work))
  private readonly extensionPrompts = new Map<string, ExtensionPrompt>()
  private readonly alwaysSharedPrompts = new Map<string, number>()
  private readonly sharedBundles = new Map<string, SharedBundleRegistration>()
  private readonly toolApprovalRules = new Map<string, Set<PluginToolApprovalRule>>()
  private readonly openFileResolvers = new Set<OpenFileResolver>()
  private readonly turnHooks = new Map<string, TurnPromptHook>()
  private readonly pendingSynthetic = new Map<string, PendingSyntheticRequest>()
  private readonly turnExecutions = new WeakMap<Agent['session'], ReturnType<typeof executionSelection>>()

  /** Read the running turn, not a picker change scheduled for the next turn. */
  turnExecutionFor(agent: Agent) {
    return this.turnExecutions.get(agent.session)
  }

  private readonly legacyWakeRemovals = new WeakMap<Agent, UserMessage['id']>()
  private readonly dshAfterTurnRan = new WeakMap<Agent['session'], Map<number, Set<string>>>()
  private readonly dshSyntheticTurns = new WeakMap<Agent['session'], Map<number, PendingSyntheticRequest>>()

  /**
   * Register a declarative turn prompt hook (`appendUserSuffix` and/or `afterTurn`).
   * Hooks run in ascending `order` (default 100) and are isolated so a failing hook
   * never breaks the user's primary turn.
   * @param hook - Hook descriptor with unique stable `id`.
   * @returns Disposer removing this hook registration.
   */
  registerTurnHook(hook: TurnPromptHook): () => void {
    const id = hook.id.trim()
    if (!id || this.turnHooks.has(id)) {
      throw new Error(`Invalid or duplicate turn prompt hook: ${hook.id}`)
    }
    this.turnHooks.set(id, hook)
    return () => {
      if (this.turnHooks.get(id) === hook) this.turnHooks.delete(id)
    }
  }

  private sortedTurnHooks(): readonly TurnPromptHook[] {
    return [...this.turnHooks.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100))
  }

  private async collectUserSuffixes(context: TurnSuffixContext): Promise<string[]> {
    const out: string[] = []
    for (const hook of this.sortedTurnHooks()) {
      if (!hook.appendUserSuffix) continue
      if (context.signal.aborted) break
      try {
        const suffix = await hook.appendUserSuffix(context)
        if (typeof suffix === 'string' && suffix.trim() !== '') {
          out.push(suffix.trim())
        }
      } catch (error: unknown) {
        this.ctx.logger.warn(
          'federated-harness: turn hook "%s" appendUserSuffix failed: %s',
          hook.id,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
    return out
  }

  /**
   * Send a hidden system-authored user prompt into an active DSH session.
   * - `presentation.mode === 'visible'`: hides the prompt; streams Harness output normally into Chat.
   * - `presentation.mode === 'silent'`: hides both prompt and output from Chat; returns result to caller.
   * - `presentation.mode === 'tool-card'`: folds execution into one synthetic tool card (with optional final assistant step).
   */
  async sendHiddenPrompt(agent: Agent, options: SyntheticPromptOptions): Promise<SyntheticTurnResult> {
    options.signal?.throwIfAborted()
    const state = await this.state.read(agent.session)
    if (state.selected.harness === 'dsh' && options.presentation.mode === 'silent') {
      return this.runDshSilentSynthetic(agent, options, options.signal)
    }
    const requestId = crypto.randomUUID()
    const textWithGuardrail = state.selected.harness === 'dsh'
      ? options.prompt + syntheticToolPolicyGuardrail(options.toolPolicy)
      : options.prompt
    return new Promise<SyntheticTurnResult>((resolve, reject) => {
      let settled = false
      const cleanupAbort = () => {
        options.signal?.removeEventListener('abort', onAbort)
      }
      const finishResolve = (result: SyntheticTurnResult) => {
        if (settled) return
        settled = true
        cleanupAbort()
        resolve(result)
      }
      const finishReject = (error: unknown) => {
        if (settled) return
        settled = true
        cleanupAbort()
        reject(error)
      }
      const onAbort = () => {
        const removed = this.pendingSynthetic.delete(requestId)
        if (removed) {
          finishReject(options.signal?.reason ?? new Error('Synthetic prompt aborted'))
        }
      }
      if (options.signal) {
        if (options.signal.aborted) {
          finishReject(options.signal.reason ?? new Error('Synthetic prompt aborted'))
          return
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
      this.pendingSynthetic.set(requestId, {
        id: requestId,
        options,
        resolve: finishResolve,
        reject: finishReject,
      })
      try {
        agent.followup(createUserMessage({
          source: {
            kind: 'federated-synthetic',
            phase: 'prompt',
            requestId,
            form: 'notice',
            summary: options.summary ?? 'Synthetic prompt',
          },
          content: [{ type: 'text', text: textWithGuardrail }],
        }))
      } catch (error: unknown) {
        this.pendingSynthetic.delete(requestId)
        finishReject(error)
      }
    })
  }

  private async runDshSilentSynthetic(
    agent: Agent,
    options: SyntheticPromptOptions,
    parentSignal?: AbortSignal,
  ): Promise<SyntheticTurnResult> {
    const llm = this.ctx.get('llm')
    if (!llm) throw new Error('federated-harness: DSH llm service unavailable for silent synthetic prompt')
    const controller = (agent as Agent & { readonly model?: { current?(): Pick<LlmCallConfig, 'provider' | 'model' | 'reasoningEffort'> | undefined } }).model
    const current = controller?.current?.()
    const derived = agent.session.deriveMessages()
    const lastAssistant = derived.findLast(msg => msg.role === 'assistant')
    const provider = current?.provider ?? (lastAssistant?.role === 'assistant' ? lastAssistant.source.provider : undefined)
    const model = current?.model ?? (lastAssistant?.role === 'assistant' ? lastAssistant.source.model : undefined)
    if (!provider || !model) {
      throw new Error('federated-harness: cannot resolve DSH provider/model for silent synthetic prompt')
    }
    const timeoutController = new AbortController()
    const timeoutMs = options.timeoutMs ?? DEFAULT_SYNTHETIC_TIMEOUT_MS
    const timer = setTimeout(() => timeoutController.abort(new Error(`Synthetic prompt timed out after ${timeoutMs}ms`)), timeoutMs)
    timer.unref?.()
    const signals: AbortSignal[] = [timeoutController.signal]
    if (parentSignal) signals.push(parentSignal)
    if (options.signal && options.signal !== parentSignal) signals.push(options.signal)
    const signal = AbortSignal.any(signals)
    const messages: RequestMessage[] = []
    for (const msg of derived) {
      if (msg.role === 'user') {
        const text = msg.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
        if (text !== '') messages.push({ role: 'user', content: [{ type: 'text', text }] })
      } else if (msg.role === 'assistant') {
        const text = msg.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
        if (text !== '') {
          messages.push(createAssistantMessage({
            content: [{ type: 'text', text }],
            source: { provider: msg.source.provider, model: msg.source.model },
          }))
        }
      }
    }
    messages.push({
      role: 'user',
      content: [{ type: 'text', text: options.prompt + syntheticToolPolicyGuardrail(options.toolPolicy) }],
    })
    let text = ''
    let usage: TokenUsage | undefined
    const syntheticId = `dsh-silent-${crypto.randomUUID()}`
    try {
      for await (const chunk of llm.stream({
        provider,
        model,
        ...(current?.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
        messages,
        signal,
      })) {
        signal.throwIfAborted()
        if (chunk.type === 'text-delta') {
          text += chunk.text
          options.onEvent?.({ type: 'assistant-delta', id: syntheticId, text: chunk.text })
        } else if (chunk.type === 'reasoning-delta') {
          options.onEvent?.({ type: 'assistant-delta', id: syntheticId, text: chunk.text, channel: 'reasoning' })
        } else if (chunk.type === 'usage') {
          usage = chunk.usage
        } else if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
          const msg = chunk.reason.failure.message || chunk.reason.kind
          throw new Error(`Synthetic silent DSH prompt failed: ${msg}`)
        }
      }
      options.onEvent?.({
        type: 'assistant',
        id: syntheticId,
        phase: 'final',
        content: [{ type: 'text', text }],
        model,
        ...(usage === undefined ? {} : { usage }),
      })
      return {
        text,
        harness: 'dsh',
        model,
        stepsConsumed: 0,
        calledTools: [],
        ...(usage === undefined ? {} : { usage }),
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Explicitly declare a capability bundle linking one plugin's DSH tools and
   * system prompt sections so Settings can expose a single unified switch.
   * @param bundle - Stable plugin id, display label, and owned tool/prompt names.
   * @returns Disposer for this registration only.
   */
  registerSharedBundle(bundle: SharedBundleRegistration): () => void {
    const id = bundle.id.trim()
    const label = bundle.label.trim()
    if (!id || !label || this.sharedBundles.has(id)) {
      throw new Error(`Invalid or duplicate shared bundle: ${bundle.id}`)
    }
    const normalized: SharedBundleRegistration = {
      id,
      label,
      ...(bundle.description?.trim() ? { description: bundle.description.trim() } : {}),
      ...(bundle.packageName?.trim() ? { packageName: bundle.packageName.trim() } : {}),
      ...(bundle.tools?.length ? { tools: bundle.tools.map(name => name.trim()).filter(Boolean) } : {}),
      ...(bundle.prompts?.length ? { prompts: bundle.prompts.map(name => name.trim()).filter(Boolean) } : {}),
    }
    this.sharedBundles.set(id, normalized)
    return () => {
      if (this.sharedBundles.get(id) === normalized) this.sharedBundles.delete(id)
    }
  }

  /** @returns Explicitly registered plugin capability bundles. */
  listSharedBundles(): readonly SharedBundleRegistration[] {
    return [...this.sharedBundles.values()]
  }

  /**
   * Register external instructions. Only an explicit alwaysShared registration owns the section switch.
   * @param prompt - Stable section id, display label, brief instructions and optional completion hook.
   * @returns Disposer for this registration only.
   */
  registerExtensionPrompt(prompt: ExtensionPrompt): () => void {
    const validText = typeof prompt.text === 'function' || prompt.text.trim() !== ''
    if (!prompt.id.trim() || !prompt.label.trim() || !validText || this.extensionPrompts.has(prompt.id)) {
      throw new Error(`Invalid or duplicate extension prompt: ${prompt.id}`)
    }
    this.extensionPrompts.set(prompt.id, prompt)
    return () => {
      if (this.extensionPrompts.get(prompt.id) === prompt) this.extensionPrompts.delete(prompt.id)
    }
  }

  /** @returns Active settings entries without model instructions or callbacks. */
  listExtensionPrompts(): { id: string; label: string }[] {
    return [...this.extensionPrompts.values()].map(({ id, label }) => ({ id, label }))
  }

  /** @returns Whether a loaded plugin or Together companion extension owns the named section's enabled state. */
  isAlwaysSharedPrompt(name: string): boolean {
    if ((this.alwaysSharedPrompts.get(name) ?? 0) > 0) return true
    if (this.extensionPrompts.get(name)?.alwaysShared === true) return true
    return this.config.resolveCompanionCapabilities?.().prompts.has(name) === true
  }

  /**
   * Mark native DSH system prompt section names as always-shared while the
   * owning plugin is active, keeping their native per-session rendering (`cwd`, etc.).
   * @param names - Native DSH prompt section names (e.g. `plugin:remote-ssh`).
   * @returns Disposer that removes this registration.
   */
  registerAlwaysSharedPrompts(names: readonly string[]): () => void {
    const normalized = [...new Set(names.map(name => name.trim()).filter(Boolean))]
    if (normalized.length === 0) return () => {}
    for (const name of normalized) {
      this.alwaysSharedPrompts.set(name, (this.alwaysSharedPrompts.get(name) ?? 0) + 1)
    }
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      for (const name of normalized) {
        const next = (this.alwaysSharedPrompts.get(name) ?? 1) - 1
        if (next <= 0) this.alwaysSharedPrompts.delete(name)
        else this.alwaysSharedPrompts.set(name, next)
      }
    }
  }

  /**
   * Register per-tool approval classifiers owned by an external plugin.
   * Deny takes precedence over ask, which takes precedence over allow if
   * multiple rules register for the same tool name.
   * @param rules - Approval classifier entries.
   * @returns Disposer removing every rule in this registration.
   */
  registerToolApprovalRules(rules: readonly PluginToolApprovalRule[]): () => void {
    const registered: { readonly toolName: string; readonly rule: PluginToolApprovalRule }[] = []
    for (const rule of rules) {
      const toolName = rule.toolName.trim()
      if (!toolName || typeof rule.classify !== 'function') continue
      let bucket = this.toolApprovalRules.get(toolName)
      if (bucket === undefined) {
        bucket = new Set()
        this.toolApprovalRules.set(toolName, bucket)
      }
      bucket.add(rule)
      registered.push({ toolName, rule })
    }
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      for (const { toolName, rule } of registered) {
        const bucket = this.toolApprovalRules.get(toolName)
        if (bucket === undefined) continue
        bucket.delete(rule)
        if (bucket.size === 0) this.toolApprovalRules.delete(toolName)
      }
    }
  }

  /** @returns Whether at least one plugin approval classifier is registered for `toolName`. */
  hasToolApprovalRule(toolName: string): boolean {
    const bucket = this.toolApprovalRules.get(toolName)
    return bucket !== undefined && bucket.size > 0
  }

  /**
   * Evaluate registered plugin approval classifiers for one tool call.
   * Returns `undefined` when no classifier applies or none returned a verdict.
   */
  async classifyPluginToolApproval(
    context: PluginToolApprovalContext,
  ): Promise<PluginToolApprovalDecision | undefined> {
    const bucket = this.toolApprovalRules.get(context.toolName)
    if (bucket === undefined || bucket.size === 0) return undefined
    let allowVerdict: PluginToolApprovalDecision | undefined
    let askVerdict: PluginToolApprovalDecision | undefined
    for (const rule of [...bucket]) {
      try {
        const verdict = await rule.classify(context)
        if (verdict === undefined) continue
        if (verdict.decision === 'deny') return verdict
        if (verdict.decision === 'ask') askVerdict ??= verdict
        else if (verdict.decision === 'allow') allowVerdict ??= verdict
      } catch (error: unknown) {
        this.ctx.logger.warn(
          'federated-harness: plugin approval classifier failed for %s: %s',
          context.toolName,
          error instanceof Error ? error.message : String(error),
        )
        askVerdict ??= { decision: 'ask', reason: `Plugin approval classifier error for ${context.toolName}` }
      }
    }
    return askVerdict ?? allowVerdict
  }

  /**
   * Register a custom path/URI resolver for `dsh_open_file`.
   * @param resolver - Function returning a local previewable path or `undefined` to pass.
   * @returns Disposer removing this resolver.
   */
  registerOpenFileResolver(resolver: OpenFileResolver): () => void {
    this.openFileResolvers.add(resolver)
    return () => {
      this.openFileResolvers.delete(resolver)
    }
  }

  /**
   * Resolve a `dsh_open_file` path through registered plugin URI resolvers.
   * If no resolver matches, returns `path` unchanged.
   */
  async resolveOpenFilePath(
    path: string,
    sessionId: string,
    cwd: string | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    if (this.openFileResolvers.size === 0) return path
    const context: OpenFileResolveContext = {
      path,
      sessionId,
      cwd,
      ...(signal === undefined ? {} : { signal }),
    }
    for (const resolver of [...this.openFileResolvers]) {
      const resolved = await resolver(context)
      if (typeof resolved === 'string' && resolved.trim().length > 0) {
        return resolved.trim()
      }
    }
    return path
  }

  /** Overlay live external instructions on the native catalog without caching plugin state.
   * @param catalog Native DSH sections, which may be cached or unavailable.
   * @returns One row per section with the appropriate preview for each engine.
   */
  extensionPromptCatalog(catalog: DshPromptCatalog): DshPromptCatalog {
    const sections = new Map(catalog.sections.map(row => [
      row.name,
      this.isAlwaysSharedPrompt(row.name) ? { ...row, alwaysShared: true } : row,
    ]))
    for (const prompt of this.extensionPrompts.values()) {
      const { id } = prompt
      const resolved = resolveExtensionPromptText(prompt)
      const native = sections.get(id) ?? { name: id, text: '', chars: 0, category: 'plugin' as const, index: sections.size }
      const managed = this.isAlwaysSharedPrompt(id)
      sections.set(id, { ...native, externalText: resolved, alwaysShared: managed })
    }
    return { ...catalog, sections: [...sections.values()] }
  }

  private async externalSections(agent: Agent, selections: DshPromptSelections | undefined, harness: ExternalHarnessId) {
    const sections = await this.config.collectDshSections?.(agent, selections, harness, this.extensionPrompts) ?? []
    const texts = new Set(sections.map(text => text.trim()).filter(Boolean))
    for (const prompt of this.extensionPrompts.values()) {
      if (this.isAlwaysSharedPrompt(prompt.id) || resolveDshSectionState(selections, harness, prompt.id).enabled) {
        const resolved = resolveExtensionPromptText(prompt)
        if (resolved !== '') texts.add(resolved)
      }
    }
    return [...texts]
  }

  private readonly alwaysSharedTools = new Set<{
    readonly tools: ReadonlySet<string>
    readonly when?: (agent: Agent) => boolean
  }>()

  /**
   * Register DSH tool names to be automatically shared (always available) to external
   * harnesses while the owning plugin is active. Returns a disposer to unregister them.
   * @param tools - Bare DSH tool names as registered in `ctx.tools`.
   * @param options - Optional per-agent predicate for turn-level filtering.
   * @returns Disposer that removes this registration.
   */
  registerAlwaysSharedTools(
    tools: readonly string[],
    options?: AlwaysSharedToolsOptions,
  ): () => void {
    const normalized = new Set(tools.map(name => name.trim()).filter(Boolean))
    if (normalized.size === 0) return () => {}
    const entry = options?.when === undefined
      ? { tools: normalized }
      : { tools: normalized, when: options.when }
    this.alwaysSharedTools.add(entry)
    return () => {
      this.alwaysSharedTools.delete(entry)
    }
  }

  /**
   * List extension-registered always-shared DSH tool names.
   * Without `agent`, returns every registered tool (for the Settings catalog);
   * with `agent`, evaluates each registration's optional `when` predicate.
   * @param agent - Optional executing Agent for turn-level filtering.
   * @returns Deduplicated bare DSH tool names.
   */
  listAlwaysSharedTools(agent?: Agent): readonly string[] {
    const names = new Set<string>()
    const explicitlyRegistered = new Set<string>()
    for (const entry of this.alwaysSharedTools) {
      for (const name of entry.tools) explicitlyRegistered.add(name)
      if (agent !== undefined && entry.when !== undefined) {
        try {
          if (!entry.when(agent)) continue
        } catch (error: unknown) {
          this.ctx.logger.debug('federated-harness: always-shared tool predicate failed: %s', String(error))
          continue
        }
      }
      for (const name of entry.tools) names.add(name)
    }
    const companionTools = this.config.resolveCompanionCapabilities?.().tools
    if (companionTools !== undefined) {
      for (const name of companionTools) {
        if (name === SIDE_TOOL || explicitlyRegistered.has(name)) continue
        names.add(name)
      }
    }
    return [...names]
  }

  /**
   * Check whether a DSH tool is currently registered as always-shared.
   * @param toolName - Bare DSH tool name.
   * @param agent - Optional executing Agent for predicate evaluation.
   * @returns True when an active registration admits this tool.
   */
  isAlwaysSharedTool(toolName: string, agent?: Agent): boolean {
    let explicitlyRegistered = false
    for (const entry of this.alwaysSharedTools) {
      if (!entry.tools.has(toolName)) continue
      explicitlyRegistered = true
      if (agent === undefined || entry.when === undefined) return true
      try {
        if (entry.when(agent)) return true
      } catch (error: unknown) {
        this.ctx.logger.debug('federated-harness: always-shared tool predicate failed: %s', String(error))
      }
    }
    if (explicitlyRegistered || toolName === SIDE_TOOL) return false
    return this.config.resolveCompanionCapabilities?.().tools.has(toolName) === true
  }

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
  private readonly nativeContext = new NativeContextStore()
  private nativeCompaction: NativeHandoffCompaction | undefined
  private manualCompaction: NativeHandoffCompaction | undefined
  private directory: NativeCommandDirectory | undefined
  private readonly disposedAgents = new WeakSet<Agent>()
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

  /** Discard metadata from a superseded CLI or account without changing the conversation. */
  invalidateCommandPreviews(harness: ExternalHarnessId): void {
    this.directory?.invalidatePreviews(harness)
  }

  /** @returns Registered aliases for the selected workspace and engine, without starting a turn. */
  async discoverCommands(sessionId: string, expected: string): Promise<CommandDiscovery | null> {
    const agent = this.liveAgents?.get(SessionId(sessionId))
    const cwd = agent?.session.header.cwd
    const directory = this.directory
    if (!agent || !cwd || !directory || isFederatedMember(agent.session) || isIsolatedAgent(agent)) return null
    const state = await this.state.read(agent.session)
    const harness = state.selected.harness
    if (this.disposedAgents.has(agent) || harness === 'dsh' || harness !== expected) return null
    const provider = this.providers.get(harness)
    const list = provider?.listCommands?.bind(provider)
    if (!list) return null
    // Check the external profile before reusing a preview, not just before launching a new probe.
    return this.withAccount(harness, async () => {
      if (await this.state.read(agent.session) !== state || this.directory !== directory
        || this.liveAgents?.get(agent.session.id) !== agent || this.providers.get(harness) !== provider) return null
      return directory.discover(agent, state, signal => list(cwd, signal))
    })
  }

  /** Resolve the workspace from the retained session, never from a client-supplied path. */
  async nativeSkills(sessionId: string) {
    const agent = this.liveAgents?.get(SessionId(sessionId))
    if (!agent || !agent.session.header.cwd || isFederatedMember(agent.session) || this.disposedAgents.has(agent)) return []
    const { selected: { harness } } = await this.state.read(agent.session)
    if (harness === 'dsh') return []
    const provider = this.providers.get(harness)
    const list = provider?.listSkills?.bind(provider)
    if (!list) return []
    const cwd = agent.session.header.cwd
    return this.withAccount(harness, async () => {
      const skills = await list(cwd)
      if (this.disposedAgents.has(agent) || this.liveAgents?.get(agent.session.id) !== agent || this.providers.get(harness) !== provider
        || (await this.state.read(agent.session)).selected.harness !== harness) return []
      return skills
    })
  }

  /**
   * Silently select a Harness/model/effort via Remote RPC without logging a
   * `/harness` command row into the chat transcript.
   */
  async selectByRemote(sessionId: string, rawInput: string): Promise<HarnessSelection> {
    const parsed = parseSelection(rawInput)
    if (parsed.kind === 'error') throw new Error(parsed.message)
    if (parsed.kind === 'show') throw new Error('federated-harness: selectHarness requires a Harness target')
    const id = SessionId(sessionId)
    let agent = this.liveAgents?.get(id)
    if (agent === undefined || this.disposedAgents.has(agent)) {
      const controller = (this.ctx as unknown as {
        get?(name: string): unknown
      }).get?.('sessionController') as {
        resolveAgent?(target: SessionId): Promise<{ readonly agent: Agent } | { readonly error: { readonly message: string } }>
      } | undefined
      const resolved = await controller?.resolveAgent?.(id)
      if (resolved !== undefined && 'agent' in resolved) {
        agent = resolved.agent
      } else if (resolved !== undefined && 'error' in resolved) {
        throw new Error(resolved.error.message)
      }
    }
    if (agent === undefined || this.disposedAgents.has(agent)) {
      throw new Error(`federated-harness: session "${sessionId}" is unavailable`)
    }
    const mode = parsed.mode ?? (await this.state.read(agent.session)).selected.mode
    const state = await this.select(
      agent, parsed.harness, mode, parsed.model, parsed.resetModel, parsed.effort, parsed.resetEffort,
    )
    if (!isFederatedMember(agent.session)) {
      this.recordLastSelection(state.selected, parsed.mode !== undefined && parsed.mode === state.selected.mode)
    }
    return state.selected
  }

  /** Read the live thread observation without activating a cold Agent. */
  async readNativeContext(sessionId: string): Promise<NativeContextView> {
    const agent = this.liveAgents?.get(SessionId(sessionId))
    if (!agent || this.disposedAgents.has(agent) || isFederatedMember(agent.session)) return { state: 'unknown' }
    const state = await this.state.read(agent.session)
    if (state.selected.harness !== 'codex' || this.disposedAgents.has(agent)
      || this.liveAgents?.get(agent.session.id) !== agent) return { state: 'unknown' }
    const binding = currentThread(state, 'codex', Number(agent.session.seq))
    return this.nativeContext.view(agent.session, 'codex', binding?.nativeSessionId)
  }

  /**
   * Read the authoritative Harness selection for one Session (from the live
   * sidecar when active, or from persisted sidecar storage without waking a
   * cold Agent).
   */
  async readSelectionByRemote(sessionId: string): Promise<HarnessSelection | null> {
    const id = SessionId(sessionId)
    const live = this.liveAgents?.get(id)
    if (live !== undefined && !this.disposedAgents.has(live)) {
      return (await this.state.read(live.session)).selected
    }
    const attached = (this.ctx as unknown as {
      get?(name: string): unknown
    }).get?.('sessions') as { get?(target: SessionId): Agent['session'] | undefined } | undefined
    const session = attached?.get?.(id)
    if (session !== undefined) {
      return (await this.state.read(session)).selected
    }
    const controller = (this.ctx as unknown as {
      get?(name: string): unknown
    }).get?.('sessionController') as {
      inspect?(target: SessionId): Promise<{ readonly header?: { readonly cwd?: string } }>
    } | undefined
    try {
      const inspected = await controller?.inspect?.(id)
      const cwd = inspected?.header?.cwd
      if (cwd === undefined) return null
      return readPersistedSelection(cwd, this.config.handoffRoot ?? DEFAULT_HANDOFF_ROOT, id) ?? null
    } catch {
      return null
    }
  }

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
    const agent = this.liveAgents?.get(SessionId(sessionId))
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

  private readonly ephemeralEffortSessions = new WeakSet<Agent['session']>()

  /** Whether global per-model effort persistence is suppressed for this session. */
  usesEphemeralEffort(session: Agent['session']): boolean {
    return this.ephemeralEffortSessions.has(session)
  }

  /** Run a worker selection/turn without overwriting global per-model effort preferences. */
  async withEphemeralEffort<T>(session: Agent['session'], run: () => Promise<T>): Promise<T> {
    if (this.ephemeralEffortSessions.has(session)) throw new Error('Worker selection already in use')
    this.ephemeralEffortSessions.add(session)
    try { return await run() } finally { this.ephemeralEffortSessions.delete(session) }
  }

  /** Query Side Chat sharing; only its explicit enable action persists a change. */
  sideChatV1(enable = false) {
    if (!sideContext(this.ctx)) return undefined
    const settings = readRemoteBridgeSettings(this.config.remoteSettingsPath)
    if (enable) writeRemoteBridgeSettings({ ...settings, sharedTools: { ...settings.sharedTools, [SIDE_TOOL]: true } }, this.config.remoteSettingsPath)
    return {
      toolShared: enable || sideToolEnabled(this.ctx, settings),
      explicitlyDisabled: !enable && settings.sharedTools?.[SIDE_TOOL] === false,
      promptSectionShared: settings.dshPromptSections?.shared?.['side-chat:assistant'] === true,
    }
  }

  constructor(ctx: Context, private readonly config: FederatedHarnessRuntimeConfig) {
    super(ctx, 'federatedHarness')
    this.catalog = config.catalog
    ctx.effect(() => this.autoQuota.start(), 'federated-harness: automatic quota refresh')
    ctx.inject(['agents'], scope => {
      const agents = scope.agents
      this.liveAgents = agents
      scope.effect(() => () => { if (this.liveAgents === agents) this.liveAgents = undefined })
    })
    ctx.isolate('compaction').inject(nativeHandoffInject(), (scope) => {
      const engine = new NativeHandoffCompaction(scope)
      this.nativeCompaction = engine
      scope.effect(() => () => {
        if (this.nativeCompaction === engine) this.nativeCompaction = undefined
      })
    })
    // Manual checkpoints require the SessionStore on the engine's own context.
    ctx.isolate('compaction').inject(nativeHandoffInject({ manual: true }), scope => {
      const engine = new NativeHandoffCompaction(scope)
      this.manualCompaction = engine
      scope.effect(() => () => {
        if (this.manualCompaction === engine) this.manualCompaction = undefined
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
        throw createLlmError('Together: the selected Harness owns context for this turn', 'TOGETHER_COMPACTION_SKIPPED')
      })()
    }, { global: true, prepend: true })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/end') {
        this.turnExecutions.delete(session)
        this.handoffCompactionGuards.delete(session.id)
        this.dshAfterTurnRan.get(session)?.delete(event.data.turn)
        const pendingMap = this.dshSyntheticTurns.get(session)
        const pending = pendingMap?.get(event.data.turn)
        if (pending) {
          pendingMap?.delete(event.data.turn)
          this.settleDshSyntheticTurn(session, event.data.turn, event.data.reason, pending)
        }
      }
    })
    ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
      if (isIsolatedAgent(agent) || isFederatedMember(agent.session)) return
      if (this.turnHooks.size === 0 || signal.aborted) return
      const state = await this.state.read(agent.session)
      if (state.selected.harness !== 'dsh') return
      if (this.dshSyntheticTurns.get(agent.session)?.has(turn)) return
      if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.some(m => m.source.kind === 'user')) return
      await this.runDshAfterTurnHooks(agent, turn, signal)
    })
    ctx.effect(() => () => {
      if (this.toolRequestPoller !== undefined) clearInterval(this.toolRequestPoller)
      this.toolRequestPoller = undefined
    }, 'federated-harness: shared tool request poller')
    ctx.effect(() => ctx.on('agent/created', async ({ agent, signal }) => {
      if (isIsolatedAgent(agent)) return
      try {
        const cleared = clearInheritedForkInbox(agent)
        if (cleared > 0) {
          this.ctx.logger.debug('federated-harness: cleared %d inherited fork inbox item(s) for %s', cleared, agent.session.id)
        }
      } catch (error: unknown) {
        this.ctx.logger.debug('federated-harness: inherited fork inbox cleanup failed: %s', String(error))
      }
      try {
        if (agent.session.header.parentSession === undefined) {
          const teamMode = readRemoteBridgeSettings(this.config.remoteSettingsPath).agentTeamMode ?? DEFAULT_AGENT_TEAM_MODE
          await syncAgentTeamMode(this.ctx as unknown as ServiceLookup, agent, teamMode)
        }
        const initial = await this.state.read(agent.session)
        this.syncCommands(agent, initial)
        if (initial.selected.harness === 'dsh') {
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
      if (this.legacyWakeRemovals.get(agent) === message.id) return
      const source = message.source
      if (agent.status !== 'idle' || source.kind !== 'federated-background' || source.continuation === undefined
        || source.harness === 'dsh') return
      const provider = this.providers.get(source.harness)
      if (!provider?.hasContinuation?.(agent.session.id, source.continuation)) return
      void provider.closeSession?.(agent.session.id)
        .catch(error => this.ctx.logger.warn('federated-harness: discarded background wake cleanup failed: %s', String(error)))
    }, { global: true })
    ctx.on('agent/disposed', async ({ agent }) => {
      this.disposedAgents.add(agent)
      this.directory?.clear(agent)
      await Promise.all([...this.providers.values()].map(provider => provider.closeSession?.(agent.session.id)))
        .catch(error => this.ctx.logger.warn('federated-harness: session cleanup failed: %s', String(error)))
    }, { global: true })
    ctx.inject(['commands'], (commandCtx) => {
      const directory = new NativeCommandDirectory(commandCtx, agent => this.state.read(agent.session),
        (invocation, thread) => this.compactCommand(invocation, thread))
      this.directory = directory
      commandCtx.effect(() => () => { if (this.directory === directory) this.directory = undefined })
      commandCtx.commands.register({
        name: 'hcompact', description: 'Together · 压缩当前会话 / Compact the current conversation',
        input: { hint: '[auto|summary|notes|minimal|native|status|cancel]' },
        handler: invocation => this.compactCommand(invocation),
      })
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

  private syncCommands(agent: Agent, state: FederatedSessionState): void {
    if (this.disposedAgents.has(agent) || isFederatedMember(agent.session)) return
    const harness = state.selected.harness
    if (harness === 'dsh' || !this.providers.has(harness)) return this.directory?.clear(agent)
    this.directory?.sync(agent, state, this.providers.get(harness)?.compactThread !== undefined)
  }

  private async updateCommands(agent: Agent, harness: ExternalHarnessId, thread: string, commands: readonly NativeCommand[]): Promise<void> {
    const before = await this.state.read(agent.session)
    if (this.disposedAgents.has(agent)) return
    const binding = before.bindings[harness]
    if (binding?.nativeSessionId !== thread || JSON.stringify(binding.commands) === JSON.stringify(commands)) return
    const state = await this.state.update(agent.session, current => {
      const previous = current.bindings[harness]
      if (previous?.nativeSessionId !== thread) return current
      return { ...current, bindings: { ...current.bindings, [harness]: { ...previous, commands } } }
    })
    this.syncCommands(agent, state)
  }

  private async compactCommand(invocation: CommandInvocation, nativeThread?: string): Promise<CommandResult> {
    const { agent, signal, commandId } = invocation
    const arg = invocation.rawInput.trim()
    const mode = nativeThread ? 'native' : arg || 'auto'
    const error = (text: string): CommandResult => ({ kind: 'error', text })
    if (nativeThread && arg) return error('Usage: /codex-compact')
    if (!isCompactMode(mode) && mode !== 'native' && mode !== 'status' && mode !== 'cancel') {
      return error('Usage: /hcompact [auto|summary|notes|minimal|native|status|cancel]')
    }
    if (isFederatedMember(agent.session)) return error('Compact the parent conversation instead.')
    try {
      const state = await this.state.read(agent.session)
      signal.throwIfAborted()
      const harness = state.selected.harness
      if (mode === 'status') {
        const plan = state.pendingCompaction
          ? `${harness} · ${state.pendingCompaction.mode}: 下一条用户消息将开启新线程。` : `${harness} · 没有待执行的压缩。`
        const binding = harness === 'dsh' ? undefined : currentThread(state, harness, Number(agent.session.seq))
        return { kind: 'success', text: plan + (harness === 'codex'
          ? `\n${nativeContextStatus(this.nativeContext.view(agent.session, harness, binding?.nativeSessionId))}` : '') }
      }
      if (agent.status !== 'idle') return error('请等待当前会话空闲后再压缩。')
      if (mode === 'cancel' && !state.pendingCompaction) return { kind: 'success', text: '没有待执行的压缩。' }
      if (mode !== 'cancel' && !agent.session.deriveMessages().length) return { kind: 'success', text: '还没有可压缩的对话。' }
      if (harness === 'dsh') {
        if (!isCompactMode(mode)) return error('DSH 支持 auto、summary、notes 和 minimal。')
        let result
        if (mode === 'notes' || mode === 'minimal') {
          const custom = this.manualCompaction
          const cwd = agent.session.header.cwd
          if (!cwd || !custom) return error('笔记和精简模式需要工作区和会话存储。')
          const limits = this.resolveHandoffLimits()
          const budget = await custom.checkpointBudget(agent, undefined, [], limits.summaryBudgetTokens, signal)
          result = await custom.manual(agent, budget, async () => (await this.prepareHandoff({
            agent, turn: 0, firstStep: 1, parentSignal: signal, state, target: 'dsh', currentMessages: [],
            limits: { ...limits, summaryBudgetTokens: budget }, requestedMode: mode,
            directory: this.state.handoffDirectoryFor(cwd, agent.session.id), workspaceCwd: cwd,
            emitFrame: () => {}, nextRevision: () => 0, contextTool: false, recordCard: false,
          })).envelope, signal, commandId)
        } else {
          const engine = agent.ctx.get('compaction')
          if (!engine) return error('当前 DSH 未启用压缩服务。')
          result = await engine.compactNow(agent, signal, commandId)
        }
        if (!result) return { kind: 'success', text: '还没有可压缩的历史。' }
        return { kind: 'success', text: `DSH · ${mode}：已压缩 ${result.shadowedSeqs.length} 条历史。`, sourceEventSeq: result.summarySeq }
      }
      const cwd = agent.session.header.cwd
      const provider = this.providers.get(harness)
      if (!cwd || !provider) return error('当前 Harness 或工作区不可用。')
      return await agent.runMaintenance(async maintenance => {
        const operation = AbortSignal.any([signal, maintenance])
        operation.throwIfAborted()
        if (mode === 'native') {
          const binding = currentThread(await this.state.read(agent.session), harness, Number(agent.session.seq))
          if (!binding || (nativeThread && binding.nativeSessionId !== nativeThread) || !provider.compactThread) {
            return error('当前没有可原地压缩的线程。可用 /hcompact auto 安排换新。')
          }
          if (harness === 'codex') {
            this.nativeContext.invalidate(agent.session)
          }
          await this.withAccount(harness, () => provider.compactThread!(binding.nativeSessionId, cwd, operation))
          if (harness === 'codex') {
            this.nativeContext.accept(agent.session, { type: 'native-context', threadId: binding.nativeSessionId, state: 'compacted' })
          }
          return { kind: 'success' as const, text: `${harness} · 已在原线程完成压缩。` }
        }
        const next = await this.state.update(agent.session, current => {
          operation.throwIfAborted()
          if (current.selected.harness !== harness) throw new Error('Harness 已切换，请重新选择。')
          const updatedAt = new Date().toISOString()
          return mode === 'cancel' ? { ...clearCompaction(current), updatedAt }
            : { ...current, updatedAt, pendingCompaction: { harness, mode } }
        })
        this.syncCommands(agent, next)
        return { kind: 'success' as const, text: mode === 'cancel' ? '已取消待执行的压缩。'
          : `${harness} · ${mode}：已安排压缩。下一条用户消息将通过交接开启新线程，原对话记录保留。` }
      })
    } catch (cause) {
      return error(signal.aborted ? '已取消压缩。' : cause instanceof Error ? cause.message : String(cause))
    }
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
          this.invalidateCommandPreviews(provider.info.id)
          this.providers.delete(provider.info.id)
          this.autoQuota.forget(provider.info.id)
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
   * @param harness Worker adapter, independent of model availability.
   * @returns Whether the adapter enforces Plan. Native DSH also needs the agent's plan service.
   */
  supportsWorkerPlan(harness: HarnessId): boolean {
    if (harness === 'dsh') return true
    const plan = this.provider(harness)?.info.capabilities.find(capability => capability.id === 'plan')
    return plan?.availability === 'native' || plan?.availability === 'bridged'
  }

  /** Read the live routing choice without changing plan mode or user settings. */
  async sessionSelection(agent: Agent): Promise<HarnessSelection> {
    return (await this.state.read(agent.session)).selected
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
    if (mode === 'plan' && !this.supportsWorkerPlan(harness)) {
      const name = harness === 'dsh' ? 'DSH' : this.provider(harness)?.info.name ?? harness
      throw new Error(`${name} does not support DSH plan mode. Choose a plan-capable Harness; the request was not executed.`)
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
    if (!sameHarness && (current.selected.harness === 'codex' || harness === 'codex')) {
      this.nativeContext.invalidate(agent.session)
    }
    if (effort !== undefined && !this.usesEphemeralEffort(agent.session) && selected.selected.harness !== 'dsh' && selected.selected.model !== undefined && selected.selected.effort !== undefined) {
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
    this.syncCommands(agent, selected)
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
  private interaction(
    agent: Agent,
    harness: ExternalHarnessId,
    callIdFor: (nativeId: string) => ToolCallId | undefined,
    memberWithoutApproval = false,
  ): HarnessInteractionBridge {
    return {
      approve: async (input) => {
        const current = this.permission(agent.session)
        if (current.sandbox === 'danger-full-access' && current.approval === 'never') return true
        if (memberWithoutApproval) return false
        // The provider already published this call from its own item stream
        // before it asked. Publishing it again here is what let one native call
        // reach the projector twice, and a replay that landed after the call
        // settled held every later fact back.
        const approval = this.ctx.get('approval')
        if (approval === undefined) return false
        const callId = callIdFor(input.nativeCallId)
        const reason = formatApprovalReason({
          locale: resolveApprovalLocale(this.ctx),
          harness,
          toolName: input.toolName,
          arguments: input.arguments,
          ...(input.reason === undefined ? {} : { rawReason: input.reason }),
        })
        const outcome = await approval.request(productApproval({
          agent,
          toolName: input.toolName,
          ...(callId === undefined ? {} : { callId }),
          reason,
          signal: input.signal,
        }, { bridgeRead: input.bridgeRead, action: actionText(input.arguments, Infinity), onApprovalError: input.onApprovalError }))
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
   * Give a seeded Codex fork its own native thread copied through the completed
   * turn that closes its inherited prefix. An inexact cut or a refused fork
   * returns undefined so the caller keeps the handoff fallback.
   */
  private async forkInheritedCodex(
    session: Agent['session'],
    provider: HarnessProvider,
    model: string | undefined,
    cwd: string,
    signal: AbortSignal,
  ): Promise<HarnessBinding | undefined> {
    if (provider.forkThread === undefined) return undefined
    const item = codexForkSeedItem(session)
    if (item === undefined || item !== lastProjectedNativeItem(session, 'codex')) return undefined
    const parent = await this.state.codexInheritedFork(session, item)
    if (parent === undefined) return undefined
    try {
      const forked = await provider.forkThread(parent.threadId, parent.lastTurnId, cwd, signal, model)
      this.ctx.logger.info(
        'federated-harness: fork session %s created native Codex thread %s from %s at turn %s',
        String(session.id), forked.nativeSessionId, parent.threadId, parent.lastTurnId,
      )
      return { ...forked, projectedEvents: Number(session.seq) }
    } catch (error: unknown) {
      if (signal.aborted) throw error
      this.ctx.logger.warn(
        'federated-harness: native Codex fork for session %s failed (%s); falling back to a handoff',
        String(session.id), error instanceof Error ? error.message : String(error),
      )
      return undefined
    }
  }

  /**
   * Give a seeded Claude Code fork its own native session sliced inclusively
   * through the transcript message UUID closing its inherited prefix. Parent
   * transcripts stay untouched; any inexact cut or SDK failure returns
   * undefined so the caller falls back to a handoff.
   */
  private async forkInheritedClaude(
    session: Agent['session'],
    provider: HarnessProvider,
    model: string | undefined,
    cwd: string,
    signal: AbortSignal,
  ): Promise<HarnessBinding | undefined> {
    if (provider.forkThread === undefined) return undefined
    const upToMessageId = claudeForkSeedItem(session)
    if (upToMessageId === undefined || upToMessageId !== lastProjectedNativeItem(session, 'claude')) return undefined
    const candidates = await this.state.claudeInheritedForkCandidates(session)
    if (candidates.length === 0) return undefined
    let lastError: unknown
    for (const parentSessionId of candidates) {
      try {
        const forked = await provider.forkThread(parentSessionId, upToMessageId, cwd, signal, model)
        this.ctx.logger.info(
          'federated-harness: fork session %s created native Claude session %s from %s at message %s',
          String(session.id), forked.nativeSessionId, parentSessionId, upToMessageId,
        )
        return { ...forked, projectedEvents: Number(session.seq) }
      } catch (error: unknown) {
        if (signal.aborted) throw error
        lastError = error
      }
    }
    this.ctx.logger.warn(
      'federated-harness: native Claude fork for session %s failed (%s); falling back to a handoff',
      String(session.id), lastError instanceof Error ? lastError.message : String(lastError),
    )
    return undefined
  }

  /**
   * Give a seeded ACP fork an independent native session when the fork lands
   * cleanly at the parent's current tail and the ACP agent advertises
   * `session/fork`. Mid-history cuts or unsupported agents fall back to handoff.
   */
  private async forkInheritedAcp(
    session: Agent['session'],
    harness: ExternalHarnessId,
    provider: HarnessProvider,
    model: string | undefined,
    cwd: string,
    signal: AbortSignal,
  ): Promise<HarnessBinding | undefined> {
    if (provider.forkThread === undefined) return undefined
    const parentBinding = await this.state.parentBinding(session, harness)
    if (parentBinding?.projectedEvents === undefined) return undefined
    if (!acpTailForkReady(session, harness, parentBinding.projectedEvents)) return undefined
    try {
      const forked = await provider.forkThread(parentBinding.nativeSessionId, '', cwd, signal, model)
      this.ctx.logger.info(
        'federated-harness: fork session %s created native %s ACP session %s from %s',
        String(session.id), harness, forked.nativeSessionId, parentBinding.nativeSessionId,
      )
      return { ...forked, projectedEvents: Number(session.seq) }
    } catch (error: unknown) {
      if (signal.aborted) throw error
      this.ctx.logger.warn(
        'federated-harness: native %s ACP fork for session %s failed (%s); falling back to a handoff',
        harness, String(session.id), error instanceof Error ? error.message : String(error),
      )
      return undefined
    }
  }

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
    if (isIsolatedAgent(payload.agent) || isFederatedMember(payload.agent.session)) return next()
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
    const incoming = payload.messages.find(message => message.source.kind === 'federated-command')
    const command = incoming?.source.kind === 'federated-command' ? incoming.source : undefined
    const coreEdit = this.ctx.get('messageEdit')?.pending(payload.agent.session) !== undefined
    if (command) {
      const text = incoming ? userMessageText([incoming]) : ''
      if (coreEdit || payload.messages.length !== 1
        || !this.directory?.accepts(payload.agent, state, command.harness, command.session, command.name)
        || !(text === `/${command.name}` || (text.startsWith(`/${command.name}`) && /\s/u.test(text[command.name.length + 1] ?? '')))) {
        throw new Error('This native command no longer belongs to the active thread. Pick it again.')
      }
    }
    const permission = this.permission(payload.agent.session)
    // Older versions dropped lastRunHarness before the first native request,
    // and seeded forks (e.g. Message Rewind) start with an empty sidecar.
    // Only visible assistant output establishes which harness actually served
    // the latest turn — recover it for both native and external targets so
    // same-harness rewinds never misattribute the route to DSH or trigger a
    // bogus DSH summarization turn.
    if (state.lastRunHarness === undefined) {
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
    if (command && (!decision.messages.some(message => message.id === incoming?.id)
      || decision.messages.some(message => message.source.kind === 'user') || continuation !== undefined)) {
      throw new Error('Native commands must run separately from other inputs.')
    }
    const syntheticMessage = decision.messages.find(message =>
      message.source.kind === 'federated-synthetic' && message.source.phase === 'prompt')
    const syntheticRequestId = syntheticMessage?.source.kind === 'federated-synthetic'
      ? syntheticMessage.source.requestId
      : undefined
    const pendingSynthetic = syntheticRequestId !== undefined
      ? this.pendingSynthetic.get(syntheticRequestId)
      : undefined
    if (syntheticRequestId !== undefined && pendingSynthetic !== undefined) {
      this.pendingSynthetic.delete(syntheticRequestId)
    }
    const execution = executionSelection(state.selected, payload.modelSelection ?? (harness === 'dsh' ? nativeModelSelection(payload.agent) : undefined))
    if (payload.step === 1) this.turnExecutions.set(payload.agent.session, execution)
    if (payload.step === 1 && !this.usesEphemeralEffort(payload.agent.session)) this.recordModelEffort(state.selected)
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
      if (pendingSynthetic !== undefined) {
        let map = this.dshSyntheticTurns.get(payload.agent.session)
        if (map === undefined) {
          map = new Map()
          this.dshSyntheticTurns.set(payload.agent.session, map)
        }
        map.set(payload.turn, pendingSynthetic)
        return decision
      }
      const modelDiscovery = this.isAlwaysSharedTool(HARNESS_MODELS_TOOL, payload.agent)
      const humanInput = decision.messages.some(message => message.source.kind === 'user')
      if (
        payload.step === 1
        && (modelDiscovery || (humanInput && this.turnHooks.size > 0))
        && !command
        && !decision.messages.some(message => message.source.kind === 'federated-background')
        && !decision.messages.some(message => message.source.kind === 'federated-synthetic')
      ) {
        const suffixes = humanInput ? await this.collectUserSuffixes({
          agent: payload.agent,
          session: payload.agent.session,
          harness: 'dsh',
          turn: payload.turn,
          userText: userMessageText(decision.messages),
          signal: payload.signal,
        }) : []
        if (modelDiscovery) {
          const visible = isHarnessModelsTool(harnessModelsDefinition(this.ctx, payload.agent))
          suffixes.push(executionReminder(execution, visible ? HARNESS_MODELS_TOOL : undefined))
        }
        if (suffixes.length > 0 && !payload.signal.aborted) {
          return {
            ...decision,
            messages: [
              ...decision.messages,
              createUserMessage({
                source: {
                  kind: 'federated-synthetic',
                  phase: 'suffix',
                  form: 'notice',
                  summary: 'Turn prompt hook',
                },
                content: [{ type: 'text', text: suffixes.join('\n\n') }],
              }),
            ],
          }
        }
      }
      return decision
    }
    if (pendingSynthetic !== undefined) {
      try {
        returnSyntheticNotices(payload, decision.messages)
      } catch (error) {
        pendingSynthetic.reject(error)
        throw error
      }
    }
    for (const [id, other] of this.providers) {
      if (id !== harness) await other.closeSession?.(payload.agent.session.id)
    }
    const provider = this.providers.get(harness)
    if (provider === undefined) {
      const error = new Error(`federated-harness: selected Harness "${harness}" is not enabled`)
      if (pendingSynthetic !== undefined) {
        pendingSynthetic.reject(error)
        return { kind: 'reject' }
      }
      throw error
    }
    const cwd = payload.agent.session.header.cwd
    if (cwd === undefined) {
      const error = new Error('federated-harness: external Harness turns require a Session workspace')
      if (pendingSynthetic !== undefined) {
        pendingSynthetic.reject(error)
        return { kind: 'reject' }
      }
      throw error
    }
    if (pendingSynthetic !== undefined) {
      return this.executeExternalSyntheticRequest({
        payload,
        state,
        harness,
        provider,
        cwd,
        permission,
        pending: pendingSynthetic,
      })
    }
    const loggedMessages = decision.messages.map(originalReferenceMessage)
    const modelMessages = decision.messages.map(message => this.modelInput(message))
    // A seeded fork inherits its parent's transcript but no sidecar, so it has
    // no native binding of its own. Codex forks a new thread at the completed
    // turn closing the prefix; Claude forks an independent session through the
    // closing transcript UUID; ACP forks at an exact tail when the agent
    // advertises `session/fork`. Providers without `forkThread` fall back to
    // the legacy exact-tail reuse path when safe; anything inexact hands off,
    // as an empty binding must not be read as "the product never saw this
    // conversation".
    if (state.bindings[harness] === undefined && payload.agent.session.header.isSeeded) {
      if (harness === 'codex') {
        const forked = await this.forkInheritedCodex(
          payload.agent.session, provider, state.selected.model, cwd, payload.signal)
        if (forked !== undefined) state = await this.state.adoptBinding(payload.agent.session, harness, forked)
      } else if (harness === 'claude' && provider.forkThread !== undefined) {
        const forked = await this.forkInheritedClaude(
          payload.agent.session, provider, state.selected.model, cwd, payload.signal)
        if (forked !== undefined) state = await this.state.adoptBinding(payload.agent.session, harness, forked)
      } else if (isAcpHarness(harness) && provider.forkThread !== undefined) {
        const forked = await this.forkInheritedAcp(
          payload.agent.session, harness, provider, state.selected.model, cwd, payload.signal)
        if (forked !== undefined) state = await this.state.adoptBinding(payload.agent.session, harness, forked)
      } else {
        const nativeItem = lastProjectedNativeItem(payload.agent.session, harness)
        const inherited = nativeItem === undefined
          ? undefined
          : await this.state.inheritedBinding(payload.agent.session, harness, nativeItem)
        if (inherited !== undefined) {
          state = await this.state.adoptBinding(payload.agent.session, harness, inherited)
          this.ctx.logger.info(
            'federated-harness: fork session %s continues native session %s from its parent',
            String(payload.agent.session.id), inherited.nativeSessionId,
          )
        }
      }
      // Copy pre-fork session notes (sliced at the fork cut timestamp) into
      // the new branch so both native forks and notes+log fork fallbacks keep
      // the exact notes that existed before the cut without leaking later turns.
      await this.state.inheritParentNotes(payload.agent.session).catch((error: unknown) => {
        this.ctx.logger.warn(
          'federated-harness: could not inherit pre-fork session notes for %s: %s',
          String(payload.agent.session.id),
          error instanceof Error ? error.message : String(error),
        )
      })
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
    const rotate = state.pendingCompaction?.harness === harness && !coreEdit && continuation === undefined
      && decision.messages.some(message => message.source.kind === 'user') ? state.pendingCompaction : undefined
    if (rotate) {
      if (provider.canRotate?.(payload.agent.session.id) === false) throw new Error('后台任务尚未结束。请等待，或用 /hcompact cancel 取消换新。')
      binding = undefined
    }
    if (harness === 'codex' && (!binding || rotate || coreEdit || command)) {
      this.nativeContext.invalidate(payload.agent.session)
    }
    const projectedItems = binding !== undefined && harness === 'codex'
      ? codexProjectedItemIds(payload.agent.session) : undefined
    // Native identity of the turn a DSH-owned edit rewrites, when the product
    // has an edit service that queued one: the plugin reads it off the binding
    // the rewritten turn left behind, and the product drops that turn before
    // the next request.
    const rewrite = coreEdit ? binding : undefined
    // A continue-in-place turn forwards the user's own message. A handoff is
    // needed when the route changed or the product has never seen this
    // conversation — except on an empty Session, where there is nothing to
    // hand over and the first turn is a plain message. The current input is
    // not on the surface yet; the projector appends it below.
    const priorHistory = binding === undefined
      ? payload.agent.session.deriveMessages().length
      : 0
    const forkFallback = payload.agent.session.header.isSeeded && binding === undefined && priorHistory > 0
    const freshOnEmptySession = binding === undefined && priorHistory === 0
    const pendingHandoff = !freshOnEmptySession && (state.handoffRequired === true || binding === undefined)
    // A native slash command must not consume a pending handoff or run a source summary.
    // Keep the command's own result and deliver context on the next ordinary prompt.
    const needsHandoff = pendingHandoff && !command
    const commitBinding = (value: HarnessBinding) => pendingHandoff && command
      ? this.state.bindAllocated(payload.agent.session, harness, value, true)
      : this.state.bind(payload.agent.session, harness, value, !!rotate)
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
    const requestedMode = rotate?.mode ?? this.resolveHandoffMode()
    // Shared instructions precede this Harness's addition; native instructions
    // remain owned by its provider. DSH uses the registered prompt section.
    const turnSettings = readRemoteBridgeSettings(this.config.remoteSettingsPath)
    const side = sidePrompt(this.ctx, turnSettings, String(payload.agent.session.id), harness)
    const selectedDshSections = await this.externalSections(payload.agent, side.selections, harness)
    const configuredPrompt = systemPromptFor(turnSettings, harness, { dshSections: selectedDshSections })
    const customSystemPrompt = [configuredPrompt, side.brief].filter(Boolean).join('\n\n') || undefined
    // The federated MCP server (context read, notes, shared DSH tools) and the
    // unified rules ride every external turn of a carrying mode, not only
    // handoffs: the notes stay fresh exactly because the tools are present
    // while one harness keeps serving the conversation.
    const webOrigin = this.webOrigin()
    const toolTurn = await this.prepareSharedToolTurn(payload.agent, handoffDirectory, payload.signal,
      payload.modelSelection, state.selected.mode === 'plan' ? { harness } : undefined)
    const externalDecision = await runAdmittedTurn<SharedToolTurn, PreStepDecision>(toolTurn, async () => {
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
    const toolExposure = resolveToolExposure(harness)
    const federatedTools = this.federatedToolIds()
    const federatedMcp = federatedMcpLaunch({
      handoffDirectory,
      sessionId: String(payload.agent.session.id),
      tools: federatedTools,
      ...(webOrigin === undefined ? {} : { httpOrigin: webOrigin }),
      electron: process.versions.electron !== undefined,
      // The workspace root lets the MCP server resolve project-scope notes.
      ...(cwd === undefined ? {} : { cwd }),
      toolExposure,
    })
    this.ctx.logger.warn(
      'federated-harness: %s turn — shared MCP tools injected (%s): %s',
      harness,
      toolExposure,
      federatedMcp === undefined ? '(none)' : federatedTools.join(', '),
    )
    // 交接规则只在真正交接的回合出现；续接回合只带笔记机制指引——
    // 模型可以主动维护共享笔记，但不会把普通回合当成交接任务。
    const baseUnifiedPrompt = needsHandoff ? unifiedHandoffPrompt(true) : notesMechanismPrompt()
    const exposurePrompt = federatedMcp === undefined ? undefined : toolExposurePrompt(toolExposure, toolTurn.lease.deferredCategories)
    const unifiedPrompt = exposurePrompt === undefined ? baseUnifiedPrompt : `${baseUnifiedPrompt} ${exposurePrompt}`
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
      preLoggedSteps = rowsProjector.stepsConsumed()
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
        forkFallback,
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
      handoff = { ...handoff, steps: handoff.steps + deliverProjector.stepsConsumed() }
    }
    // Codex replays its rollout at turn end. Claude's retained SDK connection
    // owns its projection because background agents can outlive this turn.
    if (rotate) {
      if (provider.canRotate?.(payload.agent.session.id) === false) throw new Error('后台任务尚未结束，暂不能换新。')
      await provider.closeSession?.(payload.agent.session.id)
      payload.signal.throwIfAborted()
    }
    const codexSessionsRoot = this.config.codexSessionsRoot?.()
    const sidechainSink = harness === 'claude' ? undefined : new ExternalSubagentProjector(this.ctx, payload.agent, {
      harness,
      ...(codexSessionsRoot === undefined ? {} : { codexSessionsRoot }),
      sharedReceipts: new SharedToolReceipts(handoffDirectory, String(payload.agent.session.id), payload.turn),
      sharedToolNames: sharedDisplayToolNames(turnSettings, toolTurn.lease.publishedTools),
    })
    const sessionKey = String(payload.agent.session.id)
    let nativeTaskSource = binding?.nativeSessionId
    const memberReads = new DeliveredMemberReads()
    const sharedEvents = new SharedToolEventMapper(harness,
      sharedDisplayToolNames(turnSettings, toolTurn.lease.publishedTools),
      new SharedToolReceipts(handoffDirectory, sessionKey, payload.turn), sessionKey, memberReads.observe)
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
        workspaceCwd: cwd,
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
      // Only human steering input interrupts an active external turn.
      // Async notices (`tool-jobs`, `subagent`, `schedule`, `federated-harness`,
      // etc.) wait in `inbox.nextStep` instead of cancelling in-flight tools.
      if (message.source?.kind !== 'user') return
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
      const hasHumanUserMessage = decision.messages.some(message => message.source.kind === 'user')
      const hookSuffixes = !command && continuation === undefined && hasHumanUserMessage && this.turnHooks.size > 0
        ? await this.collectUserSuffixes({
          agent: payload.agent,
          session: payload.agent.session,
          harness,
          turn: payload.turn,
          userText: userMessageText(modelMessages),
          signal: payload.signal,
        })
        : []
      if (!command && !syntheticMessage && continuation === undefined && this.isAlwaysSharedTool(HARNESS_MODELS_TOOL, payload.agent)) {
        const admitted = toolTurn.lease.publishedTools.has(HARNESS_MODELS_TOOL)
        hookSuffixes.push(executionReminder(execution, admitted ? sharedToolWireName(HARNESS_MODELS_TOOL) : undefined))
      }
      const hookSuffixText = hookSuffixes.length > 0 ? `\n\n${hookSuffixes.join('\n\n')}` : ''
      const turnInstructions = command ? '' : imageNote + planExitNote + hookSuffixText
      const prompt = command && incoming ? userMessageText([incoming]) : (handoff?.prompt ?? userMessageText(modelMessages)) + turnInstructions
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
      const agent = payload.agent
      let advertised: { thread: string; rows: readonly NativeCommand[] } | undefined
      let mainLastAssistantText = ''
      const mainCalledTools: string[] = []
      const result = await this.runProfileTurn(provider, {
        agent,
        ...(command && { nativeCommand: command.name }),
        onCommands: (thread, rows) => {
          advertised = { thread, rows }
          void this.updateCommands(agent, harness, thread, rows).catch(error => this.ctx.logger.warn('Together: command refresh failed: %s', String(error)))
        },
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
          if (!rotate) await this.state.bindAllocated(payload.agent.session, harness, early, pendingHandoff)
        },
        onPromptAccepted: async accepted => {
          nativeTaskSource = accepted.nativeSessionId
          await commitBinding({ ...accepted, projectedEvents: Number(payload.agent.session.seq) })
        },
        onBinding: early => {
          if (rotate) return
          nativeTaskSource = early.nativeSessionId
          void commitBinding(early).catch((error: unknown) => {
            this.ctx.logger.warn(
              'federated-harness: could not persist the early %s binding: %s',
              harness,
              error instanceof Error ? error.message : String(error),
            )
          })
        },
        ...(projectedItems === undefined ? {} : { codexProjectedItemIds: projectedItems }),
        signal: payload.signal,
        interaction: this.interaction(payload.agent, harness, id => projector.callIdFor(id)),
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
            mainCalledTools.push(event.name)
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
          if (event.type === 'assistant') {
            const chunk = event.content
              .flatMap(block => block.type === 'text' ? [block.text] : [])
              .join('')
              .trim()
            if (chunk !== '') mainLastAssistantText = chunk
          }
          for (const projected of sharedEvents.accept(event)) projector.accept(projected)
        },
        steering: forwardSteer,
      })
      steer = undefined
      await Promise.all(pendingSteers)
      payload.signal.throwIfAborted()
      if (result.status === 'interrupted') {
        throw createLlmError(`federated-harness: ${provider.info.name} interrupted the turn`, 'FEDERATED_HARNESS_INTERRUPTED')
      }
      projector.finish()
      // External turns finish via pre-step interception, not a native DSH 'completed' event.
      if (hasHumanUserMessage && !command && continuation === undefined) this.autoQuota.used(harness)
      // The log position is what a later rewind is measured against: a log
      // that sits below it no longer holds the turns this thread produced.
      const settled = await commitBinding({
        ...result.binding,
        ...(advertised?.thread === result.binding.nativeSessionId && { commands: advertised.rows }),
        projectedEvents: Number(payload.agent.session.seq),
      })
      this.syncCommands(payload.agent, settled)
      payload.signal.throwIfAborted()
      if (
        !command
        && continuation === undefined
        && hasHumanUserMessage
        && this.turnHooks.size > 0
        && payload.agent.inbox.nextTurn.length === 0
        && !payload.agent.inbox.nextStep.some(message => message.source.kind === 'user')
      ) {
        let currentStepOffset = payload.step + preLoggedSteps + (handoff?.steps ?? 0) + projector.stepsConsumed()
        let latestBinding: HarnessBinding | undefined = settled.bindings[harness] ?? result.binding
        let latestText = mainLastAssistantText
        let executedAfterHooks = 0
        for (const hook of this.sortedTurnHooks()) {
          if (!hook.afterTurn) continue
          if (executedAfterHooks >= MAX_AFTER_TURN_HOOKS) break
          if (payload.signal.aborted) break
          if (
            payload.agent.inbox.nextTurn.length > 0
            || payload.agent.inbox.nextStep.some(message => message.source.kind === 'user')
          ) break
          let hookOptions: SyntheticPromptOptions | undefined
          try {
            hookOptions = await hook.afterTurn({
              agent: payload.agent,
              session: payload.agent.session,
              harness,
              turn: payload.turn,
              lastAssistantText: latestText,
              calledTools: [...mainCalledTools],
              signal: payload.signal,
            })
          } catch (error: unknown) {
            this.ctx.logger.warn(
              'federated-harness: turn hook "%s" afterTurn callback failed: %s',
              hook.id,
              error instanceof Error ? error.message : String(error),
            )
            continue
          }
          if (!hookOptions) continue
          executedAfterHooks += 1
          try {
            const synth = await this.runSyntheticExternalTurn({
              agent: payload.agent,
              turn: payload.turn,
              firstStep: currentStepOffset,
              harness,
              provider,
              cwd,
              state,
              binding: latestBinding,
              permission,
              customSystemPrompt,
              federatedMcp,
              sharedToolsSignature: [...toolTurn.lease.publishedTools].sort().join(','),
              sharedToolNames: sharedDisplayToolNames(turnSettings, toolTurn.lease.publishedTools),
              handoffDirectory,
              emitFrame,
              nextRevision,
              parentSignal: payload.signal,
              options: hookOptions,
            })
            currentStepOffset += synth.result.stepsConsumed
            if (synth.result.text.trim() !== '') latestText = synth.result.text
            const updatedState = await commitBinding({
              ...synth.binding,
              projectedEvents: Number(payload.agent.session.seq),
            })
            latestBinding = updatedState.bindings[harness] ?? synth.binding
          } catch (error: unknown) {
            if (payload.signal.aborted) throw error
            const stepAdvance = (error as { stepsConsumed?: unknown })?.stepsConsumed
            if (typeof stepAdvance === 'number' && stepAdvance > 0) {
              currentStepOffset += stepAdvance
            }
            this.ctx.logger.warn(
              'federated-harness: afterTurn hook "%s" failed (main turn preserved): %s',
              hook.id,
              error instanceof Error ? error.message : String(error),
            )
          }
        }
      }
      for (const extension of [...this.extensionPrompts.values()]) {
        if (!extension.completed || this.extensionPrompts.get(extension.id) !== extension) continue
        await extension.completed(payload.agent.session, payload.turn, payload.signal)
        payload.signal.throwIfAborted()
      }
      this.ctx.logger.info(
        'federated-harness: external leg finished for session %s turn %s; ending the turn as rejected',
        String(payload.agent.session.id), String(payload.turn),
      )
      payload.signal.throwIfAborted()
      memberReads.consume(payload.agent)
      // End with `reject` unconditionally: the empty `enter` this returned
      // before is repopulated by any pre-step listener that re-registered in
      // front (time-context after a mid-leg plugin reload), and the loop then
      // opens a native step numbered from 1 over the projector's steps,
      // corrupting the stored turn. A reject passes every pre-step listener
      // through unchanged whatever the ordering, and the loop ends the turn
      // the same way it ends the empty-enter one — no native model step, the
      // queue-continuation wake below still carries queued messages and async
      // subsystem notices.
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
    void this.wakePendingExternalInput(payload.agent, payload.signal)
    return externalDecision
  }

  // A rejected pre-step skips the driver's queue check. Never await this
  // from the pre-step itself: the driver cannot become idle until it returns.
  private async wakePendingExternalInput(agent: Agent & { wake?(): void }, signal: AbortSignal): Promise<void> {
    try {
      await agent.whenIdle()
      // A notice can arrive during teardown, or another turn can drain it.
      if (signal.aborted) return
      const next = agent.inbox.nextTurn.at(-1) ?? pendingAsyncWakeNotice(agent)
      if (next === undefined) return
      if (typeof agent.wake === 'function') {
        // Let the host claim pending input in order without logging a cancellation.
        agent.wake()
      } else {
        // followup appends, so only move the tail. The synchronous discard
        // event from remove must not close a live background continuation.
        this.legacyWakeRemovals.set(agent, next.id)
        try {
          if (!agent.inbox.remove(next.id)) return
        } finally {
          this.legacyWakeRemovals.delete(agent)
        }
        agent.followup(next)
      }
    } catch (error: unknown) {
      this.ctx.logger.warn(
        'federated-harness: queued-message wake failed: %s',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  private settleDshSyntheticTurn(
    session: Agent['session'],
    turn: number,
    reason: { readonly kind: string; readonly error?: { readonly message: string } },
    pending: PendingSyntheticRequest,
  ): void {
    if (reason.kind === 'error') {
      pending.reject(new Error(reason.error?.message ?? 'Synthetic DSH turn failed'))
      return
    }
    if (reason.kind !== 'completed') {
      pending.reject(new Error(`Synthetic DSH turn ended with ${reason.kind}`))
      return
    }
    const events = session.snapshotEvents()
    let stepsConsumed = 0
    let text = ''
    let model: string | undefined
    let usage: TokenUsage | undefined
    const calledTools: string[] = []
    for (const event of events) {
      if (event.type === 'step/start' && event.data.turn === turn) {
        stepsConsumed += 1
      } else if (event.type === 'tool/call' && event.data.turn === turn) {
        calledTools.push(event.data.name)
      } else if (event.type === 'assistant/message' && event.data.turn === turn && !event.data.interrupted) {
        const chunk = event.data.message.content
          .flatMap(block => block.type === 'text' ? [block.text] : [])
          .join('\n')
          .trim()
        if (chunk !== '') text = chunk
        model = event.data.message.source.model
        if (event.data.usage !== undefined) usage = event.data.usage
      }
    }
    pending.resolve({
      text,
      harness: 'dsh',
      ...(model === undefined ? {} : { model }),
      stepsConsumed,
      calledTools,
      ...(usage === undefined ? {} : { usage }),
    })
  }

  private async runDshAfterTurnHooks(agent: Agent, turn: number, signal: AbortSignal): Promise<void> {
    const events = agent.session.snapshotEvents()
    let inTurn = false
    let hasHumanUser = false
    let lastAssistantText = ''
    const calledTools: string[] = []
    for (const event of events) {
      if (event.type === 'turn/start') {
        inTurn = event.data.turn === turn
        continue
      }
      if (event.type === 'turn/end' && event.data.turn === turn) {
        inTurn = false
        continue
      }
      if (!inTurn) continue
      if (event.type === 'user/message' && event.data.source.kind === 'user') {
        hasHumanUser = true
      } else if (event.type === 'tool/call' && event.data.turn === turn) {
        calledTools.push(event.data.name)
      } else if (event.type === 'assistant/message' && event.data.turn === turn && !event.data.interrupted) {
        const chunk = event.data.message.content
          .flatMap(block => block.type === 'text' ? [block.text] : [])
          .join('\n')
          .trim()
        if (chunk !== '') lastAssistantText = chunk
      }
    }
    if (!hasHumanUser) return

    let turnMap = this.dshAfterTurnRan.get(agent.session)
    if (turnMap === undefined) {
      turnMap = new Map()
      this.dshAfterTurnRan.set(agent.session, turnMap)
    }
    let ran = turnMap.get(turn)
    if (ran === undefined) {
      ran = new Set()
      turnMap.set(turn, ran)
    }
    if (ran.size >= MAX_AFTER_TURN_HOOKS) return

    for (const hook of this.sortedTurnHooks()) {
      if (!hook.afterTurn || ran.has(hook.id)) continue
      if (ran.size >= MAX_AFTER_TURN_HOOKS || signal.aborted) break
      let hookOptions: SyntheticPromptOptions | undefined
      try {
        hookOptions = await hook.afterTurn({
          agent,
          session: agent.session,
          harness: 'dsh',
          turn,
          lastAssistantText,
          calledTools: [...calledTools],
          signal,
        })
      } catch (error: unknown) {
        this.ctx.logger.warn(
          'federated-harness: DSH afterTurn hook "%s" callback failed: %s',
          hook.id,
          error instanceof Error ? error.message : String(error),
        )
        continue
      }
      if (!hookOptions) continue
      ran.add(hook.id)
      if (hookOptions.presentation.mode === 'silent') {
        try {
          await this.runDshSilentSynthetic(agent, hookOptions, signal)
        } catch (error: unknown) {
          if (signal.aborted) throw error
          this.ctx.logger.warn(
            'federated-harness: DSH silent afterTurn hook "%s" failed: %s',
            hook.id,
            error instanceof Error ? error.message : String(error),
          )
        }
        continue
      }
      // On native DSH, `agent-loop` owns step numbering; steering injects a
      // non-user context message (hidden from visible chat bubbles) so the
      // follow-up runs cleanly inside the exact same turn before `turn/end`.
      agent.steer(createUserMessage({
        source: {
          kind: 'federated-synthetic',
          phase: 'after-turn',
          hookId: hook.id,
          form: 'notice',
          summary: hookOptions.summary ?? hook.id,
        },
        content: [{ type: 'text', text: hookOptions.prompt + syntheticToolPolicyGuardrail(hookOptions.toolPolicy) }],
      }))
      return
    }
  }

  private async executeExternalSyntheticRequest(input: {
    readonly payload: PreStepPayload
    readonly state: FederatedSessionState
    readonly harness: ExternalHarnessId
    readonly provider: HarnessProvider
    readonly cwd: string
    readonly permission: HarnessPermission
    readonly pending: PendingSyntheticRequest
  }): Promise<PreStepDecision> {
    const { payload, state, harness, provider, cwd, permission, pending } = input
    const handoffDirectory = this.state.handoffDirectoryFor(cwd, payload.agent.session.id)
    let frameRevision = this.streamFrameRevisions.get(payload.agent) ?? 0
    const agentDispatch = agentEvents(this.ctx, payload.agent)
    const emitFrame = (frame: AssistantStreamFrame): void => {
      agentDispatch.emit('agent/assistant-stream', { frame })
    }
    const nextRevision = (): number => ++frameRevision
    const turnSettings = readRemoteBridgeSettings(this.config.remoteSettingsPath)
    const side = sidePrompt(this.ctx, turnSettings, String(payload.agent.session.id), harness)
    const selectedDshSections = await this.externalSections(payload.agent, side.selections, harness)
    const configuredPrompt = systemPromptFor(turnSettings, harness, { dshSections: selectedDshSections })
    const customSystemPrompt = [configuredPrompt, side.brief].filter(Boolean).join('\n\n') || undefined
    const webOrigin = this.webOrigin()
    const toolTurn = await this.prepareSharedToolTurn(
      payload.agent,
      handoffDirectory,
      payload.signal,
      payload.modelSelection,
      state.selected.mode === 'plan' ? { harness } : undefined,
    )
    try {
      await runAdmittedTurn<SharedToolTurn, void>(toolTurn, async () => {
        this.materializeDshSkills(payload.agent, payload.signal)
        this.startToolRequestPoller()
        const toolExposure = resolveToolExposure(harness)
        const federatedTools = this.federatedToolIds()
        const federatedMcp = federatedMcpLaunch({
          handoffDirectory,
          sessionId: String(payload.agent.session.id),
          tools: federatedTools,
          ...(webOrigin === undefined ? {} : { httpOrigin: webOrigin }),
          electron: process.versions.electron !== undefined,
          cwd,
          toolExposure,
        })
        const exposurePrompt = federatedMcp === undefined ? undefined : toolExposurePrompt(toolExposure, toolTurn.lease.deferredCategories)
        const syntheticSystemPrompt = [customSystemPrompt, exposurePrompt].filter(Boolean).join('\n\n') || undefined
        const synth = await this.runSyntheticExternalTurn({
          agent: payload.agent,
          turn: payload.turn,
          firstStep: payload.step,
          harness,
          provider,
          cwd,
          state,
          binding: state.bindings[harness],
          permission,
          customSystemPrompt: syntheticSystemPrompt,
          federatedMcp,
          sharedToolsSignature: [...toolTurn.lease.publishedTools].sort().join(','),
          sharedToolNames: sharedDisplayToolNames(turnSettings, toolTurn.lease.publishedTools),
          handoffDirectory,
          emitFrame,
          nextRevision,
          parentSignal: payload.signal,
          options: pending.options,
        })
        await this.state.bind(payload.agent.session, harness, {
          ...synth.binding,
          projectedEvents: Number(payload.agent.session.seq),
        })
        pending.resolve(synth.result)
      }, turn => this.closeSharedToolTurn(turn))
    } catch (error: unknown) {
      pending.reject(error)
    } finally {
      this.streamFrameRevisions.set(payload.agent, frameRevision)
    }
    void this.wakePendingExternalInput(payload.agent, payload.signal)
    return { kind: 'reject' }
  }

  private async runSyntheticExternalTurn(input: {
    readonly agent: Agent
    readonly turn: number
    readonly firstStep: number
    readonly harness: ExternalHarnessId
    readonly provider: HarnessProvider
    readonly cwd: string
    readonly state: FederatedSessionState
    readonly binding: HarnessBinding | undefined
    readonly permission: HarnessPermission
    readonly customSystemPrompt: string | undefined
    readonly federatedMcp: ReturnType<typeof federatedMcpLaunch>
    readonly sharedToolsSignature: string
    readonly sharedToolNames: ReadonlySet<string>
    readonly handoffDirectory: string
    readonly emitFrame: (frame: AssistantStreamFrame) => void
    readonly nextRevision: () => number
    readonly parentSignal: AbortSignal
    readonly options: SyntheticPromptOptions
  }): Promise<{ readonly binding: HarnessBinding; readonly result: SyntheticTurnResult }> {
    const {
      agent,
      turn,
      firstStep,
      harness,
      provider,
      cwd,
      state,
      binding,
      permission,
      customSystemPrompt,
      federatedMcp,
      sharedToolsSignature,
      sharedToolNames,
      handoffDirectory,
      emitFrame,
      nextRevision,
      parentSignal,
      options,
    } = input

    const timeoutMs = options.timeoutMs ?? DEFAULT_SYNTHETIC_TIMEOUT_MS
    const timeoutController = new AbortController()
    const timer = setTimeout(
      () => timeoutController.abort(new Error(`Synthetic turn timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
    timer.unref?.()
    const signals: AbortSignal[] = [parentSignal, timeoutController.signal]
    if (options.signal && options.signal !== parentSignal) signals.push(options.signal)
    const signal = AbortSignal.any(signals)

    const effectivePermission: HarnessPermission = options.toolPolicy?.kind === 'none'
      ? { sandbox: 'read-only', approval: 'ask', network: false, autoApprove: false }
      : options.toolPolicy?.kind === 'allowlist'
        ? { ...permission, sandbox: 'read-only', autoApprove: false }
        : permission

    const promptText = options.prompt + syntheticToolPolicyGuardrail(options.toolPolicy)
    const sessionKey = String(agent.session.id)
    const sharedEvents = new SharedToolEventMapper(
      harness,
      sharedToolNames,
      new SharedToolReceipts(handoffDirectory, sessionKey, turn),
      sessionKey,
    )

    const presentation = options.presentation
    const fallbackModel = state.selected.model ?? `${harness}:native`

    let dshProjector: DshTurnProjector | undefined
    let toolCardProjector: SyntheticToolProjector | undefined
    if (presentation.mode === 'tool-card') {
      dshProjector = new DshTurnProjector(agent.session, turn, firstStep, harness, fallbackModel, {
        ...(state.selected.effort === undefined ? {} : { effort: state.selected.effort }),
        workspaceCwd: cwd,
        emitFrame,
        nextRevision,
        toolOnlyFinish: true,
      })
      toolCardProjector = new SyntheticToolProjector(dshProjector, presentation)
      toolCardProjector.begin()
    } else if (presentation.mode === 'visible') {
      dshProjector = new DshTurnProjector(agent.session, turn, firstStep, harness, fallbackModel, {
        ...(state.selected.effort === undefined ? {} : { effort: state.selected.effort }),
        workspaceCwd: cwd,
        emitFrame,
        nextRevision,
        toolOnlyFinish: true,
      })
      dshProjector.begin([])
      if (presentation.markerTool !== undefined) {
        const marker = presentation.markerTool
        const markerId = `synthetic-${marker.toolName}-${crypto.randomUUID()}`
        dshProjector.accept({
          type: 'tool-started',
          id: markerId,
          name: marker.toolName,
          arguments: marker.arguments ?? {},
          historyItem: false,
        })
        dshProjector.accept({
          type: 'tool-completed',
          id: markerId,
          output: marker.output ?? '',
          isError: false,
          ...(marker.meta === undefined ? {} : { meta: marker.meta }),
        })
      }
      dshProjector.startStallTimer()
    }

    const baseInteraction = this.interaction(
      agent,
      harness,
      id => dshProjector?.callIdFor(id),
    )
    const syntheticInteraction: HarnessInteractionBridge = {
      approve: async (req) => {
        if (!isSyntheticToolAllowed(options.toolPolicy, req.toolName)) return false
        if (presentation.mode === 'silent') return false
        return baseInteraction.approve(req)
      },
      ask: async (req) => {
        if (presentation.mode === 'silent') return { selected: [] }
        return baseInteraction.ask(req)
      },
    }

    let streamedText = ''
    let finalText = ''
    let reportedModel: string | undefined = state.selected.model
    let reportedUsage: TokenUsage | undefined
    const calledTools: string[] = []

    try {
      const outcome = await this.runProfileTurn(provider, {
        agent,
        dshSessionId: agent.session.id,
        cwd,
        mode: state.selected.mode,
        permission: effectivePermission,
        ...(customSystemPrompt === undefined ? {} : { customSystemPrompt }),
        ...(federatedMcp === undefined ? {} : { federatedMcp }),
        sharedToolsSignature,
        ...(state.selected.model === undefined ? {} : { model: state.selected.model }),
        ...(state.selected.effort === undefined ? {} : { effort: state.selected.effort }),
        ...(binding === undefined ? {} : { binding }),
        prompt: promptText,
        images: [],
        currentMessages: [],
        signal,
        interaction: syntheticInteraction,
        sharedToolResults: {
          receipts: new SharedToolReceipts(handoffDirectory, sessionKey, turn),
          names: sharedToolNames,
        },
        emit: event => {
          options.onEvent?.(event)
          if (event.type === 'tool-started') {
            calledTools.push(event.name)
          } else if (event.type === 'assistant-delta' && event.channel !== 'reasoning') {
            streamedText += event.text
          } else if (event.type === 'assistant') {
            const chunk = event.content
              .flatMap(block => block.type === 'text' ? [block.text] : [])
              .join('')
            if (chunk.trim() !== '') {
              finalText = chunk
              streamedText = ''
            }
            if (event.model !== undefined) reportedModel = event.model
            if (event.usage !== undefined) reportedUsage = event.usage
          }
          if (toolCardProjector !== undefined) {
            toolCardProjector.accept(event)
          } else if (dshProjector !== undefined) {
            for (const projected of sharedEvents.accept(event)) {
              dshProjector.accept(projected)
            }
          }
        },
        steering: () => {},
      })
      signal.throwIfAborted()
      if (outcome.status === 'interrupted') {
        throw createLlmError(
          `federated-harness: ${provider.info.name} interrupted the synthetic turn`,
          'FEDERATED_HARNESS_INTERRUPTED',
        )
      }
      if (toolCardProjector !== undefined) {
        const summary = toolCardProjector.finish()
        return {
          binding: outcome.binding,
          result: {
            text: summary.text,
            harness,
            ...(summary.model === undefined ? (reportedModel === undefined ? {} : { model: reportedModel }) : { model: summary.model }),
            stepsConsumed: toolCardProjector.stepsConsumed(),
            calledTools: summary.calledTools,
            skipped: summary.skipped,
            ...(summary.usage === undefined ? (reportedUsage === undefined ? {} : { usage: reportedUsage }) : { usage: summary.usage }),
          },
        }
      }
      if (dshProjector !== undefined) {
        dshProjector.finish()
        return {
          binding: outcome.binding,
          result: {
            text: finalText || streamedText,
            harness,
            ...(reportedModel === undefined ? {} : { model: reportedModel }),
            stepsConsumed: dshProjector.stepsConsumed(),
            calledTools,
            ...(reportedUsage === undefined ? {} : { usage: reportedUsage }),
          },
        }
      }
      return {
        binding: outcome.binding,
        result: {
          text: finalText || streamedText,
          harness,
          ...(reportedModel === undefined ? {} : { model: reportedModel }),
          stepsConsumed: 0,
          calledTools,
          ...(reportedUsage === undefined ? {} : { usage: reportedUsage }),
        },
      }
    } catch (error: unknown) {
      let consumed = 0
      if (toolCardProjector !== undefined) {
        try {
          toolCardProjector.fail(error)
        } finally {
          consumed = toolCardProjector.stepsConsumed()
        }
      } else if (dshProjector !== undefined) {
        try {
          dshProjector.fail(error)
        } finally {
          consumed = dshProjector.stepsConsumed()
        }
      }
      if (error instanceof Error && consumed > 0) {
        (error as Error & { stepsConsumed?: number }).stepsConsumed = consumed
      }
      throw error
    } finally {
      clearTimeout(timer)
      dshProjector?.stopStallTimer()
    }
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
    const prompt = modelMessages
      .map(message => message.content
        .filter(block => block.type === 'text')
        .map(block => stripMemberSnapshot(block.text))
        .filter(text => text.length > 0)
        .join('\n'))
      .join('\n\n')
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
      const toolExposure = resolveToolExposure(harness)
      const federatedMcp = federatedMcpLaunch({
        handoffDirectory: directory, sessionId: String(agent.id), cwd,
        tools: this.federatedToolIds(), electron: process.versions.electron !== undefined,
        ...(httpOrigin === undefined ? {} : { httpOrigin }),
        toolExposure,
      })
      const exposurePrompt = federatedMcp === undefined ? undefined : toolExposurePrompt(toolExposure, turn.lease.deferredCategories)
      const source = messages.find(message => message.source.kind === 'federated-background')?.source
      const continuation = source?.kind === 'federated-background' ? source.continuation : undefined
      const selectedDshSections = await this.externalSections(agent, settings.dshPromptSections, harness)
      const { model, effort } = snapshot.member
      const nativeSelection = { model, ...(effort === undefined ? {} : { effort }) }
      const execution = executionSelection({ harness, ...nativeSelection })
      this.turnExecutions.set(agent.session, execution)
      const customSystemPrompt = [
        systemPromptFor(settings, harness, { dshSections: selectedDshSections }),
        memberInstructions(String(agent.id), snapshot),
        exposurePrompt,
      ].filter(Boolean).join('\n\n')
      const request: MemberTurnResult['request'] = {
        ...nativeSelection, prompt, systemPrompt: customSystemPrompt,
        sharedTools: JSON.parse(await readFile(join(directory, 'shared-tools.json'), 'utf8')),
      }
      recordRequest(request)
      const permission = this.permission(agent.session)
      const agents = this.ctx.get('agents') as { turnBoundaryOf?(session: unknown): { readonly lastTurn?: number } } | undefined
      const memberTurn = settings.debugOutgoingInstructions === true
        ? (typeof agents?.turnBoundaryOf === 'function'
            ? agents.turnBoundaryOf(agent.session)?.lastTurn
            : (this.ctx.get('sessionProjections')?.stateOf(agent.session, 'turnBoundary') as { readonly lastTurn?: number } | undefined)?.lastTurn)
        : undefined
      const nativeTasks = new PersistedNativeTasks(directory, harness, () => nativeTaskSource,
        error => this.ctx.logger.warn('federated-harness: member task state unavailable: %s', String(error)))
      const sharedEvents = new SharedToolEventMapper(harness,
        sharedDisplayToolNames(settings, turn.lease.publishedTools),
        new SharedToolReceipts(directory, String(agent.id), position?.turn ?? 0), String(agent.id))
      const result = await this.runProfileTurn(provider, {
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
        signal, interaction: this.interaction(agent, harness,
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

  /**
   * @param agent Agent whose tool registry is being consulted.
   * @returns True from before snapshot capture until all accepted requests have drained.
   */
  isExternalToolTurn(agent: Agent): boolean {
    return this.turnAgents.get(String(agent.session.id))?.agent === agent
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
      || this.isAlwaysSharedTool(tool.name, agent)
      || (teamTaskBridge && (TEAM_TASK_TOOLS as readonly string[]).includes(tool.name))
      || (tool.name === SIDE_TOOL ? sideToolEnabled(this.ctx, settings, String(agent.session.id)) : shared[tool.name] === true),
    ).map(tool => tool.name))
    // A managed MCP connection can outlive the turn that launched it.
    if (this.ctx.get('sessionQuery') !== undefined) enabled.add(SESSION_QUERY_TOOL)
    else enabled.delete(SESSION_QUERY_TOOL)
    const bridgedPlanExit = planTurn !== undefined && planTurn.harness === 'codex'
    if (bridgedPlanExit) enabled.add('exit_plan_mode')
    const publishedCatalog = catalog.filter(tool =>
      enabled.has(tool.name) && !(agent.session.header.parentSession !== undefined && TEMPLATE_TOOLS.some(name => name === tool.name)),
    )
    const bundleHints = this.config.resolveToolBundleHints?.(publishedCatalog)
      ?? resolveToolBundleHints({
        tools: publishedCatalog,
        explicitBundles: this.listSharedBundles(),
      })
    const entries = publishedCatalog.map(tool => {
      const hint = bundleHints.get(tool.name)
      return {
        name: tool.name === SESSION_QUERY_TOOL ? SESSION_QUERY_TOOL : sharedToolWireName(tool.name),
        ...sharedToolTitle(tool.name),
        description: tool.description === '' ? `DSH tool: ${tool.name}` : tool.description,
        inputSchema: tool.parameters,
        dshTool: tool.name,
        ...(hint === undefined ? {} : {
          group: hint.group,
          ...(hint.plugin === undefined ? {} : { plugin: hint.plugin }),
          ...(hint.keywords === undefined || hint.keywords.length === 0 ? {} : { keywords: hint.keywords }),
        }),
      }
    })
    publishTurnManifest(directory, lease.sessionId, lease.turnId, entries)
    lease.publishedTools = new Set(entries.map(entry => entry.dshTool))
    const categories: string[] = []
    for (const entry of entries) {
      if (entry.dshTool === 'present' || entry.dshTool === SESSION_QUERY_TOOL) continue
      if (typeof entry.group === 'string' && entry.group !== '') {
        categories.push(entry.group)
      } else if (entry.dshTool.startsWith('mcp__')) {
        const rest = entry.dshTool.slice('mcp__'.length)
        const sep = rest.indexOf('__')
        if (sep > 0) categories.push(rest.slice(0, sep))
      }
    }
    const federatedBuiltins = this.federatedToolIds()
    if (federatedBuiltins.includes(JOB_RUN_TOOL)) categories.push('Background Jobs')
    if (federatedBuiltins.includes(GOAL_UPDATE_TOOL)) categories.push('Goal')
    lease.deferredCategories = categories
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
    const requestController = new AbortController()
    const cleanups: (() => void)[] = []
    const propagateAbort = (source: AbortSignal): void => {
      if (!requestController.signal.aborted) {
        requestController.abort(source.reason ?? new Error('shared tool request aborted'))
      }
    }
    for (const parent of [turn.signal, turn.lease.signal]) {
      if (parent === undefined) continue
      if (parent.aborted) {
        propagateAbort(parent)
        break
      }
      const onAbort = () => { propagateAbort(parent) }
      parent.addEventListener('abort', onAbort, { once: true })
      cleanups.push(() => { parent.removeEventListener('abort', onAbort) })
    }
    const requestTimeoutMs = 120_000
    const timeoutTimer = setTimeout(() => {
      if (!requestController.signal.aborted) {
        requestController.abort(new Error(`shared tool request timed out after ${Math.round(requestTimeoutMs / 1000)}s`))
      }
    }, requestTimeoutMs)
    timeoutTimer.unref?.()
    const requestSignal = requestController.signal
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
      requestSignal.throwIfAborted()
      if (request.tool === SESSION_QUERY_TOOL && (request.source !== 'session-bound' || !turn.lease.publishedTools.has(SESSION_QUERY_TOOL))) {
        throw new Error('session query is not available to this connection and turn')
      }
      if (request.tool === 'dsh_open_file') {
        // UI 动作：交给该会话的 Web 客户端执行（打开侧栏预览），不经工具管道。
        // 自动注入组不受共享开关约束；支持插件注册的 URI 解析器（如 remote://）。
        const rawPath = String((request.arguments as { path?: unknown })?.path ?? '')
        const resolvedPath = await this.resolveOpenFilePath(
          rawPath,
          sessionKey,
          turn.agent.session.header.cwd,
          requestSignal,
        )
        recordOpenFile(sessionKey, resolvedPath)
        await writeFile(responsePath, `${JSON.stringify({ ok: true, text: '已在 DSH 中请求打开该文件', path: resolvedPath }, null, 2)}\n`, 'utf8')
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
          ...(turn.lease.admission instanceof StepAdmission ? { toolSet: turn.lease.admission } : {}),
          args: request.arguments ?? {},
          signal: requestSignal,
          callId: `dsh-shared-${request.id}`,
        })
        await writeFile(responsePath, `${JSON.stringify(outcome, null, 2)}\n`, 'utf8')
        return
      }
      if (request.tool === SKILL_READ_TOOL) {
        // 技能全文与附带资源读取：支持 resource 相对路径及 UTF-8 字节分页（offset/limit）。
        const args = (request.arguments ?? {}) as {
          readonly name?: unknown
          readonly resource?: unknown
          readonly offset?: unknown
          readonly limit?: unknown
        }
        const name = String(args.name ?? '')
        const resource = typeof args.resource === 'string' ? args.resource : undefined
        const offset = typeof args.offset === 'number' && Number.isFinite(args.offset) ? args.offset : undefined
        const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined
        const outcome = await readDshSkill(this.ctx, name, {
          cwd: turn.agent.session.header.cwd,
          scope: turn.agent,
          signal: requestSignal,
          ...(resource === undefined ? {} : { resource }),
          ...(offset === undefined ? {} : { offset }),
          ...(limit === undefined ? {} : { limit }),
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
        ...(turn.lease.admission instanceof StepAdmission ? { toolSet: turn.lease.admission } : {}),
        signal: requestSignal,
        callId: `dsh-shared-${request.id}`,
      })
      if (jobOutcome !== undefined) {
        // 后台作业三件套：run 经当前平台注册表 Shell（Unix: bash / Windows: pwsh）的 background 形态启动 DSH 侧作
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
      const alwaysShared = this.isAlwaysSharedTool(request.tool, turn.agent)
      const shared = request.tool === SIDE_TOOL ? sideToolEnabled(this.ctx, settings, String(turn.agent.session.id))
        : settings.sharedTools?.[request.tool] === true
      if (request.tool !== 'present' && request.tool !== SESSION_QUERY_TOOL && !memberTools.includes(request.tool) && !alwaysShared && !shared && !planExitBridge && !teamTaskBridge) {
        throw new Error(`tool "${request.tool}" is not shared to this harness`)
      }
      const outcome = await executeDshTool(this.ctx as unknown as ServiceLookup, {
        name: request.tool,
        arguments: request.arguments ?? {},
        agent: turn.agent,
        // Static global-pointer calls retain the original no-toolSet semantics on DSH 0.2,
        // while DSH 0.3+ dispatches against the captured turn step.
        ...(request.source === 'session-bound' || turn.lease.admission instanceof StepAdmission
          ? { toolSet: turn.lease.admission } : {}),
        signal: requestSignal,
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
      clearTimeout(timeoutTimer)
      for (const cleanup of cleanups) cleanup()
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
      if (this.nativeCompaction === undefined) {
        throw new Error(`native handoff: required services unavailable (${nativeHandoffInject().join(', ')})`)
      }
      const source = state.lastRunHarness
      const position = source === undefined ? undefined : state.bindings[source]?.projectedEvents
      if (source !== undefined && position !== undefined && Number(payload.agent.session.seq) < position) {
        state = { ...await this.state.dropBinding(payload.agent.session, source), lastRunHarness: source }
      }
      if (payload.agent.session.header.isSeeded) {
        await this.state.inheritParentNotes(payload.agent.session).catch(() => {})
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
          ...(payload.agent.session.header.isSeeded ? { forkFallback: true } : {}),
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
    /**
     * True when this handoff is a fallback for a seeded fork whose CLI does
     * not support native fork at the cut (or whose native fork failed).
     * Uses deterministic notes + pre-fork transcript delivery without calling
     * a source harness for summarization.
     */
    readonly forkFallback?: boolean
  }): Promise<{ readonly envelope: HandoffEnvelope; readonly prompt: string; readonly steps: number }> {
    // The workspace's project notes ride every handoff as a bounded excerpt.
    // A missing or unreadable file is ordinary absence — readProjectNotes
    // reports it as undefined, and the handoff proceeds without the carrier.
    const projectNotes = await readProjectNotes(
      workspaceProjectNotesFile(input.workspaceCwd, this.config.handoffRoot ?? DEFAULT_HANDOFF_ROOT),
    )
    const notes = await readNotes(join(input.directory, NOTES_FILE))
    const memoKey = [
      input.target,
      input.requestedMode,
      input.forkFallback ? 'fork' : 'handoff',
      String(input.limits.summaryBudgetTokens),
      userMessageText(input.currentMessages),
      // Conversation-progress fingerprint: the same user text at two different
      // transcript positions is two different handoffs, and reusing the earlier
      // envelope would hand the target a brief the newer turns already
      // superseded. Event count is monotonic per Session and cheap to read.
      String(input.agent.session.snapshotEvents().length),
      // Session- and project-notes freshness: the envelope quotes both files,
      // so inheriting pre-fork notes or editing them between turns must never
      // be masked by a stale memoized envelope.
      notes?.updatedAt ?? 'no-notes',
      projectNotes?.updatedAt ?? 'no-project-notes',
    ].join('|')
    const memo = this.handoffMemo.get(String(input.agent.session.id))
    if (memo !== undefined && memo.inputKey === memoKey) {
      return { envelope: memo.envelope, prompt: memo.prompt, steps: 0 }
    }
    // Auto walks the ladder: fresh notes carry the handoff on their own;
    // anything else routes through the source harness's summary, whose digest
    // floor keeps the envelope bounded even when no harness can be asked.
    // For a fork fallback, never invoke source-harness summarization (the
    // source thread may have moved past the fork cut or belong to a different
    // point in history); deliver inherited pre-fork notes + pre-fork transcript.
    const source = input.forkFallback ? undefined : this.summarySource(input.state, input.target)
    const strategy: HandoffStrategy = input.forkFallback
      ? input.requestedMode === 'minimal' ? 'minimal' : 'notes'
      : input.requestedMode === 'auto'
        ? notes !== undefined && !this.notesStale(notes, input.limits)
          ? 'notes'
          : 'summary'
        : input.requestedMode
    let summary: string | undefined
    let steps = 0
    let fellBackFrom: HandoffStrategy | undefined
    let fallbackReason: string | undefined
    if (input.forkFallback) {
      if (input.requestedMode === 'summary') {
        fellBackFrom = 'summary'
        fallbackReason = 'fork cut delivers pre-fork session notes and transcript without source summarization'
      }
    } else if (strategy === 'summary' && source !== undefined) {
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
    } else if (strategy === 'summary' && input.state.lastRunHarness === input.target) {
      fellBackFrom = 'summary'
      fallbackReason = 'same-harness branch starts a fresh native session with the deterministic digest'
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
      ...((input.forkFallback || strategy === 'notes' || input.requestedMode === 'auto') && notes !== undefined ? { notes } : {}),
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
    if (last === undefined || (last === target && state.pendingCompaction?.harness !== target)) return undefined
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
      const result = await this.runProfileTurn(input.source.provider, {
        agent: input.agent,
        dshSessionId: input.agent.session.id,
        cwd: input.agent.session.header.cwd ?? input.directory,
        mode: 'default',
        permission: this.permission(input.agent.session),
        unifiedPrompt: SUMMARIZE_SYSTEM_PROMPT,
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
            const current = this.permission(input.agent.session)
            if (current.sandbox === 'danger-full-access' && current.approval === 'never') return true
            const approval = this.ctx.get('approval')
            if (approval === undefined) return false
            const reason = formatApprovalReason({
              locale: resolveApprovalLocale(this.ctx),
              harness: input.source.harness,
              toolName: ask.toolName,
              arguments: ask.arguments,
              ...(ask.reason === undefined ? {} : { rawReason: ask.reason }),
            })
            const outcome = await approval.request(productApproval({
              agent: input.agent,
              toolName: ask.toolName,
              callId: ToolCallId(`${input.source.harness}:${ask.nativeCallId}`),
              reason,
              signal: ask.signal,
            }, { bridgeRead: ask.bridgeRead, action: actionText(ask.arguments, Infinity), onApprovalError: ask.onApprovalError }))
            return outcome === 'allowed-once'
          },
          ask: async () => ({ selected: [] }),
        },
        emit: event => { card.accept(event) },
        steering: () => {},
      }, true) // Internal handoff summaries do not describe the user's latest request context.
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
        system: SUMMARIZE_SYSTEM_PROMPT,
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
