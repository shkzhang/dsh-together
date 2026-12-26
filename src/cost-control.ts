/**
 * Opt-in cost control settings, per-Harness billing policy, official multi-window quota
 * pressure evaluation, and API spend budget evaluation.
 * @module dsh-together/cost-control
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { HarnessId } from './contracts.ts'
import type { ChannelDescriptor, ChannelSource } from './channel-resolver.ts'
import { makeChannelKey, SINGLE_CHANNEL_HARNESSES } from './channel-resolver.ts'
import { HARNESS_IDS } from './harness-ids.ts'
import { COST_CONTROL_ROUTE, DEFAULT_USD_TO_CNY_RATE } from './invocations.ts'
import type { NativeQuota, NativeQuotaWindow } from './native-quota.ts'

export { COST_CONTROL_ROUTE, DEFAULT_USD_TO_CNY_RATE }

/** How a Harness's cost is managed when cost control is enabled. */
export type BillingMode = 'auto' | 'official_quota' | 'api_spend' | 'unlimited'

/** Concrete resolved billing mode after applying `auto` detection. */
export type EffectiveBillingMode = Exclude<BillingMode, 'auto'>

/** Pressure level exposed via Together cost APIs and UI badges. */
export type CostPressure = 'low' | 'medium' | 'high' | 'exhausted'

/** Preferred display currency (`auto` follows UI locale: zh -> CNY, en -> USD). */
export type DisplayCurrency = 'auto' | 'CNY' | 'USD'

/** Spend caps for API / relay billing (or global cap across all Harnesses). */
export interface SpendLimits {
  readonly dailyUsd?: number
  readonly monthlyUsd?: number
  readonly totalUsd?: number
  /** Ratio in (0, 1] at which budget status escalates to warning pressure (default 0.8). */
  readonly softWarnRatio?: number
  /** What happens at >= 100% of a configured limit (default 'downgrade'). */
  readonly hardAction?: 'downgrade' | 'block'
}

/** Policy knobs for official subscription quota windows (5h / 7d / 20d / month). */
export interface OfficialQuotaPolicy {
  /** Minimum remaining % to preserve before escalating to high/exhausted pressure (default 10). */
  readonly reservePercent?: number
  /** Whether to compare consumption ratio against elapsed window ratio (default true). */
  readonly pacing?: boolean
  /** Optional fallback cycle length in days when a provider reports a window without duration (e.g. 20d). */
  readonly customWindowDays?: number
  /** Whether hitting reserve floor marks the engine as budget-blocked (default 'downgrade'). */
  readonly hardAction?: 'downgrade' | 'block'
}

/** Explicit per-model price override (USD per 1M tokens). */
export interface ModelPriceOverride {
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
}

/** Policy knobs for third-party / relay API billing. */
export interface ApiSpendPolicy {
  /** Billing multiplier applied on top of base model prices (default 1.0, e.g. 0.5 or 2.0 for relays). */
  readonly priceMultiplier?: number
  /** Multiplier for cache read tokens relative to input price (default 0.1). */
  readonly cacheReadMultiplier?: number
  /** Multiplier for cache write tokens relative to input price (default 1.25 for claude, 1.0 otherwise). */
  readonly cacheWriteMultiplier?: number
  /** Optional explicit USD/1M token overrides keyed by model id. */
  readonly modelPrices?: Readonly<Record<string, ModelPriceOverride>>
  readonly limits?: SpendLimits
}

/** Per-Harness billing configuration. */
export interface HarnessCostPolicy {
  readonly billingMode: BillingMode
  readonly officialQuota?: OfficialQuotaPolicy
  readonly apiSpend?: ApiSpendPolicy
}

/** Persisted cost-control configuration document. */
export interface CostControlSettings {
  readonly version: 1
  readonly enabled: boolean
  /** Opt-in composer dock reminder showing estimated remaining prompt cache lifetime (default false). */
  readonly cacheReminderEnabled?: boolean
  /** Display currency preference (`auto` follows UI locale: zh -> CNY, en -> USD). */
  readonly displayCurrency?: DisplayCurrency
  /** USD -> CNY exchange rate used for CNY display and budget input conversion. */
  readonly usdToCnyRate?: number
  /** Epoch ms when the USD -> CNY exchange rate was last synced or updated. */
  readonly usdToCnyUpdatedAt?: number
  /** Provenance of the configured USD -> CNY rate (e.g. 'jsdelivr', 'open-er-api', 'frankfurter', 'manual'). */
  readonly usdToCnySource?: string
  readonly globalLimits?: SpendLimits
  readonly harnesses: Partial<Record<HarnessId, HarnessCostPolicy>>
  /** Optional per-channel overrides keyed by `${harness}::${channelId}`. */
  readonly channels?: Partial<Record<string, HarnessCostPolicy>>
}

/** Partial update accepted via HTTP API or TogetherHostApi. */
export interface CostControlPatch {
  readonly enabled?: boolean
  readonly cacheReminderEnabled?: boolean
  readonly displayCurrency?: DisplayCurrency
  readonly usdToCnyRate?: number | null
  readonly syncExchangeRate?: boolean
  readonly globalLimits?: SpendLimits | null
  readonly harnesses?: Partial<Record<HarnessId, HarnessCostPolicy | null>>
  readonly channels?: Partial<Record<string, HarnessCostPolicy | null>>
  readonly resetSpend?: 'all' | 'today' | 'month' | HarnessId
  readonly resetCacheTtl?: boolean | string
}

/** Aggregated spend & token totals for a scope (global or single Harness). */
export interface SpendTotals {
  readonly dailyUsd: number
  readonly monthlyUsd: number
  readonly totalUsd: number
  readonly dailyTokens: number
  readonly monthlyTokens: number
  readonly totalTokens: number
  readonly unpricedTokens: number
  readonly byOrigin: {
    readonly userUsd: number
    /** Spend from automated/extension-driven sessions via Together host APIs. */
    readonly automatedUsd: number
    /** Legacy alias of `automatedUsd` preserved for backward compatibility. */
    readonly orbitUsd: number
    readonly otherUsd: number
  }
}

/** Evaluated status of one native quota window. */
export interface OfficialQuotaWindowEvaluation {
  readonly label: string
  readonly usedPercent: number
  readonly remainingPercent: number
  readonly windowMinutes?: number
  readonly resetsAt?: number
  readonly elapsedRatio?: number
  readonly burnRate?: number
  readonly nearReset: boolean
  readonly pressure: CostPressure
}

