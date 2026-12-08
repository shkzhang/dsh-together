import { testPreStep, sharedToolEnvelope } from './tool-turn-fixture.ts'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExternalHarnessId, HarnessTurnRequest } from '../src/contracts.ts'
import { HarnessCatalog } from '../src/catalog.ts'
import { FederatedHarnessCatalogService } from '../src/remote.ts'
import type { HarnessRuntimeDetails } from '../src/contracts.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { writeRemoteBridgeSettings } from '../src/remote-bridge.ts'
import { DEFAULT_SYSTEM_PROMPT } from '../src/system-prompts.ts'
import type { DshSkillLookupOptions } from '../src/skill-access.ts'
import { testAgent, testSession } from './harness.ts'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

interface Batch {
  readonly calls: readonly { readonly id: string; readonly name: string; readonly arguments: unknown }[]
  readonly agent?: unknown
  readonly signal: AbortSignal
}

class DeliveryTools extends Service {
  available = ['present', 'bash']
  readonly scopes: unknown[] = []
  readonly admissions: unknown[] = []
  readonly execute = vi.fn(async ({ calls }: Batch) => ({
    results: calls.map(call => ({ callId: call.id, result: { content: [{ type: 'text', text: 'Delivered through DSH' }] } })),
  }))
  constructor(ctx: Context) { super(ctx, 'tools') }
  schemas(agent?: unknown) {
    this.scopes.push(agent)
    return this.available.map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  }
  async resolve({ agent }: { agent: unknown }) {
    const admitted = new Map(this.schemas(agent).map(tool => [tool.name, tool]))
    const toolSet = { view: (owner: unknown) => owner === agent ? admitted : new Map(), dispose: () => admitted.clear() }
    this.admissions.push(toolSet)
    return toolSet
  }
}

class RemoteBridge extends Service {
  readonly mcpCommand = vi.fn(() => ({ command: 'must-not-launch', args: [] }))
  constructor(ctx: Context) { super(ctx, 'remoteSshBridge') }
}

async function mount() {
  const root = await mkdtemp(join(tmpdir(), 'fh-settings-runtime-'))
  roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  const tools = new DeliveryTools(ctx)
  const remote = new RemoteBridge(ctx)
  const settingsPath = join(root, 'settings.json')
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  await ctx.plugin((pluginCtx) => {
    new FederatedHarnessRuntime(pluginCtx, {
      handoffRoot: join(root, 'federated'), remoteSettingsPath: settingsPath,
      newConversationDefaults: { harness: 'dsh', mode: 'default' }, maxHistoryMessages: 20,
    })
  })
  const session = testSession(root, 'settings-runtime')
  const agent = testAgent(ctx, session)
  return { ctx, tools, remote, settingsPath, session, agent }
}

function complete(request: HarnessTurnRequest) {
  request.emit({ type: 'assistant', id: 'fixture-answer', phase: 'final', content: [{ type: 'text', text: 'Done' }] })
  return { status: 'completed' as const, binding: { nativeSessionId: 'fixture-thread', updatedAt: '2026-11-17T00:00:00.000Z' } }
}

async function run(fixture: Awaited<ReturnType<typeof mount>>, harness: ExternalHarnessId) {
  const { ctx, session, agent } = fixture
  await ctx.federatedHarness.select(agent, harness, 'default')
  session.append('turn/start', { turn: 1 })
  const message = createUserMessage({ content: [{ type: 'text', text: 'Make the requested output' }], source: { kind: 'user' } })
  await testPreStep(ctx, ctx, 'agent/pre-step', { agent, messages: [message], turn: 1, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [message] }))
}

