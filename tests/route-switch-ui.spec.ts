// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AssistantChatData,
  ChatConversationViewNode,
  ChatSnapshot,
  CommandNode,
} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { FederatedHarnessProjection } from '../src/projection.ts'
import { zh, type FederatedHarnessKey } from '../src/client/locales.ts'
import { ROUTE_SWITCH_NODE, type RouteSwitchNodeData } from '../src/client/route-switch-node.ts'
import {
  HarnessCommandView,
  RouteSwitchNodeView,
  type HarnessCommandViewProps,
  type RouteSwitchNodeViewProps,
} from '../src/client/RouteSwitchDivider.tsx'
import { createSessionSelectionStore } from '../src/client/session-selection.ts'
import { HarnessSelector, type HarnessSelectorProps } from '../src/client/HarnessSelector.tsx'

const mounted: Root[] = []

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ settings: {} })))
})

afterEach(async () => {
  await act(async () => {
    for (const root of mounted.splice(0).reverse()) root.unmount()
  })
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

function t(key: FederatedHarnessKey, params?: Record<string, string | number>): string {
  let text: string = zh[key]
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
}

function makeDirectory(currentModel = 'deepseek-v4.1-flash') {
  let snapshot = {
    current: { provider: 'deepseek', model: currentModel },
    groups: [{
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
        { id: 'deepseek-chat', name: 'DeepSeek Chat' },
      ],
    }],
  }
  const listeners = new Set<() => void>()
  return {
    store: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    setCurrent(model: string) {
      snapshot = { ...snapshot, current: { provider: 'deepseek', model } }
      for (const listener of listeners) listener()
    },
    load: async () => snapshot,
    select: async () => ({ ok: true as const, value: undefined }),
  }
}

function makeCommandNode(
  seq: number,
  args: string | null,
  outcome: CommandNode['outcome'],
  name: string | null = 'harness',
): CommandNode {
  return {
    kind: 'command',
    seq,
    time: seq * 1000,
    commandId: `cmd-${seq}` as never,
    name,
    args,
    outcome,
  }
}

function makeChatSnapshot(entries: readonly ChatConversationViewNode[]): ChatSnapshot {
  const map = new Map(entries.map(node => [node.key, node]))
  return {
    order: entries.map(node => node.key),
    nodes: {
      get: (key: string) => map.get(key),
      source: (() => { throw new Error('unused') }) as never,
      turnDataSource: (() => { throw new Error('unused') }) as never,
      processSource: (() => { throw new Error('unused') }) as never,
      values: () => entries,
    },
    locations: { getTurn: () => [], getStep: () => [] },
    navigation: { items: () => [] },
    timeline: { loaded: { start: 0, end: 0 }, hasOlder: false, hasNewer: false, loadingOlder: false } as never,
    legacy: { nodes: [], turnTimings: new Map(), turnEnds: new Map(), partial: null, runningCalls: [] },
  }
}

function commandViewNode(cmd: CommandNode): ChatConversationViewNode {
  return {
    key: `command:${cmd.seq}`,
    id: String(cmd.seq),
    target: 'chat',
    kind: 'command',
    anchorSeq: cmd.seq,
    location: { kind: 'session' },
    visibility: 'visible',
    data: cmd,
  }
}

function assistantViewNode(seq: number, messageId: string, turn = 1): ChatConversationViewNode {
  const data: AssistantChatData = {
    status: 'settled',
    turn,
    step: 1,
    blocks: [{ kind: 'text', text: 'answer' }],
    time: seq * 1000,
    finalNode: {
      kind: 'assistant',
      seq,
      messageId: messageId as never,
      time: seq * 1000,
      turn,
      step: 1,
      blocks: [{ kind: 'text', text: 'answer' }],
    },
  }
  return {
    key: `assistant:${seq}`,
    id: String(seq),
    target: 'chat',
    kind: 'assistant-step',
    anchorSeq: seq,
    location: { kind: 'step', turn, step: 1 },
    visibility: 'visible',
    data,
  }
}

function routeSwitchViewNode(seq: number, data: RouteSwitchNodeData): ChatConversationViewNode {
  return {
    key: `switch:${data.turn}`,
    id: String(data.turn),
    target: 'chat',
    kind: ROUTE_SWITCH_NODE,
    anchorSeq: seq,
    location: { kind: 'session' },
    visibility: 'visible',
    data,
  }
}

describe('RouteSwitchNodeView', () => {
  it('renders a centered divider for net cross-harness switches on turn start using selectionStore', async () => {
    const store = createSessionSelectionStore()
    // User silently switched codex -> antigravity -> dsh before sending Turn 2.
    store.set('s1', { harness: 'antigravity', mode: 'default', model: 'gemini-4-neon', effort: 'high' })
    store.set('s1', { harness: 'dsh', mode: 'default' })

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    mounted.push(root)

    const directory = makeDirectory('deepseek-v4.1-flash')
    const projection: FederatedHarnessProjection = {
      selected: { harness: 'codex', mode: 'default', model: 'gpt-6.2-sol', effort: 'high' },
      providers: [{ id: 'codex', name: 'Codex', models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }] }],
      answers: {},
    }

    await act(async () => {
      root.render(createElement(RouteSwitchNodeView, {
        sessionId: 's1' as never,
        node: routeSwitchViewNode(10.01, {
          turn: 2,
          from: { harness: 'codex', model: 'gpt-6.2-sol' },
          open: true,
        }) as RouteSwitchNodeViewProps['node'],
        directory,
        selectionStore: store,
        useProjection: (() => projection) as RouteSwitchNodeViewProps['useProjection'],
        t: t as RouteSwitchNodeViewProps['t'],
      } as RouteSwitchNodeViewProps))
    })

    const sep = container.querySelector('[role="separator"][data-together-route-switch]')
    expect(sep).not.toBeNull()
    expect(sep?.textContent).toContain('Codex')
    expect(sep?.textContent).toContain('GPT-6.2 Sol')
    expect(sep?.textContent).toContain('DSH')
    expect(sep?.textContent).toContain('DeepSeek V4.1 Flash')
  })

  it('renders nothing when only reasoning effort changed (including alias-backed effort switches)', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    mounted.push(root)

    const directory = makeDirectory()
    const projection: FederatedHarnessProjection = {
      selected: { harness: 'antigravity', mode: 'default', model: 'gemini-4-neon', effort: 'medium' },
      providers: [],
      answers: {},
    }
    const peekModels = (harness: string) => harness === 'antigravity'
      ? {
        ok: true as const,
        models: [{
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          reasoningModelAliases: [
            { effort: 'high', id: 'gemini-4-neon-high' },
            { effort: 'medium', id: 'gemini-4-neon-medium' },
          ],
        }],
      }
      : undefined

    await act(async () => {
      root.render(createElement(RouteSwitchNodeView, {
        sessionId: 's1' as never,
        node: routeSwitchViewNode(10.01, {
          turn: 2,
          from: { harness: 'antigravity', model: 'gemini-4-neon-high' },
          to: { harness: 'antigravity', model: 'gemini-4-neon-medium' },
          open: false,
        }) as RouteSwitchNodeViewProps['node'],
        directory,
        peekModels,
        useProjection: (() => projection) as RouteSwitchNodeViewProps['useProjection'],
        t: t as RouteSwitchNodeViewProps['t'],
      } as RouteSwitchNodeViewProps))
    })

    expect(container.innerHTML).toBe('')
  })
})

