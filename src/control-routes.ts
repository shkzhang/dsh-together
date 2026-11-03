/**
 * Host HTTP surface for the reviewer's settings panel and the review rows the
 * transcript shows. The Web client reads and writes through these routes
 * instead of a Typert namespace, because both consumers are plain browser
 * components on the same origin and the review feed is a poll.
 * @module dsh-federated-harness/control-routes
 */

import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type { ServiceLookup } from './permissions.ts'
import {
  DEFAULT_AUTO_APPROVE_SETTINGS,
  type AutoApproveReview, type AutoApproveReviewer, type AutoApproveSettings,
} from './auto-approve.ts'
import {
  AUTO_APPROVE_REVIEWS_ROUTE, AUTO_APPROVE_SETTINGS_ROUTE, CONTROL_ROUTE_PREFIX,
} from './invocations.ts'
import {
  DEFAULT_REMOTE_BRIDGE_SETTINGS, readRemoteBridgeSettings,
  writeRemoteBridgeSettings, type RemoteBridgeSettings,
} from './remote-bridge.ts'
import { drainOpenFiles, recordOpenFile } from './shared-tools.ts'
import { dshToolCatalog } from './shared-tool-catalog.ts'
import { GOAL_UPDATE_TOOL, OPEN_FILE_TOOL } from './federated-mcp.ts'

export { CONTROL_ROUTE_PREFIX, AUTO_APPROVE_SETTINGS_ROUTE, AUTO_APPROVE_REVIEWS_ROUTE } from './invocations.ts'

/**
 * Extract the MCP server namespace from a registry tool's public name
 * (`mcp__<server>__<tool>`); undefined for tools outside that namespace.
 */
function mcpServerOf(name: string): string | undefined {
  if (!name.startsWith('mcp__')) return undefined
  const rest = name.slice('mcp__'.length)
  const separator = rest.indexOf('__')
  return separator > 0 ? rest.slice(0, separator) : undefined
}

/** Minimal HTTP request shape the route handler reads. */
interface RouteRequest {
  readonly method?: string
  readonly url?: string
  on(event: 'data', listener: (chunk: unknown) => void): unknown
  on(event: 'end', listener: () => void): unknown
  on(event: 'error', listener: (error: unknown) => void): unknown
}

/** Minimal HTTP response shape the route handler writes. */
interface RouteResponse {
  writeHead(status: number, headers: Record<string, string>): void
  end(body?: string): void
}

/** Registrar the DSH web server exposes for host-owned routes. */
export interface ControlRouteHost {
  register(route: {
    readonly kind: 'exact'
    readonly path: string
    readonly handler: (request: RouteRequest, response: RouteResponse) => Promise<void> | void
  }): () => void
}

/** One provider the reviewer may be pointed at, with the models it advertises. */
export interface ProviderCatalogEntry {
  readonly id: string
  readonly name: string
  readonly models: readonly { readonly id: string; readonly name: string }[]
}

/** Shape of the `llm` service these routes read. */
interface LlmCatalogService {
  listProviders(): readonly { readonly id: string; readonly name: string }[]
  listModels(provider: string): Promise<readonly { readonly id: string; readonly name: string }[]>
}

/**
 * How long one provider discovery stays fresh. The panel reads this on open;
 * provider discovery can reach a provider endpoint, so repeated opens must not
 * repeat it.
 */
const PROVIDER_CATALOG_TTL_MS = 60_000

/**
 * Build the reviewer's provider select from the composed LLM service.
 * @param ctx - Context owning the optional `llm` service.
 * @returns a loader that caches one discovery for {@link PROVIDER_CATALOG_TTL_MS}.
 */
function providerCatalog(ctx: Context): () => Promise<readonly ProviderCatalogEntry[]> {
  const llm = (ctx as unknown as { get(key: string): unknown }).get('llm') as LlmCatalogService | undefined
  let cached: { readonly at: number; readonly value: readonly ProviderCatalogEntry[] } | undefined
  return async () => {
    if (llm === undefined) return []
    if (cached !== undefined && Date.now() - cached.at < PROVIDER_CATALOG_TTL_MS) return cached.value
    const value = await Promise.all(llm.listProviders().map(async (provider): Promise<ProviderCatalogEntry> => {
      let models: readonly { readonly id: string; readonly name: string }[] = []
      try {
        models = (await llm.listModels(provider.id)).map(model => ({ id: model.id, name: model.name }))
      } catch (error: unknown) {
        // A provider that cannot answer discovery still selectable: the panel
        // keeps whatever model id is already configured for it.
        ctx.logger.debug('federated-harness: model discovery failed for %s: %s', provider.id, String(error))
      }
      return { id: provider.id, name: provider.name, models }
    }))
    cached = { at: Date.now(), value }
    return value
  }
}

