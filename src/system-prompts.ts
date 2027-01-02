import { HARNESS_IDS } from './harness-ids.ts'
/**
 * Tiered system-prompt model, legacy migration, and per-Harness composition
 * without Host dependencies.
 *
 * Prompt layers (in assembly order):
 * 1. Collaboration prompt (built-in, read-only, always active).
 * 2. DSH prompt sections (discovered generically from DSH `systemPrompt`,
 *    resolved via: Engine baseline -> Shared opt-in -> Per-Harness override).
 * 3. Custom prompts (Shared custom + Per-Harness custom, with optional opt-out
 *    of Shared custom on individual Harnesses).
 *
 * @module dsh-federated-harness/system-prompts
 */
import type { HarnessId } from './contracts.ts'

/** Harnesses with independently configurable prompt additions. */
export const PROMPT_HARNESSES = HARNESS_IDS

/** Current prompt settings schema revision. */
export const PROMPT_SETTINGS_VERSION = 2 as const

/** Together-owned DSH sections excluded from the selectable DSH prompt list. */
export const TOGETHER_USER_SECTION_NAME = 'federated-harness:user-system-prompt'
export const TOGETHER_INTERNAL_SECTION_NAMES: ReadonlySet<string> = new Set([
  TOGETHER_USER_SECTION_NAME,
  'federated-member',
])

/** Built-in, read-only collaboration instructions shared across all Harnesses. */
export const COLLABORATION_SYSTEM_PROMPT = `You collaborate with the user through DeepSeek Harness (DSH). Your ordinary text output appears in the DSH interface. Preserve your current Harness identity, native instructions, and capabilities.

# Collaboration

- The same conversation may continue across different Harnesses. Read the handoff information when taking over. If history is insufficient, use the provided context tools instead of guessing.
- For substantive work with shared notes tools, load dsh-federated-notes and maintain compact session checkpoints; curate only verified reusable facts into project notes. Before authorized delegation, load dsh-team-members.

# Tools and permissions

- Use only the tools currently provided. Prefer DSH tools when scope, permissions, and capabilities are equivalent; use native Harness tools when native capabilities are needed.
- Respect DSH permissions and approvals. If an operation is denied, adjust your approach rather than switching tools to bypass the restriction.
- Avoid shell commands that can block indefinitely on stdin (such as piping an empty expansion into \`head\` or \`cat\`), and stop any temporary or stuck non-daemon background tasks before ending a turn so the session settles cleanly.

# Output

- Keep replies concise, friendly, and natural. Clearly distinguish completed work, verified results, and pending work.
- When a key explanation refers to a file, use a clickable Markdown file link, such as [example.ts](src/example.ts). For a specific line, use [example.ts:24](src/example.ts#L24). Workspace-relative and absolute paths are supported; do not present paths only in backticks.
- When the user needs a standalone file deliverable, use the provided DSH delivery tool (present or its DSH bridge). If it is unavailable, end with file links and brief descriptions of the outputs. Ordinary code edits do not require extra delivery cards.`

/** Backwards-compatible alias for the built-in collaboration prompt. */
export const DEFAULT_SYSTEM_PROMPT = COLLABORATION_SYSTEM_PROMPT

/** One independently enabled custom prompt addition; an empty string is intentional. */
export interface PromptAppend {
  readonly enabled?: boolean
  readonly text?: string
  /**
   * Only meaningful on per-Harness custom prompts: whether to include the
   * shared custom prompt before this Harness's own text. Defaults to true.
   */
  readonly inheritShared?: boolean
}

/** Stored per-Harness override for one DSH system prompt section. */
export type DshSectionOverride = 'on' | 'off'

/** Patch value for one per-Harness DSH section override; `'inherit'` clears it. */
export type DshSectionOverridePatch = DshSectionOverride | 'inherit'

/** Persisted DSH prompt section selection across Shared and individual Harnesses. */
export interface DshPromptSelections {
  /**
   * Sections enabled in the Shared (`统一`) layer.
   * Only `true` entries are stored; absent means "no opinion" (follow each
   * Harness's baseline: ON for `dsh`, OFF for external Harnesses).
   */
  readonly shared?: Readonly<Record<string, boolean>>
  /**
   * Per-Harness overrides by HarnessId -> section name -> `'on' | 'off'`.
   * Absent entries inherit from `Base + Shared`.
   */
  readonly harnesses?: Readonly<Partial<Record<HarnessId, Readonly<Record<string, DshSectionOverride>>>>>
}

