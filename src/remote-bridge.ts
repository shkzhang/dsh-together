import { experiments, type ExperimentSettings } from './experiments.ts'
import { appearanceSchema, type AppearanceSettings } from './appearance.ts'
import { harnessAvailable, modelAvailable, parseModelAvailability, type ModelAvailability, type SelectionAvailability } from './selection-availability.ts'
import { isHarness } from './harness-ids.ts'
import type { HarnessId } from './contracts.ts'
import { claudeRuntimeSchema, type ClaudeRuntime, parseStoredRuntimePaths, type RuntimePaths } from './runtime-paths.ts'
/**
 * Persisted Harness selection, prompt additions, and tool-sharing settings.
 * Legacy remote-workspace fields and explicit MCP launch helpers remain
 * readable; the runtime does not automatically attach a remote SSH server.
 * @module dsh-federated-harness/remote-bridge
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  PROMPT_HARNESSES,
  PROMPT_SETTINGS_VERSION,
  migrateLegacySystemPromptAppend,
  normalizeDshPromptSelections,
  parseStoredDshPromptSelections,
  type PromptAppend,
  type SystemPromptSettings,
} from './system-prompts.ts'
import {
  DEFAULT_AGENT_TEAM_MODE,
  parseAgentTeamMode,
  parseTeamSettings,
  type AgentTeamMode,
  type TeamSettings,
} from './team-settings.ts'

export { DEFAULT_AGENT_TEAM_MODE, parseAgentTeamMode, type AgentTeamMode }

/** Default model/effort a harness starts with when a session picks it. */
export interface HarnessDefaults {
  readonly model?: string
  readonly effort?: string
}

/** One model pinned to the picker's Favorites tab. */
export interface FavoriteModel {
  readonly harness: HarnessId
  readonly id: string
  readonly provider?: string
  readonly name?: string
}

/** One user selection as it was last committed in any Session. */
export interface LastHarnessSelection {
  readonly harness: HarnessId
  readonly mode: 'default' | 'plan'
  readonly model?: string
  readonly effort?: string
}

/** Selection a brand-new Session starts with. */
export interface SeededSelection {
  readonly harness: HarnessId
  readonly mode: 'default' | 'plan'
  readonly model?: string
  readonly effort?: string
}

/** The stored settings shape; unknown fields survive a round-trip. */
export interface RemoteBridgeSettings extends SystemPromptSettings, SelectionAvailability, ExperimentSettings {
  /** Presentation preferences shared by all Harnesses. */
  readonly appearance?: AppearanceSettings
  /** New connections use these local paths unless the Host profile pins the runtime. */
  readonly runtimePaths?: RuntimePaths
  /** Claude Code executable selected for new SDK connections. */
  readonly claudeRuntime?: ClaudeRuntime
  /** Reusable cross-Harness member roles; absent means no configured members. */
  readonly team?: TeamSettings
  /** How DSH's own sessions operate remote workspaces. */
  dshRemoteMode: 'native' | 'mcp'
  /** Per-Harness starting model and effort for new Sessions. */
  readonly defaults?: Readonly<Record<string, HarnessDefaults>>
  /** Whether new conversations preselect the last explicit Harness choice. */
  readonly rememberSelection?: boolean
  /** Last explicit Harness choice, including any external model; seeds new conversations. */
  readonly lastSelection?: Readonly<LastHarnessSelection>
  /** Handoff mode override; absent follows the deployment default. */
  readonly handoff?: {
    readonly mode?: 'auto' | 'summary' | 'notes' | 'minimal'
    readonly summaryBudgetTokens?: number
    readonly summaryTurnTimeoutMs?: number
    readonly notesFreshnessMs?: number
    readonly transcriptTailKiB?: number
    readonly envelopeCapKiB?: number
    /**
     * Route authoring the brief when the Session has no DSH request of its
     * own to borrow one from. The conversation's own route wins whenever it
     * exists, so this only covers a Session that has not run a routed DSH turn
     * yet; the approval reviewer's configuration is never used for it.
     */
    readonly summaryProvider?: string
    readonly summaryModel?: string
  }
  /** Shareable DSH tools enabled for third-party harnesses, by tool id. */
  readonly sharedTools?: Readonly<Record<string, boolean>>
  /**
   * DSH skill names materialized into every harness's own skills directory
   * each external turn, managed-marker policy included. The skill catalog a
   * federated leg carries names skills with one line only; a materialized
   * skill gives the harness the full body as a native skill.
   */
  readonly materializedSkills?: readonly string[]
  /** The permission preset the user last chose in any session. */
  readonly lastPermissionPreset?: string
  /** Last-chosen reasoning effort per model, keyed `<harness>/<model-id>`.
   * Recorded when a turn actually runs with that model and an explicit
   * effort; consulted when a model is re-selected without naming one.
   */
  readonly modelEfforts?: Readonly<Record<string, string>>
  /** Policy for official DSH Agent Teams: disabled (default), enabled, or manual per-session toggle. */
  readonly agentTeamMode?: AgentTeamMode
  /** Models pinned by the user to the model picker's Favorites tab. */
  readonly favoriteModels?: readonly FavoriteModel[]
  /** Whether the last selection was made from the Favorites tab or a Harness tab. */
  readonly lastPickerTab?: 'favorites' | 'harness'
  /** Per-device flag set once the user clicks the GitHub repository button to dismiss its star animation. */
  readonly githubStarClicked?: boolean
  /** Whether Together automatically checks for suite updates on DSH startup and every 6 hours. Defaults to true when omitted. */
  readonly autoCheckUpdates?: boolean
}

