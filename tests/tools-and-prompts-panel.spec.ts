// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToolsAndPromptsPanel } from '../src/client/ToolsAndPromptsPanel.tsx'
import type { HarnessSettingsModel, SettingsPatch } from '../src/client/settingsState.ts'
import type { RemoteBridgeSettings } from '../src/remote-bridge.ts'
import { zh } from '../src/client/locales.ts'
import {
  CORE_PROMPTS_BUNDLE_ID,
  OFFICIAL_STANDALONE_BUNDLE_ID,
  SHARED_CAPABILITIES_CATALOG_ROUTE,
  type SharedCapabilitiesCatalog,
} from '../src/plugin-bundles-contract.ts'
import { COLLABORATION_SYSTEM_PROMPT, mergeDshPromptSelections } from '../src/system-prompts.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconAgentPresetOutlineRegular: () => createElement('svg'),
  IconBrowseOutlineRegular: () => createElement('svg'),
  IconCheckCircleOutlineRegular: () => createElement('svg'),
  IconChecklistOutlineRegular: () => createElement('svg'),
  IconClockOutlineRegular: () => createElement('svg'),
  IconCloseOutlineRegular: () => createElement('svg'),
  IconCodeOutlineRegular: () => createElement('svg'),
  IconContextInjectionOutlineRegular: () => createElement('svg'),
  IconEditOutlineRegular: () => createElement('svg'),
  IconFolderOpenOutlineRegular: () => createElement('svg'),
  IconGoalOutlineRegular: () => createElement('svg'),
  IconInspectOutlineRegular: () => createElement('svg'),
  IconListPenOutlineRegular: () => createElement('svg'),
  IconPanelLeftOutlineRegular: () => createElement('svg'),
  IconPauseOutlineRegular: () => createElement('svg'),
  IconPlayOutlineRegular: () => createElement('svg'),
  IconPlusOutlineRegular: () => createElement('svg'),
  IconSendOutlineRegular: () => createElement('svg'),
  IconShareOutlineRegular: () => createElement('svg'),
  IconSkillOutlineRegular: () => createElement('svg'),
  IconSlidersTwoOutlineRegular: () => createElement('svg'),
  IconUserOutlineRegular: () => createElement('svg'),
  IconUsersOutlineRegular: () => createElement('svg'),
  Switch: ({ checked, label, onChange, disabled }: {
    checked: boolean
    label: string
    disabled?: boolean
    onChange: (value: boolean) => void
  }) => createElement('input', {
    type: 'checkbox',
    'aria-label': label,
    checked,
    disabled,
    onChange: (event: { target: { checked: boolean } }) => onChange(event.target.checked),
  }),
}))

const SAMPLE_CATALOG: SharedCapabilitiesCatalog = {
  promptSource: 'live',
  collaborationPrompt: COLLABORATION_SYSTEM_PROMPT,
  automaticallyShared: ['dsh_tool_spawn_team_member', 'dt_create_session'],
  bundles: [
    {
      id: 'plugin:dsh-remote-ssh',
      kind: 'plugin',
      label: 'Remote SSH',
      packageName: 'dsh-remote-ssh',
      description: 'Remote SSH workspace tools',
      source: 'static-scan',
      prompts: [
        {
          name: 'plugin:remote-ssh',
          text: 'Use remote_exec on bound remote hosts.',
          chars: 38,
          category: 'plugin',
          index: 0,
        },
      ],
      tools: [
        { name: 'remote_exec', description: 'Run remote command', shared: false },
        { name: 'remote_ls', description: 'List remote directory', shared: false },
      ],
    },
    {
      id: 'plugin:@harness-together/intelligent-ui',
      kind: 'plugin',
      label: 'Intelligent UI',
      packageName: '@harness-together/intelligent-ui',
      source: 'explicit',
      prompts: [
        {
          name: 'intelligent-ui:openui',
          text: 'Native UI guidance',
          externalText: 'Brief UI guidance',
          chars: 18,
          category: 'plugin',
          index: 1,
          alwaysShared: true,
        },
      ],
      tools: [
        { name: 'artifact', description: 'Create artifact', shared: true, alwaysShared: true },
      ],
    },
    {
      id: 'mcp:paper_library',
      kind: 'mcp',
      label: 'paper_library',
      source: 'mcp',
      prompts: [
        {
          name: 'mcp:paper_library',
          text: 'Paper search rules',
          chars: 18,
          category: 'mcp',
          index: 2,
        },
      ],
      tools: [
        { name: 'mcp__paper_library__search_papers', description: 'Search academic papers', shared: false },
      ],
    },
    {
      id: OFFICIAL_STANDALONE_BUNDLE_ID,
      kind: 'official',
      label: 'Built-in standalone tools',
      source: 'ungrouped',
      prompts: [],
      tools: [
        { name: 'web_search', description: 'Search the web', shared: false },
      ],
    },
    {
      id: CORE_PROMPTS_BUNDLE_ID,
      kind: 'core',
      label: 'DSH system prompts',
      source: 'ungrouped',
      prompts: [
        { name: 'harness:identity', text: 'Core identity prompt', chars: 20, category: 'core', index: 3 },
      ],
      tools: [],
    },
  ],
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === SHARED_CAPABILITIES_CATALOG_ROUTE) {
      return { ok: true, json: async () => SAMPLE_CATALOG }
    }
    throw new Error(`unexpected fetch: ${url}`)
  }))
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  vi.unstubAllGlobals()
})