/** Evaluated quota pressure across all windows of an official subscription. */
export interface OfficialQuotaEvaluation {
  readonly available: boolean
  readonly pressure: CostPressure
  readonly penalty: number
  readonly budgetBlocked: boolean
  readonly summary: string
  readonly windows: readonly OfficialQuotaWindowEvaluation[]
}

/** Evaluated status of API spend against configured USD limits. */
export interface ApiSpendEvaluation {
  readonly status: 'ok' | 'warn' | 'exhausted'
  readonly pressure: CostPressure
  readonly penalty: number
  readonly budgetBlocked: boolean
  readonly maxRatio: number
  readonly dailyRatio?: number
  readonly monthlyRatio?: number
  readonly totalRatio?: number
  readonly summary: string
}

/** Provenance of the effective price multiplier applied to a channel. */
export type MultiplierSource = 'together' | 'cc-switch' | 'default'

/** Live cost status of one resolved provider/channel on a Harness. */
export interface ChannelCostStatus {
  readonly channelKey: string
  readonly harness: HarnessId
  readonly channelId: string
  readonly label: string
  readonly isOfficial: boolean
  readonly source: ChannelSource
  readonly configuredMode: BillingMode
  readonly effectiveMode: EffectiveBillingMode
  readonly effectiveMultiplier: number
  readonly multiplierSource: MultiplierSource
  readonly ccSwitchMultiplier?: number
  readonly spend: SpendTotals
  readonly officialQuota?: OfficialQuotaEvaluation
  readonly apiSpend?: ApiSpendEvaluation
  readonly pressure: CostPressure
  readonly penalty: number
  readonly budgetBlocked: boolean
  readonly summary: string
}

/** Abstract route-level cost evaluation returned to companion orchestrators (e.g. Orbit). */
export interface RouteCostEvaluation {
  readonly enabled: boolean
  readonly harness: HarnessId
  readonly channelKey: string
  readonly channelId: string
  readonly channelLabel: string
  readonly isOfficial: boolean
  readonly channelSource: ChannelSource
  readonly effectiveMode: EffectiveBillingMode
  readonly effectiveMultiplier: number
  readonly multiplierSource: MultiplierSource
  readonly pressure: CostPressure
  readonly penalty: number
  readonly budgetBlocked: boolean
  readonly summary: string
}

/** Live cost status of one Harness exposed via Together host APIs & UI. */
export interface HarnessCostStatus {
  readonly harness: HarnessId
  readonly configuredMode: BillingMode
  readonly effectiveMode: EffectiveBillingMode
  readonly spend: SpendTotals
  readonly officialQuota?: OfficialQuotaEvaluation
  readonly apiSpend?: ApiSpendEvaluation
  readonly pressure: CostPressure
  readonly penalty: number
  readonly budgetBlocked: boolean
  readonly summary: string
  /** Active channel(s) discovered on this Harness. */
  readonly channels?: readonly ChannelCostStatus[]
  /** Primary active channel for single-channel Harnesses (or first active channel). */
  readonly activeChannel?: ChannelCostStatus
}

/** Diagnostic status of a Prompt Cache TTL entry. */
export type CacheTtlStatus = 'ready' | 'awaiting_next_turn' | 'telemetry_unsupported'

/** Summary entry for one observed `(harness, provider, model)` prompt cache TTL. */
export interface CacheTtlEntry {
  readonly key: string
  readonly harness: HarnessId
  readonly provider: string
  readonly model: string
  /** Estimated TTL in ms, or `null` for `Infinity` (prior / no expiry observed). */
  readonly estimatedTtlMs: number | null
  readonly confidence: 'prior' | 'low' | 'medium' | 'high'
  readonly telemetrySupported: boolean
  readonly status?: CacheTtlStatus
  readonly totalObserved?: number
  readonly totalHits: number
  readonly totalMisses: number
  /** Longest inter-turn interval (ms) observed with a cache hit (conservative lower bound). */
  readonly observedMaxHitMs?: number | null
  /** Number of evaluated post-TTL predictions (excluding trivial intra-turn hits). */
  readonly predictionTotal?: number
  /** Number of evaluated predictions matching actual cache hit/miss outcome. */
  readonly predictionCorrect?: number
  /** Predicted expired (`delta >= estimatedTtlMs`), but actual turn hit cache. */
  readonly falseExpired?: number
  /** Predicted warm (`delta < estimatedTtlMs`), but actual turn missed cache. */
  readonly falseWarm?: number
  readonly shouldProbeLonger: boolean
  readonly updatedAt: number
}

/** Per-session prompt cache status served to the opt-in composer dock reminder. */
export interface SessionCacheStatus {
  readonly enabled: boolean
  readonly now: number
  readonly session?: {
    readonly sessionId: string
    readonly harness: HarnessId
    readonly provider: string
    readonly model: string
    readonly lastCallAt: number
    readonly promptTokens: number
    readonly lastCacheReadTokens: number
    readonly estimatedTtlMs: number | null
    readonly confidence: 'prior' | 'low' | 'medium' | 'high'
    readonly status: CacheTtlStatus
    readonly totalObserved: number
    readonly totalHits: number
    readonly totalMisses: number
    readonly observedMaxHitMs?: number | null
    readonly predictionTotal?: number
    readonly predictionCorrect?: number
    readonly falseExpired?: number
    readonly falseWarm?: number
  }
}

/** Complete snapshot served over HTTP and `togetherHost.getCostControl()`. */
export interface TogetherCostControlSnapshot {
  readonly enabled: boolean
  readonly ccSwitchConnected?: boolean
  readonly settings: CostControlSettings
  readonly globalSpend: SpendTotals
  readonly globalApiEvaluation: ApiSpendEvaluation
  readonly harnesses: Readonly<Record<HarnessId, HarnessCostStatus>>
  readonly channels?: readonly ChannelCostStatus[]
  readonly cacheTtl: readonly CacheTtlEntry[]
  readonly observedAt: number
}

const finiteNonNegative = z.number().finite().min(0)
const finitePositive = z.number().finite().positive()

export const spendLimitsSchema = z.object({
  dailyUsd: finitePositive.optional(),
  monthlyUsd: finitePositive.optional(),
  totalUsd: finitePositive.optional(),
  softWarnRatio: z.number().finite().min(0.1).max(1).optional(),
  hardAction: z.enum(['downgrade', 'block']).optional(),
}).strict()

