/**
 * Generic DSH system-prompt section discovery, disk caching, native DSH turn
 * filtering, and external-Harness section collection.
 *
 * Mirrors DSH's own scoped `systemPrompt.assemble({ agent, scope: agent })`
 * contract without hardcoding any third-party plugin names.
 *
 * @module dsh-federated-harness/dsh-prompt-sections
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { HarnessId } from './contracts.ts'
import {
  COLLABORATION_SYSTEM_PROMPT,
  TOGETHER_INTERNAL_SECTION_NAMES,
  classifyDshSectionCategory,
  hasAnyEnabledDshSection,
  resolveDshSectionState,
  type DshPromptCatalog,
  type DshPromptSectionInfo,
  type DshPromptSelections,
  type SystemPromptSettings,
} from './system-prompts.ts'

/** Marker on AssembleContext so Together's own reads bypass its filter listener. */
export const READ_ORIGINAL_SECTIONS = Symbol.for('dsh-federated-harness.read-original-sections')

interface AssembleSectionShape {
  name: string
  text: string
  interpolate?: boolean
}

interface AssemblyShape {
  sections: AssembleSectionShape[]
  variables?: Record<string, string | undefined>
}

interface SystemPromptServiceLike {
  assemble(context?: Record<PropertyKey, unknown>): Promise<AssemblyShape>
}

interface AgentsServiceLike {
  roots?(): Iterable<Agent>
}

interface CachedSectionsFile {
  readonly updatedAt: string
  readonly sections: readonly DshPromptSectionInfo[]
}

/** Controller managing DSH section discovery, caching, and native filtering. */
export interface DshPromptSectionController {
  /** Discover currently available DSH system prompt sections for Settings UI. */
  listSections(): Promise<DshPromptCatalog>
  /** Collect rendered DSH section texts enabled for an external Harness turn. */
  collectSelectedSectionsForHarness(
    agent: Agent | undefined,
    selections: DshPromptSelections | undefined,
    harness: HarnessId,
  ): Promise<readonly string[]>
  /** Cleanly remove all per-agent hooks and event listeners. */
  dispose(): void
}

/**
 * Determine whether an Agent belongs to a top-level user conversation rather
 * than a delegated subagent (`delegationDepth === 0` is a top-level session).
 * @param agent - Candidate DSH Agent.
 * @returns True when the agent is a top-level session.
 */
export function isTopLevelAgent(agent: Agent | undefined): boolean {
  if (agent === undefined) return false
  try {
    const header = agent.session?.header as { origin?: unknown; delegationDepth?: unknown } | undefined
    if (header === undefined) return true
    if (header.origin === 'subagent') return false
    if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return false
    return true
  } catch {
    return true
  }
}

/**
 * Interpolate `{{variable}}` references leniently: known string values are
 * substituted once; unknown or undefined placeholders stay verbatim so preview
 * and external-Harness forwarding never crash a turn.
 * @param text - Raw section text.
 * @param variables - Assembled prompt variables.
 * @param interpolate - Whether interpolation is enabled (defaults to true).
 * @returns Rendered text.
 */
export function interpolateSectionText(
  text: string,
  variables: Readonly<Record<string, string | undefined>> | undefined,
  interpolate?: boolean,
): string {
  if (interpolate === false || variables === undefined || !text.includes('{{')) return text
  return text.replace(/\{\{([a-z][a-z0-9_]*)\}\}/g, (match, name: string) => {
    const value = variables[name]
    return typeof value === 'string' ? value : match
  })
}

function sectionIdOf(agent: Agent): string | undefined {
  try {
    const id = agent.id ?? agent.session?.id
    return id === undefined ? undefined : String(id)
  } catch {
    return undefined
  }
}

