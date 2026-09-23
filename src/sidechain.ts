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
 * its agent never runs and the live catalog always reports it inactive. The
 * frames are also capped per child — an external subagent that writes
 * hundreds of tool calls must not turn one delegation into an unbounded log.
 * @module dsh-federated-harness/sidechain
 */

import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  ToolCallId, type ContentBlock, createAssistantMessage, createUserMessage,
  createToolResultMessage,
} from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, type Session, type SessionSeq } from '@deepseek-ai/dsh-session'
import type { HarnessSidechainEvent, HarnessSidechainSink } from './contracts.ts'
import { streamForContent } from './projector.ts'

/** Agent calls whose sidechain projection stops accepting frames after this many rows. */
const MAX_FRAMES_PER_CHILD = 500

/** Display cap of one projected tool-result row. The CLI's raw result payloads
 * (usage statistics, full tool-output echoes) run to kilobytes, and the child
 * transcript is a review surface, not a data dump. */
const MAX_RESULT_ROW_CHARS = 2_000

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
  /** Queued while creation is in flight; drained in arrival order. */
  readonly queue: HarnessSidechainEvent[]
  /** Serializes every durable write against creation and prior frames. */
  chain: Promise<void>
  session?: Session
  callSeqs: Map<string, SessionSeq>
  frames: number
  /** Whether further frames belong to this child; settled or disposed clears it. */
  accepting: boolean
  /** Whether the single step is still open on the child's log. */
  stepOpen: boolean
  failed: boolean
  /**
   * The settled result, held when settlement races creation: the parent's
   * Agent result can arrive before the registry resolves the child, and the
   * closing rows are written by whichever of the two runs last.
   */
  final?: { readonly output: string; readonly isError: boolean }
  /** Last pure-text row written, so the settled answer is not duplicated. */
  lastText?: string
}

/** The descriptor and catalog event types are declared by @deepseek-ai/dsh-subagent; this
 * plugin writes them structurally so a read-only child classifies exactly like a native one. */
function appendForeign(session: Session, type: string, data: Record<string, unknown>): void {
  (session.append as unknown as (
    eventType: string, payload: Record<string, unknown>,
  ) => unknown)(type, data)
}

/**
 * Create the read-only projection for one Session's external subagents.
 * @param ctx - Host context carrying the agent registry.
 * @param parentAgent - The federated Agent whose session parents the children.
 */
export class ExternalSubagentProjector implements HarnessSidechainSink {
  private readonly children = new Map<string, ChildState>()

  constructor(
    private readonly ctx: Context,
    private readonly parentAgent: Agent,
  ) {}

  opened(nativeId: string, name: string, argsText: string): void {
    if (name !== 'Agent' || this.children.has(nativeId)) return
    const spec = parseAgentArgs(argsText)
    if (spec === undefined) return
    const state: ChildState = {
      spec,
      queue: [],
      chain: Promise.resolve(),
      callSeqs: new Map(),
      frames: 0,
      accepting: true,
      stepOpen: false,
      failed: false,
    }
    this.children.set(nativeId, state)
    void this.createChild(nativeId, state)
  }

  frame(event: HarnessSidechainEvent): void {
    const state = this.children.get(event.parent)
    if (state === undefined || !state.accepting || state.failed || state.frames >= MAX_FRAMES_PER_CHILD) return
    state.chain = state.chain
      .then(() => {
        if (state.session === undefined) state.queue.push(event)
        else this.writeFrame(state, event)
      })
      .catch(() => {})
  }

  settled(nativeId: string, output: string, isError: boolean): void {
    const state = this.children.get(nativeId)
    if (state === undefined || !state.accepting) return
    state.accepting = false
    // Settlement regularly races creation (the parent's Agent result can land
    // before the registry resolves the child), so the closing rows are stored
    // and written by whichever of the two chains runs last.
    state.final = { output, isError }
    state.chain = state.chain.then(() => this.finalize(state)).catch(() => {})
  }

  /** Write the closing rows for a settled child: queued frames, the answer, step end. */
  private async finalize(state: ChildState): Promise<void> {
    if (state.session === undefined || state.stepOpen === false) return
    await this.drainQueue(state)
    const final = state.final
    if (final !== undefined && !final.isError && final.output.trim() !== ''
      && final.output !== state.lastText) {
      this.writeAssistant(state, [{ type: 'text', text: final.output }])
    }
    this.closeStep(state)
  }

  /**
   * Finalize every child still open — the safety net for a turn that ended
   * without its Agent calls settling (abort, provider failure). Children that
   * never materialized are dropped.
   */
  dispose(): void {
    for (const state of this.children.values()) {
      if (!state.accepting) continue
      state.accepting = false
      state.chain = state.chain
        .then(async () => {
          if (state.session === undefined) return
          await this.drainQueue(state)
          this.writeAssistant(state, [{
            type: 'text',
            text: '（外部子代理在回合结束前未返回结果；此记录为只读投影的收尾标记。）',
          }])
          this.closeStep(state)
        })
        .catch(() => {})
    }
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
      await this.drainQueue(state)
      // Settlement may have raced the whole creation: close the child now.
      if (!state.accepting) await this.finalize(state)
    } catch (error: unknown) {
      state.failed = true
      this.ctx.logger.warn(
        'federated-harness: could not project the external subagent %s: %s',
        nativeId,
        error instanceof Error ? error.message : String(error),
      )
    }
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

  private async drainQueue(state: ChildState): Promise<void> {
    while (state.queue.length > 0 && state.frames < MAX_FRAMES_PER_CHILD) {
      const event = state.queue.shift()
      if (event !== undefined) await this.writeFrame(state, event)
    }
  }

  private writeFrame(state: ChildState, event: HarnessSidechainEvent): void {
    if (state.frames >= MAX_FRAMES_PER_CHILD) return
    if (event.frame.kind === 'assistant') {
      this.writeAssistant(state, event.frame.blocks, event.frame.model)
      for (const block of event.frame.blocks) {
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

  private writeToolResult(state: ChildState, nativeId: string, output: string, isError: boolean): void {
    const session = state.session
    if (session === undefined) return
    state.frames += 1
    let callSeq = state.callSeqs.get(nativeId)
    if (callSeq === undefined) {
      // The product reported a result whose call never surfaced (a replay cut,
      // a synthesized failure): the pair stays complete by writing both rows.
      this.writeToolCall(state, nativeId, 'unknown', '{}')
      callSeq = state.callSeqs.get(nativeId)
    }
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId(`federated-side:${nativeId}`),
        content: [{ type: 'text' as const, text: output.length > MAX_RESULT_ROW_CHARS
          ? `${output.slice(0, MAX_RESULT_ROW_CHARS)}… [projected sidechain result truncated]`
          : output }],
        isError,
      }),
    }, { surfaceOp: 'append', ...(callSeq === undefined ? {} : { sourceEventSeqs: [callSeq] }) })
  }

  private closeStep(state: ChildState): void {
    const session = state.session
    if (session === undefined || !state.stepOpen) return
    state.stepOpen = false
    session.append('step/end', { turn: 1, step: 1 })
  }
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