export const officialQuotaPolicySchema = z.object({
  reservePercent: z.number().finite().min(0).max(95).optional(),
  pacing: z.boolean().optional(),
  customWindowDays: z.number().finite().min(0.1).max(366).optional(),
  hardAction: z.enum(['downgrade', 'block']).optional(),
}).strict()

export const modelPriceOverrideSchema = z.object({
  input: finiteNonNegative,
  output: finiteNonNegative,
  cacheRead: finiteNonNegative.optional(),
  cacheWrite: finiteNonNegative.optional(),
}).strict()

export const apiSpendPolicySchema = z.object({
  priceMultiplier: z.number().finite().min(0).max(100).optional(),
  cacheReadMultiplier: z.number().finite().min(0).max(10).optional(),
  cacheWriteMultiplier: z.number().finite().min(0).max(10).optional(),
  modelPrices: z.record(z.string().min(1).max(200), modelPriceOverrideSchema).optional(),
  limits: spendLimitsSchema.optional(),
}).strict()

export const harnessCostPolicySchema = z.object({
  billingMode: z.enum(['auto', 'official_quota', 'api_spend', 'unlimited']),
  officialQuota: officialQuotaPolicySchema.optional(),
  apiSpend: apiSpendPolicySchema.optional(),
}).strict()

const harnessIdEnum = z.enum(HARNESS_IDS as unknown as [HarnessId, ...HarnessId[]])

export const costControlSettingsSchema = z.object({
  version: z.literal(1),
  enabled: z.boolean(),
  cacheReminderEnabled: z.boolean().optional(),
  displayCurrency: z.enum(['auto', 'CNY', 'USD']).optional(),
  usdToCnyRate: z.number().finite().min(0.1).max(100).optional(),
  usdToCnyUpdatedAt: z.number().finite().min(0).optional(),
  usdToCnySource: z.string().min(1).max(64).optional(),
  globalLimits: spendLimitsSchema.optional(),
  harnesses: z.record(z.string(), harnessCostPolicySchema).default({}),
  channels: z.record(z.string().min(3).max(240), harnessCostPolicySchema).optional(),
}).strict()

export const costControlPatchSchema = z.object({
  enabled: z.boolean().optional(),
  cacheReminderEnabled: z.boolean().optional(),
  displayCurrency: z.enum(['auto', 'CNY', 'USD']).optional(),
  usdToCnyRate: z.number().finite().min(0.1).max(100).nullable().optional(),
  syncExchangeRate: z.boolean().optional(),
  globalLimits: spendLimitsSchema.nullable().optional(),
  harnesses: z.record(z.string(), harnessCostPolicySchema.nullable()).optional(),
  channels: z.record(z.string().min(3).max(240), harnessCostPolicySchema.nullable()).optional(),
  resetSpend: z.union([z.enum(['all', 'today', 'month']), harnessIdEnum]).optional(),
  resetCacheTtl: z.union([z.boolean(), z.string().min(1).max(300)]).optional(),
}).strict()

/** Default settings: opt-in (`enabled: false`), all harnesses auto-detected. */
export const DEFAULT_COST_CONTROL_SETTINGS: CostControlSettings = Object.freeze({
  version: 1,
  enabled: false,
  harnesses: {},
})

/** Empty spend totals constant. */
export const EMPTY_SPEND_TOTALS: SpendTotals = Object.freeze({
  dailyUsd: 0,
  monthlyUsd: 0,
  totalUsd: 0,
  dailyTokens: 0,
  monthlyTokens: 0,
  totalTokens: 0,
  unpricedTokens: 0,
  byOrigin: { userUsd: 0, automatedUsd: 0, orbitUsd: 0, otherUsd: 0 },
})

const SETTINGS_FILE = 'cost-control.v1.json'

function normalizeLimits(raw: z.infer<typeof spendLimitsSchema> | undefined): SpendLimits | undefined {
  if (!raw) return undefined
  return {
    ...(raw.dailyUsd !== undefined ? { dailyUsd: raw.dailyUsd } : {}),
    ...(raw.monthlyUsd !== undefined ? { monthlyUsd: raw.monthlyUsd } : {}),
    ...(raw.totalUsd !== undefined ? { totalUsd: raw.totalUsd } : {}),
    ...(raw.softWarnRatio !== undefined ? { softWarnRatio: raw.softWarnRatio } : {}),
    ...(raw.hardAction !== undefined ? { hardAction: raw.hardAction } : {}),
  }
}

function normalizeOfficialQuota(raw: z.infer<typeof officialQuotaPolicySchema> | undefined): OfficialQuotaPolicy | undefined {
  if (!raw) return undefined
  return {
    ...(raw.reservePercent !== undefined ? { reservePercent: raw.reservePercent } : {}),
    ...(raw.pacing !== undefined ? { pacing: raw.pacing } : {}),
    ...(raw.customWindowDays !== undefined ? { customWindowDays: raw.customWindowDays } : {}),
    ...(raw.hardAction !== undefined ? { hardAction: raw.hardAction } : {}),
  }
}

function normalizeModelPrices(
  raw: Record<string, z.infer<typeof modelPriceOverrideSchema>> | undefined,
): Readonly<Record<string, ModelPriceOverride>> | undefined {
  if (!raw) return undefined
  const out: Record<string, ModelPriceOverride> = {}
  for (const [k, v] of Object.entries(raw)) {
    out[k] = {
      input: v.input,
      output: v.output,
      ...(v.cacheRead !== undefined ? { cacheRead: v.cacheRead } : {}),
      ...(v.cacheWrite !== undefined ? { cacheWrite: v.cacheWrite } : {}),
    }
  }
  return out
}

function normalizeApiSpend(raw: z.infer<typeof apiSpendPolicySchema> | undefined): ApiSpendPolicy | undefined {
  if (!raw) return undefined
  const modelPrices = normalizeModelPrices(raw.modelPrices)
  const limits = normalizeLimits(raw.limits)
  return {
    ...(raw.priceMultiplier !== undefined ? { priceMultiplier: raw.priceMultiplier } : {}),
    ...(raw.cacheReadMultiplier !== undefined ? { cacheReadMultiplier: raw.cacheReadMultiplier } : {}),
    ...(raw.cacheWriteMultiplier !== undefined ? { cacheWriteMultiplier: raw.cacheWriteMultiplier } : {}),
    ...(modelPrices !== undefined ? { modelPrices } : {}),
    ...(limits !== undefined ? { limits } : {}),
  }
}

