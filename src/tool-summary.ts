/**
 * Opt-in sidecar lightweight LLM summarizer for tool calls across all Harnesses
 * (DSH native, Codex, Claude Code, ZCode, and all ACP harnesses) and all tools.
 *
 * Observes durable `session/event` (`tool/call`) asynchronously without ever
 * blocking tool execution or slowing down the agent loop. Summaries are stored
 * in a bounded WAL SQLite cache ({@link ToolSummaryStore}) and exposed to the
 * browser overlay via conditional HTTP ETag polling.
 * @module dsh-together/tool-summary
 */
import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId, type LlmRuntime, type RequestUserInput } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { resolveApprovalLocale, type ApprovalPromptLocale } from './auto-approve.ts'
import { automaticReviewModel, providerCatalog, type ReviewModelSelection } from './review-model.ts'
import { ToolSummaryStore, type ToolSummaryRecord } from './tool-summary-store.ts'

export type { ToolSummaryRecord } from './tool-summary-store.ts'

/** Which tool calls the sidecar summarizer processes when enabled. */
export type ToolSummaryMode = 'all' | 'missing-only'

/** User-facing settings persisted for the sidecar tool summarizer. */
export interface ToolSummarySettings {
  /** Master opt-in switch; when false, event observation is a single boolean no-op. */
  readonly enabled: boolean
  /** Registered DSH LLM provider ID; leave empty with `model` for automatic fast-model routing. */
  readonly provider: string
  /** Registered DSH model ID; leave empty with `provider` for automatic fast-model routing. */
  readonly model: string
  /** Summarize all tool calls, or only calls without a meaningful inline description. */
  readonly mode: ToolSummaryMode
  /** Per-call timeout in milliseconds. */
  readonly timeoutMs: number
  /** Maximum sidecar summaries generated per conversation turn. */
  readonly maxPerTurn: number
}

export const DEFAULT_TOOL_SUMMARY_SETTINGS: ToolSummarySettings = {
  enabled: false,
  provider: '',
  model: '',
  mode: 'all',
  timeoutMs: 12_000,
  maxPerTurn: 30,
}

const MIN_TIMEOUT_MS = 2_000
const MAX_TIMEOUT_MS = 60_000
const MIN_PER_TURN = 1
const MAX_PER_TURN = 200
const MAX_CONCURRENCY = 2
const MAX_QUEUE_SIZE = 64
const MAX_CONTEXT_SESSIONS = 32
const MAX_DEDUPE_ENTRIES = 512
const MAX_ARGS_PROMPT_CHARS = 700
const MAX_CONTEXT_SNIPPET_CHARS = 260
const AUTO_MODEL_CACHE_TTL_MS = 60_000

/** Synthetic internal tools whose cards already carry bespoke localized titles. */
const SKIPPED_TOOLS = new Set(['federated_handoff'])

/** Generic inline descriptions that do not count as a meaningful model-authored summary. */
const GENERIC_INLINE_SUMMARY = /^(?:run\s+\S+|run inline \S+ script|运行\s+\S+|运行内联\s+\S+\s+脚本|codex command|codex 命令|shell|bash|terminal|command|read|write|edit|grep|glob)$/iu

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.floor(value)))
}

