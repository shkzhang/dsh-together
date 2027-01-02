import { DOWNLOAD_SETTINGS_ROUTE } from '../src/download-settings.ts'
import { createDownloadNetwork } from '../src/public-download.ts'
import { CLI_INSTALL_ROUTE, type CliInstallPlan, type CliInstallResult } from '../src/cli-install-contract.ts'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AutoApproveReviewer, AutoApproveSettingsStore } from '../src/auto-approve.ts'
import { registerControlRoutes, type ControlRouteHost } from '../src/control-routes.ts'
import type { RuntimePathHarnessId } from '../src/harness-ids.ts'
import {
  APPROVAL_TOOL_CATALOG_ROUTE, AUTO_APPROVE_REVIEWS_ROUTE, AUTO_APPROVE_SETTINGS_ROUTE, BRIDGE_SETTINGS_ROUTE,
  DESKTOP_RUNTIME_PATH_HEADER, PROMPT_SECTIONS_CATALOG_ROUTE, SHARED_CAPABILITIES_CATALOG_ROUTE, SHARED_TOOLS_CATALOG_ROUTE,
} from '../src/invocations.ts'
import { readRemoteBridgeSettings, remoteBridgeSettingsPath, writeRemoteBridgeSettings } from '../src/remote-bridge.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { MODEL_INSIGHTS_ROUTE } from '../src/model-insights.ts'
import { PLUGIN_RELEASES_ROUTE, PLUGIN_UPDATE_ROUTE, type PluginRelease, type PluginReleaseCatalog } from '../src/plugin-update-contract.ts'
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

