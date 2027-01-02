import { testPreStep, sharedToolEnvelope } from './tool-turn-fixture.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage, LlmError, LlmRuntime, ReasoningEffortId, type LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { HarnessCatalog } from '../src/catalog.ts'
import type { HarnessProvider, HarnessTurnRequest } from '../src/contracts.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { HARNESS_MODELS_TOOL } from '../src/harness-models.ts'
import { installLightweightSessionReferences } from '../src/session-mentions.ts'
import { readRemoteBridgeSettings } from '../src/remote-bridge.ts'
import { atomicWriteJson, parseFederatedState, resolveHandoffDirectory } from '../src/state.ts'
import { testAgent, testSession } from './harness.ts'
import { TRANSCRIPT_FILE } from '../src/handoff-v2.ts'
import { productReviewFields, isDshToolApproval } from '../src/approval-origin.ts'
import { memberActivityFromReplay, memberToolCallId } from '../src/team-activity.ts'
import { TeamHarnessAdapter } from '../src/team-adapter.ts'
import { AutoApproveReviewer, AutoApproveSettingsStore } from '../src/auto-approve.ts'

const roots: string[] = []
const contexts: Context[] = []
/** The workspace root of the most recent mount: where its settings document lives. */
let lastMountRoot = ''

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  lastMountRoot = ''
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-federated-runtime-'))
  roots.push(root)
  return root
}

async function mount(catalog?: HarnessCatalog, lightweightSessionReferences = true, isolatedHandoff = false): Promise<Context> {
  const root = await workspace()
  lastMountRoot = root
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  await ctx.plugin((pluginCtx) => {
    new FederatedHarnessRuntime(pluginCtx, {
      handoffRoot: isolatedHandoff ? join(root, 'sessions') : '.federated',
      newConversationDefaults: { harness: 'dsh', mode: 'default' },
      maxHistoryMessages: 20,
      lightweightSessionReferences,
      // Selections recorded by tests stay inside the per-test workspace.
      remoteSettingsPath: join(root, 'settings.json'),
      ...(catalog === undefined ? {} : { catalog }),
    })
  })
  return ctx
}

