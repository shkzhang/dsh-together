// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GITHUB_STAR_CLICKED_STORAGE, PluginActions } from '../src/client/PluginActions.tsx'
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
  Button: ({ children, icon, onClick, disabled, type = 'button', className, title, ...rest }: Record<string, unknown>) =>
    createElement('button', { type, onClick, disabled, className, title, ...rest }, icon as never, children as never),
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
    expect(buttons()[0]!.getAttribute('data-github-star')).toBe('active')
    expect(container.querySelector('[data-together-github-star-cue="true"]')).not.toBeNull()
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    await act(async () => { buttons()[0]!.click(); buttons()[1]!.click() })
    expect(open.mock.calls).toEqual([
      [PLUGIN_REPOSITORY_URL, '_blank', 'noopener,noreferrer'],
      [PLUGIN_FEEDBACK_URL, '_blank', 'noopener,noreferrer'],
    ])
    expect(buttons()[0]!.getAttribute('data-github-star')).toBe('dismissed')
    expect(container.querySelector('[data-together-github-star-cue="true"]')).toBeNull()
    expect(window.localStorage.getItem(GITHUB_STAR_CLICKED_STORAGE)).toBe('1')
  })

  it('persists GitHub star dismissal per device across remounts and honors host settings', async () => {
    const t: PropsLocale<'federatedHarness'>['t'] = (key) => zh[key as keyof typeof zh] ?? key
    const onGithubStarClick = vi.fn()
    const open = vi.spyOn(window, 'open').mockReturnValue(null)

    // While host settings are still loading, do not flash the star animation.
    await act(async () => {
      root.render(createElement(PluginActions, {
        t,
        saveStatus: null,
        settingsLoaded: false,
        onGithubStarClick,
      }))
    })
    expect(buttons()[0]!.getAttribute('data-github-star')).toBe('dismissed')

    // Once loaded on a fresh device, show the star cue; clicking dismisses and notifies host once.
    await act(async () => {
      root.render(createElement(PluginActions, {
        t,
        saveStatus: null,
        settingsLoaded: true,
        githubStarClicked: false,
        onGithubStarClick,
      }))
    })
    expect(buttons()[0]!.getAttribute('data-github-star')).toBe('active')
    expect(container.querySelector('[data-together-github-star-cue="true"]')).not.toBeNull()

    await act(async () => { buttons()[0]!.click() })
    expect(onGithubStarClick).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith(PLUGIN_REPOSITORY_URL, '_blank', 'noopener,noreferrer')
    expect(buttons()[0]!.getAttribute('data-github-star')).toBe('dismissed')
    expect(container.querySelector('[data-together-github-star-cue="true"]')).toBeNull()

    // Clicking again still opens the repo without re-firing the first-click callback.
    await act(async () => { buttons()[0]!.click() })
    expect(onGithubStarClick).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledTimes(2)

    // Remounting on the same device keeps the animation dismissed via localStorage.
    await act(async () => { root.unmount() })
    root = createRoot(container)
    await act(async () => {
      root.render(createElement(PluginActions, {
        t,
        saveStatus: null,
        settingsLoaded: true,
      }))
    })
    expect(buttons()[0]!.getAttribute('data-github-star')).toBe('dismissed')
    expect(container.querySelector('[data-together-github-star-cue="true"]')).toBeNull()

    // Even with cleared localStorage (e.g. new Desktop ephemeral port), host flag keeps it dismissed.
    window.localStorage.clear()
    await act(async () => { root.unmount() })
    root = createRoot(container)
    await act(async () => {
      root.render(createElement(PluginActions, {
        t,
        saveStatus: null,
        settingsLoaded: true,
        githubStarClicked: true,
      }))
    })
    expect(buttons()[0]!.getAttribute('data-github-star')).toBe('dismissed')
    expect(window.localStorage.getItem(GITHUB_STAR_CLICKED_STORAGE)).toBe('1')
  })

  it('hides beta by default and fetches beta releases only after manually enabling the Beta toggle', async () => {
    const older = '0.0.1'
    const stable = bumpMajor(1)
    const beta = `${bumpMajor(2)}-beta.1`
    fetcher.mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('includeBeta=1')) {
        return catalogResponse({
          latestStable: stable,
          latestBeta: beta,
          mirrorSynced: { [older]: true, [stable]: true, [beta]: false },
          releases: [
            { version: beta, tag: `v${beta}`, prerelease: true, summary: '### 测试版亮点\n- **Beta 调试浮层**与 `stream` 日志', summaryEn: 'Beta debug modal', source: 'github' },
            { version: stable, tag: `v${stable}`, prerelease: false, summary: '### 正式版更新\n- **正式版性能提升**\n- 查看 [发布页](https://github.com/shkzhang/dsh-together/releases)', summaryEn: 'Stable speed boost', source: 'github' },
            { version: PLUGIN_VERSION, tag: `v${PLUGIN_VERSION}`, prerelease: false, summary: '当前版本说明', summaryEn: 'Current release notes', source: 'github' },
            { version: older, tag: `v${older}`, prerelease: false, summary: '历史旧版本', summaryEn: 'Older release', source: 'github' },
          ],
        })
      }
      return catalogResponse({
        latestStable: stable,
        mirrorSynced: { [older]: true, [stable]: true },
        releases: [
          { version: stable, tag: `v${stable}`, prerelease: false, summary: '### 正式版更新\n- **正式版性能提升**\n- 查看 [发布页](https://github.com/shkzhang/dsh-together/releases)', summaryEn: 'Stable speed boost', source: 'github' },
          { version: PLUGIN_VERSION, tag: `v${PLUGIN_VERSION}`, prerelease: false, summary: '当前版本说明', summaryEn: 'Current release notes', source: 'github' },
          { version: older, tag: `v${older}`, prerelease: false, summary: '历史旧版本', summaryEn: 'Older release', source: 'github' },
        ],
      })
    })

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

    // Default open does NOT request beta versions
    expect(fetcher).toHaveBeenCalledWith(PLUGIN_RELEASES_ROUTE, expect.objectContaining({ credentials: 'same-origin', cache: 'no-store' }))
    const modal = overlay()!
    expect(modal).not.toBeNull()

    const prevCard = modal.querySelector<HTMLButtonElement>('[data-channel="previous"]')!
    const stableCard = modal.querySelector<HTMLButtonElement>('[data-channel="stable"]')!
    expect(modal.querySelector('[data-channel="beta"]')).toBeNull()

    expect(prevCard.textContent).toContain(`v${older}`)
    expect(stableCard.textContent).toContain(`v${stable}`)
    // Latest stable is selected by default and renders Markdown
    expect(stableCard.getAttribute('aria-pressed')).toBe('true')
    const changelog = modal.querySelector('[data-role="changelog"]')!
    expect(changelog.querySelector('h5')?.textContent).toBe('正式版更新')
    expect(changelog.querySelector('ul li strong')?.textContent).toBe('正式版性能提升')
    expect(changelog.querySelector<HTMLAnchorElement>('a.together-su-md-link')?.href).toBe('https://github.com/shkzhang/dsh-together/releases')
    expect(modal.querySelector<HTMLSelectElement>('[data-role="registry-select"]')?.value).toBe(NPM_MIRROR_REGISTRY)
    expect(modal.querySelector('[data-role="apply-version"]')?.textContent).toBe(`更新到 v${stable}`)

    // Switching to previous shows rollback relative changelog (changes in current version that will be reverted)
    await act(async () => { prevCard.click() })
    expect(modal.querySelector('[data-channel="previous"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(modal.querySelector('[data-role="changelog"]')?.textContent).toContain('回退说明')
    expect(modal.querySelector('[data-role="changelog"]')?.textContent).toContain('当前版本说明')
    expect(modal.querySelector('[data-role="apply-version"]')?.textContent).toBe(`回退到 v${older}`)

    // Manually enabling "获取测试版" fetches with includeBeta=1, displays & selects beta card, and switches registry
    const betaToggle = modal.querySelector<HTMLInputElement>('[data-role="include-beta-toggle"]')!
    expect(betaToggle.checked).toBe(false)
    await act(async () => { betaToggle.click() })
    await flush()

    expect(fetcher).toHaveBeenCalledWith(`${PLUGIN_RELEASES_ROUTE}?includeBeta=1`, expect.objectContaining({ credentials: 'same-origin', cache: 'no-store' }))
    const betaCard = modal.querySelector<HTMLButtonElement>('[data-channel="beta"]')!
    expect(betaCard).not.toBeNull()
    expect(betaCard.textContent).toContain(`v${beta}`)
    expect(betaCard.getAttribute('aria-pressed')).toBe('true')
    expect(modal.querySelector('[data-role="changelog"] code')?.textContent).toBe('stream')
    expect(modal.querySelector<HTMLSelectElement>('[data-role="registry-select"]')?.value).toBe(OFFICIAL_NPM_REGISTRY)
    expect(modal.querySelector('[data-role="apply-version"]')?.textContent).toBe(`安装 Beta v${beta}`)

    // Disabling "获取测试版" hides the beta card again and falls back to stable
    const betaToggleAfter = modal.querySelector<HTMLInputElement>('[data-role="include-beta-toggle"]')!
    expect(betaToggleAfter.checked).toBe(true)
    await act(async () => { betaToggleAfter.click() })
    await flush()

    expect(modal.querySelector('[data-channel="beta"]')).toBeNull()
    expect(modal.querySelector('[data-channel="stable"]')?.getAttribute('aria-pressed')).toBe('true')
  })

  it('safely renders Markdown release notes (headings, lists, code blocks, quotes, tables) and blocks XSS links/tags', async () => {
    const stable = bumpMajor(1)
    const markdown = [
      '## 功能新增',
      '',
      '1. 支持 **Markdown** 渲染与 `inline_code`',
      '2. 屏蔽 [危险链接](javascript:alert(1)) 与 <script>alert(1)</script>',
      '',
      '> 引用说明：支持 *斜体* 与 ~~删除线~~',
      '',
      '| 模块 | 状态 |',
      '| --- | --- |',
      '| 更新弹窗 | 已优化 |',
      '',
      '```bash',
      'pnpm test',
      '```',
    ].join('\n')

    fetcher.mockResolvedValueOnce(catalogResponse({
      latestStable: stable,
      releases: [{ version: stable, tag: `v${stable}`, prerelease: false, summary: markdown, source: 'github' }],
    }))

    await render(zh)
    await openModal()

    const changelog = overlay()!.querySelector('[data-role="changelog"]')!
    expect(changelog.querySelector('h4')?.textContent).toBe('功能新增')
    expect(changelog.querySelectorAll('ol li')).toHaveLength(2)
    expect(changelog.querySelector('strong')?.textContent).toBe('Markdown')
    expect(changelog.querySelector('code.together-su-md-code')?.textContent).toBe('inline_code')
    expect(changelog.querySelector('blockquote em')?.textContent).toBe('斜体')
    expect(changelog.querySelector('blockquote del')?.textContent).toBe('删除线')
    expect(changelog.querySelector('table th')?.textContent).toBe('模块')
    expect(changelog.querySelector('table td')?.textContent).toBe('更新弹窗')
    expect(changelog.querySelector('pre.together-su-md-pre code')?.textContent).toBe('pnpm test')
    // No script tag or javascript: link created
    expect(changelog.querySelector('script')).toBeNull()
    expect([...changelog.querySelectorAll('a')].some(a => a.getAttribute('href')?.startsWith('javascript:'))).toBe(false)
    expect(changelog.textContent).toContain('危险链接')
    expect(changelog.textContent).toContain('<script>alert(1)</script>')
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

  it.each([
    ['remove', 0, false],
    ['remove', 3, false],
    ['remove', 4, true],
    ['install', 4, false],
  ] as const)('does not attribute unnamed policy errors to the target (%s, %i diagnosed)', async (step, count, confirmed) => {
    const stable = bumpMajor(1)
    const diagnostic = [
      '✓ Lockfile passes supply-chain policies (verified 23s ago)',
      '[ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED] 4 resolution-policy violations were produced but no handleResolutionPolicyViolations callback was wired to react to them.',
    ].join('\n')
    const entries = ['cc-switch', 'cc-switch-darwin-arm64', 'cc-switch-darwin-x64', 'cc-switch-win32-x64']
      .slice(0, count).map(name => ({ name: `@harness-together/${name}`, version: '0.4.4' }))
    const bundle = { name: PLUGIN_PACKAGE_NAME, enabled: true, version: PLUGIN_VERSION, source: PLUGIN_VERSION, update: 'registry' as const }
    const setBundleEnabled = vi.fn(async () => ({ ok: true as const, value: { application: 'applied' } }))
    const removeBundle = vi.fn()
    const updateBundle = vi.fn(async () => ({ ok: true as const, value: {
      step, from: PLUGIN_VERSION, to: stable,
      result: { application: 'failed', changed: true, error: { code: 'operation-error', diagnostic } },
    } }))
    const manager = {
      listBundles: async () => ({ ok: true as const, value: [{ ...bundle, enabled: false }] }),
      listVersions: async () => ({ ok: true as const, value: { status: 'listed' as const, registry: null,
        installed: PLUGIN_VERSION, versions: [{ version: stable, bundle: true, prerelease: false }] } }),
      updateBundle, setBundleEnabled, removeBundle, installBundle: vi.fn(),
    }
    const diagnostics = vi.fn(() => count === 0 ? new Response('', { status: 503 }) : catalogResponse({ entries }))
    const exemptions = vi.fn()
    fetcher.mockImplementation(async (url, init) => {
      if (url === PLUGIN_RELEASES_ROUTE) return catalogResponse({ latestStable: stable, mirrorSynced: { [stable]: true },
        releases: [{ version: stable, tag: `v${stable}`, prerelease: false, source: 'github' }] })
      if (url === '/api/federated-harness/plugin-release-age-diagnose') return diagnostics()
      if (url === PLUGIN_RELEASE_AGE_EXEMPT_ROUTE) exemptions(JSON.parse(String(init?.body)))
      return new Response('', { status: 409 })
    })
    await render(zh, async () => ({ manager, bundles: [bundle] }))
    await openModal()
    overlay()!.querySelector<HTMLButtonElement>('[data-role="apply-version"]')!.click()
    await flush()
    const banner = overlay()!.querySelector('[data-role="release-age-banner"]')!
    expect(banner.textContent).not.toContain(`${PLUGIN_PACKAGE_NAME}@${stable}`)
    expect(banner.textContent).toContain(step === 'remove' ? '卸载旧版失败' : '安装目标版本失败')
    expect(banner.textContent).not.toContain('锁文件')
    expect(removeBundle).not.toHaveBeenCalled()
    expect(setBundleEnabled).toHaveBeenCalledTimes(step === 'remove' ? 1 : 0)
    expect(diagnostics).toHaveBeenCalledTimes(step === 'remove' ? 1 : 0)
    expect(exemptions).not.toHaveBeenCalled()
    const button = overlay()!.querySelector<HTMLButtonElement>('[data-role="exempt-release-age-retry"]')
    if (confirmed) {
      expect([...banner.querySelectorAll('code')].map(node => node.textContent)).toEqual(entries.map(e => `${e.name}@${e.version}`))
      expect(banner.textContent).toContain('离线')
      button!.click()
      await flush()
      expect(exemptions).toHaveBeenCalledWith({ entries, diagnosed: true })
      expect(updateBundle).toHaveBeenCalledTimes(1)
    } else {
      expect(button).toBeNull()
      expect(banner.textContent).toContain('4 项')
      expect(banner.textContent).toContain('未能确认')
      expect(overlay()!.textContent).toContain('ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED')
    }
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

  it('offers opt-out companion extension sync on Together upgrade and reports sync results in one flow', async () => {
    const stable = bumpMajor(1)
    fetcher.mockResolvedValueOnce(catalogResponse({
      latestStable: stable,
      mirrorSynced: { [stable]: true },
      releases: [{ version: stable, tag: `v${stable}`, prerelease: false, summary: '新版本更新', source: 'github' }],
    }))

    const updateBundle = vi.fn(async (pkg: string, version: string) => ({
      ok: true as const,
      value: {
        from: pkg === PLUGIN_PACKAGE_NAME ? PLUGIN_VERSION : '0.15.1',
        to: version,
        step: 'install',
        result: { application: 'restart-required' as const },
      },
    }))
    const listVersions = vi.fn(async (pkg: string) => {
      if (pkg === PLUGIN_PACKAGE_NAME) {
        return {
          ok: true as const,
          value: {
            status: 'listed' as const,
            registry: OFFICIAL_NPM_REGISTRY,
            installed: PLUGIN_VERSION,
            versions: [{ version: stable, bundle: true, prerelease: false }],
          },
        }
      }
      return {
        ok: true as const,
        value: {
          status: 'listed' as const,
          registry: NPM_MIRROR_REGISTRY,
          installed: '0.15.1',
          versions: [
            { version: '0.17.0', bundle: true, prerelease: false },
            { version: '0.16.0', bundle: true, prerelease: false },
          ],
        },
      }
    })
    const bundles = [
      { name: PLUGIN_PACKAGE_NAME, enabled: true, version: PLUGIN_VERSION, source: PLUGIN_VERSION, update: 'registry' as const },
      { name: '@harness-together/intelligent-ui', enabled: true, version: '0.15.1', source: '0.15.1', update: 'registry' as const },
      { name: 'dsh-side-chat', enabled: true, version: '0.1.0', source: 'link:/dev/side-chat' },
    ]
    const loadExtensions: ExtensionActions['loadExtensions'] = async () => ({
      manager: {
        listBundles: async () => ({ ok: true as const, value: bundles }),
        listVersions,
        updateBundle: updateBundle as never,
      },
      bundles,
    })

    await render(zh, loadExtensions)
    await openModal()

    const checkbox = overlay()!.querySelector<HTMLInputElement>('[data-role="sync-extensions-toggle"]')
    expect(checkbox).not.toBeNull()
    expect(checkbox?.checked).toBe(true)
    expect(overlay()!.textContent).toContain('同时同步更新已安装的配套扩展（1 个）')

    overlay()!.querySelector<HTMLButtonElement>('[data-role="apply-version"]')!.click()
    await flush()

    // Updates Together first, then syncs the installed registry extension (using unbounded target since Together upgraded)
    expect(updateBundle.mock.calls.map(c => [c[0], c[1]])).toEqual([
      [PLUGIN_PACKAGE_NAME, stable],
      ['@harness-together/intelligent-ui', '0.17.0'],
    ])
    const syncResult = overlay()!.querySelector('[data-role="extension-sync-result"]')
    expect(syncResult).not.toBeNull()
    expect(syncResult?.textContent).toContain('智能界面')
    expect(syncResult?.textContent).toContain('v0.15.1 → v0.17.0')
  })

  it('marks only completed steps as done and marks the failing step as failed during restoring', async () => {
    const stable = bumpMajor(1)
    fetcher.mockResolvedValueOnce(catalogResponse({
      latestStable: stable,
      mirrorSynced: { [stable]: true },
      releases: [{ version: stable, tag: `v${stable}`, prerelease: false, summary: '新版本更新', source: 'github' }],
    }))

    let handlers: PluginManagerEventHandlers | undefined
    let resolveUpdate!: (value: unknown) => void
    const updateBundle = vi.fn(() => new Promise(resolve => { resolveUpdate = resolve }))
    const bundles = [
      { name: PLUGIN_PACKAGE_NAME, enabled: true, version: PLUGIN_VERSION, source: PLUGIN_VERSION, update: 'registry' as const },
      { name: '@harness-together/intelligent-ui', enabled: true, version: '0.16.0', source: '0.16.0', update: 'registry' as const },
    ]
    const loadExtensions: ExtensionActions['loadExtensions'] = async () => ({
      manager: {
        listBundles: async () => ({ ok: true as const, value: bundles }),
        listVersions: async () => ({
          ok: true as const,
          value: {
            status: 'listed' as const,
            registry: NPM_MIRROR_REGISTRY,
            installed: PLUGIN_VERSION,
            versions: [{ version: stable, bundle: true, prerelease: false }],
          },
        }),
        updateBundle: updateBundle as never,
      },
      bundles,
    })
    const subscribePluginEvents: SubscribePluginManagerEvents = h => {
      handlers = h
      return () => { handlers = undefined }
    }

    await render(zh, loadExtensions, subscribePluginEvents)
    await openModal()

    overlay()!.querySelector<HTMLButtonElement>('[data-role="apply-version"]')!.click()
    await flush()

    const requestId = (updateBundle.mock.calls[0]?.[2] as { requestId: string }).requestId
    handlers?.onUpdateState?.({ requestId, step: 'removing' })
    handlers?.onUpdateState?.({ requestId, step: 'installing' })
    handlers?.onUpdateState?.({ requestId, step: 'restoring' })
    // Even if the rollback install emits `applying`, UI must stay in `restoring` and keep step states intact.
    handlers?.onInstallState?.({ requestId, phase: 'applying' })

    const states = Object.fromEntries(
      [...overlay()!.querySelectorAll<HTMLLIElement>('.together-su-step')].map(li => [li.dataset.step, li.dataset.state]),
    )
    expect(states).toEqual({
      checking: 'done',
      removing: 'done',
      installing: 'failed',
      applying: 'pending',
      syncExtensions: 'pending',
      restoring: 'warn',
    })

    resolveUpdate({
      ok: true,
      value: {
        from: PLUGIN_VERSION,
        to: stable,
        step: 'install',
        result: { application: 'failed', error: { code: 'operation-error', diagnostic: 'mirror missing' } },
        restore: { application: 'applied' },
      },
    })
    await flush()
  })

  it('uses dark-theme-safe primary button and switch foreground tokens in the update overlay stylesheet', async () => {
    const loadExtensions = vi.fn(async () => ({
      manager: { listBundles: async () => ({ ok: true as const, value: [] }) },
      bundles: [],
    }))
    await render(zh, loadExtensions)
    await openModal()

    const style = document.head.querySelector('style[data-together-self-update-style]')?.textContent ?? ''
    expect(style).toContain('.together-su-btn[data-variant="primary"]')
    const primaryRule = style.slice(
      style.indexOf('.together-su-btn[data-variant="primary"]'),
      style.indexOf('.together-su-btn[data-variant="danger"]'),
    )
    expect(primaryRule).toContain('--dsw-alias-button-primary-fill')
    expect(primaryRule).toContain('--dsw-alias-label-primary-foreground')
    expect(primaryRule).not.toMatch(/color:\s*#ffffff\s*;/)

    const thumbRule = style.slice(
      style.indexOf('.together-su-switch-track::after'),
      style.indexOf('.together-su-switch input:checked'),
    )
    expect(thumbRule).toContain('--dsw-alias-label-primary-foreground')
  })
})