class Connection extends Service {
  constructor(ctx: Context) { super(ctx, 'connection') }
  admit(request: RouteRequest) {
    return request.headers?.cookie === 'session=allowed' ? { peer: {} } : { rejection: 401 }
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

type RouteRequest = Parameters<Route['handler']>[0]
const localBrowser = {
  headers: { host: '127.0.0.1:1234', origin: 'http://127.0.0.1:1234', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
  socket: { remoteAddress: '127.0.0.1' },
} satisfies Pick<RouteRequest, 'headers' | 'socket'>

function request(method: string, body?: unknown, source?: Pick<RouteRequest, 'headers' | 'socket'>): RouteRequest {
  const listeners = new Map<string, (value?: unknown) => void>()
  return {
    ...source,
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
  let reviewer: AutoApproveReviewer
  let dispose: readonly (() => void)[]
  const cliPlan = vi.fn(async (): Promise<CliInstallPlan> => ({ kind: 'manual', reason: 'platform', url: 'https://cursor.com' }))
  const cliInstall = vi.fn(async (): Promise<CliInstallResult> => ({ status: 'ready', version: '1.2.3' }))
  const checkPluginUpdate = vi.fn<() => Promise<PluginRelease>>()
  const listPluginReleases = vi.fn<(options?: { readonly includeBeta?: boolean }) => Promise<PluginReleaseCatalog>>()

  const modelsChanged = vi.fn()
  const refreshClaudeDiscovery = vi.fn(async () => {})
  const refreshRuntimeDiscovery = vi.fn(async (id: RuntimePathHarnessId) => readRemoteBridgeSettings().runtimePaths?.[id])
  beforeEach(async () => {
    modelsChanged.mockClear()
    refreshClaudeDiscovery.mockClear()
    refreshRuntimeDiscovery.mockClear()
    root = await mkdtemp(join(tmpdir(), 'fh-settings-routes-'))
    vi.stubEnv('DSH_HOME', root)
    ctx = new Context()
    cliPlan.mockClear()
    cliInstall.mockClear()
    checkPluginUpdate.mockReset().mockResolvedValue({ tag: 'v1.2.3' })
    listPluginReleases.mockReset().mockResolvedValue({
      latestStable: '1.2.3',
      latestBeta: '1.2.4-beta.1',
      releases: [{ version: '1.2.3', tag: 'v1.2.3', prerelease: false, source: 'github' }],
    })
    host = new WebHost(ctx)
    catalog = new CatalogTools(ctx)
    reviewer = new AutoApproveReviewer(ctx, new AutoApproveSettingsStore(join(root, 'approvals.json')), {
      autoApprovePresets: [], permissionDefaults: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
      presets: () => undefined,
    }, join(root, 'audit.jsonl'))
    dispose = registerControlRoutes(ctx, reviewer, { onCatalogSettingsChanged: modelsChanged, federatedRoot: join(root, 'federated-harness'), localHarnesses: async () => ['cursor'],
      network: createDownloadNetwork(root, 1000),
      cliInstaller: { plan: cliPlan, install: cliInstall, pending: async () => null, progress: () => null },
      checkPluginUpdate,
      listPluginReleases,
      refreshClaudeDiscovery,
      refreshRuntimeDiscovery: async id => { await refreshRuntimeDiscovery(id) },
      canSetRuntimePath: id => id === 'codex' || id === 'zcode' || id === 'antigravity' })
  })

  afterEach(async () => {
    for (const release of dispose) release()
    await reviewer.dispose()
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  async function call(path: string, method: string, body?: unknown, source?: Pick<RouteRequest, 'headers' | 'socket'>, peer?: unknown) {
    const route = host.routes.get(new URL(path, 'http://localhost').pathname)
    if (route === undefined) throw new Error(`route missing: ${path}`)
    let status = 0
    let text = ''
    await route.handler({ ...request(method, body, source), url: path }, {
      writeHead(value) { status = value }, end(value) { text = value ?? '' },
    }, peer)
    return { status, body: JSON.parse(text) }
  }

  it('awaits review lookup by call, exact action fallback and exclusive session cursor', async () => {
    const record = { sessionId: 'a', id: 'id', toolName: 'bash', status: 'denied', source: 'list', startedAt: 10, callId: 'one', action: 'x y' }
    await writeFile(join(root, 'audit.jsonl'), `${JSON.stringify(record)}\n`)
    const reviews = async (query: string) => (await call(`${AUTO_APPROVE_REVIEWS_ROUTE}?${query}`, 'GET')).body.reviews
    expect(await reviews('callId=one&action=other')).toEqual([record])
    expect(await reviews('callId=missing&action=x%20y')).toEqual([record])
    expect(await reviews('sessionId=a&since=9')).toEqual([record])
    expect(await reviews('sessionId=a&since=10')).toEqual([])
  })

  it('keeps experimental features off by default and persists local boolean toggles', async () => {
    const off = { expEnabled: false }
    const get = async () => (await call(BRIDGE_SETTINGS_ROUTE, 'GET')).body
    const save = (body: object) => call(BRIDGE_SETTINGS_ROUTE, 'POST', body, localBrowser, {})
    expect(await get()).toMatchObject({ settings: off, defaults: off })
    for (const body of [{ expEnabled: 'true' }, { expEnabled: 1 }, { expEnabled: null }]) {
      expect((await save(body)).status).toBe(400)
    }
    expect((await save({ expEnabled: true })).body).toMatchObject({ expEnabled: true })
    await call(BRIDGE_SETTINGS_ROUTE, 'POST', { debugOutgoingInstructions: true })
    expect(readRemoteBridgeSettings()).toMatchObject({ expEnabled: true, debugOutgoingInstructions: true })
    expect((await save({ expEnabled: false })).body).toMatchObject({ expEnabled: false, debugOutgoingInstructions: true })
    expect(JSON.parse(await readFile(remoteBridgeSettingsPath(), 'utf8'))).toMatchObject({ expEnabled: false })
  })

  it('requires a local admitted origin or authenticated Desktop marker to edit experiments', async () => {
    new Connection(ctx)
    const patch = { expEnabled: true }
    const write = (source: Pick<RouteRequest, 'headers' | 'socket'>, peer?: unknown) => call(BRIDGE_SETTINGS_ROUTE, 'PUT', patch, source, peer)
    expect((await write(localBrowser)).status).toBe(403)
    expect((await write({ ...localBrowser, socket: { remoteAddress: '192.0.2.2' } }, {})).status).toBe(403)
    expect((await write({ ...localBrowser, headers: { ...localBrowser.headers, origin: 'https://example.org' } }, {})).status).toBe(403)
    const desktop = { ...localBrowser, headers: { host: localBrowser.headers.host, 'content-type': 'application/json', [DESKTOP_RUNTIME_PATH_HEADER]: '1' } }
    expect((await write(desktop)).status).toBe(403)
    expect((await write(desktop, {})).status).toBe(200)
  })

  it('serves the offline snapshot and rejects writes to the public model information route', async () => {
    const { status, body } = await call(MODEL_INSIGHTS_ROUTE, 'GET')
    expect(status).toBe(200)
    expect(body.version).toBe(1)
    expect(body.models).toContainEqual(expect.objectContaining({ id: 'openai/gpt-5.6-luna' }))
    expect((await call(MODEL_INSIGHTS_ROUTE, 'POST')).status).toBe(405)
  })

  it('checks a plugin release only for an authenticated browser GET', async () => {
    new Connection(ctx)
    expect(checkPluginUpdate).not.toHaveBeenCalled()
    expect((await call(PLUGIN_UPDATE_ROUTE, 'GET', undefined, localBrowser)).status).toBe(403)
    const local = { ...localBrowser, headers: { ...localBrowser.headers, cookie: 'session=allowed' } }
    expect((await call(PLUGIN_UPDATE_ROUTE, 'POST', undefined, local)).status).toBe(405)
    expect(checkPluginUpdate).not.toHaveBeenCalled()
    expect(await call(PLUGIN_UPDATE_ROUTE, 'GET', undefined, local)).toEqual({ status: 200, body: { tag: 'v1.2.3' } })
    expect(checkPluginUpdate).toHaveBeenCalledTimes(1)
    expect(cliInstall).not.toHaveBeenCalled()
  })

  it('accepts DSH 0.3.0+ webServer-admitted peers even when connection.admit throws without inject', async () => {
    const admit = vi.fn(() => { throw new Error('cannot get property "connection.authentication" without inject') })
    ctx.provide('connection', { admit })
    const livePeer = { signal: new AbortController().signal }
    const aborted = new AbortController()
    aborted.abort()

    expect((await call(PLUGIN_UPDATE_ROUTE, 'GET', undefined, localBrowser)).status).toBe(403)
    expect((await call(PLUGIN_UPDATE_ROUTE, 'GET', undefined, localBrowser, { signal: aborted.signal })).status).toBe(403)
    expect(await call(PLUGIN_UPDATE_ROUTE, 'GET', undefined, localBrowser, livePeer)).toEqual({ status: 200, body: { tag: 'v1.2.3' } })

    const desktopHeaders = { host: '127.0.0.1:1234', 'content-type': 'application/json', [DESKTOP_RUNTIME_PATH_HEADER]: '1' }
    const desktop = { headers: desktopHeaders, socket: { remoteAddress: '127.0.0.1' } }
    expect((await call(CLI_INSTALL_ROUTE, 'POST', { action: 'plan', harness: 'codex' }, desktop)).status).toBe(403)
    expect((await call(CLI_INSTALL_ROUTE, 'POST', { action: 'plan', harness: 'codex' }, desktop, livePeer)).status).toBe(200)

    const core = join(root, 'zcode-peer.cjs')
    await writeFile(core, '')
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', { runtimePaths: { zcode: core } }, desktop)).status).toBe(403)
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', { runtimePaths: { zcode: core } }, desktop, livePeer)).status).toBe(200)
    expect(admit).toHaveBeenCalled()
  })

  it('returns a retryable failure without exposing the upstream error', async () => {
    new Connection(ctx)
    const local = { ...localBrowser, headers: { ...localBrowser.headers, cookie: 'session=allowed' } }
    checkPluginUpdate.mockRejectedValueOnce(new Error('private transport detail'))
    expect(await call(PLUGIN_UPDATE_ROUTE, 'GET', undefined, local)).toEqual({
      status: 503, body: { error: 'PLUGIN_UPDATE_CHECK_FAILED' },
    })
    expect((await call(PLUGIN_UPDATE_ROUTE, 'GET', undefined, local)).status).toBe(200)
  })

  it('serves the multi-version release catalog only for an authenticated browser GET', async () => {
    new Connection(ctx)
    expect(listPluginReleases).not.toHaveBeenCalled()
    expect((await call(PLUGIN_RELEASES_ROUTE, 'GET', undefined, localBrowser)).status).toBe(403)
    const local = { ...localBrowser, headers: { ...localBrowser.headers, cookie: 'session=allowed' } }
    expect((await call(PLUGIN_RELEASES_ROUTE, 'POST', undefined, local)).status).toBe(405)
    expect(await call(PLUGIN_RELEASES_ROUTE, 'GET', undefined, local)).toEqual({
      status: 200,
      body: {
        latestStable: '1.2.3',
        latestBeta: '1.2.4-beta.1',
        releases: [{ version: '1.2.3', tag: 'v1.2.3', prerelease: false, source: 'github' }],
      },
    })
    expect(listPluginReleases).toHaveBeenLastCalledWith(undefined)
    expect((await call(`${PLUGIN_RELEASES_ROUTE}?includeBeta=1`, 'GET', undefined, local)).status).toBe(200)
    expect(listPluginReleases).toHaveBeenLastCalledWith({ includeBeta: true })
    listPluginReleases.mockRejectedValueOnce(new Error('secret'))
    expect(await call(PLUGIN_RELEASES_ROUTE, 'GET', undefined, local)).toEqual({
      status: 503,
      body: { error: 'PLUGIN_RELEASES_LOOKUP_FAILED' },
    })
  })

  it('returns host discovery without allowing the client to change or store it', async () => {
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'GET')).body.settings.detectedHarnesses).toEqual(['cursor'])
    const saved = await call(BRIDGE_SETTINGS_ROUTE, 'POST', { disabled: { cursor: true }, detectedHarnesses: ['grok'] })
    expect(saved.status).toBe(200)
    expect(modelsChanged).toHaveBeenCalledOnce()
    expect(saved.body).toMatchObject({ detectedHarnesses: ['cursor'], disabled: { cursor: true } })
    const stored = JSON.parse(await readFile(remoteBridgeSettingsPath(), 'utf8'))
    expect(stored).not.toHaveProperty('detectedHarnesses')
  })

  it('persists githubStarClicked on this device and preserves it across unrelated saves', async () => {
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', { githubStarClicked: 'yes' })).status).toBe(400)
    const clicked = await call(BRIDGE_SETTINGS_ROUTE, 'POST', { githubStarClicked: true })
    expect(clicked.status).toBe(200)
    expect(clicked.body.githubStarClicked).toBe(true)
    const afterUnrelated = await call(BRIDGE_SETTINGS_ROUTE, 'POST', { rememberSelection: false })
    expect(afterUnrelated.status).toBe(200)
    expect(afterUnrelated.body.githubStarClicked).toBe(true)
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'GET')).body.settings.githubStarClicked).toBe(true)
  })

