/**
 * The working mark each routed Harness shows in place of DSH's running whale
 * tail: the product's own glyph, drawn at the indicator's size and animated by
 * the selected motion.
 *
 * The glyphs come from {@link runMarkSvg}, which owns the drawings; this module
 * owns how they are wrapped into the indicator and how the layer recognises its
 * own markup.
 * @module dsh-federated-harness/client/RunMark
 */

import { DEFAULT_APPEARANCE, type AppearanceSettings } from '../appearance.ts'
import type { HarnessId } from '../contracts.ts'
import { runMarkSvg } from './runMarks.ts'
import css from './RunMark.module.css'

/** Working mark motion used by live indicators and settings previews. */
export type RunAnimation = NonNullable<AppearanceSettings['runAnimation']>

/** Attribute selecting the motion on both HTML and SVG indicators. */
export const RUN_ANIMATION_ATTRIBUTE = 'data-run-animation'

/** Marker attribute on every element this module injects. */
export const RUN_MARK_ATTRIBUTE = 'data-federated-run-mark'

/** Identity of the Harness whose logo was injected. */
export const RUN_HARNESS_ATTRIBUTE = 'data-run-harness'

/**
 * Where a mark was placed: inside the indicator box, or beside a whale a row
 * drew itself. The two need opposite geometry, so the layer states the
 * placement instead of letting CSS infer it from the mark's neighbours.
 */
export const RUN_PLACE_ATTRIBUTE = 'data-federated-run-place'

/**
 * The mark one routed Harness shows while it works.
 * @param harness - Harness the running turn is routed through.
 * @param place - whether the mark fills the indicator box or follows a whale.
 * @param animation - the selected motion.
 * @returns inline SVG markup inside its animation wrapper, or '' for DSH,
 * whose own mark is the shipped whale.
 */
export function harnessRunMark(harness: HarnessId, place: 'box' | 'sibling' = 'box', animation: RunAnimation = DEFAULT_APPEARANCE.runAnimation): string {
  const svg = runMarkSvg(harness)
  if (svg === '') return ''
  return `<span ${RUN_MARK_ATTRIBUTE}="" ${RUN_HARNESS_ATTRIBUTE}="${harness}" ${RUN_PLACE_ATTRIBUTE}="${place}" ${RUN_ANIMATION_ATTRIBUTE}="${animation}" class="${css.mark ?? ''}" aria-hidden="true">${svg}</span>`
}

/**
 * Whether injected markup is this module's mark for the given Harness.
 *
 * Takes the markup rather than an element so the identity stays checkable
 * without a DOM: the layer inserts exactly what {@link harnessRunMark} returns,
 * and the class it checks is the one that owns the logo.
 *
 * @param markup - the injected mark markup.
 * @param harness - Harness the running turn is routed through.
 * @returns true when the markup is this module's mark for that Harness.
 */
export function isRunMarkFor(markup: string, harness: HarnessId): boolean {
  if (!markup.includes(RUN_MARK_ATTRIBUTE)) return false
  return markup.includes(`${RUN_HARNESS_ATTRIBUTE}="${harness}"`)
}
