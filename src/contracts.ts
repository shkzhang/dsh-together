import type { NativeCommand } from './session-commands.ts'
import type { HandoffMode } from './handoff-v2.ts'
import type { NativeQuota } from './native-quota.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, ContextFormed, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'
import type { HarnessPermission } from './permissions.ts'
import type { HARNESS_IDS } from './harness-ids.ts'

/** Identity of one retained native connection; invalid after that connection closes. */
export type HarnessContinuationId = Branded<'HarnessContinuationId'>

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'federated-command': { readonly kind: 'federated-command'; readonly harness: ExternalHarnessId; readonly name: string; readonly session: string } & ContextFormed
    'federated-background': {
      readonly kind: 'federated-background'
      readonly harness: HarnessId
      /** Present only on an inbox wake; never sent back to the native product. */
      readonly continuation?: HarnessContinuationId
      readonly nativeId?: string
    } & ContextFormed
    'federated-synthetic': {
      readonly kind: 'federated-synthetic'
      readonly phase: 'prompt' | 'suffix' | 'after-turn'
      readonly requestId?: string
      readonly hookId?: string
    } & ContextFormed
  }
}

/** Harnesses selectable for the next DSH turn. */
export type HarnessId = typeof HARNESS_IDS[number]

/** Collaboration modes shared by the Codex, Claude Code, and ZCode adapters. */
export type HarnessMode = 'default' | 'plan'

/** Unified Harness and mode defaults applied to a Session without sidecar state. */
export interface NewConversationDefaults {
  readonly harness: HarnessId
  readonly mode: HarnessMode
}

/** Harnesses executed outside the DSH model loop. */
export type ExternalHarnessId = Exclude<HarnessId, 'dsh'>

/** Per-session routing choice. */
export interface HarnessSelection {
  readonly harness: HarnessId
  readonly mode: HarnessMode
  /** Explicit native model for an external Harness; absent means native default. */
  readonly model?: string
  /** Explicit native reasoning effort for an external Harness; absent means the selected model's default. */
  readonly effort?: string
  readonly previousHarness?: HarnessId
}

/** Native session identity retained for one external Harness. */
export interface HarnessBinding {
  /** Replaced by the latest catalog from this native session. */
  readonly commands?: readonly NativeCommand[]
  readonly nativeSessionId: string
  readonly cursor: number
  /** Native turn the last DSH turn produced; an edit reverts from here. */
  readonly turnId?: string
  /** Client uuid of the last Claude prompt, which an edit drops turn-wise. */
  readonly promptUuid?: string
  /** Chain entry before that prompt; a Claude edit resumes after it. */
  readonly rewindToUuid?: string
  /** Last chain entry that Claude turn produced: the next edit's resume point. */
  readonly lastUuid?: string
  readonly model?: string
  readonly transcriptPath?: string
  /**
   * DSH log position this binding was last written at. A log that now sits
   * below it was rewound out of band (a restore or rewind feature), so the
   * native thread already holds turns this Session no longer shows.
   */
  readonly projectedEvents?: number
  readonly updatedAt: string
}

/** Sidecar state used to resume external sessions without changing DSH JSONL. */
export interface FederatedSessionState {
  readonly schema: 'dsh.federated.state.v1'
  readonly dshSessionId: string
  /** Parent DSH Session id when this Session was created as a seeded fork. */
  readonly parentSessionId?: string
  /** First human user-message id recorded in this Session, used to identify fork lineage even when headers omit parentSession. */
  readonly anchorUserId?: string
  readonly selected: HarnessSelection
  readonly bindings: Partial<Record<ExternalHarnessId, HarnessBinding>>
  /**
   * Harness that most recently accepted external input, even if its turn was
   * interrupted. A Session whose
   * selection still matches it continues inside the product session;
   * any other value means the next turn needs a handoff document.
   */
  readonly lastRunHarness?: ExternalHarnessId
  /**
   * True when the next external turn must carry the DSH conversation to the
   * product. A route change sets it; confirmed receipt by the selected
   * Harness clears it without waiting for the whole turn to finish.
   */
  readonly handoffRequired?: boolean
  /** One fresh external conversation, consumed on receipt, never by the summary turn. */
  readonly pendingCompaction?: { readonly harness: ExternalHarnessId; readonly mode: HandoffMode }
  readonly updatedAt: string
}

