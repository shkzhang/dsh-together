// @vitest-environment jsdom
import { act, createElement } from 'react'
import type { ChangeEvent, KeyboardEvent, ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTO_APPROVE_SETTINGS_ROUTE, BRIDGE_SETTINGS_ROUTE, SHARED_TOOLS_CATALOG_ROUTE } from '../src/invocations.ts'
import { DEFAULT_SYSTEM_PROMPT } from '../src/system-prompts.ts'
import type { RemoteBridgeSettings } from '../src/remote-bridge.ts'
import { HarnessSelector, type HarnessSelectorProps } from '../src/client/HarnessSelector.tsx'
import { HarnessSettingsPage } from '../src/client/HarnessSettingsPage.tsx'
import type { HarnessRuntimeLoader } from '../src/client/HarnessManagePanel.tsx'
import type { FederatedModelsResult, FederatedRuntimeStatus, ModelCatalogRefresh } from '../src/invocations.ts'
import type { ExternalHarnessId } from '../src/contracts.ts'
import type { DshModelCatalogLoader } from '../src/client/TeamMembersPanel.tsx'
import { HARNESS_SETTINGS_CHANGED } from '../src/client/settingsState.ts'
import { EXTERNAL_HARNESS_IDS } from '../src/harness-ids.ts'
import { mergeModelAvailability } from '../src/selection-availability.ts'
import { zh } from '../src/client/locales.ts'

interface TabItem {
  readonly value: string
  readonly label: ReactNode
  readonly id: string
  readonly panelId: string
}

