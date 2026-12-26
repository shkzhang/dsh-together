import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createChannelResolver, type CcSwitchHostLike } from '../src/channel-resolver.ts'
import { createCostControlService, fetchLiveUsdToCnyRate } from '../src/cost-service.ts'
import type { createModelInsightStore } from '../src/model-insight-store.ts'
import type { NativeQuotaStore } from '../src/native-quota-store.ts'
import {
  buildCostControlSnapshot,
  DEFAULT_COST_CONTROL_SETTINGS,
  evaluateApiSpendPressure,
  evaluateOfficialQuotaPressure,
  mergeCostControlSettings,
  readCostControlSettings,
  resolveEffectiveBillingMode,
  writeCostControlSettings,
} from '../src/cost-control.ts'
import type { ModelInsight } from '../src/model-insights.ts'
import type { NativeQuota } from '../src/native-quota.ts'
import { estimateCacheRebuildUsd, estimateTokenCostUsd, resolveTokenPricing, SpendLedger } from '../src/spend-ledger.ts'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'together-cost-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('cost-control settings & billing modes', () => {
  it('defaults to opt-in disabled and persists normalized patches atomically', () => {
    const dir = tempDir()
    expect(readCostControlSettings(dir)).toEqual(DEFAULT_COST_CONTROL_SETTINGS)

    const merged = mergeCostControlSettings(DEFAULT_COST_CONTROL_SETTINGS, {
      enabled: true,
      globalLimits: { dailyUsd: 10, monthlyUsd: 100, hardAction: 'block' },
      harnesses: {
        codex: { billingMode: 'official_quota', officialQuota: { reservePercent: 15, customWindowDays: 20 } },
        claude: { billingMode: 'api_spend', apiSpend: { priceMultiplier: 0.5, limits: { dailyUsd: 5 } } },
      },
    })
    writeCostControlSettings(dir, merged)
    const reloaded = readCostControlSettings(dir)
    expect(reloaded.enabled).toBe(true)
    expect(reloaded.globalLimits).toEqual({ dailyUsd: 10, monthlyUsd: 100, hardAction: 'block' })
    expect(reloaded.harnesses.codex?.officialQuota?.customWindowDays).toBe(20)
    expect(reloaded.harnesses.claude?.apiSpend?.priceMultiplier).toBe(0.5)
  })

  it('auto-detects official quota vs api spend per harness independently', () => {
    const readyQuota: NativeQuota = { status: 'ready', observedAt: 1000, windows: [{ minutes: 300, usedPercent: 20 }] }
    expect(resolveEffectiveBillingMode('codex', undefined, readyQuota)).toBe('official_quota')
    expect(resolveEffectiveBillingMode('claude', undefined, { status: 'unavailable' })).toBe('api_spend')
    expect(resolveEffectiveBillingMode('dsh', undefined, undefined)).toBe('api_spend')
    expect(resolveEffectiveBillingMode('codex', { billingMode: 'api_spend' }, readyQuota)).toBe('api_spend')
    expect(resolveEffectiveBillingMode('claude', { billingMode: 'unlimited' }, readyQuota)).toBe('unlimited')
  })
})

