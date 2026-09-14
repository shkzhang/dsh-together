/**
 * Session-scoped Harness selection and external-turn projection into DSH.
 * @module dsh-federated-harness/runtime
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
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
  HarnessSteerSink,
  HarnessTurnImage,
  NewConversationDefaults,
} from './contracts.ts'
import type { HarnessCatalog } from './catalog.ts'
import { createHandoffDocument, handoffPrompt, writeHandoff } from './handoff.ts'
import { DshTurnProjector } from './projector.ts'
import { appendEditReplacement, editedUserMessage, lastUserTurnRange } from './edit.ts'
import {
  permissionDefaultsFrom, permissionPresetReaderFrom, readPermission,
  type HarnessPermission, type ServiceLookup,
} from './permissions.ts'
import { FederatedStateStore } from './state.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    federatedHarness: FederatedHarnessRuntime
  }
}

/** Resolved runtime settings independent from either product adapter. */
export interface FederatedHarnessRuntimeConfig {
  readonly handoffRoot: string
  readonly newConversationDefaults: NewConversationDefaults
  readonly maxHistoryMessages: number
  /** Preset keys whose approvals the plugin's own reviewer answers. */
  readonly autoApprovePresets?: readonly string[]
  /** Deployment default for "a sandboxed turn may reach the network". */
  readonly network?: () => boolean
  /** Native model catalog used to validate one model and effort pair when it is available. */
  readonly catalog?: HarnessCatalog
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

/**
 * Recognize `/harness edit <text>`.
 * @param rawInput - Command text after the command name.
 * @returns The replacement text, or undefined when the input is not an edit.
 */
export function parseEditCommand(rawInput: string): string | undefined {
  const match = /^\s*edit(?:\s+([\s\S]*))?$/u.exec(rawInput)
  return match === null ? undefined : (match[1] ?? '').trim()
}

/**
 * The person's most recent message on the Session's current surface. Injected
 * context is user-role too, but never editable.
 * @param session - Session whose surface is read.
 * @returns That message, or undefined when the Session has none.
 */
export function lastUserMessage(session: Agent['session']): UserMessage | undefined {
  const nodes = [...session.surface.nodes].sort((left, right) => left - right)
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const seq = nodes[index]
    if (seq === undefined) continue
    const event = session.eventAt(seq)
    if (event?.type === 'user/message' && event.data.source.kind === 'user') return event.data
  }
  return undefined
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

function defaultExternalModel(
  harness: Exclude<HarnessId, 'dsh'>,
  providers: ReadonlyMap<Exclude<HarnessId, 'dsh'>, HarnessProvider>,
): string | undefined {
  const provider = providers.get(harness)
  return provider?.info.defaultModel ?? provider?.info.models?.[0]?.id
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
    return { kind: 'error', message: 'Usage: /harness [dsh|codex|claude] [default|plan] [model|@native] [effort|@native]' }
  }
  const harness = parts[0]
  if (harness === undefined || !isHarness(harness)) {
    return { kind: 'error', message: 'Harness must be one of dsh, codex, or claude.' }
  }
  const rawMode = parts[1]
  if (rawMode !== undefined && !isMode(rawMode)) {
    return { kind: 'error', message: 'Mode must be default or plan.' }
  }
  const rawModel = parts[2]
  const rawEffort = parts[3]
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

/** Federated Harness controller mounted once in the DSH Host. */
export class FederatedHarnessRuntime extends Service {
  private readonly providers = new Map<ExternalHarnessId, HarnessProvider>()
  private readonly state: FederatedStateStore
  private readonly catalog: HarnessCatalog | undefined

