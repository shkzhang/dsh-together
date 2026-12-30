/**
 * Behaviour tests for the Session-creation tool, driven by a fake Host
 * context: no real Session, Agent, profile, or user is touched.
 */
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SESSION_CREATE_POLICY,
  installSessionCreate,
  resolveSessionCreatePolicy,
  type SessionCreatePolicy,
  type SessionCreateConfig,
} from '../src/session-create.ts'
import type { HarnessId } from '../src/contracts.ts'
import type { FederatedHarnessRuntime } from '../src/runtime.ts'
import type { TogetherHostApi } from '../src/together-host-api.ts'

interface FakeSession {
  readonly id: string
  readonly header: { id: string; cwd?: string; origin?: string; parentSession?: string }
  readonly events: { type: string; data: unknown }[]
  append(type: string, data: unknown): void
}

interface FakeAgent {
  id: string
  session: FakeSession
  delivered: unknown[]
  followup(message: unknown): void
  model?: {
    current(): { provider: string; model: string; reasoningEffort?: string } | undefined
    select(value: { provider: string; model: string; reasoningEffort?: string }): void
  }
}

function createSession(id: string, cwd: string | undefined, origin?: string, parentSession?: string): FakeSession {
  const events: { type: string; data: unknown }[] = []
  return {
    id,
    header: { id, ...(cwd === undefined ? {} : { cwd }), ...(origin === undefined ? {} : { origin }), ...(parentSession === undefined ? {} : { parentSession }) },
    events,
    append(type, data) { events.push({ type, data }) },
  }
}

function createAgent(id: string, cwd: string | undefined, options: { origin?: string; parentSession?: string; model?: { provider: string; model: string; reasoningEffort?: string } } = {}): FakeAgent {
  const session = createSession(id, cwd, options.origin, options.parentSession)
  const delivered: unknown[] = []
  let selected = options.model
  const agent: FakeAgent = {
    id,
    session,
    delivered,
    followup(message) { delivered.push(message) },
    model: {
      current: () => selected === undefined ? undefined : { ...selected },
      select(value) { selected = { ...value } },
    },
  }
  return agent
}

interface FakeWorkspace { id: string; title?: string; path?: string; defaultEnvironmentId?: string; sessionIds?: string[] }

interface HostOptions {
  sender?: FakeAgent
  toolLookup?: () => unknown
  answer?: unknown
  askError?: unknown
  onAsk?: () => void
  workspaces?: FakeWorkspace[]
  environmentDirectories?: Record<string, string>
  workspaceOwner?: string
  registryGet?: boolean
  registryResolveBySession?: boolean
  presets?: boolean
  presetNames?: string[]
  currentPreset?: (session: unknown) => string | undefined
  delegation?: {
    canDelegate(agent: unknown): boolean
    recordCreation(sender: unknown, target: unknown, requestId: string): Promise<boolean>
    appendGrant(session: unknown, data: Record<string, unknown>): void
  }
  titles?: boolean
  agentPresets?: { presetForSession(session: unknown): string | null }
  host?: Partial<TogetherHostApi>
  llm?: {
    listProviders(): readonly { id: string; name?: string }[]
    isModelInCatalog(provider: string, model: string): Promise<boolean>
    resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<{ reasoning?: { efforts: readonly { id: string }[]; defaultEffort?: string } }>
  }
  onCreateError?: Error
  resolveError?: { message: string; code?: string }
  onSelect?: (agent: FakeAgent, selection: { harness: HarnessId; model?: string; effort?: string }) => void
  onFollowup?: (agent: FakeAgent) => void
  preservedDisposed?: boolean
}

function createHost(options: HostOptions = {}) {
  const sender = options.sender ?? createAgent('session-creator', '/work/alpha')
  const registrations: unknown[] = []
  const creates: { cwd?: string; workspaceId?: string; agentPreset?: string }[] = []
  const asked: { agent: unknown; questions: { detail: string }[] }[] = []
  const presetSets: { session: unknown; preset: string }[] = []
  const renames: { session: unknown; title: string }[] = []
  const selections: { agent: unknown; harness: HarnessId; args: unknown[] }[] = []
  const live = new Map<string, FakeAgent>([[String(sender.id), sender]])
  const newId = 'session-created'
  const answer = options.answer ?? { answers: [{ id: 'create-session', selected: ['允许创建'] }] }
  const mainDirectory = (workspace: FakeWorkspace): string | undefined => workspace.defaultEnvironmentId === undefined
    ? workspace.path
    : options.environmentDirectories?.[workspace.defaultEnvironmentId]
  const userQuestions = {
    async ask(request: { agent: unknown; questions: { detail: string }[] }) {
      asked.push(request)
      options.onAsk?.()
      if (options.askError !== undefined) throw options.askError
      return answer
    },
  }
  const ctx = {
    tools: {
      register(definition: unknown) {
        registrations.push(definition)
        return () => {
          const index = registrations.indexOf(definition)
          if (index !== -1) registrations.splice(index, 1)
        }
      },
      get: options.toolLookup ?? (() => undefined),
    },
    agents: { get: (id: string) => live.get(id) },
    get(name: string) {
      if (name === 'userQuestions') return userQuestions
      if (name === 'sessionController') return {
        async create(request: { cwd?: string; workspaceId?: string; agentPreset?: string }) {
          creates.push(request)
          if (options.onCreateError !== undefined) throw options.onCreateError
          if (request.cwd !== undefined && request.workspaceId !== undefined) throw new Error('cwd and workspaceId are mutually exclusive')
          const workspace = options.workspaces?.find(row => row.id === request.workspaceId)
          const cwd = request.workspaceId === undefined ? request.cwd : workspace === undefined ? undefined : mainDirectory(workspace)
          if (cwd === undefined) throw new Error('creation target has no directory')
          const created = createAgent(newId, cwd)
          const followup = created.followup
          created.followup = message => {
            options.onFollowup?.(created)
            followup(message)
          }
          live.set(newId, created)
          return { sessionId: newId }
        },
        async resolveAgent(id: string) {
          if (options.resolveError !== undefined) return { error: options.resolveError }
          const agent = live.get(id)
          return agent === undefined ? { error: { message: 'missing', code: 'session/not-found' } } : { agent }
        },
      }
      if (name === 'agents') return { get: (id: string) => live.get(id) }
      if (name === 'workspaceRegistry') return options.workspaces === undefined ? undefined : {
        list: () => options.workspaces,
        ...options.registryGet === false ? {} : { get: (id: string) => options.workspaces?.find(row => row.id === id) },
        ...options.registryResolveBySession === false ? {} : {
          resolveBySession: (sessionId: string) => sessionId === sender.session.id
            ? options.workspaces?.find(row => row.id === options.workspaceOwner)
            : undefined,
        },
        ...options.environmentDirectories === undefined ? {} : {
          environments: { mainDirectory(environmentId: string) {
            const directory = options.environmentDirectories?.[environmentId]
            if (directory === undefined) throw new Error(`unknown environment: ${environmentId}`)
            return directory
          } },
        },
      }
      if (name === 'permissionPresets') return options.presets !== true ? undefined : {
        names: options.presetNames ?? ['workspace-write', 'auto-approve'],
        current: options.currentPreset ?? (() => 'workspace-write'),
        set(session: unknown, preset: string) { presetSets.push({ session, preset }) },
      }
      if (name === 'sessionTitle') return options.titles !== true ? undefined : { rename(session: unknown, title: string) { renames.push({ session, title }); return { title } } }
      if (name === 'agentPresets') return options.agentPresets ?? { presetForSession: () => 'standard' }
      if (name === 'fullAuthorityDelegation') return options.delegation
      if (name === 'togetherHost') return options.host as TogetherHostApi | undefined
      if (name === 'llm') return options.llm
      return undefined
    },
    logger: { warn() {} },
  }
  const ephemeral = new WeakSet<FakeSession>()
  const rememberedEfforts: string[] = []
  const runtime = {
    registerAlwaysSharedTools: vi.fn(() => () => {}),
    async withEphemeralEffort<T>(session: FakeSession, select: () => Promise<T>) {
      ephemeral.add(session)
      try { return await select() } finally { ephemeral.delete(session) }
    },
    async select(agent: FakeAgent, harness: HarnessId, mode: string, model?: string, resetModel?: boolean, effort?: string) {
      const selected = { harness, mode, ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) }
      selections.push({ agent, harness, args: [agent, harness, mode, model, resetModel, effort] })
      options.onSelect?.(agent, selected)
      if (selected.effort && !ephemeral.has(agent.session)) rememberedEfforts.push(selected.effort)
      return { selected }
    },
  }
  return { ctx: ctx as unknown as Context, registrations, creates, asked, presetSets, renames, selections, rememberedEfforts, live, sender, runtime: runtime as unknown as FederatedHarnessRuntime }
}

