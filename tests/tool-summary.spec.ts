import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AutoApproveReviewer, AutoApproveSettingsStore } from '../src/auto-approve.ts'
import { registerControlRoutes, type ControlRouteHost } from '../src/control-routes.ts'
import {
  AUTO_APPROVE_REVIEWS_ROUTE,
  TOOL_SUMMARY_ITEMS_ROUTE,
  TOOL_SUMMARY_SETTINGS_ROUTE,
} from '../src/invocations.ts'
import {
  DEFAULT_TOOL_SUMMARY_SETTINGS,
  ToolSummaryService,
  ToolSummarySettingsStore,
  hasMeaningfulInlineSummary,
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

    // Reopen to verify SQLite persistence and bounded row pruning (maxStoredRows = 12).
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

describe('ToolSummaryService', () => {
  it('validates settings and sanitizes LLM output', () => {
    expect(parseToolSummarySettings({ enabled: true, mode: 'missing-only', maxPerTurn: 999, timeoutMs: 500 }))
      .toEqual({
        enabled: true,
        provider: '',
        model: '',
        mode: 'missing-only',
        timeoutMs: 2_000,
        maxPerTurn: 200,
      })
    expect(sanitizeSummaryText('1. "检查 Git 状态与变更。"', 'zh')).toBe('检查 Git 状态与变更')
    expect(sanitizeSummaryText('Summary: Check git status.', 'en')).toBe('Check git status')
    expect(hasMeaningfulInlineSummary('bash', JSON.stringify({ command: 'git status', description: 'Run git status' }))).toBe(false)
    expect(hasMeaningfulInlineSummary('bash', JSON.stringify({ command: 'git status', description: 'Check repository status' }))).toBe(true)
  })

  it('summarizes all harnesses and tools when enabled, dedupes identical calls, and respects missing-only and maxPerTurn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-summary-svc-'))
    roots.push(dir)
    const stream = vi.fn(async function* (req: { messages: Array<{ content: Array<{ text?: string }> }> }) {
      const prompt = req.messages[0]?.content[0]?.text ?? ''
      if (prompt.includes('Tool: read')) yield { type: 'text-delta', text: '读取自动审批源码' }
      else if (prompt.includes('Tool: mcp__docs__search')) yield { type: 'text-delta', text: '检索插件架构文档' }
      else yield { type: 'text-delta', text: '检查 Git 工作区状态' }
    })
    const ctx = fakeCtx({
      stream,
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' }],
    })
    const settingsStore = new ToolSummarySettingsStore(join(dir, 'tool-summary.json'))
    const summaryStore = new ToolSummaryStore(toolSummaryDbPath(dir))
    const service = new ToolSummaryService(ctx, settingsStore, summaryStore)
    service.observeLocale('zh-CN,zh;q=0.9')

    const session = testSession('/tmp/work', 'sess-all')
    // Disabled by default: zero LLM calls.
    await settingsStore.read()
    service.observeSessionEvent(session, {
      seq: 1,
      time: 1,
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: ToolCallId('disabled-1'), name: 'bash', arguments: '{"command":"ls"}' },
    })
    await service.drain()
    expect(stream).not.toHaveBeenCalled()

    // Enable with mode: 'all' and automatic model selection.
    await service.saveSettings({ ...DEFAULT_TOOL_SUMMARY_SETTINGS, enabled: true, mode: 'all', maxPerTurn: 4 })
    service.observeSessionEvent(session, {
      seq: 2,
      time: 2,
      type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text: '帮我检查一下插件的自动审批和架构文档' }] },
    })
    // DSH native read tool
    service.observeSessionEvent(session, {
      seq: 3,
      time: 3,
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: ToolCallId('dsh-read-1'), name: 'read', arguments: '{"file_path":"/tmp/work/src/auto-approve.ts"}' },
    })
    // Codex/Claude/ACP bash tool
    service.observeSessionEvent(session, {
      seq: 4,
      time: 4,
      type: 'tool/call',
      data: { turn: 1, step: 2, callId: ToolCallId('codex:cmd-1'), name: 'bash', arguments: '{"command":"git status"}' },
    })
    // External MCP tool
    service.observeSessionEvent(session, {
      seq: 5,
      time: 5,
      type: 'tool/call',
      data: { turn: 1, step: 3, callId: ToolCallId('acp:mcp-1'), name: 'mcp__docs__search', arguments: '{"query":"plugin"}' },
    })
    await service.drain()
    expect(stream).toHaveBeenCalledTimes(3)
    expect(stream).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'deepseek-official',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'off',
    }))

    // Duplicate bash call with identical arguments should hit the in-memory dedupe cache without another LLM call.
    service.observeSessionEvent(session, {
      seq: 6,
      time: 6,
      type: 'tool/call',
      data: { turn: 1, step: 4, callId: ToolCallId('claude:cmd-2'), name: 'bash', arguments: '{"command":"git status"}' },
    })
    await service.drain()
    expect(stream).toHaveBeenCalledTimes(3)

    const items = service.list('sess-all')
    expect(items.map(i => [i.callId, i.summary])).toEqual([
      ['dsh-read-1', '读取自动审批源码'],
      ['codex:cmd-1', '检查 Git 工作区状态'],
      ['acp:mcp-1', '检索插件架构文档'],
      ['claude:cmd-2', '检查 Git 工作区状态'],
    ])

    // Switch to missing-only mode on turn 2: calls with meaningful inline descriptions are skipped.
    await service.saveSettings({ enabled: true, mode: 'missing-only', provider: 'custom', model: 'mini-fast' })
    service.observeSessionEvent(session, {
      seq: 7,
      time: 7,
      type: 'tool/call',
      data: { turn: 2, step: 1, callId: ToolCallId('has-desc'), name: 'bash', arguments: '{"command":"pnpm test","description":"运行完整单测"}' },
    })
    service.observeSessionEvent(session, {
      seq: 8,
      time: 8,
      type: 'tool/call',
      data: { turn: 2, step: 2, callId: ToolCallId('no-desc'), name: 'bash', arguments: '{"command":"pnpm build"}' },
    })
    await service.drain()
    expect(stream).toHaveBeenCalledTimes(4)
    expect(stream).toHaveBeenLastCalledWith(expect.objectContaining({
      provider: 'custom',
      model: 'mini-fast',
    }))
    expect(service.list('sess-all').some(i => i.callId === 'has-desc')).toBe(false)
    expect(service.list('sess-all').some(i => i.callId === 'no-desc')).toBe(true)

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
        mode: 'missing-only',
        maxPerTurn: 20,
      }))
      expect(saved.status).toBe(200)
      expect(saved.json).toMatchObject({ enabled: true, provider: 'openai', model: 'gpt-4.1-mini', mode: 'missing-only', maxPerTurn: 20 })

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

      // Auto-approve reviews route also returns ETag and answers 304 when unchanged.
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
})