/** Capability availability advertised by one adapter. */
export type HarnessCapabilityAvailability = 'native' | 'bridged' | 'conditional' | 'unavailable'

/** One capability shown by `/harness` and copied into each handoff document. */
export interface HarnessCapability {
  readonly id: string
  readonly availability: HarnessCapabilityAvailability
  readonly detail: string
}

/** Provider-neutral metadata for a registered Harness adapter. */
export interface HarnessProviderInfo {
  readonly id: ExternalHarnessId
  readonly name: string
  readonly transport: 'managed-cli' | 'managed-sdk' | 'attached-native-host'
  readonly capabilities: readonly HarnessCapability[]
  /** Models configured for this provider in the active DSH profile. */
  readonly models: readonly HarnessModelInfo[]
  /** Model used when no explicit per-session override is selected. */
  readonly defaultModel?: string
}

/** One reasoning effort level a model accepts. */
export interface HarnessReasoningEffort {
  readonly id: string
  /** Short product label; defaults to the id when the product exposes none. */
  readonly name: string
  readonly description?: string
}

/** Public model features that can be shown and cached without provider configuration. */
export const NATIVE_MODEL_FEATURES = ['image_in', 'video_in', 'tool_use', 'always_thinking'] as const

/** One model exposed by an external Harness, from its native catalog or the profile. */
export interface HarnessModelInfo {
  readonly id: string
  readonly name: string
  readonly description?: string
  /** Wire model this alias resolves to when the product reports one; absent for direct ids. */
  readonly resolvedModel?: string
  /**
   * Native provider this row selects inside the product, when its model
   * interface is addressable per turn (ZCode's `modelSelection`). Absent when
   * the product takes the bare model id alone.
   */
  readonly providerId?: string
  /**
   * Context capacity the product's own catalog advertises for this model, when
   * it resolves capacity there instead of reporting it per turn. A product that
   * reports capacity with a turn's usage leaves this absent.
   */
  readonly contextWindow?: number
  /** Features explicitly advertised for this exact model alias. */
  readonly nativeFeatures?: readonly (typeof NATIVE_MODEL_FEATURES)[number][]
  /** Effort levels this model accepts; absent when the product exposes none. */
  readonly reasoningEfforts?: readonly HarnessReasoningEffort[]
  /** Older model IDs representing individual efforts of this same model. */
  readonly reasoningModelAliases?: readonly { readonly id: string; readonly effort: string }[]
  /** Effort selected when the user chooses no explicit level. */
  readonly defaultReasoningEffort?: string
}

/** Assistant content delivered as one provider-complete block or message. */
export interface HarnessAssistantEvent {
  readonly type: 'assistant'
  readonly id: string
  readonly phase: 'commentary' | 'final' | 'unknown'
  readonly content: readonly ContentBlock[]
  /** Optional streamed identities, aligned with content blocks in their native order. */
  readonly blockIds?: readonly string[]
  readonly model?: string
  readonly usage?: TokenUsage
}

/**
 * Route capacity the product advertises for the turn it is running, which no
 * assistant message carries. A product that keeps its own agent loop resolves
 * capacity inside its own catalog instead of a DSH `llm` adapter, so the
 * `request/context` row that carries it for context pressure has to come from
 * the product's own report.
 */
export interface HarnessAccountingEvent {
  readonly type: 'accounting'
  /** Route the capacity applies to. */
  readonly model?: string
  /** Maximum combined request and response context the route advertises. */
  readonly contextWindow: number
}

