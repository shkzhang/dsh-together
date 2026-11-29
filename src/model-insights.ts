/** The public model snapshot format and exact-identity comparison rules. */
import { z } from 'zod'

/** Same-origin route serving the host's current public snapshot. */
export const MODEL_INSIGHTS_ROUTE = '/api/federated-harness/model-insights'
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
  description: z.object({ en: localized.shape.en, zh: localized.shape.zh.optional() }).optional(),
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

/** A displayed model retains its position on the full comparable list. */
export interface ModelInsightRank {
  readonly model: ModelInsight
  readonly rank: number
  readonly value: number
  readonly current: boolean
  readonly gapBefore: boolean
}

/** The visible excerpt and the position of the hovered model in it. */
export interface ModelInsightRanking {
  readonly total: number
  readonly current: ModelInsightRank
  readonly rows: readonly ModelInsightRank[]
}

/** The cost excerpt, relative to the cheapest priced model of the active Harness. */
export interface ModelCostComparison extends ModelInsightRanking {
  readonly baseline: ModelInsight
}

/** A score scale shown by the card. */
export type ModelInsightMetric = ModelInsightScore['metric']

/** Score scales in default-selection order: overall, coding, agent, then text. */
export const MODEL_INSIGHT_METRICS = ['epoch-eci', 'arena-web', 'arena-agent', 'arena-text'] as const satisfies
  readonly ModelInsightMetric[]

/** @param price Publisher base price per million tokens. @returns 80% input and 20% output blend. */
export function blendedPrice(price: ModelInsight['price']): number | undefined {
  return price === undefined ? undefined : price.input * 0.8 + price.output * 0.2
}

type Valued = { readonly model: ModelInsight; readonly value: number }

function sortValued(models: Iterable<ModelInsight>, valueFor: (model: ModelInsight) => number | undefined,
  direction: 'asc' | 'desc'): Valued[] {
  return [...models].flatMap(model => {
    const value = valueFor(model)
    return value === undefined ? [] : [{ model, value }]
  }).sort((a, b) => (direction === 'asc' ? a.value - b.value : b.value - a.value)
    || a.model.id.localeCompare(b.model.id, 'en'))
}

/** Ranks count every ranked model; gaps mark eligible models left out between two shown rows. */
function excerpt(ranked: readonly Valued[], at: number, include: ReadonlySet<number>,
  eligible: ReadonlySet<number>): ModelInsightRanking {
  let rank = 0
  let skipped = false
  const rows = ranked.flatMap((row, index) => {
    if (row.value !== ranked[index - 1]?.value) rank = index + 1
    if (!include.has(index)) {
      if (eligible.has(index)) skipped = true
      return []
    }
    const gapBefore = skipped
    skipped = false
    return [{ ...row, rank, current: index === at, gapBefore }]
  })
  return { total: ranked.length, current: rows.find(row => row.current)!, rows }
}

/** Picker context shared by both comparisons. */
export interface ModelInsightScope {
  /** Canonical models of the active Harness in picker order. */
  readonly picker: readonly ModelInsight[]
  /** Canonical models of every Harness the picker offers; the only models shown. */
  readonly supported: readonly ModelInsight[]
  /** Most rows to show, at least one. */
  readonly limit: number
}

function supportedIds(selected: ModelInsight, scope: ModelInsightScope): Set<string> {
  return new Set([selected, ...scope.picker, ...scope.supported].map(model => model.id))
}

/**
 * Show order among supported models: the hovered model, pinned rows, its neighbors in the picker
 * list (nearest first), then context rows, then models nearest in rank.
 */
