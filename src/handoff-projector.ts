/**
 * Simplified projection of the handoff summarization turn: the whole process —
 * the prompt sent, the streamed model output, the strategy in play, and any
 * fallback — maps into ONE synthetic DSH tool-call card (`federated_handoff`)
 * instead of ordinary assistant rows and product tool cards.
 *
 * Translation rules, on top of a stock {@link DshTurnProjector}:
 * - On the first product fact the synthetic call opens; its durable arguments
 *   carry the source harness, the requested and actual strategy, and the short
 *   summarize prompt, so the card replays the exact request from the log.
 * - Assistant text deltas re-emit as argument fragments of that call: the card
 *   streams while the source harness writes its summary.
 * - The settled assistant text becomes the call's result output; dropped
 *   pieces (product tool activity, status rows) never open rows of their own.
 * - Model-request retries pass through so the card's turn keeps its retry rows.
 * @module dsh-federated-harness/handoff-projector
 */

import type { HarnessEvent, HarnessId } from './contracts.ts'
import type { HandoffMode, HandoffStrategy } from './handoff-v2.ts'
import { DshTurnProjector } from './projector.ts'

/** DSH-visible name of the synthetic handoff card. */
export const HANDOFF_TOOL_NAME = 'federated_handoff'

/** Arguments the synthetic card records durably. */
export interface HandoffCardArguments {
  readonly phase: 'summarize'
  readonly source: HarnessId
  readonly requestedMode: HandoffMode
  readonly strategy: HandoffStrategy
  readonly prompt: string
}

/** Arguments of the delivery card that carries the handoff prompt to its target. */
export interface HandoffDeliverArguments {
  readonly phase: 'deliver'
  readonly from: HarnessId
  readonly to: Exclude<HarnessId, 'dsh'>
  readonly strategy: HandoffStrategy
  /** Complete prompt text sent to the target harness this turn. */
  readonly prompt: string
  /** Characters of the brief the envelope carried; 0 in minimal mode. */
  readonly briefChars: number
  /** Bytes of the exported transcript the target can page. */
  readonly transcriptBytes: number
  /** Path of the handoff directory carrying the envelope files. */
  readonly directory: string
}

/**
 * Event translator that folds one summarization turn into the single card.
 * Owns no session writes itself; everything lands through the wrapped
 * projector's own durable machinery. With no projector it only collects the
 * summary; the native handoff's compaction transaction records that output
 * without consuming a step owned by the agent loop.
 */
export class HandoffSummarizeProjector {
  private readonly nativeId = `federated-handoff-${crypto.randomUUID()}`
  private opened = false
  private settled = false
  private finalText = ''
  private steps = 0

  constructor(
    private readonly projector: DshTurnProjector | undefined,
    private readonly card: HandoffCardArguments,
  ) {}

  /** Open the host-initiated card's step, or consume no step in collection-only mode. */
  begin(): void {
    this.projector?.begin([])
    this.steps = this.projector === undefined ? 0 : 1
  }

  /**
   * Translate one product event. Only the facts the card needs pass through.
   * @param event - Product fact from the summarization turn.
   */
  accept(event: HarnessEvent): void {
    switch (event.type) {
      case 'assistant-delta':
        if (event.channel === 'reasoning' || event.text.length === 0) return
        this.open()
        this.projector?.accept({
          type: 'tool-args-delta',
          id: this.nativeId,
          name: HANDOFF_TOOL_NAME,
          delta: event.text,
        })
        return
      case 'assistant':
        for (const block of event.content) {
          if (block.type === 'text') this.finalText += block.text
        }
        return
      default:
        return
    }
  }

  /**
   * Close the card after the source harness finished. The whole summary is the
   * card's own result — it stays inside the tool card instead of spilling into
   * the chat surface — and the meta block repeats it with the strategy facts so
   * a custom card view can render both without re-parsing the output. An empty
   * summary settles the card as an error, keeping the deterministic fallback
   * replayable.
   */
  finish(): void {
    this.open()
    if (this.finalText.trim() === '') {
      this.settle({
        output: 'The source harness returned an empty summary; the handoff falls back to the deterministic digest.',
        isError: true,
      })
    } else {
      this.settle({
        output: this.finalText,
        isError: false,
      })
    }
    this.projector?.finish()
  }

  /**
   * Settle the card with the failure that stopped the summarization; the
   * fallback continues with the deterministic digest.
   * @param error - Failure the source harness reported.
   */
  fail(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    this.open()
    this.settle({
      output: `Handoff summarization failed: ${message}. Falling back to the deterministic digest.`,
      isError: true,
    })
    this.projector?.fail(error)
  }

  /** DSH call id an approval ask for this turn should reference. */
  callIdFor(nativeId: string): string {
    if (this.projector === undefined) throw new Error('handoff: no tool card is being projected')
    return String(this.projector.callIdFor(nativeId))
  }

  /** Steps this turn consumed; the following projector offsets by it. */
  stepsConsumed(): number {
    return this.steps
  }

  /** Full text the source harness settled on, before bounding. */
  summaryText(): string {
    return this.finalText
  }

  private open(): void {
    if (this.opened) return
    this.opened = true
    this.projector?.accept({
      type: 'tool-started',
      id: this.nativeId,
      name: HANDOFF_TOOL_NAME,
      arguments: { ...this.card },
    })
  }

  private settle(result: { readonly output: string; readonly isError: boolean }): void {
    if (this.settled) return
    this.settled = true
    this.projector?.accept({
      type: 'tool-completed',
      id: this.nativeId,
      output: result.output,
      isError: result.isError,
      meta: {
        source: this.card.source,
        requestedMode: this.card.requestedMode,
        strategy: this.card.strategy,
        summary: this.finalText,
      },
    })
  }
}

/**
 * Log the delivery card: one closed synthetic `federated_handoff` step whose
 * arguments carry the complete prompt DSH is about to send the target harness,
 * so the transcript shows exactly what the next assistant was told. The card
 * consumes exactly one step of the turn it is logged into.
 * @param projector - Fresh tool-only projector positioned after the summarize card.
 * @param card - Delivery facts; `prompt` is the full handoff prompt.
 */
export function logHandoffDeliverCard(
  projector: DshTurnProjector,
  card: HandoffDeliverArguments,
): void {
  const nativeId = `federated-handoff-deliver-${crypto.randomUUID()}`
  projector.begin([])
  projector.accept({
    type: 'tool-started',
    id: nativeId,
    name: HANDOFF_TOOL_NAME,
    arguments: { ...card },
  })
  projector.accept({
    type: 'tool-completed',
    id: nativeId,
    output: [
      `已把交接上下文投递给 ${card.to}。`,
      `策略 ${card.strategy} · 摘要 ${String(card.briefChars)} 字符 · 转录 ${String(card.transcriptBytes)} 字节`,
      `接力目录 ${card.directory}`,
      '完整投递提示词见本卡片参数。',
    ].join('\n'),
    isError: false,
    meta: {
      phase: 'deliver',
      from: card.from,
      to: card.to,
      strategy: card.strategy,
      prompt: card.prompt,
    },
  })
  projector.finish()
}
