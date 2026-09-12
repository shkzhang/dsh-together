/**
 * Installable DSH Bundle that routes complete turns through Codex or Claude Code.
 * @module dsh-federated-harness
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import z from '@deepseek-ai/schemastery'
import { HarnessCatalog } from './catalog.ts'
import type { HarnessId, HarnessMode, HarnessModelInfo } from './contracts.ts'
import { ClaudeManagedProvider, claudeProviderInfo, type ClaudeProviderConfig } from './providers/claude.ts'
import { CodexManagedProvider, codexProviderInfo, type CodexProviderConfig } from './providers/codex.ts'
import { installFederatedHarnessProjection } from './projection.ts'
import { FederatedHarnessCatalogService, TYPERT_MANIFEST } from './remote.ts'
import { FederatedHarnessRuntime } from './runtime.ts'
import {
  AutoApproveReviewer, AutoApproveSettingsStore, autoApproveAuditPath, autoApproveAuditSink,
  type AutoApproveSettings,
} from './auto-approve.ts'
import { registerControlRoutes } from './control-routes.ts'
import { DEFAULT_GATED_TOOL_PREFIXES, actionText, gatedTool, requestReview } from './tool-gate.ts'
import type {} from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_AUTO_APPROVE_PRESETS,
  permissionDefaultsFrom, permissionPresetReaderFrom, type ServiceLookup,
} from './permissions.ts'
import { DEFAULT_HANDOFF_ROOT } from './state.ts'

export type * from './contracts.ts'
export {
  createFederatedHarnessProjectionDefinition,
  installFederatedHarnessProjection,
  type FederatedHarnessProjection,
} from './projection.ts'
export {
  createHandoffDocument,
  handoffPrompt,
  type HandoffDocument,
} from './handoff.ts'
export { DshTurnProjector, streamForContent } from './projector.ts'
export { FederatedHarnessRuntime, type FederatedHarnessRuntimeConfig } from './runtime.ts'
export {
  DEFAULT_HANDOFF_ROOT,
  FederatedStateStore,
  parseFederatedState,
  resolveHandoffDirectory,
} from './state.ts'
export {
  HarnessCatalog,
  claudeModelsFromSupported,
  codexModelsFromList,
  type HarnessCatalogEntry,
} from './catalog.ts'
export {
  FederatedHarnessCatalogService,
  INVOCATIONS as MODEL_INVOCATIONS,
  REMOTE_NAMESPACE,
  TYPERT_MANIFEST,
  type FederatedModelsResult,
} from './remote.ts'

export const name = 'federated-harness'

/** Tools that reach the network on a route without a sandbox. */
const NETWORK_TOOLS: readonly string[] = ['web_fetch', 'web_search']

const DEFAULT_MAX_HISTORY_MESSAGES = 200
const DEFAULT_DISPOSE_GRACE_MS = 3_000
const DEFAULT_MODEL_PROBE_TTL_MS = 300_000
/** Codex adapter configuration. */
export interface CodexConfig {
  /** Whether this profile exposes Codex as a selectable Harness. */
  readonly enabled?: boolean
  /** Native model override; omission leaves Codex settings authoritative. */
  readonly model?: string
  /** Native reasoning effort override; omission leaves Codex settings authoritative. */
  readonly effort?: string
  /** Models displayed by the DSH Harness selector. */
  readonly models?: HarnessModelInfo[]
  /** Explicit environment values added after DSH credential scrubbing. */
  readonly env?: Record<string, string>
  /**
   * Isolated CODEX_HOME for managed processes. Omit to share the user's
   * default home; set one to keep DSH threads out of every other Codex
   * client's way (DSH then needs its own sign-in).
   */
  readonly home?: string
  /**
   * Whether a Codex thread another client owns may run its turn through that
   * client over the desktop app's local IPC router. Enabled by default.
   */
  readonly attachedOwner?: boolean
  /** Grace between managed process termination tiers. */
  readonly disposeGraceMs?: number
}

