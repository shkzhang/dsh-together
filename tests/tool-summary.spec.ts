import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AutoApproveReviewer,
  AutoApproveSettingsStore,
  resolveApprovalLocale,
} from '../src/auto-approve.ts'
import { registerControlRoutes, type ControlRouteHost } from '../src/control-routes.ts'
import {
  AUTO_APPROVE_REVIEWS_ROUTE,
  CLIENT_LOCALE_HEADER,
  TOOL_SUMMARY_ITEMS_ROUTE,
  TOOL_SUMMARY_SETTINGS_ROUTE,
} from '../src/invocations.ts'
import {
  DEFAULT_TOOL_SUMMARY_SETTINGS,
  MultiProviderTranslator,
  ToolSummaryService,
  ToolSummarySettingsStore,
  extractMeaningfulInlineSummary,
  hasMeaningfulInlineSummary,
  matchesTargetLocale,
  parseBatchSummaryResponse,
  parseToolSummarySettings,
  sanitizeSummaryText,
} from '../src/tool-summary.ts'
import { ToolSummaryStore, toolSummaryDbPath } from '../src/tool-summary-store.ts'
import { testSession } from './harness.ts'

type Route = Parameters<ControlRouteHost['register']>[0]
type RouteRequest = Parameters<Route['handler']>[0]

class WebHost extends Service {
  readonly routes = new Map<string, Route>()
  constructor(ctx: Context) { super(ctx, 'webServer') }
  register(route: Route): () => void {
    this.routes.set(route.path, route)
    return () => { this.routes.delete(route.path) }
  }
}

const roots: string[] = []
afterEach(async () => {
  while (roots.length > 0) {
    const dir = roots.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function mockRequest(method: string, url: string, body?: unknown, headers?: Record<string, string>): RouteRequest {
  const listeners = new Map<string, (value?: unknown) => void>()
  return {
    method,
    url,
    headers: headers ?? {},
    on(event, listener) {
      listeners.set(event, listener)
      if (event === 'end') {
        queueMicrotask(() => {
          if (body !== undefined) listeners.get('data')?.(JSON.stringify(body))
          listeners.get('end')?.()
        })
      }
    },
  }
}

async function callRoute(route: Route, req: RouteRequest) {
  let status = 0
  let headers: Record<string, string> = {}
  let text = ''
  await route.handler(req, {
    writeHead(code, hdrs) {
      status = code
      headers = hdrs
    },
    end(body?: string) {
      text = body ?? ''
    },
  })
  return { status, headers, text, json: text === '' ? undefined : JSON.parse(text) }
}

function fakeCtx(llm?: Record<string, unknown>): Context {
  const ctx = new Context()
  if (llm !== undefined) {
    const originalGet = ctx.get.bind(ctx)
    ctx.get = ((name: string) => (name === 'llm' ? llm : originalGet(name as never))) as typeof ctx.get
  }
  return ctx
}

describe('ToolSummaryStore (WAL SQLite)', () => {
  it('persists summaries across restarts, tracks revisions, and prunes beyond maxStoredRows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-summary-store-'))
    roots.push(dir)
    const dbPath = toolSummaryDbPath(dir)

    const store = new ToolSummaryStore(dbPath, {
      maxCachedSessions: 2,
      maxStoredRows: 12,
      pruneIntervalWrites: 4,
    })
    expect(store.revision('s1')).toBe(0)
    for (let i = 1; i <= 16; i += 1) {
      store.put({
        sessionId: i <= 8 ? 's1' : 's2',
        callId: `c-${i}`,
        toolName: 'bash',
        summary: `执行任务 ${i}`,
        locale: 'zh',
        provider: 'deepseek-official',
        model: 'deepseek-v4.1-flash',
        createdAt: i * 100,
      })
    }
    expect(store.revision('s1')).toBe(8)
    expect(store.list('s2').length).toBe(8)
    store.dispose()

    const reopened = new ToolSummaryStore(dbPath, { maxCachedSessions: 2, maxStoredRows: 12 })
    const s1Items = reopened.list('s1')
    const s2Items = reopened.list('s2')
    expect(s1Items.length + s2Items.length).toBeLessThanOrEqual(12)
    expect(s2Items.at(-1)?.summary).toBe('执行任务 16')
    reopened.clear()
    expect(reopened.list('s2')).toEqual([])
    reopened.dispose()
  })
})

