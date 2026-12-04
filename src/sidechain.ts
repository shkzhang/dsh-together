import { NativeTaskTracker } from './native-tasks.ts'
import { SharedToolEventMapper, type SharedToolReceipts } from './shared-tool-results.ts'
/**
 * Read-only projection of an external harness's subagents into DSH's own
 * subagent tree.
 *
 * When the external leg spawns a subagent (Claude's `Agent` tool is the
 * present case), the product reports that subagent's activity as sidechain
 * frames — messages tagged with the Agent call's native id. This projector
 * turns each Agent call into a real, session-backed DSH child (`origin:
 * 'subagent'`, `parentSession` = the federated session, `one-shot`
 * descriptor, label = the delegation's description) and appends the frames as
 * durable rows. The child appears in the sidebar's task-management tree and
 * stays browsable after the turn.
 *
 * The projection is strictly read-only on the child: nothing prompts it, so
 * its DSH agent never runs. External activity is queried separately. The
 * frames are also capped per child — an external subagent that writes
 * hundreds of tool calls must not turn one delegation into an unbounded log.
 * @module dsh-federated-harness/sidechain
 */

import { randomUUID } from 'node:crypto'
import { toolResultMeta } from './tool-cards.ts'
import { codexRolloutTool } from './providers/codex-protocol.ts'
import { readFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Dirent } from 'node:fs'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  ToolCallId, type ContentBlock, createAssistantMessage, createUserMessage,
  createToolResultMessage,
} from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, type Session, type SessionSeq } from '@deepseek-ai/dsh-session'
import type { ExternalHarnessId, HarnessSidechainEvent, HarnessSidechainSink, HarnessToolCompletedEvent } from './contracts.ts'
import { streamForContent } from './projector.ts'

/** Agent calls whose sidechain projection stops accepting frames after this many rows. */
const MAX_FRAMES_PER_CHILD = 500

/** Display cap of one projected tool-result row. The CLI's raw result payloads
 * (usage statistics, full tool-output echoes) run to kilobytes, and the child
 * transcript is a review surface, not a data dump. */
const MAX_RESULT_ROW_CHARS = 2_000

/** Display cap of the subagent charter row; multi-agent charters embed pages
 * of orchestrator usage guidance that would bury the work below them. */
const MAX_CHARTER_ROW_CHARS = 600

/** Structural face of the host agent registry this projector creates children through. */
interface AgentRegistryFace {
  create?(options: {
    readonly sessionId: SessionId
    readonly parentAgent?: Agent
    readonly meta?: {
      readonly cwd?: string
      readonly parentSession?: SessionId
      readonly origin?: 'subagent'
    }
  }): Promise<{ readonly agent: Agent }>
}

/** The Agent call facts a child is created from. */
interface ChildSpec {
  readonly label: string
  readonly prompt: string
}

/** Per-child state: creation races the first frames, so writes serialize on a chain. */
interface ChildState {
  readonly spec: ChildSpec
  readonly nativeTasks: NativeTaskTracker
  sharedEvents?: SharedToolEventMapper | undefined
  /** Serializes every durable write against creation and prior frames. */
  chain: Promise<void>
  session?: Session
  callSeqs: Map<string, SessionSeq>
  resultIds: Set<string>
  seenAssistantBlocks: Set<string>
  /** Native tool name and arguments per call, for derived result metadata. */
  callNames: Map<string, string>
  toolArgs: Map<string, string>
  frames: number
  /** Whether further frames belong to this child; settled or disposed clears it. */
  accepting: boolean
  /** Whether the single step is still open on the child's log. */
  stepOpen: boolean
  failed: boolean
  /**
   * The native outcome recorded after creation and admitted sidechain frames.
   */
  final?: { readonly output: string; readonly isError: boolean; readonly stopped?: boolean }
  /** Last pure-text row written, so the settled answer is not duplicated. */
  lastText?: string
  /** Codex subagent thread id; set only for Codex orchestrator children. */
  rolloutThread?: string
  /** The thread's rollout file once found, so polling does not walk the store again. */
  rolloutFile?: string | undefined
  /** Rollout items already projected; later reads append only what follows. */
  rolloutRead: number
  /** Whether the child's step is durably closed. */
  closed?: boolean
}

