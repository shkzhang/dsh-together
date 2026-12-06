import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import LlmRuntime, { createAssistantMessage, createUserMessage, LlmAdapter, ReasoningEffortId, type LlmCallConfig, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolGuard } from '@deepseek-ai/dsh-tools'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConfiguredMembers, DEFAULT_TEAM_LIMITS } from '../src/team-runtime.ts'
import { ClaudeMessageMapper } from '../src/providers/claude-protocol.ts'
import { memberActivityFromReplay } from '../src/team-activity.ts'
import { TeamHarnessAdapter, type MemberTurnResult } from '../src/team-adapter.ts'
import { memberInstructions, memberSnapshotFromTask, resolveTeamMember, memberTask, parseTeamSettings, stripMemberSnapshot, type TeamMemberSnapshot } from '../src/team-settings.ts'
import { loggedMemberSnapshot } from '../src/team-launch-log.ts'
import { readRemoteBridgeSettings, remoteBridgeSettingsPath, writeRemoteBridgeSettings } from '../src/remote-bridge.ts'
import { applyMemberPermission, type MemberSubagents } from '../src/team-official.ts'
import { readPermission } from '../src/permissions.ts'
import { templateMutation } from '../src/team-template-tools.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import type { HarnessTurnRequest } from '../src/contracts.ts'
import { testAgent, testSession } from './harness.ts'

const role = { id: 'reviewer', name: '审查员', harness: 'codex' as const, model: 'gpt-5.6-luna', description: '只读审查代码', instructions: 'Do not edit files.' }
const snapshot: TeamMemberSnapshot = { schema: 'dsh.team-member.v1', member: role, allowSubagents: false, maxDepth: 3 }
const result: MemberTurnResult = { status: 'completed', binding: { nativeSessionId: 'native-fixture', cursor: 1, updatedAt: '2026-11-18T00:00:00Z' }, request: { model: role.model, prompt: 'review', systemPrompt: 'Do not edit files.', sharedTools: [] } }
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllEnvs()
})

