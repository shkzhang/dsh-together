/**
 * Interface glyphs the settings page draws itself. They inherit `currentColor`
 * so one mark works on both themes and in every selected state.
 * @module dsh-federated-harness/client/glyphs
 */

const STROKE = 'fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7"'

/** Disclosure arrow; the owner rotates it while the section is open. */
export const GLYPH_CHEVRON = `<svg viewBox="0 0 24 24" ${STROKE} xmlns="http://www.w3.org/2000/svg"><path d="M9.5 6.5 15 12l-5.5 5.5"/></svg>`

/** Add: a new card in a list. */
export const GLYPH_PLUS = `<svg viewBox="0 0 24 24" ${STROKE} xmlns="http://www.w3.org/2000/svg"><path d="M12 5.5v13M5.5 12h13"/></svg>`

/** A write that landed. */
export const GLYPH_CHECK = `<svg viewBox="0 0 24 24" ${STROKE} xmlns="http://www.w3.org/2000/svg"><path d="M5.5 12.5 10 17l8.5-9"/></svg>`

/** A role template: one figure with the team around it. */
export const GLYPH_MEMBER = `<svg viewBox="0 0 24 24" ${STROKE} xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="8.5" r="3.2"/><path d="M5.5 19.2c.6-3 3.2-4.6 6.5-4.6s5.9 1.6 6.5 4.6"/></svg>`

/** The reviewer: a shield that answers for a call. */
export const GLYPH_SHIELD = `<svg viewBox="0 0 24 24" ${STROKE} xmlns="http://www.w3.org/2000/svg"><path d="M12 3.6 18.4 6v5.2c0 4.4-2.9 7-6.4 8.2-3.5-1.2-6.4-3.8-6.4-8.2V6z"/><path d="M9.2 11.7 11.4 14l3.5-4"/></svg>`

/** Handoff: a relay between two Harnesses. */
export const GLYPH_RELAY = `<svg viewBox="0 0 24 24" ${STROKE} xmlns="http://www.w3.org/2000/svg"><circle cx="6.4" cy="12" r="2.4"/><circle cx="17.6" cy="12" r="2.4"/><path d="M9.3 10.8c1.6-1.2 3.2-1.2 4.8 0M9.3 13.2c1.6 1.2 3.2 1.2 4.8 0"/></svg>`
