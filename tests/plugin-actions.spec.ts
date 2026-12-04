// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginActions } from '../src/client/PluginActions.tsx'
import { zh, en } from '../src/client/locales.ts'
import { PLUGIN_FEEDBACK_URL, PLUGIN_REPOSITORY_URL, PLUGIN_UPDATE_ROUTE, PLUGIN_VERSION } from '../src/plugin-update-contract.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const { Button } = await import('../../../packages/client/ui-primitives/src/Button.tsx')
  return { Button, IconLinkOutlineRegular: () => null, IconRefreshOutlineRegular: () => null, LinkIconRegular: () => null }
})

function response(tag: string) { return new Response(JSON.stringify({ tag })) }

describe('settings plugin actions', () => {
  let container: HTMLDivElement
  let root: Root
  let mounted: boolean
  const fetcher = vi.fn<typeof fetch>()

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    fetcher.mockReset()
    vi.stubGlobal('fetch', fetcher)
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    mounted = true
  })
  afterEach(async () => {
    if (mounted) await act(async () => { root.unmount() })
    container.remove()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  async function render(locale: typeof zh | typeof en = zh) {
    const t: PropsLocale<'federatedHarness'>['t'] = (key, params) => Object.entries(params ?? {}).reduce(
      (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), locale[key as keyof typeof locale] ?? key)
    await act(async () => { root.render(createElement(PluginActions, { t, saveStatus: createElement('span', null, 'saved') })) })
  }
  function buttons() { return [...container.querySelectorAll<HTMLButtonElement>('button')] }
  function checkButton() { return buttons()[2]! }
  function status() { return container.querySelector('[role="status"]')?.textContent ?? '' }
  async function check() { await act(async () => { checkButton().click() }) }

  it('renders the version and three actions without requesting updates on mount', async () => {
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

  it('keeps one request in flight and displays the running version when current', async () => {
    let complete!: (value: Response) => void
    fetcher.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    await render()
    await check()
    expect(checkButton().disabled).toBe(true)
    expect(checkButton().textContent).toBe('检查中…')
    await check()
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledWith(PLUGIN_UPDATE_ROUTE, expect.objectContaining({ credentials: 'same-origin', cache: 'no-store' }))
    await act(async () => { complete(response(`v${PLUGIN_VERSION}`)) })
    expect(status()).toContain(`当前已是最新正式版本 v${PLUGIN_VERSION}`)
    expect(checkButton().disabled).toBe(false)
  })

  it('links a newer release to the fixed repository and preserves the save indicator', async () => {
    const [major = '0'] = PLUGIN_VERSION.split('.')
    const latest = `${Number(major) + 1}.0.0`
    fetcher.mockResolvedValueOnce(response(`v${latest}`))
    await render()
    await check()
    expect(status()).toContain(`发现新版本 v${latest}（当前 v${PLUGIN_VERSION}）`)
    const link = container.querySelector<HTMLAnchorElement>('[role="status"] a')!
    expect(link.href).toBe(`${PLUGIN_REPOSITORY_URL}/releases/tag/v${latest}`)
    expect(link.rel).toBe('noopener noreferrer')
    expect(container.textContent).toContain('saved')
  })

  it('distinguishes a build ahead of the published release', async () => {
    fetcher.mockResolvedValueOnce(response('v0.0.0'))
    await render()
    await check()
    expect(status()).toContain(`当前版本 v${PLUGIN_VERSION} 高于最新正式版本 v0.0.0`)
  })

  it.each(['http', 'network', 'malformed'] as const)('keeps a %s failure retryable', async failure => {
    if (failure === 'http') fetcher.mockResolvedValueOnce(new Response('{}', { status: 503 }))
    else if (failure === 'network') fetcher.mockRejectedValueOnce(new TypeError('offline'))
    else fetcher.mockResolvedValueOnce(response('https://untrusted.example'))
    fetcher.mockResolvedValueOnce(response(PLUGIN_VERSION))
    await render()
    await check()
    expect(status()).toBe(zh['settings.plugin.failed'])
    expect(container.querySelector('[role="status"] a')).toBeNull()
    expect(checkButton().disabled).toBe(false)
    await check()
    expect(status()).toContain('当前已是最新正式版本')
  })

  it('aborts a pending check when settings close', async () => {
    let complete!: (value: Response) => void
    fetcher.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    await render()
    await check()
    const signal = fetcher.mock.calls[0]?.[1]?.signal
    await act(async () => { root.unmount() })
    mounted = false
    expect(signal?.aborted).toBe(true)
    await act(async () => { complete(response(PLUGIN_VERSION)) })
    expect(container.childElementCount).toBe(0)
  })

  it('records the English actions and failure copy', async () => {
    fetcher.mockResolvedValueOnce(new Response('{}', { status: 429 }))
    await render(en)
    await check()
    expect({ title: container.querySelector('h2')?.textContent, actions: buttons().map(button => button.textContent), status: status() })
      .toMatchInlineSnapshot(`
        {
          "actions": [
            "GitHub",
            "Report an issue",
            "Check for updates",
          ],
          "status": "Could not check for updates. Check your connection and try again.",
          "title": "Harness collaboration",
        }
      `)
  })
})