function install(config: SessionCreateConfig | undefined, options: HostOptions = {}) {
  const host = createHost(options)
  const policy: SessionCreatePolicy = resolveSessionCreatePolicy(config)
  const dispose = installSessionCreate(host.ctx, host.runtime, policy)
  const [tool] = host.registrations as [{
    name: string
    parameters: { required: string[]; properties: Record<string, unknown>; additionalProperties: boolean }
    output: { schema: { properties: Record<string, unknown>; required: string[] }; render(args: unknown, value: unknown): { text: string }[] }
    execute(args: unknown, exec: { agent?: FakeAgent; signal: AbortSignal }): Promise<Record<string, unknown>>
  }]
  const run = (args: unknown, exec: { agent?: FakeAgent; signal?: AbortSignal } = {}) => tool!.execute(args, {
    agent: host.sender,
    signal: new AbortController().signal,
    ...exec,
  })
  return { ...host, tool: tool!, run, dispose }
}

function externalHost(overrides: Partial<TogetherHostApi> = {}): Partial<TogetherHostApi> {
  return {
    listLocalHarnesses: async () => ['dsh', 'codex', 'claude'],
    isHarnessAvailable: (harness: HarnessId) => harness === 'dsh' || harness === 'codex' || harness === 'claude',
    isModelAvailable: (_harness: HarnessId, _modelId: string) => true,
    restoreExternalCatalog: async () => {},
    getExternalModels: (harness: HarnessId) => harness === 'codex'
      ? { defaultModel: 'gpt-6.1-sol', name: 'Codex', models: [
          { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], defaultReasoningEffort: 'low' },
          { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }, { id: 'max', name: 'max' }] },
        ] }
      : harness === 'claude'
        ? { models: [{ id: 'opus', name: 'Opus', reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }, { id: 'xhigh', name: 'xhigh' }, { id: 'max', name: 'max' }] }] }
        : undefined,
    ...overrides,
  }
}

function llmStub(): NonNullable<HostOptions['llm']> {
  return {
    listProviders: () => [{ id: 'deepseek-flash-1017', name: 'my-api-platform' }, { id: 'openai', name: 'OpenAI' }],
    async isModelInCatalog(provider, model) {
      return (provider === 'deepseek-flash-1017' && (model === 'deepseek-v4.1-flash-1214' || model === 'shared-model'))
        || (provider === 'openai' && (model === 'shared-model' || model === 'gpt-6.1-sol'))
    },
    async resolveModelInfo(provider, model) {
      if (provider === 'deepseek-flash-1017' && model === 'deepseek-v4.1-flash-1214') {
        return { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'xhigh' }, { id: 'max' }], defaultEffort: 'high' } }
      }
      return { reasoning: { efforts: [] } }
    },
  }
}

describe('session-creation tool registration', () => {
  it('registers one tool with the documented name and parameters', () => {
    const { tool, dispose } = install(undefined)
    expect(tool.name).toBe('create_session')
    expect(tool.parameters.required).toEqual(['task'])
    expect(Object.keys(tool.parameters.properties).sort()).toEqual([
      'agentPreset', 'cwd', 'harness', 'model', 'permissionPreset', 'provider', 'reasoningEffort', 'requestId', 'task', 'title', 'workspaceId',
    ])
    expect(tool.parameters.additionalProperties).toBe(false)
    expect(tool.output.schema.properties.workspaceId).toEqual({ type: 'string' })
    expect(tool.output.schema.required).not.toContain('workspaceId')
    expect(DEFAULT_SESSION_CREATE_POLICY.requireUserAuthorization).toBe(true)
    dispose()
  })

  it('is not registered when disabled', () => {
    const host = createHost()
    installSessionCreate(host.ctx, host.runtime, resolveSessionCreatePolicy({ enabled: false }))
    expect(host.registrations).toHaveLength(0)
    expect(host.runtime.registerAlwaysSharedTools).not.toHaveBeenCalled()
  })

  it('leaves an existing create_session owner untouched instead of registering twice', () => {
    const host = createHost({ toolLookup: () => ({ name: 'create_session' }) })
    expect(() => installSessionCreate(host.ctx, host.runtime, resolveSessionCreatePolicy())).not.toThrow()
    expect(host.registrations).toHaveLength(0)
    expect(host.runtime.registerAlwaysSharedTools).not.toHaveBeenCalled()
  })

  it('removes the tool if sharing registration fails', () => {
    const host = createHost()
    vi.mocked(host.runtime.registerAlwaysSharedTools).mockImplementationOnce(() => { throw new Error('sharing failed') })
    expect(() => installSessionCreate(host.ctx, host.runtime, resolveSessionCreatePolicy())).toThrow('sharing failed')
    expect(host.registrations).toHaveLength(0)
  })

  it('registers before the root is mounted without swallowing unrelated lookup failures', () => {
    const error = new Error('registry lookup failed')
    const host = createHost({ toolLookup() { throw error } })
    const register = () => installSessionCreate(host.ctx, host.runtime, resolveSessionCreatePolicy())
    expect(register).toThrow(error)
    error.name = 'ToolRegistryUnavailableError'
    register()
    expect(host.registrations).toHaveLength(1)
  })

  it('resolves defaults for an empty configuration', () => {
    expect(resolveSessionCreatePolicy()).toEqual({
      enabled: true, requireUserAuthorization: true, allowSubagentSenders: false, inheritPermissionPreset: true, maxTaskChars: 24_000,
    })
    expect(resolveSessionCreatePolicy({ maxTaskChars: 0 }).maxTaskChars).toBe(24_000)
  })
})

