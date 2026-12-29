// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FederatedHandoffCard, FederatedToolCard } from '../src/client/FederatedToolCards.tsx'
import { InstructionTraceRows } from '../src/client/InstructionTraceRows.tsx'
import { registeredToolIds, toolDisplay } from '../src/client/toolDisplay.ts'
import { en, zh } from '../src/client/locales.ts'

// The plugin and host source trees resolve React independently in this fixture.
vi.mock('../../../packages/client/ui-primitives/src/TextShimmer.tsx', () => ({
  TextShimmer: ({ children, className }: { children: string; className?: string }) => createElement('span', { className }, children),
}))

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

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })
describe('federated call rows', () => {
  it('renders saved instruction bytes in a collapsed, presentation-only card', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    const root = createRoot(host)
    const text = 'Shared\n\nHarness-specific  \n'
    const load = vi.fn(async () => [{ harness: 'grok', channel: 'prefix', text }] as const)
    try {
      await act(async () => root.render(createElement(InstructionTraceRows, {
        sessionId: 'session-1', turn: 2, live: false, load, t: key => zh[key],
      })))
      expect(load).toHaveBeenCalledWith('session-1', 2)
      expect(host.textContent).toContain('上下文注入')
      expect(host.textContent).toContain('消息上下文')
      expect(host.querySelector('pre')).toBeNull()
      act(() => host.querySelector<HTMLElement>('[role="button"]')!.click())
      expect(host.querySelector('pre')?.textContent).toBe(text)
    } finally { act(() => root.unmount()) }
  })
  it('expands the complete outgoing message in submitted block order, with attachment metadata', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    const root = createRoot(host)
    const textBlocks = ['Injected context  ', '  User message\nSecond line\n']
    const load = async () => [{ harness: 'cursor', channel: 'message', textBlocks,
      attachments: [{ name: 'example.png', mediaType: 'image/png', sizeBytes: 37 }],
    }] as const
    try {
      await act(async () => root.render(createElement(InstructionTraceRows, {
        sessionId: 'session-1', turn: 2, live: false, load, t: key => zh[key],
      })))
      expect(host.textContent).toContain(zh['card.instructions.messageTitle'])
      expect(host.textContent).not.toContain('User message')
      act(() => host.querySelector<HTMLElement>('[role="button"]')!.click())
      expect(host.querySelector('pre')?.textContent).toBe(
        `${textBlocks.join('\n\n')}\n\n${zh['card.instructions.attachments']}\n1. example.png · image/png · 37 B`,
      )
    } finally { act(() => root.unmount()) }
  })
  it('reveals instructions in a live turn and stops reloading once it closes', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    const host = document.createElement('div')
    const root = createRoot(host)
    const trace = { harness: 'grok', channel: 'prefix', text: 'sent' } as const
    const load = vi.fn(async () => [trace] as readonly typeof trace[]).mockResolvedValueOnce([])
    const t = (key: keyof typeof zh) => zh[key]
    const render = (live: boolean) => root.render(createElement(InstructionTraceRows, { sessionId: 'session-1', turn: 2, live, load, t }))
    try {
      await act(async () => render(true))
      expect(host.textContent).toBe('')
      await act(async () => { await vi.advanceTimersToNextTimerAsync() })
      expect(host.textContent).toContain('上下文注入')
      await act(async () => render(false))
      expect(load).toHaveBeenCalledTimes(3)
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      expect(load).toHaveBeenCalledTimes(3)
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

  it('streams summary text live inside FederatedHandoffCard while preparing and collapses once settled', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    const root = createRoot(host)
    const t = (key: keyof typeof zh) => zh[key]
    let partial = '目标：修复流式交接卡片'
    const useToolCallArgumentsPartial = vi.fn(() => partial)
    const preparingProps = {
      toolName: 'federated_handoff',
      callId: 'codex:federated-handoff-1',
      t,
      phase: 'preparing',
      block: {
        phase: 'preparing',
        callId: 'codex:federated-handoff-1',
        name: 'federated_handoff',
        turn: 1,
        step: 0,
        time: 0,
        subCalls: [],
      },
      useToolCallArgumentsPartial,
    } as unknown as ComponentProps<typeof FederatedHandoffCard>
    try {
      act(() => root.render(createElement(FederatedHandoffCard, preparingProps)))
      expect(useToolCallArgumentsPartial).toHaveBeenCalled()
      expect(host.querySelector('[data-tool="federated_handoff"]')?.getAttribute('data-state')).toBe('preparing')
      expect(host.textContent).toContain('Codex')
      expect(host.textContent).toContain(`正在生成摘要 · ${String(partial.length)} 字`)
      expect(host.querySelector('pre')?.textContent).toBe(partial)

      partial = '目标：修复流式交接卡片\n进展：已完成提示词调整。'
      act(() => root.render(createElement(FederatedHandoffCard, preparingProps)))
      expect(host.querySelector('pre')?.textContent).toBe(partial)

      // Settled phase must not invoke useToolCallArgumentsPartial and starts collapsed.
      const settledPartialSpy = vi.fn(() => 'should not be called')
      const settledProps = {
        toolName: 'federated_handoff',
        callId: 'codex:federated-handoff-1',
        t,
        phase: 'result',
        block: {
          kind: 'tool-result',
          callId: 'codex:federated-handoff-1',
          call: {
            name: 'federated_handoff',
            argsRaw: JSON.stringify({ phase: 'summarize', source: 'codex', strategy: 'summary', prompt: 'Summarize.' }),
          },
          content: [{ type: 'text', text: partial }],
          isError: false,
          subCalls: [],
          seq: 2,
          time: 1,
          callTime: 0,
        },
        useToolCallArgumentsPartial: settledPartialSpy,
      } as unknown as ComponentProps<typeof FederatedHandoffCard>
      act(() => root.render(createElement(FederatedHandoffCard, settledProps)))
      expect(settledPartialSpy).not.toHaveBeenCalled()
      expect(host.querySelector('[data-tool="federated_handoff"]')?.getAttribute('data-state')).toBe('ok')
      expect(host.querySelector('pre')).toBeNull()
      act(() => host.querySelector<HTMLElement>('[role="button"]')!.click())
      expect(host.querySelector('pre')?.textContent).toBe(partial)
    } finally {
      act(() => root.unmount())
    }
  })

  it('degrades cleanly on Desktop hosts without useToolCallArgumentsPartial so the handoff card never abdicates', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    const root = createRoot(host)
    const t = (key: keyof typeof zh) => zh[key]
    const legacyPreparingProps = {
      toolName: 'federated_handoff',
      callId: 'codex:federated-handoff-legacy',
      t,
      phase: 'preparing',
      block: {
        phase: 'preparing',
        callId: 'codex:federated-handoff-legacy',
        name: 'federated_handoff',
        turn: 2,
        step: 2,
        time: 0,
        subCalls: [],
        args: { chunks: [] },
      },
    } as unknown as ComponentProps<typeof FederatedHandoffCard>
    try {
      act(() => root.render(createElement(FederatedHandoffCard, legacyPreparingProps)))
      expect(host.querySelector('[data-tool="federated_handoff"]')?.getAttribute('data-state')).toBe('preparing')
      expect(host.textContent).toContain('Codex · 正在生成摘要…')
      expect(host.querySelector('pre')).toBeNull()

      // Buffered legacy PartialArguments.chunks still render when present.
      const chunkedProps = {
        ...legacyPreparingProps,
        block: {
          ...legacyPreparingProps.block,
          args: { chunks: ['目标：', '排查工具卡片丢失'] },
        },
      } as unknown as ComponentProps<typeof FederatedHandoffCard>
      act(() => root.render(createElement(FederatedHandoffCard, chunkedProps)))
      expect(host.textContent).toContain('正在生成摘要 · 11 字')
      expect(host.querySelector('pre')?.textContent).toBe('目标：排查工具卡片丢失')

      // Transition to settled error summarize and then deliver card renders both cleanly.
      const settledErrorProps = {
        toolName: 'federated_handoff',
        callId: 'codex:federated-handoff-legacy',
        t,
        phase: 'result',
        block: {
          kind: 'tool-result',
          callId: 'codex:federated-handoff-legacy',
          call: {
            name: 'federated_handoff',
            argsRaw: JSON.stringify({ phase: 'summarize', source: 'codex', strategy: 'summary', prompt: 'Summarize.' }),
          },
          content: [{ type: 'text', text: 'Handoff summarization failed: timed out.' }],
          isError: true,
          subCalls: [],
          seq: 282,
          time: 1,
          callTime: 0,
        },
      } as unknown as ComponentProps<typeof FederatedHandoffCard>
      act(() => root.render(createElement(FederatedHandoffCard, settledErrorProps)))
      expect(host.querySelector('[data-tool="federated_handoff"]')?.getAttribute('data-state')).toBe('error')
      expect(host.textContent).toContain('Handoff summarization failed: timed out.')
    } finally {
      act(() => root.unmount())
    }
  })

  it('leaves foreign servers and specialized native toolviews alone', () => {
    for (const name of ['mcp__other__dsh_skill_read', 'mcp__other__js', 'render_ui', 'skill', 'present', 'list_agents']) {
      expect(registeredToolIds).not.toContain(name)
      expect(toolDisplay(name)).toBeUndefined()
    }
  })
})
