// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FederatedToolCard } from '../src/client/FederatedToolCards.tsx'
import { registeredToolIds, toolDisplay } from '../src/client/toolDisplay.ts'
import { en, zh } from '../src/client/locales.ts'

const mount = (toolName: string, callId: string, lang: typeof en | typeof zh) => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const t = (key: keyof typeof zh) => lang[key]
  const props = { toolName, callId, t, phase: 'result', block: {
    kind: 'tool-result', callId, call: { name: toolName, argsRaw: '{"name":"genui-plus"}' },
    content: [{ type: 'text', text: 'result text' }], isError: false, subCalls: [], seq: 2, time: 1, callTime: 0,
  } } as ComponentProps<typeof FederatedToolCard>
  act(() => root.render(createElement(FederatedToolCard, props)))
  return { host, unmount: () => act(() => root.unmount()) }
}

afterEach(() => vi.unstubAllGlobals())
describe('federated call rows', () => {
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
  it('leaves foreign servers and specialized native toolviews alone', () => {
    for (const name of ['mcp__other__dsh_skill_read', 'render_ui', 'skill', 'present', 'list_agents']) {
      expect(registeredToolIds).not.toContain(name)
      expect(toolDisplay(name)).toBeUndefined()
    }
  })
})
