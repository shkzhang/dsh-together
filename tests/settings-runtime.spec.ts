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
import { installHarnessModels } from '../src/harness-models.ts'
import { FederatedHarnessCatalogService } from '../src/remote.ts'
import { AcpProbeError } from '../src/providers/acp-connection.ts'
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

async function mount(catalog?: HarnessCatalog) {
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
      handoffRoot: join(root, 'federated'), remoteSettingsPath: settingsPath, ...(catalog && { catalog }),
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
  it.each(['default', 'enabled', 'override-off', 'managed', 'managed-off', 'unloaded'] as const)('routes only active, selected extension prompts: %s', async mode => {
    const fixture = await mount()
    const runtime = fixture.ctx.federatedHarness
    const id = 'intelligent-ui:openui'
    const alwaysShared = mode.startsWith('managed') || mode === 'unloaded'
    const prompt = { id, alwaysShared, label: 'Intelligent UI', text: 'Use the intelligent-ui skill.' }
    const remove = runtime.registerExtensionPrompt(prompt)
    expect(runtime.listExtensionPrompts()).toEqual([{ id, label: prompt.label }])
    expect(() => runtime.registerExtensionPrompt(prompt)).toThrow(/duplicate/)
    const native = { name: id, category: 'plugin' as const, index: 0, text: 'Native', chars: 6 }
    expect(runtime.extensionPromptCatalog({ source: 'live', sections: [native], collaborationPrompt: '' }).sections)
      .toEqual([{ ...native, externalText: prompt.text, alwaysShared }])
    expect(runtime.extensionPromptCatalog({ source: 'cached', sections: [], collaborationPrompt: '' }).sections[0]?.name).toBe(id)
    if (mode === 'unloaded') remove()
    writeRemoteBridgeSettings({ dshPromptSections: {
      shared: { [id]: mode === 'enabled' || mode === 'override-off' || mode === 'unloaded' },
      ...(mode.endsWith('-off') ? { harnesses: { codex: { [id]: 'off' as const } } } : {}),
    } }, fixture.settingsPath)
    const prompts: Array<string | undefined> = []
    runtime.register({
      info: { id: 'codex', name: 'Fixture', transport: 'managed-cli', capabilities: [] },
      async runTurn(request) { prompts.push(request.customSystemPrompt); return complete(request) },
    })
    await run(fixture, 'codex')
    expect(prompts).toEqual([mode === 'enabled' || mode.startsWith('managed') ? `${DEFAULT_SYSTEM_PROMPT}\n\n${prompt.text}` : DEFAULT_SYSTEM_PROMPT])
    remove()
    expect(runtime.listExtensionPrompts()).toEqual([])
    expect(runtime.extensionPromptCatalog({ source: 'live', sections: [native], collaborationPrompt: '' }).sections).toEqual([native])
  })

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

  it('reads a DSH skill and paged companion resources through the request bridge with the current turn view', async () => {
    const fixture = await mount()
    const skillRoot = await mkdtemp(join(tmpdir(), 'dsh-runtime-skill-'))
    await mkdir(join(skillRoot, 'references'), { recursive: true })
    await writeFile(join(skillRoot, 'references', 'guide.md'), '0123456789'.repeat(40), 'utf8')
    let seen: DshSkillLookupOptions | undefined
    class ScopedSkills extends Service {
      constructor(ctx: Context) { super(ctx, 'skills') }
      async get(name: string, options?: DshSkillLookupOptions) {
        seen = options
        return name === 'genui-plus' && options?.scope === fixture.agent && options.cwd === fixture.session.header.cwd
          ? { name, content: '# GenUI Plus fixture', resourceBase: { kind: 'directory', path: skillRoot } } : undefined
      }
      async list() { return [] }
    }
    new ScopedSkills(fixture.ctx)
    try {
      fixture.ctx.federatedHarness.register({
        info: { id: 'codex', name: 'Fixture Codex', transport: 'managed-cli', capabilities: [] },
        async runTurn(request) {
          const args = request.federatedMcp?.args ?? []
          const directory = args[args.indexOf('--handoff') + 1]!
          const requests = join(directory, 'dsh-tool-requests')
          await mkdir(requests, { recursive: true })
          await writeFile(join(requests, 'scoped-skill.request.json'), JSON.stringify({
            ...sharedToolEnvelope(directory),
            id: 'scoped-skill',
            tool: 'dsh_skill_read',
            arguments: { name: 'genui-plus' },
          }))
          await vi.waitFor(async () => {
            const response = JSON.parse(await readFile(join(requests, 'scoped-skill.response.json'), 'utf8')) as { ok: boolean; text: string }
            expect(response.ok).toBe(true)
            expect(response.text).toContain('# GenUI Plus fixture')
            expect(response.text).toContain('Companion resources: references/ (1)')
          }, { timeout: 5000 })
          await writeFile(join(requests, 'scoped-resource.request.json'), JSON.stringify({
            ...sharedToolEnvelope(directory),
            id: 'scoped-resource',
            tool: 'dsh_skill_read',
            arguments: { name: 'genui-plus', resource: 'references/guide.md', offset: 256, limit: 256 },
          }))
          await vi.waitFor(async () => {
            const response = JSON.parse(await readFile(join(requests, 'scoped-resource.response.json'), 'utf8')) as { ok: boolean; text: string }
            expect(response.ok).toBe(true)
            expect(response.text).toContain('0123456789'.repeat(40).slice(256))
            expect(response.text).toContain('[end of skill resource "references/guide.md" (bytes 256–400 of 400)]')
          }, { timeout: 5000 })
          expect(seen?.signal).toBeInstanceOf(AbortSignal)
          expect(seen?.signal?.aborted).toBe(false)
          return complete(request)
        },
      })
      await run(fixture, 'codex')
    } finally {
      await rm(skillRoot, { recursive: true, force: true })
    }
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

  it.each([true, false])('uses the external turn selection and hints only an admitted discovery tool (admitted=%s)', async admitted => {
    const fixture = await mount()
    const { ctx, tools, agent } = fixture
    const runtime = ctx.federatedHarness
    const name = 'list_harness_models'
    if (admitted) tools.available.push(name)
    runtime.registerAlwaysSharedTools([name])
    runtime.register({
      info: { id: 'codex', name: 'Fixture Codex', transport: 'managed-cli', capabilities: [], defaultModel: 'gpt-5.6-luna' },
      async runTurn(request) {
        expect(runtime.turnExecutionFor(agent)).toEqual({ harness: 'codex', model: 'gpt-5.6-luna', mode: 'default', reasoningEffort: 'high' })
        expect(request.prompt).toContain('"model":"gpt-5.6-luna"')
        expect(request.prompt).toContain('"reasoningEffort":"high"')
        expect(request.prompt).not.toContain('deepseek-v4.1-flash')
        expect(request.prompt.includes('dt_list_harness_models')).toBe(admitted)
        expect(request.customSystemPrompt).not.toContain('Together selection')
        expect(request.currentMessages?.[0]?.content).toEqual([{ type: 'text', text: 'Make the requested output' }])
        const args = request.federatedMcp!.args
        const manifest = JSON.parse(await readFile(join(args[args.indexOf('--handoff') + 1]!, 'shared-tools.json'), 'utf8'))
        expect(manifest.tools.some((tool: { name: string }) => tool.name === `dt_${name}`)).toBe(admitted)
        return complete(request)
      },
    })
    await runtime.select(agent, 'codex', 'default', 'gpt-5.6-luna', false, 'high')
    await run(fixture, 'codex')
  })

  it.each([true, false])('adds a scoped native selection once, then releases the turn snapshot (visible=%s)', async visible => {
    const { ctx, agent, session, tools } = await mount()
    const runtime = ctx.federatedHarness
    let registered: object | undefined
    Object.assign(tools, {
      get: (name: string, scope?: object) => name === 'list_harness_models' && (scope === undefined || (visible && scope === agent)) ? registered : undefined,
      register: (tool: object) => { registered = tool; return () => { registered = undefined } },
    })
    const dispose = installHarnessModels(ctx, runtime)
    const modelSelection = { provider: 'fixture', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }
    const message = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const step = (step: number) => testPreStep(ctx, ctx, 'agent/pre-step', {
      agent, messages: [message], turn: 1, step, modelSelection, signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [message] }))
    session.append('turn/start', { turn: 1 })
    const first = await step(1)
    expect(first.messages[0]).toBe(message)
    expect(first.messages[1]?.source).toMatchObject({ kind: 'federated-synthetic', phase: 'suffix' })
    expect(first.messages[1]?.content[0]).toMatchObject({ text: expect.stringContaining('"provider":"fixture"') })
    expect(JSON.stringify(first.messages[1]?.content).includes('list_harness_models')).toBe(visible)
    expect(runtime.turnExecutionFor(agent)).toEqual({ harness: 'dsh', mode: 'default', ...modelSelection })
    expect((await step(2)).messages).toEqual([message])
    const end = { turn: 1, reason: { kind: 'completed' as const } }
    session.append('turn/end', end)
    ctx.emit('session/event', session, session.snapshotEvents().at(-1)!)
    expect(runtime.turnExecutionFor(agent)).toBeUndefined()
    dispose()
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
        expect(manifest.tools.map((tool: { name: string }) => tool.name)).toEqual(['dt_present'])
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
        expect(manifest.tools.map((tool: { name: string }) => tool.name)).toEqual(['dt_get_team_member_template', 'dt_manage_team_member_template'])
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
          'dt_list_team_members', 'dt_spawn_team_member', 'dt_get_team_member_output', 'dt_interrupt_team_member', 'dt_send_message', 'dt_list_agents',
        ])
        const requests = join(directory, 'dsh-tool-requests')
        await mkdir(requests, { recursive: true })
        await writeFile(join(requests, 'interrupt.request.json'), JSON.stringify({ ...sharedToolEnvelope(directory), id: 'interrupt', tool: 'interrupt_team_member', arguments: { id: 'member-1' } }))
        await vi.waitFor(async () => {
          expect(JSON.parse(await readFile(join(requests, 'interrupt.response.json'), 'utf8'))).toMatchObject({ ok: true })
        }, { timeout: 5000 })
        expect(fixture.tools.execute).toHaveBeenCalledWith({
          calls: [{ id: 'dsh-shared-interrupt', name: 'interrupt_team_member', arguments: { id: 'member-1' } }], agent: fixture.agent, signal: expect.any(AbortSignal), toolSet: expect.any(Object),
        })
        return complete(request)
      },
    })
    await run(fixture, 'codex')
  })

  it.each(['manual', 'plugin'] as const)('records a shared artifact call with metadata via %s sharing', async mode => {
    const fixture = await mount()
    const names = ['artifact', 'genui_validate', 'genui_preview']
    fixture.tools.available = [...names, 'bash']
    if (mode === 'plugin') fixture.ctx.federatedHarness.registerAlwaysSharedTools(names)
    const note = 'Created "Plan" as art-abcd1234 (v1, 90 bytes). Put this marker on its own line in your answer, where it belongs:\n\n```dsh-ui\n{"artifact":"art-abcd1234"}\n```'
    const artifactMeta = { kind: 'artifact', action: 'create', id: 'art-abcd1234', version: 1, title: 'Plan', session: 'settings-runtime' }
    fixture.tools.execute.mockImplementation(async ({ calls }: Batch) => ({
      results: calls.map(call => ({ callId: call.id, result: { content: [{ type: 'text', text: note }], meta: artifactMeta } })),
    }))
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', sharedTools: { artifact: mode === 'manual' } }, fixture.settingsPath)
    const name = 'mcp__dsh-federated__dt_artifact'
    const args = { action: 'create', title: 'Plan', source: '<box><text>Plan</text></box>' }
    fixture.ctx.federatedHarness.register({
      info: { id: 'claude', name: 'Fixture Claude', transport: 'managed-cli', capabilities: [] },
      async runTurn(request) {
        const handoff = request.federatedMcp!.args
        const directory = handoff[handoff.indexOf('--handoff') + 1]!
        const manifest = JSON.parse(await readFile(join(directory, 'shared-tools.json'), 'utf8'))
        expect(manifest.tools.map((tool: { name: string }) => tool.name)).toEqual(
          mode === 'plugin' ? names.map(tool => `dt_${tool}`) : ['dt_artifact'],
        )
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
  it('publishes availability only for the current Antigravity CLI and reports the failed ACP stage', async () => {
    const { ctx } = await mount()
    const old = Promise.withResolvers<HarnessRuntimeDetails>()
    const first = 'C:/old/agy.exe'
    const next = 'D:/new/agy.exe'
    let path = first
    const record = vi.fn(async () => {})
    const off = { profileEnabled: false, enabledAtLoad: false }
    ctx.federatedHarness.register({
      info: { id: 'antigravity', name: 'Antigravity', transport: 'managed-cli', capabilities: [], models: [] },
      runTurn: async request => complete(request),
      inspectRuntime: async () => path === first ? old.promise : { status: 'verified', executable: path },
      listModels: async () => { throw new AcpProbeError('acp-session') },
    })
    const remote = new FederatedHarnessCatalogService(ctx, ctx.federatedHarness, new HarnessCatalog(), {
      codex: off, claude: off, zcode: off, copilot: off, opencode: off, cursor: off, grok: off, kimi: off,
      get antigravity() { return { profileEnabled: true, enabledAtLoad: true, appliedRuntimePath: path } },
    }, { retryRegistration: vi.fn(), record })
    const pending = remote.runtimeStatus('antigravity', true)
    path = next
    const current = remote.runtimeStatus('antigravity', true)
    old.resolve({ status: 'unavailable', executable: first })
    await expect(current).resolves.toMatchObject({ appliedRuntimePath: next, runtime: { status: 'verified', executable: next } })
    await pending
    expect(record.mock.calls).toEqual([['antigravity', true]])
    await expect(remote.models('antigravity', true)).resolves.toMatchObject({ ok: false, errorCode: 'acp-session' })
  })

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
      kimi: { profileEnabled: false, enabledAtLoad: false },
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

describe('host profile switching', () => {
  it('keeps native turns and switches mutually exclusive and leaves the other harness available', async () => {
    const fixture = await mount()
    const runtime = fixture.ctx.federatedHarness
    const prepare = vi.fn(async () => {})
    const change = vi.fn(async () => {})
    runtime.register({
      info: { id: 'codex', name: 'Fixture Codex', transport: 'managed-cli', capabilities: [] },
      prepareAccountSwitch: prepare,
      async runTurn(request) {
        await expect(runtime.withAccountSwitch('codex', change)).rejects.toThrow('HARNESS_BUSY')
        await expect(runtime.withAccountSwitch('claude', async () => 'ok')).resolves.toBe('ok')
        return complete(request)
      },
    })
    await run(fixture, 'codex')
    expect(prepare).not.toHaveBeenCalled()
    await expect(runtime.withAccountSwitch('codex', async () => {
      await expect(runtime.withAccount('codex', change)).rejects.toThrow('HARNESS_BUSY')
      await expect(runtime.withAccountSwitch('codex', change)).rejects.toThrow('HARNESS_BUSY')
      throw new Error('switch failed')
    })).rejects.toThrow('switch failed')
    expect(change).not.toHaveBeenCalled()
    await runtime.withAccountSwitch('codex', change)
    expect(prepare).toHaveBeenCalledTimes(2)
    expect(change).toHaveBeenCalledOnce()
  })

  it('rechecks external profiles before reuse, sharing reads and refusing a reset during a turn', async () => {
    const { ctx } = await mount()
    const runtime = ctx.federatedHarness
    const prepare = vi.fn(async () => {})
    runtime.register({
      info: { id: 'codex', name: 'Fixture Codex', transport: 'managed-cli', capabilities: [] },
      prepareAccountSwitch: prepare,
      async runTurn(request) { return complete(request) },
    })
    let identity = 'first'
    const read = vi.fn(async () => identity)
    const dispose = runtime.watchAccount('codex', read)
    const work = vi.fn(async () => 'result')
    await Promise.all([runtime.withAccount('codex', work), runtime.withAccount('codex', work)])
    expect(read).toHaveBeenCalledOnce()
    expect(prepare).toHaveBeenCalledOnce()
    await runtime.withAccount('codex', async () => {
      identity = 'second'
      await expect(runtime.withAccount('codex', work)).rejects.toThrow('HARNESS_BUSY')
      await expect(runtime.withAccount('codex', work)).rejects.toThrow('HARNESS_BUSY')
      expect(work).toHaveBeenCalledTimes(2)
    })
    await expect(runtime.withAccount('codex', work)).resolves.toBe('result')
    expect(prepare).toHaveBeenCalledTimes(2)
    dispose()
    identity = 'third'
    await runtime.withAccount('codex', work)
    expect(prepare).toHaveBeenCalledTimes(2)
  })

  it('drops only the switched native catalog from memory and disk before writing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'together-catalog-'))
    roots.push(dir)
    const catalog = new HarnessCatalog(dir)
    const { ctx } = await mount(catalog)
    for (const [app, id] of [['codex', 'gpt-5.6-luna'], ['claude', 'deepseek-v4.1-flash']] as const) {
      await ctx.federatedHarness.withAccount(app, () => catalog.models(app, async () => [{ id, name: id }], []))
      expect(await readFile(join(dir, `${app}.json`), 'utf8')).toContain(id)
    }
    await ctx.federatedHarness.withAccountSwitch('codex', async () => {
      expect(catalog.peek('codex')).toBeUndefined()
      await expect(readFile(join(dir, 'codex.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(catalog.peek('claude')?.models).toHaveLength(1)
      expect(await readFile(join(dir, 'claude.json'), 'utf8')).toContain('deepseek-v4.1-flash')
    })
  })
})