describe('authorization and delivery', () => {
  it('asks the user first, then creates the Session and delivers the first task', async () => {
    const { run, asked, creates, sender, live } = install(undefined, { presets: true })
    const value = await run({ task: '按 teamwork 流程实施意图改动' })

    expect(asked).toHaveLength(1)
    const request = asked[0]!
    expect(request.agent).toBe(sender)
    expect(request.questions).toHaveLength(1)
    const question = request.questions[0]! as unknown as {
      id: string
      detail: string
      options: { label: string }[]
      intent: { kind: string; approve: string; reject: string }
    }
    expect(question.id).toBe('create-session')
    expect(question.intent).toEqual({ kind: 'approval', approve: '允许创建', reject: '拒绝' })
    expect(question.options.map(option => option.label)).toEqual(['允许创建', '拒绝'])
    expect(question.detail).toContain('session-creator')
    expect(question.detail).toContain('按 teamwork 流程实施意图改动')
    expect(question.detail).toContain('新会话 Harness：使用 Host 默认设置')

    expect(creates).toHaveLength(1)
    expect(creates[0]).toEqual({ cwd: '/work/alpha', agentPreset: 'standard' })

    expect(value.sessionId).toBe('session-created')
    expect(value.created).toBe(true)
    expect(value.cwd).toBe('/work/alpha')
    expect(value.duplicate).toBe(false)
    expect(String(value.requestId)).toMatch(/^xsc-/u)
    expect(value.permissionPreset).toBe('workspace-write')
    expect(value.harness).toBeUndefined()

    const target = live.get('session-created')!
    expect(target.delivered).toHaveLength(1)
    const message = target.delivered[0]! as {
      role: string
      content: { text: string }[]
      source: { kind: string; form: string; senderSessionId: string; targetSessionId: string; requestId: string }
      id: string
    }
    expect(message.role).toBe('user')
    expect(message.source).toEqual({
      kind: 'session-create', form: 'relay', senderSessionId: 'session-creator', targetSessionId: 'session-created', requestId: value.requestId,
    })
    expect(message.content[0]!.text).toMatch(/^\[新建会话任务\]\nfrom: session-creator\n/u)
    expect(message.content[0]!.text).toMatch(/按 teamwork 流程实施意图改动$/u)
    expect(value.messageId).toBe(message.id)
  })

  it('a refused authorization creates nothing', async () => {
    const { run, creates, asked } = install(undefined, { answer: { answers: [{ id: 'create-session', selected: ['拒绝'] }] } })
    await expect(run({ task: 'do something' })).rejects.toThrow(/did not authorize/u)
    expect(asked).toHaveLength(1)
    expect(creates).toHaveLength(0)
  })

  it('a skipped authorization creates nothing', async () => {
    const { run, creates } = install(undefined, { answer: { answers: [{ id: 'create-session', selected: [] }] } })
    await expect(run({ task: 'do something' })).rejects.toThrow(/did not authorize/u)
    expect(creates).toHaveLength(0)
  })

  it('a missing answerer fails closed and creates nothing', async () => {
    const { run, creates } = install(undefined, { askError: Object.assign(new Error('no user-questions answerer accepted the request'), { code: 'NO_PROVIDER' }) })
    await expect(run({ task: 'do something' })).rejects.toThrow(/explicit authorization/u)
    expect(creates).toHaveLength(0)
  })

  it('subagent senders are refused by default and can be enabled', async () => {
    const subagent = createAgent('session-child', '/work/alpha', { origin: 'subagent' })
    const blocked = install(undefined, { sender: subagent })
    await expect(blocked.run({ task: 'do something' })).rejects.toThrow(/root-Session capability/u)
    expect(blocked.creates).toHaveLength(0)

    const allowed = install({ requireUserAuthorization: true, allowSubagentSenders: true }, { sender: subagent })
    await allowed.run({ task: 'do something' })
    expect(allowed.creates).toHaveLength(1)
  })

  it('empty and overlong task text are rejected before any question', async () => {
    const empty = install()
    await expect(empty.run({ task: '   ' })).rejects.toThrow(/non-whitespace text/u)
    expect(empty.asked).toHaveLength(0)
    expect(empty.creates).toHaveLength(0)

    const long = install({ maxTaskChars: 10 })
    await expect(long.run({ task: 'x'.repeat(11) })).rejects.toThrow(/exceeds the 10-character limit/u)
    expect(long.asked).toHaveLength(0)
  })

  it('an explicit legacy directory selects its registered workspace', async () => {
    const workspaces = [{ id: 'workspace-alpha', path: '/work/alpha' }, { id: 'workspace-beta', path: '/work/beta' }]
    const { run, creates } = install(undefined, { workspaces })
    await run({ task: 'do something', cwd: '/work/alpha' })
    expect(creates[0]).toEqual({ workspaceId: 'workspace-alpha', agentPreset: 'standard' })
  })

  it('an unregistered cwd is rejected and a registered one is accepted', async () => {
    const workspaces = [{ id: 'workspace-alpha', path: '/work/alpha' }, { id: 'workspace-beta', path: '/work/beta' }]
    const { run, creates, asked } = install(undefined, { workspaces })
    await expect(run({ task: 'do something', cwd: '/work/elsewhere' })).rejects.toThrow(/registered workspace path/u)
    expect(asked).toHaveLength(0)
    const value = await run({ task: 'do something', cwd: '/work/beta' })
    expect(creates[0]!.workspaceId).toBe('workspace-beta')
    expect(value.cwd).toBe('/work/beta')
  })

  it('an explicit permission preset wins over the inherited one', async () => {
    const { run, presetSets } = install(undefined, { presets: true, presetNames: ['read-only', 'workspace-write'] })
    const value = await run({ task: 'do something', permissionPreset: 'read-only' })
    expect(value.permissionPreset).toBe('read-only')
    expect(presetSets).toEqual([{ session: expect.anything(), preset: 'read-only' }])
  })

  it.each([
    { inheritPermissionPreset: true, presets: false },
    { inheritPermissionPreset: false, presets: true },
  ])('refuses an explicit preset it cannot apply: %j', async ({ inheritPermissionPreset, presets }) => {
    const { run, asked, creates } = install({ inheritPermissionPreset }, { presets, presetNames: ['read-only'] })
    await expect(run({ task: 'x', permissionPreset: 'read-only' })).rejects.toThrow(/permission preset/u)
    expect(asked).toHaveLength(0)
    expect(creates).toHaveLength(0)
    expect(await run({ task: 'x' })).not.toHaveProperty('permissionPreset')
  })

  it('does not claim user approval when the profile disables the prompt', async () => {
    const { run, asked, live } = install({ requireUserAuthorization: false })
    await run({ task: 'x' })
    expect(asked).toHaveLength(0)
    expect(live.get('session-created')!.delivered).toMatchObject([{ content: [{ text: expect.not.stringContaining('用户已在创建时明确授权') }] }])
  })

  it('fails before approval if the inherited permission cannot be read', async () => {
    const { run, asked, creates } = install(undefined, { presets: true, currentPreset() { throw new Error('preset unavailable') } })
    await expect(run({ task: 'x' })).rejects.toThrow(/preset unavailable/u)
    expect(asked).toHaveLength(0)
    expect(creates).toHaveLength(0)
  })

  it.each(['revoked', 'audit failed'])('stops full-authority delegation when %s', async failure => {
    let allowed = true
    const { run, creates, live, presetSets } = install(undefined, {
      presets: true, presetNames: ['full-authority'], currentPreset: () => 'full-authority',
      onAsk() { if (failure === 'revoked') allowed = false },
      delegation: { canDelegate: () => allowed, recordCreation: async () => false, appendGrant() {} },
    })
    await expect(run({ task: 'x' })).rejects.toThrow(failure === 'revoked' ? /delegable/u : /audited/u)
    expect(creates).toHaveLength(failure === 'revoked' ? 0 : 1)
    expect(presetSets).toHaveLength(0)
    expect(live.get('session-created')?.delivered ?? []).toHaveLength(0)
  })

  it('full-authority inheritance requires a recorded grant and states its scope on the card', async () => {
    const full = 'full-authority'
    const options: HostOptions = {
      presets: true, presetNames: [full, 'workspace-write'], currentPreset: () => full,
      delegation: {
        canDelegate: () => true,
        recordCreation: async () => true,
        appendGrant(session, data) {
          (session as FakeSession).events.push({ type: 'plugin:full-authority/grant', data, ignorable: true } as never)
        },
      },
    }
    const valid = install(undefined, options)
    const value = await valid.run({ task: 'check the report' })
    expect(valid.asked[0]!.questions[0]!.detail).toContain('新会话权限档：full-authority')
    expect(valid.asked[0]!.questions[0]!.detail).toContain('创建后若需撤销')
    expect(value.permissionPreset).toBe(full)
    const target = valid.live.get('session-created')!
    const grants = target.session.events.filter(event => event.type === 'plugin:full-authority/grant')
    expect(grants).toHaveLength(1)
    expect(grants[0]!.data).toMatchObject({ preset: full, parentSessionId: 'session-creator', requestId: value.requestId, via: 'create_session' })

    const denied = install(undefined, { ...options, delegation: { ...options.delegation!, canDelegate: () => false } })
    await expect(denied.run({ task: 'check the report' })).rejects.toThrow(/delegable full-authority grant/u)
    expect(denied.asked).toHaveLength(0)
    expect(denied.creates).toHaveLength(0)
  })

  it('writes the requested title when the title service is available', async () => {
    const { run, renames, live } = install(undefined, { titles: true })
    const value = await run({ task: 'do something', title: '待命会话' })
    expect(value.title).toBe('待命会话')
    expect(renames).toHaveLength(1)
    expect(renames[0]!.title).toBe('待命会话')
    expect(live.get('session-created')!.delivered).toHaveLength(1)
  })

  it('renders the Harness selection in the tool result when one was applied', async () => {
    const { tool } = install()
    const blocks = tool.output.render({}, {
      created: true, sessionId: 'session-x', cwd: '/work/alpha', messageId: 'm1', requestId: 'r1', duplicate: false,
      harness: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high', workspaceId: 'workspace-alpha',
    })
    expect(blocks[0]!.text).toContain('session-x')
    expect(blocks[0]!.text).toContain('on codex/gpt-6.1-sol (effort high)')
    expect(blocks[0]!.text).toContain('workspace workspace-alpha')
  })
})

