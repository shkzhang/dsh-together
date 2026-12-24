import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import bundled from '../src/data/model-insights-v1.json'
import {
  compareModelCosts, indexModelInsights, matchModelInsight, modelInsightMetrics, modelInsightsSchema, rankModelScores,
  type ModelInsight, MODEL_INSIGHTS_MAX_BYTES,
} from '../src/model-insights.ts'
import { createModelInsightStore } from '../src/model-insight-store.ts'

const baseline = modelInsightsSchema.parse(bundled)
const index = indexModelInsights(baseline)
const luna = index.get('gpt-5.6-luna')!
const flash = index.get('deepseek-v4.1-flash')!

describe('model insight identity and comparisons', () => {
  it('matches exact namespaced IDs and gateway wire IDs without guessing a variant', () => {
    expect(matchModelInsight(index, { id: 'GPT-5.6-Luna' })).toBe(luna)
    expect(matchModelInsight(index, { id: 'zhipuai/GLM-5.3' })?.name).toBe('GLM-5.3')
    expect(matchModelInsight(index, { id: 'claude-opus-4-7', resolvedModel: flash.id })).toBe(flash)
    expect(matchModelInsight(index, { id: 'claude-opus-4-7', resolvedModel: 'unknown-deepseek-v4.1-flash' })).toBeUndefined()
    expect(matchModelInsight(index, { id: 'gpt-5.6-luna-unlisted' })).toBeUndefined()
    expect(matchModelInsight(index, { id: 'unknown-provider/gpt-5.6-luna' })).toBeUndefined()
  })

  it('drops aliases with competing identities and rejects duplicate database IDs', () => {
    const rows = [luna, flash].map(model => ({ ...model, aliases: [...model.aliases, 'ambiguous'] }))
    expect(indexModelInsights({ ...baseline, models: rows }).get('ambiguous')).toBeUndefined()
    expect(modelInsightsSchema.safeParse({ ...baseline, models: [luna, luna] }).success).toBe(false)
    expect(modelInsightsSchema.safeParse({ ...baseline, version: 2 }).success).toBe(false)
  })

  it('ships distinct Chinese and English catalog descriptions for the bundled models', () => {
    const astra = index.get('gpt-6.2-astra')?.description
    const sol = index.get('gpt-6.2-sol')?.description
    expect(astra?.en).toContain('spreadsheets')
    expect(astra?.zh).toContain('电子表格')
    expect(sol?.en).toContain('multistep')
    expect(sol?.zh).toContain('多步')
    expect(luna.description?.zh).toContain('大批量')
    expect(baseline.models.every(row => row.description?.en && row.description.zh)).toBe(true)
  })

  it('orders leaderboards overall, coding, agent, then text', () => {
    const scored = { ...luna, scores: [
      { metric: 'arena-text', value: 1, date: '2026-11-20' }, { metric: 'arena-agent', value: 1, date: '2026-11-20' },
      { metric: 'epoch-eci', value: 1, date: '2026-11-20' }, { metric: 'arena-web', value: 1, date: '2026-11-20' },
    ] } satisfies ModelInsight
    expect(modelInsightMetrics(scored)).toEqual(['epoch-eci', 'arena-web', 'arena-agent', 'arena-text'])
    expect(modelInsightMetrics({ ...scored, scores: scored.scores.filter(score => score.metric !== 'epoch-eci') }))
      .toEqual(['arena-web', 'arena-agent', 'arena-text'])
    expect(modelInsightMetrics({ ...scored, scores: [] })).toEqual([])
  })

  it('keeps full-snapshot ranks but shows only supported models, favoring picker neighbors', () => {
    const models: ModelInsight[] = Array.from({ length: 14 }, (_, i) => ({
      ...luna, id: `model-${i + 1}`,
      scores: [{ metric: 'arena-text', effort: i % 2 === 0 ? 'high' : 'xhigh', value: 1500 - i, date: '2026-11-20' }],
    }))
    models.push({ ...luna, id: 'other-date', scores: [
      { metric: 'arena-text', value: 3000, date: '2026-11-19' }, { metric: 'arena-agent', value: 3000, date: '2026-11-20' },
    ] })
    const pick = (...ranks: number[]) => ranks.map(rank => models[rank - 1]!)
    const snapshot = { ...baseline, models }
    // Picker order puts model-12 and model-3 next to the hovered model-7.
    const scope = { picker: pick(2, 12, 7, 3, 13), supported: pick(2, 12, 7, 3, 13, 5, 9, 10), limit: 5 }
    const ranking = rankModelScores(snapshot, models[6]!, scope, 'arena-text')
    expect(ranking?.total).toBe(14)
    expect(ranking?.current).toMatchObject({ rank: 7, current: true, value: 1494 })
    expect(ranking?.rows.map(row => row.rank)).toEqual([2, 3, 7, 12, 13])
    expect(ranking?.rows.filter(row => row.gapBefore).map(row => row.rank)).toEqual([7, 12])
    expect(rankModelScores(snapshot, models[6]!, { ...scope, limit: 7 }, 'arena-text')?.rows.map(row => row.rank))
      .toEqual([2, 3, 5, 7, 9, 12, 13])
    expect(rankModelScores(snapshot, models[6]!, scope, 'arena-agent')).toBeUndefined()
    expect(rankModelScores(snapshot, models[14]!, scope, 'arena-agent')?.total).toBe(1)
  })

  it('uses each model’s best comparable score and preserves ties', () => {
    const tied = { ...luna, id: 'tied', scores: [
      { metric: 'arena-text', value: 1100, date: '2026-11-20', effort: 'high' },
      { metric: 'arena-text', value: 1300, date: '2026-11-20', effort: 'xhigh' },
    ] } satisfies ModelInsight
    const models = [
      { ...tied, id: 'best', scores: [{ ...tied.scores[1]!, value: 1400 }] },
      { ...tied, id: 'tie-peer', scores: [tied.scores[1]!] }, tied,
      { ...tied, id: 'after', scores: [tied.scores[0]!] },
    ]
    const rank = rankModelScores({ ...baseline, models }, tied, { picker: [], supported: models, limit: 9 }, 'arena-text')
    expect(rank?.rows.map(row => row.rank)).toEqual([1, 2, 2, 4])
    expect(rank?.current.value).toBe(1300)
  })

  it('prices against the cheapest model of the active Harness and keeps the baseline and extremes', () => {
    const priced = (id: string, cost: number | undefined): ModelInsight =>
      ({ ...luna, id, name: id, price: cost === undefined ? undefined : { input: cost, output: cost } })
    const all = Array.from({ length: 12 }, (_, i) => priced(`m${i + 1}`, i + 1))
    const snapshot = { ...baseline, models: [...all, priced('free', 0), priced('unpriced', undefined)] }
    const at = (id: string) => snapshot.models.find(model => model.id === id)!
    const picker = ['m7', 'm4', 'm11', 'free', 'unpriced'].map(at)
    const supported = [...picker, ...['m2', 'm6', 'm9', 'm12'].map(at)]
    const cost = compareModelCosts(snapshot, at('m7'), { picker, supported, limit: 6 })!
    expect(cost.baseline.id).toBe('m4')
    expect(cost.total).toBe(13)
    expect(cost.current).toMatchObject({ rank: 8, value: 1.75, current: true })
    expect(cost.rows.map(row => row.model.id)).toEqual(['free', 'm4', 'm6', 'm7', 'm11', 'm12'])
    expect(cost.rows.find(row => row.model.id === 'm4')).toMatchObject({ value: 1, rank: 5 })
    expect(cost.rows.filter(row => row.gapBefore).map(row => row.model.id)).toEqual(['m4', 'm11'])
    expect(compareModelCosts(snapshot, at('m7'), { picker, supported, limit: 3 })?.rows.map(row => row.model.id))
      .toEqual(['m4', 'm7', 'm11'])
    expect(compareModelCosts(snapshot, at('unpriced'), { picker, supported, limit: 6 })).toBeUndefined()
    expect(compareModelCosts(snapshot, at('free'), { picker: [at('free')], supported, limit: 6 })).toBeUndefined()
    const unpricedBaseline = baseline.models.find(model => model.price === undefined)!
    expect(compareModelCosts(baseline, unpricedBaseline, { picker: [], supported: [], limit: 6 })).toBeUndefined()
    expect(flash.price).toEqual({ input: 0.15, output: 0.6 })
    expect(compareModelCosts(baseline, flash, { picker: [flash], supported: [flash], limit: 6 })?.current.value).toBe(1)
  })

  it('inherits unambiguous native publisher pricing for undated or alias records without copying aggregator prices', () => {
    const script = `
import importlib.util, json
spec = importlib.util.spec_from_file_location("gen", "scripts/generate-model-insights.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
source = {
  "deepseek": {
    "models": {
      "deepseek-v4-flash": {
        "id": "deepseek-v4-flash",
        "canonical_model_id": "deepseek/deepseek-v4.1-flash-1017",
        "name": "DeepSeek V4.1 Flash",
        "cost": {"input": 0.15, "output": 0.6},
      },
      "deepseek-ambig-0101": {
        "id": "deepseek-ambig-0101",
        "name": "Ambig A",
        "cost": {"input": 0.1, "output": 0.2},
      },
      "deepseek-ambig-0202": {
        "id": "deepseek-ambig-0202",
        "name": "Ambig B",
        "cost": {"input": 0.5, "output": 1.0},
      },
    }
  },
  "openrouter": {
    "models": {
      "deepseek/deepseek-v4.1-flash": {
        "id": "deepseek/deepseek-v4.1-flash",
        "canonical_model_id": "deepseek/deepseek-v4.1-flash",
        "name": "DeepSeek V4.1 Flash",
        "cost": {"input": 0.05, "output": 0.48},
      },
      "deepseek/deepseek-v4-flash": {
        "id": "deepseek/deepseek-v4-flash",
        "canonical_model_id": "deepseek/deepseek-v4-flash",
        "name": "DeepSeek V4 Flash",
        "cost": {"input": 0.09, "output": 0.18},
      },
      "deepseek/deepseek-ambig": {
        "id": "deepseek/deepseek-ambig",
        "canonical_model_id": "deepseek/deepseek-ambig",
        "name": "Ambig",
        "cost": {"input": 0.3, "output": 0.6},
      },
      "deepseek/deepseek-or-only": {
        "id": "deepseek/deepseek-or-only",
        "canonical_model_id": "deepseek/deepseek-or-only",
        "name": "OR Only",
        "cost": {"input": 0.2, "output": 0.4},
      },
    }
  }
}
records, _ = mod.model_rows(source, {})
print(json.dumps({k: v.get("price") for k, v in records.items()}))
`
    const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version'], { stdio: 'ignore' }).status === 0)
    if (python === undefined) return
    const output = execFileSync(python, ['-B', '-c', script], {
      cwd: join(import.meta.dirname, '..'),
      encoding: 'utf8',
    })
    const prices = JSON.parse(output) as Record<string, { input: number; output: number } | null>
    expect(prices['deepseek/deepseek-v4.1-flash']).toEqual({ input: 0.15, output: 0.6 })
    expect(prices['deepseek/deepseek-v4-flash']).toEqual({ input: 0.15, output: 0.6 })
    expect(prices['deepseek/deepseek-ambig']).toBeNull()
    expect(prices['deepseek/deepseek-or-only']).toBeNull()
  })
})

