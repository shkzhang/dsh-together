import { testPreStep } from './tool-turn-fixture.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, Inbox } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import * as sessions from '@deepseek-ai/dsh-session'
import type { Session as SessionType } from '@deepseek-ai/dsh-session'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { HarnessId, HarnessProvider, HarnessTurnRequest } from '../src/contracts.ts'
import { AcpManagedProvider, ANTIGRAVITY_ACP } from '../src/providers/acp.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { testSession } from './harness.ts'
import { recordSharedToolResult } from '../src/shared-tool-results.ts'
import { ConfiguredMembers, DEFAULT_TEAM_LIMITS } from '../src/team-runtime.ts'
import { TEAM_PROVIDER } from '../src/team-settings.ts'

// Use the same detached session APIs as conditional-tools/published-approvals.
async function wakeTestSession(ctx: Context, cwd: string, name: string): Promise<SessionType> {
  if ('Session' in sessions) return testSession(cwd, name)
  const { Session } = await import('@deepseek-ai/dsh-session-store')
  const { ArraySessionData, SessionDataService } = await import('@deepseek-ai/dsh-session-data')
  await ctx.plugin(SessionDataService)
  const id = sessions.SessionId(name)
  const header = { id, version: sessions.SESSION_FORMAT_VERSION, createdAt: 1, cwd, isSeeded: false, delegationDepth: 0 }
  const data = new ArraySessionData(sessions.checkSessionLog(id, header, undefined, undefined, 'create'), ctx.sessionData)
  return Session.fromData(data, { mode: 'create' })
}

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
      models: [{ id: 'gpt-5.6-luna', name: 'GPT Test' }],
      defaultModel: 'gpt-5.6-luna',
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
function inboxAgent(ctx: Context, session: SessionType): { agent: Agent & { wake(): void }; steer(message: UserMessage): void } {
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
        const length = pending(target).length
        if (length > 0) inbox.splice(target, 0, length, [])
      }
    },
    append(target, message): void { inbox.splice(target, pending(target).length, 0, [message]) },
    prepend(target, message): void { inbox.splice(target, 0, 0, [message]) },
    replace: () => false,
    remove(messageId) {
      for (const target of ['next-turn', 'next-step'] as const) {
        const index = pending(target).findIndex(candidate => candidate.id === messageId)
        if (index >= 0) return inbox.splice(target, index, 1, []).length === 1
      }
      return false
    },
    splice(target, start, deleteCount, inserted) {
      const list = pending(target)
      const removed = list.splice(start, deleteCount, ...inserted)
      session.append('agent/inbox/spliced', {
        target, start, inserted,
        ...(removed.length ? { removedCount: removed.length, outcome: 'canceled' as const } : {}),
      })
      for (const message of removed) scope.ctx.emit('agent/inbox/discarded', { agent, message })
      for (const message of inserted) scope.ctx.emit('agent/inbox/inserted', { agent, message })
      return removed
    },
  }
  const agent: Agent & { wake(): void } = {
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
    wake: vi.fn(),
    followup() {},
    steer: (message) => { inbox.append('next-step', message) },
    inject() {},
  }
  return { agent, steer: message => { agent.steer(message) } }
}

/** Run one accepted pre-step through the runtime's own listener chain. */
async function runStep(ctx: Context, agent: Agent, message: UserMessage, signal = new AbortController().signal) {
  return await testPreStep(ctx, ctx as never, 'agent/pre-step', {
    agent,
    messages: [message],
    turn: 1,
    step: 1,
    signal,
  }, async () => ({ kind: 'enter' as const, messages: [message] }))
}