export const DEFAULT_REMOTE_BRIDGE_SETTINGS: RemoteBridgeSettings = {
  ...experiments({}),
  dshRemoteMode: 'native',
  promptSettingsVersion: PROMPT_SETTINGS_VERSION,
  systemPromptAppend: { enabled: true, text: '' },
}

/** Marker file dsh-remote-ssh leaves in every mirror workspace. */
export interface RemoteSshMarker {
  readonly profileId?: string
  readonly host?: string
  readonly port?: number
  readonly user?: string
  readonly keyPath?: string
  readonly proxyJump?: string
  readonly remotePath?: string
}

/** Absolute path of the settings document. */
export function remoteBridgeSettingsPath(dshHome?: string): string {
  const root = dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(root, 'federated-harness', 'settings.json')
}

/** @returns The local Claude selection, defaulting only for settings without this field. */
export function readSavedClaudeRuntime(): ClaudeRuntime {
  const value = readRawDocument(remoteBridgeSettingsPath()).claudeRuntime
  return value === undefined ? { source: 'sdk' } : claudeRuntimeSchema.parse(value)
}

/** Read only path overrides without decoding unrelated settings. */
export function readSavedRuntimePaths(path: string = remoteBridgeSettingsPath()): RuntimePaths {
  let raw: Record<string, unknown>
  try {
    raw = readRawDocument(path)
  } catch (error) {
    // An unreadable or malformed settings file supplies no user path overrides.
    if (error instanceof Error) return {}
    throw error
  }
  return parseStoredRuntimePaths(raw.runtimePaths)
}