/** The descriptor and catalog event types are declared by @deepseek-ai/dsh-subagent; this
 * plugin writes them structurally so a read-only child classifies exactly like a native one. */
function appendForeign(session: Session, type: string, data: Record<string, unknown>): void {
  (session.append as unknown as (
    eventType: string, payload: Record<string, unknown>,
  ) => unknown)(type, data)
}

/** Options for {@link ExternalSubagentProjector}. */
export interface ExternalSubagentProjectorOptions {
  /** Harness that owns the native calls feeding this projector. */
  readonly harness: ExternalHarnessId
  /** Verified shared-call receipts from the owning native Session. */
  readonly sharedReceipts?: SharedToolReceipts
  readonly sharedToolNames?: ReadonlySet<string>
  /**
   * Codex rollout root (`CODEX_HOME/sessions`). Codex spawns subagents
   * through its own orchestrator (`codex.subagent_activity` + `codex.wait`)
   * and keeps each subagent thread as a rollout file named
   * `…-<agentThreadId>.jsonl`; when this root is known the projector replays
   * that file into the projected child.
   */
  readonly codexSessionsRoot?: string
  /**
   * Interval between reads of a running Codex subagent's rollout file, so its
   * child shows the work while the parent turn runs. Defaults to
   * {@link DEFAULT_ROLLOUT_POLL_MS}; 0 replays only at turn end. The runtime
   * keeps the default; tests shorten it.
   */
  readonly rolloutPollMs?: number
}

/** Default interval between reads of a running Codex subagent thread. */
export const DEFAULT_ROLLOUT_POLL_MS = 1_500

/** Construction options of one projected Codex subagent activity call. */
interface CodexActivitySpec {
  readonly kind: string
  readonly agentPath: string
  readonly agentThreadId: string
}

/**
 * Create the read-only projection for one Session's external subagents.
 * Claude legs report sidechain frames directly; Codex legs are projected
 * from their orchestrator activity calls plus the rollout thread store.
 * @param ctx - Host context carrying the agent registry.
 * @param parentAgent - The federated Agent whose session parents the children.
 * @param options - Source options; the Codex rollout root enables Codex.
 */
export class ExternalSubagentProjector implements HarnessSidechainSink {
  private readonly children = new Map<string, ChildState>()
  private rolloutTimer: ReturnType<typeof setInterval> | undefined

  constructor(
    private readonly ctx: Context,
    private readonly parentAgent: Agent,
    private readonly options: ExternalSubagentProjectorOptions,
  ) {}

  opened(nativeId: string, name: string, argsText: string): void {
    if (this.children.has(nativeId)) return
    if (this.options.harness === 'claude' && name === 'subagent') {
      const spec = parseAgentArgs(argsText)
      if (spec === undefined) return
      this.openChild(nativeId, spec)
      return
    }
    // Codex orchestrator: the started notification names the subagent thread
    // whose rollout file carries the transcript.
    if (this.options.harness === 'codex' && name === 'subagent_codex_activity') {
      const activity = parseCodexActivity(argsText)
      if (activity === undefined || activity.kind !== 'started') return
      this.openChild(nativeId, {
        label: activity.agentPath.split('/').filter(Boolean).at(-1) ?? activity.agentPath,
        prompt: `Codex 子代理 ${activity.agentPath}（线程 ${activity.agentThreadId}）`,
      }, activity.agentThreadId)
    }
  }

  private openChild(nativeId: string, spec: ChildSpec, rolloutThread?: string): void {
    const state: ChildState = {
      spec,
      nativeTasks: new NativeTaskTracker(),
      chain: Promise.resolve(),
      callSeqs: new Map(),
      resultIds: new Set(),
      seenAssistantBlocks: new Set(),
      callNames: new Map(),
      toolArgs: new Map(),
      frames: 0,
      accepting: true,
      stepOpen: false,
      failed: false,
      rolloutRead: 0,
      ...(rolloutThread === undefined ? {} : { rolloutThread }),
    }
    this.children.set(nativeId, state)
    state.chain = this.createChild(nativeId, state)
    if (rolloutThread !== undefined) this.pollRollouts()
  }

