import type { NativeContextView } from '../native-context-view.ts'
import { installCompactPicker } from './compact-command.ts'
import { installSlashMenu } from './SlashMenu.ts'
import type { HarnessSelection, HarnessSkill } from '../contracts.ts'
import type { CommandDiscovery } from '../session-commands.ts'
import {
  listExtensions,
  recordRunningVersion,
  type LocalizedText,
  type PluginInstallLogChunk,
  type PluginInstallProgress,
  type PluginUpdateProgress,
  type SubscribePluginManagerEvents,
} from './extension-manager.ts'
import { PLUGIN_VERSION } from '../plugin-update-contract.ts'
import { createExtensionSettingsSource, TOGETHER_EXTENSION_SETTINGS_SLOT } from './extension-settings-contract.ts'
import type { NativeQuota } from '../native-quota.ts'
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
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: the process permission catalog Remote namespace and its forwarded
// catalog-changed event key.
import type {} from '@deepseek-ai/dsh-permission-presets/client'
import { HarnessBadge } from './HarnessBadge.tsx'
import type { HarnessQuotaLoader } from './HarnessQuota.tsx'
import { HarnessSelector } from './HarnessSelector.tsx'
import { createTogetherClientApi } from './together-client-api.tsx'
export type {
  TogetherClientApi,
  TogetherClientModelMarkProps,
  TogetherClientModelPickerProps,
  TogetherClientPickerProvider,
} from './together-client-api.tsx'
import { createModelMenuOptionsHost } from './ModelMenuOptions.tsx'
import { createNativeCatalogEvents, watchCatalogChanges } from './model-catalog-events.ts'
import { isExternalHarness } from '../harness-ids.ts'
import { HarnessSettingsPage } from './HarnessSettingsPage.tsx'
import type { DshModelCatalog } from './TeamMembersPanel.tsx'
import { registeredToolIds } from './toolDisplay.ts'
import { FederatedHandoffCard, FederatedToolCard } from './FederatedToolCards.tsx'
import { InstructionTraceRows } from './InstructionTraceRows.tsx'
import { INSTRUCTION_TRACE_NODE, instructionTraceDefinition } from './instruction-trace-node.ts'
import { ROUTE_SWITCH_NODE, routeSwitchDefinition, turnRouteDefinition } from './route-switch-node.ts'
import { HarnessCommandView, RouteSwitchNodeView } from './RouteSwitchDivider.tsx'
import { createSessionSelectionStore } from './session-selection.ts'
import { HARNESS_PROGRESS_NODE, harnessProgressDefinition } from './harness-progress-node.ts'
import { HarnessProgressRows } from './HarnessProgressRows.tsx'
import { MemberActivityRows } from './MemberActivityRows.tsx'
import { MEMBER_ACTIVITY_NODE, memberActivityDefinition, memberRouteDefinition } from './member-activity-node.ts'
import { toolviewLookup, type OfficialToolCards, type ToolCardChatProps } from './OfficialToolCard.tsx'
import type { MemberActivitySnapshot } from '../team-activity.ts'
import { createElement } from 'react'
import { NotesPanel } from './NotesPanel.tsx'
import { bindSessionCwd, type SessionCwdSource } from './sessionCwd.ts'
import { AUTO_APPROVE_PRESET } from './AutoApproveGlyph.tsx'
import { FederatedLayers } from './FederatedLayers.tsx'
import { CacheCountdownPill } from './CacheCountdownPill.tsx'
import { createSuiteUpdateStore } from './update-checker-store.ts'
import { UpdateSidebarPill } from './UpdateSidebarPill.tsx'
import { UpdateOverlayHost } from './UpdateOverlayHost.tsx'
import { watchSettingsNav } from './settingsNavMark.ts'
import { en, zh, type FederatedHarnessKey } from './locales.ts'
import {
  MODEL_INVOCATIONS,
  REMOTE_NAMESPACE,
  type FederatedModelsResult,
  type FederatedRuntimeStatus,
  type ModelCatalogRefresh,
  type InstructionTrace,
} from '../invocations.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { federatedHarness: FederatedHarnessKey }
}

const NS = 'federatedHarness'

const CORDIS_ROOT_SYMBOL = Symbol.for('cordis.root')

