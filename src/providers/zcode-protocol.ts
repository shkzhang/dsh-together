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

function object(value: unknown): JsonObject | undefined {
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
 * Convert one ZCode usage object into DSH's token accounting. The CLI's own
 * numbers are kept verbatim — its `inputTokens` and `totalTokens` fields are
 * the product's accounting, not parts DSH should re-derive.
 * @param value - `usage` member of the final JSON.
 * @returns the mapped usage, or undefined when the numbers are unusable.
 */
export function zcodeUsage(value: unknown): TokenUsage | undefined {
  const entry = object(value)
  if (entry === undefined) return
  const input = Number(entry.inputTokens)
  const output = Number(entry.outputTokens)
  const total = Number(entry.totalTokens)
  if (![input, output, total].every(Number.isFinite)) return
  const cacheRead = Number(entry.cacheReadTokens)
  const cacheWrite = Number(entry.cacheWriteTokens)
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: total,
    ...(Number.isFinite(cacheRead) && cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(Number.isFinite(cacheWrite) && cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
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
  /** Model ids in the provider's own display order (`modelOrder`, else `personalModelIds`). */
  readonly models: readonly string[]
}

/**
 * Reduce ZCode's personal provider configuration to its model rows. The
 * personal configuration file also carries credentials, so this reader takes a
 * field whitelist — provider ids, names, and model id lists — and never reads
 * `access`, `apiKey`, or any other secret-bearing member.
 * @param config - parsed `provider_config.json` of the ZCode installation.
 * @returns personal providers with their model rows, in configuration order.
 */
export function zcodePersonalProviders(config: unknown): readonly ZcodePersonalProvider[] {
  const root = object(object(config)?.config)
  const rules = object(root?.providerConfigRules)
  if (!Array.isArray(rules?.providerRules)) return []
  const providers: ZcodePersonalProvider[] = []
  for (const entry of rules.providerRules) {
    const rule = object(entry)
    const providerId = text(rule?.providerId)
    if (providerId === undefined || providerId.startsWith('account:')) continue
    const providerConfig = object(rule?.config)
    const order = Array.isArray(providerConfig?.modelOrder)
      ? providerConfig.modelOrder.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : undefined
    const declared = Array.isArray(providerConfig?.personalModelIds)
      ? providerConfig.personalModelIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : []
    const models = [...new Set(order === undefined || order.length === 0 ? declared : order)]
    if (models.length === 0) continue
    const providerName = text(rule?.providerName)
    providers.push({
      providerId,
      ...(providerName === undefined ? {} : { providerName }),
      models,
    })
  }
  return providers
}

/** Reasoning levels one model accepts, matched against the registry's site rules. */
function zcodeEfforts(modelId: string, siteRules: readonly unknown[]): readonly HarnessReasoningEffort[] {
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
    const values = object(object(object(rule.config)?.optionSpecs)?.reasoningLevel)?.values
    if (!Array.isArray(values)) continue
    const levels = values.filter((value): value is string => typeof value === 'string' && value.length > 0)
    return levels.map(level => ({ id: level, name: level }))
  }
  return []
}

/**
 * The plan-status key one builtin account provider belongs to, as
 * `coding-plan-cache.json` names it: `account:bigmodel-individual-coding-plan`
 * resolves to `builtin:bigmodel-coding-plan`, a start plan to its family's
 * start key, and an unknown shape stays unlisted.
 */
function planKeyFor(providerId: string): { readonly key: string; readonly family: string } | undefined {
  if (!providerId.startsWith('account:')) return undefined
  const id = providerId.slice('account:'.length)
  const family = id.startsWith('zai') ? 'zai' : id.startsWith('bigmodel') ? 'bigmodel' : undefined
  if (family === undefined) return undefined
  if (id.includes('offpeak-idle-plan')) return { key: `builtin:${family}-offpeak-idle-plan`, family }
  if (id.includes('coding-plan')) return { key: `builtin:${family}-coding-plan`, family }
  if (id.includes('start-plan')) return { key: `builtin:${family}-start-plan`, family }
  return undefined
}

/**
 * Reduce the installation's provider-family selections to family → selected
 * plan key. A selection like `coding-plan:builtin:bigmodel-coding-plan` names
 * the cache key the family runs on; any other shape means the family points
 * somewhere other than a builtin plan.
 * @param setting - parsed `setting.json` of the ZCode installation.
 * @returns family name to the `builtin:` plan key it selected, where it did.
 */
export function zcodeFamilySelection(setting: unknown): Readonly<Record<string, string>> {
  const selected = object(object(setting)?.modelProviderFamilySelectedKeys)
  if (selected === undefined) return {}
  const result: Record<string, string> = {}
  for (const [family, value] of Object.entries(selected)) {
    if (typeof value !== 'string') continue
    const key = value.slice(value.indexOf(':') + 1)
    if (key.startsWith('builtin:')) result[family] = key
  }
  return result
}

/**
 * Assemble the ZCode model catalog from the product's own local caches: the
 * endpoint registry the app refreshes (`zcode-builtin.json`), the plan
 * authentication cache, the provider-family selections (`setting.json`), and
 * the personal providers the user configured. A plan family contributes its
 * models only when the account can use it and the picker selected it — an
 * available but unselected start plan stays off the list. Model ids of
 * personal providers are qualified (`sub2api/glm-5.3`) so a model both a plan
 * and a personal provider offer stays two distinguishable rows.
 * @param input - parsed registry, plan cache, family selection, and reduced
 * personal providers.
 * @returns official plan models first, then each personal provider's rows.
 */
export function zcodeModelsFromEndpointRegistry(input: {
  readonly builtin: unknown
  readonly planCache: unknown
  readonly familySelection?: Readonly<Record<string, string>>
  readonly personal: readonly ZcodePersonalProvider[]
}): readonly HarnessModelInfo[] {
  const config = object(object(input.builtin)?.config)
  const registryRules = object(config?.modelConfigRules)
  const siteRules = Array.isArray(registryRules?.providerSiteRules) ? registryRules.providerSiteRules : []
  const builtinModelRules = Array.isArray(registryRules?.builtinProviderModelRules)
    ? registryRules.builtinProviderModelRules
    : []
  const disabled = new Set<string>()
  for (const entry of builtinModelRules) {
    const rule = object(entry)
    if (typeof rule?.modelId !== 'string' || typeof rule?.providerId !== 'string') continue
    if (object(rule.config)?.enabled === false) {
      // Sibling providers of one plan key are interchangeable here, so the
      // exclusion lands on the plan's row rather than one sibling's.
      disabled.add(`${planKeyFor(rule.providerId)?.key ?? rule.providerId}:${rule.modelId}`)
    }
  }
  const cacheItems = object(object(object(input.planCache)?.entryStatus)?.items)
  const available = (key: string): boolean => object(cacheItems?.[key])?.status === 'available'
  const providerRules = object(config?.providerConfigRules)?.providerRules
  if (!Array.isArray(providerRules)) return []
  const selection = input.familySelection ?? {}
  const official = new Map<string, HarnessModelInfo>()
  for (const entry of providerRules) {
    const rule = object(entry)
    if (rule === undefined || typeof rule.providerId !== 'string') continue
    const providerId = rule.providerId
    const plan = planKeyFor(providerId)
    if (plan === undefined) continue
    const selected = selection[plan.family]
    let effective: string
    if (selected === undefined) {
      // No recorded selection: the coding plan is the family's default shape,
      // and an account without one falls back to whatever it can use.
      effective = available(`builtin:${plan.family}-coding-plan`)
        ? `builtin:${plan.family}-coding-plan`
        : plan.key
    } else if (selected !== plan.key) {
      // The picker pointed this family at another plan — or away from the
      // builtin plans entirely — so this provider contributes nothing.
      continue
    } else {
      effective = selected
    }
    if (effective !== plan.key || !available(effective)) continue
    const ids = object(rule.config)?.builtinModelIds
    if (!Array.isArray(ids)) continue
    for (const value of ids) {
      const modelId = text(value)
      if (modelId === undefined || disabled.has(`${plan.key}:${modelId}`)) continue
      if (official.has(modelId)) continue
      const efforts = zcodeEfforts(modelId, siteRules)
      official.set(modelId, {
        id: modelId,
        name: modelId,
        // The contributing provider makes the row addressable per turn through
        // the protocol's modelSelection.
        providerId,
        ...(efforts.length === 0 ? {} : { reasoningEfforts: efforts }),
      })
    }
  }
  const rows: HarnessModelInfo[] = [...official.values()]
  for (const provider of input.personal) {
    const label = provider.providerName ?? provider.providerId
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '')
    for (const modelId of provider.models) {
      const efforts = zcodeEfforts(modelId, siteRules)
      rows.push({
        id: `${slug}/${modelId}`,
        name: modelId,
        description: label,
        providerId: provider.providerId,
        ...(efforts.length === 0 ? {} : { reasoningEfforts: efforts }),
      })
    }
  }
  return rows
}
