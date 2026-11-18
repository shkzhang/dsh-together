import { Context } from '@deepseek-ai/cordis'
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sessionFormatCatalog as catalog } from '@deepseek-ai/dsh-session-format-catalog'
import type { HarnessEvent, HarnessTurnRequest } from '../src/contracts.ts'
import { ClaudeManagedProvider, ClaudeTurnInput } from '../src/providers/claude.ts'
import { DshTurnProjector } from '../src/projector.ts'
import { testAgent, testSession } from './harness.ts'

/** In-memory SDK transport with explicit input/output barriers and EOF. */
class Pipe<T> implements AsyncIterable<T> {
  private values: T[] = []
  private readers: ((value: IteratorResult<T>) => void)[] = []
  private ended = false
  push(value: T): void {
    if (this.ended) throw new Error('pipe closed')
    const reader = this.readers.shift()
    if (reader === undefined) this.values.push(value)
    else reader({ value, done: false })
  }
  close(): void {
    this.ended = true
    for (const reader of this.readers.splice(0)) reader({ value: undefined, done: true })
  }
  next(): Promise<IteratorResult<T>> {
    const value = this.values.shift()
    if (value !== undefined) return Promise.resolve({ value, done: false })
    if (this.ended) return Promise.resolve({ value: undefined, done: true })
    return new Promise(resolve => { this.readers.push(resolve) })
  }
  [Symbol.asyncIterator](): AsyncIterator<T> { return this }
}

interface QueryRequest {
  readonly prompt: AsyncIterable<SDKUserMessage>
  readonly options: Options
}

const sdk = vi.hoisted(() => ({ create: undefined as ((request: QueryRequest) => object) | undefined }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: (request: QueryRequest) => sdk.create!(request) }))

const providers: ClaudeManagedProvider[] = []
afterEach(async () => {
  await Promise.all(providers.splice(0).map(provider => provider.dispose()))
})

function fixture() {
  const ctx = new Context()
  const session = testSession('/tmp', 'claude-lifecycle')
  const followups = new Pipe<Parameters<HarnessTurnRequest['agent']['followup']>[0]>()
  const removed: string[] = []
  const base = testAgent(ctx, session)
  const agent = {
    ...base,
    followup: (message: Parameters<typeof base.followup>[0]) => { followups.push(message) },
    inbox: { ...base.inbox, remove: (id: Parameters<typeof base.inbox.remove>[0]) => { removed.push(String(id)); return true } },
  }
  const calls = new Pipe<{
    readonly request: QueryRequest
    readonly output: Pipe<SDKMessage>
    readonly prompts: Pipe<SDKUserMessage>
    readonly done: Promise<void>
    readonly close: ReturnType<typeof vi.fn>
    readonly inputEnded: () => boolean
  }>()
  let queryCount = 0
  sdk.create = request => {
    queryCount += 1
    const output = new Pipe<SDKMessage>()
    const prompts = new Pipe<SDKUserMessage>()
    let inputEnded = false
    const done = (async () => {
      for await (const prompt of request.prompt) prompts.push(prompt)
      inputEnded = true
      prompts.close()
    })()
    const close = vi.fn(() => output.close())
    calls.push({ request, output, prompts, done, close, inputEnded: () => inputEnded })
    return { [Symbol.asyncIterator]: () => output, close }
  }
  const provider = new ClaudeManagedProvider(ctx, { models: [], env: {}, disposeGraceMs: 1_000 })
  providers.push(provider)
  const turn = (overrides: Partial<HarnessTurnRequest> = {}): HarnessTurnRequest => ({
    agent, dshSessionId: session.id, cwd: '/tmp', prompt: 'first', images: [], currentMessages: [],
    mode: 'default', permission: { sandbox: 'workspace-write', approval: 'on-request', network: true, autoApprove: false },
    signal: new AbortController().signal,
    interaction: { approve: async () => true, ask: async () => ({ selected: [] }) },
    emit: () => {}, steering: () => {}, ...overrides,
  })
  return { provider, session, turn, calls, followups, removed, queryCount: () => queryCount }
}