/** Claude Code adapter configuration. */
export interface ClaudeConfig {
  /** Whether this profile exposes Claude Code as a selectable Harness. */
  readonly enabled?: boolean
  /** Native model override; omission leaves Claude settings authoritative. */
  readonly model?: string
  /** Native reasoning effort override; omission leaves Claude settings authoritative. */
  readonly effort?: string
  /** Models displayed by the DSH Harness selector. */
  readonly models?: HarnessModelInfo[]
  /** Explicit environment values added after DSH credential scrubbing. */
  readonly env?: Record<string, string>
  /** Grace between managed process termination tiers. */
  readonly disposeGraceMs?: number
}

/** Deployment configuration for Session routing and both product adapters. */
export interface Config {
  /** Harness selected for a Session without sidecar state. */
  readonly defaultHarness?: HarnessId
  /** Collaboration mode selected for a Session without sidecar state. */
  readonly defaultMode?: HarnessMode
  /** Absolute or workspace-relative directory that owns handoff sidecars. */
  readonly handoffRoot?: string
  /** Maximum prior DSH messages copied into one handoff document. */
  readonly maxHistoryMessages?: number
  /** Milliseconds a probed native model catalog stays fresh. */
  readonly modelProbeTtlMs?: number
  /** Probe every enabled catalog once during plugin load. */
  readonly modelProbeWarmup?: boolean
  /**
   * Permission presets whose approvals the plugin's own reviewer answers.
   * Defaults to `auto-approve`.
   */
  readonly autoApprovePresets?: string[]
  /**
   * Tool-name prefixes that ask DSH before they run, so a DSH-registered MCP
   * tool reaches the same approval chain as an external Harness call.
   * Defaults to `mcp__`.
   */
  readonly gatedToolPrefixes?: string[]
  /**
   * Whether a sandboxed turn may reach the network without asking.
   * Defaults to false: every route asks DSH before a network call.
   */
  readonly network?: boolean
  /** Codex product settings. */
  readonly codex?: CodexConfig
  /** Claude Code product settings. */
  readonly claude?: ClaudeConfig
}

const codexSchema: z<CodexConfig> = z.object({
  enabled: z.boolean().default(true),
  model: z.string().min(1),
  effort: z.string().min(1),
  models: z.array(z.object({ id: z.string().min(1), name: z.string().min(1), description: z.string().min(1) })).default([]),
  env: z.dict(z.string()).default({}),
  home: z.string().min(1),
  attachedOwner: z.boolean().default(true),
  disposeGraceMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_DISPOSE_GRACE_MS),
})

const claudeSchema: z<ClaudeConfig> = z.object({
  enabled: z.boolean().default(true),
  model: z.string().min(1),
  effort: z.string().min(1),
  models: z.array(z.object({ id: z.string().min(1), name: z.string().min(1), description: z.string().min(1) })).default([]),
  env: z.dict(z.string()).default({}),
  disposeGraceMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_DISPOSE_GRACE_MS),
})

export const Config: z<Config> = z.object({
  defaultHarness: z.union(['dsh', 'codex', 'claude'] as const).default('dsh'),
  defaultMode: z.union(['default', 'plan'] as const).default('default'),
  handoffRoot: z.string().min(1).default(DEFAULT_HANDOFF_ROOT),
  maxHistoryMessages: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER)
    .default(DEFAULT_MAX_HISTORY_MESSAGES),
  modelProbeTtlMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_MODEL_PROBE_TTL_MS),
  modelProbeWarmup: z.boolean().default(true),
  autoApprovePresets: z.array(z.string().min(1)).default([...DEFAULT_AUTO_APPROVE_PRESETS]),
  gatedToolPrefixes: z.array(z.string().min(1)).default([...DEFAULT_GATED_TOOL_PREFIXES]),
  network: z.boolean().default(false),
  codex: codexSchema,
  claude: claudeSchema,
})

