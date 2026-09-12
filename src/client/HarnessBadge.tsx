/**
 * Model badge on every AI reply: the answering model's own mark and display
 * name, followed by the product that routed the turn when that product is not
 * DSH itself. Registered into the shipped assistant action strip, so it renders
 * at the end of each reply without touching the reply row itself.
 * @module dsh-federated-harness/client/HarnessBadge
 */

import { useEffect, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { HarnessId } from '../contracts.ts'
import type { FederatedHarnessProjection } from '../projection.ts'
import type { FederatedHarnessKey } from './locales.ts'
import { HarnessModelMark } from './HarnessModelMark.tsx'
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
  & PropsLocale<'federatedHarness'>

/** Dictionary key naming one Harness in the badge. */
function harnessKey(harness: HarnessId): FederatedHarnessKey {
  switch (harness) {
    case 'dsh': return 'harness.dsh'
    case 'codex': return 'harness.codex'
    case 'claude': return 'harness.claude'
  }
}

/**
 * Render the product and model this conversation is routed through.
 * @param props - injected directory access and the Session projection hook.
 * @returns the badge, or nothing while the route names no model.
 */
export function HarnessBadge({ messageId, directory: injectedDirectory, useProjection, t }: HarnessBadgeProps) {
  const directory = directoryStoreOf(injectedDirectory)
  const [directoryState, setDirectoryState] = useState<DirectoryState>(() => directory.getSnapshot())
  useEffect(() => directory.subscribe(() => { setDirectoryState(directory.getSnapshot()) }), [directory])

  const projection = useProjection('federatedHarness') as FederatedHarnessProjection | undefined
  // The badge labels the route this answer ran on, not the Session's current
  // selection, so history keeps its own Harness and model after a switch.
  const answer = projection?.answers[String(messageId)]
  if (answer === undefined) return null
  const display = directoryState.groups
    .flatMap(group => group.models)
    .find(candidate => candidate.id === answer.model)?.name ?? answer.model
  return (
    <span className={css.badge} title={`${answer.harness} · ${answer.model}`} data-harness={answer.harness}>
      <HarnessModelMark harness={answer.harness} model={answer.model} />
      <span className={css.name}>{display}</span>
      {answer.harness === 'dsh'
        ? null
        : <span className={css.route}>{t(harnessKey(answer.harness))}</span>}
    </span>
  )
}
