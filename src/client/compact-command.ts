import { nativeContextSchema, type NativeContextView } from '../native-context-view.ts'
/** Optional decoration of the host command using DSH's searchable, keyboard-driven picker. */
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { FederatedHarnessProjection } from '../projection.ts'
import type { SessionSelectionStore } from './session-selection.ts'
import { compactModes } from '../session-commands.ts'
import type { FederatedHarnessKey } from './locales.ts'

type Session = { readonly sessionId: SessionId }
type Option = { id: string; label: string; detail: string }
interface CommandUi {
  decorate(spec: {
    name: string; available(session: Session): boolean
    ui: { kind: 'popupSelect'; options(session: Session): Promise<readonly Option[]>
      onSelect(option: Option, session: Session): Promise<void> }
  }): () => void
}

/** Register the popup if present; typed command lines work on hosts without it. */
export function installCompactPicker(ctx: Context, sessions: ISessions, t: (key: FederatedHarnessKey) => string, selectionStore?: SessionSelectionStore, readNativeContext?: (sessionId: string) => Promise<NativeContextView>): void {
  const command = ctx.get('commandUi') as CommandUi | undefined
  if (!command?.decorate) return
  const current = ({ sessionId }: Session) => {
    const view = sessions.binding(sessionId)?.session.projections.faceOf('federatedHarness').getSnapshot() as FederatedHarnessProjection | undefined
    const proj = view?.selected
    return (selectionStore?.resolve(String(sessionId), proj) ?? proj)?.harness
  }
  ctx.effect(() => command.decorate({
    name: 'hcompact',
    available: session => current(session) !== undefined,
    ui: {
      kind: 'popupSelect',
      options: async session => {
        const harness = current(session)
        if (!harness) throw new Error(t('error.select'))
        const modes = [...compactModes, ...(harness === 'codex' ? ['native' as const] : []),
          'status' as const, ...(harness === 'dsh' ? [] : ['cancel' as const])]
        let observation: NativeContextView = { state: 'unknown' }
        if (harness === 'codex') {
          try {
            observation = nativeContextSchema.parse(await readNativeContext?.(String(session.sessionId)))
          } catch { /* An unavailable live read must not revive a stale projection sample. */ }
          if (current(session) !== harness) observation = { state: 'unknown' }
        }
        return modes.map(mode => {
          let detail = mode === 'status' || mode === 'cancel' || mode === 'native' ? t(`compact.${mode}.detail`)
            : t(`compact.${harness === 'dsh' ? 'dsh' : 'external'}.${mode}`)
          if (mode === 'status' && harness === 'codex') {
            const state = observation?.state ?? 'unknown'
            detail += ` ${t(`compact.context.${state}`)}${state === 'sample' ? `: ${observation?.contextTokens} tokens${observation?.contextWindow === undefined ? '' : ` / ${observation.contextWindow}`}` : ''}`
            if (state === 'sample' && observation?.compactionObserved) detail += ` · ${t('compact.context.observed')}`
          }
          // DSH searches labels and details, not badges. Keep the typed keyword searchable in every locale.
          return { id: `${harness}:${mode}`, label: t(`compact.${mode}`), detail: `${mode} · ${detail}` }
        })
      },
      onSelect: async ({ id }, session) => {
        const [harness, mode] = id.split(':')
        const live = sessions.binding(session.sessionId)?.session
        if (!live || !mode || current(session) !== harness) throw new Error(t('error.select'))
        const result = await live.command(`/hcompact ${mode}`)
        if (!result.ok) throw new Error(result.error.message)
        if (!result.value.matched) throw new Error(t('error.select'))
      },
    },
  }), 'Together: /hcompact mode picker')
}