/** Partial HTTP/UI patch for updating DSH prompt section selections. */
export interface DshPromptSelectionsPatch {
  readonly shared?: Readonly<Record<string, boolean>>
  readonly harnesses?: Readonly<Partial<Record<HarnessId, Readonly<Record<string, DshSectionOverridePatch>>>>>
}

/** Generic category derived strictly from a DSH section's namespace prefix. */
export type DshSectionCategory = 'core' | 'tool' | 'mcp' | 'plugin'

/** One discovered DSH system prompt section exposed to Settings UI. */
export interface DshPromptSectionInfo {
  /** Live plugin instructions for external engines; never written to the native section cache. */
  readonly externalText?: string
  readonly alwaysShared?: boolean
  readonly name: string
  readonly text: string
  readonly chars: number
  readonly category: DshSectionCategory
  readonly index: number
}

/** Catalog response returned by the Host prompt-sections endpoint. */
export interface DshPromptCatalog {
  readonly source: 'live' | 'cached' | 'global' | 'unavailable'
  readonly sections: readonly DshPromptSectionInfo[]
  readonly agentId?: string
  readonly updatedAt?: string
  readonly collaborationPrompt: string
}

/** Why a DSH prompt section is enabled or disabled for a given Harness. */
export type DshSectionOrigin =
  | 'dsh-native'
  | 'shared'
  | 'override-on'
  | 'override-off'
  | 'default-off'

/** Computed effective state of one DSH section on one Harness. */
export interface ResolvedDshSectionState {
  readonly enabled: boolean
  readonly origin: DshSectionOrigin
  readonly inherited: boolean
  readonly override?: DshSectionOverride
}

/** Persisted prompt settings shared by the Host and settings UI. */
export interface SystemPromptSettings {
  /** Record outgoing external-Harness instructions in the local session. Off by default. */
  readonly debugOutgoingInstructions?: boolean
  /**
   * Send only human-authored messages to external Harnesses. DSH context
   * injected as user-role messages (memory, skill catalog, runtime reminders)
   * stays in the DSH session and is not forwarded; switching engines starts the
   * target without a handoff summary. Off by default.
   */
  readonly userMessageOnly?: boolean
  /** Schema revision (`2` separates built-in collaboration prompt from custom text). */
  readonly promptSettingsVersion?: typeof PROMPT_SETTINGS_VERSION
  readonly systemPromptAppend?: PromptAppend
  readonly harnessSystemPrompts?: Readonly<Partial<Record<HarnessId, PromptAppend>>>
  readonly dshPromptSections?: DshPromptSelections
}

/** Options supplied by the runtime when assembling the prompt for one turn. */
export interface ComposeSystemPromptOptions {
  /**
   * Already-ordered, deduplicated, rendered DSH prompt section texts selected
   * for an external Harness turn. Ignored for `'dsh'` because native DSH turns
   * receive their sections directly through `ctx.systemPrompt.assemble()`.
   */
  readonly dshSections?: readonly string[]
}

/**
 * Classify a DSH section name into a generic UI group using only standard
 * namespace prefixes (never hardcoding local third-party plugin names).
 * @param name - DSH section name.
 * @returns Generic category key.
 */
export function classifyDshSectionCategory(name: string): DshSectionCategory {
  if (name.startsWith('tool:')) return 'tool'
  if (name.startsWith('mcp:') || name.startsWith('mcp-')) return 'mcp'
  if (
    name.startsWith('harness:')
    || name.startsWith('deployment:')
    || name.startsWith('plan:')
    || name.startsWith('team:')
    || name === 'file-reference'
    || name === 'structured-output'
    || name === 'web-surface'
    || name === 'deliverable-file-references'
    || name === 'ptc-only'
    || name === 'tools-sdk'
  ) {
    return 'core'
  }
  return 'plugin'
}