interface ResolvedConfig {
  readonly defaultHarness: HarnessId
  readonly defaultMode: HarnessMode
  readonly handoffRoot: string
  readonly maxHistoryMessages: number
  readonly modelProbeTtlMs: number
  readonly modelProbeWarmup: boolean
  readonly autoApprovePresets: readonly string[]
  readonly gatedToolPrefixes: readonly string[]
  readonly network: boolean
  readonly codex: { readonly enabled: boolean; readonly provider: CodexProviderConfig }
  readonly claude: { readonly enabled: boolean; readonly provider: ClaudeProviderConfig }
}

function resolveConfig(config: Config): ResolvedConfig {
  const codex = config.codex
  const claude = config.claude
  return {
    defaultHarness: config.defaultHarness ?? 'dsh',
    defaultMode: config.defaultMode ?? 'default',
    handoffRoot: config.handoffRoot ?? DEFAULT_HANDOFF_ROOT,
    maxHistoryMessages: config.maxHistoryMessages ?? DEFAULT_MAX_HISTORY_MESSAGES,
    modelProbeTtlMs: config.modelProbeTtlMs ?? DEFAULT_MODEL_PROBE_TTL_MS,
    modelProbeWarmup: config.modelProbeWarmup ?? true,
    autoApprovePresets: config.autoApprovePresets ?? DEFAULT_AUTO_APPROVE_PRESETS,
    gatedToolPrefixes: config.gatedToolPrefixes ?? DEFAULT_GATED_TOOL_PREFIXES,
    network: config.network ?? false,
    codex: {
      enabled: codex?.enabled ?? true,
      provider: {
        models: codex?.models ?? [],
        env: codex?.env ?? {},
        ...(codex?.home === undefined ? {} : { home: codex.home }),
        attachedOwner: codex?.attachedOwner ?? true,
        disposeGraceMs: codex?.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS,
        ...(codex?.model === undefined ? {} : { model: codex.model }),
        ...(codex?.effort === undefined ? {} : { effort: codex.effort }),
      },
    },
    claude: {
      enabled: claude?.enabled ?? true,
      provider: {
        models: claude?.models ?? [],
        env: claude?.env ?? {},
        disposeGraceMs: claude?.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS,
        ...(claude?.model === undefined ? {} : { model: claude.model }),
        ...(claude?.effort === undefined ? {} : { effort: claude.effort }),
      },
    },
  }
}

