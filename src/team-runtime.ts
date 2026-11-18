/** Configured roles backed by official continuable children and Team membership. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { readRemoteBridgeSettings } from './remote-bridge.ts'
import { TeamHarnessAdapter } from './team-adapter.ts'
import { officialMemberServices, selectMemberModel } from './team-official.ts'
import { isFederatedMember, loggedMemberSnapshot, memberInstructions, memberTask, MEMBER_TOOLS, TEAM_PROVIDER, resolveTeamMember, type TeamMemberSnapshot } from './team-settings.ts'
import type { FederatedHarnessRuntime } from './runtime.ts'
import { systemPromptFor } from './system-prompts.ts'

/** Validated deployment limits, independent of the user-editable role catalog. */
export interface TeamLimits {
  readonly maxDepth: number
  readonly outputPageChars: number
  readonly catalogPageSize: number
}

/** Deployment defaults resolved before tool registration. */
export const DEFAULT_TEAM_LIMITS: TeamLimits = { maxDepth: 3, outputPageChars: 16000, catalogPageSize: 16 }

/** @param name Registered DSH tool id. @returns Whether it creates a child. */
export function isMemberSpawnTool(name: string): boolean {
  return name === 'spawn_team_member' || name === 'spawn_teammate' || name === 'subagent'
}

/** Plugin-owned routing for official managed children; no independent child lifecycle. */
export class ConfiguredMembers {
  private readonly pending = new Map<Agent, TeamMemberSnapshot>()
  private readonly prepared = new Map<SessionId, TeamMemberSnapshot>()
  private readonly snapshots = new WeakMap<Agent, TeamMemberSnapshot>()
  private readonly locks = new Map<Agent, Promise<void>>()

  constructor(private readonly ctx: Context, private readonly runtime: FederatedHarnessRuntime, private readonly limits: TeamLimits) {}

  /** @returns Disposer for the provider, routing hooks, recursion gate, and tools. */
  install(): () => void {
    const disposers: (() => void)[] = []
    const dispose = (): void => { for (const release of disposers.splice(0).reverse()) release() }
    try {
      this.installInto(disposers)
      return dispose
    } catch (error: unknown) {
      try { dispose() }
      catch (cleanupError: unknown) { throw new AggregateError([error, cleanupError], 'Configured member registration and cleanup failed.') }
      throw error
    }
  }

