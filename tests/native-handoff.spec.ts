import { testPreStep } from './tool-turn-fixture.ts'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { createUserMessage, LlmAdapter, LlmRuntime, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import type { HarnessProvider, HarnessTurnRequest } from '../src/contracts.ts'
import { DEFAULT_HANDOFF_LIMITS, type HandoffEnvelope, type HandoffMode } from '../src/handoff-v2.ts'
import { DshTurnProjector } from '../src/projector.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { resolveHandoffDirectory } from '../src/state.ts'
import { summarizeHandoffPrompt } from '../src/summarize.ts'
import { testAgent, testSession } from './harness.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function reopen(session: Session): Session {
  const restore = sessionFormatCatalog.createRestore(
    sessionFormatCatalog.encodeCurrentHeader(session.header, session.inheritedEventCount),
    { recovery: 'strict', validation: 'current' },
  )
  for (const event of session.snapshotEvents()) restore.decodeRow(event)
  const artifact = restore.finish()
  return Session.fromRestore(SessionId(artifact.header.id), artifact.events, artifact.header,
    SessionLogOffset(artifact.inheritedEventCount), 'detached')
}

const nativeModel = 'deepseek-v4.1-flash'
const oldRoute = { provider: 'sub2api', model: nativeModel }
const smallRoute = { provider: 'small-window', model: nativeModel }