  /** Start projecting running Codex threads while the parent turn runs. */
  private pollRollouts(): void {
    const interval = this.options.rolloutPollMs ?? DEFAULT_ROLLOUT_POLL_MS
    if (this.rolloutTimer !== undefined || interval <= 0 || this.options.codexSessionsRoot === undefined) return
    this.rolloutTimer = setInterval(() => {
      for (const [id, state] of this.children) {
        if (state.rolloutThread === undefined || !state.accepting || state.failed || state.closed) continue
        state.chain = state.chain.then(async () => {
          if (state.session !== undefined && state.accepting && !state.failed && !state.closed) await this.replayRollout(state, false)
        }).catch(error => this.logWriteFailure(id, error))
      }
    }, interval)
    this.rolloutTimer.unref?.()
  }

  frame(event: HarnessSidechainEvent): void {
    const state = this.children.get(event.parent)
    if (state === undefined || !state.accepting || state.failed || state.frames >= MAX_FRAMES_PER_CHILD) return
    state.chain = state.chain
      .then(() => { if (!state.failed) this.writeFrame(state, event) })
      .catch(error => this.logWriteFailure(event.parent, error))
  }

  /**
   * @param sessionId - projected child session to look up.
   * @returns Whether the external child still accepts native activity.
   */
  isRunning(sessionId: string): boolean {
    return [...this.children.values()].some(state => state.accepting && !state.failed && state.session?.id === sessionId)
  }

  /**
   * Stop accepting native frames and record the child outcome.
   * @param nativeId - Agent tool call identity.
   * @param output - native answer or failure summary.
   * @param isError - whether the child failed.
   * @param stopped - whether the external connection or child was stopped.
   */
  settled(nativeId: string, output: string, isError: boolean, stopped = false): void {
    const state = this.children.get(nativeId)
    if (state === undefined || !state.accepting) return
    state.accepting = false
    // Codex replay waits for the orchestrator; Claude closes on its native outcome.
    if (state.rolloutThread !== undefined) return
    state.final = { output, isError, stopped }
    state.chain = state.chain.then(() => this.finalize(state)).catch(error => this.logWriteFailure(nativeId, error))
  }

  /** Close a settled child after all previously admitted frames have been written. */
  private finalize(state: ChildState): void {
    if (state.session === undefined || state.closed || state.failed) return
    const final = state.final
    if (final !== undefined && !final.isError && !final.stopped && final.output.trim() !== ''
      && final.output !== state.lastText) {
      this.writeAssistant(state, [{ type: 'text', text: final.output }])
    }
    if (this.options.harness === 'claude') {
      for (const nativeId of state.callSeqs.keys()) {
        if (!state.resultIds.has(nativeId)) this.writeToolResult(state, nativeId, 'Claude Code did not report a tool result.', true)
      }
    }
    this.closeStep(state)
    if (this.options.harness === 'claude') {
      state.session.append('turn/end', { turn: 1, reason: final?.stopped === true
        ? { kind: 'aborted', reason: { kind: 'legacy' } }
        : final?.isError === true ? { kind: 'error', error: { code: 'UNKNOWN', message: final.output || 'Claude subagent failed' } }
          : { kind: 'completed' } })
    }
  }

  /**
   * Drop the lookup entry after native settlement; queued log writes retain their state.
   * @param nativeId - Agent tool call identity.
   */
  forget(nativeId: string): void {
    this.children.delete(nativeId)
  }

  /** Replay Codex rollouts at turn end and stop any remaining non-Codex projections. */
  dispose(): void {
    if (this.rolloutTimer !== undefined) clearInterval(this.rolloutTimer)
    this.rolloutTimer = undefined
    for (const [id, state] of this.children) {
      if (state.rolloutThread !== undefined) {
        state.accepting = false
        state.chain = state.chain.then(async () => {
          if (state.session !== undefined && !state.failed && !state.closed) await this.replayAndClose(state)
        }).catch(error => this.logWriteFailure(id, error))
      } else if (state.accepting) {
        this.settled(id, '', false, true)
      }
    }
  }

  private logWriteFailure(nativeId: string, error: unknown): void {
    this.ctx.logger.warn('federated-harness: could not write external subagent %s: %s', nativeId, String(error))
  }

