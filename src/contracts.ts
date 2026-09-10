import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SessionId, UserMessage } from '@deepseek-ai/dsh-session'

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
  readonly previousHarness?: HarnessId
}

/** Native session identity retained for one external Harness. */
export interface HarnessBinding {
  readonly nativeSessionId: string
  readonly cursor: number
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

/** Inputs for one external turn. */
export interface HarnessTurnRequest {
  readonly agent: Agent
  readonly dshSessionId: SessionId
  readonly cwd: string
  readonly mode: HarnessMode
  readonly currentMessages: readonly UserMessage[]
  readonly handoffPath: string
  readonly handoffPrompt: string
  readonly binding?: HarnessBinding
  readonly signal: AbortSignal
  readonly interaction: HarnessInteractionBridge
  readonly emit: (event: HarnessEvent) => void
}

/** Native identity and cursor committed after one external turn. */
export interface HarnessTurnResult {
  readonly binding: HarnessBinding
  readonly status: 'completed' | 'interrupted'
}

/** Runtime adapter for one full Harness. */
export interface HarnessProvider {
  readonly info: HarnessProviderInfo
  runTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult>
}
