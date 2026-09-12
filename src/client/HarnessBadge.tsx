/**
 * Harness and model badge on every AI reply: the product this conversation is
 * routed through, its mark, the answering model's mark, and the model's own
 * display name. Registered into the shipped assistant action strip, so it
 * renders at the end of each reply without touching the reply row itself.
 * @module dsh-federated-harness/client/HarnessBadge
 */

import { useEffect, useState } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { HarnessId } from '../contracts.ts'
import type { FederatedHarnessProjection } from '../projection.ts'
import { harnessIcon, modelIcon } from './icons.ts'
import css from './HarnessBadge.module.css'

/** One model row the directory currently offers. */
interface DirectoryModel {
  readonly id: string
  readonly name?: string
}

/** Directory state this badge reads, as the model selection seat publishes it. */
interface DirectoryState {
  readonly current?: { readonly model?: string }
  readonly groups: readonly { readonly models: readonly DirectoryModel[] }[]
}

/** Directory access the owning plugin injects into every badge entry. */
export interface HarnessBadgeInjected {
  /** The Session's model directory; read through {@link directoryStoreOf}. */
  readonly directory: unknown
}

/** Directory store of one injected directory face, as the selection seat types it. */
function directoryStoreOf(directory: unknown): {
  getSnapshot(): DirectoryState
  subscribe(listener: () => void): () => void
} {
  return (directory as { readonly store: ReturnType<typeof directoryStoreOf> }).store
}

/** Full props of one answering-product badge. */
export type HarnessBadgeProps =
  PropsRuntime<'conversation.chat.assistant-actions'>
  & InjectFace<HarnessBadgeInjected>

/**
 * Render the product and model this conversation is routed through.
 * @param props - injected directory access and the Session projection hook.
 * @returns the badge, or nothing while the route names no model.
 */
export function HarnessBadge({ directory: injectedDirectory, useProjection }: HarnessBadgeProps) {
  const directory = directoryStoreOf(injectedDirectory)
  const [directoryState, setDirectoryState] = useState<DirectoryState>(() => directory.getSnapshot())
  useEffect(() => directory.subscribe(() => { setDirectoryState(directory.getSnapshot()) }), [directory])

  const projection = useProjection('federatedHarness') as FederatedHarnessProjection | undefined
  const harness: HarnessId = projection?.selected.harness ?? 'dsh'
  const model = harness === 'dsh'
    ? directoryState.current?.model
    : projection?.selected.model ?? directoryState.current?.model
  if (model === undefined || model === '') return null
  const display = directoryState.groups
    .flatMap(group => group.models)
    .find(candidate => candidate.id === model)?.name ?? model
  return (
    <span className={css.badge} title={`${harness} · ${model}`} data-harness={harness}>
      <img className={css.mark} src={harnessIcon(harness)} alt={harness} />
      <img className={css.mark} src={modelIcon(model, harness)} alt="" />
      <span className={css.name}>{display}</span>
    </span>
  )
}