  private async createChild(nativeId: string, state: ChildState): Promise<void> {
    try {
      const registry = this.ctx.get('agents') as AgentRegistryFace | undefined
      if (registry?.create === undefined) throw new Error('no agent registry is mounted')
      const sessionHeader = this.parentAgent.session.header
      const handle = await registry.create({
        sessionId: SessionId(`fedsa-${randomUUID()}`),
        parentAgent: this.parentAgent,
        ...(sessionHeader.cwd === undefined ? {} : { meta: {
          cwd: sessionHeader.cwd,
          parentSession: sessionHeader.id,
          origin: 'subagent' as const,
        } }),
      })
      state.session = handle.agent.session
      state.stepOpen = true
      this.openLog(state)
    } catch (error: unknown) {
      state.failed = true
      this.ctx.logger.warn(
        'federated-harness: could not project the external subagent %s: %s',
        nativeId,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  /** Replay the Codex rollout thread and close the child's step. */
  private async replayAndClose(state: ChildState): Promise<void> {
    try {
      await this.replayRollout(state, true)
    } catch (error: unknown) {
      this.ctx.logger.warn(
        'federated-harness: could not replay the Codex subagent thread %s: %s',
        state.rolloutThread ?? '',
        error instanceof Error ? error.message : String(error),
      )
    }
    this.closeStep(state)
  }

  /** Open the child's durable log: turn framing, the delegation prompt, and the two identity rows. */
  private openLog(state: ChildState): void {
    const session = state.session as Session
    // Structural rows (turn/step markers, descriptor, catalog) carry no
    // surface intent; only the transcript rows below do.
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: state.spec.prompt }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const header = session.header
    // The subagent identity projection classifies children from their own
    // descriptor; the parent catalog row is the establishment record the same
    // machinery writes for native children.
    appendForeign(session, 'subagent/descriptor', {
      version: 3,
      mode: 'one-shot',
      provider: 'federated-harness',
      label: state.spec.label,
    })
    if (header.parentSession !== undefined) {
      appendForeign(this.parentAgent.session, 'subagent/catalog', {
        version: 0,
        childId: header.id,
        childCreatedAt: header.createdAt,
        mode: 'one-shot',
        label: state.spec.label,
      })
    }
  }

  private writeFrame(state: ChildState, event: HarnessSidechainEvent): void {
    if (state.frames >= MAX_FRAMES_PER_CHILD) return
    if (event.frame.kind === 'assistant') {
      const messageId = event.frame.nativeMessageId
      const blocks = event.frame.blocks.filter(block => {
        if (block.type === 'tool-call') return !state.callSeqs.has(block.id)
        if (messageId === undefined) return true
        const key = JSON.stringify([messageId, block])
        if (state.seenAssistantBlocks.has(key)) return false
        state.seenAssistantBlocks.add(key)
        return true
      })
      this.writeAssistant(state, blocks, event.frame.model)
      for (const block of blocks) {
        if (block.type !== 'tool-call') continue
        this.writeToolCall(state, block.id, block.name, block.arguments)
      }
      return
    }
    this.writeToolResult(state, event.frame.id, event.frame.output, event.frame.isError)
  }

  private writeAssistant(
    state: ChildState,
    blocks: readonly ContentBlock[],
    model?: string,
  ): void {
    const session = state.session
    if (session === undefined || blocks.length === 0) return
    state.sharedEvents ??= this.options.sharedReceipts === undefined ? undefined : new SharedToolEventMapper(
      this.options.harness, this.options.sharedToolNames ?? new Set(), this.options.sharedReceipts, String(session.id))
    const mapped = state.sharedEvents?.accept({ type: 'assistant', id: `side-${state.frames}`, phase: 'unknown', content: [...blocks] })[0]
    if (mapped?.type === 'assistant') blocks = mapped.content
    state.frames += 1
    const content = blocks.map(block => block.type === 'tool-call'
      ? { ...block, id: ToolCallId(`federated-side:${block.id}`) }
      : block)
    // Remember a pure-text row so the settled answer is not written twice.
    if (content.length > 0 && content.every(block => block.type === 'text')) {
      state.lastText = content.map(block => block.type === 'text' ? block.text : '').join('\n\n')
    }
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [...content],
        source: {
          provider: 'federated/claude-sidechain',
          // The subagent reports its own model when the product names one; the
          // shared source type requires the field, so unknown falls back to a
          // neutral label rather than an absent property.
          model: model ?? 'external-subagent',
        },
      }),
      stream: streamForContent(content, content.some(block => block.type === 'tool-call') ? 'tool-calls' : 'stop'),
    }, { surfaceOp: 'append' })
  }

  private writeToolCall(state: ChildState, nativeId: string, name: string, argsText: string): void {
    const session = state.session
    if (session === undefined) return
    const started = { type: 'tool-started' as const, id: nativeId, name, arguments: argsText }
    state.nativeTasks.accept(started)
    const mapped = state.sharedEvents?.accept(started)[0]
    if (mapped?.type === 'tool-started') name = mapped.name
    state.callNames.set(nativeId, name)
    state.toolArgs.set(nativeId, argsText)
    const callId = ToolCallId(`federated-side:${nativeId}`)
    const call = session.append('tool/call', {
      turn: 1,
      step: 1,
      callId,
      name,
      arguments: argsText,
    })
    state.callSeqs.set(nativeId, call.seq)
  }

  private writeToolResult(state: ChildState, nativeId: string, output: string, isError: boolean, detail?: HarnessToolCompletedEvent): void {
    if (detail === undefined && state.sharedEvents !== undefined) {
      for (const mapped of state.sharedEvents.accept({ type: 'tool-completed', id: nativeId, output, isError })) {
        if (mapped.type === 'tool-started') {
          const args = JSON.stringify(mapped.arguments)
          this.writeAssistant(state, [{ type: 'tool-call', id: ToolCallId(mapped.id), name: mapped.name, arguments: args }])
          this.writeToolCall(state, mapped.id, mapped.name, args)
        }
        if (mapped.type === 'tool-completed') this.writeToolResult(state, mapped.id, mapped.output, mapped.isError, mapped)
      }
      return
    }
    const session = state.session
    if (session === undefined || state.resultIds.has(nativeId)) return
    const todos = state.nativeTasks.accept(detail ?? { type: 'tool-completed', id: nativeId, output, isError })
    if (todos !== undefined) session.append('todo/write', { todos })
    state.resultIds.add(nativeId)
    state.frames += 1
    let callSeq = state.callSeqs.get(nativeId)
    if (callSeq === undefined) {
      // The product reported a result whose call never surfaced (a replay cut,
      // a synthesized failure): the pair stays complete by writing both rows.
      this.writeToolCall(state, nativeId, 'unknown', '{}')
      callSeq = state.callSeqs.get(nativeId)
    }
    // Native cards key on persisted metadata; derived metadata keeps a
    // child-session tool row on the read/search card instead of a generic one.
    const argsText = state.toolArgs.get(nativeId) ?? '{}'
    const shown = output.length > MAX_RESULT_ROW_CHARS
      ? `${output.slice(0, MAX_RESULT_ROW_CHARS)}… [projected sidechain result truncated]`
      : output
    const name = state.callNames.get(nativeId) ?? 'unknown'
    const derived = detail?.presentationMeta !== undefined ? detail.presentationMeta : toolResultMeta(name, argsText, output, isError, detail?.meta)
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId(`federated-side:${nativeId}`),
        content: detail?.content ?? [{ type: 'text' as const, text: shown }],
        isError,
      }),
      ...(derived === undefined ? {} : { meta: derived as never }),
    }, { surfaceOp: 'append', ...(callSeq === undefined ? {} : { sourceEventSeqs: [callSeq] }) })
  }

  private closeStep(state: ChildState): void {
    const session = state.session
    if (session === undefined || !state.stepOpen) return
    state.stepOpen = false
    state.closed = true
    session.append('step/end', { turn: 1, step: 1 })
  }

  /**
   * Replay one Codex subagent thread from its rollout file into the child.
   * The rollout mixes forked parent history and Codex bookkeeping with the
   * subagent's own turns; bookkeeping (environment snapshots, model switches,
   * skill notices, lifecycle events, encrypted inter-agent payloads) is
   * skipped, and the plaintext messages plus tool pairs are projected in
   * order. A thread the store does not have (still unwritten, or a foreign
   * home) yields nothing and the closing note marks the child instead.
   * Running threads are read again on an interval and only the items that
   * follow the projected ones are appended; a partly written last line is
   * picked up by the next read.
   * @param state - child carrying the Codex thread id.
   * @param final - whether this is the turn-end read, which reports a missing thread.
   */
  private async replayRollout(state: ChildState, final: boolean): Promise<void> {
    const root = this.options.codexSessionsRoot
    const thread = state.rolloutThread
    if (root === undefined || thread === undefined) return
    state.rolloutFile ??= await findRolloutFile(root, thread)
    const file = state.rolloutFile
    if (file === undefined) {
      if (final && state.rolloutRead === 0) {
        this.writeAssistant(state, [{
          type: 'text',
          text: `（未在 Codex 线程存储中找到线程 ${thread} 的转录；此记录为只读投影的收尾标记。）`,
        }])
      }
      return
    }
    const items = readRolloutItems(file)
    // Rollouts only grow; a shorter read (a file caught mid-rewrite) adds nothing and keeps the position.
    if (items.length <= state.rolloutRead) return
    const fresh = items.slice(state.rolloutRead)
    state.rolloutRead = items.length
    for (const item of fresh) {
      if (state.frames >= MAX_FRAMES_PER_CHILD) break
      if (item.kind === 'assistant') {
        this.writeAssistant(state, [{ type: 'text', text: item.text }], item.model)
      } else if (item.kind === 'user') {
        state.frames += 1
        state.session?.append('user/message', createUserMessage({
          content: [{ type: 'text', text: item.text }],
          source: { kind: 'user' },
        }), { surfaceOp: 'append' })
      } else if (item.kind === 'developer') {
        // The subagent's own charter rides a developer message; the forked
        // parent history and Codex notices are skipped by the item filter.
        // Multi-agent charters embed pages of orchestrator usage guidance —
        // cap them so the work below stays visible.
        const text = item.text.length > MAX_CHARTER_ROW_CHARS
          ? `${item.text.slice(0, MAX_CHARTER_ROW_CHARS)}… [charter truncated]`
          : item.text
        state.frames += 1
        state.session?.append('user/message', createUserMessage({
          content: [{ type: 'text', text: `[子代理指令] ${text}` }],
          source: { kind: 'user' },
        }), { surfaceOp: 'append' })
      } else if (item.kind === 'tool-call') {
        const shown = codexRolloutTool(item.name, item.arguments)
        this.writeToolCall(state, item.callId, shown.name, JSON.stringify(shown.arguments))
      } else if (item.kind === 'tool-result') {
        this.writeToolResult(state, item.callId, item.text, false)
      }
    }
  }
}

