/** Read-only discovery of Together routes and the model selection for this turn. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import type { HarnessId, HarnessModelInfo } from './contracts.ts'
import { HARNESS_IDS } from './harness-ids.ts'
import { readRemoteBridgeSettings } from './remote-bridge.ts'
import { harnessAvailable, modelAvailable, type SelectionAvailability } from './selection-availability.ts'
import type { NativeToolSelection } from './shared-tool-turn.ts'
import type { FederatedHarnessRuntime } from './runtime.ts'
import type { TogetherHostApi, TogetherSessionSelection } from './together-host-api.ts'

export const HARNESS_MODELS_TOOL = 'list_harness_models'
const definitions = new WeakSet<object>()
const id = z.string().trim().min(1)
const parameters = z.strictObject({
  harness: z.enum(HARNESS_IDS).optional(),
  provider: id.optional().describe('Only for dsh: restrict to one provider id.'),
  model: id.optional().describe('Exact model id. Cannot be combined with query.'),
  query: id.optional().describe('Search model id or display name, ignoring case and separators.'),
  cursor: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(50).optional(),
})
type Query = z.infer<typeof parameters>

/** Never substitute DSH's bridge model or a catalog default for an unselected CLI option. */
export function executionSelection(route: TogetherSessionSelection, native?: NativeToolSelection) {
  const dsh = route.harness === 'dsh'
  return {
    harness: route.harness,
    mode: route.mode ?? 'default',
    ...(dsh && native ? { provider: native.provider } : {}),
    model: (dsh ? native?.model : route.model) ?? null,
    reasoningEffort: (dsh ? native?.reasoningEffort : route.effort) ?? null,
  }
}

/** Per-turn data, not a change to the assistant's identity or persistent system prompt. */
export function executionReminder(current: ReturnType<typeof executionSelection>, toolName?: string): string {
  const data = JSON.stringify(current).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
  return `Together selection for this turn: ${data}. null = native default, not a confirmed model or effort.`
    + (toolName ? ` Use ${toolName} to check available model and reasoning effort ids.` : '')
}

/** Some DSH profiles do not expose a selected model until the first request. */
export function nativeModelSelection(agent: Agent): NativeToolSelection | undefined {
  try {
    const controller = (agent as Agent & { readonly model?: { current?(): NativeToolSelection | undefined } }).model
    return controller?.current?.()
  } catch {
    return undefined
  }
}

/** DSH can advertise a single fixed effort with no selectable levels. */
export function nativeEfforts(reasoning?: { readonly efforts: readonly { readonly id: string }[]; readonly defaultEffort?: string }): string[] {
  const levels = reasoning?.efforts?.map(level => level.id) ?? []
  return !levels.length && reasoning?.defaultEffort?.trim() ? [reasoning.defaultEffort] : levels
}

/** Restore only the requested product's disk cache. Never launch a CLI to answer a query. */
export async function cachedExternalModels(host: TogetherHostApi, harness: Exclude<HarnessId, 'dsh'>) {
  const catalog = host.getExternalModels(harness)
  if (catalog?.models.length) return catalog
  await host.restoreExternalCatalog(harness).catch(() => undefined)
  return host.getExternalModels(harness)
}

function page<T extends { id: string; name: string }>(rows: readonly T[], args: Query) {
  const normalize = (s: string) => s.toLowerCase().replace(/[\s._\-/:]+/g, '')
  const query = args.query && normalize(args.query)
  if (query === '') throw new Error('query must contain more than separators.')
  const matches = rows.filter(row => args.model !== undefined ? row.id === args.model
    : !query || normalize(row.id).includes(query) || normalize(row.name).includes(query))
  const cursor = args.cursor ?? 0
  const models = matches.slice(cursor, cursor + (args.limit ?? 20))
  const nextCursor = cursor + models.length
  const hasMore = nextCursor < matches.length
  return { cursor, models, hasMore, ...(hasMore ? { nextCursor } : {}) }
}

/** Some older catalogs address individual efforts through separate selectable model ids. */
export function effortEnabled(row: HarnessModelInfo, effort: string, available: (id: string) => boolean): boolean {
  const alias = row.reasoningModelAliases?.find(item => item.effort === effort)
  return alias === undefined || available(alias.id)
}

function externalRow(available: (id: string) => boolean, row: HarnessModelInfo) {
  const enabled = (effort: string) => effortEnabled(row, effort, available)
  return {
    id: row.id, name: row.name, contextWindow: row.contextWindow, nativeFeatures: row.nativeFeatures,
    reasoningEfforts: row.reasoningEfforts?.map(level => level.id).filter(enabled) ?? [],
    defaultReasoningEffort: row.defaultReasoningEffort && enabled(row.defaultReasoningEffort) ? row.defaultReasoningEffort : undefined,
  }
}

