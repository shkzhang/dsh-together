/**
 * One turn's DSH permission snapshot and its translation into the native
 * controls of each external Harness. DSH owns two log-only knobs — the session
 * sandbox mode and the approval policy — and the preset a client selects is
 * their visible bundle. External Harnesses have their own vocabularies, so the
 * router translates the snapshot under one invariant: the native sandbox and
 * permission mode a turn runs under is never wider than the DSH knob it came
 * from. Approval asks still come back through DSH, which keeps one decision
 * point for every route.
 * @module dsh-federated-harness/permissions
 */

import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { HarnessMode } from './contracts.ts'

/** DSH's filesystem and process sandbox modes. */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** DSH's approval policies. */
export type ApprovalPolicy = 'ask' | 'never'

/** Claude Code permission modes the router selects from a snapshot. */
export type ClaudePermissionMode =
  | 'default'
  | 'acceptEdits'
  | 'bypassPermissions'
  | 'plan'
  | 'dontAsk'
  | 'auto'

/** Codex `turn/start` sandbox policy object. */
export type CodexSandboxPolicy =
  | { readonly type: 'dangerFullAccess' }
  | { readonly type: 'readOnly'; readonly networkAccess?: boolean }
  | {
      readonly type: 'workspaceWrite'
      readonly writableRoots?: readonly string[]
      readonly networkAccess?: boolean
      readonly excludeSlashTmp?: boolean
      readonly excludeTmpdirEnvVar?: boolean
    }

/** Codex `AskForApproval` value the router sends. */
export type CodexApprovalPolicy = 'untrusted' | 'on-request' | 'never'

/** The permission facts one DSH turn runs under. */
export interface HarnessPermission {
  readonly sandbox: SandboxMode
  readonly approval: ApprovalPolicy
  /** Whether a sandboxed turn may reach the network without asking. */
  readonly network: boolean
  /** Preset the client selected, when a preset service is composed. */
  readonly preset?: string
  /** This Session's preset names the plugin's reviewer as its approval answerer. */
  readonly autoApprove: boolean
}

/** Identifier shared by bundle registration and the approval reviewer. */
export const AUTO_APPROVE_PRESET_ID = 'auto-approve'

/** Session-preset keys whose approvals the plugin's own reviewer answers. */
export const DEFAULT_AUTO_APPROVE_PRESETS: readonly string[] = [AUTO_APPROVE_PRESET_ID]

/** Sandbox a Session without an override runs under. */
export const DEFAULT_SANDBOX: SandboxMode = 'workspace-write'

/** Approval policy a Session without an override runs under. */
export const DEFAULT_APPROVAL: ApprovalPolicy = 'ask'

/**
 * Preset reader the router accepts from the permission-presets service.
 * Declared structurally so the port stays optional and testable.
 */
export interface PermissionPresetReader {
  /** @param session - Session whose logged preset is read. @returns the preset key. */
  current(session: Session): string
}

/** Deployment defaults the router reads once, when those services are composed. */
export interface PermissionDefaults {
  readonly sandbox?: SandboxMode
  readonly approval?: ApprovalPolicy
  readonly network?: boolean
}

/** Narrow service lookup the host uses to read optional DSH services. */
export interface ServiceLookup {
  /** @param name - service name. @returns the service, or undefined. */
  get(name: string): unknown
}

/**
 * Read this deployment's permission defaults from the composed services.
 * @param ctx - Context whose `shell` and `approval` services are inspected.
 * @returns the defaults a Session without overrides runs under.
 */
export function permissionDefaultsFrom(ctx: ServiceLookup): PermissionDefaults {
  const shell = ctx.get('shell') as { readonly sandboxMode?: unknown } | undefined
  const approval = ctx.get('approval') as
    | { readonly config?: { readonly policy?: unknown } }
    | undefined
  const sandbox = shell?.sandboxMode
  const policy = approval?.config?.policy
  return {
    ...(sandbox === 'read-only' || sandbox === 'workspace-write' || sandbox === 'danger-full-access'
      ? { sandbox }
      : {}),
    ...(policy === 'ask' || policy === 'never' ? { approval: policy } : {}),
  }
}

/**
 * @param ctx - Context that may compose the permission-presets service.
 * @returns the preset reader, or undefined when the profile has none.
 */
export function permissionPresetReaderFrom(ctx: ServiceLookup): PermissionPresetReader | undefined {
  const presets = ctx.get('permissionPresets') as PermissionPresetReader | undefined
  return typeof presets?.current === 'function' ? presets : undefined
}

function isSandboxMode(value: unknown): value is SandboxMode {
  return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access'
}

function isApprovalPolicy(value: unknown): value is ApprovalPolicy {
  return value === 'ask' || value === 'never'
}

/**
 * Fold the Session's own knob events over the deployment defaults.
 * @param session - Session whose log is read.
 * @param defaults - deployment values used when the log holds no override.
 * @param presets - optional preset reader naming the selected bundle.
 * @param autoApprovePresets - preset keys routed to the plugin's reviewer.
 * @returns the snapshot every route of the next turn translates.
 */