describe('settings on external turns', () => {
  it('preserves the primary failure when saving the failed binding also fails', async () => {
    const fixture = await mount()
    fixture.ctx.federatedHarness.register({
      info: { id: 'codex', name: 'Fixture Codex', transport: 'managed-cli', capabilities: [] },
      async runTurn() {
        vi.spyOn(fixture.ctx.federatedHarness.state, 'update').mockRejectedValue(new Error('state unavailable'))
        throw new Error('native timed out', { cause: { code: 'ETIMEDOUT' } })
      },
    })
    await expect(run(fixture, 'codex')).rejects.toMatchObject({ message: 'native timed out', code: 'FEDERATED_HARNESS_TIMEOUT' })
  })

  it('reads a DSH skill through the request bridge with the current turn view', async () => {
    const fixture = await mount()
    let seen: DshSkillLookupOptions | undefined
    class ScopedSkills extends Service {
      constructor(ctx: Context) { super(ctx, 'skills') }
      async get(name: string, options?: DshSkillLookupOptions) {
        seen = options
        return name === 'genui-plus' && options?.scope === fixture.agent && options.cwd === fixture.session.header.cwd
          ? { name, content: '# GenUI Plus fixture' } : undefined
      }
      async list() { return [] }
    }
    new ScopedSkills(fixture.ctx)
    fixture.ctx.federatedHarness.register({
      info: { id: 'codex', name: 'Fixture Codex', transport: 'managed-cli', capabilities: [] },
      async runTurn(request) {
        const args = request.federatedMcp?.args ?? []
        const directory = args[args.indexOf('--handoff') + 1]!
        const requests = join(directory, 'dsh-tool-requests')
        await mkdir(requests, { recursive: true })
        await writeFile(join(requests, 'scoped-skill.request.json'), JSON.stringify({ ...sharedToolEnvelope(directory), id: 'scoped-skill', tool: 'dsh_skill_read', arguments: { name: 'genui-plus' } }))
        await vi.waitFor(async () => {
          expect(JSON.parse(await readFile(join(requests, 'scoped-skill.response.json'), 'utf8'))).toEqual({ ok: true, text: '# GenUI Plus fixture' })
        }, { timeout: 5000 })
        expect(seen?.signal).toBe(request.signal)
        return complete(request)
      },
    })
    await run(fixture, 'codex')
  })
  it.each(['codex', 'claude', 'zcode'] as const)('passes ordered additions to %s without attaching the remote bridge', async harness => {
    const fixture = await mount()
    writeRemoteBridgeSettings({ dshRemoteMode: 'mcp', systemPromptAppend: { text: 'Shared' }, harnessSystemPrompts: { [harness]: { text: 'Specific' } } }, fixture.settingsPath)
    const requests: HarnessTurnRequest[] = []
    fixture.ctx.federatedHarness.register({
      info: { id: harness, name: harness, transport: 'managed-cli', capabilities: [] },
      async runTurn(request) { requests.push(request); return complete(request) },
    })
    await run(fixture, harness)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.customSystemPrompt).toBe(`${DEFAULT_SYSTEM_PROMPT}\n\nShared\n\nSpecific`)
    expect(requests[0]?.remoteMcp).toBeUndefined()
    expect(fixture.remote.mcpCommand).not.toHaveBeenCalled()
  })

  it('writes the available delivery manifest before provider startup and executes it in the owning agent scope', async () => {
    const fixture = await mount()
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', sharedTools: { present: false } }, fixture.settingsPath)
    fixture.ctx.federatedHarness.register({
      info: { id: 'codex', name: 'Fixture Codex', transport: 'managed-cli', capabilities: [] },
      async runTurn(request) {
        expect(request.customSystemPrompt).toBe(DEFAULT_SYSTEM_PROMPT)
        const args = request.federatedMcp?.args ?? []
        const index = args.indexOf('--handoff')
        expect(index).toBeGreaterThanOrEqual(0)
        const directory = args[index + 1]!
        const manifest = JSON.parse(await readFile(join(directory, 'shared-tools.json'), 'utf8'))
        expect(manifest.tools.map((tool: { name: string }) => tool.name)).toEqual(['dsh_tool_present'])
        expect(manifest.tools[0].title).toBe('交付文件')

        const call = async (id: string, tool: string) => {
          const requests = join(directory, 'dsh-tool-requests')
          await mkdir(requests, { recursive: true })
          await writeFile(join(requests, `${id}.request.json`), JSON.stringify({ ...sharedToolEnvelope(directory), id, tool, arguments: { files: ['report.md'] } }))
          let answer: { ok: boolean; text?: string; error?: string } | undefined
          await vi.waitFor(async () => { answer = JSON.parse(await readFile(join(requests, `${id}.response.json`), 'utf8')) }, { timeout: 5000 })
          return answer
        }
        expect(await call('delivery', 'present')).toEqual({ ok: true, text: expect.stringMatching(/^Delivered through DSH\n\n\[dsh-shared-result:[0-9a-f-]{36}\]$/u) })
        expect(await call('blocked', 'bash')).toMatchObject({ ok: false, error: 'tool "bash" is not shared to this harness' })
        return complete(request)
      },
    })
    await run(fixture, 'codex')
    expect(fixture.tools.scopes).toContain(fixture.agent)
    expect(fixture.tools.execute).toHaveBeenCalledTimes(1)
    expect(fixture.tools.execute).toHaveBeenCalledWith({
      calls: [{ id: 'dsh-shared-delivery', name: 'present', arguments: { files: ['report.md'] } }],
      agent: fixture.agent, signal: expect.any(AbortSignal), toolSet: fixture.tools.admissions[0],
    })
  })

  it('does not advertise delivery when the current agent has no present tool', async () => {
    const fixture = await mount()
    fixture.tools.available = ['bash']
    fixture.ctx.federatedHarness.register({
      info: { id: 'codex', name: 'Fixture Codex', transport: 'managed-cli', capabilities: [] },
      async runTurn(request) {
        const args = request.federatedMcp?.args ?? []
        const directory = args[args.indexOf('--handoff') + 1]!
        const manifest = JSON.parse(await readFile(join(directory, 'shared-tools.json'), 'utf8'))
        expect(manifest.tools).toEqual([])
        return complete(request)
      },
    })
    await run(fixture, 'codex')
    expect(fixture.tools.execute).not.toHaveBeenCalled()
  })

  it('offers template management before the first template exists', async () => {
    const fixture = await mount()
    fixture.tools.available = ['get_team_member_template', 'manage_team_member_template', 'spawn_team_member']
    fixture.ctx.federatedHarness.register({
      info: { id: 'codex', name: 'Fixture Codex', transport: 'managed-cli', capabilities: [] },
      async runTurn(request) {
        const args = request.federatedMcp!.args
        const directory = args[args.indexOf('--handoff') + 1]!
        const manifest = JSON.parse(await readFile(join(directory, 'shared-tools.json'), 'utf8'))
        expect(manifest.tools.map((tool: { name: string }) => tool.name)).toEqual(['dsh_tool_get_team_member_template', 'dsh_tool_manage_team_member_template'])
        return complete(request)
      },
    })
    await run(fixture, 'codex')
  })

  it('automatically bridges configured-member and official control tools with the owning turn signal', async () => {
    const fixture = await mount()
    fixture.tools.available = ['list_team_members', 'spawn_team_member', 'get_team_member_output', 'interrupt_team_member', 'send_message', 'list_agents', 'bash']
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', team: { members: [{ id: 'reviewer', name: 'Reviewer', harness: 'dsh', provider: 'fixture', model: 'deepseek-v4.1-flash', description: 'Offline fixture', instructions: '' }], allowSubagents: false } }, fixture.settingsPath)
    fixture.ctx.federatedHarness.register({
      info: { id: 'codex', name: 'Fixture Codex', transport: 'managed-cli', capabilities: [] },
      async runTurn(request) {
        const args = request.federatedMcp!.args
        const directory = args[args.indexOf('--handoff') + 1]!
        const manifest = JSON.parse(await readFile(join(directory, 'shared-tools.json'), 'utf8'))
        expect(manifest.tools.map((tool: { name: string }) => tool.name)).toEqual([
          'dsh_tool_list_team_members', 'dsh_tool_spawn_team_member', 'dsh_tool_get_team_member_output', 'dsh_tool_interrupt_team_member', 'dsh_tool_send_message', 'dsh_tool_list_agents',
        ])
        const requests = join(directory, 'dsh-tool-requests')
        await mkdir(requests, { recursive: true })
        await writeFile(join(requests, 'interrupt.request.json'), JSON.stringify({ ...sharedToolEnvelope(directory), id: 'interrupt', tool: 'interrupt_team_member', arguments: { id: 'member-1' } }))
        await vi.waitFor(async () => {
          expect(JSON.parse(await readFile(join(requests, 'interrupt.response.json'), 'utf8'))).toMatchObject({ ok: true })
        }, { timeout: 5000 })
        expect(fixture.tools.execute).toHaveBeenCalledWith({
          calls: [{ id: 'dsh-shared-interrupt', name: 'interrupt_team_member', arguments: { id: 'member-1' } }], agent: fixture.agent, signal: request.signal, toolSet: expect.any(Object),
        })
        return complete(request)
      },
    })
    await run(fixture, 'codex')
  })

  it('records a shared artifact call as a native artifact call carrying the tool metadata', async () => {
    const fixture = await mount()
    fixture.tools.available = ['artifact']
    const note = 'Created "Plan" as art-abcd1234 (v1, 90 bytes). Put this marker on its own line in your answer, where it belongs:\n\n```dsh-ui\n{"artifact":"art-abcd1234"}\n```'
    const artifactMeta = { kind: 'artifact', action: 'create', id: 'art-abcd1234', version: 1, title: 'Plan', session: 'settings-runtime' }
    fixture.tools.execute.mockImplementation(async ({ calls }: Batch) => ({
      results: calls.map(call => ({ callId: call.id, result: { content: [{ type: 'text', text: note }], meta: artifactMeta } })),
    }))
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', sharedTools: { artifact: true } }, fixture.settingsPath)
    const name = 'mcp__dsh-federated__dsh_tool_artifact'
    const args = { action: 'create', title: 'Plan', source: '<box><text>Plan</text></box>' }
    fixture.ctx.federatedHarness.register({
      info: { id: 'claude', name: 'Fixture Claude', transport: 'managed-cli', capabilities: [] },
      async runTurn(request) {
        const handoff = request.federatedMcp!.args
        const directory = handoff[handoff.indexOf('--handoff') + 1]!
        const manifest = JSON.parse(await readFile(join(directory, 'shared-tools.json'), 'utf8'))
        expect(manifest.tools.map((tool: { name: string }) => tool.name)).toEqual(['dsh_tool_artifact'])
        request.emit({ type: 'tool-started', id: 'toolu_1', name, arguments: args })
        const requests = join(directory, 'dsh-tool-requests')
        await mkdir(requests, { recursive: true })
        await writeFile(join(requests, 'plan.request.json'), JSON.stringify({ ...sharedToolEnvelope(directory), id: 'plan', tool: 'artifact', arguments: args }))
        let answer: { ok: boolean; text: string } | undefined
        await vi.waitFor(async () => { answer = JSON.parse(await readFile(join(requests, 'plan.response.json'), 'utf8')) }, { timeout: 5000 })
        expect(answer).toEqual({ ok: true, text: expect.stringMatching(/^Created[\s\S]+\n\n\[dsh-shared-result:[0-9a-f-]{36}\]$/u) })
        request.emit({ type: 'tool-completed', id: 'toolu_1', output: JSON.stringify([{ type: 'text', text: answer!.text }]), isError: false })
        request.emit({ type: 'tool-completed', id: 'toolu_1', output: JSON.stringify([{ type: 'text', text: answer!.text }]), isError: false })
        return complete(request)
      },
    })
    await run(fixture, 'claude')
    const events = fixture.session.snapshotEvents()
    expect(events.filter(event => event.type === 'tool/call').map(event => event.data.name)).toEqual(['artifact'])
    expect(events.filter(event => event.type === 'tool/result')).toHaveLength(1)
    expect(events.find(event => event.type === 'tool/result')?.data.meta).toEqual(artifactMeta)
    expect(fixture.tools.execute).toHaveBeenCalledTimes(1)
  })

  it('preserves image attachments and tool metadata through the executing runtime bridge', async () => {
    const fixture = await mount()
    fixture.tools.available = ['generate_image']
    const attachment = { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), mediaType: 'image/png' as const, bytes: 128, width: 32, height: 32 }
    const content: ContentBlock[] = [{ type: 'text', text: 'Generated' }, { type: 'image', attachment }]
    const meta = { kind: 'dsh-image-gen', attachment }
    fixture.tools.execute.mockImplementation(async ({ calls }: Batch) => ({
      results: calls.map(call => ({ callId: call.id, result: { content, meta } })),
    }))
    writeRemoteBridgeSettings({ sharedTools: { generate_image: true } }, fixture.settingsPath)
    fixture.ctx.federatedHarness.register({
      info: { id: 'codex', name: 'Fixture Codex', transport: 'managed-cli', capabilities: [] },
      async runTurn(request) {
        const handoff = request.federatedMcp!.args
        const directory = handoff[handoff.indexOf('--handoff') + 1]!
        const requests = join(directory, 'dsh-tool-requests')
        await mkdir(requests, { recursive: true })
        const args = { prompt: 'offline fixture' }
        request.emit({ type: 'tool-started', id: 'image', name: 'mcp__dsh_federated__dsh_tool_generate_image', arguments: args })
        await writeFile(join(requests, 'image.request.json'), JSON.stringify({ ...sharedToolEnvelope(directory), id: 'image', tool: 'generate_image', arguments: args }))
        let answer: { ok: boolean; text: string } | undefined
        await vi.waitFor(async () => { answer = JSON.parse(await readFile(join(requests, 'image.response.json'), 'utf8')) }, { timeout: 5000 })
        expect(answer!.ok).toBe(true)
        request.emit({ type: 'tool-completed', id: 'image', output: answer!.text, isError: false })
        request.emit({ type: 'tasks', todos: [{ content: 'Review generated image', status: 'in_progress' }] })
        return complete(request)
      },
    })
    await run(fixture, 'codex')
    const rows = fixture.session.snapshotEvents()
    expect(rows.find(row => row.type === 'tool/call')?.data.name).toBe('generate_image')
    expect(rows.find(row => row.type === 'tool/result')?.data).toMatchObject({ message: { content }, meta })
    expect(rows.filter(row => row.type === 'todo/write').map(row => row.data.todos)).toEqual([[{ content: 'Review generated image', status: 'in_progress' }]])
    expect(fixture.tools.execute).toHaveBeenCalledTimes(1)
  })
})