function input(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

function info(): HarnessProvider['info'] {
  return {
    id: 'codex',
    name: 'Fake Codex',
    transport: 'managed-cli',
    capabilities: [
      { id: 'native-session-resume', availability: 'native', detail: 'test' },
      { id: 'plan', availability: 'native', detail: 'test' },
    ],
  }
}

function claudeInfo(): HarnessProvider['info'] {
  return {
    id: 'claude',
    name: 'Fake Claude',
    transport: 'managed-sdk',
    capabilities: [
      { id: 'native-session-resume', availability: 'native', detail: 'test' },
      { id: 'plan', availability: 'native', detail: 'test' },
    ],
    models: [{ id: 'claude-first', name: 'Claude First' }],
  }
}

class TestPlanMode extends Service {
  constructor(ctx: Context, private readonly selections: boolean[]) {
    super(ctx, 'planMode')
  }

  set(_agent: Agent, active: boolean): void {
    this.selections.push(active)
  }
}

type NativeSelection = Pick<LlmCallConfig, 'provider' | 'model' | 'reasoningEffort'>

async function nativeSelectionFixture(effort?: string, supportsEffort = true) {
  const ctx = await mount()
  const llm = new LlmRuntime(ctx)
  const route = { provider: 'deepseek-official', model: 'deepseek-v4.1-flash' }
  const resolve = vi.spyOn(llm, 'resolveModelInfo').mockResolvedValue({
    provider: route.provider, id: route.model, name: 'DeepSeek Flash',
    ...(supportsEffort ? { reasoning: {
      efforts: [{ id: ReasoningEffortId('off'), name: 'Off' }, { id: ReasoningEffortId('high'), name: 'High' }],
      defaultEffort: ReasoningEffortId('high'),
    } } : {}),
  })
  const session = testSession(await workspace())
  let selected: NativeSelection = { ...route, ...(effort === undefined ? {} : { reasoningEffort: ReasoningEffortId(effort) }) }
  const model = {
    current: () => ({ ...selected }),
    select: vi.fn((selection: NativeSelection) => {
      session.append('model/selection', selection)
      selected = selection
    }),
  }
  const agent = Object.assign(testAgent(ctx, session), { model })
  return { ctx, session, agent, model, resolve, route }
}

describe('FederatedHarnessRuntime', () => {
  it('links a member approval to its recorded tool and passes the attempted action to the reviewer', async () => {
    const ctx = await mount()
    await ctx.plugin(ApprovalService, {})
    const session = testSession(await workspace(), 'member-approval')
    const agent = testAgent(ctx, session)
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 2 })
    const llm = new LlmRuntime(ctx)
    const questions: string[] = []
    vi.spyOn(llm, 'stream').mockImplementation(async function* (options) {
      questions.push(options.messages.flatMap(message => message.content).flatMap(block => block.type === 'text' ? [block.text] : []).join('\n'))
      yield { type: 'text-delta', index: 0, text: '{"decision":"allow","risk":"low","reason":"reads the current directory"}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const store = new AutoApproveSettingsStore(join(lastMountRoot, 'review-fixture.json'))
    await store.save({ provider: 'deepseek', model: 'deepseek-v4.1-flash' })
    const reviewer = new AutoApproveReviewer(ctx, store, {
      autoApprovePresets: ['auto-approve'],
      permissionDefaults: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
      presets: () => ({ current: () => 'auto-approve' }),
    })
    ctx.on('approval/request', async request => {
      const { decision } = await reviewer.authorize({
        session: request.agent.session, toolName: request.toolName,
        ...(request.callId === undefined ? {} : { callId: request.callId }),
        dshTool: isDshToolApproval(request), ...productReviewFields(request),
      })
      return decision === 'allow' ? 'allowed-once' : 'rejected'
    })
    const action = { command: 'pwd', cwd: session.header.cwd }
    ctx.federatedHarness.register({ info: info(), async runTurn(request) {
      request.emit({ type: 'tool-started', id: 'native-call', name: 'bash', arguments: action })
      expect(await request.interaction.approve({ nativeCallId: 'native-call', toolName: 'bash', arguments: action, signal: request.signal })).toBe(true)
      request.emit({ type: 'tool-completed', id: 'native-call', output: 'fixture', isError: false })
      return { status: 'completed', binding: { nativeSessionId: 'fixture', cursor: 1, updatedAt: new Date().toISOString() } }
    } })
    const adapter = new TeamHarnessAdapter(
      (options, emit, capture) => ctx.federatedHarness.runMemberTurn(agent, {
        schema: 'dsh.team-member.v1', allowSubagents: false, maxDepth: 1,
        member: { id: 'fixture', harness: 'codex', model: 'gpt-5.6-luna', name: 'Fixture', description: '', instructions: '' },
      }, options, emit, capture),
      activity => ctx.federatedHarness.observeMemberActivity(agent, activity),
    )
    const finish = (await Array.fromAsync(adapter.stream({ provider: 'fixture', model: 'gpt-5.6-luna', messages: [input('Check the working directory')] }))).at(-1)
    expect(finish?.type === 'finish' && finish.reason.kind).toBe('stop')
    const row = finish?.type === 'finish' && memberActivityFromReplay(finish.replayState?.response)?.[0]
    expect(row).toMatchObject({ kind: 'tool', id: 'native-call', output: 'fixture' })
    if (!row || row.kind !== 'tool' || row.id === undefined) throw new Error('missing recorded call')
    const callId = memberToolCallId(1, 2, row.id)
    expect(questions).toEqual([expect.stringContaining(`Attempted action: ${JSON.stringify(action)}`)])
    expect(await reviewer.list(String(session.id))).toMatchObject([{ callId, action: JSON.stringify(action), source: 'model', status: 'approved' }])
    expect(session.snapshotEvents().find(event => event.type === 'approval/asked')?.data).toMatchObject({ callId })
    expect(session.snapshotEvents().find(event => event.type === 'approval/decided')?.data).toMatchObject({ outcome: 'allowed-once' })
    expect(session.snapshotEvents().some(event => event.type === 'tool/call')).toBe(false)
  })

  it('records the native model default before first send without a picker interaction', async () => {
    const { ctx, session, agent, model, route } = await nativeSelectionFixture()
    await agentEvents(ctx, agent).serial('agent/created', { source: 'startup' })
    expect(model.current()).toEqual({ ...route, reasoningEffort: 'high' })
    expect(session.snapshotEvents().some(event => event.type === 'model/selection'
      && event.data.reasoningEffort === 'high')).toBe(true)
  })

  it('repairs an unsupported native effort on return from Claude without using the Claude effort', async () => {
    const { ctx, agent, model, resolve, route } = await nativeSelectionFixture('xhigh')
    ctx.federatedHarness.register({ info: claudeInfo(), runTurn: vi.fn() })
    await ctx.federatedHarness.select(agent, 'claude', 'default', 'sonnet', false, 'low')
    expect(resolve).not.toHaveBeenCalled()
    expect(model.select).not.toHaveBeenCalled()
    await ctx.federatedHarness.select(agent, 'dsh', 'default')
    expect(model.current()).toEqual({ ...route, reasoningEffort: 'high' })
  })

  it('keeps a supported explicit effort and leaves models without efforts unset', async () => {
    const explicit = await nativeSelectionFixture('off')
    await agentEvents(explicit.ctx, explicit.agent).serial('agent/created', { source: 'startup' })
    await explicit.ctx.federatedHarness.select(explicit.agent, 'dsh', 'default')
    expect(explicit.model.current().reasoningEffort).toBe('off')
    expect(explicit.model.select).not.toHaveBeenCalled()

    const noReasoning = await nativeSelectionFixture(undefined, false)
    await agentEvents(noReasoning.ctx, noReasoning.agent).serial('agent/created', { source: 'startup' })
    expect(noReasoning.model.select).not.toHaveBeenCalled()
  })

  it('does not overwrite a newer manual choice while model capability lookup is pending', async () => {
    const { ctx, agent, model, resolve, route } = await nativeSelectionFixture('xhigh')
    const catalog = await resolve.getMockImplementation()?.(route.provider, route.model)
    if (catalog === undefined) throw new Error('missing native model fixture')
    resolve.mockImplementationOnce(async () => {
      model.select({ ...route, reasoningEffort: ReasoningEffortId('off') })
      return catalog
    })
    await ctx.federatedHarness.select(agent, 'dsh', 'default')
    expect(model.current().reasoningEffort).toBe('off')
    expect(model.select).toHaveBeenCalledTimes(1)
  })

  it('counts an external user turn when its provider finishes even though pre-step intercepts the DSH turn', async () => {
    const ctx = await mount(undefined, true, true)
    const session = testSession(await workspace(), 'quota-use')
    const agent = testAgent(ctx, session)
    const used = vi.spyOn(ctx.federatedHarness.autoQuota, 'used')
    ctx.federatedHarness.register({ info: info(), async runTurn(request) {
      request.emit({ type: 'assistant', id: 'answer', phase: 'final', content: [{ type: 'text', text: 'Done.' }] })
      return { status: 'completed', binding: { nativeSessionId: 'quota-native', updatedAt: 'fixture' } }
    } })
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    const messages = [input('Hello')]
    session.append('turn/start', { turn: 1 })
    await testPreStep(ctx, ctx, 'agent/pre-step', { agent, messages, turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages }))
    expect(used.mock.calls).toEqual([['codex']])
  })

  it('records outgoing instructions only while debugging, outside durable model messages and handoff data', async () => {
    const ctx = await mount(undefined, true, true)
    expect(ctx.get('tools')).toBeUndefined()
    const session = testSession(await workspace(), 'runtime-instruction-trace')
    session.append('user/message', input('Earlier DSH message'), { surfaceOp: 'append' })
    const agent = testAgent(ctx, session)
    const traceText = '  exact instruction\n'
    const settingsPath = join(lastMountRoot, 'settings.json')
    const debugHooks: boolean[] = []
    const exactPayload = '  exact submitted message\n'
    ctx.federatedHarness.register({
      info: info(),
      async runTurn(request) {
        debugHooks.push(request.onInstructions !== undefined)
        expect(request.onMessage === undefined).toBe(request.onInstructions === undefined)
        expect(request.prompt).toContain('Verbatim user input')
        expect(request.promptInstructions?.join(' ') ?? '').not.toContain('Verbatim user input')
        request.onInstructions?.('system', traceText)
        request.onMessage?.(['Verbatim user input', exactPayload], [{ mediaType: 'image/png', data: Uint8Array.of(1, 2, 3), name: 'attachment.png' }])
        request.emit({ type: 'assistant', id: `trace-${debugHooks.length}`, phase: 'final', content: [{ type: 'text', text: 'Done.' }] })
        return { status: 'completed', binding: { nativeSessionId: 'trace-native', updatedAt: 'fixture' } }
      },
    })
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    for (const [turn, debug] of [[1, undefined], [2, true], [3, false]] as const) {
      if (debug !== undefined) await atomicWriteJson(settingsPath, { dshRemoteMode: 'native', debugOutgoingInstructions: debug })
      const messages = [input('Verbatim user input')]
      session.append('turn/start', { turn })
      await testPreStep(ctx, ctx, 'agent/pre-step', { agent, messages, turn, step: 1, signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages }))
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    expect(debugHooks).toEqual([false, true, false])
    expect(ctx.get('tools')).toBeUndefined()
    expect(await ctx.federatedHarness.instructionTraces(String(session.id), 1)).toEqual([])
    expect(await ctx.federatedHarness.instructionTraces(String(session.id), 2)).toEqual([
      { harness: 'codex', channel: 'system', text: traceText },
      { harness: 'codex', channel: 'message', textBlocks: ['Verbatim user input', exactPayload],
        attachments: [{ mediaType: 'image/png', sizeBytes: 3, name: 'attachment.png' }] },
    ])
    expect(await ctx.federatedHarness.instructionTraces(String(session.id), 3)).toEqual([])
    expect(JSON.stringify(session.deriveMessages())).not.toContain('exact instruction')
    expect(JSON.stringify(session.snapshotEvents())).not.toContain('exact instruction')
    const directory = resolveHandoffDirectory(session.header.cwd!, join(lastMountRoot, 'sessions'), session.id)
    const transcript = await readFile(join(directory, 'transcript.md'), 'utf8')
    expect(transcript).toContain('Earlier DSH message')
    expect(transcript).not.toContain('exact instruction')
    expect(transcript).not.toContain(exactPayload)
    expect(JSON.stringify(session.snapshotEvents())).not.toContain('exact submitted message')
  })

  it('forwards only human-authored user messages when userMessageOnly is on', async () => {
    const ctx = await mount(undefined, true, true)
    const session = testSession(await workspace(), 'runtime-user-message-only')
    const agent = testAgent(ctx, session)
    const prompts: string[] = []
    ctx.federatedHarness.register({
      info: info(),
      async runTurn(request) {
        prompts.push(request.prompt)
        request.emit({ type: 'assistant', id: `plain-answer-${prompts.length}`, phase: 'final', content: [{ type: 'text', text: 'Done.' }] })
        return { status: 'completed', binding: { nativeSessionId: 'plain-native', updatedAt: 'fixture' } }
      },
    })
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    const settingsPath = join(lastMountRoot, 'settings.json')
    const injected = (kind: string, text: string) => createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind } as never,
    })
    const first = [
      injected('plugin:openviking-memory', 'profile memory'),
      input('Original question'),
      injected('skill-catalog', 'skill catalog'),
      injected('runtime-context', 'runtime context'),
      injected('time-context', 'time context'),
    ]
    session.append('turn/start', { turn: 1 })
    await testPreStep(ctx, ctx, 'agent/pre-step', { agent, messages: first, turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: first }))
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(prompts[0]).toContain('profile memory')
    expect(prompts[0]).toContain('skill catalog')
    expect(prompts[0]).toContain('runtime context')
    expect(prompts[0]).toContain('time context')

    await atomicWriteJson(settingsPath, { dshRemoteMode: 'native', userMessageOnly: true })
    // Sharing the model-list tool normally appends a turn-selection reminder;
    // the user-message-only prompt must stay exactly the human text.
    ctx.federatedHarness.registerAlwaysSharedTools([HARNESS_MODELS_TOOL])
    const second = [
      injected('plugin:openviking-memory', 'late memory'),
      input('Only my words'),
      injected('skill-catalog', 'late catalog'),
    ]
    session.append('turn/start', { turn: 2 })
    await testPreStep(ctx, ctx, 'agent/pre-step', { agent, messages: second, turn: 2, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: second }))
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    expect(prompts[1]).toBe('Only my words')
    expect(prompts[1]).not.toContain('late memory')
    expect(prompts[1]).not.toContain('late catalog')
    expect(prompts[1]).not.toContain('Together selection for this turn')
  })

  it('skips the handoff envelope when userMessageOnly is on and the target has not seen the session', async () => {
    const ctx = await mount(undefined, true, true)
    const session = testSession(await workspace(), 'runtime-user-message-only-switch')
    session.append('user/message', input('Earlier DSH message'), { surfaceOp: 'append' })
    const agent = testAgent(ctx, session)
    const requests: HarnessTurnRequest[] = []
    ctx.federatedHarness.register({
      info: info(),
      async runTurn(request) {
        requests.push(request)
        request.emit({ type: 'assistant', id: 'switch-answer', phase: 'final', content: [{ type: 'text', text: 'Done.' }] })
        return { status: 'completed', binding: { nativeSessionId: 'switch-native', updatedAt: 'fixture' } }
      },
    })
    await atomicWriteJson(join(lastMountRoot, 'settings.json'), { dshRemoteMode: 'native', userMessageOnly: true })
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    const messages = [
      createUserMessage({ content: [{ type: 'text', text: '<openviking-context>memory block</openviking-context>' }], source: { kind: 'plugin:openviking-memory' } as never }),
      input('Fresh question'),
      createUserMessage({ content: [{ type: 'text', text: 'skill catalog block' }], source: { kind: 'skill-catalog' } as never }),
    ]
    session.append('turn/start', { turn: 1 })
    await testPreStep(ctx, ctx, 'agent/pre-step', { agent, messages, turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages }))
    expect(requests).toHaveLength(1)
    expect(requests[0]?.prompt).toBe('Fresh question')
    expect(requests[0]?.prompt).not.toContain('memory block')
    expect(requests[0]?.prompt).not.toContain('skill catalog block')
    expect(requests[0]?.prompt).not.toContain('dsh.handoff.v2')
    expect(requests[0]?.prompt).not.toContain('Earlier DSH message')
    expect(requests[0]?.handoffPath).toBeUndefined()
    expect(requests[0]?.structuredHandoff).toBeUndefined()
  })

  it('publishes session query only for the admitted external agent with a query service', async () => {
    const ctx = await mount()
    const cwd = await workspace()
    const agent = testAgent(ctx, testSession(cwd, 'query-turn'))
    const other = testAgent(ctx, testSession(cwd, 'query-other'))
    const runtime = ctx.federatedHarness
    const directory = resolveHandoffDirectory(cwd, '.federated', agent.id)
    let admitted = true
    class Tools extends Service {
      constructor() { super(ctx, 'tools') }
      async resolve() {
        expect(runtime.isExternalToolTurn(agent)).toBe(true)
        expect(runtime.isExternalToolTurn(other)).toBe(false)
        return { view: () => new Map(), dispose() {} }
      }
      schemas() { return admitted ? [{ name: 'dsh_session_query' }, { name: 'unshared' }] : [] }
    }
    class Query extends Service { constructor() { super(ctx, 'sessionQuery') } }
    new Tools()
    const lists: string[][] = []
    runtime.register({
      info: info(),
      async runTurn(request) {
        const manifest = JSON.parse(await readFile(join(directory, 'shared-tools.json'), 'utf8'))
        lists.push(manifest.tools.map((entry: { name: string }) => entry.name))
        request.emit({ type: 'assistant', id: 'query-ack', phase: 'final', content: [{ type: 'text', text: 'Done.' }] })
        return { status: 'completed', binding: { nativeSessionId: String(agent.id), updatedAt: '2026-11-20T00:00:00.000Z' } }
      },
    })
    await runtime.select(agent, 'codex', 'default')
    for (const turn of [1, 2, 3]) {
      if (turn === 2) new Query()
      if (turn === 3) admitted = false
      const messages = [input('Query')]
      agent.session.append('turn/start', { turn })
      await testPreStep(ctx, ctx, 'agent/pre-step', { agent, messages, turn, step: 1, signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages }))
      expect(runtime.isExternalToolTurn(agent)).toBe(false)
      agent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    expect(lists).toEqual([[], ['dsh_session_query'], []])
  })

  it('dispatches a bridged goal pause in its own driver after another session starts the poller', async () => {
    const ctx = await mount()
    const cwd = await workspace()
    const driver = new AsyncLocalStorage<Agent>()
    const first = testAgent(ctx, testSession(cwd, 'goal-poll-first'))
    const second = testAgent(ctx, testSession(cwd, 'goal-poll-second'))
    const execute = vi.fn(async ({ agent, calls }: { agent: Agent; calls: { id: string; name: string; arguments: unknown }[] }) => ({
      results: [{ callId: calls[0]!.id, result: {
        isError: driver.getStore() !== agent,
        content: [{ type: 'text', text: driver.getStore() === agent ? 'paused' : 'wrong driver' }],
      } }],
    }))
    class Goals extends Service {
      constructor() { super(ctx, 'goals') }
      get() { return { id: 'goal-poll', revision: 1 } }
    }
    class Tools extends Service {
      constructor() { super(ctx, 'tools') }
      schemas() { return [] }
      async resolve() {
        const admitted = new Map()
        return { view: () => admitted, dispose: () => admitted.clear() }
      }
      execute = execute
    }
    new Goals()
    new Tools()
    ctx.federatedHarness.register({
      info: info(),
      async runTurn(request) {
        if (request.agent === second) {
          const directory = join(resolveHandoffDirectory(cwd, '.federated', second.id), 'dsh-tool-requests')
          await mkdir(directory, { recursive: true })
          await atomicWriteJson(join(directory, 'pause.request.json'), {
            ...sharedToolEnvelope(resolveHandoffDirectory(cwd, '.federated', second.id)), id: 'pause', tool: 'dsh_goal_update', arguments: { action: 'pause' },
          })
          await vi.waitFor(async () => {
            const response = JSON.parse(await readFile(join(directory, 'pause.response.json'), 'utf8'))
            expect(response).toEqual({ ok: true, text: 'paused', content: [{ type: 'text', text: 'paused' }] })
          }, { timeout: 2000 })
        }
        request.emit({ type: 'assistant', id: 'goal-ack', phase: 'final', content: [{ type: 'text', text: 'Done.' }] })
        return { status: 'completed', binding: { nativeSessionId: String(request.agent.id), updatedAt: '2026-11-20T00:00:00.000Z' } }
      },
    })
    for (const agent of [first, second]) {
      await ctx.federatedHarness.select(agent, 'codex', 'default')
      const messages = [input('Pause this goal')]
      agent.session.append('turn/start', { turn: 1 })
      await driver.run(agent, () => testPreStep(ctx, ctx, 'agent/pre-step', {
        agent, messages, turn: 1, step: 1, signal: new AbortController().signal,
      }, async () => ({ kind: 'enter', messages })))
    }
    expect(execute).toHaveBeenCalledOnce()
    const [dispatch] = execute.mock.calls[0]!
    expect(dispatch.agent.id).toBe(second.id)
    expect(dispatch.calls).toEqual([{
      id: 'dsh-shared-pause', name: 'update_goal', arguments: { action: 'pause', goal_id: 'goal-poll', revision: 1 },
    }])
  })

  it.each([false, true])('retains raw references in user rows and projects external input (lightweight: %s)', async lightweight => {
    const ctx = await mount(undefined, lightweight)
    if (lightweight) installLightweightSessionReferences(ctx)
    const requests: HarnessTurnRequest[] = []
    ctx.federatedHarness.register({
      info: info(),
      async runTurn(request) {
        requests.push(request)
        request.emit({ type: 'assistant', id: `answer-${requests.length}`, phase: 'final', content: [{ type: 'text', text: 'Done.' }] })
        return { status: 'completed', binding: { nativeSessionId: 'thread-references', updatedAt: '2026-11-20T00:00:00.000Z' } }
      },
    })
    const session = testSession(await workspace(), 'runtime-references')
    session.append('user/message', input('Earlier DSH request'), { surfaceOp: 'append' })
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    const id = 'target-session'
    const mention = `@[原始会话标题](dsh-session:${Buffer.from(JSON.stringify(id)).toString('base64url')})`
    const pathOne = '@"/fixture/first folder/report.txt"'
    const pathTwo = '@/fixture/second/report.txt'
    const run = async (turn: number) => {
      const raw = input(`Check ${mention} with ${pathOne} and ${pathTwo}.`)
      session.append('turn/start', { turn })
      expect(await testPreStep(ctx, ctx, 'agent/pre-step', { agent, messages: [raw], turn, step: 1, signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [raw] }))).toEqual({ kind: 'reject' })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
      return raw
    }
    const first = await run(1)
    const second = await run(2)
    const restore = sessionFormatCatalog.createRestore(
      sessionFormatCatalog.encodeCurrentHeader(session.header, session.inheritedEventCount),
      { recovery: 'strict', validation: 'current' },
    )
    for (const event of session.snapshotEvents()) restore.decodeRow(event)
    const rows = restore.finish().events.slice(1).flatMap(event => event.type === 'user/message' && event.data.source.kind === 'user' ? [event.data] : [])
    expect(rows).toEqual([first, second])
    expect(requests[0]?.handoffPath).toBeDefined()
    expect(requests[1]?.handoffPath).toBeUndefined()
    for (const request of requests) {
      const modelInput = JSON.stringify(request.currentMessages)
      expect(modelInput).toContain('File references use @path')
      expect(modelInput).toContain(JSON.stringify(pathOne).slice(1, -1))
      expect(modelInput).toContain(pathTwo)
      if (lightweight) {
        expect(modelInput).toContain(`@${id}`)
        expect(modelInput).toContain('dsh_session_query')
        expect(modelInput).not.toContain('dsh-session:')
        expect(request.prompt).not.toContain('dsh-session:')
      } else {
        expect(modelInput).toContain(mention)
        expect(modelInput).not.toContain('dsh_session_query')
      }
    }
  })

  it('settles pending tool cards on provider interruption without requiring a final answer', async () => {
    const ctx = await mount()
    ctx.federatedHarness.register({
      info: info(),
      async runTurn(request) {
        request.emit({ type: 'tool-started', id: 'unfinished-command', name: 'bash', arguments: { command: 'echo done' } })
        return { status: 'interrupted', binding: { nativeSessionId: 'thread-interrupted', updatedAt: '2026-11-12T00:00:00.000Z' } }
      },
    })
    const session = testSession(await workspace(), 'runtime-interrupted')
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    session.append('turn/start', { turn: 1 })
    const message = input('run the command')
    const failure = await testPreStep(ctx, ctx, 'agent/pre-step', {
      agent, messages: [message], turn: 1, step: 1, signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [message] })).catch((error: unknown) => error)
    if (!(failure instanceof LlmError)) throw new Error('expected a structured Harness interruption', { cause: failure })
    expect(failure.failure).toEqual({
      code: 'FEDERATED_HARNESS_INTERRUPTED',
      message: 'federated-harness: Fake Codex interrupted the turn',
    })
    const events = session.snapshotEvents()
    const results = events.flatMap(event => event.type === 'tool/result' ? [event.data] : [])
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ message: { toolCallId: 'codex:unfinished-command', isError: true } })
    expect(JSON.stringify(results[0])).toContain('Fake Codex interrupted the turn')
    expect(events.filter(event => event.type === 'step/start')).toHaveLength(1)
    expect(events.at(-1)?.type).toBe('step/end')
    session.append('turn/end', { turn: 1, reason: { kind: 'error', error: failure.failure } })
    const restore = sessionFormatCatalog.createRestore(
      sessionFormatCatalog.encodeCurrentHeader(session.header, session.inheritedEventCount),
      { recovery: 'strict', validation: 'current' },
    )
    for (const row of session.snapshotEvents()) restore.decodeRow(row)
    const artifact = restore.finish()
    const restored = Session.fromRestore(SessionId(artifact.header.id), artifact.events, artifact.header, SessionLogOffset(artifact.inheritedEventCount), 'detached')
    expect(restored.snapshotEvents().find(event => event.type === 'turn/end' && event.data.turn === 1)).toMatchObject({
      type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'FEDERATED_HARNESS_INTERRUPTED' } } },
    })
    expect(restored.deriveMessages().filter(message => message.role === 'tool').map(message => ({
      role: message.role, toolCallId: message.toolCallId, isError: message.isError, content: message.content,
    }))).toMatchInlineSnapshot(`
      [
        {
          "content": [
            {
              "text": "External Harness interrupted before the tool settled: federated-harness: Fake Codex interrupted the turn",
              "type": "text",
            },
          ],
          "isError": true,
          "role": "tool",
          "toolCallId": "codex:unfinished-command",
        },
      ]
    `)
  })

  it('preserves DSH cancellation when the external Harness also reports interruption', async () => {
    const ctx = await mount()
    const controller = new AbortController()
    const cancellation = new Error('user stopped this turn')
    ctx.federatedHarness.register({
      info: info(),
      async runTurn() {
        controller.abort(cancellation)
        return { status: 'interrupted', binding: { nativeSessionId: 'thread-cancelled', updatedAt: '2026-11-12T00:00:00.000Z' } }
      },
    })
    const session = testSession(await workspace(), 'runtime-cancelled')
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    session.append('turn/start', { turn: 1 })
    const message = input('start a turn')
    await expect(testPreStep(ctx, ctx, 'agent/pre-step', {
      agent, messages: [message], turn: 1, step: 1, signal: controller.signal,
    }, async () => ({ kind: 'enter', messages: [message] }))).rejects.toBe(cancellation)
  })

  it('keeps the Orbit worker effort out of chat memory on selection and on the first step', async () => {
    const ctx = await mount()
    const model = 'gpt-5.6-luna'
    const path = join(lastMountRoot, 'settings.json')
    const session = testSession(await workspace(), 'orbit-worker')
    const agent = testAgent(ctx, session)
    const runs: (string | undefined)[] = []
    ctx.federatedHarness.register({
      info: { ...info(), models: [{ id: model, name: model }] },
      async runTurn(request) {
        runs.push(request.effort)
        request.emit({ type: 'assistant', id: 'worker-response', phase: 'final', content: [{ type: 'text', text: 'Done.' }] })
        return { status: 'completed', binding: { nativeSessionId: 'worker-fixture', updatedAt: 'fixture' } }
      },
    })
    const key = `codex/${model}`
    await atomicWriteJson(path, { dshRemoteMode: 'native', modelEfforts: { [key]: 'low' } })
    const saved = () => JSON.parse(readFileSync(path, 'utf8')).modelEfforts[key]
    await ctx.federatedHarness.withEphemeralEffort(session, async () => {
      await ctx.federatedHarness.select(agent, 'codex', 'default', model, false, 'high')
      expect(saved()).toBe('low')
      const messages = [input('worker prompt')]
      session.append('turn/start', { turn: 1 })
      await testPreStep(ctx, ctx, 'agent/pre-step', { agent, messages, turn: 1, step: 1, signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages }))
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    })
    expect(runs).toEqual(['high'])
    expect(saved()).toBe('low')
    await ctx.federatedHarness.select(agent, 'codex', 'default', model, false, 'high')
    expect(saved()).toBe('high')
  })

  it('validates a reasoning effort against the native catalog and stores the accepted pair', async () => {
    const catalog = new HarnessCatalog()
    await catalog.models('codex', async () => [{
      id: 'gpt-6-astra',
      name: 'GPT-6-Astra',
      reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }],
      defaultReasoningEffort: 'low',
    }], [])
    const ctx = await mount(catalog)
    const codex: HarnessProvider = {
      info: { ...info(), models: [{ id: 'gpt-6-astra', name: 'GPT-6-Astra' }] },
      runTurn: async () => { throw new Error('not called') },
    }
    ctx.federatedHarness.register(codex)
    const session = testSession(await workspace(), 'runtime-effort')
    const agent = testAgent(ctx, session)

    await expect(ctx.federatedHarness.select(agent, 'codex', 'default', 'gpt-6-astra', false, 'high'))
      .resolves.toMatchObject({ selected: { harness: 'codex', model: 'gpt-6-astra', effort: 'high' } })
    await expect(ctx.federatedHarness.select(agent, 'codex', 'default', undefined, false, 'ultra'))
      .resolves.toMatchObject({ selected: { effort: 'low' } })
    const cleared = await ctx.federatedHarness.select(agent, 'codex', 'default', undefined, false, undefined, true)
    expect(cleared.selected).toMatchObject({ harness: 'codex', model: 'gpt-6-astra' })
    expect(cleared.selected.effort).toBeUndefined()
  })

  it('uses the target provider default or first configured model when switching Harnesses', async () => {
    const ctx = await mount()
    const codex: HarnessProvider = {
      info: { ...info(), models: [{ id: 'codex-default', name: 'Codex Default' }], defaultModel: 'codex-default' },
      runTurn: async () => { throw new Error('not called') },
    }
    const claude: HarnessProvider = {
      info: claudeInfo(),
      runTurn: async () => { throw new Error('not called') },
    }
    ctx.federatedHarness.register(codex)
    ctx.federatedHarness.register(claude)
    const session = testSession(await workspace(), 'runtime-model-switch')
    const agent = testAgent(ctx, session)

    await expect(ctx.federatedHarness.select(agent, 'codex', 'default')).resolves.toMatchObject({
      selected: { harness: 'codex', model: 'codex-default' },
    })
    await expect(ctx.federatedHarness.select(agent, 'claude', 'default')).resolves.toMatchObject({
      selected: { harness: 'claude', model: 'claude-first' },
    })
    await expect(ctx.federatedHarness.select(agent, 'claude', 'plan', 'claude-custom')).resolves.toMatchObject({
      selected: { harness: 'claude', model: 'claude-custom' },
    })
    await expect(ctx.federatedHarness.select(agent, 'claude', 'default', undefined, true)).resolves.toMatchObject({
      selected: { harness: 'claude' },
    })
  })

  it('uses the Agent-scoped plan mode controller for DSH plan selection', async () => {
    const ctx = await mount()
    const session = testSession(await workspace(), 'runtime-dsh-plan')
    const agent = testAgent(ctx, session)
    const selections: boolean[] = []
    await agent.ctx.plugin(agentCtx => { new TestPlanMode(agentCtx, selections) })

    await expect(ctx.federatedHarness.select(agent, 'dsh', 'plan')).resolves.toMatchObject({
      selected: { harness: 'dsh', mode: 'plan' },
    })
    expect(selections).toEqual([true])
  })

  it('rejects unsupported Plan before changing the session selection or controller', async () => {
    const ctx = await mount()
    const runtime = ctx.federatedHarness
    runtime.register({ info: { ...info(), id: 'antigravity', name: 'Antigravity',
      capabilities: [{ id: 'plan', availability: 'unavailable', detail: 'No enforcement' }] }, runTurn: vi.fn() })
    const agent = testAgent(ctx, testSession(await workspace(), 'runtime-acp-plan'))
    const selections: boolean[] = []
    await agent.ctx.plugin(agentCtx => { new TestPlanMode(agentCtx, selections) })
    const before = await runtime.sessionSelection(agent)
    await expect(runtime.select(agent, 'antigravity', 'plan')).rejects.toThrow(/Antigravity.*DSH plan mode/)
    expect(await runtime.sessionSelection(agent)).toEqual(before)
    expect(selections).toEqual([])
  })

  it('mirrors an external plan selection into the plan mode controller too', async () => {
    const ctx = await mount()
    const codex: HarnessProvider = {
      info: info(),
      runTurn: async () => { throw new Error('not called') },
    }
    ctx.federatedHarness.register(codex)
    const session = testSession(await workspace(), 'runtime-external-plan')
    const agent = testAgent(ctx, session)
    const selections: boolean[] = []
    await agent.ctx.plugin(agentCtx => { new TestPlanMode(agentCtx, selections) })

    // The built-in plan UI keys off the controller, so an external Harness in
    // plan mode shows it the same way DSH does.
    await expect(ctx.federatedHarness.select(agent, 'codex', 'plan')).resolves.toMatchObject({
      selected: { harness: 'codex', mode: 'plan' },
    })
    expect(selections).toEqual([true])
    await expect(ctx.federatedHarness.select(agent, 'codex', 'default')).resolves.toMatchObject({
      selected: { harness: 'codex', mode: 'default' },
    })
    expect(selections).toEqual([true, false])
  })

  it('commits the selected plan state to the log when the official service leaves it pending', async () => {
    // session-ebae1c2d: a remembered plan preselection routes external turns
    // without an in-turn boundary, so the official set() never commits and no
    // plan/mode row ever lands — the composer's exit queues behind a boundary
    // that never comes. An explicit selection now commits the event itself.
    const ctx = await mount()
    ctx.federatedHarness.register({
      info: info(),
      runTurn: async () => { throw new Error('not called') },
    })
    const session = testSession(await workspace(), 'runtime-plan-commit')
    const agent = testAgent(ctx, session)
    const selections: boolean[] = []
    await agent.ctx.plugin(agentCtx => { new TestPlanMode(agentCtx, selections) })

    await ctx.federatedHarness.select(agent, 'codex', 'plan')
    const planRows = session.snapshotEvents().filter(event => event.type === 'plan/mode')
    expect(planRows).toHaveLength(1)
    expect(planRows[0]).toMatchObject({ type: 'plan/mode', data: { active: true } })
    // Leaving plan commits the inactive row the exit toggle needs; a plain
    // selection on a session with no plan history writes nothing extra.
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    const session2 = testSession(await workspace(), 'runtime-plan-commit-2')
    const agent2 = testAgent(ctx, session2)
    await ctx.federatedHarness.select(agent2, 'codex', 'default')
    expect(session2.snapshotEvents().filter(event => event.type === 'plan/mode')).toEqual([])
    expect(session.snapshotEvents().filter(event => event.type === 'plan/mode').at(-1))
      .toMatchObject({ data: { active: false } })
  })

  it('reconciles a logged plan state into the sidecar before the turn routes', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const modes: string[] = []
    const provider: HarnessProvider = {
      info: info(),
      runTurn: async (request) => {
        modes.push(request.mode)
        request.emit({
          type: 'assistant',
          id: 'fake-answer',
          phase: 'final',
          content: [{ type: 'text', text: 'External answer.' }],
          model: 'fake-gpt',
        })
        return {
          status: 'completed',
          binding: { nativeSessionId: 'native-plan-1', cursor: 1, updatedAt: 'x' },
        }
      },
    }
    await ctx.plugin(Object.assign(
      (providerCtx: Context) => { providerCtx.federatedHarness.register(provider) },
      { inject: ['federatedHarness'] },
    ))
    const session = testSession(cwd, 'runtime-plan-reconcile')
    session.append('user/message', input('earlier question'), { surfaceOp: 'append' })
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')

    // The native /plan command moved the logged mode behind the runtime's
    // back (a session resumed from an older host, say); the next turn adopts
    // it instead of routing on the stale sidecar.
    session.append('plan/mode', { active: true })
    session.append('turn/start', { turn: 1 })
    const message = input('continue')
    await testPreStep(ctx, ctx as never, 'agent/pre-step', {
      agent,
      messages: [message],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter' as const, messages: [message] }))

    expect(modes).toEqual(['plan'])
    const sidecar = parseFederatedState(
      JSON.parse(await readFile(join(cwd, '.federated', encodeURIComponent('runtime-plan-reconcile'), 'state.v1.json'), 'utf8')),
      'runtime-plan-reconcile',
    )
    expect(sidecar.selected).toMatchObject({ harness: 'codex', mode: 'plan' })
  })

  it('reconciles a live plan/mode append into the sidecar without remembering a Harness selection', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const codex: HarnessProvider = {
      info: info(),
      runTurn: async () => { throw new Error('not called') },
    }
    ctx.federatedHarness.register(codex)
    const session = testSession(cwd, 'runtime-plan-live')
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'plan')

    // The native /plan off append feeds session/event; the sidecar follows so
    // the next seat commit preserves the mode the user actually chose.
    session.append('plan/mode', { active: false })
    const off = session.snapshotEvents().at(-1)
    ctx.emit('session/event', session, off!)
    await vi.waitFor(async () => {
      const sidecar = parseFederatedState(
        JSON.parse(await readFile(join(cwd, '.federated', encodeURIComponent('runtime-plan-live'), 'state.v1.json'), 'utf8')),
        'runtime-plan-live',
      )
      expect(sidecar.selected).toMatchObject({ harness: 'codex', mode: 'default' })
    })
    expect(readRemoteBridgeSettings(join(lastMountRoot, 'settings.json')).lastSelection).toBeUndefined()
  })

  it('routes one accepted turn through the selected provider and persists its binding', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    let handoff: unknown
    const provider: HarnessProvider = {
      info: info(),
      runTurn: vi.fn(async (request) => {
        expect(request.handoffPath).toBeDefined()
        handoff = JSON.parse(await readFile(request.handoffPath as string, 'utf8')) as unknown
        expect(request.prompt).toContain('dsh.handoff.v2')
        expect(request.mode).toBe('plan')
        expect(request.effort).toBe('high')
        request.emit({
          type: 'assistant',
          id: 'fake-answer',
          phase: 'final',
          content: [{ type: 'text', text: 'External answer.' }],
          model: 'fake-gpt',
        })
        return {
          status: 'completed',
          binding: {
            nativeSessionId: 'native-thread-1',
            cursor: 9,
            model: 'fake-gpt',
            updatedAt: '2026-09-11T00:00:00.000Z',
          },
        }
      }),
    }
    await ctx.plugin(Object.assign(
      (providerCtx: Context) => { providerCtx.federatedHarness.register(provider) },
      { inject: ['federatedHarness'] },
    ))

    const session = testSession(cwd, 'runtime-complete')
    // A handoff carries existing conversation, so this Session already has one turn.
    session.append('user/message', input('earlier question'), { surfaceOp: 'append' })
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'plan', undefined, false, 'high')
    session.append('turn/start', { turn: 1 })
    const message = input('continue the implementation')
    const next = vi.fn(async () => ({ kind: 'enter' as const, messages: [message] }))

    const decision = await testPreStep(ctx, ctx as never, 'agent/pre-step', {
      agent,
      messages: [message],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, next)

    expect(decision).toEqual({ kind: 'reject' })
    expect(next).toHaveBeenCalledOnce()
    expect(provider.runTurn).toHaveBeenCalledOnce()
    expect(handoff).toMatchObject({
      schema: 'dsh.handoff.v2',
      dshSessionId: 'runtime-complete',
      route: { from: 'dsh', to: 'codex', mode: 'plan' },
      handoff: { mode: 'summary', requestedMode: 'auto' },
      // Auto with no bound source carries the deterministic digest floor.
      briefSource: 'deterministic',
      currentInput: [{ content: [{ type: 'text', text: 'continue the implementation' }] }],
    })
    // The handoff turn logs the user rows in their own closed step first, so
    // the transcript reads message → handoff activity → delivery card →
    // answer. The delivery card carries the full prompt sent to the target.
    expect(session.snapshotEvents().map(event => event.type)).toEqual([
      'user/message', 'turn/start', 'step/start', 'user/message', 'step/end',
      'step/start', 'assistant/message', 'tool/call', 'tool/result', 'step/end',
      'step/start', 'assistant/message', 'step/end',
    ])
    const deliverCall = session.snapshotEvents()
      .find(event => event.type === 'tool/call'
        && (event.data as { name?: string }).name === 'federated_handoff') as unknown as {
      data: { arguments: string }
    }
    expect(JSON.parse(deliverCall.data.arguments)).toMatchObject({
      phase: 'deliver',
      from: 'dsh',
      to: 'codex',
      prompt: expect.stringContaining('dsh.handoff.v2') as unknown,
    })

    const statePath = join(resolveHandoffDirectory(cwd, '.federated', session.id), 'state.v1.json')
    const state = parseFederatedState(
      JSON.parse(await readFile(statePath, 'utf8')) as unknown,
      String(session.id),
    )
    expect(state.bindings.codex).toMatchObject({
      nativeSessionId: 'native-thread-1',
      cursor: 9,
      model: 'fake-gpt',
    })
  })

  it('keeps lastRunHarness through a DSH selection but drops it once DSH serves a turn', async () => {
    const ctx = await mount()
    await ctx.plugin(Object.assign(
      (providerCtx: Context) => {
        providerCtx.federatedHarness.register({ info: { ...info(), id: 'claude' }, runTurn: vi.fn() })
      },
      { inject: ['federatedHarness'] },
    ))
    const session = testSession(await workspace(), 'runtime-dsh-clears')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input('on claude'), { surfaceOp: 'append' })
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'claude', 'default')
    // Simulate the claude leg having committed.
    await ctx.federatedHarness['state'].bind(session, 'claude', {
      nativeSessionId: 'claude-1', cursor: 1, updatedAt: '2026-09-22T00:00:00.000Z',
    })
    const statePath = join(resolveHandoffDirectory(session.header.cwd!, '.federated', session.id), 'state.v1.json')
    expect(JSON.parse(await readFile(statePath, 'utf8'))).toMatchObject({ lastRunHarness: 'claude' })
    // Selecting DSH alone keeps the claude leg current: a quick flip back to
    // claude resumes the native thread instead of re-summarizing.
    await ctx.federatedHarness.select(agent, 'dsh', 'default')
    expect(JSON.parse(await readFile(statePath, 'utf8'))).toMatchObject({ lastRunHarness: 'claude' })
    const flipBack = await ctx.federatedHarness.select(agent, 'claude', 'default')
    expect(flipBack.handoffRequired).toBe(false)
    // A DSH-served turn produces content the claude leg never saw: the leg's
    // currency ends, so the next switch back hands off again.
    await ctx.federatedHarness.select(agent, 'dsh', 'default')
    session.append('turn/start', { turn: 2 })
    const message = input('dsh serves this one')
    await testPreStep(ctx, ctx as never, 'agent/pre-step', {
      agent,
      messages: [message],
      turn: 2,
      step: 1,
      signal: new AbortController().signal,
    }, vi.fn(async () => ({ kind: 'enter' as const, messages: [message] })))
    await vi.waitFor(() => {
      const cleared = JSON.parse(readFileSync(statePath, 'utf8')) as { lastRunHarness?: string }
      expect(cleared.lastRunHarness).toBeUndefined()
    })
    const afterDshTurn = await ctx.federatedHarness.select(agent, 'claude', 'default')
    expect(afterDshTurn.handoffRequired).toBe(true)
  })

  it('leaves a DSH-routed turn entirely to the loop', async () => {
    const ctx = await mount()
    const session = testSession(await workspace(), 'runtime-dsh-route')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input('first question'), { surfaceOp: 'append' })
    const agent = testAgent(ctx, session)
    session.append('turn/start', { turn: 2 })
    const message = input('second question')
    const next = vi.fn(async () => ({ kind: 'enter' as const, messages: [message] }))
    const before = session.snapshotEvents().length

    const decision = await testPreStep(ctx, ctx as never, 'agent/pre-step', {
      agent,
      messages: [message],
      turn: 2,
      step: 1,
      signal: new AbortController().signal,
    }, next)

    expect(decision).toEqual({ kind: 'enter', messages: [message] })
    expect(next).toHaveBeenCalledOnce()
    // The loop owns the claimed batch, so the plugin appends nothing of its own.
    expect(session.snapshotEvents()).toHaveLength(before)
  })

  it('forwards the native identities a DSH-owned edit rewrites', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    // The probe reads a core edit service. A build without one never reports a
    // pending edit, and the plugin forwards no rewrite identity.
    class PendingEdit extends Service {
      constructor(pluginCtx: Context) { super(pluginCtx, 'messageEdit') }
      pending(): { readonly startSeq: number } { return { startSeq: 1 } }
    }
    await ctx.plugin((pluginCtx) => { new PendingEdit(pluginCtx) })
    const requests: HarnessTurnRequest[] = []
    const provider: HarnessProvider = {
      info: claudeInfo(),
      runTurn: async (request) => {
        requests.push(request)
        request.emit({
          type: 'assistant',
          id: 'claude-answer',
          phase: 'final',
          content: [{ type: 'text', text: 'rewritten answer' }],
        })
        return {
          status: 'completed',
          binding: {
            nativeSessionId: 'native-session-1',
            cursor: 4,
            updatedAt: '2026-09-12T00:00:00.000Z',
            promptUuid: 'prompt-2',
            rewindToUuid: 'entry-1',
            lastUuid: 'entry-2',
          },
        }
      },
    }
    ctx.federatedHarness.register(provider)
    const session = testSession(cwd, 'runtime-core-edit-claude')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input('first question'), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'first answer' }],
        source: { provider: 'federated/claude', model: 'claude-test' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    const directory = resolveHandoffDirectory(cwd, '.federated', session.id)
    await atomicWriteJson(join(directory, 'state.v1.json'), {
      schema: 'dsh.federated.state.v1',
      dshSessionId: String(session.id),
      selected: { harness: 'claude', mode: 'default' },
      bindings: {
        claude: {
          nativeSessionId: 'native-session-1',
          cursor: 2,
          updatedAt: '2026-09-12T00:00:00.000Z',
          promptUuid: 'prompt-1',
          rewindToUuid: 'entry-0',
          lastUuid: 'entry-1',
        },
      },
      updatedAt: '2026-09-12T00:00:00.000Z',
    })

    const agent = testAgent(ctx, session)
    session.append('turn/start', { turn: 2 })
    const message = input('second question')
    await testPreStep(ctx, ctx as never, 'agent/pre-step', {
      agent,
      messages: [message],
      turn: 2,
      step: 1,
      signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [message] }))

    // The product receives both native identities: the prompt it has to drop
    // and the entry it resumes after.
    expect(requests[0]?.replacesPromptUuid).toBe('prompt-1')
    expect(requests[0]?.rewindToUuid).toBe('entry-0')
    expect(requests[0]?.prompt).toBe('second question')
    // The plugin appends no replacement node of its own, so the transcript
    // keeps every turn the surface still holds.
    expect(session.deriveMessages().flatMap(entry => entry.content
      .flatMap(block => block.type === 'text' ? [block.text] : [])))
      .toEqual(['first question', 'first answer', 'second question', 'rewritten answer'])
    const state = parseFederatedState(
      JSON.parse(await readFile(join(directory, 'state.v1.json'), 'utf8')) as unknown,
      String(session.id),
    )
    expect(state.bindings.claude).toMatchObject({
      promptUuid: 'prompt-2',
      rewindToUuid: 'entry-1',
      lastUuid: 'entry-2',
    })
  })

  it('forwards the first turn of an empty Session without a handoff document', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    let handoffPath: string | undefined
    let prompt = ''
    const provider: HarnessProvider = {
      info: info(),
      runTurn: async (request) => {
        expect(await readFile(join(cwd, '.federated', 'runtime-empty-first', 'context-transcript.md'), 'utf8')).toContain('hello codex')
        handoffPath = request.handoffPath
        prompt = request.prompt
        request.emit({
          type: 'assistant',
          id: 'answer',
          phase: 'final',
          content: [{ type: 'text', text: 'ok' }],
        })
        return {
          status: 'completed',
          binding: {
            nativeSessionId: 'native-thread-1',
            cursor: 1,
            updatedAt: '2026-09-11T00:00:00.000Z',
          },
        }
      },
    }
    ctx.federatedHarness.register(provider)
    const session = testSession(cwd, 'runtime-empty-first')
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')

    session.append('turn/start', { turn: 1 })
    const message = input('hello codex')
    await testPreStep(ctx, ctx as never, 'agent/pre-step', {
      agent,
      messages: [message],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [message] }))

    expect(handoffPath).toBeUndefined()
    expect(prompt).toBe('hello codex')
  })

  it('continues in place without a handoff document while the Harness stays selected', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const prompts: string[] = []
    const handoffs: Array<string | undefined> = []
    const provider: HarnessProvider = {
      info: info(),
      runTurn: async (request) => {
        const context = await readFile(join(cwd, '.federated', 'runtime-direct', 'context-transcript.md'), 'utf8')
        expect(context).toContain('first message')
        if (prompts.length > 0) expect(context).toContain('second message')
        prompts.push(request.prompt)
        handoffs.push(request.handoffPath)
        request.emit({
          type: 'assistant',
          id: `answer-${prompts.length}`,
          phase: 'final',
          content: [{ type: 'text', text: 'ok' }],
        })
        return {
          status: 'completed',
          binding: {
            nativeSessionId: 'native-thread-1',
            cursor: prompts.length,
            updatedAt: '2026-09-11T00:00:00.000Z',
          },
        }
      },
    }
    ctx.federatedHarness.register(provider)
    const session = testSession(cwd, 'runtime-direct')
    // Continuation needs something to have continued from.
    session.append('user/message', input('earlier question'), { surfaceOp: 'append' })
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')

    const runTurn = async (text: string, turn: number): Promise<void> => {
      session.append('turn/start', { turn })
      const message = input(text)
      await testPreStep(ctx, ctx as never, 'agent/pre-step', {
        agent,
        messages: [message],
        turn,
        step: 1,
        signal: new AbortController().signal,
      }, () => Promise.resolve({ kind: 'enter' as const, messages: [message] }))
    }

    // The first external turn has no native session yet, so it hands off…
    await runTurn('first message', 1)
    expect(handoffs[0]).toBeDefined()
    expect(prompts[0]).toContain('dsh.handoff.v2')
    const originalHandoffTranscript = await readFile(join(cwd, '.federated', 'runtime-direct', 'transcript.md'), 'utf8')

    // …while the next one continues inside the product session with the user's own text.
    await runTurn('second message', 2)
    expect(handoffs[1]).toBeUndefined()
    expect(prompts[1]).toBe('second message')
    expect(await readFile(join(cwd, '.federated', 'runtime-direct', 'transcript.md'), 'utf8')).toBe(originalHandoffTranscript)
  })

  /** A parent Session that ran Claude to `nativeEntry`, plus its persisted binding. */
  async function claudeParent(
    cwd: string,
    id: string,
    nativeEntries: readonly string[],
  ): Promise<Session> {
    const parent = testSession(cwd, id)
    parent.append('turn/start', { turn: 1 })
    parent.append('user/message', input('parent question'), { surfaceOp: 'append' })
    for (const nativeEntry of nativeEntries) {
      parent.append('assistant/message', {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: `answer for ${nativeEntry}` }],
          source: {
            provider: 'federated/claude',
            model: 'claude-test',
            replayState: { schema: 'dsh.federated.replay.v1', harness: 'claude', nativeMessageId: nativeEntry, phase: 'final' },
          },
        }),
        stream: [],
      }, { surfaceOp: 'append' })
    }
    await atomicWriteJson(join(resolveHandoffDirectory(cwd, '.federated', parent.id), 'state.v1.json'), {
      schema: 'dsh.federated.state.v1',
      dshSessionId: String(parent.id),
      selected: { harness: 'claude', mode: 'default' },
      bindings: {
        claude: {
          nativeSessionId: 'native-thread-1',
          cursor: nativeEntries.length,
          updatedAt: '2026-09-12T00:00:00.000Z',
          promptUuid: 'parent-prompt',
          lastUuid: nativeEntries.at(-1),
          projectedEvents: Number(parent.seq),
        },
      },
      lastRunHarness: 'claude',
      handoffRequired: false,
      updatedAt: '2026-09-12T00:00:00.000Z',
    })
    return parent
  }

  /** The fork DSH creates when a conversation continues from an existing Session's tail. */
  function seededFork(parent: Session, id: string, cut: number): Session {
    return Session.create(SessionId(id), parent.snapshotEvents().slice(0, cut), {
      ...parent.header,
      id: SessionId(id),
      parentSession: String(parent.id),
      isSeeded: true,
    }, SessionLogOffset(cut))
  }

  async function runForkTurn(
    ctx: Context,
    fork: Session,
    harness: 'claude',
    text: string,
  ): Promise<void> {
    const agent = testAgent(ctx, fork)
    await ctx.federatedHarness.select(agent, harness, 'default')
    fork.append('turn/start', { turn: 2 })
    const message = input(text)
    await testPreStep(ctx, ctx as never, 'agent/pre-step', {
      agent,
      messages: [message],
      turn: 2,
      step: 1,
      signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [message] }))
  }

  it('continues a seeded fork inside the parent native thread instead of handing off', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const prompts: string[] = []
    const handoffs: Array<string | undefined> = []
    ctx.federatedHarness.register({
      info: claudeInfo(),
      runTurn: async (request) => {
        prompts.push(request.prompt)
        handoffs.push(request.handoffPath)
        request.emit({
          type: 'assistant',
          id: 'fork-answer',
          phase: 'final',
          content: [{ type: 'text', text: 'continued' }],
        })
        return {
          status: 'completed',
          binding: {
            nativeSessionId: 'native-thread-1',
            cursor: 3,
            updatedAt: '2026-09-12T00:00:00.000Z',
          },
        }
      },
    })
    // The parent's native thread ends at `entry-9`, and the fork was cut there.
    const parent = await claudeParent(cwd, 'fork-parent', ['entry-5', 'entry-9'])
    const fork = seededFork(parent, 'fork-child', parent.snapshotEvents().length)

    await runForkTurn(ctx, fork, 'claude', '继续')

    // Continuing Claude Code inside Claude Code keeps the thread: no envelope,
    // and the user's own message is what the product receives.
    expect(handoffs[0]).toBeUndefined()
    expect(prompts[0]).toBe('继续')
  })

  it('still hands off a fork cut before the parent thread ended', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const handoffs: Array<string | undefined> = []
    ctx.federatedHarness.register({
      info: claudeInfo(),
      runTurn: async (request) => {
        handoffs.push(request.handoffPath)
        request.emit({
          type: 'assistant',
          id: 'fork-answer',
          phase: 'final',
          content: [{ type: 'text', text: 'continued' }],
        })
        return {
          status: 'completed',
          binding: { nativeSessionId: 'native-thread-2', cursor: 1, updatedAt: '2026-09-12T00:00:00.000Z' },
        }
      },
    })
    const parent = await claudeParent(cwd, 'fork-parent', ['entry-5', 'entry-9'])
    // The fork stops at `entry-5`: the native thread already holds `entry-9`,
    // so resuming it would replay work this branch never showed.
    const cut = parent.snapshotEvents().findIndex(event => event.type === 'assistant/message'
      && (event.data as { message?: { source?: { replayState?: { nativeMessageId?: string } } } })
        .message?.source?.replayState?.nativeMessageId === 'entry-9')
    const fork = seededFork(parent, 'fork-child', cut)

    await runForkTurn(ctx, fork, 'claude', '换个方向')

    expect(handoffs[0]).toBeDefined()
  })

  it('hands off a steering edit even when the last native reply id did not change', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const requests: HarnessTurnRequest[] = []
    ctx.federatedHarness.register({
      info: claudeInfo(),
      runTurn: async request => {
        requests.push(request)
        request.emit({ type: 'assistant', id: 'new-answer', phase: 'final', content: [{ type: 'text', text: 'ok' }] })
        return { status: 'completed', binding: { nativeSessionId: 'new-thread', cursor: 1, updatedAt: new Date().toISOString() } }
      },
    })
    const parent = await claudeParent(cwd, 'steering-parent', ['entry-9'])
    const cut = Number(parent.seq)
    parent.append('user/message', input('old steering'), { surfaceOp: 'append' })
    const path = join(resolveHandoffDirectory(cwd, '.federated', parent.id), 'state.v1.json')
    const state = parseFederatedState(JSON.parse(await readFile(path, 'utf8')), String(parent.id))
    await atomicWriteJson(path, {
      ...state,
      bindings: { ...state.bindings, claude: { ...state.bindings.claude, projectedEvents: Number(parent.seq) } },
    })
    const fork = seededFork(parent, 'steering-edit', cut)
    await runForkTurn(ctx, fork, 'claude', 'replacement steering')
    expect(requests[0]?.binding).toBeUndefined()
    expect(requests[0]?.handoffPath).toBeDefined()
    expect(fork.deriveMessages().flatMap(message => message.content)
      .filter(block => block.type === 'text').map(block => block.text)).not.toContain('old steering')
  })

  it('hands off again when an out-of-band rewind moved the log below the binding', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const handoffs: Array<string | undefined> = []
    const bindings: Array<unknown> = []
    ctx.federatedHarness.register({
      info: claudeInfo(),
      runTurn: async (request) => {
        handoffs.push(request.handoffPath)
        bindings.push(request.binding)
        request.emit({
          type: 'assistant',
          id: 'rewound-answer',
          phase: 'final',
          content: [{ type: 'text', text: 'resumed' }],
        })
        return {
          status: 'completed',
          binding: { nativeSessionId: 'native-thread-9', cursor: 1, updatedAt: '2026-09-12T00:00:00.000Z' },
        }
      },
    })
    const session = testSession(cwd, 'runtime-rewound')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input('first question'), { surfaceOp: 'append' })
    const directory = resolveHandoffDirectory(cwd, '.federated', session.id)
    // The binding was written at a much longer log than the one this Session
    // still holds: a restore moved the transcript back.
    await atomicWriteJson(join(directory, 'state.v1.json'), {
      schema: 'dsh.federated.state.v1',
      dshSessionId: String(session.id),
      selected: { harness: 'claude', mode: 'default' },
      bindings: {
        claude: {
          nativeSessionId: 'native-thread-9',
          cursor: 12,
          updatedAt: '2026-09-12T00:00:00.000Z',
          promptUuid: 'prompt-lost',
          lastUuid: 'entry-lost',
          projectedEvents: Number(session.seq) + 40,
        },
      },
      lastRunHarness: 'claude',
      handoffRequired: false,
      updatedAt: '2026-09-12T00:00:00.000Z',
    })
    const agent = testAgent(ctx, session)
    session.append('turn/start', { turn: 2 })
    const message = input('继续')
    await testPreStep(ctx, ctx as never, 'agent/pre-step', {
      agent,
      messages: [message],
      turn: 2,
      step: 1,
      signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [message] }))

    // No handoff-free continuation: the stale native thread is dropped and the
    // product receives an envelope for what DSH can still replay.
    expect(handoffs[0]).toBeDefined()
    expect(bindings[0]).toBeUndefined()
  })

  it.each([
    ['abort', false], ['abort', true], ['interrupted', false],
    ['interrupted', true], ['error', false], ['error', true],
  ] as const)(
    'continues an accepted ACP handoff after %s (existing thread: %s) without asking the old source again', async (failure, resumed) => {
      const ctx = await mount()
      await atomicWriteJson(join(lastMountRoot, 'settings.json'), { disabled: { antigravity: false } })
      const session = testSession(await workspace(), `accepted-acp-${failure}`)
      const agent = testAgent(ctx, session)
      const requests: HarnessTurnRequest[] = []
      const abort = new AbortController()
      const binding = { nativeSessionId: 'accepted-acp', cursor: resumed ? 5 : 1, updatedAt: '2026-12-02T00:00:00.000Z' }
      ctx.federatedHarness.register({
        info: { ...info(), id: 'antigravity', name: 'Fake Antigravity' },
        runTurn: async request => {
          requests.push(request)
          if (requests.length === 1) {
            if (!resumed) await request.persistBinding?.({ ...binding, cursor: 0 })
            await request.onPromptAccepted?.(binding)
            request.emit({ type: 'assistant', id: 'acp:1:0', phase: 'commentary', content: [{ type: 'text', text: 'Working.' }] })
            if (failure === 'abort') abort.abort(new Error('cancelled after acceptance'))
            if (failure === 'error') throw new Error('native transport closed')
            return { status: 'interrupted', binding }
          }
          request.emit({ type: 'assistant', id: 'acp:2:0', phase: 'final', content: [{ type: 'text', text: 'Continued.' }] })
          return { status: 'completed', binding: { ...binding, cursor: binding.cursor + 1 } }
        },
      })
      session.append('user/message', input('previous work under Codex'), { surfaceOp: 'append' })
      await ctx.federatedHarness['state'].bind(session, 'codex', {
        nativeSessionId: 'old-source', cursor: 1, updatedAt: '2026-12-01T00:00:00.000Z',
      })
      if (resumed) await ctx.federatedHarness['state'].bindAllocated(session, 'antigravity', { ...binding, cursor: 4 }, false)
      await ctx.federatedHarness.select(agent, 'antigravity', 'default')
      const run = (turn: number, text: string, signal: AbortSignal) => {
        session.append('turn/start', { turn })
        const message = input(text)
        return testPreStep(ctx, ctx as never, 'agent/pre-step', {
          agent, messages: [message], turn, step: 1, signal,
        }, () => Promise.resolve({ kind: 'enter' as const, messages: [message] }))
      }
      await expect(run(1, 'take over', abort.signal)).rejects.toThrow()
      const persisted = JSON.parse(await readFile(join(
        resolveHandoffDirectory(session.header.cwd!, '.federated', session.id), 'state.v1.json',
      ), 'utf8'))
      expect(persisted).toMatchObject({
        lastRunHarness: 'antigravity', handoffRequired: false,
        bindings: { antigravity: { ...binding, projectedEvents: Number(session.seq) } },
      })
      await expect(run(2, 'continue', new AbortController().signal)).resolves.toEqual({ kind: 'reject' })
      expect(requests[0]?.handoffPath).toBeDefined()
      expect(requests[1]?.handoffPath).toBeUndefined()
      expect(requests[1]?.prompt).toBe('continue')
      expect(requests[1]?.binding).toMatchObject(binding)
      const handoffCards = session.snapshotEvents().flatMap(event => {
        if (event.type !== 'tool/call' || event.data.name !== 'federated_handoff') return []
        const { phase, from, to } = JSON.parse(event.data.arguments)
        return [{ phase, from, to }]
      })
      expect(handoffCards).toMatchInlineSnapshot(`
        [
          {
            "from": "codex",
            "phase": "deliver",
            "to": "antigravity",
          },
        ]
      `)
      expect((await ctx.federatedHarness['state'].select(session, 'codex', 'default')).handoffRequired).toBe(true)
    },
  )

  it('delivers context once per switch and resumes both native threads across Codex → Kimi → Codex', async () => {
    const ctx = await mount()
    await atomicWriteJson(join(lastMountRoot, 'settings.json'), { disabled: { kimi: false, codex: false }, handoff: { mode: 'minimal' } })
    const session = testSession(await workspace(), 'kimi-switch')
    const agent = testAgent(ctx, session)
    const requests: HarnessTurnRequest[] = []
    const updatedAt = '2026-12-18T00:00:00.000Z'
    for (const id of ['codex', 'kimi'] as const) {
      ctx.federatedHarness.register({
        info: { ...info(), id, name: id === 'kimi' ? 'Kimi Code' : 'Codex' },
        runTurn: async request => {
          requests.push(request)
          const thread = request.binding ?? { nativeSessionId: `${id}-thread`, cursor: 0, updatedAt }
          if (!request.binding) await request.persistBinding?.(thread)
          const binding = { ...thread, cursor: thread.cursor + 1 }
          await request.onPromptAccepted?.(binding)
          request.emit({ type: 'assistant', id: `${id}:${binding.cursor}`, phase: 'final', content: [{ type: 'text', text: `${id} replied` }] })
          return { status: 'completed', binding }
        },
      })
    }
    session.append('user/message', input('previous work under Codex'), { surfaceOp: 'append' })
    await ctx.federatedHarness['state'].bind(session, 'codex', { nativeSessionId: 'codex-original', cursor: 1, updatedAt })
    const send = async (turn: number, text: string) => {
      session.append('turn/start', { turn })
      const message = input(text)
      await expect(testPreStep(ctx, ctx as never, 'agent/pre-step', {
        agent, messages: [message], turn, step: 1, signal: new AbortController().signal,
      }, () => Promise.resolve({ kind: 'enter' as const, messages: [message] }))).resolves.toEqual({ kind: 'reject' })
    }
    await ctx.federatedHarness.select(agent, 'kimi', 'default', 'mock-a')
    const transcript = join(resolveHandoffDirectory(session.header.cwd!, '.federated', session.id), TRANSCRIPT_FILE)
    await send(1, 'take over')
    expect(await readFile(transcript, 'utf8')).toContain('previous work under Codex')
    await send(2, 'continue')
    await ctx.federatedHarness.select(agent, 'codex', 'default', 'gpt-5.6-luna')
    await send(3, 'take back')
    expect(requests[0]?.model).toBe('mock-a')
    expect(requests[0]?.structuredHandoff?.userText).toBe('take over')
    expect(requests[0]?.structuredHandoff?.context).toContain(TRANSCRIPT_FILE)
    expect(requests[1]?.structuredHandoff).toBeUndefined()
    expect(requests[1]?.binding).toMatchObject({ nativeSessionId: 'kimi-thread', cursor: 1 })
    expect(requests[2]?.binding).toMatchObject({ nativeSessionId: 'codex-original', cursor: 1 })
    expect(requests[2]?.structuredHandoff?.userText).toBe('take back')
    expect(await readFile(transcript, 'utf8')).toContain('kimi replied')
    const deliveries = session.snapshotEvents().flatMap(event => {
      if (event.type !== 'tool/call' || event.data.name !== 'federated_handoff') return []
      const { phase, from, to } = JSON.parse(event.data.arguments)
      return [`${phase}: ${from} → ${to}`]
    })
    expect(deliveries).toMatchInlineSnapshot(`
      [
        "deliver: codex → kimi",
        "deliver: kimi → codex",
      ]
    `)
  })

  it('keeps an allocated but unaccepted ACP handoff pending after failure', async () => {
    const ctx = await mount()
    await atomicWriteJson(join(lastMountRoot, 'settings.json'), { disabled: { antigravity: false } })
    const session = testSession(await workspace(), 'unaccepted-acp')
    const agent = testAgent(ctx, session)
    ctx.federatedHarness.register({
      info: { ...info(), id: 'antigravity', name: 'Fake Antigravity' },
      runTurn: async request => {
        await request.persistBinding?.({ nativeSessionId: 'allocated-only', cursor: 0, updatedAt: 'time' })
        throw new Error('prompt was not accepted')
      },
    })
    session.append('user/message', input('source work'), { surfaceOp: 'append' })
    await ctx.federatedHarness['state'].bind(session, 'codex', { nativeSessionId: 'source', cursor: 1, updatedAt: 'time' })
    await ctx.federatedHarness.select(agent, 'antigravity', 'default')
    session.append('turn/start', { turn: 1 })
    const message = input('take over')
    await expect(testPreStep(ctx, ctx as never, 'agent/pre-step', {
      agent, messages: [message], turn: 1, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [message] }))).rejects.toThrow('prompt was not accepted')
    await expect(ctx.federatedHarness['state'].read(session)).resolves.toMatchObject({
      lastRunHarness: 'codex', handoffRequired: true,
      bindings: { antigravity: { nativeSessionId: 'allocated-only', cursor: 0 } },
    })
  })

  it('pairs unfinished native tools before propagating a provider failure', async () => {
    const cwd = await workspace()
    const ctx = await mount()
    const provider: HarnessProvider = {
      info: info(),
      runTurn: async (request) => {
        request.onBinding?.({ nativeSessionId: 'failed-native', cursor: 1, updatedAt: new Date().toISOString() })
        request.emit({
          type: 'tool-started',
          id: 'native-tool',
          name: 'codex.command_execution',
          arguments: { command: 'false' },
        })
        throw new Error('native transport closed')
      },
    }
    ctx.federatedHarness.register(provider)
    const session = testSession(cwd, 'runtime-failure')
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    session.append('turn/start', { turn: 1 })
    const message = input('run the command')

    await expect(testPreStep(ctx, ctx as never, 'agent/pre-step', {
      agent,
      messages: [message],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [message] })))
      .rejects.toThrow('native transport closed')

    const events = session.snapshotEvents()
    const call = events.find(event => event.type === 'tool/call')
    const result = events.find(event => event.type === 'tool/result')
    expect(call?.type === 'tool/call' ? call.data.callId : undefined).toBe('codex:native-tool')
    expect(result?.sourceEventSeqs).toEqual([call?.seq])
    expect(result?.type === 'tool/result' ? result.data.message.isError : undefined).toBe(true)
    expect(events.at(-1)?.type).toBe('step/end')
    const state = parseFederatedState(JSON.parse(await readFile(
      join(resolveHandoffDirectory(cwd, '.federated', session.id), 'state.v1.json'), 'utf8',
    )), String(session.id))
    expect(state.bindings.codex?.projectedEvents).toBe(Number(session.seq))
  })

  it('removes a provider when the contributing Cordis fiber is disposed', async () => {
    const ctx = await mount()
    const provider: HarnessProvider = {
      info: info(),
      runTurn: async () => { throw new Error('not called') },
    }
    const fiber = await ctx.plugin(Object.assign(
      (providerCtx: Context) => { providerCtx.federatedHarness.register(provider) },
      { inject: ['federatedHarness'] },
    ))
    expect(ctx.federatedHarness.list().map(candidate => candidate.id)).toEqual(['codex'])

    await fiber.dispose()

    expect(ctx.federatedHarness.list()).toEqual([])
  })

  it('registers its pre-step listener as the outermost waterfall step', async () => {
    // Prepend at boot keeps base listeners composing inside `next()` so their
    // appends ride the leg prompt. The leg's `reject` ending needs no position
    // to stay sound — this registration is ordering hygiene, not the guard.
    const root = await workspace()
    const ctx = new Context()
    contexts.push(ctx)
    const preStepOptions: unknown[] = []
    const original = ctx.on.bind(ctx)
    const spied = vi.spyOn(ctx, 'on').mockImplementation(((name: string, listener: never, options?: never) => {
      if (name === 'agent/pre-step') preStepOptions.push(options)
      return original(name, listener, options)
    }) as typeof ctx.on)
    try {
      await ctx.plugin((pluginCtx) => {
        new FederatedHarnessRuntime(pluginCtx, {
          handoffRoot: '.federated',
          newConversationDefaults: { harness: 'dsh', mode: 'default' },
          maxHistoryMessages: 20,
          remoteSettingsPath: join(root, 'settings.json'),
        })
      })
    } finally {
      spied.mockRestore()
    }
    expect(preStepOptions).toEqual([{ prepend: true }])
  })

  it('projects the answer before waiting and wakes a follow-up queued during the wait', async () => {
    const ctx = await mount()
    const session = testSession(lastMountRoot, 'runtime-presentation-wait')
    const signal = new AbortController().signal
    let release = () => {}
    const wait = new Promise<void>(resolve => { release = resolve })
    const completed = vi.fn(async (owner: Session, turn: number, turnSignal: AbortSignal) => {
      expect(owner).toBe(session)
      expect(turn).toBe(1)
      expect(turnSignal).toBe(signal)
      expect(owner.snapshotEvents().some(event => event.type === 'assistant/message')).toBe(true)
      await wait
    })
    ctx.federatedHarness.registerExtensionPrompt({ id: 'ui:test', label: 'Test UI', text: 'Draw a chart.', completed })
    ctx.federatedHarness.register({
      info: info(),
      runTurn: async request => {
        request.emit({ type: 'assistant', id: 'wait-answer', phase: 'final',
          content: [{ type: 'text', text: 'External answer.' }], model: 'fake-gpt' })
        return { status: 'completed', binding: { nativeSessionId: 'native-wait', cursor: 1, updatedAt: 'x' } }
      },
    })
    const base = testAgent(ctx, session)
    const queued = input('next message')
    const nextTurn: typeof queued[] = []
    const remove = vi.fn(() => nextTurn.shift() !== undefined)
    const followup = vi.fn()
    const idle = Promise.withResolvers<void>()
    const whenIdle = vi.fn(() => idle.promise)
    const agent: Agent = { ...base, inbox: { ...base.inbox, nextTurn, remove }, whenIdle, followup }
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    const messages = [input('run')]
    let closed = false
    const result = testPreStep(ctx, ctx as never, 'agent/pre-step', { agent, messages, turn: 1, step: 1, signal },
      async () => ({ kind: 'enter' as const, messages })).then(decision => { closed = true; return decision })
    try {
      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce())
      expect(closed).toBe(false)
      nextTurn.push(queued)
      expect(whenIdle).not.toHaveBeenCalled()
    } finally {
      release()
      try { await result } finally { idle.resolve() }
    }
    expect(await result).toEqual({ kind: 'reject' })
    expect(remove).toHaveBeenCalledWith(queued.id)
    expect(followup).toHaveBeenCalledWith(queued)
  })

  it('ends a finished leg as a reject that no prepend appender can repopulate', async () => {
    // session-384ab218, 2026-10-28: a base fiber re-init registered time-context
    // AFTER this plugin, putting its interval append in front; it repopulated a
    // finished leg's empty enter and the loop restarted native step numbering
    // at 1 on a turn whose steps 1..34 the projector already owned. Cordis
    // 4.1.0 records every hook under the root context, so detecting the outer
    // listener by ctx identity no longer works (session-bb8b8cb2, 2026-11-08)
    // — the ending itself must be repopulation-proof instead.
    const ctx = await mount()
    ctx.federatedHarness.register({
      info: info(),
      runTurn: async request => {
        request.emit({
          type: 'assistant',
          id: 'rearm-answer',
          phase: 'final',
          content: [{ type: 'text', text: 'External answer.' }],
          model: 'fake-gpt',
        })
        return {
          status: 'completed',
          binding: { nativeSessionId: 'native-rearm', cursor: 1, updatedAt: 'x' },
        }
      },
    })
    const session = testSession(lastMountRoot, 'runtime-rearm')
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')
    const message = input('run')
    const appender = async (_payload: unknown, next: () => Promise<unknown>) => {
      const decision = await next() as { kind: string; messages?: unknown[] }
      if (decision.kind !== 'enter') return decision
      return { ...decision, messages: [...decision.messages ?? [], input('time sampled')] }
    }
    const runTurn = async (): Promise<unknown> => await testPreStep(ctx, ctx as never, 'agent/pre-step', {
      agent,
      messages: [message],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter' as const, messages: [message] }))

    // A later prepend registration lands in front, exactly as the loader churn
    // produced: the reject ending passes through it untouched, so the loop can
    // never open a native step over the projector's numbering.
    const hostile = ctx.on('agent/pre-step', appender as never, { prepend: true })
    const guarded = await runTurn() as { kind: string; messages?: unknown[] }
    expect(guarded.kind).toBe('reject')

    // The reject is positional, not armed: it holds on the next turn too.
    const again = await runTurn() as { kind: string; messages?: unknown[] }
    expect(again.kind).toBe('reject')
    hostile()
  })
})
