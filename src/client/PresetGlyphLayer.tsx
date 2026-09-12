/**
 * The auto-approval preset's shield glyph, drawn on the shipped rows that show
 * preset names: the composer's permission chip and its menu. Those rows come
 * from a closed glyph table keyed by preset value (`read-only`,
 * `workspace-write`, `danger-full-access`) and expose no slot, so a preset a
 * plugin answers for otherwise renders as a bare label. This layer decorates
 * the rendered label by the text the chip itself shows — read from the same
 * permission projection — and withdraws the glyph when another preset is
 * selected. Decoration only: a missing or renamed row leaves the chip exactly
 * as DSH rendered it.
 * @module dsh-federated-harness/client/PresetGlyphLayer
 */

import { useEffect } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { AUTO_APPROVE_PRESET, autoApproveGlyphHtml } from './AutoApproveGlyph.tsx'
import css from './PresetGlyphLayer.module.css'

/** Props of the decoration layer: the composer seat's Session share and the dictionary. */
export type PresetGlyphLayerProps =
  PropsRuntime<'conversation.input.left'>
  & PropsLocale<'federatedHarness'>

/** Permission preset select the chip renders, narrowed to the fields this layer reads. */
interface PermissionOptions {
  readonly options: readonly { readonly value: string; readonly name: string }[]
}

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

/**
 * Decorate the preset rows with the glyph this plugin owns.
 * @param props - the Session share and the plugin dictionary.
 * @returns nothing; the layer only edits the rows DSH already rendered.
 */
export function PresetGlyphLayer({ useProjection }: PresetGlyphLayerProps) {
  // The same projection the chip draws from, so the matched text is whatever
  // the profile configured, in whatever locale the client runs. The key's
  // client type merge lives in the permission-presets package, which this
  // plugin does not depend on, so the read is untyped.
  const readProjection = useProjection as unknown as (key: string) => unknown
  const permissions = readProjection('permissions') as PermissionOptions | undefined
  const label = permissions?.options.find(option => option.value === AUTO_APPROVE_PRESET)?.name

  useEffect(() => {
    if (label === undefined || label === '') return
    let scheduled = false
    const decorate = (name: string): void => {
      scheduled = false
      for (const selector of LABEL_SELECTORS) {
        for (const target of document.querySelectorAll(selector)) {
          const parent = target.parentElement
          if (parent === null) continue
          const existing = parent.querySelector(`[${GLYPH_ATTRIBUTE}]`)
          if ((target.textContent ?? '').trim() !== name) {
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
    const observer = new MutationObserver((records) => {
      if (scheduled || onlyGlyphs(records)) return
      scheduled = true
      setTimeout(() => { decorate(label) }, 0)
    })
    observer.observe(document.body, { childList: true, subtree: true })
    decorate(label)
    return () => {
      observer.disconnect()
      for (const glyph of injectedGlyphs()) glyph.remove()
    }
  }, [label])

  return null
}
