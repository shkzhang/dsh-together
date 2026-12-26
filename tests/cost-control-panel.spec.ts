// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TogetherCostControlSnapshot, HarnessCostStatus } from '../src/cost-control.ts'
import { HARNESS_IDS } from '../src/harness-ids.ts'
import { COST_CONTROL_ROUTE } from '../src/invocations.ts'
import { en, zh, type FederatedHarnessKey } from '../src/client/locales.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, onClick, disabled, ...rest }: {
    children?: ReactNode
    onClick?: () => void
    disabled?: boolean
  }) => createElement('button', { type: 'button', onClick, disabled, ...rest }, children),
  Switch: ({ checked, label, onChange, disabled }: {
    checked: boolean
    label: string
    disabled?: boolean
    onChange: (value: boolean) => void
  }) => createElement('input', {
    type: 'checkbox',
    'aria-label': label,
    checked,
    disabled,
    onChange: (event: { target: { checked: boolean } }) => onChange(event.target.checked),
  }),
}))

import { CostControlPanel } from '../src/client/CostControlPanel.tsx'

function makeTranslator(dict: Record<FederatedHarnessKey, string>) {
  return (key: FederatedHarnessKey, params?: Record<string, string | number>): string => {
    let text = dict[key]
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  }
}

function makeSnapshot(overrides: Partial<TogetherCostControlSnapshot> = {}): TogetherCostControlSnapshot {
  const harnesses = Object.fromEntries(HARNESS_IDS.map(id => {
    const base: HarnessCostStatus = {
      harness: id,
      effectiveMode: id === 'dsh' ? 'api_spend' : 'official_quota',
      pressure: 'low',
      budgetBlocked: false,
      spend: {
        dailyUsd: id === 'dsh' ? 1.25 : 0,
        monthlyUsd: id === 'dsh' ? 12.5 : 0,
        totalUsd: id === 'dsh' ? 24.0 : 0,
        dailyTokens: id === 'dsh' ? 250_000 : 0,
        monthlyTokens: id === 'dsh' ? 2_500_000 : 0,
        totalTokens: id === 'dsh' ? 5_000_000 : 0,
        byOrigin: { userUsd: id === 'dsh' ? 20 : 0, automatedUsd: id === 'dsh' ? 4 : 0, orbitUsd: id === 'dsh' ? 4 : 0, otherUsd: 0 },
      },
      summary: id === 'dsh' ? 'day $1.2500 / month $12.5000' : 'quota not loaded',
      ...(id === 'codex'
        ? {
            officialQuota: {
              available: true,
              windows: [
                {
                  label: '5h',
                  usedPercent: 32,
                  remainingPercent: 68,
                  effectiveRemainingPercent: 58,
                  pressure: 'low',
                  nearReset: false,
                  burnRate: 1.0,
                },
              ],
            },
          }
        : id !== 'dsh'
          ? { officialQuota: { available: false, windows: [] } }
          : { apiSpend: { maxRatio: 0.25, dailyRatio: 0.25, pressure: 'low', blocked: false } }),
    }
    return [id, base]
  })) as Record<typeof HARNESS_IDS[number], HarnessCostStatus>

  return {
    enabled: false,
    settings: {
      enabled: false,
      harnesses: {},
    },
    globalSpend: {
      dailyUsd: 1.25,
      monthlyUsd: 12.5,
      totalUsd: 24.0,
      dailyTokens: 250_000,
      monthlyTokens: 2_500_000,
      totalTokens: 5_000_000,
      byOrigin: { userUsd: 20, automatedUsd: 4, orbitUsd: 4, otherUsd: 0 },
    },
    globalPressure: 'low',
    globalBlocked: false,
    harnesses,
    cacheTtl: [
      {
        key: 'claude::claude-sonnet-4',
        harness: 'claude',
        model: 'claude-sonnet-4',
        estimatedTtlMs: 300_000,
        confidence: 'medium',
        totalHits: 12,
        totalMisses: 3,
      },
      {
        key: 'dsh::deepseek-chat',
        harness: 'dsh',
        model: 'deepseek-chat',
        estimatedTtlMs: null,
        confidence: 'prior',
        totalHits: 2,
        totalMisses: 0,
      },
    ],
    updatedAt: Date.now(),
    ...overrides,
  }
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('CostControlPanel UI & localized copy', () => {
  it('renders localized zh summaries without leaking raw English backend strings, and toggles extra engines', async () => {
    const snapshot = makeSnapshot()
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => snapshot,
    })
    vi.stubGlobal('fetch', fetchMock)

    const t = makeTranslator(zh)
    await act(async () => {
      root.render(createElement(CostControlPanel, { t, active: true }))
    })

    expect(fetchMock).toHaveBeenCalledWith(COST_CONTROL_ROUTE)
    const text = container.textContent ?? ''
    // Master state badge + localized summaries (Chinese UI defaults to CNY at 7.2x; no Orbit/routing jargon leaked)
    expect(text).toContain(zh['cost.state.passive'])
    expect(text).toContain('5h 剩余 68%')
    expect(text).toContain(zh['cost.summary.quotaPending'])
    expect(text).toContain('今日 ¥9.000 · 本月 ¥90.00')
    expect(text).toContain('对话 ¥144.00 · 扩展 ¥28.80')
    expect(text).not.toContain('quota not loaded')
    expect(text).not.toContain('day $1.2500')
    expect(text).not.toContain('Orbit')
    expect(text).not.toContain('路由')
    expect(text).not.toContain('调度')

    // Cache TTL localized rows
    expect(text).toContain('约 5 分钟')
    expect(text).toContain(zh['cost.cacheTtl.infinite'])
    expect(text).toContain(zh['cost.cacheTtl.conf.medium'])
    expect(text).toContain(zh['cost.cacheTtl.conf.prior'])

    // Only core/active engines shown initially; clicking "show more" reveals the rest.
    expect(text).not.toContain(zh['harness.kimi'])
    const showMore = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('展开其余'))
    expect(showMore).toBeTruthy()
    await act(async () => { showMore!.click() })
    expect(container.textContent).toContain(zh['harness.kimi'])
  })

  it('requires two-step inline confirmation before resetting spend or cache stats', async () => {
    let current = makeSnapshot({ enabled: true })
    const posts: unknown[] = []
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body))
        posts.push(body)
        if (body.resetCacheTtl) current = { ...current, cacheTtl: [] }
        return { ok: true, json: async () => current }
      }
      return { ok: true, json: async () => current }
    })
    vi.stubGlobal('fetch', fetchMock)

    const t = makeTranslator(zh)
    await act(async () => {
      root.render(createElement(CostControlPanel, { t, active: true }))
    })

    const buttonByText = (label: string) =>
      [...container.querySelectorAll('button')].find(b => b.textContent === label)

    // First click on Reset Today only arms confirmation, no POST sent yet.
    await act(async () => { buttonByText(zh['cost.reset.today'])!.click() })
    expect(posts).toHaveLength(0)
    expect(buttonByText(zh['cost.reset.confirmToday'])).toBeTruthy()

    // Cancel disarms without sending POST.
    await act(async () => { buttonByText(zh['extensions.cancel'])!.click() })
    expect(posts).toHaveLength(0)

    // Two-step confirmation for Reset Cache TTL clears table and sends POST.
    await act(async () => { buttonByText(zh['cost.cacheTtl.reset'])!.click() })
    expect(posts).toHaveLength(0)
    await act(async () => { buttonByText(zh['cost.cacheTtl.confirmReset'])!.click() })
    expect(posts).toEqual([{ resetCacheTtl: true }])
    expect(container.textContent).toContain(zh['cost.cacheTtl.empty'])
  })

  it('preserves rendered data and shows an inline alert when a save request fails', async () => {
    const snapshot = makeSnapshot()
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return { ok: false, status: 500, text: async () => 'write failed' }
      }
      return { ok: true, json: async () => snapshot }
    })
    vi.stubGlobal('fetch', fetchMock)

    const t = makeTranslator(en)
    await act(async () => {
      root.render(createElement(CostControlPanel, { t, active: true }))
    })

    const masterToggle = container.querySelector<HTMLInputElement>(`input[type="checkbox"][aria-label="${en['cost.enable.title']}"]`)!
    await act(async () => { masterToggle.click() })

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('write failed')
    // Existing metric data remains intact on screen.
    expect(container.textContent).toContain('$12.50')
  })

  it('surfaces unpriced tokens warning, quota hardAction control, and no-token-telemetry note', async () => {
    const base = makeSnapshot()
    const snapshot: TogetherCostControlSnapshot = {
      ...base,
      globalSpend: { ...base.globalSpend, unpricedTokens: 100_925 },
      harnesses: {
        ...base.harnesses,
        dsh: {
          ...base.harnesses.dsh,
          spend: { ...base.harnesses.dsh.spend, dailyUsd: 0, monthlyUsd: 0, totalUsd: 0, totalTokens: 100_925, unpricedTokens: 100_925 },
        },
        cursor: {
          ...base.harnesses.cursor,
          spend: { ...base.harnesses.cursor.spend, totalTokens: 0, unpricedTokens: 0 },
        },
      },
    }
    const posts: unknown[] = []
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)))
      }
      return { ok: true, json: async () => snapshot }
    })
    vi.stubGlobal('fetch', fetchMock)

    const t = makeTranslator(zh)
    await act(async () => {
      root.render(createElement(CostControlPanel, { t, active: true }))
    })

    // Global unpriced notice is rendered
    expect(container.textContent).toContain('100.9K')
    expect(container.textContent).toContain('未匹配到模型单价')

    // Expand Codex -> official_quota hardAction selector is present
    const codexToggle = [...container.querySelectorAll('button')]
      .find(b => b.textContent?.includes(zh['harness.codex']))!
    await act(async () => { codexToggle.click() })
    expect(container.textContent).toContain(zh['cost.quota.hardAction'])

    // Show extra engines and expand Cursor -> shows no-token-telemetry hint
    const showMore = [...container.querySelectorAll('button')]
      .find(b => b.textContent?.includes('展开其余'))!
    await act(async () => { showMore.click() })
    const cursorToggle = [...container.querySelectorAll('button')]
      .find(b => b.textContent?.includes(zh['harness.cursor']))!
    await act(async () => { cursorToggle.click() })
    expect(container.textContent).toContain(zh['cost.engine.noTokenTelemetry'])
  })

  it('defaults the conversation cache countdown toggle to off and posts updates on toggle', async () => {
    let current = makeSnapshot()
    const posts: unknown[] = []
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body))
        posts.push(body)
        if (typeof body.cacheReminderEnabled === 'boolean') {
          current = {
            ...current,
            settings: { ...current.settings, cacheReminderEnabled: body.cacheReminderEnabled },
          }
        }
        return { ok: true, json: async () => current }
      }
      return { ok: true, json: async () => current }
    })
    vi.stubGlobal('fetch', fetchMock)

    const t = makeTranslator(zh)
    await act(async () => {
      root.render(createElement(CostControlPanel, { t, active: true }))
    })

    const toggle = container.querySelector<HTMLInputElement>(
      `input[type="checkbox"][aria-label="${zh['cost.cacheReminder.title']}"]`,
    )
    expect(toggle).toBeTruthy()
    expect(toggle!.checked).toBe(false)

    await act(async () => { toggle!.click() })
    expect(posts).toEqual([{ cacheReminderEnabled: true }])
    expect(toggle!.checked).toBe(true)
  })

  it('switches display currency, syncs live FX rate, and converts budget limit inputs in active currency', async () => {
    let current = makeSnapshot({
      settings: {
        version: 1,
        enabled: true,
        globalLimits: { dailyUsd: 10 },
        harnesses: {},
      },
    })
    const posts: Record<string, unknown>[] = []
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        posts.push(body)
        if (body.syncExchangeRate === true) {
          current = {
            ...current,
            settings: {
              ...current.settings,
              usdToCnyRate: 6.8,
              usdToCnySource: 'open-er-api',
              usdToCnyUpdatedAt: Date.now(),
            },
          }
        }
        if (typeof body.displayCurrency === 'string') {
          current = {
            ...current,
            settings: {
              ...current.settings,
              ...(body.displayCurrency === 'auto'
                ? { displayCurrency: undefined }
                : { displayCurrency: body.displayCurrency as 'CNY' | 'USD' }),
            },
          }
        }
        if (body.globalLimits !== undefined) {
          current = {
            ...current,
            settings: {
              ...current.settings,
              globalLimits: body.globalLimits as TogetherCostControlSnapshot['settings']['globalLimits'],
            },
          }
        }
        return { ok: true, json: async () => current }
      }
      return { ok: true, json: async () => current }
    })
    vi.stubGlobal('fetch', fetchMock)

    const t = makeTranslator(zh)
    await act(async () => {
      root.render(createElement(CostControlPanel, { t, active: true }))
    })

    // Default zh -> CNY (7.2): daily limit $10 renders as 72 with ¥ prefix
    const dailyInput = () => {
      const label = [...container.querySelectorAll('label')].find(l => l.textContent?.includes(zh['cost.limit.daily']))
      return label?.querySelector<HTMLInputElement>('input') ?? null
    }
    expect(dailyInput()?.value).toBe('72')
    expect(container.textContent).toContain('¥172.80')

    // Clicking "同步实时汇率" posts { syncExchangeRate: true } and refreshes amounts & limit display (6.8x)
    const syncBtn = [...container.querySelectorAll('button')].find(b => b.textContent === zh['cost.currency.sync'])!
    await act(async () => { syncBtn.click() })
    expect(posts[0]).toEqual({ syncExchangeRate: true })
    expect(dailyInput()?.value).toBe('68')
    expect(container.textContent).toContain('¥163.20')

    // Editing daily limit in CNY (136 / 6.8 = 20 USD) saves converted USD value
    const inputEl = dailyInput()!
    await act(async () => {
      inputEl.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(inputEl, '136')
      inputEl.dispatchEvent(new Event('input', { bubbles: true }))
      inputEl.blur()
    })
    expect(posts[1]).toEqual({ globalLimits: { dailyUsd: 20 } })

    // Switching currency select to USD posts { displayCurrency: 'USD' } and shows USD values ($24.00, limit 20)
    const currencySelect = container.querySelector<HTMLSelectElement>(`select[aria-label="${zh['cost.currency.label']}"]`)!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
      setter.call(currencySelect, 'USD')
      currencySelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(posts[2]).toEqual({ displayCurrency: 'USD' })
    expect(container.textContent).toContain('$24.00')
    expect(dailyInput()?.value).toBe('20')
  })

  it('displays cache TTL prediction accuracy percentage, breakdown tooltip, pending state, and em-dash for infinite TTL', async () => {
    const snapshot = makeSnapshot({
      cacheTtl: [
        {
          key: 'antigravity::relay::gemini-4-neon',
          harness: 'antigravity',
          provider: 'relay',
          model: 'gemini-4-neon',
          estimatedTtlMs: 25 * 60_000,
          confidence: 'medium',
          telemetrySupported: true,
          status: 'ready',
          totalObserved: 612,
          totalHits: 608,
          totalMisses: 4,
          predictionTotal: 10,
          predictionCorrect: 8,
          falseExpired: 1,
          falseWarm: 1,
          shouldProbeLonger: false,
          updatedAt: Date.now(),
        },
        {
          key: 'dsh::sub2api::qwen4-35b-a3b-ultra',
          harness: 'dsh',
          provider: 'sub2api',
          model: 'qwen4-35b-a3b-ultra',
          estimatedTtlMs: 0,
          confidence: 'medium',
          telemetrySupported: false,
          status: 'ready',
          totalObserved: 3,
          totalHits: 0,
          totalMisses: 3,
          predictionTotal: 0,
          predictionCorrect: 0,
          falseExpired: 0,
          falseWarm: 0,
          shouldProbeLonger: false,
          updatedAt: Date.now() - 1_000,
        },
        {
          key: 'codex::default::gpt-6.3-astra',
          harness: 'codex',
          provider: 'default',
          model: 'gpt-6.3-astra',
          estimatedTtlMs: null,
          confidence: 'medium',
          telemetrySupported: true,
          status: 'ready',
          totalObserved: 535,
          totalHits: 531,
          totalMisses: 4,
          predictionTotal: 0,
          predictionCorrect: 0,
          falseExpired: 0,
          falseWarm: 0,
          shouldProbeLonger: false,
          updatedAt: Date.now() - 2_000,
        },
      ],
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => snapshot,
    }))

    const t = makeTranslator(zh)
    await act(async () => {
      root.render(createElement(CostControlPanel, { t, active: true }))
    })

    const list = container.querySelector('[role="list"]')!
    expect(list.textContent).toContain(zh['cost.cacheTtl.accuracy'])
    const items = [...list.querySelectorAll('[role="listitem"]')]
    expect(items).toHaveLength(3)

    // Item 1: finite TTL with 8/10 -> 80% + tooltip breakdown
    expect(items[0]!.textContent).toContain('80%')
    expect(items[0]!.textContent).toContain('8/10')
    const accEl = items[0]!.querySelector('[title*="误报过期 1 次"]')
    expect(accEl).toBeTruthy()
    expect(accEl?.getAttribute('title')).toContain('提前失效 1 次')

    // Item 2: finite TTL (0 min) with 0 verified predictions -> 待验证
    expect(items[1]!.textContent).toContain(zh['cost.cacheTtl.accuracyPending'])

    // Item 3: infinite TTL omits accuracy metric rather than showing an empty placeholder
    expect(items[2]!.textContent).not.toContain(zh['cost.cacheTtl.accuracy'])
    expect(items[2]!.textContent).not.toContain(zh['cost.cacheTtl.accuracyPending'])
  })

  it('disambiguates duplicate (harness, model) rows in the cache TTL table with channel labels', async () => {
    const base = makeSnapshot()
    const snapshot = makeSnapshot({
      harnesses: {
        ...base.harnesses,
        antigravity: {
          ...base.harnesses.antigravity,
          channels: [
            {
              channelKey: 'antigravity::5060642e-991a-45c6-ad4c-40e582adecff',
              harness: 'antigravity',
              channelId: '5060642e-991a-45c6-ad4c-40e582adecff',
              label: '中转 A',
              isOfficial: false,
              source: 'cc-switch',
              configuredMode: 'auto',
              effectiveMode: 'api_spend',
              effectiveMultiplier: 1,
              multiplierSource: 'default',
              spend: base.harnesses.antigravity.spend,
              pressure: 'low',
              penalty: 0,
              budgetBlocked: false,
              summary: '',
            },
          ],
        },
      },
      cacheTtl: [
        {
          key: 'antigravity::5060642e-991a-45c6-ad4c-40e582adecff::gemini-4-neon',
          harness: 'antigravity',
          provider: '5060642e-991a-45c6-ad4c-40e582adecff',
          model: 'gemini-4-neon',
          estimatedTtlMs: 25 * 60_000,
          confidence: 'medium',
          telemetrySupported: true,
          status: 'ready',
          totalObserved: 711,
          totalHits: 706,
          totalMisses: 5,
          shouldProbeLonger: false,
          updatedAt: Date.now(),
        },
        {
          key: 'antigravity::federated/antigravity::gemini-4-neon',
          harness: 'antigravity',
          provider: 'federated/antigravity',
          model: 'gemini-4-neon',
          estimatedTtlMs: null,
          confidence: 'prior',
          telemetrySupported: true,
          status: 'ready',
          totalObserved: 2,
          totalHits: 2,
          totalMisses: 0,
          shouldProbeLonger: false,
          updatedAt: Date.now() - 1_000,
        },
      ],
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => snapshot,
    }))

    const t = makeTranslator(zh)
    await act(async () => {
      root.render(createElement(CostControlPanel, { t, active: true }))
    })

    const items = [...container.querySelectorAll('[role="list"] [role="listitem"]')]
    expect(items).toHaveLength(2)
    expect(items[0]!.textContent).toContain('中转 A')
    expect(items[1]!.textContent).toContain(zh['cost.cacheTtl.sourceDefault'])
  })

  it('displays cache hit rate and greater-than lower bound for long-lived infinite-TTL models', async () => {
    const snapshot = makeSnapshot({
      cacheTtl: [
        {
          key: 'codex::relay::gpt-6.3-astra',
          harness: 'codex',
          provider: 'relay',
          model: 'gpt-6.3-astra',
          estimatedTtlMs: null,
          observedMaxHitMs: 150 * 60_000, // 2.5h verified lower bound
          confidence: 'medium',
          telemetrySupported: true,
          status: 'ready',
          totalObserved: 549,
          totalHits: 544,
          totalMisses: 5,
          shouldProbeLonger: false,
          updatedAt: Date.now(),
        },
        {
          key: 'dsh::sub2api::qwen4-35b-a3b-ultra',
          harness: 'dsh',
          provider: 'sub2api',
          model: 'qwen4-35b-a3b-ultra',
          estimatedTtlMs: 0,
          observedMaxHitMs: null,
          confidence: 'medium',
          telemetrySupported: false,
          status: 'ready',
          totalObserved: 3,
          totalHits: 0,
          totalMisses: 3,
          shouldProbeLonger: false,
          updatedAt: Date.now() - 1_000,
        },
        {
          key: 'codex::relay::gpt-6.2-sol',
          harness: 'codex',
          provider: 'relay',
          model: 'gpt-6.2-sol',
          estimatedTtlMs: null,
          observedMaxHitMs: 3 * 60_000, // < 10m -> still shows 暂未观测到过期
          confidence: 'medium',
          telemetrySupported: true,
          status: 'ready',
          totalObserved: 26,
          totalHits: 25,
          totalMisses: 1,
          shouldProbeLonger: false,
          updatedAt: Date.now() - 2_000,
        },
      ],
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => snapshot,
    }))

    const t = makeTranslator(zh)
    await act(async () => {
      root.render(createElement(CostControlPanel, { t, active: true }))
    })

    const list = container.querySelector('[role="list"]')!
    expect(list.textContent).toContain(zh['cost.cacheTtl.hitRate'])
    const items = [...list.querySelectorAll('[role="listitem"]')]
    expect(items).toHaveLength(3)

    // Item 1: long-lived model shows "大于 2.5 小时" and 99.1% hit rate (544/5)
    expect(items[0]!.textContent).toContain('大于 2.5 小时')
    expect(items[0]!.textContent).toContain('99.1%')
    expect(items[0]!.textContent).toContain('(544/5)')

    // Item 2: 0-hit model shows 0% hit rate
    expect(items[1]!.textContent).toContain('0 分钟')
    expect(items[1]!.textContent).toContain('0%')

    // Item 3: observedMaxHitMs < 10m keeps "暂未观测到过期" and shows 96.2% hit rate
    expect(items[2]!.textContent).toContain(zh['cost.cacheTtl.infinite'])
    expect(items[2]!.textContent).toContain('96.2%')
  })
})
