import type { ClaudeRuntime } from '../src/runtime-paths.ts'
import { JobId, type JobOutcome, type JobSpec } from '@deepseek-ai/dsh-jobs'
import { Context } from '@deepseek-ai/cordis'
import type { Options, SDKMessage, SDKUserMessage, SessionMessage } from '@anthropic-ai/claude-agent-sdk'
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
  reads = 0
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
    this.reads += 1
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

const sdk = vi.hoisted(() => ({
  create: undefined as ((request: QueryRequest) => object) | undefined,
  history: vi.fn<(sessionId: string, agentId: string, options: { offset: number; limit: number }) => Promise<SessionMessage[]>>(),
}))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (request: QueryRequest) => sdk.create!(request),
  getSubagentMessages: sdk.history,
}))

const providers: ClaudeManagedProvider[] = []
afterEach(async () => {
  await Promise.all(providers.splice(0).map(provider => provider.dispose()))
})

function fixture(modelOverrides?: Record<string, string>, selection?: () => ClaudeRuntime) {
  const ctx = new Context()
  const session = testSession('/tmp', 'claude-lifecycle')
  const followups = new Pipe<Parameters<NonNullable<HarnessTurnRequest['agent']>['followup']>[0]>()
  const followup = vi.fn((message: Parameters<NonNullable<HarnessTurnRequest['agent']>['followup']>[0]) => { followups.push(message) })
  const progress = new Pipe<string>()
  const outcomes = new Pipe<JobOutcome>()
  ctx.provide('jobs', { start: (spec: JobSpec) => {
    const id = JobId('claude-1')
    const job = spec.run({ id, append: () => {}, updateProgress: line => { progress.push(line) } })
    void job.done.then(outcome => { outcomes.push(outcome) })
    return id
  } })
  const children = new Map<string, ReturnType<typeof testSession>>()
  ctx.provide('agents', { create: async ({ sessionId }: { sessionId: string }) => {
    const child = testSession('/tmp', sessionId)
    children.set(sessionId, child)
    return { agent: testAgent(ctx, child) }
  } })
  const removed: string[] = []
  const base = testAgent(ctx, session)
  const agent = {
    ...base,
    followup,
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
  const supportedCommands = vi.fn(async () => [{ name: 'review', description: 'Review', argumentHint: '<path>' },
    { name: 'exit', description: 'Terminal only', argumentHint: '' }])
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
    return { [Symbol.asyncIterator]: () => output, supportedCommands, close }
  }
  const provider = new ClaudeManagedProvider(ctx, {
    models: [], env: {}, disposeGraceMs: 1_000,
    ...(modelOverrides === undefined ? {} : { modelOverrides }),
  }, selection)
  providers.push(provider)
  const turn = (overrides: Partial<HarnessTurnRequest> = {}): HarnessTurnRequest => ({
    agent, dshSessionId: session.id, cwd: '/tmp', prompt: 'first', images: [], currentMessages: [],
    mode: 'default', permission: { sandbox: 'workspace-write', approval: 'on-request', network: true, autoApprove: false },
    signal: new AbortController().signal,
    interaction: { approve: async () => true, ask: async () => ({ selected: [] }) },
    emit: () => {}, steering: () => {}, ...overrides,
  })
  return { provider, children, session, turn, supportedCommands, calls, followups, followup, progress, outcomes, removed, queryCount: () => queryCount }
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
  it('fetches Claude commands from a control-only query, without user input or tools', async () => {
    const f = fixture()
    const pending = f.provider.listCommands('/tmp/project', new AbortController().signal)
    const q = await value(f.calls)
    expect(await pending).toEqual([{ name: 'review', description: 'Review', hint: '<path>' }])
    expect(q.request.options).toMatchObject({ cwd: '/tmp/project', tools: [], persistSession: false, strictMcpConfig: true })
    await q.done
    expect((await q.prompts.next()).done).toBe(true)
    expect(q.close).toHaveBeenCalledOnce()
  })

  it.each([true, false])('verifies a preview against the active Claude connection before yielding input; available=%s', async available => {
    const f = fixture()
    const ready = Promise.withResolvers<{ name: string; description: string; argumentHint: string }[]>()
    f.supportedCommands.mockReturnValueOnce(ready.promise)
    const onMessage = vi.fn()
    const running = f.provider.runTurn(f.turn({ model: 'deepseek-v4.1-flash', nativeCommand: 'review', prompt: '/review src', onMessage }))
    const q = await value(f.calls)
    expect(onMessage).not.toHaveBeenCalled()
    ready.resolve(available ? [{ name: 'review', description: 'Review', argumentHint: '' }] : [])
    if (available) {
      await value(q.prompts)
      expect(onMessage).toHaveBeenCalledExactlyOnceWith(['/review src'], [])
      q.output.push(result())
      await running
    } else {
      await expect(running).rejects.toThrow('no longer advertises')
      await q.done
      expect((await q.prompts.next()).done).toBe(true)
      expect(onMessage).not.toHaveBeenCalled()
    }
  })

  it('replaces the SDK slash menu on change without exposing terminal-only commands', async () => {
    const f = fixture()
    const onCommands = vi.fn()
    const running = f.provider.runTurn(f.turn({ model: 'deepseek-v4.1-flash', onCommands }))
    const q = await value(f.calls)
    await value(q.prompts)
    q.output.push({ type: 'system', subtype: 'init', session_id: 'native-session', model: 'deepseek-v4.1-flash',
      slash_commands: ['review', 'local'], terminal_slash_commands: ['local'], skills: ['review', 'fix', 'local'] } as SDKMessage)
    q.output.push({ type: 'system', subtype: 'commands_changed', session_id: 'native-session', uuid: 'update', commands: [
      { name: 'local', description: 'Local only', argumentHint: '' },
      { name: 'fix', description: 'Fix files', argumentHint: '<file>' },
    ] } as SDKMessage)
    q.output.push(result())
    const settled = await running
    expect(onCommands.mock.calls[0]).toEqual(['native-session', [{ name: 'review', kind: 'skill', description: '/review' }]])
    expect(settled.binding.commands).toEqual([{ name: 'fix', kind: 'skill', description: 'Fix files', hint: '<file>' }])
  })

  it('forwards a gateway capability mapping without changing the selected model or system append', async () => {
    const modelOverrides = { 'claude-opus-4-7': 'deepseek-v4.1-flash' }
    const f = fixture(modelOverrides)
    const onMessage = vi.fn()
    const running = f.provider.runTurn(f.turn({ model: 'opus', prompt: '  User input\n', unifiedPrompt: 'Shared', customSystemPrompt: 'Claude only', onMessage }))
    const q = await value(f.calls)
    expect(q.request.options).toMatchObject({
      model: 'opus', settings: { modelOverrides },
      systemPrompt: { type: 'preset', preset: 'claude_code', append: 'Shared\n\nClaude only' },
    })
    expect((await value(q.prompts)).message.role).toBe('user')
    expect(onMessage).toHaveBeenCalledExactlyOnceWith(['  User input\n'], [])
    q.output.push(result())
    await running
  })

  it('fails with the SDK API rejection rather than a success subtype', async () => {
    const f = fixture()
    const running = f.provider.runTurn(f.turn())
    const q = await value(f.calls)
    await value(q.prompts)
    expect(q.request.options.settings).toBeUndefined()
    const detail = "API Error: 400 Invalid discriminator value. Expected 'user' | 'assistant' at messages.1.role"
    q.output.push({ type: 'assistant', uuid: 'api-error', session_id: 'native-session', parent_tool_use_id: null,
      message: { model: '<synthetic>', content: [{ type: 'text', text: detail }] },
    } as SDKMessage)
    await expect(running).rejects.toThrow(detail)
    await q.done
    expect(q.close).toHaveBeenCalled()
  })

  it('classifies SDK no_response as a timeout without treating it as user cancellation', async () => {
    const f = fixture()
    const running = f.provider.runTurn(f.turn())
    const assertion = expect(running).rejects.toMatchObject({ code: 'FEDERATED_HARNESS_TIMEOUT' })
    const q = await value(f.calls)
    await value(q.prompts)
    q.output.push({ type: 'system', subtype: 'api_retry', uuid: 'timeout', session_id: 'native-session',
      error: 'unknown', error_status: null, attempt: 1, max_retries: 1, retry_delay_ms: 0,
      no_response: { waited_ms: 1000, retry_wait_ms: 1000 },
    })
    q.output.push({ ...result('Request timed out'), type: 'result', subtype: 'success', is_error: true } as SDKMessage)
    await assertion
    await q.done
    expect(q.close).toHaveBeenCalled()
  })

  it('does not carry a recovered retry failure into the next native prompt', async () => {
    const f = fixture()
    const first = f.provider.runTurn(f.turn())
    const q = await value(f.calls)
    await value(q.prompts)
    q.output.push({ type: 'system', subtype: 'api_retry', uuid: 'retry', session_id: 'native-session',
      error: 'rate_limit', error_status: 429, attempt: 1, max_retries: 1, retry_delay_ms: 0 })
    q.output.push(result('Recovered'))
    const settled = await first
    const second = f.provider.runTurn(f.turn({ prompt: 'next', binding: settled.binding }))
    const assertion = expect(second).rejects.toMatchObject({ code: 'FEDERATED_HARNESS_FAILED' })
    await value(q.prompts)
    q.output.push({ ...result('Unclassified failure'), is_error: true } as SDKMessage)
    await assertion
    await q.done
  })

  it('keeps an async child running after the parent result and records its later tool activity', async () => {
    const f = fixture()
    const records: SessionMessage[] = []
    sdk.history.mockImplementation(async (_sessionId, _agentId, { offset, limit }) => records.slice(offset, offset + limit))
    const events: HarnessEvent[] = []
    const running = f.provider.runTurn(f.turn({ emit: event => { events.push(event) } }))
    const q = await value(f.calls)
    const base = { session_id: 'native-session' }
    const toolId = 'parent-async-agent'
    const task = { ...base, type: 'system' as const, task_id: 'task-1', run_id: '2' }
    q.output.push({ ...base, uuid: 'call', type: 'assistant', parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: toolId, name: 'Agent', input: { prompt: 'Read the source', run_in_background: true } }] },
    } as SDKMessage)
    q.output.push({ ...task, uuid: 'started', subtype: 'task_started', tool_use_id: toolId,
      description: 'Read the source', task_type: 'local_agent', is_backgrounded: true })
    const launch = { isAsync: true, status: 'async_launched', agentId: 'agent-1' }
    q.output.push({ ...base, uuid: 'receipt', type: 'user', parent_tool_use_id: null, tool_use_result: launch,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'Started' }] } })
    q.output.push(result('Parent is done.'))
    await running
    const child = [...f.children.values()][0]!
    expect(f.provider.isProjectedSubagentRunning(child.id)).toBe(true)
    expect(child.snapshotEvents().map(event => event.type)).not.toContain('step/end')
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-completed', id: toolId, output: expect.stringContaining('async_launched') }))

    const childRecord = { ...base, parent_agent_id: null, parent_tool_use_id: toolId }
    records.push({ ...childRecord, uuid: 'other-call', parent_tool_use_id: 'another-agent', type: 'assistant',
      message: { content: [{ type: 'text', text: 'Unrelated child' }] } })
    records.push({ ...childRecord, uuid: 'read-call', type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'read', name: 'Read', input: { file_path: '/tmp/source.ts' } }] } })
    records.push({ ...childRecord, uuid: 'read-result', type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: 'source' }] } })
    await vi.waitFor(() => expect(child.snapshotEvents().some(event => event.type === 'tool/result')).toBe(true), { timeout: 2500 })
    expect(sdk.history).toHaveBeenCalledWith('native-session', 'agent-1', expect.objectContaining({ dir: '/tmp' }))
    expect(f.provider.isProjectedSubagentRunning(child.id)).toBe(true)
    q.output.push({ ...task, uuid: 'late', run_id: '1', subtype: 'task_notification',
      output_file: '/tmp/unread', summary: 'Old run stopped', status: 'stopped' })
    records.push({ ...childRecord, uuid: 'answer', type: 'assistant',
      message: { content: [{ type: 'text', text: 'Read completed.' }] } })
    const done = { ...task, uuid: 'done', subtype: 'task_notification' as const,
      output_file: '/tmp/unread', summary: 'Completed', status: 'completed' as const }
    q.output.push(done)
    q.output.push({ ...done, uuid: 'duplicate' })
    await vi.waitFor(() => expect(child.snapshotEvents().at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } }))
    const rows = child.snapshotEvents()
    expect(rows.filter(event => event.type === 'step/end')).toHaveLength(1)
    expect(rows.filter(event => event.type === 'tool/call')).toHaveLength(1)
    expect(JSON.stringify(rows)).toContain('Read completed.')
    expect(JSON.stringify(rows)).not.toMatch(/Unrelated child|async_launched/)
    expect(f.provider.isProjectedSubagentRunning(child.id)).toBe(false)
    const restore = catalog.createRestore(catalog.encodeCurrentHeader(child.header, 0), { recovery: 'strict', validation: 'current' })
    for (const row of rows) restore.decodeRow(row)
    expect(restore.finish().events).toHaveLength(rows.length)
    expect(events.some(event => event.type === 'sidechain' || event.type === 'native-notice')).toBe(false)
    expect(f.followup).not.toHaveBeenCalled()
  })

  it.each(['failed-before-receipt', 'connection-closed'] as const)(
    'records the async child outcome instead of using its launch receipt (%s)',
    async outcome => {
      const f = fixture()
      sdk.history.mockResolvedValue([])
      const running = f.provider.runTurn(f.turn())
      const q = await value(f.calls)
      q.output.push({ type: 'assistant', uuid: 'parent-call', session_id: 'native-session', parent_tool_use_id: null,
        message: { content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent', input: { prompt: 'Inspect' } }] },
      } as SDKMessage)
      if (outcome === 'failed-before-receipt') {
        q.output.push({ type: 'system', subtype: 'task_notification', uuid: 'early-outcome', session_id: 'native-session',
          task_id: 'task-a', run_id: '1', tool_use_id: 'agent-call', status: 'failed', output_file: '', summary: 'Native failure' })
      }
      q.output.push({ type: 'user', uuid: 'receipt', session_id: 'native-session', parent_tool_use_id: null,
        tool_use_result: { isAsync: true, status: 'async_launched', agentId: 'agent-x' },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'agent-call', content: 'Started' }] } })
      q.output.push(result())
      await running
      const child = [...f.children.values()][0]!
      if (outcome === 'connection-closed') {
        expect(f.provider.isProjectedSubagentRunning(child.id)).toBe(true)
        await f.provider.closeSession(f.session.id)
      }
      const reason = outcome === 'connection-closed' ? { kind: 'aborted' } : { kind: 'error', error: { message: 'Native failure' } }
      await vi.waitFor(() => expect(child.snapshotEvents().at(-1)).toMatchObject({ type: 'turn/end', data: { reason } }))
      expect(child.snapshotEvents().filter(event => event.type === 'assistant/message')).toHaveLength(0)
      expect(f.provider.isProjectedSubagentRunning(child.id)).toBe(false)
    },
  )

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
      const projector = new DshTurnProjector(f.session, 1, 1, 'claude', 'deepseek-v4.1-flash', {})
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
        message: { content: [{ type: 'tool_use', id: 'child-read', name: 'Read', input: { file_path: '/var/outside/source.ts' } }] },
      } as SDKMessage
      if (order === 'frame-first') { q.output.push(childFrame); await vi.waitFor(() => expect([...f.children.values()][0]?.snapshotEvents().some(event => event.type === 'tool/call')).toBe(true)) }
      await expect(canUseTool('Read', { file_path: '/var/outside/source.ts' }, {
        toolUseID: 'child-read', agentID: 'child-agent', requestId: 'child-permission', signal: new AbortController().signal,
      })).resolves.toMatchObject({ behavior: 'allow', toolUseID: 'child-read' })
      if (order === 'permission-first') { q.output.push(childFrame); await vi.waitFor(() => expect([...f.children.values()][0]?.snapshotEvents().some(event => event.type === 'tool/call')).toBe(true)) }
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
      expect(events.some(event => event.type === 'sidechain')).toBe(false)
      await vi.waitFor(() => expect([...f.children.values()][0]?.snapshotEvents()).toContainEqual(expect.objectContaining({
        type: 'tool/result', data: expect.objectContaining({ message: expect.objectContaining({
          toolCallId: 'federated-side:child-read', content: [{ type: 'text', text: 'source contents' }],
        }) }),
      })))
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

  it('settles a failed review on the main thread even when the SDK omits its result', async () => {
    const f = fixture()
    const events: HarnessEvent[] = []
    const diagnostic = 'The automatic approval service timed out.'
    const running = f.provider.runTurn(f.turn({
      emit: event => events.push(event), interaction: {
        approve: async input => { input.onApprovalError?.(diagnostic); return false }, ask: async () => ({ selected: [] }),
      },
    }))
    const q = await value(f.calls)
    const decision = await q.request.options.canUseTool!('Write', { file_path: '/var/outside/x', content: 'y' }, {
      toolUseID: 'main-write', requestId: 'main-permission', title: 'Write a file', signal: new AbortController().signal,
    })
    q.output.push(result())
    await running
    expect(decision).toMatchObject({ behavior: 'deny', message: diagnostic })
    expect(events.filter(event => event.type === 'tool-completed')).toEqual([
      { type: 'tool-completed', id: 'main-write', isError: true, output: diagnostic, approvalServiceError: true },
    ])
  })

  it.each(['allow', 'deny', 'timeout'])('preserves the subagent approval decision (%s) without starting a parent tool', async mode => {
    const f = fixture()
    const events: HarnessEvent[] = []
    const diagnostic = 'The automatic approval service timed out.'
    const approve = vi.fn<HarnessTurnRequest['interaction']['approve']>(async input => {
      if (mode === 'timeout') input.onApprovalError?.(diagnostic)
      return mode === 'allow'
    })
    const running = f.provider.runTurn(f.turn({
      emit: event => events.push(event), interaction: { approve, ask: async () => ({ selected: [] }) },
    }))
    const q = await value(f.calls)
    const decision = await q.request.options.canUseTool!('Write', { file_path: '/var/outside/x', content: 'y' }, {
      toolUseID: 'child-write', agentID: 'child-agent', requestId: 'child-permission', title: 'Write a file', signal: new AbortController().signal,
    })
    const permissionEvents = [...events]
    q.output.push(result())
    await running
    expect(decision).toEqual(mode === 'allow'
      ? { behavior: 'allow', updatedInput: { file_path: '/var/outside/x', content: 'y' }, toolUseID: 'child-write' }
      : { behavior: 'deny', message: mode === 'timeout' ? diagnostic : 'Rejected by the DeepSeek Harness approval policy.', toolUseID: 'child-write' })
    expect(approve).toHaveBeenCalledWith({
      onApprovalError: expect.any(Function),
      nativeCallId: 'child-write', toolName: 'Write', arguments: { file_path: '/var/outside/x', content: 'y' },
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

    const permission = q.request.options.canUseTool!('Write', { file_path: '/var/outside/x' }, {
      toolUseID: 'later-write', signal: new AbortController().signal,
    })
    const wake = await value(f.followups)
    await expect(f.provider.prepareAccountSwitch()).rejects.toThrow('HARNESS_BUSY')
    expect(q.close).not.toHaveBeenCalled()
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
    expect(events).toContainEqual({ type: 'tool-started', id: 'later-write', name: 'Write', arguments: { file_path: '/var/outside/x' } })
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
    if (!(q.request.prompt instanceof ClaudeTurnInput)) throw new Error('expected the managed prompt input')
    const writes = vi.spyOn(q.request.prompt, 'push')
    const reads = q.output.reads
    q.output.push(state('running'))
    await vi.waitFor(() => expect(q.output.reads).toBe(reads + 1))
    const second = f.provider.runTurn(f.turn({ binding: answer.binding, prompt: 'after background' }))
    const prompt = value(q.prompts)
    q.output.push(state('idle'))
    await vi.waitFor(() => expect(q.output.reads).toBe(reads + 2))
    expect(writes).not.toHaveBeenCalled()
    q.output.push(result('background complete'))
    expect((await prompt).message.content).toEqual([{ type: 'text', text: 'after background' }])
    q.output.push(result('user answer'))
    expect(await second).toMatchObject({ status: 'completed' })
    expect(f.queryCount()).toBe(1)
  })

  it('protects detached SDK tasks and replaces only an idle connection on account switch', async () => {
    const f = fixture()
    const first = f.provider.runTurn(f.turn())
    const q = await value(f.calls)
    await value(q.prompts)
    const frame = { type: 'system', subtype: 'background_tasks_changed', session_id: 'native-session' } as const
    q.output.push({ ...frame, uuid: 'live', tasks: [{ task_id: 'bg', task_type: 'shell', description: 'build' }] })
    q.output.push(result())
    await first
    await expect(f.provider.prepareAccountSwitch()).rejects.toThrow('HARNESS_BUSY')
    expect(q.close).not.toHaveBeenCalled()
    const reads = q.output.reads
    q.output.push({ ...frame, uuid: 'empty', tasks: [] })
    await vi.waitFor(() => expect(q.output.reads).toBe(reads + 1))
    await f.provider.prepareAccountSwitch()
    await q.done
    expect(q.close).toHaveBeenCalledOnce()
    const second = f.provider.runTurn(f.turn())
    const next = await value(f.calls)
    await value(next.prompts)
    next.output.push(result('new account'))
    await second
    expect(f.queryCount()).toBe(2)
  })

  it('updates and ends a DSH job from idle task telemetry without opening a turn', async () => {
    const f = fixture()
    const events: HarnessEvent[] = []
    const first = f.provider.runTurn(f.turn({ emit: event => events.push(event) }))
    const q = await value(f.calls)
    await value(q.prompts)
    q.output.push(result())
    await first
    const eventCount = events.length
    const base = { type: 'system', task_id: 'monitor-1', run_id: 'run-1', session_id: 'native-session' } as const
    q.output.push({ ...base, subtype: 'task_started', description: 'Training', uuid: 'task-started' })
    q.output.push({ ...base, subtype: 'task_progress', description: 'Training', summary: 'epoch 12',
      usage: { total_tokens: 10, tool_uses: 1, duration_ms: 500 }, uuid: 'task-progress' })
    await expect(value(f.progress)).resolves.toBe('epoch 12')
    await expect(f.provider.prepareAccountSwitch()).rejects.toThrow('HARNESS_BUSY')
    expect(q.close).not.toHaveBeenCalled()
    q.output.push({ ...base, subtype: 'task_updated', patch: { status: 'killed' }, uuid: 'task-patch' })
    q.output.push({ ...base, subtype: 'task_notification', status: 'stopped',
      summary: 'Monitor stopped', output_file: '', uuid: 'task-stopped' })
    await expect(value(f.outcomes)).resolves.toEqual({ status: 'killed', detail: 'Monitor stopped' })
    expect(f.followup).not.toHaveBeenCalled()
    expect(events).toHaveLength(eventCount)
    expect(q.inputEnded()).toBe(false)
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

  it('resumes an idle native session on the newly selected executable without interrupting the current turn', async () => {
    let runtime: ClaudeRuntime = { source: 'sdk' }
    const f = fixture(undefined, () => runtime)
    const first = f.provider.runTurn(f.turn())
    const q1 = await value(f.calls)
    await value(q1.prompts)
    expect(q1.request.options.pathToClaudeCodeExecutable).toBeUndefined()
    runtime = { source: 'custom', path: process.execPath }
    expect(q1.close).not.toHaveBeenCalled()
    q1.output.push(result())
    const answer = await first
    const second = f.provider.runTurn(f.turn({ binding: answer.binding }))
    const q2 = await value(f.calls)
    expect(q1.close).toHaveBeenCalledOnce()
    expect(q2.request.options).toMatchObject({ pathToClaudeCodeExecutable: process.execPath, resume: 'native-session' })
    await value(q2.prompts)
    q2.output.push(result())
    await second
  })

  it('recycles an idle Claude session when the published shared tools change, and reuses it when unchanged', async () => {
    const f = fixture()
    const first = f.provider.runTurn(f.turn({ sharedToolsSignature: 'present' }))
    const q1 = await value(f.calls)
    await value(q1.prompts)
    q1.output.push(result())
    const answer1 = await first

    // Same shared tools signature reuses the live query.
    const second = f.provider.runTurn(f.turn({ binding: answer1.binding, sharedToolsSignature: 'present' }))
    await value(q1.prompts)
    q1.output.push(result())
    const answer2 = await second
    expect(f.queryCount()).toBe(1)
    expect(q1.close).not.toHaveBeenCalled()

    // Enabling a conditional tool changes the signature and refreshes the session cleanly.
    const third = f.provider.runTurn(f.turn({ binding: answer2.binding, sharedToolsSignature: 'present,team_task_list' }))
    const q2 = await value(f.calls)
    await value(q2.prompts)
    q2.output.push(result())
    await third
    expect(f.queryCount()).toBe(2)
    expect(q1.close).toHaveBeenCalledOnce()
  })
})

it('starts Orbit in Claude with no built-ins, ambient configuration or transcript reuse', async () => {
  const f = fixture()
  const running = f.provider.runTurn(f.turn({ agent: undefined, model: 'deepseek-v4.1-flash', unifiedPrompt: 'Orbit only',
    allowSubagents: false, permission: { sandbox: 'read-only', approval: 'never', network: false, autoApprove: false },
    orbit: { tools: [{ name: 'find', description: 'find', parameters: { type: 'object' } }], execute: vi.fn(),
      endpoint: { name: 'orbit', url: 'http://127.0.0.1:9999/mcp', headers: [{ name: 'Authorization', value: 'Bearer test' }] } } }))
  const q = await value(f.calls)
  await value(q.prompts)
  const { options } = q.request
  expect(options).toMatchObject({ tools: [], allowedTools: ['mcp__orbit__find'], persistSession: false, settingSources: [],
    strictMcpConfig: true, systemPrompt: 'Orbit only', mcpServers: { orbit: { type: 'http', headers: { Authorization: 'Bearer test' } } } })
  expect(Object.keys(options.mcpServers!)).toEqual(['orbit'])
  for (const name of ['Bash', 'Agent', 'mcp__other__find', 'mcp__orbit__find']) {
    const result = await options.canUseTool!(name, {}, { toolUseID: name, signal: new AbortController().signal })
    expect(result.behavior).toBe(name === 'mcp__orbit__find' ? 'allow' : 'deny')
  }
  q.output.push(result())
  await expect(running).resolves.toMatchObject({ status: 'completed' })
  await f.provider.closeSession(f.session.id)
  expect(f.followup).not.toHaveBeenCalled()
})
