import { createDownloadNetwork } from './public-download.ts'
import { CliInstaller } from './cli-install.ts'
import { checkPluginUpdate, fetchPluginReleaseCatalog } from './plugin-update.ts'
import { createSuiteUpdateChecker } from './auto-update-checker.ts'
import { diagnoseProfileRemoval, exemptProfileReleaseAgeBlockers, resolveActiveProfileDir } from './profile-release-age.ts'
import { installedCliVersion, verifyCli } from './cli-verify.ts'
import type { CliHarnessId } from './cli-install-contract.ts'
import { HARNESS_IDS, isAcpHarness } from './harness-ids.ts'
/**
 * Installable DSH Bundle that routes complete turns through Codex or Claude Code.
 * @module dsh-together
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'

/** Injected approval-rejection notices carry their own durable source kind. */
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'federated-harness': { kind: 'federated-harness' } & ContextFormed
  }
}
import type {} from '@deepseek-ai/dsh-typert-registry'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import z from '@deepseek-ai/schemastery'
import { deliverProductApprovalError, isDshToolApproval, productReviewFields } from './approval-origin.ts'
import { installHarnessModels, isHarnessModelsTool } from './harness-models.ts'
import { HarnessCatalog } from './catalog.ts'
import type { AcpHarnessId, RuntimePathHarnessId } from './harness-ids.ts'
import { AcpManagedProvider, ANTIGRAVITY_ACP, COPILOT_ACP, CURSOR_ACP, GROK_ACP, KIMI_ACP, OPENCODE_ACP, acpProviderInfo, type AcpProviderConfig } from './providers/acp.ts'
import type { ExternalHarnessId, HarnessId, HarnessMode, HarnessModelInfo, HarnessProvider, NewConversationDefaults } from './contracts.ts'
import { ClaudeManagedProvider, claudeProviderInfo, type ClaudeProviderConfig } from './providers/claude.ts'
import { CODEX_COMPAT_VERSION, type CodexLaunchMode } from './providers/codex-launch.ts'
import { CodexManagedProvider, codexProviderInfo, resolveCodexHome, type CodexProviderConfig } from './providers/codex.ts'
import { DEFAULT_ZCODE_QUOTA_TIMEOUT_MS, type ZcodeQuotaConfig } from './providers/zcode-quota.ts'
import { NativeQuotaStore } from './native-quota-store.ts'
import { ZcodeManagedProvider, probeZcodeLaunch, zcodeProviderInfo, type ZcodeProviderConfig } from './providers/zcode.ts'
import { DEFAULT_HANDOFF_LIMITS, type HandoffLimits, type HandoffMode } from './handoff-v2.ts'
import { materializeNotesSkill, materializeUnifiedSkill, materializeTeamSkill } from './federated-mcp.ts'
import {
  installSessionCreate,
  resolveSessionCreatePolicy,
  type SessionCreateConfig,
  type SessionCreatePolicy,
} from './session-create.ts'
import { installLightweightSessionReferences } from './session-mentions.ts'
import { sessionQueryDefinition } from './session-query-tool.ts'
import { TogetherSessionSearchIndex } from './session-search-index.ts'
import { isSessionSearchEnabled } from './session-search-config.ts'
import { isIsolatedTool } from './isolated-session.ts'
import { registerNativeNotesTools } from './native-notes-tools.ts'
import { federatedRoot } from './notes-paths.ts'
import { installFederatedHarnessProjection } from './projection.ts'
import { discoverLocalHarnesses } from './local-harnesses.ts'
import { runtimePathExists } from './runtime-paths.ts'
import { readRemoteBridgeSettings, readSavedClaudeRuntime, readSavedRuntimePaths, seedSelectionFrom } from './remote-bridge.ts'
import { TOGETHER_USER_SECTION_NAME, systemPromptFor } from './system-prompts.ts'
import { createDshPromptSectionController } from './dsh-prompt-sections.ts'
import { FederatedHarnessCatalogService, TYPERT_MANIFEST, type LoadedHarnessPolicy } from './remote.ts'
import { FederatedHarnessRuntime } from './runtime.ts'
import {
  AutoApproveReviewer, AutoApproveSettingsStore, autoApproveAuditPath, autoApproveAuditSink, DEFAULT_REVIEW_CACHE_SESSIONS,
} from './auto-approve.ts'
import { ToolSummaryService, ToolSummarySettingsStore } from './tool-summary.ts'
import { ToolSummaryStore, toolSummaryDbPath } from './tool-summary-store.ts'
import { createTogetherHostApi } from './together-host-api.ts'
import { createCostControlService } from './cost-service.ts'
export {
  COST_CONTROL_ROUTE,
  type ApiSpendEvaluation,
  type ApiSpendPolicy,
  type BillingMode,
  type CacheTtlEntry,
  type CostControlPatch,
  type CostControlSettings,
  type CostPressure,
  type EffectiveBillingMode,
  type HarnessCostPolicy,
  type HarnessCostStatus,
  type ModelPriceOverride,
  type OfficialQuotaEvaluation,
  type OfficialQuotaPolicy,
  type SpendLimits,
  type SpendTotals,
  type TogetherCostControlSnapshot,
} from './cost-control.ts'
export { type CacheTtlEstimate } from './cache-ttl-estimator.ts'
export {
  createTogetherHostApi,
  type CreateTogetherHostApiDeps,
  type TogetherExternalModelCatalog,
  type TogetherHostApi,
  type TogetherHostInsightsApi,
  type TogetherSessionSelection,
  type TogetherWorkerSelectionOptions,
} from './together-host-api.ts'
export {
  isSyntheticToolAllowed,
  normalizeSyntheticToolName,
  syntheticToolPolicyGuardrail,
  type AfterTurnContext,
  type HarnessResponseRequest,
  type HarnessResponseResult,
  type HarnessResponseSession,
  type HarnessResponseSessionConfig,
  type HarnessResponseSessionSendRequest,
  type SyntheticPromptOptions,
  type SyntheticPromptPresentation,
  type SyntheticToolPolicy,
  type SyntheticTurnResult,
  type TogetherResponsesApi,
  type TurnPromptHook,
  type TurnSuffixContext,
} from './synthetic-prompts.ts'
export {
  SyntheticToolProjector,
  type SyntheticProjectorSummary,
  type SyntheticToolCardPresentation,
} from './synthetic-projector.ts'
export { createTogetherResponsesApi } from './responses-api.ts'
import { resolveCompanionCapabilities, resolveToolBundleHints, type SharedBundleRegistration } from './plugin-bundles.ts'
export type { SharedBundleRegistration }
export {
  SHARED_CAPABILITIES_CATALOG_ROUTE,
  type CapabilityAttributionSource,
  type CapabilityBundleKind,
  type SharedBundlePrompt,
  type SharedBundleTool,
  type SharedCapabilitiesCatalog,
  type SharedCapabilityBundle,
} from './plugin-bundles-contract.ts'
export {
  isIsolatedAgent,
  isIsolatedTool,
  runIsolatedTurn,
  type IsolatedTurnRequest,
} from './isolated-session.ts'
import { registerControlRoutes } from './control-routes.ts'
import { createModelInsightStore, DEFAULT_MODEL_INSIGHTS_REFRESH_HOURS, MODEL_INSIGHTS_MIN_REFRESH_HOURS } from './model-insight-store.ts'
import { DEFAULT_GATED_TOOL_PREFIXES, actionText, gatedTool, isEffectfulTool, isInheritedDefinition, requiresHostToolReview } from './tool-gate.ts'
import { formatApprovalReason } from './approval-copy.ts'
import { scopeChainOf } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-tools'
import { registerWorkflowSkills } from './managed-skills.ts'
import {
  DEFAULT_AUTO_APPROVE_PRESETS,
  permissionDefaultsFrom, permissionPresetReaderFrom, readPermission, type ServiceLookup,
} from './permissions.ts'
import { DEFAULT_HANDOFF_ROOT, readPersistedSelection } from './state.ts'
import { ConfiguredMembers, DEFAULT_TEAM_LIMITS, type TeamLimits } from './team-runtime.ts'