describe('workspace membership without resolveBySession (DSH 0.3)', () => {
  it('inherits the registered owner, not the first workspace with the same directory', async () => {
    const { run, creates, asked } = install(undefined, {
      registryResolveBySession: false,
      workspaces: [
        { id: 'other', path: '/work/alpha', sessionIds: ['other-session'] },
        { id: 'owner', path: '/work/alpha', sessionIds: ['session-creator'] },
      ],
    })
    expect(await run({ task: 'x' })).toMatchObject({ cwd: '/work/alpha', workspaceId: 'owner' })
    expect(creates).toEqual([{ workspaceId: 'owner', agentPreset: 'standard' }])
    expect(asked[0]!.questions[0]!.detail).toContain('目标工作区：owner')
  })

  it('checks membership again after approval even when the directory stays the same', async () => {
    const sessionIds = ['session-creator']
    const { run, creates } = install(undefined, {
      registryResolveBySession: false, workspaces: [{ id: 'owner', path: '/work/alpha', sessionIds }],
      onAsk() { sessionIds.pop() },
    })
    await expect(run({ task: 'x' })).rejects.toThrow(/target changed/u)
    expect(creates).toHaveLength(0)
  })
})

describe('0.4 workspace ownership', () => {
  const workspaces = [
    { id: 'workspace-other-alpha', defaultEnvironmentId: 'environment-alpha' },
    { id: 'workspace-alpha', defaultEnvironmentId: 'environment-alpha' },
    { id: 'workspace-beta', defaultEnvironmentId: 'environment-beta' },
  ]
  const environmentDirectories = { 'environment-alpha': '/work/alpha', 'environment-beta': '/work/beta' }

  it.each([undefined, '/work/alpha'])('inherits the caller owner for cwd=%s, despite another workspace in the same directory', async cwd => {
    const { run, creates, live } = install(undefined, { workspaces, environmentDirectories, workspaceOwner: 'workspace-alpha' })
    const value = await run({ task: 'do something', ...cwd === undefined ? {} : { cwd } })
    expect(creates).toEqual([{ workspaceId: 'workspace-alpha', agentPreset: 'standard' }])
    expect(live.get('session-created')!.session.header.cwd).toBe('/work/alpha')
    expect(value.cwd).toBe('/work/alpha')
  })

  it.each([undefined, '/work/alpha'])('keeps an unowned caller at cwd=%s without binding another workspace', async cwd => {
    const { run, creates, live } = install(undefined, { workspaces, environmentDirectories })
    const value = await run({ task: 'do something', ...cwd === undefined ? {} : { cwd } })
    expect(creates).toEqual([{ cwd: '/work/alpha', agentPreset: 'standard' }])
    expect(live.get('session-created')!.session.header.cwd).toBe('/work/alpha')
    expect(value.cwd).toBe('/work/alpha')
  })

  it('keeps an explicit caller cwd outside its owner main directory independent', async () => {
    const { run, creates, live } = install(undefined, {
      sender: createAgent('session-creator', '/work/beta'), workspaces, environmentDirectories, workspaceOwner: 'workspace-alpha',
    })
    const value = await run({ task: 'do something', cwd: '/work/beta' })
    expect(creates).toEqual([{ cwd: '/work/beta', agentPreset: 'standard' }])
    expect(live.get('session-created')!.session.header.cwd).toBe('/work/beta')
    expect(value.cwd).toBe('/work/beta')
  })

  it('uses the only registered workspace for an explicit other directory', async () => {
    const { run, creates, live } = install(undefined, { workspaces, environmentDirectories, workspaceOwner: 'workspace-alpha' })
    const value = await run({ task: 'do something', cwd: '/work/beta' })
    expect(creates).toEqual([{ workspaceId: 'workspace-beta', agentPreset: 'standard' }])
    expect(live.get('session-created')!.session.header.cwd).toBe('/work/beta')
    expect(value.cwd).toBe('/work/beta')
  })

  it('rejects an ambiguous other directory before asking or creating', async () => {
    const { run, creates, asked } = install(undefined, {
      sender: createAgent('session-creator', '/work/beta'), workspaces, environmentDirectories, workspaceOwner: 'workspace-beta',
    })
    await expect(run({ task: 'do something', cwd: '/work/alpha' })).rejects.toThrow(/multiple registered workspaces/u)
    expect(asked).toHaveLength(0)
    expect(creates).toHaveLength(0)
  })

  it('rejects an unregistered other directory before asking or creating', async () => {
    const { run, creates, asked } = install(undefined, { workspaces, environmentDirectories, workspaceOwner: 'workspace-alpha' })
    await expect(run({ task: 'do something', cwd: '/work/elsewhere' })).rejects.toThrow(/registered workspace path/u)
    expect(asked).toHaveLength(0)
    expect(creates).toHaveLength(0)
  })
})