/** Completion of one native run, independent of whether its answer text repeats. */
export interface HarnessRunSettledEvent {
  readonly type: 'run-settled'
  /** Commentary when another native run will continue the same DSH turn; otherwise final. */
  readonly phase?: 'commentary'
}

/** Native background input or task metadata retained verbatim in the shared transcript. */
export interface HarnessNativeNoticeEvent {
  readonly type: 'native-notice'
  readonly id: string
  readonly summary: string
  readonly text: string
  /** Input already delivered to the native model, rather than task status metadata. */
  readonly modelInput: boolean
}

/**
 * One assistant delta from the product's own stream, published as a transient
 * DSH live chunk and later replaced by the assembled message.
 */
export interface HarnessAssistantDeltaEvent {
  readonly type: 'assistant-delta'
  /** Product-issued item id the delta belongs to. */
  readonly id: string
  readonly text: string
  /** Output channel the delta writes; absent means assistant text. */
  readonly channel?: 'reasoning'
}

/**
 * One streamed fragment of a native tool call's arguments. The fragments
 * concatenate into the arguments the settled tool-call block carries, so the
 * live surface shows the call forming while the model writes it.
 */
export interface HarnessToolArgsDeltaEvent {
  readonly type: 'tool-args-delta'
  /** Product-issued call id the fragment belongs to. */
  readonly id: string
  /** Card-facing tool name, as the settled call will carry it. */
  readonly name: string
  readonly delta: string
}

/** How the adapter supplied an instruction to the external Harness. */
export type InstructionDeliveryChannel = 'system' | 'retained' | 'rules' | 'prefix'

/** A native tool became visible before or as it started. */
export interface HarnessToolStartedEvent {
  readonly type: 'tool-started'
  readonly id: string
  /** Usage reported for the model response that requested this tool. */
  readonly usage?: TokenUsage
  /** False when the provider's history API cannot look up this call as a native item. */
  readonly historyItem?: false
  readonly name: string
  readonly arguments: unknown
}

/** A native tool settled with its complete display result. */
export interface HarnessToolCompletedEvent {
  readonly type: 'tool-completed'
  readonly id: string
  readonly output: string
  readonly isError: boolean
  /** A denied review can be the last visible result even when the CLI sends no more text. */
  readonly approvalServiceError?: true
  readonly meta?: Record<string, unknown>
  /** Original registry blocks verified by a durable shared-tool receipt. */
  readonly content?: readonly ContentBlock[]
  /** Original registry arguments, not a truncated member-activity preview. */
  readonly presentationArguments?: string
  /** Original tool presentation metadata, separate from native transport metadata. */
  readonly presentationMeta?: import('@deepseek-ai/dsh-util-values').JsonValue
}

/**
 * One normalized fact from inside a running external subagent. Assistant
 * frames carry the subagent's own content blocks (prose, reasoning, tool
 * calls — the shared block vocabulary); result frames settle those calls.
 */
export type HarnessSidechainFrame =
  | {
    readonly kind: 'assistant'
    readonly blocks: readonly ContentBlock[]
    /** API message shared by live frames and split saved transcript records. */
    readonly nativeMessageId?: string
    readonly model?: string
  }
  | {
    readonly kind: 'tool-result'
    /** The subagent-internal tool call id this result settles. */
    readonly id: string
    readonly output: string
    readonly isError: boolean
  }

/** A sidechain fact of the external subagent spawned by one Agent tool call. */
export interface HarnessSidechainEvent {
  readonly type: 'sidechain'
  /** Native id of the Agent call whose subagent reported this frame. */
  readonly parent: string
  readonly frame: HarnessSidechainFrame
}

/** Consumer of one external subagent's sidechain activity. */
export interface HarnessSidechainSink {
  /**
   * A provider tool call opened. The sink recognizes delegation using the
   * provider and its normalized tool name.
   * @param nativeId - native id of the opened call.
   * @param name - card-facing call name.
   * @param argsText - JSON text of the call arguments.
   */
  opened(nativeId: string, name: string, argsText: string): void
  /** One sidechain frame arrived for a call the sink tracks. */
  frame(event: HarnessSidechainEvent): void
  /**
   * A native call settled with its complete result.
   * @param output - result text as it landed on the parent transcript.
   */
  settled(nativeId: string, output: string, isError: boolean): void
}