vi.mock('../src/client/icons/codex.svg', () => vi.importActual('../src/client/icons/codex.svg?raw'))

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const { createElement } = await import('react')
  return {
    IconChevronDownOutlineRegular: () => null,
    IconAgentPresetOutlineRegular: () => null,
    IconBrowseOutlineRegular: () => null,
    IconCheckCircleOutlineRegular: () => null,
    IconChecklistOutlineRegular: () => null,
    IconClockOutlineRegular: () => null,
    IconCodeOutlineRegular: () => null,
    IconContextInjectionOutlineRegular: () => null,
    IconEditOutlineRegular: () => null,
    IconFolderOpenOutlineRegular: () => null,
    IconGoalOutlineRegular: () => null,
    IconInspectOutlineRegular: () => null,
    IconListPenOutlineRegular: () => null,
    IconPanelLeftOutlineRegular: () => null,
    IconPauseOutlineRegular: () => null,
    IconPlayOutlineRegular: () => null,
    IconSendOutlineRegular: () => null,
    IconShareOutlineRegular: () => null,
    IconRefreshOutlineRegular: () => createElement('svg'),
    Tooltip: ({ children }: { children: ReactNode }) => children,
    IconSkillOutlineRegular: () => createElement('svg'),
    IconSettingsOutlineRegular: () => createElement('svg'),
    IconSlidersTwoOutlineRegular: () => createElement('svg'),
    IconUserOutlineRegular: () => null,
    IconUsersOutlineRegular: () => null,
    IconCloseOutlineRegular: () => null,
    IconPlusOutlineRegular: () => null,
    Switch: ({ checked, disabled, label, onChange }: {
      checked: boolean; disabled?: boolean; label: string; onChange(checked: boolean): void
    }) => createElement('input', {
      type: 'checkbox', checked, disabled, 'aria-label': label,
      onChange: (event: ChangeEvent<HTMLInputElement>) => { onChange(event.currentTarget.checked) },
    }),
    Menu: ({ anchor, open, items, selectedId, onSelect }: {
      anchor: ReactNode; open: boolean; items: readonly { id: string; label: ReactNode }[];
      selectedId?: string; onSelect(id: string): void
    }) => createElement('div', null, anchor, open && createElement('div', { role: 'menu' },
      items.map(item => createElement('button', { key: item.id, role: 'menuitem', 'data-selected': item.id === selectedId,
        onClick: () => { onSelect(item.id) } }, item.label)))),
    RiskConfirmation: ({ title, cancelLabel, acknowledgeLabel, confirmLabel, acknowledged, onAcknowledgedChange, onCancel, onConfirm }: {
      title: string; cancelLabel: string; acknowledgeLabel: string; confirmLabel: string; acknowledged: boolean;
      onAcknowledgedChange(checked: boolean): void; onCancel(): void; onConfirm(): void
    }) => createElement('div', { role: 'dialog' }, title,
      createElement('label', null, createElement('input', { type: 'checkbox', checked: acknowledged,
        onChange: (event: ChangeEvent<HTMLInputElement>) => { onAcknowledgedChange(event.currentTarget.checked) } }), acknowledgeLabel),
      createElement('button', { onClick: onCancel }, cancelLabel),
      createElement('button', { onClick: onConfirm, disabled: !acknowledged }, confirmLabel)),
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
  let teamRevision: string
  let failSave: boolean
  let failLoad: boolean
  let failModels: boolean
  let failDshModels: boolean
  let policyOverrides: Partial<Record<ExternalHarnessId, FederatedRuntimeStatus>>
  let catalogReads: number
  const patches: Partial<RemoteBridgeSettings>[] = []
  const loadModels = vi.fn(async (harness: string) => failModels
    ? { ok: false, error: 'offline catalog failure' }
    : { ok: true, models: [{ id: `${harness}-native-model`, name: `${harness} native model`,
      reasoningEfforts: [{ id: 'budget-1', name: '小预算' }, { id: 'budget-8', name: '大预算' }], defaultReasoningEffort: 'budget-1' },
    { id: `${harness}-no-reasoning`, name: '无可选推理档位' }] })
  const loadRuntime = vi.fn<HarnessRuntimeLoader>(async (id, probe) => policyOverrides[id] ?? {
    profileEnabled: true, enabledAtLoad: true, registered: true,
    ...(id === 'codex' ? { profileModel: 'gpt-5.6-luna', runtime: {
      status: probe ? 'verified' : 'resolved', source: 'path', executable: '/host/bin/codex',
      ...(probe ? { version: '0.123.4' } : {}),
    } } : {}),
  })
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
    teamRevision = 'base'
    failSave = false
    failLoad = false
    failModels = false
    failDshModels = false
    policyOverrides = {}
    loadRuntime.mockClear()
    catalogReads = 0
    patches.length = 0
    loadModels.mockClear()
    loadDshModels.mockClear()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === BRIDGE_SETTINGS_ROUTE) {
        if (init?.method !== 'POST') return Response.json(failLoad ? {} : { settings, teamRevision }, { status: failLoad ? 500 : 200 })
        const { expectedTeamRevision, ...patch } = JSON.parse(String(init.body)) as Partial<RemoteBridgeSettings> & { expectedTeamRevision?: string }
        if (patch.team && expectedTeamRevision !== teamRevision) return Response.json({}, { status: 409 })
        patches.push(patch)
        if (failSave) return Response.json({}, { status: 500 })
        const modelAvailability = mergeModelAvailability(settings.modelAvailability, patch.modelAvailability)
        settings = { ...settings, ...patch,
          ...(modelAvailability === undefined ? {} : { modelAvailability }),
          systemPromptAppend: { ...settings.systemPromptAppend, ...patch.systemPromptAppend },
          harnessSystemPrompts: { ...settings.harnessSystemPrompts, ...patch.harnessSystemPrompts },
        }
        if (patch.team) teamRevision += '-next'
        return Response.json({ ...settings, ...(patch.team ? { teamRevision } : {}) })
      }
      if (url === SHARED_TOOLS_CATALOG_ROUTE) {
        catalogReads++
        return Response.json({ automaticallyShared: (settings.team?.members.length ?? 0) > 0
          ? ['dsh_tool_list_team_members', 'dsh_tool_spawn_team_member', 'dsh_tool_get_team_member_output', 'dsh_tool_interrupt_team_member', 'dsh_tool_send_message'] : [],
        groups: [{ id: 'mcp:example', kind: 'mcp', label: 'example', tools: [
          { name: 'mcp__example__match', description: 'Matching item', shared: false },
          { name: 'mcp__example__other', description: 'Other item', shared: false },
        ] }, { id: 'core', kind: 'core', tools: [
          { name: 'web_search', description: 'Search the web', shared: settings.sharedTools?.web_search === true },
          { name: 'web_fetch', description: 'Fetch a web page', shared: false },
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
      t: (key: string) => zh[key as keyof typeof zh] ?? key, loadModels, loadRuntime, loadDshModels,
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
    expect(settings.team?.members[0]?.permissionMode).toBe('read-only')
    expect(input('最大并行数量').value).toBe('1')
    await act(async () => { const limit = input('最大并行数量'); limit.value = '2.5'; Simulate.blur(limit) })
    expect(input('最大并行数量').value).toBe('1')
    expect(settings.team?.members[0]?.maxParallel).toBeUndefined()
    await act(async () => { const limit = input('最大并行数量'); limit.value = '3'; Simulate.blur(limit) })
    expect(settings.team?.members[0]?.maxParallel).toBe(3)
    const mode = panel().querySelector<HTMLButtonElement>('[id$="-permission"]')!
    await click(mode)
    const options = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    expect(options).toHaveLength(4)
    expect(options[1]?.textContent).toContain('不发起审批')
    await click(options[3]!)
    expect(settings.team?.members[0]?.permissionMode).toBe('auto-approve')
    expect(mode.textContent).toContain('自动审批')
    await click(mode)
    await click([...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')][2]!)
    expect(document.body.textContent).toContain('为新成员启用完全权限？')
    expect(settings.team?.members[0]?.permissionMode).toBe('auto-approve')
    await click([...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === '取消')!)
    await click(button('移除成员'))
    expect(settings.team?.members).toEqual([])
  })

  it('refuses to replace a newer catalog from an already open page', async () => {
    await render()
    await tab('团队成员')
    const panel = find<HTMLElement>('[id$="-team-panel"]')
    teamRevision = 'changed-by-agent'
    settings.team = { members: [], allowSubagents: false }
    await click(panel.querySelector<HTMLInputElement>('input[type="checkbox"]')!)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('成员模板已在别处修改')
    expect(settings.team.allowSubagents).toBe(false)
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

  async function openHarness(name: string) {
    const item = [...container.querySelectorAll<HTMLButtonElement>('[id$="-general-panel"] button[aria-expanded]')]
      .find(button => button.getAttribute('aria-label') === name)
    if (item === undefined) throw new Error(`missing Harness row: ${name}`)
    await click(item)
  }

  it('loads model catalogs on expansion and stores only the selected default model', async () => {
    await render()
    expect(loadModels).not.toHaveBeenCalled()
    expect(container.querySelector('#federated-default-codex')).toBeNull()
    await openHarness('Codex')
    expect(loadModels.mock.calls).toEqual([['codex', false]])
    const select = find<HTMLSelectElement>('#federated-default-codex')
    expect([...select.options].map(option => option.value)).toEqual(['', 'codex-native-model', 'codex-no-reasoning'])
    await change(select, 'codex-native-model')
    expect(patches).toEqual([{ defaults: { codex: { model: 'codex-native-model' } } }])
    expect(select.value).toBe('codex-native-model')
    await openHarness('Claude Code')
    expect(container.querySelector('#federated-default-codex')).toBeNull()
    expect(loadModels).toHaveBeenLastCalledWith('claude', false)
  })

  it('shows the profile status, and broadcasts a successful toggle without asking for a reload', async () => {
    policyOverrides.claude = { profileEnabled: false, enabledAtLoad: false, registered: false }
    await render()
    expect(loadRuntime.mock.calls).toEqual(EXTERNAL_HARNESS_IDS.map(id => [id, false]))
    expect(container.textContent).toContain('由宿主配置禁用')
    expect(find<HTMLInputElement>('input[aria-label="Claude Code"]').disabled).toBe(true)
    const changed = vi.fn()
    window.addEventListener(HARNESS_SETTINGS_CHANGED, changed, { once: true })
    const codex = find<HTMLInputElement>('input[aria-label="Codex"]')
    await click(codex)
    expect(patches).toEqual([{ disabled: { codex: true } }])
    expect(codex.checked).toBe(false)
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ disabled: { codex: true } }) }))
    expect(container.textContent).toContain('当前未启用')
  })

  it('offers the model switches for both external and DSH catalogs and keeps the confirmed value on save failure', async () => {
    await render()
    await openHarness('Codex')
    const row = find<HTMLInputElement>('[aria-label="Codex · codex native model · codex-native-model"]')
    const card = find<HTMLElement>('[role="group"][aria-label="Codex"]')
    const disclosure = find<HTMLButtonElement>('button[aria-label="Codex"][aria-expanded="true"]')
    const detailsId = disclosure.getAttribute('aria-controls')!
    const details = document.getElementById(detailsId)!
    expect(card.contains(details)).toBe(true)
    expect(details.contains(row)).toBe(true)
    const modelRow = row.parentElement!
    expect(modelRow.querySelector('svg')).not.toBeNull()
    expect(modelRow.querySelector('[title]')).toBeNull()
    expect(details.textContent).toContain('codex native model')
    expect(details.textContent).not.toContain('codex-native-model')
    expect(find('[role="group"][aria-label="Claude Code"]').querySelector('[aria-controls]')).toBeNull()
    await click(row)
    expect(patches).toContainEqual({ modelAvailability: { codex: { 'codex-native-model': false } } })
    expect(row.checked).toBe(false)
    expect(find<HTMLOptionElement>('#federated-default-codex option[value="codex-native-model"]').disabled).toBe(true)
    failSave = true
    await click(row)
    expect(row.checked).toBe(false)
    failSave = false
    await openHarness('DSH')
    await click(find<HTMLInputElement>('[aria-label="DSH · Flash · deepseek-v4.1-flash"]'))
    expect(patches).toContainEqual({ modelAvailability: { dsh: { 'deepseek-v4.1-flash': false } } })
    expect(settings.modelAvailability?.codex?.['codex-native-model']).toBe(false)
  })

  it('updates the open picker on confirmed preferences and keeps the bound Harness on the composer', async () => {
    const modelState = { groups: [], status: 'ready', failures: [] }
    const props = {
      locked: false, sessionId: 'session-1',
      useProjection: () => ({ selected: { harness: 'codex', mode: 'default', model: 'codex-native-model' }, providers: [
        { id: 'codex', name: 'Codex', transport: 'managed-cli', models: [] },
      ] }),
      directory: { store: { getSnapshot: () => modelState, subscribe: () => () => {} }, load: async () => modelState },
      command: vi.fn(async () => true), loadModels, modelEfforts: {},
      t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    await act(async () => { root.render(createElement(HarnessSelector, props)) })
    const trigger = find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`)
    const callsBeforeOpen = loadModels.mock.calls.length
    await click(trigger)
    expect(document.body.querySelector('button[title="codex-native-model"]')).not.toBeNull()
    await click(trigger)
    await click(trigger)
    expect(loadModels.mock.calls.length - callsBeforeOpen).toBe(1)
    const refresh = document.body.querySelector<HTMLButtonElement>(`button[aria-label="${zh['menu.refresh']}"]`)
    expect(refresh).not.toBeNull()
    expect(refresh?.textContent).toBe('')
    await click(refresh!)
    expect(loadModels).toHaveBeenLastCalledWith('codex', true)
    const update = async (detail: Partial<RemoteBridgeSettings>) => {
      await act(async () => { window.dispatchEvent(new CustomEvent(HARNESS_SETTINGS_CHANGED, { detail })) })
    }
    await update({ modelAvailability: { codex: { 'codex-native-model': false } } })
    expect(document.body.querySelector('button[title="codex-native-model"]')).toBeNull()
    expect(document.body.querySelector('button[title="codex-no-reasoning"]')).not.toBeNull()
    expect(trigger.textContent).toContain('codex native model')
    await update({ disabled: { codex: true } })
    expect(document.body.querySelector('button[title="codex-no-reasoning"]')).toBeNull()
    expect(trigger.textContent).toContain('codex native model')
    expect(props.command).not.toHaveBeenCalled()
    await update({ disabled: { codex: false }, modelAvailability: { codex: { 'codex-native-model': true } } })
    expect(document.body.querySelector('button[title="codex-native-model"]')).not.toBeNull()
  })

  it('previews the hovered effort without moving or committing the slider', async () => {
    const modelState = { groups: [], status: 'ready', failures: [] }
    const command = vi.fn(async () => true)
    const props = {
      locked: false, sessionId: 'session-1',
      useProjection: () => ({
        selected: { harness: 'codex', mode: 'default', model: 'codex-native-model', effort: 'budget-1' },
        providers: [{ id: 'codex', name: 'Codex', transport: 'managed-cli', models: [] }],
      }),
      directory: { store: { getSnapshot: () => modelState, subscribe: () => () => {} }, load: async () => modelState },
      command, loadModels, modelEfforts: {}, t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    await act(async () => { root.render(createElement(HarnessSelector, props)) })
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    const slider = document.body.querySelector<HTMLInputElement>('input[type="range"]')!
    const track = slider.parentElement!
    const label = track.previousElementSibling!
    const ticks = [...track.querySelectorAll('[data-preview]')]
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 76, 22))

    await act(async () => { Simulate.pointerMove(track, { pointerType: 'mouse', buttons: 0, clientX: 169.5 }) })
    expect(label.textContent).toBe('大预算')
    expect(ticks.map(tick => tick.getAttribute('data-preview'))).toEqual(['false', 'true'])
    expect(ticks.map(tick => tick.getAttribute('data-on'))).toEqual(['true', 'false'])
    expect(slider.value).toBe('0')
    expect(slider.getAttribute('aria-valuetext')).toBe('小预算')
    expect(command).not.toHaveBeenCalled()

    await act(async () => { Simulate.pointerLeave(track) })
    await act(async () => { Simulate.pointerMove(track, { pointerType: 'touch', buttons: 0, clientX: 169.5 }) })
    expect(label.textContent).toBe('小预算')
    expect(track.querySelector('[data-preview="true"]')).toBeNull()
    expect(command).not.toHaveBeenCalled()

    await act(async () => { Simulate.pointerDown(slider) })
    await change(slider, '1')
    await act(async () => { Simulate.pointerUp(slider) })
    expect(command).toHaveBeenCalledExactlyOnceWith('/harness codex codex-native-model budget-8')
  })

  it.each([true, false])('keeps the restored picker usable while background refresh is pending (success: %s)', async success => {
    const modelState = { groups: [], status: 'ready', failures: [] }
    let finish!: (value: FederatedModelsResult) => void
    const refresh = new Promise<FederatedModelsResult>(resolve => { finish = resolve })
    const saved = [{ id: 'saved-model', name: 'Saved model' }]
    const fresh = [{ id: 'fresh-model', name: 'Fresh model' }]
    const loader = vi.fn(async (_harness: string, mode: ModelCatalogRefresh): Promise<FederatedModelsResult> => {
      if (mode === 'if-stale') return refresh
      return { ok: true, models: saved, needsRefresh: true }
    })
    const props = {
      locked: false, sessionId: 'session-1',
      useProjection: () => ({ selected: { harness: 'codex', mode: 'default' }, providers: [
        { id: 'codex', name: 'Codex', transport: 'managed-cli', models: [] },
      ] }),
      directory: { store: { getSnapshot: () => modelState, subscribe: () => () => {} }, load: async () => modelState },
      command: vi.fn(async () => true), loadModels: loader, modelEfforts: {},
      t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    await act(async () => { root.render(createElement(HarnessSelector, props)) })
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    const row = (id: string) => document.body.querySelector<HTMLButtonElement>(`button[title="${id}"]`)
    const refreshButton = document.body.querySelector<HTMLButtonElement>(`button[aria-label="${zh['menu.refresh']}"]`)
    expect(loader.mock.calls).toEqual([['codex', false], ['codex', 'if-stale']])
    expect(row('saved-model')?.disabled).toBe(false)
    expect(refreshButton?.disabled).toBe(false)
    expect(document.body.textContent).not.toContain(zh['catalog.loading'])
    await act(async () => finish(success ? { ok: true, models: fresh } : { ok: false, error: 'background failure' }))
    expect(row('fresh-model') !== null).toBe(success)
    expect(row('saved-model') !== null).toBe(!success)
    expect(document.body.textContent).not.toContain('background failure')
  })

  it('selects an enabled Antigravity level when a legacy variant is hidden', async () => {
    settings = { dshRemoteMode: 'native', disabled: { antigravity: false }, modelAvailability: {
      antigravity: { 'fixture-a-high': false },
    } }
    const modelState = { groups: [], status: 'ready', failures: [] }
    const props = {
      locked: false, sessionId: 'session-1',
      useProjection: () => ({ selected: { harness: 'antigravity', mode: 'default', model: 'fixture-a' }, providers: [
        { id: 'antigravity', name: 'Antigravity', transport: 'managed-cli', models: [] },
      ] }),
      directory: { store: { getSnapshot: () => modelState, subscribe: () => () => {} }, load: async () => modelState },
      command: vi.fn(async () => true),
      loadModels: vi.fn(async () => ({ ok: true, models: [{
        id: 'fixture-a', name: 'Fixture A',
        reasoningEfforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
        reasoningModelAliases: [{ id: 'fixture-a-low', effort: 'low' }, { id: 'fixture-a-high', effort: 'high' }],
      }] })),
      modelEfforts: {}, t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    await act(async () => { root.render(createElement(HarnessSelector, props)) })
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    const model = document.body.querySelector<HTMLButtonElement>('button[title="fixture-a"]')
    expect(model).not.toBeNull()
    await click(model!)
    expect(props.command).toHaveBeenCalledWith('/harness antigravity fixture-a low')
  })

  it('shows Codex version only after a check and keeps usable models when refreshing them fails', async () => {
    await render()
    expect(container.textContent).not.toContain('/host/bin/codex')
    await openHarness('Codex')
    expect(container.textContent).toContain('/host/bin/codex')
    expect(container.textContent).not.toContain('0.123.4')
    const select = find<HTMLSelectElement>('#federated-default-codex')
    expect(select.options[0]?.label).toContain('配置默认: gpt-5.6-luna')
    failModels = true
    await click(find<HTMLButtonElement>('[aria-label="Codex 检测并刷新"]'))
    expect(loadRuntime).toHaveBeenLastCalledWith('codex', true)
    expect(loadModels).toHaveBeenLastCalledWith('codex', true)
    expect(container.textContent).toContain('0.123.4')
    expect([...select.options].map(option => option.value)).toContain('codex-native-model')
    expect(container.textContent).toContain('模型目录暂不可用')
  })

  it.each(['Antigravity', 'Cursor', 'Grok CLI', 'GitHub Copilot', 'OpenCode'])('offers %s as a settings opt-in', async name => {
    await render()
    const toggle = find<HTMLInputElement>(`input[aria-label="${name}"]`)
    expect(toggle.checked).toBe(false)
    expect(toggle.disabled).toBe(false)
    await click(toggle)
    expect(toggle.checked).toBe(true)
  })

  it('enables an ACP product and saves a model ID without a catalog', async () => {
    policyOverrides.opencode = { profileEnabled: true, enabledAtLoad: true, registered: true }
    failModels = true
    settings = { dshRemoteMode: 'native', disabled: { opencode: true } }
    await render()
    expect(loadModels).not.toHaveBeenCalled()
    await openHarness('OpenCode')
    expect(container.textContent).toContain('不受 DSH 文件和网络沙箱限制')
    expect(container.textContent).toContain('原生审批请求由 DSH 处理')
    await click(find<HTMLInputElement>('input[aria-label="OpenCode"]'))
    expect(patches).toContainEqual({ disabled: { opencode: false } })
    await fill(find<HTMLInputElement>('#federated-default-opencode'), ' fixture/selected ')
    expect(patches).toContainEqual({ defaults: { opencode: { model: 'fixture/selected' } } })
  })

  it('keeps the configured model when the catalog read fails and reloads it on retry', async () => {
    settings = { dshRemoteMode: 'native', defaults: { codex: { model: 'configured-custom' } } }
    failModels = true
    await render()
    await openHarness('Codex')
    const select = find<HTMLSelectElement>('#federated-default-codex')
    expect([...select.options].map(option => option.value)).toEqual(['', 'configured-custom'])
    expect(select.value).toBe('configured-custom')
    failModels = false
    await click(find<HTMLButtonElement>('[aria-label="Codex 检测并刷新"]'))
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
    const topTabs = [...container.querySelectorAll('[role="tablist"]')][0]?.querySelectorAll('[role="tab"]')
    expect([...topTabs ?? []].map(item => item.querySelectorAll('[aria-hidden="true"] svg').length)).toEqual([1, 1, 1, 1, 1])
    const first = find<HTMLButtonElement>('[role="tab"]')
    await act(async () => { Simulate.keyDown(first, { key: 'ArrowRight' }) })
    expect(document.activeElement?.textContent).toBe('提示词')
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('提示词')
    await tab('交接与工具')
    const selected = find<HTMLButtonElement>('[role="tab"][aria-selected="true"]')
    const panel = find<HTMLElement>(`[id="${selected.getAttribute('aria-controls') ?? ''}"]`)
    await click([...panel.querySelectorAll<HTMLButtonElement>('button')]
      .find(item => item.textContent === '查看始终可用的工具')!)
    expect(panel.querySelector('[title="dsh_tool_present"]')?.textContent).toBe('交付文件')
    expect(panel.querySelector('[title="dsh_skill_read"] svg')).not.toBeNull()
    expect(panel.textContent).not.toContain('dsh_tool_present')
    expect(panel.textContent).not.toMatch(/remote_exec|remote_read_file|远程工作区工具|远程工具模式/)
    expect(catalogReads).toBe(1)
  })

  it('finds and shares a single built-in web tool by name', async () => {
    await render()
    await tab('交接与工具')
    await change(find<HTMLInputElement>('input[type="search"]'), 'web_s')
    expect(container.querySelector('input[aria-label="web_fetch"]')).toBeNull()
    const search = find<HTMLInputElement>('input[aria-label="web_search"]')
    expect(search.checked).toBe(false)
    await click(search)
    expect(patches).toEqual([{ sharedTools: { web_search: true } }])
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
    expect(panel.querySelector('[title="dsh_tool_spawn_team_member"]')?.textContent).toBe('启动团队成员')
    expect(panel.querySelector('[title="dsh_tool_get_team_member_output"]')?.textContent).toBe('读取成员输出')
    expect(panel.querySelector('[title="dsh_tool_interrupt_team_member"]')?.textContent).toBe('中断团队成员')
    expect(panel.querySelector('[title="dsh_tool_send_message"]')?.textContent).toBe('发送团队消息')
    expect(panel.querySelector('input[aria-label="spawn_team_member"]')).toBeNull()
    expect(panel.querySelector('input[aria-label="send_message"]')).toBeNull()
    expect(patches).toEqual([])
  })

  it('selects and clears every tool the current search shows', async () => {
    await render()
    await tab('交接与工具')
    const catalog = find<HTMLElement>(`section[aria-label="${zh['handoff.tools.catalogTitle']}"]`)
    const search = find<HTMLInputElement>('input[type="search"]')
    expect(catalog.contains(search)).toBe(true)
    await change(search, 'Matching item')
    expect(catalog.querySelector('input[aria-label="example"]')).not.toBeNull()
    const action = (text: string): HTMLButtonElement => {
      const button = [...catalog.querySelectorAll<HTMLButtonElement>('button')]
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