describe('workspace identity targets', () => {
  const workspaces = [
    { id: 'alpha', title: 'Alpha Project', defaultEnvironmentId: 'env-alpha' },
    { id: 'alpha-other', title: 'Other Project', defaultEnvironmentId: 'env-alpha' },
    { id: 'beta', title: 'Beta Project', defaultEnvironmentId: 'env-beta' },
  ]
  const environmentDirectories = { 'env-alpha': '/work/alpha', 'env-beta': '/work/beta' }

  it('defaults to the owner main directory when the caller is in a worktree', async () => {
    const { run, creates, asked, live } = install(undefined, {
      sender: createAgent('session-creator', '/work/alpha-worktree'),
      workspaces, environmentDirectories, workspaceOwner: 'alpha',
    })
    const value = await run({ task: 'x' })
    expect(creates).toEqual([{ workspaceId: 'alpha', agentPreset: 'standard' }])
    expect(value).toMatchObject({ cwd: '/work/alpha', workspaceId: 'alpha' })
    expect(asked[0]!.questions[0]!.detail).toContain('目标工作区：Alpha Project / alpha')
    expect(asked[0]!.questions[0]!.detail).toContain('工作目录：/work/alpha\n')
    expect(asked[0]!.questions[0]!.detail).not.toContain('/work/alpha-worktree')
    expect(live.get('session-created')!.session.header.cwd).toBe(value.cwd)
    expect(live.get('session-created')!.delivered).toHaveLength(1)
  })

  it('preserves an explicitly requested worktree cwd as an independent target', async () => {
    const { run, creates, asked } = install(undefined, {
      sender: createAgent('session-creator', '/work/alpha-worktree'),
      workspaces, environmentDirectories, workspaceOwner: 'alpha',
    })
    const value = await run({ task: 'x', cwd: '/work/alpha-worktree' })
    expect(creates).toEqual([{ cwd: '/work/alpha-worktree', agentPreset: 'standard' }])
    expect(value.cwd).toBe('/work/alpha-worktree')
    expect(value.workspaceId).toBeUndefined()
    expect(asked[0]!.questions[0]!.detail).toContain('目标：独立目录（无工作区归属）')
  })

  it.each([true, false])('resolves explicit ids through registry.get=%s, including cross-project and shared directories', async registryGet => {
    for (const workspaceId of ['beta', 'alpha-other']) {
      const { run, creates, asked, live } = install(undefined, {
        workspaces, environmentDirectories, workspaceOwner: 'alpha', registryGet,
      })
      const value = await run({ task: 'x', workspaceId: ` ${workspaceId} ` })
      const expectedCwd = workspaceId === 'beta' ? '/work/beta' : '/work/alpha'
      expect(creates).toEqual([{ workspaceId, agentPreset: 'standard' }])
      expect(value).toMatchObject({ cwd: expectedCwd, workspaceId })
      expect(asked[0]!.questions[0]!.detail).toContain(` / ${workspaceId}\n`)
      expect(asked[0]!.questions[0]!.detail).toContain(`工作目录：${expectedCwd}\n`)
      expect(live.get('session-created')!.session.header.cwd).toBe(expectedCwd)
    }
  })

  it.each([undefined, 'beta'])('does not require caller cwd for a known workspace target: %s', async workspaceId => {
    const { run, creates } = install(undefined, {
      sender: createAgent('session-creator', undefined), workspaces, environmentDirectories, workspaceOwner: 'alpha',
    })
    const value = await run({ task: 'x', ...workspaceId === undefined ? {} : { workspaceId } })
    expect(creates[0]!.workspaceId).toBe(workspaceId ?? 'alpha')
    expect(value.cwd).toBe(workspaceId === 'beta' ? '/work/beta' : '/work/alpha')
  })

  it.each([true, false])('keeps unowned callers independent with resolveBySession=%s', async registryResolveBySession => {
    const { run, creates, asked } = install(undefined, {
      registryResolveBySession,
      workspaces: [{ id: 'legacy', path: '/work/alpha', sessionIds: registryResolveBySession ? ['session-creator'] : [] }],
    })
    const value = await run({ task: 'x' })
    expect(creates).toEqual([{ cwd: '/work/alpha', agentPreset: 'standard' }])
    expect(value.workspaceId).toBeUndefined()
    expect(asked[0]!.questions[0]!.detail).toContain('目标：独立目录（无工作区归属）')
  })

  it.each([undefined, 'legacy'])('supports legacy row.path for owner and explicit id: %s', async workspaceId => {
    const { run, creates, asked } = install(undefined, {
      sender: createAgent('session-creator', '/work/tree'),
      workspaces: [{ id: 'legacy', path: '/work/alpha' }], workspaceOwner: 'legacy',
    })
    const value = await run({ task: 'x', ...workspaceId === undefined ? {} : { workspaceId } })
    expect(creates).toEqual([{ workspaceId: 'legacy', agentPreset: 'standard' }])
    expect(value).toMatchObject({ cwd: '/work/alpha', workspaceId: 'legacy' })
    expect(asked[0]!.questions[0]!.detail).toContain('目标工作区：legacy\n')
  })

  it.each([
    { workspaceId: '' }, { workspaceId: '  ' }, { workspaceId: 'unknown' },
    { workspaceId: 'alpha', cwd: '/work/alpha' },
    { workspaceId: 'alpha', cwd: '/work/beta' },
  ])('rejects invalid or conflicting targets before asking or creating: %j', async args => {
    const { run, creates, asked } = install(undefined, { workspaces, environmentDirectories })
    await expect(run({ task: 'x', ...args })).rejects.toThrow(/workspaceId/u)
    expect(asked).toHaveLength(0)
    expect(creates).toHaveLength(0)
  })

  it.each(['missing', 'throwing', 'unknown'] as const)('rejects an explicit id when registry lookup is %s', async mode => {
    const host = install(undefined, { workspaces, environmentDirectories })
    const original = host.ctx.get.bind(host.ctx)
    host.ctx.get = ((name: string) => name !== 'workspaceRegistry' ? original(name) : mode === 'missing' ? undefined : {
      get() {
        if (mode === 'throwing') throw new Error('lookup unavailable')
        return undefined
      },
      list: () => workspaces,
    }) as typeof host.ctx.get
    await expect(host.run({ task: 'x', workspaceId: 'alpha' })).rejects.toThrow(/could not confirm workspaceId/u)
    expect(host.asked).toHaveLength(0)
    expect(host.creates).toHaveLength(0)
  })

  it.each([undefined, 'alpha'])('rejects a known workspace with an unavailable main directory before asking: %s', async workspaceId => {
    const { run, creates, asked } = install(undefined, {
      workspaces, environmentDirectories: {}, workspaceOwner: 'alpha',
    })
    await expect(run({ task: 'x', ...workspaceId === undefined ? {} : { workspaceId } }))
      .rejects.toThrow(/could not resolve the main directory/u)
    expect(asked).toHaveLength(0)
    expect(creates).toHaveLength(0)
  })

  it('rejects a legacy workspace with no main directory before asking or creating', async () => {
    const { run, creates, asked } = install(undefined, { workspaces: [{ id: 'legacy' }], workspaceOwner: 'legacy' })
    await expect(run({ task: 'x' })).rejects.toThrow(/could not resolve the main directory/u)
    expect(asked).toHaveLength(0)
    expect(creates).toHaveLength(0)
  })
})

describe('target revalidation after authorization', () => {
  it.each(['default', 'workspaceId', 'cwd'] as const)('rejects a changed main directory for %s before creating or delivering', async mode => {
    const environmentDirectories = { 'env-alpha': '/work/alpha' }
    const host = install(undefined, {
      sender: createAgent('session-creator', '/work/tree'),
      workspaces: [{ id: 'alpha', defaultEnvironmentId: 'env-alpha' }],
      environmentDirectories, workspaceOwner: 'alpha',
      onAsk() { environmentDirectories['env-alpha'] = '/work/changed' },
    })
    await expect(host.run({ task: 'x', ...mode === 'workspaceId' ? { workspaceId: 'alpha' } : mode === 'cwd' ? { cwd: '/work/alpha' } : {} }))
      .rejects.toThrow(/target (changed|is unavailable) after authorization; nothing was created/u)
    expect(host.asked[0]!.questions[0]!.detail).toContain('工作目录：/work/alpha\n')
    expect(host.creates).toHaveLength(0)
    expect(host.selections).toHaveLength(0)
    expect(host.live.has('session-created')).toBe(false)
  })

  it('rejects an owner identity change even when both workspaces share the directory', async () => {
    const options: HostOptions = {
      workspaces: [{ id: 'alpha', path: '/work/alpha' }, { id: 'other', path: '/work/alpha' }],
      workspaceOwner: 'alpha',
      onAsk() { options.workspaceOwner = 'other' },
    }
    const host = install(undefined, options)
    await expect(host.run({ task: 'x' })).rejects.toThrow(/target changed after authorization; nothing was created/u)
    expect(host.asked[0]!.questions[0]!.detail).toContain('目标工作区：alpha\n')
    expect(host.creates).toHaveLength(0)
    expect(host.live.has('session-created')).toBe(false)
  })

  it.each([undefined, 'alpha'])('snapshots a live default environment getter for target %s', async workspaceId => {
    let environmentId = 'env-alpha'
    const host = install(undefined, {
      workspaces: [{ id: 'alpha', get defaultEnvironmentId() { return environmentId } }],
      environmentDirectories: { 'env-alpha': '/work/alpha', 'env-other': '/work/alpha' },
      workspaceOwner: 'alpha',
      onAsk() { environmentId = 'env-other' },
    })
    await expect(host.run({ task: 'x', ...workspaceId === undefined ? {} : { workspaceId } }))
      .rejects.toThrow(/target changed after authorization; nothing was created/u)
    expect(host.asked).toHaveLength(1)
    expect(host.creates).toHaveLength(0)
    expect(host.live.has('session-created')).toBe(false)
  })

  it('rejects an unavailable main directory after authorization', async () => {
    const environmentDirectories: Record<string, string> = { 'env-alpha': '/work/alpha' }
    const host = install(undefined, {
      workspaces: [{ id: 'alpha', defaultEnvironmentId: 'env-alpha' }], environmentDirectories,
      onAsk() { delete environmentDirectories['env-alpha'] },
    })
    await expect(host.run({ task: 'x', workspaceId: 'alpha' }))
      .rejects.toThrow(/target is unavailable after authorization; nothing was created/u)
    expect(host.asked).toHaveLength(1)
    expect(host.creates).toHaveLength(0)
  })

  it('requires fresh authorization on a same-key retry after a target change', async () => {
    const environmentDirectories = { 'env-alpha': '/work/alpha' }
    let questions = 0
    const host = install(undefined, {
      workspaces: [{ id: 'alpha', defaultEnvironmentId: 'env-alpha' }], environmentDirectories,
      onAsk() { if (++questions === 1) environmentDirectories['env-alpha'] = '/work/changed' },
    })
    const args = { task: 'x', workspaceId: 'alpha', requestId: 'target-retry' }
    await expect(host.run(args)).rejects.toThrow(/target changed after authorization/u)
    expect(host.creates).toHaveLength(0)
    expect(await host.run(args)).toMatchObject({ cwd: '/work/changed', workspaceId: 'alpha', duplicate: false })
    expect(host.asked).toHaveLength(2)
    expect(host.creates).toHaveLength(1)
    expect(host.live.get('session-created')!.delivered).toHaveLength(1)
  })
})

