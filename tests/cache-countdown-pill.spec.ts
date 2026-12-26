// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionCacheStatus } from '../src/cost-control.ts'
import { CACHE_SESSION_STATUS_ROUTE } from '../src/invocations.ts'
import { CACHE_REMINDER_CHANGED } from '../src/client/CostControlPanel.tsx'
import { zh, type FederatedHarnessKey } from '../src/client/locales.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconClockOutlineRegular: () => createElement('svg', { 'data-icon': 'clock' }),
}))

import { CacheCountdownPill, computeCacheCountdown } from '../src/client/CacheCountdownPill.tsx'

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

describe('computeCacheCountdown', () => {
  const baseSession = {
    sessionId: 's-1',
    harness: 'claude' as const,
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    lastCallAt: 1_700_000_000_000,
    promptTokens: 20_000,
    lastCacheReadTokens: 18_000,
    estimatedTtlMs: 6 * 60_000,
    confidence: 'medium' as const,
    status: 'ready' as const,
    totalObserved: 8,
    totalHits: 5,
    totalMisses: 2,
  }

  it('classifies remaining, expiring, expired, warm, and none states accurately', () => {
    const t0 = baseSession.lastCallAt
    const rem = computeCacheCountdown(baseSession, t0 + 2 * 60_000)
    expect(rem?.tone).toBe('remaining')
    expect(rem?.expiresAt).toBe(t0 + 6 * 60_000)
    expect(computeCacheCountdown(baseSession, t0 + 5 * 60_000)?.tone).toBe('expiring')
    const exp = computeCacheCountdown(baseSession, t0 + 7 * 60_000)
    expect(exp?.tone).toBe('expired')
    expect(exp?.expiresAt).toBe(t0 + 6 * 60_000)
    expect(computeCacheCountdown({ ...baseSession, estimatedTtlMs: 0 }, t0 + 30_000)?.tone).toBe('none')
    const warm = computeCacheCountdown({ ...baseSession, estimatedTtlMs: null }, t0 + 60_000)
    expect(warm?.tone).toBe('warm')
    expect(warm?.expiresAt).toBeNull()

    // Long-lived infinite-TTL model with verified >= 10m lower bound (2.5h):
    // within floor -> 'warm-long', past floor -> 'warm-beyond'
    const warmLong = computeCacheCountdown(
      { ...baseSession, estimatedTtlMs: null, observedMaxHitMs: 150 * 60_000 },
      t0 + 20 * 60_000,
    )
    expect(warmLong?.tone).toBe('warm-long')
    expect(warmLong?.observedFloorMs).toBe(150 * 60_000)
    const warmBeyond = computeCacheCountdown(
      { ...baseSession, estimatedTtlMs: null, observedMaxHitMs: 150 * 60_000 },
      t0 + 180 * 60_000,
    )
    expect(warmBeyond?.tone).toBe('warm-beyond')
    expect(warmBeyond?.observedFloorMs).toBe(150 * 60_000)

    expect(
      computeCacheCountdown({
        ...baseSession,
        estimatedTtlMs: null,
        lastCacheReadTokens: 0,
        totalHits: 0,
      }, t0 + 60_000),
    ).toBeNull()
  })
})

