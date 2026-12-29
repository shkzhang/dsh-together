/**
 * Shared wire contract and pure UI helpers for unified plugin-level sharing of
 * DSH tools and system prompt sections.
 *
 * Host-safe and browser-safe: zero Node built-in imports.
 * @module dsh-together/plugin-bundles-contract
 */

import type { HarnessId } from './contracts.ts'
import {
  PROMPT_HARNESSES,
  resolveDshSectionState,
  type DshPromptCatalog,
  type DshPromptSectionInfo,
  type DshPromptSelections,
  type DshPromptSelectionsPatch,
} from './system-prompts.ts'

/** Host HTTP endpoint serving unified plugin/MCP/official tool + prompt bundles. */
export const SHARED_CAPABILITIES_CATALOG_ROUTE = '/federated-harness/api/shared-capabilities/catalog'

/** High-level ownership category for a unified capability bundle. */
export type CapabilityBundleKind = 'plugin' | 'mcp' | 'official' | 'core'

/** Provenance explaining how tools and prompt sections were grouped into a bundle. */
export type CapabilityAttributionSource =
  | 'explicit'
  | 'mcp'
  | 'guidance'
  | 'static-scan'
  | 'heuristic'
  | 'ungrouped'

/** Well-known fallback bundle IDs whose labels are localized in the client. */
export const OFFICIAL_STANDALONE_BUNDLE_ID = 'official:standalone'
export const CORE_PROMPTS_BUNDLE_ID = 'core:prompts'

/** Local development package names corresponding to curated Together companion extensions. */
const TOGETHER_COMPANION_LOCAL_PACKAGES = new Set<string>([
  'dsh-orbit',
  'dsh-side-chat',
  'dsh-smart-titles',
  'dsh-goal-plus',
  'dsh-intelligent-ui',
  'dsh-style-plus',
  'dsh-rewind',
  'dsh-cc-switch',
  'dsh-remote-ssh',
])

/**
 * Return true when `packageName` belongs to the Harness Together companion
 * extension suite (`@harness-together/*` or a local curated `dsh-*` dev checkout).
 * Companion extensions are managed by plugin enablement and stay always-injected
 * whenever enabled in DSH.
 */
export function isTogetherCompanionPackage(packageName: string | undefined): boolean {
  if (!packageName) return false
  const trimmed = packageName.trim()
  if (trimmed === '') return false
  return trimmed.startsWith('@harness-together/') || TOGETHER_COMPANION_LOCAL_PACKAGES.has(trimmed)
}

/** One DSH tool inside a capability bundle. */
export interface SharedBundleTool {
  readonly name: string
  readonly description: string
  readonly shared: boolean
  readonly alwaysShared?: boolean
}

/** One DSH system prompt section inside a capability bundle. */
export interface SharedBundlePrompt extends DshPromptSectionInfo {
  readonly offline?: boolean
}

/** One unified group of tools and/or prompt sections (e.g. a plugin or MCP server). */
export interface SharedCapabilityBundle {
  readonly id: string
  readonly kind: CapabilityBundleKind
  readonly label: string
  readonly description?: string
  readonly packageName?: string
  /** Filtered discovery keywords declared by the owning plugin manifest, when present. */
  readonly keywords?: readonly string[]
  readonly source: CapabilityAttributionSource
  readonly tools: readonly SharedBundleTool[]
  readonly prompts: readonly SharedBundlePrompt[]
}

/** Full catalog payload returned by {@link SHARED_CAPABILITIES_CATALOG_ROUTE}. */
export interface SharedCapabilitiesCatalog {
  readonly bundles: readonly SharedCapabilityBundle[]
  readonly automaticallyShared: readonly string[]
  readonly promptSource: DshPromptCatalog['source']
  readonly collaborationPrompt: string
  readonly updatedAt?: string
}

/** Tri-state summary of a bundle's shared status in the UI. */
export type BundleToggleState = 'on' | 'off' | 'partial' | 'managed'

export interface BundleStatusSummary {
  readonly state: BundleToggleState
  readonly toolsEnabled: number
  readonly toolsTotal: number
  readonly promptsEnabled: number
  readonly promptsTotal: number
  readonly configurableCount: number
  readonly hasHarnessOverrides: boolean
}