describe('official multi-window quota pressure', () => {
  it('evaluates 5h + 7d + custom 20d windows with burn-rate pacing and reserve floor', () => {
    const now = Date.parse('2026-12-25T12:00:00Z')
    // 20-day custom window with 18 days left (10% elapsed) already 40% used -> 4x burn rate -> high pressure!
    const fastBurn: NativeQuota = {
      status: 'ready',
      observedAt: now,
      windows: [
        { label: '5h', minutes: 300, usedPercent: 10, resetsAt: now + 4 * 3600_000 },
        { label: '20d', usedPercent: 40, resetsAt: now + 18 * 86_400_000 },
      ],
    }
    const evaluated = evaluateOfficialQuotaPressure(fastBurn, { reservePercent: 10, pacing: true, customWindowDays: 20 }, now)
    expect(evaluated.pressure).toBe('high')
    expect(evaluated.penalty).toBeGreaterThanOrEqual(20)
    expect(evaluated.windows[1]?.burnRate).toBeGreaterThan(2)

    // Near-reset relief: 5h window with 25% remaining and only 10 minutes left -> eases pressure
    const nearReset: NativeQuota = {
      status: 'ready',
      observedAt: now,
      windows: [{ label: '5h', minutes: 300, usedPercent: 75, resetsAt: now + 10 * 60_000 }],
    }
    const relieved = evaluateOfficialQuotaPressure(nearReset, { reservePercent: 10, pacing: true }, now)
    expect(relieved.windows[0]?.nearReset).toBe(true)
    expect(relieved.pressure).toBe('low')

    // Reserve floor breach with hardAction=block
    const exhausted: NativeQuota = {
      status: 'ready',
      observedAt: now,
      windows: [{ label: '7d', minutes: 10_080, usedPercent: 97, resetsAt: now + 3 * 86_400_000 }],
    }
    const blocked = evaluateOfficialQuotaPressure(exhausted, { reservePercent: 10, hardAction: 'block' }, now)
    expect(blocked.pressure).toBe('exhausted')
    expect(blocked.budgetBlocked).toBe(true)
  })
})