/**
 * Resolve the application's root Cordis context across Cordis 4.0.x (`ctx.root`)
 * and Cordis 4.2+ (`ctx[Context.root]` = `Symbol.for('cordis.root')`).
 * Cordis 4.2+ removed the string `.root` property and throws synchronously on
 * uninjected string property reads through the Context proxy, so symbol lookup
 * must happen first and any fallback `.root` read must be guarded.
 */
export function resolveRootContext<T extends object>(scope: T): T {
  const bySymbol = (scope as Record<PropertyKey, unknown>)[CORDIS_ROOT_SYMBOL]
  if (bySymbol && typeof bySymbol === 'object') return bySymbol as T
  try {
    const byProp = (scope as { readonly root?: unknown }).root
    if (byProp && typeof byProp === 'object') return byProp as T
  } catch {
    // Cordis 4.2+ rejects uninjected string reads like `.root` on child contexts.
  }
  return scope
}

export const inject = ['slots', 'locale', 'sessions', 'uiConversation', 'remote', 'remote.commands', 'remote.session', 'modelDirectories']

/**
 * Host model catalog namespace consumed by the selector. Every Remote method
 * answers the transport envelope (`{ ok, value }`) around the Host face's own
 * result, so the unwrapping happens here rather than at each call site.
 */
type RemoteAnswer<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly message: string } }

interface DshModelsRemote {
  catalog?(): Promise<RemoteAnswer<DshModelCatalog>>
}

interface DshSessionCatalogRemote {
  modelCatalog?(): Promise<RemoteAnswer<DshModelCatalog>>
}

/**
 * Read the Host DSH model catalog across DSH 0.2.x (`remote.session.modelCatalog`)
 * and DSH 0.3+ (`remote.models.catalog`) without making `remote.models` a required inject.
 */
export async function fetchDshModelCatalog(scope: {
  readonly get?: (name: string) => unknown
  readonly remote?: { readonly models?: unknown; readonly session?: unknown }
}): Promise<DshModelCatalog> {
  const models = (scope.get?.('remote.models') ?? scope.remote?.models) as DshModelsRemote | undefined
  if (typeof models?.catalog === 'function') {
    const result = await models.catalog()
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }
  const session = (scope.get?.('remote.session') ?? scope.remote?.session) as DshSessionCatalogRemote | undefined
  if (typeof session?.modelCatalog === 'function') {
    const result = await session.modelCatalog()
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }
  throw new Error('federated-harness: DSH model catalog Remote is unavailable')
}

interface RemoteModelsHandle {
  discoverCommands(sessionId: string, expected: string): Promise<RemoteAnswer<CommandDiscovery | null>>
  nativeSkills(sessionId: string): Promise<RemoteAnswer<readonly HarnessSkill[]>>
  nativeQuota(harness: string): Promise<RemoteAnswer<NativeQuota>>
  refreshOAuthQuota(harness: string): Promise<RemoteAnswer<NativeQuota>>
  instructionTraces(sessionId: string, turn: number): Promise<RemoteAnswer<readonly InstructionTrace[]>>
  memberActivity(sessionId: string, turn: number, step: number, after: number): Promise<RemoteAnswer<MemberActivitySnapshot | null>>
  models(harness: string, refresh: ModelCatalogRefresh): Promise<RemoteAnswer<FederatedModelsResult>>
  runtimeStatus(harness: string, probe: boolean): Promise<RemoteAnswer<FederatedRuntimeStatus>>
  selectHarness(sessionId: string, args: string): Promise<RemoteAnswer<HarnessSelection>>
  readNativeContext(sessionId: string): Promise<RemoteAnswer<NativeContextView>>
  readSelection(sessionId: string): Promise<RemoteAnswer<HarnessSelection | null>>
}

