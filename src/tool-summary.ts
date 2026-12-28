/**
 * Opt-in sidecar lightweight LLM summarizer & multi-provider translator for
 * tool calls across all Harnesses (DSH native, Codex, Claude Code, ZCode, and
 * all ACP harnesses) and all tools.
 *
 * Observes durable `session/event` (`tool/call`) asynchronously without ever
 * blocking tool execution or slowing down the agent loop:
 * - Parallel tool calls are coalesced within a short micro-batch window and
 *   summarized (or translated) in a single request to reduce API pressure.
 * - Concurrency is bounded by user-configurable `maxConcurrency` with a FIFO
 *   queue and no per-turn cap.
 * - In `missing-or-translate` mode, existing foreign-language inline
 *   descriptions are translated via free multi-provider APIs (with circuit
 *   breaker failover and automatic sidecar LLM fallback), while missing
 *   descriptions are summarized by the sidecar LLM.
 * @module dsh-together/tool-summary
 */
import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId, type LlmRuntime, type RequestUserInput } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { parseLocaleTag, recordObservedLocale, resolveApprovalLocale, type ApprovalPromptLocale } from './auto-approve.ts'
import { automaticReviewModel, providerCatalog, type ReviewModelSelection } from './review-model.ts'
import { ToolSummaryStore, type ToolSummaryRecord } from './tool-summary-store.ts'
import {
  MultiProviderTranslator,
  extractMeaningfulInlineSummary,
  matchesTargetLocale,
} from './tool-summary-translate.ts'

export type { ToolSummaryRecord } from './tool-summary-store.ts'
export {
  MultiProviderTranslator,
  extractMeaningfulInlineSummary,
  hasMeaningfulInlineSummary,
  matchesTargetLocale,
} from './tool-summary-translate.ts'

/** Which tool calls the sidecar summarizer processes when enabled. */
export type ToolSummaryMode = 'all' | 'missing-only' | 'missing-or-translate'

/** Output language for sidecar tool summaries: follow DSH UI locale or force zh/en. */
export type ToolSummaryLanguage = 'auto' | 'zh' | 'en'

/** User-facing settings persisted for the sidecar tool summarizer. */
export interface ToolSummarySettings {
  /** Master opt-in switch; when false, event observation is a single boolean no-op. */
  readonly enabled: boolean
  /** Registered DSH LLM provider ID; leave empty with `model` for automatic fast-model routing. */
  readonly provider: string
  /** Registered DSH model ID; leave empty with `provider` for automatic fast-model routing. */
  readonly model: string
  /** Summarize all tools, only missing descriptions, or supplement missing & translate other languages. */
  readonly mode: ToolSummaryMode
  /** Output language: `'auto'` follows DSH locale, or `'zh'` / `'en'` to override explicitly. */
  readonly language: ToolSummaryLanguage
  /** Per-request timeout in milliseconds. */
  readonly timeoutMs: number
  /** Maximum concurrent in-flight summary/translation requests (overflow queues automatically). */
  readonly maxConcurrency: number
}

export const DEFAULT_TOOL_SUMMARY_SETTINGS: ToolSummarySettings = {
  enabled: false,
  provider: '',
  model: '',
  mode: 'all',
  language: 'auto',
  timeoutMs: 12_000,
  maxConcurrency: 2,
}

const MIN_TIMEOUT_MS = 2_000
const MAX_TIMEOUT_MS = 60_000
const MIN_CONCURRENCY = 1
const MAX_CONCURRENCY = 8
const DEFAULT_MAX_QUEUE_SIZE = 256
const DEFAULT_BATCH_WINDOW_MS = 80
const DEFAULT_MAX_BATCH_SIZE = 10
const MAX_CONTEXT_SESSIONS = 32
const MAX_DEDUPE_ENTRIES = 512
const MAX_ARGS_PROMPT_CHARS = 700
const MAX_CONTEXT_SNIPPET_CHARS = 260
const AUTO_MODEL_CACHE_TTL_MS = 60_000

/** Synthetic internal tools whose cards already carry bespoke localized titles. */
const SKIPPED_TOOLS = new Set(['federated_handoff', 'intelligent_ui_summarize'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.floor(value)))
}

function parseMode(value: unknown): ToolSummaryMode {
  if (value === 'missing-only' || value === 'missing-or-translate') return value
  return 'all'
}

function parseLanguage(value: unknown): ToolSummaryLanguage {
  if (value === 'zh' || value === 'en') return value
  return 'auto'
}

