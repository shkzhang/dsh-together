import { NativeTaskTracker, type NativeTaskObserver } from './native-tasks.ts'
import { addUsage } from './token-usage.ts'
import { rewriteHarnessMarkdown, type RewriteHarnessMarkdownOptions } from './markdown-links.ts'
import {
  AssistantStreamAccumulator,
  LlmAttemptId,
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  boundContextSummary,
  type AssistantStreamRecord,
  type ContentBlock,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { toolResultMeta } from './tool-cards.ts'
import type { Session, RequestContext, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type {
  ExternalHarnessId,
  HarnessAccountingEvent,
  HarnessAssistantDeltaEvent,
  HarnessAssistantEvent,
  HarnessEvent,
  HarnessSidechainSink,
  HarnessToolArgsDeltaEvent,
  HarnessToolCompletedEvent,
  HarnessToolStartedEvent,
} from './contracts.ts'

const SURFACE_TYPES: ReadonlySet<string> = new Set([
  'system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result',
])

interface ToolTrace {
  readonly historyItem?: false
  readonly callId: ToolCallId
  readonly name: string
  readonly arguments: string
  readonly callSeq: SessionSeq
  /** When the call opened, so a call the product never answers can be released. */
  readonly openedAt: number
}

/** One product fact held back until the calls above it have settled. */
type WithheldEntry =
  | { readonly kind: 'event'; readonly event: HarnessEvent }
  | { readonly kind: 'steer'; readonly message: UserMessage }

/** Optional publication hook for transient live-assistant frames. */
export interface DshTurnProjectorOptions {
  /** Optional same-binding task restoration; absent uses a fresh in-memory tracker. */
  readonly nativeTasks?: NativeTaskObserver
  /** Explicit reasoning effort passed to the routed Harness for this turn. */
  readonly effort?: string
  /** Publish one live-assistant frame for this Session's owning Agent. */
  readonly emitFrame?: (frame: AssistantStreamFrame) => void
  /**
   * Allocate frame revisions. The stream contract numbers every frame of one
   * Agent lifecycle consecutively from 1 and never restarts mid-lifecycle, and
   * the client's follow validates that continuity — so the counter has to live
   * with the Agent across turns, not with this per-turn projector. Absent, the
   * projector counts internally (single-turn tests only).
   */
  readonly nextRevision?: () => number
  /**
   * How long a call may stay open after the product reported a later fact, in
   * milliseconds; see {@link DshTurnProjector.releaseStalledCalls}. Absent means
   * {@link DEFAULT_STALLED_CALL_MS}.
   */
  readonly stalledCallMs?: number
  /**
   * Record the durable evidence that this Session's inbox claimed the message
   * for the running turn. Called immediately before each steering row lands, so
   * the claim splice and the `user/message` it classifies land as one pair —
   * the client reads the claim state at the row's own log position, and a later
   * claim replaces the claimed set, so claiming at forward time would let a
   * second steering message unclaim a first one that is still withheld.
   */
  readonly claimSteer?: (message: UserMessage) => void
  /**
   * Let {@link DshTurnProjector.finish} close a turn whose only visible
   * response is a settled tool call. The handoff summarization turn maps the
   * whole process into one synthetic tool card and no assistant text, so its
   * projector opts in. A recorded review service failure is visible on its own.
   */
  readonly toolOnlyFinish?: boolean
  /**
   * Receive external-subagent activity: Agent tool calls opening and settling,
   * and the sidechain frames their subagents report. Sidechain frames never
   * join the parent transcript and never count as move-on evidence — the
   * product is waiting on exactly that call — so the sink is their only
   * consumer.
   */
  readonly sidechain?: HarnessSidechainSink
  /**
   * Context capacity the product advertised for the route this turn runs on,
   * when the caller already knows it. A later `accounting` event updates it.
   * Absent leaves the `request/context` row without a window, which keeps the
   * measured pressure but hides the occupancy meter.
   */
  readonly contextWindow?: number
  /**
   * Session workspace root used to remap virtual sandbox `/work/...` paths
   * emitted by external harnesses (such as Antigravity) into workspace-relative
   * links when `/work` is absent on the host. Falls back to `session.header?.cwd`.
   */
  readonly workspaceCwd?: string
}

function json(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return JSON.stringify({ unrenderable: String(value) })
  }
}

/**
 * Default grace for a call the product never answered while it kept reporting
 * later facts. Long enough that a tool still running — which is silent — is
 * never touched, short enough that a dropped result cannot outlive a person's
 * patience.
 */
export const DEFAULT_STALLED_CALL_MS = 120_000

/**
 * Normalize external-harness citation directives and non-DSH local file links
 * (such as Antigravity `file:///` URIs, sandbox `/work/...` paths, IDE file
 * schemes, `:line` suffixes, `#L10-20`, and Codex directives) into DSH-native
 * clickable Markdown file links and readable prose.
 * @param text - Authored assistant text.
 * @param options - Optional workspace root for remapping sandbox paths.
 * @returns Text normalized for DSH's Markdown renderer.
 */
export function rewriteCodexCitations(
  text: string,
  options?: RewriteHarnessMarkdownOptions,
): string {
  return rewriteHarnessMarkdown(text, options)
}

/** Optional timing bounds for {@link streamForContent}. */
export interface StreamForContentOptions {
  /**
   * Timestamp of the first genuinely streamed token for this step.
   * - `number`: stamps the first token delta at this time (clamped to `completedTime`)
   *   so DSH `sessionStats` measures real decode duration and TPS.
   * - `null`: step had no measurable streaming (e.g. non-streamed tool-call-only step
   *   or synchronous burst); omits synthetic token deltas while keeping `block-start`
   *   and `block-end` so `BlockAssembler` reproduces identical content without
   *   fabricating a `0ms` decode duration.
   * - `undefined`: legacy default emitting single-timestamp deltas at `completedTime`.
   */
  readonly firstTokenTime?: number | null
  /** Completion timestamp of the step (defaults to `Date.now()`). */
  readonly completedTime?: number
}

/** Compact a provider-complete message into DSH's durable stream representation. */
export function streamForContent(
  content: readonly ContentBlock[],
  reason: 'stop' | 'tool-calls',
  usage?: HarnessAssistantEvent['usage'],
  options?: StreamForContentOptions,
): AssistantStreamRecord[] {
  const stream = new AssistantStreamAccumulator()
  const completedTime = Math.trunc(options?.completedTime ?? Date.now())
  const omitTokenDeltas = options?.firstTokenTime === null
  const firstTokenTime = typeof options?.firstTokenTime === 'number' && Number.isFinite(options.firstTokenTime)
    ? Math.min(Math.trunc(options.firstTokenTime), completedTime)
    : undefined
  let stampedFirstToken = false
  let index = 0
  const push = (chunk: StreamChunk, time = completedTime): void => {
    stream.push({ time, chunk })
  }
  for (const block of content) {
    const canProduceToken = !omitTokenDeltas && (
      block.type === 'tool-call'
      || ((block.type === 'text' || block.type === 'reasoning') && block.text.length > 0)
    )
    const useFirstTime = !stampedFirstToken && firstTokenTime !== undefined && canProduceToken
    const startTime = useFirstTime ? firstTokenTime : completedTime
    push({ type: 'block-start', index, blockType: block.type }, startTime)
    if (!omitTokenDeltas) {
      switch (block.type) {
        case 'text':
          push({ type: 'text-delta', index, text: block.text }, startTime)
          if (useFirstTime) stampedFirstToken = true
          break
        case 'reasoning':
          push({ type: 'reasoning-delta', index, text: block.text }, startTime)
          if (useFirstTime) stampedFirstToken = true
          break
        case 'tool-call':
          push({
            type: 'tool-call-delta',
            index,
            id: block.id,
            name: block.name,
            argumentsDelta: block.arguments,
          }, startTime)
          if (useFirstTime) stampedFirstToken = true
          break
        default:
          break
      }
    }
    push({ type: 'block-end', index, block }, completedTime)
    index += 1
  }
  if (usage !== undefined) push({ type: 'usage', usage }, completedTime)
  push({ type: 'finish', reason: { kind: reason } }, completedTime)
  return [...stream.snapshot()] as AssistantStreamRecord[]
}

/** Project ordered native events into standard DSH chat and tool events. */
export class DshTurnProjector {
  private readonly nativeTasks: NativeTaskObserver
  private step: number
  private open = false
  private began = false
  private visibleResponse = false
  // One Step publishes one assistant message: DSH's chat surface keeps only
  // the last message of a Step, so content a product reports as several items
  // has to merge into that Step's single message before it is appended.
  private unflushed: ContentBlock[] = []
  private hasSettledCommentary = false
  private published = false
  private stepNativeId: string | undefined
  private stepPhase: HarnessAssistantEvent['phase'] = 'unknown'
  private stepModel: string | undefined
  private stepUsage: HarnessAssistantEvent['usage']
  /** Arrival timestamp of the first live token delta observed for the current uncommitted step. */
  private stepFirstTokenTime: number | undefined
  /** Number of live token deltas observed for the current uncommitted step. */
  private stepDeltaCount = 0
  /**
   * The `request/context` payload this turn last wrote, so the route is logged
   * once per change instead of once per step. A leg that makes no DSH model
   * request has no agent-loop record of its own route, and the context-pressure
   * projection resolves capacity only from this row.
   */
  private requestContext: RequestContext | undefined
  /** Context capacity the product advertised for the current route, when reported. */
  private contextWindow: number | undefined
  private readonly representedCalls = new Set<string>()
  /**
   * Name and argument text of every call an assistant message already
   * advertised, keyed by call id. The `tool/call` row repeats them verbatim:
   * the session format pairs a call row with the advertisement it continues,
   * and a product that reports the call twice (its own assistant item, then
   * its tool event) may render the two differently — a native name in the
   * message and a DSH display name in the event. Writing both spellings is
   * what makes a stored log unreadable, so the advertisement wins.
   */
  private readonly advertisedCalls = new Map<string, { readonly name: string; readonly arguments: string }>()
  private readonly tools = new Map<string, ToolTrace>()
  /**
   * Native calls whose result already reached the transcript. Two sources
   * report a call (the product's own item stream and the approval bridge), so a
   * replayed start can arrive after its result; reopening it there would leave
   * a call nothing ever answers and hold the rest of the turn back forever.
   */
  private readonly settledCalls = new Set<string>()
  /** Facts the product reported after the oldest open call opened. */
  private newerFacts = 0
  /** Newest native item this projector published, for a resume that catches up. */
  private lastNativeItemId: string | undefined
  /** Facts that arrived while a call still owed its result; see {@link withhold}. */
  private readonly withheld: WithheldEntry[] = []
  private liveAttempt: LlmAttemptId | undefined
  private liveIndex = 0
  /**
   * Ordinal of the current live attempt within this turn, starting at 1. The
   * attempt id embeds it, so a later turn's attempts stay distinguishable in
   * client logs.
   */
  private liveAttemptOrdinal = 0
  /**
   * Seq of the assistant message this live attempt streamed into, set when
   * {@link publishStep} appends it. The client's stream fold withholds that
   * durable row until the `end` frame names it, so the pair must stay joined.
   */
  private liveCommittedSeq: SessionSeq | undefined
  /** Block index per live output key; reasoning, text, and each streaming call. */
  private readonly liveBlockIndexes = new Map<string, number>()
  /**
   * Live fragments that arrived while a native call still owed its result.
   * They belong to a message the withhold queue will publish in a later step,
   * so they wait for that step to open and then stream there.
   */
  private readonly queuedLive: Array<{
    readonly event: HarnessAssistantDeltaEvent | HarnessToolArgsDeltaEvent
    readonly at: number
  }> = []
  private lastAssistantSeq: SessionSeq | undefined
  /** Grace for a call the product never answered; see {@link releaseStalledCalls}. */
  private readonly stalledCallMs: number
  /** Interval driving {@link releaseStalledCalls} between arrivals; see {@link startStallTimer}. */
  private stallTimer: ReturnType<typeof setInterval> | undefined
  /** Fallback frame-revision source when no Agent-lifecycle counter is injected. */
  private readonly nextRevision: () => number

  constructor(
    private readonly session: Session,
    private readonly turn: number,
    private readonly firstStep: number,
    private readonly harness: ExternalHarnessId | 'dsh',
    private readonly fallbackModel: string,
    private readonly options: DshTurnProjectorOptions = {},
  ) {
    this.step = firstStep
    this.stalledCallMs = options.stalledCallMs ?? DEFAULT_STALLED_CALL_MS
    // A turn can run several projectors — a summarize card, a delivery card,
    // then the answer — and only the first one has to record the route. Taking
    // the Session's latest row keeps the later ones from repeating it, and only
    // a row this same federated producer wrote describes this leg's route:
    // a DSH-routed earlier turn wrote its own.
    const logged = session.requestContext()
    this.requestContext = logged !== undefined
      && logged.provider === `federated/${harness}`
      && logged.provider !== undefined
      ? logged
      : undefined
    this.nativeTasks = options.nativeTasks ?? new NativeTaskTracker()
    this.contextWindow = options.contextWindow
    const internalRevision = { value: 0 }
    this.nextRevision = options.nextRevision ?? (() => ++internalRevision.value)
  }

  /**
   * Publish one streamed assistant fragment as a transient live chunk. The
   * frame group belongs to the step the message will settle into and is
   * replaced by the assembled `assistant/message` once the product settles it.
   * @param event - streamed text or reasoning fragment.
   */
  delta(event: HarnessAssistantDeltaEvent, at = Date.now()): void {
    if (event.text.length === 0) return
    if (this.tools.size > 0) {
      this.queuedLive.push({ event, at })
      return
    }
    // If an explicit commentary item already settled in this Step without
    // opening a tool call, close that Step before streaming the next item so
    // DSH's own `foldedReplies` setting controls folding and the closing copy
    // never merges commentary into the final answer.
    if (this.hasSettledCommentary && event.id !== this.stepNativeId) {
      this.publishStep()
      this.closeStep()
    }
    this.emitLiveChunk(() => event.channel === 'reasoning'
      ? { type: 'reasoning-delta', index: this.liveBlockIndex(`reasoning:${event.id}`), text: event.text }
      : { type: 'text-delta', index: this.liveBlockIndex(`text:${event.id}`), text: event.text }, at)
  }

  /**
   * Immediately open a live `preparing` tool-call placeholder for a synthetic
   * host-driven tool card (e.g. handoff summarization or `afterTurn` hooks)
   * before the model produces its first text delta. Subsequent `toolArgsDelta`
   * chunks with the same `id` append into this same live block.
   * @param id - native call id for the synthetic card.
   * @param name - DSH wire tool name for the synthetic card.
   * @param at - event timestamp in ms.
   */
  beginToolPreparation(id: string, name: string, at = Date.now()): void {
    if (this.tools.size > 0) return
    this.emitLiveChunk(() => ({
      type: 'tool-call-delta',
      index: this.liveBlockIndex(`tool:${id}`),
      id: this.callIdFor(id),
      name,
      argumentsDelta: '',
    }), at)
  }

  /**
   * Publish one streamed fragment of a native call's arguments as a transient
   * live chunk. The fragments join the same frame group as the message's
   * text, in the block order the settled message will carry.
   * @param event - streamed arguments fragment of one native call.
   */
  toolArgsDelta(event: HarnessToolArgsDeltaEvent, at = Date.now()): void {
    if (event.delta.length === 0) return
    if (this.tools.size > 0) {
      this.queuedLive.push({ event, at })
      return
    }
    const id = event.id
    const name = event.name
    this.emitLiveChunk(() => ({
      type: 'tool-call-delta',
      index: this.liveBlockIndex(`tool:${id}`),
      id: this.callIdFor(id),
      name,
      argumentsDelta: event.delta,
    }), at)
  }

  /** Block index of one live output key, assigned in first-write order. */
  private liveBlockIndex(key: string): number {
    const existing = this.liveBlockIndexes.get(key)
    if (existing !== undefined) return existing
    const index = this.liveBlockIndexes.size
    this.liveBlockIndexes.set(key, index)
    return index
  }

  private emitLiveChunk(build: () => StreamChunk, at = Date.now()): void {
    // Open the step as soon as live streaming begins so `step/start` precedes
    // `assistant/message` on multi-step turns and `llmMs` captures decode time.
    this.openStep()
    if (this.stepFirstTokenTime === undefined) {
      this.stepFirstTokenTime = at
    }
    this.stepDeltaCount += 1
    // The attempt opens first: opening resets the block indexes, and the
    // fragment that opened it assigns the first one.
    this.openLive()
    this.options.emitFrame?.({
      type: 'chunk',
      attemptId: this.liveAttempt!,
      revision: this.nextRevision(),
      index: this.liveIndex++,
      time: at,
      chunk: build(),
    })
  }

  private openLive(): LlmAttemptId {
    if (this.liveAttempt !== undefined) return this.liveAttempt
    this.liveAttemptOrdinal += 1
    this.liveIndex = 0
    this.liveCommittedSeq = undefined
    this.liveBlockIndexes.clear()
    const attemptId = LlmAttemptId(
      `federated-${String(this.session.id)}-${this.turn}-${this.step}-${this.liveAttemptOrdinal}`,
    )
    this.liveAttempt = attemptId
    this.options.emitFrame?.({
      type: 'start',
      attemptId,
      revision: this.nextRevision(),
      turn: this.turn,
      step: this.step,
    })
    return attemptId
  }

  /**
   * Close the open live attempt. A message the attempt streamed into commits
   * to its durable seq; an attempt whose message never landed is abandoned,
   * which lets the client keep its fragments as interrupted narration.
   */
  private closeLive(): void {
    const attemptId = this.liveAttempt
    this.stepFirstTokenTime = undefined
    this.stepDeltaCount = 0
    if (attemptId === undefined) return
    this.liveAttempt = undefined
    const committed = this.liveCommittedSeq
    this.options.emitFrame?.({
      type: 'end',
      attemptId,
      revision: this.nextRevision(),
      index: this.liveIndex,
      outcome: committed === undefined
        ? { kind: 'abandoned' }
        : { kind: 'committed', eventType: 'assistant/message', seq: committed },
    })
  }

  /** Stream the fragments that waited for the step they settle into. */
  private flushQueuedLive(): void {
    if (this.queuedLive.length === 0 || this.tools.size > 0) return
    for (const item of this.queuedLive.splice(0, this.queuedLive.length)) {
      if (item.event.type === 'assistant-delta') this.delta(item.event, item.at)
      else this.toolArgsDelta(item.event, item.at)
    }
  }

  /**
   * Open the first synthetic step, seed an empty transcript, and append its user batch.
   * @param messages - already accepted user messages.
   * @param initialSystemPrompt - protected head for a new external Session; existing surfaces are unchanged.
   */
  begin(messages: readonly UserMessage[], initialSystemPrompt?: string): void {
    if (this.began) throw new Error('federated-harness: projector already began')
    this.began = true
    this.openStep()
    if (initialSystemPrompt !== undefined && !this.session.snapshotEvents().some(event => SURFACE_TYPES.has(event.type))) {
      this.session.append('system/message', {
        turn: this.turn,
        step: this.step,
        message: createSystemMessage(initialSystemPrompt),
      }, { surfaceOp: 'append' })
    }
    for (const message of messages) {
      this.session.append('user/message', message, { surfaceOp: 'append' })
    }
  }

  /**
   * Queue one visible text block for the current turn. The handoff summary
   * card settles as a tool-call-only step, which the chat surface folds into
   * a process container; appending the summary as assistant text gives the
   * turn a real answer step, so the summary stays readable instead of being
   * swallowed by the container.
   * @param text - the visible summary text.
   */
  appendVisibleText(text: string): void {
    if (text.trim() === '') return
    this.openStep()
    this.unflushed.push({ type: 'text', text })
    this.visibleResponse = true
  }

  /**
   * Append the accepted user batch as the turn's first closed step. A handoff
   * turn logs the user's rows before the summarization card so the transcript
   * reads in the order the user experienced it: message, handoff activity,
   * then the target's answer.
   * @param messages - the accepted user batch.
   * @returns the closed step's number.
   */
  logUserRows(messages: readonly UserMessage[]): number {
    this.openStep()
    for (const message of messages) {
      this.session.append('user/message', message, { surfaceOp: 'append' })
    }
    const closed = this.step
    this.closeStep()
    return closed
  }

  /**
   * Apply one provider event in native order, holding back the facts that would
   * split a call from its result.
   * @param event - product event in the order the product reported it.
   */
  accept(event: HarnessEvent): void {
    this.releaseStalledCalls()
    if (this.withhold(event)) return
    this.apply(event)
  }

  /**
   * Begin releasing stalled calls on a timer instead of only on the next
   * arrival. A product that stops reporting while a call owes its result — a
   * suspended ask, a dropped result — otherwise leaves every held fact
   * invisible until something new arrives, which for a quiet turn is the
   * settle itself: minutes of real work stay off the transcript. The interval
   * stops itself in {@link finish} and {@link fail}; `stopStallTimer` covers
   * early abandonment by the caller.
   */
  startStallTimer(): void {
    if (this.stallTimer !== undefined) return
    this.stallTimer = setInterval(() => this.releaseStalledCalls(), Math.ceil(this.stalledCallMs / 2))
    this.stallTimer.unref?.()
  }

  /** Stop the {@link startStallTimer} interval; safe to call more than once. */
  stopStallTimer(): void {
    if (this.stallTimer === undefined) return
    clearInterval(this.stallTimer)
    this.stallTimer = undefined
  }

  /**
   * Number of steps this projector has opened or closed since `firstStep`.
   * Callers chaining another projector in the same turn offset by this count
   * instead of assuming a fixed step count.
   */
  stepsConsumed(): number {
    return this.step - this.firstStep + (this.open ? 1 : 0)
  }

  /**
   * Newest native item this projector published, and the calls still open.
   * A resume uses it to replay only what DSH never projected.
   * @returns Progress facts for the caller's own durable record.
   */
  progress(): { readonly lastNativeItemId?: string; readonly openCalls: number } {
    return {
      ...(this.lastNativeItemId === undefined ? {} : { lastNativeItemId: this.lastNativeItemId }),
      openCalls: this.tools.size,
    }
  }

  /**
   * Release a call the product never answered once later facts prove it moved
   * on. A call and its result are one pair, so the missing result becomes a
   * visible failure row instead of an open call that holds every later fact
   * back — the state where a product that keeps working stays invisible.
   */
  private releaseStalledCalls(): void {
    if (this.tools.size === 0 || this.newerFacts === 0) return
    const now = Date.now()
    for (const [nativeId, tool] of this.tools) {
      if (now - tool.openedAt < this.stalledCallMs) continue
      this.appendToolResult(tool, {
        type: 'tool-completed',
        id: nativeId,
        output: 'External Harness stopped reporting this call while the turn continued; '
          + 'its result never reached DSH.',
        isError: true,
      })
      this.settleCall(nativeId)
    }
    if (this.tools.size > 0) return
    this.publishStep()
    this.closeStep()
    this.flushQueuedLive()
    this.drainWithheld()
  }

  /** Close one native call: its result is on the transcript and cannot be reopened. */
  private settleCall(nativeId: string): void {
    this.settledCalls.add(nativeId)
    if (this.tools.get(nativeId)?.historyItem !== false) this.lastNativeItemId = nativeId
    this.tools.delete(nativeId)
    if (this.tools.size === 0) this.newerFacts = 0
  }

  /**
   * Whether one product fact has to wait for the calls already on the
   * transcript. A call and its result are one pair: an assistant message, a
   * further call, or a user message written between them pushes the result past
   * later content, and every provider that rebuilds the history then answers the
   * still-open call on its own — the duplicate tool output a gateway rejects.
   * Holding the later facts keeps the pair adjacent instead.
   * @param event - product fact about to be projected.
   * @returns true when the fact was queued instead of applied.
   */
  private withhold(event: HarnessEvent): boolean {
    if (this.tools.size === 0) return false
    // Live fragments, status, retry notifications, and sidechain frames never
    // join the model surface, so they keep the order the product reported them in.
    if (event.type === 'assistant-delta' || event.type === 'tool-args-delta'
      || event.type === 'status' || event.type === 'model-retry'
      || event.type === 'sidechain' || event.type === 'accounting' || event.type === 'tasks') return false
    // A product that keeps reporting while a call stays unanswered has moved on
    // past it; that is what a dropped result looks like, and it is what lets the
    // call be released instead of holding the rest of the turn back forever.
    this.newerFacts += 1
    // A completion is what releases the hold: the open call settles in place.
    if (event.type === 'tool-completed' && this.tools.has(event.id)) return false
    this.withheld.push({ kind: 'event', event })
    return true
  }

  /** Write the held facts once no earlier call owes a result. */
  private drainWithheld(): void {
    while (this.tools.size === 0 && this.withheld.length > 0) {
      const batch = this.withheld.splice(0, this.withheld.length)
      for (const entry of batch) {
        if (entry.kind === 'steer') this.steer(entry.message)
        else this.accept(entry.event)
      }
    }
  }

  /** Apply one admitted product event to the log. */
  private apply(event: HarnessEvent): void {
    const todos = this.nativeTasks.accept(event)
    if (todos !== undefined) this.session.append('todo/write', { todos })
    switch (event.type) {
      case 'assistant':
        this.assistant(event)
        return
      case 'assistant-delta':
        this.delta(event)
        return
      case 'tool-args-delta':
        this.toolArgsDelta(event)
        return
      case 'tool-started':
        this.toolStarted(event)
        return
      case 'tool-completed':
        this.toolCompleted(event)
        return
      case 'sidechain':
        this.options.sidechain?.frame(event)
        return
      case 'tasks':
        return
      case 'accounting':
        this.accounting(event)
        return
      case 'native-notice':
        this.publishStep()
        this.closeLive()
        if (this.published) this.closeStep()
        this.openStep()
        this.session.append('user/message', createUserMessage({
          source: {
            kind: 'federated-background', harness: this.harness, nativeId: event.id,
            form: 'notice', summary: boundContextSummary(event.summary.replace(/\s+/gu, ' ')),
          },
          content: [{ type: 'text', text: event.text }],
        }), { surfaceOp: 'append' })
        return
      case 'run-settled':
        this.stepPhase = event.phase ?? 'final'
        this.publishStep()
        this.flushQueuedLive()
        this.closeLive()
        this.closeStep()
        return
      case 'status':
        return
      case 'model-retry':
        // The released V4 relationship contract ties llm/retry to the open
        // native request/header: the row must carry that request's provider and
        // land inside its step. A projected turn makes no native model request,
        // so a product retry has no legal DSH retry row and stays off the log.
        return
    }
  }

  /**
   * Append one user message that the product accepted inside the running turn.
   * The message is still inbox-pending until this row lands, so the claim
   * evidence and the row land as one pair; a row that would split an open call
   * from its result waits for it.
   * @param message - identified user content the product accepted as steering.
   */
  steer(message: UserMessage): void {
    if (this.tools.size > 0) {
      this.withheld.push({ kind: 'steer', message })
      return
    }
    this.appendSteer(message)
  }

  /** Append one accepted user row at the current surface tail. */
  private appendSteer(message: UserMessage): void {
    if (!this.began) throw new Error('federated-harness: projector cannot steer before it began')
    this.options.claimSteer?.(message)
    this.openStep()
    this.session.append('user/message', message, { surfaceOp: 'append' })
  }

  /** Close the last complete step after a successful provider turn. */
  finish(): void {
    this.stopStallTimer()
    // Facts held behind an open call still belong to this turn, and settling
    // them can open further calls of their own.
    this.requireSettledCalls()
    this.drainWithheld()
    this.requireSettledCalls()
    if (!this.visibleResponse && !this.options.toolOnlyFinish) {
      throw new Error('federated-harness: provider completed without an assistant response')
    }
    // A product that names no model on its messages still ran this turn on the
    // route the caller selected, so the turn closes with that route on record.
    this.syncRequestContext()
    this.publishStep()
    this.flushQueuedLive()
    this.closeLive()
    this.closeStep()
  }

  /** Refuse to close a turn the product reported with a call still open. */
  private requireSettledCalls(): void {
    if (this.tools.size > 0) {
      throw new Error('federated-harness: provider completed with unfinished native tools')
    }
  }

  /**
   * Balance pending tool calls and step markers before propagating a provider
   * failure. Calls the product never settled, and the facts that waited behind
   * them, settle in transcript order so the interrupted turn stays replayable.
   * @param error - failure the provider reported for this turn.
   */
  fail(error: unknown): void {
    this.stopStallTimer()
    const message = error instanceof Error ? error.message : String(error)
    for (;;) {
      for (const [nativeId, tool] of [...this.tools]) {
        this.appendToolResult(tool, {
          type: 'tool-completed',
          id: nativeId,
          output: `External Harness interrupted before the tool settled: ${message}`,
          isError: true,
        })
        this.settleCall(nativeId)
      }
      if (this.withheld.length === 0) break
      this.drainWithheld()
    }
    // A cancelled turn keeps the narrator text it already produced, so the
    // interrupted Step still explains what the product did before the stop.
    this.publishStep()
    this.closeLive()
    this.closeStep()
  }

  /** Return the DSH call id used by approval requests for a native item. */
  callIdFor(nativeId: string): ToolCallId {
    return ToolCallId(`${this.harness}:${nativeId}`)
  }

  private openStep(): void {
    if (this.open) return
    this.session.append('step/start', { turn: this.turn, step: this.step })
    this.open = true
  }

  /**
   * Log the route this turn is running on, once per change, when its context
   * capacity is known.
   *
   * The agent loop writes `request/context` for its own model calls, so a
   * DSH-routed turn needs nothing here. An external leg makes no such call, so
   * the context-pressure projection has no denominator and the composer meter
   * stays hidden for every federated turn. The row is written only once a
   * capacity is known: without a window the projection cannot compute
   * occupancy either, and a row that repeats the route already carried by each
   * assistant message would only enlarge the transcript.
   */
  private syncRequestContext(): void {
    const contextWindow = this.contextWindow
    if (contextWindow === undefined) return
    const next: RequestContext = {
      provider: `federated/${this.harness}`,
      model: this.stepModel ?? this.fallbackModel,
      contextWindow,
    }
    // This projector owns every row it writes, so its own record is the
    // authority: the Session fold may not have caught up with the row just
    // appended, which would otherwise repeat it on the following Step.
    const previous = this.requestContext
    if (previous !== undefined
      && previous.provider === next.provider
      && previous.model === next.model
      && previous.contextWindow === next.contextWindow) return
    this.requestContext = next
    this.session.append('request/context', next)
  }

  /**
   * Record the context capacity the product advertised for the running route.
   * The route can only be logged inside an open turn, so a report that arrives
   * before the first Step opens the Step it belongs to.
   * @param event - the capacity the product reported for this route.
   */
  private accounting(event: HarnessAccountingEvent): void {
    this.contextWindow = event.contextWindow
    if (!this.open) this.openStep()
    this.syncRequestContext()
  }

  private closeStep(): void {
    if (!this.open) return
    this.session.append('step/end', { turn: this.turn, step: this.step })
    this.open = false
    this.step += 1
    this.unflushed = []
    this.hasSettledCommentary = false
    this.published = false
    this.stepNativeId = undefined
    this.stepPhase = 'unknown'
    this.stepModel = undefined
    this.stepUsage = undefined
    this.stepFirstTokenTime = undefined
    this.stepDeltaCount = 0
  }

  private assistant(event: HarnessAssistantEvent): void {
    if (event.content.length === 0) return
    // Separate a settled commentary item from a subsequent assistant item when
    // no tool call intervened, keeping each item in its own DSH Step so DSH's
    // `foldedReplies` setting (all vs final) governs visibility and copy text.
    if (this.hasSettledCommentary && this.tools.size === 0 && this.unflushed.length > 0 && event.id !== this.stepNativeId) {
      this.publishStep()
      this.closeStep()
    }
    this.openStep()
    const workspaceCwd = this.options.workspaceCwd ?? this.session.header?.cwd
    const rewriteOptions = workspaceCwd === undefined ? undefined : { workspaceCwd }
    // Normalize external-harness citations and file links (such as `file:///`
    // URIs and `:line` suffixes) so DSH renders them as clickable file buttons.
    const content = event.content.map(block =>
      block.type === 'text' ? { ...block, text: rewriteCodexCitations(block.text, rewriteOptions) }
        : block.type === 'tool-call' ? { ...block, name: block.name } : block,
    )
    if (content.some(block => block.type === 'text' && block.text.trim() !== '')) {
      this.visibleResponse = true
    }
    for (const block of content) {
      if (block.type !== 'tool-call') continue
      const id = String(block.id)
      // The advertisement is what a later call row has to repeat; the first one
      // for an id is the one the message surface carries.
      if (!this.advertisedCalls.has(id)) {
        this.advertisedCalls.set(id, { name: block.name, arguments: block.arguments })
      }
      if (this.representedCalls.has(id)) continue
      this.representedCalls.add(id)
    }
    if (event.phase === 'commentary' && content.some(block => block.type === 'text' && block.text.trim() !== '')) {
      this.hasSettledCommentary = true
    }
    this.unflushed.push(...content)
    this.stepNativeId = event.id
    this.lastNativeItemId = event.id
    this.stepPhase = event.phase
    if (event.model !== undefined) {
      this.stepModel = event.model
      if (this.open) this.syncRequestContext()
    }
    this.recordUsage(event.usage)
  }

  private recordUsage(usage: HarnessAssistantEvent['usage']): void {
    if (usage === undefined) return
    // Codex delivers disjoint response increments. Other providers can
    // repeat a cumulative snapshot while building the same message.
    this.stepUsage = this.harness === 'codex' ? addUsage(this.stepUsage, usage) : usage
  }

  /**
   * Publish the open Step's accumulated content as its assistant message. The
   * first publish covers the Step; content that arrives afterwards belongs to
   * a new Step, so the Step's single message is never overwritten.
   */
  private publishStep(): void {
    if (this.unflushed.length === 0) return
    // A call the product reported earlier still owes its result, and no Step may
    // hold two assistant messages: this content waits for the release in
    // {@link drainWithheld}.
    if (this.tools.size > 0) return
    const content = this.unflushed
    const nativeId = this.stepNativeId
    const phase = this.stepPhase
    const model = this.stepModel
    const usage = this.stepUsage
    const firstTokenTime = this.stepFirstTokenTime
    const deltaCount = this.stepDeltaCount
    this.unflushed = []
    this.hasSettledCommentary = false
    this.stepUsage = undefined
    this.stepFirstTokenTime = undefined
    this.stepDeltaCount = 0
    if (this.published) {
      this.closeStep()
      this.openStep()
      this.stepNativeId = nativeId
      this.stepPhase = phase
      this.stepModel = model
    }
    this.published = true
    const hasTools = content.some(block => block.type === 'tool-call')
    const completedTime = Date.now()
    const elapsedMs = firstTokenTime !== undefined ? completedTime - firstTokenTime : -1
    // Only stamp a first-token time when real streaming elapsed; non-streamed
    // steps (e.g. tool-call-only ACP replies) or same-tick buffered flushes
    // omit synthetic deltas so `sessionStats` never divides outputTokens by 0ms.
    const hasMeasuredStream = firstTokenTime !== undefined && (
      elapsedMs >= 20
      || (deltaCount >= 2 && elapsedMs >= 5)
    )
    this.lastAssistantSeq = this.session.append('assistant/message', {
      turn: this.turn,
      step: this.step,
      message: createAssistantMessage({
        content: [...content],
        source: {
          provider: `federated/${this.harness}`,
          model: model ?? this.fallbackModel,
          replayState: {
            schema: 'dsh.federated.replay.v1',
            harness: this.harness,
            nativeMessageId: nativeId ?? `${this.harness}:step-${this.turn}-${this.step}`,
            phase,
            ...(this.options.effort === undefined ? {} : { effort: this.options.effort }),
          },
        },
      }),
      stream: streamForContent(
        content,
        hasTools ? 'tool-calls' : 'stop',
        usage,
        {
          firstTokenTime: hasMeasuredStream ? firstTokenTime : null,
          completedTime,
        },
      ),
      ...(usage === undefined ? {} : { usage }),
    }, { surfaceOp: 'append' }).seq
    // The message this live attempt streamed just became durable; the client's
    // fold is holding that row for exactly this commit, so the attempt ends
    // here and the next streamed message opens one for its own step.
    if (this.liveAttempt !== undefined) {
      this.liveCommittedSeq = this.lastAssistantSeq
      this.closeLive()
    }
  }

  private toolStarted(event: HarnessToolStartedEvent): void {
    if (this.tools.has(event.id)) return
    // The product and the approval bridge both report a call, and the replay of
    // one can arrive after the result it belongs to; the pair already landed, so
    // there is nothing left to open.
    if (this.settledCalls.has(event.id)) return
    this.openStep()
    this.recordUsage(event.usage)
    const callId = this.callIdFor(event.id)
    // An assistant message that already advertised this call owns its name and
    // argument text; the row continues that advertisement, and repeating a
    // second rendering of the same call is what the format rejects on reload.
    const advertised = this.advertisedCalls.get(String(callId))
    const name = advertised?.name ?? event.name
    const argumentsText = advertised?.arguments ?? json(event.arguments)
    if (!this.representedCalls.has(String(callId))) {
      this.representedCalls.add(String(callId))
      this.unflushed.push({ type: 'tool-call', id: callId, name, arguments: argumentsText })
    }
    this.stepNativeId ??= `synthetic-tool-${event.id}`
    this.publishStep()
    const call = this.session.append('tool/call', {
      turn: this.turn,
      step: this.step,
      callId,
      name,
      arguments: argumentsText,
    })
    if (event.historyItem !== false) this.lastNativeItemId = event.id
    this.tools.set(event.id, {
      ...(event.historyItem === false ? { historyItem: false } : {}),
      callId,
      name,
      arguments: argumentsText,
      callSeq: call.seq,
      openedAt: Date.now(),
    })
    this.options.sidechain?.opened(event.id, name, argumentsText)
  }

  private toolCompleted(event: HarnessToolCompletedEvent): void {
    // A call the transcript already answered may be completed again — the
    // approval bridge and the product's own item stream both report an
    // approved call, and a replayed completion that reopens the pair would
    // hold every later fact back. Its first result stays the answer.
    if (this.settledCalls.has(event.id)) return
    let tool = this.tools.get(event.id)
    if (tool === undefined) {
      this.toolStarted({ type: 'tool-started', id: event.id, name: `${this.harness}.unknown`, arguments: {} })
      tool = this.tools.get(event.id)
    }
    if (tool === undefined) throw new Error('federated-harness: failed to synthesize a native tool call')
    this.appendToolResult(tool, event)
    // A CLI can end immediately after denial. The recorded diagnostic is
    // already visible; do not replace it with a missing-assistant error.
    if (event.approvalServiceError && event.isError && event.output.trim()) this.visibleResponse = true
    this.settleCall(event.id)
    if (this.tools.size === 0) {
      this.publishStep()
      this.closeStep()
      // The step advanced, so the fragments that waited behind the call now
      // know the step their message settles into; they stream before the
      // withhold queue publishes that message into the same step.
      this.flushQueuedLive()
      // The calls this Step declared are all answered, so the facts that queued
      // behind them open the next Step in the order the product reported them.
      this.drainWithheld()
    }
  }

  private appendToolResult(tool: ToolTrace, event: HarnessToolCompletedEvent): void {
    const content = event.content ?? [{ type: 'text' as const, text: event.output }]
    // Native cards key on persisted metadata; a provider without a presenter
    // gets the metadata derived from the result text instead of a generic row.
    const meta = event.presentationMeta !== undefined ? event.presentationMeta : toolResultMeta(tool.name, tool.arguments, event.output, event.isError, event.meta) as JsonValue | undefined
    this.session.append('tool/result', {
      turn: this.turn,
      step: this.step,
      message: createToolResultMessage({ callId: tool.callId, content, isError: event.isError }),
      ...(event.isError ? { error: { name: 'ExternalHarnessToolError', code: 'EXTERNAL_TOOL_FAILED' } } : {}),
      ...(meta === undefined ? {} : { meta }),
    }, { surfaceOp: 'append', sourceEventSeqs: [tool.callSeq] })
    this.options.sidechain?.settled(event.id, event.output, event.isError)
  }
}
