/**
 * Normalization of the ZCode headless CLI's two factual sources: the final
 * JSON one `--prompt --json` turn prints, and the assistant timeline rows the
 * CLI persists for that session. The headless CLI streams nothing while the
 * turn runs, so the timeline is read after the process exits and mapped to the
 * same ordered events the streaming products emit.
 * @module dsh-federated-harness/providers/zcode-protocol
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { HarnessEvent, HarnessModelInfo, HarnessReasoningEffort } from '../contracts.ts'
import { zcodeToolDisplay } from './zcode-tools.ts'

type JsonObject = Record<string, unknown>

export function object(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Settled facts one completed headless turn reports on stdout. */
export interface ZcodeTurnResultPayload {
  readonly sessionId: string
  readonly turnId: string
  readonly response: string
  readonly usage?: TokenUsage
}

/**
 * Read one `turn.failed` payload into the error this provider raises.
 * @param payload - `turn.failed` event payload.
 * @returns the error naming the product's own message and detail.
 */
export function zcodeTurnFailure(payload: Record<string, unknown>): Error {
  const error = typeof payload.error === 'object' && payload.error !== null
    ? payload.error as Record<string, unknown>
    : {}
  const message = typeof error.message === 'string' && error.message !== ''
    ? error.message
    : typeof error.type === 'string' && error.type !== ''
      ? error.type
      : 'unknown error'
  const detail = typeof error.detail === 'string' && error.detail !== '' ? ` (${error.detail})` : ''
  return new Error(`federated-harness: ZCode turn failed: ${message}${detail}`)
}

/**
 * Convert one ZCode usage object into DSH's token accounting. ZCode reports
 * `inputTokens` as the whole prompt including cache traffic, while DSH's
 * `TokenUsage.inputTokens` is the uncached share only: the cache columns are
 * subtracted out and the total recomputed from the published buckets, so a
 * stated product total never contradicts the per-bucket split.
 * @param value - `usage` member of the final JSON.
 * @returns the mapped usage, or undefined when the numbers are unusable.
 */
export function zcodeUsage(value: unknown): TokenUsage | undefined {
  const entry = object(value)
  if (entry === undefined) return
  const prompt = Number(entry.inputTokens)
  const output = Number(entry.outputTokens)
  if (![prompt, output].every(Number.isFinite)) return
  const cacheRead = Number(entry.cacheReadTokens)
  const cacheWrite = Number(entry.cacheWriteTokens)
  const read = Number.isFinite(cacheRead) && cacheRead > 0 ? cacheRead : 0
  const written = Number.isFinite(cacheWrite) && cacheWrite > 0 ? cacheWrite : 0
  const inputTokens = Math.max(0, prompt - read - written)
  return {
    inputTokens,
    outputTokens: output,
    totalTokens: inputTokens + read + written + output,
    ...(read === 0 ? {} : { cacheReadTokens: read }),
    ...(written === 0 ? {} : { cacheWriteTokens: written }),
  }
}

/**
 * Parse the final JSON one headless turn printed.
 * @param stdout - the process's complete stdout.
 * @returns the settled turn's session, turn, response, and usage.
 * @throws when stdout holds no complete turn result.
 */
export function parseZcodeTurnResult(stdout: string): ZcodeTurnResultPayload {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch (error: unknown) {
    throw new Error(`federated-harness: ZCode printed no turn result: ${
      error instanceof Error ? error.message : String(error)
    }`)
  }
  const entry = object(parsed)
  if (entry === undefined) {
    throw new Error('federated-harness: ZCode turn result is not an object')
  }
  const sessionId = text(entry.sessionId)
  const turnId = text(entry.turnId)
  const response = typeof entry.response === 'string' ? entry.response : undefined
  if (sessionId === undefined || turnId === undefined || response === undefined) {
    throw new Error('federated-harness: ZCode turn result lacks its session, turn, or response')
  }
  const usage = zcodeUsage(entry.usage)
  return {
    sessionId,
    turnId,
    response,
    ...(usage === undefined ? {} : { usage }),
  }
}

/**
 * Native identity of one ZCode tool-call id: the call hex every id shape
 * carries. The app server relays a subagent's call into the parent session
 * stream twice — once as `tool_subagent_agent_<agent>_call_<hex>` with its
 * full lifecycle, and once as the bare `call_<hex>` with a start and no
 * result ever following — so dedupe and settlement match on this shared tail
 * rather than on the wire string.
 * @param toolCallId - tool-call id exactly as the product reported it.
 * @returns the call hex both shapes share.
 */
export function zcodeNativeCallKey(toolCallId: string): string {
  const relayMarker = toolCallId.lastIndexOf('_call_')
  const tail = relayMarker < 0 ? toolCallId : toolCallId.slice(relayMarker + '_call_'.length)
  return tail.startsWith('call_') ? tail.slice('call_'.length) : tail
}