/** Informational provider state retained only by the active turn driver. */
export interface HarnessStatusEvent {
  readonly type: 'status'
  readonly status: string
  readonly detail?: string
}

/** One model-request failure a product reported, together with its retry plan. */
export interface HarnessModelRetryFailure {
  /** Human-readable failure the product reported. */
  readonly message: string
  /** Stable machine code, when the product names one. */
  readonly code: string
  /** HTTP status of the failed attempt, when it had one. */
  readonly status?: number
}

/**
 * One retry of the product's own model request. A product retries transient
 * upstream failures inside the turn, long before DSH sees a terminal error.
 * The released V4 relationship contract ties llm/retry to the open native
 * request/header, which a projected turn never has, so projectors keep these
 * facts off the DSH log.
 */
export type HarnessModelRetryEvent =
  | {
    readonly type: 'model-retry'
    /** The product scheduled a retry after a failed attempt. */
    readonly phase: 'scheduled'
    /** 1-based attempt the product is about to run. */
    readonly retry: number
    /** Attempt budget the product reports, when it names one. */
    readonly maxRetries?: number
    /** Wait before the attempt, in milliseconds. */
    readonly delayMs: number
    readonly failure: HarnessModelRetryFailure
  }
  | {
    readonly type: 'model-retry'
    /** The wait ended and the product started that attempt. */
    readonly phase: 'started'
    readonly retry: number
  }

/** Full native task snapshot, observed without running the DSH todo tool. */
export interface HarnessTasksEvent {
  readonly type: 'tasks'
  readonly todos: import('@deepseek-ai/dsh-tool-todo').TodoItem[]
}

/** Ordered events accepted by the DSH projector. */
export type HarnessEvent =
  | { readonly type: 'native-context'; readonly threadId: string; readonly state: 'unknown' | 'compacted' | 'sample'; readonly contextTokens?: number; readonly contextWindow?: number }
  | HarnessTasksEvent
  | HarnessAssistantEvent
  | HarnessAssistantDeltaEvent
  | HarnessToolArgsDeltaEvent
  | HarnessToolStartedEvent
  | HarnessToolCompletedEvent
  | HarnessSidechainEvent
  | HarnessStatusEvent
  | HarnessModelRetryEvent
  | HarnessAccountingEvent
  | HarnessRunSettledEvent
  | HarnessNativeNoticeEvent

/**
 * One choice a product offers the human. A product that carries a per-choice
 * explanation (Claude Code's AskUserQuestion does) keeps it in `description`,
 * which the question surface renders under the label instead of dropping the
 * context the product wrote.
 */
export interface HarnessAskOption {
  readonly label: string
  readonly description?: string
}

/** Human interaction callbacks implemented with DSH's existing UI services. */
export interface HarnessInteractionBridge {
  approve(input: {
    readonly nativeCallId: string
    /** Receives the diagnostic only for a failed automatic review that denied this call. */
    readonly onApprovalError?: (message: string) => void
    readonly bridgeRead?: import('./readonly-approval.ts').ReadRule
    readonly toolName: string
    readonly reason?: string
    readonly arguments?: unknown
    readonly signal: AbortSignal
  }): Promise<boolean>
  ask(input: {
    readonly id: string
    readonly question: string
    readonly header?: string
    readonly detail?: string
    /** Choices, either bare labels or labels with their product-written explanation. */
    readonly options?: readonly (string | HarnessAskOption)[]
    readonly multiSelect?: boolean
    readonly signal: AbortSignal
  }): Promise<{ readonly selected: readonly string[]; readonly custom?: string }>
}