function systemPromptFrom(target: unknown): SystemPromptServiceLike | undefined {
  if (typeof target !== 'object' || target === null) return undefined
  const record = target as { get?(key: string): unknown; systemPrompt?: unknown }
  const candidate = typeof record.get === 'function' ? record.get('systemPrompt') : record.systemPrompt
  if (typeof candidate === 'object' && candidate !== null && typeof (candidate as SystemPromptServiceLike).assemble === 'function') {
    return candidate as SystemPromptServiceLike
  }
  return undefined
}

function readCachedSections(cachePath: string | undefined): CachedSectionsFile | undefined {
  if (cachePath === undefined || !existsSync(cachePath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as {
      updatedAt?: unknown
      sections?: unknown
    }
    if (!Array.isArray(parsed.sections)) return undefined
    const sections: DshPromptSectionInfo[] = []
    for (const item of parsed.sections) {
      if (typeof item !== 'object' || item === null) continue
      const row = item as Record<string, unknown>
      if (typeof row.name !== 'string' || row.name.trim() === '' || TOGETHER_INTERNAL_SECTION_NAMES.has(row.name)) continue
      const text = typeof row.text === 'string' ? row.text : ''
      sections.push({
        name: row.name,
        text,
        chars: text.length,
        category: classifyDshSectionCategory(row.name),
        index: typeof row.index === 'number' ? row.index : sections.length,
      })
    }
    return {
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      sections,
    }
  } catch {
    return undefined
  }
}

function writeCachedSections(cachePath: string | undefined, sections: readonly DshPromptSectionInfo[]): string {
  const updatedAt = new Date().toISOString()
  if (cachePath === undefined) return updatedAt
  try {
    mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 })
    writeFileSync(cachePath, `${JSON.stringify({ updatedAt, sections }, null, 2)}\n`, 'utf8')
  } catch {
    // Cache persistence is best-effort; live assembly remains the source of truth.
  }
  return updatedAt
}

function buildSectionInfos(assembly: AssemblyShape): DshPromptSectionInfo[] {
  const seen = new Set<string>()
  const out: DshPromptSectionInfo[] = []
  for (const section of assembly.sections ?? []) {
    if (section === null || typeof section !== 'object' || typeof section.name !== 'string') continue
    if (section.name === '' || TOGETHER_INTERNAL_SECTION_NAMES.has(section.name) || seen.has(section.name)) continue
    seen.add(section.name)
    const rawText = typeof section.text === 'string' ? section.text : ''
    const rendered = interpolateSectionText(rawText, assembly.variables, section.interpolate)
    out.push({
      name: section.name,
      text: rendered,
      chars: rendered.length,
      category: classifyDshSectionCategory(section.name),
      index: out.length,
    })
  }
  return out
}

/**
 * Install per-agent DSH section filtering and expose generic section discovery
 * and external-Harness section collection.
 * @param ctx - Plugin Cordis Context.
 * @param options - Settings reader and optional cache directory.
 * @returns Controller with `listSections`, `collectSelectedSectionsForHarness`, and `dispose`.
 */