/** One projected item of a Codex rollout thread. */
type RolloutItem =
  | { readonly kind: 'assistant' | 'user' | 'developer'; readonly text: string; readonly model?: string }
  | { readonly kind: 'tool-call'; readonly callId: string; readonly name: string; readonly arguments: string }
  | { readonly kind: 'tool-result'; readonly callId: string; readonly text: string }

/** Rollout message text the projection must not treat as conversation. */
const ROLLOUT_NOISE = /<environment_context>|<model_switch>|<skills_instructions>|Current runtime context/u

/** Content-piece types a rollout message carries its text in. */
const ROLLOUT_TEXT_TYPES = new Set(['input_text', 'output_text', 'text'])

/**
 * Locate one subagent thread's rollout file under the sessions root.
 * @param root - `CODEX_HOME/sessions` (date subdirectories below).
 * @param threadId - the agentThreadId the orchestrator reported.
 * @returns the file path, or undefined when the store has no such thread.
 */
async function findRolloutFile(root: string, threadId: string): Promise<string | undefined> {
  const suffix = `-${threadId}.jsonl`
  const matches: string[] = []
  const walk = async (dir: string): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile() && entry.name.endsWith(suffix)) matches.push(full)
    }
  }
  await walk(root)
  return matches.sort().at(-1)
}