describe('unified SQLite spend ledger & API spend evaluation', () => {
  it('aggregates user + orbit turns idempotently with multipliers and model overrides', () => {
    const dir = tempDir()
    const ledger = new SpendLedger(dir)
    try {
      const sonnet: ModelInsight = {
        id: 'claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5',
        aliases: [],
        publisher: { en: 'Anthropic', zh: 'Anthropic' },
        summary: { en: 'Sonnet', zh: 'Sonnet' },
        tags: ['tools'],
        price: { input: 3, output: 15 },
        scores: [],
      }
      const insightsIndex = new Map<string, ModelInsight>([['claude-sonnet-4-5', sonnet]])
      const settings = mergeCostControlSettings(DEFAULT_COST_CONTROL_SETTINGS, {
        enabled: true,
        harnesses: {
          claude: {
            billingMode: 'api_spend',
            apiSpend: {
              priceMultiplier: 0.5, // relay 50% discount
              limits: { dailyUsd: 1, monthlyUsd: 10, softWarnRatio: 0.8, hardAction: 'block' },
            },
          },
          dsh: {
            billingMode: 'api_spend',
            apiSpend: {
              modelPrices: { 'custom-relay-model': { input: 2, output: 8, cacheRead: 0.2 } },
            },
          },
        },
      })

      const now = Date.parse('2026-12-25T10:00:00Z')
      const yesterday = now - 24 * 3600_000

      // Normal user conversation on claude (0.5x of $3/M input + $15/M output)
      const r1 = ledger.record({
        id: 'sess-user:1',
        at: now,
        harness: 'claude',
        provider: 'federated/claude',
        model: 'claude-sonnet-4-5',
        origin: 'user',
        usage: { inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 100_000, cacheWriteTokens: 0 },
      }, settings, insightsIndex)
      expect(r1.inserted).toBe(true)
      expect(r1.priced).toBe(true)
      // Base: 0.1*3 + 0.02*15 + 0.1*0.3 = 0.3 + 0.3 + 0.03 = 0.63; *0.5 = 0.315
      expect(r1.costUsd).toBeCloseTo(0.315, 5)

      // Duplicate event id is ignored
      const dup = ledger.record({
        id: 'sess-user:1',
        at: now,
        harness: 'claude',
        provider: 'federated/claude',
        model: 'claude-sonnet-4-5',
        origin: 'user',
        usage: { inputTokens: 100_000, outputTokens: 20_000 },
      }, settings, insightsIndex)
      expect(dup.inserted).toBe(false)

      // Orbit turn on claude pushing today over $1.00 cap
      ledger.record({
        id: 'sess-orbit:1',
        at: now + 1000,
        harness: 'claude',
        provider: 'federated/claude',
        model: 'claude-sonnet-4-5',
        origin: 'orbit',
        usage: { inputTokens: 500_000, outputTokens: 20_000 },
      }, settings, insightsIndex)

      // Yesterday turn on dsh custom override model
      ledger.record({
        id: 'sess-dsh:1',
        at: yesterday,
        harness: 'dsh',
        provider: 'deepseek',
        model: 'custom-relay-model',
        origin: 'user',
        usage: { inputTokens: 500_000, outputTokens: 100_000 },
      }, settings, insightsIndex)

      const sum = ledger.summary(now)
      expect(sum.global.byOrigin.userUsd).toBeGreaterThan(0)
      expect(sum.global.byOrigin.orbitUsd).toBeGreaterThan(0)
      expect(sum.byHarness.claude?.dailyUsd).toBeGreaterThan(1)
      expect(sum.byHarness.dsh?.dailyUsd).toBe(0)
      expect(sum.byHarness.dsh?.monthlyUsd).toBeCloseTo(1.8, 4)

      const apiEval = evaluateApiSpendPressure(sum.byHarness.claude!, settings.harnesses.claude?.apiSpend?.limits)
      expect(apiEval.status).toBe('exhausted')
      expect(apiEval.budgetBlocked).toBe(true)

      const snapshot = buildCostControlSnapshot({
        settings,
        globalSpend: sum.global,
        harnessSpends: sum.byHarness,
        quotas: {},
        cacheTtl: [],
        now,
      })
      expect(snapshot.harnesses.claude.budgetBlocked).toBe(true)
      expect(snapshot.harnesses.dsh.budgetBlocked).toBe(false)

      // Pricing helper sanity
      const p = resolveTokenPricing({ harness: 'claude', provider: 'federated/claude', model: 'claude-sonnet-4-5', policy: settings.harnesses.claude?.apiSpend, insightsIndex })
      expect(estimateTokenCostUsd({ inputTokens: 1_000_000, outputTokens: 0 }, p)).toBeCloseTo(1.5, 4)
      expect(estimateCacheRebuildUsd(100_000, p)).toBeCloseTo(0.135, 4)
    } finally {
      ledger.close()
    }
  })

  it('resolves gateway prefixes, variant suffixes, free aliases, and built-in fallback prices', () => {
    const glm: ModelInsight = {
      id: 'zhipuai/glm-5.3-flash',
      name: 'GLM 5.3 Flash',
      aliases: ['glm-5.3-flash'],
      publisher: { en: 'Zhipu', zh: '智谱' },
      summary: { en: 'GLM', zh: 'GLM' },
      tags: ['tools'],
      price: { input: 0.15, output: 0.5 },
      scores: [],
    }
    const qwen: ModelInsight = {
      id: 'alibaba/qwen4-35b-a3b',
      name: 'Qwen4 35B A3B',
      aliases: ['qwen4-35b-a3b'],
      publisher: { en: 'Alibaba', zh: '阿里' },
      summary: { en: 'Qwen', zh: 'Qwen' },
      tags: ['tools'],
      price: { input: 0.06, output: 0.36 },
      scores: [],
    }
    const insightsIndex = new Map<string, ModelInsight>([
      ['zhipuai/glm-5.3-flash', glm],
      ['glm-5.3-flash', glm],
      ['alibaba/qwen4-35b-a3b', qwen],
      ['qwen4-35b-a3b', qwen],
    ])

    // Gateway prefix stripped -> matches glm-5.3-flash
    const pGlm = resolveTokenPricing({
      harness: 'zcode',
      provider: 'federated/zcode',
      model: 'bigmodel-coding-plan/GLM-5.3-Flash',
      insightsIndex,
    })
    expect(pGlm.priced).toBe(true)
    expect(pGlm.input).toBeCloseTo(0.15, 5)
    expect(pGlm.output).toBeCloseTo(0.5, 5)

    // Relay variant suffix `-ultra` stripped -> matches qwen4-35b-a3b
    const pQwen = resolveTokenPricing({
      harness: 'dsh',
      provider: 'sub2api',
      model: 'qwen4-35b-a3b-ultra',
      insightsIndex,
    })
    expect(pQwen.priced).toBe(true)
    expect(pQwen.input).toBeCloseTo(0.06, 5)
    expect(pQwen.output).toBeCloseTo(0.36, 5)

    // Built-in fallback when model-insights omits DeepSeek prices
    const pDeepSeek = resolveTokenPricing({
      harness: 'dsh',
      provider: 'sub2api',
      model: 'deepseek-v4.1-flash-fast',
      insightsIndex,
    })
    expect(pDeepSeek.priced).toBe(true)
    expect(pDeepSeek.input).toBeGreaterThan(0)
    expect(pDeepSeek.output).toBeGreaterThan(0)

    // Free-tier model priced as $0 without counting as unpriced
    const pFree = resolveTokenPricing({
      harness: 'opencode',
      provider: 'federated/opencode',
      model: 'opencode/deepseek-v4.1-flash-free',
      insightsIndex,
    })
    expect(pFree.priced).toBe(true)
    expect(pFree.input).toBe(0)
    expect(pFree.output).toBe(0)
  })
})

