/**
 * Resilient multi-provider free translator and locale/inline-description helpers
 * for sidecar tool-call summaries (`mode === 'missing-or-translate'`).
 *
 * Uses zero-key public translation endpoints with automatic failover,
 * per-provider failure cooldown (circuit breaker), native batching, and an
 * in-memory LRU translation cache. All network requests go through an injectable
 * `fetch` (defaulting to Together's proxy-aware fetcher when wired by the plugin).
 * @module dsh-together/tool-summary-translate
 */
import type { ApprovalPromptLocale } from './auto-approve.ts'

/** Generic inline descriptions that do not count as a meaningful model-authored summary. */
const GENERIC_INLINE_SUMMARY = /^(?:run\s+\S+|run inline \S+ script|运行\s+\S+|运行内联\s+\S+\s+脚本|codex command|codex 命令|shell|bash|terminal|command|read|write|edit|grep|glob)$/iu

const HAN_SCRIPT_RE = /\p{Script=Han}/u
const NON_LATIN_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Thai}\p{Script=Devanagari}]/u

const DEFAULT_PROVIDER_TIMEOUT_MS = 4_500
const DEFAULT_CACHE_SIZE = 512
const BASE_COOLDOWN_MS = 2 * 60_000
const MAX_COOLDOWN_MS = 10 * 60_000
const MAX_BATCH_CHARS = 1_800
const MAX_DICT_BATCH_ITEMS = 16

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Extract a meaningful, non-generic inline description from a tool call's raw
 * JSON arguments, or `undefined` when none is present.
 */
export function extractMeaningfulInlineSummary(toolName: string, rawArgs: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(rawArgs)
    if (!isRecord(parsed)) return undefined
    const candidates = [parsed.toolSummary, parsed.description, parsed.justification, parsed.title]
    const command = typeof parsed.command === 'string' ? parsed.command.trim() : ''
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue
      const trimmed = candidate.replace(/\s+/gu, ' ').trim()
      if (trimmed.length < 2) continue
      if (GENERIC_INLINE_SUMMARY.test(trimmed)) continue
      if (command !== '' && (trimmed === command || trimmed === `Run ${command}` || trimmed === `运行 ${command}`)) continue
      if (trimmed.toLowerCase() === toolName.toLowerCase()) continue
      return trimmed
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Determine whether a tool call already carries a meaningful, non-generic
 * inline description (used by `missing-only` and `missing-or-translate` modes).
 */
export function hasMeaningfulInlineSummary(toolName: string, rawArgs: string): boolean {
  return extractMeaningfulInlineSummary(toolName, rawArgs) !== undefined
}

/**
 * Check whether `text` already matches the requested display locale so we avoid
 * unnecessary translation requests.
 */
export function matchesTargetLocale(text: string, locale: ApprovalPromptLocale): boolean {
  const trimmed = text.trim()
  if (trimmed === '') return true
  if (locale === 'zh') return HAN_SCRIPT_RE.test(trimmed)
  return !NON_LATIN_SCRIPT_RE.test(trimmed)
}

export interface TranslationResult {
  readonly text: string
  readonly provider: string
}

export interface TranslateBatchOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface MultiProviderTranslatorOptions {
  readonly fetcher?: typeof fetch
  readonly now?: () => number
  readonly providerTimeoutMs?: number
  readonly baseCooldownMs?: number
  readonly maxCacheEntries?: number
}

interface ProviderHealth {
  consecutiveFailures: number
  cooldownUntil: number
}

interface TranslationProvider {
  readonly id: string
  translateBatch(
    texts: readonly string[],
    target: ApprovalPromptLocale,
    signal: AbortSignal,
  ): Promise<readonly (string | undefined)[]>
}

function combinedSignal(timeoutMs: number, parent?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const onParentAbort = () => { controller.abort(parent?.reason) }
  if (parent !== undefined) {
    if (parent.aborted) {
      controller.abort(parent.reason)
      return { signal: controller.signal, cleanup: () => {} }
    }
    parent.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(new Error('translation timeout')), timeoutMs)
  timer.unref?.()
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      parent?.removeEventListener('abort', onParentAbort)
    },
  }
}

/**
 * Multi-provider free translation client with automatic failover, circuit
 * breaker cooldowns, batching, and LRU caching.
 *
 * Provider chain (all zero-key; caller falls back to sidecar LLM if all fail):
 * 1. `google-dict` — `clients5.google.com/translate_a/t` (native multi-`q` JSON array batch)
 * 2. `google-gtx` — `translate.googleapis.com/translate_a/single` (independent host/endpoint)
 * 3. `mymemory` — `api.mymemory.translated.net/get` (independent non-Google vendor, CN-accessible)
 */
export class MultiProviderTranslator {
  private readonly fetcher: typeof fetch
  private readonly now: () => number
  private readonly providerTimeoutMs: number
  private readonly baseCooldownMs: number
  private readonly maxCacheEntries: number

  private readonly cache = new Map<string, TranslationResult>()
  private readonly health = new Map<string, ProviderHealth>()
  private readonly providers: readonly TranslationProvider[]