/**
 * Compute aggregate ON / OFF / partial / managed status for one bundle from
 * current settings (`sharedTools` and `dshPromptSections`).
 */
export function computeBundleStatus(
  bundle: SharedCapabilityBundle,
  sharedTools: Readonly<Record<string, boolean>> | undefined,
  promptSelections: DshPromptSelections | undefined,
): BundleStatusSummary {
  let toolsEnabled = 0
  let configurableTools = 0
  let configurableToolsEnabled = 0

  for (const tool of bundle.tools) {
    const isEnabled = tool.alwaysShared === true
      ? true
      : (sharedTools?.[tool.name] ?? tool.shared) === true
    if (isEnabled) toolsEnabled += 1
    if (tool.alwaysShared !== true) {
      configurableTools += 1
      if (isEnabled) configurableToolsEnabled += 1
    }
  }

  let promptsEnabled = 0
  let configurablePrompts = 0
  let configurablePromptsEnabled = 0
  let hasHarnessOverrides = false

  for (const prompt of bundle.prompts) {
    const isEnabled = prompt.alwaysShared === true
      ? true
      : promptSelections?.shared?.[prompt.name] === true
    if (isEnabled) promptsEnabled += 1
    if (prompt.alwaysShared !== true) {
      configurablePrompts += 1
      if (isEnabled) configurablePromptsEnabled += 1
      for (const harness of PROMPT_HARNESSES) {
        const resolved = resolveDshSectionState(promptSelections, harness, prompt.name)
        if (resolved.override !== undefined) {
          hasHarnessOverrides = true
          break
        }
      }
    }
  }

  const configurableCount = configurableTools + configurablePrompts
  const configurableEnabled = configurableToolsEnabled + configurablePromptsEnabled

  let state: BundleToggleState
  if (configurableCount === 0) {
    state = 'managed'
  } else if (configurableEnabled === 0) {
    state = 'off'
  } else if (configurableEnabled === configurableCount) {
    state = 'on'
  } else {
    state = 'partial'
  }

  return {
    state,
    toolsEnabled,
    toolsTotal: bundle.tools.length,
    promptsEnabled,
    promptsTotal: bundle.prompts.length,
    configurableCount,
    hasHarnessOverrides,
  }
}

/** Atomic settings patch toggling every configurable tool and prompt in one or more bundles. */
export interface BundleTogglePatch {
  readonly sharedTools?: Readonly<Record<string, boolean>>
  readonly dshPromptSections?: DshPromptSelectionsPatch
}

/**
 * Build one atomic settings patch toggling all non-managed tools and prompt
 * sections across the given bundles.
 */
export function buildBundlesTogglePatch(
  bundles: readonly SharedCapabilityBundle[],
  targetEnabled: boolean,
): BundleTogglePatch {
  const sharedTools: Record<string, boolean> = {}
  const sharedPrompts: Record<string, boolean> = {}

  for (const bundle of bundles) {
    for (const tool of bundle.tools) {
      if (tool.alwaysShared === true) continue
      sharedTools[tool.name] = targetEnabled
    }
    for (const prompt of bundle.prompts) {
      if (prompt.alwaysShared === true) continue
      sharedPrompts[prompt.name] = targetEnabled
    }
  }

  const hasTools = Object.keys(sharedTools).length > 0
  const hasPrompts = Object.keys(sharedPrompts).length > 0
  return {
    ...(hasTools ? { sharedTools } : {}),
    ...(hasPrompts ? { dshPromptSections: { shared: sharedPrompts } } : {}),
  }
}

/** Count per-Harness prompt overrides for one prompt section across all Harnesses. */
export function countPromptHarnessOverrides(
  promptSelections: DshPromptSelections | undefined,
  sectionName: string,
): readonly { readonly harness: HarnessId; readonly override: 'on' | 'off' }[] {
  const result: { readonly harness: HarnessId; readonly override: 'on' | 'off' }[] = []
  for (const harness of PROMPT_HARNESSES) {
    const state = resolveDshSectionState(promptSelections, harness, sectionName)
    if (state.override !== undefined) {
      result.push({ harness, override: state.override })
    }
  }
  return result
}