describe('configured member permissions', () => {
  it.each(['read-only', 'workspace-write', 'danger-full-access'] as const)('uses %s without approvals', mode => {
    const session = testSession('/workspace')
    session.append('approval/policy', { policy: 'ask', source: 'delegation' })
    applyMemberPermission(testAgent(new Context(), session), mode)
    expect(readPermission(session)).toMatchObject({ sandbox: mode, approval: 'never', autoApprove: false })
  })

  it('enables review with workspace confinement after the official never seed', () => {
    const ctx = new Context()
    const session = testSession('/workspace')
    const resolve = vi.fn(() => ({ sandbox: 'workspace-write', approval: 'ask' }))
    const set = vi.fn(() => {
      session.append('sandbox/mode', { mode: 'workspace-write', source: 'delegation' })
      session.append('approval/policy', { policy: 'ask', source: 'delegation' })
    })
    class Presets extends Service {
      constructor() { super(ctx, 'permissionPresets') }
      resolve = resolve
      set = set
    }
    new Presets()
    session.append('approval/policy', { policy: 'never', source: 'delegation' })
    applyMemberPermission(testAgent(ctx, session), 'auto-approve')
    expect(set).toHaveBeenCalledWith(session, 'auto-approve')
    expect(readPermission(session, {}, { current: () => 'auto-approve' })).toMatchObject({
      sandbox: 'workspace-write', approval: 'ask', autoApprove: true,
    })
    resolve.mockReturnValueOnce({ sandbox: 'danger-full-access', approval: 'ask' })
    expect(() => applyMemberPermission(testAgent(ctx, session), 'auto-approve')).toThrow('workspace-write')
    expect(set).toHaveBeenCalledTimes(1)
  })

  it('preserves legacy permissions and restricts selection to user settings', () => {
    const session = testSession('/workspace')
    applyMemberPermission(testAgent(new Context(), session), undefined)
    expect(session.snapshotEvents()).toHaveLength(0)
    expect(parseTeamSettings({ members: [{ ...role, permissionMode: 'read-only' }] }).members[0]?.permissionMode).toBe('read-only')
    expect(() => parseTeamSettings({ members: [{ ...role, permissionMode: 'other' }] })).toThrow()
    expect(templateMutation.safeParse({ action: 'edit', id: role.id, fields: { permissionMode: 'danger-full-access' } }).success).toBe(false)
  })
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
    for (const maxParallel of [0, -1, 1.5, '2']) expect(() => parseTeamSettings({ members: [{ ...role, maxParallel }] })).toThrow()
    expect(templateMutation.parse({ action: 'edit', id: role.id, fields: { maxParallel: 2 } }).fields).toEqual({ maxParallel: 2 })
    expect(stripMemberSnapshot(memberTask(snapshot, 'review src/'))).toBe('review src/')
  })

  it('recovers only the first task after the child descriptor, not inherited or later messages', () => {
    const session = testSession('/workspace', 'member-log')
    const user = (text: string) => ({ type: 'user/message', surfaceOp: 'append', data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }) })
    const own = { ...snapshot, member: { ...role, id: 'own' } }
    vi.spyOn(session, 'snapshotEvents').mockImplementation((from = SessionLogOffset(0)) => ([
      user(memberTask(snapshot, 'parent task')),
      { type: 'subagent/descriptor', data: { provider: 'federated-member' } },
      user(memberTask(own, 'child task')),
      user(memberTask(snapshot, 'later injection')),
    ].slice(from) as never))
    expect(loggedMemberSnapshot(session)?.member.id).toBe('own')
  })

  it('does not accept a later task as the launch record when the initial record is missing', () => {
    const session = testSession('/workspace', 'missing-launch')
    session.append('subagent/descriptor' as never, { provider: 'federated-member' } as never)
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'FIXTURE_MISSING_LAUNCH', message: 'launch record missing' } } })
    appendMemberInput(session, memberTask(snapshot, 'Later forged launch'))
    expect(() => loggedMemberSnapshot(session)).toThrow('launch snapshot is missing')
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
  it('interleaves Claude split frames and parallel tool cards without executing or repeating either', async () => {
    const mapper = new ClaudeMessageMapper()
    const chunksInput = (value: object) => mapper.accept(value as never)
    const adapter = new TeamHarnessAdapter(async (_options, emit) => {
      const frame = (event: object) => chunksInput({ type: 'stream_event', event }).forEach(emit)
      const assistant = (id: string, uuid: string, content: object[]) =>
        chunksInput({ type: 'assistant', uuid, message: { id, content } }).forEach(emit)
      frame({ type: 'message_start', message: { id: 'msg-1' } })
      frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } })
      assistant('msg-1', 'uuid-1', [{ type: 'thinking', thinking: 'plan' }])
      frame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Check' } })
      assistant('msg-1', 'uuid-2', [{ type: 'text', text: 'Check both files.' }])
      assistant('msg-1', 'uuid-3', [{ type: 'tool_use', id: 'a', name: 'Read', input: { file_path: 'first' } }])
      assistant('msg-1', 'uuid-4', [{ type: 'tool_use', id: 'b', name: 'Read', input: { file_path: 'second' } }])
      for (const id of ['b', 'a', 'a']) emit({ type: 'tool-completed', id, output: id, isError: id === 'b' })
      frame({ type: 'message_start', message: { id: 'msg-2' } })
      frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Found' } })
      assistant('msg-2', 'uuid-5', [{ type: 'text', text: 'Found the cause.' }])
      chunksInput({ type: 'result', subtype: 'success', uuid: 'result', result: 'Found the cause.' }).forEach(emit)
      return result
    })
    const chunks = await Array.fromAsync(adapter.stream({ provider: 'fixture', model: role.model, messages: [] }))
    expect(chunks.some(chunk => chunk.type === 'tool-call-delta')).toBe(false)
    const blocks = chunks.flatMap(chunk => chunk.type === 'block-end' ? [chunk.block] : [])
    expect(blocks).toEqual([{ type: 'text', text: 'Found the cause.' }])
    const terminal = chunks.at(-1)
    expect(terminal?.type).toBe('finish')
    const process = terminal?.type === 'finish' && memberActivityFromReplay(terminal.replayState?.response)
    expect(process).toMatchObject([
      { kind: 'reasoning', text: 'plan' },
      { kind: 'text', text: 'Check both files.' },
      { kind: 'tool', output: 'a', isError: false },
      { kind: 'tool', output: 'b', isError: true },
    ])
    expect({ blocks, process }).toMatchSnapshot()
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
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: status === 'error' ? 'FEDERATED_HARNESS_FAILED' : 'FEDERATED_HARNESS_INTERRUPTED' } } })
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
  guardCheck: ToolGuard | undefined
  guard(check: ToolGuard) { this.guardCheck = check; return () => { this.guardCheck = undefined } }
  constructor(ctx: Context) { super(ctx, 'tools') }
  register(tool: ToolDefinition) { this.definitions.set(tool.name, tool); return () => { this.definitions.delete(tool.name) } }
  schemas() { return [] }
  async resolve({ agent }: { agent: unknown }) {
    const admitted = new Map()
    return { view: (owner: unknown) => owner === agent ? admitted : new Map(), dispose: () => admitted.clear() }
  }
}