describe.each(['legacy', '0.4'] as const)('%s workspace and first-turn selection', version => {
  it.each(['dsh', 'codex'] as const)('applies the %s model and effort before delivering in the target workspace', async harness => {
    const workspaces = version === 'legacy'
      ? [{ id: 'workspace-beta', path: '/work/beta' }]
      : [{ id: 'workspace-beta', defaultEnvironmentId: 'environment-beta' }]
    let selected = false
    let delivered = false
    const model = harness === 'dsh' ? 'deepseek-v4.1-flash-1214' : 'gpt-6.1-sol'
    const { run, creates, live } = install(undefined, {
      workspaces,
      ...version === 'legacy' ? {} : { environmentDirectories: { 'environment-beta': '/work/beta' } },
      host: externalHost(), llm: llmStub(),
      onSelect(agent, selection) {
        expect(agent.session.header.cwd).toBe('/work/beta')
        expect(agent.delivered).toHaveLength(0)
        expect(selection).toMatchObject(harness === 'codex' ? { harness, model, effort: 'high' } : { harness })
        selected = true
      },
      onFollowup(agent) {
        expect(selected).toBe(true)
        expect(agent.session.header.cwd).toBe('/work/beta')
        if (harness === 'dsh') expect(agent.model!.current()).toEqual({ provider: 'deepseek-flash-1017', model, reasoningEffort: 'high' })
        delivered = true
      },
    })
    const value = await run({ task: 'do something', cwd: '/work/beta', harness, model, reasoningEffort: 'high' })
    expect(creates).toEqual([{ workspaceId: 'workspace-beta', agentPreset: 'standard' }])
    expect(delivered).toBe(true)
    expect(live.get('session-created')!.delivered).toHaveLength(1)
    expect(value).toMatchObject({ cwd: '/work/beta', harness, model, reasoningEffort: 'high' })
  })
})

