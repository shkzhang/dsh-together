/**
 * Public Cordis Host service exposed by `dsh-harness-together` for companion extensions
 * (such as `@harness-together/orbit`) that build multi-harness orchestration on top of Together.
 * @module dsh-together/together-host-api
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { HarnessCatalog } from './catalog.ts'
import type { HarnessId, HarnessModelInfo } from './contracts.ts'
import { HARNESS_IDS, isExternalHarness, isRouterHarness } from './harness-ids.ts'
import {
  openPersistentRouterSession,
  runIsolatedTurn,
  type IsolatedTurnRequest,
  type IsolatedUsageObserver,
  type PersistentRouterSessionConfig,
  type PersistentRouterSessionHandle,
} from './isolated-session.ts'
import type { CacheTtlEstimate } from './cache-ttl-estimator.ts'
import type { CacheTtlEntry, CostControlPatch, RouteCostEvaluation, TogetherCostControlSnapshot } from './cost-control.ts'
import type { CostControlService } from './cost-service.ts'
import type { createModelInsightStore } from './model-insight-store.ts'
import {
  blendedPrice,
  compareModelCosts,
  indexModelInsights,
  matchModelInsight,
  MODEL_INSIGHT_METRICS,
  rankModelScores,
  type ModelInsight,
  type ModelInsightMetric,
  type ModelInsights,
} from './model-insights.ts'
import type { NativeQuota } from './native-quota.ts'
import type { NativeQuotaStore } from './native-quota-store.ts'
import { projectNotesFile } from './notes-paths.ts'
import { PLUGIN_VERSION } from './plugin-update-contract.ts'
import { readRemoteBridgeSettings } from './remote-bridge.ts'
import { createTogetherResponsesApi } from './responses-api.ts'
import type { SharedBundleRegistration } from './plugin-bundles.ts'
import type {
  AlwaysSharedToolsOptions,
  FederatedHarnessRuntime,
  OpenFileResolver,
  PluginToolApprovalRule,
} from './runtime.ts'
import type {
  SyntheticPromptOptions,
  SyntheticTurnResult,
  TogetherResponsesApi,
  TurnPromptHook,
} from './synthetic-prompts.ts'
import { harnessAvailable, modelAvailable } from './selection-availability.ts'
import { selectMemberModel } from './team-official.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    togetherHost: TogetherHostApi
  }
}

/** Cached or static model metadata for one external Harness provider. */
export interface TogetherExternalModelCatalog {
  readonly defaultModel?: string
  readonly name?: string
  readonly models: readonly HarnessModelInfo[]
}

/** Read-only model benchmark and pricing insights helpers backed by Together's store. */
export interface TogetherHostInsightsApi {
  readonly metrics: typeof MODEL_INSIGHT_METRICS
  get(): Promise<ModelInsights>
  index(snapshot: ModelInsights): ReadonlyMap<string, ModelInsight>
  match(
    index: ReadonlyMap<string, ModelInsight>,
    query: { readonly id: string; readonly resolvedModel?: string },
  ): ModelInsight | undefined
  blendedPrice(price: { readonly input: number; readonly output: number } | undefined): number | undefined
  compareCosts(
    snapshot: ModelInsights,
    target: ModelInsight,
    scope: { readonly picker: readonly ModelInsight[]; readonly supported: readonly ModelInsight[]; readonly limit: number },
  ): ReturnType<typeof compareModelCosts>
  rankScores(
    snapshot: ModelInsights,
    target: ModelInsight,
    scope: { readonly picker: readonly ModelInsight[]; readonly supported: readonly ModelInsight[]; readonly limit: number },
    metric: ModelInsightMetric,
  ): ReturnType<typeof rankModelScores>
}

/** Parameters to configure a worker session without altering global user chat defaults. */
export interface TogetherWorkerSelectionOptions {
  readonly harness: HarnessId
  readonly provider?: string
  readonly model?: string
  readonly effort?: string
  /** Require Plan support; never substitute an ordinary execution turn. */
  readonly plan?: boolean
}

/** Current Harness/model/effort/mode selection of a DSH session. */
export interface TogetherSessionSelection {
  readonly harness: HarnessId
  readonly model?: string
  readonly effort?: string
  readonly mode?: string
}

/** Stable capability tags exposed by this Together Host release for companion extensions. */
export const TOGETHER_HOST_CAPABILITIES = [
  'turn-hooks',
  'visible-marker-tool',
  'shared-bundles',
  'always-shared-prompts',
  'tool-approval-rules',
  'open-file-resolvers',
  'cost-control',
  'persistent-router',
  'worker-plan',
  'responses-api',
] as const