/** One assistant timeline row read from the CLI's session database. */
export interface ZcodeTimelineRow {
  readonly rowid: number
  /** Native part id, used as the assistant message's native identity. */
  readonly partId: string
  /** Message role; only assistant rows belong on the DSH transcript. */
  readonly role: string
  /** Parsed `part.data` value. */
  readonly data: unknown
}

/** Settled fact of one tool call as the session's persisted timeline holds it. */
export interface ZcodeTimelineToolState {
  /** The product's own state word (`completed`, `failed`, an in-flight one). */
  readonly status: string | undefined
  /** Output text the product persisted for the call. */
  readonly output: string
}

/**
 * Index one session's timeline rows by native call id, last row winning. The
 * app server's live delivery can drop a call's `tool.updated` result
 * (observed for Agent calls that outlive its event flow), while the timeline
 * the CLI persists records what the call actually produced — this index is
 * what reconciles the calls a live turn left open.
 * @param rows - timeline rows in row order.
 * @returns one entry per tool row, keyed by the row's native call id.
 */
export function zcodeTimelineToolStates(
  rows: readonly ZcodeTimelineRow[],
): ReadonlyMap<string, ZcodeTimelineToolState> {
  const states = new Map<string, ZcodeTimelineToolState>()
  for (const row of rows) {
    if (row.role !== 'assistant') continue
    const entry = object(row.data)
    if (entry === undefined || entry.type !== 'tool') continue
    const id = text(entry.callID)
    if (id === undefined) continue
    const state = object(entry.state)
    states.set(id, {
      status: text(state?.status),
      output: state === undefined ? '' : toolText(state.output),
    })
  }
  return states
}

function toolText(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2) ?? 'null'
  } catch {
    return String(value)
  }
}

/**
 * Map one session's assistant timeline rows, in row order, to DSH events. The
 * user's own prompt is a `user`-role row DSH already appended, so it never
 * projects twice; unknown part kinds are skipped, which keeps a CLI that adds
 * one from breaking the turn.
 * @param rows - assistant and user rows past the binding cursor, in row order.
 * @returns the ordered events, with each tool part expanded into its
 * started/completed pair and text or reasoning parts grouped into one
 * assistant event per step boundary.
 */
export function zcodeTimelineEvents(rows: readonly ZcodeTimelineRow[]): readonly HarnessEvent[] {
  const events: HarnessEvent[] = []
  let blocks: ContentBlock[] = []
  let stepUsage: TokenUsage | undefined
  let nativeId: string | undefined
  const flush = (): void => {
    if (blocks.length > 0) {
      events.push({
        type: 'assistant',
        id: nativeId ?? `zcode-timeline-${events.length}`,
        phase: 'final',
        content: blocks,
        ...(stepUsage === undefined ? {} : { usage: stepUsage }),
      })
    }
    // A step's tokens belong to that step even when its text already flushed
    // at a tool, so the boundary always consumes them.
    blocks = []
    stepUsage = undefined
    nativeId = undefined
  }
  for (const row of rows) {
    if (row.role !== 'assistant') continue
    const entry = object(row.data)
    if (entry === undefined) continue
    switch (entry.type) {
      case 'text': {
        const value = text(entry.text)
        if (value !== undefined) {
          blocks.push({ type: 'text', text: value })
          nativeId ??= row.partId
        }
        break
      }
      case 'reasoning': {
        const value = text(entry.text)
        if (value !== undefined) {
          blocks.push({ type: 'reasoning', text: value })
          nativeId ??= row.partId
        }
        break
      }
      case 'tool': {
        const id = text(entry.callID)
        const name = text(entry.tool)
        if (id === undefined || name === undefined) break
        const state = object(entry.state)
        const display = zcodeToolDisplay(name, state?.input ?? {})
        flush()
        events.push({
          type: 'tool-started',
          id,
          name: display.name,
          arguments: display.arguments,
        })
        events.push({
          type: 'tool-completed',
          id,
          output: state === undefined ? '' : toolText(state.output),
          isError: state?.status !== 'completed',
        })
        break
      }
      case 'step-finish': {
        const tokens = object(entry.tokens)
        if (tokens !== undefined) {
          const cache = object(tokens.cache)
          stepUsage = zcodeUsage({
            inputTokens: tokens.input,
            outputTokens: tokens.output,
            totalTokens: tokens.total,
            cacheReadTokens: cache?.read,
            cacheWriteTokens: cache?.write,
          })
        }
        flush()
        break
      }
      default:
        break
    }
  }
  flush()
  return events
}