function json(response: RouteResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(JSON.stringify(value))
}

async function readBody(request: RouteRequest): Promise<unknown> {
  const chunks: string[] = []
  await new Promise<void>((resolve, reject) => {
    request.on('data', (chunk) => { chunks.push(String(chunk)) })
    request.on('end', () => { resolve() })
    request.on('error', reject)
  })
  const text = chunks.join('')
  if (text.trim() === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('federated-harness: control request body must be JSON')
  }
}

/**
 * Register the reviewer's settings and review routes.
 * @param ctx - owning Cordis Context; the `webServer` service is optional.
 * @param reviewer - reviewer the routes read and write.
 * @returns disposers for every registered route.
 */
export function registerControlRoutes(ctx: Context, reviewer: AutoApproveReviewer): readonly (() => void)[] {
  const webServer = (ctx as unknown as { get(key: string): unknown }).get('webServer') as
    | ControlRouteHost
    | undefined
  if (webServer === undefined || typeof webServer.register !== 'function') {
    ctx.logger.debug('federated-harness: no web server; the auto-approve settings panel stays hidden')
    return []
  }
  const providers = providerCatalog(ctx)
  const disposers: Array<() => void> = []
  disposers.push(webServer.register({
    kind: 'exact',
    path: AUTO_APPROVE_SETTINGS_ROUTE,
    handler: async (request, response) => {
      const method = request.method ?? 'GET'
      if (method === 'GET' || method === 'HEAD') {
        // The panel offers a "restore defaults" action, so the answer
        // carries the shipped document beside the stored one.
        json(response, 200, {
          settings: await reviewer.settings(),
          defaults: DEFAULT_AUTO_APPROVE_SETTINGS,
          providers: await providers(),
        })
        return
      }
      if (method !== 'POST' && method !== 'PUT') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const saved: AutoApproveSettings = await reviewer.saveSettings(await readBody(request))
        json(response, 200, saved)
      } catch (error: unknown) {
        json(response, 400, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  }))
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/federated-harness/api/remote-bridge/settings',
    handler: async (request, response) => {
      const method = request.method ?? 'GET'
      if (method === 'GET' || method === 'HEAD') {
        json(response, 200, {
          settings: readRemoteBridgeSettings(),
          defaults: DEFAULT_REMOTE_BRIDGE_SETTINGS,
        })
        return
      }
      if (method !== 'POST' && method !== 'PUT') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = await readBody(request) as RemoteBridgeSettings | undefined
        if (body === undefined) {
          json(response, 400, { error: 'JSON body required' })
          return
        }
        if (body.dshRemoteMode !== undefined && body.dshRemoteMode !== 'native' && body.dshRemoteMode !== 'mcp') {
          json(response, 400, { error: 'dshRemoteMode must be "native" or "mcp"' })
          return
        }
        const current = readRemoteBridgeSettings()
        // Panel posts carry one knob at a time; each merges into the stored
        // value so a partial save never drops the other handoff fields.
        const handoff = body.handoff === undefined
          ? current.handoff
          : { ...(current.handoff ?? {}), ...body.handoff }
        const sharedTools = body.sharedTools === undefined
          ? current.sharedTools
          : { ...(current.sharedTools ?? {}), ...body.sharedTools }
        const systemPromptAppend = body.systemPromptAppend === undefined
          ? current.systemPromptAppend
          : { ...(current.systemPromptAppend ?? {}), ...body.systemPromptAppend }
        const saved: RemoteBridgeSettings = {
          dshRemoteMode: body.dshRemoteMode ?? current.dshRemoteMode,
          ...(body.disabled === undefined && current.disabled === undefined ? {} : { disabled: body.disabled ?? current.disabled }),
          ...(body.defaults === undefined && current.defaults === undefined ? {} : { defaults: body.defaults ?? current.defaults }),
          ...(body.rememberSelection === undefined && current.rememberSelection === undefined
            ? {}
            : { rememberSelection: body.rememberSelection ?? current.rememberSelection }),
          ...(handoff === undefined ? {} : { handoff }),
          ...(sharedTools === undefined ? {} : { sharedTools }),
          ...(systemPromptAppend === undefined ? {} : { systemPromptAppend }),
          // `lastSelection` is written by the runtime when a selection commits;
          // a panel save must not drop the recorded selection.
          ...(current.lastSelection === undefined ? {} : { lastSelection: current.lastSelection }),
        }
        writeRemoteBridgeSettings(saved)
        json(response, 200, saved)
      } catch (error: unknown) {
        json(response, 400, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  }))
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/federated-harness/api/shared-tools/open-file',
    handler: async (request, response) => {
      const method = request.method ?? 'GET'
      if (method !== 'POST' && method !== 'PUT') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const body = await readBody(request) as { sessionId?: unknown; path?: unknown } | undefined
        const sessionId = typeof body?.sessionId === 'string' && body.sessionId.length > 0 ? body.sessionId : undefined
        const path = typeof body?.path === 'string' && body.path.trim().length > 0 ? body.path.trim() : undefined
        if (sessionId === undefined || path === undefined) {
          json(response, 400, { error: 'sessionId and path are required' })
          return
        }
        recordOpenFile(sessionId, path)
        json(response, 200, { queued: true })
      } catch (error: unknown) {
        json(response, 400, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  }))
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/federated-harness/api/shared-tools/requests',
    handler: (request, response) => {
      const method = request.method ?? 'GET'
      if (method !== 'GET' && method !== 'HEAD') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      const url = new URL(request.url ?? '/federated-harness/api/shared-tools/requests', 'http://localhost')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const since = Number.parseInt(url.searchParams.get('since') ?? '0', 10)
      if (sessionId === '') {
        json(response, 400, { error: 'sessionId is required' })
        return
      }
      json(response, 200, { requests: drainOpenFiles(sessionId, Number.isFinite(since) ? since : 0) })
    },
  }))
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/federated-harness/api/shared-tools/catalog',
    handler: (request, response) => {
      const method = request.method ?? 'GET'
      if (method !== 'GET' && method !== 'HEAD') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      const settings = readRemoteBridgeSettings()
      const catalog = dshToolCatalog(ctx as unknown as ServiceLookup)
      // The auto-inject group owns dsh_open_file and dsh_goal_update (plugin
      // tools, never listed here) and the curated job tools, which supersede
      // the registry's own job_output/job_kill entries. The rest of the
      // registry groups by its providing MCP server — `mcp__<server>__<tool>`
      // public names — so one switch serves a whole server's tool set; tools
      // outside that namespace are per-tool.
      const autoInjected = new Set([OPEN_FILE_TOOL, GOAL_UPDATE_TOOL, 'job_output', 'job_kill'])
      const servers = new Map<string, { name: string; description: string; shared: boolean }[]>()
      const core: { name: string; description: string; shared: boolean }[] = []
      for (const tool of catalog) {
        if (autoInjected.has(tool.name)) continue
        const entry = {
          name: tool.name,
          description: tool.description,
          shared: settings.sharedTools?.[tool.name] === true,
        }
        const server = mcpServerOf(tool.name)
        if (server === undefined) {
          core.push(entry)
          continue
        }
        const tools = servers.get(server)
        if (tools === undefined) servers.set(server, [entry])
        else tools.push(entry)
      }
      json(response, 200, {
        groups: [
          ...[...servers.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([label, tools]) => ({ id: `mcp:${label}`, kind: 'mcp' as const, label, tools })),
          { id: 'core', kind: 'core' as const, tools: core },
        ],
      })
    },
  }))
  disposers.push(webServer.register({
    kind: 'exact',
    path: AUTO_APPROVE_REVIEWS_ROUTE,
    handler: (request, response) => {
      const method = request.method ?? 'GET'
      if (method !== 'GET' && method !== 'HEAD') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      const url = new URL(request.url ?? AUTO_APPROVE_REVIEWS_ROUTE, 'http://localhost')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const callId = url.searchParams.get('callId')
      const action = url.searchParams.get('action')
      const since = Number.parseInt(url.searchParams.get('since') ?? '0', 10)
      // A transcript row knows the call it belongs to. Native call ids and the
      // ids DSH logs for the same call can differ, so the row may also name the
      // exact action text the reviewer recorded.
      const byCall = callId === null ? [] : reviewer.listByCall(callId)
      const found: readonly AutoApproveReview[] = byCall.length > 0
        ? byCall
        : (action !== null
          ? reviewer.listByAction(action)
          : (sessionId === '' ? [] : reviewer.list(sessionId, Number.isFinite(since) ? since : 0)))
      const reviews = found

      json(response, 200, { reviews })
    },
  }))

  // ---- Notes panel routes (session + project scopes) ----
  const NOTES_ROUTE = `${CONTROL_ROUTE_PREFIX}/notes`
  const NOTES_CAP_BYTES = 64 * 1024
  disposers.push(webServer.register({
    kind: 'exact',
    path: NOTES_ROUTE,
    handler: async (request, response) => {
      const method = request.method ?? 'GET'
      const url = new URL(request.url ?? '/', 'http://local')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const scope = url.searchParams.get('scope') === 'project' ? 'project' : 'session'
      if (sessionId === '') { json(response, 400, { error: 'sessionId is required' }); return }

      const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
      const federatedRoot = join(dshHome, 'federated-harness')

      // Resolve the workspace cwd: the query param wins, else the handoff
      // envelope in the session's directory names it (the client cannot
      // know it without a workspace service).
      let cwd = url.searchParams.get('cwd') ?? ''
      if (scope === 'project' && cwd === '') {
        // The handoff envelope names the cwd for federated turns; for native
        // turns the runtime's active-session record is the other writer.
        for (const source of [
          join(federatedRoot, 'sessions', encodeURIComponent(sessionId), 'dsh.handoff.v2.json'),
          join(federatedRoot, 'sessions', 'active-session.json'),
        ]) {
          try {
            const record = JSON.parse(await readFile(source, 'utf8')) as { cwd?: unknown }
            if (typeof record.cwd === 'string' && record.cwd !== '') { cwd = record.cwd; break }
          } catch {
            // Try the next source.
          }
        }
      }
      if (scope === 'project' && cwd === '') {
        // Last-resort fallback: scan the projects directory for any notes.md
        // and use the most recently modified one. This handles sessions that
        // have never run a federated turn (no envelope) and where the native
        // tools haven't fired yet (active-session.json has no cwd). When only
        // one workspace uses project notes — the common case — this is exact.
        try {
          const projectsRoot = join(federatedRoot, 'projects')
          const dirs = await readdir(projectsRoot)
          let newest: { path: string; mtime: number } | undefined
          for (const dir of dirs) {
            const candidate = join(projectsRoot, dir, 'notes.md')
            try {
              const stats = await stat(candidate)
              if (newest === undefined || stats.mtimeMs > newest.mtime) {
                newest = { path: candidate, mtime: stats.mtimeMs }
              }
            } catch {
              // No notes.md in this workspace directory.
            }
          }
          if (newest !== undefined) {
            const content = await readFile(newest.path, 'utf8')
            const stats = await stat(newest.path)
            json(response, 200, { content, updatedAt: stats.mtime.toISOString(), scope })
            return
          }
        } catch {
          // No projects directory at all.
        }
        json(response, 200, { content: '', updatedAt: null, scope, note: 'no workspace resolved yet — run a turn first' })
        return
      }

      const filePath = scope === 'project'
        ? join(federatedRoot, 'projects', encodeURIComponent(cwd), 'notes.md')
        : join(federatedRoot, 'sessions', encodeURIComponent(sessionId), 'notes.md')

      if (method === 'GET' || method === 'HEAD') {
        try {
          const content = await readFile(filePath, 'utf8')
          const stats = await stat(filePath)
          json(response, 200, { content, updatedAt: stats.mtime.toISOString(), scope })
        } catch {
          json(response, 200, { content: '', updatedAt: null, scope })
        }
        return
      }
      if (method === 'PUT') {
        const body = await readBody(request) as { content?: unknown }
        const content = typeof body?.content === 'string' ? body.content : ''
        if (Buffer.byteLength(content, 'utf8') > NOTES_CAP_BYTES) {
          json(response, 413, { error: `notes are capped at ${String(NOTES_CAP_BYTES)} bytes` })
          return
        }
        try {
          await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
          await writeFile(filePath, content.endsWith('\n') || content === '' ? content : `${content}\n`, 'utf8')
          json(response, 200, { ok: true, bytes: Buffer.byteLength(content, 'utf8') })
        } catch (error: unknown) {
          json(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      json(response, 405, { error: 'method not allowed' })
    },
  }))
  return disposers
}