/** Hold the external leg and the host's transition to idle independently. */
async function queuedExternalTurn(signal = new AbortController().signal) {
  const cwd = await workspace()
  const ctx = await mount()
  const registered = deferred<void>()
  const finishTurn = deferred<void>()
  const idle = deferred<void>()
  let active!: HarnessTurnRequest
  const steered = vi.fn()
  const closeSession = vi.fn(async () => {})
  const external = provider(async (request) => {
    active = request
    request.steering(async message => { steered(message.text) })
    registered.resolve()
    await finishTurn.promise
    request.emit({ type: 'assistant', id: 'answer', phase: 'final', content: [{ type: 'text', text: 'Done.' }] })
    return {
      status: 'completed',
      binding: { nativeSessionId: 'thread-notice', cursor: 1, updatedAt: '2026-12-29T00:00:00.000Z' },
    }
  })
  ctx.federatedHarness.register({ ...external, hasContinuation: () => true, closeSession })
  const session = await wakeTestSession(ctx, cwd, 'runtime-queued-wake')
  const { agent } = inboxAgent(ctx, session)
  const wake = agent.wake
  const followup = vi.fn()
  agent.followup = followup
  agent.whenIdle = () => idle.promise
  await ctx.federatedHarness.select(agent, 'codex', 'default')
  session.append('turn/start', { turn: 1 })
  const running = runStep(ctx, agent, input('run parallel work'), signal)
  await registered.promise
  return {
    agent, session, steered, idle, wake, followup, closeSession, request: active,
    async finish() {
      finishTurn.resolve()
      if (signal.aborted) await expect(running).rejects.toBe(signal.reason)
      else await expect(running).resolves.toEqual({ kind: 'reject' })
      expect(wake).not.toHaveBeenCalled()
      expect(followup).not.toHaveBeenCalled()
    },
  }
}

function notice(kind: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: `${kind} notice` }],
    source: { kind, form: 'notice', summary: `${kind} completed` },
  })
}

/** Claim the entire next step and one queued turn, as the driver does before pre-step. */
async function claimTurn(ctx: Context, agent: Agent, turn: number, admit = (batch: UserMessage[]) => batch) {
  const { session, inbox } = agent
  session.append('turn/start', { turn })
  const messages = [...inbox.nextStep, ...inbox.nextTurn.slice(0, 1)]
  for (const target of ['next-step', 'next-turn'] as const) {
    const removedCount = target === 'next-step' ? inbox.nextStep.length : Math.min(1, inbox.nextTurn.length)
    if (removedCount) session.append('agent/inbox/spliced', { target, start: 0, removedCount, inserted: [] })
  }
  const controller = new AbortController()
  const decision = await testPreStep(ctx, ctx as never, 'agent/pre-step', {
    agent, messages, turn, step: 1, signal: controller.signal,
  }, async () => ({ kind: 'enter' as const, messages: admit(messages) }))
  expect(decision).toEqual({ kind: 'reject' })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return controller
}