/** Read legacy fields with defaults; reject malformed configured members or delegation policy. */
export function readRemoteBridgeSettings(path: string = remoteBridgeSettingsPath()): RemoteBridgeSettings {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { ...DEFAULT_REMOTE_BRIDGE_SETTINGS }
  }
  if (parsed === null || typeof parsed !== 'object') return { ...DEFAULT_REMOTE_BRIDGE_SETTINGS }
  const claudeRuntime = claudeRuntimeSchema.safeParse('claudeRuntime' in parsed ? parsed.claudeRuntime : undefined)
  const runtimePaths = parseStoredRuntimePaths((parsed as { runtimePaths?: unknown }).runtimePaths)
  const appearance = appearanceSchema.safeParse((parsed as { appearance?: unknown }).appearance)
  const mode = (parsed as { dshRemoteMode?: unknown }).dshRemoteMode
  const remember = (parsed as { rememberSelection?: unknown }).rememberSelection
  const lastSelection = parseLastSelection((parsed as { lastSelection?: unknown }).lastSelection)
  const handoff = parseHandoffSettings((parsed as { handoff?: unknown }).handoff)
  const sharedTools = parseSharedTools((parsed as { sharedTools?: unknown }).sharedTools)
  const materializedSkills = (parsed as { materializedSkills?: unknown }).materializedSkills
  const skills = Array.isArray(materializedSkills)
    ? materializedSkills.filter((name): name is string => typeof name === 'string' && name.trim() !== '')
    : undefined
  const rawPromptVersion = (parsed as { promptSettingsVersion?: unknown }).promptSettingsVersion
  const rawSystemPromptAppend = parseSystemPromptAppend((parsed as { systemPromptAppend?: unknown }).systemPromptAppend)
  const systemPromptAppend = migrateLegacySystemPromptAppend(rawSystemPromptAppend, rawPromptVersion)
  const harnessSystemPrompts = parseHarnessSystemPrompts((parsed as { harnessSystemPrompts?: unknown }).harnessSystemPrompts)
  const dshPromptSections = parseStoredDshPromptSelections((parsed as { dshPromptSections?: unknown }).dshPromptSections)
  const parsedModelEfforts = parseModelEfforts((parsed as { modelEfforts?: unknown }).modelEfforts)
  const parsedAgentTeamMode = parseAgentTeamMode((parsed as { agentTeamMode?: unknown }).agentTeamMode)
  const parsedFavoriteModels = parseFavoriteModels((parsed as { favoriteModels?: unknown }).favoriteModels)
  const rawLastPickerTab = (parsed as { lastPickerTab?: unknown }).lastPickerTab
  const parsedLastPickerTab = rawLastPickerTab === 'favorites' || rawLastPickerTab === 'harness' ? rawLastPickerTab : undefined
  return {
    ...experiments(parsed),
    ...(appearance.success ? { appearance: appearance.data } : {}),
    ...(claudeRuntime.success ? { claudeRuntime: claudeRuntime.data } : {}),
    ...(Object.keys(runtimePaths).length === 0 ? {} : { runtimePaths }),
    dshRemoteMode: mode === 'mcp' ? 'mcp' : 'native',
    ...((parsed as { team?: unknown }).team === undefined ? {} : {
      team: parseTeamSettings((parsed as { team: unknown }).team),
    }),
    ...(typeof remember === 'boolean' ? { rememberSelection: remember } : {}),
    ...(typeof (parsed as { disabled?: unknown }).disabled === 'object' && (parsed as { disabled: object }).disabled !== null
      ? { disabled: (parsed as { disabled: Record<string, boolean> }).disabled }
      : {}),
    ...(typeof (parsed as { defaults?: unknown }).defaults === 'object' && (parsed as { defaults: object }).defaults !== null
      ? { defaults: (parsed as { defaults: Record<string, HarnessDefaults> }).defaults }
      : {}),
    ...modelAvailabilityField(parsed),
    ...(lastSelection === undefined ? {} : { lastSelection }),
    ...(handoff === undefined ? {} : { handoff }),
    ...(sharedTools === undefined ? {} : { sharedTools }),
    ...(skills === undefined || skills.length === 0 ? {} : { materializedSkills: skills }),
    promptSettingsVersion: PROMPT_SETTINGS_VERSION,
    systemPromptAppend,
    ...((parsed as { debugOutgoingInstructions?: unknown }).debugOutgoingInstructions === true ? { debugOutgoingInstructions: true } : {}),
    ...((parsed as { userMessageOnly?: unknown }).userMessageOnly === true ? { userMessageOnly: true } : {}),
    ...(harnessSystemPrompts === undefined ? {} : { harnessSystemPrompts }),
    ...(dshPromptSections === undefined || (dshPromptSections.shared === undefined && dshPromptSections.harnesses === undefined)
      ? {}
      : { dshPromptSections }),
    ...(typeof (parsed as { lastPermissionPreset?: unknown }).lastPermissionPreset === 'string'
      ? { lastPermissionPreset: (parsed as { lastPermissionPreset: string }).lastPermissionPreset }
      : {}),
    ...(parsedModelEfforts === undefined ? {} : { modelEfforts: parsedModelEfforts }),
    ...(parsedAgentTeamMode === undefined ? {} : { agentTeamMode: parsedAgentTeamMode }),
    ...(parsedFavoriteModels === undefined ? {} : { favoriteModels: parsedFavoriteModels }),
    ...(parsedLastPickerTab === undefined ? {} : { lastPickerTab: parsedLastPickerTab }),
    ...((parsed as { githubStarClicked?: unknown }).githubStarClicked === true ? { githubStarClicked: true } : {}),
    ...(typeof (parsed as { autoCheckUpdates?: unknown }).autoCheckUpdates === 'boolean'
      ? { autoCheckUpdates: (parsed as { autoCheckUpdates: boolean }).autoCheckUpdates }
      : {}),
  }
}

/** Parse independent additions only for supported Harness ids. */
function parseHarnessSystemPrompts(value: unknown): RemoteBridgeSettings['harnessSystemPrompts'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const input = value as Record<string, unknown>
  const result: Partial<Record<typeof PROMPT_HARNESSES[number], PromptAppend>> = {}
  for (const harness of PROMPT_HARNESSES) {
    const addition = parseSystemPromptAppend(input[harness], true)
    if (addition !== undefined) result[harness] = addition
  }
  return Object.keys(result).length === 0 ? undefined : result
}