  it('restricts download diagnostics to authenticated local clients, fixed URLs and credential-free settings', async () => {
    new Connection(ctx)
    const local = { ...localBrowser, headers: { ...localBrowser.headers, cookie: 'session=allowed' } }
    const post = (data: object) => call(DOWNLOAD_SETTINGS_ROUTE, 'POST', data, local)
    expect((await call(DOWNLOAD_SETTINGS_ROUTE, 'GET')).status).toBe(405)
    expect((await call(DOWNLOAD_SETTINGS_ROUTE, 'POST', { action: 'check' }, localBrowser)).status).toBe(403)
    expect((await post({ action: 'check', url: 'https://example.org' })).status).toBe(400)
    for (const address of ['http://foo:bar@localhost:1080', 'file:///private', 'http://localhost:0', 'http://localhost:99999']) {
      expect((await post({ action: 'save', choice: { mode: 'manual', address } })).status).toBe(400)
    }
    const choice = { mode: 'manual', address: 'http://localhost:1080' }
    expect((await post({ action: 'save', choice })).body).toEqual({ choice, proxy: 'manual' })
    expect((await post({ action: 'status' })).body).toEqual({ choice, proxy: 'manual' })
    expect((await post({ action: 'save', choice: { mode: 'direct' } })).body.proxy).toBe('direct')
  })

