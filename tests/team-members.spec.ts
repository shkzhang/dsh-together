import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConfiguredMembers, DEFAULT_TEAM_LIMITS } from '../src/team-runtime.ts'
import { TeamHarnessAdapter, type MemberTurnResult } from '../src/team-adapter.ts'
import { loggedMemberSnapshot, memberInstructions, resolveTeamMember, memberTask, parseTeamSettings, stripMemberSnapshot, type TeamMemberSnapshot } from '../src/team-settings.ts'
import { readRemoteBridgeSettings, remoteBridgeSettingsPath, writeRemoteBridgeSettings } from '../src/remote-bridge.ts'
import type { MemberSubagents } from '../src/team-official.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { testAgent, testSession } from './harness.ts'

const role = { id: 'reviewer', name: '审查员', harness: 'codex' as const, model: 'gpt-5.6-luna', description: '只读审查代码', instructions: 'Do not edit files.' }
const snapshot: TeamMemberSnapshot = { schema: 'dsh.team-member.v1', member: role, allowSubagents: false, maxDepth: 3 }
const result: MemberTurnResult = { status: 'completed', binding: { nativeSessionId: 'native-fixture', cursor: 1, updatedAt: '2026-11-18T00:00:00Z' }, request: { prompt: 'review', systemPrompt: 'Do not edit files.', sharedTools: [] } }
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllEnvs()
})

describe('configured member settings', () => {
  it('resolves exact names but requires an id for ambiguous names and prioritizes ids', () => {
    const other = { ...role, id: 'other' }
    expect(resolveTeamMember([role], role.name)).toBe(role)
    expect(resolveTeamMember([role, other], role.id)).toBe(role)
    expect(() => resolveTeamMember([role, other], role.name)).toThrow('Ambiguous')
    expect(() => resolveTeamMember([role], 'missing')).toThrow('list_team_members')
    expect(resolveTeamMember([role, { ...other, name: role.id }], role.id)).toBe(role)
    expect(memberInstructions('child', snapshot)).toContain('Execution Harness: codex; configured model: gpt-5.6-luna')
    expect(memberInstructions('child', snapshot)).toMatchSnapshot()
  })

  it('defaults recursion off and rejects missing DSH routes, duplicates, and unrecognized fields', () => {
    expect(parseTeamSettings({})).toEqual({ members: [], allowSubagents: false })
    expect(() => parseTeamSettings({ members: [{ ...role, harness: 'dsh' }] })).toThrow('provider')
    expect(() => parseTeamSettings({ members: [role, role] })).toThrow('unique')
    expect(() => parseTeamSettings({ members: [{ ...role, arbitrary: 'ignored?' }] })).toThrow()
    expect(stripMemberSnapshot(memberTask(snapshot, 'review src/'))).toBe('review src/')
  })

  it('recovers only the first task after the child descriptor, not inherited or later messages', () => {
    const session = testSession('/workspace', 'member-log')
    const user = (text: string) => ({ type: 'user/message', data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }) })
    const own = { ...snapshot, member: { ...role, id: 'own' } }
    vi.spyOn(session, 'snapshotEvents').mockReturnValue([
      user(memberTask(snapshot, 'parent task')),
      { type: 'subagent/descriptor', data: { provider: 'federated-member' } },
      user(memberTask(own, 'child task')),
      user(memberTask(snapshot, 'later injection')),
    ] as never)
    expect(loggedMemberSnapshot(session)?.member.id).toBe('own')
  })

  it('preserves settings through unrelated writes and refuses malformed stored member policies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fh-team-settings-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    vi.stubEnv('DSH_HOME', root)
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', team: { members: [role], allowSubagents: false } })
    writeRemoteBridgeSettings({ ...readRemoteBridgeSettings(), rememberSelection: false })
    expect(readRemoteBridgeSettings().team?.members).toEqual([role])
    await writeFile(remoteBridgeSettingsPath(), JSON.stringify({ team: { allowSubagents: 'yes' } }))
    expect(() => readRemoteBridgeSettings()).toThrow()
  })
})

