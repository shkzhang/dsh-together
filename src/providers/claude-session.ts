import { nativeHarnessError } from '../harness-errors.ts'
import { randomUUID } from 'node:crypto'
import type { Query, SDKResultMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type {
  HarnessBinding, HarnessContinuationId, HarnessEvent, HarnessTurnImage, HarnessTurnRequest,
} from '../contracts.ts'
import { claudeApiFailure, ClaudeMessageMapper } from './claude-protocol.ts'
import { isClaudeTaskFrame, type ClaudeTaskFrame } from './claude-task-events.ts'

/** Prompt stream owned by a native session, not by any one foreground turn. */
export interface ClaudeSessionInput extends AsyncIterable<SDKUserMessage> {
  push(message: SDKUserMessage, onYield?: () => void): void
  close(): void
}

/** One settled native run, or a task-status-only continuation. */
export interface ClaudeRunOutcome {
  readonly binding: HarnessBinding
  readonly failure?: { readonly code: string; readonly status?: number }
  readonly terminal?: SDKResultMessage
}

interface ActiveTurn {
  readonly request: HarnessTurnRequest
  readonly resolve: (outcome: ClaudeRunOutcome) => void
  readonly reject: (error: unknown) => void
  readonly onAbort: () => void
  promptSent: boolean
}

type PendingFact =
  | { readonly kind: 'event'; readonly event: HarnessEvent }
  | { readonly kind: 'result'; readonly outcome: ClaudeRunOutcome }
  | { readonly kind: 'error'; readonly error: unknown }

interface TurnWaiter {
  readonly resolve: (request: HarnessTurnRequest) => void
  readonly reject: (error: unknown) => void
}

function needsResult(event: HarnessEvent): boolean {
  return event.type === 'assistant' || event.type === 'assistant-delta'
    || event.type === 'tool-started' || event.type === 'model-retry'
    || (event.type === 'native-notice' && event.modelInput)
}

/** Dependencies for one SDK connection, all disposed with that connection. */
export interface ClaudeSessionHooks {
  readonly start: (session: ClaudeQuerySession) => Query
  readonly cleanup: (query: Query | undefined) => Promise<void>
  readonly message: (text: string, images: readonly HarnessTurnImage[], uuid: string) => SDKUserMessage
  readonly lastProductError: () => string | undefined
  readonly reportError: (error: unknown) => void
  /** Task metadata the CLI reported for its own background work. */
  readonly taskFrame?: (frame: ClaudeTaskFrame) => void
  /** Connection-owned consumers receive facts even when no DSH turn is attached. */
  readonly promptSubmitted?: (request: HarnessTurnRequest, first: boolean) => void
  readonly observeEvent?: (event: HarnessEvent, nativeSessionId: string | undefined) => void
  /** Stop all connection-owned projection work at EOF or cancellation. */
  readonly closeObservers?: () => Promise<void>
}

/**
 * One serial SDK reader and open control channel per DSH session. Background
 * output waits in this owner until a new DSH turn supplies its projector and
 * interaction bridge; a wake never sends the native notification a second time.
 */
export class ClaudeQuerySession {
  readonly continuation = randomUUID() as HarnessContinuationId
  readonly controller = new AbortController()
  readonly mapper: ClaudeMessageMapper
  private readonly pending: PendingFact[] = []
  private readonly waiters = new Set<TurnWaiter>()
  private readonly agent: HarnessTurnRequest['agent']
  private active: ActiveTurn | undefined
  private query: Query | undefined
  private reader: Promise<void> | undefined
  private cleanup: Promise<void> | undefined
  private stopping: Promise<void> | undefined
  private stopped = false
  private ended = false
  private running = false
  /** Native idle may arrive before the run's terminal result. */
  private awaitingResult = false
  private stateKnown = false
  private wakeEpoch = 0
  private wakePending = false
  private wakeId: MessageId | undefined
  private promptUuid: string
  private rewindToUuid: string | undefined
  private readonly initialCursor: number
  private lastFailure: ClaudeRunOutcome['failure']
  private lastBinding: HarnessBinding | undefined

  constructor(
    first: HarnessTurnRequest,
    promptUuid: string,
    private readonly input: ClaudeSessionInput,
    private readonly hooks: ClaudeSessionHooks,
  ) {
    this.agent = first.agent
    this.promptUuid = promptUuid
    this.rewindToUuid = first.binding?.lastUuid
    this.initialCursor = first.binding?.cursor ?? 0
    this.lastBinding = first.binding
    this.mapper = new ClaudeMessageMapper({ lastProductError: hooks.lastProductError })
  }

  /** Whether a user turn may still use this connection. */
  get reusable(): boolean { return !this.stopped && !this.ended }
  /** A second caller must not cancel or replace the turn already attached. */
  get busy(): boolean { return this.active !== undefined }

  /**
   * Ask the CLI to stop one of its own background tasks.
   * @param taskId - the CLI's task id from `task_started`.
   */
  stopTask(taskId: string): void {
    const query = this.query
    if (query === undefined) return
    void query.stopTask(taskId).catch((error: unknown) => { this.hooks.reportError(error) })
  }

  /** Native identity this connection owns after initialization. */
  get nativeSessionId(): string | undefined { return this.mapper.sessionId ?? this.lastBinding?.nativeSessionId }

  /** Whether an already queued wake still has work to claim. */
  get hasPending(): boolean { return !this.stopped && this.pending.length > 0 }

  /**
   * Attach the only active DSH turn. Ordinary input waits for a preceding
   * native run to become idle; a continuation only consumes existing work.
   * @param request - Current turn's projection, approval and cancellation context.
   * @returns Its native result, without waiting for connection EOF.
   */
  runTurn(request: HarnessTurnRequest): Promise<ClaudeRunOutcome> {
    request.signal.throwIfAborted()
    if (this.stopped) return Promise.reject(new Error('federated-harness: Claude session is closed'))
    if (this.active !== undefined) return Promise.reject(new Error('federated-harness: Claude session already has an active turn'))
    this.wakeEpoch += 1
    this.wakePending = false
    const wakeId = this.wakeId
    this.wakeId = undefined
    if (wakeId !== undefined) this.agent.inbox.remove(wakeId)
    return new Promise<ClaudeRunOutcome>((resolve, reject) => {
      const first = this.reader === undefined
      const onAbort = (): void => {
        void this.stop(request.signal.reason).catch(this.hooks.reportError)
      }
      const active: ActiveTurn = {
        request, resolve, reject, onAbort,
        promptSent: first,
      }
      this.active = active
      request.signal.addEventListener('abort', onAbort, { once: true })
      request.steering(async message => {
        if (this.active !== active || !active.promptSent || this.stopped) {
          throw new Error('federated-harness: Claude Code stopped accepting input for this turn')
        }
        request.signal.throwIfAborted()
        this.input.push(this.hooks.message(message.text, message.images, randomUUID()),
          request.onMessage === undefined ? undefined : () => request.onMessage?.([message.text], message.images))
      })
      for (const waiter of this.waiters) waiter.resolve(request)
      this.waiters.clear()
      if (first) {
        this.running = true
        this.awaitingResult = true
        this.reader = this.read()
      }
      this.drain()
    })
  }

  /**
   * Wait for a current DSH approval context without retaining an expired turn.
   * @param signal - Native interaction's cancellation signal.
   * @returns The active turn, or rejects if the interaction or connection stops.
   */
  async current(signal: AbortSignal): Promise<HarnessTurnRequest> {
    const combined = AbortSignal.any([signal, this.controller.signal])
    combined.throwIfAborted()
    this.running = true
    this.awaitingResult = true
    if (this.active !== undefined) return this.active.request
    return await new Promise<HarnessTurnRequest>((resolve, reject) => {
      const waiter: TurnWaiter = {
        resolve: request => { combined.removeEventListener('abort', abort); resolve(request) },
        reject: error => { combined.removeEventListener('abort', abort); reject(error) },
      }
      const abort = (): void => { this.waiters.delete(waiter); waiter.reject(combined.reason) }
      combined.addEventListener('abort', abort, { once: true })
      this.waiters.add(waiter)
      this.wake()
    })
  }

  private binding(): HarnessBinding {
    const nativeSessionId = this.mapper.sessionId ?? this.lastBinding?.nativeSessionId
    if (nativeSessionId === undefined) throw new Error('federated-harness: Claude Code did not report a native session id')
    return {
      nativeSessionId,
      cursor: this.initialCursor + this.mapper.cursor,
      updatedAt: new Date().toISOString(),
      promptUuid: this.promptUuid,
      ...(this.rewindToUuid === undefined ? {} : { rewindToUuid: this.rewindToUuid }),
      ...(this.mapper.chainUuid === undefined ? {} : { lastUuid: this.mapper.chainUuid }),
      ...(this.mapper.model === undefined ? {} : { model: this.mapper.model }),
    }
  }

  private async read(): Promise<void> {
    try {
      this.query = this.hooks.start(this)
      if (this.active !== undefined) this.hooks.promptSubmitted?.(this.active.request, true)
      for await (const message of this.query) {
        if (this.stopped) break
        if (message.type === 'assistant' && message.parent_tool_use_id === null && message.error !== undefined) {
          this.lastFailure = { code: message.error }
        } else if (message.type === 'system' && message.subtype === 'api_retry') {
          this.lastFailure = { code: message.no_response === undefined ? message.error : 'ETIMEDOUT',
            ...(message.error_status === null ? {} : { status: message.error_status }) }
        }
        const failure = claudeApiFailure(message)
        if (failure !== undefined) throw nativeHarnessError(failure, this.lastFailure)
        if (message.type === 'system' && message.subtype === 'session_state_changed') {
          this.stateKnown = true
          this.running = message.state !== 'idle'
          this.awaitingResult ||= this.running
        }
        const events = this.mapper.accept(message)
        if (message.type !== 'result' && events.some(needsResult)) {
          this.running = true
          this.awaitingResult = true
        }
        if (this.lastBinding === undefined && this.mapper.sessionId !== undefined) {
          this.lastBinding = this.binding()
          this.active?.request.onBinding?.(this.lastBinding)
        }
        if (isClaudeTaskFrame(message)) this.hooks.taskFrame?.(message)
        for (const event of events) {
          this.hooks.observeEvent?.(event, this.nativeSessionId)
          if (event.type !== 'sidechain' || this.hooks.observeEvent === undefined) this.pending.push({ kind: 'event', event })
        }
        if (message.type === 'result') {
          if (!this.stateKnown) this.running = false
          this.awaitingResult = false
          this.lastBinding = this.binding()
          this.pending.push({ kind: 'result', outcome: { terminal: message, binding: this.lastBinding, ...(this.lastFailure === undefined ? {} : { failure: this.lastFailure }) } })
        }
        this.drain()
      }
      if (!this.stopped && (this.active !== undefined || this.awaitingResult)) {
        throw new Error('federated-harness: Claude Code ended without a terminal result')
      }
    } catch (error: unknown) {
      if (!this.stopped) {
        this.controller.abort(error)
        this.pending.push({ kind: 'error', error })
      }
    } finally {
      this.ended = true
      try {
        try {
          await this.clean()
        } finally {
          await this.hooks.closeObservers?.()
        }
      } catch (error: unknown) {
        if (!this.stopped) this.pending.push({ kind: 'error', error })
        else throw error
      }
      if (!this.stopped) this.drain()
    }
  }

  private drain(): void {
    const active = this.active
    if (active === undefined) { this.wake(); return }
    try {
      while (this.active === active && this.pending.length > 0) {
        const fact = this.pending.shift()!
        if (fact.kind === 'error') { this.finish(undefined, fact.error); break }
        if (fact.kind === 'result') {
          if (active.request.continuation !== undefined || active.promptSent) {
            this.finish(fact.outcome)
          }
          continue
        }
        const event = fact.event
        active.request.emit(event)
      }
      if (this.active !== active) return
      if (active.request.continuation === undefined && !active.promptSent && !this.running && !this.awaitingResult) {
        this.lastFailure = undefined
        this.promptUuid = randomUUID()
        this.rewindToUuid = this.mapper.chainUuid ?? this.lastBinding?.lastUuid
        active.promptSent = true
        this.awaitingResult = true
        this.running = true
        const { prompt, images, onMessage } = active.request
        this.input.push(this.hooks.message(prompt, images, this.promptUuid), onMessage === undefined ? undefined : () => onMessage([prompt], images))
        this.hooks.promptSubmitted?.(active.request, false)
      } else if (active.request.continuation !== undefined && !this.awaitingResult && !this.running) {
        this.finish({ binding: this.binding() })
      }
    } catch (error: unknown) {
      void this.stop(error).catch(this.hooks.reportError)
    }
  }

  private finish(outcome: ClaudeRunOutcome | undefined, error?: unknown): void {
    const active = this.active
    if (active === undefined) return
    this.active = undefined
    active.request.signal.removeEventListener('abort', active.onAbort)
    if (outcome === undefined) active.reject(error)
    else active.resolve(outcome)
    this.wake()
  }

  private wake(): void {
    if (this.stopped || this.active !== undefined || this.wakePending
      || (this.pending.length === 0 && this.waiters.size === 0)) return
    this.wakePending = true
    const epoch = this.wakeEpoch
    void this.agent.whenIdle().then(() => {
      if (this.stopped || this.active !== undefined || epoch !== this.wakeEpoch) return
      if (this.pending.length === 0 && this.waiters.size === 0) { this.wakePending = false; return }
      const message = createUserMessage({
        source: { kind: 'federated-background', harness: 'claude', continuation: this.continuation, form: 'notice', summary: 'Claude Code' },
        content: [{ type: 'text', text: 'Claude Code' }],
      })
      this.wakeId = message.id
      this.agent.followup(message)
    }).catch(error => { void this.stop(error).catch(this.hooks.reportError) })
  }

  private clean(): Promise<void> {
    this.input.close()
    this.cleanup ??= this.hooks.cleanup(this.query)
    return this.cleanup
  }

  /**
   * Stop callbacks first, then close the SDK and await its reader and children.
   * @param reason - Failure returned to any attached turn or interaction waiter.
   * @returns Resolves at quiescence; rejects if SDK or child cleanup failed.
   */
  stop(reason: unknown = new Error('federated-harness: Claude session stopped')): Promise<void> {
    if (this.stopping !== undefined) return this.stopping
    this.stopped = true
    this.wakeEpoch += 1
    const wakeId = this.wakeId
    this.wakeId = undefined
    if (wakeId !== undefined) this.agent.inbox.remove(wakeId)
    this.controller.abort(reason)
    for (const waiter of this.waiters) waiter.reject(reason)
    this.waiters.clear()
    this.pending.length = 0
    this.stopping = (async () => {
      const outcomes = await Promise.allSettled([this.clean(), this.reader])
      const failures = [...new Set(outcomes.flatMap(outcome => outcome.status === 'rejected' ? [outcome.reason] : []))]
      const error = failures.length === 0 ? reason : new AggregateError([reason, ...failures], 'Claude Code teardown failed')
      this.finish(undefined, error)
      if (failures.length > 0) throw error
    })()
    return this.stopping
  }
}