describe('Harness runtime settings diagnostics', () => {
  it('keeps ACP profile catalogs labeled on refresh, even when no models are configured', async () => {
    const { ctx } = await mount()
    const on = { profileEnabled: true, enabledAtLoad: true }
    const off = { profileEnabled: false, enabledAtLoad: false }
    const remote = new FederatedHarnessCatalogService(ctx, ctx.federatedHarness, new HarnessCatalog(), {
      codex: off, claude: off, zcode: off, copilot: on, opencode: on,
    })
    ctx.federatedHarness.register({
      info: { id: 'copilot', name: 'Copilot', transport: 'managed-cli', capabilities: [], models: [] }, runTurn: async request => complete(request),
    })
    const models = [{ id: 'fixture-model', name: 'Fixture' }]
    ctx.federatedHarness.register({
      info: { id: 'opencode', name: 'OpenCode', transport: 'managed-cli', capabilities: [], models }, runTurn: async request => complete(request),
    })
    await expect(remote.models('copilot', true)).resolves.toEqual({ ok: true, source: 'profile', models: [] })
    await expect(remote.models('opencode', true)).resolves.toEqual({ ok: true, source: 'profile', models })
  })

  it('separates loaded policy from registration and only probes a registered adapter on request', async () => {
    const { ctx } = await mount()
    const version = Promise.withResolvers<HarnessRuntimeDetails>()
    const inspectRuntime = vi.fn(async (probe: boolean): Promise<HarnessRuntimeDetails> => probe
      ? version.promise
      : { status: 'resolved', source: 'path', executable: '/host/bin/codex' })
    ctx.federatedHarness.register({
      info: { id: 'codex', name: 'Codex', transport: 'managed-cli', capabilities: [], models: [] },
      runTurn: async request => complete(request), inspectRuntime,
    })
    const remote = new FederatedHarnessCatalogService(ctx, ctx.federatedHarness, new HarnessCatalog(), {
      codex: { profileEnabled: true, enabledAtLoad: true, profileModel: 'gpt-5.6-luna' },
      claude: { profileEnabled: false, enabledAtLoad: false },
      zcode: { profileEnabled: true, enabledAtLoad: true },
      copilot: { profileEnabled: false, enabledAtLoad: false },
      opencode: { profileEnabled: false, enabledAtLoad: false },
      antigravity: { profileEnabled: false, enabledAtLoad: false },
      cursor: { profileEnabled: false, enabledAtLoad: false },
      grok: { profileEnabled: false, enabledAtLoad: false },
    })
    await expect(remote.runtimeStatus('claude', true)).resolves.toEqual({ profileEnabled: false, enabledAtLoad: false, registered: false })
    await expect(remote.runtimeStatus('zcode', true)).resolves.toEqual({
      profileEnabled: true, enabledAtLoad: true, registered: false, runtime: { status: 'unavailable' },
    })
    expect(inspectRuntime).not.toHaveBeenCalled()
    await expect(remote.runtimeStatus('codex', false)).resolves.toMatchObject({
      transport: 'managed-cli', registered: true, profileModel: 'gpt-5.6-luna', runtime: { status: 'resolved' },
    })
    const first = remote.runtimeStatus('codex', true)
    const second = remote.runtimeStatus('codex', true)
    expect(inspectRuntime.mock.calls).toEqual([[false], [true]])
    version.resolve({ status: 'verified', version: 'fixture-cli' })
    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ runtime: { status: 'verified', version: 'fixture-cli' } }),
      expect.objectContaining({ runtime: { status: 'verified', version: 'fixture-cli' } }),
    ])
    await expect(remote.runtimeStatus('not-a-harness', true)).rejects.toThrow('Unknown external Harness')
  })
})