/**
 * Whether a timeline projection already carries the turn's final text.
 * @param events - events produced by {@link zcodeTimelineEvents}.
 * @returns true when at least one assistant text block was projected.
 */
export function timelineHasText(events: readonly HarnessEvent[]): boolean {
  return events.some(event => event.type === 'assistant'
    && event.content.some(block => block.type === 'text' && block.text.trim() !== ''))
}

/**
 * Build the fallback projection for a turn whose timeline could not be read:
 * the settled response text with the turn's aggregate usage.
 * @param payload - the turn's final JSON.
 * @returns one assistant event carrying the whole response.
 */
export function zcodeFallbackEvent(payload: ZcodeTurnResultPayload): HarnessEvent {
  return {
    type: 'assistant',
    id: payload.turnId,
    phase: 'final',
    content: [{ type: 'text', text: payload.response }],
    ...(payload.usage === undefined ? {} : { usage: payload.usage }),
  }
}

/**
 * Put the turn's aggregate usage on the last assistant event when no step
 * reported its own. A step that ran tools flushes its text before its tokens
 * are known, so those steps carry no usage of their own and the aggregate the
 * final JSON reports is the only accounting this turn has.
 * @param events - timeline projection, unchanged when a step already reported.
 * @param usage - the turn's aggregate usage, when the final JSON carried one.
 * @returns the events with the aggregate attached, or the input unchanged.
 */
export function attachTurnUsage(
  events: readonly HarnessEvent[],
  usage: TokenUsage | undefined,
): readonly HarnessEvent[] {
  if (usage === undefined || events.length === 0) return events
  if (events.some(event => event.type === 'assistant' && event.usage !== undefined)) return events
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event: HarnessEvent | undefined = events[index]
    if (event === undefined || event.type !== 'assistant') continue
    const withUsage: HarnessEvent = { ...event, usage }
    return [...events.slice(0, index), withUsage, ...events.slice(index + 1)]
  }
  return events
}

/** One personal provider configured inside ZCode, reduced to its model rows. */
export interface ZcodePersonalProvider {
  readonly providerId: string
  readonly providerName?: string
  /** Inherited and personal model IDs in ZCode's display order. */
  readonly models: readonly string[]
  /** API protocol used by the app-server when matching model rules. */
  readonly apiType?: string
  /** Endpoint URL used by the app-server when matching site rules. */
  readonly baseUrl?: string
  /** Built-in template used by the app-server, if any. */
  readonly templateId?: string
}

function zcodeModelIds(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && id.length > 0) : []
}

/**
 * Reduce ZCode's personal providers and their named templates to model rows. The
 * personal configuration file also carries credentials, so this reader takes a
 * field whitelist for model discovery and never reads
 * `access`, `apiKey`, or any other secret-bearing member.
 * @param config - parsed `provider_config.json` of the ZCode installation.
 * @param builtin - parsed built-in registry that the app-server uses.
 * @returns enabled personal providers with their model rows, in configuration order.
 */
export function zcodePersonalProviders(config: unknown, builtin?: unknown): readonly ZcodePersonalProvider[] {
  const root = object(object(config)?.config)
  const rules = object(root?.providerConfigRules)
  if (!Array.isArray(rules?.providerRules)) return []
  const templateRules = object(object(object(builtin)?.config)?.providerConfigRules)?.templateRules
  const templates = new Map<string, JsonObject>()
  for (const entry of Array.isArray(templateRules) ? templateRules : []) {
    const rule = object(entry)
    const id = text(rule?.templateId)
    const template = object(rule?.config)
    if (id !== undefined && template !== undefined) templates.set(id, template)
  }
  const providers: ZcodePersonalProvider[] = []
  for (const entry of rules.providerRules) {
    const rule = object(entry)
    const providerId = text(rule?.providerId)
    if (providerId === undefined || providerId.startsWith('account:') || rule?.enabled === false) continue
    const providerConfig = object(rule?.config)
    const templateId = text(rule?.templateId)
    const template = templateId === undefined ? undefined : templates.get(templateId)
    const inherited = new Set(zcodeModelIds(providerConfig?.builtinModelIds ?? template?.builtinModelIds))
    const personal = [...new Set(zcodeModelIds(providerConfig?.personalModelIds))].filter(id => !inherited.has(id))
    const owned = new Set([...inherited, ...personal])
    const ordered = new Set(zcodeModelIds(providerConfig?.modelOrder).filter(id => owned.has(id)))
    const models = [...[...inherited].filter(id => !ordered.has(id)), ...ordered, ...personal.filter(id => !ordered.has(id))]
    if (models.length === 0) continue
    const providerName = text(rule?.providerName)
    const api = object(providerConfig?.api)
    const templateApi = object(template?.api)
    const apiType = text(api?.type) ?? text(templateApi?.type)
    const baseUrl = text(api?.baseUrl) ?? text(templateApi?.baseUrl)
    providers.push({
      providerId,
      ...(providerName === undefined ? {} : { providerName }),
      models,
      ...(apiType === undefined ? {} : { apiType }),
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(templateId === undefined ? {} : { templateId }),
    })
  }
  return providers
}