function normalizeHarnessPolicy(raw: z.infer<typeof harnessCostPolicySchema>): HarnessCostPolicy {
  const officialQuota = normalizeOfficialQuota(raw.officialQuota)
  const apiSpend = normalizeApiSpend(raw.apiSpend)
  return {
    billingMode: raw.billingMode,
    ...(officialQuota !== undefined ? { officialQuota } : {}),
    ...(apiSpend !== undefined ? { apiSpend } : {}),
  }
}

function cleanHarnesses(
  raw: Record<string, z.infer<typeof harnessCostPolicySchema> | HarnessCostPolicy | undefined>,
): Partial<Record<HarnessId, HarnessCostPolicy>> {
  const valid = new Set<string>(HARNESS_IDS)
  const out: Partial<Record<HarnessId, HarnessCostPolicy>> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (valid.has(key) && value !== undefined) {
      out[key as HarnessId] = normalizeHarnessPolicy(value)
    }
  }
  return out
}

function cleanChannels(
  raw: Record<string, z.infer<typeof harnessCostPolicySchema> | HarnessCostPolicy | undefined> | undefined,
): Partial<Record<string, HarnessCostPolicy>> | undefined {
  if (!raw) return undefined
  const validHarnesses = new Set<string>(HARNESS_IDS)
  const out: Partial<Record<string, HarnessCostPolicy>> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    const sep = key.indexOf('::')
    if (sep <= 0 || sep >= key.length - 2 || value === undefined) continue
    const h = key.slice(0, sep)
    if (!validHarnesses.has(h)) continue
    out[key] = normalizeHarnessPolicy(value)
    count += 1
  }
  return count > 0 ? out : undefined
}

function normalizeDisplayCurrency(raw: DisplayCurrency | undefined): DisplayCurrency | undefined {
  return raw === 'CNY' || raw === 'USD' ? raw : undefined
}

function normalizeExchangeRate(raw: number | undefined): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0.1 || raw > 100) return undefined
  return Math.round(raw * 10_000) / 10_000
}

/** Read persisted cost-control settings from `<dataRoot>/cost-control.v1.json`. */
export function readCostControlSettings(dataRoot: string): CostControlSettings {
  const file = join(dataRoot, SETTINGS_FILE)
  if (!existsSync(file)) return DEFAULT_COST_CONTROL_SETTINGS
  try {
    const parsed = costControlSettingsSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')))
    if (!parsed.success) return DEFAULT_COST_CONTROL_SETTINGS
    const globalLimits = normalizeLimits(parsed.data.globalLimits)
    const channels = cleanChannels(parsed.data.channels)
    const displayCurrency = normalizeDisplayCurrency(parsed.data.displayCurrency)
    const usdToCnyRate = normalizeExchangeRate(parsed.data.usdToCnyRate)
    return {
      version: 1,
      enabled: parsed.data.enabled,
      ...(parsed.data.cacheReminderEnabled === true ? { cacheReminderEnabled: true } : {}),
      ...(displayCurrency !== undefined ? { displayCurrency } : {}),
      ...(usdToCnyRate !== undefined ? { usdToCnyRate } : {}),
      ...(usdToCnyRate !== undefined && parsed.data.usdToCnyUpdatedAt !== undefined
        ? { usdToCnyUpdatedAt: parsed.data.usdToCnyUpdatedAt } : {}),
      ...(usdToCnyRate !== undefined && parsed.data.usdToCnySource !== undefined
        ? { usdToCnySource: parsed.data.usdToCnySource } : {}),
      ...(globalLimits !== undefined ? { globalLimits } : {}),
      harnesses: cleanHarnesses(parsed.data.harnesses),
      ...(channels !== undefined ? { channels } : {}),
    }
  } catch {
    return DEFAULT_COST_CONTROL_SETTINGS
  }
}

