import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import bundled from '../src/data/model-insights-v1.json'
import {
  compareModelInsights, indexModelInsights, matchModelInsight, modelInsightsSchema,
  SONNET_REFERENCE, MODEL_INSIGHTS_MAX_BYTES,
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

  it('never substitutes a different reasoning effort or blends benchmark scales', () => {
    const exact = compareModelInsights(baseline, luna, 'xhigh')
    expect(exact[0]?.score).toMatchObject({ metric: 'arena-text', effort: 'xhigh' })
    expect(exact.every(row => row.score === undefined
      || (row.score.metric === 'arena-text' && row.score.effort === 'xhigh'))).toBe(true)
    const fallback = compareModelInsights(baseline, luna, 'low')
    expect(fallback[0]?.score).toMatchObject({ metric: 'epoch-eci' })
    expect(fallback[0]?.score?.effort).toBeUndefined()
    expect(fallback[0]?.cost).toBeCloseTo(0.4 / 5.4)
    expect(fallback.find(row => row.model.id === SONNET_REFERENCE)?.cost).toBe(1)
    expect(compareModelInsights(baseline, flash, undefined)[0]?.cost).toBeUndefined()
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

  it('honors offline mode even if the cached document is damaged', async () => {
    await writeFile(join(root, 'model-insights-v1.cache.json'), '{')
    const fetcher = vi.fn<typeof fetch>()
    const store = createModelInsightStore({ root, refreshHours: false, fetch: fetcher })
    expect((await store.get()).generatedAt).toBe(baseline.generatedAt)
    expect(fetcher).not.toHaveBeenCalled()
  })
})