describe('MultiProviderTranslator', () => {
  it('batches via google-dict primary, fails over to google-gtx with circuit breaker, and falls over to MyMemory', async () => {
    let clock = 10_000
    const calls: string[] = []
    let dictDown = false
    let gtxDown = false

    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push(url)

      if (url.startsWith('https://clients5.google.com/translate_a/t')) {
        if (dictDown) return new Response('rate limited', { status: 429 })
        const items = new URLSearchParams(String(init?.body ?? '')).getAll('q')
        const payload = items.map(text => [
          text === 'Check git status' ? '检查 Git 状态' : '运行单元测试',
          'en',
        ])
        return new Response(JSON.stringify(payload), { status: 200 })
      }
      if (url.startsWith('https://translate.googleapis.com/translate_a/single')) {
        if (gtxDown) return new Response('blocked', { status: 503 })
        const q = new URLSearchParams(String(init?.body ?? '')).get('q') ?? ''
        const translated = q
          .split('\n')
          .map(line => (line === 'Inspect package config' ? '检查包配置' : '搜索路由实现'))
          .join('\n')
        return new Response(JSON.stringify([[[translated, q]]]), { status: 200 })
      }
      if (url.startsWith('https://api.mymemory.translated.net/get')) {
        return new Response(JSON.stringify({
          responseStatus: 200,
          responseData: { translatedText: '读取日志文件' },
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const translator = new MultiProviderTranslator({
      fetcher,
      now: () => clock,
      baseCooldownMs: 60_000,
    })

    // 1. Primary google-dict provider translates both items in a single batch call.
    const batch1 = await translator.translateBatch(['Check git status', 'Run unit tests'], 'zh')
    expect(batch1.get('Check git status')).toEqual({ text: '检查 Git 状态', provider: 'google-dict' })
    expect(batch1.get('Run unit tests')).toEqual({ text: '运行单元测试', provider: 'google-dict' })
    expect(calls.filter(u => u.includes('clients5.google.com'))).toHaveLength(1)

    // 2. Primary starts failing (429): automatically fails over to google-gtx.
    dictDown = true
    const batch2 = await translator.translateBatch(['Inspect package config', 'Search route code'], 'zh')
    expect(batch2.get('Inspect package config')).toEqual({ text: '检查包配置', provider: 'google-gtx' })
    expect(batch2.get('Search route code')).toEqual({ text: '搜索路由实现', provider: 'google-gtx' })

    // 3. During cooldown, google-dict is skipped immediately; if google-gtx also fails, falls over to MyMemory.
    const callsBefore = calls.length
    gtxDown = true
    const batch3 = await translator.translateBatch(['Read log file'], 'zh')
    expect(batch3.get('Read log file')).toEqual({ text: '读取日志文件', provider: 'mymemory' })
    const recentCalls = calls.slice(callsBefore)
    expect(recentCalls.some(u => u.includes('clients5.google.com'))).toBe(false)
    expect(recentCalls.some(u => u.includes('mymemory.translated.net'))).toBe(true)

    // 4. Advance clock past cooldown and check cached hit.
    clock += 120_000
    dictDown = false
    const batch4 = await translator.translateBatch(['Run unit tests'], 'zh')
    expect(batch4.get('Run unit tests')?.text).toBe('运行单元测试')
  })
})

describe('ToolSummaryService', () => {
  it('validates settings, parses batch responses, and detects inline description locale', () => {
    expect(parseToolSummarySettings({ enabled: true, mode: 'missing-or-translate', language: 'zh', maxConcurrency: 99, timeoutMs: 500 }))
      .toEqual({
        enabled: true,
        provider: '',
        model: '',
        mode: 'missing-or-translate',
        language: 'zh',
        timeoutMs: 2_000,
        maxConcurrency: 8,
      })
    expect(parseToolSummarySettings({ enabled: true, language: 'fr', maxPerTurn: 50 })).toEqual({
      enabled: true,
      provider: '',
      model: '',
      mode: 'all',
      language: 'auto',
      timeoutMs: 12_000,
      maxConcurrency: 2,
    })
    expect(sanitizeSummaryText('1. "检查 Git 状态与变更。"', 'zh')).toBe('检查 Git 状态与变更')
    expect(sanitizeSummaryText('Summary: Check git status.', 'en')).toBe('Check git status')
    expect(hasMeaningfulInlineSummary('bash', JSON.stringify({ command: 'git status', description: 'Run git status' }))).toBe(false)
    expect(extractMeaningfulInlineSummary('bash', JSON.stringify({ command: 'git status', description: 'Check repository status' }))).toBe('Check repository status')
    expect(matchesTargetLocale('检查仓库状态', 'zh')).toBe(true)
    expect(matchesTargetLocale('Check repository status', 'zh')).toBe(false)
    expect(matchesTargetLocale('Check repository status', 'en')).toBe(true)
    expect(matchesTargetLocale('检查仓库状态', 'en')).toBe(false)

    // Batch response parsing: JSON object, fenced array, and indexed lines fallback.
    expect([...parseBatchSummaryResponse('{"0":"检查状态","1":"读取源码"}', 2, 'zh')]).toEqual([
      [0, '检查状态'],
      [1, '读取源码'],
    ])
    expect([...parseBatchSummaryResponse('```json\n["Check status", "Read source"]\n```', 2, 'en')]).toEqual([
      [0, 'Check status'],
      [1, 'Read source'],
    ])
    expect([...parseBatchSummaryResponse('[0] 检查状态\n1: 读取源码', 2, 'zh')]).toEqual([
      [0, '检查状态'],
      [1, '读取源码'],
    ])
  })

  it('batches parallel tool calls into one LLM request and enforces maxConcurrency with queuing (no per-turn cap)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-summary-batch-'))
    roots.push(dir)

    let inflight = 0
    let maxInflight = 0
    const prompts: string[] = []

    const stream = vi.fn(async function* (req: { messages: Array<{ content: Array<{ text?: string }> }> }) {
      inflight += 1
      maxInflight = Math.max(maxInflight, inflight)
      try {
        const prompt = req.messages[0]?.content[0]?.text ?? ''
        prompts.push(prompt)
        await new Promise<void>(resolve => setTimeout(resolve, 25))

        // Respond with JSON object for multi-item batch, or plain text for single item.
        const indices = [...prompt.matchAll(/^\[(\d+)\] Tool: (\S+)/gmu)]
        if (indices.length > 0) {
          const obj: Record<string, string> = {}
          for (const match of indices) {
            obj[match[1]!] = `批量摘要 ${match[2]} #${match[1]}`
          }
          yield { type: 'text-delta', text: JSON.stringify(obj) }
        } else {
          yield { type: 'text-delta', text: '单条工具摘要' }
        }
      } finally {
        inflight -= 1
      }
    })

    const ctx = fakeCtx({
      stream,
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' }],
    })
    const settingsStore = new ToolSummarySettingsStore(join(dir, 'tool-summary.json'))
    const summaryStore = new ToolSummaryStore(toolSummaryDbPath(dir))
    const service = new ToolSummaryService(ctx, settingsStore, summaryStore, {
      batchWindowMs: 20,
      maxBatchSize: 3,
    })
    service.observeLocale('zh-CN')

    await service.saveSettings({
      ...DEFAULT_TOOL_SUMMARY_SETTINGS,
      enabled: true,
      mode: 'all',
      maxConcurrency: 2,
    })

    const session = testSession('/tmp/work', 'sess-batch')

    // Burst 1: 3 parallel tool calls arrive together -> coalesced into ONE single LLM call.
    for (let i = 1; i <= 3; i += 1) {
      service.observeSessionEvent(session, {
        seq: i,
        time: i,
        type: 'tool/call',
        data: { turn: 1, step: 1, callId: ToolCallId(`p-${i}`), name: `tool_${i}`, arguments: JSON.stringify({ n: i }) },
      })
    }
    await service.drain()
    expect(stream).toHaveBeenCalledTimes(1)
    expect(prompts[0]).toContain('[0] Tool: tool_1')
    expect(prompts[0]).toContain('[1] Tool: tool_2')
    expect(prompts[0]).toContain('[2] Tool: tool_3')
    expect(service.list('sess-batch')).toHaveLength(3)

    // Burst 2: 9 parallel calls in the same turn with maxBatchSize=3 and maxConcurrency=2
    // -> 3 batches total, at most 2 concurrent in-flight, all 9 queued and completed (no per-turn cap).
    for (let i = 4; i <= 12; i += 1) {
      service.observeSessionEvent(session, {
        seq: i,
        time: i,
        type: 'tool/call',
        data: { turn: 1, step: 2, callId: ToolCallId(`q-${i}`), name: `tool_${i}`, arguments: JSON.stringify({ n: i }) },
      })
    }
    await service.drain()
    expect(maxInflight).toBeLessThanOrEqual(2)
    expect(stream).toHaveBeenCalledTimes(4) // 1 from Burst 1 + 3 from Burst 2
    expect(service.list('sess-batch')).toHaveLength(12)

    service.dispose()
    await ctx.fiber.dispose()
  })

  it('handles missing-or-translate mode: skips same-locale, translates foreign descriptions via free APIs, and falls back to LLM when all APIs fail', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-summary-translate-'))
    roots.push(dir)

    const stream = vi.fn(async function* (req: { messages: Array<{ content: Array<{ text?: string }> }> }) {
      const prompt = req.messages[0]?.content[0]?.text ?? ''
      if (prompt.includes('[0]')) {
        yield { type: 'text-delta', text: JSON.stringify({ '0': '模型兜底翻译部署脚本' }) }
      } else {
        yield { type: 'text-delta', text: '模型总结缺失描述命令' }
      }
    })
    const ctx = fakeCtx({
      stream,
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' }],
    })

    let failAllFreeApis = false
    const freeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (failAllFreeApis) return new Response('unavailable', { status: 503 })
      if (url.startsWith('https://clients5.google.com/translate_a/t')) {
        const items = new URLSearchParams(String(init?.body ?? '')).getAll('q')
        return new Response(JSON.stringify(items.map(text => [
          text === 'Check repository status' ? '检查仓库状态' : '列出工作区文件',
          'en',
        ])), { status: 200 })
      }
      return new Response('err', { status: 500 })
    }) as unknown as typeof fetch

    const settingsStore = new ToolSummarySettingsStore(join(dir, 'tool-summary.json'))
    const summaryStore = new ToolSummaryStore(toolSummaryDbPath(dir))
    const service = new ToolSummaryService(ctx, settingsStore, summaryStore, {
      batchWindowMs: 15,
      fetcher: freeFetch,
    })
    service.observeLocale('zh-CN')

    await service.saveSettings({
      ...DEFAULT_TOOL_SUMMARY_SETTINGS,
      enabled: true,
      mode: 'missing-or-translate',
      maxConcurrency: 2,
    })

    const session = testSession('/tmp/work', 'sess-tr')

    // 1. Already Chinese inline description -> skipped completely (neither translator nor LLM called).
    service.observeSessionEvent(session, {
      seq: 1,
      time: 1,
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: ToolCallId('zh-native'), name: 'bash', arguments: JSON.stringify({ command: 'git status', description: '检查仓库状态' }) },
    })
    // 2 & 3. Two English inline descriptions in parallel -> translated in ONE free API batch (0 LLM calls).
    service.observeSessionEvent(session, {
      seq: 2,
      time: 2,
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: ToolCallId('en-1'), name: 'bash', arguments: JSON.stringify({ command: 'git status', description: 'Check repository status' }) },
    })
    service.observeSessionEvent(session, {
      seq: 3,
      time: 3,
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: ToolCallId('en-2'), name: 'bash', arguments: JSON.stringify({ command: 'ls', description: 'List workspace files' }) },
    })
    // 4. Missing description -> summarized by sidecar LLM.
    service.observeSessionEvent(session, {
      seq: 4,
      time: 4,
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: ToolCallId('missing-1'), name: 'bash', arguments: JSON.stringify({ command: 'pnpm build' }) },
    })

    await service.drain()

    const list1 = service.list('sess-tr')
    expect(list1.some(item => item.callId === 'zh-native')).toBe(false)
    expect(list1.find(item => item.callId === 'en-1')).toMatchObject({ summary: '检查仓库状态', provider: 'translate', model: 'google-dict' })
    expect(list1.find(item => item.callId === 'en-2')).toMatchObject({ summary: '列出工作区文件', provider: 'translate', model: 'google-dict' })
    expect(list1.find(item => item.callId === 'missing-1')).toMatchObject({ summary: '模型总结缺失描述命令', provider: 'deepseek-official' })
    expect(stream).toHaveBeenCalledTimes(1) // only missing-1 hit the LLM

    // 5. All free translation APIs fail -> gracefully falls back to the sidecar LLM.
    failAllFreeApis = true
    service.observeSessionEvent(session, {
      seq: 5,
      time: 5,
      type: 'tool/call',
      data: { turn: 1, step: 2, callId: ToolCallId('en-fallback'), name: 'bash', arguments: JSON.stringify({ command: './deploy.sh', description: 'Run deployment script' }) },
    })
    await service.drain()
    expect(service.list('sess-tr').find(item => item.callId === 'en-fallback')).toMatchObject({
      summary: '模型兜底翻译部署脚本',
      provider: 'deepseek-official',
    })
    expect(stream).toHaveBeenCalledTimes(2)

    service.dispose()
    await ctx.fiber.dispose()
  })

  it('serves ETag / 304 Not Modified on tool-summary and auto-approve polling routes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-summary-routes-'))
    roots.push(dir)
    const ctx = new Context()
    const host = new WebHost(ctx)
    const reviewer = new AutoApproveReviewer(ctx, new AutoApproveSettingsStore(join(dir, 'approvals.json')), {
      autoApprovePresets: [],
      permissionDefaults: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
      presets: () => undefined,
    })
    const summaryStore = new ToolSummaryStore(toolSummaryDbPath(dir))
    const toolSummary = new ToolSummaryService(ctx, new ToolSummarySettingsStore(join(dir, 'tool-summary.json')), summaryStore)
    const disposers = registerControlRoutes(ctx, reviewer, { toolSummary })

    try {
      const settingsRoute = host.routes.get(TOOL_SUMMARY_SETTINGS_ROUTE)!
      const itemsRoute = host.routes.get(TOOL_SUMMARY_ITEMS_ROUTE)!
      const reviewsRoute = host.routes.get(AUTO_APPROVE_REVIEWS_ROUTE)!

      const initialSettings = await callRoute(settingsRoute, mockRequest('GET', TOOL_SUMMARY_SETTINGS_ROUTE))
      expect(initialSettings.status).toBe(200)
      expect(initialSettings.json.settings.enabled).toBe(false)

      const saved = await callRoute(settingsRoute, mockRequest('POST', TOOL_SUMMARY_SETTINGS_ROUTE, {
        enabled: true,
        provider: 'openai',
        model: 'gpt-4.1-mini',
        mode: 'missing-or-translate',
        language: 'zh',
        maxConcurrency: 4,
      }))
      expect(saved.status).toBe(200)
      expect(saved.json).toMatchObject({
        enabled: true,
        provider: 'openai',
        model: 'gpt-4.1-mini',
        mode: 'missing-or-translate',
        language: 'zh',
        maxConcurrency: 4,
      })

      summaryStore.put({
        sessionId: 's-etag',
        callId: 'c1',
        toolName: 'bash',
        summary: '检查环境配置',
        locale: 'zh',
        createdAt: 100,
      })

      const firstItems = await callRoute(itemsRoute, mockRequest('GET', `${TOOL_SUMMARY_ITEMS_ROUTE}?sessionId=s-etag`))
      expect(firstItems.status).toBe(200)
      expect(firstItems.headers.etag).toBeTruthy()
      expect(firstItems.json.items).toHaveLength(1)

      const unchangedItems = await callRoute(
        itemsRoute,
        mockRequest('GET', `${TOOL_SUMMARY_ITEMS_ROUTE}?sessionId=s-etag`, undefined, { 'if-none-match': firstItems.headers.etag! }),
      )
      expect(unchangedItems.status).toBe(304)
      expect(unchangedItems.text).toBe('')

      const firstReviews = await callRoute(reviewsRoute, mockRequest('GET', `${AUTO_APPROVE_REVIEWS_ROUTE}?sessionId=s-etag`))
      expect(firstReviews.status).toBe(200)
      expect(firstReviews.headers.etag).toBeTruthy()
      const unchangedReviews = await callRoute(
        reviewsRoute,
        mockRequest('GET', `${AUTO_APPROVE_REVIEWS_ROUTE}?sessionId=s-etag`, undefined, { 'if-none-match': firstReviews.headers.etag! }),
      )
      expect(unchangedReviews.status).toBe(304)
    } finally {
      for (const dispose of disposers) dispose()
      toolSummary.dispose()
      await reviewer.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('prefers X-DSH-Locale over Accept-Language and honors explicit language override vs follow-DSH auto mode', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-summary-locale-'))
    roots.push(dir)
    const ctx = new Context()
    const host = new WebHost(ctx)
    const reviewer = new AutoApproveReviewer(ctx, new AutoApproveSettingsStore(join(dir, 'approvals.json')), {
      autoApprovePresets: [],
      permissionDefaults: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
      presets: () => undefined,
    })
    const summaryStore = new ToolSummaryStore(toolSummaryDbPath(dir))
    const toolSummary = new ToolSummaryService(ctx, new ToolSummarySettingsStore(join(dir, 'tool-summary.json')), summaryStore)
    const disposers = registerControlRoutes(ctx, reviewer, { toolSummary })

    try {
      const settingsRoute = host.routes.get(TOOL_SUMMARY_SETTINGS_ROUTE)!
      const itemsRoute = host.routes.get(TOOL_SUMMARY_ITEMS_ROUTE)!

      // Desktop Electron sends Accept-Language: en-US while DSH UI is zh-CN -> X-DSH-Locale must win.
      const itemsRes = await callRoute(
        itemsRoute,
        mockRequest('GET', `${TOOL_SUMMARY_ITEMS_ROUTE}?sessionId=s-loc`, undefined, {
          'accept-language': 'en-US,en;q=0.9',
          [CLIENT_LOCALE_HEADER]: 'zh-CN',
        }),
      )
      expect(itemsRes.status).toBe(200)
      expect(toolSummary.detectedLocale()).toBe('zh')
      expect(toolSummary.locale()).toBe('zh')
      expect(reviewer.locale()).toBe('zh')
      expect(resolveApprovalLocale(ctx)).toBe('zh')

      // Settings GET reports detectedLocale alongside settings.
      const getRes = await callRoute(settingsRoute, mockRequest('GET', TOOL_SUMMARY_SETTINGS_ROUTE, undefined, {
        'accept-language': 'en-US',
        [CLIENT_LOCALE_HEADER]: 'zh',
      }))
      expect(getRes.status).toBe(200)
      expect(getRes.json.detectedLocale).toBe('zh')
      expect(getRes.json.settings.language).toBe('auto')

      // Explicit override to English ignores detected zh; resetting to auto follows DSH again.
      await toolSummary.saveSettings({ language: 'en' })
      expect(toolSummary.locale()).toBe('en')
      expect(toolSummary.detectedLocale()).toBe('zh')

      await toolSummary.saveSettings({ language: 'auto' })
      expect(toolSummary.locale()).toBe('zh')
    } finally {
      for (const dispose of disposers) dispose()
      toolSummary.dispose()
      await reviewer.dispose()
      await ctx.fiber.dispose()
    }
  })
})