export type TogetherHostCapability = typeof TOGETHER_HOST_CAPABILITIES[number]

/** Host capability facade provided by `dsh-harness-together` to companion extensions. */
export interface TogetherHostApi {
  readonly apiVersion: 1
  /** Running `dsh-harness-together` plugin version for companion extension compatibility checks. */
  readonly pluginVersion: string
  /** Fine-grained host capabilities provided by this Together release. */
  readonly capabilities: readonly TogetherHostCapability[]
  /** @param agent Exact Agent instance. @returns Whether Together owns its current tool admission or dispatch. */
  isExternalToolTurn(agent: Agent): boolean
  /** Shared Together state root (e.g. `~/.dsh/federated-harness`). */
  readonly dataRoot: string
  /** Resolve the shared project notes file path for a workspace root. */
  projectNotesFile(cwd: string): string
  /** All Harness identifiers supported by Together (`dsh` + external Harnesses). */
  readonly harnessIds: readonly HarnessId[]
  /** Harness identifiers that support isolated tool-only turns (`dsh`, `codex`, `claude`, `zcode`). */
  readonly routerHarnessIds: readonly HarnessId[]
  /** Discover locally installed external Harnesses. */
  listLocalHarnesses(): Promise<readonly HarnessId[]>
  /** Check whether a Harness is enabled and locally available. */
  isHarnessAvailable(harness: HarnessId, detected?: readonly HarnessId[]): boolean
  /** Check whether a model id is enabled for a Harness. */
  isModelAvailable(harness: HarnessId, modelId: string): boolean
  /** @param harness Worker id. @returns Adapter Plan support, subject to the DSH agent's plan service. */
  supportsWorkerPlan(harness: HarnessId): boolean
  /** Inspect cached or static models registered for an external Harness. */
  getExternalModels(harness: HarnessId): TogetherExternalModelCatalog | undefined
  /** Restore a persisted external Harness catalog snapshot from disk if available. */
  restoreExternalCatalog(harness: HarnessId): Promise<void>
  /** Subscribe to external Harness catalog updates. */
  onExternalCatalogChanged(listener: () => void): () => void
  /** Load persisted native quota metadata for an external Harness. */
  loadQuota(harness: HarnessId): Promise<NativeQuota | undefined>
  /** Model benchmark and pricing insights store with ranking helpers. */
  readonly insights: TogetherHostInsightsApi
  /** Select Harness/model/mode/effort on a worker session without mutating global chat defaults. */
  selectWorkerSession(agent: Agent, options: TogetherWorkerSelectionOptions): Promise<void>
  /** Inspect the current Harness selection on an existing session. */
  getSessionSelection(agent: Agent): Promise<TogetherSessionSelection>
  /** Suppress global per-model effort persistence while a worker turn runs. */
  withEphemeralEffort<T>(session: Agent['session'], run: () => Promise<T>): Promise<T>
  /** Execute an isolated, ephemeral tool-only turn on a router-capable Harness. */
  runIsolatedTurn(cwd: string, request: IsolatedTurnRequest): Promise<string>
  /** Open a warm, reusable isolated tool-only Router session with mid-turn steering support. */
  openPersistentRouterSession?(cwd: string, config: PersistentRouterSessionConfig, signal?: AbortSignal): Promise<PersistentRouterSessionHandle>
  /** Read current opt-in cost control settings, unified spend, quota pressure, and prompt cache TTL stats. */
  getCostControl?(): Promise<TogetherCostControlSnapshot>
  /** Evaluate abstract cost pressure & budget status for one concrete route `(harness, provider?, model?)`. */
  evaluateRouteCost?(query: {
    readonly harness: HarnessId
    readonly provider?: string
    readonly model?: string
  }): Promise<RouteCostEvaluation>
  /** Update cost control settings or reset spend / cache TTL statistics. */
  updateCostControl?(patch: CostControlPatch): Promise<TogetherCostControlSnapshot>
  /** Subscribe to cost control setting changes. */
  onCostControlChanged?(listener: () => void): () => void
  /** Estimate adaptive Prompt Cache TTL for one `(harness, provider, model)` triple. */
  getCacheTtl?(query: { readonly harness: HarnessId; readonly provider?: string; readonly model?: string }): CacheTtlEstimate
  /** Read all learned Prompt Cache TTL entries. */
  getCacheTtlSnapshot?(): readonly CacheTtlEntry[]
  /** Explicitly declare a plugin's owned DSH tools and prompt sections for unified sharing UI. */
  registerSharedBundle?(bundle: SharedBundleRegistration): () => void
  /** Mark a plugin's DSH tools as automatically shared to external harnesses while active. */
  registerAlwaysSharedTools?(tools: readonly string[], options?: AlwaysSharedToolsOptions): () => void
  /** Mark native DSH prompt section names as automatically shared while keeping per-session rendering. */
  registerAlwaysSharedPrompts?(names: readonly string[]): () => void
  /** Register per-tool approval classifiers honoring DSH permission modes without hardcoding in Together. */
  registerToolApprovalRules?(rules: readonly PluginToolApprovalRule[]): () => void
  /** Register a URI/path resolver for `dsh_open_file` (e.g. `remote://<device>/<path>`). */
  registerOpenFileResolver?(resolver: OpenFileResolver): () => void
  /** Send a hidden system-authored user prompt into an active DSH session (`visible`, `silent`, or `tool-card`). */
  sendHiddenPrompt?(agent: Agent, options: SyntheticPromptOptions): Promise<SyntheticTurnResult>
  /** Register per-turn prompt hooks (`appendUserSuffix` before model send, `afterTurn` same-turn continuation). */
  registerTurnHook?(hook: TurnPromptHook): () => void
  /** Treat any `(harness, model)` pair as a stateless or warm multi-turn LLM provider. */
  readonly responses?: TogetherResponsesApi
}

