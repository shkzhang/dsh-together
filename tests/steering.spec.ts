import { testPreStep } from './tool-turn-fixture.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, Inbox } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session as SessionType } from '@deepseek-ai/dsh-session'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { HarnessId, HarnessProvider } from '../src/contracts.ts'
import { AcpManagedProvider, ANTIGRAVITY_ACP } from '../src/providers/acp.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { testSession } from './harness.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-federated-steering-'))
  roots.push(root)
  return root
}

async function mount(detectedHarness?: HarnessId): Promise<Context> {
  const root = await workspace()
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin((pluginCtx) => {
    new FederatedHarnessRuntime(pluginCtx, {
      handoffRoot: '.federated',
      newConversationDefaults: { harness: 'dsh', mode: 'default' },
      maxHistoryMessages: 20,
      ...(detectedHarness === undefined ? {} : { localHarnesses: async () => [detectedHarness] }),
      // Selections recorded by tests stay inside the per-test workspace.
      remoteSettingsPath: join(root, 'settings.json'),
    })
  })
  return ctx
}

function input(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function textOf(message: UserMessage): string {
  return message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

function provider(runTurn: HarnessProvider['runTurn']): HarnessProvider {
  return {
    info: {
      id: 'codex',
      name: 'Fake Codex',
      transport: 'managed-cli',
      capabilities: [{ id: 'mid-turn-steering', availability: 'native', detail: 'test' }],
      models: [{ id: 'gpt-test', name: 'GPT Test' }],
      defaultModel: 'gpt-test',
    },
    runTurn,
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

/**
 * Agent whose next-step inbox behaves like the loop's own: the pending view
 * replays the durable splice history, so a claim splice the runtime logs
 * directly — without calling an Inbox method — still moves the message out of
 * the pending list, exactly as the real projection-driven inbox does.
 */
function inboxAgent(ctx: Context, session: SessionType): { agent: Agent; steer(message: UserMessage): void } {
  const scope = ctx.plugin(() => {})
  const pending = (target: 'next-turn' | 'next-step'): UserMessage[] => {
    const inbox = { 'next-turn': [] as UserMessage[], 'next-step': [] as UserMessage[] }
    for (const event of session.snapshotEvents()) {
      if (event.type !== 'agent/inbox/spliced') continue
      inbox[event.data.target].splice(event.data.start, event.data.removedCount ?? 0, ...event.data.inserted)
    }
    return inbox[target]
  }
  const inbox: Inbox = {
    get nextTurn(): readonly UserMessage[] { return pending('next-turn') },
    get nextStep(): readonly UserMessage[] { return pending('next-step') },
    clear(): void {
      for (const target of ['next-step', 'next-turn'] as const) {
        const list = pending(target)
        if (list.length > 0) {
          session.append('agent/inbox/spliced', {
            target,
            start: 0,
            removedCount: list.length,
            inserted: [],
            outcome: 'canceled',
          })
        }
      }
    },
    append(target, message): void {
      session.append('agent/inbox/spliced', { target, start: pending(target).length, inserted: [message] })
      scope.ctx.emit('agent/inbox/inserted', { agent, message })
    },
    prepend(target, message): void {
      session.append('agent/inbox/spliced', { target, start: 0, inserted: [message] })
      scope.ctx.emit('agent/inbox/inserted', { agent, message })
    },
    replace: () => false,
    remove: (messageId) => {
      for (const target of ['next-step', 'next-turn'] as const) {
        const index = pending(target).findIndex(candidate => candidate.id === messageId)
        if (index < 0) continue
        session.append('agent/inbox/spliced', {
          target,
          start: index,
          removedCount: 1,
          inserted: [],
          outcome: 'canceled',
        })
        return true
      }
      return false
    },
    splice: () => [],
  }
  const agent: Agent = {
    id: session.id,
    options: {},
    session,
    inbox,
    status: 'running',
    ctx: scope.ctx,
    cancel() {},
    whenIdle: () => Promise.resolve(),
    runMaintenance: task => task(new AbortController().signal),
    send() {},
    followup() {},
    steer: (message) => { inbox.append('next-step', message) },
    inject() {},
  }
  return { agent, steer: message => { agent.steer(message) } }
}

/** Run one accepted pre-step through the runtime's own listener chain. */
async function runStep(ctx: Context, agent: Agent, message: UserMessage) {
  return await testPreStep(ctx, ctx as never, 'agent/pre-step', {
    agent,
    messages: [message],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter' as const, messages: [message] }))
}

/** The nearest `agent/inbox/spliced` event at or before `rowIndex`, with its position. */
function claimBefore(events: ReturnType<SessionType['snapshotEvents']>, rowIndex: number) {
  for (let index = rowIndex - 1; index >= 0; index--) {
    const event = events[index]
    if (event !== undefined && event.type === 'agent/inbox/spliced') return { event, index }
  }
  return undefined
}

/** Replay the durable next-step splice history up to (excluding) `upto`. */
function nextStepBefore(events: ReturnType<SessionType['snapshotEvents']>, upto: number): UserMessage[] {
  const list: UserMessage[] = []
  for (let index = 0; index < upto; index++) {
    const event = events[index]
    if (event === undefined || event.type !== 'agent/inbox/spliced') continue
    if (event.data.target !== 'next-step') continue
    list.splice(event.data.start, event.data.removedCount ?? 0, ...event.data.inserted)
  }
  return list
}

describe('mid-turn steering', () => {
  it('records the Antigravity interjection between the stopped ACP reply and its continuation', async () => {
    const cwd = await workspace()
    const ctx = await mount('antigravity')
    const binaryPath = join(cwd, process.platform === 'win32' ? 'agy.exe' : 'agy')
    await writeFile(binaryPath, '', { mode: 0o700 })
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const done = Promise.withResolvers<Awaited<SubprocessHandle['done']>>()
    const child: SubprocessHandle = {
      stdin, stdout, stderr: undefined, control: undefined, collected: {}, done: done.promise,
      terminate: () => { stdin.end(); stdout.end(); done.resolve({ exitCode: 0, signal: null }) },
      waitForExit: async () => { await done.promise; return true },
    }
    const acpContext = { subprocess: { spawn: () => child } }
    const acp = new AcpManagedProvider(acpContext as never, ANTIGRAVITY_ACP, {
      binaryPath, models: [], env: {}, startupTimeoutMs: 5000, steerCancelTimeoutMs: 1000, quotaWarmupMs: 0, disposeGraceMs: 50,
    })
    ctx.federatedHarness.register(acp)
    const firstPrompt = Promise.withResolvers<void>()
    const requests: { id?: number; method: string; params: { sessionId?: string; prompt?: { type: string; text?: string }[] } }[] = []
    const send = (frame: object) => { stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`) }
    const emitText = (text: string) => send({ method: 'session/update', params: {
      sessionId: 'native-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    } })
    let firstId: number | undefined
    stdin.setEncoding('utf8').on('data', (line: string) => {
      const frame: typeof requests[number] = JSON.parse(line)
      requests.push(frame)
      queueMicrotask(() => {
        if (frame.method === 'initialize') send({ id: frame.id, result: { protocolVersion: 1 } })
        else if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId: 'native-1' } })
        else if (frame.method === 'session/cancel') send({ id: firstId, result: { stopReason: 'cancelled' } })
        else if (frame.method === 'session/prompt' && firstId === undefined) {
          firstId = frame.id
          emitText('Started original request.')
          firstPrompt.resolve()
        } else if (frame.method === 'session/prompt') {
          emitText('Followed the new instruction.')
          send({ id: frame.id, result: { stopReason: 'end_turn' } })
        }
      })
    })

    const session = testSession(cwd, 'runtime-acp-interjection')
    const { agent, steer } = inboxAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'antigravity', 'default')
    session.append('turn/start', { turn: 1 })
    const running = runStep(ctx, agent, input('Start here.'))
    await firstPrompt.promise
    steer(input('Change direction.'))
    await expect(running).resolves.toEqual({ kind: 'reject' })

    expect(agent.inbox.nextStep).toEqual([])
    expect(requests.slice(-2).map(frame => [frame.method, frame.params.sessionId])).toEqual([
      ['session/cancel', 'native-1'], ['session/prompt', 'native-1'],
    ])
    expect(requests.at(-1)?.params.prompt?.[0]?.text).toContain('Change direction.')
    expect(session.snapshotEvents().flatMap(event => event.type === 'user/message' ? [textOf(event.data)]
      : event.type === 'assistant/message' ? event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
        : [])).toEqual(['Start here.', 'Started original request.', 'Change direction.', 'Followed the new instruction.'])
  })

  it('hands a message sent mid-turn to the running provider turn', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const registered = deferred<void>()
    const delivered = deferred<string>()
    const uri = `dsh-session:${Buffer.from(JSON.stringify('referenced-session')).toString('base64url')}`
    const draft = `also check @[notes](${uri}) and @"/fixture/docs folder/report.md"`
    ctx.federatedHarness.register(provider(async (request) => {
      request.emit({
        type: 'assistant',
        id: 'before-steer',
        phase: 'final',
        content: [{ type: 'text', text: 'Refactoring the loader.' }],
      })
      request.steering(async (message) => { delivered.resolve(message.text) })
      registered.resolve()
      const modelText = await delivered.promise
      expect(modelText).toContain('also check @referenced-session and @"/fixture/docs folder/report.md"')
      expect(modelText).toContain('dsh_session_query')
      expect(modelText).toContain('File references use @path')
      expect(modelText).not.toContain(uri)
      request.emit({
        type: 'assistant',
        id: 'after-steer',
        phase: 'final',
        content: [{ type: 'text', text: 'Docs updated.' }],
      })
      return {
        status: 'completed',
        binding: { nativeSessionId: 'thread-1', cursor: 2, updatedAt: '2026-09-11T00:00:00.000Z' },
      }
    }))

    const session = testSession(cwd, 'runtime-steer-forward')
    const { agent, steer } = inboxAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    session.append('turn/start', { turn: 1 })
    const running = runStep(ctx, agent, input('start the refactor'))
    await registered.promise
    steer(input(draft))

    await expect(running).resolves.toEqual({ kind: 'reject' })
    // The product took the message, so its claim splice removed it from the
    // inbox…
    expect(agent.inbox.nextStep).toEqual([])
    // …and the transcript carries it between the two native answers.
    expect(session.snapshotEvents().flatMap(event =>
      event.type === 'user/message' ? [textOf(event.data)] : [])).toEqual([
      'start the refactor',
      draft,
    ])
    // The client classifies the row as steering only through this evidence:
    // the claim splice ahead of it names the row's own message and carries no
    // `canceled` outcome — a plain removal would never classify as steering.
    const events = session.snapshotEvents()
    const rowIndex = events.findIndex(event =>
      event.type === 'user/message' && textOf(event.data) === draft)
    expect(rowIndex).toBeGreaterThan(0)
    const claim = claimBefore(events, rowIndex)
    expect(claim?.event.data).toMatchObject({ target: 'next-step', removedCount: 1, inserted: [] })
    expect(claim?.event.data.outcome).toBeUndefined()
    const claimed = claim === undefined ? undefined : nextStepBefore(events, claim.index)[claim.event.data.start]
    const row = events[rowIndex]
    expect(row?.type).toBe('user/message')
    expect(claimed?.id).toBe(row !== undefined && row.type === 'user/message' ? row.data.id : undefined)
    // Both native messages landed in the Step that was still open, so the Step
    // carries them as its own ordered text blocks.
    expect(session.snapshotEvents().flatMap(event =>
      event.type === 'assistant/message'
        ? event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
        : [])).toEqual([
      'Refactoring the loader.',
      'Docs updated.',
    ])
  })

  it('returns a refused mid-turn message to the next step', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const registered = deferred<void>()
    const refused = deferred<void>()
    ctx.federatedHarness.register(provider(async (request) => {
      request.steering(async () => {
        refused.resolve()
        throw new Error('Codex has no active turn to steer')
      })
      registered.resolve()
      await refused.promise
      request.emit({
        type: 'assistant',
        id: 'answer',
        phase: 'final',
        content: [{ type: 'text', text: 'Done without the guidance.' }],
      })
      return {
        status: 'completed',
        binding: { nativeSessionId: 'thread-2', cursor: 1, updatedAt: '2026-09-11T00:00:00.000Z' },
      }
    }))

    const session = testSession(cwd, 'runtime-steer-refused')
    const { agent, steer } = inboxAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    session.append('turn/start', { turn: 1 })
    const running = runStep(ctx, agent, input('start the refactor'))
    await registered.promise
    const guidance = input('also update the docs')
    steer(guidance)

    await expect(running).resolves.toEqual({ kind: 'reject' })
    await vi.waitFor(() => { expect(agent.inbox.nextStep).toEqual([guidance]) })
    expect(session.snapshotEvents().flatMap(event =>
      event.type === 'user/message' ? [textOf(event.data)] : [])).toEqual(['start the refactor'])
  })

  it('leaves a message queued when the product offers no steering channel', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    ctx.federatedHarness.register(provider(async (request) => {
      request.emit({
        type: 'assistant',
        id: 'answer',
        phase: 'final',
        content: [{ type: 'text', text: 'No steering here.' }],
      })
      return {
        status: 'completed',
        binding: { nativeSessionId: 'thread-3', cursor: 1, updatedAt: '2026-09-11T00:00:00.000Z' },
      }
    }))

    const session = testSession(cwd, 'runtime-steer-unsupported')
    const { agent, steer } = inboxAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    session.append('turn/start', { turn: 1 })
    const running = runStep(ctx, agent, input('start the refactor'))
    const guidance = input('also update the docs')
    steer(guidance)

    await expect(running).resolves.toEqual({ kind: 'reject' })
    expect(agent.inbox.nextStep).toEqual([guidance])
    expect(session.snapshotEvents().flatMap(event =>
      event.type === 'user/message' ? [textOf(event.data)] : [])).toEqual(['start the refactor'])
  })

  it('claims each withheld steering message right before its own row lands', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const registered = deferred<void>()
    const bothSteered = deferred<void>()
    const steered: string[] = []
    ctx.federatedHarness.register(provider(async (request) => {
      // The call stays open across both steers, so both rows wait withheld
      // behind it — the state where claiming at forward time would let the
      // second claim unclaim the first.
      request.emit({ type: 'tool-started', id: 'call-1', name: 'codex.command_execution', arguments: { command: 'make' } })
      request.steering(async (message) => {
        steered.push(message.text)
        if (steered.length === 2) bothSteered.resolve()
      })
      registered.resolve()
      await bothSteered.promise
      request.emit({ type: 'tool-completed', id: 'call-1', output: 'made', isError: false })
      request.emit({
        type: 'assistant',
        id: 'final',
        phase: 'final',
        content: [{ type: 'text', text: 'Both notes applied.' }],
      })
      return {
        status: 'completed',
        binding: { nativeSessionId: 'thread-4', cursor: 2, updatedAt: '2026-09-11T00:00:00.000Z' },
      }
    }))

    const session = testSession(cwd, 'runtime-steer-withheld-pair')
    const { agent, steer } = inboxAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    session.append('turn/start', { turn: 1 })
    const running = runStep(ctx, agent, input('start the refactor'))
    await registered.promise
    steer(input('first mid-turn note'))
    steer(input('second mid-turn note'))

    await expect(running).resolves.toEqual({ kind: 'reject' })
    expect(agent.inbox.nextStep).toEqual([])
    const events = session.snapshotEvents()
    const rowIndex = (text: string): number =>
      events.findIndex(event => event.type === 'user/message' && textOf(event.data) === text)
    for (const text of ['first mid-turn note', 'second mid-turn note']) {
      const at = rowIndex(text)
      expect(at).toBeGreaterThan(0)
      const row = events[at]
      const claim = claimBefore(events, at)
      expect(claim?.event.data).toMatchObject({ target: 'next-step', removedCount: 1, inserted: [] })
      expect(claim?.event.data.outcome).toBeUndefined()
      const claimed = claim === undefined ? undefined : nextStepBefore(events, claim.index)[claim.event.data.start]
      expect(claimed?.id).toBe(row !== undefined && row.type === 'user/message' ? row.data.id : undefined)
    }
    // Rows land in submission order, both before the step's final answer.
    expect(rowIndex('first mid-turn note')).toBeLessThan(rowIndex('second mid-turn note'))
    expect(events.slice(rowIndex('second mid-turn note')).some(event => event.type === 'assistant/message')).toBe(true)
  })

  it('does not steer on mid-turn tool-jobs notices and wakes a follow-up turn once idle', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const registered = deferred<void>()
    const finishTurn = deferred<void>()
    const steered: string[] = []
    ctx.federatedHarness.register(provider(async (request) => {
      request.steering(async (message) => { steered.push(message.text) })
      registered.resolve()
      await finishTurn.promise
      request.emit({
        type: 'assistant',
        id: 'answer',
        phase: 'final',
        content: [{ type: 'text', text: 'Initial turn completed cleanly.' }],
      })
      return {
        status: 'completed',
        binding: { nativeSessionId: 'thread-jobs', cursor: 1, updatedAt: '2026-12-24T00:00:00.000Z' },
      }
    }))

    const session = testSession(cwd, 'runtime-tool-jobs-no-steer')
    const base = inboxAgent(ctx, session)
    const followups: UserMessage[] = []
    const idle = deferred<void>()
    const agent: Agent = {
      ...base.agent,
      whenIdle: () => idle.promise,
      followup: (message) => { followups.push(message) },
    }
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    session.append('turn/start', { turn: 1 })
    const running = runStep(ctx, agent, input('run parallel tools'))
    await registered.promise

    const jobNotice1 = createUserMessage({
      content: [{ type: 'text', text: 'Background job 1 finished.' }],
      source: { kind: 'tool-jobs', form: 'notice', summary: 'job 1 completed' },
    })
    const jobNotice2 = createUserMessage({
      content: [{ type: 'text', text: 'Background job 2 finished.' }],
      source: { kind: 'tool-jobs', form: 'notice', summary: 'job 2 completed' },
    })
    agent.inbox.append('next-step', jobNotice1)
    agent.inbox.append('next-step', jobNotice2)
    // Allow microtasks to run so any accidental watchSteer forwarding would fire.
    await Promise.resolve()
    await Promise.resolve()
    expect(steered).toEqual([])

    finishTurn.resolve()
    await expect(running).resolves.toEqual({ kind: 'reject' })
    expect(steered).toEqual([])
    expect(followups).toEqual([])

    idle.resolve()
    await vi.waitFor(() => { expect(followups).toEqual([jobNotice2]) })
    // Earlier notice remains in nextStep so DSH's inbox.claim('next-turn') delivers [jobNotice1, jobNotice2] in order.
    expect(agent.inbox.nextStep).toEqual([jobNotice1])
  })

  it('ignores mid-turn federated-harness approval notices for both steering and follow-up wake', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const registered = deferred<void>()
    const finishTurn = deferred<void>()
    const steered: string[] = []
    ctx.federatedHarness.register(provider(async (request) => {
      request.steering(async (message) => { steered.push(message.text) })
      registered.resolve()
      await finishTurn.promise
      request.emit({
        type: 'assistant',
        id: 'answer',
        phase: 'final',
        content: [{ type: 'text', text: 'Handled rejection.' }],
      })
      return {
        status: 'completed',
        binding: { nativeSessionId: 'thread-notice', cursor: 1, updatedAt: '2026-12-24T00:00:00.000Z' },
      }
    }))

    const session = testSession(cwd, 'runtime-approval-notice-no-steer')
    const base = inboxAgent(ctx, session)
    const followups: UserMessage[] = []
    const agent: Agent = {
      ...base.agent,
      followup: (message) => { followups.push(message) },
    }
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    session.append('turn/start', { turn: 1 })
    const running = runStep(ctx, agent, input('call guarded tool'))
    await registered.promise

    const approvalNotice = createUserMessage({
      content: [{ type: 'text', text: 'Approval rejected for remote_devices: denied' }],
      source: { kind: 'federated-harness', form: 'notice', summary: 'Approval rejected for remote_devices' },
    })
    agent.inbox.append('next-step', approvalNotice)
    finishTurn.resolve()

    await expect(running).resolves.toEqual({ kind: 'reject' })
    await Promise.resolve()
    expect(steered).toEqual([])
    expect(followups).toEqual([])
  })
})
