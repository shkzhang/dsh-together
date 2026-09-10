/**
 * Session-scoped Harness selection and external-turn projection into DSH.
 * @module dsh-federated-harness/runtime
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-commands'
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
} from './contracts.ts'
import { createHandoffDocument, handoffPrompt, writeHandoff } from './handoff.ts'
import { DshTurnProjector } from './projector.ts'
import { FederatedStateStore } from './state.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    federatedHarness: FederatedHarnessRuntime
  }
}

/** Resolved runtime settings independent from either product adapter. */
export interface FederatedHarnessRuntimeConfig {
  readonly handoffRoot: string
  readonly defaultHarness: HarnessId
  readonly defaultMode: HarnessMode
  readonly maxHistoryMessages: number
}

interface PreStepPayload {
  readonly agent: Agent
  readonly messages: UserMessage[]
  readonly turn: number
  readonly step: number
  readonly signal: AbortSignal
}

function isHarness(value: string): value is HarnessId {
  return value === 'dsh' || value === 'codex' || value === 'claude'
}

function isMode(value: string): value is HarnessMode {
  return value === 'default' || value === 'plan'
}

function parseSelection(rawInput: string):
  | { readonly kind: 'show' }
  | { readonly kind: 'select'; readonly harness: HarnessId; readonly mode?: HarnessMode }
  | { readonly kind: 'error'; readonly message: string } {
  const trimmed = rawInput.trim()
  if (trimmed === '' || trimmed === 'status') return { kind: 'show' }
  const parts = trimmed.split(/\s+/u)
  if (parts.length > 2) {
    return { kind: 'error', message: 'Usage: /harness [dsh|codex|claude] [default|plan]' }
  }
  const harness = parts[0]
  if (harness === undefined || !isHarness(harness)) {
    return { kind: 'error', message: 'Harness must be one of dsh, codex, or claude.' }
  }
  const rawMode = parts[1]
  if (rawMode !== undefined && !isMode(rawMode)) {
    return { kind: 'error', message: 'Mode must be default or plan.' }
  }
  return { kind: 'select', harness, ...(rawMode === undefined ? {} : { mode: rawMode }) }
}

function bindingLine(id: ExternalHarnessId, state: FederatedSessionState): string {
  const binding = state.bindings[id]
  if (binding === undefined) return `- ${id}: no native session`
  const model = binding.model === undefined ? '' : `, model ${binding.model}`
  return `- ${id}: ${binding.nativeSessionId}${model}, cursor ${binding.cursor}`
}

/** Federated Harness controller mounted once in the DSH Host. */
export class FederatedHarnessRuntime extends Service {
  private readonly providers = new Map<ExternalHarnessId, HarnessProvider>()
  private readonly state: FederatedStateStore

