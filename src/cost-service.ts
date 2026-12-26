/**
 * Runtime coordinator for unified spend accounting, opt-in budget evaluation, and adaptive
 * Prompt Cache TTL estimation across interactive sessions and host API callers.
 * @module dsh-together/cost-service
 */
import type { Context } from '@deepseek-ai/cordis'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { HarnessId } from './contracts.ts'
import {
  createChannelResolver,
  makeChannelKey,
  SINGLE_CHANNEL_HARNESSES,
  type CcSwitchHostLike,
} from './channel-resolver.ts'
import {
  buildCostControlSnapshot,
  EMPTY_SPEND_TOTALS,
  evaluateApiSpendPressure,
  evaluateChannelStatus,
  mergeCostControlSettings,
  readCostControlSettings,
  resolveChannelMultiplier,
  toRouteCostEvaluation,
  writeCostControlSettings,
  type CacheTtlEntry,
  type CostControlPatch,
  type CostControlSettings,
  type RouteCostEvaluation,
  type SessionCacheStatus,
  type SpendTotals,
  type TogetherCostControlSnapshot,
} from './cost-control.ts'
import { CacheTtlEstimator, type CacheTtlEstimate } from './cache-ttl-estimator.ts'
import { EXTERNAL_HARNESS_IDS } from './harness-ids.ts'
import type { createModelInsightStore } from './model-insight-store.ts'
import { indexModelInsights, type ModelInsight } from './model-insights.ts'
import type { NativeQuota } from './native-quota.ts'
import type { NativeQuotaStore } from './native-quota-store.ts'
import { SpendLedger, type UsageOrigin } from './spend-ledger.ts'

export interface CostControlService {
  getSettings(): CostControlSettings
  getSnapshot(): Promise<TogetherCostControlSnapshot>
  evaluateRouteCost(query: {
    readonly harness: HarnessId
    readonly provider?: string
    readonly model?: string
  }): Promise<RouteCostEvaluation>
  update(patch: CostControlPatch): Promise<TogetherCostControlSnapshot>
  onChanged(listener: () => void): () => void
  getCacheTtl(query: { readonly harness: HarnessId; readonly provider?: string; readonly model?: string }): CacheTtlEstimate
  getCacheTtlSnapshot(): readonly CacheTtlEntry[]
  getSessionCacheStatus(sessionId: string): SessionCacheStatus
  markAutomatedSession(sessionId: string): void
  /** @deprecated Alias of `markAutomatedSession`. */
  markOrbitSession(sessionId: string): void
  recordUsage(args: {
    readonly id: string
    readonly sessionId: string
    readonly harness: HarnessId
    readonly provider: string
    readonly model: string
    readonly origin: UsageOrigin
    readonly usage: TokenUsage
    readonly at?: number
  }): void
  observeSessionEvent(session: Session, event: SessionEvent): void
  dispose(): void
}

function resolveHarnessAndProvider(sourceProvider: string | undefined): { harness: HarnessId; provider: string } {
  const provider = sourceProvider?.trim() || 'dsh'
  if (provider.startsWith('federated/')) {
    const rest = provider.slice('federated/'.length)
    const matched = EXTERNAL_HARNESS_IDS.find(id => id === rest)
    if (matched) return { harness: matched, provider }
  }
  return { harness: 'dsh', provider }
}

function addSpend(a: SpendTotals, b: SpendTotals): SpendTotals {
  const round = (v: number) => Math.round(v * 1_000_000) / 1_000_000
  const automatedUsd = round(a.byOrigin.automatedUsd + b.byOrigin.automatedUsd)
  return {
    dailyUsd: round(a.dailyUsd + b.dailyUsd),
    monthlyUsd: round(a.monthlyUsd + b.monthlyUsd),
    totalUsd: round(a.totalUsd + b.totalUsd),
    dailyTokens: a.dailyTokens + b.dailyTokens,
    monthlyTokens: a.monthlyTokens + b.monthlyTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    unpricedTokens: a.unpricedTokens + b.unpricedTokens,
    byOrigin: {
      userUsd: round(a.byOrigin.userUsd + b.byOrigin.userUsd),
      automatedUsd,
      orbitUsd: automatedUsd,
      otherUsd: round(a.byOrigin.otherUsd + b.byOrigin.otherUsd),
    },
  }
}

