// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExtensionsPanel } from '../src/client/ExtensionsPanel.tsx'
import { extensions, isExperimentalExtension } from '../src/client/extension-manager.ts'
import { en, zh } from '../src/client/locales.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, onClick, disabled, type = 'button', icon, ...rest }: Record<string, unknown>) =>
    createElement('button', { type, onClick, disabled, ...rest }, icon as never, children as never),
  Tooltip: ({ children }: { children: unknown }) => children,
  Switch: ({ checked, disabled, label, onChange }: { checked?: boolean; disabled?: boolean; label?: string; onChange?: (v: boolean) => void }) =>
    createElement('input', {
      type: 'checkbox',
      role: 'switch',
      'aria-label': label,
      checked: Boolean(checked),
      disabled: Boolean(disabled),
      onChange: (event: { target: { checked: boolean } }) => onChange?.(event.target.checked),
    }),
}))

type LocaleKey = keyof typeof zh
function makeT(dict: Record<string, string>) {
  return (key: LocaleKey) => dict[key] ?? key
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  vi.unstubAllGlobals()
})

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

function buttonLabel(button: Element) {
  return button.getAttribute('aria-label') || button.textContent || ''
}

function overviewButtons(label: string, expEnabled = false) {
  const expected = expEnabled ? extensions : extensions.filter(name => !isExperimentalExtension(name))
  const buttons = [...container.querySelectorAll('button')].filter(button => buttonLabel(button) === label)
  expect(buttons).toHaveLength(expected.length)
  return new Map(expected.map(name => {
    const row = container.querySelector(`[title="${name}"], [title^="${name} · "]`)?.parentElement
    const matches = buttons.filter(button => row?.contains(button))
    expect(matches, name).toHaveLength(1)
    return [name, matches[0]!] as const
  }))
}