  constructor(options: MultiProviderTranslatorOptions = {}) {
    this.fetcher = options.fetcher ?? fetch
    this.now = options.now ?? Date.now
    this.providerTimeoutMs = Math.max(500, options.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS)
    this.baseCooldownMs = Math.max(1_000, options.baseCooldownMs ?? BASE_COOLDOWN_MS)
    this.maxCacheEntries = Math.max(16, options.maxCacheEntries ?? DEFAULT_CACHE_SIZE)
    this.providers = [
      { id: 'google-dict', translateBatch: (texts, target, signal) => this.translateWithGoogleDict(texts, target, signal) },
      { id: 'google-gtx', translateBatch: (texts, target, signal) => this.translateWithGoogleGtx(texts, target, signal) },
      { id: 'mymemory', translateBatch: (texts, target, signal) => this.translateWithMyMemory(texts, target, signal) },
    ]
  }

  /** Clear cached translations. */
  clearCache(): void {
    this.cache.clear()
  }

  /**
   * Translate a batch of short single-line descriptions to `target`.
   * Returns a map from original input string to translated result for all items
   * that succeeded; any missing entries can fall back to the sidecar LLM.
   */
  async translateBatch(
    inputs: readonly string[],
    target: ApprovalPromptLocale,
    options: TranslateBatchOptions = {},
  ): Promise<Map<string, TranslationResult>> {
    const resolved = new Map<string, TranslationResult>()
    const pending: string[] = []
    const seen = new Set<string>()

    for (const raw of inputs) {
      const normalized = raw.replace(/\s+/gu, ' ').trim()
      if (normalized === '' || seen.has(normalized)) continue
      seen.add(normalized)
      const cached = this.getCached(target, normalized)
      if (cached !== undefined) {
        resolved.set(raw, cached)
      } else {
        pending.push(raw)
      }
    }

    if (pending.length === 0) return resolved

    const remaining = new Map<string, string>() // normalized -> raw
    for (const raw of pending) {
      remaining.set(raw.replace(/\s+/gu, ' ').trim(), raw)
    }

    const attemptTimeout = Math.min(this.providerTimeoutMs, options.timeoutMs ?? this.providerTimeoutMs)

    for (const provider of this.providers) {
      if (remaining.size === 0) break
      if (options.signal?.aborted) break
      if (this.inCooldown(provider.id)) continue

      const batchNormalized = [...remaining.keys()]
      const { signal, cleanup } = combinedSignal(attemptTimeout, options.signal)
      try {
        const outputs = await provider.translateBatch(batchNormalized, target, signal)
        let produced = 0
        for (let i = 0; i < batchNormalized.length; i += 1) {
          const source = batchNormalized[i]!
          const translated = outputs[i]?.replace(/\s+/gu, ' ').trim()
          if (translated === undefined || translated === '') continue
          const result: TranslationResult = { text: translated, provider: provider.id }
          this.setCached(target, source, result)
          const raw = remaining.get(source)
          if (raw !== undefined) resolved.set(raw, result)
          remaining.delete(source)
          produced += 1
        }
        if (produced > 0) {
          this.recordSuccess(provider.id)
        } else {
          this.recordFailure(provider.id)
        }
      } catch {
        // Do not penalize providers when aborted by the caller's own signal.
        if (!options.signal?.aborted) this.recordFailure(provider.id)
      } finally {
        cleanup()
      }
    }

    return resolved
  }

  private cacheKey(locale: ApprovalPromptLocale, normalized: string): string {
    return `${locale}\u0000${normalized}`
  }

  private getCached(locale: ApprovalPromptLocale, normalized: string): TranslationResult | undefined {
    const key = this.cacheKey(locale, normalized)
    const entry = this.cache.get(key)
    if (entry === undefined) return undefined
    this.cache.delete(key)
    this.cache.set(key, entry)
    return entry
  }

  private setCached(locale: ApprovalPromptLocale, normalized: string, value: TranslationResult): void {
    const key = this.cacheKey(locale, normalized)
    this.cache.delete(key)
    this.cache.set(key, value)
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }

  private inCooldown(providerId: string): boolean {
    const state = this.health.get(providerId)
    return state !== undefined && this.now() < state.cooldownUntil
  }

  private recordSuccess(providerId: string): void {
    this.health.set(providerId, { consecutiveFailures: 0, cooldownUntil: 0 })
  }

  private recordFailure(providerId: string): void {
    const prev = this.health.get(providerId)
    const failures = (prev?.consecutiveFailures ?? 0) + 1
    const backoff = Math.min(MAX_COOLDOWN_MS, this.baseCooldownMs * 2 ** Math.min(failures - 1, 3))
    this.health.set(providerId, {
      consecutiveFailures: failures,
      cooldownUntil: this.now() + backoff,
    })
  }

