/**
 * Composite brand mark for the places a Harness and its model appear together.
 * The model is the subject and anchors the stack; the Harness that routed the
 * turn rides its upper right as the smaller badge, so one glyph answers "which
 * model, through which product" without spending two columns of the row. A
 * model that belongs to its own Harness brand draws no second mark.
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
  const harnessMark = harnessIcon(harness)
  // With no model named, the Harness mark stands alone rather than stacking a
  // mark onto itself.
  const modelMark = model === undefined || model === '' ? undefined : modelIcon(model, harness)
  const baseMark = modelMark ?? harnessMark
  return (
    <span className={className === undefined ? css.stack : `${css.stack} ${className}`} aria-hidden>
      <Mark className={css.base} svg={baseMark} />
      {modelMark === undefined || modelMark === harnessMark
        ? null
        : <Mark className={css.overlay} svg={harnessMark} />}
    </span>
  )
}
