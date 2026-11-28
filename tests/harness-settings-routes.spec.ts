import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AutoApproveReviewer, AutoApproveSettingsStore } from '../src/auto-approve.ts'
import { registerControlRoutes, type ControlRouteHost } from '../src/control-routes.ts'
import { APPROVAL_TOOL_CATALOG_ROUTE, AUTO_APPROVE_SETTINGS_ROUTE, BRIDGE_SETTINGS_ROUTE, SHARED_TOOLS_CATALOG_ROUTE } from '../src/invocations.ts'
import { readRemoteBridgeSettings, writeRemoteBridgeSettings } from '../src/remote-bridge.ts'
import { DEFAULT_SYSTEM_PROMPT } from '../src/system-prompts.ts'
import { MEMBER_TOOLS, MEMBER_CONTROL_TOOLS, TEMPLATE_TOOLS, INTERRUPT_MEMBER_TOOL } from '../src/team-settings.ts'

type Route = Parameters<ControlRouteHost['register']>[0]

class WebHost extends Service {
  readonly routes = new Map<string, Route>()
  constructor(ctx: Context) { super(ctx, 'webServer') }
  register(route: Route): () => void {
    this.routes.set(route.path, route)
    return () => { this.routes.delete(route.path) }
  }
}

class CatalogTools extends Service {
  available: readonly string[] = ['present', 'bash']
  constructor(ctx: Context) { super(ctx, 'tools') }
  scoped = new Map<object, readonly string[]>()
  schemas(scope?: object) {
    return [...this.available, ...(this.scoped.get(scope ?? this) ?? [])].map(name => ({ name, description: name }))
  }
}

function request(method: string, body?: unknown): Parameters<Route['handler']>[0] {
  const listeners = new Map<string, (value?: unknown) => void>()
  return {
    method,
    on(event, listener) {
      listeners.set(event, listener)
      if (event === 'end') queueMicrotask(() => {
        if (body !== undefined) listeners.get('data')?.(JSON.stringify(body))
        listeners.get('end')?.()
      })
    },
  }
}