export type * from './contracts.ts'
export { ConfiguredMembers } from './team-runtime.ts'
export { TeamHarnessAdapter } from './team-adapter.ts'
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
export {
  FederatedHarnessRuntime,
  type AlwaysSharedToolsOptions,
  type ExtensionPrompt,
  type FederatedHarnessRuntimeConfig,
  type OpenFileResolveContext,
  type OpenFileResolver,
  type PluginToolApprovalContext,
  type PluginToolApprovalDecision,
  type PluginToolApprovalRule,
} from './runtime.ts'
export {
  DEFAULT_HANDOFF_ROOT,
  FederatedStateStore,
  parseFederatedState,
  readPersistedSelection,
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

export const name = 'dsh-harness-together'

/** Tools that reach the network on a route without a sandbox. */
const NETWORK_TOOLS: readonly string[] = ['web_fetch', 'web_search']

const DEFAULT_MAX_HISTORY_MESSAGES = 200
const DEFAULT_DISPOSE_GRACE_MS = 3_000
/**
 * How long a Codex app-server may stay silent mid-turn before DSH reads the
 * turn record. A quiet app-server is normal while a native tool runs, so the
 * read is a catch-up that also proves the stream is still alive.
 */
const DEFAULT_CODEX_STALL_MS = 60_000
/** Record reads that fail in a row before the Codex stream counts as lost. */
const DEFAULT_CODEX_STREAM_ATTEMPTS = 3
/** How long a reconnected app-server follows a turn record before giving up. */
const DEFAULT_CODEX_RECOVER_DEADLINE_MS = 600_000
/** Wait between record reads while following a reconnected turn. */
const DEFAULT_CODEX_RECOVER_POLL_MS = 1_000
/** Codex adapter configuration. */
export interface CodexConfig {
  /** Whether this profile exposes Codex as a selectable Harness. */
  readonly enabled?: boolean
  /** Select the Host CLI or the bundled compatibility distribution. */
  readonly launchMode?: CodexLaunchMode
  /** Absolute Host path to the CLI in system mode. */
  readonly binaryPath?: string
  /** Deadline for the CLI version command, in milliseconds. */
  readonly versionProbeTimeoutMs?: number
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
  /**
   * How long the Codex app-server may stay silent mid-turn before DSH consults
   * the turn record, in milliseconds. Defaults to 60000.
   */
  readonly stallMs?: number
  /**
   * Failed record reads in a row that mean the stream is gone rather than
   * quiet, after which the turn reconnects. Defaults to 3.
   */
  readonly streamAttempts?: number
  /**
   * How long a reconnected app-server may follow one turn record before the
   * turn reports the stream as lost, in milliseconds. Defaults to 600000.
   */
  readonly recoverDeadlineMs?: number
  /**
   * Wait between turn-record reads while reconnecting, in milliseconds.
   * Defaults to 1000.
   */
  readonly recoverPollMs?: number
  /** Grace between managed process termination tiers. */
  readonly disposeGraceMs?: number
}

/** Claude Code adapter configuration. */
export interface ClaudeConfig {
  /** Claude Code capability profiles mapped to their actual gateway model IDs. */
  readonly modelOverrides?: Record<string, string>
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

/** ZCode adapter configuration. */
export interface ZcodeConfig {
  /** Whether this profile exposes ZCode as a selectable Harness. */
  readonly enabled?: boolean
  /**
   * Models displayed by the DSH Harness selector when the product's endpoint
   * registry is unreadable. ZCode picks the model it runs at the account
   * level, so these rows are advisory labels only.
   */
  readonly models?: HarnessModelInfo[]
  /** Explicit environment values added after DSH credential scrubbing. */
  readonly env?: Record<string, string>
  /** Absolute path of the bundled `zcode.cjs`; defaults probe the installed app. */
  readonly binary?: string
  /** Root of the ZCode installation; defaults to `~/.zcode` (or `ZCODE_HOME`). */
  readonly home?: string
  /** ZCode session database, when it is not under the installation root. */
  readonly dbPath?: string
  /** Override automatic personal GLM Coding Plan lookup or disable it explicitly. */
  readonly codingPlanQuota?: false | (Omit<ZcodeQuotaConfig, 'timeoutMs'> & { readonly timeoutMs?: number })
  /** Grace between managed process termination tiers. */
  readonly disposeGraceMs?: number
}

/** Deployment configuration for Session routing and both product adapters. */
export interface Config {
  /** Resolve canonical session mentions to ids and a retrieval hint instead of a snapshot. */
  readonly lightweightSessionReferences?: boolean
  /** Policy for the model-facing `create_session` tool that opens an independent Session. */
  readonly sessionCreate?: SessionCreateConfig
  /** Deployment limits for configured official member children. */
  readonly team?: Partial<TeamLimits>
  /** Unified Harness and mode defaults for Sessions created without sidecar state. */
  readonly newConversation?: Partial<NewConversationDefaults>
  /** Legacy alias for `newConversation.harness`. */
  readonly defaultHarness?: HarnessId
  /** Legacy alias for `newConversation.mode`. */
  readonly defaultMode?: HarnessMode
  /** Absolute or workspace-relative directory that owns handoff sidecars. */
  readonly handoffRoot?: string
  /** Maximum prior DSH messages copied into one handoff document. */
  readonly maxHistoryMessages?: number
  /** Legacy setting; model catalogs now refresh on demand. */
  readonly modelProbeTtlMs?: number
  /** Probe enabled non-ACP catalogs during plugin load; ACP probes on demand. */
  readonly modelProbeWarmup?: boolean
  /** Hours between model database update attempts, or false for bundled/local data only. */
  readonly modelInsightsRefreshHours?: number | false
  /** Deadline for staging and verifying a requested CLI install, or false to disable installation. */
  readonly cliInstallTimeoutMs?: number | false
  /** Maximum wait for transfer progress on a single download request. */
  readonly cliDownloadIdleMs?: number
  /** Concurrent requests for ranges of a digest-pinned file. */
  readonly cliDownloadParallelism?: number
  /** Deadline for a user-requested plugin release check, including its response body. */
  readonly pluginUpdateTimeoutMs?: number
  /**
   * Permission presets whose approvals the plugin's own reviewer answers.
   * Defaults to `auto-approve`.
   */
  readonly autoApprovePresets?: string[]
  /** Maximum recently active approval histories kept in the Host. */
  readonly reviewCacheSessions?: number
  /**
   * Tool-name prefixes that ask DSH before they run, so a DSH-registered MCP
   * tool reaches the same approval chain as an external Harness call.
   * Defaults to `mcp__`.
   */
  readonly gatedToolPrefixes?: string[]
  /**
   * Whether proactive review also covers otherwise allowed native DSH tools
   * with side effects, such as bash and write. Defaults to true. Disabling
   * it does not waive approval for unclassified tools.
   */
  readonly reviewNativeTools?: boolean
  /**
   * Whether a sandboxed turn may reach the network without asking.
   * Defaults to false: every route asks DSH before a network call.
   */
  readonly network?: boolean
  /**
   * Handoff strategy and bounds. `mode` picks the envelope carrier
   * (`auto` walks notes → summary → digest); the numeric fields bound every
   * carrier so a handoff cannot grow or stall with conversation length.
   */
  readonly handoff?: {
    readonly mode?: HandoffMode
    readonly summaryBudgetTokens?: number
    readonly summaryTurnTimeoutMs?: number
    readonly notesFreshnessMs?: number
    readonly transcriptTailKiB?: number
    readonly envelopeCapKiB?: number
    /** Materialize the unified handoff skill into each harness's skills directory. */
    readonly injectUnifiedSkill?: boolean
    /** Materialize the notes skill (dsh_notes_* usage) into each harness's skills directory. */
    readonly injectNotesSkill?: boolean
  }
  /** Codex product settings. */
  readonly codex?: CodexConfig
  /** Claude Code product settings. */
  readonly claude?: ClaudeConfig
  /** ZCode product settings. */
  readonly zcode?: ZcodeConfig
  readonly copilot?: AcpConfig
  readonly opencode?: AcpConfig
  readonly antigravity?: AcpConfig
  readonly cursor?: AcpConfig
  readonly grok?: AcpConfig
  readonly kimi?: AcpConfig
}

const DEFAULT_CODEX_VERSION_PROBE_TIMEOUT_MS = 5_000

const codexSchema: z<CodexConfig> = z.object({
  enabled: z.boolean().default(true),
  launchMode: z.union(['system', 'bundled'] as const).default('system'),
  binaryPath: z.string().min(1),
  versionProbeTimeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_CODEX_VERSION_PROBE_TIMEOUT_MS),
  model: z.string().min(1),
  effort: z.string().min(1),
  models: z.array(z.object({ id: z.string().min(1), name: z.string().min(1), description: z.string().min(1) })).default([]),
  env: z.dict(z.string()).default({}),
  home: z.string().min(1),
  attachedOwner: z.boolean().default(true),
  stallMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_CODEX_STALL_MS),
  streamAttempts: z.number().step(1).min(1).max(100).default(DEFAULT_CODEX_STREAM_ATTEMPTS),
  recoverDeadlineMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_CODEX_RECOVER_DEADLINE_MS),
  recoverPollMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_CODEX_RECOVER_POLL_MS),
  disposeGraceMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_DISPOSE_GRACE_MS),
})