  private installInto(disposers: (() => void)[]): void {
    const { subagents } = officialMemberServices(this.ctx)
    disposers.push(subagents.registerProvider({
      name: TEAM_PROVIDER,
      inheritsParentContext: false,
      capabilities: { agentOptions: false, agentPreset: false, cwd: false, outputSchema: false },
      prepareContinuable: async request => {
        request.signal.throwIfAborted()
        const snapshot = this.pending.get(request.parent)
        if (snapshot === undefined) throw new Error('Use spawn_team_member with a configured member id to start this backend.')
        this.prepared.set(request.sessionId, snapshot)
        return {}
      },
    }))
    disposers.push(this.ctx.on('agent/created', async ({ agent }) => { await this.initialize(agent) }))
    disposers.push(this.ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.agent !== undefined && isMemberSpawnTool(exec.name)
        && (exec.name === 'spawn_team_member' || this.snapshot(exec.agent) !== undefined) && !this.canDelegate(exec.agent)) {
        return { kind: 'deny', reason: 'Subagents may not create further subagents under this member policy or depth limit.' }
      }
      return next()
    }, { prepend: true }))
    const output: ToolDefinition['output'] = {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: z.object({ text: z.string() }).parse(value).text }],
    }
    const register = (name: string, description: string, parameters: Record<string, unknown>, execute: ToolDefinition['execute']): void => {
      disposers.push(this.ctx.tools.register({ name, description, parameters, output, execute }))
    }
    register(MEMBER_TOOLS[0], 'List configured cross-Harness roles, descriptions, and model routes. These are templates, not running agents. Use spawn_team_member to create an official child; use list_agents for the live Team roster.', {
      type: 'object', properties: { cursor: { type: 'integer', minimum: 0 } }, additionalProperties: false,
    }, async (args, exec) => {
      const agent = this.caller(exec)
      const { cursor } = z.object({ cursor: z.number().int().min(0).default(0) }).strict().parse(args)
      const team = readRemoteBridgeSettings().team
      const members = team?.members ?? []
      const end = Math.min(members.length, cursor + this.limits.catalogPageSize)
      return { text: JSON.stringify({ canSpawn: this.canDelegate(agent), cursor, nextCursor: end, hasMore: end < members.length, members: members.slice(cursor, end).map(({ instructions: _instructions, ...member }) => member) }) }
    })
    register(MEMBER_TOOLS[1], 'Create an official continuable subagent using one configured role. Returns its id for output reads and target for official send_message. The official service notifies the parent when the task settles. Task must specify ownership and expected result; files are shared. Official subagent tools remain available.', {
      type: 'object', properties: { member: { type: 'string', description: 'Exact role id from list_team_members (preferred), or a unique exact display name.' }, task: { type: 'string', description: 'Concrete delegated task, file ownership, and expected output.' } }, required: ['member', 'task'], additionalProperties: false,
    }, async (args, exec) => {
      const input = z.object({ member: z.string().min(1), task: z.string().trim().min(1).max(64000) }).strict().parse(args)
      return { text: JSON.stringify(await this.spawn(this.caller(exec), input.member, input.task, exec.signal)) }
    })
    register(MEMBER_TOOLS[2], 'Read a bounded text page and the last durable turn outcome of an owned configured child. Running/idle is not proof of success. Use official send_message, wait_agent, or interrupt_agent for control.', {
      type: 'object', properties: { id: { type: 'string', description: 'Official child session id returned by spawn_team_member.' }, cursor: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: this.limits.outputPageChars } }, required: ['id'], additionalProperties: false,
    }, async (args, exec) => {
      const input = z.object({ id: z.string().min(1), cursor: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(this.limits.outputPageChars).default(this.limits.outputPageChars) }).strict().parse(args)
      return { text: JSON.stringify(await this.output(this.caller(exec), SessionId(input.id), input.cursor, input.limit, exec.signal)) }
    })
  }

  private caller(exec: ToolRunContext): Agent {
    if (exec.agent === undefined || this.ctx.agents.get(exec.agent.id) !== exec.agent) throw new Error('Configured member tools require an exact live Agent.')
    return exec.agent
  }

  private snapshot(agent: Agent): TeamMemberSnapshot | undefined {
    return this.snapshots.get(agent) ?? loggedMemberSnapshot(agent.session)
  }

  private canDelegate(agent: Agent): boolean {
    const depth = agent.session.header.delegationDepth ?? 0
    if (depth >= this.limits.maxDepth) return false
    if (depth === 0) return true
    const snapshot = this.snapshot(agent)
    return snapshot === undefined
      ? readRemoteBridgeSettings().team?.allowSubagents === true
      : snapshot.allowSubagents && depth < snapshot.maxDepth
  }

  /** @param agent Exact caller. @param memberId Role id. @param task Task text. @param signal Pre-admission cancellation. @returns Official instance identity. */
  async spawn(agent: Agent, memberId: string, task: string, signal: AbortSignal): Promise<{ id: SessionId; name: string; target: string; member: string; harness: string; model: string; delivery: 'official' }> {
    const previous = this.locks.get(agent) ?? Promise.resolve()
    let unlock: () => void = () => {}
    const held = new Promise<void>(resolve => { unlock = resolve })
    this.locks.set(agent, held)
    try {
      await previous
      signal.throwIfAborted()
      if (!this.canDelegate(agent)) throw new Error('Further delegation is disabled or the depth limit was reached.')
      const team = readRemoteBridgeSettings().team
      const member = resolveTeamMember(team?.members ?? [], memberId)
      if (member.harness === 'zcode') throw new Error('ZCode account-level models and native delegation controls cannot yet enforce per-member settings. Choose DSH, Codex, or Claude.')
      if (member.harness !== 'dsh' && this.runtime.provider(member.harness) === undefined) throw new Error(`Harness is disabled or unavailable: ${member.harness}`)
      const inherited = this.snapshot(agent)
      const snapshot: TeamMemberSnapshot = {
        schema: 'dsh.team-member.v1', member: structuredClone(member),
        allowSubagents: team?.allowSubagents === true && (inherited?.allowSubagents ?? true),
        maxDepth: Math.min(this.limits.maxDepth, inherited?.maxDepth ?? this.limits.maxDepth),
      }
      const name = `${member.id}-${randomUUID().slice(0, 8)}`
      this.pending.set(agent, snapshot)
      const prompt: { type: 'text'; text: string }[] = [{ type: 'text', text: memberTask(snapshot, task) }]
      const { subagents, teams } = officialMemberServices(this.ctx)
      const membership = teams?.tryMembership(agent)
      if (membership?.role === 'lead') {
        const result = await teams!.spawnTeammate(agent, { name, description: member.description, prompt, provider: TEAM_PROVIDER, context: 'fresh', signal })
        return { id: result.member.id, name: result.member.name, target: result.member.name, member: member.id, harness: member.harness, model: member.model, delivery: 'official' }
      }
      const result = await subagents.startActivation({ provider: TEAM_PROVIDER, label: member.name, request: { parent: agent, prompt, maxDepth: snapshot.maxDepth }, delivery: 'parent', signal })
      return { id: result.childId, name, target: result.childId, member: member.id, harness: member.harness, model: member.model, delivery: 'official' }
    } finally {
      const pending = this.pending.get(agent)
      this.pending.delete(agent)
      for (const [id, snapshot] of this.prepared) if (snapshot === pending) this.prepared.delete(id)
      unlock()
      if (this.locks.get(agent) === held) this.locks.delete(agent)
    }
  }

  private async initialize(agent: Agent): Promise<void> {
    const parentId = agent.session.header.parentSession
    const parent = parentId === undefined ? undefined : this.ctx.agents.get(parentId)
    const ownEvents = agent.session.snapshotEvents(agent.session.inheritedEventCount)
    const newlyDelegated = parent !== undefined
      && (agent.session.header.delegationDepth ?? 0) > (parent.session.header.delegationDepth ?? 0)
      && !ownEvents.some(event => event.type === 'turn/start')
    if (newlyDelegated && this.snapshot(parent) !== undefined && !this.canDelegate(parent)) throw new Error('Further delegation is disabled for this parent member.')
    const snapshot = this.prepared.get(agent.id) ?? loggedMemberSnapshot(agent.session)
    if (snapshot === undefined) {
      if (isFederatedMember(agent.session)) throw new Error('Configured child has no recoverable launch snapshot.')
      return
    }
    this.prepared.delete(agent.id)
    this.snapshots.set(agent, snapshot)
    const member = snapshot.member
    const provider = member.harness === 'dsh' ? member.provider! : `${TEAM_PROVIDER}:${agent.id}`
    if (member.harness !== 'dsh') {
      const adapter = new TeamHarnessAdapter((options, emit, recordRequest) => this.runtime.runMemberTurn(agent, snapshot, options, emit, recordRequest))
      agent.ctx.effect(() => agent.ctx.llm.registerAdapter([provider], adapter))
    }
    selectMemberModel(agent, { provider, model: member.model, ...(member.effort === undefined ? {} : { reasoningEffort: ReasoningEffortId(member.effort) }) })
    agent.ctx.inject(['systemPrompt'], scope => {
      scope.effect(() => scope.systemPrompt.section({ name: 'federated-member', order: 90, interpolate: false,
        text: () => [systemPromptFor(readRemoteBridgeSettings(), member.harness), memberInstructions(String(agent.id), snapshot)].filter(Boolean).join('\n\n'),
      }))
    })
    await this.runtime.select(agent, member.harness, 'default', member.model, false, member.effort)
    agent.ctx.effect(() => async () => { if (member.harness !== 'dsh') await this.runtime.provider(member.harness)?.closeSession?.(agent.id) })
  }

  private async read(id: SessionId, signal: AbortSignal): Promise<{ header: SessionHeader; events: readonly SessionEvent[] }> {
    signal.throwIfAborted()
    const live = this.ctx.sessions.get(id)
    if (live !== undefined) return { header: live.header, events: live.snapshotEvents() }
    const persistence = (this.ctx as { get(name: string): unknown }).get('sessionPersistence') as {
      open(id: SessionId, mode: 'read', options: { signal: AbortSignal }): Promise<{ header: SessionHeader; read(offset: number, end: undefined, options: { signal: AbortSignal }): Promise<{ events: readonly SessionEvent[] }>; close(): Promise<void> }>
    } | undefined
    if (persistence === undefined) throw new Error('Session persistence is unavailable; cold member output cannot be read.')
    const handle = await persistence.open(id, 'read', { signal })
    try { return { header: handle.header, events: (await handle.read(0, undefined, { signal })).events } }
    finally { await handle.close() }
  }

  private async output(caller: Agent, id: SessionId, cursor: number, limit: number, signal: AbortSignal) {
    const child = await this.read(id, signal)
    if (child.header.parentSession !== caller.id) throw new Error('Output is restricted to the caller\'s direct children.')
    const descriptor = child.events.findLast(event => String(event.type) === 'subagent/descriptor')
    if (descriptor === undefined || !z.object({ provider: z.literal(TEAM_PROVIDER) }).safeParse(descriptor.data).success) throw new Error('This session is not a configured member.')
    const text = child.events.filter(event => event.type === 'assistant/message').flatMap(event => event.type === 'assistant/message' ? event.data.message.content.filter(block => block.type === 'text').map(block => block.text) : []).join('\n\n')
    const terminal = child.events.findLast(event => event.type === 'turn/end')
    if (cursor > text.length) throw new Error(`Output cursor ${cursor} exceeds the current text length ${text.length}.`)
    const end = Math.min(text.length, cursor + limit)
    return { id, status: this.ctx.agents.get(id)?.status ?? 'unloaded', lastOutcome: terminal?.type === 'turn/end' ? terminal.data : null, cursor, nextCursor: end, hasMore: end < text.length, text: text.slice(cursor, end) }
  }
}
