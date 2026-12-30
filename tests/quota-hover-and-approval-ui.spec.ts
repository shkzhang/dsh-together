// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_APPEARANCE, appearanceSchema, resolveAppearance } from '../src/appearance.ts'
import { APPROVAL_SYSTEM_PROMPT_EN, APPROVAL_SYSTEM_PROMPT_ZH } from '../src/auto-approve-prompt.ts'
import { en, zh } from '../src/client/locales.ts'

let hoverCardOpen = false
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  HoverCard: ({ anchor, content }: { anchor: ReactNode; content: ReactNode }) =>
    createElement('div', { 'data-mock-hovercard': 'true' }, anchor, hoverCardOpen ? content : null),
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

vi.mock('../src/client/ApprovalToolPicker.tsx', () => ({ ApprovalToolPicker: () => null }))

import { HarnessQuota } from '../src/client/HarnessQuota.tsx'
import { AutoApprovePanel } from '../src/client/AutoApprovePanel.tsx'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  hoverCardOpen = false
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  vi.unstubAllGlobals()
})

describe('quota hover auto-refresh setting and trigger', () => {
  it('defaults to the footer, accepts the card, and rejects unknown quota positions', () => {
    expect(resolveAppearance().quotaPosition).toBe('footer')
    expect(resolveAppearance({ quotaPosition: 'card' }).quotaPosition).toBe('card')
    expect(appearanceSchema.safeParse({ quotaPosition: 'sidebar' }).success).toBe(false)
  })

  it('renders embedded card quota as compact single-row chips without a HoverCard wrapper', async () => {
    const now = Date.now()
    const quota = {
      status: 'ready' as const,
      observedAt: now,
      windows: [
        { label: 'Gemini Models', minutes: 300, usedPercent: 4, resetsAt: now + 3_600_000 },
        { label: 'Gemini Models', minutes: 10_080, usedPercent: 22, resetsAt: now + 86_400_000 },
        { label: 'Claude and GPT models', minutes: 300, usedPercent: 7, resetsAt: now + 3_600_000 },
        { label: 'Claude and GPT models', minutes: 10_080, usedPercent: 3, resetsAt: now + 172_800_000 },
      ],
    }
    await act(async () => {
      root.render(createElement(HarnessQuota, { quota, style: 'sector', t: key => zh[key], embedded: true }))
    })
    expect(container.querySelector('[data-mock-hovercard]')).toBeNull()
    const list = container.querySelector<HTMLElement>('[data-together-quota-details][data-embedded]')
    expect(list).not.toBeNull()
    expect(list?.dataset.count).toBe('4')
    expect(list?.querySelectorAll('[data-quota-graphic="sector"]')).toHaveLength(4)
    expect(list?.textContent).toContain('Gemini 5h')
    expect(list?.textContent).toContain('96%')
    expect(list?.textContent).toContain('Claude 7d')
    expect(list?.textContent).toContain('97%')
  })

  it('reveals the footer scrollbar on entry and scroll, then hides it even with the pointer still inside', async () => {
    vi.useFakeTimers()
    try {
      const quota = { status: 'ready' as const, observedAt: Date.now(), windows: [{ minutes: 300, usedPercent: 25 }] }
      await act(async () => { root.render(createElement(HarnessQuota, { quota, style: 'sector', t: key => zh[key] })) })
      const strip = container.querySelector<HTMLElement>('[data-quota-style]')!
      expect(strip.hasAttribute('data-scrolling')).toBe(false)
      strip.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
      expect(strip.hasAttribute('data-scrolling')).toBe(true)
      vi.advanceTimersByTime(800)
      strip.dispatchEvent(new Event('scroll'))
      vi.advanceTimersByTime(899)
      expect(strip.hasAttribute('data-scrolling')).toBe(true)
      vi.advanceTimersByTime(1)
      expect(strip.hasAttribute('data-scrolling')).toBe(false)
      strip.dispatchEvent(new Event('scroll'))
      await act(async () => { root.render(null) })
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it('defaults refreshOnQuotaHover to false and validates boolean values', () => {
    expect(DEFAULT_APPEARANCE.refreshOnQuotaHover).toBe(false)
    expect(resolveAppearance().refreshOnQuotaHover).toBe(false)
    expect(resolveAppearance({ refreshOnQuotaHover: true }).refreshOnQuotaHover).toBe(true)
    expect(appearanceSchema.safeParse({ refreshOnQuotaHover: true }).success).toBe(true)
    expect(appearanceSchema.safeParse({ refreshOnQuotaHover: 'yes' }).success).toBe(false)
  })

  it('waits 2 seconds of continuous hover before invoking onOpen, and cancels if closed early', async () => {
    vi.useFakeTimers()
    try {
      const onOpen = vi.fn()
      const quota = {
        status: 'ready' as const,
        observedAt: Date.now(),
        windows: [{ label: '5h', minutes: 300, usedPercent: 25 }],
      }
      const t = (key: keyof typeof zh) => zh[key]
      await act(async () => {
        root.render(createElement(HarnessQuota, { quota, style: 'sector', t, onOpen }))
      })
      expect(onOpen).not.toHaveBeenCalled()

      // Open briefly (1s) then close before 2s -> must NOT trigger.
      hoverCardOpen = true
      await act(async () => {
        root.render(createElement(HarnessQuota, { quota, style: 'sector', t, onOpen }))
      })
      await act(async () => { vi.advanceTimersByTime(1_000) })
      expect(onOpen).not.toHaveBeenCalled()
      hoverCardOpen = false
      await act(async () => {
        root.render(createElement(HarnessQuota, { quota, style: 'sector', t, onOpen }))
      })
      await act(async () => { vi.advanceTimersByTime(2_000) })
      expect(onOpen).not.toHaveBeenCalled()

      // Open and stay hovered for 2s -> triggers once.
      hoverCardOpen = true
      await act(async () => {
        root.render(createElement(HarnessQuota, { quota, style: 'sector', t, onOpen }))
      })
      await act(async () => { vi.advanceTimersByTime(1_999) })
      expect(onOpen).not.toHaveBeenCalled()
      await act(async () => { vi.advanceTimersByTime(1) })
      expect(onOpen).toHaveBeenCalledTimes(1)

      // Re-rendering while open does not re-trigger onOpen.
      await act(async () => {
        root.render(createElement(HarnessQuota, {
          quota: { ...quota, windows: [{ label: '5h', minutes: 300, usedPercent: 30 }] },
          style: 'sector',
          t,
          onOpen,
        }))
        vi.advanceTimersByTime(5_000)
      })
      expect(onOpen).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('AutoApprovePanel read-only locale-aware system prompt', () => {
  it('renders the built-in read-only prompt in Chinese or English without an editable textarea', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/tools')) return { ok: true, json: async () => [] }
      return {
        ok: true,
        json: async () => ({
          settings: {
            enabled: true, trigger: 'native-request', network: false, provider: '', model: '',
            systemPrompt: APPROVAL_SYSTEM_PROMPT_ZH, allowedDshTools: [], allowList: [], denyList: [],
            timeoutMs: 20_000, maxAttempts: 2, onError: 'ask', maxTokens: 512,
          },
          defaults: {
            enabled: true, trigger: 'native-request', network: false, provider: '', model: '',
            systemPrompt: APPROVAL_SYSTEM_PROMPT_ZH, allowedDshTools: [], allowList: [], denyList: [],
            timeoutMs: 20_000, maxAttempts: 2, onError: 'ask', maxTokens: 512,
          },
          providers: [],
        }),
      }
    }))

    await act(async () => {
      root.render(createElement(AutoApprovePanel, { t: (key: keyof typeof zh) => zh[key] }))
    })
    await act(async () => { await Promise.resolve() })

    expect(container.querySelector('textarea[aria-label="系统提示词"]')).toBeNull()
    const zhPre = container.querySelector('pre[aria-label="系统提示词"]')
    expect(zhPre?.textContent).toBe(APPROVAL_SYSTEM_PROMPT_ZH)
    expect(container.textContent).toContain('内置只读')
    expect(container.textContent).not.toContain('恢复默认提示词')

    await act(async () => {
      root.render(createElement(AutoApprovePanel, { t: (key: keyof typeof en) => en[key] }))
    })
    const enPre = container.querySelector('pre[aria-label="System prompt"]')
    expect(enPre?.textContent).toBe(APPROVAL_SYSTEM_PROMPT_EN)
    expect(container.textContent).toContain('Built-in · Read-only')
  })
})
