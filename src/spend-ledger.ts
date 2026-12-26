/**
 * Unified SQLite spend & token accounting across interactive DSH/Together sessions
 * and automated/extension turns invoked via Together host APIs.
 * @module dsh-together/spend-ledger
 */
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { HarnessId } from './contracts.ts'
import { makeChannelKey } from './channel-resolver.ts'
import {
  EMPTY_SPEND_TOTALS,
  type ApiSpendPolicy,
  type CostControlSettings,
  type ModelPriceOverride,
  type SpendTotals,
} from './cost-control.ts'
import type { ModelInsight } from './model-insights.ts'
import { matchModelInsight } from './model-insights.ts'

/** Origin tag distinguishing interactive sessions from automated/extension sessions. */
export type UsageOrigin = 'user' | 'automated' | 'orbit' | 'other'

/** One billable assistant model call recorded in the unified ledger. */
export interface UsageRecordInput {
  /** Idempotency key, e.g. `${sessionId}:${seq}` or `${turnId}:${step}`. */
  readonly id: string
  readonly at: number
  readonly harness: HarnessId
  readonly provider: string
  readonly model: string
  readonly origin: UsageOrigin
  readonly usage: TokenUsage
}

/** Resolved effective token pricing (USD per 1M tokens) after multiplier. */
export interface ResolvedTokenPricing {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly priced: boolean
}

function defaultCacheWriteMultiplier(harness: HarnessId, provider: string, model: string): number {
  const lower = `${harness} ${provider} ${model}`.toLowerCase()
  return lower.includes('claude') || lower.includes('anthropic') ? 1.25 : 1.0
}

/**
 * Fallback publisher list prices (USD / 1M tokens) used only when neither a user
 * override (`policy.modelPrices`) nor the live `model-insights` snapshot carries
 * a price for the model.
 */
const BUILTIN_REFERENCE_PRICES: Readonly<Record<string, ModelPriceOverride>> = {
  // DeepSeek official API pricing
  'deepseek-chat': { input: 0.28, output: 0.42, cacheRead: 0.028 },
  'deepseek-reasoner': { input: 0.28, output: 0.42, cacheRead: 0.028 },
  'deepseek-v3': { input: 0.28, output: 0.42, cacheRead: 0.028 },
  'deepseek-v3.1': { input: 0.28, output: 0.42, cacheRead: 0.028 },
  'deepseek-v3.2': { input: 0.28, output: 0.42, cacheRead: 0.028 },
  'deepseek-r1': { input: 0.55, output: 2.19, cacheRead: 0.14 },
  'deepseek-v4-flash': { input: 0.14, output: 0.28, cacheRead: 0.014 },
  'deepseek-v4.1-flash': { input: 0.14, output: 0.28, cacheRead: 0.014 },
  // OpenAI models frequently missing prices in model-insights snapshots
  'gpt-5': { input: 1.25, output: 10.0, cacheRead: 0.125 },
  'gpt-5-mini': { input: 0.25, output: 2.0, cacheRead: 0.025 },
  'gpt-5-nano': { input: 0.05, output: 0.4, cacheRead: 0.005 },
  'gpt-5-codex': { input: 1.25, output: 10.0, cacheRead: 0.125 },
  'gpt-5.1-codex': { input: 1.25, output: 10.0, cacheRead: 0.125 },
  'gpt-5.1-codex-max': { input: 1.25, output: 10.0, cacheRead: 0.125 },
  'gpt-5.1-codex-mini': { input: 0.25, output: 2.0, cacheRead: 0.025 },
  'gpt-5.2-codex': { input: 1.75, output: 14.0, cacheRead: 0.175 },
  'gpt-4.1': { input: 2.0, output: 8.0, cacheRead: 0.5 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1 },
  'gpt-4.1-nano': { input: 0.1, output: 0.4, cacheRead: 0.025 },
  'o3': { input: 2.0, output: 8.0, cacheRead: 0.5 },
  'o4-mini': { input: 1.1, output: 4.4, cacheRead: 0.275 },
  // Anthropic models whose un-dated aliases may miss the snapshot
  'claude-sonnet-4': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4-5': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4-6': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-opus-4-5': { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-6': { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-haiku-4-5': { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
  // Moonshot Kimi
  'kimi-k2': { input: 0.6, output: 2.5, cacheRead: 0.15 },
  'kimi-k2.5': { input: 0.6, output: 2.5, cacheRead: 0.15 },
}

const VARIANT_SUFFIX_RE = /-(?:ultra|fast|thinking|minimal|low|medium|high|xhigh|max|preview|latest|exp|beta|terminus|\d{8}|\d{4}|\d{2}-\d{2})$/iu
const FREE_MODEL_SUFFIX_RE = /(?:^|[-:/])free$/iu

function pricingCandidates(model: string): readonly string[] {
  const raw = model.trim()
  if (!raw) return []
  const seen = new Set<string>()
  const out: string[] = []
  const push = (value: string) => {
    const trimmed = value.trim()
    if (!trimmed) return
    const k = trimmed.toLowerCase()
    if (seen.has(k)) return
    seen.add(k)
    out.push(trimmed)
  }

  // Strip Cursor-style parameter brackets, e.g. `gpt-5.3-codex[reasoning_effort=high]`
  const unbracketed = raw.replace(/\[[^\]]*\]$/u, '').trim()
  const baseForms = [raw]
  if (unbracketed && unbracketed !== raw) baseForms.push(unbracketed)
  for (const form of [...baseForms]) {
    // Strip gateway / coding-plan prefixes, e.g. `bigmodel-coding-plan/GLM-5.3-Flash`
    const slash = form.lastIndexOf('/')
    if (slash >= 0 && slash < form.length - 1) {
      baseForms.push(form.slice(slash + 1))
    }
  }

  for (const form of baseForms) {
    push(form)
    let cur = form
    for (let i = 0; i < 3; i += 1) {
      const stripped = cur.replace(VARIANT_SUFFIX_RE, '')
      if (!stripped || stripped === cur) break
      push(stripped)
      cur = stripped
    }
  }
  return out
}