const t = (key: keyof typeof zh) => zh[key]

function createHarnessModel(initial: RemoteBridgeSettings = { dshRemoteMode: 'native' }) {
  let current = initial
  const patches: SettingsPatch[] = []
  const rerender = async () => {
    await act(async () => {
      root.render(createElement(ToolsAndPromptsPanel, { t, model: modelApi() }))
    })
  }
  const apply = (patch: SettingsPatch) => {
    patches.push(patch)
    current = {
      ...current,
      ...(patch.sharedTools === undefined ? {} : {
        sharedTools: { ...current.sharedTools, ...patch.sharedTools },
      }),
      ...(patch.systemPromptAppend === undefined ? {} : {
        systemPromptAppend: { ...current.systemPromptAppend, ...patch.systemPromptAppend },
      }),
      ...(patch.harnessSystemPrompts === undefined ? {} : {
        harnessSystemPrompts: {
          ...current.harnessSystemPrompts,
          ...Object.fromEntries(Object.entries(patch.harnessSystemPrompts).map(([k, v]) => [
            k, { ...current.harnessSystemPrompts?.[k as keyof typeof current.harnessSystemPrompts], ...v },
          ])),
        },
      }),
      ...(patch.dshPromptSections === undefined ? {} : {
        dshPromptSections: mergeDshPromptSelections(current.dshPromptSections, patch.dshPromptSections) ?? {},
      }),
    }
    void rerender()
  }
  const modelApi = (): HarnessSettingsModel => ({
    get settings() { return current },
    loading: false,
    saving: false,
    saved: false,
    error: undefined,
    reload: () => {},
    refreshDiscovery: async () => {},
    save: apply,
    saveSoon: apply,
    flush: () => {},
    retry: () => {},
  })
  return { rerender, patches, read: () => current }
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('ToolsAndPromptsPanel unified plugin sharing UI', () => {
  it('atomically toggles a plugin bundle tools and prompts with one switch and supports partial state', async () => {
    const harness = createHarnessModel()
    await harness.rerender()
    await flush()

    // Master switch for Remote SSH starts unchecked
    const remoteTitle = zh['extensions.remoteSsh']
    const master = container.querySelector<HTMLInputElement>(`input[aria-label="${remoteTitle}"]`)!
    expect(master).not.toBeNull()
    expect(master.checked).toBe(false)

    // One click enables BOTH prompt section and all tools in one atomic patch
    await act(async () => {
      Simulate.change(master, { target: { checked: true } as unknown as EventTarget & HTMLInputElement })
    })
    expect(harness.patches).toEqual([
      {
        sharedTools: { remote_exec: true, remote_ls: true },
        dshPromptSections: { shared: { 'plugin:remote-ssh': true } },
      },
    ])
    expect(container.querySelector<HTMLInputElement>(`input[aria-label="${remoteTitle}"]`)?.checked).toBe(true)

    // Expand Remote SSH and turn off a single tool -> bundle becomes partial
    const expandBtn = container.querySelector<HTMLButtonElement>(`button[aria-label*="${remoteTitle}"]`)!
    await act(async () => { Simulate.click(expandBtn) })
    const singleTool = container.querySelector<HTMLInputElement>('input[aria-label="remote_ls"]')!
    expect(singleTool.checked).toBe(true)
    await act(async () => {
      Simulate.change(singleTool, { target: { checked: false } as unknown as EventTarget & HTMLInputElement })
    })
    expect(container.textContent).toContain(zh['capabilities.bundle.partial'])
    expect(container.querySelector<HTMLInputElement>(`input[aria-label="${remoteTitle}"]`)?.checked).toBe(false)

    // Managed plugin bundle is locked ON
    const managedSwitch = container.querySelector<HTMLInputElement>(`input[aria-label="${zh['extensions.intelligentUi']}"]`)!
    expect(managedSwitch.checked).toBe(true)
    expect(managedSwitch.disabled).toBe(true)
    expect(container.textContent).toContain(zh['capabilities.bundle.managed'])
  })

  it('renders DSH Plugin Center icons and localized titles/descriptions from installed bundle metadata', async () => {
    const loadExtensions = vi.fn(async () => ({
      manager: { listBundles: async () => ({ ok: true as const, value: [] }) },
      bundles: [
        {
          name: 'dsh-remote-ssh',
          enabled: true,
          meta: {
            title: { zh: '远程 SSH 工作区', en: 'Remote SSH Workspace' },
            description: { zh: '管理远程 SSH 主机并在远端执行命令与读写文件。', en: 'Manage remote SSH hosts.' },
            icon: '/api/plugin-manager/icon/dsh-remote-ssh.svg',
          },
        },
      ],
    }))

    const t = (key: keyof typeof zh) => zh[key] ?? key
    const model: HarnessSettingsModel = {
      settings: { sharedTools: {} },
      loading: false,
      saving: false,
      saved: false,
      error: undefined,
      save: vi.fn(),
      reload: vi.fn(),
      retry: vi.fn(),
      flush: vi.fn(),
    }

    await act(async () => {
      root.render(createElement(ToolsAndPromptsPanel, {
        t: t as never,
        model,
        loadExtensions,
        resolveLocalizedText: (value) => (typeof value === 'string' ? value : value.zh ?? value.en ?? ''),
      }))
    })
    await flush()

    const card = container.querySelector('[data-bundle-id="plugin:dsh-remote-ssh"]')!
    expect(card.textContent).toContain('远程 SSH 工作区')
    expect(card.textContent).toContain('管理远程 SSH 主机并在远端执行命令与读写文件。')
    const iconImg = card.querySelector<HTMLImageElement>('img')
    expect(iconImg).not.toBeNull()
    expect(iconImg?.getAttribute('src')).toBe('/api/plugin-manager/icon/dsh-remote-ssh.svg')
  })

  it('survives a throwing host locale resolver when rendering localized bundle metadata', async () => {
    const harness = createHarnessModel()
    const loadExtensions = vi.fn(async () => ({
      manager: { listBundles: async () => ({ ok: true as const, value: [] }) },
      bundles: [
        {
          name: 'dsh-remote-ssh',
          enabled: true,
          meta: {
            title: { en: 'Remote SSH Workspace', zh: '远程 SSH 工作区' },
            description: { en: 'Manage remote SSH hosts', zh: '管理远程 SSH 主机' },
          },
        },
      ],
    }))
    await act(async () => {
      root.render(createElement(ToolsAndPromptsPanel, {
        t,
        model: {
          settings: harness.read(),
          loading: false,
          saving: false,
          saved: false,
          error: undefined,
          reload: () => {},
          refreshDiscovery: async () => {},
          save: () => {},
          saveSoon: () => {},
          flush: () => {},
          retry: () => {},
        },
        loadExtensions,
        resolveLocalizedText: () => { throw new TypeError("Cannot read properties of undefined (reading 'fallbackChain')") },
      }))
    })
    await flush()

    const card = container.querySelector('[data-bundle-id="plugin:dsh-remote-ssh"]')!
    expect(card.textContent).toContain('远程 SSH 工作区')
    expect(card.textContent).toContain('管理远程 SSH 主机')
  })

  it('auto-expands search hits, switches between Custom Prompts and Prompt Matrix views, and shows auto-injected footer', async () => {
    const harness = createHarnessModel()
    await harness.rerender()
    await flush()

    // Search for an inner tool name -> auto-expands the owning bundle and hides non-matching bundles
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!
    await act(async () => {
      Simulate.change(search, { target: { value: 'web_search' } as unknown as EventTarget & HTMLInputElement })
    })
    expect(container.querySelector('input[aria-label="web_search"]')).not.toBeNull()
    expect(container.querySelector(`input[aria-label="${zh['extensions.remoteSsh']}"]`)).toBeNull()

    // Clear search and expand auto-injected footer
    await act(async () => {
      Simulate.change(search, { target: { value: '' } as unknown as EventTarget & HTMLInputElement })
    })
    const showAlways = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(btn => btn.textContent === zh['handoff.tools.showAlways'])!
    await act(async () => { Simulate.click(showAlways) })
    expect(container.querySelector('[title="dt_present"]')).not.toBeNull()
    expect(container.querySelector('[title="dsh_tool_spawn_team_member"]')).not.toBeNull()
    expect(container.querySelector('[title="dt_create_session"]')?.textContent).toBe('创建会话')

    // Switch to Custom prompts sub-view
    const customTab = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(btn => btn.textContent === zh['capabilities.view.custom'])!
    await act(async () => { Simulate.click(customTab) })
    expect(container.textContent).toContain(zh['prompts.collab.title'])
    expect(container.querySelector('textarea')).not.toBeNull()

    // The user-message-only switch is off by default and saves its own boolean.
    expect(container.textContent).toContain(zh['prompts.userOnly.title'])
    const userOnly = container.querySelector<HTMLInputElement>(`input[aria-label="${zh['prompts.userOnly.title']}"]`)!
    expect(userOnly.checked).toBe(false)
    await act(async () => { Simulate.change(userOnly, { target: { checked: true } } as unknown as EventTarget & HTMLInputElement) })
    expect(harness.patches).toContainEqual({ userMessageOnly: true })

    // Switch to Prompt matrix sub-view
    const matrixTab = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(btn => btn.textContent === zh['capabilities.view.matrix'])!
    await act(async () => { Simulate.click(matrixTab) })
    expect(container.querySelector('table')).not.toBeNull()
    expect(container.textContent).toContain('plugin:remote-ssh')
    expect(container.textContent).toContain('intelligent-ui:openui')
  })
})
