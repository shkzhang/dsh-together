import type { NativeQuota } from '../src/native-quota.ts'
// @vitest-environment jsdom
import { CLI_INSTALL_ROUTE } from '../src/cli-install-contract.ts'
import { act, createElement } from 'react'
import type { ChangeEvent, KeyboardEvent, ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTO_APPROVE_SETTINGS_ROUTE, BRIDGE_SETTINGS_ROUTE, SHARED_TOOLS_CATALOG_ROUTE } from '../src/invocations.ts'
import { DEFAULT_SYSTEM_PROMPT } from '../src/system-prompts.ts'
import type { RemoteBridgeSettings } from '../src/remote-bridge.ts'
import { HarnessSelector, type HarnessSelectorProps } from '../src/client/HarnessSelector.tsx'
import type { HarnessQuotaLoader } from '../src/client/HarnessQuota.tsx'
import { HarnessSettingsPage } from '../src/client/HarnessSettingsPage.tsx'
import type { HarnessModelLoader, HarnessRuntimeLoader } from '../src/client/HarnessManagePanel.tsx'
import type { FederatedModelsResult, FederatedRuntimeStatus, ModelCatalogRefresh } from '../src/invocations.ts'
import type { ExternalHarnessId } from '../src/contracts.ts'
import type { DshModelCatalogLoader } from '../src/client/TeamMembersPanel.tsx'
import { createNativeCatalogEvents } from '../src/client/model-catalog-events.ts'
import { HARNESS_SETTINGS_CHANGED } from '../src/client/settingsState.ts'
import { EXTERNAL_HARNESS_IDS, HARNESS_IDS } from '../src/harness-ids.ts'
import { mergeAppearance } from '../src/appearance.ts'
import { mergeModelAvailability } from '../src/selection-availability.ts'
import { zh } from '../src/client/locales.ts'
import { MODEL_INSIGHTS_ROUTE } from '../src/model-insights.ts'
import publicSnapshot from '../src/data/model-insights-v1.json'

interface TabItem {
  readonly value: string
  readonly label: ReactNode
  readonly id: string
  readonly panelId: string
}

