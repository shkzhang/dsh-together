import type { Message, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { isHandoffMessage } from './providers/claude-task-events.ts'
import type {
  ExternalHarnessId,
  FederatedSessionState,
  HarnessProviderInfo,
} from './contracts.ts'
import { atomicWriteJson } from './state.ts'

/** Stable cross-Harness context document written before every external turn. */
export interface HandoffDocument {
  readonly schema: 'dsh.handoff.v1'
  readonly generatedAt: string
  readonly dshSessionId: string
  readonly cwd: string
  readonly route: {
    readonly from: string
    readonly to: ExternalHarnessId
    readonly mode: 'default' | 'plan'
  }
  readonly bindings: FederatedSessionState['bindings']
  readonly history: readonly Message[]
  readonly currentInput: readonly UserMessage[]
  readonly capabilities: readonly HarnessProviderInfo[]
  readonly workspace: {
    readonly authority: 'workspace-and-git'
    readonly note: string
  }
}

/** Build a bounded, lossless JSON handoff from DSH's current model surface. */
export function createHandoffDocument(input: {
  readonly session: Session
  readonly state: FederatedSessionState
  readonly target: ExternalHarnessId
  readonly currentMessages: readonly UserMessage[]
  readonly providers: readonly HarnessProviderInfo[]
  readonly maxHistoryMessages: number
}): HandoffDocument {
  const cwd = input.session.header.cwd
  if (cwd === undefined) {
    throw new Error('federated-harness: a handoff document requires a Session workspace')
  }
  const history = input.session.deriveMessages().filter(isHandoffMessage).slice(-input.maxHistoryMessages)
  return {
    schema: 'dsh.handoff.v1',
    generatedAt: new Date().toISOString(),
    dshSessionId: String(input.session.id),
    cwd,
    route: {
      from: input.state.selected.previousHarness ?? 'dsh',
      to: input.target,
      mode: input.state.selected.mode,
    },
    bindings: structuredClone(input.state.bindings),
    history: structuredClone(history),
    currentInput: structuredClone(input.currentMessages),
    capabilities: structuredClone(input.providers),
    workspace: {
      authority: 'workspace-and-git',
      note: 'Treat the current workspace and Git state as authoritative when they differ from conversation text.',
    },
  }
}

/** Persist the exact handoff document with owner-only permissions. */
export function writeHandoff(path: string, document: HandoffDocument): Promise<void> {
  return atomicWriteJson(path, document)
}

/** Prompt that transfers control without copying the complete transcript into argv. */
export function handoffPrompt(path: string, target: ExternalHarnessId, mode: 'default' | 'plan'): string {
  const modeInstruction = mode === 'plan'
    ? 'Work in plan mode: inspect and reason, but do not make workspace changes until the user approves a plan.'
    : 'Continue in the normal implementation mode.'
  return [
    'Continue the DeepSeek Harness session.',
    `The synchronized context is in ${JSON.stringify(path)} using schema dsh.handoff.v1.`,
    'Read that file before acting. Treat the workspace and Git state as current truth.',
    'Continue the newest user request in that document and keep the native session context.',
    `Target Harness: ${target}. ${modeInstruction}`,
  ].join('\n')
}
