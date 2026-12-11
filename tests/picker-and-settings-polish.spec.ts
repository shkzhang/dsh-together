// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  HoverCard: ({ anchor, content }: { anchor: ReactNode; content: ReactNode }) =>
    createElement('div', { 'data-hover-card': true },
      createElement('div', { 'data-hover-anchor': true }, anchor),
      createElement('div', { 'data-hover-content': true }, content),
    ),
  Tooltip: ({ children, label }: { children: ReactNode; label: string }) =>
    createElement('span', { 'data-tooltip': label }, children),
  Switch: ({ checked, label, onChange, disabled }: { checked: boolean; label: string; onChange: (v: boolean) => void; disabled?: boolean }) =>
    createElement('button', {
      type: 'button', role: 'switch', 'aria-label': label, 'aria-checked': checked, disabled,
      onClick: () => onChange(!checked),
    }),
  StateDot: ({ state }: { state: string }) => createElement('span', { 'data-state-dot': state }),
  Button: ({ children, onClick, disabled }: { children: ReactNode; onClick?: () => void; disabled?: boolean }) =>
    createElement('button', { type: 'button', onClick, disabled }, children),
  Menu: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  RiskConfirmation: () => null,
  IconRefreshOutlineRegular: () => createElement('span', { 'data-icon-refresh': true }),
  IconChevronDownOutlineRegular: () => createElement('span', { 'data-icon-chevron': true }),
}))

import { HarnessQuota } from '../src/client/HarnessQuota.tsx'
import { HarnessSelector, QUOTA_HOVER_COOLDOWN_MS, effortTone, lookupRememberedEffort, resetQuotaHoverCooldown } from '../src/client/HarnessSelector.tsx'
import { ModelMenuOptions, type ModelMenuOptionsHost } from '../src/client/ModelMenuOptions.tsx'
import { RuntimeComponentSection } from '../src/client/RuntimeComponentSection.tsx'
import { TeamMembersPanel } from '../src/client/TeamMembersPanel.tsx'
import { zh, en, type FederatedHarnessKey } from '../src/client/locales.ts'
import { BRIDGE_SETTINGS_ROUTE } from '../src/invocations.ts'
import { MODEL_INSIGHTS_ROUTE } from '../src/model-insights.ts'
import { parseAgentTeamMode, parseFavoriteModels, type RemoteBridgeSettings } from '../src/remote-bridge.ts'
import type { HarnessSettingsModel } from '../src/client/settingsState.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement | null = null
let root: Root | null = null

afterEach(() => {
  if (root !== null) {
    act(() => { root!.unmount() })
    root = null
  }
  host?.remove()
  host = null
  vi.restoreAllMocks()
})

function mount(element: ReactNode): HTMLDivElement {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => { root!.render(element) })
  return host
}

const tZh = ((key: FederatedHarnessKey) => zh[key]) as (key: FederatedHarnessKey) => string

function settingsModel(overrides: Partial<RemoteBridgeSettings> = {}, save = vi.fn()): HarnessSettingsModel {
  return {
    settings: { dshRemoteMode: 'native', ...overrides },
    loading: false,
    saving: false,
    saved: false,
    error: undefined,
    reload: vi.fn(),
    refreshDiscovery: vi.fn(async () => {}),
    save,
    saveSoon: vi.fn(),
    flush: vi.fn(),
    retry: vi.fn(),
  }
}

