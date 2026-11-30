// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { AutoApprovePanel } from '../src/client/AutoApprovePanel.tsx'
import { zh } from '../src/client/locales.ts'
import { APPROVAL_TOOL_CATALOG_ROUTE, AUTO_APPROVE_SETTINGS_ROUTE } from '../src/invocations.ts'
import { isDshToolApproval, productApproval } from '../src/approval-origin.ts'

afterEach(() => vi.unstubAllGlobals())

it('refreshes review model options without resetting an unsaved rule', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const settings = { enabled: true, provider: 'p', model: 'm', denyList: ['saved rule'], allowList: [],
    allowedDshTools: [], trigger: 'native-request', timeoutMs: 500, maxTokens: 512, systemPrompt: '', onError: 'ask' }
  let providers = [{ id: 'p', name: 'Existing', models: [{ id: 'm', name: 'Existing model' }] }]
  let catalogChanged: (() => void) | undefined
  const unsubscribe = vi.fn(() => { catalogChanged = undefined })
  const subscribeCatalog = (listener: () => void) => { catalogChanged = listener; return unsubscribe }
  const get = vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe(AUTO_APPROVE_SETTINGS_ROUTE)
    if (init?.method === 'POST') return { ok: true, json: async () => settings }
    const body = { settings, defaults: settings, providers }
    return { ok: true, json: async () => body }
  })
  vi.stubGlobal('fetch', get)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const t = (key: keyof typeof zh) => zh[key]
  try {
    await act(async () => root.render(createElement(AutoApprovePanel, { t, subscribeCatalog } as ComponentProps<typeof AutoApprovePanel>)))
    const provider = host.querySelector<HTMLSelectElement>(`select[aria-label="${t('autoApprove.provider')}"]`)!
    const model = host.querySelector<HTMLSelectElement>(`select[aria-label="${t('autoApprove.model')}"]`)!
    const deny = host.querySelector<HTMLTextAreaElement>('#federated-auto-deny')!
    expect(provider.value).toBe('provider:p')
    expect(model.value).toBe('m')
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(deny, 'unsaved rule')
      deny.dispatchEvent(new Event('input', { bubbles: true }))
    })
    providers = [
      { id: 'p', name: 'Existing', models: [{ id: 'm', name: 'Renamed model' }, { id: 'm2', name: 'New model' }] },
      { id: 'q', name: 'New provider', models: [{ id: 'n', name: 'Another model' }] },
    ]
    await act(async () => catalogChanged?.())
    expect(provider.querySelector('option[value="provider:q"]')?.textContent).toBe('New provider')
    expect(model.querySelector('option[value="m2"]')?.textContent).toBe('New model')
    expect(model.selectedOptions[0]?.textContent).toBe('Renamed model')
    expect(deny.value).toBe('unsaved rule')
    expect(get.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0)
    await act(async () => { await vi.runOnlyPendingTimersAsync() })
    const writes = get.mock.calls.filter(([, init]) => init?.method === 'POST')
    expect(writes).toHaveLength(1)
    expect(JSON.parse(String(writes[0]?.[1]?.body))).toMatchObject({ denyList: ['unsaved rule'], provider: 'p', model: 'm' })
  } finally {
    act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
  }
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(catalogChanged).toBeUndefined()
})

it('distinguishes a product ask with no call id from a DSH tool of the same name', () => {
  expect(isDshToolApproval(productApproval({ toolName: 'read' }))).toBe(false)
  expect(isDshToolApproval({ toolName: 'read' })).toBe(true)
})