/**
 * Resolve one DSH section's effective state on one Harness using Plan A:
 * `Engine Baseline (DSH=ON, external=OFF) -> Shared Opt-in -> Per-Harness Override`.
 * @param selections - Stored DSH prompt section selections.
 * @param harness - Target Harness.
 * @param sectionName - DSH section name.
 * @returns Effective enabled state, origin label, inherited value, and explicit override.
 */
export function resolveDshSectionState(
  selections: DshPromptSelections | undefined,
  harness: HarnessId,
  sectionName: string,
): ResolvedDshSectionState {
  const baseline = harness === 'dsh'
  const sharedOn = selections?.shared?.[sectionName] === true
  const inherited = baseline || sharedOn
  const override = selections?.harnesses?.[harness]?.[sectionName]
  if (override === 'on') {
    return { enabled: true, origin: 'override-on', inherited, override }
  }
  if (override === 'off') {
    return { enabled: false, origin: 'override-off', inherited, override }
  }
  if (sharedOn) {
    return { enabled: true, origin: 'shared', inherited: true }
  }
  if (baseline) {
    return { enabled: true, origin: 'dsh-native', inherited: true }
  }
  return { enabled: false, origin: 'default-off', inherited: false }
}

/**
 * Compute the minimal next override value when toggling a DSH section on one
 * Harness. Returning to the inherited value always collapses cleanly to `'inherit'`.
 * @param selections - Current stored selections.
 * @param harness - Target Harness.
 * @param sectionName - Section being toggled.
 * @param targetEnabled - Desired enabled state; defaults to flipping current state.
 * @returns Minimal override patch (`'on'`, `'off'`, or `'inherit'`).
 */
export function nextDshSectionOverride(
  selections: DshPromptSelections | undefined,
  harness: HarnessId,
  sectionName: string,
  targetEnabled?: boolean,
): DshSectionOverridePatch {
  const current = resolveDshSectionState(selections, harness, sectionName)
  const desired = targetEnabled ?? !current.enabled
  if (desired === current.inherited) return 'inherit'
  return desired ? 'on' : 'off'
}

/**
 * Fast-path check for whether an external Harness has any potentially enabled
 * DSH prompt section (avoids calling `systemPrompt.assemble()` when all are off).
 * @param selections - Stored selections.
 * @param harness - Target Harness.
 * @returns True if at least one DSH section may be enabled for this Harness.
 */
export function hasAnyEnabledDshSection(
  selections: DshPromptSelections | undefined,
  harness: HarnessId,
): boolean {
  if (harness === 'dsh') return true
  if (selections === undefined) return false
  const overrides = selections.harnesses?.[harness]
  if (overrides !== undefined) {
    for (const value of Object.values(overrides)) {
      if (value === 'on') return true
    }
  }
  if (selections.shared !== undefined) {
    for (const [name, enabled] of Object.entries(selections.shared)) {
      if (enabled === true && overrides?.[name] !== 'off') return true
    }
  }
  return false
}

/**
 * Collect every section name referenced in stored settings (useful so offline
 * or previously cached overrides remain visible and resettable in Settings UI).
 * @param selections - Stored selections.
 * @returns Sorted unique section names.
 */
export function referencedDshSectionNames(selections: DshPromptSelections | undefined): string[] {
  if (selections === undefined) return []
  const names = new Set<string>()
  if (selections.shared !== undefined) {
    for (const [name, enabled] of Object.entries(selections.shared)) {
      if (enabled === true) names.add(name)
    }
  }
  if (selections.harnesses !== undefined) {
    for (const harness of PROMPT_HARNESSES) {
      const overrides = selections.harnesses[harness]
      if (overrides === undefined) continue
      for (const name of Object.keys(overrides)) names.add(name)
    }
  }
  return [...names].sort()
}

/**
 * Normalize and drop redundant entries (`false` in `shared`, `'inherit'` in
 * `harnesses`, empty maps) from a DSH section selections object.
 * @param selections - Candidate selections.
 * @returns Canonical stored object (empty `{}` when nothing is set).
 */