/** Atomically write cost-control settings to `<dataRoot>/cost-control.v1.json`. */
export function writeCostControlSettings(dataRoot: string, settings: CostControlSettings): CostControlSettings {
  const file = join(dataRoot, SETTINGS_FILE)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const channels = cleanChannels(settings.channels as Record<string, HarnessCostPolicy | undefined> | undefined)
  const displayCurrency = normalizeDisplayCurrency(settings.displayCurrency)
  const usdToCnyRate = normalizeExchangeRate(settings.usdToCnyRate)
  const normalized: CostControlSettings = {
    version: 1,
    enabled: settings.enabled,
    ...(settings.cacheReminderEnabled === true ? { cacheReminderEnabled: true } : {}),
    ...(displayCurrency !== undefined ? { displayCurrency } : {}),
    ...(usdToCnyRate !== undefined ? { usdToCnyRate } : {}),
    ...(usdToCnyRate !== undefined && settings.usdToCnyUpdatedAt !== undefined
      ? { usdToCnyUpdatedAt: settings.usdToCnyUpdatedAt } : {}),
    ...(usdToCnyRate !== undefined && settings.usdToCnySource !== undefined
      ? { usdToCnySource: settings.usdToCnySource } : {}),
    ...(settings.globalLimits !== undefined ? { globalLimits: settings.globalLimits } : {}),
    harnesses: cleanHarnesses(settings.harnesses as Record<string, HarnessCostPolicy | undefined>),
    ...(channels !== undefined ? { channels } : {}),
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch { /* ignore on platforms without POSIX chmod */ }
  renameSync(tmp, file)
  return normalized
}

/** Apply a validated patch onto current cost-control settings and persist. */
export function mergeCostControlSettings(current: CostControlSettings, patch: CostControlPatch): CostControlSettings {
  const nextHarnesses: Partial<Record<HarnessId, HarnessCostPolicy>> = { ...current.harnesses }
  if (patch.harnesses !== undefined) {
    const valid = new Set<string>(HARNESS_IDS)
    for (const [key, value] of Object.entries(patch.harnesses)) {
      if (!valid.has(key)) continue
      const id = key as HarnessId
      if (value === null) delete nextHarnesses[id]
      else if (value !== undefined) nextHarnesses[id] = normalizeHarnessPolicy(value)
    }
  }
  const nextChannels: Partial<Record<string, HarnessCostPolicy>> = { ...(current.channels ?? {}) }
  if (patch.channels !== undefined) {
    const valid = new Set<string>(HARNESS_IDS)
    for (const [key, value] of Object.entries(patch.channels)) {
      const sep = key.indexOf('::')
      if (sep <= 0 || sep >= key.length - 2) continue
      if (!valid.has(key.slice(0, sep))) continue
      if (value === null) delete nextChannels[key]
      else if (value !== undefined) nextChannels[key] = normalizeHarnessPolicy(value)
    }
  }
  const cleanedChannels = cleanChannels(nextChannels)
  const nextGlobalLimits = patch.globalLimits === null
    ? undefined
    : patch.globalLimits !== undefined
      ? normalizeLimits(patch.globalLimits)
      : current.globalLimits
  const nextCacheReminder = patch.cacheReminderEnabled !== undefined
    ? patch.cacheReminderEnabled
    : current.cacheReminderEnabled
  const nextDisplayCurrency = patch.displayCurrency !== undefined
    ? normalizeDisplayCurrency(patch.displayCurrency)
    : normalizeDisplayCurrency(current.displayCurrency)
  let nextUsdToCnyRate = normalizeExchangeRate(current.usdToCnyRate)
  let nextUsdToCnyUpdatedAt = current.usdToCnyUpdatedAt
  let nextUsdToCnySource = current.usdToCnySource
  if (patch.usdToCnyRate === null) {
    nextUsdToCnyRate = undefined
    nextUsdToCnyUpdatedAt = undefined
    nextUsdToCnySource = undefined
  } else if (patch.usdToCnyRate !== undefined) {
    nextUsdToCnyRate = normalizeExchangeRate(patch.usdToCnyRate)
    nextUsdToCnyUpdatedAt = nextUsdToCnyRate !== undefined ? Date.now() : undefined
    nextUsdToCnySource = nextUsdToCnyRate !== undefined ? 'manual' : undefined
  }
  return {
    version: 1,
    enabled: patch.enabled ?? current.enabled,
    ...(nextCacheReminder === true ? { cacheReminderEnabled: true } : {}),
    ...(nextDisplayCurrency !== undefined ? { displayCurrency: nextDisplayCurrency } : {}),
    ...(nextUsdToCnyRate !== undefined ? { usdToCnyRate: nextUsdToCnyRate } : {}),
    ...(nextUsdToCnyRate !== undefined && nextUsdToCnyUpdatedAt !== undefined
      ? { usdToCnyUpdatedAt: nextUsdToCnyUpdatedAt } : {}),
    ...(nextUsdToCnyRate !== undefined && nextUsdToCnySource !== undefined
      ? { usdToCnySource: nextUsdToCnySource } : {}),
    ...(nextGlobalLimits !== undefined ? { globalLimits: nextGlobalLimits } : {}),
    harnesses: nextHarnesses,
    ...(cleanedChannels !== undefined ? { channels: cleanedChannels } : {}),
  }
}

/**
 * Determine the concrete billing mode for a Harness or provider channel.
 * Official subscription quota is ONLY attached automatically when `isOfficialChannel` is true.
 */
export function resolveEffectiveBillingMode(
  harness: HarnessId,
  policy: HarnessCostPolicy | undefined,
  quota: NativeQuota | undefined,
  isOfficialChannel = true,
): EffectiveBillingMode {
  const configured = policy?.billingMode ?? 'auto'
  if (configured !== 'auto') return configured
  if (harness === 'dsh') return 'api_spend'
  if (!isOfficialChannel) return 'api_spend'
  if (quota?.status === 'ready' && (quota.windows.length > 0 || quota.credits?.unlimited === true)) {
    return 'official_quota'
  }
  return 'api_spend'
}

/** Resolve effective price multiplier & provenance for a channel (Together override > CC Switch > Harness fallback > 1.0). */
export function resolveChannelMultiplier(
  settings: CostControlSettings,
  channel: Pick<ChannelDescriptor, 'channelKey' | 'harness' | 'billingMultiplier'>,
): { readonly multiplier: number; readonly source: MultiplierSource } {
  const channelPolicy = settings.channels?.[channel.channelKey]
  if (channelPolicy?.apiSpend?.priceMultiplier !== undefined) {
    return { multiplier: channelPolicy.apiSpend.priceMultiplier, source: 'together' }
  }
  if (channel.billingMultiplier !== undefined && Number.isFinite(channel.billingMultiplier) && channel.billingMultiplier >= 0) {
    return { multiplier: channel.billingMultiplier, source: 'cc-switch' }
  }
  const harnessPolicy = settings.harnesses[channel.harness]
  if (harnessPolicy?.apiSpend?.priceMultiplier !== undefined) {
    return { multiplier: harnessPolicy.apiSpend.priceMultiplier, source: 'together' }
  }
  return { multiplier: 1, source: 'default' }
}

/** Merge effective API spend limits for a channel (Together channel > Together harness, filled with CC Switch limits). */
export function resolveChannelLimits(
  settings: CostControlSettings,
  channel: Pick<ChannelDescriptor, 'channelKey' | 'harness' | 'limitDailyUsd' | 'limitMonthlyUsd'>,
): SpendLimits | undefined {
  const base = settings.channels?.[channel.channelKey]?.apiSpend?.limits
    ?? settings.harnesses[channel.harness]?.apiSpend?.limits
  const dailyUsd = base?.dailyUsd ?? channel.limitDailyUsd
  const monthlyUsd = base?.monthlyUsd ?? channel.limitMonthlyUsd
  const totalUsd = base?.totalUsd
  if (dailyUsd === undefined && monthlyUsd === undefined && totalUsd === undefined) return base
  return {
    ...(dailyUsd !== undefined ? { dailyUsd } : {}),
    ...(monthlyUsd !== undefined ? { monthlyUsd } : {}),
    ...(totalUsd !== undefined ? { totalUsd } : {}),
    ...(base?.softWarnRatio !== undefined ? { softWarnRatio: base.softWarnRatio } : {}),
    ...(base?.hardAction !== undefined ? { hardAction: base.hardAction } : {}),
  }
}

const PRESSURE_RANK: Readonly<Record<CostPressure, number>> = {
  low: 0,
  medium: 1,
  high: 2,
  exhausted: 3,
}

function maxPressure(a: CostPressure, b: CostPressure): CostPressure {
  return PRESSURE_RANK[a] >= PRESSURE_RANK[b] ? a : b
}

function formatWindowLabel(w: NativeQuotaWindow): string {
  if (w.label) return w.label
  if (w.period === 'month') return 'month'
  if (w.minutes !== undefined && w.minutes > 0) {
    if (w.minutes % 1440 === 0) return `${w.minutes / 1440}d`
    if (w.minutes % 60 === 0) return `${w.minutes / 60}h`
    return `${w.minutes}m`
  }
  return w.pool ?? 'window'
}

function resolveWindowDurationMs(w: NativeQuotaWindow, policy?: OfficialQuotaPolicy): number | undefined {
  if (w.minutes !== undefined && w.minutes > 0) return w.minutes * 60_000
  if (w.period === 'month') return 30 * 86_400_000
  if (policy?.customWindowDays !== undefined && policy.customWindowDays > 0) {
    return policy.customWindowDays * 86_400_000
  }
  return undefined
}

/**
 * Evaluate official subscription multi-window quota pressure (e.g. 5h + 7d + 20d/month)
 * using both remaining percentage and time-elapsed burn-rate pacing.
 */
export function evaluateOfficialQuotaPressure(
  quota: NativeQuota | undefined,
  policy?: OfficialQuotaPolicy,
  now = Date.now(),
): OfficialQuotaEvaluation {
  if (!quota || quota.status !== 'ready') {
    return {
      available: false,
      pressure: 'low',
      penalty: 0,
      budgetBlocked: false,
      summary: quota?.status === 'unavailable' ? 'quota unavailable' : 'quota not loaded',
      windows: [],
    }
  }
  if (quota.credits?.unlimited === true && quota.windows.length === 0) {
    return {
      available: true,
      pressure: 'low',
      penalty: 0,
      budgetBlocked: false,
      summary: 'unlimited credits',
      windows: [],
    }
  }
  const reserve = policy?.reservePercent ?? 10
  const pacing = policy?.pacing ?? true
  const hardBlock = policy?.hardAction === 'block'
  const evaluated: OfficialQuotaWindowEvaluation[] = []
  let worstPressure: CostPressure = 'low'
  let maxPenalty = 0

  for (const w of quota.windows) {
    if (w.unlimited === true) continue
    if (w.usedPercent === undefined) continue
    const used = Math.max(0, Math.min(100, w.usedPercent))
    const remaining = Math.max(0, 100 - used)
    const durationMs = resolveWindowDurationMs(w, policy)
    let elapsedRatio: number | undefined
    let burnRate: number | undefined
    let nearReset = false

    if (w.resetsAt !== undefined && durationMs !== undefined && durationMs > 0) {
      const remainingMs = Math.max(0, w.resetsAt - now)
      const elapsedMs = Math.max(0, durationMs - remainingMs)
      elapsedRatio = Math.min(1, elapsedMs / durationMs)
      burnRate = (used / 100) / Math.max(0.05, elapsedRatio)
      // Relief when reset is imminent: <= 10% of cycle left (or <= 30m for short windows)
      nearReset = remainingMs <= Math.min(durationMs * 0.1, Math.max(30 * 60_000, durationMs * 0.05))
        || remainingMs === 0
    }

    let pressure: CostPressure = 'low'
    let penalty = 0

    if (remaining <= 0) {
      pressure = 'exhausted'
      penalty = 60
    } else if (remaining <= reserve) {
      pressure = remaining <= Math.max(2, reserve * 0.5) ? 'exhausted' : 'high'
      penalty = pressure === 'exhausted' ? 45 : 32
    } else {
      // Base remaining pressure
      if (remaining < 20) {
        pressure = 'high'
        penalty = 24
      } else if (remaining < 40) {
        pressure = 'medium'
        penalty = 12
      }

      // Pacing check: penalize burning much faster than wall-clock progress unless near reset
      if (pacing && burnRate !== undefined && !nearReset && used >= 15) {
        if (burnRate >= 2.0 && remaining < 65) {
          pressure = maxPressure(pressure, 'high')
          penalty = Math.max(penalty, 22)
        } else if (burnRate >= 1.35 && remaining < 80) {
          pressure = maxPressure(pressure, 'medium')
          penalty = Math.max(penalty, 10)
        }
      }

      // Near-reset relief: if quota will reset soon and we still have headroom above reserve, ease pressure
      if (nearReset && remaining > reserve && pressure !== 'low') {
        pressure = pressure === 'high' ? 'medium' : 'low'
        penalty = Math.round(penalty * 0.35)
      }
    }

    worstPressure = maxPressure(worstPressure, pressure)
    maxPenalty = Math.max(maxPenalty, penalty)
    evaluated.push({
      label: formatWindowLabel(w),
      usedPercent: Math.round(used * 10) / 10,
      remainingPercent: Math.round(remaining * 10) / 10,
      ...(durationMs !== undefined ? { windowMinutes: Math.round(durationMs / 60_000) } : {}),
      ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}),
      ...(elapsedRatio !== undefined ? { elapsedRatio: Math.round(elapsedRatio * 100) / 100 } : {}),
      ...(burnRate !== undefined ? { burnRate: Math.round(burnRate * 100) / 100 } : {}),
      nearReset,
      pressure,
    })
  }

  const budgetBlocked = worstPressure === 'exhausted' && (hardBlock || evaluated.some(w => w.remainingPercent <= 0))
  const summaryParts = evaluated.slice(0, 3).map(w => {
    const pace = w.burnRate !== undefined && w.burnRate >= 1.25 && !w.nearReset
      ? ` ${w.burnRate.toFixed(1)}x`
      : w.nearReset ? ' resetting soon' : ''
    return `${w.label} ${Math.round(w.remainingPercent)}% left${pace}`
  })
  return {
    available: true,
    pressure: worstPressure,
    penalty: maxPenalty,
    budgetBlocked,
    summary: summaryParts.length > 0 ? summaryParts.join(', ') : 'quota ok',
    windows: evaluated,
  }
}

