/**
 * Session-scoped Harness selection and external-turn projection into DSH.
 * @module dsh-federated-harness/runtime
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { agentEvents } from '@deepseek-ai/dsh-agent'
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
  HarnessSelection,
  HarnessSteerSink,
  HarnessTurnImage,
  NewConversationDefaults,
  RemoteMcpInjection,
} from './contracts.ts'
import type { HarnessCatalog } from './catalog.ts'
import { createHandoffDocument, handoffPrompt, writeHandoff } from './handoff.ts'
import { DshTurnProjector } from './projector.ts'
import {
  permissionDefaultsFrom, permissionPresetReaderFrom, readPermission,
  type HarnessPermission, type ServiceLookup,
} from './permissions.ts'
import { readRemoteBridgeSettings, writeRemoteBridgeSettings } from './remote-bridge.ts'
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
  /** Sandbox a Session without its own override runs external turns under. */
  readonly defaultSandbox?: () => 'read-only' | 'workspace-write' | 'danger-full-access' | undefined
  /** Selection a Session without sidecar state starts with. */
  readonly seedSelection?: () => Pick<HarnessSelection, 'harness' | 'mode' | 'model' | 'effort'>
  /** Settings document the last selection is recorded to; default resolves `$DSH_HOME`. */
  readonly remoteSettingsPath?: string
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
  return value === 'dsh' || value === 'codex' || value === 'claude' || value === 'zcode'
}

function isMode(value: string): value is HarnessMode {
  return value === 'default' || value === 'plan'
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
    return { kind: 'error', message: 'Usage: /harness [dsh|codex|claude|zcode] [default|plan] [model|@native] [effort|@native]' }
  }
  const harness = parts[0]
  if (harness === undefined || !isHarness(harness)) {
    return { kind: 'error', message: 'Harness must be one of dsh, codex, claude, or zcode.' }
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
  /** Next frame revision per Agent: the stream contract counts across the lifecycle. */
  private readonly streamFrameRevisions = new WeakMap<Agent, number>()

  constructor(ctx: Context, private readonly config: FederatedHarnessRuntimeConfig) {
    super(ctx, 'federatedHarness')
    this.catalog = config.catalog
    this.state = new FederatedStateStore(
      config.handoffRoot,
      config.newConversationDefaults,
      undefined,
      config.seedSelection,
    )
    ctx.on('agent/pre-step', (payload, next) => this.preStep(payload, next))
    ctx.inject(['commands'], (commandCtx) => {
      commandCtx.commands.register({
        name: 'harness',
        description: 'Show or select the Harness and mode',
        input: { hint: '[dsh|codex|claude|zcode] [default|plan] [model|@native] [effort|@native]' },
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
    return ['codex', 'claude', 'zcode']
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
    // Plan mode is an Agent-scoped service. The Host context owns this
    // router, while the selected Agent context owns the session controller.
    const planMode = agent.ctx.get('planMode')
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
    this.recordLastSelection(selected.selected)
    if (harness === 'dsh' && planMode !== undefined) {
      planMode.set(agent, mode === 'plan')
    }
    return selected
  }

  /**
   * Persist the committed selection as the settings document's `lastSelection`,
   * so a new conversation preselects the Harness, mode, and model the user last
   * chose. Remembering is a settings toggle; a write failure must not fail the
   * selection that already landed in the Session state.
   */
  private recordLastSelection(selected: FederatedSessionState['selected']): void {
    const path = this.config.remoteSettingsPath
    try {
      const settings = readRemoteBridgeSettings(path)
      if (settings.rememberSelection === false) return
      writeRemoteBridgeSettings({
        dshRemoteMode: settings.dshRemoteMode,
        lastSelection: {
          harness: selected.harness,
          mode: selected.mode,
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
      bindingLine('zcode', state),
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
    // A DSH-routed turn runs inside the loop that owns it: no handoff, no
    // projection, and no plugin-appended message.
    if (harness === 'dsh') return decision
    const provider = this.providers.get(harness)
    if (provider === undefined) {
      throw new Error(`federated-harness: selected Harness "${harness}" is not enabled`)
    }
    const cwd = payload.agent.session.header.cwd
    if (cwd === undefined) {
      throw new Error('federated-harness: external Harness turns require a Session workspace')
    }
    // Remote-workspace turns always carry the dsh-remote-ssh MCP server (方案2):
    // the bridge exists only while that plugin is loaded — which is also the
    // only state in which mirror workspaces are operable at all. `ctx.get`
    // (not property access) so an unloaded bridge reads as absence.
    const bridge = (this.ctx.get as unknown as ((name: string) => unknown))('remoteSshBridge') as
      | { mcpCommand(cwd: string): RemoteMcpInjection | undefined }
      | undefined
    const remoteMcp = bridge?.mcpCommand(cwd)
    const binding = state.bindings[harness]
    // Where this Session's transcript stopped in the native thread: a resumed
    // thread publishes everything after it, so a run that lost events — a
    // crash, a quit, another client's turn — catches up before the next turn.
    const sync = binding === undefined ? undefined : lastProjectedNativeItem(payload.agent.session, harness)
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
    const path = this.state.handoffPathFor(cwd, payload.agent.session.id)
    const images = await this.collectImages(decision.messages, payload.signal)
    // Live frames ride the agent's scoped dispatcher: the stream event is
    // scope-routed, and a plain ctx.emit never reaches the session controller's
    // listeners (the carrier would be missing entirely). Frame revisions count
    // across the whole Agent lifecycle — the client's follow validates strict
    // continuity, so a per-turn restart would break the stream every turn.
    let frameRevision = this.streamFrameRevisions.get(payload.agent) ?? 0
    const agentDispatch = agentEvents(this.ctx, payload.agent)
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
          agentDispatch.emit('agent/assistant-stream', { frame })
        },
        nextRevision: () => ++frameRevision,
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
    // A message the user sends while this turn runs arrives as next-step
    // inbox input. A product that accepts steering takes it inside the same
    // turn: the message stays pending until the projector lands its row, where
    // the claim splice above removes it from the inbox and classifies the row
    // as steering. A product that refuses it stays queued and the next step
    // runs it as its own turn.
    let steer: HarnessSteerSink | undefined
    const forwardSteer = (sink: HarnessSteerSink): void => { steer = sink }
    const watchSteer = this.ctx.on('agent/inbox/inserted', (event) => {
      if (event.agent !== payload.agent) return
      const sink = steer
      if (sink === undefined) return
      const message = event.message
      if (!payload.agent.inbox.nextStep.some(pending => pending.id === message.id)) return
      void (async () => {
        try {
          const images = await this.collectImages([message], payload.signal)
          await sink({ text: userMessageText([message]), images })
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
        ...(remoteMcp === undefined ? {} : { remoteMcp }),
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
    } finally {
      // The next turn continues this Agent's frame-revision sequence.
      this.streamFrameRevisions.set(payload.agent, frameRevision)
      watchSteer()
    }
  }
}