describe('HarnessCommandView', () => {
  it('collapses 19 consecutive legacy /harness rows into 1 net divider and hides the other 18', async () => {
    const commands: CommandNode[] = []
    for (let i = 1; i <= 8; i += 1) {
      commands.push(makeCommandNode(i, 'antigravity gemini-4-neon high', {
        kind: 'ok',
        text: 'Current Harness: antigravity\nMode: default\nModel: gemini-4-neon\nReasoning effort: high',
      }))
    }
    commands.push(makeCommandNode(9, 'codex gpt-6.2-astra xhigh', {
      kind: 'ok',
      text: 'Current Harness: codex\nMode: default\nModel: gpt-6.2-astra\nReasoning effort: xhigh',
    }))
    for (let i = 10; i <= 18; i += 1) {
      commands.push(makeCommandNode(i, 'antigravity gemini-4-neon medium', {
        kind: 'ok',
        text: 'Current Harness: antigravity\nMode: default\nModel: gemini-4-neon\nReasoning effort: medium',
      }))
    }
    commands.push(makeCommandNode(19, 'codex gpt-6.2-sol high', {
      kind: 'ok',
      text: 'Current Harness: codex\nMode: default\nModel: gpt-6.2-sol\nReasoning effort: high',
    }))

    const snapshot = makeChatSnapshot(commands.map(commandViewNode))
    const directory = makeDirectory()
    const projection: FederatedHarnessProjection = {
      selected: { harness: 'codex', mode: 'default', model: 'gpt-6.2-sol', effort: 'high' },
      providers: [],
      answers: {},
    }

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    mounted.push(root)

    await act(async () => {
      root.render(createElement(
        'div',
        null,
        ...commands.map(cmd => createElement(HarnessCommandView, {
          key: cmd.seq,
          node: cmd,
          directory,
          useChat: ((selector: (s: ChatSnapshot) => unknown) => selector(snapshot)) as HarnessCommandViewProps['useChat'],
          useProjection: (() => projection) as HarnessCommandViewProps['useProjection'],
          t: t as HarnessCommandViewProps['t'],
        } as HarnessCommandViewProps)),
      ))
    })

    const hiddenMarkers = container.querySelectorAll('[data-together-hidden-command-row]')
    const dividers = container.querySelectorAll('[data-together-route-switch]')
    expect(hiddenMarkers).toHaveLength(18)
    expect(dividers).toHaveLength(1)
    expect(dividers[0]?.textContent).toContain('Antigravity')
    expect(dividers[0]?.textContent).toContain('gemini-4-neon')
    expect(dividers[0]?.textContent).toContain('Codex')
    expect(dividers[0]?.textContent).toContain('gpt-6.2-sol')
    expect(dividers[0]?.textContent).toContain('×19')

    // Clicking the merged pill expands raw diagnostic output.
    const button = dividers[0]?.querySelector('button')
    expect(button).not.toBeNull()
    await act(async () => { button?.click() })
    expect(container.querySelector('pre')?.textContent).toContain('Current Harness: codex')
  })

  it('suppresses legacy /harness commands when followed by a turn-level route-switch divider', async () => {
    const cmd = makeCommandNode(5, 'dsh', { kind: 'ok', text: 'Current Harness: dsh\nMode: default' })
    const snapshot = makeChatSnapshot([
      assistantViewNode(4, 'm1', 1),
      commandViewNode(cmd),
      routeSwitchViewNode(6.01, {
        turn: 2,
        from: { harness: 'codex', model: 'gpt-6.2-sol' },
        to: { harness: 'dsh', model: 'deepseek-v4.1-flash' },
        open: false,
      }),
    ])
    const projection: FederatedHarnessProjection = {
      selected: { harness: 'dsh', mode: 'default' },
      providers: [],
      answers: { m1: { harness: 'codex', model: 'gpt-6.2-sol' } },
    }
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    mounted.push(root)

    await act(async () => {
      root.render(createElement(HarnessCommandView, {
        node: cmd,
        directory: makeDirectory(),
        useChat: ((selector: (s: ChatSnapshot) => unknown) => selector(snapshot)) as HarnessCommandViewProps['useChat'],
        useProjection: (() => projection) as HarnessCommandViewProps['useProjection'],
        t: t as HarnessCommandViewProps['t'],
      } as HarnessCommandViewProps))
    })

    expect(container.querySelector('[data-together-hidden-command-row]')).not.toBeNull()
    expect(container.querySelector('[data-together-route-switch]')).toBeNull()
  })

  it('suppresses trailing manual /harness command when only reasoning effort changed', async () => {
    const cmd = makeCommandNode(5, 'codex gpt-6.2-sol medium', {
      kind: 'ok',
      text: 'Current Harness: codex\nMode: default\nModel: gpt-6.2-sol\nReasoning effort: medium',
    })
    const snapshot = makeChatSnapshot([
      assistantViewNode(4, 'm1', 1),
      commandViewNode(cmd),
    ])
    const projection: FederatedHarnessProjection = {
      selected: { harness: 'codex', mode: 'default', model: 'gpt-6.2-sol', effort: 'medium' },
      providers: [],
      answers: { m1: { harness: 'codex', model: 'gpt-6.2-sol', effort: 'high' } },
    }
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    mounted.push(root)

    await act(async () => {
      root.render(createElement(HarnessCommandView, {
        node: cmd,
        directory: makeDirectory(),
        useChat: ((selector: (s: ChatSnapshot) => unknown) => selector(snapshot)) as HarnessCommandViewProps['useChat'],
        useProjection: (() => projection) as HarnessCommandViewProps['useProjection'],
        t: t as HarnessCommandViewProps['t'],
      } as HarnessCommandViewProps))
    })

    expect(container.querySelector('[data-together-hidden-command-row]')).not.toBeNull()
    expect(container.querySelector('[data-together-route-switch]')).toBeNull()
  })

  it('renders compact expandable status and error pills for /harness status and errors', async () => {
    const statusCmd = makeCommandNode(1, '', {
      kind: 'ok',
      text: 'Current Harness: codex\nMode: default\nModel: gpt-6.2-sol\nReasoning effort: high',
    })
    const errorCmd = makeCommandNode(2, 'bogus', {
      kind: 'error',
      text: 'Unknown harness: bogus',
    })
    const snapshot = makeChatSnapshot([commandViewNode(statusCmd), commandViewNode(errorCmd)])
    const projection: FederatedHarnessProjection = {
      selected: { harness: 'codex', mode: 'default', model: 'gpt-6.2-sol' },
      providers: [],
      answers: {},
    }

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    mounted.push(root)

    await act(async () => {
      root.render(createElement(
        'div',
        null,
        createElement(HarnessCommandView, {
          node: statusCmd,
          directory: makeDirectory(),
          useChat: ((selector: (s: ChatSnapshot) => unknown) => selector(snapshot)) as HarnessCommandViewProps['useChat'],
          useProjection: (() => projection) as HarnessCommandViewProps['useProjection'],
          t: t as HarnessCommandViewProps['t'],
        } as HarnessCommandViewProps),
        createElement(HarnessCommandView, {
          node: errorCmd,
          directory: makeDirectory(),
          useChat: ((selector: (s: ChatSnapshot) => unknown) => selector(snapshot)) as HarnessCommandViewProps['useChat'],
          useProjection: (() => projection) as HarnessCommandViewProps['useProjection'],
          t: t as HarnessCommandViewProps['t'],
        } as HarnessCommandViewProps),
      ))
    })

    expect(container.querySelector('[data-together-harness-status="ok"]')?.textContent).toContain('Codex')
    expect(container.querySelector('[data-together-harness-status="error"]')?.textContent).toContain('切换 Harness 失败')
  })
})