function fmtUsd(value: number): string {
  if (value >= 100) return `$${value.toFixed(0)}`
  if (value >= 1) return `$${value.toFixed(2)}`
  if (value >= 0.01) return `$${value.toFixed(3)}`
  return `$${value.toFixed(4)}`
}

/**
 * Evaluate API spend totals against configured daily / monthly / total USD caps.
 */
export function evaluateApiSpendPressure(
  spend: SpendTotals,
  limits?: SpendLimits,
): ApiSpendEvaluation {
  const softWarn = limits?.softWarnRatio ?? 0.8
  const hardAction = limits?.hardAction ?? 'downgrade'
  const dailyRatio = limits?.dailyUsd !== undefined && limits.dailyUsd > 0 ? spend.dailyUsd / limits.dailyUsd : undefined
  const monthlyRatio = limits?.monthlyUsd !== undefined && limits.monthlyUsd > 0 ? spend.monthlyUsd / limits.monthlyUsd : undefined
  const totalRatio = limits?.totalUsd !== undefined && limits.totalUsd > 0 ? spend.totalUsd / limits.totalUsd : undefined

  const ratios = [dailyRatio, monthlyRatio, totalRatio].filter((r): r is number => r !== undefined)
  const maxRatio = ratios.length > 0 ? Math.max(...ratios) : 0

  let status: ApiSpendEvaluation['status'] = 'ok'
  let pressure: CostPressure = 'low'
  let penalty = 0

  if (maxRatio >= 1) {
    status = 'exhausted'
    pressure = 'exhausted'
    penalty = 50
  } else if (maxRatio >= softWarn) {
    status = 'warn'
    pressure = maxRatio >= 0.92 ? 'high' : 'medium'
    penalty = maxRatio >= 0.92 ? 26 : 14
  } else if (maxRatio >= softWarn * 0.7) {
    penalty = 4
  }

  const parts: string[] = []
  if (limits?.dailyUsd !== undefined) parts.push(`day ${fmtUsd(spend.dailyUsd)}/${fmtUsd(limits.dailyUsd)}`)
  if (limits?.monthlyUsd !== undefined) parts.push(`mo ${fmtUsd(spend.monthlyUsd)}/${fmtUsd(limits.monthlyUsd)}`)
  if (limits?.totalUsd !== undefined) parts.push(`total ${fmtUsd(spend.totalUsd)}/${fmtUsd(limits.totalUsd)}`)
  if (parts.length === 0) {
    parts.push(`day ${fmtUsd(spend.dailyUsd)}, mo ${fmtUsd(spend.monthlyUsd)}`)
  }

  return {
    status,
    pressure,
    penalty,
    budgetBlocked: status === 'exhausted' && hardAction === 'block',
    maxRatio: Math.round(maxRatio * 1000) / 1000,
    ...(dailyRatio !== undefined ? { dailyRatio: Math.round(dailyRatio * 1000) / 1000 } : {}),
    ...(monthlyRatio !== undefined ? { monthlyRatio: Math.round(monthlyRatio * 1000) / 1000 } : {}),
    ...(totalRatio !== undefined ? { totalRatio: Math.round(totalRatio * 1000) / 1000 } : {}),
    summary: parts.join(', '),
  }
}