function mountedModels(ctx: ClientContext): RemoteModelsHandle | undefined {
  const reflect = (ctx as unknown as { reflect?: { get(path: string): unknown } }).reflect
  const handle = reflect?.get(`remote.${REMOTE_NAMESPACE}`)
  return typeof handle === 'object' && handle !== null ? handle as RemoteModelsHandle : undefined
}

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'federated-harness: dictionaries')
  // The settings shell maps section ids to shipped icons, so this plugin draws
  // its own mark on the one row it owns.
  ctx.effect(() => watchSettingsNav(), 'federated-harness: settings nav mark')
  const sessions = ctx.sessions as unknown as ISessions
  const selectionStore = createSessionSelectionStore()
  ctx.inject(['commandUi', 'locale'], scope => installCompactPicker(scope, sessions, scope.locale.bind(NS), selectionStore, async sessionId => {
    const result = await (await mountModels()).readNativeContext(sessionId)
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }))
  // The notes panel resolves its project scope from this list, so one workspace
  // never reads another's notes when the host cannot see a live session.
  bindSessionCwd(sessions as unknown as SessionCwdSource)
  let mounted: RemoteModelsHandle | undefined
  let mounting: Promise<RemoteModelsHandle> | undefined
  const mountModels = (): Promise<RemoteModelsHandle> => {
    if (mounted !== undefined) return Promise.resolve(mounted)
    mounting ??= (async () => {
      try {
        await ctx.remote.$mount({ package: 'dsh-harness-together', descriptors: [...MODEL_INVOCATIONS] })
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
  const modelCache = new Map<string, FederatedModelsResult>()
  const modelRequests = new Map<string, Promise<FederatedModelsResult>>()
  const nativeCatalogEvents = createNativeCatalogEvents()
  ctx.inject(['inputTriggers', 'sessions', 'slots', 'locale', 'remote'], scope => {
    installSlashMenu(scope, sessions, nativeCatalogEvents.subscribe, async sessionId => {
      const result = await (await mountModels()).nativeSkills(sessionId)
      if (!result.ok) throw new Error(result.error.message)
      return result.value
    }, async (sessionId, harness) => {
      const result = await (await mountModels()).discoverCommands(sessionId, harness)
      if (!result.ok) throw new Error(result.error.message)
      return result.value
    }, selectionStore)
  })
  ctx.on('connection/reset', () => { modelCache.clear(); modelRequests.clear(); nativeCatalogEvents.reset(); selectionStore.clear() })
  const loadModels = async (harness: string, refresh: ModelCatalogRefresh): Promise<FederatedModelsResult> => {
    const cached = modelCache.get(harness)
    if (refresh === false && cached !== undefined) return cached
    const requestKey = `${harness}/${refresh}`
    const running = modelRequests.get(`${harness}/true`) ?? modelRequests.get(requestKey)
    if (running !== undefined) return running
    const pending: Promise<FederatedModelsResult> = mountModels().then(async handle => {
      const result = await handle.models(harness, refresh)
      if (!result.ok) throw new Error(result.error.message)
      if (modelRequests.get(requestKey) !== pending) return modelCache.get(harness) ?? { ok: false }
      const current = modelCache.get(harness)
      if (current !== undefined && (refresh === false
        || refresh === 'if-stale' && current !== cached && current.needsRefresh !== true)) return current
      if (result.value.ok) {
        modelCache.set(harness, result.value)
        if (isExternalHarness(harness)) nativeCatalogEvents.publish({ harness, result: result.value })
      }
      return result.value
    })
    modelRequests.set(requestKey, pending)
    try {
      return await pending
    } finally {
      if (modelRequests.get(requestKey) === pending) modelRequests.delete(requestKey)
    }
  }
  if (typeof window !== 'undefined') ctx.effect(() => watchCatalogChanges(window, (id, refresh) => {
    if (!isExternalHarness(id)) return
    modelCache.delete(id)
    for (const key of modelRequests.keys()) if (key.startsWith(`${id}/`)) modelRequests.delete(key)
    nativeCatalogEvents.publish({ harness: id, result: null, refreshing: refresh })
    if (refresh) {
      const request = loadModels(id, true)
      // An older switch cannot clear a newer switch's pending indication.
      const failed = () => {
        if (!modelRequests.has(`${id}/true`) && !modelCache.has(id)) nativeCatalogEvents.publish({ harness: id, result: null })
      }
      void request.then(result => { if (!result.ok) failed() }, failed)
    }
  }), 'federated-harness: native catalog changes')
  const loadQuota: HarnessQuotaLoader = async (harness, refresh) => {
    const handle = await mountModels()
    const result = await (refresh === 'auto' ? handle.refreshOAuthQuota(harness) : handle.nativeQuota(harness))
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }
  const loadRuntime = async (harness: string, probe: boolean): Promise<FederatedRuntimeStatus> => {
    const result = await (await mountModels()).runtimeStatus(harness, probe)
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }
  ctx.effect(() => {
    void mountModels().catch(() => {})
    return () => {}
  }, 'federated-harness: remote model namespace')
  ctx.inject(['slots', 'locale', 'modelDirectories', 'remote.session'], scope => {
    const modelOptions = createModelMenuOptionsHost(scope.slots, scope.locale)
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
          selectHarness: async (args: string) => {
            const result = await (await mountModels()).selectHarness(String(sessionId), args)
            if (!result.ok) throw new Error(result.error.message)
            return result.value
          },
          readSelection: async () => {
            const result = await (await mountModels()).readSelection(String(sessionId))
            if (!result.ok) throw new Error(result.error.message)
            return result.value
          },
          selectionStore,
          loadModels,
          subscribeNativeCatalog: nativeCatalogEvents.subscribe,
          loadQuota,
          peekModels: (harness: string) => modelCache.get(harness),
          refreshDshModels: async () => (await fetchDshModelCatalog(scope as unknown as Parameters<typeof fetchDshModelCatalog>[0])).groups,
          // Per-model effort memory: read from the remote-bridge settings
          // API (the runtime records it; the client must not import the
          // Node-side settings reader, which pulls node:fs into the bundle).
          modelEfforts: {},
          ...(modelOptions === undefined ? {} : { modelOptions }),
        }
      },
    }, HarnessSelector))
  })
  // Every answered message names the product and model behind it, so the chip
  // rides the shipped assistant action strip instead of the reply row. The
  // model directory resolves its catalog through `remote.session`, so this
  // scope declares that dependency too.
  ctx.inject(['slots', 'locale', 'modelDirectories', 'remote.session'], scope => {
    scope.slots.inject('conversation.chat.assistant-actions', () => {
      return scope.slots.register({
        name: 'conversation.chat.assistant-actions',
        id: 'harness',
        locale: NS,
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
        selectionStore,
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
  // Opt-in prompt cache countdown pill in the composer dock beside StatsPills
  // and ContextMeter (disabled by default in Cost Control settings).
  ctx.inject(['slots', 'locale'], scope => {
    scope.slots.inject('conversation.composer.dock', () => scope.slots.register({
      name: 'conversation.composer.dock',
      id: 'federated-cache-countdown',
      order: 10,
      locale: NS,
    }, CacheCountdownPill))
  })
  // Native specialized views stay registered by their owners.
  ctx.inject(['slots', 'locale'], scope => {
    scope.slots.inject('tool.call.toolview', () => scope.slots.register(
      { name: 'tool.call.toolview', key: 'federated_handoff', locale: NS },
      FederatedHandoffCard,
    ))
    for (const key of registeredToolIds) {
      scope.slots.inject('tool.call.toolview', () => scope.slots.register(
        { name: 'tool.call.toolview', key, locale: NS },
        FederatedToolCard,
      ))
    }
  })
  const loadInstructionTraces = async (sessionId: string, turn: number) => {
    const result = await (await mountModels()).instructionTraces(sessionId, turn)
    if (!result.ok) throw new Error(result.error.message)
    return result.value
  }
  ctx.inject(['slots', 'locale', 'uiConversation'], scope => {
    scope.effect(() => scope.uiConversation.events.register(harnessProgressDefinition), 'federated-harness: harness progress')
    scope.slots.inject('conversation.chat.node', () => scope.slots.register({
      name: 'conversation.chat.node', key: HARNESS_PROGRESS_NODE, locale: NS,
    }, ({ node, t }) => <HarnessProgressRows rows={node.data.rows} t={t} />))
    scope.effect(() => scope.uiConversation.events.register(memberRouteDefinition), 'federated-harness: member route')
    scope.effect(() => scope.uiConversation.events.register(memberActivityDefinition), 'federated-harness: member activity node')
    // Recorded member calls render on the Desktop's own registered Tool cards.
    const entryFor = toolviewLookup(scope.slots)
    const cards: OfficialToolCards | undefined = entryFor === undefined ? undefined : {
      entryFor,
      translate: namespace => scope.locale.bind(namespace as never),
      home: () => (ctx.remote as { readonly $host?: { readonly home?: string } }).$host?.home,
    }
    scope.slots.inject('conversation.chat.node', () => scope.slots.register({
      name: 'conversation.chat.node', key: MEMBER_ACTIVITY_NODE, locale: NS,
      inject: (sessionId: SessionId) => ({
        memberSessionId: String(sessionId),
        load: async (turn: number, step: number, after: number) => {
          const result = await (await mountModels()).memberActivity(sessionId, turn, step, after)
          if (!result.ok) throw new Error(result.error.message)
          return result.value
        },
      }),
    }, props => {
      const { node, load, memberSessionId, t, ...owner } = props
      return <MemberActivityRows {...node.data} sessionId={memberSessionId} load={load} t={t} cards={cards} chat={owner as ToolCardChatProps} />
    }))
    scope.effect(() => scope.uiConversation.events.register(instructionTraceDefinition), 'federated-harness: instruction trace node')
    scope.slots.inject('conversation.chat.node', () => scope.slots.register({
      name: 'conversation.chat.node', key: INSTRUCTION_TRACE_NODE, locale: NS,
      inject: (sessionId: SessionId) => ({ sessionId, load: loadInstructionTraces }),
    }, ({ sessionId, node, load, t }) => (
      <InstructionTraceRows sessionId={sessionId} turn={node.data.turn} live={node.data.live} load={load} t={t} />
    )))
  })
  ctx.inject(['slots', 'locale', 'uiConversation', 'modelDirectories'], scope => {
    scope.effect(() => scope.uiConversation.events.register(turnRouteDefinition), 'federated-harness: turn route context')
    scope.effect(() => scope.uiConversation.events.register(routeSwitchDefinition), 'federated-harness: route switch node')
    const peekModels = (harness: string) => modelCache.get(harness)
    scope.slots.inject('conversation.chat.node', () => scope.slots.register({
      name: 'conversation.chat.node',
      key: ROUTE_SWITCH_NODE,
      locale: NS,
      inject: (sessionId: SessionId) => ({
        directory: scope.modelDirectories.directoryFor(sessionId),
        selectionStore,
        peekModels,
        subscribeNativeCatalog: nativeCatalogEvents.subscribe,
      }),
    }, RouteSwitchNodeView))
    scope.slots.inject('conversation.chat.commandview', () => scope.slots.register({
      name: 'conversation.chat.commandview',
      key: 'harness',
      locale: NS,
      inject: (sessionId: SessionId) => ({
        directory: scope.modelDirectories.directoryFor(sessionId),
        peekModels,
        subscribeNativeCatalog: nativeCatalogEvents.subscribe,
      }),
    }, HarnessCommandView))
  })
  // Expose shared picker and composite model marks to companion extensions (e.g. @harness-together/orbit).
  const togetherClient = createTogetherClientApi({
    loadModels,
    loadQuota,
    peekModels: key => modelCache.get(key),
    subscribeNativeCatalog: nativeCatalogEvents.subscribe,
    refreshDshModels: async () => (await fetchDshModelCatalog(ctx)).groups,
  }, ctx.locale.bind(NS))
  const clientServices = ctx as unknown as {
    provide?(name: string, value: unknown): void
    reflect?: { provide?(name: string, value: unknown): void }
  }
  if (typeof clientServices.provide === 'function') clientServices.provide('togetherClient', togetherClient)
  else if (typeof clientServices.reflect?.provide === 'function') clientServices.reflect.provide('togetherClient', togetherClient)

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
          createElement(NotesPanel, { ...props as Parameters<typeof NotesPanel>[0], t })) as never,
      ),
    ), 'federated-harness: notes sidebar tab body')
  })
  // The reviewer's settings join the settings sections beside Models.
  ctx.inject(['slots', 'locale'], scope => {
    const t = scope.locale.bind(NS)
    const subscribeReviewCatalog = (listener: () => void) => {
      const unsubscribe = scope.remote.$on('llm/adapters-updated', listener)
      const reset = scope.on('connection/reset', listener)
      return () => { unsubscribe(); reset() }
    }
    recordRunningVersion(PLUGIN_VERSION)
    const rootCtx = resolveRootContext(scope)
    const loadExtensions = () => listExtensions(key => rootCtx.get(key as never))
    const resolveLocalizedText = (text: LocalizedText): string => {
      const locale = scope.locale as unknown as { resolveText?: (value: LocalizedText) => string }
      if (typeof locale?.resolveText === 'function') {
        try {
          return locale.resolveText(text)
        } catch {
          // Fall through to local map resolution if the host locale reloads or rejects a value.
        }
      }
      if (typeof text === 'string') return text
      const lang = t('locale.code')
      return text[lang] ?? text.en ?? Object.values(text)[0] ?? ''
    }
    const subscribePluginEvents: SubscribePluginManagerEvents = handlers => {
      const remote = (rootCtx.get('remote' as never) ?? scope.get('remote' as never)) as {
        readonly $on?: (event: string, listener: (payload: unknown) => void) => () => void
      } | undefined
      if (!remote?.$on) return () => undefined
      const disposers: Array<() => void> = []
      if (handlers.onUpdateState) {
        disposers.push(remote.$on('plugin-manager/update-state', payload => {
          if (payload && typeof payload === 'object') handlers.onUpdateState?.(payload as PluginUpdateProgress)
        }))
      }
      if (handlers.onInstallState) {
        disposers.push(remote.$on('plugin-manager/install-state', payload => {
          if (payload && typeof payload === 'object') handlers.onInstallState?.(payload as PluginInstallProgress)
        }))
      }
      if (handlers.onInstallLog) {
        disposers.push(remote.$on('plugin-manager/install-log', payload => {
          if (payload && typeof payload === 'object') handlers.onInstallLog?.(payload as PluginInstallLogChunk)
        }))
      }
      return () => { for (const dispose of disposers) dispose() }
    }
    const openPlugins = () => {
      const navigation: unknown = scope.get('pluginNavigation' as never)
      if (navigation && typeof navigation === 'object' && 'openList' in navigation && typeof navigation.openList === 'function') {
        navigation.openList()
        return
      }
      const layout: unknown = scope.get('layout' as never)
      if (!layout || typeof layout !== 'object' || !('selectPanel' in layout) || typeof layout.selectPanel !== 'function') throw new Error('layout.selectPanel')
      layout.selectPanel('plugins')
    }
    const openPluginBundle = (packageName: string) => {
      const navigation: unknown = scope.get('pluginNavigation' as never)
      if (navigation && typeof navigation === 'object' && 'openBundle' in navigation && typeof navigation.openBundle === 'function') {
        navigation.openBundle(packageName)
        return
      }
      openPlugins()
    }
    const extensionSettings = createExtensionSettingsSource(
      scope.slots as Parameters<typeof createExtensionSettingsSource>[0],
      scope.locale as Parameters<typeof createExtensionSettingsSource>[1],
    )
    const updateStore = createSuiteUpdateStore({ loadExtensions })
    scope.effect(() => updateStore.start(), 'federated-harness: suite auto-update checker')
    scope.slots.inject('sidebar.footer.action' as never, () => scope.slots.register({
      name: 'sidebar.footer.action',
      id: 'federated-harness:updates',
      order: 20,
      locale: NS,
      inject: () => ({ store: updateStore }),
    } as never, UpdateSidebarPill as never))
    scope.slots.inject('shell.overlay' as never, () => scope.slots.register({
      name: 'shell.overlay',
      id: 'federated-harness:update-overlay',
      order: 90,
      locale: NS,
      inject: () => ({
        store: updateStore,
        loadExtensions,
        subscribePluginEvents,
      }),
    } as never, UpdateOverlayHost as never))
    scope.slots.inject('settings.section' as never, () => scope.slots.register({
      name: 'settings.section',
      id: 'federated-harness',
      order: 30,
      label: () => t('perm.nav'),
      locale: NS,
      children: {
        [TOGETHER_EXTENSION_SETTINGS_SLOT]: { kind: 'keyed', scope: 'root' },
      },
      inject: () => ({
        loadExtensions,
        resolveLocalizedText,
        subscribePluginEvents,
        openPlugins,
        openPluginBundle,
        extensionSettings,
        updateStore,
        loadModels,
        loadQuota,
        loadRuntime,
        subscribeReviewCatalog,
        subscribeNativeCatalog: nativeCatalogEvents.subscribe,
        loadDshModels: () => fetchDshModelCatalog(scope as unknown as Parameters<typeof fetchDshModelCatalog>[0]),
      }),
    } as never, HarnessSettingsPage as never))
  })
}
