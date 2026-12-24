// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginActions } from '../src/client/PluginActions.tsx'
import {
  NPM_MIRROR_REGISTRY,
  OFFICIAL_NPM_REGISTRY,
  type ExtensionActions,
  type PluginManagerEventHandlers,
  type SubscribePluginManagerEvents,
} from '../src/client/extension-manager.ts'
import { closeSelfUpdateOverlay } from '../src/client/self-update-overlay.ts'
import { zh, en } from '../src/client/locales.ts'
import {
  PLUGIN_FEEDBACK_URL,
  PLUGIN_PACKAGE_NAME,
  PLUGIN_RELEASE_AGE_EXEMPT_ROUTE,
  PLUGIN_RELEASES_ROUTE,
  PLUGIN_REPOSITORY_URL,
  PLUGIN_VERSION,
} from '../src/plugin-update-contract.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, onClick, disabled, type = 'button', className }: Record<string, unknown>) =>
    createElement('button', { type, onClick, disabled, className }, children as never),
  IconLinkOutlineRegular: () => null,
  IconRefreshOutlineRegular: () => null,
  LinkIconRegular: () => null,
}))

function bumpMajor(delta: number): string {
  const [major = '0'] = PLUGIN_VERSION.split('.')
  return `${Number(major) + delta}.0.0`
}