/** One mid-turn user message forwarded into a product's active turn. */
export interface HarnessSteerMessage {
  readonly text: string
  /** Images attached to that message, already decoded by the attachment service. */
  readonly images: readonly HarnessTurnImage[]
}

/**
 * Deliver one mid-turn user message into the product's active turn. A rejection
 * returns the message to the DSH inbox, where the next step consumes it as an
 * ordinary turn, so no input is lost when the product refuses it.
 */
export type HarnessSteerSink = (message: HarnessSteerMessage) => Promise<void>

/**
 * Registration the runtime hands a provider for one turn. A provider that can
 * accept input while its turn runs calls it with its own sink once the native
 * turn exists; a provider that cannot leaves mid-turn input to the next step.
 */
export type HarnessSteeringRegistrar = (sink: HarnessSteerSink) => void

/** Inputs for one external turn. */
/** Launch line of the dsh-remote-ssh MCP server for one mirror workspace. */
export interface RemoteMcpInjection {
  readonly command: string
  readonly args: readonly string[]
  /** Environment entries required by the launch command, such as Electron Node mode. */
  readonly env?: Readonly<Record<string, string>>
}

export interface OrbitTools {
  readonly endpoint?: { url: string; headers: readonly { name: string; value: string }[] }
  readonly tools: readonly import('@deepseek-ai/dsh-llm').ToolSchema[]
  execute(name: string, args: Readonly<Record<string, unknown>>): Promise<{ result: object; isError?: boolean }>
}