/**
 * Mount the Session router and register enabled product providers when the
 * shared subprocess service is available.
 *
 * @param ctx Cordis Host context.
 * @param config Harness selection, handoff, and product settings.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved = resolveConfig(config)
  if (resolved.defaultHarness === 'codex' && !resolved.codex.enabled) {
    throw new Error('federated-harness: defaultHarness codex requires codex.enabled')
  }
  if (resolved.defaultHarness === 'claude' && !resolved.claude.enabled) {
    throw new Error('federated-harness: defaultHarness claude requires claude.enabled')
  }
  const catalog = new HarnessCatalog(resolved.modelProbeTtlMs)
  const runtime = new FederatedHarnessRuntime(ctx, {
    handoffRoot: resolved.handoffRoot,
    defaultHarness: resolved.defaultHarness,
    defaultMode: resolved.defaultMode,
    maxHistoryMessages: resolved.maxHistoryMessages,
    autoApprovePresets: resolved.autoApprovePresets,
    network: () => autoApproveSettings?.network ?? resolved.network,
    catalog,
  })
  // One reviewer answers asks for every route: the preset that names it is a
  // DSH Session fact, not a product one, so selecting it turns the same
  // pipeline on for DSH, Codex, and Claude Code alike.
  const autoApproveStore = new AutoApproveSettingsStore()
  let autoApproveSettings: AutoApproveSettings | undefined
  const autoApprove = new AutoApproveReviewer(ctx, autoApproveStore, {
    autoApprovePresets: resolved.autoApprovePresets,
    permissionDefaults: () => permissionDefaultsFrom(ctx as unknown as ServiceLookup),
    presets: () => permissionPresetReaderFrom(ctx as unknown as ServiceLookup),
    audit: autoApproveAuditSink(autoApproveAuditPath()),
  }, autoApproveAuditPath())
  ctx.on('approval/request', async (request, next) => {
    const decision = await autoApprove.decide({
      session: request.agent.session,
      toolName: request.toolName,
      ...(request.callId === undefined ? {} : { callId: request.callId }),
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    })
    if (decision === 'allow') return 'allowed-once'
    if (decision === 'deny') return 'rejected'
    return next()
  }, { prepend: true })
  // DSH-native tool families match Codex's own review surface: a managed MCP
  // tool call has no product-side approval, so the gate turns the downstream
  // allow into an ask that the DSH approval chain answers — the reviewer under
  // the auto-approval preset, the user otherwise.
  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.on('tools/pre-execute', async (exec, next) => {
      const decision = await next()
      const gated = gatedTool(exec.name, resolved.gatedToolPrefixes)
        // Network is an authorization question on every route, so a route
        // without a sandbox gates its own network tools here.
        || (!(autoApproveSettings?.network ?? resolved.network) && NETWORK_TOOLS.includes(exec.name))
      if (decision.kind !== 'allow' || !gated) return decision
      const agent = exec.agent
      if (agent === undefined) return requestReview(exec.name, exec.arguments)
      // Codex's reviewer answers the call itself and hands its reason back to
      // the model, so a denial is explained instead of silently refused.
      const verdict = await autoApprove.authorize({
        session: agent.session,
        toolName: exec.name,
        callId: String(exec.callId),
        action: actionText(exec.arguments),
        reason: `a gated ${exec.name} call is about to run`,
      })
      if (verdict.decision === 'deny') {
        return { kind: 'deny', reason: verdict.reason ?? `${exec.name} was refused by the approval reviewer` }
      }
      if (verdict.decision === 'allow') return { kind: 'allow' }
      return requestReview(exec.name, exec.arguments)
    })
  })
  // The routes wait for the web server: a profile composes it after this
  // plugin, so registering at apply time would find no registrar and leave the
  // settings panel without a backend.
  ctx.inject(['webServer'], (routeCtx) => {
    const disposers = registerControlRoutes(routeCtx, autoApprove)
    routeCtx.effect(() => () => {
      for (const dispose of disposers) dispose()
    }, 'federated-harness: auto-approve control routes')
  })
  ctx.inject(['typert'], (remoteCtx) => {
    new FederatedHarnessCatalogService(remoteCtx, runtime, catalog)
    remoteCtx.effect(
      () => remoteCtx.typert.register(TYPERT_MANIFEST),
      'federated-harness: typert manifest',
    )
  })
  const projectionProviders = [
    ...(resolved.codex.enabled ? [codexProviderInfo(resolved.codex.provider.models, resolved.codex.provider.model)] : []),
    ...(resolved.claude.enabled ? [claudeProviderInfo(resolved.claude.provider.models, resolved.claude.provider.model)] : []),
  ]
  installFederatedHarnessProjection(ctx, {
    selected: {
      harness: resolved.defaultHarness,
      mode: resolved.defaultMode,
      ...(resolved.defaultHarness === 'codex' && resolved.codex.provider.model !== undefined
        ? { model: resolved.codex.provider.model } : {}),
      ...(resolved.defaultHarness === 'claude' && resolved.claude.provider.model !== undefined
        ? { model: resolved.claude.provider.model } : {}),
    },
  }, projectionProviders)
  if (!resolved.codex.enabled && !resolved.claude.enabled) return
  ctx.inject(['subprocess'], (providerCtx) => {
    const providers = []
    if (resolved.codex.enabled) {
      const provider = new CodexManagedProvider(
        providerCtx,
        resolved.codex.provider,
      )
      providerCtx.federatedHarness.register(provider)
      providers.push(provider)
    }
    if (resolved.claude.enabled) {
      const provider = new ClaudeManagedProvider(
        providerCtx,
        resolved.claude.provider,
      )
      providerCtx.federatedHarness.register(provider)
      providers.push(provider)
    }
    if (resolved.modelProbeWarmup) {
      for (const provider of providers) {
        void catalog
          .models(
            provider.info.id,
            async () => await provider.listModels?.() ?? provider.info.models,
            provider.info.models,
          )
          .catch(() => {})
      }
    }
  })
}