  it('protects the CLI route and admits only a fixed Harness and confirmation token', async () => {
    new Connection(ctx)
    const local = { ...localBrowser, headers: { ...localBrowser.headers, cookie: 'session=allowed' } }
    const plan = { action: 'plan', harness: 'codex' }
    expect((await call(CLI_INSTALL_ROUTE, 'GET')).status).toBe(405)
    expect((await call(CLI_INSTALL_ROUTE, 'POST', plan, localBrowser)).status).toBe(403)
    expect((await call(CLI_INSTALL_ROUTE, 'POST', { ...plan, action: 'pending' }, localBrowser)).status).toBe(403)
    expect((await call(CLI_INSTALL_ROUTE, 'POST', { ...plan, action: 'pending' }, local)).status).toBe(200)
    expect((await call(CLI_INSTALL_ROUTE, 'POST', { ...plan, action: 'pending', ticket: 'bad' }, local)).status).toBe(400)
    expect((await call(CLI_INSTALL_ROUTE, 'POST', plan, { ...local, headers: { ...local.headers, origin: 'https://example.test' } })).status).toBe(403)
    expect((await call(CLI_INSTALL_ROUTE, 'POST', plan, { ...local, socket: { remoteAddress: '192.0.2.1' } })).status).toBe(403)
    expect((await call(CLI_INSTALL_ROUTE, 'POST', { ...plan, command: 'custom' }, local)).status).toBe(400)
    expect((await call(CLI_INSTALL_ROUTE, 'POST', { ...plan, harness: 'zcode' }, local)).status).toBe(400)
    expect((await call(CLI_INSTALL_ROUTE, 'POST', { ...plan, action: 'install' }, local)).status).toBe(400)
    expect(cliPlan).not.toHaveBeenCalled()
    expect(cliInstall).not.toHaveBeenCalled()
    expect((await call(CLI_INSTALL_ROUTE, 'POST', plan, local)).status).toBe(200)
    expect(cliPlan).toHaveBeenCalledWith('codex')
    const ticket = '2fc31df7-1878-4f96-af04-6821f36ee189'
    const desktop = { socket: local.socket, headers: { host: local.headers.host, 'content-type': 'application/json',
      cookie: local.headers.cookie, [DESKTOP_RUNTIME_PATH_HEADER]: '1' } }
    const progress = { ...plan, action: 'progress' }
    expect((await call(CLI_INSTALL_ROUTE, 'POST', progress, desktop)).status).toBe(400)
    expect((await call(CLI_INSTALL_ROUTE, 'POST', { ...progress, ticket }, localBrowser)).status).toBe(403)
    expect((await call(CLI_INSTALL_ROUTE, 'POST', { ...progress, ticket }, desktop)).status).toBe(200)
    expect(cliInstall).not.toHaveBeenCalled()
    expect((await call(CLI_INSTALL_ROUTE, 'POST', { action: 'install', harness: 'codex', ticket }, desktop)).status).toBe(200)
    expect(cliInstall).toHaveBeenCalledWith('codex', ticket)
  })