describe('Harness and model selection', () => {
  const model = 'gpt-5.6-luna'
  const host = externalHost({
    getExternalModels: () => ({ models: [{ id: model, name: model, reasoningEfforts: [{ id: 'high', name: 'high' }] }] }),
  })
  it.each([{ effort: 'low' }, { effort: undefined }, { harness: 'claude' }, { model: 'other' }])(
    'withholds the task when the external selection changes: %j', async readback => {
      const { run, live, creates, rememberedEfforts } = install(undefined, {
        host, onSelect(_agent, selected) { Object.assign(selected, readback) },
      })
      const request = { task: 'x', harness: 'codex', model, reasoningEffort: 'high', requestId: 'retry' }
      await expect(run(request)).rejects.toThrow(/does not match the request .*; nothing was delivered/u)
      await expect(run(request)).rejects.toThrow(/nothing was delivered/u)
      expect(creates).toHaveLength(1)
      expect(live.get('session-created')!.delivered).toHaveLength(0)
      expect(rememberedEfforts).toEqual([])
    },
  )

  it('keeps the external default effort when none is requested', async () => {
    const { run, live } = install(undefined, { host, onSelect(_agent, selected) { selected.effort = 'high' } })
    expect(await run({ task: 'x', harness: 'codex', model })).toMatchObject({ reasoningEffort: 'high' })
    expect(live.get('session-created')!.delivered).toHaveLength(1)
  })

  it('withholds the task if cancelled during selection', async () => {
    const controller = new AbortController()
    const { run, live } = install(undefined, { host, onSelect() { controller.abort() } })
    await expect(run({ task: 'x', harness: 'codex', model }, { signal: controller.signal })).rejects.toThrow(/abort/iu)
    expect(live.get('session-created')!.delivered).toHaveLength(0)
  })

  it('switches an external Harness through the shared router before delivering the task', async () => {
    const { run, selections, creates, asked, live } = install(undefined, { host: externalHost(), presets: true })
    const value = await run({ task: 'do something', harness: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' })

    expect(creates).toHaveLength(1)
    expect(asked[0]!.questions[0]!.detail).toContain('新会话 Harness：codex / gpt-6.1-sol / high')
    expect(selections).toHaveLength(1)
    expect(selections[0]!.args).toEqual([expect.anything(), 'codex', 'default', 'gpt-6.1-sol', false, 'high'])
    expect(value.harness).toBe('codex')
    expect(value.model).toBe('gpt-6.1-sol')
    expect(value.reasoningEffort).toBe('high')
    expect(live.get('session-created')!.delivered).toHaveLength(1)
  })

  it('selects an external Harness without an explicit model or effort', async () => {
    const { run, selections } = install(undefined, { host: externalHost() })
    const value = await run({ task: 'do something', harness: 'claude' })
    expect(selections[0]!.args).toEqual([expect.anything(), 'claude', 'default', undefined, true, undefined])
    expect(value.harness).toBe('claude')
    expect(value.model).toBeUndefined()
  })

  it('accepts an effort only when the external model advertises it', async () => {
    const ok = install(undefined, { host: externalHost() })
    await ok.run({ task: 'do something', harness: 'codex', model: 'gpt-6.2-astra', reasoningEffort: 'max' })
    expect(ok.selections).toHaveLength(1)

    const bad = install(undefined, { host: externalHost() })
    await expect(bad.run({ task: 'do something', harness: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'max' }))
      .rejects.toThrow(/not supported by codex\/gpt-6.1-sol \(available: low, high\)/u)
    expect(bad.asked).toHaveLength(0)
    expect(bad.creates).toHaveLength(0)
  })

  it('rejects an unknown external model with the available list', async () => {
    const { run, asked, creates } = install(undefined, { host: externalHost() })
    await expect(run({ task: 'do something', harness: 'codex', model: 'nope' }))
      .rejects.toThrow(/unknown model "nope" for harness "codex" \(available: gpt-6.1-sol, gpt-6.2-astra\)/u)
    expect(asked).toHaveLength(0)
    expect(creates).toHaveLength(0)
  })

  it('rejects a disabled or unavailable external Harness before asking', async () => {
    const { run, asked, creates } = install(undefined, { host: externalHost({ isHarnessAvailable: harness => harness === 'dsh' || harness === 'claude' }) })
    await expect(run({ task: 'do something', harness: 'codex' })).rejects.toThrow(/not enabled in this profile or is not available/u)
    expect(asked).toHaveLength(0)
    expect(creates).toHaveLength(0)
  })

  it('refuses a disabled effort alias before authorizing or creating a session', async () => {
    const model = 'gpt-5.6-luna'
    const host = externalHost({
      isModelAvailable: (_harness, id) => id === model,
      getExternalModels: () => ({ models: [{ id: model, name: model, reasoningEfforts: [{ id: 'low', name: 'low' }],
        reasoningModelAliases: [{ id: 'disabled', effort: 'low' }] }] }),
    })
    const { run, asked, creates } = install(undefined, { host })
    await expect(run({ task: 'check', harness: 'codex', model, reasoningEffort: 'low' })).rejects.toThrow(/disabled/)
    expect(asked).toHaveLength(0)
    expect(creates).toHaveLength(0)
  })

  it('rejects a model disabled in Harness settings', async () => {
    const { run, asked, creates } = install(undefined, { host: externalHost({ isModelAvailable: (_harness, model) => model !== 'gpt-6.1-sol' }) })
    await expect(run({ task: 'do something', harness: 'codex', model: 'gpt-6.1-sol' }))
      .rejects.toThrow(/disabled for harness "codex" in Harness settings/u)
    expect(asked).toHaveLength(0)
    expect(creates).toHaveLength(0)
  })

  it('selects a native DSH provider, model, and reasoning effort in the Agent model API', async () => {
    const { run, selections, live, asked } = install(undefined, { host: externalHost(), llm: llmStub() })
    const value = await run({ task: 'do something', harness: 'dsh', model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'max' })

    const target = live.get('session-created')!
    expect(asked[0]!.questions[0]!.detail).toContain('新会话 Harness：dsh / deepseek-flash-1017 / deepseek-v4.1-flash-1214 / max')
    expect(target.model!.current()).toEqual({ provider: 'deepseek-flash-1017', model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'max' })
    expect(selections).toHaveLength(1)
    expect(selections[0]!.args.slice(0, 3)).toEqual([expect.anything(), 'dsh', 'default'])
    expect(value).toMatchObject({ harness: 'dsh', provider: 'deepseek-flash-1017', model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'max' })
  })

  it('checks each provider exactly once when inferring a DSH route', async () => {
    const calls: string[] = []
    const llm = llmStub()
    llm.isModelInCatalog = async provider => { calls.push(provider); return provider === 'deepseek-flash-1017' }
    const { run } = install(undefined, { llm })
    expect(await run({ task: 'x', harness: 'dsh', model: 'deepseek-v4.1-flash' })).toHaveProperty('provider', 'deepseek-flash-1017')
    expect(calls).toEqual(['deepseek-flash-1017', 'openai'])
  })

  it.each([undefined, 'openai'])('does not infer or reject a model from a failed catalog: provider=%s', async provider => {
    const llm = llmStub()
    llm.isModelInCatalog = async id => {
      if (id === 'openai') throw new Error('offline')
      return true
    }
    const { run, asked, creates } = install(undefined, { llm })
    await expect(run({ task: 'x', harness: 'dsh', model: 'deepseek-v4.1-flash', provider })).rejects.toThrow(/catalog.*openai/u)
    expect(asked).toHaveLength(0)
    expect(creates).toHaveLength(0)
  })

  it('distinguishes a missing catalog API from a missing model', async () => {
    const llm = llmStub()
    Reflect.deleteProperty(llm, 'isModelInCatalog')
    const { run, creates } = install(undefined, { llm })
    await expect(run({ task: 'x', harness: 'dsh', model: 'deepseek-v4.1-flash' })).rejects.toThrow(/isModelInCatalog/u)
    expect(creates).toHaveLength(0)
  })

  it('resolves the sole DSH provider for a model, and requires provider when several advertise it', async () => {
    const sole = install(undefined, { host: externalHost(), llm: llmStub(), presets: true })
    const value = await sole.run({ task: 'do something', harness: 'dsh', model: 'gpt-6.1-sol' })
    expect(value.provider).toBe('openai')
    expect(value.model).toBe('gpt-6.1-sol')

    const ambiguous = install(undefined, { host: externalHost(), llm: llmStub() })
    await expect(ambiguous.run({ task: 'do something', harness: 'dsh', model: 'shared-model' }))
      .rejects.toThrow(/advertised by several DSH providers \(deepseek-flash-1017, openai\); pass "provider"/u)
    expect(ambiguous.asked).toHaveLength(0)

    const explicit = install(undefined, { host: externalHost(), llm: llmStub() })
    const resolved = await explicit.run({ task: 'do something', harness: 'dsh', provider: 'openai', model: 'shared-model' })
    expect(resolved.provider).toBe('openai')
  })

  it('rejects an unknown DSH model, provider, or effort before asking', async () => {
    const unknownModel = install(undefined, { host: externalHost(), llm: llmStub() })
    await expect(unknownModel.run({ task: 'x', harness: 'dsh', model: 'nope' }))
      .rejects.toThrow(/not advertised by any configured DSH provider/u)
    expect(unknownModel.asked).toHaveLength(0)

    const unknownProvider = install(undefined, { host: externalHost(), llm: llmStub() })
    await expect(unknownProvider.run({ task: 'x', harness: 'dsh', provider: 'openai', model: 'deepseek-v4.1-flash-1214' }))
      .rejects.toThrow(/not advertised by DSH provider "openai"/u)

    const unknownEffort = install(undefined, { host: externalHost(), llm: llmStub() })
    await expect(unknownEffort.run({ task: 'x', harness: 'dsh', model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'minimal' }))
      .rejects.toThrow(/not supported by dsh deepseek-flash-1017\/deepseek-v4.1-flash-1214 \(available: low, high, xhigh, max\)/u)
    expect(unknownEffort.asked).toHaveLength(0)
    expect(unknownEffort.creates).toHaveLength(0)
  })

  it.each([
    { reasoning: undefined, requested: 'high' },
    { reasoning: { efforts: [] }, requested: 'high' },
    { reasoning: { efforts: [], defaultEffort: '' }, requested: 'high' },
    { reasoning: { efforts: [], defaultEffort: ' ' }, requested: 'high' },
    { reasoning: { efforts: [], defaultEffort: 'high' }, requested: 'low' },
    { reasoning: { efforts: [{ id: 'low' }], defaultEffort: 'high' }, requested: 'high' },
  ])('rejects an unconfirmed native effort before authorization or creation: %j', async ({ reasoning, requested }) => {
    const { run, asked, creates, selections } = install(undefined, {
      host: externalHost(), llm: { ...llmStub(), resolveModelInfo: async () => ({ reasoning }) },
    })
    await expect(run({ task: 'x', harness: 'dsh', model: 'deepseek-v4.1-flash-1214', reasoningEffort: requested }))
      .rejects.toThrow(/reasoningEffort .* is not supported by dsh/u)
    expect(asked).toHaveLength(0)
    expect(creates).toHaveLength(0)
    expect(selections).toHaveLength(0)
  })

  it('accepts the sole default native effort when the advertised list is empty', async () => {
    const { run, live } = install(undefined, {
      host: externalHost(),
      llm: { ...llmStub(), resolveModelInfo: async () => ({ reasoning: { efforts: [], defaultEffort: 'high' } }) },
      onFollowup(agent) {
        expect(agent.model!.current()).toEqual({ provider: 'deepseek-flash-1017', model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'high' })
      },
    })
    const value = await run({ task: 'x', harness: 'dsh', model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'high' })
    expect(value.reasoningEffort).toBe('high')
    expect(live.get('session-created')!.delivered).toHaveLength(1)
  })

  it.each([
    { provider: 'openai', model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'high' },
    { provider: 'deepseek-flash-1017', model: 'shared-model', reasoningEffort: 'high' },
    { provider: 'deepseek-flash-1017', model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'low' },
    { provider: 'deepseek-flash-1017', model: 'deepseek-v4.1-flash-1214' },
  ])('does not deliver when native selection changes during routing: %j', async readback => {
    const { run, live, creates } = install(undefined, {
      host: externalHost(), llm: llmStub(),
      onSelect(agent) { agent.model!.select(readback) },
    })
    await expect(run({ task: 'x', harness: 'dsh', model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'high' }))
      .rejects.toThrow(/does not match the request .*; nothing was delivered/u)
    expect(creates).toHaveLength(1)
    expect(live.get('session-created')!.delivered).toHaveLength(0)
  })

  it.each(['missing', 'empty', 'throwing'] as const)('does not deliver an explicit native model when readback is %s', async mode => {
    const { run, live } = install(undefined, {
      host: externalHost(), llm: llmStub(),
      onSelect(agent) {
        if (mode === 'missing') delete agent.model
        else agent.model!.current = () => {
          if (mode === 'throwing') throw new Error('readback unavailable')
          return undefined
        }
      },
    })
    await expect(run({ task: 'x', harness: 'dsh', model: 'deepseek-v4.1-flash-1214' }))
      .rejects.toThrow(/could not be read back.*; nothing was delivered/u)
    expect(live.get('session-created')!.delivered).toHaveLength(0)
  })

  it('keeps native defaults when model or effort is omitted', async () => {
    const defaults = install(undefined, { host: externalHost() })
    expect(await defaults.run({ task: 'x', harness: 'dsh' })).toMatchObject({ harness: 'dsh' })
    expect(defaults.live.get('session-created')!.delivered).toHaveLength(1)

    const modelOnly = install(undefined, {
      host: externalHost(), llm: llmStub(),
      onSelect(agent) { agent.model!.select({ ...agent.model!.current()!, reasoningEffort: 'high' }) },
    })
    expect(await modelOnly.run({ task: 'x', harness: 'dsh', model: 'deepseek-v4.1-flash-1214' }))
      .toMatchObject({ model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'high' })
    expect(modelOnly.live.get('session-created')!.delivered).toHaveLength(1)
  })

  it('validates argument combinations before any question', async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ task: 'x', model: 'gpt-6.1-sol' }, /"harness" is required when "provider", "model", or "reasoningEffort" is given/u],
      [{ task: 'x', harness: 'codex', reasoningEffort: 'high' }, /"reasoningEffort" requires "model"/u],
      [{ task: 'x', harness: 'codex', provider: 'openai', model: 'gpt-6.1-sol' }, /"provider" applies only to the "dsh" harness/u],
      [{ task: 'x', harness: 'dsh', model: 'deepseek-v4.1-flash-1214', provider: 'nope' }, /not advertised by DSH provider "nope"/u],
      [{ task: 'x', harness: 'dsh', provider: 'deepseek-flash-1017' }, /"provider" is accepted only together with "model"/u],
      [{ task: 'x', harness: 'unknown' }, /harness/u],
    ]
    for (const [args, expected] of cases) {
      const host = install(undefined, { host: externalHost(), llm: llmStub() })
      await expect(host.run(args), JSON.stringify(args)).rejects.toThrow(expected)
      expect(host.asked, JSON.stringify(args)).toHaveLength(0)
      expect(host.creates, JSON.stringify(args)).toHaveLength(0)
    }
  })

  it('reports an applied selection in the result but delivers nothing when applying fails', async () => {
    const { run, live, asked } = install(undefined, {
      host: externalHost(),
      onSelect: () => { throw new Error('selection rejected') },
    })
    await expect(run({ task: 'do something', harness: 'codex', model: 'gpt-6.1-sol' }))
      .rejects.toThrow(/was created, but its Harness selection "codex \/ gpt-6.1-sol" could not be applied \(Error: selection rejected\); nothing was delivered/u)
    expect(asked).toHaveLength(1)
    expect(live.get('session-created')!.delivered).toHaveLength(0)
  })
})