describe('CacheCountdownPill', () => {
  const t = makeTranslator(zh)
  const useSession = <T,>(selector: (s: { running: boolean }) => T): T => selector({ running: false })
  const useProjection = () => undefined

  it('renders nothing when the reminder toggle is disabled by default', async () => {
    const payload: SessionCacheStatus = { enabled: false, now: Date.now() }
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => payload })
    vi.stubGlobal('fetch', fetchMock)

    await act(async () => {
      root.render(createElement(CacheCountdownPill as never, {
        sessionId: 'session-1',
        useSession,
        useProjection,
        t,
      }))
    })

    expect(fetchMock).toHaveBeenCalledWith(
      `${CACHE_SESSION_STATUS_ROUTE}?sessionId=session-1`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(container.textContent).toBe('')
  })

  it('renders countdown pill, opens popover on click, closes on Escape, and responds to settings toggle', async () => {
    const now = Date.now()
    let current: SessionCacheStatus = {
      enabled: true,
      now,
      session: {
        sessionId: 'session-2',
        harness: 'claude',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        lastCallAt: now - 5 * 60_000,
        promptTokens: 20_000,
        lastCacheReadTokens: 18_000,
        estimatedTtlMs: 6 * 60_000,
        confidence: 'medium',
        status: 'ready',
        totalObserved: 8,
        totalHits: 5,
        totalMisses: 2,
      },
    }
    const fetchMock = vi.fn().mockImplementation(async () => ({
      ok: true,
      json: async () => current,
    }))
    vi.stubGlobal('fetch', fetchMock)

    await act(async () => {
      root.render(createElement(CacheCountdownPill as never, {
        sessionId: 'session-2',
        useSession,
        useProjection,
        t,
      }))
    })

    const btn = container.querySelector('button')
    expect(btn).toBeTruthy()
    expect(btn!.getAttribute('data-tone')).toBe('expiring')
    const expectedExpiry = new Date(current.session!.lastCallAt + current.session!.estimatedTtlMs!)
    const expectedClock = `${String(expectedExpiry.getHours()).padStart(2, '0')}:${String(expectedExpiry.getMinutes()).padStart(2, '0')}`
    expect(btn!.textContent).toContain(`预计 ${expectedClock} 过期`)
    expect(btn!.textContent).toContain('剩')

    // Click opens detail dialog portaled to body
    await act(async () => { btn!.click() })
    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).toBeTruthy()
    expect(dialog!.textContent).toContain('claude-sonnet-4-5')
    expect(dialog!.textContent).toContain('预计过期')
    expect(dialog!.textContent).toContain(expectedClock)
    expect(dialog!.textContent).toContain('90%')
    expect(dialog!.textContent).toContain('71%')
    expect(dialog!.textContent).toContain('5/2')

    // Escape closes dialog
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()

    // Reopen and dismiss via outside pointerdown
    await act(async () => { btn!.click() })
    expect(document.body.querySelector('[role="dialog"]')).toBeTruthy()
    await act(async () => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    })
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()

    // Warm (no expiry observed yet) displays pending-TTL label instead of elapsed alive duration
    current = {
      enabled: true,
      now,
      session: {
        ...current.session!,
        estimatedTtlMs: null,
        lastCallAt: now - 3 * 60_000,
      },
    }
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CACHE_REMINDER_CHANGED))
    })
    const warmText = container.querySelector('button')?.textContent ?? ''
    expect(warmText).toContain('缓存有效 · 过期时间待测')
    expect(warmText).not.toContain('3 分钟')

    // Long-lived infinite-TTL model with verified lower bound (> 2.5h) shows "缓存有效 · > 2.5 小时" while within bound
    current = {
      enabled: true,
      now,
      session: {
        ...current.session!,
        estimatedTtlMs: null,
        observedMaxHitMs: 150 * 60_000,
        lastCallAt: now - 20 * 60_000,
      },
    }
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CACHE_REMINDER_CHANGED))
    })
    const longBtn = container.querySelector('button')
    expect(longBtn?.getAttribute('data-tone')).toBe('warm-long')
    expect(longBtn?.textContent).toContain('缓存有效 · > 2.5 小时')

    // Once idle exceeds the verified lower bound, pill switches honestly to "缓存未知 · 已过 ..."
    current = {
      enabled: true,
      now,
      session: {
        ...current.session!,
        estimatedTtlMs: null,
        observedMaxHitMs: 150 * 60_000,
        lastCallAt: now - 180 * 60_000,
      },
    }
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CACHE_REMINDER_CHANGED))
    })
    const beyondBtn = container.querySelector('button')
    expect(beyondBtn?.getAttribute('data-tone')).toBe('warm-beyond')
    expect(beyondBtn?.textContent).toContain('缓存未知 · 已过 3 小时 0 分')

    // Turning off in Settings hides pill immediately via custom event
    current = { enabled: false, now: Date.now() }
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CACHE_REMINDER_CHANGED, { detail: { enabled: false } }))
    })
    expect(container.querySelector('button')).toBeNull()
  })
})