class FakeAgents extends Service {
  readonly agents = new Map<SessionId, ReturnType<typeof testAgent>>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  get(id: SessionId) { return this.agents.get(id) }
  list() { return [...this.agents.values()] }
}

class FakeSubagents extends Service {
  provider: Parameters<MemberSubagents['registerProvider']>[0] | undefined
  readonly requests: Parameters<MemberSubagents['startActivation']>[0][] = []
  gate: Promise<void> = Promise.resolve()
  afterPrepare?: (id: SessionId) => Promise<void>
  interrupt = vi.fn<MemberSubagents['interrupt']>()
  constructor(ctx: Context) { super(ctx, 'subagents') }
  registerProvider(provider: Parameters<MemberSubagents['registerProvider']>[0]) { this.provider = provider; return () => { this.provider = undefined } }
  async startActivation(spec: Parameters<MemberSubagents['startActivation']>[0]) {
    this.requests.push(spec)
    await this.gate
    spec.signal.throwIfAborted()
    const childId = SessionId(`member-${this.requests.indexOf(spec) + 1}`)
    const { parent } = 'request' in spec ? spec.request : spec
    await this.provider?.prepareContinuable({ sessionId: childId, parent, cwd: '/workspace', signal: spec.signal })
    await this.afterPrepare?.(childId)
    return { childId }
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'fh-members-'))
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  vi.stubEnv('DSH_HOME', root)
  const tools = new FakeTools(ctx)
  const llm = new LlmRuntime(ctx)
  const agents = new FakeAgents(ctx)
  const subagents = new FakeSubagents(ctx)
  await ctx.plugin(scope => { new FederatedHarnessRuntime(scope, { handoffRoot: join(root, 'sessions'), newConversationDefaults: { harness: 'dsh', mode: 'default' }, maxHistoryMessages: 10 }) })
  const runtime = ctx.federatedHarness
  const nativeRun = vi.fn(async (_request: HarnessTurnRequest) => result)
  runtime.register({ info: { id: 'codex', name: 'Codex', transport: 'managed-cli', capabilities: [], models: [] }, runTurn: nativeRun })
  writeRemoteBridgeSettings({ dshRemoteMode: 'native', team: { members: [role], allowSubagents: false } })
  const parent = testAgent(ctx, testSession(root, 'lead'))
  agents.agents.set(parent.id, parent)
  const members = new ConfiguredMembers(ctx, runtime, { ...DEFAULT_TEAM_LIMITS, catalogPageSize: 1 })
  ctx.effect(() => members.install())
  return { ctx, tools, llm, agents, subagents, members, parent, runtime, nativeRun, root }
}

function liveChild(f: Awaited<ReturnType<typeof fixture>>, id: string, parent = f.parent, activity: 'idle' | 'queued' | 'running' = 'running', configured = snapshot) {
  const session = Session.create(SessionId(id), undefined, { ...parent.session.header, id: SessionId(id), parentSession: parent.id, delegationDepth: (parent.session.header.delegationDepth ?? 0) + 1 })
  const task = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: memberTask(configured, 'review') }] })
  vi.spyOn(session, 'snapshotEvents').mockImplementation((from = SessionLogOffset(0)) => ([
    { type: 'subagent/descriptor', data: { provider: 'federated-member' } },
    { type: 'user/message', surfaceOp: 'append', data: task },
  ].slice(from) as never))
  const agent = testAgent(f.ctx, session)
  const child = { ...agent, status: activity === 'running' ? 'running' as const : 'idle' as const,
    inbox: { ...agent.inbox, nextTurn: activity === 'queued' ? [task] : [] } }
  f.agents.agents.set(child.id, child)
  return child
}

