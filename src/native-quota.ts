/** Sanitized subscription limits from Harness clients and configured account providers. */

/** A provider-reported consumption window; percentages represent used quota. */
export interface NativeQuotaWindow {
  readonly label?: string
  readonly pool?: 'all' | 'oauth' | 'opus' | 'sonnet' | 'extra' | 'cursorIncluded' | 'cursorAuto' | 'cursorApi' | 'tools'
  readonly period?: 'month'
  readonly unlimited?: true
  readonly minutes?: number
  readonly usedPercent?: number
  readonly resetsAt?: number
  /** Localized calendar day when the source does not report a year or instant. */
  readonly resetsOn?: { readonly month: number; readonly day: number }
}

/** Actionable states reported by a provider without exposing credentials or account data. */
export type QuotaUnavailableReason = 'opencode-console-required' | 'zcode-plan-not-configured' | 'zcode-plan-key-missing'

/** Account subscription quota, not DSH session token or cost accounting. */
export type NativeQuota =
  | { readonly status: 'unsupported' | 'not-loaded' }
  | { readonly status: 'unavailable'; readonly reason?: QuotaUnavailableReason; readonly refreshing?: true }
  | { readonly status: 'ready'; readonly observedAt: number; readonly windows: readonly NativeQuotaWindow[];
      readonly credits?: { readonly unlimited: boolean; readonly balance?: number };
      readonly prepaidUsd?: number
      /** A newer probe is running; ask again for its result. */
      readonly refreshing?: true }

/** Display fields returned by a native quota reader before observation time is added. */
export type QuotaValues = Pick<Extract<NativeQuota, { status: 'ready' }>, 'windows' | 'credits' | 'prepaidUsd'>
  & { readonly reason?: QuotaUnavailableReason }
type RecordValue = Record<string, unknown>

function record(value: unknown): RecordValue | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as RecordValue : undefined
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function instant(value: unknown): number | undefined {
  const timestamp = finite(value)
  return timestamp !== undefined && timestamp > 0 && timestamp <= 8.64e15 ? timestamp : undefined
}

function isoInstant(value: unknown): number | undefined {
  return typeof value === 'string' ? instant(Date.parse(value)) : undefined
}

function label(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 120) : undefined
}

/**
 * Validate a month and day without assigning a year or a time of day.
 * @param value - provider or wire value.
 * @returns The calendar day when valid.
 */
export function quotaResetDay(value: unknown): NativeQuotaWindow['resetsOn'] {
  const entry = record(value)
  const month = finite(entry?.month)
  const day = finite(entry?.day)
  if (month === undefined || day === undefined || !Number.isInteger(month) || !Number.isInteger(day)
    || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(2000, month, 0)).getUTCDate()) return undefined
  return { month, day }
}

function windowOf(usedPercent: unknown, resetsAt: unknown, minutes?: unknown): NativeQuotaWindow | undefined {
  const used = finite(usedPercent)
  const reset = instant(resetsAt)
  const duration = finite(minutes)
  if (used === undefined && reset === undefined) return undefined
  return {
    ...(used === undefined ? {} : { usedPercent: used }),
    ...(reset === undefined ? {} : { resetsAt: reset }),
    ...(duration === undefined || duration === 0 ? {} : { minutes: duration }),
  }
}

/**
 * Normalize the personal GLM Coding Plan quota response. Unknown meters and
 * windows are ignored rather than guessed from the time remaining.
 * @param value - decoded quota endpoint response.
 * @returns Independent reported model and tool allowance windows.
 */
export function glmCodingPlanQuota(value: unknown): QuotaValues {
  const body = record(value)
  const limits = record(body?.data)?.limits
  const code = body?.code
  if (body?.success === false || (code !== undefined && code !== null && code !== 0 && code !== 200)
    || !Array.isArray(limits)) return { windows: [] }
  const windows: NativeQuotaWindow[] = []
  const rows: readonly unknown[] = limits
  for (const raw of rows) {
    const row = record(raw)
    if (row === undefined) continue
    const model = row.type === 'TOKENS_LIMIT' || row.type === 'CREDIT_LIMIT'
    const hours = finite(row.number)
    const minutes = model && row.unit === 3 && hours !== undefined && hours > 0 ? hours * 60
      : model && row.unit === 6 ? 10_080 : undefined
    const monthlyTools = row.type === 'TIME_LIMIT' && row.unit === 5
    if (minutes === undefined && !monthlyTools) continue
    const total = finite(row.usage)
    const current = finite(row.currentValue)
    const remaining = finite(row.remaining)
    const usedCount = current ?? (total === undefined || remaining === undefined ? undefined : Math.max(0, total - remaining))
    const used = total !== undefined && total > 0 && usedCount !== undefined ? usedCount / total * 100 : finite(row.percentage)
    const window = windowOf(used, row.nextResetTime, minutes)
    if (window !== undefined) windows.push(monthlyTools ? { ...window, pool: 'tools', period: 'month' } : window)
  }
  return { windows }
}