describe('ExtensionsPanel curated list and rich-text introductions', () => {
  it('lists Side Chat, Smart Titles, and Goal Plus, probes /api/dsh-goal-plus/status, and renders rich intros with illustrations', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/dsh-goal-plus/status') {
        return new Response(JSON.stringify({ ok: true, apiVersion: 1, name: 'goal-plus' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === '/api/remote-ssh/state') {
        return new Response(JSON.stringify({ type: 'server-response', rpcId: 'together-probe', result: { ok: true, value: { devices: [] } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    }))

    const manager = { listBundles: async () => ({ ok: true as const, value: [] }) }
    await act(async () => {
      root.render(createElement(ExtensionsPanel, {
        t: makeT(zh) as never,
        loadExtensions: async () => ({
          manager,
          bundles: [
            { name: 'dsh-goal-plus', enabled: true, version: '0.1.1', source: 'link:/dev/dsh-goal-plus' },
          ],
        }),
      }))
    })
    await act(async () => { await Promise.resolve() })

    expect(container.textContent).toContain('侧边对话')
    expect(container.textContent).toContain('智能标题')
    expect(container.textContent).toContain('增强目标')
    // "插件详情" button is removed from row actions even when openPluginBundle is available
    expect([...container.querySelectorAll('button')].some(b => buttonLabel(b) === '插件详情')).toBe(false)

    // Open Goal Plus rich-text intro
    await click(overviewButtons('介绍').get('dsh-goal-plus')!)
    const intro = container.querySelector<HTMLElement>('[data-extension-intro="dsh-goal-plus"]')
    expect(intro).not.toBeNull()
    expect(intro?.textContent).toContain('常用命令速查')
    expect(intro?.querySelectorAll('code').length).toBeGreaterThan(3)
    expect(intro?.querySelectorAll('table').length).toBe(1)
    expect(intro?.querySelector('svg[role="img"]')).not.toBeNull()

    // Switch gallery figure tab and open/close zoom lightbox
    const galleryTabs = [...(intro?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])]
    expect(galleryTabs).toHaveLength(2)
    await click(galleryTabs[1]!)
    expect(galleryTabs[1]?.getAttribute('aria-selected')).toBe('true')
    const zoomBtn = [...(intro?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(b => b.textContent === '放大查看')!
    await click(zoomBtn)
    const dialog = intro?.querySelector<HTMLElement>('[role="dialog"]')
    expect(dialog).not.toBeNull()
    const closeBtn = [...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(b => b.textContent === '关闭预览')!
    await click(closeBtn)
    expect(intro?.querySelector('[role="dialog"]')).toBeNull()

    // Back to list and open Side Chat & Smart Titles intros too
    const backBtn = intro?.querySelector<HTMLButtonElement>('button[aria-label="返回扩展列表"]')!
    await click(backBtn)
    expect(container.querySelector('[data-extension-intro]')).toBeNull()

    await click(overviewButtons('介绍').get('dsh-side-chat')!)
    expect(container.querySelector('[data-extension-intro="dsh-side-chat"] svg[role="img"]')).not.toBeNull()
    expect(container.textContent).toContain('main_session_records')

    await click(container.querySelector<HTMLButtonElement>('button[aria-label="返回扩展列表"]')!)
    expect(container.textContent).toContain('外观风格')
    await click(overviewButtons('介绍').get('dsh-style-plus')!)
    expect(container.querySelector('[data-extension-intro="dsh-style-plus"] svg[role="img"]')).not.toBeNull()
    expect(container.textContent).toContain('磨砂玻璃')

    await click(container.querySelector<HTMLButtonElement>('button[aria-label="返回扩展列表"]')!)
    expect(container.textContent).toContain('消息回溯')
    await click(overviewButtons('介绍').get('dsh-rewind')!)
    expect(container.querySelector('[data-extension-intro="dsh-rewind"] svg[role="img"]')).not.toBeNull()
    expect(container.textContent).toContain('影子仓储')

    await click(container.querySelector<HTMLButtonElement>('button[aria-label="返回扩展列表"]')!)
    expect(container.textContent).toContain('远程主机')
    await click(overviewButtons('介绍').get('dsh-remote-ssh')!)
    expect(container.querySelector('[data-extension-intro="dsh-remote-ssh"] svg[role="img"]')).not.toBeNull()
    expect(container.textContent).toContain('remote_spawn')
  })

  it('localizes the gallery and keeps each simulation interactive when enlarged', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })))
    const manager = { listBundles: async () => ({ ok: true as const, value: [] }) }
    await act(async () => {
      root.render(createElement(ExtensionsPanel, {
        t: makeT(zh) as never,
        loadExtensions: async () => ({ manager, bundles: [] }),
      }))
    })
    expect(container.textContent).toContain('智能界面')
    await click(overviewButtons('介绍').get('dsh-intelligent-ui')!)
    const intro = container.querySelector('[data-extension-intro-body="dsh-intelligent-ui"]')!
    const tabs = [...intro.querySelectorAll('button[role="tab"]')]
    expect(tabs.map(b => b.textContent)).toEqual(['趋势对比', '预算分配', '月相变化', '抛射模拟'])
    for (const tab of tabs) {
      await click(tab)
      expect(intro.querySelector('svg[role="img"]')?.getAttribute('aria-label')).toBe(tab.textContent)
    }
    const angle = intro.querySelector('input[type="range"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(angle, '45')
      angle.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(intro.textContent).toContain('40.8 m')
    await click([...intro.querySelectorAll('button')].find(b => b.textContent === '放大查看')!)
    expect(document.querySelector<HTMLInputElement>('[role="dialog"] input[type="range"]')?.value).toBe('45')
  })

  it('renders English rich-text introduction and illustrations cleanly', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })))
    const manager = { listBundles: async () => ({ ok: true as const, value: [] }) }
    await act(async () => {
      root.render(createElement(ExtensionsPanel, {
        t: makeT(en) as never,
        loadExtensions: async () => ({ manager, bundles: [] }),
      }))
    })
    await act(async () => { await Promise.resolve() })

    expect(container.textContent).toContain('Intelligent UI')
    await click(overviewButtons('Overview').get('dsh-smart-titles')!)
    const intro = container.querySelector<HTMLElement>('[data-extension-intro="dsh-smart-titles"]')
    expect(intro).not.toBeNull()
    expect(intro?.textContent).toContain('Key settings')
    expect(intro?.querySelector('svg[role="img"]')).not.toBeNull()
  })

  it('gates Orbit behind expEnabled, skips probing when off, and displays an experimental tag when on', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/dsh-orbit/status') {
        return new Response(JSON.stringify({ ok: true, apiVersion: 1, name: '@harness-together/orbit' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const manager = { listBundles: async () => ({ ok: true as const, value: [] }) }
    const loadExtensions = async () => ({ manager, bundles: [] })

    await act(async () => {
      root.render(createElement(ExtensionsPanel, {
        t: makeT(zh) as never,
        loadExtensions,
        expEnabled: false,
      }))
    })
    await act(async () => { await Promise.resolve() })

    expect(container.textContent).not.toContain('Orbit 调度台')
    expect(fetchMock.mock.calls.some(([input]) => String(input) === '/api/dsh-orbit/status')).toBe(false)

    await act(async () => {
      root.render(createElement(ExtensionsPanel, {
        t: makeT(zh) as never,
        loadExtensions,
        expEnabled: true,
      }))
    })
    await act(async () => { await Promise.resolve() })

    expect(fetchMock.mock.calls.some(([input]) => String(input) === '/api/dsh-orbit/status')).toBe(true)
    const orbitRow = container.querySelector('[title="dsh-orbit"], [title^="dsh-orbit · "]')
    expect(orbitRow).not.toBeNull()
    expect(orbitRow?.textContent).toContain('Orbit 调度台')
    expect(orbitRow?.textContent).toContain(zh['settings.experiments.tag'])

    // Open Orbit intro and confirm the experimental tag appears in the intro header too
    await click(overviewButtons('介绍', true).get('dsh-orbit')!)
    const intro = container.querySelector<HTMLElement>('[data-extension-intro="dsh-orbit"]')
    expect(intro).not.toBeNull()
    expect(intro?.textContent).toContain(zh['settings.experiments.tag'])

    // Turning expEnabled back off closes Orbit intro and hides Orbit
    await act(async () => {
      root.render(createElement(ExtensionsPanel, {
        t: makeT(zh) as never,
        loadExtensions,
        expEnabled: false,
      }))
    })
    expect(container.querySelector('[data-extension-intro="dsh-orbit"]')).toBeNull()
    expect(container.textContent).not.toContain('Orbit 调度台')
  })

  it.each(['TIMEOUT', 'ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED'])('shows rollback and offers no unverified exemption for %s', async diagnostic => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })))
    let handlers: {
      onUpdateState?: (p: { requestId: string; step: 'checking' | 'removing' | 'installing' | 'restoring' }) => void
      onInstallLog?: (c: { requestId?: string; jobId: string; argv: string[]; cwd: string; stream: 'stdout' | 'stderr'; text: string }) => void
    } | undefined

    let finishUpdate!: (v: unknown) => void
    const updateBundle = vi.fn(() => new Promise(resolve => { finishUpdate = resolve }))
    const cancelInstall = vi.fn(async () => ({ ok: true as const, value: { status: 'cancelled' as const } }))
    const manager = {
      listBundles: async () => ({ ok: true as const, value: [] }),
      listVersions: async () => ({
        ok: true as const,
        value: {
          status: 'listed' as const,
          registry: 'https://registry.npmmirror.com/',
          installed: '0.1.0',
          versions: [{ version: '0.2.0', bundle: true, prerelease: false }],
        },
      }),
      updateBundle,
      cancelInstall,
    }

    const tWithParams = (key: LocaleKey, params?: Record<string, string | number>) =>
      Object.entries(params ?? {}).reduce((acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)), zh[key] ?? key)

    await act(async () => {
      root.render(createElement(ExtensionsPanel, {
        t: tWithParams as never,
        loadExtensions: async () => ({
          manager,
          bundles: [{ name: '@harness-together/side-chat', enabled: true, version: '0.1.0', source: '0.1.0', update: 'registry' as const }],
        }),
        subscribePluginEvents: h => {
          handlers = h
          return () => { handlers = undefined }
        },
      }))
    })
    await act(async () => { await Promise.resolve() })

    const checkBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => buttonLabel(b) === '检查更新')!
    await click(checkBtn)
    await act(async () => { await Promise.resolve() })

    const confirmUpdate = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '确认更新')!
    await click(confirmUpdate)
    await act(async () => { await Promise.resolve() })

    const requestId = (updateBundle.mock.calls[0] as unknown as [string, string, { requestId: string }])?.[2]?.requestId
    expect(requestId).toBeTruthy()

    await act(async () => {
      handlers?.onUpdateState?.({ requestId, step: 'installing' })
      handlers?.onInstallLog?.({ requestId, jobId: 'ext-1', argv: ['pnpm'], cwd: '/tmp', stream: 'stdout', text: 'Downloading @harness-together/side-chat@0.2.0\n' })
    })
    expect(container.textContent).toContain('正在下载安装…')
    const showLogsBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '查看安装日志')!
    await click(showLogsBtn)
    expect(container.textContent).toContain('Downloading @harness-together/side-chat@0.2.0')

    await act(async () => {
      finishUpdate({
        ok: true,
        value: {
          from: '0.1.0',
          to: '0.2.0',
          result: { application: 'failed', error: { code: 'err', diagnostic } },
          restore: { application: 'applied' },
        },
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.textContent).toContain(`更新失败，已自动回退到 v0.1.0：${diagnostic}`)
    expect(container.querySelector('[data-release-age-notice]')).toBeNull()
  })

  it('shows outdated compatibility banner and batch-syncs installed outdated registry extensions', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })))
    let styleVersion = '0.20.1'
    const updateBundle = vi.fn(async (_pkg: string, nextVer: string) => {
      styleVersion = nextVer
      return { ok: true as const, value: { from: '0.20.1', to: nextVer, result: { application: 'applied' as const } } }
    })
    const manager = {
      listBundles: async () => ({ ok: true as const, value: [] }),
      listVersions: async () => ({
        ok: true as const,
        value: {
          status: 'listed' as const,
          registry: 'https://registry.npmjs.org/',
          installed: styleVersion,
          versions: [{ version: '0.20.5', bundle: true, prerelease: false }],
        },
      }),
      updateBundle,
    }
    const tWithParams = (key: LocaleKey, params?: Record<string, string | number>) =>
      Object.entries(params ?? {}).reduce((acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)), zh[key] ?? key)

    await act(async () => {
      root.render(createElement(ExtensionsPanel, {
        t: tWithParams as never,
        loadExtensions: async () => ({
          manager,
          bundles: [
            { name: '@harness-together/style-plus', enabled: true, version: styleVersion, source: styleVersion, update: 'registry' as const },
            { name: 'dsh-side-chat', enabled: true, version: '0.1.0', source: 'link:/dev/side-chat' },
          ],
        }),
      }))
    })
    await act(async () => { await Promise.resolve() })

    const banner = container.querySelector('[data-compat-sync-banner="true"]')
    expect(banner).not.toBeNull()
    expect(banner?.textContent).toContain('1 个已安装扩展低于当前 Together 推荐版本')
    expect(container.querySelector('[data-extension-outdated="dsh-style-plus"]')).not.toBeNull()
    // Local link install is never flagged outdated
    expect(container.querySelector('[data-extension-outdated="dsh-side-chat"]')).toBeNull()

    const syncBtn = banner?.querySelector<HTMLButtonElement>('button')!
    await click(syncBtn)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(updateBundle).toHaveBeenCalledWith('@harness-together/style-plus', '0.20.5', expect.objectContaining({ requestId: expect.any(String) }))
    expect(container.textContent).toContain('已更新 1 个扩展')
  })

  it('uses icon buttons for row actions, highlights detected updates, and omits the Plugin Details button', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })))
    const openPluginBundle = vi.fn()
    const manager = {
      listBundles: async () => ({ ok: true as const, value: [] }),
      listVersions: async () => ({ ok: true as const, value: { status: 'listed' as const, versions: [] } }),
      updateBundle: vi.fn(async () => ({ ok: true as const, value: { from: '0.1.0', to: '0.2.0', result: { application: 'applied' as const } } })),
      inspect: vi.fn(async () => ({ ok: true as const, value: { status: 'accepted' as const, kind: 'path' as const, name: 'dsh-rewind', version: '0.1.1', bundle: true } })),
      installBundle: vi.fn(async () => ({ ok: true as const, value: { application: 'applied' as const } })),
    }
    const updateSnapshot = {
      autoCheckEnabled: true,
      checking: false,
      items: [],
      availableUpdates: [
        {
          id: 'dsh-side-chat' as const,
          packageName: '@harness-together/side-chat',
          installedVersion: '0.1.0',
          targetVersion: '0.1.5',
          cacheStatus: 'fresh' as const,
        },
      ],
      heldBackUpdates: [],
      toast: null,
      centerOpen: false,
    }
    const updateStore = {
      getSnapshot: () => updateSnapshot,
      subscribe: () => () => {},
      start: () => () => {},
      checkNow: async () => null,
      dismissToast: () => {},
      openCenter: () => {},
      closeCenter: () => {},
      markItemUpdated: () => {},
      setAutoCheckEnabled: () => {},
    }

    await act(async () => {
      root.render(createElement(ExtensionsPanel, {
        t: (key: LocaleKey, params?: Record<string, string | number>) =>
          Object.entries(params ?? {}).reduce((acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)), zh[key] ?? key) as never,
        openPluginBundle,
        updateStore,
        loadExtensions: async () => ({
          manager,
          bundles: [
            { name: '@harness-together/side-chat', enabled: true, version: '0.1.0', source: '0.1.0', update: 'registry' as const },
            { name: '@harness-together/goal-plus', enabled: true, version: '0.1.4', source: '0.1.4', update: 'registry' as const },
          ],
        }),
      }))
    })
    await act(async () => { await Promise.resolve() })

    // No "插件详情" button should exist anywhere in the list even when openPluginBundle is provided
    expect([...container.querySelectorAll('button')].some(b => buttonLabel(b) === '插件详情')).toBe(false)

    // Side Chat row shows update badge and primary icon button for updating to v0.1.5
    const sideRow = container.querySelector('[title^="@harness-together/side-chat"]')?.parentElement
    expect(sideRow?.querySelector('[data-extension-update="dsh-side-chat"]')?.textContent).toContain('v0.1.0 → v0.1.5')
    const updateBtn = sideRow?.querySelector<HTMLButtonElement>('button[data-ext-action="update"]')
    expect(updateBtn).not.toBeNull()
    expect(updateBtn?.getAttribute('aria-label')).toBe('更新到 v0.1.5')
    expect(updateBtn?.querySelector('svg')).not.toBeNull()

    // Goal Plus row has icon buttons for intro and check-update, no Plugin Details button
    const goalRow = container.querySelector('[title^="@harness-together/goal-plus"]')?.parentElement
    expect(goalRow?.querySelector('button[data-ext-action="intro"] svg')).not.toBeNull()
    expect(goalRow?.querySelector('button[data-ext-action="check"] svg')).not.toBeNull()
    expect(goalRow?.querySelectorAll('button')).toHaveLength(2)

    // Uninstalled Rewind row shows icon buttons for intro, local install, and online install
    const rewindRow = container.querySelector('[title="dsh-rewind"]')?.parentElement
    expect(rewindRow?.querySelector('button[data-ext-action="local"]')?.getAttribute('aria-label')).toBe('本地安装')
    expect(rewindRow?.querySelector('button[data-ext-action="install"]')?.getAttribute('aria-label')).toBe('安装')
  })
})
