// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, onClick, disabled, ...rest }: Record<string, unknown>) =>
    createElement('button', { type: 'button', onClick, disabled, ...rest }, children as never),
  IconRefreshOutlineRegular: () => createElement('span', { 'data-icon': 'refresh' }),
  Toast: ({ text, actions }: { text: string; actions?: readonly { label: string; onClick: () => void }[] }) =>
    createElement(
      'div',
      { role: 'alert', 'data-mock-toast': 'true' },
      createElement('span', null, text),
      ...(actions ?? []).map(a =>
        createElement('button', { key: a.label, type: 'button', onClick: a.onClick }, a.label)),
    ),
}))

import { BRIDGE_SETTINGS_ROUTE } from '../src/invocations.ts'
import {
  AUTO_UPDATE_INTERVAL_MS,
  PLUGIN_AUTO_UPDATE_CHECK_ROUTE,
  PLUGIN_PACKAGE_NAME,
  type SuiteUpdateCheckResponse,
} from '../src/plugin-update-contract.ts'
import { HARNESS_SETTINGS_CHANGED } from '../src/client/settingsState.ts'
import {
  AUTO_UPDATE_TOAST_SIG_STORAGE,
  createSuiteUpdateStore,
} from '../src/client/update-checker-store.ts'
import { UpdateSidebarPill } from '../src/client/UpdateSidebarPill.tsx'
import { UpdateOverlayHost } from '../src/client/UpdateOverlayHost.tsx'
import { closeSelfUpdateOverlay } from '../src/client/self-update-overlay.ts'
import { zh, type FederatedHarnessKey } from '../src/client/locales.ts'

const t = (key: FederatedHarnessKey, vars?: Record<string, string>) => {
  let text = zh[key] ?? key
  if (vars) {
    for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`{${k}}`, v)
  }
  return text
}

function makeMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v) },
  }
}

