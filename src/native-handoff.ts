/**
 * Bounded external-to-DSH history replacement through the official compaction
 * transaction. Mount in an isolated `compaction` scope with automatic policy
 * disabled; the application's compaction service remains unchanged.
 * @module dsh-federated-harness/native-handoff
 */

import type { CommandId } from '@deepseek-ai/dsh-commands'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { Message, ContentBlock, LlmCallConfig, UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-token-meter'
import type { HandoffEnvelope } from './handoff-v2.ts'

type PrepareEnvelope = () => Promise<HandoffEnvelope>

/**
 * Extract required service names from a Cordis `inject` declaration (array or
 * object form) so older and newer host `BasicCompactionEngine` versions resolve
 * safely.
 */
export function resolveHostInject(declared: unknown): readonly string[] {
  if (Array.isArray(declared)) {
    return declared.filter((name): name is string => typeof name === 'string')
  }
  if (declared !== null && typeof declared === 'object') {
    const record = declared as Record<string, unknown>
    if (Array.isArray(record.required)) {
      return record.required.filter((name): name is string => typeof name === 'string')
    }
    return Object.entries(record)
      .filter(([, value]) => value === true || (typeof value === 'object' && value !== null && (value as { required?: unknown }).required === true))
      .map(([name]) => name)
  }
  return []
}

/**
 * Compute the Cordis service list required to construct `NativeHandoffCompaction`
 * on the running host. Tracks additional host services declared by
 * `BasicCompactionEngine` (such as `sessionProjections` in DSH 0.3.0-rc.4+)
 * while keeping `llm` optional (because `summarize()` is overridden) and
 * `sessions` required only for manual checkpoints (`compactNow()`), preserving
 * compatibility with older and minimal hosts.
 */
export function nativeHandoffInject(
  options: { readonly manual?: boolean } = {},
  hostInject: unknown = BasicCompactionEngine.inject,
): string[] {
  const services = new Set<string>(['tokenMeter'])
  for (const name of resolveHostInject(hostInject)) {
    if (name === 'llm') continue
    if (name === 'sessions' && options.manual !== true) continue
    services.add(name)
  }
  if (options.manual === true) services.add('sessions')
  return [...services]
}

/** Official transaction with the configured federated handoff as its summary. */
export class NativeHandoffCompaction extends BasicCompactionEngine {
  // Follow the host's engine: the service list differs between DSH versions.
  static override inject = nativeHandoffInject({ manual: true })

  private readonly pending = new WeakMap<Agent, {
    readonly prepare: PrepareEnvelope
    readonly budget: number
  }>()

  constructor(ctx: Context) {
    super(ctx, { auto: false })
  }

  /**
   * Clamp the checkpoint to the destination, not the last committed request.
   * Reserve output, the offered input, and known system/tools. Leave at least
   * as much remaining room as the checkpoint for the loop's upcoming prompt
   * and tool refresh (their final request is not assembled at this hook).
   * @param agent - incoming DSH agent.
   * @param selection - route fixed for the pending step.
   * @param messages - new inputs outside the history being replaced.
   * @param cap - configured handoff budget in tokens.
   * @param signal - cancellation for metadata lookup.
   * @returns the checkpoint text budget; the configured cap is used when no window is declared.
   */
  async checkpointBudget(
    agent: Agent,
    selection: Pick<LlmCallConfig, 'provider' | 'model'> | undefined,
    messages: readonly UserMessage[],
    cap: number,
    signal: AbortSignal,
  ): Promise<number> {
    signal.throwIfAborted()
    const llm = agent.ctx.get('llm') ?? this.ctx.get('llm')
    const provider = selection?.provider ?? agent.options.provider
    const model = selection?.model ?? agent.options.model
    if (llm === undefined || !provider || !model) return cap
    const info = await llm.resolveModelInfo(provider, model, signal)
    signal.throwIfAborted()
    if (info.context === undefined) return cap

    const meter = this.ctx.tokenMeter
    const previous = agent.session.requestHeader()
    const target = { ...previous, config: { provider, model } }
    const measured = meter.measure(agent.session, target)
    let system = 0
    for (const node of measured.nodes) {
      if (agent.session.eventAt(node.seq)?.type !== 'system/message') break
      system += node.tokens
    }
    // The prior request estimates currently known tool schemas but its output
    // default only applies to that adapter. Agent options are explicit.
    const tools = Math.max(0, measured.totalTokens - measured.surfaceTokens)
    const output = agent.options.maxTokens ?? info.defaultMaxTokens ?? 0
    const incoming = messages.reduce((sum, message) => sum + meter.estimateMessage(message), 0)
    const available = info.context.contextWindow - output - incoming - system - tools
    const budget = Math.min(cap, Math.floor(available / 2))
    if (budget <= 0) {
      throw new Error(`Together: cannot hand off to ${provider}/${model}: the current input, system prompt, tools and output reserve leave no room in its context window. Shorten the input or select a larger-context model.`)
    }
    return budget
  }

  /** Use DSH's idle maintenance transaction for an explicit notes or minimal checkpoint. */
  async manual(agent: Agent, budget: number, prepare: PrepareEnvelope, signal: AbortSignal, command: CommandId) {
    if (this.pending.has(agent)) throw new Error('A handoff is already running')
    this.pending.set(agent, { prepare, budget })
    try {
      return await this.compactNow(agent, signal, command)
    } finally {
      this.pending.delete(agent)
    }
  }

  /**
   * Bound history before the first native request, including sessions without
   * a request header. Small histories already within the brief budget are a
   * no-op. The current admitted input is not on the surface yet.
   * @param agent - owner of the open turn and original history.
   * @param budget - maximum tokens for the model-visible handoff text.
   * @param prepare - existing strategy resolver and envelope exporter, without synthetic steps.
   * @param signal - live turn cancellation; cancellation never admits the original oversized history.
   * @returns the official compaction result, or null for history already within budget.
   * @throws On cancellation or a rejected compaction transaction; callers must stop native admission.
   */
  async handoff(agent: Agent, budget: number, prepare: PrepareEnvelope, signal: AbortSignal) {
    signal.throwIfAborted()
    const nodes = this.ctx.tokenMeter.measure(agent.session).nodes
    const first = nodes.findIndex(node => agent.session.eventAt(node.seq)?.type !== 'system/message')
    if (first < 0) return null
    const selected = nodes.slice(first)
    if (selected.reduce((sum, node) => sum + node.tokens, 0) <= budget) return null
    const start = selected[0]!.seq
    const end = selected.at(-1)!.seq
    this.pending.set(agent, { prepare, budget })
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
  protected override async summarize(
    input: { readonly messages: readonly (Pick<Message, 'role' | 'content'> & { readonly source?: { readonly kind?: string } })[] },
    agent: Agent,
    signal?: AbortSignal,
  ) {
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
    const unanswered = input.messages.slice(lastAssistant + 1).flatMap(message => message.role === 'user' && message.source?.kind === 'user'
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
    if (estimate(text) > pending.budget) {
      if (estimate(prefix + suffix) > pending.budget) {
        throw new Error('native handoff: the transcript reference exceeds the configured summary budget')
      }
      let low = 0
      let high = details.length
      while (low < high) {
        const middle = Math.ceil((low + high) / 2)
        if (estimate(`${prefix}\n\n${details.slice(0, middle)}${suffix}`) <= pending.budget) low = middle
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
      maxTokens: pending.budget,
    }
  }
}
