// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SystemPromptsPanel } from '../src/client/SystemPromptsPanel.tsx'
import type { HarnessSettingsModel, SettingsPatch } from '../src/client/settingsState.ts'
import type { RemoteBridgeSettings } from '../src/remote-bridge.ts'
import { zh } from '../src/client/locales.ts'
import {
  COLLABORATION_SYSTEM_PROMPT,
  mergeDshPromptSelections,
} from '../src/system-prompts.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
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

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({
      source: 'live',
      collaborationPrompt: COLLABORATION_SYSTEM_PROMPT,
      sections: [
        { name: 'harness:identity', text: 'Official identity text', chars: 22, category: 'core', index: 0 },
        { name: 'tool:bash', text: 'Bash usage guide', chars: 16, category: 'tool', index: 1 },
        { name: 'plugin:custom', text: 'Plugin extra prompt', chars: 19, category: 'plugin', index: 2 },
      ],
    }),
  })))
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
      root.render(createElement(SystemPromptsPanel, { t, model: modelApi() }))
    })
  }
  const apply = (patch: SettingsPatch) => {
    patches.push(patch)
    current = {
      ...current,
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
        dshPromptSections: mergeDshPromptSelections(current.dshPromptSections, patch.dshPromptSections),
      }),
    }
    void rerender()
  }
  const modelApi = (): HarnessSettingsModel => ({
    settings: current,
    loading: false,
    saving: false,
    saved: false,
    error: undefined,
    refreshDiscovery: async () => {},
    reload: () => {},
    save: apply,
    saveSoon: apply,
    flush: () => {},
    retry: () => {},
  })
  return { rerender, patches, getSettings: () => current }
}

describe('SystemPromptsPanel redesigned UI', () => {
  it('renders built-in read-only collaboration card, DSH section overlay controls, and per-Harness custom inheritance', async () => {
    const harness = createHarnessModel({
      dshRemoteMode: 'native',
      systemPromptAppend: { enabled: true, text: 'Always answer in Chinese.' },
    })
    await harness.rerender()
    // Allow catalog fetch promise to flush.
    await act(async () => { await Promise.resolve() })

    // Collaboration prompt is read-only and collapsed by default.
    expect(container.textContent).toContain('协作提示词')
    expect(container.textContent).toContain('内置只读')
    const showCollab = [...container.querySelectorAll('button')].find(b => b.textContent === '展开全文')!
    await act(async () => { Simulate.click(showCollab) })
    expect(container.textContent).toContain('You collaborate with the user through DeepSeek Harness')

    // Enable plugin:custom in Shared scope.
    const sharedSwitch = container.querySelector<HTMLInputElement>('input[aria-label="统一 · plugin:custom"]')!
    expect(sharedSwitch.checked).toBe(false)
    await act(async () => { Simulate.change(sharedSwitch, { target: { checked: true } as HTMLInputElement }) })
    expect(harness.getSettings().dshPromptSections?.shared).toEqual({ 'plugin:custom': true })

    // Switch to Grok CLI: inherits plugin:custom as enabled, then override it off and skip shared custom.
    const grokTab = container.querySelector<HTMLButtonElement>('#federated-prompt-scope-grok-tab')!
    await act(async () => { Simulate.click(grokTab) })
    const grokPluginSwitch = container.querySelector<HTMLInputElement>('input[aria-label="Grok CLI · plugin:custom"]')!
    expect(grokPluginSwitch.checked).toBe(true)
    await act(async () => { Simulate.change(grokPluginSwitch, { target: { checked: false } as HTMLInputElement }) })
    expect(harness.getSettings().dshPromptSections?.harnesses?.grok).toEqual({ 'plugin:custom': 'off' })

    const inheritSwitch = container.querySelector<HTMLInputElement>('input[aria-label="继承统一自定义提示词 · Grok CLI"]')!
    expect(inheritSwitch.checked).toBe(true)
    await act(async () => { Simulate.change(inheritSwitch, { target: { checked: false } as HTMLInputElement }) })
    expect(harness.getSettings().harnessSystemPrompts?.grok?.inheritShared).toBe(false)

    // Switch to DSH: all DSH sections default ON; toggling tool:bash off records dsh override off.
    const dshTab = container.querySelector<HTMLButtonElement>('#federated-prompt-scope-dsh-tab')!
    await act(async () => { Simulate.click(dshTab) })
    const dshBashSwitch = container.querySelector<HTMLInputElement>('input[aria-label="DSH · tool:bash"]')!
    expect(dshBashSwitch.checked).toBe(true)
    await act(async () => { Simulate.change(dshBashSwitch, { target: { checked: false } as HTMLInputElement }) })
    expect(harness.getSettings().dshPromptSections?.harnesses?.dsh).toEqual({ 'tool:bash': 'off' })
  })

  it('supports batch matrix cell toggles and row/column bulk actions', async () => {
    const harness = createHarnessModel({ dshRemoteMode: 'native' })
    await harness.rerender()
    await act(async () => { await Promise.resolve() })

    const matrixButton = [...container.querySelectorAll('button')].find(b => b.textContent === '批量矩阵')!
    await act(async () => { Simulate.click(matrixButton) })

    // Row bulk action "外部全开" on tool:bash enables tool:bash for all 8 external Harnesses without touching DSH.
    const bashRow = [...container.querySelectorAll('tbody tr')].find(tr => tr.textContent?.includes('tool:bash'))!
    const enableAllExt = [...bashRow.querySelectorAll('button')].find(b => b.textContent === '外部全开')!
    await act(async () => { Simulate.click(enableAllExt) })
    const overrides = harness.getSettings().dshPromptSections?.harnesses
    expect(overrides?.codex?.['tool:bash']).toBe('on')
    expect(overrides?.claude?.['tool:bash']).toBe('on')
    expect(overrides?.grok?.['tool:bash']).toBe('on')
    expect(overrides?.dsh?.['tool:bash']).toBeUndefined()

    // Reset all overrides clears every per-Harness override back to default inheritance.
    const resetAll = [...container.querySelectorAll('button')].find(b => b.textContent === '全部恢复默认继承')!
    await act(async () => { Simulate.click(resetAll) })
    expect(harness.getSettings().dshPromptSections).toEqual({})
  })
})