describe('member native adapter', () => {
  it('deduplicates deltas and final text and records native tools without emitting executable calls', async () => {
    const adapter = new TeamHarnessAdapter(async (_options, emit) => {
      emit({ type: 'assistant-delta', id: 'answer', text: 'hel' })
      emit({ type: 'tool-started', id: 'read', name: 'Read', arguments: { path: 'src/example.ts' } })
      emit({ type: 'tool-completed', id: 'read', output: 'file contents', isError: false })
      emit({ type: 'assistant', id: 'answer', phase: 'final', content: [{ type: 'text', text: 'hello' }, { type: 'tool-call', id: 'read' as never, name: 'Read', arguments: '{}' }] })
      return result
    })
    const chunks = await Array.fromAsync(adapter.stream({ provider: 'fixture', model: role.model, messages: [] }))
    expect(chunks.some(chunk => chunk.type === 'tool-call-delta')).toBe(false)
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')).toBe('hello')
    expect(chunks).toMatchSnapshot()
    expect(adapter.providerRetryPolicy().maxRetries).toBe(0)
  })

  it('keeps authoritative final text when the provider revises its partial text', async () => {
    const adapter = new TeamHarnessAdapter(async (_options, emit) => {
      emit({ type: 'assistant-delta', id: 'answer', text: 'partial' })
      emit({ type: 'assistant', id: 'answer', phase: 'final', content: [{ type: 'text', text: 'revised' }] })
      return result
    })
    const chunks = await Array.fromAsync(adapter.stream({ provider: 'fixture', model: role.model, messages: [] }))
    expect(chunks.find(chunk => chunk.type === 'block-end')).toMatchObject({ block: { type: 'text', text: 'revised' } })
  })

  it('preserves failures and interrupted outcomes rather than reporting success', async () => {
    for (const status of ['error', 'interrupted'] as const) {
      const adapter = new TeamHarnessAdapter(async () => {
        if (status === 'error') throw new Error('fixture failure')
        return { ...result, status: 'interrupted' }
      })
      const chunks = await Array.fromAsync(adapter.stream({ provider: 'fixture', model: role.model, messages: [] }))
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: status === 'error' ? 'error' : 'aborted' } })
    }
  })

  it.each(['error', 'cancelled'] as const)('retains the actual native request when execution is %s', async status => {
    const controller = new AbortController()
    const adapter = new TeamHarnessAdapter(async (_options, _emit, recordRequest) => {
      recordRequest(result.request)
      if (status === 'error') throw new Error('fixture failure after request')
      controller.abort()
      return result
    })
    const chunks = await Array.fromAsync(adapter.stream({ provider: 'fixture', model: role.model, messages: [], signal: controller.signal }))
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish', reason: { kind: status === 'error' ? 'error' : 'aborted' },
      replayState: { response: { request: result.request } },
    })
  })

  it('cancels and joins the native producer when a stream consumer closes early', async () => {
    let settled = false
    const adapter = new TeamHarnessAdapter(async (options, emit) => {
      emit({ type: 'assistant-delta', id: 'answer', text: 'started' })
      await new Promise<void>(resolve => { options.signal?.addEventListener('abort', () => { settled = true; resolve() }, { once: true }) })
      return { ...result, status: 'interrupted' }
    })
    for await (const _chunk of adapter.stream({ provider: 'fixture', model: role.model, messages: [] })) break
    expect(settled).toBe(true)
  })
})

class FakeTools extends Service {
  readonly definitions = new Map<string, ToolDefinition>()
  constructor(ctx: Context) { super(ctx, 'tools') }
  register(tool: ToolDefinition) { this.definitions.set(tool.name, tool); return () => { this.definitions.delete(tool.name) } }
}