const claudeSchema: z<ClaudeConfig> = z.object({
  modelOverrides: z.dict(z.string().min(1)),
  enabled: z.boolean().default(true),
  model: z.string().min(1),
  effort: z.string().min(1),
  models: z.array(z.object({ id: z.string().min(1), name: z.string().min(1), description: z.string().min(1) })).default([]),
  env: z.dict(z.string()).default({}),
  disposeGraceMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_DISPOSE_GRACE_MS),
})

interface AcpConfig {
  readonly enabled?: boolean
  readonly binaryPath?: string
  readonly model?: string
  readonly models?: HarnessModelInfo[]
  readonly env?: Record<string, string>
  readonly startupTimeoutMs?: number
  readonly commandDiscoveryTimeoutMs?: number
  readonly steerCancelTimeoutMs?: number
  readonly quotaWarmupMs?: number
  readonly disposeGraceMs?: number
}

const ACP_BY_ID = { copilot: COPILOT_ACP, opencode: OPENCODE_ACP, antigravity: ANTIGRAVITY_ACP, cursor: CURSOR_ACP, grok: GROK_ACP, kimi: KIMI_ACP } as const
const ACP_PRODUCTS = Object.values(ACP_BY_ID)
const DEFAULT_ACP_STARTUP_TIMEOUT_MS = 15_000
const DEFAULT_KIMI_STARTUP_TIMEOUT_MS = 45_000
const DEFAULT_ACP_COMMAND_DISCOVERY_TIMEOUT_MS = 1_500
const DEFAULT_ACP_STEER_CANCEL_TIMEOUT_MS = 10_000
const DEFAULT_CURSOR_QUOTA_WARMUP_MS = 5_000

function acpStartupTimeout(id: AcpHarnessId) {
  return id === 'kimi' ? DEFAULT_KIMI_STARTUP_TIMEOUT_MS : DEFAULT_ACP_STARTUP_TIMEOUT_MS
}

function resolveAcpConfig(id: AcpHarnessId, config: AcpConfig | undefined): { readonly enabled: boolean; readonly provider: AcpProviderConfig } {
  return { enabled: config?.enabled ?? true, provider: {
    models: config?.models ?? [], env: config?.env ?? {},
    startupTimeoutMs: config?.startupTimeoutMs ?? acpStartupTimeout(id),
    commandDiscoveryTimeoutMs: config?.commandDiscoveryTimeoutMs ?? DEFAULT_ACP_COMMAND_DISCOVERY_TIMEOUT_MS,
    steerCancelTimeoutMs: config?.steerCancelTimeoutMs ?? DEFAULT_ACP_STEER_CANCEL_TIMEOUT_MS,
    quotaWarmupMs: config?.quotaWarmupMs ?? DEFAULT_CURSOR_QUOTA_WARMUP_MS,
    disposeGraceMs: config?.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS,
    ...(config?.binaryPath === undefined ? {} : { binaryPath: config.binaryPath }),
    ...(config?.model === undefined ? {} : { model: config.model }),
  } }
}

const acpSchema = (id: AcpHarnessId): z<AcpConfig> => z.object({
  enabled: z.boolean().default(true),
  binaryPath: z.string().min(1),
  model: z.string().min(1),
  models: z.array(z.object({ id: z.string().min(1), name: z.string().min(1), description: z.string().min(1) })).default([]),
  env: z.dict(z.string()).default({}),
  startupTimeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(acpStartupTimeout(id)),
  commandDiscoveryTimeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_ACP_COMMAND_DISCOVERY_TIMEOUT_MS),
  steerCancelTimeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_ACP_STEER_CANCEL_TIMEOUT_MS),
  ...(id === 'cursor' ? { quotaWarmupMs: z.number().step(1).min(0).max(MAX_TIMER_DELAY_MS).default(DEFAULT_CURSOR_QUOTA_WARMUP_MS) } : {}),
  disposeGraceMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_DISPOSE_GRACE_MS),
})


const zcodeSchema: z<ZcodeConfig> = z.object({
  enabled: z.boolean().default(true),
  models: z.array(z.object({ id: z.string().min(1), name: z.string().min(1), description: z.string().min(1) })).default([]),
  env: z.dict(z.string()).default({}),
  binary: z.string().min(1),
  home: z.string().min(1),
  dbPath: z.string().min(1),
  codingPlanQuota: z.union([z.const(false), z.object({
    platform: z.union(['zai', 'bigmodel'] as const).required(),
    apiKeyEnv: z.string().pattern(/^DSH_[A-Z0-9_]+_KEY$/u).required(),
    timeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_ZCODE_QUOTA_TIMEOUT_MS),
  })]),
  disposeGraceMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_DISPOSE_GRACE_MS),
})

export const Config: z<Config> = z.object({
  lightweightSessionReferences: z.boolean().default(true),
  sessionCreate: z.object({
    enabled: z.boolean().default(true),
    requireUserAuthorization: z.boolean().default(true),
    allowSubagentSenders: z.boolean().default(false),
    inheritPermissionPreset: z.boolean().default(true),
    maxTaskChars: z.number().step(1).min(1).max(1_000_000).default(24_000),
  }),
  team: z.object({
    maxDepth: z.number().step(1).min(1).max(16).default(DEFAULT_TEAM_LIMITS.maxDepth),
    outputPageChars: z.number().step(1).min(256).max(65536).default(DEFAULT_TEAM_LIMITS.outputPageChars),
    catalogPageSize: z.number().step(1).min(1).max(128).default(DEFAULT_TEAM_LIMITS.catalogPageSize),
  }),
  newConversation: z.object({
    harness: z.union(HARNESS_IDS),
    mode: z.union(['default', 'plan'] as const),
  }),
  defaultHarness: z.union(HARNESS_IDS).default('dsh'),
  defaultMode: z.union(['default', 'plan'] as const).default('default'),
  handoffRoot: z.string().min(1).default(DEFAULT_HANDOFF_ROOT),
  maxHistoryMessages: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER)
    .default(DEFAULT_MAX_HISTORY_MESSAGES),
  modelProbeTtlMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS),
  modelProbeWarmup: z.boolean().default(false),
  modelInsightsRefreshHours: z.union([z.number().step(1).min(MODEL_INSIGHTS_MIN_REFRESH_HOURS)
    .max(720), z.const(false)]),
  cliInstallTimeoutMs: z.union([z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS), z.const(false)]),
  cliDownloadIdleMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS),
  cliDownloadParallelism: z.number().step(1).min(1).max(8),
  pluginUpdateTimeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS),
  reviewCacheSessions: z.number().step(1).min(1).default(DEFAULT_REVIEW_CACHE_SESSIONS),
  autoApprovePresets: z.array(z.string().min(1)).default([...DEFAULT_AUTO_APPROVE_PRESETS]),
  gatedToolPrefixes: z.array(z.string().min(1)).default([...DEFAULT_GATED_TOOL_PREFIXES]),
  reviewNativeTools: z.boolean().default(true),
  network: z.boolean().default(false),
  handoff: z.object({
    mode: z.union(['auto', 'summary', 'notes', 'minimal'] as const),
    summaryBudgetTokens: z.number().step(1).min(256).max(65536),
    summaryTurnTimeoutMs: z.number().step(1).min(1000).max(MAX_TIMER_DELAY_MS),
    notesFreshnessMs: z.number().step(1).min(1000).max(MAX_TIMER_DELAY_MS),
    transcriptTailKiB: z.number().step(1).min(16).max(4096),
    envelopeCapKiB: z.number().step(1).min(32).max(2048),
    injectUnifiedSkill: z.boolean(),
    injectNotesSkill: z.boolean(),
  }),
  codex: codexSchema,
  claude: claudeSchema,
  zcode: zcodeSchema,
  copilot: acpSchema('copilot'),
  opencode: acpSchema('opencode'),
  antigravity: acpSchema('antigravity'),
  cursor: acpSchema('cursor'),
  grok: acpSchema('grok'),
  kimi: acpSchema('kimi'),
})

interface ResolvedConfig {
  readonly lightweightSessionReferences: boolean
  readonly sessionCreate: SessionCreatePolicy
  readonly newConversationDefaults: NewConversationDefaults
  readonly handoffRoot: string
  readonly maxHistoryMessages: number
  readonly modelProbeWarmup: boolean
  readonly modelInsightsRefreshHours: number | false
  readonly cliInstallTimeoutMs: number | false
  readonly cliDownloadIdleMs: number
  readonly cliDownloadParallelism: number
  readonly pluginUpdateTimeoutMs: number
  readonly reviewCacheSessions: number
  readonly autoApprovePresets: readonly string[]
  readonly gatedToolPrefixes: readonly string[]
  readonly reviewNativeTools: boolean
  readonly network: boolean
  readonly handoff: {
    readonly mode: HandoffMode
    readonly limits: HandoffLimits
    readonly injectUnifiedSkill: boolean
    readonly injectNotesSkill: boolean
  }
  readonly codex: { readonly enabled: boolean; readonly provider: CodexProviderConfig }
  readonly claude: { readonly enabled: boolean; readonly provider: ClaudeProviderConfig }
  readonly zcode: { readonly enabled: boolean; readonly provider: ZcodeProviderConfig }
  readonly acp: Readonly<Record<AcpHarnessId, { readonly enabled: boolean; readonly provider: AcpProviderConfig }>>
}