/** Normalize the App Server `account/rateLimits/read` result without assuming fixed window durations. */
export function codexQuota(value: unknown): QuotaValues {
  const body = record(value)
  const legacy = record(body?.rateLimits)
  const pools = Object.entries(record(body?.rateLimitsByLimitId) ?? {})
  if (legacy !== undefined && (pools.length === 0 || (typeof legacy.limitId === 'string' && !pools.some(([id]) => id === legacy.limitId)))) {
    pools.unshift([typeof legacy.limitId === 'string' ? legacy.limitId : 'codex', legacy])
  }
  const windows: NativeQuotaWindow[] = []
  for (const [id, raw] of pools) {
    const group = record(raw)
    const name = id === 'codex' ? undefined : label(group?.limitName) ?? label(id)
    for (const kind of ['primary', 'secondary']) {
      const row = record(group?.[kind])
      const reset = finite(row?.resetsAt)
      const window = windowOf(row?.usedPercent, reset === undefined ? undefined : reset * 1000, row?.windowDurationMins)
      if (window !== undefined) windows.push(name === undefined ? window : { ...window, label: name })
    }
  }
  const credits = record(legacy?.credits ?? record(pools.find(([id]) => id === 'codex')?.[1])?.credits)
  const balance = typeof credits?.balance === 'string' && /^\d+(\.\d+)?$/u.test(credits.balance)
    ? finite(Number(credits.balance)) : finite(credits?.balance)
  return { windows, ...(credits?.unlimited === true ? { credits: { unlimited: true } }
    : balance === undefined ? {} : { credits: { unlimited: false, balance } }) }
}

const claudePools = {
  five_hour: { pool: 'all', minutes: 300 },
  seven_day: { pool: 'all', minutes: 10_080 },
  seven_day_oauth_apps: { pool: 'oauth', minutes: 10_080 },
  seven_day_opus: { pool: 'opus', minutes: 10_080 },
  seven_day_sonnet: { pool: 'sonnet', minutes: 10_080 },
} as const

/** Normalize the Agent SDK's structured `/usage` data, excluding local cost totals. */
export function claudeQuota(value: unknown): QuotaValues {
  const body = record(value)
  const limits = record(body?.rate_limits)
  const windows: NativeQuotaWindow[] = []
  if (body?.rate_limits_available !== true || limits === undefined) return { windows }
  for (const [key, { pool, minutes }] of Object.entries(claudePools)) {
    const row = record(limits[key])
    const reset = typeof row?.resets_at === 'string' ? Date.parse(row.resets_at) : undefined
    const window = windowOf(row?.utilization, reset, minutes)
    if (window !== undefined) windows.push({ ...window, pool })
  }
  if (Array.isArray(limits.model_scoped)) {
    for (const raw of limits.model_scoped) {
      const row = record(raw)
      const name = label(row?.display_name)
      const reset = typeof row?.resets_at === 'string' ? Date.parse(row.resets_at) : undefined
      const window = windowOf(row?.utilization, reset, 10_080)
      if (name !== undefined && window !== undefined) windows.push({ ...window, label: name })
    }
  }
  const extra = record(limits.extra_usage)
  const window = windowOf(extra?.utilization, undefined)
  if (extra?.is_enabled === true && window !== undefined) windows.push({ ...window, pool: 'extra' })
  return { windows }
}

/** @param value Result of Grok CLI's local ACP billing extension.
 * @returns The active allowance and, if present, the separate prepaid wallet. */
export function grokQuota(value: unknown): QuotaValues {
  const config = record(record(value)?.config)
  const period = record(config?.currentPeriod)
  const start = isoInstant(period?.start ?? config?.billingPeriodStart)
  const reset = isoInstant(period?.end ?? config?.billingPeriodEnd)
  const minutes = start === undefined || reset === undefined || reset <= start ? undefined : (reset - start) / 60_000
  const month = typeof period?.type === 'string' && /^month(?:ly)?$/iu.test(period.type)
  const window = windowOf(config?.creditUsagePercent, reset, month || !Number.isInteger(minutes) ? undefined : minutes)
  const cents = finite(record(config?.prepaidBalance)?.val)
  return { windows: window === undefined ? [] : [month ? { ...window, period: 'month' } : window],
    ...(cents === undefined ? {} : { prepaidUsd: cents / 100 }) }
}

const antigravityPeriods: Readonly<Record<string, number>> = { 'Five Hour': 300, Weekly: 10_080 }