/** Validate and normalize one settings document against defaults. */
export function parseToolSummarySettings(value: unknown): ToolSummarySettings {
  const input = isRecord(value) ? value : {}
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : DEFAULT_TOOL_SUMMARY_SETTINGS.enabled,
    provider: typeof input.provider === 'string' && input.provider.trim() !== '' ? input.provider.trim() : '',
    model: typeof input.model === 'string' && input.model.trim() !== '' ? input.model.trim() : '',
    mode: input.mode === 'missing-only' ? 'missing-only' : 'all',
    timeoutMs: clampInt(input.timeoutMs, DEFAULT_TOOL_SUMMARY_SETTINGS.timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    maxPerTurn: clampInt(input.maxPerTurn, DEFAULT_TOOL_SUMMARY_SETTINGS.maxPerTurn, MIN_PER_TURN, MAX_PER_TURN),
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

/**
 * Determine whether a tool call already carries a meaningful, non-generic
 * inline description (used when `mode === 'missing-only'`).
 */
export function hasMeaningfulInlineSummary(toolName: string, rawArgs: string): boolean {
  try {
    const parsed: unknown = JSON.parse(rawArgs)
    if (!isRecord(parsed)) return false
    const candidates = [parsed.toolSummary, parsed.description, parsed.justification, parsed.title]
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue
      const trimmed = candidate.trim()
      if (trimmed.length < 2) continue
      if (GENERIC_INLINE_SUMMARY.test(trimmed)) continue
      const command = typeof parsed.command === 'string' ? parsed.command.trim() : ''
      if (command !== '' && (trimmed === command || trimmed === `Run ${command}` || trimmed === `运行 ${command}`)) continue
      if (trimmed.toLowerCase() === toolName.toLowerCase()) continue
      return true
    }
  } catch {
    return false
  }
  return false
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

/** Clean one LLM output into a crisp single-line summary, or return undefined if unusable. */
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

function systemPromptFor(locale: ApprovalPromptLocale): string {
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

interface SessionContextState {
  userSnippet?: string
  assistantSnippet?: string
  lastTurn: number
  turnCount: number
}

interface PendingJob {
  readonly key: string
  readonly sessionId: string
  readonly callId: string
  readonly toolName: string
  readonly compactArgs: string
  readonly locale: ApprovalPromptLocale
  readonly userSnippet?: string
  readonly assistantSnippet?: string
  readonly cwd?: string
}

type SummaryLlm = Pick<LlmRuntime, 'stream'>

export interface ToolSummaryServiceOptions {
  readonly now?: () => number
  readonly maxConcurrency?: number
  readonly maxQueueSize?: number
}

/**
 * Asynchronous, bounded sidecar tool-call summarizer supporting all Harnesses
 * and all tools via DSH's registered LLM providers.
 */
export class ToolSummaryService {
  private readonly loadModels: ReturnType<typeof providerCatalog>
  private readonly now: () => number
  private readonly maxConcurrency: number
  private readonly maxQueueSize: number

  private readonly contexts = new Map<string, SessionContextState>()
  private readonly dedupeCache = new Map<string, { summary: string; provider: string; model: string }>()
  private readonly queue: PendingJob[] = []
  private readonly queuedKeys = new Set<string>()
  private readonly inflightKeys = new Set<string>()
  private readonly activeControllers = new Set<AbortController>()
  private activeWorkers = 0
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
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? MAX_CONCURRENCY)
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? MAX_QUEUE_SIZE)
    // Warm settings cache once on startup without blocking plugin load.
    void this.settingsStore.read().catch(() => {})
  }

  /** Record browser `Accept-Language` as fallback when DSH locale preference is automatic. */
  observeLocale(header: string | undefined): void {
    if (typeof header !== 'string') return
    const first = header.split(',')[0]?.split(';')[0]?.trim()
    if (first !== undefined && first !== '') this.observedLocale = first
  }

  /** @returns Active display locale (`'zh'` or `'en'`). */
  locale(): ApprovalPromptLocale {
    return resolveApprovalLocale(this.ctx, this.observedLocale)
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
      this.queue.length = 0
      this.queuedKeys.clear()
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
    if (settings.mode === 'missing-only' && hasMeaningfulInlineSummary(toolName, rawArgs)) return

    const state = this.sessionContext(sessionId)
    const turn = typeof event.data.turn === 'number' ? event.data.turn : state.lastTurn
    if (turn !== state.lastTurn) {
      state.lastTurn = turn
      state.turnCount = 0
    }
    if (state.turnCount >= settings.maxPerTurn) return

    const key = `${sessionId}\u0000${callId}`
    if (this.inflightKeys.has(key) || this.queuedKeys.has(key)) return
    if (this.summaryStore.get(sessionId, callId) !== undefined) return

    const locale = this.locale()
    const compactArgs = compactArgsForPrompt(rawArgs)
    const dedupeKey = `${locale}\u0000${toolName}\u0000${compactArgs}`
    const cached = this.dedupeCache.get(dedupeKey)
    if (cached !== undefined) {
      // Refresh LRU recency.
      this.dedupeCache.delete(dedupeKey)
      this.dedupeCache.set(dedupeKey, cached)
      state.turnCount += 1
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

    state.turnCount += 1
    const job: PendingJob = {
      key,
      sessionId,
      callId,
      toolName,
      compactArgs,
      locale,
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
    this.pump()
  }

  /** Wait until all currently queued and in-flight summaries finish (useful for tests). */
  async drain(): Promise<void> {
    while (this.activeWorkers > 0 || this.queue.length > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, 10))
    }
  }

  dispose(): void {
    this.disposed = true
    this.queue.length = 0
    this.queuedKeys.clear()
    for (const controller of this.activeControllers) controller.abort()
    this.activeControllers.clear()
    this.summaryStore.dispose()
  }

  private sessionContext(sessionId: string): SessionContextState {
    const existing = this.contexts.get(sessionId)
    if (existing !== undefined) {
      this.contexts.delete(sessionId)
      this.contexts.set(sessionId, existing)
      return existing
    }
    const created: SessionContextState = { lastTurn: -1, turnCount: 0 }
    this.contexts.set(sessionId, created)
    while (this.contexts.size > MAX_CONTEXT_SESSIONS) {
      const oldest = this.contexts.keys().next().value
      if (oldest === undefined) break
      this.contexts.delete(oldest)
    }
    return created
  }

  private pump(): void {
    while (!this.disposed && this.activeWorkers < this.maxConcurrency && this.queue.length > 0) {
      const job = this.queue.shift()
      if (job === undefined) break
      this.queuedKeys.delete(job.key)
      this.inflightKeys.add(job.key)
      this.activeWorkers += 1
      void this.runJob(job).finally(() => {
        this.inflightKeys.delete(job.key)
        this.activeWorkers -= 1
        this.pump()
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

  private async runJob(job: PendingJob): Promise<void> {
    if (this.disposed) return
    const settings = await this.settingsStore.read()
    if (!settings.enabled || this.disposed) return
    const llm: SummaryLlm | undefined = this.ctx.get('llm')
    if (llm === undefined) return

    let route: ReviewModelSelection | undefined
    try {
      route = await this.resolveRoute(settings)
    } catch (error) {
      this.ctx.logger.debug('federated-harness: tool summary route resolution failed: %s', String(error))
      return
    }
    if (route === undefined || this.disposed) return

    const promptLines = [
      `Tool: ${job.toolName}`,
      ...(job.cwd === undefined ? [] : [`Workspace: ${job.cwd}`]),
      `Arguments: ${job.compactArgs}`,
      ...(job.userSnippet === undefined ? [] : [`User request: ${job.userSnippet}`]),
      ...(job.assistantSnippet === undefined ? [] : [`Assistant intent: ${job.assistantSnippet}`]),
    ]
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
        system: systemPromptFor(job.locale),
        temperature: 0,
        maxTokens: 96,
        signal: controller.signal,
      })) {
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
          return
        }
      }
      if (controller.signal.aborted || this.disposed) return
      const summary = sanitizeSummaryText(text, job.locale)
      if (summary === undefined) return

      const dedupeKey = `${job.locale}\u0000${job.toolName}\u0000${job.compactArgs}`
      this.dedupeCache.delete(dedupeKey)
      this.dedupeCache.set(dedupeKey, { summary, provider: route.provider, model: route.model })
      while (this.dedupeCache.size > MAX_DEDUPE_ENTRIES) {
        const oldest = this.dedupeCache.keys().next().value
        if (oldest === undefined) break
        this.dedupeCache.delete(oldest)
      }

      this.summaryStore.put({
        sessionId: job.sessionId,
        callId: job.callId,
        toolName: job.toolName,
        summary,
        locale: job.locale,
        provider: route.provider,
        model: route.model,
        createdAt: this.now(),
      })
    } catch (error) {
      this.ctx.logger.debug('federated-harness: sidecar tool summary failed for %s: %s', job.toolName, String(error))
    } finally {
      clearTimeout(timer)
      this.activeControllers.delete(controller)
    }
  }
}
