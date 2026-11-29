/** Personal GLM Coding Plan lookup using the documented quota API. */
import { glmCodingPlanQuota, type QuotaValues } from '../native-quota.ts'

const endpoints = {
  zai: 'https://api.z.ai/api/monitor/usage/quota/limit',
  bigmodel: 'https://open.bigmodel.cn/api/monitor/usage/quota/limit',
} as const

/** Host-only settings for a single explicitly selected personal Coding Plan. */
export interface ZcodeQuotaConfig {
  readonly platform: keyof typeof endpoints
  readonly apiKeyEnv: string
  readonly timeoutMs: number
}

/** Default deadline for both automatic and explicitly configured reads. */
export const DEFAULT_ZCODE_QUOTA_TIMEOUT_MS = 5_000

type QuotaPlatform = keyof typeof endpoints

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function platformForUrl(value: unknown): QuotaPlatform | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return undefined
    if (url.hostname === 'api.z.ai') return 'zai'
    if (url.hostname === 'open.bigmodel.cn' || url.hostname === 'bigmodel.cn') return 'bigmodel'
  } catch (error) { /* Invalid configured URLs are not eligible for automatic reuse. */ }
  return undefined
}

function platformForTemplate(value: unknown): QuotaPlatform | undefined {
  if (value === 'zai-api' || value === 'zai-standard-api' || value === 'builtin:zai') return 'zai'
  if (value === 'bigmodel-api' || value === 'bigmodel-standard-api' || value === 'builtin:bigmodel') return 'bigmodel'
  return undefined
}

function configuredKey(value: unknown): string | undefined {
  const key = typeof value === 'string' ? value.trim() : ''
  return !key || /[\s\x00-\x1f\x7f]/u.test(key) ? undefined : key
}

function codingPlanKey(value: unknown): string | undefined {
  const key = configuredKey(value)
  return key !== undefined && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(key) ? key : undefined
}

const officialPlans = {
  bigmodel: 'builtin:bigmodel-coding-plan',
  zai: 'builtin:zai-coding-plan',
} as const satisfies Record<QuotaPlatform, string>

/**
 * Query a materialized personal plan, independently of any third-party model selection.
 * @param active - ZCode's active provider configuration.
 * @param cache - ZCode's known plan availability.
 * @param settings - ZCode's provider family and model preferences.
 * @param signal - cancellation and request deadline.
 * @returns The selected official plan's quota, or undefined if no active plan qualifies.
 */
export async function readZcodeActivePlanQuota(active: unknown, cache: unknown, settings: unknown, signal: AbortSignal): Promise<QuotaValues | undefined> {
  const providers = record(record(active)?.provider)
  const statusItems = record(record(record(cache)?.entryStatus)?.items)
  const preferences = record(settings)
  const family = preferences?.providerFamilyDomain
  const selections = Object.values(record(preferences?.modelProviderFamilySelectedKeys) ?? {})
  const candidates = (['bigmodel', 'zai'] as const).flatMap(platform => {
    const id = officialPlans[platform]
    const plan = record(providers?.[id])
    const options = record(plan?.options)
    const status = record(statusItems?.[id])?.status
    if (plan?.enabled !== true || (status !== undefined && status !== 'available')
      || platformForUrl(options?.baseURL) !== platform) return []
    const key = codingPlanKey(options?.apiKey)
    if (key === undefined) return []
    const selected = selections.some(value => typeof value === 'string' && value.endsWith(`:${id}`))
    return [{ platform, key, selected }]
  })
  const selected = candidates.find(candidate => candidate.platform === family && candidate.selected)
    ?? candidates.find(candidate => candidate.selected)
    ?? candidates.find(candidate => candidate.platform === family)
    ?? candidates[0]
  return selected === undefined ? undefined : fetchCodingPlanQuota(selected.platform, selected.key, signal)
}

/**
 * Read a user's personal API-key overlay, not ZCode's account or credential stores.
 * @param personal - parsed ZCode personal provider config.
 * @param signal - cancellation and request deadline.
 * @returns Plan limits for an unambiguous official provider, or no limits if none is configured.
 */
export async function readZcodePersonalQuota(personal: unknown, signal: AbortSignal): Promise<QuotaValues> {
  let candidate: { platform: QuotaPlatform; key: string } | undefined
  const doc = record(personal)
  const rules = record(record(doc?.config)?.providerConfigRules)?.providerRules
  if (doc?.schemaVersion === 1 && Array.isArray(rules)) {
    for (const raw of rules) {
      const rule = record(raw)
      const config = record(rule?.config)
      const access = record(config?.access)
      if (typeof rule?.providerId !== 'string' || rule.providerId.startsWith('account:') || access?.type !== 'api-key') continue
      const template = platformForTemplate(rule.templateId ?? rule.providerId)
      const baseUrl = record(config?.api)?.baseUrl
      const platform = baseUrl === undefined ? template : platformForUrl(baseUrl)
      const key = codingPlanKey(access.apiKey)
      if (key === undefined || platform === undefined || (template !== undefined && template !== platform)) continue
      if (candidate !== undefined && (candidate.platform !== platform || candidate.key !== key)) {
        return { windows: [], reason: 'zcode-plan-not-configured' }
      }
      candidate = { platform, key }
    }
  }
  return candidate === undefined ? { windows: [], reason: 'zcode-plan-not-configured' }
    : fetchCodingPlanQuota(candidate.platform, candidate.key, signal)
}

// A quota response consists of a small list of windows, not usage history.
const MAX_QUOTA_BYTES = 256 * 1024

/**
 * Query only the configured vendor. The key never crosses the client RPC and
 * is not sent to redirect destinations or copied from ZCode's login store.
 * @param config - vendor and name of the host environment variable holding the key.
 * @param signal - cancellation and request deadline.
 * @returns Quota rows, or no rows when there is no key or no usable response.
 */
export async function readZcodeCodingPlanQuota(config: ZcodeQuotaConfig, signal: AbortSignal): Promise<QuotaValues> {
  const key = configuredKey(process.env[config.apiKeyEnv])
  if (key === undefined) return { windows: [], reason: 'zcode-plan-key-missing' }
  return fetchCodingPlanQuota(config.platform, key, signal)
}

async function fetchCodingPlanQuota(platform: QuotaPlatform, key: string, signal: AbortSignal): Promise<QuotaValues> {
  signal.throwIfAborted()
  // The quota monitor expects the API key without a Bearer prefix.
  const response = await fetch(endpoints[platform], {
    signal, redirect: 'error', headers: { Authorization: key, Accept: 'application/json' },
  })
  if (response.body === null) return { windows: [] }
  if (!response.ok) {
    await response.body.cancel()
    return { windows: [] }
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_QUOTA_BYTES) return { windows: [] }
      text += decoder.decode(value, { stream: true })
    }
    const payload: unknown = JSON.parse(text + decoder.decode())
    return glmCodingPlanQuota(payload)
  } finally {
    try { await reader.cancel() }
    finally { reader.releaseLock() }
  }
}