function findOverride(
  overrides: Readonly<Record<string, ModelPriceOverride>> | undefined,
  candidates: readonly string[],
): ModelPriceOverride | undefined {
  if (!overrides) return undefined
  for (const candidate of candidates) {
    if (overrides[candidate] !== undefined) return overrides[candidate]
    const lower = candidate.toLowerCase()
    for (const [key, value] of Object.entries(overrides)) {
      if (key.trim().toLowerCase() === lower) return value
    }
  }
  return undefined
}

/**
 * Resolve effective per-million-token USD pricing for a `(harness, provider, model)` call.
 */
export function resolveTokenPricing(args: {
  readonly harness: HarnessId
  readonly provider: string
  readonly model: string
  readonly policy?: ApiSpendPolicy
  readonly insightsIndex?: ReadonlyMap<string, ModelInsight>
}): ResolvedTokenPricing {
  const multiplier = args.policy?.priceMultiplier ?? 1
  const cacheReadMult = args.policy?.cacheReadMultiplier ?? 0.1
  const cacheWriteMult = args.policy?.cacheWriteMultiplier
    ?? defaultCacheWriteMultiplier(args.harness, args.provider, args.model)
  const candidates = pricingCandidates(args.model)

  const override = findOverride(args.policy?.modelPrices, candidates)
  if (override !== undefined) {
    return {
      input: override.input * multiplier,
      output: override.output * multiplier,
      cacheRead: (override.cacheRead ?? override.input * cacheReadMult) * multiplier,
      cacheWrite: (override.cacheWrite ?? override.input * cacheWriteMult) * multiplier,
      priced: true,
    }
  }

  // Free-tier gateway aliases (e.g. `opencode/deepseek-v4.1-flash-free`, `*:free`)
  if (FREE_MODEL_SUFFIX_RE.test(args.model.trim().replace(/\[[^\]]*\]$/u, ''))) {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, priced: true }
  }

  if (args.insightsIndex) {
    for (const candidate of candidates) {
      const insight = matchModelInsight(args.insightsIndex, { id: candidate })
      if (insight?.price !== undefined) {
        return {
          input: insight.price.input * multiplier,
          output: insight.price.output * multiplier,
          cacheRead: insight.price.input * cacheReadMult * multiplier,
          cacheWrite: insight.price.input * cacheWriteMult * multiplier,
          priced: true,
        }
      }
    }
  }

  for (const candidate of candidates) {
    const normalized = candidate.normalize('NFKC').trim().toLowerCase().replace(/[\s_]+/gu, '-')
    const ref = BUILTIN_REFERENCE_PRICES[normalized]
    if (ref !== undefined) {
      return {
        input: ref.input * multiplier,
        output: ref.output * multiplier,
        cacheRead: (ref.cacheRead ?? ref.input * cacheReadMult) * multiplier,
        cacheWrite: (ref.cacheWrite ?? ref.input * cacheWriteMult) * multiplier,
        priced: true,
      }
    }
  }

  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, priced: false }
}