class FakeAgents extends Service {
  readonly agents = new Map<SessionId, ReturnType<typeof testAgent>>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  get(id: SessionId) { return this.agents.get(id) }
}

class FakeSubagents extends Service {
  provider: Parameters<MemberSubagents['registerProvider']>[0] | undefined
  readonly requests: Parameters<MemberSubagents['startActivation']>[0][] = []
  gate: Promise<void> = Promise.resolve()
  constructor(ctx: Context) { super(ctx, 'subagents') }
  registerProvider(provider: Parameters<MemberSubagents['registerProvider']>[0]) { this.provider = provider; return () => { this.provider = undefined } }
  async startActivation(spec: Parameters<MemberSubagents['startActivation']>[0]) {
    this.requests.push(spec)
    await this.gate
    spec.signal.throwIfAborted()
    const childId = SessionId(`member-${this.requests.length}`)
    await this.provider?.prepareContinuable({ sessionId: childId, parent: spec.request.parent, cwd: '/workspace', signal: spec.signal })
    return { childId }
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'fh-members-'))
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  vi.stubEnv('DSH_HOME', root)
  const tools = new FakeTools(ctx)
  const agents = new FakeAgents(ctx)
  const subagents = new FakeSubagents(ctx)
  await ctx.plugin(scope => { new FederatedHarnessRuntime(scope, { handoffRoot: join(root, 'sessions'), newConversationDefaults: { harness: 'dsh', mode: 'default' }, maxHistoryMessages: 10 }) })
  const runtime = ctx.federatedHarness
  const nativeRun = vi.fn(async () => result)
  runtime.register({ info: { id: 'codex', name: 'Codex', transport: 'managed-cli', capabilities: [], models: [] }, runTurn: nativeRun })
  writeRemoteBridgeSettings({ dshRemoteMode: 'native', team: { members: [role], allowSubagents: false } })
  const parent = testAgent(ctx, testSession(root, 'lead'))
  agents.agents.set(parent.id, parent)
  const members = new ConfiguredMembers(ctx, runtime, { ...DEFAULT_TEAM_LIMITS, catalogPageSize: 1 })
  ctx.effect(() => members.install())
  return { ctx, tools, agents, subagents, members, parent, nativeRun, root }
}

