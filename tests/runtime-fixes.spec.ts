import { testPreStep } from './tool-turn-fixture.ts'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { HarnessProvider } from '../src/contracts.ts'
import { readRemoteBridgeSettings, seedSelectionFrom } from '../src/remote-bridge.ts'
import { testAgent, testSession } from './harness.ts'

const contexts: Context[] = []

afterEach(async () => {
  contexts.length = 0
  delete process.env.DSH_HOME
})

function newWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'fh-fixes-ws-'))
}

function input(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

class FakePermissionPresets extends Service {
  public applied: string[] = []
  private readonly currentName: string
  constructor(ctx: Context, initial: string) {
    super(ctx, 'permissionPresets')
    this.currentName = initial
  }
  current(): string { return this.currentName }
  set(_session: unknown, name: string): void { this.applied.push(name) }
  resolve(): unknown { return {} }
}

/** Fake llm service whose stream yields the scripted chunks and records each route. */
class FakeLlm extends Service {
  /** Provider/model pairs this service was asked to run, in call order. */
  readonly routes: { provider: string; model: string }[] = []
  constructor(ctx: Context, private readonly chunks: { type: string; text?: string; reason?: { kind: string } }[]) {
    super(ctx, 'llm')
  }
  async *stream(options: { provider: string; model: string }): AsyncIterator<{ type: string; text?: string; reason?: { kind: string } }> {
    this.routes.push({ provider: options.provider, model: options.model })
    for (const chunk of this.chunks) yield chunk
  }
}

interface CapturedRequest {
  readonly handoffPath?: string
  readonly federatedMcp?: { readonly tools: readonly string[] }
  readonly prompt: string
  readonly unifiedPrompt?: string
}

async function mountWithDefaultRoot(options: {
  readonly llmChunks?: { type: string; text?: string; reason?: { kind: string } }[]
  readonly rememberedPreset?: string
} = {}): Promise<{ readonly ctx: Context; readonly root: string; readonly requests: CapturedRequest[]; readonly llm: FakeLlm | undefined }> {
  const root = await mkdtemp(join(tmpdir(), 'fh-fixes-home-'))
  process.env.DSH_HOME = root
  // Re-read the module so DEFAULT_HANDOFF_ROOT picks up the temp DSH_HOME.
  vi.resetModules()
  const runtime = await import('../src/runtime.ts')
  const ctx = new Context()
  contexts.push(ctx)
  const requests: CapturedRequest[] = []
  let llm: FakeLlm | undefined
  const defaults = { harness: 'dsh', mode: 'default' } as const
  const settingsPath = join(root, 'settings.json')
  await ctx.plugin(CommandRuntime)
  const { writeFile: wf } = await import('node:fs/promises')
  if (options.rememberedPreset !== undefined) {
    await wf(join(root, 'settings.json'), JSON.stringify({ lastPermissionPreset: options.rememberedPreset }), 'utf8')
  }
  await ctx.plugin((pluginCtx) => {
    new runtime.FederatedHarnessRuntime(pluginCtx, {
      newConversationDefaults: defaults,
      seedSelection: () => seedSelectionFrom(readRemoteBridgeSettings(settingsPath), defaults),
      remoteSettingsPath: settingsPath,
      handoffLlm: options.llmChunks === undefined ? undefined : () => ({ provider: 'fake-provider', model: 'fake-dsh-model' }),
    })
    if (options.llmChunks !== undefined) {
      llm = new FakeLlm(pluginCtx, options.llmChunks)
    }
    if (options.rememberedPreset !== undefined) {
      new FakePermissionPresets(pluginCtx, 'workspace-write')
    }
    pluginCtx.federatedHarness.register({
      info: {
        id: 'codex',
        name: 'Fake Codex',
        transport: 'managed-cli',
        capabilities: [],
        models: [],
      },
      runTurn: (async (request) => {
        requests.push(request as unknown as CapturedRequest)
        request.emit({
          type: 'assistant',
          id: 'fake-answer',
          phase: 'final',
          content: [{ type: 'text', text: 'External answer.' }],
          model: 'fake-gpt',
        })
        return {
          status: 'completed',
          binding: { nativeSessionId: 'native-1', cursor: 1, updatedAt: '2026-09-22T00:00:00.000Z' },
        }
      }) as HarnessProvider['runTurn'],
    })
  })
  return { ctx, root, requests, llm }
}

async function runPreStep(ctx: Context, session: ReturnType<typeof testSession>, message: ReturnType<typeof input>) {
  const agent = testAgent(ctx, session)
  await ctx.federatedHarness.select(agent, 'codex', 'default')
  return dispatchPreStep(ctx, agent, message, 1)
}

async function dispatchPreStep(ctx: Context, agent: ReturnType<typeof testAgent>, message: ReturnType<typeof input>, turn: number) {
  const next = vi.fn(async () => ({ kind: 'enter' as const, messages: [message] }))
  const decision = await testPreStep(ctx, ctx as never, 'agent/pre-step', {
    agent,
    messages: [message],
    turn,
    step: 1,
    signal: new AbortController().signal,
  }, next)
  return { decision, agent }
}

describe('live-feedback fixes', () => {
  it('writes handoff records under DSH_HOME, never the workspace', async () => {
    const { ctx, root, requests } = await mountWithDefaultRoot()
    const workspace = await newWorkspace()
    const session = testSession(workspace, 'fix-root')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input('earlier'), { surfaceOp: 'append' })
    const { decision } = await runPreStep(ctx, session, input('switch to codex'))
    expect(decision).toEqual({ kind: 'reject' })
    expect(requests[0]?.handoffPath).toBeDefined()
    expect(requests[0]?.handoffPath).toContain(join(root, 'federated-harness', 'sessions'))
    expect(existsSync(join(workspace, '.dsh'))).toBe(false)
    const envelope = JSON.parse(await readFile(requests[0]!.handoffPath!, 'utf8')) as { schema: string }
    expect(envelope.schema).toBe('dsh.handoff.v2')
    await rm(root, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
  })

  it('injects the handoff MCP tools on an ordinary external turn', async () => {
    const { ctx, root, requests } = await mountWithDefaultRoot()
    const workspace = await newWorkspace()
    const session = testSession(workspace, 'fix-tools')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input('earlier'), { surfaceOp: 'append' })
    await runPreStep(ctx, session, input('switch to codex'))
    expect(requests[0]?.federatedMcp?.tools).toContain('dsh_context_read')
    expect(requests[0]?.federatedMcp?.tools).toContain('dsh_notes_read')
    expect(requests[0]?.federatedMcp?.tools).toContain('dsh_notes_write')
    await rm(root, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
  })

  it('carries the notes mechanism prompt, not handoff rules, on a continuation turn', async () => {
    const { ctx, root, requests } = await mountWithDefaultRoot()
    const workspace = await newWorkspace()
    const session = testSession(workspace, 'fix-notes-prompt')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input('earlier'), { surfaceOp: 'append' })
    await runPreStep(ctx, session, input('first codex turn'))
    // The same harness keeps serving: the bound second turn is a continuation,
    // so no handoff runs and the prompt is the user's own message.
    await runPreStep(ctx, session, input('keep going on codex'))
    expect(requests[1]?.handoffPath).toBeUndefined()
    expect(requests[1]?.prompt).toBe('keep going on codex')
    expect(requests[1]?.unifiedPrompt).toContain('dsh-federated-notes')
    expect(requests[1]?.federatedMcp?.tools).toContain('dsh_notes_append')
    expect(requests[1]?.unifiedPrompt).toContain('session notes')
    expect(requests[1]?.unifiedPrompt).not.toContain('may continue on another assistant')
    // The handoff turn itself still carries the full handoff rules.
    expect(requests[0]?.unifiedPrompt).toContain('may continue on another assistant')
    await rm(root, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
  })

  it('the DSH model authors the brief when DSH served the latest turns', async () => {
    const { ctx, root, requests } = await mountWithDefaultRoot({
      llmChunks: [
        { type: 'text-delta', text: 'GOAL from the DSH model.' },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    })
    const workspace = await newWorkspace()
    const session = testSession(workspace, 'fix-dsh-summary')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input('build the thing'), { surfaceOp: 'append' })
    await runPreStep(ctx, session, input('switch to codex'))
    const envelope = JSON.parse(await readFile(requests[0]!.handoffPath!, 'utf8')) as {
      brief?: string
      briefSource?: string
      handoff?: { fellBackFrom?: string }
    }
    expect(envelope.brief).toContain('GOAL from the DSH model.')
    expect(envelope.briefSource).toBe('harness-summary')
    expect(envelope.handoff?.fellBackFrom).toBeUndefined()
    const call = session.snapshotEvents().find(event => event.type === 'tool/call') as unknown as { data: { name: string } }
    expect(call.data.name).toBe('federated_handoff')
    await rm(root, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
  })

  it('applies the remembered permission preset to a fresh session once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fh-fixes-home-'))
    process.env.DSH_HOME = root
    vi.resetModules()
    const runtime = await import('../src/runtime.ts')
    const ctx = new Context()
    contexts.push(ctx)
    const requests: CapturedRequest[] = []
    void requests
    const applied: string[] = []
    let currentPreset = 'workspace-write'
    // The store refuses appends while a Session's creation announcement is
    // still dispatching, so the fake service rejects a synchronous write and
    // the test only passes when the plugin defers past the dispatch.
    let announcing = false
    await ctx.plugin((pluginCtx) => {
      new runtime.FederatedHarnessRuntime(pluginCtx, {
        newConversationDefaults: { harness: 'dsh', mode: 'default' },
        remoteSettingsPath: join(root, 'settings.json'),
      })
      class FakePresets extends Service {
        constructor() { super(pluginCtx, 'permissionPresets') }
        current(): string { return currentPreset }
        set(_session: unknown, name: string): void {
          if (announcing) throw new Error('session "fix-permission" cannot append before session/created completes')
          applied.push(name); currentPreset = name
        }
        resolve(): unknown { return {} }
      }
      new FakePresets()
      pluginCtx.federatedHarness.register({
        info: { id: 'codex', name: 'Fake Codex', transport: 'managed-cli', capabilities: [], models: [] },
        runTurn: (async (request) => {
          requests.push(request as unknown as CapturedRequest)
          request.emit({
            type: 'assistant', id: 'a', phase: 'final',
            content: [{ type: 'text', text: 'ok' }], model: 'm',
          })
          return { status: 'completed', binding: { nativeSessionId: 'n', cursor: 1, updatedAt: 'x' } }
        }) as HarnessProvider['runTurn'],
      })
    })
    const { writeFile: wf } = await import('node:fs/promises')
    await wf(join(root, 'settings.json'), JSON.stringify({ lastPermissionPreset: 'auto-approve' }), 'utf8')
    const workspace = await newWorkspace()
    const session = testSession(workspace, 'fix-permission')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input('earlier'), { surfaceOp: 'append' })
    // 会话启动时只有一条引导默认预设事件
    session.append('permission/preset', { preset: 'workspace-write' })
    // 新会话创建时即应用（session/created 钩子）；派发期间追加会被存储层拒绝
    announcing = true
    ctx.emit('session/created', session)
    announcing = false
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(applied).toEqual(['auto-approve'])
    expect(currentPreset).toBe('auto-approve')
    // 重复创建事件不重复应用
    ctx.emit('session/created', session)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(applied).toEqual(['auto-approve'])
    await rm(root, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
  })

  it('authors the DSH brief on the Session route, not on the configured fallback', async () => {
    const { ctx, root, requests, llm } = await mountWithDefaultRoot({
      llmChunks: [
        { type: 'text-delta', text: 'Session-route summary.' },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    })
    const workspace = await newWorkspace()
    const session = testSession(workspace, 'fix-session-route')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input('build the thing'), { surfaceOp: 'append' })
    // The conversation's own routed request: the model this Session uses,
    // which outranks the configured fallback route.
    session.append('request/header', {
      header: { config: { provider: 'sub2api', model: 'deepseek-v4.1-flash' } }, reason: 'initial',
    })
    await runPreStep(ctx, session, input('switch to codex'))
    expect(llm!.routes).toEqual([{ provider: 'sub2api', model: 'deepseek-v4.1-flash' }])
    const envelope = JSON.parse(await readFile(requests[0]!.handoffPath!, 'utf8')) as {
      brief?: string
      briefSource?: string
    }
    expect(envelope.brief).toContain('Session-route summary.')
    expect(envelope.briefSource).toBe('harness-summary')
    await rm(root, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
  })

  it('degrades to the deterministic digest when no DSH summary model is configured', async () => {
    const { ctx, root, requests } = await mountWithDefaultRoot()
    const workspace = await newWorkspace()
    const session = testSession(workspace, 'fix-digest')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input('earlier question'), { surfaceOp: 'append' })
    await runPreStep(ctx, session, input('switch to codex'))
    const envelope = JSON.parse(await readFile(requests[0]!.handoffPath!, 'utf8')) as {
      brief?: string
      briefSource?: string
    }
    expect(envelope.briefSource).toBe('deterministic')
    expect(envelope.brief).toContain('earlier question')
    await rm(root, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
  })
})