it('browses, searches, adds once, reopens and removes without changing text rules', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let settings: { maxAttempts?: number } & Record<string, unknown> = { enabled: true, trigger: 'native-request', network: false, provider: 'p', model: 'm', systemPrompt: 's', denyList: ['keep-deny'],
    allowList: ['keep-allow'], allowedDshTools: [], timeoutMs: 500, onError: 'ask', maxTokens: 512 }
  let writes = 0, unavailable = true
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === APPROVAL_TOOL_CATALOG_ROUTE) return unavailable ? { ok: false } : { ok: true, json: async () => [
      { name: 'web_search' }, { name: 'web_fetch' }, { name: 'list_team_members' }, { name: 'mcp__a__read', description: 'A reader' }, { name: 'mcp__b__read' },
    ] }
    if (init?.method === 'POST') { writes++; settings = JSON.parse(String(init.body)); return { ok: true, json: async () => settings } }
    return { ok: true, json: async () => ({ settings, defaults: settings }) }
  })
  const host = document.createElement('div')
  document.body.append(host)
  const t = (key: keyof typeof zh) => zh[key]
  const mount = async () => {
    const root = createRoot(host)
    await act(async () => root.render(createElement(AutoApprovePanel, { t } as ComponentProps<typeof AutoApprovePanel>)))
    return root
  }
  const button = (label: string) => [...host.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === label)!
  const click = async (label: string) => { await act(async () => button(label).click()) }
  const search = (value: string) => act(() => {
    const input = host.querySelector('input[type=search]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  let root = await mount()
  try {
    await click('选择工具')
    expect(host.querySelector('[role=alert]')?.textContent).toContain('工具目录')
    expect(host.querySelector<HTMLTextAreaElement>('#federated-auto-allow')?.value).toBe('keep-allow')
    unavailable = false
    await click('重试')
    search('web_s')
    expect(button('加入 web_search')).toBeDefined()
    expect(button('加入 web_fetch')).toBeUndefined()
    search('成员模板')
    expect(button('加入 list_team_members')).toBeDefined()
    expect(button('加入 mcp__b__read')).toBeUndefined()
    search('MCP__A__READ')
    expect(button('加入 list_team_members')).toBeUndefined()
    expect(writes).toBe(0)
    await click('加入 mcp__a__read')
    const editor = host.querySelector('[role=group][aria-label="白名单：命中即放行"]')!
    expect(editor.contains(host.querySelector('#federated-auto-allow'))).toBe(true)
    expect(editor.contains(button('移除 mcp__a__read'))).toBe(true)
    expect(editor.contains(button('选择工具'))).toBe(false)
    expect(document.activeElement).toBe(host.querySelector('input[type=search]'))
    expect(button('加入 mcp__a__read').disabled).toBe(true)
    expect(writes).toBe(1)
    expect(settings).toMatchObject({ allowedDshTools: ['mcp__a__read'], allowList: ['keep-allow'], denyList: ['keep-deny'] })
    act(() => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(document.activeElement).toBe(button('选择工具'))
    expect(host.querySelector('input[type=search]')).toBeNull()
    expect(editor.contains(button('移除 mcp__a__read'))).toBe(true)
    act(() => root.unmount()); root = await mount()
    const trigger = host.querySelector<HTMLSelectElement>('#federated-approval-trigger')!
    expect(trigger.value).toBe('native-request')
    await act(async () => {
      trigger.value = 'proactive'
      trigger.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(settings).toMatchObject({ trigger: 'proactive', allowedDshTools: ['mcp__a__read'], allowList: ['keep-allow'] })
    await click('移除 mcp__a__read')
    expect(settings.allowedDshTools).toEqual([])
    expect(settings.trigger).toBe('proactive')
    expect(writes).toBe(3)
    const provider = host.querySelector<HTMLSelectElement>(`select[aria-label="${t('autoApprove.provider')}"]`)!
    const model = host.querySelector<HTMLSelectElement>(`select[aria-label="${t('autoApprove.model')}"]`)!
    expect(host.textContent).not.toContain('启用模型审核')
    expect(provider.value).toBe('provider:p')
    await act(async () => {
      provider.value = 'manual'
      provider.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(model.disabled).toBe(true)
    expect(settings).toMatchObject({ enabled: false, provider: 'p', model: 'm', allowList: ['keep-allow'], denyList: ['keep-deny'] })
    act(() => root.unmount()); root = await mount()
    const restored = host.querySelector<HTMLSelectElement>(`select[aria-label="${t('autoApprove.provider')}"]`)!
    expect(restored.value).toBe('manual')
    await act(async () => {
      restored.value = 'provider:p'
      restored.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(settings).toMatchObject({ enabled: true, provider: 'p', model: 'm', allowList: ['keep-allow'], denyList: ['keep-deny'] })
    expect(writes).toBe(5)
    const attempts = host.querySelector<HTMLSelectElement>('#federated-review-attempts')!
    expect(attempts.value).toBe('2')
    await act(async () => {
      attempts.value = '4'
      attempts.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(settings.maxAttempts).toBe(4)
    expect(writes).toBe(6)
    act(() => root.unmount()); root = await mount()
    expect(host.querySelector<HTMLSelectElement>('#federated-review-attempts')?.value).toBe('4')
  } finally { act(() => root.unmount()); host.remove() }
})