vi.mock('../src/client/icons/codex.svg', () => vi.importActual('../src/client/icons/codex.svg?raw'))

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const { createElement } = await import('react')
  const { Button } = await import('../../../packages/client/ui-primitives/src/Button.tsx')
  const { HoverCard } = await import('../../../packages/client/ui-primitives/src/HoverCard.tsx')
  return {
    Button,
    HoverCard,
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
    IconLinkOutlineRegular: () => createElement('svg'),
    LinkIconRegular: () => createElement('svg'),
    StateDot: () => createElement('span'),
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
  const loadModels = vi.fn<HarnessModelLoader>(async (harness: string) => failModels
    ? { ok: false, error: 'offline catalog failure' }
    : { ok: true, models: [{ id: `${harness}-native-model`, name: `${harness} native model`,
      reasoningEfforts: [{ id: 'budget-1', name: '小预算' }, { id: 'budget-8', name: '大预算' }], defaultReasoningEffort: 'budget-1' },
    { id: `${harness}-no-reasoning`, name: '无可选推理档位' }] })
  const readQuota = vi.fn<HarnessQuotaLoader>(async () => ({ status: 'unsupported' }))
  const loadRuntime = vi.fn<HarnessRuntimeLoader>(async (id, probe) => policyOverrides[id] ?? {
    profileEnabled: true, enabledAtLoad: true, registered: true,
    ...(id === 'codex' ? { profileModel: 'gpt-5.6-luna', runtimePathEditable: true, runtime: {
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
    readQuota.mockReset().mockResolvedValue({ status: 'unsupported' })
    loadDshModels.mockClear()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === BRIDGE_SETTINGS_ROUTE) {
        if (init?.method !== 'POST') return Response.json(failLoad ? {} : { settings, teamRevision }, { status: failLoad ? 500 : 200 })
        const { expectedTeamRevision, ...patch } = JSON.parse(String(init.body)) as Partial<RemoteBridgeSettings> & { expectedTeamRevision?: string }
        if (patch.team && expectedTeamRevision !== teamRevision) return Response.json({}, { status: 409 })
        patches.push(patch)
        if (failSave) return Response.json({}, { status: 500 })
        const modelAvailability = mergeModelAvailability(settings.modelAvailability, patch.modelAvailability)
        const runtimePaths = patch.runtimePaths === undefined ? settings.runtimePaths : Object.fromEntries(
          Object.entries({ ...settings.runtimePaths, ...patch.runtimePaths }).filter(([, path]) => path !== ''),
        )
        settings = { ...settings, ...patch,
          ...(runtimePaths === undefined ? {} : { runtimePaths }),
          ...(modelAvailability === undefined ? {} : { modelAvailability }),
          appearance: mergeAppearance(settings.appearance, patch.appearance) ?? {},
          systemPromptAppend: { ...settings.systemPromptAppend, ...patch.systemPromptAppend },
          harnessSystemPrompts: { ...settings.harnessSystemPrompts, ...patch.harnessSystemPrompts },
        }
        if (patch.team) teamRevision += '-next'
        return Response.json({ ...settings, ...(patch.team ? { teamRevision } : {}) })
      }
      if (url === MODEL_INSIGHTS_ROUTE) return Response.json(publicSnapshot)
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

  async function render(catalogs: Pick<Parameters<typeof HarnessSettingsPage>[0], 'subscribeReviewCatalog' | 'subscribeNativeCatalog'> = {}) {
    await act(async () => { root.render(createElement(HarnessSettingsPage, {
      t: (key: string) => zh[key as keyof typeof zh] ?? key, loadModels, loadQuota: readQuota, loadRuntime, loadDshModels, ...catalogs,
    })) })
  }

  it('previews and persists the general appearance choices together', async () => {
    await render()
    const panel = find<HTMLElement>(`[aria-label="${zh['appearance.title']}"]`)
    const option = (key: keyof typeof zh) => [...panel.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.getAttribute('aria-label') === zh[key])!
    const toggle = panel.querySelector<HTMLInputElement>('input[type=checkbox]')!
    expect(toggle.checked).toBe(true)
    expect(option('appearance.sector').getAttribute('aria-pressed')).toBe('true')
    expect(panel.querySelectorAll('[data-preview-layout]')).toHaveLength(2)
    expect(panel.querySelectorAll('[data-run-animation]')).toHaveLength(3)
    await click(toggle)
    await click(option('appearance.bar'))
    await click(option('appearance.sidebar'))
    await click(option('appearance.spin'))
    expect(settings.appearance).toEqual({ showQuota: false, quotaStyle: 'bar', pickerLayout: 'sidebar', runAnimation: 'spin' })
    expect(option('appearance.spin').getAttribute('aria-pressed')).toBe('true')
    expect(option('insight.layout.columns').getAttribute('aria-pressed')).toBe('true')
    expect(panel.querySelectorAll(`[aria-label="${zh['appearance.modelInsightLayout']}"] button svg`)).toHaveLength(3)
    await click(option('insight.layout.table'))
    expect(settings.appearance?.modelInsightLayout).toBe('table')
    await click(panel.querySelector<HTMLInputElement>(`[aria-label="${zh['appearance.showModelInsights']}"]`)!)
    expect(settings.appearance?.showModelInsights).toBe(false)
    expect(option('insight.layout.table').disabled).toBe(true)
  })

  it('opens General with the engine configuration heading above appearance controls', async () => {
    await render()
    const general = find<HTMLElement>('[id$="-general-panel"]')
    expect(general.firstElementChild?.querySelector('h3')?.textContent).toBe(zh['manage.heading'])
    expect(general.children[1]?.getAttribute('aria-label')).toBe(zh['appearance.title'])
  })

  it('shows available native quotas on collapsed engine rows without waiting for other adapters', async () => {
    settings.appearance = { quotaStyle: 'bar' }
    const now = Date.UTC(2026, 10, 29, 8)
    const windows = [{ minutes: 300, usedPercent: 28, resetsAt: now + 60_000 }]
    let finishCodex!: (value: NativeQuota) => void
    const waiting = new Promise<NativeQuota>(resolve => { finishCodex = resolve })
    let zcodeReads = 0
    policyOverrides.cursor = { profileEnabled: true, enabledAtLoad: true, registered: false }
    policyOverrides.opencode = { profileEnabled: true, enabledAtLoad: true, registered: true, runtime: { status: 'unavailable' } }
    readQuota.mockImplementation(async id => {
      if (id === 'codex') return waiting
      if (id === 'claude') return { status: 'ready', observedAt: now, windows: [], prepaidUsd: 8.5 }
      if (id === 'zcode') return ++zcodeReads === 1 ? { status: 'not-loaded' } : { status: 'ready', observedAt: now, windows }
      if (id === 'antigravity') throw new Error('offline quota transport')
      return { status: 'unavailable' }
    })
    await render()
    const card = (id: typeof HARNESS_IDS[number]) =>
      find<HTMLElement>(`[role="group"][aria-label="${zh[`harness.${id}`]}"]`)
    const quota = (id: typeof HARNESS_IDS[number]) => card(id).querySelector<HTMLElement>('[data-quota-style]')
    expect(quota('zcode')?.dataset.quotaStyle).toBe('bar')
    expect(quota('zcode')?.querySelectorAll('[data-quota-graphic="bar"]')).toHaveLength(1)
    expect(quota('claude')?.textContent).toMatch(/8\.50/u)
    expect(quota('codex')).toBeNull()
    expect(loadModels.mock.calls).toEqual([['zcode', 'if-stale']])
    expect(readQuota).not.toHaveBeenCalledWith('dsh')
    expect(readQuota).not.toHaveBeenCalledWith('cursor')
    expect(readQuota).not.toHaveBeenCalledWith('opencode')
    await act(async () => finishCodex({ status: 'ready', observedAt: now, windows }))
    expect(quota('codex')?.textContent).toBe('5h')
    expect(quota('antigravity')).toBeNull()
    expect(quota('copilot')).toBeNull()
    expect(card('codex').querySelector('[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false')
    const appearance = find<HTMLElement>(`[aria-label="${zh['appearance.title']}"]`)
    await click(appearance.querySelector<HTMLButtonElement>(`button[aria-label="${zh['appearance.sector']}"]`)!)
    expect(quota('codex')?.dataset.quotaStyle).toBe('sector')
    const reads = readQuota.mock.calls.length
    await click(appearance.querySelector<HTMLInputElement>('input[type=checkbox]')!)
    expect(container.querySelector('[data-quota-style]')).toBeNull()
    expect(readQuota).toHaveBeenCalledTimes(reads)
  })

  it('updates an engine quota when the runtime check refreshes its catalog', async () => {
    const quota = (usedPercent: number): NativeQuota => ({
      status: 'ready', observedAt: Date.UTC(2026, 10, 29, 8), windows: [{ minutes: 300, usedPercent }],
    })
    readQuota.mockImplementation(async id => id === 'codex' ? quota(15) : { status: 'unsupported' })
    await render()
    const name = zh['harness.codex']
    const card = find<HTMLElement>(`[role="group"][aria-label="${name}"]`)
    const tone = () => card.querySelector('[data-quota-tone]')?.getAttribute('data-quota-tone')
    expect(tone()).toBe('normal')
    await click(card.querySelector<HTMLButtonElement>('button[aria-expanded]')!)
    readQuota.mockImplementation(async id => id === 'codex' ? quota(90) : { status: 'unsupported' })
    await click(card.querySelector<HTMLButtonElement>(`button[aria-label="${name} ${zh['manage.check']}"]`)!)
    expect(loadModels).toHaveBeenLastCalledWith('codex', true)
    expect(tone()).toBe('critical')
  })

  it('does not query quotas when their global display is turned off', async () => {
    settings.appearance = { showQuota: false }
    await render()
    expect(readQuota).not.toHaveBeenCalled()
    expect(loadModels).not.toHaveBeenCalled()
  })

  it('saves card drag and keyboard order for both model picker layouts', async () => {
    await render()
    const heading = find<HTMLElement>('[id$="-general-panel"] h3')
    const card = (id: typeof HARNESS_IDS[number]) => find<HTMLElement>(`[role="group"][aria-label="${zh[`harness.${id}`]}"]`)
    const handle = (id: typeof HARNESS_IDS[number]) => card(id).querySelector<HTMLButtonElement>('button[draggable]')!
    const cardOrder = () => [...heading.parentElement!.querySelectorAll(':scope > [role="group"]')]
      .map(el => el.getAttribute('aria-label'))
    expect(cardOrder()).toEqual(HARNESS_IDS.map(id => zh[`harness.${id}`]))
    const event = { clientY: -1, dataTransfer: { setData: vi.fn(), effectAllowed: 'none', dropEffect: 'none' } }
    await act(async () => {
      Simulate.dragStart(handle('zcode'), event)
      Simulate.dragOver(card('dsh'), event)
    })
    expect(card('dsh').getAttribute('data-reorder-drop')).toBe('before')
    await act(async () => { Simulate.drop(card('dsh'), event) })
    const expected: (typeof HARNESS_IDS)[number][] = ['zcode', ...HARNESS_IDS.filter(id => id !== 'zcode')]
    expect(patches).toEqual([{ appearance: { harnessOrder: expected } }])
    expect(card('dsh').hasAttribute('data-reorder-drop')).toBe(false)
    expect(card('zcode').querySelector('[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false')

    await act(async () => { Simulate.keyDown(handle('opencode'), { key: 'ArrowUp' }) })
    const afterKeyboard = [...expected]
    const index = afterKeyboard.indexOf('opencode')
    afterKeyboard.splice(index - 1, 2, 'opencode', 'copilot')
    expect(settings.appearance?.harnessOrder).toEqual(afterKeyboard)
    expect(cardOrder()).toEqual(afterKeyboard.map(id => zh[`harness.${id}`]))

    failSave = true
    await act(async () => { Simulate.keyDown(handle('dsh'), { key: 'ArrowDown' }) })
    expect(cardOrder()).toEqual(afterKeyboard.map(id => zh[`harness.${id}`]))
    failSave = false

    const modelState = { groups: [], status: 'ready', failures: [] }
    const props = {
      locked: false, sessionId: 'session-1',
      useProjection: () => ({
        selected: { harness: 'codex', mode: 'default', model: 'codex-native-model' },
        providers: ['codex', 'zcode', 'opencode'].map(id => ({ id, name: id, transport: 'managed-cli', models: [] })),
      }),
      directory: { store: { getSnapshot: () => modelState, subscribe: () => () => {} }, load: async () => modelState },
      command: vi.fn(async () => true), loadModels, modelEfforts: {}, t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    await act(async () => { root.render(createElement(HarnessSelector, props)) })
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    const tabOrder = () => [...document.body.querySelectorAll('[role="dialog"] [role="tab"]')]
      .map(tab => tab.getAttribute('aria-label'))
    expect(tabOrder()).toEqual([zh['harness.zcode'], zh['harness.dsh'], zh['harness.codex']])
    await act(async () => { window.dispatchEvent(new CustomEvent(HARNESS_SETTINGS_CHANGED, { detail: {
      appearance: { pickerLayout: 'sidebar', harnessOrder: ['codex', 'opencode', 'zcode', 'dsh'] },
      disabled: { opencode: false },
    } })) })
    expect(tabOrder()).toEqual([zh['harness.codex'], zh['harness.opencode'], zh['harness.zcode'], zh['harness.dsh']])
    expect(props.command).not.toHaveBeenCalled()
  })

  it('reorders models separately per Harness and uses the saved order in both picker layouts', async () => {
    settings = {
      ...settings, appearance: { modelOrder: { codex: ['absent-model'], opencode: ['opencode-no-reasoning'] } },
      modelAvailability: { codex: { 'gpt-5.6-luna': false } },
    }
    await render()
    const openCard = (id: typeof HARNESS_IDS[number]) => click(find<HTMLButtonElement>(`button[aria-expanded][aria-label="${zh[`harness.${id}`]}"]`))
    const handle = (name: string) => find<HTMLButtonElement>(`button[draggable][aria-label="${zh['manage.reorder'].replace('{name}', name)}"]`)
    const native = 'codex native model'
    const other = '无可选推理档位'
    await openCard('codex')
    const target = handle(native).parentElement!.parentElement!
    const otherCard = find<HTMLElement>(`[role="group"][aria-label="${zh['harness.dsh']}"]`)
    const event = { clientY: -1, dataTransfer: { setData: vi.fn(), effectAllowed: 'none', dropEffect: 'none' } }
    await act(async () => {
      Simulate.dragStart(handle(other), event)
      Simulate.dragOver(otherCard, event)
      Simulate.dragOver(target, event)
    })
    expect(otherCard.hasAttribute('data-reorder-drop')).toBe(false)
    expect(target.getAttribute('data-reorder-drop')).toBe('before')
    await act(async () => { Simulate.drop(target, event) })
    const codex = ['codex-no-reasoning', 'codex-native-model', 'gpt-5.6-luna', 'absent-model']
    expect(patches).toEqual([{ appearance: { modelOrder: { codex } } }])
    expect(target.hasAttribute('data-reorder-drop')).toBe(false)
    const comesBefore = (first: string, second: string) => Boolean(handle(first).compareDocumentPosition(handle(second)) & Node.DOCUMENT_POSITION_FOLLOWING)
    expect(comesBefore(other, native)).toBe(true)
    failSave = true
    await act(async () => { Simulate.keyDown(handle(other), { key: 'ArrowDown' }) })
    expect(comesBefore(other, native)).toBe(true)
    failSave = false
    await openCard('dsh')
    await act(async () => { Simulate.keyDown(handle('Other model'), { key: 'ArrowUp' }) })
    expect(comesBefore('Other model', 'Flash')).toBe(true)
    expect(settings.appearance?.modelOrder).toEqual({ codex, opencode: ['opencode-no-reasoning'], dsh: ['other-model', 'deepseek-v4.1-flash'] })

    const directory = { groups: [], status: 'ready', failures: [] }
    const props = {
      locked: false, sessionId: 'session-1',
      useProjection: () => ({ selected: { harness: 'codex', mode: 'default' }, providers: [{ id: 'codex', name: 'Codex', transport: 'managed-cli', models: [] }] }),
      directory: { store: { getSnapshot: () => directory, subscribe: () => () => {} }, load: async () => directory },
      command: vi.fn(async () => true), loadModels, modelEfforts: {}, t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    await act(async () => { root.render(createElement(HarnessSelector, props)) })
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    const expectPickerOrder = () => {
      const buttons = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button[data-model-id^="codex-"]')]
      expect(buttons.map(button => button.dataset.modelId)).toEqual(codex.slice(0, 2))
      expect(buttons[1]?.closest('[data-active]')?.getAttribute('data-active')).toBe('true')
      expect(document.body.querySelector('[role="dialog"] button[data-model-id="gpt-5.6-luna"]')).toBeNull()
    }
    expectPickerOrder()
    await act(async () => { window.dispatchEvent(new CustomEvent(HARNESS_SETTINGS_CHANGED, { detail: {
      ...settings, appearance: { ...settings.appearance, pickerLayout: 'sidebar' },
    } })) })
    expectPickerOrder()
    expect(props.command).not.toHaveBeenCalled()
  })

  it('saves instruction debugging from the last row of General only', async () => {
    await render()
    const general = find<HTMLElement>('[id$="-general-panel"]')
    const toggle = find<HTMLInputElement>(`[aria-label="${zh['settings.debug.title']}"]`)
    expect(general.lastElementChild?.contains(toggle)).toBe(true)
    expect(find<HTMLElement>('[id$="-prompts-panel"]').contains(toggle)).toBe(false)
    expect(toggle.checked).toBe(false)
    await click(toggle)
    expect(settings.debugOutgoingInstructions).toBe(true)
  })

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

  it('applies native catalog updates in place and disables the missing saved model without saving', async () => {
    const events = createNativeCatalogEvents()
    settings.team = { allowSubagents: false, members: [{ id: 'review', name: '专家', harness: 'antigravity',
      model: 'antigravity-native-model', description: '复杂任务', instructions: '' }] }
    await render({ subscribeNativeCatalog: events.subscribe })
    await tab('团队成员')
    await openMember()
    const model = find<HTMLSelectElement>('[id$="-team-panel"] [aria-label="模型"]')
    expect(model.selectedOptions[0]?.disabled).toBe(false)
    await act(async () => { events.publish({ harness: 'antigravity', result: { ok: true, source: 'native', models: [
      { id: 'replacement', name: 'Replacement' },
    ] } }) })
    expect(model.value).toBe('antigravity-native-model')
    expect(model.selectedOptions[0]?.disabled).toBe(true)
    expect(model.selectedOptions[0]?.textContent).toContain(zh['team.modelUnavailable'])
    expect(model.textContent).toContain('Replacement')
    expect(patches).toEqual([])
  })

  it('reloads DSH model options when the host reports a directory change', async () => {
    let notify: (() => void) | undefined
    settings.team = { allowSubagents: false, members: [{ id: 'dsh', name: '专家', harness: 'dsh', provider: 'deepseek',
      model: 'deepseek-v4.1-flash', description: '复杂任务', instructions: '' }] }
    await render({ subscribeReviewCatalog: listener => { notify = listener; return () => { notify = undefined } } })
    await tab('团队成员')
    await openMember()
    const model = find<HTMLSelectElement>('[id$="-team-panel"] [aria-label="模型"]')
    const prior = await loadDshModels.mock.results[0]!.value
    loadDshModels.mockResolvedValueOnce({ ...prior, groups: prior.groups.map(group => group.id === 'deepseek'
      ? { ...group, models: [...group.models, { id: 'new-model', name: 'New model' }] } : group) })
    await act(async () => { notify?.() })
    expect(model.querySelector('option[value="new-model"]')).not.toBeNull()
    expect(model.value).toBe('deepseek-v4.1-flash')
    expect(patches).toEqual([])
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

  it('keeps saving complete members while a new member is still incomplete', async () => {
    settings.team = { allowSubagents: false, members: [{ id: 'review', name: '专家', harness: 'codex', model: 'codex-native-model', description: '复杂任务', instructions: '' }] }
    await render()
    await tab('团队成员')
    const panel = find<HTMLElement>('[id$="-team-panel"]')
    await click([...panel.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.includes(zh['team.add']))!)
    expect(panel.textContent).toContain(zh['team.incompleteHint'])
    expect(settings.team?.members.map(member => member.id)).toEqual(['review'])
    await openMember()
    await change(panel.querySelector<HTMLSelectElement>('[id$="-effort"]')!, 'budget-8')
    expect(settings.team?.members).toEqual([expect.objectContaining({ id: 'review', effort: 'budget-8' })])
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
    expect(modelRow.querySelector('[title]:not(button[draggable])')).toBeNull()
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
    expect(document.body.querySelector('button[data-model-id="codex-native-model"]')).not.toBeNull()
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
    expect(document.body.querySelector('button[data-model-id="codex-native-model"]')).toBeNull()
    expect(document.body.querySelector('button[data-model-id="codex-no-reasoning"]')).not.toBeNull()
    expect(trigger.textContent).toContain('codex native model')
    await update({ disabled: { codex: true } })
    expect(document.body.querySelector('button[data-model-id="codex-no-reasoning"]')).toBeNull()
    expect(trigger.textContent).toContain('codex native model')
    expect(props.command).not.toHaveBeenCalled()
    await update({ disabled: { codex: false }, modelAvailability: { codex: { 'codex-native-model': true } } })
    expect(document.body.querySelector('button[data-model-id="codex-native-model"]')).not.toBeNull()
  })

  it('keeps provider names and routes separate when two DSH providers share a model id', async () => {
    const duplicate = { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' }
    const modelState = { groups: [
      { id: 'deepseek', name: 'DeepSeek', models: [duplicate] },
      { id: 'sub2api', name: 'sub2api', models: [duplicate] },
    ], status: 'ready', failures: [], current: { provider: 'deepseek', model: duplicate.id } }
    const select = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const props = {
      locked: false, sessionId: 'provider-labels',
      useProjection: () => ({ selected: { harness: 'dsh', mode: 'default' }, providers: [] }),
      directory: { store: { getSnapshot: () => modelState, subscribe: () => () => {} }, load: async () => modelState, select },
      command: vi.fn(async () => true), loadModels, modelEfforts: {},
      t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    await act(async () => { root.render(createElement(HarnessSelector, props)) })
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    const rows = [...document.body.querySelectorAll<HTMLButtonElement>(`button[data-model-id="${duplicate.id}"]`)]
    expect(rows.map(row => row.lastElementChild?.textContent)).toEqual([duplicate.name + 'DeepSeek', duplicate.name + 'sub2api'])
    expect(rows.map(row => row.parentElement?.dataset.active)).toEqual(['true', 'false'])
    await click(rows[1]!)
    expect(select).toHaveBeenCalledExactlyOnceWith({ provider: 'sub2api', model: duplicate.id })
  })

  it.each(['stacked', 'sidebar'] as const)('previews the hovered effort without committing in the %s layout', async pickerLayout => {
    settings.appearance = { pickerLayout }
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

  it('previews a model on hover beside the picker, switches leaderboards and never consumes the selection', async () => {
    const flash = 'deepseek-v4.1-flash'
    const plus = 'qwen3.6-plus'
    const max = 'qwen3.7-max'
    const modelState = { groups: [{ id: 'deepseek', name: 'DeepSeek', models: [
      { id: flash, name: 'DeepSeek V4.1 Flash' }, { id: plus, name: 'Qwen3.6 Plus' }, { id: max, name: 'Qwen3.7 Max' },
    ] }], status: 'ready', failures: [], current: { provider: 'deepseek', model: flash } }
    const select = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const props = {
      locked: false, sessionId: 'model-insight',
      useProjection: () => ({ selected: { harness: 'dsh', mode: 'default' }, providers: [] }),
      directory: { store: { getSnapshot: () => modelState, subscribe: () => () => {} }, load: async () => modelState, select },
      command: vi.fn(async () => true), loadModels, modelEfforts: {},
      t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    window.localStorage.removeItem('dsh-together.model-insight-metric')
    await act(async () => { root.render(createElement(HarnessSelector, props)) })
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    const menu = document.body.querySelector<HTMLElement>('[data-picker-layout]')!
    const menuBounds = vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue(new DOMRect(184, 312, 310, 245))
    const button = (id: string) => menu.querySelector<HTMLButtonElement>(`[data-model-id="${id}"]`)!
    const row = (id: string) => button(id).parentElement!
    expect(button(flash).title).toBe('')
    const card = () => document.querySelector<HTMLElement>('[data-model-insight]')
    const enter = async (id: string, pointerType = 'mouse') =>
      act(async () => { Simulate.pointerEnter(row(id), { pointerType, buttons: 0 }) })
    const tick = async (ms: number) => act(async () => { vi.advanceTimersByTime(ms) })
    const move = async (x: number, y: number) =>
      act(async () => { document.dispatchEvent(new MouseEvent('pointermove', { clientX: x, clientY: y })) })
    const metricTab = (metric: string) => card()!.querySelector<HTMLButtonElement>(`[data-metric="${metric}"]`)!
    const viewport = window.innerWidth
    vi.useFakeTimers()
    try {
      await enter(flash, 'touch')
      expect(card()).toBeNull()
      await enter(flash)
      expect(card()?.parentElement).toBe(document.body)
      expect(card()?.dataset.placement).toBe('right')
      expect(card()?.style.left).toBe('502px')
      expect(card()?.style.width).toBe('400px')
      expect(card()?.style.bottom).toBe(`${window.innerHeight - 557}px`)
      expect(card()?.textContent).toContain('深度求索')
      expect(card()?.textContent).toContain('适合高效对话')
      expect(card()?.textContent).not.toMatch(/Models\.dev|Epoch AI|Arena/u)
      expect(metricTab('epoch-eci').getAttribute('aria-selected')).toBe('true')
      expect(metricTab('arena-web').disabled).toBe(true)
      const scoreRows = [...card()!.querySelectorAll('[data-measure="score"] [data-rank]')]
      // Only the picker's models are drawn, but their ranks count the whole snapshot.
      const ranks = scoreRows.map(entry => Number(entry.getAttribute('data-rank')))
      expect(ranks).toEqual([...ranks].sort((a, b) => a - b))
      expect(scoreRows.map(entry => entry.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('DeepSeek V4.1 Flash')]))
      expect(scoreRows.every(entry => /DeepSeek|Qwen/u.test(entry.textContent ?? ''))).toBe(true)
      expect(ranks.at(-1)).toBeGreaterThan(scoreRows.length)
      expect(card()?.textContent).toContain(zh['insight.noPrice'])
      expect(button(flash).getAttribute('aria-describedby')).toBe(card()?.id)

      // Overall is missing, so coding leads; the chosen text leaderboard then persists.
      await enter(plus)
      expect(card()?.dataset.modelInsight).toBe(plus)
      expect(metricTab('arena-web').getAttribute('aria-selected')).toBe('true')
      expect(card()?.querySelector('[data-measure="cost"] [data-baseline="true"][data-current="true"]')).not.toBeNull()
      expect(card()?.textContent).toContain('Qwen3.6 Plus = 1×')
      await act(async () => { Simulate.pointerLeave(row(plus)) })
      await tick(150)
      await act(async () => { Simulate.pointerEnter(card()!) })
      await tick(400)
      await act(async () => { metricTab('arena-text').dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
      await click(metricTab('arena-text'))
      expect(document.body.querySelector('[data-picker-layout]')).not.toBeNull()
      expect(metricTab('arena-text').getAttribute('aria-selected')).toBe('true')
      expect(window.localStorage.getItem('dsh-together.model-insight-metric')).toBe('arena-text')
      await act(async () => { Simulate.keyDown(button(plus), { key: 'ArrowRight' }) })
      expect(metricTab('arena-web').getAttribute('aria-selected')).toBe('true')
      await act(async () => { Simulate.keyDown(button(plus), { key: 'ArrowLeft' }) })
      expect(metricTab('arena-text').getAttribute('aria-selected')).toBe('true')
      await act(async () => { Simulate.pointerLeave(card()!) })
      await tick(199)
      expect(card()).not.toBeNull()
      await tick(1)
      expect(card()).toBeNull()
      await enter(plus)
      expect(metricTab('arena-text').getAttribute('aria-selected')).toBe('true')
      await act(async () => { Simulate.keyDown(button(plus), { key: 'ArrowRight' }) })
      expect(metricTab('arena-web').getAttribute('aria-selected')).toBe('true')

      // Rows crossed on the way to the card wait; rows entered while moving away replace it at once.
      vi.spyOn(card()!, 'getBoundingClientRect').mockReturnValue(new DOMRect(502, 200, 400, 357))
      await move(300, 400)
      await move(420, 398)
      await enter(max)
      expect(card()?.dataset.modelInsight).toBe(plus)
      await tick(140)
      expect(card()?.dataset.modelInsight).toBe(max)
      await move(300, 400)
      await move(200, 402)
      await enter(flash)
      expect(card()?.dataset.modelInsight).toBe(flash)

      // Without room beside the picker the card sits above it and condenses to fit.
      window.innerWidth = 700
      await act(async () => window.dispatchEvent(new Event('resize')))
      const preview = card()!
      expect(preview.dataset.placement).toBe('above')
      expect(preview.style.left).toBe('79px')
      expect(preview.style.width).toBe('520px')
      expect(preview.style.bottom).toBe(`${window.innerHeight - 312 + 8}px`)
      Object.defineProperties(preview, {
        scrollHeight: { get: () => preview.dataset.density === 'small' ? 94 : 200 },
        clientHeight: { get: () => Number.parseFloat(preview.style.maxHeight) },
      })
      menuBounds.mockReturnValue(new DOMRect(184, 312, 310, 245))
      await act(async () => window.dispatchEvent(new Event('resize')))
      expect(preview.dataset.density).toBe('full')
      menuBounds.mockReturnValue(new DOMRect(184, 155, 280, 245))
      await act(async () => window.dispatchEvent(new Event('resize')))
      expect(preview.dataset.density).toBe('small')
      menuBounds.mockReturnValue(new DOMRect(184, 312, 310, 245))
      await act(async () => window.dispatchEvent(new Event('resize')))
      expect(preview.dataset.density).toBe('full')

      await act(async () => { Simulate.scroll(row(flash).parentElement!) })
      expect(card()).toBeNull()
      await enter(flash)
      expect(card()).not.toBeNull()
      await click(button(flash))
      expect(select).toHaveBeenCalledExactlyOnceWith({ provider: 'deepseek', model: flash })
      expect(card()).toBeNull()
      await enter(flash)
      expect(card()).not.toBeNull()
      await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
      expect(card()).toBeNull()
      expect(document.body.querySelector('[data-picker-layout]')).toBeNull()
    } finally {
      window.innerWidth = viewport
      window.localStorage.removeItem('dsh-together.model-insight-metric')
      vi.useRealTimers()
    }
  })

  it('centers the picker above its trigger, clamps at the edges and balances compact tab rows', async () => {
    const modelState = { groups: [], status: 'ready', failures: [] }
    settings = { ...settings, disabled: Object.fromEntries(EXTERNAL_HARNESS_IDS.map(id => [id, false])) }
    let width = 320
    let triggerLeft = 320
    let triggerTop = 536
    const measured = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-picker-layout') ? width : 0
    })
    const measuredHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(200)
    const viewport = { width: window.innerWidth, height: window.innerHeight }
    window.innerWidth = 800
    window.innerHeight = 600
    try {
      settings.appearance = { pickerLayout: 'stacked' }
      const props = {
        locked: false, sessionId: 'session-1',
        useProjection: () => ({ selected: { harness: 'dsh', mode: 'default' }, providers: EXTERNAL_HARNESS_IDS.map(id => ({ id, name: id, transport: 'managed-cli', models: [] })) }),
        directory: { store: { getSnapshot: () => modelState, subscribe: () => () => {} }, load: async () => modelState },
        command: vi.fn(async () => true), loadModels, modelEfforts: {}, t: (key: string) => zh[key as keyof typeof zh] ?? key,
      } as HarnessSelectorProps
      await act(async () => { root.render(createElement(HarnessSelector, props)) })
      const trigger = find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`)
      vi.spyOn(trigger, 'getBoundingClientRect').mockImplementation(() => new DOMRect(triggerLeft, triggerTop, 96, 28))
      await click(trigger)
      const dialog = document.body.querySelector<HTMLElement>('[data-picker-layout="stacked"]')!
      expect(dialog.querySelectorAll('[role=tab]')).toHaveLength(9)
      expect(dialog.style.getPropertyValue('--harness-row-width')).toBe('196px') // 5 + 4
      expect(dialog.style.left).toBe('208px')
      expect(dialog.style.top).toBe('328px')

      triggerLeft = 16
      triggerTop = 40
      const resize = () => act(async () => { window.dispatchEvent(new Event('resize')) })
      await resize()
      expect(dialog.style.left).toBe('8px')
      expect(dialog.style.top).toBe('76px')

      triggerLeft = 688
      await resize()
      expect(dialog.style.left).toBe('472px')

      width = 172
      window.innerWidth = 188
      triggerLeft = 46
      await resize()
      expect(dialog.style.left).toBe('8px')
      expect(dialog.style.getPropertyValue('--harness-row-width')).toBe('116px') // 3 + 3 + 3
    } finally {
      window.innerWidth = viewport.width
      window.innerHeight = viewport.height
      measured.mockRestore()
      measuredHeight.mockRestore()
    }
  })

  it.each([
    ['opencode', 'opencode-console-required'],
    ['zcode', 'zcode-plan-not-configured'],
    ['zcode', 'zcode-plan-key-missing'],
  ] as const)('explains %s quota status %s without adding a quota row', async (harness, reason) => {
    settings = { ...settings, appearance: { showQuota: true }, disabled: { [harness]: false } }
    const modelState = { groups: [], status: 'ready', failures: [] }
    const loadQuota = vi.fn(async (): Promise<NativeQuota> => ({ status: 'unavailable', reason }))
    const props = {
      locked: false, sessionId: 'quota-status',
      useProjection: () => ({ selected: { harness, mode: 'default' }, providers: [
        { id: harness, name: harness, transport: 'managed-cli', models: [] },
      ] }),
      directory: { store: { getSnapshot: () => modelState, subscribe: () => () => {} }, load: async () => modelState },
      command: vi.fn(async () => true), loadModels, loadQuota, modelEfforts: {},
      t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    await act(async () => { root.render(createElement(HarnessSelector, props)) })
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    const refresh = document.body.querySelector(`[aria-label="${zh['menu.refresh']}"]`)
    expect(loadQuota).toHaveBeenLastCalledWith(harness)
    expect(refresh?.getAttribute('aria-description')).toBe(zh[`quota.${reason}`])
    expect(document.body.querySelector('[data-quota-style]')).toBeNull()
  })

  it('shows the previous quota while a probe runs and re-reads until it settles', async () => {
    const modelState = { groups: [], status: 'ready', failures: [] }
    const observedAt = Date.UTC(2026, 10, 28, 8)
    let probing = true
    const loadQuota = vi.fn(async (): Promise<NativeQuota> => probing
      ? { status: 'ready', observedAt, refreshing: true, windows: [{ minutes: 300, usedPercent: 40 }] }
      : { status: 'ready', observedAt: observedAt + 1, windows: [{ minutes: 300, usedPercent: 95 }] })
    const props = {
      locked: false, sessionId: 'session-1',
      useProjection: () => ({ selected: { harness: 'codex', mode: 'default', model: 'codex-native-model' }, providers: [
        { id: 'codex', name: 'Codex', transport: 'managed-cli', models: [] },
      ] }),
      directory: { store: { getSnapshot: () => modelState, subscribe: () => () => {} }, load: async () => modelState },
      command: vi.fn(async () => true), loadModels, loadQuota, modelEfforts: {},
      t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    vi.useFakeTimers()
    try {
      await act(async () => { root.render(createElement(HarnessSelector, props)) })
      await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      const tone = () => document.body.querySelector<HTMLElement>('[role=dialog] [data-quota-tone]')?.dataset.quotaTone
      expect(tone()).toBe('normal')
      const reads = loadQuota.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
      expect(loadQuota.mock.calls.length).toBeGreaterThan(reads)
      probing = false
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
      expect(tone()).toBe('critical')
      const settled = loadQuota.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(loadQuota).toHaveBeenCalledTimes(settled)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the model list interactive while native plan quota is pending', async () => {
    const modelState = { groups: [], status: 'ready', failures: [] }
    let resolveQuota!: (value: NativeQuota) => void
    const waiting = new Promise<NativeQuota>(resolve => { resolveQuota = resolve })
    const loadQuota = vi.fn(async () => waiting)
    const props = {
      locked: false, sessionId: 'session-1',
      useProjection: () => ({ selected: { harness: 'codex', mode: 'default', model: 'codex-native-model' }, providers: [
        { id: 'codex', name: 'Codex', transport: 'managed-cli', models: [] },
      ] }),
      directory: { store: { getSnapshot: () => modelState, subscribe: () => () => {} }, load: async () => modelState },
      command: vi.fn(async () => true), loadModels, loadQuota, modelEfforts: {},
      t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    await act(async () => { root.render(createElement(HarnessSelector, props)) })
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    expect(document.body.querySelector<HTMLButtonElement>('button[data-model-id="codex-native-model"]')?.disabled).toBe(false)
    expect(loadQuota).toHaveBeenLastCalledWith('codex')
    const now = Date.UTC(2026, 10, 28, 8)
    await act(async () => resolveQuota({ status: 'ready', observedAt: now, windows: [
      { label: 'Gemini Models', minutes: 300, usedPercent: 100, resetsAt: now + 60_000 },
      { label: 'Gemini Models', minutes: 10_080, usedPercent: 12.5 },
      { label: 'Claude and GPT models', minutes: 300, usedPercent: 55 },
      { label: 'Claude and GPT models', minutes: 10_080, usedPercent: 82 },
      { minutes: 60, usedPercent: 0 },
    ] }))
    const quota = document.body.querySelector<HTMLElement>('[role=dialog] [data-quota-style]')!
    expect(quota.dataset.quotaStyle).toBe('sector')
    expect(quota.tabIndex).toBe(0)
    const sectors = quota.querySelectorAll<SVGSVGElement>('svg[data-quota-graphic="sector"]')
    expect(sectors).toHaveLength(5)
    expect(sectors[0]?.getAttribute('viewBox')).toBe('0 0 20 20')
    expect(sectors[0]?.querySelectorAll('circle')).toHaveLength(2)
    expect(sectors[0]?.querySelector('path')).toBeNull()
    expect(sectors[1]?.querySelector('path')?.getAttribute('d')).toMatch(/A 7 7 0 1 1/u)
    expect(sectors[2]?.querySelector('path')?.getAttribute('d')).toMatch(/A 7 7 0 0 1/u)
    expect(sectors[4]?.querySelectorAll('circle')).toHaveLength(3)
    expect(sectors[4]?.querySelector('path')).toBeNull()
    expect(quota.textContent).toBe('5h7dClaude 5hClaude 7d1h')
    expect([...quota.querySelectorAll<HTMLElement>('[data-quota-tone]')].map(node => node.dataset.quotaTone)).toEqual(['empty', 'normal', 'low', 'critical', 'normal'])
    const footer = quota.closest('[class*="footer"]')
    expect(footer?.lastElementChild?.getAttribute('aria-label')).toBe(zh['menu.refresh'])
    expect(quota.getAttribute('aria-label')).toMatch(/剩余 0%.*重置\nGemini Models · 7 天 · 剩余 87.5%\nClaude and GPT models.*\nClaude and GPT models.*\n1 小时 · 剩余 100%\n查询于/u)
    vi.useFakeTimers()
    try {
      await act(async () => quota.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })))
      expect(document.querySelector('[data-together-quota-details]')).toBeNull()
      await act(async () => { vi.advanceTimersByTime(150) })
      expect(document.querySelector('[data-together-quota-details]')).not.toBeNull()
      await act(async () => {
        quota.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body }))
        vi.advanceTimersByTime(200)
      })
      expect(document.querySelector('[data-together-quota-details]')).toBeNull()
    } finally { vi.useRealTimers() }
    vi.spyOn(quota, 'matches').mockImplementation(selector => selector === ':focus-visible')
    await act(async () => quota.focus())
    const details = document.querySelector('[data-together-quota-details]')!
    expect(details.textContent).toContain('Claude 7d18%')
    expect(details.textContent).not.toMatch(/剩余|查询于|重置|Claude and GPT/u)
    expect(details.querySelectorAll('[data-quota-graphic="bar"]')).toHaveLength(5)
    await act(async () => details.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
    expect(document.body.querySelector('[role=dialog]')).not.toBeNull()
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(document.querySelector('[data-together-quota-details]')).toBeNull()
    await act(async () => window.dispatchEvent(new CustomEvent(HARNESS_SETTINGS_CHANGED, { detail: {
      appearance: { quotaStyle: 'bar', pickerLayout: 'sidebar' },
    } })))
    expect(document.body.querySelector('[data-picker-layout="sidebar"] [role=tablist]')?.getAttribute('aria-orientation')).toBe('vertical')
    expect(quota.querySelectorAll('[data-quota-graphic="bar"]')).toHaveLength(5)
    await act(async () => window.dispatchEvent(new CustomEvent(HARNESS_SETTINGS_CHANGED, { detail: { appearance: { showQuota: false } } })))
    expect(document.body.querySelector('[data-quota-style]')).toBeNull()
    expect(document.body.querySelector(`[aria-label="${zh['menu.refresh']}"]`)).not.toBeNull()
    settings = { ...settings, appearance: { showQuota: false } }
    loadQuota.mockClear()
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    expect(loadQuota).not.toHaveBeenCalled()
  })

  it.each([true, false])('marks the refresh button busy only while the foreground request is pending (success: %s)', async success => {
    const modelState = { groups: [], status: 'ready', failures: [] }
    let finish!: (value: FederatedModelsResult) => void
    const waiting = new Promise<FederatedModelsResult>(resolve => { finish = resolve })
    const ready = { ok: true, models: [{ id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' }] }
    const loader = vi.fn(async (_harness: string, mode: ModelCatalogRefresh): Promise<FederatedModelsResult> =>
      mode === true ? waiting : ready)
    const props = {
      locked: false, sessionId: 'refresh-picker',
      useProjection: () => ({ selected: { harness: 'codex', mode: 'default' }, providers: [
        { id: 'codex', name: 'Codex', transport: 'managed-cli', models: [] },
      ] }),
      directory: { store: { getSnapshot: () => modelState, subscribe: () => () => {} }, load: async () => modelState },
      command: vi.fn(async () => true), loadModels: loader, modelEfforts: {},
      t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    await act(async () => { root.render(createElement(HarnessSelector, props)) })
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    const button = document.body.querySelector<HTMLButtonElement>(`button[aria-label="${zh['menu.refresh']}"]`)!
    expect(button.getAttribute('aria-busy')).toBe('false')
    await click(button)
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('aria-busy')).toBe('true')
    await click(button)
    expect(loader.mock.calls).toEqual([['codex', false], ['codex', true]])
    await act(async () => finish(success ? ready : { ok: false, error: 'refresh failed' }))
    expect(button.getAttribute('aria-busy')).toBe('false')
    expect(button.disabled).toBe(false)
    expect(document.body.textContent?.includes('refresh failed')).toBe(!success)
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
    const row = (id: string) => document.body.querySelector<HTMLButtonElement>(`button[data-model-id="${id}"]`)
    const refreshButton = document.body.querySelector<HTMLButtonElement>(`button[aria-label="${zh['menu.refresh']}"]`)
    expect(loader.mock.calls).toEqual([['codex', false], ['codex', 'if-stale']])
    expect(row('saved-model')?.disabled).toBe(false)
    expect(refreshButton?.disabled).toBe(false)
    expect(refreshButton?.getAttribute('aria-busy')).toBe('false')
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
    const model = document.body.querySelector<HTMLButtonElement>('button[data-model-id="fixture-a"]')
    expect(model).not.toBeNull()
    await click(model!)
    expect(props.command).toHaveBeenCalledWith('/harness antigravity fixture-a low')
  })

  it('offers the exact CLI build for confirmation before installing and rechecking models', async () => {
    policyOverrides.codex = { profileEnabled: true, enabledAtLoad: true, registered: true, runtimePathEditable: true, cliInstallEnabled: true }
    const ticket = '2fc31df7-1878-4f96-af04-6821f36ee189'
    const requests: unknown[] = []
    const original = fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== CLI_INSTALL_ROUTE) return original(url, init)
      const data = JSON.parse(String(init?.body))
      requests.push(data)
      return data.action === 'plan' ? Response.json({ kind: 'install', url: 'https://developers.openai.com/codex/cli/',
        channel: 'npm · @openai/codex', version: '1.2.3', ticket })
        : Response.json({ status: 'ready', version: '1.2.3' })
    }))
    await render()
    await openHarness('Codex')
    const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(item => item.textContent === label)!
    await click(button(zh['manage.cliCheck']))
    expect(requests).toEqual([{ action: 'plan', harness: 'codex' }])
    expect(container.textContent).toContain('1.2.3')
    expect(container.textContent).toContain('npm · @openai/codex')
    await click(button(zh['manage.cliCancel']))
    expect(button(zh['manage.cliConfirm'])).toBeUndefined()
    expect(requests).toHaveLength(1)
    await click(button(zh['manage.cliCheck']))
    expect(requests.at(-1)).toEqual({ action: 'plan', harness: 'codex' })
    expect(requests).toHaveLength(2)
    await click(button(zh['manage.cliConfirm']))
    expect(requests.at(-1)).toEqual({ action: 'install', harness: 'codex', ticket })
    expect(container.textContent).toContain(zh['manage.cliResult.ready'])
    expect(loadRuntime).toHaveBeenLastCalledWith('codex', true)
    expect(loadModels).toHaveBeenLastCalledWith('codex', true)
  })

  it('does not offer CLI installation when an explicit path is saved', async () => {
    policyOverrides.codex = { profileEnabled: true, enabledAtLoad: true, registered: true, runtimePathEditable: true, cliInstallEnabled: true }
    settings = { ...settings, runtimePaths: { codex: '/pinned/codex' } }
    await render()
    await openHarness('Codex')
    expect(container.textContent).not.toContain(zh['manage.cliCheck'])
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

  it('explains a native CLI authentication failure without discarding model choices', async () => {
    await render()
    await openHarness('Codex')
    loadModels.mockResolvedValueOnce({ ok: false, error: 'ACP request failed (-32000)', errorCode: 'authentication-required' })
    await click(find<HTMLButtonElement>('[aria-label="Codex 检测并刷新"]'))
    expect(container.textContent).toContain(zh['manage.modelsAuthRequired'])
    expect(container.textContent).not.toContain('ACP request failed')
    expect([...find<HTMLSelectElement>('#federated-default-codex').options].map(option => option.value)).toContain('codex-native-model')
  })

  it('writes a manual component path only on Save and clears it to follow discovery', async () => {
    await render()
    await openHarness('Codex')
    const disclosure = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(item => item.textContent === zh['manage.runtimePathAdvanced'])!
    expect(disclosure.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('input[aria-label="Codex 运行组件路径"]')).toBeNull()
    await click(disclosure)
    expect(disclosure.getAttribute('aria-expanded')).toBe('true')
    const field = () => find<HTMLInputElement>('input[aria-label="Codex 运行组件路径"]')
    const save = () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === '保存路径')!
    expect(field().value).toBe('')
    const executable = '/host/My Apps/codex'
    await fill(field(), executable)
    expect(patches).toEqual([])
    await click(save())
    expect(patches).toEqual([{ runtimePaths: { codex: executable } }])
    expect(field().value).toBe(executable)
    expect(container.textContent).toContain('重启 DSH 后应用此更改')
    await fill(field(), '')
    await click(save())
    expect(patches.at(-1)).toEqual({ runtimePaths: { codex: '' } })
    expect(settings.runtimePaths).toEqual({})
    expect(container.textContent).not.toContain('重启 DSH 后应用此更改')
  })

  it('lets a macOS Desktop user choose a ZCode app and save its absolute path', async () => {
    policyOverrides.zcode = { profileEnabled: true, enabledAtLoad: true, registered: false,
      runtimePathEditable: true, runtime: { status: 'unavailable' } }
    document.documentElement.dataset.platform = 'darwin'
    const path = '/Volumes/My Apps/ZCode Preview.app'
    const pathFor = vi.fn(() => path)
    vi.stubGlobal('__DSH_HOST_PATHS__', { pathFor })
    try {
      await render()
      await openHarness('ZCode')
      const disclosure = [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find(item => item.textContent === zh['manage.runtimePathAdvanced'])!
      expect(disclosure.getAttribute('aria-expanded')).toBe('true')
      const picker = find<HTMLInputElement>('input[type=file][accept=".app,.cjs"]')
      const clickPicker = vi.spyOn(picker, 'click').mockImplementation(() => {})
      const choose = [...container.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === '选择应用')!
      await click(choose)
      expect(clickPicker).toHaveBeenCalledOnce()
      const selected = new File([], 'ZCode Preview.app')
      Object.defineProperty(picker, 'files', { value: [selected] })
      await act(async () => { picker.dispatchEvent(new Event('change', { bubbles: true })) })
      expect(pathFor).toHaveBeenCalledWith(selected)
      expect(find<HTMLInputElement>('[aria-label="ZCode 运行组件路径"]').value).toBe(path)
      expect(patches).toEqual([])
      await click([...container.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === '保存路径')!)
      expect(patches).toEqual([{ runtimePaths: { zcode: path } }])
    } finally {
      delete document.documentElement.dataset.platform
    }
  })

  it('rechecks an unregistered Harness from its runtime row without saving a switch', async () => {
    settings = { dshRemoteMode: 'native', detectedHarnesses: [] }
    policyOverrides.zcode = { profileEnabled: true, enabledAtLoad: true, registered: false,
      runtime: { status: 'unavailable' } }
    await render()
    await openHarness('ZCode')
    const refresh = find<HTMLButtonElement>('[aria-label="ZCode 检测并刷新"]')
    expect(refresh.disabled).toBe(false)
    await click(refresh)
    expect(loadRuntime).toHaveBeenLastCalledWith('zcode', true)
    expect(loadModels).not.toHaveBeenCalled()

    policyOverrides.zcode = { profileEnabled: true, enabledAtLoad: true, registered: true,
      runtime: { status: 'resolved', source: 'app', executable: '/host/zcode.cjs' } }
    await click(refresh)
    expect(container.textContent).toContain('/host/zcode.cjs')
    expect(find<HTMLInputElement>('input[aria-label="ZCode"]').checked).toBe(true)
    expect(loadModels).toHaveBeenLastCalledWith('zcode', true)
    expect(patches).toEqual([])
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

  it('starts with an empty shared custom prompt, keeps a typed draft across tabs, and writes it on blur', async () => {
    await render()
    await tab('提示词')
    expect(promptPanel('shared').querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true)
    const textarea = promptPanel('shared').querySelector('textarea')!
    expect(textarea.value).toBe('')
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