/** Validate and normalize one settings document against defaults. */
export function parseToolSummarySettings(value: unknown): ToolSummarySettings {
  const input = isRecord(value) ? value : {}
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : DEFAULT_TOOL_SUMMARY_SETTINGS.enabled,
    provider: typeof input.provider === 'string' && input.provider.trim() !== '' ? input.provider.trim() : '',
    model: typeof input.model === 'string' && input.model.trim() !== '' ? input.model.trim() : '',
    mode: parseMode(input.mode),
    language: parseLanguage(input.language),
    timeoutMs: clampInt(input.timeoutMs, DEFAULT_TOOL_SUMMARY_SETTINGS.timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    maxConcurrency: clampInt(
      input.maxConcurrency,
      DEFAULT_TOOL_SUMMARY_SETTINGS.maxConcurrency,
      MIN_CONCURRENCY,
      MAX_CONCURRENCY,
    ),
  }
}

/** Default path for the sidecar tool summary settings JSON file. */
export function toolSummarySettingsPath(dshHome?: string): string {
  const home = dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(resolve(home), 'federated-harness', 'tool-summary.json')
}

/** Atomic JSON settings store with synchronous in-memory snapshot for hot-path event reads. */
export class ToolSummarySettingsStore {
  private cached: ToolSummarySettings | undefined
  private write: Promise<void> = Promise.resolve()

  constructor(private readonly path: string = toolSummarySettingsPath()) {}

  snapshot(): ToolSummarySettings | undefined {
    return this.cached
  }

  async read(): Promise<ToolSummarySettings> {
    if (this.cached !== undefined) return this.cached
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      this.cached ??= parseToolSummarySettings(parsed)
    } catch {
      this.cached ??= DEFAULT_TOOL_SUMMARY_SETTINGS
    }
    return this.cached
  }

  async save(value: unknown): Promise<ToolSummarySettings> {
    const current = await this.read()
    const merged = isRecord(value) ? { ...current, ...value } : value
    const next = parseToolSummarySettings(merged)
    this.write = this.write.catch(() => {}).then(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
      const temporary = `${this.path}.${randomUUID()}.tmp`
      const handle = await open(temporary, 'w', 0o600)
      try {
        await handle.writeFile(`${JSON.stringify(next, null, 2)}\n`, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(temporary, this.path)
    })
    await this.write
    this.cached = next
    return next
  }
}

function clipText(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/gu, ' ').trim()
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1)}…`
}

function extractMessageText(content: readonly unknown[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      parts.push(block.text.trim())
    }
  }
  return parts.join(' ')
}

/** Normalize arguments for prompt input and content-hash deduplication. */
function compactArgsForPrompt(rawArgs: string): string {
  const trimmed = rawArgs.trim()
  if (trimmed === '' || trimmed === '{}') return '{}'
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (isRecord(parsed)) {
      const compact: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') {
          // Avoid dumping huge file contents / patches into the tiny summarizer prompt.
          const limit = key === 'command' || key === 'CommandLine' || key === 'cmd' ? 280 : 140
          compact[key] = value.length > limit ? `${value.slice(0, limit)}…` : value
        } else if (typeof value === 'number' || typeof value === 'boolean') {
          compact[key] = value
        } else if (Array.isArray(value)) {
          compact[key] = value.slice(0, 6)
        }
      }
      return clipText(JSON.stringify(compact), MAX_ARGS_PROMPT_CHARS)
    }
  } catch {
    // Fall back to raw clipped text.
  }
  return clipText(trimmed, MAX_ARGS_PROMPT_CHARS)
}

/** Clean one LLM or translator output into a crisp single-line summary, or return undefined if unusable. */
export function sanitizeSummaryText(raw: string, locale: ApprovalPromptLocale): string | undefined {
  const firstLine = raw
    .split(/\r?\n/u)
    .map(line => line.trim())
    .find(line => line !== '' && !line.startsWith('```'))
  if (firstLine === undefined) return undefined
  let cleaned = firstLine
    .replace(/^[-*•\d.)\s]+/u, '')
    .replace(/^(?:摘要|描述|总结|Summary|Description)\s*[:：]\s*/iu, '')
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/gu, '')
    .replace(/[。.;；!！]+$/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  if (cleaned.length < 2) return undefined
  const maxChars = locale === 'zh' ? 36 : 80
  if (cleaned.length > maxChars) cleaned = `${cleaned.slice(0, maxChars - 1)}…`
  return cleaned
}

/**
 * Parse a batched JSON object/array (or numbered-line fallback) returned by the
 * sidecar LLM into a map of `index -> sanitized summary`.
 */
