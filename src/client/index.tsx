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
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: the process permission catalog Remote namespace and its forwarded
// catalog-changed event key.
import type {} from '@deepseek-ai/dsh-permission-presets/client'
import { HarnessBadge } from './HarnessBadge.tsx'
import { HarnessSelector } from './HarnessSelector.tsx'
import { AutoApprovePanel } from './AutoApprovePanel.tsx'
import { RemoteBridgePanel } from './RemoteBridgePanel.tsx'
import { HandoffPanel } from './HandoffPanel.tsx'
import { HarnessManagePanel } from './HarnessManagePanel.tsx'
import { FederatedHandoffCard, federatedMcpToolCard } from './FederatedToolCards.tsx'
import { createElement } from 'react'
import { NotesPanel } from './NotesPanel.tsx'
import { bindSessionCwd, type SessionCwdSource } from './sessionCwd.ts'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { AUTO_APPROVE_PRESET } from './AutoApproveGlyph.tsx'
import { FederatedLayers } from './FederatedLayers.tsx'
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
  // The notes panel resolves its project scope from this list, so one workspace
  // never reads another's notes when the host cannot see a live session.
  bindSessionCwd(sessions as unknown as SessionCwdSource)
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
          // Per-model effort memory: read from the remote-bridge settings
          // API (the runtime records it; the client must not import the
          // Node-side settings reader, which pulls node:fs into the bundle).
          modelEfforts: {},
        }
      },
    }, HarnessSelector))
  })
  // Every answered message names the product and model behind it, so the chip
  // rides the shipped assistant action strip instead of the reply row. The
  // model directory resolves its catalog through `remote.session`, so this
  // scope declares that dependency too.
  ctx.inject(['slots', 'modelDirectories', 'remote.session'], scope => {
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
  // The verdict inside the tool card, and the glyph on the preset chip, are
  // both drawn into rows official DSH rendered: it exposes no slot in either
  // place, so the layers decorate them from the composer's left seat, which
  // exists for every open Session and adds nothing of its own. The preset
  // label comes from the process permission catalog: the Session projection
  // carries only the current value.
  ctx.inject(['slots', 'locale', 'remote', 'remote.permissionPresets'], scope => {
    let autoApproveLabel = ''
    /** @returns the configured label of the auto-approval preset, or '' when it contributes none. */
    const presetLabel = (): string => autoApproveLabel
    const readPresetLabel = async (): Promise<void> => {
      try {
        const catalog = await scope.remote.permissionPresets.catalog()
        autoApproveLabel = catalog.ok
          ? catalog.value.options.find(option => option.value === AUTO_APPROVE_PRESET)?.name ?? ''
          : ''
      } catch {
        // A catalog read that fails leaves the chip undecorated; the next
        // catalog-changed notification retries.
        autoApproveLabel = ''
      }
    }
    scope.effect(() => {
      void readPresetLabel()
      return scope.remote.$on('permission-presets/catalog-changed', () => { void readPresetLabel() })
    }, 'federated-harness: auto-approval preset label')
    scope.slots.inject('conversation.input.left', () => scope.slots.register({
      name: 'conversation.input.left',
      id: 'federated-harness-layers',
      order: 50,
      locale: NS,
      inject: () => ({
        presetLabel,
        // Shared DSH tools land as sidebar opens; the seat exists per open
        // Session, so the opener rides the same layers entry. The sidebar
        // service resolves at call time — a build without the right sidebar
        // keeps the layers mounted and only the open degrades.
        openResource: (address: string) => {
          const sidebar = (scope as unknown as { get?: (name: string) => unknown })
            .get?.('sidebarRight') as { openResource(address: string): void } | undefined
          sidebar?.openResource(address)
        },
      }),
    }, FederatedLayers))
  })
  // Keyed toolviews for the plugin's own cards: the handoff card (summarize +
  // deliver) and every federated MCP tool render with Chinese titles and a
  // structured disclosure instead of the generic raw-name row. Products spell
  // MCP tool names differently (`mcp__dsh_federated__*` on Codex and Claude
  // Code, the bare id elsewhere), so both spellings register.
  ctx.inject(['slots', 'locale'], scope => {
    const handoff = { key: 'federated_handoff' }
    const mcp: readonly { readonly key: string; readonly kind: string }[] = [
      { key: 'mcp__dsh_federated__dsh_context_read', kind: 'context' },
      { key: 'dsh_context_read', kind: 'context' },
      { key: 'mcp__dsh_federated__dsh_notes_read', kind: 'notesRead' },
      { key: 'dsh_notes_read', kind: 'notesRead' },
      { key: 'mcp__dsh_federated__dsh_notes_write', kind: 'notesWrite' },
      { key: 'dsh_notes_write', kind: 'notesWrite' },
      { key: 'mcp__dsh_federated__dsh_notes_append', kind: 'notesAppend' },
      { key: 'dsh_notes_append', kind: 'notesAppend' },
      { key: 'mcp__dsh_federated__dsh_open_file', kind: 'openFile' },
      { key: 'dsh_open_file', kind: 'openFile' },
    ]
    scope.slots.inject('tool.call.toolview', () => scope.slots.register(
      { name: 'tool.call.toolview', key: handoff.key, locale: NS },
      FederatedHandoffCard,
    ))
    for (const entry of mcp) {
      scope.slots.inject('tool.call.toolview', () => scope.slots.register(
        { name: 'tool.call.toolview', key: entry.key, locale: NS },
        federatedMcpToolCard(entry.kind),
      ))
    }
  })
  // ---- Sidebar notes panel (session + project scopes) ----
  // Two-stage registration: the tab type goes into sidebarRightTabs first
  // (the seat declares the slot before it provides the service, so a
  // declaration-time registration would silently register nothing — the
  // dsh-better-sidebar precedent), then the body claims the keyed tab slot.
  const NOTES_TAB_ID = 'dsh-federated-harness:notes'
  const NOTES_TAB_KIND = 'federated-notes'
  ctx.inject(['locale'], scope => {
    const t = scope.locale.bind(NS)
    ctx.inject(['sidebarRightTabs'], tabsScope => {
      const tabs = (tabsScope as unknown as { get?: (name: string) => unknown })
        .get?.('sidebarRightTabs') as
        | { register(definition: {
            readonly id: string
            readonly kind: string
            readonly title: (address: string) => string
            readonly guide?: readonly { readonly id: string; readonly order: number; readonly title: () => string }[]
          }): () => void }
        | undefined
      if (tabs === undefined) return
      ctx.effect(() => tabs.register({
        id: NOTES_TAB_ID,
        kind: NOTES_TAB_KIND,
        title: () => t('notes.title'),
        guide: [{ id: 'federated-notes', order: 200, title: () => t('notes.title') }],
      }), 'federated-harness: notes sidebar tab type')
    })
    ctx.effect(() => scope.slots.inject('sidebar.right.pane.tab', () =>
      scope.slots.register(
        { name: 'sidebar.right.pane.tab', key: NOTES_TAB_ID, locale: NS,
          inject: (sessionId: string) => ({ sessionId }) } as never,
        ((props: unknown) =>
          createElement(NotesPanel, props as Parameters<typeof NotesPanel>[0])) as never,
      ),
    ), 'federated-harness: notes sidebar tab body')
  })
  // The reviewer's settings join the settings sections beside Models.
  ctx.inject(['slots', 'locale'], scope => {
    const t = scope.locale.bind(NS)
    scope.slots.inject('settings.section', () => scope.slots.register({
      name: 'settings.section',
      id: 'federated-harness',
      order: 30,
      label: () => t('perm.nav'),
      locale: NS,
    }, SettingsSection))
  })
}

/** The federated settings section: harness management, handoff, remote surface, then the reviewer panel. */
function SettingsSection({ t }: PropsLocale<'federatedHarness'>) {
  return (
    <>
      <HarnessManagePanel t={t} />
      <HandoffPanel t={t} />
      <RemoteBridgePanel t={t} />
      <AutoApprovePanel t={t} />
    </>
  )
}