  /**
   * Native multi-item POST endpoint (`clients5.google.com/translate_a/t`),
   * returning a 1:1 JSON array of `[translatedText, detectedLang]` pairs (or
   * strings when `sl` is explicit) with zero delimiter ambiguity.
   */
  private async translateWithGoogleDict(
    texts: readonly string[],
    target: ApprovalPromptLocale,
    signal: AbortSignal,
  ): Promise<readonly (string | undefined)[]> {
    const tl = target === 'zh' ? 'zh-CN' : 'en'
    const results: (string | undefined)[] = []

    for (let offset = 0; offset < texts.length; offset += MAX_DICT_BATCH_ITEMS) {
      const slice = texts.slice(offset, offset + MAX_DICT_BATCH_ITEMS)
      const body = new URLSearchParams()
      for (const text of slice) body.append('q', text)
      const response = await this.fetcher(
        `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${encodeURIComponent(tl)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: body.toString(),
          signal,
        },
      )
      if (!response.ok) throw new Error(`google-dict HTTP ${response.status}`)
      const payload: unknown = await response.json()
      if (!Array.isArray(payload) || payload.length !== slice.length) {
        throw new Error('google-dict returned malformed array')
      }
      for (const item of payload) {
        if (typeof item === 'string') {
          results.push(item.trim())
        } else if (Array.isArray(item) && typeof item[0] === 'string') {
          results.push(item[0].trim())
        } else {
          results.push(undefined)
        }
      }
    }

    return results
  }

  private async translateWithGoogleGtx(
    texts: readonly string[],
    target: ApprovalPromptLocale,
    signal: AbortSignal,
  ): Promise<readonly (string | undefined)[]> {
    const tl = target === 'zh' ? 'zh-CN' : 'en'
    const results: (string | undefined)[] = new Array(texts.length).fill(undefined)

    const chunks: number[][] = []
    let current: number[] = []
    let currentChars = 0
    for (let i = 0; i < texts.length; i += 1) {
      const len = texts[i]!.length + 1
      if (current.length > 0 && currentChars + len > MAX_BATCH_CHARS) {
        chunks.push(current)
        current = []
        currentChars = 0
      }
      current.push(i)
      currentChars += len
    }
    if (current.length > 0) chunks.push(current)

    for (const indices of chunks) {
      const joined = indices.map(i => texts[i]!).join('\n')
      const body = new URLSearchParams({ q: joined })
      const response = await this.fetcher(
        `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(tl)}&dt=t`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: body.toString(),
          signal,
        },
      )
      if (!response.ok) throw new Error(`google-gtx HTTP ${response.status}`)
      const payload: unknown = await response.json()
      if (!Array.isArray(payload) || !Array.isArray(payload[0])) {
        throw new Error('google-gtx returned malformed payload')
      }
      let combined = ''
      for (const segment of payload[0]) {
        if (Array.isArray(segment) && typeof segment[0] === 'string') {
          combined += segment[0]
        }
      }
      if (indices.length === 1) {
        results[indices[0]!] = combined.trim()
      } else {
        const lines = combined.split(/\r?\n/u)
        if (lines.length === indices.length) {
          for (let j = 0; j < indices.length; j += 1) {
            results[indices[j]!] = lines[j]?.trim()
          }
        } else {
          for (const idx of indices) {
            results[idx] = await this.translateSingleGoogleGtx(texts[idx]!, tl, signal)
          }
        }
      }
    }

    return results
  }

  private async translateSingleGoogleGtx(text: string, tl: string, signal: AbortSignal): Promise<string | undefined> {
    const body = new URLSearchParams({ q: text })
    const response = await this.fetcher(
      `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(tl)}&dt=t`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: body.toString(),
        signal,
      },
    )
    if (!response.ok) throw new Error(`google-gtx HTTP ${response.status}`)
    const payload: unknown = await response.json()
    if (!Array.isArray(payload) || !Array.isArray(payload[0])) return undefined
    let combined = ''
    for (const segment of payload[0]) {
      if (Array.isArray(segment) && typeof segment[0] === 'string') combined += segment[0]
    }
    return combined.trim()
  }

  private async translateWithMyMemory(
    texts: readonly string[],
    target: ApprovalPromptLocale,
    signal: AbortSignal,
  ): Promise<readonly (string | undefined)[]> {
    const results: (string | undefined)[] = []
    let failures = 0
    for (const text of texts) {
      const langpair = target === 'zh'
        ? 'en|zh-CN'
        : (HAN_SCRIPT_RE.test(text) ? 'zh-CN|en' : 'autodetect|en')
      const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(langpair)}`
      const response = await this.fetcher(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal,
      })
      if (!response.ok) {
        failures += 1
        if (failures >= 2 || response.status === 429) throw new Error(`mymemory HTTP ${response.status}`)
        results.push(undefined)
        continue
      }
      const payload: unknown = await response.json()
      const status = isRecord(payload) ? Number(payload.responseStatus) : 0
      const translated = isRecord(payload) && isRecord(payload.responseData) && typeof payload.responseData.translatedText === 'string'
        ? payload.responseData.translatedText.trim()
        : ''
      if (status !== 200 || translated === '' || /^MYMEMORY WARNING:/iu.test(translated)) {
        failures += 1
        if (failures >= 2 || status === 429) throw new Error(`mymemory status ${status}`)
        results.push(undefined)
        continue
      }
      results.push(translated)
    }
    return results
  }
}
