import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { LiveSlotNode } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { HarnessBadge } from './HarnessBadge.tsx'
import { HarnessSelector } from './HarnessSelector.tsx'
import { UserMessageRow } from './UserMessageRow.tsx'
import { AutoApprovePanel } from './AutoApprovePanel.tsx'
import { ReviewRow } from './ReviewRow.tsx'
import { en, zh, type FederatedHarnessKey } from './locales.ts'
import {
  MODEL_INVOCATIONS,
  REMOTE_NAMESPACE,
  type FederatedModelsResult,
} from '../invocations.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { federatedHarness: FederatedHarnessKey }
}

const NS = 'federatedHarness'

/** Shipped slot a DSH client declares once it renders user-message actions. */
const USER_ACTION_SLOT = 'conversation.chat.user-actions'

/**
 * Whether a declaration tree contains the user-message action strip. The strip
 * is a child slot of the Chat node seat, so it appears below that root rather
 * than as a root of its own.
 * @param nodes - declaration tree to inspect.
 * @returns whether the strip is declared anywhere in the tree.
 */
function declaresUserActions(nodes: readonly LiveSlotNode[]): boolean {
  return nodes.some(node => node.name === USER_ACTION_SLOT || declaresUserActions(node.children))
}

export const inject = ['slots', 'locale', 'sessions', 'uiConversation', 'remote', 'remote.commands', 'remote.session', 'modelDirectories']

/**
 * Host model catalog namespace consumed by the selector. Every Remote method
 * answers the transport envelope (`{ ok, value }`) around the Host face's own
 * result, so the unwrapping happens here rather than at each call site.
 */
interface RemoteModelsHandle {
  models(harness: string, refresh: boolean): Promise<
    | { readonly ok: true; readonly value: FederatedModelsResult }
    | { readonly ok: false; readonly error: { readonly message: string } }
  >
}

