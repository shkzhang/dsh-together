import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'
import type { HarnessPermission } from './permissions.ts'

/** Harnesses selectable for the next DSH turn. */
export type HarnessId = 'dsh' | 'codex' | 'claude'

/** Collaboration modes shared by the first Codex and Claude Code adapters. */
export type HarnessMode = 'default' | 'plan'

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
  readonly updatedAt: string
}

/** Sidecar state used to resume external sessions without changing DSH JSONL. */
export interface FederatedSessionState {
  readonly schema: 'dsh.federated.state.v1'
  readonly dshSessionId: string
  readonly selected: HarnessSelection
  readonly bindings: Partial<Record<ExternalHarnessId, HarnessBinding>>
  /**
   * Harness that actually served the latest external turn. A Session whose
   * selection still matches it continues inside the product session;
   * any other value means the next turn needs a handoff document.
   */
  readonly lastRunHarness?: ExternalHarnessId
  /**
   * True when the next external turn must carry the DSH conversation to the
   * product. A route change sets it; completing one external turn clears it.
   */
  readonly handoffRequired?: boolean
  /**
   * Edit queued by `/harness edit`: the next turn replaces the transcript rows
   * the edited turn produced, and — when the product can rewrite its own
   * history — that native turn as well.
   */
  readonly pendingEdit?: {
    readonly harness: HarnessId
    readonly turnId?: string
    readonly promptUuid?: string
    readonly rewindToUuid?: string
    readonly range: {
      readonly startSeq: SessionSeq
      readonly endSeq: SessionSeq
      readonly shadowed: readonly SessionSeq[]
    }
  }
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

/** One model exposed by an external Harness, from its native catalog or the profile. */
export interface HarnessModelInfo {
  readonly id: string
  readonly name: string
  readonly description?: string
  /** Wire model this alias resolves to when the product reports one; absent for direct ids. */
  readonly resolvedModel?: string
  /** Effort levels this model accepts; absent when the product exposes none. */
  readonly reasoningEfforts?: readonly HarnessReasoningEffort[]
  /** Effort selected when the user chooses no explicit level. */
  readonly defaultReasoningEffort?: string
}

/** Assistant content delivered as one provider-complete block or message. */
export interface HarnessAssistantEvent {
  readonly type: 'assistant'
  readonly id: string
  readonly phase: 'commentary' | 'final' | 'unknown'
  readonly content: readonly ContentBlock[]
  readonly model?: string
  readonly usage?: TokenUsage
}

/**
 * One assistant text delta from the product's own stream, published as a
 * transient DSH live chunk and later replaced by the assembled message.
 */
export interface HarnessAssistantDeltaEvent {
  readonly type: 'assistant-delta'
  /** Product-issued item id the delta belongs to. */
  readonly id: string
  readonly text: string
}

/** A native tool became visible before or as it started. */
export interface HarnessToolStartedEvent {
  readonly type: 'tool-started'
  readonly id: string
  readonly name: string
  readonly arguments: unknown
}

/** A native tool settled with its complete display result. */
export interface HarnessToolCompletedEvent {
  readonly type: 'tool-completed'
  readonly id: string
  readonly output: string
  readonly isError: boolean
  readonly meta?: Record<string, unknown>
}

/** Informational provider state retained only by the active turn driver. */
export interface HarnessStatusEvent {
  readonly type: 'status'
  readonly status: string
  readonly detail?: string
}

/** Ordered events accepted by the DSH projector. */
export type HarnessEvent =
  | HarnessAssistantEvent
  | HarnessAssistantDeltaEvent
  | HarnessToolStartedEvent
  | HarnessToolCompletedEvent
  | HarnessStatusEvent

/** Human interaction callbacks implemented with DSH's existing UI services. */
export interface HarnessInteractionBridge {
  approve(input: {
    readonly nativeCallId: string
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
    readonly options?: readonly string[]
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
export interface HarnessTurnRequest {
  readonly agent: Agent
  readonly dshSessionId: SessionId
  readonly cwd: string
  readonly mode: HarnessMode
  /**
   * Permission snapshot this turn runs under. Providers translate it into
   * their native sandbox and permission controls, never wider than the DSH
   * knob it came from.
   */
  readonly permission: HarnessPermission
  /** Explicit model selected in the Harness UI, if any. */
  readonly model?: string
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
  readonly binding?: HarnessBinding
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

/** Runtime adapter for one full Harness. */
export interface HarnessProvider {
  readonly info: HarnessProviderInfo
  /** Probe the product's native model catalog; absent leaves profile rows authoritative. */
  listModels?(): Promise<readonly HarnessModelInfo[]>
  runTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult>
}