  constructor(ctx: Context, private readonly config: FederatedHarnessRuntimeConfig) {
    super(ctx, 'federatedHarness')
    this.state = new FederatedStateStore(
      config.handoffRoot,
      config.defaultHarness,
      config.defaultMode,
    )
    ctx.on('agent/pre-step', (payload, next) => this.preStep(payload, next))
    ctx.inject(['commands'], (commandCtx) => {
      commandCtx.commands.register({
        name: 'harness',
        description: 'Show or select the Harness and collaboration mode for this Session',
        input: { hint: '[dsh|codex|claude] [default|plan]' },
        handler: async ({ agent, rawInput }) => {
          const parsed = parseSelection(rawInput)
          if (parsed.kind === 'error') return { kind: 'error', text: parsed.message }
          try {
            const state = parsed.kind === 'show'
              ? await this.state.read(agent.session)
              : await this.select(
                  agent,
                  parsed.harness,
                  parsed.mode ?? (await this.state.read(agent.session)).selected.mode,
                )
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
      return () => {
        if (this.providers.get(provider.info.id) === provider) {
          this.providers.delete(provider.info.id)
        }
      }
    }, `federatedHarness.register(${JSON.stringify(provider.info.id)})`)
  }

  /** Return immutable provider metadata in stable Harness order. */
  list(): readonly HarnessProviderInfo[] {
    return ['codex', 'claude']
      .flatMap(id => {
        const provider = this.providers.get(id as ExternalHarnessId)
        return provider === undefined ? [] : [provider.info]
      })
  }

  /**
   * Select the backend used by the next turn.
   * @param agent Exact Session owner.
   * @param harness DSH or one registered external Harness.
   * @param mode Default or plan collaboration mode.
   * @returns Persisted sidecar state after the selection.
   */
  async select(agent: Agent, harness: HarnessId, mode: HarnessMode): Promise<FederatedSessionState> {
    if (harness !== 'dsh' && !this.providers.has(harness)) {
      throw new Error(`federated-harness: ${harness} is not enabled in this profile`)
    }
    const planMode = this.ctx.get('planMode')
    if (harness === 'dsh' && mode === 'plan' && planMode === undefined) {
      throw new Error('federated-harness: DSH plan mode requires @deepseek-ai/dsh-plan-mode')
    }
    const current = await this.state.read(agent.session)
    const selected = current.selected.harness === harness && current.selected.mode === mode
      ? current
      : await this.state.select(agent.session, harness, mode)
    if (harness === 'dsh' && planMode !== undefined) {
      planMode.set(agent, mode === 'plan')
    }
    return selected
  }

  private describe(agent: Agent, state: FederatedSessionState): string {
    const available = ['dsh', ...this.list().map(provider => provider.id)]
    const lines = [
      `Current Harness: ${state.selected.harness}`,
      `Mode: ${state.selected.mode}`,
      `Available: ${available.join(', ')}`,
      'Native sessions:',
      bindingLine('codex', state),
      bindingLine('claude', state),
    ]
    const cwd = agent.session.header.cwd
    if (cwd !== undefined) {
      lines.push(`Handoff: ${this.state.handoffPathFor(cwd, agent.session.id)}`)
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

  private interaction(agent: Agent, projector: DshTurnProjector): HarnessInteractionBridge {
    return {
      approve: async (input) => {
        projector.accept({
          type: 'tool-started',
          id: input.nativeCallId,
          name: input.toolName,
          arguments: input.arguments ?? {},
        })
        const approval = this.ctx.get('approval')
        if (approval === undefined) return false
        const outcome = await approval.request({
          agent,
          toolName: input.toolName,
          callId: projector.callIdFor(input.nativeCallId),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          signal: input.signal,
        })
        return outcome === 'allowed-once'
      },
      ask: async (input) => {
        const userQuestions = this.ctx.get('userQuestions')
        if (userQuestions === undefined) {
          throw new Error('federated-harness: no user-questions provider is available')
        }
        const answer = await userQuestions.ask({
          questions: [{
            id: input.id,
            question: input.question,
            ...(input.header === undefined ? {} : { header: input.header }),
            ...(input.detail === undefined ? {} : { detail: input.detail }),
            ...(input.options === undefined ? {} : {
              options: input.options.map(label => ({ label })),
            }),
            ...(input.multiSelect === undefined ? {} : { multiSelect: input.multiSelect }),
          }],
          agent,
          signal: input.signal,
        })
        const item = answer.answers.find(candidate => candidate.id === input.id)
        return item === undefined
          ? { selected: [] }
          : {
              selected: [...item.selected],
              ...(item.custom === undefined ? {} : { custom: item.custom }),
            }
      },
    }
  }

  private async preStep(
    payload: PreStepPayload,
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> {
    const decision = await next()
    if (decision.kind === 'reject' || payload.signal.aborted || decision.messages.length === 0) {
      return decision
    }
    const state = await this.state.read(payload.agent.session)
    const harness = state.selected.harness
    if (harness === 'dsh') return decision
    const provider = this.providers.get(harness)
    if (provider === undefined) {
      throw new Error(`federated-harness: selected Harness "${harness}" is not enabled`)
    }
    const cwd = payload.agent.session.header.cwd
    if (cwd === undefined) {
      throw new Error('federated-harness: external Harness turns require a Session workspace')
    }
    const path = this.state.handoffPathFor(cwd, payload.agent.session.id)
    const document = createHandoffDocument({
      session: payload.agent.session,
      state,
      target: harness,
      currentMessages: decision.messages,
      providers: this.list(),
      maxHistoryMessages: this.config.maxHistoryMessages,
    })
    const projector = new DshTurnProjector(
      payload.agent.session,
      payload.turn,
      payload.step,
      harness,
      `${harness}:native`,
    )
    try {
      projector.begin(decision.messages)
      await writeHandoff(path, document)
      const result = await provider.runTurn({
        agent: payload.agent,
        dshSessionId: payload.agent.session.id,
        cwd,
        mode: state.selected.mode,
        currentMessages: decision.messages,
        handoffPath: path,
        handoffPrompt: handoffPrompt(path, harness, state.selected.mode),
        ...(state.bindings[harness] === undefined ? {} : { binding: state.bindings[harness] }),
        signal: payload.signal,
        interaction: this.interaction(payload.agent, projector),
        emit: event => { projector.accept(event) },
      })
      projector.finish()
      await this.state.bind(payload.agent.session, harness, result.binding)
      payload.signal.throwIfAborted()
      if (result.status === 'interrupted') {
        throw new Error(`federated-harness: ${provider.info.name} interrupted the turn`)
      }
      return { kind: 'enter', messages: [] }
    } catch (error: unknown) {
      try {
        projector.fail(error)
      } catch (projectionError: unknown) {
        throw new AggregateError(
          [error, projectionError],
          'federated-harness: external turn and projection cleanup both failed',
        )
      }
      throw error
    }
  }
}