export function createDshPromptSectionController(
  ctx: Context,
  options: {
    readonly readSettings: () => SystemPromptSettings
    readonly federatedRoot?: string
  },
): DshPromptSectionController {
  const cachePath = options.federatedRoot === undefined
    ? undefined
    : join(options.federatedRoot, 'dsh-prompt-sections-cache.json')
  let memoryCache: CachedSectionsFile | undefined = readCachedSections(cachePath)
  const liveAgents = new Map<string, Agent>()
  const agentHookDisposers = new Map<string, () => void>()
  const globalDisposers: Array<() => void> = []

  const unhookAgent = (agentId: string): void => {
    liveAgents.delete(agentId)
    const disposeHook = agentHookDisposers.get(agentId)
    if (disposeHook !== undefined) {
      agentHookDisposers.delete(agentId)
      try { disposeHook() } catch { /* ignore teardown error */ }
    }
  }

  const hookAgent = (agent: Agent): void => {
    if (!isTopLevelAgent(agent)) return
    const agentId = sectionIdOf(agent)
    if (agentId === undefined) return
    liveAgents.set(agentId, agent)
    if (agentHookDisposers.has(agentId)) return
    const agentCtx = agent.ctx as unknown as {
      inject?(deps: readonly string[], callback: (scope: Context) => (() => void) | void): unknown
    } | undefined
    if (agentCtx === undefined || typeof agentCtx.inject !== 'function') return

    let listenerDispose: (() => void) | undefined
    let fiber: unknown
    try {
      fiber = agentCtx.inject(['systemPrompt'], (scope) => {
        listenerDispose = scope.on('system-prompt/assemble', async (_assembly, context, next) => {
          const result = await next()
          if (context !== undefined && (context as Record<PropertyKey, unknown>)[READ_ORIGINAL_SECTIONS] === true) {
            return result
          }
          try {
            const sections = result?.sections
            if (!Array.isArray(sections)) return result
            const settings = options.readSettings()
            const selections = settings.dshPromptSections
            // Fast path: when `dsh` has no `'off'` overrides, all native DSH sections stay enabled.
            const dshOverrides = selections?.harnesses?.dsh
            if (dshOverrides === undefined || Object.keys(dshOverrides).length === 0) return result
            for (const section of sections) {
              if (section === null || typeof section !== 'object' || typeof section.name !== 'string') continue
              if (TOGETHER_INTERNAL_SECTION_NAMES.has(section.name)) continue
              const state = resolveDshSectionState(selections, 'dsh', section.name)
              if (!state.enabled) {
                section.text = ''
              }
            }
          } catch (error) {
            ctx.logger.warn('federated-harness: DSH section filter failed: %s', error instanceof Error ? error.message : String(error))
          }
          return result
        })
        return listenerDispose
      })
    } catch (error) {
      ctx.logger.debug('federated-harness: could not attach DSH section filter for %s: %s', agentId, String(error))
      return
    }

    agentHookDisposers.set(agentId, () => {
      try { listenerDispose?.() } catch { /* ignore */ }
      try {
        if (typeof fiber === 'function') (fiber as () => void)()
        else if (typeof fiber === 'object' && fiber !== null && typeof (fiber as { dispose?: () => void }).dispose === 'function') {
          (fiber as { dispose(): void }).dispose()
        }
      } catch { /* ignore */ }
    })
  }

  const seedExistingAgents = (): void => {
    const agents = (ctx as unknown as { get?(key: string): unknown }).get?.('agents') as AgentsServiceLike | undefined
    if (typeof agents?.roots !== 'function') return
    try {
      for (const agent of agents.roots()) hookAgent(agent)
    } catch { /* ignore */ }
  }

  seedExistingAgents()
  try {
    const onCreated = (ctx as unknown as { on(event: string, listener: (agent: Agent) => void): () => void })
      .on('agent/created', (agent: Agent) => { hookAgent(agent) })
    const onDisposed = (ctx as unknown as { on(event: string, listener: (agent: Agent) => void): () => void })
      .on('agent/disposed', (agent: Agent) => {
        const id = sectionIdOf(agent)
        if (id !== undefined) unhookAgent(id)
      })
    globalDisposers.push(onCreated, onDisposed)
  } catch { /* minimal contexts may not emit agent lifecycle events */ }

  const latestLiveAgent = (): { readonly agentId: string; readonly agent: Agent } | undefined => {
    seedExistingAgents()
    let picked: { readonly agentId: string; readonly agent: Agent } | undefined
    for (const [agentId, agent] of liveAgents.entries()) {
      picked = { agentId, agent }
    }
    return picked
  }

  const assembleOriginal = async (agent?: Agent): Promise<{ readonly assembly: AssemblyShape; readonly live: boolean } | undefined> => {
    if (agent !== undefined) {
      const scopedSp = systemPromptFrom(agent.ctx) ?? systemPromptFrom(ctx)
      if (scopedSp !== undefined) {
        try {
          const assembly = await scopedSp.assemble({ agent, scope: agent, [READ_ORIGINAL_SECTIONS]: true })
          return { assembly, live: true }
        } catch (error) {
          ctx.logger.debug('federated-harness: scoped systemPrompt.assemble failed: %s', String(error))
        }
      }
    }
    const globalSp = systemPromptFrom(ctx)
    if (globalSp !== undefined) {
      try {
        const assembly = await globalSp.assemble({ [READ_ORIGINAL_SECTIONS]: true })
        return { assembly, live: false }
      } catch (error) {
        ctx.logger.debug('federated-harness: global systemPrompt.assemble failed: %s', String(error))
      }
    }
    return undefined
  }

  const listSections = async (): Promise<DshPromptCatalog> => {
    const target = latestLiveAgent()
    if (target !== undefined) {
      const assembled = await assembleOriginal(target.agent)
      if (assembled !== undefined && assembled.live) {
        const sections = buildSectionInfos(assembled.assembly)
        const updatedAt = writeCachedSections(cachePath, sections)
        memoryCache = { updatedAt, sections }
        return {
          source: 'live',
          agentId: target.agentId,
          updatedAt,
          sections,
          collaborationPrompt: COLLABORATION_SYSTEM_PROMPT,
        }
      }
    }
    const globalAssembled = await assembleOriginal(undefined)
    const globalSections = globalAssembled === undefined ? [] : buildSectionInfos(globalAssembled.assembly)
    if (memoryCache !== undefined && memoryCache.sections.length > 0) {
      const byName = new Map(memoryCache.sections.map(section => [section.name, section]))
      const merged: DshPromptSectionInfo[] = [...memoryCache.sections]
      for (const section of globalSections) {
        if (!byName.has(section.name)) {
          merged.push({ ...section, index: merged.length })
        }
      }
      return {
        source: 'cached',
        updatedAt: memoryCache.updatedAt,
        sections: merged,
        collaborationPrompt: COLLABORATION_SYSTEM_PROMPT,
      }
    }
    if (globalSections.length > 0) {
      return {
        source: 'global',
        sections: globalSections,
        collaborationPrompt: COLLABORATION_SYSTEM_PROMPT,
      }
    }
    return {
      source: 'unavailable',
      sections: [],
      collaborationPrompt: COLLABORATION_SYSTEM_PROMPT,
    }
  }

  const collectSelectedSectionsForHarness = async (
    agent: Agent | undefined,
    selections: DshPromptSelections | undefined,
    harness: HarnessId,
  ): Promise<readonly string[]> => {
    if (harness === 'dsh' || !hasAnyEnabledDshSection(selections, harness)) return []
    const assembled = await assembleOriginal(agent)
    if (assembled === undefined) return []
    if (assembled.live) {
      const infos = buildSectionInfos(assembled.assembly)
      const updatedAt = writeCachedSections(cachePath, infos)
      memoryCache = { updatedAt, sections: infos }
    }
    const seen = new Set<string>()
    const selected: string[] = []
    for (const section of assembled.assembly.sections ?? []) {
      if (section === null || typeof section !== 'object' || typeof section.name !== 'string') continue
      if (section.name === '' || TOGETHER_INTERNAL_SECTION_NAMES.has(section.name) || seen.has(section.name)) continue
      seen.add(section.name)
      const state = resolveDshSectionState(selections, harness, section.name)
      if (!state.enabled) continue
      const rawText = typeof section.text === 'string' ? section.text : ''
      const rendered = interpolateSectionText(rawText, assembled.assembly.variables, section.interpolate).trim()
      if (rendered !== '') selected.push(rendered)
    }
    return selected
  }

  const dispose = (): void => {
    for (const id of [...agentHookDisposers.keys()]) unhookAgent(id)
    liveAgents.clear()
    for (const fn of globalDisposers.splice(0)) {
      try { fn() } catch { /* ignore */ }
    }
  }

  return {
    listSections,
    collectSelectedSectionsForHarness,
    dispose,
  }
}
