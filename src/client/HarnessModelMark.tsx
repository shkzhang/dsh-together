/**
 * Brand mark for the model answering a turn. The model is the subject, so it
 * carries its own family's mark even when another product routed the turn —
 * the Claude Code route runs DeepSeek, GLM, and Anthropic models alike, and a
 * harness badge stacked over them read as "every model is Claude". The route
 * itself is named beside the model instead. A model with no family of its own
 * falls back to the mark of the Harness that ran it.
 * @module dsh-federated-harness/client/HarnessModelMark
 */

import type { HarnessId } from '../contracts.ts'
import { harnessIcon, modelIcon } from './icons.ts'
import { Mark } from './Mark.tsx'
import css from './HarnessModelMark.module.css'

/** Composite mark props. */
export interface HarnessModelMarkProps {
  /** Harness the conversation is routed through. */
  readonly harness: HarnessId
  /** Model answering, when the route names one. */
  readonly model?: string | undefined
  /** Extra class composed onto the stack by the owning surface. */
  readonly className?: string | undefined
}

/**
 * Render the Harness mark with its model's mark stacked above it.
 * @param props - Harness, model, and the owner's size class.
 * @returns the composite mark.
 */
export function HarnessModelMark({ harness, model, className }: HarnessModelMarkProps) {
  const mark = model === undefined || model === ''
    ? harnessIcon(harness)
    : modelIcon(model, harness)
  return (
    <span className={className === undefined ? css.stack : `${css.stack} ${className}`} aria-hidden>
      <Mark className={css.base} svg={mark} />
    </span>
  )
}