describe('channel-level billing, native fallback, ccSwitchHost multipliers, and route evaluation', () => {
  function fakeModelInsights(): ReturnType<typeof createModelInsightStore> {
    return {
      get: async () => ({
        version: 1,
        generatedAt: Date.now(),
        models: [
          {
            id: 'gpt-5',
            name: 'GPT-5',
            aliases: [],
            publisher: { en: 'OpenAI', zh: 'OpenAI' },
            summary: { en: 'GPT-5', zh: 'GPT-5' },
            tags: ['tools'],
            price: { input: 2, output: 10 },
            scores: [],
          },
          {
            id: 'glm-5.3',
            name: 'GLM 5.3',
            aliases: [],
            publisher: { en: 'Zhipu', zh: '智谱' },
            summary: { en: 'GLM', zh: 'GLM' },
            tags: ['tools'],
            price: { input: 1, output: 4 },
            scores: [],
          },
        ],
      }),
    } as unknown as ReturnType<typeof createModelInsightStore>
  }

  function fakeQuotaStore(quotas: Partial<Record<string, NativeQuota>>): NativeQuotaStore {
    return {
      slot: (id: string) => ({
        load: async () => quotas[id],
      }),
    } as unknown as NativeQuotaStore
  }

  it('prevents official quota attachment when Codex/AGY use third-party relays (without cc-switch)', async () => {
    const dataRoot = tempDir()
    const homeDir = tempDir()
    // Codex has custom provider in ~/.codex/config.toml
    mkdirSync(join(homeDir, '.codex'), { recursive: true })
    writeFileSync(
      join(homeDir, '.codex', 'config.toml'),
      'model_provider = "custom"\n[model_providers.custom]\nbase_url = "https://api.relay.example/v1"\n',
    )
    // Antigravity has custom gateway enabled in ~/.gemini/config/config.json
    mkdirSync(join(homeDir, '.gemini', 'config'), { recursive: true })
    writeFileSync(
      join(homeDir, '.gemini', 'config', 'config.json'),
      JSON.stringify({ gateway: { enabled: true, url: 'https://gw.relay.example' } }),
    )
    // ZCode mixes official Bigmodel plan + custom Sub2API
    mkdirSync(join(dataRoot, 'model-catalogs'), { recursive: true })
    writeFileSync(
      join(dataRoot, 'zcode-provider-config.json'),
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: {
            providerRules: [
              { providerId: 'sub2api-uuid', providerName: 'Sub2API', config: {} },
              { providerId: 'dsh-plan-bigmodel-coding-plan', providerName: 'Bigmodel Coding Plan', config: {} },
            ],
          },
        },
      }),
    )
    writeFileSync(
      join(dataRoot, 'model-catalogs', 'zcode.json'),
      JSON.stringify({
        models: [
          { id: 'sub2api/glm-5.3', providerId: 'sub2api-uuid', name: 'glm-5.3' },
          { id: 'bigmodel-coding-plan/GLM-5.4', providerId: 'dsh-plan-bigmodel-coding-plan', name: 'GLM-5.4' },
        ],
      }),
    )

    const readyQuota: NativeQuota = {
      status: 'ready',
      observedAt: Date.now(),
      windows: [{ label: '5h', minutes: 300, usedPercent: 15, resetsAt: Date.now() + 3 * 3600_000 }],
    }
    const service = createCostControlService({
      dataRoot,
      homeDir,
      quotaStore: fakeQuotaStore({ codex: readyQuota, antigravity: readyQuota, zcode: readyQuota }),
      modelInsights: fakeModelInsights(),
    })
    try {
      const snap = await service.getSnapshot()
      expect(snap.ccSwitchConnected).toBe(false)

      // Codex & AGY MUST NOT inherit official_quota despite ready native-quota.json
      expect(snap.harnesses.codex.activeChannel?.isOfficial).toBe(false)
      expect(snap.harnesses.codex.activeChannel?.source).toBe('native-config')
      expect(snap.harnesses.codex.effectiveMode).toBe('api_spend')
      expect(snap.harnesses.codex.officialQuota).toBeUndefined()

      expect(snap.harnesses.antigravity.activeChannel?.isOfficial).toBe(false)
      expect(snap.harnesses.antigravity.effectiveMode).toBe('api_spend')
      expect(snap.harnesses.antigravity.officialQuota).toBeUndefined()

      // ZCode separates official Bigmodel Coding Plan (official_quota) from Sub2API (api_spend)
      const zcodeChannels = snap.harnesses.zcode.channels ?? []
      expect(zcodeChannels.length).toBe(2)
      const officialRoute = await service.evaluateRouteCost({ harness: 'zcode', model: 'bigmodel-coding-plan/GLM-5.4' })
      const relayRoute = await service.evaluateRouteCost({ harness: 'zcode', model: 'sub2api/glm-5.3' })
      expect(officialRoute.isOfficial).toBe(true)
      expect(officialRoute.effectiveMode).toBe('official_quota')
      expect(relayRoute.isOfficial).toBe(false)
      expect(relayRoute.effectiveMode).toBe('api_spend')
    } finally {
      service.dispose()
    }
  })

  it('reads billingMultiplier from optional ccSwitchHost and lets Together channel override take precedence', async () => {
    const dataRoot = tempDir()
    const homeDir = tempDir()
    const listeners = new Set<() => void>()
    const ccSwitchHost: CcSwitchHostLike = {
      getChannels: async () => ({
        fetchedAt: Date.now(),
        apps: {
          codex: {
            app: 'codex',
            additive: false,
            mode: 'direct',
            activeId: 'ibrain-codex',
            channels: [
              {
                id: 'ibrain-codex',
                name: 'iBrainAPI',
                active: true,
                isOfficial: false,
                billingMultiplier: 0.5,
                limitDailyUsd: 10,
              },
            ],
          },
        },
      }),
      onChanged: (fn) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
    }

    const resolver = createChannelResolver({ dataRoot, homeDir, ccSwitchHost })
    const discovered = await resolver.discover({ force: true })
    expect(discovered.ccSwitchConnected).toBe(true)
    expect(discovered.byHarness.codex[0]?.billingMultiplier).toBe(0.5)
    resolver.dispose()

    const service = createCostControlService({
      dataRoot,
      homeDir,
      modelInsights: fakeModelInsights(),
      ccSwitchHost,
    })
    try {
      // Wait for initial async discovery + insights warming
      const initial = await service.getSnapshot()
      expect(initial.ccSwitchConnected).toBe(true)
      expect(initial.harnesses.codex.activeChannel?.label).toBe('iBrainAPI')
      expect(initial.harnesses.codex.activeChannel?.effectiveMultiplier).toBe(0.5)
      expect(initial.harnesses.codex.activeChannel?.multiplierSource).toBe('cc-switch')

      // Record spend -> automatically uses 0.5x from CC Switch ($2/M input * 1M * 0.5 = $1.00)
      service.recordUsage({
        id: 'turn-1',
        sessionId: 'sess-1',
        harness: 'codex',
        provider: 'federated/codex',
        model: 'gpt-5',
        origin: 'user',
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
      })
      const afterSpend = await service.getSnapshot()
      expect(afterSpend.harnesses.codex.spend.totalUsd).toBeCloseTo(1.0, 4)

      // Together channel override beats CC Switch multiplier
      const overridden = await service.update({
        channels: {
          'codex::ibrain-codex': {
            billingMode: 'api_spend',
            apiSpend: { priceMultiplier: 0.25, limits: { dailyUsd: 0.5, hardAction: 'block' } },
          },
        },
      })
      expect(overridden.harnesses.codex.activeChannel?.effectiveMultiplier).toBe(0.25)
      expect(overridden.harnesses.codex.activeChannel?.multiplierSource).toBe('together')
      expect(overridden.harnesses.codex.activeChannel?.budgetBlocked).toBe(true)

      const routeEval = await service.evaluateRouteCost({ harness: 'codex', model: 'gpt-5' })
      expect(routeEval.channelLabel).toBe('iBrainAPI')
      expect(routeEval.effectiveMultiplier).toBe(0.25)
      expect(routeEval.budgetBlocked).toBe(true)
    } finally {
      service.dispose()
    }
  })

  it('persists displayCurrency & manual usdToCnyRate and syncs live FX rate with ordered fallback', async () => {
    const dataRoot = tempDir()
    const homeDir = tempDir()
    const calls: string[] = []
    const fallbackFetcher = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push(url)
      if (url.includes('jsdelivr')) {
        return new Response('upstream timeout', { status: 503 })
      }
      if (url.includes('open.er-api.com')) {
        return new Response(JSON.stringify({ rates: { CNY: 6.723456 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch

    const synced = await fetchLiveUsdToCnyRate(fallbackFetcher)
    expect(synced.rate).toBe(6.7235)
    expect(synced.source).toBe('open-er-api')
    expect(calls).toHaveLength(2)

    const failingFetcher = (async () => new Response('down', { status: 502 })) as typeof fetch
    await expect(fetchLiveUsdToCnyRate(failingFetcher)).rejects.toThrow(/Failed to fetch live USD\/CNY rate/)

    const service = createCostControlService({
      dataRoot,
      homeDir,
      modelInsights: fakeModelInsights(),
      fetcher: fallbackFetcher,
    })
    try {
      const manual = await service.update({ displayCurrency: 'CNY', usdToCnyRate: 7.35 })
      expect(manual.settings.displayCurrency).toBe('CNY')
      expect(manual.settings.usdToCnyRate).toBe(7.35)
      expect(manual.settings.usdToCnySource).toBe('manual')
      expect(readCostControlSettings(dataRoot).usdToCnyRate).toBe(7.35)

      const live = await service.update({ syncExchangeRate: true })
      expect(live.settings.displayCurrency).toBe('CNY')
      expect(live.settings.usdToCnyRate).toBe(6.7235)
      expect(live.settings.usdToCnySource).toBe('open-er-api')
      expect(typeof live.settings.usdToCnyUpdatedAt).toBe('number')

      const resetAuto = await service.update({ displayCurrency: 'auto', usdToCnyRate: null })
      expect(resetAuto.settings.displayCurrency).toBeUndefined()
      expect(resetAuto.settings.usdToCnyRate).toBeUndefined()
      expect(resetAuto.settings.usdToCnySource).toBeUndefined()
    } finally {
      service.dispose()
    }
  })
})
