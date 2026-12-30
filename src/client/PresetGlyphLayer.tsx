/**
 * The auto-approval preset's shield glyph, drawn on the shipped rows that show
 * preset names: the composer's permission chip and its menu. Those rows come
 * from a closed glyph table keyed by preset value (`read-only`,
 * `workspace-write`, `danger-full-access`) and expose no slot, so a preset a
 * plugin answers for otherwise renders as a bare label. This layer decorates
 * the rendered label by the text the chip itself shows — the configured name
 * read from the process permission catalog — and withdraws the glyph when
 * another preset is selected. Decoration only: a missing or renamed row leaves
 * the chip exactly as DSH rendered it.
 * @module dsh-federated-harness/client/PresetGlyphLayer
 */

import { useEffect } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { autoApproveGlyphHtml } from './AutoApproveGlyph.tsx'
import css from './PresetGlyphLayer.module.css'

/** Injected face: the configured auto-approval preset label from the process catalog. */
export interface PresetGlyphLayerInjected {
  /** @returns the configured display name of the auto-approval preset, or '' when it contributes none. */
  readonly presetLabel: () => string
}

/** Props of the decoration layer: the composer seat's Session share, the injected label, and the dictionary. */
export type PresetGlyphLayerProps =
  PropsRuntime<'conversation.input.left'>
  & InjectFace<PresetGlyphLayerInjected>
  & PropsLocale<'federatedHarness'>

/** Marker attribute on every glyph this layer injects. */
const GLYPH_ATTRIBUTE = 'data-federated-preset-glyph'

/** The two shipped label elements a preset name renders into. */
const LABEL_SELECTORS = ['[class*="itemLabel"]', '[class*="triggerLabel"]'] as const

function injectedGlyphs(): readonly Element[] {
  return [...document.querySelectorAll(`[${GLYPH_ATTRIBUTE}]`)]
}

/** @returns whether the mutation only touched this layer's own glyph nodes. */
function onlyGlyphs(records: readonly MutationRecord[]): boolean {
  return records.every(record => [...record.addedNodes, ...record.removedNodes]
    .every(node => node instanceof Element
      && (node.hasAttribute(GLYPH_ATTRIBUTE) || node.querySelector(`[${GLYPH_ATTRIBUTE}]`) !== null)))
}

/** @returns whether any mutation happened outside chat transcript flows where preset chips/menus can live. */
function mayAffectPresetLabels(records: readonly MutationRecord[]): boolean {
  for (const record of records) {
    const target = record.target instanceof Element ? record.target : record.target.parentElement
    if (target !== null && target.closest('[data-chat-flow]') !== null) continue
    return true
  }
  return false
}

/**
 * Decorate the preset rows with the glyph this plugin owns.
 * @param props - the Session share, the injected preset label, and the plugin dictionary.
 * @returns nothing; the layer only edits the rows DSH already rendered.
 */
export function PresetGlyphLayer({ presetLabel }: PresetGlyphLayerProps) {
  useEffect(() => {
    let rafId: number | undefined
    let timerId: ReturnType<typeof setTimeout> | undefined
    const decorate = (): void => {
      rafId = undefined
      timerId = undefined
      const name = presetLabel()
      for (const selector of LABEL_SELECTORS) {
        for (const target of document.querySelectorAll(selector)) {
          const parent = target.parentElement
          if (parent === null) continue
          const existing = parent.querySelector(`[${GLYPH_ATTRIBUTE}]`)
          if (name === '' || (target.textContent ?? '').trim() !== name) {
            existing?.remove()
            continue
          }
          if (existing !== null) continue
          const glyph = document.createElement('span')
          glyph.setAttribute(GLYPH_ATTRIBUTE, '')
          glyph.className = css.glyph ?? ''
          glyph.innerHTML = autoApproveGlyphHtml
          parent.insertBefore(glyph, target)
        }
      }
    }
    const schedule = (): void => {
      if (rafId !== undefined || timerId !== undefined) return
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(decorate)
      } else {
        timerId = setTimeout(decorate, 0)
      }
    }
    const observer = new MutationObserver((records) => {
      if (rafId !== undefined || timerId !== undefined) return
      if (!mayAffectPresetLabels(records) || onlyGlyphs(records)) return
      schedule()
    })
    observer.observe(document.body, { childList: true, subtree: true })
    schedule()
    return () => {
      observer.disconnect()
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      if (timerId !== undefined) clearTimeout(timerId)
      for (const glyph of injectedGlyphs()) glyph.remove()
    }
  }, [presetLabel])

  return null
}