function choose(ranked: readonly Valued[], at: number, selected: ModelInsight, scope: ModelInsightScope,
  pinned: (eligible: readonly number[]) => readonly number[],
  context: (eligible: readonly number[]) => readonly number[]): { include: Set<number>; eligible: Set<number> } {
  const allowed = supportedIds(selected, scope)
  const eligibleList = ranked.flatMap((row, index) => allowed.has(row.model.id) ? [index] : [])
  const position = new Map(ranked.map((row, index) => [row.model.id, index]))
  const order = scope.picker.map(model => model.id)
  const origin = order.indexOf(selected.id)
  const nearby = order.map((id, index) => ({ id, index }))
    .filter(entry => entry.id !== selected.id && position.has(entry.id))
    .sort((a, b) => Math.abs(a.index - origin) - Math.abs(b.index - origin) || a.index - b.index)
    .map(entry => position.get(entry.id)!)
  const byRank = [...eligibleList].sort((a, b) => Math.abs(a - at) - Math.abs(b - at) || a - b)
  const include = new Set<number>()
  for (const index of [at, ...pinned(eligibleList), ...nearby, ...context(eligibleList), ...byRank]) {
    if (include.size >= Math.max(1, scope.limit)) break
    if (index >= 0) include.add(index)
  }
  return { include, eligible: new Set(eligibleList) }
}

/**
 * @param selected Model under the user's pointer or focus.
 * @returns Score scales the model has results on, in {@link MODEL_INSIGHT_METRICS} order.
 */
export function modelInsightMetrics(selected: ModelInsight): ModelInsightMetric[] {
  return MODEL_INSIGHT_METRICS.filter(metric => selected.scores.some(score => score.metric === metric))
}

/**
 * @param selected Model under the user's pointer or focus.
 * @param scope Picker models and row limit.
 * @param metric Score scale to rank on.
 * @param snapshot Validated snapshot; ranks count every model in it with a comparable result.
 * @returns Full-snapshot ranks, shown only for supported models. Rows favor the hovered model's
 * neighbors in the picker list, then the best supported model, then supported models nearest in
 * rank; undefined if the model has no result. Arena uses each model's highest result on the selected model's latest
 * leaderboard date; ECI uses the published overall result. Neither represents the picker's effort.
 */
export function rankModelScores(snapshot: ModelInsights, selected: ModelInsight, scope: ModelInsightScope,
  metric: ModelInsightMetric): ModelInsightRanking | undefined {
  const dated = selected.scores.filter(score => score.metric === metric).map(score => score.date).sort().at(-1)
  if (dated === undefined) return undefined
  const ranked = sortValued(snapshot.models, row => {
    const values = row.scores.filter(score => score.metric === metric
      && (metric === 'epoch-eci' || score.date === dated)).map(score => score.value)
    return values.length === 0 ? undefined : Math.max(...values)
  }, 'desc')
  const at = ranked.findIndex(row => row.model.id === selected.id)
  if (at < 0) return undefined
  const { include, eligible } = choose(ranked, at, selected, scope, () => [], eligible => eligible.slice(0, 1))
  return excerpt(ranked, at, include, eligible)
}

/**
 * @param selected Model under the user's pointer or focus; it belongs to the picker list.
 * @param scope Picker models and row limit.
 * @param snapshot Validated snapshot; ranks count every priced model in it, cheapest first.
 * @returns Cost ratios against the cheapest positively priced model of the active Harness, shown
 * only for supported models. Rows keep the hovered model and the baseline, then favor the hovered
 * model's neighbors in the picker list, then the cheapest and most expensive supported models, then
 * supported models nearest in price; undefined when the selected model or the snapshot entry has
 * no publisher price or the Harness has no positive price.
 */
export function compareModelCosts(snapshot: ModelInsights, selected: ModelInsight,
  scope: ModelInsightScope): ModelCostComparison | undefined {
  const baseline = sortValued([selected, ...scope.picker], model => {
    const cost = blendedPrice(model.price)
    return cost !== undefined && cost > 0 ? cost : undefined
  }, 'asc')[0]
  if (baseline === undefined || selected.price === undefined) return undefined
  const ranked = sortValued(snapshot.models, model => {
    const cost = blendedPrice(model.price)
    return cost === undefined ? undefined : Number((cost / baseline.value).toPrecision(12))
  }, 'asc')
  const at = ranked.findIndex(row => row.model.id === selected.id)
  if (at < 0) return undefined
  const { include, eligible } = choose(ranked, at, selected, scope,
    () => [ranked.findIndex(row => row.model.id === baseline.model.id)],
    eligible => [eligible[0] ?? -1, eligible.at(-1) ?? -1])
  return { ...excerpt(ranked, at, include, eligible), baseline: baseline.model }
}