describe('HarnessSelector silent selection wiring', () => {
  it('uses selectHarness RPC instead of session.command when switching from the picker', async () => {
    const store = createSessionSelectionStore()
    const command = vi.fn(async () => true)
    const selectHarness = vi.fn(async () => ({
      harness: 'codex' as const,
      mode: 'default' as const,
      model: 'gpt-6.2-sol',
    }))
    const readSelection = vi.fn(async () => null)

    const directory = makeDirectory()
    const projection: FederatedHarnessProjection = {
      selected: { harness: 'dsh', mode: 'default' },
      providers: [{
        id: 'codex',
        name: 'Codex',
        models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }],
      }],
      answers: {},
    }

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    mounted.push(root)

    await act(async () => {
      root.render(createElement(HarnessSelector, {
        sessionId: 's1' as never,
        locked: false,
        directory,
        command,
        selectHarness,
        readSelection,
        selectionStore: store,
        loadModels: async () => ({ ok: true, models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }] }),
        loadQuota: async () => ({ status: 'unsupported' }),
        peekModels: () => ({ ok: true, models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }] }),
        modelEfforts: {},
        useProjection: (() => projection) as HarnessSelectorProps['useProjection'],
        t: t as HarnessSelectorProps['t'],
      } as HarnessSelectorProps))
    })

    // Open the picker trigger, select Codex, then pick GPT-6.2 Sol.
    const trigger = container.querySelector('button')
    expect(trigger).not.toBeNull()
    await act(async () => { trigger?.click() })

    const codexButton = Array.from(document.querySelectorAll('button'))
      .find(btn => btn.textContent?.includes('Codex'))
    expect(codexButton).not.toBeUndefined()
    await act(async () => { codexButton?.click() })

    const modelButton = Array.from(document.querySelectorAll('button'))
      .find(btn => btn.textContent?.includes('GPT-6.2 Sol'))
    expect(modelButton).not.toBeUndefined()
    await act(async () => { modelButton?.click() })

    expect(selectHarness).toHaveBeenCalled()
    expect(command).not.toHaveBeenCalled()
    expect(store.peek('s1')).toEqual({
      harness: 'codex',
      mode: 'default',
      model: 'gpt-6.2-sol',
    })
  })
})