async function hiddenBatch(fail = false) {
  const ctx = await mount()
  const session = await wakeTestSession(ctx, await workspace(), 'runtime-hidden-batch')
  const { agent } = inboxAgent(ctx, session)
  const idle = deferred<void>()
  agent.whenIdle = () => idle.promise
  const requests: HarnessTurnRequest[] = []
  ctx.federatedHarness.register(provider(async (request) => {
    requests.push(request)
    if (fail) throw new Error('Synthetic provider unavailable')
    request.emit({ type: 'assistant', id: `answer-${requests.length}`, phase: 'final', content: [{ type: 'text', text: 'Done.' }] })
    return {
      status: 'completed',
      binding: { nativeSessionId: 'thread-batch', cursor: requests.length, updatedAt: '2026-12-29T00:00:00.000Z' },
    }
  }))
  const followup = vi.fn((message: UserMessage) => agent.inbox.append('next-turn', message))
  agent.followup = followup
  await ctx.federatedHarness.select(agent, 'codex', 'default')
  const report = createUserMessage({
    source: { kind: 'agent-message', form: 'relay', senderSessionId: sessions.SessionId('child') },
    content: [{ type: 'text', text: 'Member report' }],
  })
  agent.inbox.append('next-step', report)
  const result = ctx.federatedHarness.sendHiddenPrompt(agent, {
    prompt: 'Run hidden work', presentation: { mode: 'visible' }, toolPolicy: { kind: 'none' },
  })
  await vi.waitFor(() => { expect(followup).toHaveBeenCalledOnce() })
  followup.mockClear()
  return { ctx, agent, idle, wake: agent.wake, followup, requests, result, report }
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

    const session = await wakeTestSession(ctx, cwd, 'runtime-acp-interjection')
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

    const session = await wakeTestSession(ctx, cwd, 'runtime-steer-forward')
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

    const session = await wakeTestSession(ctx, cwd, 'runtime-steer-refused')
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

    const session = await wakeTestSession(ctx, cwd, 'runtime-steer-unsupported')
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

    const session = await wakeTestSession(ctx, cwd, 'runtime-steer-withheld-pair')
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

  it.each(['tool-jobs', 'subagent', 'schedule', 'agent-message', 'subagent-settled', 'team-message'])(
    'keeps a sole %s notice out of steering and wakes once idle', async (kind) => {
      const fixture = await queuedExternalTurn()
      const message = notice(kind)
      fixture.agent.inbox.append('next-step', message)
      await Promise.resolve()
      expect(fixture.steered).not.toHaveBeenCalled()
      await fixture.finish()
      fixture.idle.resolve()
      await vi.waitFor(() => { expect(fixture.wake).toHaveBeenCalledOnce() })
      expect(fixture.followup).not.toHaveBeenCalled()
      expect(fixture.agent.inbox.nextStep).toEqual([message])
      expect(fixture.steered).not.toHaveBeenCalled()
      expect(fixture.session.snapshotEvents().some(event =>
        event.type === 'agent/inbox/spliced' && event.data.outcome !== undefined)).toBe(false)
    },
  )

  it.each([
    'read', 'mixed', 'partial', 'paged', 'gap', 'truncated', 'failed tool', 'failed child', 'stale', 'ambiguous',
    'no receipt', 'new turn', 'legacy', 'next turn', 'duplicate', 'marker only', 'serialized', 'canceled', 'no stop reason', 'image', 'reasoning',
  ])('settles only confirmed full member reads: %s', async scenario => {
    const controller = new AbortController()
    const f = await queuedExternalTurn(controller.signal)
    const id = sessions.SessionId('child')
    const content = (text: string) => [{ type: 'text' as const, text }]
    const settlement = () => createUserMessage({
      source: { kind: 'subagent-settled', form: 'notice', summary: 'Done', senderSessionId: id,
        ...(scenario === 'no stop reason' ? {} : { stopReason: 'completed' as const }) },
      content: [...content('Done'), ...content('Its closing message:'), ...content('done')],
    })
    const pending = settlement()
    f.agent.inbox.append(scenario === 'next turn' ? 'next-turn' : 'next-step', pending)
    const duplicate = scenario === 'duplicate' ? settlement() : undefined
    if (duplicate) f.agent.inbox.append('next-step', duplicate)
    const history = [
      { type: 'subagent/descriptor', data: { provider: TEAM_PROVIDER } },
      ...[1, 2].flatMap(turn => [
        { type: 'turn/start', data: { turn } },
        { type: 'assistant/message', data: { turn, message: { content: [
          ...(scenario === 'image' ? [{ type: 'image', data: 'image-data' }] : []),
          ...(scenario === 'reasoning' ? [{ type: 'reasoning', text: 'private' }] : []),
          ...content(turn === 1 && scenario !== 'ambiguous' ? 'first' : 'done'),
        ] } } },
        { type: 'turn/end', data: { turn, reason: { kind: scenario === 'failed child' ? 'error' : 'completed' } } },
      ]),
    ]
    if (scenario === 'stale') history.push({ type: 'turn/start', data: { turn: 3 } })
    const definitions = new Map()
    const child = { header: { parentSession: f.agent.id }, snapshotEvents: () => history }
    const ctx = {
      tools: { register: (tool: { name: string }) => { definitions.set(tool.name, tool); return () => {} }, guard: () => () => {} },
      agents: { get: (key: string) => key === f.agent.id ? f.agent : undefined }, sessions: { get: () => child },
      subagents: { startActivation: vi.fn(), interrupt: vi.fn(), registerProvider: () => () => {} }, on: () => () => {},
      get(name: string) { return this[name as keyof typeof this] },
    }
    const dispose = new ConfiguredMembers(ctx as never, {} as never, DEFAULT_TEAM_LIMITS).install()
    const tool = definitions.get('get_team_member_output')
    const read = async (cursor: number, limit?: number) => {
      const args = { id, cursor, ...(limit ? { limit } : {}) }
      const value = await tool.execute(args, { agent: f.agent, signal: f.request.signal })
      const rendered = tool.output.render(args, value)[0].text
      const meta = tool.output.presentationMeta?.(args, value)
      const text = scenario === 'truncated' ? rendered.slice(0, 20) : rendered
      expect(text).not.toContain(pending.id)
      const directory = f.request.federatedMcp!.args
      const marker = recordSharedToolResult(directory[directory.indexOf('--handoff') + 1]!, String(f.agent.id), 1,
        tool.name, args, { ok: true, text, ...(meta === undefined ? {} : { meta }) })
      f.request.emit({ type: 'tool-started', name: 'mcp__dsh__dt_get_team_member_output', id: `read-${cursor}`, arguments: args })
      const raw = `${text}\n\n${marker}`
      const output = scenario === 'no receipt' ? text : scenario === 'marker only' ? marker
        : scenario === 'serialized' ? JSON.stringify(content(raw)) : raw
      f.request.emit({ type: 'tool-completed', id: `read-${cursor}`, output, isError: scenario === 'failed tool' })
    }
    await read(0, ['partial', 'paged', 'gap'].includes(scenario) ? 2 : undefined)
    if (scenario === 'paged' || scenario === 'gap') await read(scenario === 'paged' ? 2 : 3)
    dispose()
    expect([...f.agent.inbox.nextStep, ...f.agent.inbox.nextTurn]).toContainEqual(pending)
    if (scenario === 'legacy') Reflect.deleteProperty(f.agent, 'wake')
    const other = scenario === 'mixed' ? notice('agent-message') : scenario === 'new turn' ? settlement() : undefined
    if (other) f.agent.inbox.append('next-step', other)
    if (scenario === 'canceled') controller.abort()
    await f.finish()
    f.idle.resolve()
    await f.idle.promise
    const consumed = ['read', 'mixed', 'new turn', 'legacy', 'paged', 'next turn', 'serialized', 'no stop reason', 'reasoning'].includes(scenario)
    expect(f.agent.inbox.nextStep).toEqual([...(consumed ? [] : [pending]), ...(duplicate ? [duplicate] : []), ...(other ? [other] : [])])
    expect(f.agent.inbox.nextTurn).toEqual([])
    expect(f.wake).toHaveBeenCalledTimes(scenario !== 'canceled' && (!consumed || other) ? 1 : 0)
    expect(f.followup).not.toHaveBeenCalled()
  })

  it('wakes for a child that finishes after the parent returns but before idle', async () => {
    const f = await queuedExternalTurn()
    await f.finish()
    const late = notice('subagent-settled')
    f.agent.inbox.append('next-step', late)
    f.idle.resolve()
    await f.idle.promise
    expect(f.wake).toHaveBeenCalledOnce()
    expect(f.agent.inbox.nextStep).toEqual([late])
  })

  it('preserves passive context, distinct reports and settlements, and multiple nextTurn items in claim order', async () => {
    const fixture = await queuedExternalTurn()
    const passive = notice('federated-harness')
    const report = notice('agent-message')
    const settlement = notice('subagent-settled')
    const first = input('first queued turn')
    const second = input('second queued turn')
    fixture.agent.inbox.append('next-step', passive)
    fixture.agent.inbox.append('next-step', report)
    fixture.agent.inbox.append('next-step', settlement)
    fixture.agent.inbox.append('next-turn', first)
    fixture.agent.inbox.append('next-turn', second)
    await fixture.finish()
    const beforeWake = fixture.session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced')
    fixture.idle.resolve()
    await vi.waitFor(() => { expect(fixture.wake).toHaveBeenCalledOnce() })
    expect(fixture.followup).not.toHaveBeenCalled()
    // Waking produces no queue splices, including canceled/discarded removals.
    expect(fixture.session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced')).toEqual(beforeWake)
    expect(fixture.agent.inbox.nextStep).toEqual([passive, report, settlement])
    expect(fixture.agent.inbox.nextTurn).toEqual([first, second])
    expect(fixture.steered).not.toHaveBeenCalled()
  })

  it('wakes multiple nextTurn messages in their original order without an async notice', async () => {
    const fixture = await queuedExternalTurn()
    const messages = [input('first'), input('second')]
    for (const message of messages) fixture.agent.inbox.append('next-turn', message)
    await fixture.finish()
    fixture.idle.resolve()
    await vi.waitFor(() => { expect(fixture.wake).toHaveBeenCalledOnce() })
    expect(fixture.followup).not.toHaveBeenCalled()
    expect(fixture.agent.inbox.nextTurn).toEqual(messages)
  })

  it('rechecks for a team notice arriving after the external leg finishes but before idle', async () => {
    const fixture = await queuedExternalTurn()
    await fixture.finish()
    expect(fixture.agent.inbox.nextStep).toEqual([])
    const late = notice('agent-message')
    fixture.agent.inbox.append('next-step', late)
    fixture.idle.resolve()
    await vi.waitFor(() => { expect(fixture.wake).toHaveBeenCalledOnce() })
    expect(fixture.agent.inbox.nextStep).toEqual([late])
  })

  it.each(['federated-harness', 'unrecognized-context'])(
    'does not steer or wake for a sole passive %s notice', async (kind) => {
      const fixture = await queuedExternalTurn()
      fixture.agent.inbox.append('next-step', notice(kind))
      await fixture.finish()
      fixture.idle.resolve()
      await fixture.idle.promise
      expect(fixture.steered).not.toHaveBeenCalled()
      expect(fixture.wake).not.toHaveBeenCalled()
      expect(fixture.followup).not.toHaveBeenCalled()
    },
  )

  it('does not wake again if the input was already consumed before idle', async () => {
    const fixture = await queuedExternalTurn()
    fixture.agent.inbox.append('next-step', notice('agent-message'))
    await fixture.finish()
    fixture.session.append('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] })
    fixture.idle.resolve()
    await fixture.idle.promise
    expect(fixture.wake).not.toHaveBeenCalled()
    expect(fixture.followup).not.toHaveBeenCalled()
  })

  it('does not wake if the turn is aborted while waiting for idle', async () => {
    const controller = new AbortController()
    const fixture = await queuedExternalTurn(controller.signal)
    const message = notice('subagent-settled')
    fixture.agent.inbox.append('next-step', message)
    await fixture.finish()
    controller.abort()
    fixture.idle.resolve()
    await fixture.idle.promise
    expect(fixture.wake).not.toHaveBeenCalled()
    expect(fixture.followup).not.toHaveBeenCalled()
    expect(fixture.agent.inbox.nextStep).toEqual([message])
  })

  it.each(['next-step', 'next-turn'] as const)(
    'retains the legacy remove/followup fallback for %s on DSH without wake', async (target) => {
      const fixture = await queuedExternalTurn()
      Reflect.deleteProperty(fixture.agent, 'wake')
      const first = notice('tool-jobs')
      const latest = notice('agent-message')
      fixture.agent.inbox.append('next-step', first)
      fixture.agent.inbox.append(target, latest)
      await fixture.finish()
      fixture.idle.resolve()
      await vi.waitFor(() => { expect(fixture.followup).toHaveBeenCalledExactlyOnceWith(latest) })
      expect(fixture.agent.inbox.nextStep).toEqual([first])
      expect(fixture.agent.inbox.nextTurn).toEqual([])
    },
  )

  it('keeps the first queued turn first when legacy followup appends to the tail', async () => {
    const fixture = await queuedExternalTurn()
    const { agent, followup } = fixture
    Reflect.deleteProperty(agent, 'wake')
    followup.mockImplementation((message: UserMessage) => agent.inbox.append('next-turn', message))
    const report = notice('agent-message')
    const turns = [input('A'), input('B'), input('C')]
    agent.inbox.append('next-step', report)
    for (const message of turns) agent.inbox.append('next-turn', message)
    await fixture.finish()
    fixture.idle.resolve()
    await fixture.idle.promise
    expect(followup).toHaveBeenCalledOnce()
    expect(agent.inbox.nextTurn).toEqual(turns)
    expect(agent.inbox.nextStep).toEqual([report])
  })

  it('does not resubmit input that the legacy inbox could not remove', async () => {
    const fixture = await queuedExternalTurn()
    Reflect.deleteProperty(fixture.agent, 'wake')
    fixture.agent.inbox.append('next-turn', input('already claimed'))
    vi.spyOn(fixture.agent.inbox, 'remove').mockReturnValue(false)
    await fixture.finish()
    fixture.idle.resolve()
    await fixture.idle.promise
    expect(fixture.followup).not.toHaveBeenCalled()
  })

  it('keeps a legacy background connection open for requeue but closes it on a real discard', async () => {
    const fixture = await queuedExternalTurn()
    const { agent, followup, closeSession } = fixture
    Reflect.deleteProperty(agent, 'wake')
    followup.mockImplementation((message: UserMessage) => agent.inbox.append('next-turn', message))
    const background = createUserMessage({
      source: { kind: 'federated-background', harness: 'codex', continuation: 'live', form: 'notice', summary: 'Ready' },
      content: [{ type: 'text', text: 'Ready' }],
    })
    agent.inbox.append('next-turn', background)
    await fixture.finish()
    Object.defineProperty(agent, 'status', { value: 'idle' })
    closeSession.mockClear()
    fixture.idle.resolve()
    await fixture.idle.promise
    expect(followup).toHaveBeenCalledExactlyOnceWith(background)
    expect(closeSession).not.toHaveBeenCalled()
    expect(agent.inbox.remove(background.id)).toBe(true)
    expect(closeSession).toHaveBeenCalledExactlyOnceWith(agent.session.id)
  })

  it.each(['wake', 'followup'])('delivers admitted reports once after an isolated hidden turn via %s', async (method) => {
    const { ctx, agent, idle, wake, followup, requests, result, report } = await hiddenBatch()
    if (method === 'followup') Reflect.deleteProperty(agent, 'wake')
    const settlement = createUserMessage({
      source: { kind: 'subagent-settled', form: 'notice', summary: 'Done', senderSessionId: sessions.SessionId('child') },
      content: [{ type: 'text', text: 'Member finished' }],
    })
    const filtered = notice('agent-message')
    const late = notice('team-message')
    agent.inbox.append('next-step', settlement)
    agent.inbox.append('next-step', filtered)
    await claimTurn(ctx, agent, 1, batch => {
      agent.inbox.append('next-step', late)
      return [...batch.filter(message => message.id !== filtered.id), notice('schedule')]
    })
    await expect(result).resolves.toMatchObject({ text: 'Done.' })
    expect(requests[0]?.prompt).toContain('Run hidden work')
    expect(requests[0]?.prompt).not.toContain('Member report')
    expect(requests[0]?.currentMessages).toEqual([])
    const expected = [report, settlement, late]
    expect(agent.inbox.nextStep).toEqual(expected)
    expect(agent.inbox.nextTurn).toEqual([])
    expect(wake).not.toHaveBeenCalled()
    expect(followup).not.toHaveBeenCalled()
    idle.resolve()
    await idle.promise
    expect(method === 'wake' ? wake : followup).toHaveBeenCalledOnce()
    await claimTurn(ctx, agent, 2)
    expect(requests).toHaveLength(2)
    expect(requests[1]?.currentMessages.map(message => message.id)).toEqual(expected.map(message => message.id))
    expect(requests[1]?.prompt).toContain('Member report')
    const rows = agent.session.snapshotEvents().flatMap(event => event.type === 'user/message' ? [event.data.id] : [])
    expect(rows).toEqual(expected.map(message => message.id))
    expect([...agent.inbox.nextStep, ...agent.inbox.nextTurn]).toEqual([])
    expect(method === 'wake' ? wake : followup).toHaveBeenCalledOnce()
  })

  it.each(['next-step', 'next-turn'] as const)('does not duplicate a report already restored to %s', async (target) => {
    const { ctx, agent, idle, result, report } = await hiddenBatch()
    await claimTurn(ctx, agent, 1, batch => {
      agent.inbox.append(target, report)
      return batch
    })
    await result
    expect([...agent.inbox.nextStep, ...agent.inbox.nextTurn]).toEqual([report])
    idle.resolve()
    await idle.promise
  })

  it('reports a refused inbox return to the host and hidden caller before running the provider', async () => {
    const { ctx, agent, requests, result } = await hiddenBatch()
    const error = new Error('Could not persist inbox')
    vi.spyOn(agent.inbox, 'splice').mockImplementationOnce(() => { throw error })
    await Promise.all([expect(result).rejects.toBe(error), expect(claimTurn(ctx, agent, 1)).rejects.toBe(error)])
    expect(requests).toEqual([])
  })

  it('retains a report and schedules a wake even when the hidden provider fails', async () => {
    const { ctx, agent, idle, wake, result, report } = await hiddenBatch(true)
    const rejected = expect(result).rejects.toThrow('Synthetic provider unavailable')
    await claimTurn(ctx, agent, 1)
    await rejected
    expect(agent.inbox.nextStep).toEqual([report])
    idle.resolve()
    await idle.promise
    expect(wake).toHaveBeenCalledOnce()
  })

  it('does not resurrect a returned report when the host clears the queue before idle', async () => {
    const { ctx, agent, idle, wake, result, report } = await hiddenBatch()
    const controller = await claimTurn(ctx, agent, 1)
    await result
    expect(agent.inbox.nextStep).toEqual([report])
    agent.inbox.clear()
    controller.abort()
    idle.resolve()
    await idle.promise
    expect(wake).not.toHaveBeenCalled()
    expect(agent.inbox.nextStep).toEqual([])
  })

  it('uses the idle recheck and queue-preserving wake for synthetic external legs too', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const idle = deferred<void>()
    ctx.federatedHarness.register(provider(async (request) => {
      request.emit({ type: 'assistant', id: 'synthetic-answer', phase: 'final', content: [{ type: 'text', text: 'Hidden work done.' }] })
      return {
        status: 'completed',
        binding: { nativeSessionId: 'thread-synthetic', cursor: 1, updatedAt: '2026-12-29T00:00:00.000Z' },
      }
    }))
    const session = await wakeTestSession(ctx, cwd, 'runtime-synthetic-wake')
    const { agent } = inboxAgent(ctx, session)
    agent.whenIdle = () => idle.promise
    const followup = vi.fn()
    agent.followup = followup
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    const result = ctx.federatedHarness.sendHiddenPrompt(agent, {
      prompt: 'Run hidden work', presentation: { mode: 'visible' }, toolPolicy: { kind: 'none' },
    })
    await vi.waitFor(() => { expect(followup).toHaveBeenCalledOnce() })
    const syntheticMessage = followup.mock.calls[0]![0] as UserMessage
    session.append('turn/start', { turn: 1 })
    await expect(runStep(ctx, agent, syntheticMessage)).resolves.toEqual({ kind: 'reject' })
    await expect(result).resolves.toMatchObject({ text: 'Hidden work done.' })
    expect(agent.wake).not.toHaveBeenCalled()
    const late = notice('subagent-settled')
    agent.inbox.append('next-step', late)
    const beforeWake = session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced')
    idle.resolve()
    await vi.waitFor(() => { expect(agent.wake).toHaveBeenCalledOnce() })
    expect(followup).toHaveBeenCalledOnce()
    expect(agent.inbox.nextStep).toEqual([late])
    expect(session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced')).toEqual(beforeWake)
  })
})