/**
 * Parse one rollout file into projectable items, in thread order.
 * @param file - the `rollout-…-<threadId>.jsonl` path.
 * @returns plaintext messages and tool pairs; bookkeeping is filtered.
 */
function readRolloutItems(file: string): RolloutItem[] {
  const items: RolloutItem[] = []
  let lines: string[]
  try {
    lines = readFileSync(file, 'utf8').split('\n')
  } catch {
    return items
  }
  const callNames = new Map<string, string>()
  for (const line of lines) {
    if (line.trim() === '') continue
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    const payload = objectOf(record)
    if (payload === undefined || payload.type !== 'response_item') continue
    const inner = objectOf(payload.payload)
    if (inner === undefined) continue
    if (inner.type === 'message') {
      const role = inner.role
      if (role !== 'assistant' && role !== 'user' && role !== 'developer') continue
      const text = messageText(inner.content)
      if (text === undefined || ROLLOUT_NOISE.test(text)) continue
      if (role === 'assistant') {
        const model = typeof inner.model === 'string' && inner.model !== '' ? inner.model : undefined
        items.push({ kind: 'assistant', text, ...(model === undefined ? {} : { model }) })
      } else {
        items.push({ kind: role, text })
      }
    } else if (inner.type === 'function_call' || inner.type === 'custom_tool_call') {
      const callId = typeof inner.call_id === 'string' ? inner.call_id : undefined
      const name = typeof inner.name === 'string' ? inner.name : undefined
      if (callId === undefined || name === undefined) continue
      callNames.set(callId, name)
      items.push({
        kind: 'tool-call',
        callId,
        name,
        arguments: typeof inner.arguments === 'string' ? inner.arguments : jsonValue(inner.input),
      })
    } else if (inner.type === 'function_call_output' || inner.type === 'custom_tool_call_output') {
      const callId = typeof inner.call_id === 'string' ? inner.call_id : undefined
      if (callId === undefined) continue
      items.push({ kind: 'tool-result', callId, text: plaintextOf(inner.output) })
    }
  }
  return items
}

