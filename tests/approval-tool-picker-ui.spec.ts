// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { AutoApprovePanel } from '../src/client/AutoApprovePanel.tsx'
import { zh } from '../src/client/locales.ts'
import { APPROVAL_TOOL_CATALOG_ROUTE } from '../src/invocations.ts'
import { isDshToolApproval, productApproval } from '../src/approval-origin.ts'

afterEach(() => vi.unstubAllGlobals())

it('distinguishes a product ask with no call id from a DSH tool of the same name', () => {
  expect(isDshToolApproval(productApproval({ toolName: 'read' }))).toBe(false)
  expect(isDshToolApproval({ toolName: 'read' })).toBe(true)
})

it('browses, searches, adds once, reopens and removes without changing text rules', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let settings = { enabled: true, network: false, provider: 'p', model: 'm', systemPrompt: 's', denyList: ['keep-deny'],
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
    await click('移除 mcp__a__read')
    expect(settings.allowedDshTools).toEqual([])
    expect(writes).toBe(2)
  } finally { act(() => root.unmount()); host.remove() }
})
