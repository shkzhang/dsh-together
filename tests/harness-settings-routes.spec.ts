import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AutoApproveReviewer, AutoApproveSettingsStore } from '../src/auto-approve.ts'
import { registerControlRoutes, type ControlRouteHost } from '../src/control-routes.ts'
import { BRIDGE_SETTINGS_ROUTE, SHARED_TOOLS_CATALOG_ROUTE } from '../src/invocations.ts'
import { readRemoteBridgeSettings, writeRemoteBridgeSettings } from '../src/remote-bridge.ts'
import { DEFAULT_SYSTEM_PROMPT } from '../src/system-prompts.ts'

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
  constructor(ctx: Context) { super(ctx, 'tools') }
  schemas() { return ['present', 'bash'].map(name => ({ name, description: name })) }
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
  let dispose: readonly (() => void)[]

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'fh-settings-routes-'))
    vi.stubEnv('DSH_HOME', root)
    ctx = new Context()
    host = new WebHost(ctx)
    new CatalogTools(ctx)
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

  it('exposes the enabled default template on the registered settings endpoint', async () => {
    const answer = await call(BRIDGE_SETTINGS_ROUTE, 'GET')
    expect(answer).toMatchObject({ status: 200, body: { settings: { systemPromptAppend: { enabled: true, text: DEFAULT_SYSTEM_PROMPT } } } })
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
})