/** Context window reported by the registry's site rules. */
function zcodeContextWindow(modelId: string, siteRules: readonly unknown[]): number | undefined {
  const lower = modelId.toLowerCase()
  for (const entry of siteRules) {
    const rule = object(entry)
    if (rule === undefined || typeof rule.modelMatch !== 'string') continue
    let pattern: RegExp | undefined
    try {
      pattern = new RegExp(rule.modelMatch, 'u')
    } catch {
      continue
    }
    if (!pattern.test(lower)) continue
    const raw = Number(object(object(rule.config)?.properties)?.contextWindow)
    if (Number.isFinite(raw) && raw > 0) return raw
  }
  return undefined
}

function matchesModelRule(pattern: unknown, value: string | undefined, flags?: string): boolean {
  if (typeof pattern !== 'string' || value === undefined) return false
  try {
    return new RegExp(`^(?:${pattern})$`, flags).test(value)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return false
  }
}

function normalizeRuleBaseUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  try {
    const url = new URL(raw)
    const suffix = url.search + url.hash
    return url.href.slice(0, url.href.length - suffix.length).replace(/\/+$/u, '') + suffix
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    return undefined
  }
}

function zcodeEfforts(
  modelId: string,
  provider: ZcodePersonalProvider,
  rules: Record<string, unknown> | undefined,
): readonly HarnessReasoningEffort[] {
  const baseUrl = normalizeRuleBaseUrl(provider.baseUrl)
  let values: unknown
  // ZCode takes later declarations at each field; a map-only rule inherits the enum.
  for (const layer of ['modelRules', 'modelApiRules', 'providerSiteRules', 'templateModelRules', 'builtinProviderModelRules'] as const) {
    const entries = rules?.[layer]
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      const rule = object(entry)
      if (rule === undefined) continue
      if (layer === 'builtinProviderModelRules') {
        if (rule.providerId !== provider.providerId || rule.modelId !== modelId) continue
      } else if (layer === 'templateModelRules') {
        if (provider.templateId === undefined || rule.templateId !== provider.templateId || rule.modelId !== modelId) continue
      } else {
        if (!matchesModelRule(rule.modelMatch, modelId, 'i')) continue
        if (rule.apiTypeMatch !== undefined && !matchesModelRule(rule.apiTypeMatch, provider.apiType)) continue
        if (layer === 'providerSiteRules' && !matchesModelRule(rule.baseUrlMatch, baseUrl)) continue
      }
      const specs = object(rule.config)?.optionSpecs
      const effort = object(specs)?.reasoningLevel
      const declared = object(effort)?.values
      if (specs === null || effort === null) values = undefined
      else if (declared !== undefined) values = declared
    }
  }
  if (!Array.isArray(values)) return []
  return values.filter((value): value is string => typeof value === 'string' && value.length > 0)
    .map(level => ({ id: level, name: level }))
}

/**
 * Build provider-qualified model rows from the personal config, including
 * authenticated plan rules materialized by the bridge. The built-in registry
 * adds context windows and resolves built-in reasoning enums in rule order;
 * it does not independently authorize any provider row.
 * @param input - parsed registry and reduced personal providers.
 * @returns the personal provider rows, in configuration order.
 */
export function zcodeModelsFromEndpointRegistry(input: {
  readonly builtin: unknown
  readonly personal: readonly ZcodePersonalProvider[]
}): readonly HarnessModelInfo[] {
  const config = object(object(input.builtin)?.config)
  const rules = object(config?.modelConfigRules)
  const siteRules = Array.isArray(rules?.providerSiteRules) ? rules.providerSiteRules : []
  const rows: HarnessModelInfo[] = []
  for (const provider of input.personal) {
    const label = provider.providerName ?? provider.providerId
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '')
    for (const modelId of provider.models) {
      const efforts = zcodeEfforts(modelId, provider, rules)
      // ZCode resolves capacity inside its own registry rather than reporting
      // it per turn, so the row carries it and the turn publishes it: without
      // a window the context meter stays hidden for every ZCode turn.
      const contextWindow = zcodeContextWindow(modelId, siteRules)
      rows.push({
        id: `${slug}/${modelId}`,
        name: modelId,
        description: label,
        providerId: provider.providerId,
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(efforts.length === 0 ? {} : { reasoningEfforts: efforts }),
      })
    }
  }
  return rows
}
