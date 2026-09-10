/**
 * Installable DSH Bundle that routes complete turns through Codex or Claude Code.
 * @module dsh-federated-harness
 */

import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk'
import type { Context } from '@deepseek-ai/cordis'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import z from '@deepseek-ai/schemastery'
import type { HarnessId, HarnessMode } from './contracts.ts'
import { ClaudeManagedProvider, type ClaudeProviderConfig } from './providers/claude.ts'
import { CodexManagedProvider, type CodexProviderConfig } from './providers/codex.ts'
import { FederatedHarnessRuntime } from './runtime.ts'
import { DEFAULT_HANDOFF_ROOT } from './state.ts'

export type * from './contracts.ts'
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

export const name = 'federated-harness'

const DEFAULT_MAX_HISTORY_MESSAGES = 200
const DEFAULT_DISPOSE_GRACE_MS = 3_000
const CLAUDE_PERMISSION_MODES = [
  'default',
  'acceptEdits',
  'bypassPermissions',
  'dontAsk',
  'auto',
] as const satisfies readonly Exclude<PermissionMode, 'plan'>[]

/** Codex adapter configuration. */
export interface CodexConfig {
  /** Whether this profile exposes Codex as a selectable Harness. */
  readonly enabled?: boolean
  /** Native model override; omission leaves Codex settings authoritative. */
  readonly model?: string
  /** Explicit environment values added after DSH credential scrubbing. */
  readonly env?: Record<string, string>
  /** Native Codex filesystem and process sandbox. */
  readonly sandbox?: CodexProviderConfig['sandbox']
  /** Native Codex approval policy before requests reach the DSH approval bridge. */
  readonly approvalPolicy?: CodexProviderConfig['approvalPolicy']
  /** Grace between managed process termination tiers. */
  readonly disposeGraceMs?: number
}

/** Claude Code adapter configuration. */
export interface ClaudeConfig {
  /** Whether this profile exposes Claude Code as a selectable Harness. */
  readonly enabled?: boolean
  /** Native model override; omission leaves Claude settings authoritative. */
  readonly model?: string
  /** Explicit environment values added after DSH credential scrubbing. */
  readonly env?: Record<string, string>
  /** Native permission behavior used outside federated plan mode. */
  readonly permissionMode?: ClaudeProviderConfig['permissionMode']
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
  /** Codex product settings. */
  readonly codex?: CodexConfig
  /** Claude Code product settings. */
  readonly claude?: ClaudeConfig
}

const codexSchema: z<CodexConfig> = z.object({
  enabled: z.boolean().default(true),
  model: z.string().min(1),
  env: z.dict(z.string()).default({}),
  sandbox: z.union(['read-only', 'workspace-write', 'danger-full-access'] as const)
    .default('workspace-write'),
  approvalPolicy: z.union(['untrusted', 'on-request', 'never'] as const)
    .default('on-request'),
  disposeGraceMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_DISPOSE_GRACE_MS),
})

const claudeSchema: z<ClaudeConfig> = z.object({
  enabled: z.boolean().default(true),
  model: z.string().min(1),
  env: z.dict(z.string()).default({}),
  permissionMode: z.union([...CLAUDE_PERMISSION_MODES]).default('default'),
  disposeGraceMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_DISPOSE_GRACE_MS),
})

export const Config: z<Config> = z.object({
  defaultHarness: z.union(['dsh', 'codex', 'claude'] as const).default('dsh'),
  defaultMode: z.union(['default', 'plan'] as const).default('default'),
  handoffRoot: z.string().min(1).default(DEFAULT_HANDOFF_ROOT),
  maxHistoryMessages: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER)
    .default(DEFAULT_MAX_HISTORY_MESSAGES),
  codex: codexSchema,
  claude: claudeSchema,
})

interface ResolvedConfig {
  readonly defaultHarness: HarnessId
  readonly defaultMode: HarnessMode
  readonly handoffRoot: string
  readonly maxHistoryMessages: number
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
    codex: {
      enabled: codex?.enabled ?? true,
      provider: {
        env: codex?.env ?? {},
        sandbox: codex?.sandbox ?? 'workspace-write',
        approvalPolicy: codex?.approvalPolicy ?? 'on-request',
        disposeGraceMs: codex?.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS,
        ...(codex?.model === undefined ? {} : { model: codex.model }),
      },
    },
    claude: {
      enabled: claude?.enabled ?? true,
      provider: {
        env: claude?.env ?? {},
        permissionMode: claude?.permissionMode ?? 'default',
        disposeGraceMs: claude?.disposeGraceMs ?? DEFAULT_DISPOSE_GRACE_MS,
        ...(claude?.model === undefined ? {} : { model: claude.model }),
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
  new FederatedHarnessRuntime(ctx, {
    handoffRoot: resolved.handoffRoot,
    defaultHarness: resolved.defaultHarness,
    defaultMode: resolved.defaultMode,
    maxHistoryMessages: resolved.maxHistoryMessages,
  })
  if (!resolved.codex.enabled && !resolved.claude.enabled) return
  ctx.inject(['subprocess'], (providerCtx) => {
    if (resolved.codex.enabled) {
      providerCtx.federatedHarness.register(new CodexManagedProvider(
        providerCtx,
        resolved.codex.provider,
      ))
    }
    if (resolved.claude.enabled) {
      providerCtx.federatedHarness.register(new ClaudeManagedProvider(
        providerCtx,
        resolved.claude.provider,
      ))
    }
  })
}
