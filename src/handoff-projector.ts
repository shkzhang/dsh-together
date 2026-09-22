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

/**
 * Event translator that folds one summarization turn into the single card.
 * Owns no session writes itself; everything lands through the wrapped
 * projector's own durable machinery.
 */
export class HandoffSummarizeProjector {
  private readonly nativeId = `federated-handoff-${crypto.randomUUID()}`
  private opened = false
  private settled = false
  private finalText = ''
  private steps = 0

  constructor(
    private readonly projector: DshTurnProjector,
    private readonly card: HandoffCardArguments,
  ) {}

  /** Open the card's step with no user rows: the turn is host-initiated. */
  begin(): void {
    this.projector.begin([])
    this.steps = 1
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
        this.projector.accept({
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
      case 'model-retry':
        this.open()
        this.projector.accept(event)
        return
      default:
        return
    }
  }

  /**
   * Close the card after the source harness finished. The card's result
   * carries a status line; the summary itself lands as a visible assistant
   * text step, so the chat surface renders it as the turn's answer instead
   * of folding it into the process container. An empty summary settles the
   * card as an error and adds no text, keeping the deterministic fallback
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
        output: `Handoff brief captured (${String(this.finalText.length)} characters); shown below as the assistant answer.`,
        isError: false,
      })
      // appendVisibleText closes the card's step and opens the answer's own
      // step; the following projector offsets by stepsConsumed, so the extra
      // step must be counted here or the target reuses this step's number.
      this.projector.appendVisibleText(this.finalText)
      this.steps += 1
    }
    this.projector.finish()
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
    this.projector.fail(error)
  }

  /** DSH call id an approval ask for this turn should reference. */
  callIdFor(nativeId: string): string {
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
    this.projector.accept({
      type: 'tool-started',
      id: this.nativeId,
      name: HANDOFF_TOOL_NAME,
      arguments: { ...this.card },
    })
  }

  private settle(result: { readonly output: string; readonly isError: boolean }): void {
    if (this.settled) return
    this.settled = true
    this.projector.accept({
      type: 'tool-completed',
      id: this.nativeId,
      output: result.output,
      isError: result.isError,
      meta: {
        source: this.card.source,
        requestedMode: this.card.requestedMode,
        strategy: this.card.strategy,
      },
    })
  }
}
