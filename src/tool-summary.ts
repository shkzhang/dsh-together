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
import { THINKING_SUMMARY_TOOL_NAME } from './invocations.ts'
import { automaticReviewModel, providerCatalog, type ReviewModelSelection } from './review-model.ts'
import { ToolSummaryStore, type ToolSummaryRecord } from './tool-summary-store.ts'
import {
  MultiProviderTranslator,
  extractMeaningfulInlineSummary,
  matchesTargetLocale,
} from './tool-summary-translate.ts'

export { THINKING_SUMMARY_TOOL_NAME } from './invocations.ts'
export type { ToolSummaryRecord } from './tool-summary-store.ts'
export {
  MultiProviderTranslator,
  extractMeaningfulInlineSummary,
  hasMeaningfulInlineSummary,
  matchesTargetLocale,
} from './tool-summary-translate.ts'

/** Stable synthetic callId keying one reasoning block inside an assistant step. */
export function thinkingSummaryCallId(turn: number, step: number, index: number): string {
  return `think:${turn}:${step}:${index}`
}

/** Which tool calls the sidecar summarizer processes when enabled. */
export type ToolSummaryMode = 'all' | 'missing-only' | 'missing-or-translate'

/** Output language for sidecar tool summaries: follow DSH UI locale or force zh/en. */
export type ToolSummaryLanguage = 'auto' | 'zh' | 'en'

