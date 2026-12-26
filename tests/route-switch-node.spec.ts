import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { createMessage } from '@deepseek-ai/dsh-llm'
import { ConversationNodeAssembler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { SessionEvent, SessionEventMap } from '@deepseek-ai/dsh-session/types'
import { chatViewDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts'
import { messageDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/message.ts'
import { assistantDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/assistant.ts'
import { turnProcessDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/turn-process.ts'
import { unknownFallbackDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/fallback.ts'
import type { HarnessProvider } from '../src/contracts.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import {
  canonicalModelId,
  parseHarnessCommandRoute,
  ROUTE_SWITCH_NODE,
  routeSwitchDefinition,
  sameModelRoute,
  turnRouteDefinition,
} from '../src/client/route-switch-node.ts'
import { createSessionSelectionStore } from '../src/client/session-selection.ts'
import { testAgent, testSession } from './harness.ts'

function entry<T extends keyof SessionEventMap>(seq: number, type: T, data: SessionEventMap[T], surfaceOp?: 'append') {
  return { type: 'event' as const, event: { seq, time: seq, type, data, surfaceOp } as SessionEvent }
}

function userMsg(seq: number, text: string) {
  return entry(seq, 'user/message', createMessage({
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  }), 'append')
}

function assistantMsg(seq: number, turn: number, step: number, provider: string, model: string, text = 'ok') {
  return entry(seq, 'assistant/message', {
    message: createMessage({
      role: 'assistant',
      source: { kind: 'model', provider, model },
      content: [{ type: 'text', text }],
    }),
    turn,
    step,
    stream: [],
  }, 'append')
}

function handoffSummarizeMsg(seq: number, turn: number, step: number, provider: string, model: string) {
  return entry(seq, 'assistant/message', {
    message: createMessage({
      role: 'assistant',
      source: { kind: 'model', provider, model },
      content: [{
        type: 'tool-call',
        id: `call-${seq}` as never,
        name: 'federated_handoff',
        arguments: JSON.stringify({ phase: 'summarize', from: 'codex', to: 'antigravity' }),
      }],
    }),
    turn,
    step,
    stream: [],
  }, 'append')
}

function createAssembler(entries: ReturnType<typeof entry>[]) {
  const assembler = new ConversationNodeAssembler(
    {
      entries: () => [
        turnRouteDefinition,
        routeSwitchDefinition,
        messageDefinition,
        assistantDefinition,
        turnProcessDefinition,
      ],
      fallbackEntry: () => unknownFallbackDefinition,
    },
    { entries: () => [chatViewDefinition] },
  )
  assembler.replaceWindow(entries, false)
  assembler.activateTarget('chat')
  return assembler
}

function visibleNodes(assembler: ConversationNodeAssembler) {
  const snapshot = assembler.snapshot('chat') as ChatSnapshot
  return snapshot.order
    .map(key => snapshot.nodes.get(key)!)
    .filter(node => node.visibility === 'visible')
}

describe('route-switch conversation nodes', () => {
  it('omits a divider on turn 1, emits one before turn 2 on switch, and suppresses same-route turns', () => {
    const assembler = createAssembler([
      entry(1, 'turn/start', { turn: 1 }),
      entry(2, 'step/start', { turn: 1, step: 1 }),
      userMsg(3, 'first'),
      assistantMsg(4, 1, 1, 'federated/codex', 'gpt-6.2-sol'),
      entry(5, 'step/end', { turn: 1, step: 1 }),
      entry(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])

    expect(visibleNodes(assembler).some(node => node.kind === ROUTE_SWITCH_NODE)).toBe(false)

    // Turn 2 starts: live divider appears immediately before turn 2's user message.
    assembler.append(entry(7, 'turn/start', { turn: 2 }))
    assembler.append(entry(8, 'step/start', { turn: 2, step: 1 }))
    assembler.append(userMsg(9, 'second'))
    assembler.flush()

    const liveKinds = visibleNodes(assembler)
      .filter(node => ['user', ROUTE_SWITCH_NODE, 'assistant-step'].includes(node.kind))
      .map(node => node.kind)
    expect(liveKinds).toEqual(['user', 'assistant-step', ROUTE_SWITCH_NODE, 'user'])
    const liveSwitch = visibleNodes(assembler).find(node => node.kind === ROUTE_SWITCH_NODE)
    expect(liveSwitch?.data).toEqual({
      turn: 2,
      from: { harness: 'codex', model: 'gpt-6.2-sol' },
      open: true,
    })

    // Handoff summary on the previous harness must NOT overwrite `to`.
    assembler.append(handoffSummarizeMsg(10, 2, 1, 'federated/codex', 'gpt-6.2-sol'))
    assembler.flush()
    expect(visibleNodes(assembler).find(node => node.kind === ROUTE_SWITCH_NODE)?.data).toEqual({
      turn: 2,
      from: { harness: 'codex', model: 'gpt-6.2-sol' },
      open: true,
    })

    // Settled answer on DSH locks in `to`.
    assembler.append(assistantMsg(11, 2, 2, 'deepseek', 'deepseek-v4.1-flash'))
    assembler.append(entry(12, 'step/end', { turn: 2, step: 2 }))
    assembler.append(entry(13, 'turn/end', { turn: 2, reason: { kind: 'completed' } }))
    assembler.flush()
    expect(visibleNodes(assembler).find(node => node.kind === ROUTE_SWITCH_NODE)?.data).toEqual({
      turn: 2,
      from: { harness: 'codex', model: 'gpt-6.2-sol' },
      to: { harness: 'dsh', model: 'deepseek-v4.1-flash' },
      open: false,
    })

    // Turn 3 on the exact same DSH model hides its route-switch node once settled.
    assembler.append(entry(14, 'turn/start', { turn: 3 }))
    assembler.append(entry(15, 'step/start', { turn: 3, step: 1 }))
    assembler.append(userMsg(16, 'third'))
    assembler.append(assistantMsg(17, 3, 1, 'deepseek', 'deepseek-v4.1-flash'))
    assembler.append(entry(18, 'step/end', { turn: 3, step: 1 }))
    assembler.append(entry(19, 'turn/end', { turn: 3, reason: { kind: 'completed' } }))
    assembler.flush()
    const switches = visibleNodes(assembler).filter(node => node.kind === ROUTE_SWITCH_NODE)
    expect(switches).toHaveLength(1)
    expect((switches[0]?.data as { turn: number }).turn).toBe(2)
  })

  it('normalizes reasoning model aliases so effort-only switches compare equal', () => {
    const models = [{
      id: 'gemini-4-neon',
      reasoningModelAliases: [
        { effort: 'high', id: 'gemini-4-neon-high' },
        { effort: 'medium', id: 'gemini-4-neon-medium' },
      ],
    }]
    expect(canonicalModelId('gemini-4-neon-high', models)).toBe('gemini-4-neon')
    expect(sameModelRoute(
      { harness: 'antigravity', model: 'gemini-4-neon-high' },
      { harness: 'antigravity', model: 'gemini-4-neon-medium' },
      harness => harness === 'antigravity' ? models : undefined,
    )).toBe(true)
    expect(sameModelRoute(
      { harness: 'antigravity', model: 'gemini-4-neon-high' },
      { harness: 'codex', model: 'gpt-6.2-sol' },
      harness => harness === 'antigravity' ? models : undefined,
    )).toBe(false)
  })

  it('parses /harness command settled output and raw args cleanly', () => {
    expect(parseHarnessCommandRoute('codex gpt-6.2-sol high', [
      'Current Harness: codex',
      'Mode: default',
      'Model: gpt-6.2-sol',
      'Reasoning effort: high',
    ].join('\n'))).toEqual({ harness: 'codex', model: 'gpt-6.2-sol' })
    expect(parseHarnessCommandRoute('dsh', 'Current Harness: dsh\nMode: default')).toEqual({ harness: 'dsh' })
  })
})

describe('session selection overlay store', () => {
  it('overlays silent picks, yields to newer durable projection routes, and preserves plan mode', () => {
    const store = createSessionSelectionStore()
    const base = { harness: 'dsh' as const, mode: 'default' as const }
    store.set('s1', { harness: 'codex', mode: 'default', model: 'gpt-6.2-sol', effort: 'high' }, base)

    expect(store.resolve('s1', base)).toEqual({
      harness: 'codex', mode: 'default', model: 'gpt-6.2-sol', effort: 'high',
    })
    // Plan mode update in projection merges onto silent route.
    expect(store.resolve('s1', { harness: 'dsh', mode: 'plan' })).toEqual({
      harness: 'codex', mode: 'plan', model: 'gpt-6.2-sol', effort: 'high',
    })
    // A manual /harness command changes the durable projection route and takes precedence.
    const manual = { harness: 'antigravity' as const, mode: 'default' as const, model: 'gemini-4-neon' }
    expect(store.resolve('s1', manual)).toEqual(manual)

    store.clear()
    expect(store.resolve('s1', base)).toEqual(base)
  })
})

describe('runtime silent selection RPC', () => {
  const tempDirs: string[] = []
  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('selects Harness silently without appending command/run events and reads persisted selection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fh-silent-sel-'))
    const cwd = await mkdtemp(join(tmpdir(), 'fh-silent-ws-'))
    tempDirs.push(root, cwd)

    const ctx = new Context()
    const session = testSession(cwd)
    const agent = testAgent(ctx, session)
    const liveMap = new Map([[session.id, agent]])
    class FakeAgents extends Service {
      constructor(c: Context) { super(c, 'agents') }
      get(id: unknown) { return liveMap.get(id as typeof session.id) }
    }
    class FakeController extends Service {
      constructor(c: Context) { super(c, 'sessionController') }
      async inspect() { return { header: { cwd } } }
    }
    await ctx.plugin(FakeAgents)
    await ctx.plugin(FakeController)
    await ctx.plugin(CommandRuntime)
    let runtime!: FederatedHarnessRuntime
    await ctx.plugin(pluginCtx => {
      runtime = new FederatedHarnessRuntime(pluginCtx, {
        handoffRoot: root,
        newConversationDefaults: { harness: 'dsh', mode: 'default' },
      })
      const codexProvider: HarnessProvider = {
        info: {
          id: 'codex',
          name: 'Codex',
          capabilities: [],
          defaultModel: 'gpt-6.2-sol',
          models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }],
        },
        async *runTurn() { yield { type: 'complete', text: 'ok' } },
      }
      runtime.register(codexProvider)
    })

    const eventsBefore = session.snapshotEvents().length
    const selected = await runtime.selectByRemote(String(session.id), 'codex gpt-6.2-sol high')
    expect(selected).toMatchObject({
      harness: 'codex',
      mode: 'default',
      model: 'gpt-6.2-sol',
      effort: 'high',
    })
    // Zero command/run or command/done events written to the session transcript.
    expect(session.snapshotEvents()).toHaveLength(eventsBefore)
    expect(session.snapshotEvents().filter(e => e.type === 'command/run')).toHaveLength(0)

    const readBack = await runtime.readSelectionByRemote(String(session.id))
    expect(readBack).toEqual(selected)

    // After closing live binding, cold read via sessionController.inspect still recovers persisted selection.
    liveMap.delete(session.id)
    const coldRead = await runtime.readSelectionByRemote(String(session.id))
    expect(coldRead).toEqual(selected)
  })
})