describe('UI & picker polish (9 items)', () => {
  it('Item 1 & 2: RuntimeComponentSection renders unified status/path block and rememberSelection has clear zh/en copy', () => {
    const container = mount(createElement(RuntimeComponentSection, {
      t: tZh,
      harness: 'Codex',
      status: {
        transport: 'managed-cli',
        runtime: { status: 'resolved', source: 'path', executable: '/usr/local/bin/codex', version: '0.1.0' },
      },
      loading: false,
      failed: false,
      nativePermissions: false,
      checkDisabled: false,
      onCheck: vi.fn(),
    }))
    expect(container.textContent).toContain('CLI 进程')
    expect(container.textContent).toContain('/usr/local/bin/codex')
    expect(zh['manage.memory.rowTitle']).not.toBe('记住最近一次选择')
    expect(zh['manage.memory.rowDesc'].length).toBeGreaterThan(10)
    expect(en['manage.memory.rowDesc'].length).toBeGreaterThan(10)
  })

  it('Item 3 & 4: TeamMembersPanel omits 委派 heading and exposes 3-way agentTeamMode defaulting to disabled', () => {
    const save = vi.fn()
    const container = mount(createElement(TeamMembersPanel, {
      model: settingsModel({}, save),
      providers: [],
      loadModels: vi.fn(async () => ({ ok: true as const, models: [] })),
      loadDshCatalog: vi.fn(async () => ({ groups: [] })),
      t: tZh,
    }))
    expect(container.textContent).not.toContain('委派')
    const group = container.querySelector('[role="radiogroup"]')
    expect(group).not.toBeNull()
    const radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    expect(radios.map(button => button.textContent)).toEqual(['禁用', '手动', '启用'])
    expect(radios[0]?.getAttribute('aria-checked')).toBe('true')
    act(() => { radios[1]?.click() })
    expect(save).toHaveBeenCalledWith({ agentTeamMode: 'manual' })
  })

  it('Item 4: ModelMenuOptions hides agent-team option when excluded and renders it when allowed', () => {
    const TeamRow = () => createElement('div', { 'data-team-toggle': true }, '启用智能体团队协作')
    const OtherRow = () => createElement('div', { 'data-other-opt': true }, '其他选项')
    const entries = [
      { component: TeamRow, options: { id: 'agent-team' }, locale: 'agent-team' },
      { component: OtherRow, options: { id: 'other' }, locale: 'model' },
    ] as const
    const optionsHost: ModelMenuOptionsHost = {
      entries: () => entries,
      translate: () => (key: string) => key,
    }
    const owner = { locked: false, dismiss: vi.fn(), reportFailure: vi.fn() }
    const hidden = mount(createElement(ModelMenuOptions, {
      host: optionsHost, sessionId: 's1', runtime: {}, owner, excludeIds: ['agent-team'],
    }))
    expect(hidden.querySelector('[data-team-toggle]')).toBeNull()
    expect(hidden.querySelector('[data-other-opt]')).not.toBeNull()

    act(() => { root!.unmount() })
    root = null
    host?.remove()
    host = null

    const shown = mount(createElement(ModelMenuOptions, {
      host: optionsHost, sessionId: 's1', runtime: {}, owner,
    }))
    expect(shown.querySelector('[data-team-toggle]')).not.toBeNull()
  })

  it('Item 5: effortTone maps reasoning levels to distinct semantic color tones', () => {
    expect(effortTone('off')).toBe('off')
    expect(effortTone('low')).toBe('low')
    expect(effortTone('medium')).toBe('medium')
    expect(effortTone('high')).toBe('high')
    expect(effortTone('xhigh')).toBe('max')
    expect(effortTone('max')).toBe('max')
    expect(effortTone('ultra')).toBe('max')
    expect(effortTone('custom-low', 0, 4)).toBe('low')
    expect(effortTone('custom-top', 3, 4)).toBe('max')
  })

  it('Item 6: HarnessQuota displays 已重置 when resetsAt is in the past, and keeps future timestamps', () => {
    const now = Date.now()
    const container = mount(createElement(HarnessQuota, {
      style: 'sector',
      t: tZh,
      quota: {
        status: 'ready',
        observedAt: now - 60_000,
        windows: [
          { label: 'Gemini', minutes: 300, usedPercent: 32, resetsAt: now - 5_000 },
          { label: 'Claude', minutes: 300, usedPercent: 10, resetsAt: now + 3_600_000 },
        ],
      },
    }))
    const items = [...container.querySelectorAll('[data-together-quota-details] > div')]
    expect(items[0]?.textContent).toContain('已重置')
    expect(items[1]?.textContent).not.toContain('已重置')
  })

  it('Items 4, 5, 7, 8, 9: HarnessSelector integrates description fallback, favorites tab, effort memory, effort tones, and agentTeamMode filtering', async () => {
    let storedSettings: RemoteBridgeSettings = {
      dshRemoteMode: 'native',
      detectedHarnesses: ['antigravity'],
      agentTeamMode: 'disabled',
      modelEfforts: { 'antigravity/gemini-4-neon': 'high' },
      favoriteModels: [],
    }
    const postBodies: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url)
      if (target === BRIDGE_SETTINGS_ROUTE) {
        if (init?.method === 'POST') {
          const patch = JSON.parse(String(init.body)) as Partial<RemoteBridgeSettings>
          postBodies.push(patch)
          storedSettings = {
            ...storedSettings,
            ...(patch.favoriteModels === undefined ? {} : { favoriteModels: patch.favoriteModels }),
            ...(patch.modelEfforts === undefined ? {} : { modelEfforts: { ...storedSettings.modelEfforts, ...patch.modelEfforts } }),
          }
          return new Response(JSON.stringify(storedSettings), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ settings: storedSettings }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (target === MODEL_INSIGHTS_ROUTE) {
        return new Response(JSON.stringify({
          version: 1,
          generatedAt: '2026-12-10T00:00:00Z',
          models: [
            {
              id: 'gemini-4-neon',
              name: 'Gemini 4 Neon',
              aliases: ['gemini-4-neon'],
              publisher: { zh: 'Google', en: 'Google' },
              summary: { zh: 'Google 旗舰推理模型', en: 'Google flagship reasoning model' },
              description: { zh: '新一代高推理多模态旗舰模型。', en: 'Next-generation multimodal flagship.' },
              tags: ['reasoning'],
              scores: [{ metric: 'arena-text', value: 171.8, date: '2026-12-01' }],
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }))

    const commands: string[] = []
    const TeamRow = () => createElement('div', { 'data-team-toggle': true }, '启用智能体团队协作')
    const optionEntries = [{ component: TeamRow, options: { id: 'agent-team' }, locale: 'agent-team' }] as const
    const modelOptions: ModelMenuOptionsHost = {
      entries: () => optionEntries,
      translate: () => (key: string) => key,
    }
    const directoryState = {
      status: 'ready' as const,
      current: { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'medium' },
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [{
          id: 'deepseek-v4',
          name: 'DeepSeek V4',
          reasoning: {
            defaultEffort: 'medium',
            efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
          },
        }],
      }],
    }
    const agModels = [
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        defaultReasoningEffort: 'low',
        reasoningEfforts: [
          { id: 'low', name: 'Low' },
          { id: 'medium', name: 'Medium' },
          { id: 'high', name: 'High' },
          { id: 'max', name: 'Max' },
        ],
      },
    ]

    mount(createElement(HarnessSelector, {
      locked: false,
      sessionId: 'session-1' as never,
      useProjection: (() => ({
        selected: { harness: 'antigravity', mode: 'default', model: 'gemini-4-neon' },
        providers: [{ id: 'antigravity', defaultModel: 'gemini-4-neon', models: agModels }],
      })) as never,
      directory: {
        store: { getSnapshot: () => directoryState, subscribe: () => () => {} },
        load: async () => directoryState,
        select: vi.fn(async () => ({ ok: true as const, value: undefined })),
      },
      command: async line => { commands.push(line); return true },
      loadModels: async () => ({ ok: true, models: agModels }),
      modelEfforts: {},
      modelOptions,
      t: tZh as never,
    }))

    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="选择 Harness、模式和模型"]')
    expect(trigger).not.toBeNull()
    await act(async () => {
      trigger!.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    // Item 4: agentTeamMode === 'disabled' hides the official agent-team option
    expect(document.querySelector('[data-team-toggle]')).toBeNull()

    // Item 7: fallback model description from Model Insights renders when Harness supplies no meta
    expect(document.body.textContent).toContain('新一代高推理多模态旗舰模型。')

    // Item 5 & 9: remembered effort 'high' is loaded from BRIDGE_SETTINGS_ROUTE and sets data-effort-tone="high"
    const slider = document.querySelector('[data-effort-tone]')
    expect(slider?.getAttribute('data-effort-tone')).toBe('high')
    const range = document.querySelector<HTMLInputElement>('input[type="range"]')
    expect(range?.value).toBe('2')

    // Item 9: clicking the model row commits using remembered effort ('high'), not default ('low')
    const modelBtn = document.querySelector<HTMLButtonElement>('[data-model-id="gemini-4-neon"]')
    await act(async () => {
      modelBtn!.click()
      await Promise.resolve()
    })
    expect(commands).toContain('/harness antigravity gemini-4-neon high')

    // Item 8: no favorites tab initially; clicking star adds favorite and shows favorites tab
    expect(document.querySelector('[data-favorites-tab="true"]')).toBeNull()
    const favBtn = document.querySelector<HTMLButtonElement>('button[aria-label="加入收藏"]')
    expect(favBtn).not.toBeNull()
    await act(async () => {
      favBtn!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(postBodies.some(body => Array.isArray((body as { favoriteModels?: unknown[] }).favoriteModels))).toBe(true)

    const favTab = document.querySelector<HTMLButtonElement>('[data-favorites-tab="true"]')
    expect(favTab).not.toBeNull()
    await act(async () => {
      favTab!.click()
      await Promise.resolve()
    })
    const badge = document.querySelector('[data-favorite-harness="antigravity"]')
    expect(badge?.textContent).toContain('Antigravity')
  })

  it('persists and parses agentTeamMode, favoriteModels, and per-model effort lookup cleanly', () => {
    expect(parseAgentTeamMode('disabled')).toBe('disabled')
    expect(parseAgentTeamMode('manual')).toBe('manual')
    expect(parseAgentTeamMode('enabled')).toBe('enabled')
    expect(parseAgentTeamMode('invalid')).toBeUndefined()

    expect(parseFavoriteModels([
      { harness: 'dsh', id: 'deepseek-v4', provider: 'sub2api', name: 'DeepSeek V4' },
      { harness: 'dsh', id: 'deepseek-v4', provider: 'sub2api', name: 'Duplicate' },
      { harness: 'invalid', id: 'x' },
    ])).toEqual([
      { harness: 'dsh', id: 'deepseek-v4', provider: 'sub2api', name: 'DeepSeek V4' },
    ])

    expect(lookupRememberedEffort(
      { 'dsh/sub2api/deepseek-v4': 'high', 'dsh/deepseek-v4': 'low' },
      'dsh',
      { id: 'deepseek-v4', provider: { id: 'sub2api' } },
    )).toBe('high')
    expect(lookupRememberedEffort(
      { 'dsh/deepseek-v4': 'low' },
      'dsh',
      { id: 'deepseek-v4', provider: { id: 'other' } },
    )).toBe('low')
  })

  it('Follow-up 1, 2, 4, 5: resolves trigger display name before opening, places Harness badge before slider in Favorites, and reopens on Favorites when selected from Favorites', async () => {
    resetQuotaHoverCooldown()
    const zcodeModels = [{
      id: 'bigmodel-coding-plan/GLM-5.4',
      name: 'GLM-5.4',
      defaultReasoningEffort: 'high',
      reasoningEfforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    }]
    let storedSettings: RemoteBridgeSettings = {
      dshRemoteMode: 'native',
      detectedHarnesses: ['zcode'],
      favoriteModels: [{ harness: 'zcode', id: 'bigmodel-coding-plan/GLM-5.4', name: 'GLM-5.4' }],
      lastPickerTab: 'favorites',
    }
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url)
      if (target === BRIDGE_SETTINGS_ROUTE) {
        if (init?.method === 'POST') {
          const patch = JSON.parse(String(init.body)) as Partial<RemoteBridgeSettings>
          storedSettings = { ...storedSettings, ...patch }
          return new Response(JSON.stringify(storedSettings), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ settings: storedSettings }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }))

    const directoryState = { status: 'ready' as const, current: undefined, groups: [] }
    mount(createElement(HarnessSelector, {
      locked: false,
      sessionId: 'session-zcode' as never,
      useProjection: (() => ({
        selected: { harness: 'zcode', mode: 'default', model: 'bigmodel-coding-plan/GLM-5.4', effort: 'high' },
        providers: [{ id: 'zcode', models: [] }],
      })) as never,
      directory: {
        store: { getSnapshot: () => directoryState, subscribe: () => () => {} },
        load: async () => directoryState,
        select: vi.fn(async () => ({ ok: true as const, value: undefined })),
      },
      command: async () => true,
      loadModels: async () => ({ ok: true, models: zcodeModels }),
      modelEfforts: {},
      t: tZh as never,
    }))

    // Bug 5: WITHOUT clicking the trigger, background catalog resolution fixes trigger text from raw ID to "GLM-5.4"
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="选择 Harness、模式和模型"]')
    expect(trigger?.textContent).toContain('GLM-5.4')
    expect(trigger?.textContent).not.toContain('bigmodel-coding-plan/GLM-5.4')

    // Follow-up 4: opening the picker remembers Favorites tab when lastPickerTab === 'favorites' and committed model is favorited
    await act(async () => {
      trigger!.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    const favTab = document.querySelector<HTMLButtonElement>('[data-favorites-tab="true"]')
    expect(favTab?.getAttribute('aria-selected')).toBe('true')

    // Follow-up 1 & 2: Favorites row marks data-in-favorites="true" and renders Harness badge BEFORE the effort slider
    const row = document.querySelector('[data-in-favorites="true"]')
    expect(row).not.toBeNull()
    const badge = row!.querySelector('[data-favorite-harness="zcode"]')
    const slider = row!.querySelector('[data-effort-tone]')
    expect(badge).not.toBeNull()
    expect(slider).not.toBeNull()
    expect(badge!.compareDocumentPosition(slider!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(QUOTA_HOVER_COOLDOWN_MS).toBe(5 * 60 * 1_000)
  })
})