describe('idempotency and failure retention', () => {
  it('two concurrent calls with the same requestId share one authorization and one creation', async () => {
    const host = install()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const ask = host.ctx.get('userQuestions') as { ask(request: unknown): Promise<unknown> }
    const original = ask.ask
    ask.ask = async (request: unknown) => { await gate; return original(request) }
    const args = { task: 'same task', requestId: 'shared-key' }
    const first = host.run(args)
    const second = host.run(args)
    release()
    const [a, b] = await Promise.all([first, second])
    expect(host.asked).toHaveLength(1)
    expect(host.creates).toHaveLength(1)
    expect(a!.duplicate).toBe(false)
    expect(b!.duplicate).toBe(true)
    expect(b!.sessionId).toBe(a!.sessionId)
    expect(b!.messageId).toBe(a!.messageId)
  })

  it('a later retry with the same requestId returns the existing Session', async () => {
    const host = install()
    const args = { task: 'same task', requestId: 'later-key' }
    const first = await host.run(args)
    const second = await host.run(args)
    expect(host.asked).toHaveLength(1)
    expect(host.creates).toHaveLength(1)
    expect(second!.duplicate).toBe(true)
    expect(second!.sessionId).toBe(first!.sessionId)
  })

  it('an agent that cannot be resumed fails without a second creation', async () => {
    const host = install(undefined, { resolveError: { message: 'resume failed', code: 'session/unavailable' } })
    const args = { task: 'same task', requestId: 'resume-failure' }
    await expect(host.run(args)).rejects.toThrow(/session-created.*resume failed \[session\/unavailable\]/u)
    await expect(host.run(args)).rejects.toThrow(/session-created.*resume failed/u)
    expect(host.asked).toHaveLength(1)
    expect(host.creates).toHaveLength(1)
  })

  it('an uncertain create failure is retained on same-key retry', async () => {
    const host = install(undefined, { onCreateError: new Error('create outcome unknown') })
    const args = { task: 'same task', requestId: 'uncertain-failure' }
    await expect(host.run(args)).rejects.toThrow(/create outcome unknown/u)
    await expect(host.run(args)).rejects.toThrow(/create outcome unknown/u)
    expect(host.creates).toHaveLength(1)
    expect(host.asked).toHaveLength(1)
  })

  it('a denied request can be retried but still requires fresh user consent', async () => {
    const host = install()
    let count = 0
    let askedCount = 0
    const ask = host.ctx.get('userQuestions') as { ask(request: unknown): Promise<unknown> }
    ask.ask = async () => {
      askedCount += 1
      return { answers: [{ id: 'create-session', selected: [++count === 1 ? '拒绝' : '允许创建'] }] }
    }
    const args = { task: 'same task', requestId: 'denied-retry' }
    await expect(host.run(args)).rejects.toThrow(/did not authorize/u)
    expect(host.creates).toHaveLength(0)
    await host.run(args)
    expect(askedCount).toBe(2)
    expect(host.creates).toHaveLength(1)
  })

  it('different creators using the same requestId do not share consent or results', async () => {
    const host = install()
    const other = createAgent('session-other-creator', '/work/alpha')
    host.live.set(other.id, other)
    const args = { task: 'task', requestId: 'shared-text-key' }
    await host.run(args)
    const result = await host.run(args, { agent: other })
    expect(host.asked).toHaveLength(2)
    expect(host.asked[1]!.agent).toBe(other)
    expect(host.creates).toHaveLength(2)
    expect(result.duplicate).toBe(false)
  })
})
