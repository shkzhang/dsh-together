/**
 * The plugin's decoration layers, mounted as one entry in the composer's
 * left control seat: a seat that exists for every open Session and renders
 * nothing of its own, which is what lets the layers reach the transcript and
 * the preset chip without a slot inside either.
 * @module dsh-federated-harness/client/FederatedLayers
 */

import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { HarnessRunLayer } from './HarnessRunLayer.tsx'
import { ToolReviewLayer } from './ToolReviewLayer.tsx'
import { ToolSummaryLayer } from './ToolSummaryLayer.tsx'
import { PresetGlyphLayer, type PresetGlyphLayerInjected } from './PresetGlyphLayer.tsx'
import { SearchCitationLayer } from './SearchCitationLayer.tsx'
import { SharedToolOpener } from './SharedToolOpener.tsx'
import type { SessionSelectionStore } from './session-selection.ts'

/** Props of the decoration layers: the composer seat's Session share, the injected preset label and sidebar opener, and the dictionary. */
export type FederatedLayersProps =
  PropsRuntime<'conversation.input.left'>
  & InjectFace<PresetGlyphLayerInjected>
  & PropsLocale<'federatedHarness'>
  & {
    readonly openResource?: (address: string) => void
    readonly selectionStore?: SessionSelectionStore
  }

/**
 * Render the decoration layers plus the shared-tool opener.
 * @param props - the composer seat's Session share, the injected preset label
 * and sidebar opener, and the plugin dictionary.
 * @returns the layers, which draw only inside rows DSH already rendered.
 */
export function FederatedLayers(props: FederatedLayersProps) {
  return (
    <>
      <ToolReviewLayer {...props} />
      <ToolSummaryLayer {...props} />
      <SearchCitationLayer label={props.t('citation.sourceUnavailable')} />
      <HarnessRunLayer {...props} />
      <PresetGlyphLayer {...props} />
      {props.openResource === undefined ? null : (
        <SharedToolOpener {...props} openResource={props.openResource} />
      )}
    </>
  )
}