/** Ordinary turns have a DSH owner. Isolated Orbit turns never impersonate a DSH Agent. */
export type HarnessTurnRequest = ({ readonly agent: Agent; readonly orbit?: never } | { readonly orbit: OrbitTools; readonly agent?: never }) & {
  /** Exact slash command explicitly selected in the session's native directory. */
  readonly nativeCommand?: string
  /** Replace the command set for the native session owning this turn. */
  readonly onCommands?: (session: string, rows: readonly NativeCommand[]) => void
  /** Member delegation policy; omission preserves the ordinary Harness behavior. */
  readonly allowSubagents?: boolean
  readonly dshSessionId: SessionId
  /** Attach to already-running native work; the wake's prompt must not be sent again. */
  readonly continuation?: HarnessContinuationId
  readonly cwd: string
  readonly mode: HarnessMode
  /**
   * Report the native session identity the moment the product owns it — right
   * after thread creation or resume, long before the turn settles. The host
   * persists it immediately, so a turn that later fails (product error,
   * stream loss, abort) still leaves the binding behind and the next message
   * resumes the same native session instead of handing off to a fresh one.
   * Called at most once per turn; the settled turn's own binding supersedes it.
   */
  readonly onBinding?: (binding: HarnessBinding) => void
  /** Persist the native identity before sending input, without marking a handoff delivered. */
  readonly persistBinding?: (binding: HarnessBinding) => Promise<void>
  /**
   * Persist native confirmation that the current prompt was received, before
   * projecting its output. Allocation, load replay, and writing to stdin are
   * not confirmation. The binding reserves this turn's cursor even if the
   * prompt later fails or is cancelled. Called at most once per DSH turn.
   */
  readonly onPromptAccepted?: (binding: HarnessBinding) => Promise<void>
  /**
   * Permission snapshot this turn runs under. Providers translate it into
   * their native sandbox and permission controls, never wider than the DSH
   * knob it came from.
   */
  readonly permission: HarnessPermission
  /** Explicit model selected in the Harness UI, if any. */
  readonly model?: string
  /**
   * Remote-workspace MCP server to inject into the product's tool surface
   * this turn: present only when the cwd is a dsh-remote-ssh mirror
   * workspace. Products without a per-turn MCP seam ignore it (and say so in
   * their capability notes).
   */
  readonly remoteMcp?: RemoteMcpInjection
  /** Verified bridge output readers for retained native-subagent projections. */
  readonly sharedToolResults?: {
    readonly receipts: import('./shared-tool-results.ts').SharedToolReceipts
    readonly names: ReadonlySet<string>
  }
  /**
   * Federated MCP server (context read, notes, shared DSH tools) to inject
   * into the product's tool surface this turn. Injected whenever the handoff
   * mode carries handoff tools or a shared tool is enabled.
   */
  readonly federatedMcp?: RemoteMcpInjection
  /** Stable fingerprint of shared DSH tools published for this turn, so persistent sessions refresh on change. */
  readonly sharedToolsSignature?: string
  /**
   * Unified handoff prompt fragment for this conversation. Providers with a
   * system-prompt seam (Codex developer instructions, Claude Code preset
   * append) inject it there; products without one carry it through
   * {@link HarnessTurnRequest.importHistory} instead.
   */
  readonly unifiedPrompt?: string
  /**
   * User-configured system-prompt fragment from the Harness settings, appended
   * to the product's own native system prompt on every turn. Providers with a
   * system-prompt seam join it after {@link HarnessTurnRequest.unifiedPrompt};
   * products without one prefix it onto the turn prompt.
   */
  readonly customSystemPrompt?: string
  /** Observe actual adapter delivery of DSH instruction text; absent when debugging is disabled. */
  readonly onInstructions?: (channel: InstructionDeliveryChannel, text: string) => void
  /** Observe new turn or steering input at native submission; absent when debugging is disabled. */
  readonly onMessage?: (textBlocks: readonly string[], images: readonly HarnessTurnImage[]) => void
  /** DSH-owned instruction excerpts of the prompt, excluding user input and attachments. */
  readonly promptInstructions?: readonly string[]
  /**
   * Bounded conversation context to import natively while the product creates
   * a fresh session for this turn. Products without an import seam ignore it
   * and consume the envelope from the prompt instead.
   */
  readonly importHistory?: {
    readonly title: string
    readonly messages: readonly {
      readonly role: 'user' | 'assistant'
      readonly content: string
    }[]
  }
  /** Explicit reasoning effort selected in the Harness UI, if any. */
  readonly effort?: string
  /**
   * Native turn this request replaces rather than continues. A product that can
   * drop a turn (Codex `thread/revert`) does so before starting this one.
   */
  readonly replacesTurnId?: string
  /**
   * Claude prompt uuid of the turn this request replaces. Together with
   * {@link rewindToUuid} the product resumes without that turn.
   */
  readonly replacesPromptUuid?: string
  /** Kept-turn chain entry a Claude rewrite resumes after. */
  readonly rewindToUuid?: string
  /**
   * Transcript range the edited message shadows instead of appending beside
   * it, so one node carries the new text and hides the rows it rewrote.
   */
  readonly replacesRange?: {
    readonly startSeq: SessionSeq
    readonly endSeq: SessionSeq
    readonly shadowed: readonly SessionSeq[]
  }
  /**
   * Prompt text for this turn: the handoff prompt when the product has to pick
   * up DSH history, otherwise the user's own message text.
   */
  readonly prompt: string
  /** Images attached to this turn, already decoded by the attachment service. */
  readonly images: readonly HarnessTurnImage[]
  readonly currentMessages: readonly UserMessage[]
  /** Handoff document written for this turn; absent when the product just continues. */
  readonly handoffPath?: string
  /** Separate user input and instructions for adapters that support structured prompt blocks. */
  readonly structuredHandoff?: {
    readonly context: string
    readonly userText: string
    readonly recordAttempt: (nativeSessionId: string) => Promise<{ readonly acknowledge: (stopReason: string) => Promise<void> }>
  }
  readonly binding?: HarnessBinding
  /** Native item ids already represented in the durable DSH Session. */
  readonly codexProjectedItemIds?: ReadonlySet<string>
  readonly signal: AbortSignal
  readonly interaction: HarnessInteractionBridge
  readonly emit: (event: HarnessEvent) => void
  /** Steering channel this turn offers; see {@link HarnessSteeringRegistrar}. */
  readonly steering: HarnessSteeringRegistrar
}

