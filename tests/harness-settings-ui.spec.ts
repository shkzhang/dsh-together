import { DOWNLOAD_SETTINGS_ROUTE } from '../src/download-settings.ts'
import type { NativeQuota } from '../src/native-quota.ts'
// @vitest-environment jsdom
import { CLI_INSTALL_ROUTE } from '../src/cli-install-contract.ts'
import { act, createElement } from 'react'
import type { ChangeEvent, KeyboardEvent, ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  AUTO_APPROVE_SETTINGS_ROUTE, BRIDGE_SETTINGS_ROUTE, PROMPT_SECTIONS_CATALOG_ROUTE,
  SESSION_SEARCH_ROUTE, SHARED_CAPABILITIES_CATALOG_ROUTE, SHARED_TOOLS_CATALOG_ROUTE,
} from '../src/invocations.ts'
import { DEFAULT_SYSTEM_PROMPT } from '../src/system-prompts.ts'
import type { RemoteBridgeSettings } from '../src/remote-bridge.ts'
import { HarnessSelector, type HarnessSelectorProps } from '../src/client/HarnessSelector.tsx'
import type { HarnessQuotaLoader } from '../src/client/HarnessQuota.tsx'
import { HarnessSettingsPage } from '../src/client/HarnessSettingsPage.tsx'
import type { HarnessModelLoader, HarnessRuntimeLoader } from '../src/client/HarnessManagePanel.tsx'
import type { FederatedModelsResult, FederatedRuntimeStatus, ModelCatalogRefresh } from '../src/invocations.ts'
import type { ExternalHarnessId } from '../src/contracts.ts'
import type { DshModelCatalogLoader } from '../src/client/TeamMembersPanel.tsx'
import { createNativeCatalogEvents, watchCatalogChanges } from '../src/client/model-catalog-events.ts'
import { HARNESS_SETTINGS_CHANGED } from '../src/client/settingsState.ts'
import { EXTERNAL_HARNESS_IDS, HARNESS_IDS, isAcpHarness } from '../src/harness-ids.ts'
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
  let managedPrompt: boolean
  let catalogReads: number
  const patches: Partial<RemoteBridgeSettings>[] = []
  const loadModels = vi.fn<HarnessModelLoader>(async (harness: string) => failModels
    ? { ok: false, error: 'offline catalog failure' }
    : { ok: true, source: 'native', models: [{ id: `${harness}-native-model`, name: `${harness} native model`,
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
    managedPrompt = false
    catalogReads = 0
    patches.length = 0
    loadModels.mockClear()
    readQuota.mockReset().mockResolvedValue({ status: 'unsupported' })
    loadDshModels.mockClear()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === DOWNLOAD_SETTINGS_ROUTE) {
        const request = JSON.parse(String(init?.body))
        return Response.json({ choice: request.choice ?? { mode: 'auto' }, proxy: 'system',
          ...(request.action === 'check' && { checks: { npm: false, mirror: true, github: false, cursor: true, antigravity: false, kimi: true } }) })
      }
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
      if (url === PROMPT_SECTIONS_CATALOG_ROUTE) {
        if (!managedPrompt) return Response.json({ source: 'live', sections: [] })
        return Response.json({ source: 'live', sections: [{ name: 'intelligent-ui:openui', category: 'plugin',
          index: 0, text: 'Native guidance', chars: 15, externalText: 'Brief guidance', alwaysShared: true }] })
      }
      if (url === SESSION_SEARCH_ROUTE) {
        return Response.json({ enabled: false, configurable: true, restartRequired: false })
      }
      if (url === SHARED_CAPABILITIES_CATALOG_ROUTE) {
        catalogReads++
        return Response.json({
          promptSource: 'live',
          collaborationPrompt: DEFAULT_SYSTEM_PROMPT,
          automaticallyShared: (settings.team?.members.length ?? 0) > 0
            ? ['dsh_tool_list_team_members', 'dsh_tool_spawn_team_member', 'dsh_tool_get_team_member_output', 'dsh_tool_interrupt_team_member', 'dsh_tool_send_message'] : [],
          bundles: [
            ...(managedPrompt ? [{
              id: 'plugin:@harness-together/intelligent-ui',
              kind: 'plugin',
              label: 'Intelligent UI',
              packageName: '@harness-together/intelligent-ui',
              source: 'explicit',
              tools: [],
              prompts: [{
                name: 'intelligent-ui:openui',
                category: 'plugin',
                index: 0,
                text: 'Native guidance',
                chars: 15,
                externalText: 'Brief guidance',
                alwaysShared: true,
              }],
            }] : []),
            {
              id: 'mcp:example',
              kind: 'mcp',
              label: 'example',
              source: 'mcp',
              prompts: [],
              tools: [
                { name: 'mcp__example__match', description: 'Matching item', shared: settings.sharedTools?.mcp__example__match === true },
                { name: 'mcp__example__other', description: 'Other item', shared: settings.sharedTools?.mcp__example__other === true },
              ],
            },
            {
              id: 'official:standalone',
              kind: 'official',
              label: 'Built-in standalone tools',
              source: 'ungrouped',
              prompts: [],
              tools: [
                { name: 'web_search', description: 'Search the web', shared: settings.sharedTools?.web_search === true },
                { name: 'web_fetch', description: 'Fetch a web page', shared: settings.sharedTools?.web_fetch === true },
              ],
            },
          ],
        })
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

  async function render(catalogs: Pick<Parameters<typeof HarnessSettingsPage>[0], 'close' | 'renderSlot' | 'subscribeReviewCatalog' | 'subscribeNativeCatalog' | 'loadExtensions' | 'openPlugins' | 'openPluginBundle' | 'extensionSettings' | 'renderExtensionSettings'> = {}) {
    await act(async () => { root.render(createElement(HarnessSettingsPage, {
      t: (key: string) => zh[key as keyof typeof zh] ?? key, loadModels, loadQuota: readQuota, loadRuntime, loadDshModels, ...catalogs,
    })) })
  }

  function guideEntry() {
    return find<HTMLButtonElement>('[id$="-general-panel"] h3 + button')
  }

  async function openGuide() {
    const button = guideEntry()
    expect(button.textContent).toBe(zh['setup.guide'])
    await click(button)
  }

  async function returnToGeneral() {
    await click(find<HTMLButtonElement>(`button[aria-label="${zh['setup.backGeneral']}"]`))
  }

  it('opens with ten selectable engines, no remote probes, and a check for only the selected engine', async () => {
    await render()
    const readsBeforeGuide = readQuota.mock.calls.length
    await openGuide()
    expect([...container.querySelectorAll('[data-engine]')].map(card => card.getAttribute('data-engine'))).toEqual([
      'dsh', 'codex', 'claude', 'zcode', 'copilot', 'opencode', 'cursor', 'antigravity', 'grok', 'kimi',
    ])
    expect(find('[data-engine="codex"]').getAttribute('aria-pressed')).toBe('true')
    expect(container.textContent).toContain(zh['setup.proxy.system'])
    expect(container.textContent).toContain('CC Switch')
    expect(container.querySelector('button[aria-expanded][aria-label="Codex"]')).toBeNull()
    expect(loadModels).not.toHaveBeenCalled()
    expect(readQuota.mock.calls.length).toBe(readsBeforeGuide)
    await click(find('[data-engine="claude"]'))
    expect(patches).toEqual([])
    expect(loadRuntime.mock.calls.every(([, probe]) => !probe)).toBe(true)
    await click([...container.querySelectorAll('button')].find(b => b.textContent === zh['manage.check'])!)
    expect(loadRuntime).toHaveBeenLastCalledWith('claude', true)
    expect(loadModels.mock.calls).toEqual([['claude', true]])
    await click(find('[data-engine="dsh"]'))
    await click([...container.querySelectorAll('button')].find(b => b.textContent === zh['manage.check'])!)
    expect(loadDshModels).toHaveBeenCalledOnce()
    expect(container.textContent).toContain(zh['setup.listHint'])
  })

  it('keeps engine selection through network failures and saves only validated proxy choices', async () => {
    await render()
    await openGuide()
    await click(find('[data-engine="zcode"]'))
    const button = (label: string) => [...container.querySelectorAll('button')].find(b => b.textContent === label)!
    await click(button(zh['setup.view']))
    expect(container.textContent).toContain(zh['setup.githubHint'])
    expect(container.textContent).toContain(zh['setup.cursorHint'])
    expect(container.textContent).toContain(zh['setup.antigravityHint'])
    expect(container.textContent).toContain(zh['setup.reachable'])
    expect(container.textContent).toContain(zh['setup.unreachable'])
    await click(button(zh['setup.retry']))
    await tab(zh['setup.advanced'])
    await click(button(zh['setup.mode.manual']))
    expect(button(zh['setup.save']).disabled).toBe(true)
    await change(find<HTMLInputElement>(`input[aria-label="${zh['setup.address']}"]`), 'http://localhost:8888')
    await click(button(zh['setup.save']))
    expect(fetch).toHaveBeenCalledWith(DOWNLOAD_SETTINGS_ROUTE, expect.objectContaining({
      body: JSON.stringify({ action: 'save', choice: { mode: 'manual', address: 'http://localhost:8888' } }),
    }))
    await click(button(zh['setup.back']))
    expect(find('[data-engine="zcode"]').getAttribute('aria-pressed')).toBe('true')
    expect(loadModels).not.toHaveBeenCalled()
  })

  it('offers quick setup only for the selected installable component and retains the external sign-in path', async () => {
    policyOverrides.copilot = { registered: true, enabledAtLoad: true, profileEnabled: true, cliInstallEnabled: true, runtime: { status: 'unavailable' } }
    await render()
    await openGuide()
    await click(find('[data-engine="copilot"]'))
    expect(container.textContent).toContain(zh['manage.cliPrepare'])
    expect(container.textContent).toContain(zh['manage.accountOfficial'])
    await click(find('[data-engine="zcode"]'))
    expect(container.textContent).not.toContain(zh['manage.cliPrepare'])
    expect(patches).toEqual([])
  })

  it('applies the system motion setting to both navigation and panels, including mid-slide changes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const media = Object.assign(new EventTarget(), { matches: false })
    vi.stubGlobal('matchMedia', () => media)
    await render()
    await tab('工具与提示词')
    expect(find('[data-page-enter]').getAttribute('data-page-enter')).toBe('forward')
    await tab('常规')
    expect(container.querySelectorAll('[data-page-leave]')).toHaveLength(1)
    expect(find('[data-page-leave]').getAttribute('data-page-leave')).toBe('back')
    await act(async () => {
      media.matches = true
      media.dispatchEvent(new Event('change'))
    })
    expect(find('[data-reduced-motion]').querySelector('[role="tablist"]')).not.toBeNull()
    expect(container.querySelector('[data-page-enter], [data-page-leave]')).toBeNull()
    await tab('工具与提示词')
    expect(container.querySelector('[data-page-enter], [data-page-leave]')).toBeNull()
    await act(async () => {
      media.matches = false
      media.dispatchEvent(new Event('change'))
    })
    expect(container.querySelector('[data-reduced-motion], [data-page-enter], [data-page-leave]')).toBeNull()
  })

  it.each([true, false])('uses Style Plus overrides until removed (system reduced: %s)', async matches => {
    const attr = 'data-dsh-style-plus-motion'
    const previous = document.body.getAttribute(attr)
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches }))
    try {
      document.body.setAttribute(attr, matches ? 'full' : 'reduced')
      await render()
      await tab('工具与提示词')
      expect(container.querySelector('[data-reduced-motion]') !== null).toBe(!matches)
      expect(container.querySelectorAll('[data-page-enter], [data-page-leave]')).toHaveLength(matches ? 2 : 0)
      await act(async () => { document.body.removeAttribute(attr) })
      expect(container.querySelector('[data-reduced-motion]') !== null).toBe(matches)
      await tab('常规')
      expect(container.querySelectorAll('[data-page-enter], [data-page-leave]')).toHaveLength(matches ? 0 : 2)
    } finally {
      if (previous === null) document.body.removeAttribute(attr)
      else document.body.setAttribute(attr, previous)
    }
  })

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

  it('keeps the guide out of General until opened and returns focus from its subpage', async () => {
    await render()
    const general = find<HTMLElement>('[id$="-general-panel"]')
    expect(general.querySelector('h3')?.textContent).toBe(zh['setup.manage'])
    expect(general.querySelectorAll('h3 + button')).toHaveLength(1)
    expect(general.querySelectorAll('button[aria-expanded]')).toHaveLength(10)
    expect(general.textContent).toContain(zh['manage.memory.rowTitle'])
    expect(general.querySelector('[role="tablist"], [data-engine]')).toBeNull()
    expect(general.textContent).toContain(zh['settings.debug.title'])
    expect(loadRuntime.mock.calls).toEqual(EXTERNAL_HARNESS_IDS.map(id => [id, false]))
    expect(fetch).not.toHaveBeenCalledWith(DOWNLOAD_SETTINGS_ROUTE, expect.anything())
    await openGuide()
    expect(document.activeElement?.getAttribute('aria-label')).toBe(zh['setup.backGeneral'])
    expect(general.querySelector(`[aria-label="${zh['appearance.title']}"]`)).toBeNull()
    expect(general.textContent).not.toContain(zh['settings.debug.title'])
    await tab(zh['setup.advanced'])
    expect(general.querySelector('button[aria-expanded]')).toBeNull()
    expect(general.textContent).not.toContain(zh['manage.memory.rowTitle'])
    expect(general.textContent).not.toContain(zh['setup.manage'])
    await returnToGeneral()
    expect(document.activeElement).toBe(guideEntry())
    expect(general.querySelectorAll('button[aria-expanded]')).toHaveLength(10)
    expect(general.textContent).toContain(zh['manage.memory.rowTitle'])
    expect(loadRuntime).toHaveBeenCalledTimes(EXTERNAL_HARNESS_IDS.length)
    expect(general.querySelector('[role="tablist"], [data-engine]')).toBeNull()
    expect(general.querySelector(`[aria-label="${zh['appearance.title']}"]`)).not.toBeNull()
    await openGuide()
    expect(general.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(zh['setup.quick'])
    expect(patches).toEqual([])
  })

  it('opens the selected engine in General from quick setup and preserves it on back', async () => {
    await render()
    await openGuide()
    await click(find('[data-engine="claude"]'))
    await click([...container.querySelectorAll('button')].find(b => b.textContent === zh['setup.more'])!)
    const selected = () => find<HTMLButtonElement>(`button[aria-expanded="true"][aria-label="${zh['harness.claude']}"]`)
    expect(document.activeElement).toBe(selected())
    expect(container.querySelector('[data-engine]')).toBeNull()
    expect(loadModels.mock.calls).toEqual([['claude', false]])
    await openGuide()
    await returnToGeneral()
    expect(selected()).toBeTruthy()
    expect(patches).toEqual([])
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
    const appearance = () => find<HTMLElement>(`[aria-label="${zh['appearance.title']}"]`)
    await click(appearance().querySelector<HTMLButtonElement>(`button[aria-label="${zh['appearance.sector']}"]`)!)
    expect(quota('codex')?.dataset.quotaStyle).toBe('sector')
    const reads = readQuota.mock.calls.length
    await click(appearance().querySelector<HTMLInputElement>('input[type=checkbox]')!)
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
    const card = (id: typeof HARNESS_IDS[number]) => find<HTMLElement>(`[role="group"][aria-label="${zh[`harness.${id}`]}"]`)
    const handle = (id: typeof HARNESS_IDS[number]) => card(id).querySelector<HTMLButtonElement>('button[draggable]')!
    const cardOrder = () => [...card('dsh').parentElement!.querySelectorAll(':scope > [role="group"]')]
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

  it('reveals Orbit with an experimental tag in Extensions only after explicit risk acknowledgement', async () => {
    const manager = { listBundles: async () => ({ ok: true as const, value: [] }) }
    await render({ loadExtensions: async () => ({ manager, bundles: [] }) })

    // Orbit is hidden in Extensions by default
    await tab(zh['settings.tab.extensions'])
    expect(find<HTMLElement>('[id$="-extensions-panel"]').textContent).not.toContain('Orbit 调度台')

    // Enable Experimental features in General via risk confirmation dialog
    await tab(zh['settings.tab.general'])
    const parent = find<HTMLInputElement>('[aria-label="实验性功能"]')
    expect(parent.checked).toBe(false)
    await click(parent)
    const dialog = () => find<HTMLElement>('[role="dialog"]')
    expect(dialog().textContent).toContain('开启实验性功能？')
    expect(find<HTMLButtonElement>('[role="dialog"] button:last-child').disabled).toBe(true)
    await click(find('[role="dialog"] input'))
    await click(find('[role="dialog"] button'))
    expect(patches).toEqual([])
    expect(parent.checked).toBe(false)

    await click(parent)
    expect(find<HTMLInputElement>('[role="dialog"] input').checked).toBe(false)
    await click(find('[role="dialog"] input'))
    await click(find('[role="dialog"] button:last-child'))
    expect(patches).toEqual([{ expEnabled: true }])
    expect(parent.checked).toBe(true)

    // Orbit now appears in Extensions with the Experimental tag
    await tab(zh['settings.tab.extensions'])
    const extensionsPanel = find<HTMLElement>('[id$="-extensions-panel"]')
    const orbitCopy = extensionsPanel.querySelector('[title="dsh-orbit"], [title^="dsh-orbit · "]')
    expect(orbitCopy).not.toBeNull()
    expect(orbitCopy?.textContent).toContain('Orbit 调度台')
    expect(orbitCopy?.textContent).toContain(zh['settings.experiments.tag'])

    // Turning Experimental features off hides Orbit again
    await tab(zh['settings.tab.general'])
    await click(parent)
    expect(patches.at(-1)).toEqual({ expEnabled: false })
    await tab(zh['settings.tab.extensions'])
    expect(find<HTMLElement>('[id$="-extensions-panel"]').textContent).not.toContain('Orbit 调度台')
  })

  it('keeps experimental features hidden if saving opt-in fails', async () => {
    const manager = { listBundles: async () => ({ ok: true as const, value: [] }) }
    await render({ loadExtensions: async () => ({ manager, bundles: [] }) })
    failSave = true
    const parent = find<HTMLInputElement>('[aria-label="实验性功能"]')
    await click(parent)
    await click(find('[role="dialog"] input'))
    await click(find('[role="dialog"] button:last-child'))
    expect(parent.checked).toBe(false)
    await tab('扩展功能')
    expect(find<HTMLElement>('[id$="-extensions-panel"]').textContent).not.toContain('Orbit 调度台')
  })

  it('saves instruction debugging from the last row of General only', async () => {
    await render()
    const general = find<HTMLElement>('[id$="-general-panel"]')
    const toggle = find<HTMLInputElement>(`[aria-label="${zh['settings.debug.title']}"]`)
    expect(general.lastElementChild?.contains(toggle)).toBe(true)
    expect(find<HTMLElement>('[id$="-tools-panel"]').contains(toggle)).toBe(false)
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

  it('keeps a Kimi role in draft until the user selects its required review preset', async () => {
    settings.team = { allowSubagents: false, members: [{ id: 'review', name: '专家', harness: 'codex', model: 'gpt-5.6-luna',
      description: '复杂任务', instructions: '', permissionMode: 'read-only' }] }
    await render()
    await tab('团队成员')
    await openMember()
    const panel = find<HTMLElement>('[id$="-team-panel"]')
    await change(panel.querySelector<HTMLSelectElement>('[id$="-harness"]')!, 'kimi')
    await change(panel.querySelector<HTMLSelectElement>('[aria-label="模型"]')!, 'kimi-native-model')
    expect(settings.team.members[0]?.harness).toBe('codex')
    expect(panel.textContent).toContain(zh['team.permission.kimi'])
    await click(panel.querySelector<HTMLButtonElement>('[id$="-permission"]')!)
    const options = document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
    expect(options).toHaveLength(1)
    await click(options[0]!)
    expect(settings.team.members[0]).toMatchObject({ harness: 'kimi', model: 'kimi-native-model', permissionMode: 'auto-approve' })
  })

  it('drops old profile rows without probing on an uncertain switch and unsubscribes on disposal', async () => {
    const events = createNativeCatalogEvents()
    const refresh = vi.fn()
    const dispose = watchCatalogChanges(window, (harness, verified) => {
      events.publish({ harness, result: null })
      if (verified) refresh(harness)
    })
    const notify = (kind: string, detail: string) => window.dispatchEvent(new CustomEvent(`dsh:cc-switch:${kind}`, { detail }))
    try {
      settings.team = { allowSubagents: false, members: [{ id: 'review', name: '专家', harness: 'codex',
        model: 'gpt-5.6-luna', description: '复杂任务', instructions: '' }] }
      await render({ subscribeNativeCatalog: events.subscribe })
      await tab('团队成员')
      await openMember()
      const model = find<HTMLSelectElement>('[id$="-team-panel"] [aria-label="模型"]')
      expect(model.textContent).toContain('codex native model')
      const calls = loadModels.mock.calls.length
      await act(async () => { notify('invalidated', 'codex') })
      expect(model.textContent).not.toContain('codex native model')
      expect(model.value).toBe('gpt-5.6-luna')
      expect(loadModels.mock.calls).toHaveLength(calls)
      expect(patches).toEqual([])
      expect(refresh).not.toHaveBeenCalled()
      await act(async () => { notify('changed', 'claude'); notify('changed', 'dsh') })
      expect(refresh.mock.calls).toEqual([['claude'], ['dsh']])
    } finally { dispose() }
    notify('changed', 'codex')
    expect(refresh).toHaveBeenCalledTimes(2)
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
    expect(container.textContent).toContain('已停用')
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
    expect(loadModels.mock.calls).toEqual([['codex', false]])
    await click(trigger)
    expect(document.body.querySelector('button[data-model-id="codex-native-model"]')).not.toBeNull()
    await click(trigger)
    await click(trigger)
    expect(loadModels).toHaveBeenCalledOnce()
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
    const groups = [...document.body.querySelectorAll<HTMLElement>('[data-provider-group]')]
    expect(groups.map(group => group.dataset.providerGroup)).toEqual(['deepseek', 'sub2api'])
    expect(groups.map(group => group.querySelector('button[aria-expanded]')?.textContent)).toEqual(['DeepSeek1', 'sub2api1'])
    const rows = [...document.body.querySelectorAll<HTMLButtonElement>(`button[data-model-id="${duplicate.id}"]`)]
    expect(rows.map(row => row.closest<HTMLElement>('[data-provider-group]')?.dataset.providerGroup)).toEqual(['deepseek', 'sub2api'])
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

  it.each(['stacked', 'sidebar'] as const)('shows a slider on every adjustable Kimi alias, including inactive rows in the %s picker', async pickerLayout => {
    settings.disabled = { kimi: false }
    settings.appearance = { pickerLayout }
    const modelState = { groups: [], status: 'ready', failures: [] }
    const command = vi.fn(async () => true)
    const models = ['preview', 'fixed', 'regular', 'short', 'pro', 'fast'].map((alias, index) => ({
      id: `kimi-code/${alias}`, name: `Fixture ${alias}`, contextWindow: index === 1 || index === 3 ? 262144 : 1048576,
      nativeFeatures: ['image_in', 'video_in', 'tool_use', 'always_thinking'] as const,
      reasoningEfforts: (index === 1 ? ['on'] : ['low', 'high', 'max']).map(id => ({ id, name: `Thinking ${id}` })),
      defaultReasoningEffort: index === 0 ? 'max' : index === 1 ? 'on' : 'high',
    }))
    const props = {
      locked: false, sessionId: 'kimi-picker',
      useProjection: () => ({
        selected: { harness: 'kimi', mode: 'default', model: 'kimi-code/preview', effort: 'low' },
        providers: [{ id: 'kimi', name: 'Kimi Code', transport: 'managed-cli', models: [] }],
      }),
      directory: { store: { getSnapshot: () => modelState, subscribe: () => () => {} }, load: async () => modelState },
      command, loadModels: async () => ({ ok: true, models }), modelEfforts: { 'kimi/kimi-code/pro': 'on' },
      t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    await act(async () => { root.render(createElement(HarnessSelector, props)) })
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    const menu = document.body.querySelector<HTMLElement>('[data-picker-layout]')!
    const row = (alias: string) => menu.querySelector<HTMLElement>(`[data-model-id="kimi-code/${alias}"]`)!.parentElement!
    const slider = (alias: string) => row(alias).querySelector<HTMLInputElement>('input[type="range"]')
    expect(menu.querySelectorAll('input[type="range"]')).toHaveLength(5)
    expect(slider('preview')?.getAttribute('aria-valuetext')).toBe('低')
    expect(slider('fixed')).toBeNull()
    expect(row('fixed').textContent).toContain('始终思考')
    for (const alias of ['regular', 'short', 'pro', 'fast']) {
      expect(slider(alias)?.max).toBe('2')
      expect(slider(alias)?.getAttribute('aria-valuetext')).toBe('高')
    }
    vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue(new DOMRect(110, 312, 310, 245))
    await act(async () => { Simulate.pointerEnter(row('pro'), { pointerType: 'mouse', buttons: 0 }) })
    const card = document.querySelector('[data-model-insight="kimi-code/pro"]')
    expect(card?.textContent).toContain('上下文 1,048,576')
    expect(card?.textContent).toContain('低 / 高 / 最高')
    expect(card?.textContent).toContain('图片输入 · 视频输入 · 工具调用')
    expect(card?.textContent).toContain('模型 ID · kimi-code/pro')
    expect(card?.textContent).not.toContain(zh['insight.unlisted'])
    expect(card?.querySelector('[data-measure]')).toBeNull()
    expect(command).not.toHaveBeenCalled()
    const pro = slider('pro')!
    await act(async () => { Simulate.pointerDown(pro) })
    await change(pro, '2')
    expect(pro.getAttribute('aria-valuetext')).toBe('最高')
    await act(async () => { Simulate.pointerUp(pro) })
    expect(command).toHaveBeenCalledExactlyOnceWith('/harness kimi kimi-code/pro max')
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
      expect(card()?.textContent).toContain('DeepSeek V4.1 Flash = 1×')
      expect(button(flash).getAttribute('aria-describedby')).toBe(card()?.id)

      // Overall is missing, so coding leads; the chosen text leaderboard then persists.
      await enter(plus)
      expect(card()?.dataset.modelInsight).toBe(plus)
      expect(metricTab('arena-web').getAttribute('aria-selected')).toBe('true')
      expect(card()?.querySelector('[data-measure="cost"] [data-current="true"]')?.textContent).toContain('Qwen3.6 Plus')
      expect(card()?.textContent).toContain('DeepSeek V4.1 Flash = 1×')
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
      expect(dialog.querySelectorAll('[role=tab]')).toHaveLength(10)
      expect(dialog.style.getPropertyValue('--harness-row-width')).toBe('196px') // 5 + 5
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
      expect(dialog.style.getPropertyValue('--harness-row-width')).toBe('116px') // 3 + 3 + 3 + 1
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

  async function openQuotaPicker(events = createNativeCatalogEvents()) {
    const state = { groups: [], status: 'ready', failures: [] }
    const props = {
      locked: false, sessionId: 'quota-picker',
      useProjection: () => ({ selected: { harness: 'codex', mode: 'default', model: 'codex-native-model' },
        providers: ['codex', 'claude'].map(id => ({ id, name: id, transport: 'managed-cli', models: [] })) }),
      directory: { store: { getSnapshot: () => state, subscribe: () => () => {} }, load: async () => state },
      subscribeNativeCatalog: events.subscribe, command: vi.fn(async () => true), loadModels, loadQuota: readQuota, modelEfforts: {},
      t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    readQuota.mockImplementation(async id => ({ status: 'ready', observedAt: Date.now(), windows: [{ minutes: 300, usedPercent: id === 'codex' ? 10 : 95 }] }))
    await act(async () => { root.render(createElement(HarnessSelector, props)) })
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    return (id: string) => document.querySelector<HTMLButtonElement>(`[data-model-id="${id}-native-model"]`)!
  }

  it('replays a pending CC Switch probe to a newly mounted picker and stops spinning on completion or reset', async () => {
    const events = createNativeCatalogEvents()
    const pending = { harness: 'codex', result: null, refreshing: true } as const
    events.publish(pending)
    await openQuotaPicker(events)
    const refresh = document.querySelector<HTMLButtonElement>(`[aria-label="${zh['menu.refresh']}"]`)!
    expect(refresh.getAttribute('aria-busy')).toBe('true')
    expect(loadModels).not.toHaveBeenCalled()
    expect(readQuota).not.toHaveBeenCalled()
    await act(async () => events.publish({ harness: 'codex', result: { ok: true, source: 'native', models: [] } }))
    expect(refresh.getAttribute('aria-busy')).toBe('false')
    expect(readQuota).toHaveBeenCalledWith('codex')
    await act(async () => events.publish(pending))
    expect(document.querySelector('[data-quota-style]')).toBeNull()
    await act(async () => events.reset())
    expect(refresh.getAttribute('aria-busy')).toBe('false')
  })

  it('follows the hovered and keyboard-focused favorite even without model insights', async () => {
    settings.appearance = { showModelInsights: false, quotaPosition: 'card' }
    settings.favoriteModels = [{ harness: 'codex', id: 'codex-native-model' }, { harness: 'claude', id: 'claude-native-model' }]
    settings.lastPickerTab = 'favorites'
    const row = await openQuotaPicker()
    const tone = () => document.querySelector<HTMLElement>('[data-quota-style] [data-quota-tone]')?.dataset.quotaTone
    expect(tone()).toBe('normal')
    await act(async () => Simulate.pointerEnter(row('claude').parentElement!, { pointerType: 'mouse', buttons: 0 }))
    expect(tone()).toBe('critical')
    vi.spyOn(row('codex'), 'matches').mockImplementation(selector => selector === ':focus-visible')
    await act(async () => row('codex').focus())
    expect(tone()).toBe('normal')
  })

  it('embeds quota in the preview without a second popover or a footer and requests only quota on dwell', async () => {
    settings.appearance = { quotaPosition: 'card', refreshOnQuotaHover: true }
    const row = await openQuotaPicker()
    expect(readQuota).not.toHaveBeenCalled()
    const menu = document.querySelector<HTMLElement>('[data-picker-layout]')!
    vi.spyOn(menu, 'getBoundingClientRect').mockReturnValue(new DOMRect(184, 312, 310, 245))
    const calls = loadModels.mock.calls.length
    vi.useFakeTimers()
    try {
      await act(async () => Simulate.pointerEnter(row('codex').parentElement!, { pointerType: 'mouse', buttons: 0 }))
      expect(document.querySelector('[data-model-insight] [data-together-quota-details]')).not.toBeNull()
      expect(document.querySelector('[data-quota-style]')).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
      expect(readQuota).toHaveBeenCalledWith('codex', 'auto')
      expect(loadModels.mock.calls.length).toBe(calls)
    } finally { vi.useRealTimers() }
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
    expect(details.textContent).toContain(`Gemini 5h0% · ${zh['quota.resetDone']}`)
    expect(details.textContent).not.toMatch(/剩余|查询于|Claude and GPT/u)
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

  it.each([true, false])('holds the refresh spinner for 800 ms after a fast request (success: %s)', async success => {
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
    vi.useFakeTimers()
    try {
      await click(button)
      expect(button.disabled).toBe(true)
      expect(button.getAttribute('aria-busy')).toBe('true')
      await click(button)
      expect(loader.mock.calls).toEqual([['codex', false], ['codex', true]])
      await act(async () => finish(success ? ready : { ok: false, error: 'refresh failed' }))
      await act(async () => { vi.advanceTimersByTime(799) })
      expect(button.getAttribute('aria-busy')).toBe('true')
      await act(async () => { vi.advanceTimersByTime(1) })
    } finally { vi.useRealTimers() }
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

  it('switches from DSH to the selected Kimi Code model with its native thinking level', async () => {
    settings = { dshRemoteMode: 'native', disabled: { kimi: false } }
    const modelState = { groups: [], status: 'ready', failures: [] }
    const props = {
      locked: false, sessionId: 'session-1',
      useProjection: () => ({ selected: { harness: 'dsh', mode: 'default' }, providers: [
        { id: 'kimi', name: 'Kimi Code', transport: 'managed-cli', models: [] },
      ] }),
      directory: { store: { getSnapshot: () => modelState, subscribe: () => () => {} }, load: async () => modelState },
      command: vi.fn(async () => true),
      loadModels: vi.fn(async () => ({ ok: true, models: [{
        id: 'mock-a', name: 'deepseek-v4.1-flash', defaultReasoningEffort: 'on',
        reasoningEfforts: [{ id: 'off', name: 'Thinking Off' }, { id: 'on', name: 'Thinking On' }],
      }] })),
      modelEfforts: {}, t: (key: string) => zh[key as keyof typeof zh] ?? key,
    } as HarnessSelectorProps
    await act(async () => { root.render(createElement(HarnessSelector, props)) })
    await click(find<HTMLButtonElement>(`[aria-label="${zh['trigger.aria']}"]`))
    const tab = [...document.body.querySelectorAll<HTMLButtonElement>('[role=tab]')].find(item => item.getAttribute('aria-label') === 'Kimi Code' || item.textContent?.includes('Kimi Code'))
    expect(tab).toBeDefined()
    await click(tab!)
    await click(document.body.querySelector<HTMLButtonElement>('button[data-model-id="mock-a"]')!)
    expect(props.command).toHaveBeenCalledWith('/harness kimi mock-a on')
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

  it('explains a Windows Claude wrapper and offers a managed copy without running the script', async () => {
    settings = { dshRemoteMode: 'native', claudeRuntime: { source: 'system' } }
    policyOverrides.claude = { profileEnabled: true, enabledAtLoad: true, registered: true, runtimePathEditable: true, cliInstallEnabled: true,
      transport: 'managed-sdk', runtime: { status: 'unavailable', windowsWrapper: true } }
    await render()
    await openHarness(zh['harness.claude'])
    expect(container.textContent).toContain(zh['manage.wrapperHint'])
    await click([...container.querySelectorAll('button')].find(button => button.textContent === zh['manage.claudeUseManaged'])!)
    expect(patches.at(-1)).toEqual({ claudeRuntime: { source: 'managed' } })
    expect(container.textContent).toContain(zh['manage.cliPrepare'])
  })

  it('does not offer confirmation for a stale mirror version', async () => {
    policyOverrides.codex = { profileEnabled: true, enabledAtLoad: true, registered: true, runtimePathEditable: true, cliInstallEnabled: true }
    const original = fetch
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url !== CLI_INSTALL_ROUTE) return original(url, init)
      return Response.json(JSON.parse(String(init?.body)).action === 'pending' ? null
        : { kind: 'older', channel: 'npmmirror', version: '0.1.220', current: '1.0.112' })
    })
    await render()
    await openHarness('Codex')
    await click([...container.querySelectorAll('button')].find(button => button.textContent === zh['manage.cliCheck'])!)
    expect(container.textContent).toContain('npmmirror · 0.1.220 < 1.0.112')
    expect(container.textContent).not.toContain(zh['manage.cliConfirm'])
    expect(container.textContent).toContain(zh['manage.cliCheck'])
  })

  it('offers the managed source when the SDK optional desktop package is missing', async () => {
    policyOverrides.claude = { profileEnabled: true, enabledAtLoad: true, registered: true, runtimePathEditable: true, cliInstallEnabled: true,
      transport: 'managed-sdk', runtime: { status: 'unavailable', source: 'sdk', sdkVersion: '0.3.346' } }
    await render()
    await openHarness(zh['harness.claude'])
    expect(container.textContent).toContain(zh['manage.claudeSdkMissing'])
    await click([...container.querySelectorAll('button')].find(button => button.textContent === zh['manage.claudeUseManaged'])!)
    expect(patches.at(-1)).toEqual({ claudeRuntime: { source: 'managed' } })
    expect(container.textContent).toContain(zh['manage.cliPrepare'])
  })

  it('separates SDK and CLI versions and saves the four Claude sources', async () => {
    policyOverrides.claude = { profileEnabled: true, enabledAtLoad: true, registered: true, runtimePathEditable: true, cliInstallEnabled: true,
      transport: 'managed-sdk', runtime: { status: 'resolved', source: 'sdk', sdkVersion: '0.3.346', version: '2.1.346' } }
    await render()
    await openHarness(zh['harness.claude'])
    const menu = () => find<HTMLSelectElement>(`select[id="${[...container.querySelectorAll('label')].find(label => label.textContent === zh['manage.claudeSource'])!.htmlFor}"]`)
    const choose = async (value: string) => {
      const select = menu()
      await act(async () => { select.value = value; Simulate.change(select) })
    }
    expect(menu().value).toBe('sdk')
    expect(container.textContent).toContain('0.3.346')
    expect(container.textContent).toContain('2.1.346')
    expect(container.textContent).not.toContain(zh['manage.cliCheck'])
    await choose('system')
    expect(patches.at(-1)).toEqual({ claudeRuntime: { source: 'system' } })
    await choose('managed')
    expect(container.textContent).toContain(zh['manage.cliCheck'])
    await choose('custom')
    expect(patches.at(-1)).toEqual({ claudeRuntime: { source: 'managed' } })
    expect(find<HTMLButtonElement>(`button[aria-label="${zh['harness.claude']} ${zh['manage.check']}"]`).disabled).toBe(true)
    const path = '/local/My Tools/claude'
    await fill(find<HTMLInputElement>(`input[aria-label="${zh['manage.claudePath']}"]`), path)
    await click([...container.querySelectorAll('button')].find(button => button.textContent === zh['manage.runtimePathSave'])!)
    expect(patches.at(-1)).toEqual({ claudeRuntime: { source: 'custom', path } })
    await choose('sdk')
    expect(patches.at(-1)).toEqual({ claudeRuntime: { source: 'sdk' } })
    expect(container.textContent).not.toContain('重启 DSH 后应用此更改')
  })

  it('distinguishes unsupported proxy settings from a retryable release lookup failure', async () => {
    policyOverrides.codex = { profileEnabled: true, enabledAtLoad: true, registered: true, runtimePathEditable: true,
      cliInstallEnabled: true, runtime: { status: 'unavailable' } }
    const original = fetch
    let error = 'unsupported-proxy'
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url !== CLI_INSTALL_ROUTE) return original(url, init)
      return JSON.parse(String(init?.body)).action === 'pending' ? Response.json(null) : Response.json({ error }, { status: 503 })
    })
    await render()
    await openHarness('Codex')
    const prepare = () => [...container.querySelectorAll('button')].find(item => item.textContent === zh['manage.cliPrepare'])!
    await click(prepare())
    expect(container.textContent).toContain(zh['manage.cliResult.unsupported-proxy'])
    error = 'unavailable'
    await click(prepare())
    expect(container.textContent).toContain(zh['manage.cliResult.plan-failed'])
    expect(container.textContent).not.toContain(zh['manage.cliResult.unsupported-proxy'])
  })

  it('shows progress for the confirmed build only and stops polling after the result', async () => {
    policyOverrides.codex = { profileEnabled: true, enabledAtLoad: true, registered: true, runtimePathEditable: true, cliInstallEnabled: true }
    const ticket = '2fc31df7-1878-4f96-af04-6821f36ee189'
    const original = fetch
    const outcome = Promise.withResolvers<Response>()
    const polls: unknown[] = []
    const installs: unknown[] = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url !== CLI_INSTALL_ROUTE) return original(url, init)
      const data = JSON.parse(String(init?.body))
      if (data.action === 'pending') return Response.json(null)
      if (data.action === 'plan') return Response.json({ kind: 'install', url: 'https://example.org/', channel: 'npm', version: '1.2.3', ticket })
      if (data.action === 'install' || data.action === 'result') {
        installs.push(data)
        return installs.length < 3 ? Response.json({ status: 'installing' }, { status: 202 }) : outcome.promise
      }
      polls.push(data)
      return Response.json({ phase: 'downloading', received: 1048576, total: 2097152, mirror: true })
    })
    await render()
    await openHarness('Codex')
    const button = (label: string) => [...container.querySelectorAll('button')].find(item => item.textContent === label)!
    await click(button(zh['manage.cliCheck']))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      await click(button(zh['manage.cliConfirm']))
      await act(async () => { await vi.advanceTimersByTimeAsync(500) })
      expect(installs).toEqual(['install', 'result', 'result'].map(action => ({ action, harness: 'codex', ticket })))
      expect(polls).toEqual([{ action: 'progress', harness: 'codex', ticket }])
      expect(container.textContent).toContain('npmmirror · 1.0 / 2.0 MiB · 2.0 MiB/s')
      await act(async () => { outcome.resolve(Response.json({ status: 'timeout' })) })
      expect(container.textContent).toContain(zh['manage.cliResult.timeout'])
      await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
      expect(polls).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })

  it('offers the exact CLI build for confirmation before installing and rechecking models', async () => {
    policyOverrides.codex = { profileEnabled: true, enabledAtLoad: true, registered: true, runtimePathEditable: true, cliInstallEnabled: true }
    const ticket = '2fc31df7-1878-4f96-af04-6821f36ee189'
    const requests: unknown[] = []
    const original = fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== CLI_INSTALL_ROUTE) return original(url, init)
      const data = JSON.parse(String(init?.body))
      if (data.action === 'pending') return Response.json(null)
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

  it('offers automatic setup before a manual path and rechecks the downloaded build after external sign-in', async () => {
    policyOverrides.copilot = { profileEnabled: true, enabledAtLoad: true, registered: true, runtimePathEditable: true,
      cliInstallEnabled: true, runtime: { status: 'unavailable' } }
    const ticket = '2fc31df7-1878-4f96-af04-6821f36ee189'
    const actions: string[] = []
    const original = fetch
    let waiting = false
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url !== CLI_INSTALL_ROUTE) return original(url, init)
      const { action } = JSON.parse(String(init?.body))
      actions.push(action)
      if (action === 'pending') return Response.json(waiting ? { kind: 'resume', version: '1.2.3', ticket } : null)
      if (action === 'plan') return Response.json({ kind: 'install', version: '1.2.3', ticket, url: 'https://docs.github.com/', channel: 'npm' })
      waiting = !waiting
      return Response.json({ status: waiting ? 'authentication-required' : 'ready', version: '1.2.3' })
    })
    await render()
    await openHarness(zh['harness.copilot'])
    const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === label)!
    expect(button(zh['manage.runtimePathAdvanced']).getAttribute('aria-expanded')).toBe('false')
    await click(button(zh['manage.cliPrepare']))
    await click(button(zh['manage.cliConfirm']))
    expect(container.textContent).toContain(zh['manage.cliPendingHint'])
    await openHarness(zh['harness.copilot'])
    await openHarness(zh['harness.copilot'])
    expect(container.textContent).toContain(zh['manage.cliPendingHint'])
    await click(button(zh['manage.cliRecheck']))
    expect(actions).toEqual(['pending', 'plan', 'install', 'pending', 'pending', 'install'])
    expect(container.textContent).toContain(zh['manage.cliResult.ready'])
  })

  it.each(['win32', 'darwin'])('limits the Kimi Git Bash handshake hint to Windows (%s)', async platform => {
    policyOverrides.kimi = { profileEnabled: true, enabledAtLoad: true, registered: true, runtimePathEditable: true,
      cliInstallEnabled: true, runtime: { status: 'unavailable' } }
    const original = fetch
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url !== CLI_INSTALL_ROUTE) return original(url, init)
      const { action } = JSON.parse(String(init?.body))
      if (action === 'pending') return Response.json(null)
      if (action === 'plan') return Response.json({ kind: 'install', version: '2.10.1', channel: 'Kimi',
        url: 'https://cdn.kimi.com/', ticket: '2fc31df7-1878-4f96-af04-6821f36ee189' })
      return Response.json({ status: 'protocol-failed', version: '2.10.1' })
    })
    document.documentElement.dataset.platform = platform
    try {
      await render()
      await openHarness('Kimi Code')
      const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === label)!
      await click(button(zh['manage.cliPrepare']))
      await click(button(zh['manage.cliConfirm']))
      expect(container.textContent).toContain(zh['manage.cliResult.protocol-failed'])
      expect(container.textContent?.includes(zh['manage.kimiGitHint'])).toBe(platform === 'win32')
    } finally { delete document.documentElement.dataset.platform }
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
    expect(container.textContent).toContain('CC Switch')
    expect(container.textContent).not.toContain('ACP request failed')
    expect([...find<HTMLSelectElement>('#federated-default-codex').options].map(option => option.value)).toContain('codex-native-model')
  })

  const desktop = 'C:\\Apps\\Antigravity\\Antigravity.exe'
  const agy = 'C:\\CLI Tools\\agy.exe'
  const agyField = () => find<HTMLInputElement>('input[aria-label="Antigravity 运行组件路径"]')
  const agyCheck = () => find<HTMLButtonElement>('[aria-label="Antigravity 检测并刷新"]')
  const agyPolicy = { profileEnabled: true, enabledAtLoad: true, registered: true, runtimePathEditable: true }
  it.each(['codex', 'claude', 'zcode', 'copilot', 'opencode', 'cursor', 'grok', 'kimi'] as const)(
    'checks the edited %s path and keeps a failed check visible despite cached models and quota reads', async id => {
      const oldPath = `/old/${id}`
      const path = `/new CLI/${id}`
      const events = createNativeCatalogEvents()
      const invalidate = vi.fn()
      onTestFinished(watchCatalogChanges(window, invalidate))
      settings = { ...settings, detectedHarnesses: [id], ...(id === 'claude'
        ? { claudeRuntime: { source: 'custom', path: oldPath } as const } : { runtimePaths: { [id]: oldPath } }) }
      policyOverrides[id] = { ...agyPolicy, runtime: { status: 'resolved', executable: oldPath } }
      await render({ subscribeNativeCatalog: events.subscribe })
      const name = zh[`harness.${id}`]
      await openHarness(name)
      expect(loadModels).toHaveBeenCalledWith(id, false)
      const label = id === 'claude' ? zh['manage.claudePath'] : `${name} ${zh['manage.runtimePath']}`
      const field = () => find<HTMLInputElement>(`input[aria-label="${label}"]`)
      const check = () => find<HTMLButtonElement>(`button[aria-label="${name} ${zh['manage.check']}"]`)
      await fill(field(), path)
      loadModels.mockClear()
      loadRuntime.mockClear()
      failSave = true
      await click(check())
      expect(invalidate).not.toHaveBeenCalled()
      expect(loadRuntime.mock.calls.some(([, probe]) => probe)).toBe(false)
      expect(loadModels).not.toHaveBeenCalled()
      expect(field().value).toBe(path)
      failSave = false
      policyOverrides[id] = { ...agyPolicy, runtime: { status: 'resolved', executable: path, version: '2.0.0' } }
      readQuota.mockImplementation(async key => ({ status: key === id ? 'not-loaded' : 'unsupported' }))
      loadModels.mockResolvedValueOnce({ ok: false, error: 'offline' })
      await click(check())
      expect(invalidate.mock.calls).toEqual([[id, false]])
      expect(patches.at(-1)).toEqual(id === 'claude' ? { claudeRuntime: { source: 'custom', path } } : { runtimePaths: { [id]: path } })
      expect(loadRuntime.mock.calls.filter(([, probe]) => probe)).toEqual([[id, true]])
      expect(loadModels.mock.calls).toEqual([[id, true]])
      expect(container.textContent).toContain(zh['manage.modelsError'])
      await act(async () => { events.publish({ harness: id, result: { ok: true, source: 'native',
        models: [{ id: 'cached', name: 'Saved model' }], needsRefresh: true } }) })
      expect(container.textContent).toContain(zh['manage.modelsError'])
      await openGuide()
      expect(find(`[data-engine="${id}"]`).textContent).toContain(zh['setup.issue'])
      expect(find(`[data-engine="${id}"]`).textContent).not.toContain(zh['setup.reusable'])
      await click(find(`[data-engine="${id}"]`))
      const retry = () => click([...container.querySelectorAll('button')].find(button => button.textContent === zh['manage.check'])!)
      policyOverrides[id] = { ...agyPolicy, runtime: { status: id === 'zcode' || isAcpHarness(id) ? 'resolved' : 'verified', executable: path, version: '2.0.0' } }
      loadModels.mockResolvedValueOnce({ ok: true, source: 'profile', models: [{ id: 'fallback', name: 'Fallback' }] })
      await retry()
      expect(find(`[data-engine="${id}"]`).textContent).toContain(zh['setup.notVerified'])
      expect(container.textContent).toContain(zh['setup.listUnverified'])
      loadModels.mockResolvedValueOnce({ ok: true, source: 'native', needsRefresh: true, models: [{ id: 'cached', name: 'Saved model' }] })
      await retry()
      expect(find(`[data-engine="${id}"]`).textContent).toContain(zh['setup.notVerified'])
      expect(container.textContent).toContain(zh['setup.listUnverified'])
      await retry()
      expect(find(`[data-engine="${id}"]`).textContent).toContain(zh[id === 'zcode' ? 'setup.notVerified' : 'setup.reusable'])
      expect(container.textContent).toContain(zh[id === 'zcode' ? 'setup.zcodeRegistry' : 'setup.listHint'])
    },
  )

  const savedDesktop = () => {
    settings = { ...settings, runtimePaths: { antigravity: desktop } }
    policyOverrides.antigravity = { ...agyPolicy, appliedRuntimePath: desktop, runtime: { status: 'unavailable', executable: desktop } }
  }

  it('shows the actual Antigravity desktop pin and checks the edited CLI only after saving it', async () => {
    savedDesktop()
    await render()
    await openGuide()
    await click(find('[data-engine="antigravity"]'))
    expect(container.textContent).toContain(desktop)
    expect(container.textContent).toContain('请选择 Antigravity CLI（agy.exe）')
    await click([...container.querySelectorAll('button')].find(b => b.textContent === zh['setup.more'])!)
    expect(agyField().value).toBe(desktop)
    expect(container.textContent).toContain('请选择 Antigravity CLI（agy.exe）')
    await fill(agyField(), 'D:/Bad/ANTIGRAVITY.EXE')
    expect(agyField().getAttribute('aria-invalid')).toBe('true')
    expect(agyCheck().disabled).toBe(true)
    expect(patches).toEqual([])
    await fill(agyField(), ` ${agy} `)
    expect(patches).toEqual([])
    loadRuntime.mockImplementationOnce(async () => {
      expect(settings.runtimePaths?.antigravity).toBe(agy)
      return { ...agyPolicy, appliedRuntimePath: agy, runtime: { status: 'verified', executable: agy, version: '1.6.0' } }
    })
    await click(agyCheck())
    expect(patches).toEqual([{ runtimePaths: { antigravity: agy } }])
    expect(loadRuntime.mock.calls.filter(([, probe]) => probe)).toEqual([['antigravity', true]])
    expect(loadModels.mock.calls).toEqual([['antigravity', true]])
    expect(container.textContent).toContain('1.6.0')
    expect(container.textContent).not.toContain(desktop)
    expect(container.textContent).not.toContain('重启 DSH 后应用此更改')
    expect(find<HTMLSelectElement>('#federated-default-antigravity').options[1]?.value).toBe('antigravity-native-model')
  })

  it('does not probe the old Antigravity path after a failed save and rechecks on Save and clearing with Enter', async () => {
    savedDesktop()
    await render()
    await openHarness('Antigravity')
    await fill(agyField(), agy)
    failSave = true
    await click(agyCheck())
    expect(patches).toEqual([{ runtimePaths: { antigravity: agy } }])
    expect(loadRuntime.mock.calls.some(([, probe]) => probe)).toBe(false)
    expect(loadModels).not.toHaveBeenCalled()
    expect(agyField().value).toBe(agy)
    expect(agyField().getAttribute('aria-invalid')).toBe('true')
    failSave = false
    policyOverrides.antigravity = { ...agyPolicy, appliedRuntimePath: agy, runtime: { status: 'verified', executable: agy } }
    await click([...container.querySelectorAll('button')].find(b => b.textContent === zh['manage.runtimePathSave'])!)
    expect(loadModels.mock.calls).toEqual([['antigravity', true]])
    policyOverrides.antigravity = { ...agyPolicy, cliInstallEnabled: true, runtime: { status: 'verified', executable: 'D:/Auto/agy.exe' } }
    await change(agyField(), '')
    await act(async () => { Simulate.keyDown(agyField(), { key: 'Enter' }) })
    expect(patches.at(-1)).toEqual({ runtimePaths: { antigravity: '' } })
    expect(loadModels.mock.calls).toEqual([['antigravity', true], ['antigravity', true]])
    expect(container.textContent).toContain('D:/Auto/agy.exe')
    expect(container.textContent).not.toContain('重启 DSH 后应用此更改')
  })

  it.each([['acp-launch', '无法启动 ACP'], ['acp-initialize', 'initialize'], ['acp-session', 'session/new']] as const)(
    'distinguishes an Antigravity version from a failed %s check in both settings views', async (errorCode, stage) => {
      settings = { ...settings, detectedHarnesses: ['antigravity'] }
      policyOverrides.antigravity = { ...agyPolicy, runtime: { status: 'verified', executable: agy, version: '1.6.0' } }
      await render()
      await openGuide()
      await click(find('[data-engine="antigravity"]'))
      expect(find('[data-engine="antigravity"]').textContent).not.toContain(zh['setup.reusable'])
      loadModels.mockResolvedValueOnce({ ok: false, errorCode, error: 'private diagnostic' })
      await click([...container.querySelectorAll('button')].find(b => b.textContent === zh['manage.check'])!)
      expect(container.textContent).toContain('1.6.0')
      expect(container.textContent).toContain(stage)
      expect(container.textContent).not.toContain(zh['setup.detected'])
      expect(container.textContent).not.toContain('private diagnostic')
      expect(find('[data-engine="antigravity"]').textContent).toContain(zh['setup.issue'])
      await click([...container.querySelectorAll('button')].find(b => b.textContent === zh['setup.more'])!)
      expect(container.textContent).toContain(stage)
      await click(agyCheck())
      expect(container.textContent).not.toContain(stage)
      await openGuide()
      await click(find('[data-engine="antigravity"]'))
      expect(find('[data-engine="antigravity"]').textContent).toContain(zh['setup.reusable'])
      expect(container.textContent).toContain(zh['setup.detected'])
    },
  )

  it('uses the Windows Desktop file bridge for an Antigravity CLI draft without running it on selection', async () => {
    savedDesktop()
    document.documentElement.dataset.platform = 'win32'
    const pathFor = vi.fn(() => agy)
    vi.stubGlobal('__DSH_HOST_PATHS__', { pathFor })
    try {
      await render()
      await openHarness('Antigravity')
      const picker = find<HTMLInputElement>('input[type=file][accept=".exe"]')
      const open = vi.spyOn(picker, 'click').mockImplementation(() => {})
      await click([...container.querySelectorAll('button')].find(b => b.textContent === zh['manage.chooseAgy'])!)
      expect(open).toHaveBeenCalledOnce()
      const selected = new File([], 'agy.exe')
      Object.defineProperty(picker, 'files', { value: [selected] })
      await act(async () => { picker.dispatchEvent(new Event('change', { bubbles: true })) })
      expect(pathFor).toHaveBeenCalledWith(selected)
      expect(agyField().value).toBe(agy)
      expect(patches).toEqual([])
      expect(loadRuntime.mock.calls.every(([, probe]) => !probe)).toBe(true)
      policyOverrides.antigravity = { ...agyPolicy, appliedRuntimePath: agy, runtime: { status: 'verified', executable: agy } }
      await click(agyCheck())
      expect(patches).toEqual([{ runtimePaths: { antigravity: agy } }])
      expect(loadModels.mock.calls).toEqual([['antigravity', true]])
    } finally {
      delete document.documentElement.dataset.platform
    }
  })

  it('directs a profile-pinned desktop executable to the profile, without an editable override', async () => {
    policyOverrides.antigravity = { ...agyPolicy, runtimePathEditable: false, runtime: { status: 'unavailable', executable: desktop } }
    await render()
    await openHarness('Antigravity')
    expect(container.textContent).toContain(zh['manage.agyProfile'])
    expect(container.querySelector('input[aria-label="Antigravity 运行组件路径"]')).toBeNull()
    expect(agyCheck().disabled).toBe(true)
    expect(loadModels).not.toHaveBeenCalled()
  })

  it('invalidates the picker only on a confirmed Antigravity save and shows a failed check after the switch', async () => {
    savedDesktop()
    const invalidate = vi.fn()
    const dispose = watchCatalogChanges(window, invalidate)
    try {
      await render()
      await openHarness('Antigravity')
      await fill(agyField(), agy)
      failSave = true
      await click(agyCheck())
      expect(invalidate).not.toHaveBeenCalled()
      failSave = false
      policyOverrides.antigravity = { ...agyPolicy, runtime: { status: 'verified', executable: agy } }
      loadModels.mockResolvedValueOnce({ ok: false, errorCode: 'acp-session' })
      await click(agyCheck())
      expect(invalidate.mock.calls).toEqual([['antigravity', false]])
      await openGuide()
      await click(find('[data-engine="antigravity"]'))
      expect(container.textContent).toContain(zh['manage.acpSessionFailed'])
    } finally { dispose() }
  })

  it('does not let quota reads or cached catalogs replace an explicit Antigravity diagnosis', async () => {
    const events = createNativeCatalogEvents()
    const cached = { ok: true, source: 'native', models: [{ id: 'cached', name: 'Saved model' }] } as const
    const publish = () => events.publish({ harness: 'antigravity', result: cached })
    savedDesktop()
    readQuota.mockImplementation(async id => ({ status: id === 'antigravity' ? 'not-loaded' : 'unsupported' }))
    await render({ subscribeNativeCatalog: events.subscribe })
    await openHarness('Antigravity')
    await fill(agyField(), agy)
    policyOverrides.antigravity = { ...agyPolicy, appliedRuntimePath: agy, runtime: { status: 'verified', executable: agy } }
    loadModels.mockResolvedValueOnce({ ok: false, errorCode: 'acp-initialize' })
    await click(agyCheck())
    expect(readQuota).toHaveBeenCalledWith('antigravity')
    expect(loadModels.mock.calls).toEqual([['antigravity', true]])
    await act(async () => { publish() })
    expect(container.textContent).toContain(zh['manage.acpInitializeFailed'])
    await click(agyCheck())
    await act(async () => { publish() })
    await openGuide()
    expect(find('[data-engine="antigravity"]').textContent).toContain(zh['setup.reusable'])
    expect(loadModels.mock.calls).toEqual([['antigravity', true], ['antigravity', true]])
  })

  it('keeps the new Antigravity selection if the previous directory finishes last', async () => {
    const old = Promise.withResolvers<Awaited<ReturnType<HarnessModelLoader>>>()
    settings = { ...settings, runtimePaths: { antigravity: 'C:/old/agy.exe' } }
    policyOverrides.antigravity = { ...agyPolicy, runtime: { status: 'resolved', executable: 'C:/old/agy.exe' } }
    loadModels.mockImplementationOnce(() => old.promise)
    await render()
    await openHarness('Antigravity')
    await fill(agyField(), agy)
    policyOverrides.antigravity = { ...agyPolicy, appliedRuntimePath: agy, runtime: { status: 'verified', executable: agy } }
    await click(agyCheck())
    expect(loadModels.mock.calls).toEqual([['antigravity', false], ['antigravity', true]])
    await act(async () => { old.resolve({ ok: true, models: [{ id: 'old', name: 'Stale row' }] }) })
    expect(container.textContent).not.toContain('Stale row')
    expect(find<HTMLSelectElement>('#federated-default-antigravity').options[1]?.value).toBe('antigravity-native-model')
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
    expect(container.textContent).not.toContain('重启 DSH 后应用此更改')
    expect(loadModels).toHaveBeenCalledWith('codex', true)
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

  it.each(['Antigravity', 'Cursor', 'Grok CLI', 'Kimi Code', 'GitHub Copilot', 'OpenCode'])('offers %s as a settings opt-in', async name => {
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
    await tab('工具与提示词')
    await click([...container.querySelectorAll('button')].find(b => b.textContent === zh['capabilities.view.custom'])!)
    expect(promptPanel('shared').querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true)
    const textarea = promptPanel('shared').querySelector('textarea')!
    expect(textarea.value).toBe('')
    await change(textarea, 'Keep my draft')
    await tab('常规')
    await tab('工具与提示词')
    expect(promptPanel('shared').querySelector('textarea')?.value).toBe('Keep my draft')
    await act(async () => { Simulate.blur(promptPanel('shared').querySelector('textarea')!) })
    expect(settings.systemPromptAppend?.text).toBe('Keep my draft')
  })

  it('shows unsynced text with a retry that writes it, without a save button', async () => {
    await render()
    await tab('工具与提示词')
    await click([...container.querySelectorAll('button')].find(b => b.textContent === zh['capabilities.view.custom'])!)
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
    await tab('工具与提示词')
    await click([...container.querySelectorAll('button')].find(b => b.textContent === zh['capabilities.view.custom'])!)
    await promptScope('Claude Code')
    const editor = promptPanel('claude')
    await fill(editor.querySelector('textarea')!, 'Claude only')
    expect(patches).toEqual([{ harnessSystemPrompts: { claude: { text: 'Claude only' } } }])
  })

  it('toggles a local extension without offering registry replacement and reports restart requirements', async () => {
    const setBundleEnabled = vi.fn(async () => ({ ok: true as const, value: { application: 'restart-required' } }))
    const manager = { listBundles: async () => ({ ok: true as const, value: [] }), setBundleEnabled }
    await render({ loadExtensions: async () => ({ manager, bundles: [{ name: 'dsh-side-chat', enabled: false, source: 'link:/chat' }] }) })
    await tab('扩展功能')
    const panel = find<HTMLElement>('[id$="-extensions-panel"]')
    expect(panel.textContent).not.toMatch(/这两个插件均可独立使用|检查更新/)
    await click(find<HTMLInputElement>('[aria-label="侧边对话"]'))
    expect(setBundleEnabled).toHaveBeenCalledWith('dsh-side-chat', true)
    expect(panel.textContent).toContain('重启 DSH 后生效')
  })

  it('keeps live connectivity visible when management is unavailable', async () => {
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/dsh-side-chat/api/together-status') {
        return new Response(JSON.stringify({ detected: true, apiVersion: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return originalFetch(input, init)
    }))
    await render({ loadExtensions: async () => { throw new Error('denied') } })
    await tab('扩展功能')
    const panel = find<HTMLElement>('[id$="-extensions-panel"]')
    expect(panel.textContent).toContain('已连接')
    expect(panel.textContent).toContain('智能标题')
    expect(panel.textContent).toContain('CC Switch')
    expect(panel.textContent).not.toContain('Orbit 调度台')
    expect(panel.querySelectorAll('[role="alert"]')).toHaveLength(1)
    expect(panel.textContent).toContain('denied')
    expect(panel.textContent).not.toContain('未安装')
  })

  it('hosts registered extension settings in-place and falls back to Plugin Manager detail links', async () => {
    const close = vi.fn()
    const openPluginBundle = vi.fn()
    const manager = { listBundles: async () => ({ ok: true as const, value: [] }) }
    const snapshot = {
      togetherEntries: new Map([
        ['dsh-side-chat', { key: 'dsh-side-chat', label: '侧边对话' }],
        ['custom-ext', { key: 'custom-ext', label: '自定义扩展' }],
      ]),
      officialBundleConfigs: new Set(['dsh-smart-titles']),
    }
    const extensionSettings = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
    }
    const renderSlot = vi.fn((slotName: string, owner: { host: string; back: () => void }, opts?: { entryKey?: string }) =>
      createElement('div', { 'data-rendered-slot': `${slotName}:${opts?.entryKey}:${owner.host}` }, `Settings for ${opts?.entryKey}`),
    )
    await render({
      close,
      openPluginBundle,
      extensionSettings,
      renderSlot,
      loadExtensions: async () => ({
        manager,
        bundles: [
          { name: '@harness-together/side-chat', enabled: true, version: '0.1.1' },
          { name: 'dsh-smart-titles', enabled: true, version: '0.1.0', source: 'link:/dev/smart-titles' },
        ],
      }),
    })
    await tab('扩展功能')
    const panel = find<HTMLElement>('[id$="-extensions-panel"]')
    expect(panel.textContent).toContain('侧边对话')
    expect(panel.textContent).toContain('智能标题')
    expect(panel.textContent).toContain('自定义扩展')
    expect(panel.textContent).toContain('CC Switch')
    expect(panel.textContent).not.toContain('Orbit 调度台')

    // Click Side Chat's Settings button -> opens in-place subview
    const settingsButtons = [...panel.querySelectorAll<HTMLButtonElement>('button')].filter(b => (b.getAttribute('aria-label') || b.textContent) === '设置')
    expect(settingsButtons).toHaveLength(3)
    // "插件详情" button is removed from row controls
    expect([...panel.querySelectorAll<HTMLButtonElement>('button')].some(b => (b.getAttribute('aria-label') || b.textContent) === '插件详情')).toBe(false)
    await click(settingsButtons[0]!)
    expect(panel.querySelector('[data-extension-settings="dsh-side-chat"]')).not.toBeNull()
    expect(panel.textContent).toContain('Settings for dsh-side-chat')
    expect(renderSlot).toHaveBeenCalledWith(
      'federated-harness.extension.settings',
      expect.objectContaining({ host: 'together', closeSettings: close }),
      { entryKey: 'dsh-side-chat' },
    )

    // Jump from subview header directly to Plugin Manager detail page
    const openInPlugins = [...panel.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '在插件页中打开')!
    await click(openInPlugins)
    expect(close).toHaveBeenCalledTimes(1)
    expect(openPluginBundle).toHaveBeenCalledWith('@harness-together/side-chat')

    // Go back to Extensions list
    const backBtn = [...panel.querySelectorAll<HTMLButtonElement>('button')].find(b => b.getAttribute('aria-label') === '返回扩展列表')!
    await click(backBtn)
    expect(panel.querySelector('[data-extension-settings]')).toBeNull()

    // Click Smart Titles's Settings button (only registered on official plugins.bundle.config) -> jumps to Plugin Manager detail
    const smartTitlesSettings = [...panel.querySelectorAll<HTMLButtonElement>('button')].filter(b => (b.getAttribute('aria-label') || b.textContent) === '设置')[1]!
    await click(smartTitlesSettings)
    expect(close).toHaveBeenCalledTimes(2)
    expect(openPluginBundle).toHaveBeenCalledWith('dsh-smart-titles')
  })

  it('previews the exact local extension before explicit installation', async () => {
    const inspect = vi.fn(async () => ({ ok: true as const, value: { status: 'accepted', kind: 'path', name: 'dsh-cc-switch', version: '1.2.3', bundle: true } }))
    const installBundle = vi.fn(async () => ({ ok: true as const, value: { application: 'applied' } }))
    const manager = { listBundles: async () => ({ ok: true as const, value: [] }), inspect, installBundle }
    await render({ loadExtensions: async () => ({ manager, bundles: [] }) })
    await tab('扩展功能')
    const panel = find<HTMLElement>('[id$="-extensions-panel"]')
    const action = (label: string) => [...panel.querySelectorAll('button')].find(button => (button.getAttribute('aria-label') || button.textContent) === label)!
    await click(action('本地安装'))
    await change(panel.querySelector('input')!, '/trusted/chat')
    await act(async () => { Simulate.submit(panel.querySelector('form')!) })
    expect(panel.textContent).toContain('1.2.3')
    expect(installBundle).not.toHaveBeenCalled()
    await click(action('安装但暂不启用'))
    expect(installBundle).toHaveBeenCalledOnce()
  })

  it('only probes optional bundles on demand and delegates management to the host', async () => {
    const loadExtensions = vi.fn(async () => ({ manager: { listBundles: async () => ({ ok: true as const, value: [] }) }, bundles: [{ name: '@harness-together/side-chat', enabled: false, version: '0.1.0' }] }))
    const openPlugins = vi.fn()
    await render({ loadExtensions, openPlugins })
    expect(loadExtensions).not.toHaveBeenCalled()
    await tab('扩展功能')
    expect(container.textContent).toContain('已禁用')
    expect(container.textContent).toContain('未安装')
    await click([...container.querySelectorAll('button')].find(item => item.textContent === '插件管理器')!)
    expect(openPlugins).toHaveBeenCalledOnce()
  })

  it('lists Goal Plus and opens rich-text introductions with interactive illustrations for every curated extension', async () => {
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/dsh-goal-plus/status') {
        return new Response(JSON.stringify({ ok: true, apiVersion: 1, name: 'goal-plus' }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return originalFetch(input, init)
    }))
    const manager = { listBundles: async () => ({ ok: true as const, value: [] }) }
    await render({
      loadExtensions: async () => ({
        manager,
        bundles: [
          { name: 'dsh-goal-plus', enabled: true, version: '0.1.1', source: 'link:/dev/dsh-goal-plus' },
        ],
      }),
    })
    await tab('扩展功能')
    const panel = find<HTMLElement>('[id$="-extensions-panel"]')
    expect(panel.textContent).not.toContain('Orbit 调度台')
    expect(panel.textContent).toContain('侧边对话')
    expect(panel.textContent).toContain('智能标题')
    expect(panel.textContent).toContain('增强目标')

    // Open Goal Plus rich-text introduction
    const introButtons = [...panel.querySelectorAll<HTMLButtonElement>('button')].filter(b => (b.getAttribute('aria-label') || b.textContent) === '介绍')
    expect(introButtons).toHaveLength(8)
    expect(panel.textContent).toContain('CC Switch')
    expect(panel.textContent).toContain('智能界面')
    expect(panel.textContent).toContain('外观风格')
    expect(panel.textContent).toContain('消息回溯')
    expect(panel.textContent).toContain('远程主机')
    await click(introButtons[3]!)
    const introView = panel.querySelector<HTMLElement>('[data-extension-intro="dsh-goal-plus"]')
    expect(introView).not.toBeNull()
    expect(introView?.textContent).toContain('常用命令速查')
    expect(introView?.querySelectorAll('code').length).toBeGreaterThan(3)
    expect(introView?.querySelectorAll('table').length).toBe(1)
    expect(introView?.querySelector('svg[role="img"]')).not.toBeNull()

    // Switch illustration tabs & open lightbox zoom
    const galleryTabs = [...(introView?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])]
    expect(galleryTabs).toHaveLength(2)
    await click(galleryTabs[1]!)
    expect(galleryTabs[1]?.getAttribute('aria-selected')).toBe('true')
    const zoomBtn = [...(introView?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(b => b.textContent === '放大查看')!
    await click(zoomBtn)
    const dialog = introView?.querySelector<HTMLElement>('[role="dialog"]')
    expect(dialog).not.toBeNull()
    const closeBtn = [...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(b => b.textContent === '关闭预览')!
    await click(closeBtn)
    expect(introView?.querySelector('[role="dialog"]')).toBeNull()

    // Return to extensions list
    const backBtn = introView?.querySelector<HTMLButtonElement>('button[aria-label="返回扩展列表"]')!
    await click(backBtn)
    expect(panel.querySelector('[data-extension-intro]')).toBeNull()
    expect(panel.textContent).toContain('增强目标')
  })

  it('supports keyboard tab navigation and keeps delivery automatic without remote-workspace controls', async () => {
    await render()
    const topTabs = [...container.querySelectorAll('[role="tablist"]')][0]?.querySelectorAll('[role="tab"]')
    expect([...topTabs ?? []].map(item => item.querySelectorAll('[aria-hidden="true"] svg').length)).toEqual([1, 1, 1, 1, 1, 1])
    const first = find<HTMLButtonElement>('[role="tab"]')
    await act(async () => { Simulate.keyDown(first, { key: 'ArrowRight' }) })
    expect(document.activeElement?.textContent).toBe('工具与提示词')
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('工具与提示词')
    const selected = find<HTMLButtonElement>('[role="tab"][aria-selected="true"]')
    const panel = find<HTMLElement>(`[id="${selected.getAttribute('aria-controls') ?? ''}"]`)
    await click([...panel.querySelectorAll<HTMLButtonElement>('button')]
      .find(item => item.textContent === '查看始终可用的工具')!)
    expect(panel.querySelector('[title="dt_present"]')?.textContent).toBe('交付文件')
    expect(panel.querySelector('[title="dsh_skill_read"] svg')).not.toBeNull()
    expect(panel.textContent).not.toContain('dt_present')
    expect(panel.textContent).not.toMatch(/remote_exec|remote_read_file|远程工作区工具|远程工具模式/)
    expect(catalogReads).toBe(1)
  })

  it('shows plugin-managed prompts as locked in the prompt selector and matrix, without a second switch', async () => {
    managedPrompt = true
    settings.dshPromptSections = { shared: { 'intelligent-ui:openui': false }, harnesses: { codex: { 'intelligent-ui:openui': 'off' } } }
    await render()
    await tab('工具与提示词')
    const bundleControl = find<HTMLInputElement>('input[aria-label="智能界面"]')
    expect(bundleControl.checked).toBe(true)
    expect(bundleControl.disabled).toBe(true)
    expect(container.textContent).toContain('随插件启用')
    await click(find<HTMLButtonElement>('button[aria-label*="智能界面"]'))
    const control = find<HTMLInputElement>('input[aria-label="统一 · intelligent-ui:openui"]')
    expect(control.checked).toBe(true)
    expect(control.disabled).toBe(true)
    const press = async (label: string) => click([...container.querySelectorAll('button')].find(b => b.textContent === label)!)
    await press('预览')
    expect(container.textContent).toContain('Brief guidance')
    await press(zh['capabilities.view.matrix'])
    const cells = [...container.querySelectorAll<HTMLButtonElement>('button[aria-pressed][aria-label*="intelligent-ui:openui"]')]
    expect(cells.length).toBeGreaterThan(1)
    expect(cells.every(cell => cell.disabled && cell.getAttribute('aria-pressed') === 'true')).toBe(true)
    await press('清空筛选的统一勾选')
    await tab('扩展功能')
    managedPrompt = false
    await tab('工具与提示词')
    expect(container.textContent).not.toContain('随插件启用')
    expect(patches).toEqual([])
  })

  it('finds and shares a single built-in web tool by name', async () => {
    await render()
    await tab('工具与提示词')
    await change(find<HTMLInputElement>('input[type="search"]'), 'web_s')
    expect(container.querySelector('input[aria-label="web_fetch"]')).toBeNull()
    const search = find<HTMLInputElement>('input[aria-label="web_search"]')
    expect(search.checked).toBe(false)
    await click(search)
    expect(patches).toEqual([{ sharedTools: { web_search: true } }])
  })

  it('toggles the entire MCP group even when the search matches just one member', async () => {
    await render()
    await tab('工具与提示词')
    await change(find<HTMLInputElement>('input[type="search"]'), 'Matching item')
    await click(find<HTMLInputElement>('input[aria-label="example"]'))
    expect(patches).toEqual([{ sharedTools: { mcp__example__match: true, mcp__example__other: true } }])
  })

  it('shows configured member tools as automatic rather than optional sharing switches', async () => {
    settings.team = { allowSubagents: false, members: [{ id: 'review', name: '专家', harness: 'codex', model: 'custom-model', description: '复杂任务', instructions: '' }] }
    await render()
    await tab('工具与提示词')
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
    await tab('工具与提示词')
    const catalog = find<HTMLElement>(`section[aria-label="${zh['capabilities.view.bundles']}"]`)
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
    await click(action(zh['capabilities.bulk.enableAll']))
    expect(patches).toEqual([{ sharedTools: { mcp__example__match: true, mcp__example__other: true } }])
    patches.length = 0
    await click(action(zh['capabilities.bulk.disableAll']))
    expect(patches).toEqual([{ sharedTools: { mcp__example__match: false, mcp__example__other: false } }])
  })

  it('disables the page after a failed initial read and loads the real settings on retry', async () => {
    failLoad = true
    await render()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('读取设置失败')
    failLoad = false
    settings = { dshRemoteMode: 'native', systemPromptAppend: { enabled: false, text: 'Previously saved' } }
    await click(find<HTMLButtonElement>('[role="alert"] button'))
    await tab('工具与提示词')
    await click([...container.querySelectorAll('button')].find(b => b.textContent === zh['capabilities.view.custom'])!)
    expect(promptPanel('shared').querySelector('textarea')?.value).toBe('Previously saved')
    expect(promptPanel('shared').querySelector<HTMLInputElement>('input')?.checked).toBe(false)
    expect(patches).toEqual([])
  })
})