/** Concatenate the text pieces of one rollout message payload. */
function messageText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  const texts: string[] = []
  for (const piece of content) {
    const entry = objectOf(piece)
    if (entry === undefined || !ROLLOUT_TEXT_TYPES.has(String(entry.type)) || typeof entry.text !== 'string') continue
    if (entry.type === 'encrypted_content' as unknown as string) continue
    texts.push(entry.text)
  }
  const joined = texts.join('\n').trim()
  return joined === '' ? undefined : joined
}

/** Human text of one tool output payload, whatever shape the CLI wrote. */
function plaintextOf(output: unknown): string {
  if (typeof output === 'string') return output
  const parsed = objectOf(output)
  if (parsed !== undefined) {
    if (typeof parsed.output === 'string') return parsed.output
    if (typeof parsed.content === 'string') return parsed.content
  }
  return JSON.stringify(output) ?? ''
}

/** JSON text of one non-string tool-call input. */
function jsonValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '{}'
  } catch {
    return '{}'
  }
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Read the delegation facts off one Agent call's arguments. */
function parseAgentArgs(argsText: string): ChildSpec | undefined {
  try {
    const parsed = JSON.parse(argsText) as { description?: unknown; prompt?: unknown }
    const prompt = typeof parsed.prompt === 'string' && parsed.prompt.trim() !== '' ? parsed.prompt : undefined
    if (prompt === undefined) return undefined
    const description = typeof parsed.description === 'string' && parsed.description.trim() !== ''
      ? parsed.description.trim()
      : undefined
    return {
      label: description ?? prompt.slice(0, 60),
      prompt,
    }
  } catch {
    return undefined
  }
}

/** Read the activity facts off one Codex orchestrator call's arguments. */
function parseCodexActivity(argsText: string): CodexActivitySpec | undefined {
  try {
    const parsed = JSON.parse(argsText) as Record<string, unknown>
    const kind = typeof parsed.kind === 'string' ? parsed.kind : undefined
    const agentPath = typeof parsed.agentPath === 'string' ? parsed.agentPath : undefined
    const agentThreadId = typeof parsed.agentThreadId === 'string' ? parsed.agentThreadId : undefined
    if (kind === undefined || agentPath === undefined || agentThreadId === undefined) return undefined
    return { kind, agentPath, agentThreadId }
  } catch {
    return undefined
  }
}