describe('public model insight cache', () => {
  let root: string
  let time: number
  const refreshHours = 168
  const newer = { ...baseline, generatedAt: new Date(Date.parse(baseline.generatedAt) + 86_400_000).toISOString() }
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'together-insights-'))
    time = Date.parse(newer.generatedAt) + 8 * 86_400_000
  })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  it('serves bundled data immediately and persists one shared refresh across restarts', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(newer))
    const options = { root, refreshHours, fetch: fetcher, now: () => time }
    const store = createModelInsightStore(options)
    const reads = await Promise.all([store.get(), store.get()])
    expect(reads.map(read => read.generatedAt)).toEqual([baseline.generatedAt, baseline.generatedAt])
    await store.settled()
    expect(fetcher).toHaveBeenCalledOnce()
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ credentials: 'omit' })
    expect((await store.get()).generatedAt).toBe(newer.generatedAt)
    expect((await createModelInsightStore(options).get()).generatedAt).toBe(newer.generatedAt)
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('keeps the last good snapshot and throttles rejected updates, including after restart', async () => {
    const file = join(root, 'model-insights-v1.cache.json')
    await writeFile(file, JSON.stringify({ lastAttempt: 0, snapshot: newer }))
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...newer, version: 42 }))
      .mockResolvedValueOnce(new Response(new Uint8Array(MODEL_INSIGHTS_MAX_BYTES + 1)))
    const error = vi.fn()
    const options = { root, refreshHours, fetch: fetcher, now: () => time, onError: error }
    const store = createModelInsightStore(options)
    expect((await store.get()).generatedAt).toBe(newer.generatedAt)
    await store.settled()
    expect((await createModelInsightStore(options).get()).generatedAt).toBe(newer.generatedAt)
    expect(fetcher).toHaveBeenCalledOnce()
    time += refreshHours * 3_600_000
    await store.get()
    await store.settled()
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(error).toHaveBeenCalledTimes(2)
    expect(JSON.parse(await readFile(file, 'utf8')).snapshot.generatedAt).toBe(newer.generatedAt)
  })

  it('prefers bundled descriptions to newer snapshots with only legacy summaries', async () => {
    const legacy = { ...newer, models: newer.models.map(row => ({ ...row, description: undefined })) }
    const file = join(root, 'model-insights-v1.cache.json')
    await writeFile(file, JSON.stringify({ lastAttempt: 0, snapshot: legacy }))
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(legacy))
    const store = createModelInsightStore({ root, refreshHours, fetch: fetcher, now: () => time })
    expect((await store.get()).generatedAt).toBe(baseline.generatedAt)
    await store.settled()
    expect(fetcher).toHaveBeenCalledOnce()
    expect(indexModelInsights(await store.get()).get(luna.id)?.description).toEqual(luna.description)
    expect(JSON.parse(await readFile(file, 'utf8')).snapshot.generatedAt).toBe(baseline.generatedAt)
  })

  it('honors offline mode even if the cached document is damaged', async () => {
    await writeFile(join(root, 'model-insights-v1.cache.json'), '{')
    const fetcher = vi.fn<typeof fetch>()
    const store = createModelInsightStore({ root, refreshHours: false, fetch: fetcher })
    expect((await store.get()).generatedAt).toBe(baseline.generatedAt)
    expect(fetcher).not.toHaveBeenCalled()
  })
})
