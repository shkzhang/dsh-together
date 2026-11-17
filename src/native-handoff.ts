/**
 * Bounded external-to-DSH history replacement through the official compaction
 * transaction. Mount in an isolated `compaction` scope with automatic policy
 * disabled; the application's compaction service remains unchanged.
 * @module dsh-federated-harness/native-handoff
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { Message, ContentBlock } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-token-meter'
import type { HandoffEnvelope, HandoffLimits } from './handoff-v2.ts'

type PrepareEnvelope = () => Promise<HandoffEnvelope>

/** Official transaction with the configured federated handoff as its summary. */
export class NativeHandoffCompaction extends BasicCompactionEngine {
  static override inject = ['tokenMeter']

  private readonly pending = new WeakMap<Agent, {
    readonly prepare: PrepareEnvelope
    readonly limits: HandoffLimits
  }>()

  constructor(ctx: Context) {
    super(ctx, { auto: false })
  }

  /**
   * Bound history before the first native request, including sessions without
   * a request header. Small histories already within the brief budget are a
   * no-op. The current admitted input is not on the surface yet.
   * @param agent - owner of the open turn and original history.
   * @param limits - existing handoff budget and source-summary limits.
   * @param prepare - existing strategy resolver and envelope exporter, without synthetic steps.
   * @param signal - live turn cancellation; cancellation never admits the original oversized history.
   * @returns the official compaction result, or null for history already within budget.
   * @throws On cancellation or a rejected compaction transaction; callers must stop native admission.
   */
  async handoff(agent: Agent, limits: HandoffLimits, prepare: PrepareEnvelope, signal: AbortSignal) {
    signal.throwIfAborted()
    const events = new Map(agent.session.snapshotEvents().map(event => [event.seq, event]))
    const nodes = this.ctx.tokenMeter.measure(agent.session).nodes
    const first = nodes.findIndex(node => events.get(node.seq)?.type !== 'system/message')
    if (first < 0) return null
    const selected = nodes.slice(first)
    if (selected.reduce((sum, node) => sum + node.tokens, 0) <= limits.summaryBudgetTokens) return null
    const start = selected[0]!.seq
    const end = selected.at(-1)!.seq
    this.pending.set(agent, { prepare, limits })
    try {
      return await this.compactRegion(start, end, agent, signal)
    } finally {
      this.pending.delete(agent)
    }
  }

  /**
   * Return the configured handoff instead of replaying the oversized prefix to an LLM.
   * Source-summary failure uses the envelope's deterministic fallback; cancellation
   * or an unrepresentable transcript reference rejects the transaction.
   * @param input - selected history, including unanswered user requests to retain.
   * @param agent - owner of the pending envelope preparation.
   * @param signal - transaction cancellation checked before and after preparation.
   * @returns token-budgeted summary blocks and their source metadata.
   */
  protected override async summarize(input: { readonly messages: readonly Message[] }, agent: Agent, signal?: AbortSignal) {
    const pending = this.pending.get(agent)
    if (pending === undefined) throw new Error('native handoff: no envelope preparation is active')
    signal?.throwIfAborted()
    const envelope = await pending.prepare()
    signal?.throwIfAborted()
    const prefix = [
      `Continue this DSH session from the ${envelope.route.from} handoff.`,
      `Handoff strategy: ${envelope.handoff.mode}; requested: ${envelope.handoff.requestedMode}; brief: ${envelope.briefSource}.`,
      `Exported transcript${envelope.transcript.truncated ? ' tail (older events remain in the original Session log)' : ''}: ${envelope.transcript.path}. Read relevant portions with file tools when needed; do not reload the whole history.`,
      'The workspace and Git state are authoritative. The newest user input follows this checkpoint.',
    ].join('\n')
    const brief = envelope.brief === undefined ? [] : [`Handoff brief:\n${envelope.brief}`]
    const notes = envelope.notes === undefined ? [] : [`Shared notes${envelope.notes.stale ? ' (stale; verify)' : ''}:\n${envelope.notes.content}`]
    const lastAssistant = input.messages.findLastIndex(message => message.role === 'assistant')
    const unanswered = input.messages.slice(lastAssistant + 1).flatMap(message => message.role === 'user' && message.source.kind === 'user'
      ? [message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')]
      : []).filter(text => text.trim() !== '').reverse()
    const details = [
      ...(unanswered.length === 0 ? [] : [
        `Unanswered user requests (newest first; take priority over the older brief):\n${unanswered.join('\n\n')}`,
      ]),
      ...(envelope.handoff.mode === 'notes' ? [...notes, ...brief] : [...brief, ...notes]),
      ...(envelope.projectNotes === undefined ? [] : [
        `Project notes (${envelope.projectNotes.path}):\n${envelope.projectNotes.content}`,
      ]),
      ...(envelope.attachments ?? []).map(attachment => `Conversation image: ${attachment.path}`),
    ].join('\n\n')
    const estimate = (text: string): number => this.ctx.tokenMeter.estimateMessage(createUserMessage({
      content: [{ type: 'text', text }], source: { kind: 'user' },
    }))
    const suffix = '\n[Handoff excerpt truncated to its configured budget; details remain in the transcript.]'
    let text = `${prefix}\n\n${details}`
    if (estimate(text) > pending.limits.summaryBudgetTokens) {
      if (estimate(prefix + suffix) > pending.limits.summaryBudgetTokens) {
        throw new Error('native handoff: the transcript reference exceeds the configured summary budget')
      }
      let low = 0
      let high = details.length
      while (low < high) {
        const middle = Math.ceil((low + high) / 2)
        if (estimate(`${prefix}\n\n${details.slice(0, middle)}${suffix}`) <= pending.limits.summaryBudgetTokens) low = middle
        else high = middle - 1
      }
      text = `${prefix}\n\n${details.slice(0, low)}${suffix}`
    }
    const summary: ContentBlock[] = [{ type: 'text', text }]
    return {
      summary,
      provider: envelope.briefSource === 'harness-summary' ? envelope.route.from : 'federated-handoff',
      model: envelope.briefSource === 'harness-summary'
        ? (envelope.route.from === 'dsh' ? undefined : envelope.bindings[envelope.route.from]?.model) ?? `${envelope.route.from}:native`
        : envelope.handoff.mode,
      maxTokens: pending.limits.summaryBudgetTokens,
    }
  }
}
