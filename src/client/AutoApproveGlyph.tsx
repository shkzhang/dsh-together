/**
 * Leading glyph for the auto-approval permission preset: the design set's
 * shield contour carrying a four-point spark, so a preset this plugin answers
 * reads beside the three built-in modes in the composer's permission chip and
 * its menu.
 * @module dsh-federated-harness/client/AutoApproveGlyph
 */

/** Preset value the profile configures to route approvals to this plugin. */
export const AUTO_APPROVE_PRESET = 'auto-approve'

/** Shield contour of the design set, matching ui-primitives `SHIELD_OUTLINE_PATH`. */
const SHIELD_OUTLINE = 'M8.20554 0.899994L14.7901 3.36857V7.01026C14.7901 12 11.0466 14.2103 '
  + '8.20554 15.3C5.36446 14.2103 1.62012 12 1.62012 7.01026V3.36857L8.20554 0.899994Z'

/**
 * The shield plus a spark: the reviewer judges each ask rather than trusting a
 * mode. Shipped as markup because the rows it decorates belong to another
 * plugin's React tree, which can only be handed a DOM node.
 */
export const autoApproveGlyphHtml = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>'
  + `<path d="${SHIELD_OUTLINE}" stroke="currentColor" stroke-width="1.31831" stroke-linejoin="round"/>`
  + '<path d="M8.2 4.6C8.4 6.6 8.62 7.53 11.55 7.95C8.62 8.37 8.4 9.3 8.2 11.3C8 9.3 7.78 '
  + '8.37 4.85 7.95C7.78 7.53 8 6.6 8.2 4.6Z" fill="currentColor"/></svg>'