export interface CreateTogetherHostApiDeps {
  readonly ctx: Context
  readonly runtime: FederatedHarnessRuntime
  readonly catalog: HarnessCatalog
  readonly localHarnesses: () => Promise<readonly HarnessId[]>
  readonly dataRoot: string
  readonly quotaStore?: NativeQuotaStore
  readonly modelInsights: ReturnType<typeof createModelInsightStore>
  /** Subscribe to settings changes that alter Harness/model availability or runtime paths. */
  readonly onSettingsChanged?: (listener: () => void) => () => void
  /** Optional host cost control & cache TTL coordinator. */
  readonly costControl?: CostControlService
}

const ROUTER_HARNESS_IDS: readonly HarnessId[] = HARNESS_IDS.filter(isRouterHarness)

/**
 * Create the Host capability facade exposed as the Cordis `togetherHost` service.
 * @param deps - Internal Together runtime instances owned by the Host plugin.
 * @returns Frozen `TogetherHostApi` facade.
 */
export function createTogetherHostApi(deps: CreateTogetherHostApiDeps): TogetherHostApi {
  const { ctx, runtime, catalog, localHarnesses, dataRoot, quotaStore, modelInsights, onSettingsChanged, costControl } = deps
  const usageObserver: IsolatedUsageObserver | undefined = costControl
    ? {
      onSessionCreated: (sessionId) => costControl.markAutomatedSession(sessionId),
      onExternalUsage: (record) => costControl.recordUsage({ ...record, origin: 'automated' }),
    }
    : undefined

  const insights: TogetherHostInsightsApi = Object.freeze({
    metrics: MODEL_INSIGHT_METRICS,
    get: () => modelInsights.get(),
    index: indexModelInsights,
    match: matchModelInsight,
    blendedPrice,
    compareCosts: compareModelCosts,
    rankScores: rankModelScores,
  })

  return Object.freeze({
    apiVersion: 1 as const,
    pluginVersion: PLUGIN_VERSION,
    capabilities: TOGETHER_HOST_CAPABILITIES,
    isExternalToolTurn: (agent: Agent) => runtime.isExternalToolTurn(agent),
    dataRoot,
    projectNotesFile: (cwd: string) => projectNotesFile(dataRoot, cwd),
    harnessIds: HARNESS_IDS,
    routerHarnessIds: ROUTER_HARNESS_IDS,
    listLocalHarnesses: () => localHarnesses(),
    isHarnessAvailable: (harness: HarnessId, detected?: readonly HarnessId[]) => {
      const settings = detected === undefined
        ? readRemoteBridgeSettings()
        : { ...readRemoteBridgeSettings(), detectedHarnesses: detected }
      return harnessAvailable(settings, harness)
    },
    isModelAvailable: (harness: HarnessId, modelId: string) =>
      modelAvailable(readRemoteBridgeSettings(), harness, modelId),
    supportsWorkerPlan: (harness: HarnessId) => runtime.supportsWorkerPlan(harness),
    getExternalModels: (harness: HarnessId): TogetherExternalModelCatalog | undefined => {
      if (!isExternalHarness(harness)) return undefined
      const info = runtime.provider(harness)?.info
      if (!info) return undefined
      const models = catalog.peek(harness)?.models ?? info.models
      return {
        ...(info.defaultModel !== undefined ? { defaultModel: info.defaultModel } : {}),
        ...(info.name !== undefined ? { name: info.name } : {}),
        models,
      }
    },
    restoreExternalCatalog: async (harness: HarnessId) => {
      if (!isExternalHarness(harness)) return
      await catalog.restoreCached(harness).catch(() => undefined)
    },
    onExternalCatalogChanged: (listener: () => void) => {
      const offCatalog = catalog.onChange(listener)
      const offSettings = onSettingsChanged?.(listener)
      return () => { offCatalog(); offSettings?.() }
    },
    loadQuota: async (harness: HarnessId) => {
      if (!quotaStore || !isExternalHarness(harness)) return undefined
      return quotaStore.slot(harness).load().catch(() => undefined)
    },
    insights,
    selectWorkerSession: async (agent: Agent, options: TogetherWorkerSelectionOptions) => {
      const mode = options.plan ? 'plan' : 'default'
      if (options.harness === 'dsh') {
        if (!options.model || !options.provider) throw new Error('Missing native selection')
        if (options.plan && !agent.ctx.get('planMode')) throw new Error('DSH plan mode requires the plan-mode plugin. Choose a plan-capable Harness.')
        // The public controller's selectModel also saves a global new-chat default.
        selectMemberModel(agent, {
          provider: options.provider,
          model: options.model,
          ...(options.effort ? { reasoningEffort: ReasoningEffortId(options.effort) } : {}),
        })
      }
      const external = options.harness !== 'dsh'
      const selected = await runtime.select(
        agent,
        options.harness,
        mode,
        options.model,
        options.model === undefined,
        external ? options.effort : undefined,
        external && !options.effort,
      )
      if (external && options.effort && selected.selected.effort !== options.effort) {
        throw new Error('Worker effort unavailable')
      }
      if (options.plan && selected.selected.mode !== 'plan') {
        throw new Error('Planning mode unavailable')
      }
      costControl?.markAutomatedSession(agent.session.id)
    },
    getSessionSelection: async (agent: Agent) => {
      const selected = await runtime.sessionSelection(agent)
      return {
        harness: selected.harness,
        ...(selected.model !== undefined ? { model: selected.model } : {}),
        ...(selected.effort !== undefined ? { effort: selected.effort } : {}),
        ...(selected.mode !== undefined ? { mode: selected.mode } : {}),
      }
    },
    withEphemeralEffort: <T>(session: Agent['session'], run: () => Promise<T>) =>
      runtime.withEphemeralEffort(session, run),
    runIsolatedTurn: (cwd: string, request: IsolatedTurnRequest) =>
      runIsolatedTurn(ctx, runtime, cwd, request, usageObserver),
    openPersistentRouterSession: (cwd: string, config: PersistentRouterSessionConfig, signal?: AbortSignal) =>
      openPersistentRouterSession(ctx, runtime, cwd, config, signal, usageObserver),
    registerSharedBundle: (bundle: SharedBundleRegistration) => runtime.registerSharedBundle(bundle),
    registerAlwaysSharedTools: (tools: readonly string[], options?: AlwaysSharedToolsOptions) =>
      runtime.registerAlwaysSharedTools(tools, options),
    registerAlwaysSharedPrompts: (names: readonly string[]) => runtime.registerAlwaysSharedPrompts(names),
    registerToolApprovalRules: (rules: readonly PluginToolApprovalRule[]) =>
      runtime.registerToolApprovalRules(rules),
    registerOpenFileResolver: (resolver: OpenFileResolver) => runtime.registerOpenFileResolver(resolver),
    sendHiddenPrompt: (agent: Agent, options: SyntheticPromptOptions) => runtime.sendHiddenPrompt(agent, options),
    registerTurnHook: (hook: TurnPromptHook) => runtime.registerTurnHook(hook),
    responses: createTogetherResponsesApi(ctx, runtime, dataRoot, usageObserver),
    ...(costControl ? {
      getCostControl: () => costControl.getSnapshot(),
      evaluateRouteCost: (query: { readonly harness: HarnessId; readonly provider?: string; readonly model?: string }) =>
        costControl.evaluateRouteCost(query),
      updateCostControl: (patch: CostControlPatch) => costControl.update(patch),
      onCostControlChanged: (listener: () => void) => costControl.onChanged(listener),
      getCacheTtl: (query: { readonly harness: HarnessId; readonly provider?: string; readonly model?: string }) =>
        costControl.getCacheTtl(query),
      getCacheTtlSnapshot: () => costControl.getCacheTtlSnapshot(),
    } : {}),
  })
}
