/** Host cache for versioned, public model-insight snapshots. */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import bundled from './data/model-insights-v1.json'
import { MODEL_INSIGHTS_MAX_BYTES, modelInsightsSchema, type ModelInsights } from './model-insights.ts'

const DISTRIBUTION = 'https://github.com/shkzhang/dsh-together/releases/download/model-insights-v1/model-insights-v1.json'
const HOUR = 3_600_000
const schema = z.object({ lastAttempt: z.number().int().nonnegative(), snapshot: modelInsightsSchema })

/** Lower bound for the global cache's refresh interval. */
export const MODEL_INSIGHTS_MIN_REFRESH_HOURS = 24
/** Default hours between attempts, including failures and restarts. */
export const DEFAULT_MODEL_INSIGHTS_REFRESH_HOURS = 168

type Cache = z.infer<typeof schema>

function hasCatalogDescriptions(snapshot: ModelInsights): boolean {
  return snapshot.models.some(model => model.description !== undefined)
}

/** Configuration for the plugin-owned public database. */
export interface ModelInsightStoreOptions {
  readonly root: string
  readonly refreshHours: number | false
  readonly fetch?: typeof fetch
  readonly now?: () => number
  readonly onError?: (error: unknown) => void
}

async function readPublicSnapshot(fetcher: typeof fetch): Promise<ModelInsights> {
  const response = await fetcher(DISTRIBUTION, {
    headers: { accept: 'application/json' },
    credentials: 'omit',
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok || response.body === null) throw new Error(`Model insight download returned HTTP ${response.status}`)
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let json = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MODEL_INSIGHTS_MAX_BYTES) throw new Error('Model insight download exceeds byte limit')
      json += decoder.decode(value, { stream: true })
    }
    return modelInsightsSchema.parse(JSON.parse(json + decoder.decode()))
  } finally {
    await reader.cancel().catch(() => {})
  }
}

async function writeCache(file: string, cache: Cache): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(cache), { flag: 'wx', mode: 0o600 })
  try {
    await rename(temp, file)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

/**
 * @param options Host cache path, refresh policy and optional test transports.
 * @returns A lazy reader. Its first call returns local data without waiting for the network.
 */
export function createModelInsightStore(options: ModelInsightStoreOptions) {
  const baseline = modelInsightsSchema.parse(bundled)
  const file = join(options.root, 'model-insights-v1.cache.json')
  const now = options.now ?? Date.now
  let cache: Cache = { lastAttempt: 0, snapshot: baseline }
  let read: Promise<void> | undefined
  let pending: Promise<void> | undefined
  async function readLocal(): Promise<void> {
    try {
      if ((await stat(file)).size > MODEL_INSIGHTS_MAX_BYTES + 128) return
      const value = schema.parse(JSON.parse(await readFile(file, 'utf8')))
      const checkedAt = value.lastAttempt <= now() ? value.lastAttempt : 0
      const usable = value.snapshot.generatedAt >= baseline.generatedAt && hasCatalogDescriptions(value.snapshot)
      cache = { lastAttempt: checkedAt, snapshot: usable ? value.snapshot : baseline }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) options.onError?.(error)
    }
  }
  return {
    async get(): Promise<ModelInsights> {
      await (read ??= readLocal())
      const time = now()
      if (options.refreshHours !== false && pending === undefined
        && (cache.lastAttempt === 0 || time - cache.lastAttempt >= options.refreshHours * HOUR)) {
        cache = { ...cache, lastAttempt: time }
        const attempt = cache
        pending = (async () => {
          // Persist the attempt before networking so restarts don't repeatedly hit the release.
          await writeCache(file, attempt)
          const snapshot = await readPublicSnapshot(options.fetch ?? fetch)
          if (snapshot.generatedAt <= attempt.snapshot.generatedAt || Date.parse(snapshot.generatedAt) > now()
            || !hasCatalogDescriptions(snapshot)) return
          const next = { ...attempt, snapshot }
          await writeCache(file, next)
          cache = next
        })().catch(error => { options.onError?.(error) }).finally(() => { pending = undefined })
      }
      return cache.snapshot
    },
    /** @returns Completion of the current background request, if any. */
    settled(): Promise<void> { return pending ?? Promise.resolve() },
  }
}