/** One decoded image handed to an external product's own image input. */
export interface HarnessTurnImage {
  /** Verified raster media type, for example `image/png`. */
  readonly mediaType: string
  /** Encoded bytes exactly as stored by the attachment service. */
  readonly data: Uint8Array
  /** Optional display name; never a filesystem path. */
  readonly name?: string
}

/** Native identity and cursor committed after one external turn. */
export interface HarnessTurnResult {
  readonly binding: HarnessBinding
  readonly status: 'completed' | 'interrupted'
}

/** Local runtime facts, distinct from model access or account authentication. */
export interface HarnessRuntimeDetails {
  readonly windowsWrapper?: boolean
  readonly status: 'resolved' | 'verified' | 'unavailable' | 'probe-failed'
  readonly source?: 'managed' | 'explicit' | 'env' | 'path' | 'bundled' | 'sdk' | 'app'
  readonly executable?: string
  readonly sdkVersion?: string
  readonly version?: string
}

/** Native skill metadata visible to the composer; filesystem paths stay with the provider. */
export interface HarnessSkill { readonly name: string; readonly description: string }

/** Runtime adapter for one full Harness. */
export interface HarnessProvider {
  /** Read a preview for the selected workspace without submitting input or binding a thread. */
  listCommands?(cwd: string, signal: AbortSignal): Promise<readonly NativeCommand[]>
  /** Discover enabled skills for this workspace without creating a native thread. */
  listSkills?(cwd: string): Promise<readonly HarnessSkill[]>
  /** Compact a bound native thread in place, without a model prompt. */
  compactThread?(thread: string, cwd: string, signal: AbortSignal): Promise<void>
  /**
   * Fork a bound native thread into an independent thread.
   * Codex takes an inclusive completed `turnId`, Claude Code takes an
   * inclusive transcript `upToMessageId`, and ACP takes `''` for an exact-tail
   * `session/fork`.
   */
  forkThread?(thread: string, lastTurnId: string, cwd: string, signal: AbortSignal, model?: string): Promise<HarnessBinding>
  /** Reject rotation while an attached runner still owns background output. */
  canRotate?(session: SessionId): boolean
  /** Drain idle native connections and discard account-specific quota before a host switch. */
  prepareAccountSwitch?(): Promise<void>
  readonly info: HarnessProviderInfo
  /** Read quota from an existing native model probe without starting a connection. */
  readQuota?(): Promise<NativeQuota>
  /** Verify the current OAuth identity before querying quota, without opening a user turn. */
  refreshOAuthQuota?(signal: AbortSignal): Promise<void>
  /** Probe the product's native model catalog; absent leaves profile rows authoritative. */
  listModels?(): Promise<readonly HarnessModelInfo[]>
  /**
   * @param probe - Whether to execute a provider's bounded local version command.
   * @returns Local runtime details, without testing account access.
   */
  inspectRuntime?(probe: boolean): Promise<HarnessRuntimeDetails>
  /** Report live activity for a read-only external child session. */
  isProjectedSubagentRunning?(sessionId: string): boolean
  runTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult>
  /**
   * @param sessionId - DSH session owning the native connection.
   * @param continuation - Connection named by an inbox wake.
   * @returns Whether that wake still has a live connection or buffered output.
   */
  hasContinuation?(sessionId: SessionId, continuation: HarnessContinuationId): boolean
  /**
   * Stop a retained native connection and await its process exit.
   * @param sessionId - DSH session whose connection must stop.
   * @returns Resolves once callbacks, SDK readers and managed children have stopped.
   */
  closeSession?(sessionId: SessionId): Promise<void>
  /**
   * Stop whatever this provider still drives, called when its registration is
   * disposed. Stopping DSH has to stop the bound product conversations too, or
   * a turn keeps running and spending quota with nobody watching it.
   */
  dispose?(): Promise<void> | void
}