export function normalizeDshPromptSelections(selections: DshPromptSelections | DshPromptSelectionsPatch | undefined): DshPromptSelections {
  if (selections === undefined) return {}
  const shared: Record<string, boolean> = {}
  if (selections.shared !== undefined) {
    for (const [name, enabled] of Object.entries(selections.shared)) {
      const trimmed = name.trim()
      if (trimmed !== '' && !TOGETHER_INTERNAL_SECTION_NAMES.has(trimmed) && enabled === true) {
        shared[trimmed] = true
      }
    }
  }
  const harnesses: Partial<Record<HarnessId, Record<string, DshSectionOverride>>> = {}
  if (selections.harnesses !== undefined) {
    for (const harness of PROMPT_HARNESSES) {
      const map: Readonly<Record<string, DshSectionOverridePatch>> | undefined = selections.harnesses[harness]
      if (map === undefined) continue
      const clean: Record<string, DshSectionOverride> = {}
      for (const [name, value] of Object.entries(map)) {
        const trimmed = name.trim()
        if (trimmed === '' || TOGETHER_INTERNAL_SECTION_NAMES.has(trimmed)) continue
        if (value === 'on' || value === 'off') clean[trimmed] = value
      }
      if (Object.keys(clean).length > 0) harnesses[harness] = clean
    }
  }
  return {
    ...(Object.keys(shared).length === 0 ? {} : { shared }),
    ...(Object.keys(harnesses).length === 0 ? {} : { harnesses }),
  }
}

/**
 * Merge a partial DSH prompt section patch onto a stored selection document.
 * Setting a `shared` entry to `false` removes it; setting a `harnesses` entry
 * to `'inherit'` removes that override.
 * @param current - Current stored selections.
 * @param patch - Partial incoming update.
 * @returns Normalized merged selections.
 */
export function mergeDshPromptSelections(
  current: DshPromptSelections | undefined,
  patch: DshPromptSelectionsPatch | undefined,
): DshPromptSelections | undefined {
  if (patch === undefined) return current
  const shared: Record<string, boolean> = { ...(current?.shared ?? {}) }
  if (patch.shared !== undefined) {
    for (const [name, value] of Object.entries(patch.shared)) {
      if (value === true) shared[name] = true
      else delete shared[name]
    }
  }
  const harnesses: Partial<Record<HarnessId, Record<string, DshSectionOverride>>> = {}
  for (const harness of PROMPT_HARNESSES) {
    const existing = current?.harnesses?.[harness]
    const incoming = patch.harnesses?.[harness]
    if (existing === undefined && incoming === undefined) continue
    const nextMap: Record<string, DshSectionOverride> = { ...(existing ?? {}) }
    if (incoming !== undefined) {
      for (const [name, value] of Object.entries(incoming)) {
        if (value === 'on' || value === 'off') nextMap[name] = value
        else delete nextMap[name]
      }
    }
    if (Object.keys(nextMap).length > 0) harnesses[harness] = nextMap
  }
  return normalizeDshPromptSelections({ shared, harnesses })
}

/**
 * Merge two queued client patches before they are posted, preserving explicit
 * `false` / `'inherit'` removals so the server receives every deletion.
 * @param pending - Earlier unsent patch.
 * @param next - Newer patch.
 * @returns Combined patch, or undefined when both are absent.
 */
export function mergeDshPromptSelectionsPatch(
  pending: DshPromptSelectionsPatch | undefined,
  next: DshPromptSelectionsPatch | undefined,
): DshPromptSelectionsPatch | undefined {
  if (pending === undefined) return next
  if (next === undefined) return pending
  const shared = pending.shared !== undefined || next.shared !== undefined
    ? { ...(pending.shared ?? {}), ...(next.shared ?? {}) }
    : undefined
  const harnesses: Partial<Record<HarnessId, Record<string, DshSectionOverridePatch>>> = {}
  for (const harness of PROMPT_HARNESSES) {
    const a = pending.harnesses?.[harness]
    const b = next.harnesses?.[harness]
    if (a === undefined && b === undefined) continue
    harnesses[harness] = { ...(a ?? {}), ...(b ?? {}) }
  }
  return {
    ...(shared === undefined ? {} : { shared }),
    ...(Object.keys(harnesses).length === 0 ? {} : { harnesses }),
  }
}

/**
 * Parse a persisted `dshPromptSections` object from disk; malformed entries are
 * silently dropped so a corrupt field never blocks loading settings.
 * @param value - Raw parsed JSON field.
 * @returns Validated selections, or undefined when absent/malformed.
 */
