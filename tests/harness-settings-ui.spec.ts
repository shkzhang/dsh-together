// @vitest-environment jsdom
import { act, createElement } from 'react'
import type { ChangeEvent, KeyboardEvent } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BRIDGE_SETTINGS_ROUTE, SHARED_TOOLS_CATALOG_ROUTE } from '../src/invocations.ts'
import { DEFAULT_SYSTEM_PROMPT } from '../src/system-prompts.ts'
import type { RemoteBridgeSettings } from '../src/remote-bridge.ts'
import { HarnessSettingsPage } from '../src/client/HarnessSettingsPage.tsx'
import { zh } from '../src/client/locales.ts'

interface TabItem {
  readonly value: string
  readonly label: string
  readonly id: string
  readonly panelId: string
}

interface SegmentOption {
  readonly value: string
  readonly label: string
  readonly disabled?: boolean
}

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const { createElement } = await import('react')
  return {
    Switch: ({ checked, disabled, label, onChange }: {
      checked: boolean; disabled?: boolean; label: string; onChange(checked: boolean): void
    }) => createElement('input', {
      type: 'checkbox', checked, disabled, 'aria-label': label,
      onChange: (event: ChangeEvent<HTMLInputElement>) => { onChange(event.currentTarget.checked) },
    }),
    // The host tab strip's contract: a tablist whose tabs carry the panel ids.
    SegmentedTabs: ({ items, value, onChange, label }: {
      items: readonly TabItem[]; value: string; onChange(value: string): void; label: string
    }) => createElement('div', { role: 'tablist', 'aria-label': label },
      items.map((item, index) => createElement('button', {
        key: item.value,
        type: 'button',
        role: 'tab',
        id: item.id,
        'aria-selected': value === item.value,
        'aria-controls': item.panelId,
        tabIndex: value === item.value ? 0 : -1,
        onClick: () => { onChange(item.value) },
        onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
          let next: number
          if (event.key === 'ArrowRight') next = (index + 1) % items.length
          else if (event.key === 'ArrowLeft') next = (index + items.length - 1) % items.length
          else if (event.key === 'Home') next = 0
          else if (event.key === 'End') next = items.length - 1
          else return
          event.preventDefault()
          const nextItem = items[next]
          const tablist = event.currentTarget.parentElement
          if (tablist === null || nextItem === undefined) return
          tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]').item(next).focus()
          onChange(nextItem.value)
        },
      }, item.label))),
    SegmentedControl: ({ id, value, options, onChange, label, disabled }: {
      id: string; value: string; options: readonly SegmentOption[]
      onChange(value: string): void; label: string; disabled?: boolean
    }) => createElement('div', { role: 'tablist', 'aria-label': label },
      options.map(option => createElement('button', {
        key: option.value,
        type: 'button',
        role: 'tab',
        id: `${id}-${option.value}`,
        'aria-selected': value === option.value,
        'aria-controls': `${id}-${option.value}-panel`,
        disabled: disabled === true || option.disabled === true,
        onClick: () => { if (value !== option.value) onChange(option.value) },
      }, option.label))),
  }
})
vi.mock('../src/client/AutoApprovePanel.tsx', () => ({ AutoApprovePanel: () => null }))

