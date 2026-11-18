// @vitest-environment jsdom
import { act, createElement } from 'react'
import type { ChangeEvent, KeyboardEvent } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTO_APPROVE_SETTINGS_ROUTE, BRIDGE_SETTINGS_ROUTE, SHARED_TOOLS_CATALOG_ROUTE } from '../src/invocations.ts'
import { DEFAULT_SYSTEM_PROMPT } from '../src/system-prompts.ts'
import type { RemoteBridgeSettings } from '../src/remote-bridge.ts'
import { HarnessSettingsPage } from '../src/client/HarnessSettingsPage.tsx'
import type { DshModelCatalogLoader } from '../src/client/TeamMembersPanel.tsx'
import { zh } from '../src/client/locales.ts'

interface TabItem {
  readonly value: string
  readonly label: string
  readonly id: string
  readonly panelId: string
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
  let failDshModels: boolean
  let catalogReads: number
  const patches: Partial<RemoteBridgeSettings>[] = []
  const loadModels = vi.fn(async (harness: string) => failModels
    ? { ok: false, error: 'offline catalog failure' }
    : { ok: true, models: [{ id: `${harness}-native-model`, name: `${harness} native model`,
      reasoningEfforts: [{ id: 'budget-1', name: '小预算' }, { id: 'budget-8', name: '大预算' }], defaultReasoningEffort: 'budget-1' },
    { id: `${harness}-no-reasoning`, name: '无可选推理档位' }] })
  const loadDshModels = vi.fn<DshModelCatalogLoader>(async () => {
    if (failDshModels) throw new Error('offline DSH directory')
    return { default: { provider: 'deepseek', model: 'deepseek-v4.1-flash' }, routableProviders: ['deepseek', 'other'], failures: [], groups: [
      { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-v4.1-flash', name: 'Flash', reasoning: {
        efforts: [{ id: 'enabled', name: '思考' }, { id: 'disabled', name: '直接回答' }], defaultEffort: 'enabled',
      } }] },
      { id: 'other', name: 'Other', models: [{ id: 'other-model', name: 'Other model' }] },
    ] }
  })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    settings = { dshRemoteMode: 'native' }
    failSave = false
    failLoad = false
    failModels = false
    failDshModels = false
    catalogReads = 0
    patches.length = 0
    loadModels.mockClear()
    loadDshModels.mockClear()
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
        return Response.json({ automaticallyShared: (settings.team?.members.length ?? 0) > 0
          ? ['dsh_tool_list_team_members', 'dsh_tool_spawn_team_member', 'dsh_tool_get_team_member_output', 'dsh_tool_send_message'] : [],
        groups: [{ id: 'mcp:example', kind: 'mcp', label: 'example', tools: [
          { name: 'mcp__example__match', description: 'Matching item', shared: false },
          { name: 'mcp__example__other', description: 'Other item', shared: false },
        ] }] })
      }
      if (url === AUTO_APPROVE_SETTINGS_ROUTE) return Response.json({ providers: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-v4.1-flash', name: 'Flash' }] }] })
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
      t: (key: string) => zh[key as keyof typeof zh] ?? key, loadModels, loadDshModels,
    })) })
  }

  it('adds a role, saves its name and model as they are entered, and removes it at once', async () => {
    await render()
    await tab('团队成员')
    const panel = () => find<HTMLElement>('[id$="-team-panel"]')
    const button = (label: string) => [...panel().querySelectorAll<HTMLButtonElement>('button')]
      .find(item => item.textContent?.includes(label) === true)!
    expect(panel().querySelector('button')).not.toBeNull()
    await click(button('添加成员'))
    // A brand-new role cannot be stored yet: the Host needs a name and a model.
    expect(patches).toEqual([])
    expect(panel().textContent).toContain('待完善')
    const input = (label: string) => {
      const node = [...panel().querySelectorAll<HTMLLabelElement>('label')].find(item => item.textContent === label)!
      return document.getElementById(node.htmlFor) as HTMLInputElement
    }
    await change(input('名称'), '低成本员工')
    await change(panel().querySelector<HTMLSelectElement>('[id$="-provider"]')!, 'deepseek')
    await change(panel().querySelector<HTMLSelectElement>('[aria-label="模型"]')!, 'deepseek-v4.1-flash')
    await fill(input('职务说明'), '用于批量只读任务')
    expect(settings.team).toMatchObject({ allowSubagents: false, members: [{
      name: '低成本员工', provider: 'deepseek', model: 'deepseek-v4.1-flash', description: '用于批量只读任务',
    }] })
    expect(panel().textContent).not.toContain('待完善')
    await click(button('移除成员'))
    expect(settings.team?.members).toEqual([])
  })

  it('keeps a role collapsed until it is opened, and shows what it runs on', async () => {
    settings.team = { allowSubagents: false, members: [{
      id: 'review', name: '专家', harness: 'codex', model: 'codex-native-model', description: '复杂任务', instructions: '',
    }] }
    await render()
    await tab('团队成员')
    const panel = find<HTMLElement>('[id$="-team-panel"]')
    const head = panel.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(head.textContent).toContain('专家')
    expect(head.textContent).toContain('Codex')
    expect(head.textContent).toContain('codex-native-model')
    const body = () => panel.querySelector<HTMLElement>('[data-open="true"]')
    expect(body()).toBeNull()
    await click(head)
    expect(head.getAttribute('aria-expanded')).toBe('true')
    expect(panel.querySelector('input[value="专家"]')).not.toBeNull()
    await click(head)
    expect(panel.querySelector('input[value="专家"]')).toBeNull()
    expect(patches).toEqual([])
  })

  it('loads the selected native Harness catalog and preserves a custom member model', async () => {
    settings.team = { allowSubagents: false, members: [{ id: 'review', name: '专家', harness: 'codex', model: 'custom-model', description: '复杂任务', instructions: '' }] }
    await render()
    await tab('团队成员')
    await openMember()
    const panel = find<HTMLElement>('[id$="-team-panel"]')
    const model = panel.querySelector<HTMLSelectElement>('[aria-label="模型"]')!
    expect(model.value).toBe('custom-model')
    expect(model.textContent).toContain('codex native model')
    expect(panel.querySelector('datalist')).toBeNull()
    const harnessLabel = [...panel.querySelectorAll<HTMLLabelElement>('label')].find(item => item.textContent === 'Harness')!
    const harness = document.getElementById(harnessLabel.htmlFor)!
    await act(async () => { Simulate.change(harness, { target: { value: 'claude' } }) })
    expect(model.textContent).toContain('claude native model')
    expect(model.value).toBe('')
  })

  it('uses native effort metadata, clears an incompatible level on model changes, and stores the selection', async () => {
    settings.team = { allowSubagents: false, members: [{ id: 'review', name: '专家', harness: 'codex', model: 'codex-native-model', description: '复杂任务', instructions: '' }] }
    await render()
    await tab('团队成员')
    await openMember()
    const panel = find<HTMLElement>('[id$="-team-panel"]')
    const effort = panel.querySelector<HTMLSelectElement>('[id$="-effort"]')!
    expect([...effort.options].map(item => [item.value, item.text])).toEqual([
      ['', '模型默认 (小预算)'], ['budget-1', '小预算'], ['budget-8', '大预算'],
    ])
    expect(effort.disabled).toBe(false)
    await change(effort, 'budget-8')
    expect(settings.team?.members[0]?.effort).toBe('budget-8')
    await change(panel.querySelector<HTMLSelectElement>('[aria-label="模型"]')!, 'codex-no-reasoning')
    expect(effort.value).toBe('')
    expect(effort.disabled).toBe(true)
    expect([...effort.options].map(item => item.value)).toEqual([''])
    expect(settings.team?.members[0]?.effort).toBeUndefined()
  })

  it('loads DSH providers and efforts from the official catalog and resets both model and effort on provider changes', async () => {
    settings.team = { allowSubagents: false, members: [{ id: 'batch', name: '批量', harness: 'dsh', provider: 'deepseek', model: 'deepseek-v4.1-flash', effort: 'disabled', description: '批量', instructions: '' }] }
    await render()
    await tab('团队成员')
    await openMember()
    const panel = find<HTMLElement>('[id$="-team-panel"]')
    const effort = panel.querySelector<HTMLSelectElement>('[id$="-effort"]')!
    expect([...effort.options].map(item => item.value)).toEqual(['', 'enabled', 'disabled'])
    expect(effort.value).toBe('disabled')
    expect(effort.options[0]?.text).toBe('模型默认 (思考)')
    await change(panel.querySelector<HTMLSelectElement>('[id$="-provider"]')!, 'other')
    const model = panel.querySelector<HTMLSelectElement>('[aria-label="模型"]')!
    expect(model.value).toBe('')
    expect(model.textContent).toContain('Other model')
    expect(effort.value).toBe('')
    expect(loadDshModels).toHaveBeenCalledTimes(1)
  })

  it('keeps usable model and effort choices on refresh failures and retries with the owning catalog', async () => {
    settings.team = { allowSubagents: false, members: [{ id: 'review', name: '专家', harness: 'codex', model: 'codex-native-model', effort: 'budget-8', description: '复杂任务', instructions: '' }] }
    await render()
    await tab('团队成员')
    await openMember()
    const panel = find<HTMLElement>('[id$="-team-panel"]')
    const refresh = (): HTMLButtonElement => [...panel.querySelectorAll<HTMLButtonElement>('button')]
      .find(item => item.textContent === '刷新')!
    failModels = true
    await click(refresh())
    expect(panel.querySelector<HTMLSelectElement>('[id$="-effort"]')!.value).toBe('budget-8')
    expect(panel.querySelector('[aria-label="模型"]')!.textContent).toContain('codex native model')
    expect(refresh()).not.toBeNull()
    failModels = false
    await click(refresh())
    expect(loadModels).toHaveBeenLastCalledWith('codex', true)
  })

  it('retains DSH choices on directory failure and shares the directory between members', async () => {
    const member = { id: 'one', name: '一', harness: 'dsh' as const, provider: 'deepseek', model: 'deepseek-v4.1-flash', effort: 'enabled', description: '任务', instructions: '' }
    settings.team = { allowSubagents: false, members: [member, { ...member, id: 'two', name: '二' }] }
    await render()
    await tab('团队成员')
    const panel = find<HTMLElement>('[id$="-team-panel"]')
    expect(loadDshModels).toHaveBeenCalledTimes(1)
    for (const head of panel.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')) await click(head)
    failDshModels = true
    await click([...panel.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === '刷新')!)
    for (const model of panel.querySelectorAll<HTMLSelectElement>('[aria-label="模型"]')) {
      expect(model.value).toBe(member.model)
      expect(model.textContent).toContain('Flash')
    }
    for (const effort of panel.querySelectorAll<HTMLSelectElement>('[id$="-effort"]')) {
      expect(effort.value).toBe('enabled')
      expect([...effort.options].map(item => item.value)).toEqual(['', 'enabled', 'disabled'])
    }
  })

  async function click(element: HTMLElement) { await act(async () => { element.click() }) }
  async function tab(text: string) {
    const button = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(item => item.textContent === text)
    if (button === undefined) throw new Error(`missing tab: ${text}`)
    await click(button)
  }
  async function change(element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
    await act(async () => { element.value = value; Simulate.change(element) })
  }
  /** Type into a field and leave it, which is when typed text is written. */
  async function fill(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
    await change(element, value)
    await act(async () => { Simulate.blur(element) })
  }
  async function openMember(index = 0) {
    const head = find<HTMLElement>('[id$="-team-panel"]').querySelectorAll<HTMLButtonElement>('button[aria-expanded]')[index]
    if (head === undefined) throw new Error('missing member card')
    await click(head)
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

  it('loads all three native catalogs and stores only the selected default model', async () => {
    await render()
    expect(loadModels.mock.calls).toEqual([['codex', false], ['claude', false], ['zcode', false]])
    const select = find<HTMLSelectElement>('#federated-default-codex')
    expect([...select.options].map(option => option.value)).toEqual(['', 'codex-native-model', 'codex-no-reasoning'])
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
    failModels = false
    await click(find<HTMLButtonElement>('[role="status"] button'))
    const reloaded = find<HTMLSelectElement>('#federated-default-codex')
    expect([...reloaded.options].map(option => option.value)).toEqual(['', 'codex-native-model', 'codex-no-reasoning', 'configured-custom'])
  })

  it('starts with the enabled English template, keeps a typed draft across tabs, and writes it on blur', async () => {
    await render()
    await tab('提示词')
    expect(promptPanel('shared').querySelector<HTMLInputElement>('input')?.checked).toBe(true)
    const textarea = promptPanel('shared').querySelector('textarea')!
    expect(textarea.value).toBe(DEFAULT_SYSTEM_PROMPT)
    await change(textarea, 'Keep my draft')
    await tab('常规')
    await tab('提示词')
    expect(promptPanel('shared').querySelector('textarea')?.value).toBe('Keep my draft')
    await act(async () => { Simulate.blur(promptPanel('shared').querySelector('textarea')!) })
    expect(settings.systemPromptAppend?.text).toBe('Keep my draft')
  })

  it('shows unsynced text with a retry that writes it, without a save button', async () => {
    await render()
    await tab('提示词')
    expect([...container.querySelectorAll('button')].some(item => item.textContent?.includes('保存') === true)).toBe(false)
    failSave = true
    await fill(promptPanel('shared').querySelector('textarea')!, 'Draft to retry')
    const status = container.querySelector('[role="status"]')
    expect(container.textContent).toContain('未同步')
    expect(promptPanel('shared').querySelector('textarea')?.value).toBe('Draft to retry')
    failSave = false
    await click([...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(item => item.textContent === '重试') ?? status as HTMLElement)
    expect(settings.systemPromptAppend?.text).toBe('Draft to retry')
  })

  it('writes a Harness-specific prompt without sending any other editor text', async () => {
    await render()
    await tab('提示词')
    await promptScope('Claude Code')
    const editor = promptPanel('claude')
    await fill(editor.querySelector('textarea')!, 'Claude only')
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
    await click([...panel.querySelectorAll<HTMLButtonElement>('button')]
      .find(item => item.textContent === '查看始终可用的工具')!)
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

  it('shows configured member tools as automatic rather than optional sharing switches', async () => {
    settings.team = { allowSubagents: false, members: [{ id: 'review', name: '专家', harness: 'codex', model: 'custom-model', description: '复杂任务', instructions: '' }] }
    await render()
    await tab('交接与工具')
    const panel = find<HTMLElement>('[id$="-tools-panel"]')
    await click([...panel.querySelectorAll<HTMLButtonElement>('button')]
      .find(item => item.textContent === '查看始终可用的工具')!)
    expect(panel.textContent).toContain('dsh_tool_spawn_team_member')
    expect(panel.textContent).toContain('dsh_tool_get_team_member_output')
    expect(panel.textContent).toContain('dsh_tool_send_message')
    expect(panel.querySelector('input[aria-label="spawn_team_member"]')).toBeNull()
    expect(panel.querySelector('input[aria-label="send_message"]')).toBeNull()
    expect(patches).toEqual([])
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

  it('disables the page after a failed initial read and loads the real settings on retry', async () => {
    failLoad = true
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('读取设置失败')
    failLoad = false
    settings = { dshRemoteMode: 'native', systemPromptAppend: { enabled: false, text: 'Previously saved' } }
    await click(find<HTMLButtonElement>('[role="alert"] button'))
    await tab('提示词')
    expect(promptPanel('shared').querySelector('textarea')?.value).toBe('Previously saved')
    expect(promptPanel('shared').querySelector<HTMLInputElement>('input')?.checked).toBe(false)
    expect(patches).toEqual([])
  })
})
