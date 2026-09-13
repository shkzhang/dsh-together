/**
 * Composite brand mark: the answering model's own mark, with the Harness that
 * routed the turn as a small badge on its lower right. The model is the
 * subject, so the base mark comes from the model's family even when another
 * product ran it — the Claude Code route runs DeepSeek, GLM, and Anthropic
 * models alike — and the route badge sits inside the base mark's box so the
 * model stays legible at 16px. A model with no family of its own draws the
 * Harness mark alone rather than batching a mark onto itself.
 * @module dsh-federated-harness/client/HarnessModelMark
 */

import type { HarnessId } from '../contracts.ts'
import { harnessIcon, modelIconFor } from './icons.ts'
import { Mark } from './Mark.tsx'
import css from './HarnessModelMark.module.css'

/** Composite mark props. */
export interface HarnessModelMarkProps {
  /** Harness the conversation is routed through. */
  readonly harness: HarnessId
  /** Model answering, when the route names one. */
  readonly model?: string | undefined
  /**
   * Display name the model is known by, when the surface has one: it decides
   * the brand before the selectable id does.
   */
  readonly modelName?: string | undefined
  /** Extra class composed onto the stack by the owning surface. */
  readonly className?: string | undefined
}

/**
 * Render the Harness mark with its model's mark stacked above it.
 * @param props - Harness, model, and the owner's size class.
 * @returns the composite mark.
 */
export function HarnessModelMark({ harness, model, modelName, className }: HarnessModelMarkProps) {
  const harnessMark = harnessIcon(harness)
  const modelMark = (model === undefined || model === '') && (modelName === undefined || modelName === '')
    ? undefined
    : modelIconFor({ ...(modelName === undefined ? {} : { name: modelName }), ...(model === undefined ? {} : { id: model }) }, harness)
  return (
    <span className={className === undefined ? css.stack : `${css.stack} ${className}`} aria-hidden>
      <Mark className={css.base} svg={modelMark ?? harnessMark} />
      {modelMark === undefined || modelMark === harnessMark
        ? null
        : <Mark className={css.overlay} svg={harnessMark} />}
    </span>
  )
}