/** @param text Tab-delimited report from the official `agy --print /usage` command.
 * @returns Only recognized allowance rows. Epoch-zero reset timestamps are omitted. */
export function antigravityQuota(text: string): QuotaValues {
  const pools = new Map<string, (NativeQuotaWindow & { readonly minutes: number })[]>()
  for (const line of text.split(/\r?\n/u)) {
    const match = /^([^\t]+)\t(Five Hour|Weekly) Limit Remaining\t(\d+(?:\.\d+)?)%\t([^\t]*)$/u.exec(line)
    if (match === null) continue
    const name = label(match[1])
    const remaining = Number(match[3])
    if (name === undefined || remaining > 100) continue
    const minutes = antigravityPeriods[match[2]!]
    if (minutes === undefined) continue
    const window = windowOf(100 - remaining, isoInstant(match[4]), minutes)
    if (window === undefined) continue
    const pool = pools.get(name) ?? []
    pool.push({ ...window, label: name, minutes })
    pools.set(name, pool)
  }
  return { windows: [...pools.values()].flatMap(pool => pool.sort((a, b) => a.minutes - b.minutes)) }
}

/** @param value Result of the Copilot CLI SDK's `account.getQuota` RPC.
 * @returns The reported entitlement pools, not usage billed to a DSH turn. */
export function copilotQuota(value: unknown): QuotaValues {
  const entries = Object.entries(record(record(value)?.quotaSnapshots) ?? {})
  const windows: NativeQuotaWindow[] = []
  for (const [key, raw] of entries) {
    const row = record(raw)
    if (row === undefined || row.hasQuota === false) continue
    const name = label(key.replaceAll('_', ' '))
    if (name === undefined) continue
    if (row.isUnlimitedEntitlement === true || row.entitlementRequests === -1) {
      windows.push({ label: name, unlimited: true })
      continue
    }
    const remaining = finite(row.remainingPercentage)
    const window = windowOf(remaining === undefined || remaining > 100 ? undefined : 100 - remaining, isoInstant(row.resetDate))
    if (window !== undefined) windows.push({ ...window, label: name })
  }
  return { windows }
}

/** @param value JSON envelope from the OpenCode CLI's local usage limits endpoint.
 * @returns OpenCode Go windows only; Console spend budgets are not subscription balances. */
export function openCodeQuota(value: unknown): QuotaValues {
  const data = record(value)?.data
  if (data === null) return { windows: [], reason: 'opencode-console-required' }
  const go = record(record(data)?.go)
  const windows: NativeQuotaWindow[] = []
  for (const [name, minutes] of [['rolling', 300], ['weekly', 10_080], ['monthly', undefined]] as const) {
    const row = record(go?.[name])
    const percent = finite(row?.percent)
    if (percent === undefined || percent > 100) continue
    const window = windowOf(percent, row?.resetsAt, minutes)
    if (window !== undefined) windows.push({ ...window, label: 'OpenCode Go', ...(name === 'monthly' ? { period: 'month' } : {}) })
  }
  return { windows }
}

/** Accept only quota metadata at the browser Remote boundary. */
export function parseNativeQuota(value: unknown): NativeQuota {
  const body = record(value)
  const status = body?.status
  if (status === 'unsupported' || status === 'not-loaded') return { status }
  const refreshing = body?.refreshing === true ? { refreshing: true as const } : {}
  if (status === 'unavailable') {
    const reason = body?.reason
    return reason === 'opencode-console-required' || reason === 'zcode-plan-not-configured' || reason === 'zcode-plan-key-missing'
      ? { status, reason, ...refreshing } : { status, ...refreshing }
  }
  const observedAt = instant(body?.observedAt)
  if (status !== 'ready' || observedAt === undefined || !Array.isArray(body?.windows)) throw new TypeError('Invalid native quota')
  const windows = body.windows.map((raw: unknown): NativeQuotaWindow => {
    const row = record(raw)
    const window = windowOf(row?.usedPercent, row?.resetsAt, row?.minutes)
    if (window === undefined && row?.unlimited !== true) throw new TypeError('Invalid quota window')
    const name = label(row?.label)
    const pool = row?.pool
    const resetsOn = quotaResetDay(row?.resetsOn)
    return { ...window, ...(name === undefined ? {} : { label: name }),
      ...(row?.period === 'month' ? { period: 'month' } : {}),
      ...(row?.unlimited === true ? { unlimited: true } : {}),
      ...(resetsOn === undefined ? {} : { resetsOn }),
      ...(pool === 'tools' || pool === 'cursorIncluded' || pool === 'cursorAuto' || pool === 'cursorApi' || pool === 'all' || pool === 'oauth' || pool === 'opus' || pool === 'sonnet' || pool === 'extra' ? { pool } : {}) }
  })
  const credits = record(body.credits)
  const balance = finite(credits?.balance)
  const prepaidUsd = finite(body.prepaidUsd)
  return { status, observedAt, windows, ...refreshing, ...(prepaidUsd === undefined ? {} : { prepaidUsd }), ...(credits?.unlimited === true ? { credits: { unlimited: true } }
    : balance === undefined ? {} : { credits: { unlimited: false, balance } }) }
}