describe('suite auto-update store & unified overlay UI', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  })

  afterEach(() => {
    closeSelfUpdateOverlay()
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  it('schedules startup and 6-hour auto checks by default, deduplicates Toast, and honors disable toggle', async () => {
    const storage = makeMemoryStorage()
    const checkCalls: Array<{ mode: string; packages: unknown[] }> = []

    const responsePayload: SuiteUpdateCheckResponse = {
      checkedAt: '2026-12-30T12:00:00.000Z',
      mode: 'auto',
      minReleaseAgeMs: 24 * 60 * 60 * 1000,
      items: [
        {
          id: 'together',
          packageName: PLUGIN_PACKAGE_NAME,
          installedVersion: '0.1.27',
          targetVersion: '0.1.28',
          targetPublishedAt: '2026-12-27T12:00:00.000Z',
          cacheStatus: 'fresh',
        },
        {
          id: 'dsh-remote-ssh',
          packageName: '@harness-together/remote-ssh',
          installedVersion: '0.4.4',
          targetVersion: '0.4.5',
          targetPublishedAt: '2026-12-28T12:00:00.000Z',
          heldBackVersion: '0.4.6',
          cacheStatus: 'fresh',
        },
      ],
    }

    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      if (target === BRIDGE_SETTINGS_ROUTE) {
        return new Response(JSON.stringify({ settings: { dshRemoteMode: 'native' } }), { status: 200 })
      }
      if (target === PLUGIN_AUTO_UPDATE_CHECK_ROUTE) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { mode: string; packages: unknown[] }
        checkCalls.push(body)
        return new Response(JSON.stringify({ ...responsePayload, mode: body.mode }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as unknown as typeof fetch

    const loadExtensions = vi.fn(async () => ({
      manager: { listBundles: async () => ({ ok: true as const, value: [] }) },
      bundles: [
        { name: PLUGIN_PACKAGE_NAME, enabled: true, version: '0.1.27', update: 'registry' as const },
        { name: '@harness-together/remote-ssh', enabled: true, version: '0.4.4', update: 'registry' as const },
        { name: '@harness-together/style-plus', enabled: true, version: '0.20.9', source: 'link:../style-plus' },
      ],
    }))

    const store = createSuiteUpdateStore({
      loadExtensions,
      fetcher,
      storage,
      startupDelayMs: 1_000,
      intervalMs: AUTO_UPDATE_INTERVAL_MS,
      currentVersion: '0.1.27',
    })

    const stop = store.start()
    await vi.advanceTimersByTimeAsync(10)
    expect(checkCalls).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(checkCalls).toHaveLength(1)
    expect(checkCalls[0]?.mode).toBe('auto')
    expect(checkCalls[0]?.packages).toHaveLength(2)

    const snap1 = store.getSnapshot()
    expect(snap1.availableUpdates).toHaveLength(2)
    expect(snap1.toast?.count).toBe(2)
    expect(storage.getItem(AUTO_UPDATE_TOAST_SIG_STORAGE)).toBe('@harness-together/remote-ssh@0.4.5,dsh-harness-together@0.1.28')

    store.dismissToast()
    expect(store.getSnapshot().toast).toBeNull()
    await vi.advanceTimersByTimeAsync(AUTO_UPDATE_INTERVAL_MS)
    expect(checkCalls).toHaveLength(2)
    expect(store.getSnapshot().toast).toBeNull()

    window.dispatchEvent(new CustomEvent(HARNESS_SETTINGS_CHANGED, { detail: { autoCheckUpdates: false } }))
    expect(store.getSnapshot().autoCheckEnabled).toBe(false)
    await vi.advanceTimersByTimeAsync(AUTO_UPDATE_INTERVAL_MS * 2)
    expect(checkCalls).toHaveLength(2)

    await store.checkNow('manual', { force: true })
    expect(checkCalls).toHaveLength(3)
    expect(checkCalls[2]?.mode).toBe('manual')

    stop()
  })

  it('opens the single unified body-mounted overlay on pill click with Extensions tab active above settings', async () => {
    const storage = makeMemoryStorage()
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      checkedAt: '2026-12-30T12:00:00.000Z',
      mode: 'auto',
      minReleaseAgeMs: 24 * 60 * 60 * 1000,
      items: [
        {
          id: 'dsh-remote-ssh',
          packageName: '@harness-together/remote-ssh',
          installedVersion: '0.4.4',
          targetVersion: '0.4.5',
          targetPublishedAt: '2026-12-28T12:00:00.000Z',
          cacheStatus: 'fresh',
        },
      ],
    }), { status: 200 })) as unknown as typeof fetch

    const loadExtensions = vi.fn(async () => ({
      manager: { listBundles: async () => ({ ok: true as const, value: [] }) },
      bundles: [
        { name: '@harness-together/remote-ssh', enabled: true, version: '0.4.4', update: 'registry' as const },
      ],
    }))

    const store = createSuiteUpdateStore({ loadExtensions, fetcher, storage })
    await store.checkNow('auto')

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(createElement('div', null,
        createElement(UpdateSidebarPill, { wide: true, store, t }),
        createElement(UpdateOverlayHost, { store, loadExtensions, t }),
      ))
    })

    const pill = container.querySelector<HTMLButtonElement>('[data-together-update-pill="wide"]')
    expect(pill).not.toBeNull()
    expect(pill?.textContent).toContain('1 项插件更新')

    const toast = container.querySelector('[data-mock-toast="true"]')
    expect(toast).not.toBeNull()

    // Clicking the sidebar pill opens the unified body-mounted overlay on the Extensions tab.
    await act(async () => {
      pill?.click()
    })
    const overlay = document.body.querySelector<HTMLElement>('[data-together-self-update-overlay="true"]')
    expect(overlay).not.toBeNull()
    expect(overlay?.parentElement).toBe(document.body)
    expect(overlay?.querySelector('[data-tab="extensions"]')?.getAttribute('aria-selected')).toBe('true')
    expect(overlay?.querySelector('[data-update-package="@harness-together/remote-ssh"]')).not.toBeNull()
    expect(container.querySelector('[data-mock-toast="true"]')).toBeNull()

    // Marking the item updated removes the sidebar pill immediately.
    await act(async () => {
      store.markItemUpdated('@harness-together/remote-ssh', '0.4.5')
    })
    expect(container.querySelector('[data-together-update-pill]')).toBeNull()

    await act(async () => {
      root.unmount()
    })
  })
})