describe('Harness settings interactions', () => {
  let root: Root
  let container: HTMLDivElement
  let settings: RemoteBridgeSettings
  let failSave: boolean
  let failLoad: boolean
  let failModels: boolean
  let catalogReads: number
  const patches: Partial<RemoteBridgeSettings>[] = []
  const loadModels = vi.fn(async (harness: string) => failModels
    ? { ok: false, error: 'offline catalog failure' }
    : { ok: true, models: [{ id: `${harness}-native-model`, name: `${harness} native model` }] })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    settings = { dshRemoteMode: 'native' }
    failSave = false
    failLoad = false
    failModels = false
    catalogReads = 0
    patches.length = 0
    loadModels.mockClear()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === BRIDGE_SETTINGS_ROUTE) {
        if (init?.method !== 'POST') return Response.json(failLoad ? {} : { settings }, { status: failLoad ? 500 : 200 })
        const patch = JSON.parse(String(init.body)) as Partial<RemoteBridgeSettings>
        patches.push(patch)
        if (failSave) return Response.json({}, { status: 500 })
        settings = { ...settings, ...patch,
          systemPromptAppend: { ...settings.systemPromptAppend, ...patch.systemPromptAppend },
          harnessSystemPrompts: { ...settings.harnessSystemPrompts, ...patch.harnessSystemPrompts },
        }
        return Response.json(settings)
      }
      if (url === SHARED_TOOLS_CATALOG_ROUTE) {
        catalogReads++
        return Response.json({ groups: [{ id: 'mcp:example', kind: 'mcp', label: 'example', tools: [
          { name: 'mcp__example__match', description: 'Matching item', shared: false },
          { name: 'mcp__example__other', description: 'Other item', shared: false },
        ] }] })
      }
      throw new Error(`unexpected request: ${url}`)
    }))
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    container.remove()
    vi.unstubAllGlobals()
  })

  function find<T extends Element>(selector: string): T {
    const element = container.querySelector<T>(selector)
    if (element === null) throw new Error(`missing element: ${selector}`)
    return element
  }

  async function render() {
    await act(async () => { root.render(createElement(HarnessSettingsPage, {
      t: (key: string) => zh[key as keyof typeof zh] ?? key, loadModels,
    })) })
  }

  async function click(element: HTMLElement) { await act(async () => { element.click() }) }
  async function tab(text: string) {
    const button = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(item => item.textContent === text)
    if (button === undefined) throw new Error(`missing tab: ${text}`)
    await click(button)
  }
  async function change(element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
    await act(async () => { element.value = value; Simulate.change(element) })
  }
  /** The editor panel of one prompt scope, by the id its segment names. */
  function promptPanel(scope: string): HTMLElement {
    return find<HTMLElement>(`#federated-prompt-scope-${scope}-panel`)
  }
  /** Pick one prompt scope; its segments end with the label after their mark. */
  async function promptScope(label: string) {
    const button = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      .find(item => item.textContent?.endsWith(label) === true)
    if (button === undefined) throw new Error(`missing prompt scope: ${label}`)
    await click(button)
  }
  function saveButton(editor = promptPanel('shared')): HTMLButtonElement {
    const button = [...editor.querySelectorAll('button')].find(item => item.textContent === '保存提示词')
    if (button === undefined) throw new Error('missing prompt save button')
    return button
  }

  it('loads all three native catalogs and saves only the selected default model', async () => {
    await render()
    expect(loadModels.mock.calls).toEqual([['codex', false], ['claude', false], ['zcode', false]])
    const select = find<HTMLSelectElement>('#federated-default-codex')
    expect([...select.options].map(option => option.value)).toEqual(['', 'codex-native-model'])
    await change(select, 'codex-native-model')
    expect(patches).toEqual([{ defaults: { codex: { model: 'codex-native-model' } } }])
    expect(select.value).toBe('codex-native-model')
  })

  it('keeps the configured model when the catalog read fails and reloads it on retry', async () => {
    settings = { dshRemoteMode: 'native', defaults: { codex: { model: 'configured-custom' } } }
    failModels = true
    await render()
    const select = find<HTMLSelectElement>('#federated-default-codex')
    expect([...select.options].map(option => option.value)).toEqual(['', 'configured-custom'])
    expect(select.value).toBe('configured-custom')
    expect(container.textContent).toContain('已保留原有选项')
    failModels = false
    await click(find<HTMLButtonElement>('[role="status"] button'))
    const reloaded = find<HTMLSelectElement>('#federated-default-codex')
    expect([...reloaded.options].map(option => option.value)).toEqual(['', 'codex-native-model', 'configured-custom'])
  })

  it('starts with the enabled English template and preserves unsaved text across tabs', async () => {
    await render()
    await tab('提示词')
    expect(promptPanel('shared').querySelector<HTMLInputElement>('input')?.checked).toBe(true)
    const textarea = promptPanel('shared').querySelector('textarea')!
    expect(textarea.value).toBe(DEFAULT_SYSTEM_PROMPT)
    await change(textarea, 'Keep my draft')
    await tab('常规')
    await tab('提示词')
    expect(promptPanel('shared').querySelector('textarea')?.value).toBe('Keep my draft')
    expect(patches).toEqual([])
  })

  it('keeps prompt drafts on failed saves and reports success only after a successful retry', async () => {
    await render()
    await tab('提示词')
    await change(promptPanel('shared').querySelector('textarea')!, 'Draft to retry')
    failSave = true
    await click(saveButton())
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('保存失败')
    expect(promptPanel('shared').querySelector('textarea')?.value).toBe('Draft to retry')
    expect(promptPanel('shared').querySelector('[role="status"]')?.textContent).not.toBe('已保存')
    expect(saveButton().disabled).toBe(false)
    failSave = false
    await click(saveButton())
    expect(settings.systemPromptAppend?.text).toBe('Draft to retry')
    expect(promptPanel('shared').querySelector('[role="status"]')?.textContent).toBe('已保存')
  })

  it('saves a Harness-specific prompt without sending any other editor text', async () => {
    await render()
    await tab('提示词')
    await promptScope('Claude Code')
    const editor = promptPanel('claude')
    await change(editor.querySelector('textarea')!, 'Claude only')
    await click(saveButton(editor))
    expect(patches).toEqual([{ harnessSystemPrompts: { claude: { text: 'Claude only' } } }])
  })

  it('supports keyboard tab navigation and keeps delivery automatic without remote-workspace controls', async () => {
    await render()
    const first = find<HTMLButtonElement>('[role="tab"]')
    await act(async () => { Simulate.keyDown(first, { key: 'ArrowRight' }) })
    expect(document.activeElement?.textContent).toBe('提示词')
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('提示词')
    await tab('交接与工具')
    const selected = find<HTMLButtonElement>('[role="tab"][aria-selected="true"]')
    const panel = find<HTMLElement>(`[id="${selected.getAttribute('aria-controls') ?? ''}"]`)
    expect(panel.textContent).toContain('dsh_tool_present')
    expect(panel.textContent).not.toMatch(/remote_exec|remote_read_file|远程工作区工具|远程工具模式/)
    expect(catalogReads).toBe(1)
  })

  it('toggles the entire MCP group even when the search matches just one member', async () => {
    await render()
    await tab('交接与工具')
    await change(find<HTMLInputElement>('input[type="search"]'), 'Matching item')
    await click(find<HTMLInputElement>('input[aria-label="example"]'))
    expect(patches).toEqual([{ sharedTools: { mcp__example__match: true, mcp__example__other: true } }])
  })

  it('selects and clears every tool the current search shows', async () => {
    await render()
    await tab('交接与工具')
    await change(find<HTMLInputElement>('input[type="search"]'), 'Matching item')
    const action = (text: string): HTMLButtonElement => {
      const button = [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find(item => item.textContent?.startsWith(text) === true)
      if (button === undefined) throw new Error(`missing bulk action: ${text}`)
      return button
    }
    await click(action('全选'))
    expect(patches).toEqual([{ sharedTools: { mcp__example__match: true, mcp__example__other: true } }])
    patches.length = 0
    await click(action('取消全选'))
    expect(patches).toEqual([{ sharedTools: { mcp__example__match: false, mcp__example__other: false } }])
  })

  it('disables saves after a failed initial read and loads the real settings on retry', async () => {
    failLoad = true
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('读取设置失败')
    expect(find<HTMLSelectElement>('#federated-default-codex').disabled).toBe(true)
    failLoad = false
    settings = { dshRemoteMode: 'native', systemPromptAppend: { enabled: false, text: 'Previously saved' } }
    await click(find<HTMLButtonElement>('[role="alert"] button'))
    await tab('提示词')
    expect(promptPanel('shared').querySelector('textarea')?.value).toBe('Previously saved')
    expect(promptPanel('shared').querySelector<HTMLInputElement>('input')?.checked).toBe(false)
    expect(patches).toEqual([])
  })
})