describe('configured member official integration seam', () => {
  it('spawns by a unique display name and returns the configured execution route', async () => {
    const f = await fixture()
    const spawned = await f.members.spawn(f.parent, role.name, 'Read only', new AbortController().signal)
    expect(spawned).toMatchObject({ member: role.id, harness: 'codex', model: role.model })
    writeRemoteBridgeSettings({ team: { members: [role, { ...role, id: 'other' }], allowSubagents: false } })
    await expect(f.members.spawn(f.parent, role.name, 'Do not guess', new AbortController().signal)).rejects.toThrow('Ambiguous')
    expect(f.subagents.requests).toHaveLength(1)
  })

  it('lists role summaries without requirements and starts an official activation with a captured task', async () => {
    const f = await fixture()
    const list = f.tools.definitions.get('list_team_members')!
    const value = await list.execute({}, { agent: f.parent, signal: new AbortController().signal } as never) as { text: string }
    expect(JSON.parse(value.text)).toMatchObject({ canSpawn: true, hasMore: false, members: [{ id: role.id, description: role.description }] })
    expect(value.text).not.toContain(role.instructions)
    const created = await f.members.spawn(f.parent, role.id, 'Review src/ without edits.', new AbortController().signal)
    expect(created.id).toBe('member-1')
    expect(f.subagents.requests[0]?.provider).toBe('federated-member')
    expect(f.subagents.requests[0]?.delivery).toBe('parent')
    expect(f.subagents.requests[0]?.request.parent === f.parent).toBe(true)
    expect(f.subagents.requests[0]?.request.maxDepth).toBe(3)
    expect(stripMemberSnapshot(f.subagents.requests[0]!.request.prompt[0]!.text)).toBe('Review src/ without edits.')
    expect(f.nativeRun).not.toHaveBeenCalled()
  })

  it('does not start cancelled work and rejects unsupported or unknown roles', async () => {
    const f = await fixture()
    const controller = new AbortController()
    controller.abort()
    await expect(f.members.spawn(f.parent, role.id, 'review', controller.signal)).rejects.toThrow()
    await expect(f.members.spawn(f.parent, 'missing', 'review', new AbortController().signal)).rejects.toThrow('Unknown')
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', team: { members: [{ ...role, harness: 'zcode' }], allowSubagents: false } })
    await expect(f.members.spawn(f.parent, role.id, 'review', new AbortController().signal)).rejects.toThrow('ZCode')
    expect(f.subagents.requests).toHaveLength(0)
  })

  it('denies recursive creation at the tool policy, while preserving communication', async () => {
    const f = await fixture()
    const session = Session.create(SessionId('child'), undefined, { ...f.parent.session.header, id: SessionId('child'), parentSession: f.parent.id, delegationDepth: 1 })
    const child = testAgent(f.ctx, session)
    vi.spyOn(session, 'snapshotEvents').mockReturnValue([
      { type: 'subagent/descriptor', data: { provider: 'federated-member' } },
      { type: 'user/message', data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: memberTask(snapshot, 'review') }] }) },
    ] as never)
    const next = vi.fn(async () => ({ kind: 'allow' as const }))
    for (const name of ['spawn_team_member', 'subagent', 'spawn_teammate']) {
      const decision = await f.ctx.waterfall(f.ctx, 'tools/pre-execute', { agent: child, name } as never, next)
      expect(decision.kind).toBe('deny')
    }
    expect(next).not.toHaveBeenCalled()
    expect(await f.ctx.waterfall(f.ctx, 'tools/pre-execute', { agent: child, name: 'send_message' } as never, next)).toEqual({ kind: 'allow' })
  })

  it('preserves ordinary official child tools and permits configured launches only when recursion is enabled', async () => {
    const f = await fixture()
    const session = Session.create(SessionId('ordinary-child'), undefined, { ...f.parent.session.header, id: SessionId('ordinary-child'), parentSession: f.parent.id, delegationDepth: 1 })
    const child = testAgent(f.ctx, session)
    const next = vi.fn(async () => ({ kind: 'allow' as const }))
    expect(await f.ctx.waterfall(f.ctx, 'tools/pre-execute', { agent: child, name: 'subagent' } as never, next)).toEqual({ kind: 'allow' })
    await expect(f.members.spawn(child, role.id, 'review', new AbortController().signal)).rejects.toThrow('disabled')
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', team: { members: [role], allowSubagents: true } })
    await expect(f.members.spawn(child, role.id, 'review', new AbortController().signal)).resolves.toMatchObject({ id: 'member-1' })
  })

  it('serializes one parent and discards a cancelled queued launch without leaking its snapshot', async () => {
    const f = await fixture()
    let release!: () => void
    let entered!: () => void
    const preparing = new Promise<void>(resolve => { entered = resolve })
    f.subagents.gate = new Promise<void>(resolve => { release = resolve })
    const original = f.subagents.startActivation.bind(f.subagents)
    vi.spyOn(f.subagents, 'startActivation').mockImplementation(async spec => { entered(); return original(spec) })
    const first = f.members.spawn(f.parent, role.id, 'first', new AbortController().signal)
    await preparing
    const controller = new AbortController()
    const second = f.members.spawn(f.parent, role.id, 'cancelled second', controller.signal)
    const rejected = expect(second).rejects.toThrow()
    controller.abort()
    release()
    await first
    await rejected
    expect(f.subagents.requests).toHaveLength(1)
    await expect(f.members.spawn(f.parent, role.id, 'third', new AbortController().signal)).resolves.toMatchObject({ id: 'member-2' })
  })
})