/** Validate per-model effort memory; a malformed record reads as absent. */
export function parseModelEfforts(value: unknown): Readonly<Record<string, string>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const parsed: Record<string, string> = {}
  for (const [key, effort] of Object.entries(value as Record<string, unknown>)) {
    if (typeof effort === 'string' && effort !== '' && key.includes('/')) parsed[key] = effort
  }
  return Object.keys(parsed).length === 0 ? undefined : parsed
}

/** Validate and deduplicate pinned favorite models; malformed entries are skipped. */
export function parseFavoriteModels(value: unknown): readonly FavoriteModel[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<string>()
  const result: FavoriteModel[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (!isHarness(record.harness) || typeof record.id !== 'string' || record.id.trim() === '') continue
    const id = record.id.trim()
    const provider = typeof record.provider === 'string' && record.provider.trim() !== '' ? record.provider.trim() : undefined
    const name = typeof record.name === 'string' && record.name.trim() !== '' ? record.name.trim() : undefined
    const dedupeKey = `${record.harness}\0${provider ?? ''}\0${id}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    result.push({
      harness: record.harness,
      id,
      ...(provider === undefined ? {} : { provider }),
      ...(name === undefined ? {} : { name }),
    })
  }
  return result
}

/** Validate the system-prompt fragment; a malformed record reads as absent. */
function parseSystemPromptAppend(value: unknown, allowInheritShared = false): PromptAppend | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const input = value as Record<string, unknown>
  const parsed: PromptAppend = {
    ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
    ...(typeof input.text === 'string' ? { text: input.text } : {}),
    ...(allowInheritShared && typeof input.inheritShared === 'boolean' ? { inheritShared: input.inheritShared } : {}),
  }
  return Object.keys(parsed).length === 0 ? undefined : parsed
}

/** Validate the handoff override; a malformed record reads as absent. */
function parseHandoffSettings(value: unknown): NonNullable<RemoteBridgeSettings['handoff']> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const input = value as Record<string, unknown>
  const mode = input.mode
  if (mode !== undefined && mode !== 'auto' && mode !== 'summary' && mode !== 'notes' && mode !== 'minimal') {
    return undefined
  }
  const positive = (candidate: unknown): number | undefined =>
    typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0 ? candidate : undefined
  const budget = positive(input.summaryBudgetTokens)
  const timeout = positive(input.summaryTurnTimeoutMs)
  const freshness = positive(input.notesFreshnessMs)
  const tail = positive(input.transcriptTailKiB)
  const cap = positive(input.envelopeCapKiB)
  // The fallback summary route is a provider/model pair: half a route names no
  // callable target, so a lone field reads as absent rather than as a partial
  // override the runtime would have to reject at turn time.
  const summaryProvider = typeof input.summaryProvider === 'string' && input.summaryProvider.trim() !== ''
    ? input.summaryProvider.trim()
    : undefined
  const summaryModel = typeof input.summaryModel === 'string' && input.summaryModel.trim() !== ''
    ? input.summaryModel.trim()
    : undefined
  const summaryRoute = summaryProvider !== undefined && summaryModel !== undefined
    ? { summaryProvider, summaryModel }
    : {}
  const handoff: NonNullable<RemoteBridgeSettings['handoff']> = {
    ...(mode === undefined ? {} : { mode }),
    ...(budget === undefined ? {} : { summaryBudgetTokens: budget }),
    ...(timeout === undefined ? {} : { summaryTurnTimeoutMs: timeout }),
    ...(freshness === undefined ? {} : { notesFreshnessMs: freshness }),
    ...(tail === undefined ? {} : { transcriptTailKiB: tail }),
    ...(cap === undefined ? {} : { envelopeCapKiB: cap }),
    ...summaryRoute,
  }
  return Object.keys(handoff).length === 0 ? undefined : handoff
}

/** Validate the shared-tools map; malformed entries read as absent. */
function parseSharedTools(value: unknown): Readonly<Record<string, boolean>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const enabled: Record<string, boolean> = {}
  for (const [id, enabledValue] of Object.entries(value as Record<string, unknown>)) {
    if (typeof enabledValue === 'boolean') enabled[id] = enabledValue
  }
  return Object.keys(enabled).length === 0 ? undefined : enabled
}

function isHarnessId(value: unknown): value is LastHarnessSelection['harness'] {
  return isHarness(value)
}

function isMode(value: unknown): value is LastHarnessSelection['mode'] {
  return value === 'default' || value === 'plan'
}

/** Validate one stored selection; a malformed record reads as absent. */
function parseLastSelection(value: unknown): LastHarnessSelection | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const input = value as Record<string, unknown>
  if (!isHarnessId(input.harness) || !isMode(input.mode)) return undefined
  return {
    harness: input.harness,
    mode: input.mode,
    ...(typeof input.model === 'string' && input.model.length > 0 ? { model: input.model } : {}),
    ...(typeof input.effort === 'string' && input.effort.length > 0 ? { effort: input.effort } : {}),
  }
}

/**
 * Selection a brand-new Session starts with: the remembered last selection
 * when remembering is on, else the Bundle's new-conversation default. A model
 * or effort the chosen route does not carry itself falls back to the
 * per-harness panel default before staying unset.
 * @param settings - stored settings document.
 * @param defaults - Bundle-configured new-conversation default.
 * @returns the selection every fresh Session state and the projection seed with.
 */
export function seedSelectionFrom(
  settings: RemoteBridgeSettings,
  defaults: SeededSelection,
): SeededSelection {
  const previous = settings.rememberSelection === false ? undefined : settings.lastSelection
  const last = previous !== undefined && harnessAvailable(settings, previous.harness)
    && (previous.model === undefined || modelAvailable(settings, previous.harness, previous.model)) ? previous : undefined
  const base: SeededSelection = last === undefined
    ? (harnessAvailable(settings, defaults.harness) ? defaults : { harness: 'dsh', mode: defaults.mode })
    : {
        harness: last.harness,
        mode: last.mode,
        ...(last.model === undefined ? {} : { model: last.model }),
        ...(last.effort === undefined ? {} : { effort: last.effort }),
      }
  if (base.model !== undefined) return modelAvailable(settings, base.harness, base.model)
    ? base : { harness: 'dsh', mode: base.mode }
  const panel = settings.defaults?.[base.harness]
  if (panel?.model !== undefined && !modelAvailable(settings, base.harness, panel.model)) return base
  return {
    ...base,
    ...(panel?.model === undefined ? {} : { model: panel.model }),
    ...(base.effort === undefined && panel?.effort !== undefined ? { effort: panel.effort } : {}),
  }
}

function modelAvailabilityField(parsed: object): { modelAvailability?: ModelAvailability } {
  const value = parseModelAvailability('modelAvailability' in parsed ? parsed.modelAvailability : undefined)
  return value === undefined ? {} : { modelAvailability: value }
}

/** Persist the settings (creating the directory on demand). */
export function writeRemoteBridgeSettings(settings: RemoteBridgeSettings, path: string = remoteBridgeSettingsPath()): void {
  const merged: Record<string, unknown> = { ...readRawDocument(path), ...settings }
  if ('dshPromptSections' in settings) {
    const normalized = normalizeDshPromptSelections(settings.dshPromptSections)
    if (normalized.shared === undefined && normalized.harnesses === undefined) {
      delete merged.dshPromptSections
    } else {
      merged.dshPromptSections = normalized
    }
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
}

function readRawDocument(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {}
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid Harness settings document; refusing to overwrite it.')
  return { ...(parsed as Record<string, unknown>) }
}

/** The MCP server launch dsh-remote-ssh exposes for a mirror workspace. */
export interface RemoteMcpCommand {
  readonly command: string
  readonly args: readonly string[]
  /** Environment entries required by the launch command, such as Electron Node mode. */
  readonly env?: Readonly<Record<string, string>>
}

/**
 * Resolve the environment needed to execute a Node-based MCP command from an
 * Electron host.
 * @param electronVersion - Electron version when the caller is Electron-hosted.
 * @returns Environment entries for Electron Node mode, or undefined for Node hosts.
 */
export function remoteMcpEnvironment(electronVersion: string | undefined = process.versions.electron): Readonly<Record<string, string>> | undefined {
  return electronVersion === undefined ? undefined : { ELECTRON_RUN_AS_NODE: '1' }
}

/** Resolve the marker + server command for a workspace cwd, or null when local. */
export function remoteWorkspaceBridge(cwd: string, pluginRoot: string): RemoteSshMarker & { mcp: RemoteMcpCommand } | null {
  try {
    const markerPath = join(cwd, '.remote-ssh.json')
    if (!existsSync(markerPath)) return null
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as RemoteSshMarker
    const env = remoteMcpEnvironment()
    return {
      ...marker,
      mcp: {
        command: process.execPath,
        args: [join(pluginRoot, 'lib', 'mcp-server.js'), cwd],
        ...(env === undefined ? {} : { env }),
      },
    }
  } catch {
    return null
  }
}