  it.each(['ready', 'throw'])('waits for a long installation without reusing its confirmation: %s', async scenario => {
    new Connection(ctx)
    const local = { ...localBrowser, headers: { ...localBrowser.headers, cookie: 'session=allowed' } }
    const ticket = '2fc31df7-1878-4f96-af04-6821f36ee189'
    const body = { action: 'install', harness: 'codex', ticket }
    const result = { ...body, action: 'result' }
    const install = Promise.withResolvers<CliInstallResult>()
    cliInstall.mockImplementationOnce(() => install.promise)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      expect(await call(CLI_INSTALL_ROUTE, 'POST', result, local)).toMatchObject({ body: { status: 'expired' } })
      for (let i = 0; i < 11; i++) {
        const waiting = call(CLI_INSTALL_ROUTE, 'POST', i === 0 ? body : result, local)
        await vi.advanceTimersByTimeAsync(30_000)
        expect(await waiting).toEqual({ status: 202, body: { status: 'installing' } })
      }
      expect((await call(CLI_INSTALL_ROUTE, 'POST', result, localBrowser)).status).toBe(403)
      expect((await call(CLI_INSTALL_ROUTE, 'POST', { ...result, ticket: 'bad' }, local)).status).toBe(400)
      for (const other of [{ harness: 'kimi' }, { ticket: '3' + ticket.slice(1) }]) {
        expect((await call(CLI_INSTALL_ROUTE, 'POST', { ...result, ...other }, local)).body.status).toBe('expired')
      }
      expect(cliInstall).toHaveBeenCalledTimes(1)
      cliInstall.mockResolvedValueOnce({ status: 'busy' })
      expect((await call(CLI_INSTALL_ROUTE, 'POST', body, local)).body.status).toBe('busy')
      if (scenario === 'throw') install.reject(new Error('unexpected installer error'))
      else install.resolve({ status: 'ready' })
      expect(await call(CLI_INSTALL_ROUTE, 'POST', result, local)).toEqual({
        status: 200, body: { status: scenario === 'throw' ? 'install-failed' : 'ready' },
      })
      expect(cliInstall).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(0)
    } finally { install.resolve({ status: 'ready' }); vi.useRealTimers() }
  })

  it('accepts atomic Claude source changes only from authenticated local settings', async () => {
    const path = join(root, 'Claude Code.exe')
    await writeFile(path, '', { mode: 0o700 })
    const save = (claudeRuntime: object, source: Pick<RouteRequest, 'headers' | 'socket'> = localBrowser) =>
      call(BRIDGE_SETTINGS_ROUTE, 'POST', { claudeRuntime }, source)
    expect((await save({ source: 'system' }, { ...localBrowser, socket: { remoteAddress: '192.0.2.1' } })).status).toBe(403)
    expect((await save({ source: 'custom', path })).body.claudeRuntime).toEqual({ source: 'custom', path })
    for (const bad of [{ source: 'custom', path: 'claude' }, { source: 'custom', path: `${path}.missing` }, { source: 'system', path }, { source: 'other' }]) {
      expect((await save(bad)).status).toBe(400)
    }
    expect(refreshClaudeDiscovery).toHaveBeenCalledOnce()
    expect(readRemoteBridgeSettings().claudeRuntime).toEqual({ source: 'custom', path })
    for (const source of ['system', 'managed', 'sdk']) {
      expect((await save({ source })).body.claudeRuntime).toEqual({ source })
      expect(readRemoteBridgeSettings().claudeRuntime).toEqual({ source })
    }
  })

  it('refreshes Antigravity discovery only after a new local CLI path or a clear commits', async () => {
    const cli = join(root, 'agy.exe')
    const desktop = join(root, 'ANTIGRAVITY.exe')
    await writeFile(cli, '', { mode: 0o700 })
    await writeFile(desktop, '', { mode: 0o700 })
    const save = (antigravity: string) => call(BRIDGE_SETTINGS_ROUTE, 'POST', { runtimePaths: { antigravity } }, localBrowser)
    expect((await save(desktop)).status).toBe(400)
    expect(refreshRuntimeDiscovery).not.toHaveBeenCalled()
    expect((await save(cli)).body.runtimePaths).toEqual({ antigravity: cli })
    expect((await save(cli)).status).toBe(200)
    expect((await save(desktop)).status).toBe(400)
    expect(readRemoteBridgeSettings().runtimePaths).toEqual({ antigravity: cli })
    expect((await save('')).body.runtimePaths).toEqual({})
    expect(await Promise.all(refreshRuntimeDiscovery.mock.results.map(result => result.value))).toEqual([cli, undefined])
    expect(refreshClaudeDiscovery).not.toHaveBeenCalled()
  })

  it('stores only existing local runtime paths and clears one without dropping others', async () => {
    const cli = join(root, 'local Codex.exe')
    const core = join(root, 'zcode.cjs')
    await writeFile(cli, '', { mode: 0o700 })
    await writeFile(core, '')
    const save = (runtimePaths: object, source: Pick<RouteRequest, 'headers' | 'socket'> = localBrowser) =>
      call(BRIDGE_SETTINGS_ROUTE, 'POST', { runtimePaths }, source)
    expect((await save({ codex: cli }, { ...localBrowser, headers: { ...localBrowser.headers, origin: 'https://example.test' } })).status).toBe(403)
    expect((await save({ codex: cli }, { ...localBrowser, socket: { remoteAddress: '192.0.2.1' } })).status).toBe(403)
    expect((await save({ cursor: cli })).status).toBe(400)
    expect((await save({ claude: cli })).status).toBe(400)
    expect((await save({ codex: cli, zcode: join(root, 'absent.cjs') })).status).toBe(400)
    expect(readRemoteBridgeSettings().runtimePaths).toBeUndefined()
    expect((await save({ codex: cli, zcode: core })).body.runtimePaths).toEqual({ codex: cli, zcode: core })
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', { disabled: { cursor: true } })).body.runtimePaths).toEqual({ codex: cli, zcode: core })
    expect((await save({ codex: ' ' })).body.runtimePaths).toEqual({ zcode: core })
    expect((await save({ zcode: '' })).body.runtimePaths).toEqual({})
    expect(refreshRuntimeDiscovery.mock.calls).toEqual([['codex'], ['zcode'], ['codex'], ['zcode']])
    expect(readRemoteBridgeSettings().runtimePaths).toBeUndefined()
  })

  it('admits Desktop proxy path writes only with local Host authentication', async () => {
    const core = join(root, 'zcode.cjs')
    await writeFile(core, '')
    const payload = { runtimePaths: { zcode: core } }
    const headers = { host: '127.0.0.1:1234', 'content-type': 'application/json', [DESKTOP_RUNTIME_PATH_HEADER]: '1' }
    const callDesktop = (requestHeaders: RouteRequest['headers'], remoteAddress = '127.0.0.1') =>
      call(BRIDGE_SETTINGS_ROUTE, 'POST', payload, { headers: requestHeaders, socket: { remoteAddress } })
    expect((await callDesktop(headers)).status).toBe(403)
    const admit = vi.fn(({ headers: requestHeaders }: { headers: RouteRequest['headers'] }) =>
      requestHeaders?.cookie === 'fixture=session' ? { peer: {} } : { rejection: 401 })
    ctx.provide('connection', { admit })
    expect((await callDesktop(headers)).status).toBe(403)
    const authenticated = { ...headers, cookie: 'fixture=session' }
    expect((await callDesktop({ ...authenticated, origin: 'https://example.test' })).status).toBe(403)
    expect((await callDesktop({ ...authenticated, host: 'example.test' })).status).toBe(403)
    expect((await callDesktop(authenticated, '192.0.2.1')).status).toBe(403)
    expect((await callDesktop(authenticated)).body.runtimePaths).toEqual(payload.runtimePaths)
    expect(admit).toHaveBeenCalledTimes(2)
  })

  it('persists partial per-Harness model changes, and rejects invalid patches without discarding confirmed choices', async () => {
    const save = (patch: unknown) => call(BRIDGE_SETTINGS_ROUTE, 'POST', patch)
    const read = () => call(BRIDGE_SETTINGS_ROUTE, 'GET')
    expect((await save({ modelAvailability: { cursor: { common: false, second: false }, grok: { common: false } } })).status).toBe(200)
    expect((await save({ modelAvailability: { cursor: { common: true }, dsh: { common: false } } })).status).toBe(200)
    expect((await save({ modelAvailability: { grok: { common: 'true' } } })).status).toBe(400)
    expect(modelsChanged).toHaveBeenCalledTimes(2)
    expect((await read()).body.settings.modelAvailability).toEqual({
      cursor: { common: true, second: false }, grok: { common: false }, dsh: { common: false },
    })
  })

  it('merges appearance fields and rejects malformed edits before writing them', async () => {
    const save = (appearance: unknown) => call(BRIDGE_SETTINGS_ROUTE, 'POST', { appearance })
    expect((await save({ showQuota: false, quotaStyle: 'bar' })).status).toBe(200)
    expect((await save({ harnessOrder: ['zcode', 'dsh'] })).status).toBe(200)
    expect((await save({ pickerLayout: 'sidebar', pickerStyle: 'compact', showPickerSearch: false, runAnimation: 'spin' })).status).toBe(200)
    expect((await save({ modelOrder: { codex: ['a', 'b'], dsh: ['c'] } })).status).toBe(200)
    expect((await save({ modelOrder: { codex: ['b', 'a'] } })).status).toBe(200)
    for (const invalid of [{ showQuota: 'off' }, { quotaStyle: 'numeric' }, { pickerLayout: 'floating' }, { pickerStyle: 'dense' }, { showPickerSearch: 'yes' }, { runAnimation: 'flash' },
      { harnessOrder: ['dsh', 'dsh'] }, { harnessOrder: ['unknown'] }, { modelOrder: { codex: ['a', 'a'] } },
      { modelOrder: { codex: [''] } }, { modelOrder: { unknown: ['a'] } }, null]) {
      expect((await save(invalid)).status).toBe(400)
    }
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'GET')).body.settings.appearance).toEqual({
      showQuota: false, quotaStyle: 'bar', pickerLayout: 'sidebar', pickerStyle: 'compact', showPickerSearch: false, runAnimation: 'spin', harnessOrder: ['zcode', 'dsh'],
      modelOrder: { codex: ['b', 'a'], dsh: ['c'] },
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

  it('exposes the tiered default prompt settings on the registered settings endpoint', async () => {
    const answer = await call(BRIDGE_SETTINGS_ROUTE, 'GET')
    expect(answer).toMatchObject({ status: 200, body: { settings: { promptSettingsVersion: 2, systemPromptAppend: { enabled: true, text: '' } } } })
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

  it('defaults user-message-only forwarding to off and accepts only an explicit boolean toggle', async () => {
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'GET')).body).not.toHaveProperty('userMessageOnly')
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', { userMessageOnly: true })).status).toBe(200)
    expect(readRemoteBridgeSettings().userMessageOnly).toBe(true)
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', { userMessageOnly: 'yes' })).status).toBe(400)
    await call(BRIDGE_SETTINGS_ROUTE, 'POST', { rememberSelection: false })
    expect(readRemoteBridgeSettings().userMessageOnly).toBe(true)
    expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', { userMessageOnly: false })).status).toBe(200)
    expect(readRemoteBridgeSettings().userMessageOnly).toBeUndefined()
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

  it.each([
    null,
    [],
    { systemPromptAppend: { enabled: 'yes' } },
    { systemPromptAppend: { inheritShared: false } },
    { harnessSystemPrompts: { claude: { text: 3 } } },
    { harnessSystemPrompts: { claude: { inheritShared: 'no' } } },
    { harnessSystemPrompts: { typo: {} } },
    { dshPromptSections: 'bad' },
    { dshPromptSections: { shared: { 'tool:bash': 'yes' } } },
    { dshPromptSections: { harnesses: { typo: { 'tool:bash': 'on' } } } },
    { dshPromptSections: { harnesses: { codex: { 'tool:bash': 'maybe' } } } },
  ])
    ('rejects malformed HTTP prompt settings without writing them: %j', async body => {
      const before = readRemoteBridgeSettings()
      expect((await call(BRIDGE_SETTINGS_ROUTE, 'POST', body)).status).toBe(400)
      expect(readRemoteBridgeSettings()).toEqual(before)
    })

  it('merges and clears dshPromptSections, supports inheritShared, and serves the prompt sections catalog route', async () => {
    const first = await call(BRIDGE_SETTINGS_ROUTE, 'POST', {
      dshPromptSections: {
        shared: { 'plugin:alpha': true },
        harnesses: { grok: { 'plugin:alpha': 'off' }, claude: { 'tool:read': 'on' } },
      },
      harnessSystemPrompts: { grok: { inheritShared: false, text: 'Grok only' } },
    })
    expect(first).toMatchObject({
      status: 200,
      body: {
        dshPromptSections: {
          shared: { 'plugin:alpha': true },
          harnesses: { grok: { 'plugin:alpha': 'off' }, claude: { 'tool:read': 'on' } },
        },
        harnessSystemPrompts: { grok: { inheritShared: false, text: 'Grok only' } },
      },
    })

    const cleared = await call(BRIDGE_SETTINGS_ROUTE, 'POST', {
      dshPromptSections: {
        shared: { 'plugin:alpha': false },
        harnesses: { grok: { 'plugin:alpha': 'inherit' }, claude: { 'tool:read': 'inherit' } },
      },
    })
    expect(cleared).toMatchObject({ status: 200, body: { dshPromptSections: {} } })
    expect(readRemoteBridgeSettings().dshPromptSections).toBeUndefined()

    const catalogAnswer = await call(PROMPT_SECTIONS_CATALOG_ROUTE, 'GET')
    expect(catalogAnswer).toMatchObject({
      status: 200,
      body: { source: 'unavailable', sections: [], collaborationPrompt: DEFAULT_SYSTEM_PROMPT },
    })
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
        automaticallyShared: names.map(name => `dt_${name}`),
        groups: [{ id: 'core', kind: 'core', tools: [{ name: 'bash', description: 'bash', shared: false }] }],
      },
    })
    await call(BRIDGE_SETTINGS_ROUTE, 'POST', { team: { members: [] }, expectedTeamRevision: first.body.teamRevision })
    const cleared = await call(SHARED_TOOLS_CATALOG_ROUTE, 'GET')
    expect(cleared.body.automaticallyShared).toEqual(always.map(name => `dt_${name}`))
    expect(cleared.body.groups[0].tools.map((tool: { name: string }) => tool.name)).toEqual(['bash', ...MEMBER_TOOLS, ...MEMBER_CONTROL_TOOLS])
  })

  it('lists active session creation in the always-available footer without moving managed extension tools', async () => {
    const runtime = new FederatedHarnessRuntime(ctx, {
      newConversationDefaults: { harness: 'dsh', mode: 'default' }, maxHistoryMessages: 20,
    })
    catalog.available = ['create_session', 'extension_tool']
    const unshare = runtime.registerAlwaysSharedTools(catalog.available)
    const active = await call(SHARED_CAPABILITIES_CATALOG_ROUTE, 'GET')
    expect(active.body.automaticallyShared).toEqual(['dt_create_session'])
    expect(active.body.bundles).toMatchObject([{ tools: [{ name: 'extension_tool', alwaysShared: true }] }])
    unshare()
    const inactive = await call(SHARED_CAPABILITIES_CATALOG_ROUTE, 'GET')
    expect(inactive.body.automaticallyShared).toEqual([])
    expect(inactive.body.bundles[0].tools).toContainEqual({ name: 'create_session', description: 'create_session', shared: false })
  })

  it('serves the unified shared capabilities catalog pairing MCP tools and official tools', async () => {
    catalog.available = ['present', 'bash', 'mcp__demo__search', 'mcp__demo__fetch']
    const answer = await call(SHARED_CAPABILITIES_CATALOG_ROUTE, 'GET')
    expect(answer.status).toBe(200)
    expect(answer.body.bundles).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'mcp:demo',
        kind: 'mcp',
        label: 'demo',
        tools: [
          { name: 'mcp__demo__fetch', description: 'mcp__demo__fetch', shared: false },
          { name: 'mcp__demo__search', description: 'mcp__demo__search', shared: false },
        ],
      }),
      expect.objectContaining({
        id: 'official:standalone',
        kind: 'official',
        tools: [{ name: 'bash', description: 'bash', shared: false }],
      }),
    ]))
  })
})