export function parseStoredDshPromptSelections(value: unknown): DshPromptSelections | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const input = value as Record<string, unknown>
  const shared: Record<string, boolean> = {}
  if (typeof input.shared === 'object' && input.shared !== null && !Array.isArray(input.shared)) {
    for (const [name, enabled] of Object.entries(input.shared as Record<string, unknown>)) {
      if (typeof enabled === 'boolean' && enabled) shared[name] = true
    }
  }
  const harnesses: Partial<Record<HarnessId, Record<string, DshSectionOverride>>> = {}
  if (typeof input.harnesses === 'object' && input.harnesses !== null && !Array.isArray(input.harnesses)) {
    const rawHarnesses = input.harnesses as Record<string, unknown>
    for (const harness of PROMPT_HARNESSES) {
      const rawMap = rawHarnesses[harness]
      if (typeof rawMap !== 'object' || rawMap === null || Array.isArray(rawMap)) continue
      const clean: Record<string, DshSectionOverride> = {}
      for (const [name, override] of Object.entries(rawMap as Record<string, unknown>)) {
        if (override === 'on' || override === 'off') clean[name] = override
      }
      if (Object.keys(clean).length > 0) harnesses[harness] = clean
    }
  }
  return normalizeDshPromptSelections({ shared, harnesses })
}

/**
 * Strip the built-in collaboration prompt from a legacy `systemPromptAppend`
 * value so upgrading never duplicates the collaboration instructions.
 * @param raw - Stored `systemPromptAppend` entry.
 * @param version - Stored `promptSettingsVersion`, if present.
 * @returns Migrated `PromptAppend` holding only user custom text.
 */
export function migrateLegacySystemPromptAppend(
  raw: PromptAppend | undefined,
  version: unknown,
): PromptAppend {
  if (version === PROMPT_SETTINGS_VERSION) {
    return {
      enabled: raw?.enabled !== false,
      text: raw?.text ?? '',
    }
  }
  const enabled = raw?.enabled !== false
  const text = raw?.text
  if (text === undefined) return { enabled, text: '' }
  const trimmed = text.trim()
  const builtInTrimmed = COLLABORATION_SYSTEM_PROMPT.trim()
  if (trimmed === '' || trimmed === builtInTrimmed) {
    return { enabled, text: '' }
  }
  if (trimmed.startsWith(builtInTrimmed)) {
    const remainder = trimmed.slice(builtInTrimmed.length).trim()
    return { enabled, text: remainder }
  }
  return { enabled, text }
}

/**
 * Extract the effective shared custom text without duplicating the built-in
 * collaboration prompt even when called on an un-migrated in-memory settings object.
 */
function resolveSharedCustomText(settings: SystemPromptSettings): string {
  const migrated = migrateLegacySystemPromptAppend(settings.systemPromptAppend, settings.promptSettingsVersion)
  if (migrated.enabled === false) return ''
  return (migrated.text ?? '').trim()
}

/**
 * Compose the final prompt text for a Harness turn:
 * - External Harnesses: `Collaboration + Selected DSH Sections + Shared Custom + Harness Custom`.
 * - Native DSH: `Collaboration + Shared Custom + Harness Custom` (DSH sections
 *   are filtered directly in `ctx.systemPrompt`'s assemble waterfall).
 * @param settings - Stored prompt settings.
 * @param harness - Harness receiving the instructions.
 * @param options - Optional pre-rendered DSH sections for external Harnesses.
 * @returns The assembled prompt string.
 */
export function systemPromptFor(
  settings: SystemPromptSettings,
  harness: HarnessId,
  options?: ComposeSystemPromptOptions,
): string | undefined {
  const own = settings.harnessSystemPrompts?.[harness]
  const sharedCustom = own?.inheritShared === false ? '' : resolveSharedCustomText(settings)
  const ownCustom = own?.enabled === false ? '' : (own?.text ?? '').trim()
  const dshSections = harness === 'dsh'
    ? []
    : (options?.dshSections ?? []).map(text => text.trim()).filter(text => text !== '')
  const parts = [
    COLLABORATION_SYSTEM_PROMPT.trim(),
    ...dshSections,
    sharedCustom,
    ownCustom,
  ].filter(text => text !== '')
  return parts.length === 0 ? undefined : parts.join('\n\n')
}