async function nativePage(ctx: Context, args: Query, signal: AbortSignal, settings: SelectionAvailability) {
  const llm = ctx.get('llm')
  if (!llm) throw new Error('DSH model catalog is unavailable in this profile.')
  const providers = llm.listProviders().filter(p => args.provider === undefined || p.id === args.provider)
  if (args.provider !== undefined && !providers.length) throw new Error('Unknown DSH provider id.')
  const unavailableProviders: string[] = []
  const rows: { provider: string; id: string; name: string }[] = []
  for (const { id: provider } of providers) {
    signal.throwIfAborted()
    try {
      for (const model of await llm.listModels(provider)) {
        if (model.id && (model.inputModalities?.includes('text') ?? true) && modelAvailable(settings, 'dsh', model.id)) {
          rows.push({ provider, id: model.id, name: model.name })
        }
      }
    } catch {
      signal.throwIfAborted()
      unavailableProviders.push(provider)
    }
  }
  const result = page(rows, args)
  const models = []
  for (const row of result.models) {
    if (!args.model && !args.query) {
      models.push(row)
      continue
    }
    signal.throwIfAborted()
    try {
      const info = await llm.resolveModelInfo(row.provider, row.id, signal)
      models.push({ ...row, reasoningEfforts: nativeEfforts(info.reasoning), defaultReasoningEffort: info.reasoning?.defaultEffort,
        contextWindow: info.context?.contextWindow })
    } catch {
      signal.throwIfAborted()
      models.push({ ...row, detailsUnavailable: true })
    }
  }
  return { ...result, models, ...(unavailableProviders.length ? { unavailableProviders } : {}) }
}

async function catalogPage(ctx: Context, host: TogetherHostApi, args: Query, signal: AbortSignal) {
  const { harness } = args
  if (harness === undefined && Object.keys(args).length) throw new Error('Specify harness when filtering or paging models.')
  if (args.provider && harness !== 'dsh') throw new Error('provider is only supported with harness "dsh".')
  if (args.model && args.query) throw new Error('Use either model or query, not both.')
  const detected = await host.listLocalHarnesses().catch(() => undefined)
  signal.throwIfAborted()
  // Keep one settings snapshot for the whole page, including per-effort aliases.
  const settings = { ...readRemoteBridgeSettings(), ...(detected ? { detectedHarnesses: detected } : {}) }
  const harnesses = host.harnessIds.filter(id => harnessAvailable(settings, id))
  if (!harness) return { harnesses }
  if (!harnesses.includes(harness)) throw new Error('Harness is not enabled or available.')
  if (harness === 'dsh') return { harness, ...await nativePage(ctx, args, signal, settings) }
  const catalog = await cachedExternalModels(host, harness)
  if (!catalog?.models.length) throw new Error(`No cached model catalog for ${harness}. Refresh it in Together settings first.`)
  const available = (id: string) => modelAvailable(settings, harness, id)
  const rows = catalog.models.filter(row => available(row.id))
  const result = page(rows, args)
  const defaultModel = rows.find(row => row.id === catalog.defaultModel)?.id
  return { harness, defaultModel, ...result, models: result.models.map(row => externalRow(available, row)) }
}

/** Approval exemption applies to this exact read-only definition, not a shadowing tool. */
export function isHarnessModelsTool(definition: unknown): boolean {
  return typeof definition === 'object' && definition !== null && definitions.has(definition)
}

/** A scoped restriction or another plugin's same-name definition must not trigger a discovery hint. */
export function harnessModelsDefinition(ctx: Context, agent?: Agent): ToolDefinition | undefined {
  try {
    return ctx.get('tools')?.get(HARNESS_MODELS_TOOL, agent)
  } catch (error) {
    if (!(error instanceof Error && error.name === 'ToolRegistryUnavailableError')) throw error
    return undefined
  }
}

/** Register independently of the create_session policy and its approval service. */
export function installHarnessModels(ctx: Context, runtime: FederatedHarnessRuntime): () => void {
  if (harnessModelsDefinition(ctx) !== undefined) {
    ctx.logger.warn('Together: list_harness_models already registered; leaving it in place.')
    return () => {}
  }
  const definition: ToolDefinition = {
    name: HARNESS_MODELS_TOOL,
    description: 'Read the current Together turn selection (null means native default) and enabled Harness ids. Pass harness to page cached models; use model or query for reasoning efforts and context limits. Use nextCursor as cursor with the same filters. For dsh, provider disambiguates duplicate ids. Check before create_session; no session is created or changed.',
    parameters: { ...z.toJSONSchema(parameters) },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: z.object({ text: z.string() }).parse(value).text }],
    },
    async execute(input, { agent, signal }) {
      signal.throwIfAborted()
      if (!agent) throw new Error('list_harness_models requires a Session.')
      const args = parameters.parse(input)
      const host = ctx.togetherHost
      let current = runtime.turnExecutionFor(agent)
      if (!current) {
        const route = await host.getSessionSelection(agent)
        current = executionSelection(route, route.harness === 'dsh' ? nativeModelSelection(agent) : undefined)
      }
      const result = await catalogPage(ctx, host, args, signal)
      signal.throwIfAborted()
      return { text: JSON.stringify({ current, ...result }) }
    },
  }
  const unregister = ctx.tools.register(definition)
  definitions.add(definition)
  try {
    const unshare = runtime.registerAlwaysSharedTools([HARNESS_MODELS_TOOL])
    return () => {
      definitions.delete(definition)
      try { unshare() } finally { unregister() }
    }
  } catch (error) {
    definitions.delete(definition)
    unregister()
    throw error
  }
}