describe('selection remembering', () => {
  it('falls back to the default mode when DSH plan mode is unavailable', async () => {
    const { ctx, root } = await mountWithDefaultRoot()
    const session = testSession(await newWorkspace(), 'fix-plan-fallback')
    const agent = testAgent(ctx, session)
    // No planMode service is mounted in this context.
    const state = await ctx.federatedHarness.select(agent, 'dsh', 'plan')
    expect(state.selected).toMatchObject({ harness: 'dsh', mode: 'default' })
    await rm(root, { recursive: true, force: true })
  })

  it('continues a native conversation without a sidecar even when another conversation picked Codex', async () => {
    const { ctx, root, requests } = await mountWithDefaultRoot()
    const workspace = await newWorkspace()
    const session = testSession(workspace, 'recover-native-route')
    const settingsPath = join(root, 'settings.json')
    const remembered = { harness: 'codex', mode: 'default', model: 'gpt-5.6-luna' }
    try {
      session.append('assistant/message', {
        turn: 1, step: 1, stream: [],
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Native answer' }],
          source: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
        }),
      }, { surfaceOp: 'append' })
      await writeFile(settingsPath, JSON.stringify({ lastSelection: remembered }))
      const agent = testAgent(ctx, session)
      session.append('turn/start', { turn: 2 })
      await expect(dispatchPreStep(ctx, agent, input('Continue'), 2)).resolves.toMatchObject({ decision: { kind: 'enter' } })
      expect(requests).toHaveLength(0)
      expect(readRemoteBridgeSettings(settingsPath).lastSelection).toEqual(remembered)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('seeds new conversations from the latest pick even when an older conversation sends again', async () => {
    const { ctx, root, requests } = await mountWithDefaultRoot()
    const workspace = await newWorkspace()
    const settingsPath = join(root, 'settings.json')
    const a = testAgent(ctx, testSession(workspace, 'selection-a'))
    const b = testAgent(ctx, testSession(workspace, 'selection-b'))
    const execute = (agent: typeof a, line: string) =>
      ctx.commands.execute(agent, line, [], new AbortController().signal)
    try {
      const codex = { harness: 'codex', mode: 'default', model: 'gpt-5.6-luna' }
      expect((await execute(a, '/harness codex gpt-5.6-luna'))?.result.kind).toBe('success')
      expect(readRemoteBridgeSettings(settingsPath).lastSelection).toEqual(codex)
      const beforeSend = testAgent(ctx, testSession(workspace, 'selection-before-send'))
      const statusBeforeSend = (await execute(beforeSend, '/harness status'))?.result.text
      expect(statusBeforeSend).toContain('Current Harness: codex')
      expect(statusBeforeSend).toContain('gpt-5.6-luna')
      a.session.append('turn/start', { turn: 1 })
      await dispatchPreStep(ctx, a, input('A1'), 1)

      const dsh = { harness: 'dsh', mode: 'default' }
      expect((await execute(b, '/harness dsh'))?.result.kind).toBe('success')
      expect(readRemoteBridgeSettings(settingsPath).lastSelection).toEqual(dsh)
      b.session.append('turn/start', { turn: 1 })
      await expect(dispatchPreStep(ctx, b, input('B'), 1)).resolves.toMatchObject({ decision: { kind: 'enter' } })

      a.session.append('turn/start', { turn: 2 })
      await dispatchPreStep(ctx, a, input('A2'), 2)
      expect(requests).toHaveLength(2)
      expect(readRemoteBridgeSettings(settingsPath).lastSelection).toEqual(dsh)
      const fresh = testAgent(ctx, testSession(workspace, 'selection-fresh'))
      expect((await execute(fresh, '/harness status'))?.result.text).toContain('Current Harness: dsh')
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('does not replace the saved selection when disabled or when a pick fails', async () => {
    const { ctx, root } = await mountWithDefaultRoot()
    const workspace = await newWorkspace()
    const agent = testAgent(ctx, testSession(workspace, 'selection-disabled'))
    const settingsPath = join(root, 'settings.json')
    const previous = { harness: 'dsh', mode: 'default' }
    const execute = (line: string) => ctx.commands.execute(agent, line, [], new AbortController().signal)
    try {
      await writeFile(settingsPath, JSON.stringify({ rememberSelection: false, lastSelection: previous }))
      expect((await execute('/harness codex gpt-5.6-luna'))?.result.kind).toBe('success')
      expect(readRemoteBridgeSettings(settingsPath).lastSelection).toEqual(previous)
      await writeFile(settingsPath, JSON.stringify({ rememberSelection: true, lastSelection: previous }))
      expect((await execute('/harness claude deepseek-v4.1-flash'))?.result.kind).toBe('error')
      expect(readRemoteBridgeSettings(settingsPath).lastSelection).toEqual(previous)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  })
})