describe('configured member official integration seam', () => {
  it.each(['claude', 'codex', 'dsh'] as const)('routes the saved effort to its owner for a %s member', async harness => {
    const f = await fixture()
    const effort = 'medium'
    const model = harness === 'codex' ? role.model : 'deepseek-v4.1-flash'
    const member = { ...role, harness, model, effort, ...(harness === 'dsh' ? { provider: nativeRole.provider } : {}) }
    const observe = async (request: HarnessTurnRequest) => {
      request.emit({ type: 'tasks', todos: [{ content: 'Review member files', status: 'in_progress' }] })
      return result
    }
    f.nativeRun.mockImplementation(observe)
    const nativeRun = vi.fn(observe)
    if (harness === 'claude') f.runtime.register({ info: { id: 'claude', name: 'Claude Code', transport: 'managed-cli', capabilities: [], models: [] }, runTurn: nativeRun })
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', team: { members: [member], allowSubagents: false } })
    const select = vi.fn<(selection: LlmCallConfig) => void>()
    f.subagents.afterPrepare = async id => {
      const session = Session.create(id, undefined, { ...f.parent.session.header, id, parentSession: f.parent.id, delegationDepth: 1 })
      const child = { ...testAgent(f.ctx, session), model: { select } }
      f.agents.agents.set(id, child)
      await f.ctx.serial(child.ctx, 'agent/created', { agent: child, source: 'create' })
    }
    const { id } = await f.members.spawn(f.parent, role.id, 'Review src/.', new AbortController().signal)
    const config = select.mock.calls.at(-1)![0]
    if (harness === 'dsh') {
      expect(config).toEqual({ provider: nativeRole.provider, model, reasoningEffort: ReasoningEffortId(effort) })
      return
    }
    const call = await f.llm.prepareCall(config)
    const prompt = f.subagents.requests[0]!.request.prompt[0]!.text
    const chunks = await Array.fromAsync(call.stream({ ...config, sessionId: id, messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] })] }))
    expect(f.agents.agents.get(id)!.session.snapshotEvents().filter(event => event.type === 'todo/write').map(event => event.data.todos))
      .toEqual([[{ content: 'Review member files', status: 'in_progress' }]])
    expect(f.parent.session.snapshotEvents().some(event => event.type === 'todo/write')).toBe(false)
    expect(harness === 'claude' ? nativeRun : f.nativeRun).toHaveBeenCalledWith(expect.objectContaining({ model, effort, prompt: 'Review src/.' }))
    expect(config.reasoningEffort).toBeUndefined()
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' }, replayState: { response: { request: { model, effort } } } })
  })

  it('restores the launch snapshot from the original enqueue when the first step failed before logging user input', async () => {
    const f = await fixture()
    const member = { ...role, effort: 'medium' }
    const id = SessionId('failed-before-request')
    const session = Session.create(id, undefined, { ...f.parent.session.header, id, parentSession: f.parent.id, delegationDepth: 1 })
    session.append('subagent/descriptor' as never, { provider: 'federated-member' } as never)
    const original = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: memberTask({ ...snapshot, member }, 'Original task') }] })
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [original] })
    session.append('turn/start', { turn: 1 })
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    session.append('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'old failure' } } })
    const select = vi.fn<(selection: LlmCallConfig) => void>()
    const reopened = { ...testAgent(f.ctx, session), model: { select } }
    f.agents.agents.set(id, reopened)
    await f.ctx.serial(reopened.ctx, 'agent/created', { agent: reopened, source: 'resume' })
    expect(loggedMemberSnapshot(session)?.member.effort).toBe('medium')
    await expect(f.llm.prepareCall(select.mock.calls.at(-1)![0])).resolves.toBeDefined()
    appendMemberInput(session, memberTask(snapshot, 'Do not accept a new launch snapshot'))
    expect(loggedMemberSnapshot(session)?.member.effort).toBe('medium')
  })

  it('advertises lossless JSON parameters for all configured team tools', async () => {
    const f = await fixture()
    const names = ['list_team_members', 'spawn_team_member', 'get_team_member_output', 'interrupt_team_member', 'get_team_member_template', 'manage_team_member_template']
    const nonProjectable = names.filter(name => snapshotJsonValue(f.tools.definitions.get(name)?.parameters) === undefined)
    expect(nonProjectable).toEqual([])
  })

  it('requires explicit template-management intent in both tool descriptions; an approved change affects future launches only', async () => {
    const f = await fixture()
    class Approval extends Service {
      request = vi.fn(async () => 'allowed-once')
      constructor() { super(f.ctx, 'approval') }
    }
    const approval = new Approval()
    const get = f.tools.definitions.get('get_team_member_template')!
    const manage = f.tools.definitions.get('manage_team_member_template')!
    for (const tool of [get, manage]) expect(tool.description).toContain('Only call when the user explicitly requests team member template management')
    const exec = { agent: f.parent, signal: new AbortController().signal } as never
    const call = async (args: object) => JSON.parse((await manage.execute(args, exec) as { text: string }).text)
    const read = async (id: string) => JSON.parse((await get.execute({ id }, exec) as { text: string }).text)
    writeRemoteBridgeSettings({ dshRemoteMode: 'mcp', rememberSelection: false, team: { members: [], allowSubagents: false } })
    const { id, ...fields } = role
    const add = { id, action: 'add', fields }
    approval.request.mockResolvedValueOnce('denied')
    await expect(call(add)).rejects.toThrow('not approved')
    expect(readRemoteBridgeSettings().team?.members).toEqual([])
    const first = await call(add)
    await expect(call(add)).rejects.toThrow('new id')
    expect(await read(id)).toEqual({ member: role, revision: first.revision })
    await f.members.spawn(f.parent, id, 'original task', new AbortController().signal)
    const edit = { id, action: 'edit', expectedRevision: first.revision, fields: { name: 'Edited' } }
    const second = await call(edit)
    expect((await read(id)).member).toEqual({ ...role, name: 'Edited' })
    await expect(call({ id, action: 'delete', expectedRevision: first.revision })).rejects.toThrow('stale')
    approval.request.mockImplementationOnce(async () => {
      writeRemoteBridgeSettings({ dshRemoteMode: 'mcp', team: { members: [{ ...role, name: 'From UI' }], allowSubagents: false } })
      return 'allowed-once'
    })
    await expect(call({ id, action: 'delete', expectedRevision: second.revision })).rejects.toThrow('stale')
    await call({ id, action: 'delete', expectedRevision: (await read(id)).revision })
    expect(readRemoteBridgeSettings()).toMatchObject({ dshRemoteMode: 'mcp', rememberSelection: false, team: { members: [], allowSubagents: false } })
    expect(f.subagents.requests[0]?.request.prompt[0]?.text).toContain(role.name)
    await expect(read(id)).rejects.toThrow('Unknown')
  })

  it('denies even delegating children access to management and fails closed without an approval service', async () => {
    const f = await fixture()
    const child = testAgent(f.ctx, Session.create(SessionId('child'), undefined, { ...f.parent.session.header, id: SessionId('child'), parentSession: f.parent.id, delegationDepth: 1 }))
    f.agents.agents.set(child.id, child)
    for (const name of ['get_team_member_template', 'manage_team_member_template']) {
      await expect(f.tools.definitions.get(name)!.execute({}, { agent: child, signal: new AbortController().signal } as never)).rejects.toThrow('root lead')
    }
    const { id: _id, ...fields } = role
    await expect(f.tools.definitions.get('manage_team_member_template')!.execute({ action: 'add', id: 'new', fields }, { agent: f.parent, signal: new AbortController().signal } as never)).rejects.toThrow('not approved')
    expect(readRemoteBridgeSettings().team?.members).toEqual([role])
  })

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
    // ZCode and ACP members launch like the others; an unregistered Harness is refused by name.
    for (const harness of ['zcode', 'opencode'] as const) {
      writeRemoteBridgeSettings({ dshRemoteMode: 'native', team: { members: [{ ...role, harness }], allowSubagents: false } })
      await expect(f.members.spawn(f.parent, role.id, 'review', new AbortController().signal))
        .rejects.toThrow(`Harness is disabled or unavailable: ${harness}`)
    }
    expect(f.subagents.requests).toHaveLength(0)
  })

  it('denies recursive creation at the tool policy, while preserving communication', async () => {
    const f = await fixture()
    const session = Session.create(SessionId('child'), undefined, { ...f.parent.session.header, id: SessionId('child'), parentSession: f.parent.id, delegationDepth: 1 })
    const child = testAgent(f.ctx, session)
    vi.spyOn(session, 'snapshotEvents').mockImplementation((from = SessionLogOffset(0)) => ([
      { type: 'subagent/descriptor', data: { provider: 'federated-member' } },
      { type: 'user/message', surfaceOp: 'append', data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: memberTask(snapshot, 'review') }] }) },
    ].slice(from) as never))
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

  it('interrupts only a live direct configured child and leaves idle or unrelated agents untouched', async () => {
    const f = await fixture()
    const signal = new AbortController().signal
    const result = await f.members.spawn(f.parent, role.id, 'review', signal)
    const running = liveChild(f, result.id)
    const idle = liveChild(f, 'idle-member', f.parent, 'idle')
    const unrelated = testAgent(f.ctx, testSession(f.root, 'other-lead'))
    f.agents.agents.set(unrelated.id, unrelated)
    const tool = f.tools.definitions.get('interrupt_team_member')!
    const call = async (id: string, agent = f.parent) => JSON.parse((await tool.execute({ id }, { agent, signal } as never) as { text: string }).text)
    await expect(call(running.id, unrelated)).rejects.toThrow('direct configured children')
    await expect(call(f.parent.id)).rejects.toThrow('direct configured children')
    await expect(call(idle.id)).resolves.toEqual({ id: idle.id, accepted: false, reason: 'not-running' })
    expect(f.subagents.interrupt).not.toHaveBeenCalled()
    await expect(call(result.id)).resolves.toEqual({ id: result.id, accepted: true })
    expect(f.subagents.interrupt).toHaveBeenCalledExactlyOnceWith(running.id, { kind: 'ancestor', agent: f.parent })
    expect(f.agents.get(running.id)).toBe(running)
  })

  it('defaults to one per role and team, counts queued work, and admits again after settlement', async () => {
    const f = await fixture()
    const signal = new AbortController().signal
    const otherRole = { ...role, id: 'other' }
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', team: { members: [role, otherRole], allowSubagents: false } })
    const first = await f.members.spawn(f.parent, role.id, 'first', signal)
    liveChild(f, first.id, f.parent, 'queued')
    await expect(f.members.spawn(f.parent, role.id, 'second', signal)).rejects.toThrow('parallel launch limit (1)')
    expect(f.subagents.requests).toHaveLength(1)
    await expect(f.members.spawn(f.parent, otherRole.id, 'other role', signal)).resolves.toMatchObject({ member: otherRole.id })
    const otherLead = testAgent(f.ctx, testSession(f.root, 'other-lead'))
    f.agents.agents.set(otherLead.id, otherLead)
    await expect(f.members.spawn(otherLead, role.id, 'other team', signal)).resolves.toMatchObject({ member: role.id })
    liveChild(f, first.id, f.parent, 'idle')
    await expect(f.members.spawn(f.parent, role.id, 'after settlement', signal)).resolves.toMatchObject({ id: 'member-4' })
  })

  it('shares the configured capacity across team callers during concurrent activation and releases failures', async () => {
    const f = await fixture()
    const signal = new AbortController().signal
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', team: { members: [{ ...role, maxParallel: 2 }], allowSubagents: true } })
    liveChild(f, 'active-member')
    const delegate = liveChild(f, 'delegate', f.parent, 'idle', { ...snapshot, allowSubagents: true, member: { ...role, id: 'delegate' } })
    let fail!: (error: Error) => void
    f.subagents.gate = new Promise<void>((_resolve, reject) => { fail = reject })
    const start = f.members.spawn(f.parent, role.id, 'starting', signal)
    const failure = expect(start).rejects.toThrow('activation failure')
    await expect(f.members.spawn(delegate, role.id, 'over capacity', signal)).rejects.toThrow('parallel launch limit (2)')
    expect(f.subagents.requests).toHaveLength(1)
    fail(new Error('activation failure'))
    await failure
    f.subagents.gate = Promise.resolve()
    await expect(f.members.spawn(delegate, role.id, 'released capacity', signal)).resolves.toMatchObject({ id: 'member-2' })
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

const nativeRole = {
  ...role, harness: 'dsh' as const, provider: 'fixture-dsh', model: 'deepseek-v4.1-flash',
  instructions: 'PRIVATE_TEMPLATE', permissionMode: 'auto-approve' as const,
}

class IsolatedRouteFixture extends LlmAdapter {
  readonly captured: GenerateOptions[] = []
  attemptTool = false

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.captured.push(options)
    if (this.attemptTool) {
      const block = { type: 'tool-call', id: 'attempt', name: 'read_file', arguments: '{}' } as const
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: block as never }
      yield { type: 'finish', reason: { kind: 'tool-calls' } as never }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'Anonymous verdict' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Anonymous verdict' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function appendMemberInput(session: Session, text: string, source: Parameters<typeof createUserMessage>[0]['source'] = { kind: 'user' }, prefix?: string) {
  return session.append('user/message', createUserMessage({ source, content: [
    ...prefix === undefined ? [] : [{ type: 'text' as const, text: prefix }], { type: 'text', text },
  ] }), { surfaceOp: 'append' })
}

describe('task-only configured member requests', () => {
  it('advertises and persists the per-launch flag without changing the role or enabling delegation', async () => {
    const f = await fixture()
    const adapter = new IsolatedRouteFixture()
    f.ctx.effect(() => f.llm.registerAdapter([nativeRole.provider], adapter))
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', team: { members: [nativeRole], allowSubagents: true } })
    const tool = f.tools.definitions.get('spawn_team_member')!
    const execution = { agent: f.parent, signal: new AbortController().signal } as never
    expect(tool.parameters).toMatchObject({ properties: { contextMode: { enum: ['default', 'task-only'] } }, required: ['member', 'task'] })
    await expect(tool.execute({ member: nativeRole.id, task: 'Review A', contextMode: 'unknown' }, execution)).rejects.toThrow()
    expect(f.subagents.requests).toHaveLength(0)
    const value = await tool.execute({ member: nativeRole.id, task: 'Review A', contextMode: 'task-only' }, execution) as { text: string }
    expect(JSON.parse(value.text)).toMatchObject({ id: 'member-1', contextMode: 'task-only', model: nativeRole.model })
    const activation = f.subagents.requests[0]!
    const { prompt } = 'request' in activation ? activation.request : activation
    expect(memberSnapshotFromTask(prompt[0]!.text)).toMatchObject({ contextMode: 'task-only', allowSubagents: false, member: { instructions: '', permissionMode: 'read-only' } })
    expect(readRemoteBridgeSettings().team?.members).toEqual([nativeRole])
    expect(adapter.captured).toEqual([])
  })

  it.each(['codex', 'claude', 'zcode', 'dsh'] as const)('rejects an unavailable or unsupported %s route before creating a child', async harness => {
    const f = await fixture()
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', team: { members: [{ ...nativeRole, harness }], allowSubagents: false } })
    await expect(f.members.spawn(f.parent, nativeRole.id, 'Blind review', new AbortController().signal, 'task-only')).rejects.toThrow()
    expect(f.subagents.requests).toEqual([])
  })

  it('refuses task-only launch if the host lacks the execution guard', async () => {
    const f = await fixture()
    Object.defineProperty(f.tools, 'guard', { value: undefined })
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', team: { members: [nativeRole], allowSubagents: false } })
    await expect(f.members.spawn(f.parent, nativeRole.id, 'Blind review', new AbortController().signal, 'task-only')).rejects.toThrow('tool execution guard')
    expect(f.subagents.requests).toEqual([])
  })

  it.each(['direct', 'queued', 'failed'] as const)('isolates the initial task and cold continuation (%s launch)', async launchKind => {
    const f = await fixture()
    const adapter = new IsolatedRouteFixture()
    f.ctx.effect(() => f.llm.registerAdapter([nativeRole.provider], adapter))
    const launch = { ...snapshot, member: nativeRole, contextMode: 'task-only' as const }
    appendMemberInput(f.parent.session, 'PARENT_HISTORY')
    const id = SessionId('blind-child')
    const header = { ...f.parent.session.header, id, parentSession: f.parent.id, delegationDepth: 1, isSeeded: true }
    const session = Session.create(id, f.parent.session.snapshotEvents(), header, SessionLogOffset(1))
    session.append('subagent/descriptor' as never, { provider: 'federated-member' } as never)
    appendMemberInput(session, 'PROJECT_NOTES', { kind: 'project-notes' } as never)
    const initial = createUserMessage({ source: { kind: 'user' }, content: [
      { type: 'text', text: memberTask(launch, 'Anonymous material A; score from 1 to 5.') },
      { type: 'text', text: 'PARENT_ID_AND_RETURN_GUIDANCE' },
    ] })
    if (launchKind !== 'direct') session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [initial] })
    session.append('turn/start', { turn: 1 })
    if (launchKind !== 'direct') session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    if (launchKind === 'failed') {
      session.append('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'FIXTURE_FAILED_PREPARE', message: 'model request was never sent' } } })
      session.append('turn/start', { turn: 2 })
      appendMemberInput(session, 'Continue the original review.')
    } else {
      session.append('user/message', initial, { surfaceOp: 'append' })
    }
    appendMemberInput(session, 'PROJECT_AGENTS_AND_CLAUDE_MD', { kind: 'agent-instructions' } as never)
    appendMemberInput(session, 'GLOBAL_MEMORY', { kind: 'global-memory' } as never)
    const attach = (current: Session) => {
      const agent = { ...testAgent(f.ctx, current), model: { select: vi.fn() } }
      f.agents.agents.set(id, agent)
      return agent
    }
    attach(session)
    const route = { provider: nativeRole.provider, model: nativeRole.model }
    const original: GenerateOptions = Object.freeze({
      ...route, sessionId: id, system: 'CONFIGURED_SYSTEM_PROMPT',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'HOST_ASSEMBLED_HISTORY' }] }],
      tools: [{ name: 'read_file', description: 'WORKSPACE_FILES', parameters: {} }],
    })
    const call = await f.llm.prepareCall(route)
    const first = await Array.fromAsync(call.stream(original))
    const captured = adapter.captured[0]!
    expect(captured.tools).toBeUndefined()
    const firstInputs = ['Anonymous material A; score from 1 to 5.', ...(launchKind === 'failed' ? ['Continue the original review.'] : [])]
    expect(captured.messages).toEqual(firstInputs.map(text => ({ role: 'user', content: [{ type: 'text', text }] })))
    expect(captured.system).toContain('No tools')
    expect(JSON.stringify(captured)).not.toMatch(/PRIVATE|PARENT_|PROJECT_|GLOBAL_|CONFIGURED_|WORKSPACE_|HOST_ASSEMBLED/u)
    const finish = first.at(-1)
    expect(finish).toMatchObject({ type: 'finish', replayState: { response: { request: { ...route, system: captured.system, messages: captured.messages } } } })
    if (finish?.type !== 'finish') throw new Error('fixture did not finish')
    const reply = (text: string, replayState?: unknown) => session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({ content: [{ type: 'text', text }], source: { ...route, ...(replayState === undefined ? {} : { replayState }) } }) }, { surfaceOp: 'append' })
    reply('UNMARKED_ASSISTANT')
    reply('Anonymous verdict', finish.replayState)
    appendMemberInput(session, 'Apply a stricter rubric.', { kind: 'agent-message', senderSessionId: f.parent.id } as never, 'PARENT_RELAY_LABEL')
    appendMemberInput(session, 'Use the same scale.', { kind: 'team-message', senderId: f.parent.id } as never, 'PARENT_TEAM_LABEL')
    appendMemberInput(session, 'SIBLING_MESSAGE', { kind: 'team-message', senderId: 'other-agent' } as never, 'SIBLING_LABEL')
    appendMemberInput(session, 'Also explain the score.')
    const reopened = attach(Session.create(id, structuredClone(session.snapshotEvents()), header, SessionLogOffset(1)))
    await f.ctx.serial(reopened.ctx, 'agent/created', { agent: reopened, source: 'resume' })
    expect(reopened.model.select).toHaveBeenCalledWith(route)
    expect(f.members.isTaskOnly(reopened)).toBe(true)
    await Array.fromAsync(f.llm.stream(original))
    const continued = adapter.captured[1]!
    expect(continued.messages.map(message => message.content[0]?.type === 'text' && message.content[0].text)).toEqual([
      ...firstInputs, 'Anonymous verdict', 'Apply a stricter rubric.', 'Use the same scale.', 'Also explain the score.',
    ])
    expect(JSON.stringify(continued)).not.toMatch(/PRIVATE|PARENT_|PROJECT_|GLOBAL_|CONFIGURED_|WORKSPACE_|SIBLING_|UNMARKED_/u)
    for (const purpose of ['compaction', 'session-title'] as const) {
      expect((await Array.fromAsync(f.llm.stream({ ...original, purpose }))).at(-1)).toMatchObject({ reason: { kind: 'error', failure: { code: 'TEAM_TASK_ONLY' } } })
    }
    expect((await Array.fromAsync(f.llm.stream({ ...original, model: 'other' }))).at(-1)).toMatchObject({ reason: { kind: 'error' } })
    expect(adapter.captured).toHaveLength(2)
    const next = vi.fn(async () => ({ kind: 'allow' as const }))
    for (const name of ['read_file', 'dsh_session_query', 'dsh_notes_read', 'send_message', 'spawn_team_member']) {
      expect(await f.ctx.waterfall(f.ctx, 'tools/pre-execute', { agent: reopened, name } as never, next)).toMatchObject({ kind: 'deny' })
    }
    expect(next).not.toHaveBeenCalled()
    expect(f.tools.guardCheck?.({ agent: reopened, name: 'read_file' } as never)).toContain('unavailable')
    expect(f.tools.guardCheck?.({ agent: f.parent, name: 'read_file' } as never)).toBeUndefined()
    adapter.attemptTool = true
    const unexpected = await Array.fromAsync(f.llm.stream(original))
    expect(unexpected).toHaveLength(1)
    expect(unexpected[0]).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    adapter.attemptTool = false
    await Array.fromAsync(f.llm.stream({ ...original, sessionId: f.parent.id }))
    expect(adapter.captured.at(-1)?.tools).toEqual(original.tools)
  })
})
