/** The public model snapshot format and exact-identity comparison rules. */
import { z } from 'zod'

/** Same-origin route serving the host's current public snapshot. */
export const MODEL_INSIGHTS_ROUTE = '/api/federated-harness/model-insights'
/** The publisher-priced model used for relative token cost. */
export const SONNET_REFERENCE = 'anthropic/claude-sonnet-4-6'
/** Maximum byte length accepted from the distributor or local cache. */
export const MODEL_INSIGHTS_MAX_BYTES = 2 * 1024 * 1024

const localized = z.object({ en: z.string().min(1).max(200), zh: z.string().min(1).max(200) })
const amount = z.number().finite().min(0)
const tokenCount = z.number().int().positive()
const scores = z.object({
  metric: z.enum(['arena-text', 'arena-web', 'arena-agent', 'epoch-eci']),
  value: amount,
  date: z.iso.date(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']).optional(),
})
const model = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  aliases: z.array(z.string().min(1).max(200)).max(64),
  publisher: localized,
  summary: localized,
  tags: z.array(z.enum(['reasoning', 'tools', 'vision', 'audio', 'video', 'openWeights'])).max(6),
  context: tokenCount.optional(),
  output: tokenCount.optional(),
  price: z.object({ input: amount, output: amount }).optional(),
  scores: z.array(scores).max(32),
})

/** Reject incompatible schemas and ambiguous canonical IDs before using a snapshot. */
export const modelInsightsSchema = z.object({
  version: z.literal(1),
  generatedAt: z.iso.datetime(),
  models: z.array(model).min(1).max(3000).refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
})

/** Validated publication snapshot. */
export type ModelInsights = z.infer<typeof modelInsightsSchema>
/** One canonical model, independent of the Harness or gateway serving it. */
export type ModelInsight = z.infer<typeof model>
/** A score on one published scale and, where reported, one effort. */
export type ModelInsightScore = z.infer<typeof scores>

function key(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(/[\s_]+/gu, '-')
}

/** @param snapshot Validated snapshot. @returns Exact IDs and unambiguous aliases only. */
export function indexModelInsights(snapshot: ModelInsights): ReadonlyMap<string, ModelInsight> {
  const aliases = new Map<string, ModelInsight | null>()
  for (const record of snapshot.models) {
    for (const raw of [record.id, ...record.aliases]) {
      const alias = key(raw)
      const previous = aliases.get(alias)
      if (previous === undefined) aliases.set(alias, record)
      else if (previous !== record) aliases.set(alias, null)
    }
  }
  return new Map([...aliases].flatMap(([id, record]) => record === null ? [] : [[id, record] as const]))
}

/**
 * @param index Exact IDs and aliases from {@link indexModelInsights}.
 * @param selected Catalog row. A known wire ID takes precedence over the picker alias.
 * @returns An exact model match, never a guessed version or matched display name.
 */
export function matchModelInsight(index: ReadonlyMap<string, ModelInsight>, selected: {
  readonly id: string; readonly resolvedModel?: string | undefined
}): ModelInsight | undefined {
  return index.get(key(selected.resolvedModel ?? selected.id))
}

/** One comparison row. Score and price are independent and may be unavailable. */
export interface ModelInsightComparison {
  readonly model: ModelInsight
  readonly score?: ModelInsightScore | undefined
  readonly cost?: number | undefined
}

function blended(price: ModelInsight['price']): number | undefined {
  return price === undefined ? undefined : price.input * 0.8 + price.output * 0.2
}

const REFERENCE_IDS = ['anthropic/claude-opus-4-7', SONNET_REFERENCE, 'openai/gpt-5.6-luna', 'zhipuai/glm-5.3', 'google/gemini-3.5-flash']

/**
 * @param snapshot Validated model snapshot.
 * @param selected Model under the user's pointer or focus.
 * @param effort Currently displayed effort, if one is specified.
 * @returns The selected model plus up to three stable references. Comparisons
 * use a single metric, a single Arena snapshot and the same evaluation effort.
 */
export function compareModelInsights(snapshot: ModelInsights, selected: ModelInsight, effort: string | undefined): readonly ModelInsightComparison[] {
  const metricOrder: readonly ModelInsightScore['metric'][] = ['arena-text', 'arena-web', 'arena-agent', 'epoch-eci']
  const normalizeEffort = effort === undefined ? undefined : key(effort)
  const metricScore = (metric: ModelInsightScore['metric'], wanted: string | undefined) =>
    selected.scores.find(score => score.metric === metric && score.effort === wanted)
  const exact = normalizeEffort === undefined ? undefined : metricOrder.map(metric => metricScore(metric, normalizeEffort)).find(Boolean)
  const target = exact ?? metricOrder.map(metric => metricScore(metric, undefined)).find(Boolean)
  const scoreFor = (row: ModelInsight) => target === undefined ? undefined : row.scores.find(score =>
    score.metric === target.metric && score.effort === target.effort && (score.metric === 'epoch-eci' || score.date === target.date))
  const base = blended(snapshot.models.find(row => row.id === SONNET_REFERENCE)?.price)
  const costFor = (row: ModelInsight) => {
    const cost = blended(row.price)
    return cost !== undefined && base !== undefined && base > 0 ? cost / base : undefined
  }
  const references = REFERENCE_IDS.flatMap(id => {
    const match = snapshot.models.find(row => row.id === id)
    return match === undefined || match === selected ? [] : [match]
  })
  // For sparse cohorts keep a real peer, even if it is outside the fixed references.
  const peers = snapshot.models.filter(row => row !== selected && scoreFor(row) !== undefined)
  const referenceRows = [...new Set([
    ...references.filter(row => scoreFor(row) !== undefined || row.id === SONNET_REFERENCE),
    ...peers,
    ...references,
  ])].slice(0, 3)
  return [selected, ...referenceRows].map(row => ({ model: row, score: scoreFor(row), cost: costFor(row) }))
}