/** Compute USD cost from disjoint `TokenUsage` buckets and resolved pricing. */
export function estimateTokenCostUsd(usage: TokenUsage, pricing: ResolvedTokenPricing): number {
  if (!pricing.priced) return 0
  const input = Math.max(0, usage.inputTokens)
  const output = Math.max(0, usage.outputTokens)
  const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0)
  const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0)
  return (
    input * pricing.input
    + output * pricing.output
    + cacheRead * pricing.cacheRead
    + cacheWrite * pricing.cacheWrite
  ) / 1_000_000
}

/** Estimate USD cost to rebuild a prompt cache of `promptTokens` if it expires (delta between uncached vs cached read). */
export function estimateCacheRebuildUsd(promptTokens: number, pricing: ResolvedTokenPricing): number {
  if (!pricing.priced || promptTokens <= 0) return 0
  const deltaPerMillion = Math.max(0, pricing.input - pricing.cacheRead)
  return (promptTokens * deltaPerMillion) / 1_000_000
}

function localDayKey(at: number): string {
  const d = new Date(at)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function localMonthKey(at: number): string {
  const d = new Date(at)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

function usageTotalTokens(usage: TokenUsage): number {
  return Math.max(0, usage.inputTokens)
    + Math.max(0, usage.outputTokens)
    + Math.max(0, usage.cacheReadTokens ?? 0)
    + Math.max(0, usage.cacheWriteTokens ?? 0)
}

interface SummaryRow {
  harness: string
  provider: string
  origin: string
  day: string
  month: string
  cost_usd: number
  tokens: number
  unpriced_tokens: number
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

/**
 * Persistent SQLite ledger storing every observed model call across DSH, Together, and host API callers.
 */
export class SpendLedger {
  private db: DatabaseSync | undefined
  private readonly path: string

  constructor(private readonly directory: string) {
    this.path = join(directory, 'spend.v1.sqlite')
  }

  private open(): DatabaseSync {
    if (this.db) return this.db
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const db = new DatabaseSync(this.path)
    try {
      try { chmodSync(this.path, 0o600) } catch { /* ignore */ }
      db.exec(`
        CREATE TABLE IF NOT EXISTS usage_events(
          id TEXT PRIMARY KEY,
          at INTEGER NOT NULL,
          day TEXT NOT NULL,
          month TEXT NOT NULL,
          harness TEXT NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          origin TEXT NOT NULL,
          input_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          cache_read_tokens INTEGER NOT NULL,
          cache_write_tokens INTEGER NOT NULL,
          cost_usd REAL NOT NULL,
          priced INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS usage_day_idx ON usage_events(day);
        CREATE INDEX IF NOT EXISTS usage_month_idx ON usage_events(month);
        CREATE INDEX IF NOT EXISTS usage_harness_idx ON usage_events(harness, day);
      `)
      this.db = db
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }

  /**
   * Idempotently record one assistant call's token usage and calculated USD spend.
   * Returns `{ inserted, costUsd, priced }`.
   */
  record(
    input: UsageRecordInput,
    settings: CostControlSettings,
    insightsIndex?: ReadonlyMap<string, ModelInsight>,
    options?: {
      readonly effectiveMultiplier?: number
      readonly policyOverride?: ApiSpendPolicy
    },
  ): { readonly inserted: boolean; readonly costUsd: number; readonly priced: boolean } {
    const total = usageTotalTokens(input.usage)
    if (total <= 0) return { inserted: false, costUsd: 0, priced: false }

    const chKey = makeChannelKey(input.harness, input.provider)
    const basePolicy = options?.policyOverride
      ?? settings.channels?.[chKey]?.apiSpend
      ?? settings.harnesses[input.harness]?.apiSpend
    const policy: ApiSpendPolicy | undefined = options?.effectiveMultiplier !== undefined
      ? { ...(basePolicy ?? {}), priceMultiplier: options.effectiveMultiplier }
      : basePolicy
    const pricing = resolveTokenPricing({
      harness: input.harness,
      provider: input.provider,
      model: input.model,
      ...(policy !== undefined ? { policy } : {}),
      ...(insightsIndex !== undefined ? { insightsIndex } : {}),
    })
    const costUsd = roundUsd(estimateTokenCostUsd(input.usage, pricing))
    const db = this.open()
    const res = db.prepare(`
      INSERT OR IGNORE INTO usage_events(
        id, at, day, month, harness, provider, model, origin,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        cost_usd, priced
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      Math.trunc(input.at),
      localDayKey(input.at),
      localMonthKey(input.at),
      input.harness,
      input.provider,
      input.model,
      input.origin,
      Math.max(0, Math.trunc(input.usage.inputTokens)),
      Math.max(0, Math.trunc(input.usage.outputTokens)),
      Math.max(0, Math.trunc(input.usage.cacheReadTokens ?? 0)),
      Math.max(0, Math.trunc(input.usage.cacheWriteTokens ?? 0)),
      costUsd,
      pricing.priced ? 1 : 0,
    )
    return {
      inserted: Number(res.changes) > 0,
      costUsd,
      priced: pricing.priced,
    }
  }

  /**
   * Aggregate daily, monthly, and all-time spend/token totals globally, per Harness, and per Channel.
   */
  summary(now = Date.now()): {
    readonly global: SpendTotals
    readonly byHarness: Partial<Record<HarnessId, SpendTotals>>
    readonly byChannel: Record<string, SpendTotals>
    readonly observedProviders: Partial<Record<HarnessId, readonly string[]>>
  } {
    if (!this.db && !existsSync(this.path)) {
      return { global: EMPTY_SPEND_TOTALS, byHarness: {}, byChannel: {}, observedProviders: {} }
    }
    const db = this.open()
    const today = localDayKey(now)
    const thisMonth = localMonthKey(now)
    const rows = db.prepare(`
      SELECT
        harness,
        provider,
        origin,
        day,
        month,
        SUM(cost_usd) AS cost_usd,
        SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens) AS tokens,
        SUM(CASE WHEN priced = 0 THEN input_tokens + output_tokens + cache_read_tokens + cache_write_tokens ELSE 0 END) AS unpriced_tokens
      FROM usage_events
      GROUP BY harness, provider, origin, day, month
    `).all() as unknown as SummaryRow[]

    interface MutableTotals {
      dailyUsd: number
      monthlyUsd: number
      totalUsd: number
      dailyTokens: number
      monthlyTokens: number
      totalTokens: number
      unpricedTokens: number
      userUsd: number
      automatedUsd: number
      otherUsd: number
    }

    const blank = (): MutableTotals => ({
      dailyUsd: 0,
      monthlyUsd: 0,
      totalUsd: 0,
      dailyTokens: 0,
      monthlyTokens: 0,
      totalTokens: 0,
      unpricedTokens: 0,
      userUsd: 0,
      automatedUsd: 0,
      otherUsd: 0,
    })

    const global = blank()
    const map = new Map<string, MutableTotals>()
    const channelMap = new Map<string, MutableTotals>()
    const provByHarness = new Map<string, Set<string>>()

    const add = (target: MutableTotals, row: SummaryRow) => {
      const cost = Number(row.cost_usd) || 0
      const tokens = Number(row.tokens) || 0
      const unpriced = Number(row.unpriced_tokens) || 0
      target.totalUsd += cost
      target.totalTokens += tokens
      target.unpricedTokens += unpriced
      if (row.month === thisMonth) {
        target.monthlyUsd += cost
        target.monthlyTokens += tokens
      }
      if (row.day === today) {
        target.dailyUsd += cost
        target.dailyTokens += tokens
      }
      if (row.origin === 'user') target.userUsd += cost
      else if (row.origin === 'automated' || row.origin === 'orbit') target.automatedUsd += cost
      else target.otherUsd += cost
    }

    for (const row of rows) {
      add(global, row)
      let entry = map.get(row.harness)
      if (!entry) {
        entry = blank()
        map.set(row.harness, entry)
      }
      add(entry, row)

      const chKey = makeChannelKey(row.harness as HarnessId, row.provider)
      let chEntry = channelMap.get(chKey)
      if (!chEntry) {
        chEntry = blank()
        channelMap.set(chKey, chEntry)
      }
      add(chEntry, row)

      let provSet = provByHarness.get(row.harness)
      if (!provSet) {
        provSet = new Set<string>()
        provByHarness.set(row.harness, provSet)
      }
      if (row.provider) provSet.add(row.provider)
    }

    const finalize = (m: MutableTotals): SpendTotals => {
      const automatedUsd = roundUsd(m.automatedUsd)
      return {
        dailyUsd: roundUsd(m.dailyUsd),
        monthlyUsd: roundUsd(m.monthlyUsd),
        totalUsd: roundUsd(m.totalUsd),
        dailyTokens: Math.trunc(m.dailyTokens),
        monthlyTokens: Math.trunc(m.monthlyTokens),
        totalTokens: Math.trunc(m.totalTokens),
        unpricedTokens: Math.trunc(m.unpricedTokens),
        byOrigin: {
          userUsd: roundUsd(m.userUsd),
          automatedUsd,
          orbitUsd: automatedUsd,
          otherUsd: roundUsd(m.otherUsd),
        },
      }
    }

    const byHarness: Partial<Record<HarnessId, SpendTotals>> = {}
    for (const [harness, entry] of map) {
      byHarness[harness as HarnessId] = finalize(entry)
    }
    const byChannel: Record<string, SpendTotals> = {}
    for (const [chKey, entry] of channelMap) {
      byChannel[chKey] = finalize(entry)
    }
    const observedProviders: Partial<Record<HarnessId, readonly string[]>> = {}
    for (const [harness, set] of provByHarness) {
      observedProviders[harness as HarnessId] = [...set]
    }
    return { global: finalize(global), byHarness, byChannel, observedProviders }
  }

  /** Clear recorded spend rows for a given scope (`all`, `today`, `month`, or one Harness). */
  reset(scope: 'all' | 'today' | 'month' | HarnessId = 'all', now = Date.now()): void {
    if (!this.db && !existsSync(this.path)) return
    const db = this.open()
    if (scope === 'all') {
      db.exec('DELETE FROM usage_events')
    } else if (scope === 'today') {
      db.prepare('DELETE FROM usage_events WHERE day = ?').run(localDayKey(now))
    } else if (scope === 'month') {
      db.prepare('DELETE FROM usage_events WHERE month = ?').run(localMonthKey(now))
    } else {
      db.prepare('DELETE FROM usage_events WHERE harness = ?').run(scope)
    }
  }

  close(): void {
    this.db?.close()
    this.db = undefined
  }
}