/** Durable last result of one Harness's quota probe. */
export interface NativeQuotaSlot {
  /** Remove the previous account before allowing a profile change. */
  clear?(): Promise<void>
  /** @returns The last stored result, if any. */
  load(): Promise<NativeQuota | undefined>
  /** @param quota - A settled probe result; ready values are stored, a reasoned unavailable state removes the entry. */
  save(quota: NativeQuota): void
}

/** Retain only this provider instance's most recent native quota attempt. Reads never start a process. */
export class NativeQuotaCache {
  private pending: Promise<NativeQuota> = Promise.resolve({ status: 'not-loaded' })
  private settled: NativeQuota | undefined
  private running = 0
  private probes = 0
  private slot: NativeQuotaSlot | undefined

  /** @param slot - Durable storage for this Harness; results are saved there once they settle. */
  persist(slot: NativeQuotaSlot): void {
    this.slot = slot
  }

  /** Model discovery returns before the native quota request and process shutdown finish. */
  async collectForProbe(work: () => Promise<QuotaValues>, signal: AbortSignal, close: () => Promise<void>): Promise<void> {
    this.probes++
    try {
      await this.collect(work, signal)
    } finally {
      try { await close() } finally { this.probes-- }
    }
  }

  /** @returns Whether a model probe still owns a native process. */
  get probing(): boolean { return this.probes > 0 }

  /** Detach late results from the previous account before removing its durable quota. */
  async forget(): Promise<void> {
    this.pending = Promise.resolve({ status: 'not-loaded' })
    this.settled = undefined
    await this.slot?.clear?.()
  }

  /** Remove only the durable quota entry without detaching an in-flight probe. */
  async clearStored(): Promise<void> {
    await this.slot?.clear?.()
  }

  /**
   * @returns The newest settled probe's quota or availability, without querying the product. While a
   * probe runs, the previous result (or the stored one after a restart) is returned at once; only
   * the very first probe is awaited.
   */
  async read(): Promise<NativeQuota> {
    if (this.running > 0) {
      const known = this.settled ?? await this.stored()
      if (known?.status === 'ready' || known?.status === 'unavailable') return { ...known, refreshing: true }
    }
    for (;;) {
      const pending = this.pending
      const result = await pending
      if (pending !== this.pending) continue
      return result.status === 'not-loaded' ? await this.stored() ?? result : result
    }
  }

  private async stored(): Promise<NativeQuota | undefined> {
    return this.slot?.load()
  }

  /** A failed or superseded background check cannot replace a known quota or a newer manual probe. */
  async refresh(work: () => Promise<QuotaValues | undefined>, signal: AbortSignal): Promise<void> {
    if (this.running || signal.aborted) return
    const before = this.pending
    const values = await work()
    if (!values || before !== this.pending || signal.aborted) return
    if (!values.windows.length && values.credits === undefined && values.prepaidUsd === undefined) return
    const ready: NativeQuota = { status: 'ready', observedAt: Date.now(), ...values }
    this.settled = ready
    this.pending = Promise.resolve(ready)
    this.slot?.save(ready)
  }

  /** Run a quota read with the supplied deadline without owning the client connection. */
  collect(work: () => Promise<QuotaValues>, signal: AbortSignal): Promise<NativeQuota> {
    const pending = new Promise<QuotaValues>((resolve, reject) => {
      signal.throwIfAborted()
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      void Promise.resolve().then(() => {
        signal.throwIfAborted()
        return work()
      }).then(values => {
        signal.removeEventListener('abort', abort)
        resolve(values)
      }, error => {
        signal.removeEventListener('abort', abort)
        reject(error)
      })
    }).then<NativeQuota>(({ reason, ...values }) => values.windows.length === 0 && values.credits === undefined && values.prepaidUsd === undefined
      ? reason === undefined ? { status: 'unavailable' } : { status: 'unavailable', reason }
      : { status: 'ready', observedAt: Date.now(), ...values })
      .catch((): NativeQuota => ({ status: 'unavailable' }))
      .then(result => {
        if (this.pending === pending) {
          this.settled = result
          this.slot?.save(result)
        }
        return result
      })
      .finally(() => { this.running -= 1 })
    this.running += 1
    this.pending = pending
    return pending
  }
}