function catalogResponse(body: object) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('settings plugin actions & persistent self-update modal', () => {
  let container: HTMLDivElement
  let root: Root
  let mounted: boolean
  const fetcher = vi.fn<typeof fetch>()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    fetcher.mockReset()
    vi.stubGlobal('fetch', fetcher)
    window.localStorage.clear()
    closeSelfUpdateOverlay()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    mounted = true
  })

  afterEach(async () => {
    closeSelfUpdateOverlay()
    if (mounted) await act(async () => { root.unmount() })
    container.remove()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  async function render(
    locale: typeof zh | typeof en = zh,
    loadExtensions?: ExtensionActions['loadExtensions'],
    subscribePluginEvents?: SubscribePluginManagerEvents,
  ) {
    const t: PropsLocale<'federatedHarness'>['t'] = (key, params) => Object.entries(params ?? {}).reduce(
      (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
      locale[key as keyof typeof locale] ?? key,
    )
    await act(async () => {
      root.render(createElement(PluginActions, {
        t,
        saveStatus: createElement('span', null, 'saved'),
        ...(loadExtensions ? { loadExtensions } : {}),
        ...(subscribePluginEvents ? { subscribePluginEvents } : {}),
      }))
    })
  }

  function buttons() { return [...container.querySelectorAll<HTMLButtonElement>('button')] }
  function checkButton() { return buttons()[2]! }
  function overlay() { return document.body.querySelector<HTMLElement>('[data-together-self-update-overlay="true"]') }
  function status() { return container.querySelector('[role="status"]')?.textContent ?? '' }

  async function openModal() {
    await act(async () => { checkButton().click() })
    await flush()
  }

  it('renders the version and three actions without querying updates on mount', async () => {
    await render()
    expect(container.querySelector('h2')?.textContent).toBe(zh['settings.title'])
    expect(container.textContent).toContain(`v${PLUGIN_VERSION}`)
    expect(buttons().map(button => button.textContent)).toEqual(['GitHub', '问题反馈', '检查更新'])
    expect(container.textContent).toContain('saved')
    expect(fetcher).not.toHaveBeenCalled()
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    await act(async () => { buttons()[0]!.click(); buttons()[1]!.click() })
    expect(open.mock.calls).toEqual([
      [PLUGIN_REPOSITORY_URL, '_blank', 'noopener,noreferrer'],
      [PLUGIN_FEEDBACK_URL, '_blank', 'noopener,noreferrer'],
    ])
  })

  it('opens the modal with 3 channels (previous, stable default, beta) and relative changelogs', async () => {
    const older = '0.0.1'
    const stable = bumpMajor(1)
    const beta = `${bumpMajor(2)}-beta.1`
    fetcher.mockResolvedValueOnce(catalogResponse({
      latestStable: stable,
      latestBeta: beta,
      mirrorSynced: { [older]: true, [stable]: true, [beta]: false },
      releases: [
        { version: beta, tag: `v${beta}`, prerelease: true, summary: 'Beta 调试浮层', summaryEn: 'Beta debug modal', source: 'github' },
        { version: stable, tag: `v${stable}`, prerelease: false, summary: '正式版性能提升', summaryEn: 'Stable speed boost', source: 'github' },
        { version: PLUGIN_VERSION, tag: `v${PLUGIN_VERSION}`, prerelease: false, summary: '当前版本说明', summaryEn: 'Current release notes', source: 'github' },
        { version: older, tag: `v${older}`, prerelease: false, summary: '历史旧版本', summaryEn: 'Older release', source: 'github' },
      ],
    }))

    const loadExtensions = vi.fn(async () => ({
      manager: {
        listBundles: async () => ({ ok: true as const, value: [] }),
        listVersions: async () => ({
          ok: true as const,
          value: {
            status: 'listed' as const,
            registry: OFFICIAL_NPM_REGISTRY,
            installed: PLUGIN_VERSION,
            versions: [
              { version: beta, bundle: true, prerelease: true },
              { version: stable, bundle: true, prerelease: false },
            ],
          },
        }),
        updateBundle: vi.fn(),
        removeBundle: vi.fn(),
        installBundle: vi.fn(),
      },
      bundles: [{ name: PLUGIN_PACKAGE_NAME, enabled: true, version: PLUGIN_VERSION, source: PLUGIN_VERSION, update: 'registry' as const }],
    }))

    await render(zh, loadExtensions)
    await openModal()

    expect(fetcher).toHaveBeenCalledWith(PLUGIN_RELEASES_ROUTE, expect.objectContaining({ credentials: 'same-origin', cache: 'no-store' }))
    const modal = overlay()!
    expect(modal).not.toBeNull()

    const prevCard = modal.querySelector<HTMLButtonElement>('[data-channel="previous"]')!
    const stableCard = modal.querySelector<HTMLButtonElement>('[data-channel="stable"]')!
    const betaCard = modal.querySelector<HTMLButtonElement>('[data-channel="beta"]')!

    expect(prevCard.textContent).toContain(`v${older}`)
    expect(stableCard.textContent).toContain(`v${stable}`)
    expect(betaCard.textContent).toContain(`v${beta}`)
    // Latest stable is selected by default
    expect(stableCard.getAttribute('aria-pressed')).toBe('true')
    expect(modal.querySelector('[data-role="changelog"]')?.textContent).toContain('正式版性能提升')
    expect(modal.querySelector<HTMLSelectElement>('[data-role="registry-select"]')?.value).toBe(NPM_MIRROR_REGISTRY)
    expect(modal.querySelector('[data-role="apply-version"]')?.textContent).toBe(`更新到 v${stable}`)

    // Switching to previous shows rollback relative changelog (changes in current version that will be reverted)
    await act(async () => { prevCard.click() })
    expect(modal.querySelector('[data-channel="previous"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(modal.querySelector('[data-role="changelog"]')?.textContent).toContain('回退说明')
    expect(modal.querySelector('[data-role="changelog"]')?.textContent).toContain('当前版本说明')
    expect(modal.querySelector('[data-role="apply-version"]')?.textContent).toBe(`回退到 v${older}`)

    // Switching to beta switches registry to official npm (since mirrorSynced[beta] is false) and shows beta notes
    await act(async () => { modal.querySelector<HTMLButtonElement>('[data-channel="beta"]')!.click() })
    expect(modal.querySelector('[data-channel="beta"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(modal.querySelector('[data-role="changelog"]')?.textContent).toContain('Beta 调试浮层')
    expect(modal.querySelector<HTMLSelectElement>('[data-role="registry-select"]')?.value).toBe(OFFICIAL_NPM_REGISTRY)
    expect(modal.querySelector('[data-role="apply-version"]')?.textContent).toBe(`安装 Beta v${beta}`)
  })

  it('survives settings unmount (HMR unload), streams progress/logs, and supports cancel & emergency recovery', async () => {
    const stable = bumpMajor(1)
    fetcher.mockResolvedValueOnce(catalogResponse({
      latestStable: stable,
      mirrorSynced: { [stable]: true },
      releases: [{ version: stable, tag: `v${stable}`, prerelease: false, summary: 'Upgrade notes', source: 'github' }],
    }))

    let handlers: PluginManagerEventHandlers | undefined
    const subscribePluginEvents: SubscribePluginManagerEvents = h => {
      handlers = h
      return () => { handlers = undefined }
    }

    let resolveUpdate!: (reply: { ok: true; value: { from: string; to: string; step: string; result: { application: string; error?: { code: string; diagnostic?: string } } } }) => void
    const updateBundle = vi.fn((_name: string, _ver: string, opts: { requestId: string }) => {
      void opts
      return new Promise<Awaited<ReturnType<NonNullable<Awaited<ReturnType<NonNullable<ExtensionActions['loadExtensions']>>>['manager']['updateBundle']>>>>(resolve => {
        resolveUpdate = resolve as never
      })
    })
    const cancelInstall = vi.fn(async () => ({ ok: true as const, value: { status: 'cancelled' as const } }))
    const installBundle = vi.fn(async () => ({ ok: true as const, value: { application: 'applied' } }))

    const loadExtensions = vi.fn(async () => ({
      manager: {
        listBundles: async () => ({ ok: true as const, value: [] }),
        listVersions: async () => ({
          ok: true as const,
          value: { status: 'listed' as const, registry: OFFICIAL_NPM_REGISTRY, installed: PLUGIN_VERSION, versions: [{ version: stable, bundle: true, prerelease: false }] },
        }),
        updateBundle,
        cancelInstall,
        installBundle,
      },
      bundles: [{ name: PLUGIN_PACKAGE_NAME, enabled: true, version: PLUGIN_VERSION, source: PLUGIN_VERSION, update: 'registry' as const }],
    }))

    await render(zh, loadExtensions, subscribePluginEvents)
    await openModal()

    // Start self-update
    const applyBtn = overlay()!.querySelector<HTMLButtonElement>('[data-role="apply-version"]')!
    await act(async () => { applyBtn.click() })
    await flush()

    const requestId = updateBundle.mock.calls[0]?.[2]?.requestId as string
    expect(requestId).toBeTruthy()

    // Simulate Together HMR unloading the entire React settings tree mid-update!
    await act(async () => { root.unmount() })
    mounted = false

    // Persistent overlay on document.body MUST remain alive and update live steps & logs
    expect(overlay()).not.toBeNull()
    handlers?.onUpdateState?.({ requestId, step: 'removing' })
    expect(overlay()!.querySelector('[data-step="removing"]')?.getAttribute('data-state')).toBe('active')

    handlers?.onUpdateState?.({ requestId, step: 'installing' })
    handlers?.onInstallState?.({ requestId, phase: 'installing', attempt: { registry: NPM_MIRROR_REGISTRY, index: 1, total: 2 } })
    handlers?.onInstallLog?.({ requestId, jobId: 'j1', argv: ['pnpm'], cwd: '/tmp', stream: 'stdout', text: 'Progress: resolved 3, reused 2\n' })

    // Toggle logs open & verify log line
    overlay()!.querySelector<HTMLButtonElement>('[data-role="toggle-logs"]')!.click()
    expect(overlay()!.textContent).toContain('Progress: resolved 3, reused 2')

    // Click Cancel button
    overlay()!.querySelector<HTMLButtonElement>('[data-role="cancel-install"]')!.click()
    expect(cancelInstall).toHaveBeenCalledWith(requestId)

    // Simulate catastrophic failure where both target install AND auto-restore failed
    resolveUpdate({
      ok: true,
      value: {
        from: PLUGIN_VERSION,
        to: stable,
        step: 'install',
        result: { application: 'failed', error: { code: 'operation-error', diagnostic: 'ECONNRESET' } },
      },
    })
    await flush()

    // Emergency recovery UI appears with one-click restore buttons!
    expect(overlay()!.textContent).toContain('ECONNRESET')
    const recoverMirror = overlay()!.querySelector<HTMLButtonElement>('[data-role="recover-mirror"]')!
    expect(recoverMirror.textContent).toContain(`一键恢复 v${PLUGIN_VERSION}`)
    recoverMirror.click()
    await flush()

    expect(installBundle).toHaveBeenCalledWith(`${PLUGIN_PACKAGE_NAME}@${PLUGIN_VERSION}`, expect.objectContaining({
      registry: NPM_MIRROR_REGISTRY,
      saveExact: true,
      enabled: true,
    }))
    expect(overlay()!.textContent).toContain(`已成功切换到 v${PLUGIN_VERSION}`)
  })

  it('shows retryable load error on failure and supports English copy', async () => {
    fetcher.mockResolvedValueOnce(new Response('{}', { status: 503 }))
    fetcher.mockResolvedValueOnce(catalogResponse({
      latestStable: PLUGIN_VERSION,
      releases: [{ version: PLUGIN_VERSION, tag: `v${PLUGIN_VERSION}`, prerelease: false, summaryEn: 'English summary', source: 'github' }],
    }))

    await render(en)
    expect(buttons().map(b => b.textContent)).toEqual(['GitHub', 'Report an issue', 'Check for updates'])
    await openModal()

    expect(overlay()!.textContent).toContain(en['settings.plugin.modal.loadError'])
    const retryBtn = [...overlay()!.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Retry')!
    await act(async () => { retryBtn.click() })
    await flush()

    expect(overlay()!.textContent).toContain('English summary')
    expect(status()).toBe('')
  })

  it('keeps localized modal copy intact even after host unregisters federatedHarness locale during HMR unload', async () => {
    const stable = bumpMajor(1)
    fetcher.mockResolvedValue(catalogResponse({
      latestStable: stable,
      mirrorSynced: { [stable]: true },
      releases: [
        { version: stable, tag: `v${stable}`, prerelease: false, summaryZh: '新版本修复', source: 'github' },
      ],
    }))

    let localeUnloaded = false
    const dynamicT = ((key: keyof typeof zh, params?: Record<string, unknown>) => {
      if (localeUnloaded) return key
      return (zh[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => String(params?.[k] ?? ''))
    }) as PropsLocale<'federatedHarness'>['t']

    let resolveUpdate!: (value: unknown) => void
    let handlers: PluginManagerEventHandlers | undefined
    const updateBundle = vi.fn(() => new Promise(resolve => { resolveUpdate = resolve }))
    const listVersions = vi.fn(async () => ({
      ok: true as const,
      value: {
        status: 'listed' as const,
        registry: NPM_MIRROR_REGISTRY,
        installed: PLUGIN_VERSION,
        versions: [
          { version: stable, bundle: true, prerelease: false },
          { version: PLUGIN_VERSION, bundle: true, prerelease: false },
        ],
      },
    }))
    const loadExtensions: ExtensionActions['loadExtensions'] = async () => ({
      manager: {
        listBundles: async () => ({ ok: true as const, value: [{ name: PLUGIN_PACKAGE_NAME, enabled: true, version: PLUGIN_VERSION, source: PLUGIN_VERSION, update: 'registry' as const }] }),
        listVersions,
        updateBundle: updateBundle as never,
      },
      bundles: [{ name: PLUGIN_PACKAGE_NAME, enabled: true, version: PLUGIN_VERSION, source: PLUGIN_VERSION, update: 'registry' as const }],
    })
    const subscribePluginEvents: SubscribePluginManagerEvents = h => {
      handlers = h
      return () => { handlers = undefined }
    }

    await act(async () => {
      root.render(createElement(PluginActions, { t: dynamicT, loadExtensions, subscribePluginEvents }))
    })
    await openModal()

    // Click apply, then immediately simulate DSH unloading Together's locale namespace!
    overlay()!.querySelector<HTMLButtonElement>('[data-role="apply-version"]')!.click()
    await flush()
    localeUnloaded = true

    const requestId = (updateBundle.mock.calls[0]?.[2] as { requestId: string }).requestId
    handlers?.onUpdateState?.({ requestId, step: 'installing' })

    // Must show real Chinese copy, NEVER raw `settings.plugin.modal.*` keys!
    expect(overlay()!.textContent).not.toContain('settings.plugin.modal.')
    expect(overlay()!.textContent).toContain(zh['settings.plugin.modal.title'])
    expect(overlay()!.textContent).toContain(`下载并安装 v${stable}`)

    resolveUpdate({ ok: true, value: { from: PLUGIN_VERSION, to: stable, step: 'install', result: { application: 'applied' } } })
    await flush()

    expect(overlay()!.textContent).not.toContain('settings.plugin.modal.')
    expect(overlay()!.textContent).toContain(`已成功切换到 v${stable}`)
    expect(overlay()!.textContent).toContain('关闭')
  })

  it('shows Scheme B release-age blocker list and allows user-confirmed exemption + immediate retry', async () => {
    const stable = bumpMajor(1)
    const violationDiag = [
      '[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 2 lockfile entries failed verification:',
      '@harness-together/goal-plus@0.1.3 was published at 2026-12-24T07:51:37.409Z, within the minimumReleaseAge cutoff (2026-12-23T14:19:06.189Z)',
      '@harness-together/smart-titles@0.1.3 was published at 2026-12-24T07:54:58.284Z, within the minimumReleaseAge cutoff (2026-12-23T14:19:06.189Z)',
    ].join('\n')

    let hostEnabled = true
    const exemptRequests: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === PLUGIN_RELEASES_ROUTE) {
        return catalogResponse({
          latestStable: stable,
          releases: [{ version: stable, tag: `v${stable}`, prerelease: false, source: 'github' }],
          mirrorSynced: { [stable]: true },
        })
      }
      if (url === PLUGIN_RELEASE_AGE_EXEMPT_ROUTE) {
        if (!hostEnabled) return new Response('Not Found', { status: 404 })
        exemptRequests.push(JSON.parse(String(init?.body)))
        return catalogResponse({
          ok: true,
          profileDir: '/tmp/profile',
          workspaceFile: '/tmp/profile/pnpm-workspace.yaml',
          added: ['@harness-together/goal-plus@0.1.3', '@harness-together/smart-titles@0.1.3'],
          alreadyExcluded: [],
          skipped: [],
        })
      }
      return new Response('', { status: 404 })
    }))

    let attempts = 0
    const setBundleEnabled = vi.fn(async (_name: string, enabled: boolean) => {
      hostEnabled = enabled
      return { ok: true as const, value: { application: 'applied', changed: true } }
    })
    const updateBundle = vi.fn(async () => {
      attempts += 1
      if (attempts === 1) {
        // Real DSH `removeBundle` disables/unloads Together BEFORE running `pnpm remove`.
        hostEnabled = false
        return {
          ok: true as const,
          value: {
            from: PLUGIN_VERSION,
            to: stable,
            step: 'remove',
            result: {
              application: 'failed',
              changed: true,
              error: { code: 'operation-error', diagnostic: violationDiag },
            },
          },
        }
      }
      return {
        ok: true as const,
        value: {
          from: PLUGIN_VERSION,
          to: stable,
          step: 'install',
          result: { application: 'applied' },
        },
      }
    })
    const listVersions = vi.fn(async () => ({
      ok: true as const,
      value: {
        status: 'listed' as const,
        registry: NPM_MIRROR_REGISTRY,
        installed: PLUGIN_VERSION,
        versions: [
          { version: stable, bundle: true, prerelease: false },
          { version: PLUGIN_VERSION, bundle: true, prerelease: false },
        ],
      },
    }))
    const loadExtensions: ExtensionActions['loadExtensions'] = async () => ({
      manager: {
        listBundles: async () => ({
          ok: true as const,
          value: [{ name: PLUGIN_PACKAGE_NAME, enabled: hostEnabled, version: PLUGIN_VERSION, source: PLUGIN_VERSION, update: 'registry' as const }],
        }),
        listVersions,
        setBundleEnabled,
        updateBundle: updateBundle as never,
      },
      bundles: [{ name: PLUGIN_PACKAGE_NAME, enabled: hostEnabled, version: PLUGIN_VERSION, source: PLUGIN_VERSION, update: 'registry' as const }],
    })

    const zhT = ((key: keyof typeof zh, params?: Record<string, unknown>) =>
      (zh[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => String(params?.[k] ?? ''))) as PropsLocale<'federatedHarness'>['t']

    await act(async () => {
      root.render(createElement(PluginActions, { t: zhT, loadExtensions }))
    })
    await openModal()

    overlay()!.querySelector<HTMLButtonElement>('[data-role="apply-version"]')!.click()
    await flush()

    // Calm Scheme B warning banner with exact blocker chips; NO false "插件当前可能已从列表移除" message or auto-exemption.
    expect(exemptRequests).toHaveLength(0)
    expect(overlay()!.querySelector('[data-role="release-age-banner"]')).not.toBeNull()
    expect(overlay()!.textContent).toContain('@harness-together/goal-plus@0.1.3')
    expect(overlay()!.textContent).toContain('@harness-together/smart-titles@0.1.3')
    expect(overlay()!.textContent).not.toContain('插件当前可能已从列表移除')
    expect(overlay()!.querySelector('[data-role="recover-mirror"]')).toBeNull()

    // User clicks "放行上述版本并重试" -> POSTs exemption -> immediately retries updateBundle -> succeeds!
    const exemptBtn = overlay()!.querySelector<HTMLButtonElement>('[data-role="exempt-release-age-retry"]')!
    expect(exemptBtn).not.toBeNull()
    exemptBtn.click()
    await flush()

    expect(exemptRequests).toEqual([{
      entries: [
        { name: '@harness-together/goal-plus', version: '0.1.3' },
        { name: '@harness-together/smart-titles', version: '0.1.3' },
      ],
      targetSpec: { name: PLUGIN_PACKAGE_NAME, version: stable },
    }])
    expect(updateBundle).toHaveBeenCalledTimes(2)
    expect(overlay()!.textContent).toContain(`已成功切换到 v${stable}`)
  })
})