class MeteredModel extends LlmAdapter {
  readonly call = vi.fn<(options: GenerateOptions) => void>()
  constructor(private readonly window: number, private readonly output: number) { super() }

  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model, context: { contextWindow: this.window }, defaultMaxTokens: this.output }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.call(options)
    const block = { type: 'text' as const, text: 'Native DSH pressure summary.' }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function fixture(mode: HandoffMode = 'summary', options: {
  small?: boolean
  header?: boolean
  run?: HarnessProvider['runTurn']
  timeout?: number
  assistantText?: string
  auto?: boolean
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-native-handoff-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  const llm = new LlmRuntime(ctx)
  const old = new MeteredModel(128_000, 1024)
  const small = new MeteredModel(880, 128)
  ctx.effect(() => llm.registerAdapter([oldRoute.provider], old))
  ctx.effect(() => llm.registerAdapter([smallRoute.provider], small))
  let original: BasicCompactionEngine | undefined
  await ctx.plugin(Object.assign((scope: Context) => {
    original = new BasicCompactionEngine(scope, {
      auto: options.auto ?? false, headroomTokens: 0, retainTokens: 0, maxTokens: 128,
    })
  }, { inject: ['llm', 'tokenMeter'] }))
  const settingsPath = join(root, 'settings.json')
  const limits = { ...DEFAULT_HANDOFF_LIMITS, summaryBudgetTokens: 512, summaryTurnTimeoutMs: options.timeout ?? 2000 }
  await ctx.plugin((scope) => {
    new FederatedHarnessRuntime(scope, {
      handoffRoot: '.handoff', newConversationDefaults: { harness: 'dsh', mode: 'default' },
      maxHistoryMessages: 20, handoffMode: mode, handoffLimits: limits,
      remoteSettingsPath: settingsPath,
    })
  })
  const order: string[] = []
  const run = vi.fn(options.run ?? (async (request: HarnessTurnRequest) => {
    order.push('summarize')
    request.emit({ type: 'assistant', id: 'summary-final', phase: 'final',
      content: [{ type: 'text', text: 'Native summary: preserve the goal and finish the pending fix.' }],
      model: 'deepseek-v4.1-flash' })
    return { status: 'completed' as const, binding: {
      nativeSessionId: 'native-source', model: 'deepseek-v4.1-flash', updatedAt: new Date().toISOString(),
    } }
  }))
  const unregister = ctx.federatedHarness.register({
    info: { id: 'claude', name: 'Claude Code', transport: 'managed-sdk', capabilities: [] },
    runTurn: run,
    async closeSession() { order.push('close') },
  })
  const session = testSession(root, 'native-handoff-test')
  const agent = testAgent(ctx, session)
  await ctx.federatedHarness.select(agent, 'claude', 'default')
  session.append('turn/start', { turn: 1 })
  const projector = new DshTurnProjector(session, 1, 1, 'claude', 'deepseek-v4.1-flash')
  projector.begin([user('Keep the existing work and finish the pending fix.')], 'Retain these system constraints.')
  if (options.header) session.append('request/header', {
    header: { config: oldRoute }, reason: 'initial',
  })
  if (!options.small) {
    // Legacy Claude image results are plain JSON text, not typed image blocks.
    // Replacing the surface must also repair histories created before this fix.
    for (let index = 0; index < 32; index++) {
      projector.accept({ type: 'tool-started', id: `image-${index}`, name: 'read', arguments: { path: `image-${index}.png` } })
      projector.accept({ type: 'tool-completed', id: `image-${index}`, isError: false,
        output: JSON.stringify({ type: 'image', data: 'A'.repeat(32_768) }) })
    }
  }
  projector.accept({ type: 'assistant', id: 'source-final', phase: 'final',
    content: [{ type: 'text', text: options.assistantText ?? 'The pending fix is not finished.' }], model: 'deepseek-v4.1-flash' })
  projector.finish()
  if (options.auto) {
    const step = (session.snapshotEvents().findLast(row => row.type === 'step/end')?.data.step ?? 0) + 1
    session.append('step/start', { turn: 1, step })
    session.append('user/message', user('Carry the latest result forward.'), { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step })
  }
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await ctx.federatedHarness['state'].bind(session, 'claude', {
    nativeSessionId: 'native-source', model: 'deepseek-v4.1-flash', updatedAt: new Date().toISOString(),
  })
  await ctx.federatedHarness.select(agent, 'dsh', 'default')
  order.length = 0
  const directory = resolveHandoffDirectory(root, '.handoff', session.id)
  const message = user('Continue: implement the fix, without deployment.')
  const controller = new AbortController()
  const payload = { modelSelection: oldRoute, agent, messages: [message], turn: 2, step: 1, signal: controller.signal }
  const next = vi.fn(async () => {
    order.push('native-pre-step')
    return { kind: 'enter' as const, messages: [message] }
  })
  const invoke = () => {
    session.append('turn/start', { turn: 2 })
    return testPreStep(ctx, ctx, 'agent/pre-step', payload, next)
  }
  const finish = () => {
    // This is the original loop's first native step, not a plugin-owned step.
    session.append('step/start', { turn: 2, step: 1 })
    session.append('user/message', message, { surfaceOp: 'append' })
    session.append('step/end', { turn: 2, step: 1 })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  }
  const envelope = async (): Promise<HandoffEnvelope> => JSON.parse(await readFile(join(directory, 'dsh.handoff.v2.json'), 'utf8'))
  return { ctx, session, agent, root, directory, settingsPath, limits, run, order, message, payload, controller, next, invoke, finish, envelope, original, unregister, old, small }
}

describe('external-to-DSH handoff', () => {
  it('bounds a headerless legacy tool history before downstream policy and the first native request', async () => {
    const f = await fixture()
    const before = f.session.deriveMessages()
    expect(f.session.requestHeader()).toBeUndefined()
    expect(f.ctx.tokenMeter.measure(f.session).surfaceTokens).toBeGreaterThan(200_000)
    f.next.mockImplementationOnce(async () => {
      f.order.push('native-pre-step')
      expect(f.session.deriveMessages()).toHaveLength(2)
      return { kind: 'enter', messages: [f.message] }
    })
    const decision = await f.invoke()
    expect(decision).toEqual({ kind: 'enter', messages: [f.message] })
    // Cordis returns traced service views; the original resolved config stays identical.
    expect(f.ctx.get('compaction')?.config === f.original?.config).toBe(true)
    expect(f.order).toEqual(['summarize', 'close', 'native-pre-step'])
    expect(f.run).toHaveBeenCalledOnce()
    expect(f.run.mock.calls[0]![0]).toMatchObject({
      prompt: summarizeHandoffPrompt(512, 'DeepSeek Harness'),
      binding: { nativeSessionId: 'native-source' }, currentMessages: [],
    })
    const messages = f.session.deriveMessages()
    expect(messages[0]).toEqual(before[0])
    expect(JSON.stringify(messages)).not.toContain('A'.repeat(1000))
    expect(JSON.stringify(messages)).toContain('Native summary: preserve the goal')
    expect(f.session.snapshotEvents().filter(event => event.type === 'tool/result')).toHaveLength(32)
    expect(f.session.snapshotEvents().filter(event => event.type === 'step/start' && event.data.turn === 2)).toHaveLength(0)
    const event = f.session.snapshotEvents().find(event => event.type === 'compaction/summary')
    if (event?.type !== 'compaction/summary') throw new Error('missing summary')
    expect(f.ctx.tokenMeter.estimateMessage(user(event.data.summary.flatMap(block => block.type === 'text' ? [block.text] : []).join('')))).toBeLessThanOrEqual(512)
    expect(event.data.shadowedSeqs).toHaveLength(before.length - 1)
    const envelope = await f.envelope()
    expect(envelope.route.to).toBe('dsh')
    expect(envelope.currentInput).toEqual([f.message])
    expect(await readFile(envelope.transcript.path, 'utf8')).toContain('image-31.png')
    f.finish()
    const restored = reopen(f.session)
    expect(restored.deriveMessages()).toEqual(f.session.deriveMessages())
    expect({
      summaryHead: event.data.summary.flatMap(block => block.type === 'text' ? block.text.split('\n').slice(0, 2) : []),
      nativeEvents: f.session.snapshotEvents().filter(row => row.type === 'compaction/start' || row.type === 'compaction/summary'
        || row.type === 'compaction/end' || (row.type === 'step/start' && row.data.turn === 2)).map(row => row.type),
      latestRequest: restored.deriveMessages().at(-1)?.content,
    }).toMatchInlineSnapshot(`
      {
        "latestRequest": [
          {
            "text": "Continue: implement the fix, without deployment.",
            "type": "text",
          },
        ],
        "nativeEvents": [
          "compaction/start",
          "compaction/summary",
          "compaction/end",
          "step/start",
        ],
        "summaryHead": [
          "Continue this DSH session from the claude handoff.",
          "Handoff strategy: summary; requested: summary; brief: harness-summary.",
        ],
      }
    `)
    await testPreStep(f.ctx, f.ctx, 'agent/pre-step', { ...f.payload, turn: 3 }, f.next)
    expect(f.run).toHaveBeenCalledOnce()
    expect(f.session.snapshotEvents().filter(row => row.type === 'compaction/start')).toHaveLength(1)
  })

  it.each([
    ['summary', true, 'summary', 1],
    ['auto', true, 'notes', 0],
    ['auto', false, 'summary', 1],
    ['notes', true, 'notes', 0],
    ['minimal', true, 'minimal', 0],
  ] as const)('uses the configured %s strategy (fresh notes: %s)', async (mode, fresh, strategy, calls) => {
    const f = await fixture(mode)
    await writeFile(join(f.directory, 'notes.md'), 'Shared notes: finish the pending fix.')
    await writeFile(f.settingsPath, JSON.stringify({ handoff: { notesFreshnessMs: fresh ? 600_000 : 0.001 } }))
    // A past mtime makes staleness deterministic without sleeping.
    if (!fresh) {
      const { utimes } = await import('node:fs/promises')
      await utimes(join(f.directory, 'notes.md'), new Date(0), new Date(0))
    }
    await f.invoke()
    const envelope = await f.envelope()
    expect(envelope.handoff.mode).toBe(strategy)
    expect(f.run).toHaveBeenCalledTimes(calls)
    if (strategy === 'notes') expect(JSON.stringify(f.session.deriveMessages())).toContain('Shared notes: finish')
    if (strategy === 'minimal') expect(envelope.brief).toBeUndefined()
    f.finish()
    reopen(f.session)
  })

  it.each(['failure', 'timeout'] as const)('uses a bounded digest when the source reports %s', async (kind) => {
    const f = await fixture('summary', { timeout: 10,
      async run(request) {
        if (kind === 'failure') throw new Error('source unavailable')
        request.signal.throwIfAborted()
        return await new Promise<never>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
        })
      },
    })
    await f.invoke()
    const envelope = await f.envelope()
    expect(envelope.briefSource).toBe('deterministic')
    expect(envelope.handoff.fellBackFrom).toBe('summary')
    expect(envelope.handoff.fallbackReason).toMatch(kind === 'failure' ? /source unavailable/ : /timed out after 10ms/)
    expect(f.ctx.tokenMeter.measure(f.session).surfaceTokens).toBeLessThan(1000)
    expect(f.next).toHaveBeenCalledOnce()
    f.finish()
    reopen(f.session)
  })

  it('bounds history before downstream pressure policy even with an old native header', async () => {
    const f = await fixture('summary', { header: true })
    await f.ctx.plugin(Object.assign((scope: Context) => {
      scope.on('agent/pre-step', async ({ agent }, next) => {
        expect(scope.tokenMeter.measure(agent.session).surfaceTokens).toBeLessThan(1000)
        return next()
      })
    }, { inject: ['tokenMeter'] }))
    await f.invoke()
    expect(f.run).toHaveBeenCalledOnce()
    f.finish()
    reopen(f.session)
  })

  it('does not send the official pressure summary while an external Harness continues', async () => {
    const f = await fixture('summary', { header: true, auto: true })
    await f.ctx.federatedHarness.select(f.agent, 'claude', 'default')
    const compact = vi.spyOn(f.original!, 'compactIfNeeded')
    expect(f.ctx.tokenMeter.measure(f.session).totalTokens).toBeGreaterThan(128_000 * 0.8)
    expect(await f.invoke()).toEqual({ kind: 'reject' })
    expect(f.next).toHaveBeenCalledOnce()
    expect(f.run).toHaveBeenCalledOnce()
    expect(f.run.mock.calls[0]![0].currentMessages).toEqual([f.message])
    expect(f.old.call).not.toHaveBeenCalled()
    expect(compact).toHaveBeenCalledOnce()
    expect(f.session.snapshotEvents().some(row => row.type === 'compaction/summary')).toBe(false)
    expect(f.session.snapshotEvents().find(row => row.type === 'compaction/end')?.data.error)
      .toContain('the selected Harness owns context for this turn')
    f.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    reopen(f.session)
    // A subsequent native request (or another session using the same signal)
    // still reaches the adapter for a regular DSH compaction.
    const session = testSession(f.root, 'ordinary-dsh-pressure')
    const agent = testAgent(f.ctx, session)
    session.append('request/header', { header: { config: oldRoute }, reason: 'initial' })
    session.append('user/message', user('history '.repeat(63_000)), { surfaceOp: 'append' })
    session.append('user/message', user('continue'), { surfaceOp: 'append' })
    session.append('turn/start', { turn: 1 })
    await testPreStep(f.ctx, f.ctx, 'agent/pre-step', { ...f.payload, agent, turn: 1 }, f.next)
    expect(f.old.call).toHaveBeenCalledOnce()
    expect(session.snapshotEvents().some(row => row.type === 'compaction/summary')).toBe(true)
  })

  it('uses the selected smaller model, not the previous request window, to budget the handoff', async () => {
    const f = await fixture('notes', { header: true, auto: true })
    await writeFile(join(f.directory, 'notes.md'), 'Finish the pending fix. ' + 'evidence '.repeat(350))
    f.session.append('turn/start', { turn: 2 })
    const decision = await testPreStep(f.ctx, f.ctx, 'agent/pre-step',
      { ...f.payload, modelSelection: smallRoute }, f.next)
    expect(decision).toEqual({ kind: 'enter', messages: [f.message] })
    expect((await f.envelope()).handoff.mode).toBe('notes')
    expect(f.run).not.toHaveBeenCalled()
    expect(f.old.call).not.toHaveBeenCalled()
    const summary = f.session.snapshotEvents().find(row => row.type === 'compaction/summary')
    expect(summary?.data.maxTokens).toBeLessThan(f.limits.summaryBudgetTokens)
    const estimate = f.ctx.tokenMeter.measure(f.session, { config: smallRoute }).totalTokens
    expect(estimate + f.ctx.tokenMeter.estimateMessage(f.message) + 128).toBeLessThan(880)
    expect(JSON.stringify(f.session.deriveMessages())).toContain('Finish the pending fix.')
    f.finish()
    reopen(f.session)
  })

  it('rejects input that leaves no room before spending tokens or replacing history', async () => {
    const f = await fixture('summary', { header: true })
    const before = f.session.deriveMessages()
    f.session.append('turn/start', { turn: 2 })
    await expect(testPreStep(f.ctx, f.ctx, 'agent/pre-step', {
      ...f.payload, modelSelection: smallRoute, messages: [user('current input '.repeat(260))],
    }, f.next)).rejects.toThrow('leave no room in its context window')
    expect(f.run).not.toHaveBeenCalled()
    expect(f.old.call).not.toHaveBeenCalled()
    expect(f.next).not.toHaveBeenCalled()
    expect(f.session.deriveMessages()).toEqual(before)
  })

  it('does not reassign an unavailable external source summary to the old DSH model', async () => {
    const f = await fixture('summary', { header: true })
    f.unregister()
    f.ctx.federatedHarness.register({
      info: { id: 'codex', name: 'Codex', transport: 'managed-cli', capabilities: [] },
      async runTurn(request) {
        request.emit({ type: 'assistant', id: 'target-answer', phase: 'final',
          content: [{ type: 'text', text: 'The target received the handoff.' }], model: 'gpt-5.6-luna' })
        return { status: 'completed', binding: {
          nativeSessionId: 'native-target', updatedAt: new Date().toISOString(),
        } }
      },
    })
    await f.ctx.federatedHarness.select(f.agent, 'codex', 'default')
    expect(await f.invoke()).toEqual({ kind: 'reject' })
    expect(f.run).not.toHaveBeenCalled()
    expect(f.old.call).not.toHaveBeenCalled()
    expect(await f.envelope()).toMatchObject({
      route: { from: 'claude', to: 'codex' },
      handoff: { fellBackFrom: 'summary' }, briefSource: 'deterministic',
    })
  })

  it('uses the deterministic floor if the source provider is no longer registered', async () => {
    const f = await fixture()
    f.unregister()
    await f.invoke()
    expect(f.run).not.toHaveBeenCalled()
    expect((await f.envelope()).handoff.fallbackReason).toContain('no available native session')
    expect(f.ctx.tokenMeter.measure(f.session).surfaceTokens).toBeLessThan(1000)
    f.finish()
    reopen(f.session)
  })

  it('repairs an old failed native transition whose sidecar already lost lastRunHarness', async () => {
    const f = await fixture('summary', { header: true })
    await f.ctx.federatedHarness['state'].dropLastRun(f.session)
    expect((await f.ctx.federatedHarness['state'].read(f.session)).lastRunHarness).toBeUndefined()
    await f.invoke()
    expect(f.run).toHaveBeenCalledOnce()
    expect(f.ctx.tokenMeter.measure(f.session).surfaceTokens).toBeLessThan(1000)
    f.finish()
    reopen(f.session)
  })

  it('retains unanswered user corrections from a failed native request ahead of the older summary', async () => {
    const f = await fixture('summary', { header: true })
    await f.ctx.federatedHarness['state'].dropLastRun(f.session)
    f.session.append('turn/start', { turn: 2 })
    f.session.append('step/start', { turn: 2, step: 1 })
    f.session.append('user/message', user('Correction: stop the old task and implement the payment flow.'), { surfaceOp: 'append' })
    f.session.append('step/end', { turn: 2, step: 1 })
    f.session.append('turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too large' } } })
    f.session.append('turn/start', { turn: 3 })
    await testPreStep(f.ctx, f.ctx, 'agent/pre-step', { ...f.payload, turn: 3 }, f.next)
    const checkpoint = JSON.stringify(f.session.deriveMessages())
    expect(checkpoint).toContain('Correction: stop the old task and implement the payment flow.')
    expect(checkpoint.indexOf('Correction:')).toBeLessThan(checkpoint.indexOf('Native summary:'))
    f.session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    reopen(f.session)
  })

  it('does not summarize from a native binding ahead of a rewound log', async () => {
    const f = await fixture()
    await f.ctx.federatedHarness['state'].bind(f.session, 'claude', {
      nativeSessionId: 'rewound-source', model: 'deepseek-v4.1-flash',
      projectedEvents: Number(f.session.seq) + 100, updatedAt: new Date().toISOString(),
    })
    await f.invoke()
    expect(f.run).not.toHaveBeenCalled()
    expect((await f.envelope()).briefSource).toBe('deterministic')
    expect((await f.envelope()).bindings.claude).toBeUndefined()
    f.finish()
    reopen(f.session)
  })

  it('honors live settings and meters a non-ASCII summary rather than trusting its character count', async () => {
    const f = await fixture('auto', { async run(request) {
      request.emit({ type: 'assistant', id: 'long-summary', phase: 'final',
        content: [{ type: 'text', text: '保留目标和关键约束。'.repeat(2000) }], model: 'deepseek-v4.1-flash' })
      return { status: 'completed', binding: {
        nativeSessionId: 'native-source', model: 'deepseek-v4.1-flash', updatedAt: new Date().toISOString(),
      } }
    } })
    await writeFile(f.settingsPath, JSON.stringify({ handoff: { mode: 'summary', summaryBudgetTokens: 256 } }))
    await f.invoke()
    expect(f.run.mock.calls[0]![0].prompt).toBe(summarizeHandoffPrompt(256, 'DeepSeek Harness'))
    const event = f.session.snapshotEvents().find(row => row.type === 'compaction/summary')
    if (event?.type !== 'compaction/summary') throw new Error('missing summary')
    const text = event.data.summary.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
    expect(f.ctx.tokenMeter.estimateMessage(user(text))).toBeLessThanOrEqual(256)
    expect(text).toContain('保留目标')
    expect(text).toContain('truncated to its configured budget')
    expect((await f.envelope()).handoff.requestedMode).toBe('summary')
    f.finish()
    reopen(f.session)
  })

  it('does not admit a native request or discard history when cancelled during the source summary', async () => {
    const started = Promise.withResolvers<void>()
    const f = await fixture('summary', { async run(request) {
      started.resolve()
      request.signal.throwIfAborted()
      return await new Promise<never>((_resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
      })
    } })
    const before = f.session.deriveMessages()
    const pending = f.invoke()
    await started.promise
    const error = new Error('user cancelled the handoff')
    f.controller.abort(error)
    await expect(pending).rejects.toBe(error)
    expect(f.next).not.toHaveBeenCalled()
    expect(f.session.deriveMessages()).toEqual(before)
    expect(f.session.snapshotEvents().filter(row => row.type === 'compaction/summary')).toHaveLength(0)
    expect(f.session.snapshotEvents().filter(row => row.type === 'compaction/end')).toHaveLength(1)
    f.session.append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    reopen(f.session)
  })

  it('keeps short histories and ordinary DSH continuation free of summary calls', async () => {
    const f = await fixture('summary', { small: true })
    const before = f.session.deriveMessages()
    await f.invoke()
    expect(f.run).not.toHaveBeenCalled()
    expect(f.session.deriveMessages()).toEqual(before)
    f.finish()
    reopen(f.session)
  })

  it('does not admit the original history when official checkpoint framing prevents shrinkage', async () => {
    const f = await fixture('summary', { small: true, assistantText: 'A'.repeat(1300), async run(request) {
      request.emit({ type: 'assistant', id: 'long-summary', phase: 'final',
        content: [{ type: 'text', text: 'summary '.repeat(2000) }], model: 'deepseek-v4.1-flash' })
      return { status: 'completed', binding: {
        nativeSessionId: 'native-source', model: 'deepseek-v4.1-flash', updatedAt: new Date().toISOString(),
      } }
    } })
    const before = f.session.deriveMessages()
    const historyTokens = f.ctx.tokenMeter.measure(f.session).nodes.slice(1).reduce((sum, node) => sum + node.tokens, 0)
    await writeFile(f.settingsPath, JSON.stringify({ handoff: { summaryBudgetTokens: historyTokens - 1 } }))
    await expect(f.invoke()).rejects.toThrow('summary is not smaller than the shadowed content')
    expect(f.next).not.toHaveBeenCalled()
    expect(f.session.deriveMessages()).toEqual(before)
    expect(f.session.snapshotEvents().filter(row => row.type === 'compaction/summary')).toHaveLength(0)
    expect(f.session.snapshotEvents().filter(row => row.type === 'compaction/end')).toHaveLength(1)
    f.session.append('turn/end', { turn: 2, reason: {
      kind: 'error', error: { code: 'COMPACTION_REJECTED', message: 'summary is not smaller' },
    } })
    reopen(f.session)
  })
})