/** User-facing settings persisted for the sidecar tool summarizer. */
export interface ToolSummarySettings {
  /** Master opt-in switch; when false, event observation is a single boolean no-op. */
  readonly enabled: boolean
  /** Also summarize finalized model thinking/reasoning blocks asynchronously. */
  readonly summarizeThinking: boolean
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
  summarizeThinking: false,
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
const MAX_THINKING_PROMPT_CHARS = 1_200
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
    summarizeThinking: typeof input.summarizeThinking === 'boolean'
      ? input.summarizeThinking
      : DEFAULT_TOOL_SUMMARY_SETTINGS.summarizeThinking,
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

/**
 * Normalize and truncate long thinking/reasoning text before sending it to the
 * sidecar summarizer, keeping both the opening problem framing and the closing
 * decision/conclusion when truncation is required.
 */
export function clipThinkingForPrompt(text: string, maxChars: number = MAX_THINKING_PROMPT_CHARS): string {
  const normalized = text
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+/gu, ' ')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
  if (normalized.length <= maxChars) return normalized
  const marker = '\n…\n'
  const budget = Math.max(40, maxChars - marker.length)
  const headChars = Math.ceil(budget * 0.64)
  const tailChars = Math.max(16, budget - headChars)
  return `${normalized.slice(0, headChars).trimEnd()}${marker}${normalized.slice(-tailChars).trimStart()}`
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
  const withoutThink = raw
    .replace(/<think>[\s\S]*?<\/think>/giu, '')
    .replace(/<think>[\s\S]*$/iu, '')
  const firstLine = withoutThink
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

/** Clean one thinking-summary output, stripping redundant "已思考" / "Thought" prefixes. */
export function sanitizeThinkingSummaryText(raw: string, locale: ApprovalPromptLocale): string | undefined {
  const base = sanitizeSummaryText(raw, locale)
  if (base === undefined) return undefined
  let cleaned = locale === 'zh'
    ? base.replace(/^(?:已思考|思考了|思考过程|思考内容|思考|正在思考|分析过程)\s*[:：·\-—]?\s*/u, '').trim()
    : base.replace(/^(?:thought(?:\s+about|\s+through|\s+for\s+a\s+while)?|thinking(?:\s+about)?|reasoning)\s*[:·\-—]?\s*/iu, '').trim()
  cleaned = cleaned.replace(/^["'“”‘’`]+|["'“”‘’`]+$/gu, '').trim()
  if (cleaned.length < 2) return undefined
  const maxChars = locale === 'zh' ? 32 : 72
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
  sanitizer: (value: string, targetLocale: ApprovalPromptLocale) => string | undefined = sanitizeSummaryText,
): Map<number, string> {
  const results = new Map<number, string>()
  if (count <= 0) return results

  const stripped = raw
    .replace(/<think>[\s\S]*?<\/think>/giu, '')
    .replace(/<think>[\s\S]*$/iu, '')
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
          const clean = sanitizer(parsed[i] as string, locale)
          if (clean !== undefined) results.set(i, clean)
        }
        return results.size > 0
      }
      if (isRecord(parsed)) {
        for (let i = 0; i < count; i += 1) {
          const rawValue = parsed[String(i)] ?? parsed[`[${i}]`]
          if (typeof rawValue !== 'string') continue
          const clean = sanitizer(rawValue, locale)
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
    const clean = sanitizer(match[3] ?? '', locale)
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

function thinkingSingleSystemPromptFor(locale: ApprovalPromptLocale): string {
  if (locale === 'zh') {
    return [
      '你是开发助手界面的思考内容摘要生成器。',
      '根据模型的一段思考内容（较长内容已自动截断并保留首尾要点），用一句极简中文短语概括这段思考的核心内容或结论。',
      '规则：',
      '1. 只输出核心描述本身，不要加“已思考”“思考了”“正在思考”等前缀，不要引号、编号、Markdown 或句号。',
      '2. 控制在 6 到 22 个字以内，突出具体分析对象、问题或决策（例如：排查端口冲突与重试逻辑、对比持久化方案优劣、规划组件拆分与测试范围）。',
      '3. 去除口语化过渡词（如“好的”“让我看看”“首先”），直接提炼实质要点。',
    ].join('\n')
  }
  return [
    'You write concise UI summaries for assistant reasoning/thinking blocks.',
    'Given a thinking excerpt (long text is truncated keeping head and tail), output ONE short phrase summarizing the core analysis or decision.',
    'Rules:',
    '1. Output ONLY the core phrase: do NOT start with "Thought", "Thinking", or "Reasoning", and omit quotes, numbering, markdown, or trailing period.',
    '2. Keep it to 3-10 words (<= 60 chars), highlighting the concrete topic or decision (e.g. "Diagnose header wrapping and layout fix", "Compare persistence strategies").',
    '3. Strip filler transitions ("Okay", "Let me check") and focus on the substance.',
  ].join('\n')
}

function thinkingBatchSystemPromptFor(locale: ApprovalPromptLocale): string {
  if (locale === 'zh') {
    return [
      '你是开发助手界面的思考内容摘要生成器。',
      '用户会提供多段模型思考内容（编号 [0], [1], ...；长内容已截断保留首尾要点）。请为每一段生成一句极简中文短语概括核心内容或结论。',
      '规则：',
      '1. 只输出一个合法 JSON 对象，键为对应编号字符串（如 {"0":"排查端口冲突原因","1":"设计缓存与测试方案"}），不要 Markdown 代码块或任何额外解释。',
      '2. 每条控制在 6 到 22 个字以内，不要加“已思考”“思考了”等前缀，不含引号、编号或句号。',
      '3. 去除口语化过渡词，直接提炼实质要点。',
    ].join('\n')
  }
  return [
    'You write concise UI summaries for assistant reasoning/thinking blocks.',
    'The user provides multiple thinking excerpts numbered [0], [1], ...; summarize each in ONE short phrase.',
    'Rules:',
    '1. Output ONLY a valid JSON object mapping each index string to its phrase (e.g. {"0":"Diagnose header wrapping","1":"Plan cache schema and tests"}), with no markdown fences or extra text.',
    '2. Keep each phrase to 3-10 words (<= 60 chars), without leading "Thought"/"Thinking" prefixes, quotes, numbering, or trailing period.',
    '3. Strip filler transitions and focus on the substance.',
  ].join('\n')
}

interface SessionContextState {
  userSnippet?: string
  assistantSnippet?: string
}

type JobKind = 'summarize' | 'translate' | 'thinking'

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

type SummaryLlm = Pick<LlmRuntime, 'stream'> & Partial<Pick<LlmRuntime, 'resolveModelInfo'>>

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
  private readonly reasoningEffortCache = new Map<string, ReasoningEffortId | null>()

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
    this.reasoningEffortCache.clear()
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
      const content = event.data.message.content
      const text = clipText(extractMessageText(content), MAX_CONTEXT_SNIPPET_CHARS)
      const state = this.sessionContext(sessionId)
      if (text !== '') {
        state.assistantSnippet = text
      }
      if (settings.summarizeThinking) {
        const locale = this.locale()
        let reasoningIndex = 0
        for (const block of content) {
          if (!isRecord(block) || block.type !== 'reasoning') continue
          const index = reasoningIndex
          reasoningIndex += 1
          const rawThinking = typeof block.text === 'string' ? block.text.trim() : ''
          if (rawThinking === '') continue
          const callId = thinkingSummaryCallId(event.data.turn, event.data.step, index)
          const key = `${sessionId}\u0000${callId}`
          if (this.inflightKeys.has(key) || this.queuedKeys.has(key)) continue
          if (this.summaryStore.get(sessionId, callId) !== undefined) continue

          const clippedThinking = clipThinkingForPrompt(rawThinking, MAX_THINKING_PROMPT_CHARS)
          const dedupeKey = `think\u0000${locale}\u0000${clippedThinking}`
          const cached = this.dedupeCache.get(dedupeKey)
          if (cached !== undefined) {
            this.dedupeCache.delete(dedupeKey)
            this.dedupeCache.set(dedupeKey, cached)
            this.summaryStore.put({
              sessionId,
              callId,
              toolName: THINKING_SUMMARY_TOOL_NAME,
              summary: cached.summary,
              locale,
              ...(cached.provider === '' ? {} : { provider: cached.provider }),
              ...(cached.model === '' ? {} : { model: cached.model }),
              createdAt: this.now(),
            })
            continue
          }

          const job: PendingJob = {
            kind: 'thinking',
            key,
            sessionId,
            callId,
            toolName: THINKING_SUMMARY_TOOL_NAME,
            compactArgs: clippedThinking,
            dedupeKey,
            locale,
            ...(state.userSnippet === undefined ? {} : { userSnippet: state.userSnippet }),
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

  /**
   * Pick the lowest supported reasoning effort (preferring `'off'`, then
   * `'minimal'` / `'low'`) for sidecar summarization calls so reasoning-capable
   * models like Qwen4 / DeepSeek / GPT don't burn the small output token budget
   * on hidden chain-of-thought and return empty or truncated summaries.
   */
  private async resolveSidecarReasoningEffort(
    llm: SummaryLlm,
    route: ReviewModelSelection,
    signal?: AbortSignal,
  ): Promise<ReasoningEffortId | undefined> {
    const cacheKey = `${route.provider}\u0000${route.model}`
    if (this.reasoningEffortCache.has(cacheKey)) {
      return this.reasoningEffortCache.get(cacheKey) ?? undefined
    }
    let resolved: ReasoningEffortId | undefined
    if (typeof llm.resolveModelInfo === 'function') {
      try {
        const info = await llm.resolveModelInfo(route.provider, route.model, signal)
        const efforts = info.reasoning?.efforts ?? []
        const preferred = ['off', 'minimal', 'low'] as const
        for (const candidate of preferred) {
          const hit = efforts.find(effort => String(effort.id) === candidate)
          if (hit !== undefined) {
            resolved = hit.id
            break
          }
        }
      } catch {
        if (route.provider === 'deepseek-official') {
          resolved = ReasoningEffortId('off')
        }
      }
    } else if (route.provider === 'deepseek-official') {
      resolved = ReasoningEffortId('off')
    }
    this.reasoningEffortCache.set(cacheKey, resolved ?? null)
    return resolved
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
    } else if (batch[0]!.kind === 'thinking') {
      await this.runThinkingBatch(uncachedGroups, settings)
    } else {
      await this.runSummarizeBatch(uncachedGroups, settings)
    }
  }

  private async runThinkingBatch(
    groups: readonly PendingJob[][],
    settings: ToolSummarySettings,
  ): Promise<void> {
    if (!settings.summarizeThinking || this.disposed) return
    const llm: SummaryLlm | undefined = this.ctx.get('llm')
    if (llm === undefined || this.disposed) return

    let route: ReviewModelSelection | undefined
    try {
      route = await this.resolveRoute(settings)
    } catch (error) {
      this.ctx.logger.debug('federated-harness: thinking summary route resolution failed: %s', String(error))
      return
    }
    if (route === undefined || this.disposed) return

    const first = groups[0]![0]!
    const locale = first.locale
    const single = groups.length === 1

    const promptLines: string[] = []
    if (single) {
      if (first.userSnippet !== undefined) promptLines.push(`User request: ${first.userSnippet}`)
      promptLines.push(`Thinking:\n${first.compactArgs}`)
    } else {
      if (first.userSnippet !== undefined) promptLines.push(`User request: ${first.userSnippet}`)
      promptLines.push('Thinking blocks:')
      for (let i = 0; i < groups.length; i += 1) {
        const job = groups[i]![0]!
        promptLines.push(`[${i}]\n${job.compactArgs}`)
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
      const reasoningEffort = await this.resolveSidecarReasoningEffort(llm, route, controller.signal)
      let text = ''
      let reasoningChars = 0
      for await (const chunk of llm.stream({
        provider: route.provider,
        model: route.model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        messages: [message],
        system: single ? thinkingSingleSystemPromptFor(locale) : thinkingBatchSystemPromptFor(locale),
        temperature: 0,
        maxTokens: single ? 256 : Math.min(1024, 96 * groups.length + 128),
        signal: controller.signal,
      })) {
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'reasoning-delta') reasoningChars += chunk.text.length
        else if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
          return
        }
      }
      if (controller.signal.aborted || this.disposed) return

      if (single) {
        const summary = sanitizeThinkingSummaryText(text, locale)
        if (summary !== undefined) {
          this.rememberSummary(groups[0]!, summary, route.provider, route.model)
        } else {
          this.ctx.logger.debug(
            'federated-harness: sidecar thinking summary returned empty text (provider=%s model=%s reasoningChars=%d)',
            route.provider,
            route.model,
            reasoningChars,
          )
        }
        return
      }

      const parsed = parseBatchSummaryResponse(text, groups.length, locale, sanitizeThinkingSummaryText)
      for (let i = 0; i < groups.length; i += 1) {
        const summary = parsed.get(i)
        if (summary !== undefined) {
          this.rememberSummary(groups[i]!, summary, route.provider, route.model)
        }
      }
    } catch (error) {
      this.ctx.logger.debug(
        'federated-harness: sidecar thinking summary batch (%d items) failed: %s',
        groups.length,
        String(error),
      )
    } finally {
      clearTimeout(timer)
      this.activeControllers.delete(controller)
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

    const reasoningEffort = await this.resolveSidecarReasoningEffort(llm, route, signal)
    let text = ''
    for await (const chunk of llm.stream({
      provider: route.provider,
      model: route.model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      messages: [message],
      system: translateFallbackSystemPromptFor(locale),
      temperature: 0,
      maxTokens: Math.min(960, 80 * groups.length + 96),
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
      const reasoningEffort = await this.resolveSidecarReasoningEffort(llm, route, controller.signal)
      let text = ''
      for await (const chunk of llm.stream({
        provider: route.provider,
        model: route.model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        messages: [message],
        system: single ? singleSystemPromptFor(locale) : batchSystemPromptFor(locale),
        temperature: 0,
        maxTokens: single ? 192 : Math.min(960, 80 * groups.length + 96),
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