export function parseBatchSummaryResponse(
  raw: string,
  count: number,
  locale: ApprovalPromptLocale,
): Map<number, string> {
  const results = new Map<number, string>()
  if (count <= 0) return results

  const stripped = raw
    .trim()
    .replace(/^```(?:json)?\s*/iu, '')
    .replace(/\s*```$/u, '')
    .trim()

  const tryParseJson = (candidate: string): boolean => {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (Array.isArray(parsed)) {
        for (let i = 0; i < Math.min(count, parsed.length); i += 1) {
          if (typeof parsed[i] !== 'string') continue
          const clean = sanitizeSummaryText(parsed[i] as string, locale)
          if (clean !== undefined) results.set(i, clean)
        }
        return results.size > 0
      }
      if (isRecord(parsed)) {
        for (let i = 0; i < count; i += 1) {
          const rawValue = parsed[String(i)] ?? parsed[`[${i}]`]
          if (typeof rawValue !== 'string') continue
          const clean = sanitizeSummaryText(rawValue, locale)
          if (clean !== undefined) results.set(i, clean)
        }
        return results.size > 0
      }
    } catch {
      return false
    }
    return false
  }

  if (tryParseJson(stripped)) return results

  const firstBrace = stripped.indexOf('{')
  const lastBrace = stripped.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace && tryParseJson(stripped.slice(firstBrace, lastBrace + 1))) {
    return results
  }

  const firstBracket = stripped.indexOf('[')
  const lastBracket = stripped.lastIndexOf(']')
  if (firstBracket >= 0 && lastBracket > firstBracket && tryParseJson(stripped.slice(firstBracket, lastBracket + 1))) {
    return results
  }

  // Fallback for non-JSON indexed lines such as `[0] 检查 Git 状态` or `0: Read file`.
  for (const line of stripped.split(/\r?\n/u)) {
    const match = /^\s*(?:\[(\d+)\]|(\d+)\s*[:：.\-)])\s*(.+)$/u.exec(line)
    if (!match) continue
    const idx = Number.parseInt(match[1] ?? match[2] ?? '', 10)
    if (!Number.isInteger(idx) || idx < 0 || idx >= count) continue
    const clean = sanitizeSummaryText(match[3] ?? '', locale)
    if (clean !== undefined && !results.has(idx)) results.set(idx, clean)
  }

  return results
}

function singleSystemPromptFor(locale: ApprovalPromptLocale): string {
  if (locale === 'zh') {
    return [
      '你是开发助手界面的工具调用标题生成器。',
      '根据工具名、参数和最近上下文，用一句极简中文动词短语描述这次工具调用的具体目的。',
      '规则：',
      '1. 只输出短语本身，不要引号、编号、Markdown、前缀或句号。',
      '2. 控制在 6 到 20 个字以内，突出具体对象或意图（例如：检查 Git 状态与变更、读取自动审批配置、搜索端口监听代码、运行协议单元测试）。',
      '3. 不要直接照抄原始命令或长路径；如果参数有明确文件名或模块名，可简短保留关键名。',
    ].join('\n')
  }
  return [
    'You write concise UI titles for developer tool calls.',
    'Given a tool name, arguments, and brief context, output ONE short verb phrase describing the concrete intent.',
    'Rules:',
    '1. Output ONLY the phrase: no quotes, bullets, markdown, labels, or trailing period.',
    '2. Keep it to 3-9 words (<= 55 chars), naming the concrete target or goal (e.g. "Check git status and diff", "Read auto-approve settings", "Run protocol unit tests").',
    '3. Do not echo raw shell syntax or long paths; keep only the key filename or concept when helpful.',
  ].join('\n')
}

function batchSystemPromptFor(locale: ApprovalPromptLocale): string {
  if (locale === 'zh') {
    return [
      '你是开发助手界面的工具调用标题生成器。',
      '用户会提供多条并行工具调用（编号 [0], [1], ...）。请为每一条生成一句极简中文动词短语描述具体目的。',
      '规则：',
      '1. 只输出一个合法 JSON 对象，键为对应编号字符串（如 {"0":"检查 Git 状态","1":"读取自动审批配置"}），不要 Markdown 代码块或任何额外解释。',
      '2. 每条控制在 6 到 20 个字以内，不含引号、编号、前缀或句号。',
      '3. 不要直接照抄原始命令或长路径；如有明确文件名或模块名，可简短保留关键名。',
    ].join('\n')
  }
  return [
    'You write concise UI titles for developer tool calls.',
    'The user provides multiple parallel tool calls numbered [0], [1], ...; write one short verb phrase for each.',
    'Rules:',
    '1. Output ONLY a valid JSON object mapping each index string to its phrase (e.g. {"0":"Check git status","1":"Read auto-approve settings"}), with no markdown fences or extra text.',
    '2. Keep each phrase to 3-9 words (<= 55 chars), with no quotes, numbering, labels, or trailing period.',
    '3. Do not echo raw shell syntax or long paths; keep only the key filename or concept when helpful.',
  ].join('\n')
}