export function readPermission(
  session: Session,
  defaults: PermissionDefaults = {},
  presets?: PermissionPresetReader,
  autoApprovePresets: readonly string[] = DEFAULT_AUTO_APPROVE_PRESETS,
): HarnessPermission {
  let sandbox: SandboxMode = defaults.sandbox ?? DEFAULT_SANDBOX
  let approval: ApprovalPolicy = defaults.approval ?? DEFAULT_APPROVAL
  for (const event of session.snapshotEvents()) {
    if (event.type === 'sandbox/mode' && isSandboxMode(event.data.mode)) sandbox = event.data.mode
    else if (event.type === 'approval/policy' && isApprovalPolicy(event.data.policy)) approval = event.data.policy
  }
  let preset: string | undefined
  try {
    preset = presets?.current(session)
  } catch {
    // A preset service that cannot describe this Session must not fail a turn:
    // the two knobs already folded are the authoritative values.
    preset = undefined
  }
  const permitsAsk = approval === 'ask'
  return {
    sandbox,
    approval,
    network: defaults.network ?? false,
    ...(preset === undefined ? {} : { preset }),
    autoApprove: permitsAsk && preset !== undefined && autoApprovePresets.includes(preset),
  }
}

/**
 * @param sandbox - DSH sandbox mode.
 * @returns the Codex sandbox policy for one turn.
 */
export function codexSandboxPolicyFor(sandbox: SandboxMode, network = false): CodexSandboxPolicy {
  switch (sandbox) {
    case 'read-only':
      return { type: 'readOnly', networkAccess: network }
    case 'danger-full-access':
      return { type: 'dangerFullAccess' }
    case 'workspace-write':
      return { type: 'workspaceWrite', networkAccess: network }
  }
}

/**
 * Approval policy the product should keep, so DSH stays the decision point:
 * both sandbox escapes and tool asks must reach the DSH answerer chain.
 * @param permission - snapshot the turn runs under.
 * @returns the Codex `AskForApproval` value.
 */
export function codexApprovalFor(permission: HarnessPermission): CodexApprovalPolicy {
  if (permission.approval === 'never') return 'never'
  // `on-request` is the value Codex itself runs with: the sandbox still blocks
  // every escape, and the product asks when the model requests one, which
  // keeps DSH's "denied, then the model retries with a wider mode" behavior
  // identical on both routes.
  return 'on-request'
}

/**
 * Claude permission mode that is never wider than the DSH snapshot.
 * `acceptEdits` and `bypassPermissions` widen the filesystem beyond the DSH
 * knob, so only an explicit full-access snapshot may select them.
 * @param permission - snapshot the turn runs under.
 * @param mode - DSH collaboration mode of the turn.
 * @returns the Claude Code permission mode.
 */
export function claudePermissionModeFor(
  permission: HarnessPermission,
  mode: HarnessMode,
): ClaudePermissionMode {
  if (mode === 'plan') return 'plan'
  switch (permission.sandbox) {
    case 'read-only':
      // Deny anything not pre-approved instead of asking: a read-only Session
      // must not approve a write because a prompt was answered.
      return 'dontAsk'
    case 'danger-full-access':
      return 'bypassPermissions'
    case 'workspace-write':
      // Ask per action: an answer may still allow the write, but nothing is
      // auto-accepted beyond what the DSH answerer chain decides.
      return 'default'
  }
}

/**
 * Tools a read-only turn removes from the product's context, so a broad
 * pre-approval rule in the user's own Claude settings cannot write either.
 * @param permission - snapshot the turn runs under.
 * @returns tool names to disallow, empty when the snapshot may write.
 */
export function claudeDisallowedToolsFor(permission: HarnessPermission): readonly string[] {
  const writeTools = permission.sandbox === 'read-only'
    ? ['Edit', 'MultiEdit', 'Write', 'NotebookEdit']
    : []
  // Network is an authorization question, not a capability question: Claude's
  // own network tools stay available and reach the approval path like every
  // other ask. Only a read-only Session loses the write tools, because there the
  // sandbox — not a decision — is what forbids the write.
  return writeTools
}

/** ZCode headless permission modes. */
export type ZcodePermissionMode = 'build' | 'edit' | 'plan' | 'yolo'

/**
 * ZCode `--mode`/session mode for one turn. `edit` runs the workspace the way
 * a workspace-write DSH Session does — file edits and ordinary commands
 * proceed without a per-call round-trip, and the asks that remain (genuinely
 * risky operations the product still flags) bridge to DSH's approval chain.
 * `build` asks on every side effect, which a workspace-write Session must not
 * do; only a read-only Session keeps it, so a write there is a DSH decision
 * rather than a silent pass. Only an explicit full-access Session reaches
 * `yolo`.
 * @param permission - snapshot the turn runs under.
 * @param mode - DSH collaboration mode of the turn.
 * @returns the ZCode permission mode.
 */
export function zcodePermissionModeFor(
  permission: HarnessPermission,
  mode: HarnessMode,
): ZcodePermissionMode {
  if (mode === 'plan') return 'plan'
  switch (permission.sandbox) {
    case 'danger-full-access':
      return 'yolo'
    case 'workspace-write':
      return 'edit'
    case 'read-only':
      return 'build'
  }
}

/**
 * Whether the plugin's own reviewer answers approvals for this turn.
 * @param permission - snapshot the turn runs under.
 * @returns true when the preset routes asks to the reviewer.
 */
export function usesAutoApproval(permission: HarnessPermission): boolean {
  return permission.autoApprove
}