function resolveConfig(config: Config): ResolvedConfig {
  const codex = config.codex
  const claude = config.claude
  const zcode = config.zcode
  const newConversationDefaults: NewConversationDefaults = {
    harness: config.newConversation?.harness ?? config.defaultHarness ?? 'dsh',
    mode: config.newConversation?.mode ?? config.defaultMode ?? 'default',
  }
  return {
    lightweightSessionReferences: config.lightweightSessionReferences ?? true,
    sessionCreate: resolveSessionCreatePolicy(config.sessionCreate),
    newConversationDefaults,
    handoffRoot: config.handoffRoot ?? DEFAULT_HANDOFF_ROOT,
    maxHistoryMessages: config.maxHistoryMessages ?? DEFAULT_MAX_HISTORY_MESSAGES,
    modelProbeWarmup: config.modelProbeWarmup ?? false,
    modelInsightsRefreshHours: config.modelInsightsRefreshHours ?? DEFAULT_MODEL_INSIGHTS_REFRESH_HOURS,
    cliInstallTimeoutMs: config.cliInstallTimeoutMs ?? 20 * 60_000,
    cliDownloadIdleMs: config.cliDownloadIdleMs ?? 20_000,
    cliDownloadParallelism: config.cliDownloadParallelism ?? 6,
    pluginUpdateTimeoutMs: config.pluginUpdateTimeoutMs ?? 15_000,
    reviewCacheSessions: config.reviewCacheSessions ?? DEFAULT_REVIEW_CACHE_SESSIONS,
    autoApprovePresets: config.autoApprovePresets ?? DEFAULT_AUTO_APPROVE_PRESETS,
    gatedToolPrefixes: config.gatedToolPrefixes ?? DEFAULT_GATED_TOOL_PREFIXES,
    reviewNativeTools: config.reviewNativeTools ?? true,
    network: config.network ?? false,
    handoff: {
      mode: config.handoff?.mode ?? 'auto',
      limits: {
        summaryBudgetTokens: Math.min(
          config.handoff?.summaryBudgetTokens ?? DEFAULT_HANDOFF_LIMITS.summaryBudgetTokens,
          DEFAULT_HANDOFF_LIMITS.summaryBudgetTokens,
        ),
        summaryTurnTimeoutMs: config.handoff?.summaryTurnTimeoutMs ?? DEFAULT_HANDOFF_LIMITS.summaryTurnTimeoutMs,
        notesFreshnessMs: config.handoff?.notesFreshnessMs ?? DEFAULT_HANDOFF_LIMITS.notesFreshnessMs,
        transcriptTailKiB: config.handoff?.transcriptTailKiB ?? DEFAULT_HANDOFF_LIMITS.transcriptTailKiB,
        envelopeCapKiB: config.handoff?.envelopeCapKiB ?? DEFAULT_HANDOFF_LIMITS.envelopeCapKiB,
      },
      injectUnifiedSkill: config.handoff?.injectUnifiedSkill ?? false,
      injectNotesSkill: config.handoff?.injectNotesSkill ?? true,
    },
    codex: {
      enabled: codex?.enabled ?? true,
      provider: {
        launchMode: codex?.launchMode ?? 'system',
        ...(codex?.binaryPath === undefined ? {} : { binaryPath: codex.binaryPath }),
        versionProbeTimeoutMs: codex?.versionProbeTimeoutMs ?? DEFAULT_CODEX_VERSION_PROBE_TIMEOUT_MS,
        models: codex?.models ?? [],
        env: codex?.env ?? {},
        ...(codex?.home === undefined ? {} : { home: codex.home }),
        attachedOwner: codex?.attachedOwner ?? true,
        stallMs: codex?.stallMs ?? DEFAULT_CODEX_STALL_MS,
        streamAttempts: codex?.streamAttempts ?? DEFAULT_CODEX_STREAM_ATTEMPTS,
        recoverDeadlineMs: codex?.recoverDeadlineMs ?? DEFAULT_CODEX_RECOVER_DEADLINE_MS,
        recoverPollMs: codex?.recoverPollMs ?? DEFAULT_CODEX_RECOVER_POLL_MS,
        disposeGraceMs: codex?.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS,
        ...(codex?.model === undefined ? {} : { model: codex.model }),
        ...(codex?.effort === undefined ? {} : { effort: codex.effort }),
      },
    },
    claude: {
      enabled: claude?.enabled ?? true,
      provider: {
        ...(claude?.modelOverrides === undefined ? {} : { modelOverrides: claude.modelOverrides }),
        models: claude?.models ?? [],
        env: claude?.env ?? {},
        disposeGraceMs: claude?.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS,
        ...(claude?.model === undefined ? {} : { model: claude.model }),
        ...(claude?.effort === undefined ? {} : { effort: claude.effort }),
      },
    },
    acp: {
      copilot: resolveAcpConfig('copilot', config.copilot), opencode: resolveAcpConfig('opencode', config.opencode),
      antigravity: resolveAcpConfig('antigravity', config.antigravity), cursor: resolveAcpConfig('cursor', config.cursor), grok: resolveAcpConfig('grok', config.grok),
      kimi: resolveAcpConfig('kimi', config.kimi),
    },
    zcode: {
      enabled: zcode?.enabled ?? true,
      provider: {
        models: zcode?.models ?? [],
        env: zcode?.env ?? {},
        disposeGraceMs: zcode?.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS,
        ...(zcode?.binary === undefined ? {} : { binary: zcode.binary }),
        ...(zcode?.home === undefined ? {} : { home: zcode.home }),
        ...(zcode?.dbPath === undefined ? {} : { dbPath: zcode.dbPath }),
        ...(zcode?.codingPlanQuota === undefined ? {} : { codingPlanQuota: zcode.codingPlanQuota === false ? false : {
          ...zcode.codingPlanQuota,
          timeoutMs: zcode.codingPlanQuota.timeoutMs ?? DEFAULT_ZCODE_QUOTA_TIMEOUT_MS,
        } }),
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
  const canSetRuntimePath = (id: RuntimePathHarnessId): boolean => {
    if (id === 'codex') return resolved.codex.enabled && resolved.codex.provider.launchMode === 'system' && resolved.codex.provider.binaryPath === undefined
    if (id === 'zcode') return resolved.zcode.enabled && resolved.zcode.provider.binary === undefined
    return resolved.acp[id].enabled && resolved.acp[id].provider.binaryPath === undefined
  }
  const compatibility = resolved.codex.enabled && resolved.codex.provider.launchMode === 'bundled' && resolved.codex.provider.binaryPath === undefined
  const userPath = (id: RuntimePathHarnessId) => canSetRuntimePath(id) ? readSavedRuntimePaths()[id] : undefined
  const pathPolicy = (id: RuntimePathHarnessId): Pick<LoadedHarnessPolicy, 'runtimePathEditable' | 'appliedRuntimePath' | 'cliInstallEnabled'> => {
    const path = userPath(id)
    const editable = canSetRuntimePath(id)
    return {
      runtimePathEditable: editable,
      cliInstallEnabled: resolved.cliInstallTimeoutMs !== false && id !== 'zcode'
        && (editable || (id === 'codex' && compatibility)) && path === undefined,
      ...(path === undefined ? {} : { appliedRuntimePath: path }),
    }
  }
  const runtimeKey = (id: ExternalHarnessId) => {
    if (id === 'claude') return JSON.stringify(readSavedClaudeRuntime())
    if (id === 'codex') return resolved.codex.provider.binaryPath ?? userPath(id) ?? resolved.codex.provider.launchMode
    if (id === 'zcode') return resolved.zcode.provider.binary ?? userPath(id)
    return resolved.acp[id].provider.binaryPath ?? userPath(id)
  }
  // The notes files (native tools, the panel route, the handoff injection)
  // resolve from one root so every channel reads and writes the same files.
  const notesRoot = federatedRoot(resolved.handoffRoot)
  if (resolved.newConversationDefaults.harness === 'codex' && !resolved.codex.enabled) {
    throw new Error('federated-harness: defaultHarness codex requires codex.enabled')
  }
  if (resolved.newConversationDefaults.harness === 'claude' && !resolved.claude.enabled) {
    throw new Error('federated-harness: defaultHarness claude requires claude.enabled')
  }
  for (const { id } of ACP_PRODUCTS) {
    if (resolved.newConversationDefaults.harness === id && !resolved.acp[id].enabled) {
      throw new Error(`federated-harness: defaultHarness ${id} requires ${id}.enabled`)
    }
  }
  if (resolved.newConversationDefaults.harness === 'zcode' && !resolved.zcode.enabled) {
    throw new Error('federated-harness: defaultHarness zcode requires zcode.enabled')
  }
  // The profile owns registration. User menu preferences apply live without
  // tearing down a provider used by an existing Session.
  const codexEnabled = resolved.codex.enabled
  const claudeEnabled = resolved.claude.enabled
  const zcodeEnabled = resolved.zcode.enabled
  const enabledAcp = ACP_PRODUCTS.filter(({ id }) => resolved.acp[id].enabled)
  const newConversationDefaults: NewConversationDefaults = {
    harness: resolved.newConversationDefaults.harness === 'codex' && !codexEnabled
      || resolved.newConversationDefaults.harness === 'claude' && !claudeEnabled
      || resolved.newConversationDefaults.harness === 'zcode' && !zcodeEnabled
      || ACP_PRODUCTS.some(({ id }) => resolved.newConversationDefaults.harness === id && !enabledAcp.some(product => product.id === id))
      ? 'dsh'
      : resolved.newConversationDefaults.harness,
    mode: resolved.newConversationDefaults.mode,
  }
  const catalog = new HarnessCatalog(join(federatedRoot(), 'model-catalogs'), (error) => {
    ctx.logger.warn('federated-harness: model catalog cache: %s', String(error))
  }, runtimeKey)
  const quotaStore = new NativeQuotaStore(join(federatedRoot(), 'native-quota.json'), (error) => {
    ctx.logger.warn('federated-harness: native quota cache: %s', String(error))
  })
  const autoApproveStore = new AutoApproveSettingsStore()
  void autoApproveStore.read().catch((error: unknown) => {
    ctx.logger.warn('federated-harness: auto-approve settings preload failed: %s', String(error))
  })
  // Each enabled harness's skill home, resolved once: the runtime materializes
  // the settings' named DSH skills into every home on each external turn.
  const homes = {
    ...(codexEnabled ? {
      codex: resolved.codex.provider.home
        ?? resolved.codex.provider.env.CODEX_HOME
        ?? process.env.CODEX_HOME
        ?? join(homedir(), '.codex'),
    } : {}),
    ...(claudeEnabled ? {
      claude: resolved.claude.provider.env.CLAUDE_CONFIG_DIR
        ?? process.env.CLAUDE_CONFIG_DIR
        ?? join(homedir(), '.claude'),
    } : {}),
    ...(zcodeEnabled ? { zcode: join(homedir(), '.agents') } : {}),
  } as const
  let detectedHarnesses: readonly HarnessId[] | undefined
  let localDiscovery: Promise<readonly HarnessId[]> = Promise.resolve([])
  const localHarnesses = async () => {
    await localDiscovery
    return detectedHarnesses ?? []
  }
  const recordDiscovery = async (id: ExternalHarnessId, available: boolean) => {
    await localDiscovery
    const detected = new Set(detectedHarnesses)
    if (available) detected.add(id)
    else detected.delete(id)
    detectedHarnesses = [...detected]
  }
  const inspections = new Map<ExternalHarnessId, number>()
  const refreshDiscovery = async (id: ExternalHarnessId) => {
    runtime.invalidateCommandPreviews(id)
    const inspection = (inspections.get(id) ?? 0) + 1
    inspections.set(id, inspection)
    if (id === 'zcode') retryZcodeRegistration?.()
    const provider = runtime.provider(id)
    const found = await discoverLocalHarnesses(provider ? [provider] : [])
    if (inspection === inspections.get(id)) await recordDiscovery(id, found.includes(id))
  }
  let retryZcodeRegistration: (() => void) | undefined
  const probeConfig = (id: CliHarnessId) => id === 'codex'
    ? { kind: 'codex' as const, config: resolved.codex.provider }
    : id === 'claude' ? { kind: 'claude' as const, config: resolved.claude.provider }
      : { kind: 'acp' as const, config: resolved.acp[id].provider, product: ACP_BY_ID[id] }
  let probeContext: Context | undefined
  const network = createDownloadNetwork(federatedRoot(), resolved.pluginUpdateTimeoutMs)
  const cliInstaller = new CliInstaller({
    fetcher: network.fetcher,
    forTransfer: network.forTransfer,
    pinnedCodex: compatibility ? CODEX_COMPAT_VERSION : undefined,
    root: resolve(federatedRoot(), 'managed-cli'),
    timeoutMs: resolved.cliInstallTimeoutMs,
    idleMs: resolved.cliDownloadIdleMs,
    parallelism: resolved.cliDownloadParallelism,
    async installedVersion(id, path, signal) {
      return probeContext && installedCliVersion(probeContext, probeConfig(id), path, signal)
    },
    allowed: id => resolved.cliInstallTimeoutMs !== false && probeContext !== undefined
      && (id === 'claude' ? claudeEnabled && readSavedClaudeRuntime().source === 'managed'
        : (id === 'codex' && compatibility) || (canSetRuntimePath(id) && userPath(id) === undefined)),
    async verify(id, executable, version, signal) {
      const owner = probeContext
      return owner === undefined ? 'protocol-failed' : verifyCli(owner, probeConfig(id), executable, version, signal)
    },
    logger: (id, error) => { ctx.logger.debug('federated-harness: %s CLI installation: %s', id, error) },
    async onActivated(id) {
      if (id === 'claude' || id === 'antigravity') await refreshDiscovery(id)
      else {
        runtime.invalidateCommandPreviews(id)
        await recordDiscovery(id, true)
      }
    },
  })
  ctx.effect(() => () => cliInstaller.dispose(), 'federated-harness: CLI installation lifetime')
  const seedSelection = () => seedSelectionFrom({
    ...readRemoteBridgeSettings(),
    ...(detectedHarnesses === undefined ? {} : { detectedHarnesses }),
  }, newConversationDefaults)
  const promptSections = createDshPromptSectionController(ctx, {
    isAlwaysSharedPrompt: (name): boolean => runtime.isAlwaysSharedPrompt(name),
    federatedRoot: notesRoot,
    readSettings: () => readRemoteBridgeSettings(),
  })
  ctx.effect(() => () => { promptSections.dispose() }, 'federated-harness: dsh prompt sections controller')
  const pluginScanCachePath = join(notesRoot, 'plugin-bundle-scan-cache.json')
  const resolveHostProfileDir = () => resolveActiveProfileDir({
    ctx,
    moduleFilePath: fileURLToPath(import.meta.url),
  })?.dir
  const runtime: FederatedHarnessRuntime = new FederatedHarnessRuntime(ctx, {
    handoffRoot: resolved.handoffRoot,
    newConversationDefaults,
    maxHistoryMessages: resolved.maxHistoryMessages,
    lightweightSessionReferences: resolved.lightweightSessionReferences,
    handoffMode: resolved.handoff.mode,
    handoffLimits: resolved.handoff.limits,
    ...(codexEnabled ? { codexSessionsRoot: () => join(resolveCodexHome(resolved.codex.provider), 'sessions') } : {}),
    skillHomes: () => Object.values(homes),
    handoffLlm: () => {
      // A configured fallback route only. The Session's own DSH route authors
      // the brief whenever it has one, so this must never borrow the approval
      // reviewer's route: review and summarization are unrelated jobs, and a
      // reviewer tuned for judging tool calls is the wrong model for a
      // checkpoint.
      const settings = readRemoteBridgeSettings()
      const provider = settings.handoff?.summaryProvider
      const model = settings.handoff?.summaryModel
      return provider === undefined || model === undefined ? undefined : { provider, model }
    },
    autoApprovePresets: resolved.autoApprovePresets,
    network: () => autoApproveStore.snapshot()?.network ?? resolved.network,
    defaultSandbox: () => autoApproveStore.snapshot()?.defaultSandbox,
    seedSelection,
    localHarnesses,
    catalog,
    collectDshSections: (agent, selections, harness, reserved) => promptSections.collectSelectedSectionsForHarness(agent, selections, harness, reserved),
    resolveCompanionCapabilities: () => {
      const profileDir = resolveHostProfileDir()
      return resolveCompanionCapabilities({
        ...(profileDir === undefined ? {} : { profileDir }),
        cachePath: pluginScanCachePath,
        explicitBundles: runtime.listSharedBundles(),
      })
    },
    resolveToolBundleHints: (tools) => {
      const profileDir = resolveHostProfileDir()
      return resolveToolBundleHints({
        tools,
        ...(profileDir === undefined ? {} : { profileDir }),
        cachePath: pluginScanCachePath,
        explicitBundles: runtime.listSharedBundles(),
      })
    },
  })
  const modelInsights = createModelInsightStore({ root: notesRoot, refreshHours: resolved.modelInsightsRefreshHours,
    fetch: network.fetcher, onError: error => ctx.logger.debug('Together model information update: %s', error) })
  let configuredMembers: ConfiguredMembers | undefined
  ctx.inject(['subagents', 'agents', 'sessions', 'tools', 'llm'], memberCtx => {
    memberCtx.effect(() => {
      const members = new ConfiguredMembers(memberCtx, runtime, {
        maxDepth: config.team?.maxDepth ?? DEFAULT_TEAM_LIMITS.maxDepth,
        outputPageChars: config.team?.outputPageChars ?? DEFAULT_TEAM_LIMITS.outputPageChars,
        catalogPageSize: config.team?.catalogPageSize ?? DEFAULT_TEAM_LIMITS.catalogPageSize,
      })
      const dispose = members.install()
      configuredMembers = members
      return () => { configuredMembers = undefined; dispose() }
    }, 'federated-harness: configured members')
  })
  // The user-configured system-prompt fragment from the Harness settings
  // appends to DSH's own system prompt too: one seam, every harness. The text
  // resolves at each assembly, so a settings change applies on the next turn
  // without a reload; the empty string keeps the section out of the prompt.
  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(() => promptCtx.systemPrompt.section({
      name: TOGETHER_USER_SECTION_NAME,
      order: promptCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') + 1,
      interpolate: false,
      text: () => {
        const text = systemPromptFor(readRemoteBridgeSettings(), 'dsh')
        return text === undefined ? '' : `${text}\n`
      },
    }), 'federated-harness: user system prompt section')
  })
  ctx.inject(['skills'], skillCtx => {
    skillCtx.effect(() => registerWorkflowSkills(skillCtx, { notes: resolved.handoff.injectNotesSkill, handoff: resolved.handoff.injectUnifiedSkill }))
  })
  // The unified skill materializes into each enabled harness's own skills
  // directory (never the workspace): managed-marker policy means a foreign
  // file at the same path wins and the conflict is only logged. Homes follow
  // each product's resolution, so an isolated CODEX_HOME / CLAUDE_CONFIG_DIR /
  // HOME keeps the write inside that isolation. The notes skill defaults on —
  // every harness that carries the dsh_notes_* tools is taught to use them —
  // while the handoff skill stays opt-in so ordinary turns do not read as
  // takeover tasks.
  const skillWrites: readonly { readonly enabled: boolean; readonly relative: string; readonly kind: string; readonly write: (path: string) => Promise<'written' | 'foreign'> }[] = [
    { enabled: resolved.handoff.injectUnifiedSkill, relative: join('dsh-federated-handoff', 'SKILL.md'), kind: 'unified skill', write: materializeUnifiedSkill },
    { enabled: resolved.handoff.injectNotesSkill, relative: join('dsh-federated-notes', 'SKILL.md'), kind: 'notes skill', write: materializeNotesSkill },
    { enabled: true, relative: join('dsh-team-members', 'SKILL.md'), kind: 'team skill', write: materializeTeamSkill },
  ]
  if (Object.keys(homes).length > 0) {
    for (const skill of skillWrites) {
      if (!skill.enabled) continue
      for (const home of Object.values(homes)) {
        const target = join(home, 'skills', skill.relative)
        void skill.write(target)
          .then(outcome => {
            if (outcome === 'foreign') {
              ctx.logger.warn(
                'federated-harness: a foreign skill occupies %s; the %s stays unwritten',
                target,
                skill.kind,
              )
            }
          })
          .catch((error: unknown) => {
            ctx.logger.warn(
              'federated-harness: could not materialize the %s at %s: %s',
              skill.kind,
              target,
              error instanceof Error ? error.message : String(error),
            )
          })
      }
    }
  }
  // One reviewer answers asks for every route: the preset that names it is a
  // DSH Session fact, not a product one, so selecting it turns the same
  // pipeline on for DSH, Codex, and Claude Code alike.
  const auditPath = autoApproveAuditPath()
  const audit = autoApproveAuditSink(auditPath, error => ctx.logger.warn('Together audit writer: %s', error))
  const autoApprove = new AutoApproveReviewer(ctx, autoApproveStore, {
    reviewCacheSessions: resolved.reviewCacheSessions,
    autoApprovePresets: resolved.autoApprovePresets,
    permissionDefaults: () => permissionDefaultsFrom(ctx as unknown as ServiceLookup),
    presets: () => permissionPresetReaderFrom(ctx as unknown as ServiceLookup),
    audit,
  }, auditPath)
  ctx.effect(() => async () => {
    await Promise.all([autoApprove.dispose(), audit.flush()])
  }, 'federated-harness: approval audit lifetime')
  const reviewedRequests = new WeakSet<object>()
  ctx.on('approval/request', async (request, next) => {
    if (reviewedRequests.has(request)) return next()
    const verdict = await autoApprove.authorize({
      session: request.agent.session,
      toolName: request.toolName,
      dshTool: isDshToolApproval(request),
      ...productReviewFields(request),
      ...(request.callId === undefined ? {} : { callId: request.callId }),
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    })
    if (verdict.decision === 'allow') return 'allowed-once'
    if (verdict.decision === 'deny') {
      if (request.signal?.aborted) return 'cancelled'
      if (verdict.serviceError && deliverProductApprovalError(request, verdict.serviceError)) return 'rejected'
      const message = verdict.serviceError ?? verdict.reason
      if (message !== undefined) request.agent.inject(createUserMessage({
        source: { kind: 'federated-harness', form: 'notice', summary: `Approval rejected for ${request.toolName}` },
        content: [{ type: 'text', text: `Approval rejected for ${request.toolName}: ${message}` }],
      }))
      return 'rejected'
    }
    return next()
  }, { prepend: true })
  let refreshSessionQueryTool: (() => void) | undefined
  const sessionSearchIndex = new TogetherSessionSearchIndex(ctx)
  ctx.effect(() => () => { sessionSearchIndex.close() }, 'federated-harness: session search index')
  if (resolved.lightweightSessionReferences) installLightweightSessionReferences(ctx, agent => configuredMembers?.isTaskOnly(agent) === true)
  ctx.inject(['tools'], (toolCtx) => {
    let sessionSearchEnabled = isSessionSearchEnabled(ctx)
    let disposeSessionQueryTool = toolCtx.tools.register(sessionQueryDefinition(toolCtx, {
      searchEnabled: sessionSearchEnabled,
      searchIndex: sessionSearchIndex,
    }))
    const syncSessionQueryTool = () => {
      const next = isSessionSearchEnabled(ctx)
      if (next === sessionSearchEnabled) return
      sessionSearchEnabled = next
      disposeSessionQueryTool()
      disposeSessionQueryTool = toolCtx.tools.register(sessionQueryDefinition(toolCtx, {
        searchEnabled: next,
        searchIndex: sessionSearchIndex,
      }))
    }
    refreshSessionQueryTool = syncSessionQueryTool
    toolCtx.effect(() => () => {
      if (refreshSessionQueryTool === syncSessionQueryTool) refreshSessionQueryTool = undefined
      disposeSessionQueryTool()
    }, 'federated-harness: session query tool')
    toolCtx.on('internal/service', (serviceName: string) => {
      if (serviceName === 'sessionQuery' || serviceName === 'sessionPersistence') syncSessionQueryTool()
    })
    // The DSH-native notes tools: the same session/project notes the
    // federated MCP server exposes to external harnesses, registered through
    // ctx.tools so a DSH-native turn can maintain them too. Both routes
    // read and write the same notes.md files.
    ctx.effect(
      () => registerNativeNotesTools(
        toolCtx as unknown as Parameters<typeof registerNativeNotesTools>[0],
        { federatedRoot: notesRoot },
      ),
      'federated-harness: native notes tools',
    )
    // The call's own definition decides classification; a registry that does not carry it falls back to a lookup.
    interface ReviewCall {
      readonly name: string
      readonly agent?: Agent
      readonly definition?: unknown
    }
    const lookupDefinition = (name: string, scope?: object): unknown => {
      try {
        return toolCtx.tools.get(name, scope)
      } catch {
        // An unavailable or ambiguous registry must not classify a call as host-governed.
        return undefined
      }
    }
    const mandatoryReview = (call: ReviewCall) => {
      const resolvedDefinition = call.definition ?? lookupDefinition(call.name, call.agent)
      const inherited: unknown[] = [lookupDefinition(call.name)]
      // Ancestor scopes only: a same-name registration in the agent's own layer stays unclassified.
      if (call.agent !== undefined) {
        for (const key of scopeChainOf(call.agent).slice(1)) inherited.push(lookupDefinition(call.name, key))
      }
      const unclassified = !isIsolatedTool(call.agent, resolvedDefinition) && !isHarnessModelsTool(resolvedDefinition)
        && requiresHostToolReview(call.name, isInheritedDefinition(resolvedDefinition, inherited))
      return { unclassified, required: unclassified || gatedTool(call.name, resolved.gatedToolPrefixes) }
    }
    const approvedExecutions = new WeakSet<object>()
    // A short-circuiting policy listener cannot grant a mandatory tool call.
    toolCtx.effect(() => toolCtx.tools.guard(exec => {
      if (mandatoryReview(exec).required && !approvedExecutions.has(exec)) {
        return `${exec.name} requires a DSH approval before it runs`
      }
    }), 'federated-harness: mandatory tool approval guard')
    toolCtx.on('tools/pre-execute', async (exec, next) => {
      const decision = await next()
      if (decision.kind === 'deny' || decision.kind === 'cancel') return decision
      const agent = exec.agent
      const { unclassified, required } = mandatoryReview(exec)
      // The template tool asks after validating its proposed mutation.
      if (exec.name === 'manage_team_member_template' && !required) return decision
      const permission = agent === undefined ? undefined : readPermission(
        agent.session,
        permissionDefaultsFrom(ctx as unknown as ServiceLookup),
        permissionPresetReaderFrom(ctx as unknown as ServiceLookup),
        resolved.autoApprovePresets,
      )
      const fullAccess = permission?.sandbox === 'danger-full-access' && permission.approval === 'never'
      if (fullAccess) {
        if (required) approvedExecutions.add(exec)
        return { kind: 'allow' as const }
      }
      let pluginAskReason: string | undefined
      if (runtime.hasToolApprovalRule(exec.name)) {
        const policySettings = await autoApproveStore.read()
        const denyHaystack = `${exec.name} ${actionText(exec.arguments, Infinity)}`.toLowerCase()
        const deniedPattern = policySettings.denyList.find(pattern => denyHaystack.includes(pattern.toLowerCase()))
        if (deniedPattern !== undefined) {
          return { kind: 'deny' as const, reason: `deny list matched "${deniedPattern}"` }
        }
        const pluginVerdict = await runtime.classifyPluginToolApproval({
          toolName: exec.name,
          arguments: exec.arguments,
          cwd: agent?.session.header.cwd ?? null,
          permission,
        })
        if (pluginVerdict?.decision === 'allow') {
          if (required) approvedExecutions.add(exec)
          return { kind: 'allow' as const }
        }
        if (pluginVerdict?.decision === 'deny') {
          return { kind: 'deny' as const, reason: pluginVerdict.reason ?? `${exec.name} was refused by plugin policy` }
        }
        if (pluginVerdict?.decision === 'ask') {
          pluginAskReason = pluginVerdict.reason
        }
      }
      const memberMode = agent === undefined ? undefined : configuredMembers?.permissionModeOf(agent)
      const memberWithoutApproval = agent !== undefined && memberMode !== undefined && memberMode !== 'auto-approve'
        && (permission?.approval ?? readPermission(agent.session).approval) === 'never'
      const escalation = (exec.arguments as { sandbox_permissions?: unknown } | undefined)?.sandbox_permissions
      if (memberWithoutApproval && (required || decision.kind === 'ask' || escalation !== undefined)) {
        return { kind: 'deny', reason: 'This member cannot request approval.' }
      }
      if (decision.kind === 'ask' && !required) return decision
      const effectful = resolved.reviewNativeTools && isEffectfulTool(exec.name)
      const networkTool = NETWORK_TOOLS.includes(exec.name)
      if (!required && !effectful && !networkTool && pluginAskReason === undefined) return decision
      const settings = await autoApproveStore.read()
      const requiredGate = required || pluginAskReason !== undefined || (networkTool && !settings.network)
      if (memberWithoutApproval && (requiredGate || effectful)) {
        // The official file tools enforce the selected sandbox at the provider.
        const fileWrite = exec.name === 'write' || exec.name === 'edit' || exec.name === 'apply_patch'
        const shell = memberMode === 'danger-full-access' && (exec.name === 'bash' || exec.name === 'pwsh')
        if ((!fileWrite && !shell) || memberMode === 'read-only') return { kind: 'deny', reason: 'This member cannot request approval.' }
        return decision
      }
      if (!requiredGate && !(effectful && settings.trigger === 'proactive')) return decision
      if (agent === undefined) return { kind: 'deny', reason: `${exec.name} requires approval, but the call has no owning agent` }
      const allowExecution = () => {
        if (required) approvedExecutions.add(exec)
        return { kind: 'allow' as const }
      }
      const askReason = (decision.kind === 'ask' ? decision.reason : undefined)
        ?? pluginAskReason
        ?? `a gated ${exec.name} call is about to run`
      // Codex's reviewer answers the call itself and hands its reason back to
      // the model, so a denial is explained instead of silently refused.
      const verdict = await autoApprove.authorize({
        session: agent.session,
        toolName: exec.name,
        dshTool: true,
        ...(unclassified ? { requireExactToolGrant: true } : {}),
        callId: String(exec.callId),
        action: actionText(exec.arguments, Infinity),
        reason: askReason,
        signal: exec.signal,
      })
      if (verdict.decision === 'deny') {
        return { kind: 'deny', reason: verdict.serviceError ?? verdict.reason ?? `${exec.name} was refused by the approval reviewer` }
      }
      if (verdict.decision === 'allow') return allowExecution()
      const approval = toolCtx.get('approval')
      if (approval === undefined) return { kind: 'deny', reason: `${exec.name} requires approval, but no approval service is available` }
      const rawReason = (decision.kind === 'ask' && decision.reason !== undefined ? decision.reason : undefined)
        ?? pluginAskReason
      const request = {
        agent, toolName: exec.name, callId: exec.callId,
        reason: verdict.reason ?? formatApprovalReason({
          locale: autoApprove.locale(),
          toolName: exec.name,
          arguments: exec.arguments,
          ...(rawReason !== undefined ? { rawReason } : {}),
        }),
        signal: exec.signal,
      }
      reviewedRequests.add(request)
      try {
        const outcome = await approval.request(request)
        return outcome === 'allowed-once' ? allowExecution() : {
          kind: 'deny', reason: verdict.reason ?? `${exec.name} approval ${outcome}`,
        }
      } finally {
        reviewedRequests.delete(request)
      }
    }, { prepend: true })
  })
  const catalogSettingsListeners = new Set<() => void>()
  const notifyCatalogSettingsChanged = () => {
    for (const listener of [...catalogSettingsListeners]) {
      try { listener() } catch { /* ignore subscriber error */ }
    }
  }
  const costControl = createCostControlService({
    dataRoot: notesRoot,
    quotaStore,
    modelInsights,
    ctx,
    fetcher: network.fetcher,
  })
  const toolSummaryStore = new ToolSummaryStore(toolSummaryDbPath(notesRoot), {
    onError: error => { ctx.logger.warn('federated-harness: tool summary store failed: %s', String(error)) },
  })
  const toolSummary = new ToolSummaryService(
    ctx,
    new ToolSummarySettingsStore(join(notesRoot, 'tool-summary.json')),
    toolSummaryStore,
    { fetcher: network.fetcher },
  )
  ctx.effect(() => {
    const offSessionEvent = ctx.on('session/event', (session, event) => {
      costControl.observeSessionEvent(session, event)
      toolSummary.observeSessionEvent(session, event)
    }, { global: true })
    return () => {
      offSessionEvent()
      costControl.dispose()
      toolSummary.dispose()
    }
  }, 'federated-harness: unified spend, cache TTL & tool summary accounting')
  ctx.provide('togetherHost', createTogetherHostApi({
    ctx,
    runtime,
    catalog,
    localHarnesses,
    dataRoot: notesRoot,
    quotaStore,
    modelInsights,
    costControl,
    onSettingsChanged: listener => {
      catalogSettingsListeners.add(listener)
      return () => { catalogSettingsListeners.delete(listener) }
    },
  }))
  ctx.inject(['tools', 'togetherHost'], scope => {
    scope.effect(() => installHarnessModels(scope, runtime), 'federated-harness: model discovery tool')
  })
  // Each Session-creation tool runs where the Host can route Sessions, ask
  // the user, and read the Harness/model catalogs; otherwise it is not offered.
  ctx.inject(['tools', 'sessionController', 'agents', 'userQuestions', 'togetherHost'], (createCtx) => {
    createCtx.effect(
      () => installSessionCreate(createCtx, runtime, resolved.sessionCreate),
      'federated-harness: session creation tool',
    )
  })
  // The routes wait for the web server: a profile composes it after this
  // plugin, so registering at apply time would find no registrar and leave the
  // settings panel without a backend.
  ctx.inject(['webServer'], (routeCtx) => {
    const suiteUpdateChecker = createSuiteUpdateChecker({
      cachePath: join(notesRoot, 'update-check-cache.json'),
      timeoutMs: resolved.pluginUpdateTimeoutMs,
      fetcher: network.fetcher,
    })
    const disposers = registerControlRoutes(routeCtx, autoApprove, {
      federatedRoot: notesRoot, localHarnesses, canSetRuntimePath,
      onCatalogSettingsChanged: notifyCatalogSettingsChanged,
      costControl,
      toolSummary,
      ...(claudeEnabled ? { refreshClaudeDiscovery: () => refreshDiscovery('claude') } : {}),
      refreshRuntimeDiscovery: refreshDiscovery,
      modelInsights,
      network,
      checkPluginUpdate: () => checkPluginUpdate(resolved.pluginUpdateTimeoutMs, network.fetcher),
      listPluginReleases: (opts) => fetchPluginReleaseCatalog(resolved.pluginUpdateTimeoutMs, network.fetcher, {
        packageRoot: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
        includeBeta: opts?.includeBeta === true,
      }),
      checkSuiteUpdates: request => suiteUpdateChecker.check(request),
      diagnoseReleaseAge: () => diagnoseProfileRemoval({ ctx: routeCtx }),
      exemptReleaseAge: request => exemptProfileReleaseAgeBlockers(request, {
        ctx: routeCtx,
        moduleFilePath: fileURLToPath(import.meta.url),
      }),
      listPromptSections: async () => runtime.extensionPromptCatalog(await promptSections.listSections()),
      listAlwaysSharedTools: () => runtime.listAlwaysSharedTools(),
      listSharedBundles: () => runtime.listSharedBundles(),
      resolveOpenFilePath: (path, sessionId, cwd) => runtime.resolveOpenFilePath(path, sessionId, cwd),
      resolveProfileDir: () => resolveActiveProfileDir({
        ctx: routeCtx,
        moduleFilePath: fileURLToPath(import.meta.url),
      })?.dir,
      onSessionSearchChanged: () => { refreshSessionQueryTool?.() },
      ...(resolved.cliInstallTimeoutMs === false ? {} : { cliInstaller }),
    })
    routeCtx.effect(() => () => {
      for (const dispose of disposers) dispose()
    }, 'federated-harness: auto-approve control routes')
  })
  const acpPolicy = (id: AcpHarnessId) => {
    const { enabled, provider } = resolved.acp[id]
    return { ...pathPolicy(id), profileEnabled: enabled, enabledAtLoad: enabledAcp.some(product => product.id === id),
      ...(provider.model === undefined ? {} : { profileModel: provider.model }) }
  }
  ctx.inject(['typert'], (remoteCtx) => {
    new FederatedHarnessCatalogService(remoteCtx, runtime, catalog, {
      get codex() {
        return {
          ...pathPolicy('codex'),
          profileEnabled: resolved.codex.enabled,
          enabledAtLoad: codexEnabled,
          ...(resolved.codex.provider.model === undefined ? {} : { profileModel: resolved.codex.provider.model }),
        }
      },
      claude: {
        runtimePathEditable: claudeEnabled,
        cliInstallEnabled: claudeEnabled && resolved.cliInstallTimeoutMs !== false,
        profileEnabled: resolved.claude.enabled,
        enabledAtLoad: claudeEnabled,
        ...(resolved.claude.provider.model === undefined ? {} : { profileModel: resolved.claude.provider.model }),
      },
      get zcode() { return { ...pathPolicy('zcode'), profileEnabled: resolved.zcode.enabled, enabledAtLoad: zcodeEnabled } },
      get copilot() { return acpPolicy('copilot') },
      get opencode() { return acpPolicy('opencode') },
      get antigravity() { return acpPolicy('antigravity') },
      get cursor() { return acpPolicy('cursor') },
      get grok() { return acpPolicy('grok') },
      get kimi() { return acpPolicy('kimi') },
    }, {
      runtimeKey,
      retryRegistration: id => { if (id === 'zcode') retryZcodeRegistration?.() },
      record: recordDiscovery,
    })
    remoteCtx.effect(
      () => remoteCtx.typert.register(TYPERT_MANIFEST),
      'federated-harness: typert manifest',
    )
  })
  const projectionProviders = [
    ...(codexEnabled ? [codexProviderInfo(resolved.codex.provider.models, resolved.codex.provider.model)] : []),
    ...(claudeEnabled ? [claudeProviderInfo(resolved.claude.provider.models, resolved.claude.provider.model)] : []),
    ...(zcodeEnabled ? [zcodeProviderInfo(resolved.zcode.provider.models)] : []),
    ...enabledAcp.map(product => acpProviderInfo(product, resolved.acp[product.id].provider)),
  ]
  installFederatedHarnessProjection(ctx,
    // The seed resolves per NEW session, so the remembered selection follows
    // the settings document as it changes — not the apply-time snapshot.
    seedSelection,
    projectionProviders,
    // Replay uses the Session's sidecar or log before the global seed.
    header => header.cwd === undefined
      ? undefined
      : readPersistedSelection(header.cwd, notesRoot, header.id))
  if (!codexEnabled && !claudeEnabled && !zcodeEnabled && enabledAcp.length === 0) return
  ctx.inject(['subprocess'], (providerCtx) => {
    providerCtx.effect(() => {
      probeContext = providerCtx
      return () => { if (probeContext === providerCtx) probeContext = undefined }
    }, 'federated-harness: CLI probe service')
    const providers: HarnessProvider[] = []
    if (codexEnabled) {
      const provider = new CodexManagedProvider(
        providerCtx,
        resolved.codex.provider,
        () => cliInstaller.selected('codex'),
        () => userPath('codex'),
      )
      provider.persistQuota(quotaStore.slot(provider.info.id))
      providerCtx.federatedHarness.register(provider)
      providers.push(provider)
    }
    if (claudeEnabled) {
      const provider = new ClaudeManagedProvider(
        providerCtx,
        resolved.claude.provider,
        readSavedClaudeRuntime,
        () => cliInstaller.selected('claude'),
      )
      provider.persistQuota(quotaStore.slot(provider.info.id))
      providerCtx.federatedHarness.register(provider)
      providers.push(provider)
    }
    if (zcodeEnabled) {
      const registerZcode = () => {
        if (runtime.provider('zcode') !== undefined) return
        const zcodePath = userPath('zcode')
        if (zcodePath !== undefined && !runtimePathExists('zcode', zcodePath)) return
        const launch = probeZcodeLaunch(zcodePath === undefined ? resolved.zcode.provider : { binary: zcodePath })
        if (launch === undefined) return
        const provider = new ZcodeManagedProvider(providerCtx, resolved.zcode.provider, launch, () => userPath('zcode'))
        provider.persistQuota(quotaStore.slot(provider.info.id))
        providerCtx.federatedHarness.register(provider)
        return provider
      }
      const provider = registerZcode()
      if (provider !== undefined) providers.push(provider)
      else providerCtx.logger.warn(
        'federated-harness: ZCode stays unregistered — no agent core found. '
        + 'Install the ZCode desktop app or set zcode.binary (or GLM_BINARY_PATH) '
        + 'to the bundled zcode.cjs',
      )
      providerCtx.effect(() => {
        retryZcodeRegistration = registerZcode
        return () => { if (retryZcodeRegistration === registerZcode) retryZcodeRegistration = undefined }
      }, 'federated-harness: ZCode local discovery retry')
    }
    for (const product of enabledAcp) {
      const provider = new AcpManagedProvider(providerCtx, product, resolved.acp[product.id].provider,
        () => cliInstaller.selected(product.id), () => userPath(product.id))
      provider.persistQuota(quotaStore.slot(provider.info.id))
      providerCtx.federatedHarness.register(provider)
      providers.push(provider)
    }
    localDiscovery = discoverLocalHarnesses(providers).then(found => {
      detectedHarnesses = found
      return found
    })
    if (resolved.modelProbeWarmup) {
      for (const provider of providers) {
        if (isAcpHarness(provider.info.id)) continue
        void runtime.withAccount(provider.info.id, () => catalog.models(
          provider.info.id,
          async () => await provider.listModels?.() ?? provider.info.models,
          provider.info.models,
          { refresh: 'if-stale' },
        ))
          .catch((error: unknown) => {
            // A silent warm-up failure leaves the client showing nothing but the
            // transport error, so the probe's own reason is recorded here.
            providerCtx.logger.warn(
              'federated-harness: %s model probe failed: %s',
              provider.info.id,
              error instanceof Error ? error.message : String(error),
            )
          })
      }
    }
  })
}