describe('Harness settings routes', () => {
  let root: string
  let ctx: Context
  let host: WebHost
  let catalog: CatalogTools
  let dispose: readonly (() => void)[]

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'fh-settings-routes-'))
    vi.stubEnv('DSH_HOME', root)
    ctx = new Context()
    host = new WebHost(ctx)
    catalog = new CatalogTools(ctx)
    const reviewer = new AutoApproveReviewer(ctx, new AutoApproveSettingsStore(join(root, 'approvals.json')), {
      autoApprovePresets: [], permissionDefaults: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
      presets: () => undefined,
    })
    dispose = registerControlRoutes(ctx, reviewer, { federatedRoot: join(root, 'federated-harness') })
  })

  afterEach(async () => {
    for (const release of dispose) release()
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  async function call(path: string, method: string, body?: unknown) {
    const route = host.routes.get(path)
    if (route === undefined) throw new Error(`route missing: ${path}`)
    let status = 0
    let text = ''
    await route.handler(request(method, body), {
      writeHead(value) { status = value }, end(value) { text = value ?? '' },
    })
    return { status, body: JSON.parse(text) }
  }

  it('persists partial per-Harness model changes, and rejects invalid patches without discarding confirmed choices', async () => {
    const save = (patch: unknown) => call(BRIDGE_SETTINGS_ROUTE, 'POST', patch)
    const read = () => call(BRIDGE_SETTINGS_ROUTE, 'GET')
    expect((await save({ modelAvailability: { cursor: { common: false, second: false }, grok: { common: false } } })).status).toBe(200)
    expect((await save({ modelAvailability: { cursor: { common: true }, dsh: { common: false } } })).status).toBe(200)
    expect((await save({ modelAvailability: { grok: { common: 'true' } } })).status).toBe(400)
    expect((await read()).body.settings.modelAvailability).toEqual({
      cursor: { common: true, second: false }, grok: { common: false }, dsh: { common: false },
    })
  })

  it('lists individual approval ids including unshared and automatically shared tools without changing settings', async () => {
    catalog.available = ['present', 'mcp__a__read', 'mcp__b__read']
    const before = (await call(AUTO_APPROVE_SETTINGS_ROUTE, 'GET')).body.settings
    expect((await call(APPROVAL_TOOL_CATALOG_ROUTE, 'GET')).body.map((row: { name: string }) => row.name)).toEqual([...catalog.available, 'dsh_notes_read', 'dsh_context_read', 'skill'])
    expect((await call(AUTO_APPROVE_SETTINGS_ROUTE, 'GET')).body.settings).toEqual(before)
    await call(AUTO_APPROVE_SETTINGS_ROUTE, 'POST', { ...before, allowedDshTools: ['mcp__a__read', 'mcp__a__read'], allowList: ['keep'] })
    expect((await call(AUTO_APPROVE_SETTINGS_ROUTE, 'GET')).body.settings).toMatchObject({ allowedDshTools: ['mcp__a__read'], allowList: ['keep'] })
  })

  it('lists preset-registered web tools in both settings without sharing or approving them', async () => {
    const standard = {}
    const ptc = {}
    const disposed = vi.fn(async () => {})
    catalog.scoped.set(standard, ['bash', 'web_search', 'web_fetch'])
    catalog.scoped.set(ptc, ['web_search'])
    const acquireScope = vi.fn(async (id: string) => {
      if (id === 'removed') throw new Error('preset removed after listing')
      return { key: id === 'standard' ? standard : ptc, [Symbol.asyncDispose]: disposed }
    })
    class Presets extends Service {
      constructor() { super(ctx, 'agentPresets') }
      async list() {
        return [{ id: 'broken', broken: 'not loaded' }, { id: 'removed' }, { id: 'standard' }, { id: 'ptc' }]
      }
      acquireScope = acquireScope
    }
    new Presets()

    const approval = await call(APPROVAL_TOOL_CATALOG_ROUTE, 'GET')
    expect(approval.status).toBe(200)
    expect(approval.body.map((row: { name: string }) => row.name)).toEqual([
      'present', 'bash', 'web_search', 'web_fetch', 'dsh_notes_read', 'dsh_context_read', 'skill',
    ])
    const shared = await call(SHARED_TOOLS_CATALOG_ROUTE, 'GET')
    expect(shared).toEqual({ status: 200, body: { automaticallyShared: [], groups: [{
      id: 'core', kind: 'core', tools: ['bash', 'web_search', 'web_fetch'].map(name => ({ name, description: name, shared: false })),
    }] } })
    expect(acquireScope).not.toHaveBeenCalledWith('broken')
    expect(disposed).toHaveBeenCalledTimes(4)

    await call(BRIDGE_SETTINGS_ROUTE, 'POST', { sharedTools: { web_search: true } })
    expect((await call(SHARED_TOOLS_CATALOG_ROUTE, 'GET')).body.groups[0].tools).toContainEqual({
      name: 'web_search', description: 'web_search', shared: true,
    })
    expect((await call(AUTO_APPROVE_SETTINGS_ROUTE, 'GET')).body.settings.allowedDshTools).not.toContain('web_search')
  })

  it('exposes the enabled default template on the registered settings endpoint', async () => {
    const answer = await call(BRIDGE_SETTINGS_ROUTE, 'GET')
    expect(answer).toMatchObject({ status: 200, body: { settings: { systemPromptAppend: { enabled: true, text: DEFAULT_SYSTEM_PROMPT } } } })
  })

  it('validates the complete team catalog and preserves it through unrelated patches', async () => {
    const team = { members: [{ id: 'reviewer', name: '审查员', harness: 'codex', model: 'gpt-5.6-luna', description: '只读代码审查', instructions: 'Do not edit files.' }], allowSubagents: false }
    const expectedTeamRevision = (await call(BRIDGE_SETTINGS_ROUTE, 'GET')).body.teamRevision
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', { team, expectedTeamRevision })).status).toBe(200)
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', { team: { members: [] }, expectedTeamRevision })).status).toBe(409)
    await call(BRIDGE_SETTINGS_ROUTE, 'POST', { rememberSelection: false })
    expect(readRemoteBridgeSettings().team).toEqual(team)
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', { team: { ...team, members: [...team.members, ...team.members] } })).status).toBe(400)
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', { team: { ...team, allowSubagents: 'yes' } })).status).toBe(400)
    expect(readRemoteBridgeSettings().team).toEqual(team)
  })

  it('defaults tracing to off and accepts only an explicit boolean toggle', async () => {
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'GET')).body).not.toHaveProperty('debugOutgoingInstructions')
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', { debugOutgoingInstructions: true })).status).toBe(200)
    expect(readRemoteBridgeSettings().debugOutgoingInstructions).toBe(true)
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', { debugOutgoingInstructions: 'yes' })).status).toBe(400)
    await call(BRIDGE_SETTINGS_ROUTE, 'POST', { rememberSelection: false })
    expect(readRemoteBridgeSettings().debugOutgoingInstructions).toBe(true)
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', { debugOutgoingInstructions: false })).status).toBe(200)
    expect(readRemoteBridgeSettings().debugOutgoingInstructions).toBeUndefined()
  })

  it('merges individual prompt fields and preserves other Harnesses and unrelated stored data', async () => {
    writeRemoteBridgeSettings({
      dshRemoteMode: 'native',
      systemPromptAppend: { enabled: false, text: 'Shared custom' },
      harnessSystemPrompts: { claude: { text: 'Claude custom' }, codex: { enabled: false, text: 'Codex custom' } },
      materializedSkills: ['keep-me'],
    })
    const answer = await call(BRIDGE_SETTINGS_ROUTE, 'POST', {
      systemPromptAppend: { enabled: true }, harnessSystemPrompts: { codex: { enabled: true } },
    })
    expect(answer).toMatchObject({ status: 200, body: {
      systemPromptAppend: { enabled: true, text: 'Shared custom' },
      harnessSystemPrompts: { claude: { text: 'Claude custom' }, codex: { enabled: true, text: 'Codex custom' } },
    } })
    expect(readRemoteBridgeSettings().materializedSkills).toEqual(['keep-me'])
  })

  it('preserves other model defaults while clearing only the selected Harness model', async () => {
    writeRemoteBridgeSettings({ dshRemoteMode: 'native', defaults: { codex: { model: 'old' }, claude: { model: 'keep' } }, disabled: { claude: true } })
    expect(await call(BRIDGE_SETTINGS_ROUTE, 'POST', { defaults: { codex: {} }, disabled: { zcode: true } }))
      .toMatchObject({ status: 200, body: { defaults: { codex: {}, claude: { model: 'keep' } }, disabled: { claude: true, zcode: true } } })
    expect(readRemoteBridgeSettings().defaults).toEqual({ codex: {}, claude: { model: 'keep' } })
  })

  it.each([null, [], { systemPromptAppend: { enabled: 'yes' } }, { harnessSystemPrompts: { claude: { text: 3 } } }, { harnessSystemPrompts: { typo: {} } }])
    ('rejects malformed HTTP prompt settings without writing them: %j', async body => {
      const before = readRemoteBridgeSettings()
      expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', body)).status).toBe(400)
      expect(readRemoteBridgeSettings()).toEqual(before)
    })

  it('does not offer the automatic delivery tool as an optional shared tool', async () => {
    const answer = await call(SHARED_TOOLS_CATALOG_ROUTE, 'GET')
    expect(answer).toMatchObject({ status: 200, body: { groups: [{ id: 'core', tools: [{ name: 'bash' }] }] } })
    expect(JSON.stringify(answer.body)).not.toContain('present')
  })

  it('keeps configured member tools automatic and preserves optional official controls without members', async () => {
    const always = [...TEMPLATE_TOOLS, INTERRUPT_MEMBER_TOOL]
    const names = [...always, ...MEMBER_TOOLS, ...MEMBER_CONTROL_TOOLS]
    catalog.available = [...catalog.available, ...names]
    const member = { id: 'reviewer', name: '审查员', harness: 'codex', model: 'custom-model', description: '只读审查', instructions: '' }
    const first = await call(BRIDGE_SETTINGS_ROUTE, 'POST', { team: { members: [member] }, expectedTeamRevision: (await call(BRIDGE_SETTINGS_ROUTE, 'GET')).body.teamRevision })
    expect(await call(SHARED_TOOLS_CATALOG_ROUTE, 'GET')).toEqual({
      status: 200,
      body: {
        automaticallyShared: names.map(name => `dsh_tool_${name}`),
        groups: [{ id: 'core', kind: 'core', tools: [{ name: 'bash', description: 'bash', shared: false }] }],
      },
    })
    await call(BRIDGE_SETTINGS_ROUTE, 'POST', { team: { members: [] }, expectedTeamRevision: first.body.teamRevision })
    const cleared = await call(SHARED_TOOLS_CATALOG_ROUTE, 'GET')
    expect(cleared.body.automaticallyShared).toEqual(always.map(name => `dsh_tool_${name}`))
    expect(cleared.body.groups[0].tools.map((tool: { name: string }) => tool.name)).toEqual(['bash', ...MEMBER_TOOLS, ...MEMBER_CONTROL_TOOLS])
  })
})