function mountedModels(ctx: ClientContext): RemoteModelsHandle | undefined {
  const reflect = (ctx as unknown as { reflect?: { get(path: string): unknown } }).reflect
  const handle = reflect?.get(`remote.${REMOTE_NAMESPACE}`)
  return typeof handle === 'object' && handle !== null ? handle as RemoteModelsHandle : undefined
}

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'federated-harness: dictionaries')
  const sessions = ctx.sessions as unknown as ISessions
  let mounted: RemoteModelsHandle | undefined
  let mounting: Promise<RemoteModelsHandle> | undefined
  const mountModels = (): Promise<RemoteModelsHandle> => {
    if (mounted !== undefined) return Promise.resolve(mounted)
    mounting ??= (async () => {
      try {
        await ctx.remote.$mount({ package: 'dsh-federated-harness', descriptors: [...MODEL_INVOCATIONS] })
        const handle = mountedModels(ctx)
        if (handle === undefined) {
          throw new Error('federated-harness: the federatedHarnessModels Remote namespace did not mount')
        }
        mounted = handle
        return handle
      } catch (error: unknown) {
        // A failed mount must stay retryable: the first failure may race the
        // Connection coming up, and a cached rejection would blank the model
        // list for the rest of the page lifetime.
        mounting = undefined
        throw error
      }
    })()
    return mounting
  }
  const loadModels = async (harness: string, refresh: boolean): Promise<FederatedModelsResult> => {
    const handle = await mountModels()
    const result = await handle.models(harness, refresh)
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }
  ctx.effect(() => {
    void mountModels().catch(() => {})
    return () => {}
  }, 'federated-harness: remote model namespace')
  ctx.inject(['slots', 'modelDirectories', 'remote.session'], scope => {
    scope.slots.inject('conversation.input.model', () => scope.slots.register({
      name: 'conversation.input.model',
      priority: -10,
      locale: NS,
      inject: (sessionId: SessionId) => {
        const binding = sessions.binding(sessionId)
        if (binding === undefined) throw new Error(`federated-harness: session "${String(sessionId)}" is unavailable`)
        const directory = scope.modelDirectories.directoryFor(sessionId)
        return {
          directory,
          command: async (line: string) => {
            const result = await binding.session.command(line)
            if (!result.ok) throw new Error(result.error.message)
            if (!result.value.matched) {
              throw new Error(`federated-harness: ${line.trim().split(/\s+/u)[0] ?? line} was not recognized`)
            }
            return true
          },
          loadModels,
        }
      },
    }, HarnessSelector))
  })
  // Every answered message names the product and model behind it, so the chip
  // rides the shipped assistant action strip instead of the reply row.
  ctx.inject(['slots', 'modelDirectories'], scope => {
    scope.slots.inject('conversation.chat.assistant-actions', () => {
      return scope.slots.register({
        name: 'conversation.chat.assistant-actions',
        id: 'harness',
        order: 20,
        inject: (sessionId: SessionId) => ({
          directory: scope.modelDirectories.directoryFor(sessionId),
        }),
      }, HarnessBadge)
    })
  })
  // A DSH client that declares the user-message action strip runs its own edit
  // entry there, so the plugin leaves that row alone. Where no strip exists, the
  // plugin's row is the only edit affordance the product offers, so it replaces
  // the shipped row the same way the selector shadows the shipped model seat.
  ctx.inject(['slots', 'sessions'], scope => {
    const rows: Array<() => void> = []
    const watchers: Array<() => void> = []
    const withdraw = (): void => { while (rows.length > 0) rows.pop()?.() }
    const registerRow = (): void => {
      rows.push(scope.slots.inject('conversation.chat.node', () => scope.slots.register({
        name: 'conversation.chat.node',
        key: 'user',
        priority: -10,
        locale: NS,
        inject: (sessionId: SessionId) => {
          const binding = sessions.binding(sessionId)
          if (binding === undefined) throw new Error(`federated-harness: session "${String(sessionId)}" is unavailable`)
          return {
            command: async (line: string) => {
              const result = await binding.session.command(line)
              if (!result.ok) throw new Error(result.error.message)
              if (!result.value.matched) {
                throw new Error(`federated-harness: ${line.trim().split(/\s+/u)[0] ?? line} was not recognized`)
              }
              return true
            },
          }
        },
      }, UserMessageRow)))
    }
    // Client plugins mount in batches, so the shipped strip can be declared
    // after this plugin applies. Once it exists the shipped row owns the edit
    // entry, and this row stands down; until then it is the only affordance.
    const standDownWhenShipped = (): void => {
      if (!declaresUserActions(scope.slots.snapshot('conversation.chat.node'))) return
      withdraw()
      while (watchers.length > 0) watchers.pop()?.()
    }
    if (!declaresUserActions(scope.slots.snapshot('conversation.chat.node'))) {
      registerRow()
      watchers.push(scope.slots.subscribe('conversation.chat.node', standDownWhenShipped))
    }
    return () => {
      withdraw()
      while (watchers.length > 0) watchers.pop()?.()
    }
  })

  // The reviewer's own transcript row matches the same tool call the shipped
  // card renders, so an approval shows where it happened and an unreviewed
  // call renders nothing at all.
  ctx.inject(['slots', 'uiConversation'], scope => {
    scope.uiConversation.events.register({
      kind: 'federated-review',
      target: 'chat',
      match: event => (event.type === 'tool/call'
        ? { id: String(event.data.callId), role: 'start' }
        : null),
      start: (_context, match) => {
        if (match.event.type !== 'tool/call') {
          throw new Error('federated-review start requires tool/call')
        }
        const args: unknown = match.event.data.arguments
        const text = typeof args === 'string' ? args : JSON.stringify(args)
        return {
          callId: String(match.event.data.callId),
          toolName: match.event.data.name,
          action: text.length > 400 ? `${text.slice(0, 400)}…` : text,
        }
      },
      update: context => context.state,
      // The engine's own node shape: the Chat target reads `location` and
      // `anchorSeq` for placement, so a partial node breaks the whole view.
      buildViewNode: context => (context.state === undefined ? null : {
        key: context.key,
        kind: context.kind,
        id: context.id,
        target: 'chat',
        anchorSeq: context.start?.event.seq ?? context.matches[0]?.event.seq ?? 0,
        location: context.start?.location ?? context.matches[0]?.location ?? { kind: 'unresolved' },
        visibility: 'visible',
        data: context.state,
      }),
    })
    scope.slots.inject('conversation.chat.node', () => scope.slots.register({
      name: 'conversation.chat.node',
      key: 'federated-review',
      locale: NS,
    }, ReviewRow))
  })
  // The reviewer's settings join the settings sections beside Models.
  ctx.inject(['slots', 'locale'], scope => {
    const t = scope.locale.bind(NS)
    scope.slots.inject('settings.section', () => scope.slots.register({
      name: 'settings.section',
      id: 'federated-harness',
      order: 30,
      label: () => t('autoApprove.nav'),
      locale: NS,
    }, AutoApprovePanel))
  })
}