function addSpendTotals(a: SpendTotals, b: SpendTotals): SpendTotals {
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

/** Evaluate a single resolved channel against settings, spend, and official quota. */
export function evaluateChannelStatus(args: {
  readonly channel: ChannelDescriptor
  readonly settings: CostControlSettings
  readonly spend: SpendTotals
  readonly quota?: NativeQuota
  readonly globalApiEvaluation: ApiSpendEvaluation
  readonly now: number
}): ChannelCostStatus {
  const { channel, settings, spend, quota, globalApiEvaluation, now } = args
  const policy = settings.channels?.[channel.channelKey] ?? settings.harnesses[channel.harness]
  const configuredMode: BillingMode = policy?.billingMode ?? 'auto'
  const effectiveMode = resolveEffectiveBillingMode(channel.harness, policy, quota, channel.isOfficial)
  const { multiplier: effectiveMultiplier, source: multiplierSource } = resolveChannelMultiplier(settings, channel)
  const base = {
    channelKey: channel.channelKey,
    harness: channel.harness,
    channelId: channel.channelId,
    label: channel.label,
    isOfficial: channel.isOfficial,
    source: channel.source,
    configuredMode,
    effectiveMode,
    effectiveMultiplier,
    multiplierSource,
    ...(channel.billingMultiplier !== undefined ? { ccSwitchMultiplier: channel.billingMultiplier } : {}),
    spend,
  }

  if (effectiveMode === 'unlimited') {
    return {
      ...base,
      pressure: 'low',
      penalty: 0,
      budgetBlocked: false,
      summary: 'unlimited',
    }
  }

  if (effectiveMode === 'official_quota') {
    const official = evaluateOfficialQuotaPressure(quota, policy?.officialQuota, now)
    return {
      ...base,
      officialQuota: official,
      pressure: official.pressure,
      penalty: official.penalty,
      budgetBlocked: official.budgetBlocked,
      summary: official.summary,
    }
  }

  const limits = resolveChannelLimits(settings, channel)
  const apiEval = evaluateApiSpendPressure(spend, limits)
  const combinedPressure = settings.globalLimits
    ? maxPressure(apiEval.pressure, globalApiEvaluation.pressure)
    : apiEval.pressure
  const combinedPenalty = settings.globalLimits
    ? Math.max(apiEval.penalty, globalApiEvaluation.penalty)
    : apiEval.penalty
  const combinedBlocked = apiEval.budgetBlocked
    || (settings.globalLimits !== undefined && globalApiEvaluation.budgetBlocked)
  return {
    ...base,
    apiSpend: apiEval,
    pressure: combinedPressure,
    penalty: combinedPenalty,
    budgetBlocked: combinedBlocked,
    summary: apiEval.summary,
  }
}

/** Convert a `ChannelCostStatus` into an abstract `RouteCostEvaluation` for orchestrators. */
export function toRouteCostEvaluation(enabled: boolean, status: ChannelCostStatus): RouteCostEvaluation {
  return {
    enabled,
    harness: status.harness,
    channelKey: status.channelKey,
    channelId: status.channelId,
    channelLabel: status.label,
    isOfficial: status.isOfficial,
    channelSource: status.source,
    effectiveMode: status.effectiveMode,
    effectiveMultiplier: status.effectiveMultiplier,
    multiplierSource: status.multiplierSource,
    pressure: status.pressure,
    penalty: status.penalty,
    budgetBlocked: status.budgetBlocked,
    summary: status.summary,
  }
}

/** Combine settings, spend totals, native quotas, resolved channels, and cache TTL entries into one host snapshot. */
export function buildCostControlSnapshot(args: {
  readonly settings: CostControlSettings
  readonly globalSpend: SpendTotals
  readonly harnessSpends: Readonly<Partial<Record<HarnessId, SpendTotals>>>
  readonly channelSpends?: Readonly<Record<string, SpendTotals>>
  readonly channelsByHarness?: Readonly<Partial<Record<HarnessId, readonly ChannelDescriptor[]>>>
  readonly ccSwitchConnected?: boolean
  readonly quotas: Readonly<Partial<Record<HarnessId, NativeQuota>>>
  readonly cacheTtl: readonly CacheTtlEntry[]
  readonly now?: number
}): TogetherCostControlSnapshot {
  const now = args.now ?? Date.now()
  const globalApiEvaluation = evaluateApiSpendPressure(args.globalSpend, args.settings.globalLimits)
  const harnesses = {} as Record<HarnessId, HarnessCostStatus>
  const allChannels: ChannelCostStatus[] = []

  for (const harness of HARNESS_IDS) {
    const descriptors = args.channelsByHarness?.[harness]
    const spend = args.harnessSpends[harness] ?? EMPTY_SPEND_TOTALS
    const quota = args.quotas[harness]

    if (descriptors && descriptors.length > 0) {
      const legacyKey = makeChannelKey(harness, `federated/${harness}`)
      const legacySpend = args.channelSpends?.[legacyKey]
      const evaluatedChannels = descriptors.map(ch => {
        let chSpend = args.channelSpends?.[ch.channelKey] ?? EMPTY_SPEND_TOTALS
        // For single-choice harnesses, fold legacy `federated/<harness>` rows into the active channel
        // so pre-upgrade daily/monthly spend remains visible.
        if (descriptors.length === 1 && SINGLE_CHANNEL_HARNESSES.has(harness) && legacySpend && ch.channelKey !== legacyKey) {
          chSpend = addSpendTotals(chSpend, legacySpend)
        }
        return evaluateChannelStatus({
          channel: ch,
          settings: args.settings,
          spend: chSpend,
          ...(quota !== undefined ? { quota } : {}),
          globalApiEvaluation,
          now,
        })
      })
      allChannels.push(...evaluatedChannels)

      if (evaluatedChannels.length === 1) {
        const only = evaluatedChannels[0]!
        harnesses[harness] = {
          harness,
          configuredMode: only.configuredMode,
          effectiveMode: only.effectiveMode,
          spend,
          ...(only.officialQuota ? { officialQuota: only.officialQuota } : {}),
          ...(only.apiSpend ? { apiSpend: only.apiSpend } : {}),
          pressure: only.pressure,
          penalty: only.penalty,
          budgetBlocked: only.budgetBlocked,
          summary: only.summary,
          channels: evaluatedChannels,
          activeChannel: only,
        }
      } else {
        // Multi-channel harness (e.g. ZCode official + Sub2API, or DSH with multiple providers):
        // choose the healthiest channel for harness-level fallback status while exposing all channels.
        const best = [...evaluatedChannels].sort((a, b) => {
          if (a.budgetBlocked !== b.budgetBlocked) return a.budgetBlocked ? 1 : -1
          if (PRESSURE_RANK[a.pressure] !== PRESSURE_RANK[b.pressure]) {
            return PRESSURE_RANK[a.pressure] - PRESSURE_RANK[b.pressure]
          }
          return a.penalty - b.penalty
        })[0]!
        const officialChannel = evaluatedChannels.find(c => c.effectiveMode === 'official_quota')
        const apiEval = evaluateApiSpendPressure(spend, args.settings.harnesses[harness]?.apiSpend?.limits)
        const harnessPolicy = args.settings.harnesses[harness]
        harnesses[harness] = {
          harness,
          configuredMode: harnessPolicy?.billingMode ?? 'auto',
          effectiveMode: best.effectiveMode,
          spend,
          ...(officialChannel?.officialQuota ? { officialQuota: officialChannel.officialQuota } : {}),
          apiSpend: apiEval,
          pressure: best.pressure,
          penalty: best.penalty,
          budgetBlocked: evaluatedChannels.every(c => c.budgetBlocked),
          summary: evaluatedChannels.map(c => `${c.label}: ${c.summary}`).join(' · '),
          channels: evaluatedChannels,
          activeChannel: best,
        }
      }
      continue
    }

    // Legacy fallback when no channel descriptors were provided (keeps pure unit tests 100% compatible)
    const policy = args.settings.harnesses[harness]
    const configuredMode: BillingMode = policy?.billingMode ?? 'auto'
    const effectiveMode = resolveEffectiveBillingMode(harness, policy, quota, true)

    if (effectiveMode === 'unlimited') {
      harnesses[harness] = {
        harness,
        configuredMode,
        effectiveMode,
        spend,
        pressure: 'low',
        penalty: 0,
        budgetBlocked: false,
        summary: 'unlimited',
      }
      continue
    }

    if (effectiveMode === 'official_quota') {
      const official = evaluateOfficialQuotaPressure(quota, policy?.officialQuota, now)
      harnesses[harness] = {
        harness,
        configuredMode,
        effectiveMode,
        spend,
        officialQuota: official,
        pressure: official.pressure,
        penalty: official.penalty,
        budgetBlocked: official.budgetBlocked,
        summary: official.summary,
      }
      continue
    }

    const apiEval = evaluateApiSpendPressure(spend, policy?.apiSpend?.limits)
    const combinedPressure = args.settings.globalLimits
      ? maxPressure(apiEval.pressure, globalApiEvaluation.pressure)
      : apiEval.pressure
    const combinedPenalty = args.settings.globalLimits
      ? Math.max(apiEval.penalty, globalApiEvaluation.penalty)
      : apiEval.penalty
    const combinedBlocked = apiEval.budgetBlocked || (args.settings.globalLimits !== undefined && globalApiEvaluation.budgetBlocked)
    harnesses[harness] = {
      harness,
      configuredMode,
      effectiveMode,
      spend,
      apiSpend: apiEval,
      pressure: combinedPressure,
      penalty: combinedPenalty,
      budgetBlocked: combinedBlocked,
      summary: apiEval.summary,
    }
  }

  return {
    enabled: args.settings.enabled,
    ...(args.ccSwitchConnected !== undefined ? { ccSwitchConnected: args.ccSwitchConnected } : {}),
    settings: args.settings,
    globalSpend: args.globalSpend,
    globalApiEvaluation,
    harnesses,
    ...(allChannels.length > 0 ? { channels: allChannels } : {}),
    cacheTtl: args.cacheTtl,
    observedAt: now,
  }
}