function translateFallbackSystemPromptFor(locale: ApprovalPromptLocale): string {
  if (locale === 'zh') {
    return [
      '你是开发工具界面短语翻译器。',
      '将用户给出的每条工具调用简短描述翻译成自然、简洁的中文动词短语（保留必要的技术名词或文件名）。',
      '只输出合法 JSON 对象，键为对应编号字符串（如 {"0":"检查仓库状态","1":"运行单元测试"}），不要 Markdown 代码块或任何额外内容。',
    ].join('\n')
  }
  return [
    'You translate short developer tool-call UI labels into concise natural English verb phrases.',
    'Keep key filenames or technical terms intact.',
    'Output ONLY a valid JSON object mapping each index string to its translated phrase (e.g. {"0":"Check repository status"}), with no markdown fences or extra text.',
  ].join('\n')
}

interface SessionContextState {
  userSnippet?: string
  assistantSnippet?: string
}

type JobKind = 'summarize' | 'translate'

interface PendingJob {
  readonly kind: JobKind
  readonly key: string
  readonly sessionId: string
  readonly callId: string
  readonly toolName: string
  readonly compactArgs: string
  readonly dedupeKey: string
  readonly locale: ApprovalPromptLocale
  readonly inlineSummary?: string
  readonly userSnippet?: string
  readonly assistantSnippet?: string
  readonly cwd?: string
}

type SummaryLlm = Pick<LlmRuntime, 'stream'>

export interface ToolSummaryServiceOptions {
  readonly now?: () => number
  readonly maxConcurrency?: number
  readonly maxQueueSize?: number
  readonly batchWindowMs?: number
  readonly maxBatchSize?: number
  readonly fetcher?: typeof fetch
  readonly translator?: MultiProviderTranslator
}

/**
 * Asynchronous, bounded sidecar tool-call summarizer & translator supporting
 * all Harnesses and all tools via DSH's registered LLM providers and resilient
 * free translation endpoints.
 */
export class ToolSummaryService {
  private readonly loadModels: ReturnType<typeof providerCatalog>
  private readonly now: () => number
  private readonly fallbackMaxConcurrency: number
  private readonly maxQueueSize: number
  private readonly batchWindowMs: number
  private readonly maxBatchSize: number
  private readonly translator: MultiProviderTranslator

  private readonly contexts = new Map<string, SessionContextState>()
  private readonly dedupeCache = new Map<string, { summary: string; provider: string; model: string }>()
  private readonly queue: PendingJob[] = []
  private readonly queuedKeys = new Set<string>()
  private readonly inflightKeys = new Set<string>()
  private readonly activeControllers = new Set<AbortController>()
  private activeWorkers = 0
  private batchTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private observedLocale: string | undefined
  private autoModelCache: { value: ReviewModelSelection | undefined; expiresAt: number } | undefined