function result(text = 'done'): SDKMessage {
  return {
    type: 'result', subtype: 'success', is_error: false, result: text,
    uuid: `result-${text}`, session_id: 'native-session', usage: {}, modelUsage: {},
  } as SDKMessage
}

function state(value: 'running' | 'idle'): SDKMessage {
  return { type: 'system', subtype: 'session_state_changed', state: value, uuid: `state-${value}`, session_id: 'native-session' }
}

async function value<T>(pipe: Pipe<T>): Promise<T> {
  const next = await pipe.next()
  if (next.done) throw new Error('unexpected EOF')
  return next.value
}

describe('Claude native session lifecycle', () => {
  it('denies native delegation for configured members even under bypass permissions', async () => {
    const f = fixture()
    const running = f.provider.runTurn(f.turn({
      allowSubagents: false,
      permission: { sandbox: 'danger-full-access', approval: 'never', network: true, autoApprove: false },
    }))
    const q = await value(f.calls)
    expect(q.request.options.disallowedTools).toEqual(expect.arrayContaining(['Agent', 'Task']))
    for (const name of ['Agent', 'Task']) {
      await expect(q.request.options.canUseTool!(name, {}, { toolUseID: name, signal: new AbortController().signal }))
        .resolves.toMatchObject({ behavior: 'deny' })
    }
    q.output.push(result())
    await running
  })

  it.each(['permission-first', 'frame-first'] as const)(
    'keeps subagent permissions off the parent transcript and publishes its next answer (%s)',
    async order => {
      const f = fixture()
      f.session.append('turn/start', { turn: 1 })
      let sawChild!: () => void
      const childSeen = new Promise<void>(resolve => { sawChild = resolve })
      const sidechain = {
        opened: vi.fn(),
        settled: vi.fn(),
        frame: vi.fn(() => { sawChild() }),
      }
      const projector = new DshTurnProjector(f.session, 1, 1, 'claude', 'deepseek-v4.1-flash', { sidechain })
      projector.begin([])
      const events: HarnessEvent[] = []
      let sawParent!: () => void
      const parentSeen = new Promise<void>(resolve => { sawParent = resolve })
      const approve = vi.fn<HarnessTurnRequest['interaction']['approve']>(async () => true)
      const running = f.provider.runTurn(f.turn({
        interaction: { approve, ask: async () => ({ selected: [] }) },
        emit: event => {
          events.push(event)
          projector.accept(event)
          if (event.type === 'tool-started' && event.id === 'parent-agent') sawParent()
        },
      }))
      const q = await value(f.calls)
      const canUseTool = q.request.options.canUseTool!
      q.output.push({ type: 'assistant', uuid: 'parent-call', session_id: 'native-session', parent_tool_use_id: null,
        message: { content: [{ type: 'tool_use', id: 'parent-agent', name: 'Agent', input: { prompt: 'Read the source' } }] },
      } as SDKMessage)
      await parentSeen
      await canUseTool('Agent', { prompt: 'Read the source' }, {
        toolUseID: 'parent-agent', requestId: 'parent-permission', signal: new AbortController().signal,
      })
      const childFrame = { type: 'assistant', uuid: 'child-call', session_id: 'native-session', parent_tool_use_id: 'parent-agent',
        message: { content: [{ type: 'tool_use', id: 'child-read', name: 'Read', input: { file_path: '/tmp/source.ts' } }] },
      } as SDKMessage
      if (order === 'frame-first') { q.output.push(childFrame); await childSeen }
      await expect(canUseTool('Read', { file_path: '/tmp/source.ts' }, {
        toolUseID: 'child-read', agentID: 'child-agent', requestId: 'child-permission', signal: new AbortController().signal,
      })).resolves.toMatchObject({ behavior: 'allow', toolUseID: 'child-read' })
      if (order === 'permission-first') { q.output.push(childFrame); await childSeen }
      q.output.push({ type: 'user', uuid: 'child-result', session_id: 'native-session', parent_tool_use_id: 'parent-agent',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'child-read', content: 'source contents' }] },
      })
      q.output.push({ type: 'user', uuid: 'parent-result', session_id: 'native-session', parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'parent-agent', content: 'Source checked.' }] },
      })
      q.output.push({ type: 'assistant', uuid: 'parent-answer', session_id: 'native-session', parent_tool_use_id: null,
        message: { content: [{ type: 'text', text: 'Parent resumed.' }] },
      } as SDKMessage)
      q.output.push(result('Parent resumed.'))
      await running

      expect(approve.mock.calls.map(([input]) => input.nativeCallId)).toEqual(['parent-agent', 'child-read'])
      expect(sidechain.frame).toHaveBeenCalledWith({
        type: 'sidechain', parent: 'parent-agent',
        frame: { kind: 'tool-result', id: 'child-read', output: 'source contents', isError: false },
      })
      expect(projector.progress().openCalls).toBe(0)
      expect(events.filter(event => event.type === 'tool-started').map(event => event.id))
        .toEqual(['parent-agent', 'parent-agent'])
      projector.finish()
      f.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const restore = catalog.createRestore(catalog.encodeCurrentHeader(f.session.header, 0), { recovery: 'strict', validation: 'current' })
      for (const event of f.session.snapshotEvents()) restore.decodeRow(event)
      expect(restore.finish().events).toHaveLength(f.session.snapshotEvents().length)
      expect(f.session.deriveMessages().map(message => ({ role: message.role, content: message.content }))).toMatchInlineSnapshot(`
        [
          {
            "content": [
              {
                "arguments": "{"prompt":"Read the source"}",
                "id": "claude:parent-agent",
                "name": "subagent",
                "type": "tool-call",
              },
            ],
            "role": "assistant",
          },
          {
            "content": [
              {
                "text": "Source checked.",
                "type": "text",
              },
            ],
            "role": "tool",
          },
          {
            "content": [
              {
                "text": "Parent resumed.",
                "type": "text",
              },
            ],
            "role": "assistant",
          },
        ]
      `)
      await f.provider.dispose()
      await q.done
    },
  )

  it.each([true, false])('preserves the subagent approval decision (%s) without starting a parent tool', async allowed => {
    const f = fixture()
    const events: HarnessEvent[] = []
    const approve = vi.fn(async () => allowed)
    const running = f.provider.runTurn(f.turn({
      emit: event => events.push(event), interaction: { approve, ask: async () => ({ selected: [] }) },
    }))
    const q = await value(f.calls)
    const decision = await q.request.options.canUseTool!('Write', { file_path: '/tmp/x', content: 'y' }, {
      toolUseID: 'child-write', agentID: 'child-agent', requestId: 'child-permission', title: 'Write a file', signal: new AbortController().signal,
    })
    const permissionEvents = [...events]
    q.output.push(result())
    await running
    expect(decision).toEqual(allowed
      ? { behavior: 'allow', updatedInput: { file_path: '/tmp/x', content: 'y' }, toolUseID: 'child-write' }
      : { behavior: 'deny', message: 'Rejected by the DeepSeek Harness approval policy.', toolUseID: 'child-write' })
    expect(approve).toHaveBeenCalledWith({
      nativeCallId: 'child-write', toolName: 'Write', arguments: { file_path: '/tmp/x', content: 'y' },
      reason: 'Write a file', signal: expect.any(AbortSignal),
    })
    expect(permissionEvents).toEqual([])
  })

  it.each([false, true])('answers a subagent question without creating a parent tool (bypass=%s)', async bypass => {
    const f = fixture()
    const events: HarnessEvent[] = []
    const approve = vi.fn(async () => true)
    const ask = vi.fn(async () => ({ selected: ['A'] }))
    const running = f.provider.runTurn(f.turn({
      ...(bypass ? { permission: { sandbox: 'danger-full-access', approval: 'never', network: true, autoApprove: false } } : {}),
      emit: event => events.push(event), interaction: { approve, ask },
    }))
    const q = await value(f.calls)
    const decision = await q.request.options.canUseTool!('AskUserQuestion', {
      questions: [{ question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }],
    }, { toolUseID: 'child-ask', agentID: 'child-agent', requestId: 'child-question', signal: new AbortController().signal })
    if (bypass) {
      await expect(q.request.options.canUseTool!('Write', {}, {
        toolUseID: 'child-write', agentID: 'child-agent', requestId: 'child-permission', signal: new AbortController().signal,
      })).resolves.toMatchObject({ behavior: 'allow' })
      expect(approve).not.toHaveBeenCalled()
    }
    const permissionEvents = [...events]
    q.output.push(result())
    await running
    expect(decision).toMatchObject({ behavior: 'allow', updatedInput: { answers: { 'Pick one': 'A' } } })
    expect(ask).toHaveBeenCalledOnce()
    expect(approve).not.toHaveBeenCalled()
    expect(permissionEvents).toEqual([])
  })

  it('cancels a pending subagent approval without creating a parent tool', async () => {
    const f = fixture()
    const events: HarnessEvent[] = []
    const asked = new Pipe<AbortSignal>()
    const running = f.provider.runTurn(f.turn({
      emit: event => events.push(event),
      interaction: {
        approve: input => new Promise((_resolve, reject) => {
          input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true })
          asked.push(input.signal)
        }),
        ask: async () => ({ selected: [] }),
      },
    }))
    const q = await value(f.calls)
    const abort = new AbortController()
    const permission = q.request.options.canUseTool!('Write', {}, {
      toolUseID: 'child-write', agentID: 'child-agent', requestId: 'child-permission', signal: abort.signal,
    })
    const rejected = expect(permission).rejects.toThrow('cancel subagent approval')
    const signal = await value(asked)
    abort.abort(new Error('cancel subagent approval'))
    await rejected
    const permissionEvents = [...events]
    q.output.push(result())
    await running
    expect(signal.aborted).toBe(true)
    expect(permissionEvents).toEqual([])
  })

  it('settles the first answer without EOF and routes later approvals through a new turn', async () => {
    const f = fixture()
    const oldEvents: HarnessEvent[] = []
    const oldApproval = vi.fn(async () => true)
    let steer: HarnessTurnRequest['steering'] extends (sink: infer T) => void ? T : never
    const first = f.provider.runTurn(f.turn({
      emit: event => oldEvents.push(event), interaction: { approve: oldApproval, ask: async () => ({ selected: [] }) },
      steering: sink => { steer = sink },
    }))
    const q = await value(f.calls)
    await value(q.prompts)
    q.output.push(result())
    const answer = await first
    expect(q.inputEnded()).toBe(false)
    expect(q.close).not.toHaveBeenCalled()
    await expect(steer!({ text: 'late', images: [] })).rejects.toThrow(/stopped accepting/)
    const oldCount = oldEvents.length

    const notification = '<task-notification><task-id>monitor-1</task-id><summary>Monitor progress</summary><event>epoch 12</event></task-notification>'
    q.output.push({ type: 'user', uuid: 'background-input', session_id: 'native-session', parent_tool_use_id: null,
      message: { role: 'user', content: notification } })

    const permission = q.request.options.canUseTool!('Write', { file_path: '/tmp/x' }, {
      toolUseID: 'later-write', signal: new AbortController().signal,
    })
    const wake = await value(f.followups)
    expect(wake.source.kind).toBe('federated-background')
    if (wake.source.kind !== 'federated-background') throw new Error('wrong wake')
    const events: HarnessEvent[] = []
    const approve = vi.fn(async () => true)
    const next = f.provider.runTurn(f.turn({
      binding: answer.binding, continuation: wake.source.continuation,
      emit: event => events.push(event), interaction: { approve, ask: async () => ({ selected: [] }) },
    }))
    await expect(permission).resolves.toMatchObject({ behavior: 'allow' })
    expect(approve).toHaveBeenCalledOnce()
    expect(oldApproval).not.toHaveBeenCalled()
    q.output.push(result('background done'))
    await next
    expect(events).toContainEqual({ type: 'tool-started', id: 'later-write', name: 'Write', arguments: { file_path: '/tmp/x' } })
    expect(events).toContainEqual(expect.objectContaining({ type: 'native-notice', text: notification, modelInput: true }))
    expect(oldEvents).toHaveLength(oldCount)
    expect(f.queryCount()).toBe(1)
    expect(q.inputEnded()).toBe(false)
    await f.provider.dispose()
    await q.done
    expect((await q.prompts.next()).done).toBe(true)
    expect(q.inputEnded()).toBe(true)
    expect(q.close).toHaveBeenCalledOnce()
  })

  it('waits for native idle before sending the next ordinary prompt on the same connection', async () => {
    const f = fixture()
    const first = f.provider.runTurn(f.turn())
    const q = await value(f.calls)
    await value(q.prompts)
    q.output.push(state('running'))
    q.output.push(result())
    const answer = await first
    const second = f.provider.runTurn(f.turn({ binding: answer.binding, prompt: 'second' }))
    q.output.push(state('idle'))
    const prompt = await value(q.prompts)
    expect(prompt.message.content).toEqual([{ type: 'text', text: 'second' }])
    q.output.push(result('second answer'))
    await second
    expect(f.queryCount()).toBe(1)
  })

  it('finishes an already-running background prelude before sending an ordinary user prompt', async () => {
    const f = fixture()
    const first = f.provider.runTurn(f.turn())
    const q = await value(f.calls)
    await value(q.prompts)
    q.output.push(result())
    const answer = await first
    q.output.push({ type: 'user', uuid: 'native-input', session_id: 'native-session', parent_tool_use_id: null,
      message: { role: 'user', content: '<task-notification><summary>Monitor event</summary></task-notification>' } })
    await value(f.followups)
    let observed!: () => void
    const notice = new Promise<void>(resolve => { observed = resolve })
    const events: HarnessEvent[] = []
    const second = f.provider.runTurn(f.turn({ binding: answer.binding, prompt: 'next request', emit: event => {
      events.push(event)
      if (event.type === 'native-notice') observed()
    } }))
    await notice
    q.output.push(result('background prelude'))
    expect((await value(q.prompts)).message.content).toEqual([{ type: 'text', text: 'next request' }])
    q.output.push(result('user answer'))
    await second
    expect(events).toContainEqual(expect.objectContaining({ type: 'assistant', content: [{ type: 'text', text: 'user answer' }] }))
    expect(f.queryCount()).toBe(1)
  })

  it('waits for a background result even when native idle arrives before it', async () => {
    const f = fixture()
    const first = f.provider.runTurn(f.turn())
    const q = await value(f.calls)
    await value(q.prompts)
    q.output.push(result())
    const answer = await first
    q.output.push(state('running'))
    await value(f.followups)
    if (!(q.request.prompt instanceof ClaudeTurnInput)) throw new Error('expected the managed prompt input')
    const writes = vi.spyOn(q.request.prompt, 'push')
    let observeBarrier!: () => void
    const barrier = new Promise<void>(resolve => { observeBarrier = resolve })
    const second = f.provider.runTurn(f.turn({ binding: answer.binding, prompt: 'after background', emit: event => {
      if (event.type === 'native-notice' && event.id === 'after-idle') observeBarrier()
    } })).catch((error: unknown) => error)
    const prompt = value(q.prompts)
    q.output.push(state('idle'))
    q.output.push({ type: 'system', subtype: 'task_progress', task_id: 'monitor-1', description: 'after idle',
      uuid: 'after-idle', session_id: 'native-session' } as SDKMessage)
    await barrier
    expect(writes).not.toHaveBeenCalled()
    q.output.push(result('background complete'))
    expect((await prompt).message.content).toEqual([{ type: 'text', text: 'after background' }])
    q.output.push(result('user answer'))
    expect(await second).toMatchObject({ status: 'completed' })
    expect(f.queryCount()).toBe(1)
  })

  it('records a task-only background wake without resending the notification or waiting for a result', async () => {
    const f = fixture()
    const first = f.provider.runTurn(f.turn())
    const q = await value(f.calls)
    await value(q.prompts)
    q.output.push(result())
    const answer = await first
    q.output.push({ type: 'system', subtype: 'task_notification', task_id: 'monitor-1', status: 'stopped',
      summary: 'Monitor stopped', output_file: '', uuid: 'task-stopped', session_id: 'native-session' })
    const wake = await value(f.followups)
    if (wake.source.kind !== 'federated-background') throw new Error('wrong wake')
    const events: HarnessEvent[] = []
    await f.provider.runTurn(f.turn({ binding: answer.binding, continuation: wake.source.continuation, emit: event => events.push(event) }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'native-notice', summary: 'Monitor stopped' }))
    expect(q.inputEnded()).toBe(false)
    await f.provider.dispose()
    expect((await q.prompts.next()).done).toBe(true)
  })

  it('cancels an active turn and reaches SDK/input quiescence before rejecting it', async () => {
    const f = fixture()
    const abort = new AbortController()
    const running = f.provider.runTurn(f.turn({ signal: abort.signal }))
    const rejected = expect(running).rejects.toThrow('user stopped')
    const q = await value(f.calls)
    await value(q.prompts)
    abort.abort(new Error('user stopped'))
    await rejected
    await q.done
    expect(q.inputEnded()).toBe(true)
    expect(q.close).toHaveBeenCalledOnce()
  })

  it('stops the previous connection before changing configuration', async () => {
    const f = fixture()
    const first = f.provider.runTurn(f.turn())
    const old = await value(f.calls)
    await value(old.prompts)
    old.output.push(result())
    const answer = await first
    const second = f.provider.runTurn(f.turn({ binding: answer.binding, model: 'deepseek-v4.1-flash' }))
    const replacement = await value(f.calls)
    expect(old.close).toHaveBeenCalledOnce()
    expect(old.inputEnded()).toBe(true)
    replacement.output.push(result('new configuration'))
    await second
    expect(f.queryCount()).toBe(2)
  })

  it('rejects a concurrent caller without cancelling the turn already running', async () => {
    const f = fixture()
    const first = f.provider.runTurn(f.turn())
    const q = await value(f.calls)
    await expect(f.provider.runTurn(f.turn())).rejects.toThrow(/already has an active turn/)
    expect(q.close).not.toHaveBeenCalled()
    q.output.push(result())
    await first
  })

  it('releases a background permission waiter and removes its wake when the session is disposed', async () => {
    const f = fixture()
    const first = f.provider.runTurn(f.turn())
    const q = await value(f.calls)
    await value(q.prompts)
    q.output.push(result())
    await first
    const permission = q.request.options.canUseTool!('Write', {}, { toolUseID: 'pending', signal: new AbortController().signal })
    const rejected = expect(permission).rejects.toThrow(/session stopped/)
    const wake = await value(f.followups)
    await f.provider.closeSession(f.turn().dshSessionId)
    await rejected
    expect(f.removed).toContain(String(wake.id))
    expect(q.close).toHaveBeenCalledOnce()
    await q.done
  })

  it('reports a background gateway failure once without starting another SDK query', async () => {
    const f = fixture()
    const first = f.provider.runTurn(f.turn())
    const q = await value(f.calls)
    await value(q.prompts)
    q.output.push(result())
    const answer = await first
    q.output.push({ type: 'assistant', uuid: 'gateway-error', session_id: 'native-session', parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'API Error: 503 upstream unavailable' }] } } as SDKMessage)
    const wake = await value(f.followups)
    if (wake.source.kind !== 'federated-background') throw new Error('wrong wake')
    await expect(f.provider.runTurn(f.turn({ binding: answer.binding, continuation: wake.source.continuation })))
      .rejects.toThrow('API Error: 503 upstream unavailable')
    expect(f.queryCount()).toBe(1)
    expect(q.close).toHaveBeenCalledOnce()
    await q.done
  })

  it('reports EOF during detached background work instead of leaving its continuation waiting', async () => {
    const f = fixture()
    const first = f.provider.runTurn(f.turn())
    const q = await value(f.calls)
    await value(q.prompts)
    q.output.push(result())
    const answer = await first
    q.output.push({ type: 'user', uuid: 'unfinished-input', session_id: 'native-session', parent_tool_use_id: null,
      message: { role: 'user', content: '<task-notification><summary>Monitor event</summary></task-notification>' } })
    q.output.close()
    const wake = await value(f.followups)
    await q.done
    if (wake.source.kind !== 'federated-background') throw new Error('wrong wake')
    const outcome = await f.provider.runTurn(f.turn({ binding: answer.binding, continuation: wake.source.continuation }))
      .catch((error: unknown) => error)
    expect(outcome).toMatchObject({ message: 'federated-harness: Claude Code ended without a terminal result' })
    expect(f.queryCount()).toBe(1)
    expect(q.close).toHaveBeenCalledOnce()
  })
})