export interface LiveExchangeRateResult {
  readonly rate: number
  readonly source: string
  readonly fetchedAt: number
}

interface FxEndpoint {
  readonly id: string
  readonly url: string
  readonly parse: (json: unknown) => number | undefined
}

const FX_ENDPOINTS: readonly FxEndpoint[] = [
  {
    id: 'jsdelivr',
    url: 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json',
    parse: (json) => {
      const rate = (json as { usd?: { cny?: unknown } } | null)?.usd?.cny
      return typeof rate === 'number' ? rate : undefined
    },
  },
  {
    id: 'open-er-api',
    url: 'https://open.er-api.com/v6/latest/USD',
    parse: (json) => {
      const rate = (json as { rates?: { CNY?: unknown } } | null)?.rates?.CNY
      return typeof rate === 'number' ? rate : undefined
    },
  },
  {
    id: 'frankfurter',
    url: 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY',
    parse: (json) => {
      const rate = (json as { rates?: { CNY?: unknown } } | null)?.rates?.CNY
      return typeof rate === 'number' ? rate : undefined
    },
  },
]

const FX_FETCH_TIMEOUT_MS = 5_000

/**
 * Fetch the live USD -> CNY exchange rate from public no-key endpoints with ordered fallback.
 */
export async function fetchLiveUsdToCnyRate(
  fetcher: typeof fetch = globalThis.fetch,
): Promise<LiveExchangeRateResult> {
  const errors: string[] = []
  for (const endpoint of FX_ENDPOINTS) {
    try {
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(FX_FETCH_TIMEOUT_MS)
        : undefined
      const response = await fetcher(endpoint.url, {
        headers: { accept: 'application/json' },
        ...(signal !== undefined ? { signal } : {}),
      })
      if (!response.ok) {
        errors.push(`${endpoint.id}: HTTP ${String(response.status)}`)
        continue
      }
      const payload = await response.json() as unknown
      const rawRate = endpoint.parse(payload)
      if (typeof rawRate !== 'number' || !Number.isFinite(rawRate) || rawRate < 1 || rawRate > 50) {
        errors.push(`${endpoint.id}: invalid CNY rate`)
        continue
      }
      return {
        rate: Math.round(rawRate * 10_000) / 10_000,
        source: endpoint.id,
        fetchedAt: Date.now(),
      }
    } catch (error: unknown) {
      errors.push(`${endpoint.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`Failed to fetch live USD/CNY rate (${errors.join('; ')})`)
}

/**
 * Create the host-side Cost Control & Cache TTL service backed by `<dataRoot>`.
 */
export function createCostControlService(deps: {
  readonly dataRoot: string
  readonly quotaStore?: NativeQuotaStore
  readonly modelInsights: ReturnType<typeof createModelInsightStore>
  readonly ctx?: Context
  readonly homeDir?: string
  readonly ccSwitchHost?: CcSwitchHostLike
  readonly fetcher?: typeof fetch
}): CostControlService {
  const { dataRoot, quotaStore, modelInsights } = deps
  const fxFetcher = deps.fetcher ?? globalThis.fetch
  const ledger = new SpendLedger(dataRoot)
  const ttl = new CacheTtlEstimator(dataRoot)
  const channelResolver = createChannelResolver({
    dataRoot,
    ...(deps.ctx !== undefined ? { ctx: deps.ctx } : {}),
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
    ...(deps.ccSwitchHost !== undefined ? { ccSwitchHost: deps.ccSwitchHost } : {}),
  })
  const listeners = new Set<() => void>()
  const automatedSessions = new Set<string>()
  let settings = readCostControlSettings(dataRoot)
  let cachedInsightsIndex: ReadonlyMap<string, ModelInsight> | undefined
  let loadingInsights: Promise<void> | undefined

  const warmInsights = () => {
    if (cachedInsightsIndex !== undefined || loadingInsights !== undefined) return
    loadingInsights = modelInsights.get()
      .then(snapshot => { cachedInsightsIndex = indexModelInsights(snapshot) })
      .catch(() => undefined)
      .finally(() => { loadingInsights = undefined })
  }
  warmInsights()
  // Warm channel discovery so the first turn already knows active CC Switch providers & multipliers.
  void channelResolver.discover().catch(() => undefined)

  const notify = () => {
    for (const listener of [...listeners]) {
      try { listener() } catch { /* ignore subscriber error */ }
    }
  }

  const offChannelChanged = channelResolver.onChanged(() => {
    void channelResolver.discover({ force: true }).catch(() => undefined)
    notify()
  })

  const recordUsage: CostControlService['recordUsage'] = (args) => {
    const at = args.at ?? Date.now()
    const channel = channelResolver.resolveForRouteSync({
      harness: args.harness,
      provider: args.provider,
      model: args.model,
    })
    const resolvedProvider = channel.channelId
    const { multiplier } = resolveChannelMultiplier(settings, channel)
    const channelPolicy = settings.channels?.[channel.channelKey]?.apiSpend
      ?? settings.harnesses[args.harness]?.apiSpend
    try {
      ledger.record(
        {
          id: args.id,
          at,
          harness: args.harness,
          provider: resolvedProvider,
          model: args.model,
          origin: args.origin,
          usage: args.usage,
        },
        settings,
        cachedInsightsIndex,
        {
          effectiveMultiplier: multiplier,
          ...(channelPolicy !== undefined ? { policyOverride: channelPolicy } : {}),
        },
      )
    } catch {
      // Never break a live turn over accounting storage errors.
    }
    try {
      ttl.observe({
        sessionId: args.sessionId,
        harness: args.harness,
        provider: resolvedProvider,
        model: args.model,
        usage: args.usage,
        at,
      })
    } catch {
      // Never break a live turn over TTL estimation errors.
    }
  }

  const observeSessionEvent: CostControlService['observeSessionEvent'] = (session, event) => {
    const eventType = String(event.type)
    if (eventType === 'compaction/summary' || eventType === 'compaction/end') {
      ttl.markCompaction(session.id)
      return
    }
    if (event.type !== 'assistant/message') return
    const usage = event.data.usage
    if (!usage) return
    warmInsights()
    const source = event.data.message.source
    const { harness, provider } = resolveHarnessAndProvider(source?.provider)
    const model = source?.model?.trim() || 'default'
    const origin: UsageOrigin = automatedSessions.has(session.id)
      ? 'automated'
      : session.header.origin === 'subagent'
        ? 'other'
        : 'user'
    recordUsage({
      id: `${session.id}:${String(event.seq)}`,
      sessionId: session.id,
      harness,
      provider,
      model,
      origin,
      usage,
      at: typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : Date.now(),
    })
  }

  const getSnapshot = async (): Promise<TogetherCostControlSnapshot> => {
    settings = readCostControlSettings(dataRoot)
    const spend = ledger.summary()
    const [discovered, quotas] = await Promise.all([
      channelResolver.discover({ observedProviders: spend.observedProviders }),
      (async () => {
        const out: Partial<Record<HarnessId, NativeQuota>> = {}
        if (quotaStore) {
          await Promise.all(EXTERNAL_HARNESS_IDS.map(async id => {
            const loaded = await quotaStore.slot(id).load().catch(() => undefined)
            if (loaded !== undefined) out[id] = loaded
          }))
        }
        return out
      })(),
    ])
    return buildCostControlSnapshot({
      settings,
      globalSpend: spend.global,
      harnessSpends: spend.byHarness,
      channelSpends: spend.byChannel,
      channelsByHarness: discovered.byHarness,
      ccSwitchConnected: discovered.ccSwitchConnected,
      quotas,
      cacheTtl: ttl.snapshot(),
    })
  }

  const evaluateRouteCost: CostControlService['evaluateRouteCost'] = async (query) => {
    settings = readCostControlSettings(dataRoot)
    const now = Date.now()
    const spend = ledger.summary(now)
    const discovered = await channelResolver.discover({ observedProviders: spend.observedProviders })
    const channel = await channelResolver.resolveForRoute(query, discovered)
    const quota = quotaStore && query.harness !== 'dsh'
      ? await quotaStore.slot(query.harness).load().catch(() => undefined)
      : undefined
    let chSpend = spend.byChannel[channel.channelKey] ?? EMPTY_SPEND_TOTALS
    const legacyKey = makeChannelKey(query.harness, `federated/${query.harness}`)
    const legacySpend = spend.byChannel[legacyKey]
    if (
      SINGLE_CHANNEL_HARNESSES.has(query.harness)
      && (discovered.byHarness[query.harness]?.length ?? 0) === 1
      && legacySpend
      && channel.channelKey !== legacyKey
    ) {
      chSpend = addSpend(chSpend, legacySpend)
    }
    const globalApiEvaluation = evaluateApiSpendPressure(spend.global, settings.globalLimits)
    const status = evaluateChannelStatus({
      channel,
      settings,
      spend: chSpend,
      ...(quota !== undefined ? { quota } : {}),
      globalApiEvaluation,
      now,
    })
    return toRouteCostEvaluation(settings.enabled, status)
  }

  const update = async (patch: CostControlPatch): Promise<TogetherCostControlSnapshot> => {
    settings = readCostControlSettings(dataRoot)
    if (patch.resetSpend !== undefined) {
      ledger.reset(patch.resetSpend)
    }
    if (patch.resetCacheTtl === true) {
      ttl.reset()
    } else if (typeof patch.resetCacheTtl === 'string') {
      ttl.reset(patch.resetCacheTtl)
    }
    let nextSettings = settings
    let settingsChanged = false
    if (
      patch.enabled !== undefined
      || patch.cacheReminderEnabled !== undefined
      || patch.displayCurrency !== undefined
      || patch.usdToCnyRate !== undefined
      || patch.globalLimits !== undefined
      || patch.harnesses !== undefined
      || patch.channels !== undefined
    ) {
      nextSettings = mergeCostControlSettings(nextSettings, patch)
      settingsChanged = true
    }
    if (patch.syncExchangeRate === true) {
      const synced = await fetchLiveUsdToCnyRate(fxFetcher)
      nextSettings = {
        ...nextSettings,
        usdToCnyRate: synced.rate,
        usdToCnyUpdatedAt: synced.fetchedAt,
        usdToCnySource: synced.source,
      }
      settingsChanged = true
    }
    if (settingsChanged) {
      settings = writeCostControlSettings(dataRoot, nextSettings)
    }
    notify()
    return getSnapshot()
  }

  const markAutomatedSession = (sessionId: string) => {
    automatedSessions.add(sessionId)
    if (automatedSessions.size > 2048) {
      const first = automatedSessions.values().next().value
      if (first !== undefined) automatedSessions.delete(first)
    }
  }

  return {
    getSettings: () => settings,
    getSnapshot,
    evaluateRouteCost,
    update,
    onChanged: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getCacheTtl: ({ harness, provider, model }) => {
      const resolved = channelResolver.resolveForRouteSync({
        harness,
        ...(provider !== undefined ? { provider } : {}),
        ...(model !== undefined ? { model } : {}),
      })
      const direct = ttl.estimate(harness, resolved.channelId, model)
      if (direct.totalObserved > 0 || !provider || provider === resolved.channelId) return direct
      return ttl.estimate(harness, provider, model)
    },
    getCacheTtlSnapshot: () => ttl.snapshot(),
    getSessionCacheStatus: (sessionId: string): SessionCacheStatus => {
      const now = Date.now()
      const enabled = settings.cacheReminderEnabled === true
      if (!enabled || !sessionId) return { enabled, now }
      const entry = ttl.getSessionEstimate(sessionId, now)
      if (!entry) return { enabled, now }
      return {
        enabled,
        now,
        session: {
          sessionId: entry.sessionId,
          harness: entry.harness,
          provider: entry.provider,
          model: entry.model,
          lastCallAt: entry.lastCallAt,
          promptTokens: entry.promptTokens,
          lastCacheReadTokens: entry.lastCacheReadTokens,
          estimatedTtlMs: entry.estimate.estimatedTtlMs,
          observedMaxHitMs: entry.estimate.observedMaxHitMs,
          confidence: entry.estimate.confidence,
          status: entry.estimate.status,
          totalObserved: entry.estimate.totalObserved,
          totalHits: entry.estimate.totalHits,
          totalMisses: entry.estimate.totalMisses,
          predictionTotal: entry.estimate.predictionTotal,
          predictionCorrect: entry.estimate.predictionCorrect,
          falseExpired: entry.estimate.falseExpired,
          falseWarm: entry.estimate.falseWarm,
        },
      }
    },
    markAutomatedSession,
    markOrbitSession: markAutomatedSession,
    recordUsage,
    observeSessionEvent,
    dispose: () => {
      offChannelChanged()
      channelResolver.dispose()
      listeners.clear()
      automatedSessions.clear()
      ledger.close()
    },
  }
}