  constructor(
    private readonly ctx: Context,
    private readonly settingsStore: ToolSummarySettingsStore,
    private readonly summaryStore: ToolSummaryStore,
    options: ToolSummaryServiceOptions = {},
  ) {
    this.loadModels = providerCatalog(ctx)
    this.now = options.now ?? Date.now
    this.fallbackMaxConcurrency = clampInt(
      options.maxConcurrency,
      DEFAULT_TOOL_SUMMARY_SETTINGS.maxConcurrency,
      MIN_CONCURRENCY,
      MAX_CONCURRENCY,
    )
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE)
    this.batchWindowMs = Math.max(0, options.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS)
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE)
    this.translator = options.translator ?? new MultiProviderTranslator({
      ...(options.fetcher === undefined ? {} : { fetcher: options.fetcher }),
      now: this.now,
    })
    // Warm settings cache once on startup without blocking plugin load.
    void this.settingsStore.read().catch(() => {})
  }

  /** Record client UI locale (`X-DSH-Locale` / `Accept-Language`) as fallback when DSH locale preference is automatic. */
  observeLocale(header: string | undefined): void {
    const first = parseLocaleTag(header)
    if (first !== undefined) {
      this.observedLocale = first
      recordObservedLocale(this.ctx, first)
    }
  }

  /** @returns Automatically detected DSH display locale (`'zh'` or `'en'`). */
  detectedLocale(): ApprovalPromptLocale {
    return resolveApprovalLocale(this.ctx, this.observedLocale)
  }

  /** @returns Active summary output locale (`'zh'` or `'en'`), honoring explicit `settings.language` override. */
  locale(): ApprovalPromptLocale {
    const configured = this.settingsStore.snapshot()?.language
    if (configured === 'zh' || configured === 'en') return configured
    return this.detectedLocale()
  }

  /** @returns Registered DSH LLM providers and models for the settings picker. */
  models(): ReturnType<ReturnType<typeof providerCatalog>> {
    return this.loadModels()
  }

  /** @returns Synchronous cached enabled flag (false until settings warm or user enables). */
  isEnabled(): boolean {
    return this.settingsStore.snapshot()?.enabled === true
  }

  async settings(): Promise<ToolSummarySettings> {
    return this.settingsStore.read()
  }

  async saveSettings(value: unknown): Promise<ToolSummarySettings> {
    const saved = await this.settingsStore.save(value)
    this.autoModelCache = undefined
    if (!saved.enabled) {
      this.clearBatchTimer()
      this.queue.length = 0
      this.queuedKeys.clear()
    } else if (this.queue.length > 0) {
      this.pump()
    }
    return saved
  }

  isHydrated(sessionId: string): boolean {
    return this.summaryStore.isHydrated(sessionId)
  }

  revision(sessionId: string): number {
    return this.summaryStore.revision(sessionId)
  }

  list(sessionId: string, since = 0): readonly ToolSummaryRecord[] {
    return this.summaryStore.list(sessionId, since)
  }

  clearCache(): void {
    this.dedupeCache.clear()
    this.translator.clearCache()
    this.summaryStore.clear()
  }

  /**
   * Observe one global DSH `session/event`. Must remain synchronous, non-throwing,
   * and effectively O(1) when disabled.
   */
  observeSessionEvent(session: Session, event: SessionEvent): void {
    if (this.disposed) return
    const settings = this.settingsStore.snapshot()
    if (settings === undefined || !settings.enabled) return

    const sessionId = String(session.id)
    if (event.type === 'user/message') {
      const text = clipText(extractMessageText(event.data.content), MAX_CONTEXT_SNIPPET_CHARS)
      if (text !== '') {
        const state = this.sessionContext(sessionId)
        state.userSnippet = text
      }
      return
    }
    if (event.type === 'assistant/message') {
      const text = clipText(extractMessageText(event.data.message.content), MAX_CONTEXT_SNIPPET_CHARS)
      if (text !== '') {
        const state = this.sessionContext(sessionId)
        state.assistantSnippet = text
      }
      return
    }
    if (event.type !== 'tool/call') return

    const toolName = event.data.name
    if (SKIPPED_TOOLS.has(toolName)) return
    const callId = String(event.data.callId)
    if (callId === '') return

    const rawArgs = typeof event.data.arguments === 'string' ? event.data.arguments : ''
    const locale = this.locale()
    const inlineSummary = extractMeaningfulInlineSummary(toolName, rawArgs)

    let kind: JobKind = 'summarize'
    if (settings.mode === 'missing-only') {
      if (inlineSummary !== undefined) return
    } else if (settings.mode === 'missing-or-translate') {
      if (inlineSummary !== undefined) {
        if (matchesTargetLocale(inlineSummary, locale)) return
        kind = 'translate'
      }
    }

    const key = `${sessionId}\u0000${callId}`
    if (this.inflightKeys.has(key) || this.queuedKeys.has(key)) return
    if (this.summaryStore.get(sessionId, callId) !== undefined) return

    const compactArgs = compactArgsForPrompt(rawArgs)
    const dedupeKey = kind === 'translate'
      ? `tr\u0000${locale}\u0000${inlineSummary!}`
      : `sum\u0000${locale}\u0000${toolName}\u0000${compactArgs}`

    const cached = this.dedupeCache.get(dedupeKey)
    if (cached !== undefined) {
      this.dedupeCache.delete(dedupeKey)
      this.dedupeCache.set(dedupeKey, cached)
      this.summaryStore.put({
        sessionId,
        callId,
        toolName,
        summary: cached.summary,
        locale,
        ...(cached.provider === '' ? {} : { provider: cached.provider }),
        ...(cached.model === '' ? {} : { model: cached.model }),
        createdAt: this.now(),
      })
      return
    }

    const state = this.sessionContext(sessionId)
    const job: PendingJob = {
      kind,
      key,
      sessionId,
      callId,
      toolName,
      compactArgs,
      dedupeKey,
      locale,
      ...(inlineSummary === undefined ? {} : { inlineSummary }),
      ...(state.userSnippet === undefined ? {} : { userSnippet: state.userSnippet }),
      ...(state.assistantSnippet === undefined ? {} : { assistantSnippet: state.assistantSnippet }),
      ...(session.header.cwd === undefined ? {} : { cwd: session.header.cwd }),
    }

    if (this.queue.length >= this.maxQueueSize) {
      const dropped = this.queue.shift()
      if (dropped !== undefined) this.queuedKeys.delete(dropped.key)
    }
    this.queue.push(job)
    this.queuedKeys.add(key)
    this.schedulePump()
  }

  /** Wait until all currently queued, scheduled, and in-flight summaries finish (useful for tests). */
  async drain(): Promise<void> {
    while (this.activeWorkers > 0 || this.queue.length > 0 || this.batchTimer !== undefined) {
      await new Promise<void>(resolve => setTimeout(resolve, 10))
    }
  }

  dispose(): void {
    this.disposed = true
    this.clearBatchTimer()
    this.queue.length = 0
    this.queuedKeys.clear()
    for (const controller of this.activeControllers) controller.abort()
    this.activeControllers.clear()
    this.summaryStore.dispose()
  }

  private effectiveMaxConcurrency(): number {
    return this.settingsStore.snapshot()?.maxConcurrency ?? this.fallbackMaxConcurrency
  }

  private clearBatchTimer(): void {
    if (this.batchTimer !== undefined) {
      clearTimeout(this.batchTimer)
      this.batchTimer = undefined
    }
  }

  private schedulePump(): void {
    if (this.disposed) return
    if (this.activeWorkers >= this.effectiveMaxConcurrency()) return
    // Flush immediately if enough calls have accumulated for a full batch or batching window is 0.
    if (this.batchWindowMs <= 0 || this.queue.length >= this.maxBatchSize) {
      this.clearBatchTimer()
      this.pump()
      return
    }
    if (this.batchTimer !== undefined) return
    this.batchTimer = setTimeout(() => {
      this.batchTimer = undefined
      this.pump()
    }, this.batchWindowMs)
    this.batchTimer.unref?.()
  }

  private takeBatch(): PendingJob[] {
    if (this.queue.length === 0) return []
    const first = this.queue.shift()!
    this.queuedKeys.delete(first.key)
    const batch: PendingJob[] = [first]

    let idx = 0
    while (idx < this.queue.length && batch.length < this.maxBatchSize) {
      const candidate = this.queue[idx]!
      const compatible = candidate.kind === first.kind
        && candidate.locale === first.locale
        && (first.kind === 'translate' || candidate.sessionId === first.sessionId)
      if (compatible) {
        this.queue.splice(idx, 1)
        this.queuedKeys.delete(candidate.key)
        batch.push(candidate)
      } else {
        idx += 1
      }
    }
    return batch
  }

  private sessionContext(sessionId: string): SessionContextState {
    const existing = this.contexts.get(sessionId)
    if (existing !== undefined) {
      this.contexts.delete(sessionId)
      this.contexts.set(sessionId, existing)
      return existing
    }
    const created: SessionContextState = {}
    this.contexts.set(sessionId, created)
    while (this.contexts.size > MAX_CONTEXT_SESSIONS) {
      const oldest = this.contexts.keys().next().value
      if (oldest === undefined) break
      this.contexts.delete(oldest)
    }
    return created
  }

  private pump(): void {
    const limit = this.effectiveMaxConcurrency()
    while (!this.disposed && this.activeWorkers < limit && this.queue.length > 0) {
      const batch = this.takeBatch()
      if (batch.length === 0) break
      for (const job of batch) this.inflightKeys.add(job.key)
      this.activeWorkers += 1
      void this.runBatch(batch).finally(() => {
        for (const job of batch) this.inflightKeys.delete(job.key)
        this.activeWorkers -= 1
        if (this.queue.length > 0 && !this.disposed) {
          this.pump()
        }
      })
    }
  }

  private async resolveRoute(settings: ToolSummarySettings): Promise<ReviewModelSelection | undefined> {
    if (settings.provider !== '' && settings.model !== '') {
      return { provider: settings.provider, model: settings.model }
    }
    const now = this.now()
    if (this.autoModelCache !== undefined && now < this.autoModelCache.expiresAt) {
      return this.autoModelCache.value
    }
    const catalog = await this.models()
    let selected: ReviewModelSelection | undefined
    if (settings.provider !== '') {
      const providerEntry = catalog.find(item => item.id === settings.provider)
      const firstModel = providerEntry?.models[0]?.id
      if (firstModel !== undefined) selected = { provider: settings.provider, model: firstModel }
    } else {
      selected = automaticReviewModel(catalog)
    }
    this.autoModelCache = { value: selected, expiresAt: now + AUTO_MODEL_CACHE_TTL_MS }
    return selected
  }

  private rememberSummary(
    jobs: readonly PendingJob[],
    summary: string,
    provider: string,
    model: string,
  ): void {
    if (jobs.length === 0) return
    const first = jobs[0]!
    this.dedupeCache.delete(first.dedupeKey)
    this.dedupeCache.set(first.dedupeKey, { summary, provider, model })
    while (this.dedupeCache.size > MAX_DEDUPE_ENTRIES) {
      const oldest = this.dedupeCache.keys().next().value
      if (oldest === undefined) break
      this.dedupeCache.delete(oldest)
    }
    const now = this.now()
    for (const job of jobs) {
      this.summaryStore.put({
        sessionId: job.sessionId,
        callId: job.callId,
        toolName: job.toolName,
        summary,
        locale: job.locale,
        ...(provider === '' ? {} : { provider }),
        ...(model === '' ? {} : { model }),
        createdAt: now,
      })
    }
  }

  /** Group batch items by `dedupeKey`, fulfilling any items already populated in cache. */
  private groupAndServeCached(batch: readonly PendingJob[]): PendingJob[][] {
    const groups = new Map<string, PendingJob[]>()
    for (const job of batch) {
      const cached = this.dedupeCache.get(job.dedupeKey)
      if (cached !== undefined) {
        this.summaryStore.put({
          sessionId: job.sessionId,
          callId: job.callId,
          toolName: job.toolName,
          summary: cached.summary,
          locale: job.locale,
          ...(cached.provider === '' ? {} : { provider: cached.provider }),
          ...(cached.model === '' ? {} : { model: cached.model }),
          createdAt: this.now(),
        })
        continue
      }
      const existing = groups.get(job.dedupeKey)
      if (existing !== undefined) existing.push(job)
      else groups.set(job.dedupeKey, [job])
    }
    return [...groups.values()]
  }

  private async runBatch(batch: readonly PendingJob[]): Promise<void> {
    if (this.disposed || batch.length === 0) return
    const settings = await this.settingsStore.read()
    if (!settings.enabled || this.disposed) return

    const uncachedGroups = this.groupAndServeCached(batch)
    if (uncachedGroups.length === 0) return

    if (batch[0]!.kind === 'translate') {
      await this.runTranslateBatch(uncachedGroups, settings)
    } else {
      await this.runSummarizeBatch(uncachedGroups, settings)
    }
  }

  private async runTranslateBatch(
    groups: readonly PendingJob[][],
    settings: ToolSummarySettings,
  ): Promise<void> {
    const locale = groups[0]![0]!.locale
    const controller = new AbortController()
    this.activeControllers.add(controller)
    const timer = setTimeout(() => controller.abort(), settings.timeoutMs)
    timer.unref?.()

    try {
      const texts = groups.map(group => group[0]!.inlineSummary ?? '')
      const translated = await this.translator.translateBatch(texts, locale, {
        signal: controller.signal,
        timeoutMs: settings.timeoutMs,
      })
      if (controller.signal.aborted || this.disposed) return

      const unresolved: PendingJob[][] = []
      for (const group of groups) {
        const source = group[0]!.inlineSummary ?? ''
        const hit = translated.get(source)
        const summary = hit === undefined ? undefined : sanitizeSummaryText(hit.text, locale)
        if (summary !== undefined && hit !== undefined) {
          this.rememberSummary(group, summary, 'translate', hit.provider)
        } else {
          unresolved.push(group)
        }
      }

      // If all free translation providers failed or returned partial results,
      // fall back gracefully to the configured sidecar LLM in a single batch.
      if (unresolved.length > 0 && !controller.signal.aborted && !this.disposed) {
        await this.runLlmTranslateFallback(unresolved, settings, controller.signal)
      }
    } catch (error) {
      this.ctx.logger.debug('federated-harness: sidecar translation batch failed: %s', String(error))
    } finally {
      clearTimeout(timer)
      this.activeControllers.delete(controller)
    }
  }

  private async runLlmTranslateFallback(
    groups: readonly PendingJob[][],
    settings: ToolSummarySettings,
    signal: AbortSignal,
  ): Promise<void> {
    const llm: SummaryLlm | undefined = this.ctx.get('llm')
    if (llm === undefined || signal.aborted || this.disposed) return

    let route: ReviewModelSelection | undefined
    try {
      route = await this.resolveRoute(settings)
    } catch {
      return
    }
    if (route === undefined || signal.aborted || this.disposed) return

    const locale = groups[0]![0]!.locale
    const lines = groups.map((group, idx) => `[${idx}] ${group[0]!.inlineSummary ?? ''}`)
    const message: RequestUserInput = {
      role: 'user',
      content: [{ type: 'text', text: lines.join('\n') }],
    }

    let text = ''
    for await (const chunk of llm.stream({
      provider: route.provider,
      model: route.model,
      ...(route.provider === 'deepseek-official' ? { reasoningEffort: ReasoningEffortId('off') } : {}),
      messages: [message],
      system: translateFallbackSystemPromptFor(locale),
      temperature: 0,
      maxTokens: Math.min(640, 52 * groups.length + 64),
      signal,
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
        return
      }
    }
    if (signal.aborted || this.disposed) return

    const parsed = parseBatchSummaryResponse(text, groups.length, locale)
    for (let i = 0; i < groups.length; i += 1) {
      const summary = parsed.get(i)
      if (summary !== undefined) {
        this.rememberSummary(groups[i]!, summary, route.provider, route.model)
      }
    }
  }

  private async runSummarizeBatch(
    groups: readonly PendingJob[][],
    settings: ToolSummarySettings,
  ): Promise<void> {
    const llm: SummaryLlm | undefined = this.ctx.get('llm')
    if (llm === undefined || this.disposed) return

    let route: ReviewModelSelection | undefined
    try {
      route = await this.resolveRoute(settings)
    } catch (error) {
      this.ctx.logger.debug('federated-harness: tool summary route resolution failed: %s', String(error))
      return
    }
    if (route === undefined || this.disposed) return

    const first = groups[0]![0]!
    const locale = first.locale
    const single = groups.length === 1

    const promptLines: string[] = []
    if (single) {
      promptLines.push(`Tool: ${first.toolName}`)
      if (first.cwd !== undefined) promptLines.push(`Workspace: ${first.cwd}`)
      promptLines.push(`Arguments: ${first.compactArgs}`)
      if (first.userSnippet !== undefined) promptLines.push(`User request: ${first.userSnippet}`)
      if (first.assistantSnippet !== undefined) promptLines.push(`Assistant intent: ${first.assistantSnippet}`)
    } else {
      if (first.cwd !== undefined) promptLines.push(`Workspace: ${first.cwd}`)
      if (first.userSnippet !== undefined) promptLines.push(`User request: ${first.userSnippet}`)
      if (first.assistantSnippet !== undefined) promptLines.push(`Assistant intent: ${first.assistantSnippet}`)
      promptLines.push('Tool calls:')
      for (let i = 0; i < groups.length; i += 1) {
        const job = groups[i]![0]!
        promptLines.push(`[${i}] Tool: ${job.toolName} | Arguments: ${job.compactArgs}`)
      }
    }

    const message: RequestUserInput = {
      role: 'user',
      content: [{ type: 'text', text: promptLines.join('\n') }],
    }

    const controller = new AbortController()
    this.activeControllers.add(controller)
    const timer = setTimeout(() => controller.abort(), settings.timeoutMs)
    timer.unref?.()
    try {
      let text = ''
      for await (const chunk of llm.stream({
        provider: route.provider,
        model: route.model,
        ...(route.provider === 'deepseek-official' ? { reasoningEffort: ReasoningEffortId('off') } : {}),
        messages: [message],
        system: single ? singleSystemPromptFor(locale) : batchSystemPromptFor(locale),
        temperature: 0,
        maxTokens: single ? 96 : Math.min(640, 52 * groups.length + 64),
        signal: controller.signal,
      })) {
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
          return
        }
      }
      if (controller.signal.aborted || this.disposed) return

      if (single) {
        const summary = sanitizeSummaryText(text, locale)
        if (summary !== undefined) {
          this.rememberSummary(groups[0]!, summary, route.provider, route.model)
        }
        return
      }

      const parsed = parseBatchSummaryResponse(text, groups.length, locale)
      for (let i = 0; i < groups.length; i += 1) {
        const summary = parsed.get(i)
        if (summary !== undefined) {
          this.rememberSummary(groups[i]!, summary, route.provider, route.model)
        }
      }
    } catch (error) {
      this.ctx.logger.debug(
        'federated-harness: sidecar tool summary batch (%d items) failed: %s',
        groups.length,
        String(error),
      )
    } finally {
      clearTimeout(timer)
      this.activeControllers.delete(controller)
    }
  }
}
