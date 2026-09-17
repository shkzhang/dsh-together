/**
 * The plugin's two decoration layers, mounted as one entry in the composer's
 * left control seat: a seat that exists for every open Session and renders
 * nothing of its own, which is what lets the layers reach the transcript and
 * the preset chip without a slot inside either.
 * @module dsh-federated-harness/client/FederatedLayers
 */

import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ToolReviewLayer } from './ToolReviewLayer.tsx'
import { PresetGlyphLayer, type PresetGlyphLayerInjected } from './PresetGlyphLayer.tsx'

/** Props of the layer pair: the composer seat's Session share, the injected preset label, and the dictionary. */
export type FederatedLayersProps =
  PropsRuntime<'conversation.input.left'>
  & InjectFace<PresetGlyphLayerInjected>
  & PropsLocale<'federatedHarness'>

/**
 * Render both decoration layers.
 * @param props - the composer seat's Session share, the injected preset label, and the plugin dictionary.
 * @returns the layers, which draw only inside rows DSH already rendered.
 */
export function FederatedLayers(props: FederatedLayersProps) {
  return (
    <>
      <ToolReviewLayer {...props} />
      <PresetGlyphLayer {...props} />
    </>
  )
}
