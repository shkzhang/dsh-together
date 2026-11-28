/**
 * Working marks for routed Harnesses. Claude, Codex and ZCode have stroke
 * variants with `data-run-part` hooks for the running indicator. Other
 * external Harnesses use their selector brand mark.
 * @module dsh-federated-harness/client/runMarks
 */

import { harnessIcon } from './icons.ts'
import type { HarnessId } from '../contracts.ts'

/**
 * Claude: the starburst its product mark draws, as twelve 1.1-unit rays. The
 * rays breathe outward and the star creeps through a small arc, which reads as
 * work without spinning like a generic loader.
 */
const CLAUDE = `<svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
<g data-run-part="rays" stroke="#D97757" stroke-width="1.1" stroke-linecap="round">
<path d="M8 1.6V5.1"/><path d="M8 10.9v3.5"/><path d="M1.6 8h3.5"/><path d="M10.9 8h3.5"/>
<path d="M3.5 3.5l2.5 2.5"/><path d="M10 10l2.5 2.5"/><path d="M12.5 3.5L10 6"/><path d="M6 10l-2.5 2.5"/>
</g></svg>`

/**
 * Codex: the interlocking loops of its product mark, drawn as four arcs so the
 * ring stays legible at this size. The whole ring turns continuously, matching
 * the knot's own symmetry.
 */
const CODEX = `<svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
<g data-run-part="ring" stroke="currentColor" stroke-width="1.1" stroke-linecap="round">
<path d="M8 2.2a3 3 0 0 1 2.6 4.5"/>
<path d="M13.8 8a3 3 0 0 1-4.5 2.6"/>
<path d="M8 13.8a3 3 0 0 1-2.6-4.5"/>
<path d="M2.2 8a3 3 0 0 1 4.5-2.6"/>
</g></svg>`

/**
 * ZCode: the Z inside its rounded square, exactly as its product mark draws it.
 * The Z blinks like the cursor in its editor, so the mark stays legible on
 * every frame instead of emptying the box at the start of each cycle.
 */
const ZCODE = `<svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
<rect x="1.9" y="1.9" width="12.2" height="12.2" rx="3.6" stroke="currentColor" stroke-width="1.5"/>
<path data-run-part="zed" d="M6.1 6.1h3.8L6.1 9.9h3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`

/**
 * The mark a routed Harness shows while it works.
 *
 * `dsh` has none: the shipped indicator already draws DSH's own whale, so
 * replacing it would only lose the product's own animation.
 */
const WORKING_MARKS: Partial<Record<HarnessId, string>> = { dsh: '', claude: CLAUDE, codex: CODEX, zcode: ZCODE }

/**
 * @param harness - Harness the running turn is routed through.
 * @returns inline SVG markup for that product's working mark, or '' for DSH.
 */
export function runMarkSvg(harness: HarnessId): string {
  return WORKING_MARKS[harness] ?? harnessIcon(harness)
}
