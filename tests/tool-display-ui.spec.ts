// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FederatedToolCard, InstructionTraceCards } from '../src/client/FederatedToolCards.tsx'
import { registeredToolIds, toolDisplay } from '../src/client/toolDisplay.ts'
import { en, zh } from '../src/client/locales.ts'

const mount = (toolName: string, callId: string, lang: typeof en | typeof zh, output = 'result text') => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const t = (key: keyof typeof zh) => lang[key]
  const props = { toolName, callId, t, phase: 'result', block: {
    kind: 'tool-result', callId, call: { name: toolName, argsRaw: '{"name":"genui-plus"}' },
    content: [{ type: 'text', text: output }], isError: false, subCalls: [], seq: 2, time: 1, callTime: 0,
  } } as ComponentProps<typeof FederatedToolCard>
  act(() => root.render(createElement(FederatedToolCard, props)))
  return { host, unmount: () => act(() => root.unmount()) }
}

afterEach(() => vi.unstubAllGlobals())
describe('federated call rows', () => {
  it('renders saved instruction bytes in a collapsed, presentation-only card', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    const root = createRoot(host)
    const text = 'Shared\n\nHarness-specific  \n'
    const load = vi.fn(async () => [{ harness: 'grok', channel: 'prefix', text }] as const)
    try {
      await act(async () => root.render(createElement(InstructionTraceCards, {
        sessionId: 'session-1', turn: { turn: 2 }, seq: 30, load, t: key => zh[key],
      })))
      expect(load).toHaveBeenCalledWith('session-1', 2)
      expect(host.textContent).toContain('上下文注入 / 指令')
      expect(host.textContent).toContain('消息上下文')
      expect(host.querySelector('pre')).toBeNull()
      act(() => host.querySelector<HTMLElement>('[role="button"]')!.click())
      expect(host.querySelector('pre')?.textContent).toBe(text)
    } finally { act(() => root.unmount()) }
  })
  it.each([
    ['mcp__dsh_federated__dsh_skill_read', 'codex:1', '读取技能', true],
    ['dsh_skill_read', 'zcode:1', '读取技能', true],
    ['dsh_notes_read', 'native-call', '读取笔记', false],
    ['manage_team_member_template', 'native-call', '管理成员模板', false],
    ['mcp__dsh_federated__dsh_skill_read', 'claude:1', 'Read skill', true],
  ] as const)('%s / %s shows %s', (name, callId, label, bridged) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const lang = label === 'Read skill' ? en : zh
    const { host, unmount } = mount(name, callId, lang)
    try {
      expect(registeredToolIds).toContain(name)
      expect(host.querySelector(`[title="${name}"]`)?.textContent).toBe(label)
      expect(Boolean(host.querySelector(`[role="img"][aria-label="${lang['card.bridge']}"]`))).toBe(bridged)
      const row = host.querySelector('[role="button"]')!
      expect(row.querySelector('svg')).not.toBeNull()
      if (name.endsWith('skill_read')) expect(row.textContent).toBe(`${label}genui-plus`)
      act(() => row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
      expect(row.getAttribute('aria-expanded')).toBe('true')
      expect(host.textContent).toContain('result text')
    } finally { unmount() }
  })
  it('renders replayed CUA text and images inside the disclosure without displaying Base64', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2XcAAAAASUVORK5CYII='
    const image = JSON.stringify({ type: 'image', data: png, mimeType: 'image/png' })
    const name = 'mcp__cua_repl__js'
    const { host, unmount } = mount(name, 'codex:1', zh, `Window state\n${image}\nFocused button`)
    try {
      expect(registeredToolIds).toContain(name)
      const row = host.querySelector('[role="button"]')!
      expect(host.querySelector('img')).toBeNull()
      act(() => row.click())
      const output = host.querySelector(`[aria-label="${zh['card.handoff.result']}"]`)!
      expect(Array.from(output.children).map(child => child.tagName)).toEqual(['DIV', 'PRE', 'IMG', 'PRE'])
      const preview = output.querySelector('img')!
      expect(preview.getAttribute('src')).toBe(`data:image/png;base64,${png}`)
      expect(preview.alt).toBe(zh['card.image.alt'])
      expect(output.textContent).toContain('Window state')
      expect(output.textContent).toContain('Focused button')
      expect(output.textContent).not.toContain(png)
      act(() => preview.dispatchEvent(new Event('error')))
      expect(output.textContent).toContain(zh['card.image.unavailable'])
      act(() => row.click())
      expect(host.contains(output)).toBe(false)
    } finally { unmount() }
  })

  it('leaves foreign servers and specialized native toolviews alone', () => {
    for (const name of ['mcp__other__dsh_skill_read', 'mcp__other__js', 'render_ui', 'skill', 'present', 'list_agents']) {
      expect(registeredToolIds).not.toContain(name)
      expect(toolDisplay(name)).toBeUndefined()
    }
  })
})