  constructor(ctx: Context, private readonly config: FederatedHarnessRuntimeConfig) {
    super(ctx, 'federatedHarness')
    this.catalog = config.catalog
    this.state = new FederatedStateStore(
      config.handoffRoot,
      config.newConversationDefaults,
    )
    ctx.on('agent/pre-step', (payload, next) => this.preStep(payload, next))
    ctx.inject(['commands'], (commandCtx) => {
      commandCtx.commands.register({
        name: 'harness',
        description: 'Show or select the Harness and mode, or edit the last message and send it again',
        input: { hint: '[dsh|codex|claude] [default|plan] | edit <text>' },
        handler: async ({ agent, rawInput }) => {
          const replacement = parseEditCommand(rawInput)
          if (replacement !== undefined) return await this.editLastTurn(agent, replacement)
          const parsed = parseSelection(rawInput)
          if (parsed.kind === 'error') return { kind: 'error', text: parsed.message }
          try {
            const state = parsed.kind === 'show'
              ? await this.state.read(agent.session)
              : await this.select(
                  agent,
                  parsed.harness,
                  parsed.mode ?? (await this.state.read(agent.session)).selected.mode,
                  parsed.model,
                  parsed.resetModel ?? false,
                  parsed.effort,
                  parsed.resetEffort ?? false,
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
        // Unloading a provider stops the product work it still drives: a turn
        // that outlives its Session keeps spending quota unseen.
        void Promise.resolve(provider.dispose?.()).catch((error: unknown) => {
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
    return ['codex', 'claude']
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
    const planMode = this.ctx.get('planMode')
    if (harness === 'dsh' && mode === 'plan' && planMode === undefined) {
      throw new Error('federated-harness: DSH plan mode requires @deepseek-ai/dsh-plan-mode')
    }
    const current = await this.state.read(agent.session)
    const sameHarness = current.selected.harness === harness
    const selectedModel = harness === 'dsh'
      ? undefined
      : resetModel
        ? undefined
        : model ?? (sameHarness
          ? current.selected.model
          : defaultExternalModel(harness, this.providers))
    const requestedEffort = harness === 'dsh'
      ? undefined
      : resetEffort
        ? undefined
        : effort ?? (sameHarness ? current.selected.effort : undefined)
    const selectedEffort = this.supportedEffort(harness, selectedModel, requestedEffort)
    const selected = current.selected.harness === harness
      && current.selected.mode === mode
      && current.selected.model === selectedModel
      && current.selected.effort === selectedEffort
      ? current
      : await this.state.select(agent.session, harness, mode, selectedModel, selectedEffort)
    if (harness === 'dsh' && planMode !== undefined) {
      planMode.set(agent, mode === 'plan')
    }
    return selected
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

  /**
   * Send the user's last message again with replacement text. The Session log
   * stays append-only — the edited message is a new turn — and a product that
   * can rewrite its own history drops the turn being replaced before the next
   * request, so the model never sees both versions.
   * @param agent - Agent whose last message is edited.
   * @param text - Replacement text.
   * @returns Command outcome shown in the transcript.
   */
  private async editLastTurn(agent: Agent, text: string): Promise<{ kind: 'success' | 'error'; text: string }> {
    if (text.length === 0) {
      return { kind: 'error', text: 'federated-harness: /harness edit needs the replacement text' }
    }
    if (agent.status === 'running') {
      return { kind: 'error', text: 'federated-harness: stop the running turn before editing its message' }
    }
    const state = await this.state.read(agent.session)
    const harness = state.selected.harness
    const previous = lastUserMessage(agent.session)
    const range = lastUserTurnRange(agent.session)
    if (previous === undefined || range === undefined) {
      return { kind: 'error', text: 'federated-harness: this Session has no user message to edit' }
    }
    const message = editedUserMessage(previous, text)
    // Products that can drop a turn give the edit its native identity: Codex
    // reverts the turn, Claude resumes after the entry before its prompt.
    const binding = harness === 'dsh' ? undefined : state.bindings[harness]
    const rewrite = binding?.turnId !== undefined || binding?.promptUuid !== undefined
    // The next turn owns the replacement: its message shadows the range this
    // edit rewrote, so the transcript holds one message and the model never
    // reads both versions. A product that can rewrite its own history drops
    // that native turn as well.
    await this.state.update(agent.session, current => ({
      ...current,
      pendingEdit: {
        harness,
        ...(binding?.turnId === undefined ? {} : { turnId: binding.turnId }),
        ...(binding?.promptUuid === undefined ? {} : { promptUuid: binding.promptUuid }),
        ...(binding?.rewindToUuid === undefined ? {} : { rewindToUuid: binding.rewindToUuid }),
        range: { startSeq: range.startSeq, endSeq: range.endSeq, shadowed: [...range.shadowed] },
      },
      updatedAt: new Date().toISOString(),
    }))
    agent.followup(message)
    return {
      kind: 'success',
      text: `federated-harness: re-sending the edited message through ${harness}`
        + (rewrite
          ? ` — ${harness} rewrites the turn it replaces`
          : ' — this turn is appended, not rewritten'),
    }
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

  /**
   * Fold the Session's permission knobs over this deployment's defaults.
   * The two knobs are log-only events owned by the sandbox-policy and approval
   * services, so a missing service simply leaves the deployment default.
   * @param session - Session the next turn belongs to.
   * @returns the snapshot every provider translates into native controls.
   */
  private permission(session: Agent['session']): HarnessPermission {
    const lookup = this.ctx as unknown as ServiceLookup
    return readPermission(
      session,
      permissionDefaultsFrom(lookup),
      permissionPresetReaderFrom(lookup),
      this.config.autoApprovePresets,
    )
  }
  private interaction(agent: Agent, projector: DshTurnProjector): HarnessInteractionBridge {
    return {
      approve: async (input) => {
        // The provider already published this call from its own item stream
        // before it asked. Publishing it again here is what let one native call
        // reach the projector twice, and a replay that landed after the call
        // settled held every later fact back.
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
    const permission = this.permission(payload.agent.session)
    // A queued edit applies to this turn whichever Harness runs it. A newer DSH
    // queues it in its own edit service and logs the replacement itself, so the
    // plugin only has to make the product follow that rewrite.
    const pendingEdit = state.pendingEdit !== undefined && state.pendingEdit.harness === harness
      ? state.pendingEdit
      : undefined
    const coreEdit = this.ctx.get('messageEdit')?.pending(payload.agent.session) !== undefined
    if (harness === 'dsh') {
      if (pendingEdit === undefined) return decision
      // The loop appends its claimed batch itself and opens the step from that
      // input, so the edit cannot ride along with that append. An empty plugin
      // node replaces the rows the edit rewrote instead: it projects to no model
      // message, while the transcript drops everything the range covers.
      appendEditReplacement(payload.agent.session, payload.turn, payload.step, pendingEdit.range)
      await this.state.update(payload.agent.session, (current) => {
        const { pendingEdit: _consumed, ...carried } = current
        return { ...carried, updatedAt: new Date().toISOString() }
      })
      return decision
    }
    const provider = this.providers.get(harness)
    if (provider === undefined) {
      throw new Error(`federated-harness: selected Harness "${harness}" is not enabled`)
    }
    const cwd = payload.agent.session.header.cwd
    if (cwd === undefined) {
      throw new Error('federated-harness: external Harness turns require a Session workspace')
    }
    const binding = state.bindings[harness]
    // Where this Session's transcript stopped in the native thread: a resumed
    // thread publishes everything after it, so a run that lost events — a
    // crash, a quit, another client's turn — catches up before the next turn.
    const sync = binding === undefined ? undefined : lastProjectedNativeItem(payload.agent.session, harness)
    // Native identity of the turn this edit rewrites: a queued plugin edit
    // carries it, while a core-owned edit reads it off the binding that turn
    // left behind.
    const rewrite = coreEdit ? binding : pendingEdit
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
    const path = this.state.handoffPathFor(cwd, payload.agent.session.id)
    const images = await this.collectImages(decision.messages, payload.signal)
    const projector = new DshTurnProjector(
      payload.agent.session,
      payload.turn,
      payload.step,
      harness,
      // A product message that names no model — a synthetic notice, say — still
      // records the model the turn was asked for, so the reply keeps its own
      // brand rather than falling back to the Harness.
      state.selected.model ?? `${harness}:native`,
      {
        emitFrame: frame => {
          this.ctx.emit('agent/assistant-stream', { agent: payload.agent, frame })
        },
        ...(pendingEdit === undefined ? {} : { replaceRange: pendingEdit.range }),
      },
    )
    // A message the user sends while this turn runs arrives as next-step
    // inbox input. A product that accepts steering takes it inside the same
    // turn, so the message leaves the inbox and the transcript owns it;
    // otherwise it stays queued and the next step runs it as its own turn.
    let steer: HarnessSteerSink | undefined
    const forwardSteer = (sink: HarnessSteerSink): void => { steer = sink }
    const watchSteer = this.ctx.on('agent/inbox/inserted', (event) => {
      if (event.agent !== payload.agent) return
      const sink = steer
      if (sink === undefined) return
      const message = event.message
      if (!payload.agent.inbox.nextStep.some(pending => pending.id === message.id)) return
      payload.agent.inbox.remove(message.id)
      void (async () => {
        try {
          const images = await this.collectImages([message], payload.signal)
          await sink({ text: userMessageText([message]), images })
          projector.steer(message)
        } catch (error: unknown) {
          // A refused or already finished native turn must not swallow input:
          // the message returns to the inbox and runs as its own turn.
          payload.agent.inbox.prepend('next-step', message)
          this.ctx.logger.warn(
            'federated-harness: %s did not accept mid-turn input: %s',
            harness,
            error instanceof Error ? error.message : String(error),
          )
        }
      })()
    })
    try {
      projector.begin(decision.messages)
      let prompt: string
      if (needsHandoff) {
        const document = createHandoffDocument({
          session: payload.agent.session,
          state,
          target: harness,
          currentMessages: decision.messages,
          providers: this.list(),
          maxHistoryMessages: this.config.maxHistoryMessages,
        })
        await writeHandoff(path, document)
        prompt = handoffPrompt(path, harness, state.selected.mode)
      } else {
        prompt = userMessageText(decision.messages)
      }
      const result = await provider.runTurn({
        agent: payload.agent,
        dshSessionId: payload.agent.session.id,
        cwd,
        mode: state.selected.mode,
        permission,
        ...(state.selected.model === undefined ? {} : { model: state.selected.model }),
        ...(state.selected.effort === undefined ? {} : { effort: state.selected.effort }),
        ...(rewrite?.turnId === undefined ? {} : { replacesTurnId: rewrite.turnId }),
        ...(rewrite?.promptUuid === undefined ? {} : { replacesPromptUuid: rewrite.promptUuid }),
        ...(rewrite?.rewindToUuid === undefined ? {} : { rewindToUuid: rewrite.rewindToUuid }),
        prompt,
        images,
        currentMessages: decision.messages,
        ...(needsHandoff ? { handoffPath: path } : {}),
        ...(binding === undefined ? {} : { binding }),
        ...(sync === undefined ? {} : { sync: { lastItemId: sync } }),
        signal: payload.signal,
        interaction: this.interaction(payload.agent, projector),
        emit: event => { projector.accept(event) },
        steering: forwardSteer,
      })
      projector.finish()
      await this.state.bind(payload.agent.session, harness, result.binding, {
        clearsEdit: pendingEdit !== undefined,
      })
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
    } finally {
      watchSteer()
    }
  }
}
