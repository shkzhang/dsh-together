/** Configured roles backed by official continuable children and Team membership. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { readRemoteBridgeSettings } from './remote-bridge.ts'
import { changeTemplate, getTemplate, templateReference, templateMutation } from './team-template-tools.ts'
import { TaskOnlyRequests, taskOnlyRoute } from './team-isolation.ts'
import { TeamHarnessAdapter } from './team-adapter.ts'
import { applyMemberPermission, officialMemberServices, selectMemberModel } from './team-official.ts'
import { memberInstructions, memberTask, DEFAULT_MEMBER_MAX_PARALLEL, INTERRUPT_MEMBER_TOOL, MEMBER_TOOLS, TEMPLATE_TOOLS, TEAM_PROVIDER, resolveTeamMember, supportsMemberPermission, teamContextModeSchema, type TeamContextMode, type TeamMemberSnapshot, type TeamPermissionMode } from './team-settings.ts'
import { isFederatedMember, loggedMemberSnapshot } from './team-launch-log.ts'
import type { FederatedHarnessRuntime } from './runtime.ts'
import { memberReadMeta, readSettlement } from './member-settlement.ts'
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

function toolParameters(schema: z.ZodType): Record<string, unknown> {
  // DSH requires lossless JSON; Zod attaches non-enumerable Standard Schema metadata.
  return { ...z.toJSONSchema(schema) }
}

/** Plugin-owned routing for official managed children; no independent child lifecycle. */
export class ConfiguredMembers {
  private readonly pending = new Map<Agent, { root: Agent; snapshot: TeamMemberSnapshot; claimedBy?: SessionId }>()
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
      continuable: true,
      capabilities: { agentOptions: false, agentPreset: false, cwd: false, outputSchema: false, depthLimit: true },
      prepareContinuable: async request => {
        request.signal.throwIfAborted()
        const pending = this.pending.get(request.parent)
        if (pending === undefined || (pending.claimedBy !== undefined && pending.claimedBy !== request.sessionId)) {
          throw new Error('Use spawn_team_member with a configured member id to start this backend.')
        }
        pending.claimedBy = request.sessionId
        this.prepared.set(request.sessionId, pending.snapshot)
        return {}
      },
    }))
    disposers.push(this.ctx.on('agent/created', async ({ agent }) => { await this.initialize(agent) }))
    const isolated = new TaskOnlyRequests(this.ctx, agent => this.snapshot(agent))
    disposers.push(this.ctx.on('llm/stream', (options, next) => isolated.stream(options, next), { global: true, prepend: true }))
    const toolDenial = ({ agent }: { agent?: Agent }): string | undefined => agent !== undefined && this.isTaskOnly(agent)
      ? 'Tools are unavailable to task-only members.' : undefined
    if (typeof this.ctx.tools.guard === 'function') disposers.push(this.ctx.tools.guard(toolDenial))
    disposers.push(this.ctx.on('tools/pre-execute', async (exec, next) => {
      const reason = toolDenial(exec)
      if (reason !== undefined) return { kind: 'deny', reason }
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
    const register = (name: string, description: string, parameters: Record<string, unknown>, execute: ToolDefinition['execute'], result = output): void => {
      disposers.push(this.ctx.tools.register({ name, description, parameters, output: result, execute }))
    }
    const manager = (exec: ToolRunContext): Agent => {
      const agent = this.caller(exec)
      if (agent.session.header.parentSession !== undefined || (agent.session.header.delegationDepth ?? 0) !== 0
        || officialMemberServices(this.ctx).teams?.tryMembership(agent)?.role === 'teammate') {
        throw new Error('Only a root lead can manage team member templates.')
      }
      exec.signal.throwIfAborted()
      return agent
    }
    const explicit = 'Only call when the user explicitly requests team member template management. Delegation or a missing role is not authorization. '
    register(TEMPLATE_TOOLS[0], explicit + 'Read one saved role and its revision by exact id.', toolParameters(templateReference), async (args, exec) => {
      manager(exec)
      return { text: JSON.stringify(getTemplate(templateReference.parse(args))) }
    })
    register(TEMPLATE_TOOLS[1], explicit + 'Add, edit or delete one shared template, not a live agent. Use the exact id; read its revision before edit or delete.', toolParameters(templateMutation), async (args, exec) => {
      const agent = manager(exec)
      const mutation = templateMutation.parse(args)
      changeTemplate(mutation, false)
      const decision = await this.ctx.get('approval')?.request({ agent, callId: exec.callId, toolName: TEMPLATE_TOOLS[1],
        reason: `${mutation.action} shared team member template ${mutation.id}; existing agents are unchanged.`, signal: exec.signal })
      if (decision !== 'allowed-once') throw new Error('Template management was not approved; nothing was changed.')
      manager(exec)
      return { text: JSON.stringify(changeTemplate(mutation, true)) }
    })
    register(MEMBER_TOOLS[0], 'List configured cross-Harness roles, descriptions, and model routes. These are templates, not running agents. Use spawn_team_member to create an official child; use list_agents for the live Team roster.', {
      type: 'object', properties: { cursor: { type: 'integer', minimum: 0 } }, additionalProperties: false,
    }, async (args, exec) => {
      const agent = this.caller(exec)
      const { cursor } = z.object({ cursor: z.number().int().min(0).default(0) }).strict().parse(args)
      const team = readRemoteBridgeSettings().team
      const members = team?.members ?? []
      const end = Math.min(members.length, cursor + this.limits.catalogPageSize)
      return { text: JSON.stringify({ canSpawn: this.canDelegate(agent), cursor, nextCursor: end, hasMore: end < members.length, members: members.slice(cursor, end).map(({ instructions: _instructions, ...member }) => ({ ...member, maxParallel: member.maxParallel ?? DEFAULT_MEMBER_MAX_PARALLEL })) }) }
    })
    const launch = z.strictObject({
      member: z.string().min(1).describe('Exact role id from list_team_members (preferred), or a unique exact display name.'),
      task: z.string().trim().min(1).max(64000).describe('Concrete delegated task and expected output. For task-only, inline all materials and criteria as text.'),
      contextMode: teamContextModeSchema.optional().describe('Omit for normal delegation. task-only uses a native DSH route with only explicit text and the member’s own isolated replies; no project context or tools.'),
    })
    register(MEMBER_TOOLS[1], 'Create an official continuable subagent using one configured role. Returns its id and messaging target. The official service notifies the parent when the task settles. In normal mode files are shared; task-only is for blind review and requires all materials in the task text. Unsupported task-only routes are rejected before launch.', toolParameters(launch), async (args, exec) => {
      const input = launch.parse(args)
      return { text: JSON.stringify(await this.spawn(this.caller(exec), input.member, input.task, exec.signal, input.contextMode)) }
    })
    register(MEMBER_TOOLS[2], 'Read a bounded text page and the last durable turn outcome of an owned configured child. Running/idle is not proof of success. Use interrupt_team_member with the same id to interrupt a running child.', {
      type: 'object', properties: { id: { type: 'string', description: 'Official child session id returned by spawn_team_member.' }, cursor: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: this.limits.outputPageChars } }, required: ['id'], additionalProperties: false,
    }, async (args, exec) => {
      const input = z.object({ id: z.string().min(1), cursor: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(this.limits.outputPageChars).default(this.limits.outputPageChars) }).strict().parse(args)
      return this.output(this.caller(exec), SessionId(input.id), input.cursor, input.limit, exec.signal)
    }, {
      schema: toolParameters(z.strictObject({ text: z.string(), memberSettlementId: z.string().optional() })),
      render: output.render,
      presentationMeta: (_args, value) => memberReadMeta(value),
    })
    const instance = z.strictObject({ id: z.string().min(1).describe('Exact child session id returned by spawn_team_member, not the template id or messaging target.') })
    register(INTERRUPT_MEMBER_TOOL, 'Interrupt the current turn of a running configured member owned by the caller. Preserves the session and pending messages. Use the exact id returned by spawn_team_member.', toolParameters(instance), async (args, exec) => {
      const caller = this.caller(exec)
      const id = SessionId(instance.parse(args).id)
      exec.signal.throwIfAborted()
      const child = this.ctx.agents.get(id)
      if (child?.session.header.parentSession !== caller.id || this.snapshot(child) === undefined) {
        throw new Error('Interruption is restricted to the caller’s live direct configured children.')
      }
      if (child.status !== 'running') return { text: JSON.stringify({ id, accepted: false, reason: 'not-running' }) }
      subagents.interrupt(id, { kind: 'ancestor', agent: caller })
      return { text: JSON.stringify({ id, accepted: true }) }
    })
  }

  private caller(exec: ToolRunContext): Agent {
    if (exec.agent === undefined || this.ctx.agents.get(exec.agent.id) !== exec.agent) throw new Error('Configured member tools require an exact live Agent.')
    return exec.agent
  }

  private snapshot(agent: Agent): TeamMemberSnapshot | undefined {
    return this.snapshots.get(agent) ?? (agent.session.header.parentSession === undefined ? undefined : loggedMemberSnapshot(agent.session))
  }

  /** @param agent Live configured member. @returns The mode selected at launch, if any. */
  permissionModeOf(agent: Agent): TeamPermissionMode | undefined {
    const snapshot = this.snapshot(agent)
    return snapshot?.contextMode === 'task-only' ? 'read-only' : snapshot?.member.permissionMode
  }

  /** @param agent Live agent. @returns Whether its requests exclude workspace and inherited context. */
  isTaskOnly(agent: Agent): boolean { return this.snapshot(agent)?.contextMode === 'task-only' }

  private requireTaskOnlyGuard(): void {
    if (typeof this.ctx.tools.guard !== 'function') throw new Error('task-only requires the DSH tool execution guard.')
  }

  private canDelegate(agent: Agent): boolean {
    if (this.isTaskOnly(agent)) return false
    const depth = agent.session.header.delegationDepth ?? 0
    if (depth >= this.limits.maxDepth) return false
    if (depth === 0) return true
    const snapshot = this.snapshot(agent)
    return snapshot === undefined
      ? readRemoteBridgeSettings().team?.allowSubagents === true
      : snapshot.allowSubagents && depth < snapshot.maxDepth
  }

  private rootOf(agent: Agent): Agent {
    const { subagents } = officialMemberServices(this.ctx)
    if (subagents.rootOf !== undefined) return subagents.rootOf(agent)
    let root = agent
    while ((root.session.header.delegationDepth ?? 0) > 0) {
      const parentId = root.session.header.parentSession
      const parent = parentId === undefined ? undefined : this.ctx.agents.get(parentId)
      if (parent === undefined || (parent.session.header.delegationDepth ?? 0) >= (root.session.header.delegationDepth ?? 0)) {
        throw new Error('The configured member’s live team root is unavailable.')
      }
      root = parent
    }
    return root
  }

  private checkLaunchCapacity(root: Agent, memberId: string, limit: number): void {
    const starting = new Set([...this.pending.values()].filter(entry => entry.root === root).map(entry => entry.snapshot))
    let count = [...starting].filter(snapshot => snapshot.member.id === memberId).length
    for (const child of this.ctx.agents.list()) {
      if (child.status !== 'running' && child.inbox.nextTurn.length === 0) continue
      const snapshot = this.snapshot(child)
      if (snapshot?.member.id === memberId && !starting.has(snapshot) && this.rootOf(child) === root) count++
    }
    if (count >= limit) {
      throw new Error(`Member "${memberId}" has reached its parallel launch limit (${limit}) in this team. Wait for an instance to finish before launching another.`)
    }
  }

  /** @param agent Exact caller. @param memberId Role id. @param task Task text. @param signal Pre-admission cancellation. @param contextMode Per-instance context policy. @returns Official instance identity. */
  async spawn(agent: Agent, memberId: string, task: string, signal: AbortSignal, contextMode: TeamContextMode = 'default'): Promise<{ id: SessionId; name: string; target: string; member: string; harness: string; model: string; delivery: 'official'; contextMode?: 'task-only' }> {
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
      const isolation = contextMode === 'task-only' ? { contextMode: 'task-only' as const } : {}
      if (contextMode === 'task-only') {
        const { provider, model } = taskOnlyRoute(member)
        this.requireTaskOnlyGuard()
        await this.ctx.llm.resolveModelInfo(provider, model, signal)
        signal.throwIfAborted()
      }
      if (member.harness !== 'dsh' && this.runtime.provider(member.harness) === undefined) throw new Error(`Harness is disabled or unavailable: ${member.harness}`)
      if (!supportsMemberPermission(member.harness, member.permissionMode)) {
        throw new Error('Select Automatic approval for this Kimi Code member in Team settings before launching it.')
      }
      const inherited = this.snapshot(agent)
      const snapshot: TeamMemberSnapshot = {
        schema: 'dsh.team-member.v1',
        member: contextMode === 'task-only' ? { ...member, instructions: '', permissionMode: 'read-only' } : structuredClone(member),
        ...isolation,
        allowSubagents: contextMode !== 'task-only' && team?.allowSubagents === true && (inherited?.allowSubagents ?? true),
        maxDepth: Math.min(this.limits.maxDepth, inherited?.maxDepth ?? this.limits.maxDepth),
      }
      const name = `${member.id}-${randomUUID().slice(0, 8)}`
      const root = this.rootOf(agent)
      this.checkLaunchCapacity(root, member.id, member.maxParallel ?? DEFAULT_MEMBER_MAX_PARALLEL)
      this.pending.set(agent, { root, snapshot })
      const prompt: { type: 'text'; text: string }[] = [{ type: 'text', text: memberTask(snapshot, task) }]
      const { subagents, teams } = officialMemberServices(this.ctx)
      const membership = teams?.tryMembership(agent)
      if (membership?.role === 'lead') {
        const result = await teams!.spawnTeammate(agent, { name, description: member.description, prompt, provider: TEAM_PROVIDER, context: 'fresh', signal })
        return { id: result.member.id, name: result.member.name, target: result.member.name, member: member.id, harness: member.harness, model: member.model, delivery: 'official', ...isolation }
      }
      const request = { parent: agent, prompt, maxDepth: snapshot.maxDepth }
      const activation = { provider: TEAM_PROVIDER, label: member.name, delivery: 'parent' as const, signal }
      const result = await subagents.startActivation(typeof subagents.rootOf === 'function'
        ? { ...activation, ...request, name }
        : { ...activation, request })
      return { id: result.childId, name: result.name ?? name, target: result.childId, member: member.id, harness: member.harness, model: member.model, delivery: 'official', ...isolation }
    } finally {
      const pending = this.pending.get(agent)?.snapshot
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
    const prepared = this.prepared.get(agent.id)
    let freshLaunch = prepared
    if (freshLaunch === undefined && newlyDelegated && isFederatedMember(agent.session)) {
      const pending = this.pending.get(parent)
      if (pending !== undefined && (pending.claimedBy === undefined || pending.claimedBy === agent.id)) {
        pending.claimedBy = agent.id
        freshLaunch = pending.snapshot
      }
    }
    const snapshot = freshLaunch ?? loggedMemberSnapshot(agent.session)
    if (snapshot === undefined) {
      if (isFederatedMember(agent.session)) throw new Error('Configured child has no recoverable launch snapshot.')
      return
    }
    this.prepared.delete(agent.id)
    this.snapshots.set(agent, snapshot)
    const member = snapshot.member
    if (snapshot.contextMode === 'task-only') {
      taskOnlyRoute(member)
      this.requireTaskOnlyGuard()
      if (freshLaunch !== undefined) applyMemberPermission(agent, 'read-only')
    } else if (freshLaunch !== undefined) applyMemberPermission(agent, freshLaunch.member.permissionMode)
    const provider = member.harness === 'dsh' ? member.provider! : `${TEAM_PROVIDER}:${agent.id}`
    if (member.harness !== 'dsh') {
      const adapter = new TeamHarnessAdapter(
        (options, emit, recordRequest) => this.runtime.runMemberTurn(agent, snapshot, options, emit, recordRequest),
        activity => this.runtime.observeMemberActivity(agent, activity),
      )
      agent.ctx.effect(() => agent.ctx.llm.registerAdapter([provider], adapter))
    }
    // Native Harnesses consume the snapshot's effort, not the DSH bridge's request controls.
    selectMemberModel(agent, {
      provider, model: member.model,
      ...(member.harness === 'dsh' && member.effort !== undefined ? { reasoningEffort: ReasoningEffortId(member.effort) } : {}),
    })
    if (snapshot.contextMode !== 'task-only') agent.ctx.inject(['systemPrompt'], scope => {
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
    signal.throwIfAborted()
    const page = { id, status: this.ctx.agents.get(id)?.status ?? 'unloaded', lastOutcome: terminal?.type === 'turn/end' ? terminal.data : null, cursor, nextCursor: end, hasMore: end < text.length, text: text.slice(cursor, end) }
    const memberSettlementId = readSettlement(caller, id, child.events)
    return { text: JSON.stringify(page), ...(memberSettlementId === undefined ? {} : { memberSettlementId }) }
  }
}
