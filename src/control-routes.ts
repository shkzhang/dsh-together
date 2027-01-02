import { editsExperiments, experiments } from './experiments.ts'
import { SIDE_TOOL, sideToolEnabled } from './side-chat.ts'
import { CLI_INSTALL_ROUTE, isCliHarness, type CliHarnessId, type CliInstallResult } from './cli-install-contract.ts'
import type { CliInstaller } from './cli-install.ts'
import { DOWNLOAD_SETTINGS_ROUTE, downloadSettingsRequest } from './download-settings.ts'
import { UnsupportedSystemProxy, type createDownloadNetwork } from './public-download.ts'
import { appearanceSchema, mergeAppearance } from './appearance.ts'
import { mergeModelAvailability, parseModelAvailability } from './selection-availability.ts'
/**
 * Host HTTP surface for the reviewer's settings panel and the review rows the
 * transcript shows. The Web client reads and writes through these routes
 * instead of a Typert namespace, because both consumers are plain browser
 * components on the same origin and the review feed is a poll.
 * @module dsh-together/control-routes
 */

import { DEFAULT_READ_RULES } from './readonly-approval.ts'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingHttpHeaders } from 'node:http'
import { EXTERNAL_HARNESS_IDS, isRuntimePathHarness, type RuntimePathHarnessId } from './harness-ids.ts'
import { claudeRuntimeSchema, patchRuntimePaths, runtimePathExists } from './runtime-paths.ts'
import { automaticReviewModel } from './review-model.ts'
import type { HarnessId } from './contracts.ts'
import {
  DEFAULT_AUTO_APPROVE_SETTINGS,
  type AutoApproveReview, type AutoApproveReviewer, type AutoApproveSettings,
} from './auto-approve.ts'
import {
  APPROVAL_TOOL_CATALOG_ROUTE, AUTO_APPROVE_REVIEWS_ROUTE, AUTO_APPROVE_SETTINGS_ROUTE, BRIDGE_SETTINGS_ROUTE,
  CACHE_SESSION_STATUS_ROUTE, CLIENT_LOCALE_HEADER, CONTROL_ROUTE_PREFIX, DESKTOP_RUNTIME_PATH_HEADER,
  PROMPT_SECTIONS_CATALOG_ROUTE, SESSION_SEARCH_ROUTE, SHARED_CAPABILITIES_CATALOG_ROUTE, SHARED_TOOLS_CATALOG_ROUTE,
  TOOL_SUMMARY_ITEMS_ROUTE, TOOL_SUMMARY_SETTINGS_ROUTE, isLocalRuntimeEditorHost,
} from './invocations.ts'
import {
  buildSharedCapabilitiesCatalog,
  guidanceSectionFromToolDef,
  type CapabilityToolInput,
  type SharedBundleRegistration,
} from './plugin-bundles.ts'
import {
  DEFAULT_TOOL_SUMMARY_SETTINGS,
  type ToolSummaryService,
} from './tool-summary.ts'
import { readSessionSearchStatus, setSessionSearchEnabled } from './session-search-config.ts'
import {
  DEFAULT_REMOTE_BRIDGE_SETTINGS, parseAgentTeamMode, parseFavoriteModels, parseModelEfforts,
  readRemoteBridgeSettings, writeRemoteBridgeSettings, type RemoteBridgeSettings,
} from './remote-bridge.ts'
import type { ServiceLookup } from './permissions.ts'
import { sharedToolWireName, syncAgentTeamMode } from './shared-tool-catalog.ts'
import { federatedRoot, projectNotesFile, sessionNotesFile } from './notes-paths.ts'
import { drainOpenFiles, recordOpenFile } from './shared-tools.ts'
import { GOAL_UPDATE_TOOL, OPEN_FILE_TOOL } from './federated-mcp.ts'
import {
  COLLABORATION_SYSTEM_PROMPT, PROMPT_HARNESSES, PROMPT_SETTINGS_VERSION, mergeDshPromptSelections,
  type DshPromptCatalog, type DshPromptSelections, type DshPromptSelectionsPatch, type DshSectionOverridePatch,
  type PromptAppend,
} from './system-prompts.ts'
import { templateRevision } from './team-template-tools.ts'
import { parseTeamSettings, sharedMemberTools } from './team-settings.ts'
import { SESSION_CREATE_TOOL } from './session-create.ts'
import { MODEL_INSIGHTS_ROUTE } from './model-insights.ts'
import { createModelInsightStore } from './model-insight-store.ts'
import { COST_CONTROL_ROUTE, costControlPatchSchema, type CostControlPatch } from './cost-control.ts'
import type { CostControlService } from './cost-service.ts'
import {
  PLUGIN_AUTO_UPDATE_CHECK_ROUTE,
  PLUGIN_RELEASE_AGE_EXEMPT_ROUTE,
  PLUGIN_RELEASE_AGE_DIAGNOSE_ROUTE,
  PLUGIN_RELEASES_ROUTE,
  PLUGIN_UPDATE_ROUTE,
  releaseAgeExemptRequestSchema,
  suiteUpdateCheckRequestSchema,
  type PluginRelease,
  type PluginReleaseCatalog,
  type ReleaseAgeExemptRequest,
  type ReleaseAgeExemptEntry,
  type SuiteUpdateCheckRequest,
  type SuiteUpdateCheckResponse,
} from './plugin-update-contract.ts'
import type { ExemptReleaseAgeResult } from './profile-release-age.ts'

function requestHeaderValue(headers: IncomingHttpHeaders | undefined, name: string): string | undefined {
  const raw = headers?.[name]
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed === '' ? undefined : trimmed
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const trimmed = item.trim()
      if (trimmed !== '') return trimmed
    }
  }
  return undefined
}

function observeRequestLocale(
  headers: IncomingHttpHeaders | undefined,
  reviewer: Pick<AutoApproveReviewer, 'observeLocale'>,
  toolSummary?: Pick<ToolSummaryService, 'observeLocale'>,
): void {
  const locale = requestHeaderValue(headers, CLIENT_LOCALE_HEADER)
    ?? requestHeaderValue(headers, 'accept-language')
  if (locale === undefined) return
  reviewer.observeLocale(locale)
  toolSummary?.observeLocale(locale)
}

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

interface ToolCatalogEntryLike {
  readonly name: string
  readonly description?: string
  readonly guidance?: unknown
}

interface ToolCatalogRegistryLike {
  schemas?(scope?: unknown): readonly ToolCatalogEntryLike[]
  getAll?(scope?: unknown): readonly ToolCatalogEntryLike[]
}

function listRegistryTools(registry: ToolCatalogRegistryLike, scope?: unknown): readonly ToolCatalogEntryLike[] {
  if (typeof registry.schemas === 'function') return scope === undefined ? registry.schemas() : registry.schemas(scope)
  if (typeof registry.getAll === 'function') return scope === undefined ? registry.getAll() : registry.getAll(scope)
  throw new Error('DSH tool registry unavailable')
}

function collectGuidanceSections(registry: ToolCatalogRegistryLike, scope?: unknown): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  if (typeof registry.getAll !== 'function') return map
  try {
    const entries = scope === undefined ? registry.getAll() : registry.getAll(scope)
    for (const entry of entries) {
      const section = guidanceSectionFromToolDef(entry.name, entry.guidance)
      if (section !== undefined) map.set(entry.name, section)
    }
  } catch {
    // Some registry implementations do not support getAll(scope); guidance is optional.
  }
  return map
}

interface PresetToolScopes {
  list(): Promise<readonly { id: string; broken?: string }[]>
  acquireScope(id: string): Promise<AsyncDisposable & { key: unknown }>
}

/** Settings candidates include tools registered by usable presets, even without a live Agent. */
async function settingsToolCatalog(ctx: Context): Promise<{ name: string; description: string; guidanceSection?: string }[]> {
  const registry = ctx.get('tools') as ToolCatalogRegistryLike | undefined
  if (registry === undefined) throw new Error('DSH tool registry unavailable')
  const rootGuidance = collectGuidanceSections(registry)
  const entries = new Map(listRegistryTools(registry).map(({ name, description, guidance }) => {
    const guidanceSection = rootGuidance.get(name) ?? guidanceSectionFromToolDef(name, guidance)
    return [name, {
      name,
      description: description ?? '',
      ...(guidanceSection === undefined ? {} : { guidanceSection }),
    }]
  }))
  const presets = ctx.get('agentPresets') as PresetToolScopes | undefined
  if (typeof presets?.acquireScope !== 'function') return [...entries.values()]
  for (const preset of await presets.list()) {
    if (preset.broken !== undefined) continue
    try {
      await using scope = await presets.acquireScope(preset.id)
      const scopeGuidance = collectGuidanceSections(registry, scope.key)
      for (const { name, description, guidance } of listRegistryTools(registry, scope.key)) {
        if (!entries.has(name)) {
          const guidanceSection = scopeGuidance.get(name) ?? guidanceSectionFromToolDef(name, guidance)
          entries.set(name, {
            name,
            description: description ?? '',
            ...(guidanceSection === undefined ? {} : { guidanceSection }),
          })
        }
      }
    } catch (error) {
      ctx.logger.debug('federated-harness: cannot read tool catalog for preset %s: %s', preset.id, error)
    }
  }
  return [...entries.values()]
}

/** Minimal HTTP request shape the route handler reads. */
interface RouteRequest {
  readonly method?: string
  readonly url?: string
  readonly headers?: IncomingHttpHeaders
  readonly socket?: { readonly remoteAddress?: string | undefined }
  on(event: 'data', listener: (chunk: unknown) => void): unknown
  on(event: 'end', listener: () => void): unknown
  on(event: 'close', listener: () => void): unknown
  on(event: 'error', listener: (error: unknown) => void): unknown
}

/** Minimal HTTP response shape the route handler writes. */
interface RouteResponse {
  writeHead(status: number, headers: Record<string, string>): void
  write?(chunk: string): boolean
  flushHeaders?(): void
  on?(event: 'close', listener: () => void): unknown
  end(body?: string): void
}

/** The live sessions the notes route reads the workspace from. */
interface LiveSessionLookup {
  get(id: string): { readonly header?: { readonly cwd?: string } } | undefined
}

/** Registrar the DSH web server exposes for host-owned routes. */
export interface ControlRouteHost {
  register(route: {
    readonly kind: 'exact'
    readonly path: string
    readonly handler: (request: RouteRequest, response: RouteResponse, peer?: unknown) => Promise<void> | void
  }): () => void
}

interface ControlRouteOptions {
  readonly onCatalogSettingsChanged?: () => void
  readonly federatedRoot?: string
  readonly localHarnesses?: () => Promise<readonly HarnessId[]>
  /** Present only when Claude is configurable. Recheck availability without executing the selected file. */
  readonly refreshClaudeDiscovery?: () => Promise<void>
  /** Re-resolve the saved CLI before returning the new engine list. Never execute the file here. */
  readonly refreshRuntimeDiscovery?: (id: RuntimePathHarnessId) => Promise<void>
  readonly canSetRuntimePath?: (id: RuntimePathHarnessId) => boolean
  readonly modelInsights?: ReturnType<typeof createModelInsightStore>
  readonly modelInsightsRefreshHours?: number | false
  readonly network?: ReturnType<typeof createDownloadNetwork>
  readonly cliInstaller?: Pick<CliInstaller, 'plan' | 'install' | 'pending' | 'progress'>
  readonly checkPluginUpdate?: () => Promise<PluginRelease>
  readonly listPluginReleases?: (options?: { readonly includeBeta?: boolean }) => Promise<PluginReleaseCatalog>
  readonly checkSuiteUpdates?: (request: SuiteUpdateCheckRequest) => Promise<SuiteUpdateCheckResponse>
  readonly diagnoseReleaseAge?: () => Promise<readonly ReleaseAgeExemptEntry[]>
  readonly exemptReleaseAge?: (request: ReleaseAgeExemptRequest) => Promise<ExemptReleaseAgeResult>
  readonly listPromptSections?: () => Promise<DshPromptCatalog>
  readonly listAlwaysSharedTools?: () => readonly string[]
  readonly listSharedBundles?: () => readonly SharedBundleRegistration[]
  readonly resolveOpenFilePath?: (path: string, sessionId: string, cwd: string | undefined) => Promise<string>
  readonly resolveProfileDir?: () => string | undefined
  readonly onSessionSearchChanged?: () => void
  readonly costControl?: CostControlService
  readonly toolSummary?: ToolSummaryService
}

function isAdmittedPeer(peer: unknown): boolean {
  if (typeof peer !== 'object' || peer === null) return false
  const signal = (peer as { readonly signal?: unknown }).signal
  if (typeof signal === 'object' && signal !== null && (signal as { readonly aborted?: unknown }).aborted === true) {
    return false
  }
  return true
}

function admittedBrowser(ctx: Context, request: RouteRequest, peer?: unknown): boolean {
  // DSH 0.3.0+ authorizes routes in webServer and passes the admitted Peer as the third handler argument;
  // invoking connection.admit() from a context that only injects `webServer` throws on 0.3.0+.
  if (isAdmittedPeer(peer)) return true
  try {
    const connection = ctx.get('connection') as {
      admit?(request: { headers: IncomingHttpHeaders }): { peer: object } | { rejection: number }
      requestRejection?(request: { headers: IncomingHttpHeaders }): number | undefined
    } | undefined
    if (typeof connection?.admit === 'function') {
      const admission = connection.admit({ headers: request.headers ?? {} })
      return admission !== undefined && 'peer' in admission
    }
    if (typeof connection?.requestRejection === 'function') {
      return connection.requestRejection({ headers: request.headers ?? {} }) === undefined
    }
    return false
  } catch {
    return false
  }
}

/**
 * Same-origin / authenticated-Desktop CSRF check for host mutations that may be invoked
 * from either official Desktop (where the proxy strips Origin) or local/LAN `dsh web`.
 */
function isAuthenticatedSameOriginJsonPost(ctx: Context, request: RouteRequest, peer?: unknown): boolean {
  const { host, origin, 'content-type': contentType, 'sec-fetch-site': fetchSite } = request.headers ?? {}
  if (typeof contentType !== 'string'
    || contentType.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    return false
  }
  if (fetchSite !== undefined && fetchSite !== 'same-origin') return false
  if (!admittedBrowser(ctx, request, peer)) return false
  if (origin === undefined) {
    // Desktop's authenticated proxy strips Origin and Sec-Fetch-Site; require the explicit client header.
    return request.headers?.[DESKTOP_RUNTIME_PATH_HEADER] === '1'
  }
  if (typeof origin !== 'string' || typeof host !== 'string') return false
  const parsed = URL.parse(origin)
  return parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
    && parsed.origin === origin && parsed.host === host
}

/** Runtime paths determine which code the Host launches later. */
function isLocalRuntimePathWrite(ctx: Context, request: RouteRequest, peer?: unknown): boolean {
  const address = request.socket?.remoteAddress
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') return false
  const { host, origin, 'content-type': contentType, 'sec-fetch-site': fetchSite } = request.headers ?? {}
  if (typeof host !== 'string' || typeof contentType !== 'string'
    || contentType.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json'
    || (fetchSite !== undefined && fetchSite !== 'same-origin')) return false
  if (origin === undefined && request.headers?.[DESKTOP_RUNTIME_PATH_HEADER] === '1') {
    const url = URL.parse(`http://${host}`)
    if (url === null || url.host !== host || !isLocalRuntimeEditorHost(url.hostname)) return false
    // Desktop's authenticated proxy strips Origin and Sec-Fetch-Site.
    return admittedBrowser(ctx, request, peer)
  }
  const url = typeof origin === 'string' ? URL.parse(origin) : null
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:')
    && url.origin === origin && url.host === host && isLocalRuntimeEditorHost(url.hostname)
}

function json(response: RouteResponse, status: number, value: unknown, extraHeaders?: Record<string, string>): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  response.end(JSON.stringify(value))
}

function notModified(response: RouteResponse, etag: string): void {
  response.writeHead(304, {
    etag,
    'cache-control': 'no-store',
  })
  response.end()
}

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false
  const raw = Array.isArray(header) ? header.join(',') : header
  return raw.split(',').some(part => part.trim() === etag || part.trim() === `W/${etag}` || part.trim() === '*')
}

/** Keep each request below the Desktop proxy's idle timeout, even when a transfer takes minutes. */
async function waitForInstall(result: Promise<CliInstallResult>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([result, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), 30_000)
    })])
  } finally { clearTimeout(timer) }
}

async function readBody(request: RouteRequest, maxBytes = Infinity): Promise<unknown> {
  const chunks: string[] = []
  let bytes = 0
  await new Promise<void>((resolve, reject) => {
    request.on('data', chunk => {
      const text = String(chunk)
      bytes += Buffer.byteLength(text)
      if (bytes <= maxBytes) chunks.push(text)
      else reject(new Error('Control request body exceeds limit'))
    })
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

/** Validate editable prompt fields received over HTTP. */
function promptPatch(value: unknown, allowInheritShared = false): PromptAppend | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('prompt settings must be an object')
  }
  const input = value as Record<string, unknown>
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new TypeError('prompt enabled must be a boolean')
  }
  if (input.text !== undefined && typeof input.text !== 'string') {
    throw new TypeError('prompt text must be a string')
  }
  if (input.inheritShared !== undefined) {
    if (!allowInheritShared || typeof input.inheritShared !== 'boolean') {
      throw new TypeError('prompt inheritShared must be a boolean on per-Harness prompts')
    }
  }
  return {
    ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
    ...(typeof input.text === 'string' ? { text: input.text } : {}),
    ...(allowInheritShared && typeof input.inheritShared === 'boolean' ? { inheritShared: input.inheritShared } : {}),
  }
}

/** Merge only the Harness prompt fields named by an HTTP patch. */
function harnessPromptPatch(current: RemoteBridgeSettings['harnessSystemPrompts'], value: unknown): RemoteBridgeSettings['harnessSystemPrompts'] {
  if (value === undefined) return current
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('harnessSystemPrompts must be an object')
  }
  const input = value as Record<string, unknown>
  const allowed = new Set<string>(PROMPT_HARNESSES)
  if (Object.keys(input).some(id => !allowed.has(id))) throw new TypeError('unknown Harness prompt id')
  const merged = { ...current }
  for (const id of PROMPT_HARNESSES) {
    const patch = promptPatch(input[id], true)
    if (patch !== undefined) merged[id] = { ...current?.[id], ...patch }
  }
  return merged
}

/** Validate and merge DSH section selections received over HTTP. */
function dshPromptSectionsPatch(
  current: DshPromptSelections | undefined,
  value: unknown,
): DshPromptSelections | undefined {
  if (value === undefined) return current
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('dshPromptSections must be an object')
  }
  const input = value as Record<string, unknown>
  let shared: Record<string, boolean> | undefined
  if (input.shared !== undefined) {
    if (typeof input.shared !== 'object' || input.shared === null || Array.isArray(input.shared)) {
      throw new TypeError('dshPromptSections.shared must be an object')
    }
    shared = {}
    for (const [name, enabled] of Object.entries(input.shared as Record<string, unknown>)) {
      if (typeof enabled !== 'boolean') throw new TypeError('dshPromptSections.shared values must be booleans')
      if (name.trim() !== '') shared[name] = enabled
    }
  }
  let harnesses: Partial<Record<HarnessId, Record<string, DshSectionOverridePatch>>> | undefined
  if (input.harnesses !== undefined) {
    if (typeof input.harnesses !== 'object' || input.harnesses === null || Array.isArray(input.harnesses)) {
      throw new TypeError('dshPromptSections.harnesses must be an object')
    }
    const rawHarnesses = input.harnesses as Record<string, unknown>
    const allowed = new Set<string>(PROMPT_HARNESSES)
    if (Object.keys(rawHarnesses).some(id => !allowed.has(id))) {
      throw new TypeError('unknown Harness id in dshPromptSections.harnesses')
    }
    harnesses = {}
    for (const id of PROMPT_HARNESSES) {
      const rawMap = rawHarnesses[id]
      if (rawMap === undefined) continue
      if (typeof rawMap !== 'object' || rawMap === null || Array.isArray(rawMap)) {
        throw new TypeError('dshPromptSections.harnesses entry must be an object')
      }
      const clean: Record<string, DshSectionOverridePatch> = {}
      for (const [name, state] of Object.entries(rawMap as Record<string, unknown>)) {
        if (state !== 'on' && state !== 'off' && state !== 'inherit') {
          throw new TypeError('dshPromptSections override must be "on", "off", or "inherit"')
        }
        if (name.trim() !== '') clean[name] = state
      }
      harnesses[id] = clean
    }
  }
  const patch: DshPromptSelectionsPatch = {
    ...(shared === undefined ? {} : { shared }),
    ...(harnesses === undefined ? {} : { harnesses }),
  }
  return mergeDshPromptSelections(current, patch) ?? {}
}

/**
 * Register the reviewer's settings and review routes.
 * @param ctx - owning Cordis Context; the `webServer` service is optional.
 * @param reviewer - reviewer the routes read and write.
 * @returns disposers for every registered route.
 */
export function registerControlRoutes(
  ctx: Context,
  reviewer: AutoApproveReviewer,
  options?: ControlRouteOptions,
): readonly (() => void)[] {
  const webServer = (ctx as unknown as { get(key: string): unknown }).get('webServer') as
    | ControlRouteHost
    | undefined
  if (webServer === undefined || typeof webServer.register !== 'function') {
    ctx.logger.debug('federated-harness: no web server; the auto-approve settings panel stays hidden')
    return []
  }
  const withDetection = async (settings: RemoteBridgeSettings): Promise<RemoteBridgeSettings> => {
    const detectedHarnesses = await options?.localHarnesses?.()
    return detectedHarnesses === undefined ? settings : { ...settings, detectedHarnesses }
  }
  const disposers: Array<() => void> = []
  const checkPluginUpdate = options?.checkPluginUpdate
  if (checkPluginUpdate !== undefined) disposers.push(webServer.register({
    kind: 'exact', path: PLUGIN_UPDATE_ROUTE,
    handler: async (request, response, peer) => {
      if (request.method !== 'GET') { json(response, 405, { error: 'method not allowed' }); return }
      if (!admittedBrowser(ctx, request, peer)) { json(response, 403, { error: 'Authenticated browser required' }); return }
      try { json(response, 200, await checkPluginUpdate()) }
      catch (error) {
        ctx.logger.debug('federated-harness: plugin release check failed: %s', error)
        json(response, 503, { error: 'PLUGIN_UPDATE_CHECK_FAILED' })
      }
    },
  }))
  const listPluginReleases = options?.listPluginReleases
  if (listPluginReleases !== undefined) disposers.push(webServer.register({
    kind: 'exact', path: PLUGIN_RELEASES_ROUTE,
    handler: async (request, response, peer) => {
      if (request.method !== 'GET') { json(response, 405, { error: 'method not allowed' }); return }
      if (!admittedBrowser(ctx, request, peer)) { json(response, 403, { error: 'Authenticated browser required' }); return }
      const url = new URL(request.url ?? PLUGIN_RELEASES_ROUTE, 'http://localhost')
      const rawBeta = url.searchParams.get('includeBeta')
      const includeBeta = rawBeta === '1' || rawBeta === 'true'
      try { json(response, 200, await listPluginReleases(includeBeta ? { includeBeta: true } : undefined)) }
      catch (error) {
        ctx.logger.debug('federated-harness: plugin release catalog lookup failed: %s', error)
        json(response, 503, { error: 'PLUGIN_RELEASES_LOOKUP_FAILED' })
      }
    },
  }))
  const checkSuiteUpdates = options?.checkSuiteUpdates
  if (checkSuiteUpdates !== undefined) disposers.push(webServer.register({
    kind: 'exact', path: PLUGIN_AUTO_UPDATE_CHECK_ROUTE,
    handler: async (request, response, peer) => {
      if (request.method !== 'POST') { json(response, 405, { error: 'method not allowed' }); return }
      if (!isAuthenticatedSameOriginJsonPost(ctx, request, peer)) {
        json(response, 403, { error: 'Authenticated same-origin request required' })
        return
      }
      let input: unknown
      try { input = await readBody(request, 16 * 1024) }
      catch (error: unknown) {
        json(response, 400, { error: error instanceof Error ? error.message : 'Invalid request body' })
        return
      }
      const parsed = suiteUpdateCheckRequestSchema.safeParse(input)
      if (!parsed.success) {
        json(response, 400, { error: 'Invalid suite update check request' })
        return
      }
      try { json(response, 200, await checkSuiteUpdates(parsed.data)) }
      catch (error) {
        ctx.logger.debug('federated-harness: suite update check failed: %s', error)
        json(response, 503, { error: 'SUITE_UPDATE_CHECK_FAILED' })
      }
    },
  }))
  const diagnoseReleaseAge = options?.diagnoseReleaseAge
  let pendingDiagnosis: Promise<readonly ReleaseAgeExemptEntry[]> | undefined
  if (diagnoseReleaseAge) disposers.push(webServer.register({
    kind: 'exact', path: PLUGIN_RELEASE_AGE_DIAGNOSE_ROUTE,
    handler: async (request, response, peer) => {
      if (request.method !== 'POST') { json(response, 405, { error: 'method not allowed' }); return }
      if (!isAuthenticatedSameOriginJsonPost(ctx, request, peer)) {
        json(response, 403, { error: 'Authenticated same-origin request required' })
        return
      }
      try {
        const input = await readBody(request, 256)
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) {
          json(response, 400, { error: 'Expected an empty object' })
          return
        }
      } catch {
        json(response, 400, { error: 'Invalid diagnostic request' })
        return
      }
      try {
        pendingDiagnosis ??= diagnoseReleaseAge().finally(() => { pendingDiagnosis = undefined })
        json(response, 200, { entries: await pendingDiagnosis })
      } catch {
        json(response, 503, { error: 'Diagnostic unavailable' })
      }
    },
  }))
  const exemptReleaseAge = options?.exemptReleaseAge
  if (exemptReleaseAge !== undefined) disposers.push(webServer.register({
    kind: 'exact', path: PLUGIN_RELEASE_AGE_EXEMPT_ROUTE,
    handler: async (request, response, peer) => {
      if (request.method !== 'POST') { json(response, 405, { error: 'method not allowed' }); return }
      if (!isAuthenticatedSameOriginJsonPost(ctx, request, peer)) {
        json(response, 403, { error: 'Authenticated same-origin request required' })
        return
      }
      let input: unknown
      try { input = await readBody(request, 16 * 1024) }
      catch (error: unknown) {
        json(response, 400, { error: error instanceof Error ? error.message : 'Invalid request body' })
        return
      }
      const parsed = releaseAgeExemptRequestSchema.safeParse(input)
      if (!parsed.success) {
        json(response, 400, { error: 'Invalid release-age exemption request' })
        return
      }
      try {
        const result = await exemptReleaseAge(parsed.data)
        if (result.ok) {
          json(response, 200, result)
          return
        }
        const status = result.code === 'profile-not-found'
          ? 422
          : result.code === 'no-eligible-entries'
            ? 409
            : 500
        json(response, status, { error: result.error, code: result.code })
      } catch (error) {
        ctx.logger.debug('federated-harness: release-age exemption failed: %s', error)
        json(response, 500, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  }))
  const network = options?.network
  if (network) disposers.push(webServer.register({
    kind: 'exact', path: DOWNLOAD_SETTINGS_ROUTE,
    handler: async (request, response, peer) => {
      if (request.method !== 'POST') { json(response, 405, { error: 'method not allowed' }); return }
      if (!isLocalRuntimePathWrite(ctx, request, peer)
        || (request.headers?.origin !== undefined && !admittedBrowser(ctx, request, peer))) {
        json(response, 403, { error: 'Local settings only' }); return
      }
      let input: unknown
      try { input = await readBody(request, 1024) }
      catch (error) { void error; json(response, 400, { error: 'Invalid request' }); return }
      const parsed = downloadSettingsRequest.safeParse(input)
      if (!parsed.success) { json(response, 400, { error: 'Invalid download settings' }); return }
      try { json(response, 200, await network.handle(parsed.data)) }
      catch (error) { void error; json(response, 503, { error: 'Download settings unavailable' }) }
    },
  }))
  const cliInstaller = options?.cliInstaller
  // Only an admitted, long-running install needs a continuation. Busy and expired requests cannot displace it.
  const longInstalls = new Map<CliHarnessId, { ticket: string; result: Promise<CliInstallResult> }>()
  if (cliInstaller !== undefined) disposers.push(webServer.register({
    kind: 'exact', path: CLI_INSTALL_ROUTE,
    handler: async (request, response, peer) => {
      if (request.method !== 'POST') { json(response, 405, { error: 'method not allowed' }); return }
      if (!isLocalRuntimePathWrite(ctx, request, peer)
        || (request.headers?.origin !== undefined && !admittedBrowser(ctx, request, peer))) {
        json(response, 403, { error: 'CLI installation requires authenticated local Host settings' })
        return
      }
      let input: unknown
      try { input = await readBody(request, 1024) }
      catch (error) { void error; json(response, 400, { error: 'Invalid install request' }); return }
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        json(response, 400, { error: 'Invalid install request' })
        return
      }
      const row: Record<string, unknown> = Object.fromEntries(Object.entries(input))
      if (!isCliHarness(row.harness)
        || Object.keys(row).some(key => key !== 'harness' && key !== 'action' && key !== 'ticket')
        || !((row.action === 'plan' || row.action === 'pending') && row.ticket === undefined
          || (row.action === 'install' || row.action === 'progress' || row.action === 'result') && typeof row.ticket === 'string' && /^[\da-f-]{36}$/u.test(row.ticket))) {
        json(response, 400, { error: 'Invalid install request' })
        return
      }
      if ((row.action === 'install' || row.action === 'result') && typeof row.ticket === 'string') {
        const { harness, ticket } = row
        const previous = longInstalls.get(harness)
        const result = row.action === 'install' ? cliInstaller.install(harness, ticket).catch((error): CliInstallResult => {
          ctx.logger.debug('federated-harness: CLI install failed for %s: %s', harness, error)
          return { status: 'install-failed' }
        }) : previous?.ticket === ticket ? previous.result : undefined
        if (!result) { json(response, 200, { status: 'expired' }); return }
        const completed = await waitForInstall(result)
        if (completed) json(response, 200, completed)
        else {
          if (row.action === 'install') longInstalls.set(harness, { ticket, result })
          json(response, 202, { status: 'installing' })
        }
        return
      }
      try {
        if (row.action === 'pending') json(response, 200, await cliInstaller.pending(row.harness))
        else if (row.action === 'plan') json(response, 200, await cliInstaller.plan(row.harness))
        else if (typeof row.ticket === 'string') json(response, 200, cliInstaller.progress(row.harness, row.ticket))
      } catch (error) {
        ctx.logger.debug('federated-harness: CLI install plan failed for %s: %s', row.harness, error)
        json(response, 503, { error: error instanceof UnsupportedSystemProxy ? 'unsupported-proxy' : 'Official CLI release could not be verified' })
      }
    },
  }))
  const insights = options?.modelInsights ?? createModelInsightStore({
    root: options?.federatedRoot ?? federatedRoot(),
    ...(network && { fetch: network.fetcher }),
    refreshHours: options?.modelInsightsRefreshHours ?? false,
    onError: error => { ctx.logger.debug('federated-harness: model insight cache/update: %s', error) },
  })
  disposers.push(webServer.register({
    kind: 'exact', path: MODEL_INSIGHTS_ROUTE,
    handler: async (request, response) => {
      const method = request.method ?? 'GET'
      if (method === 'HEAD') {
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end()
      } else if (method !== 'GET') {
        json(response, 405, { error: 'method not allowed' })
      } else {
        json(response, 200, await insights.get())
      }
    },
  }))

  disposers.push(webServer.register({
    kind: 'exact', path: APPROVAL_TOOL_CATALOG_ROUTE,
    handler: async (request, response) => {
      if (request.method !== undefined && request.method !== 'GET' && request.method !== 'HEAD') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const entries = await settingsToolCatalog(ctx)
        for (const name of DEFAULT_READ_RULES) {
          if (!entries.some(tool => tool.name === name)) entries.push({ name, description: '' })
        }
        json(response, 200, entries)
      } catch {
        json(response, 503, { error: 'DSH tool catalog unavailable' })
      }
    },
  }))
  disposers.push(webServer.register({
    kind: 'exact',
    path: AUTO_APPROVE_SETTINGS_ROUTE,
    handler: async (request, response) => {
      observeRequestLocale(request.headers, reviewer, options?.toolSummary)
      const method = request.method ?? 'GET'
      if (method === 'GET' || method === 'HEAD') {
        const [settings, providers] = await Promise.all([reviewer.settings(), reviewer.models()])
        json(response, 200, {
          settings,
          defaults: DEFAULT_AUTO_APPROVE_SETTINGS,
          providers,
          automaticModel: automaticReviewModel(providers),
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
    path: BRIDGE_SETTINGS_ROUTE,
    handler: async (request, response, peer) => {
      observeRequestLocale(request.headers, reviewer, options?.toolSummary)
      const method = request.method ?? 'GET'
      if (method === 'GET' || method === 'HEAD') {
        const settings = readRemoteBridgeSettings()
        json(response, 200, {
          settings: await withDetection(settings), teamRevision: templateRevision(settings.team),
          defaults: DEFAULT_REMOTE_BRIDGE_SETTINGS,
        })
        return
      }
      if (method !== 'POST' && method !== 'PUT') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const input = await readBody(request)
        if (typeof input !== 'object' || input === null || Array.isArray(input)) {
          json(response, 400, { error: 'JSON body required' })
          return
        }
        const body = input as Partial<RemoteBridgeSettings> & { expectedTeamRevision?: string }
        const changesExperiments = editsExperiments(body)
        if (changesExperiments) {
          if (!isLocalRuntimePathWrite(ctx, request, peer) || !admittedBrowser(ctx, request, peer)) {
            json(response, 403, { error: 'Experiments require a local authenticated browser' }); return
          }
          if (body.expEnabled !== undefined && typeof body.expEnabled !== 'boolean') {
            json(response, 400, { error: 'Experimental switches must be boolean' }); return
          }
        }
        if (body.debugOutgoingInstructions !== undefined && typeof body.debugOutgoingInstructions !== 'boolean') {
          json(response, 400, { error: 'debugOutgoingInstructions must be a boolean' })
          return
        }
        if (body.userMessageOnly !== undefined && typeof body.userMessageOnly !== 'boolean') {
          json(response, 400, { error: 'userMessageOnly must be a boolean' })
          return
        }
        if (body.dshRemoteMode !== undefined && body.dshRemoteMode !== 'native' && body.dshRemoteMode !== 'mcp') {
          json(response, 400, { error: 'dshRemoteMode must be "native" or "mcp"' })
          return
        }
        if (body.agentTeamMode !== undefined && parseAgentTeamMode(body.agentTeamMode) === undefined) {
          json(response, 400, { error: 'agentTeamMode must be "disabled", "enabled", or "manual"' })
          return
        }
        if (body.favoriteModels !== undefined && !Array.isArray(body.favoriteModels)) {
          json(response, 400, { error: 'favoriteModels must be an array' })
          return
        }
        if (body.lastPickerTab !== undefined && body.lastPickerTab !== 'favorites' && body.lastPickerTab !== 'harness') {
          json(response, 400, { error: 'lastPickerTab must be "favorites" or "harness"' })
          return
        }
        if (body.githubStarClicked !== undefined && typeof body.githubStarClicked !== 'boolean') {
          json(response, 400, { error: 'githubStarClicked must be a boolean' })
          return
        }
        if (body.autoCheckUpdates !== undefined && typeof body.autoCheckUpdates !== 'boolean') {
          json(response, 400, { error: 'autoCheckUpdates must be a boolean' })
          return
        }
        if (body.modelEfforts !== undefined && (typeof body.modelEfforts !== 'object' || body.modelEfforts === null || Array.isArray(body.modelEfforts))) {
          json(response, 400, { error: 'modelEfforts must be an object' })
          return
        }
        if ((body.runtimePaths !== undefined || body.claudeRuntime !== undefined) && !isLocalRuntimePathWrite(ctx, request, peer)) {
          json(response, 403, { error: 'Runtime paths must be edited in the local Host settings page' })
          return
        }
        const appearance = body.appearance === undefined ? undefined : appearanceSchema.parse(body.appearance)
        const current = readRemoteBridgeSettings()
        const flags = experiments({ ...current, ...body })
        let claudeRuntime = current.claudeRuntime
        if (body.claudeRuntime !== undefined) {
          if (!options?.refreshClaudeDiscovery) throw new Error('Claude runtime is not editable')
          claudeRuntime = claudeRuntimeSchema.parse(body.claudeRuntime)
          if (claudeRuntime.source === 'custom' && !runtimePathExists('claude', claudeRuntime.path)) {
            throw new Error('Expected an executable Claude Code file at an absolute local path')
          }
        }
        const runtimePaths = body.runtimePaths === undefined ? current.runtimePaths
          : patchRuntimePaths(current.runtimePaths, body.runtimePaths, options?.canSetRuntimePath ?? (() => false))
        // Panel posts carry one knob at a time; each merges into the stored
        // value so a partial save never drops the other handoff fields.
        const handoff = body.handoff === undefined
          ? current.handoff
          : { ...(current.handoff ?? {}), ...body.handoff }
        const sharedTools = body.sharedTools === undefined
          ? current.sharedTools
          : { ...(current.sharedTools ?? {}), ...body.sharedTools }
        const incomingEfforts = body.modelEfforts === undefined ? undefined : parseModelEfforts(body.modelEfforts)
        const modelEfforts = incomingEfforts === undefined
          ? current.modelEfforts
          : { ...(current.modelEfforts ?? {}), ...incomingEfforts }
        const agentTeamMode = body.agentTeamMode === undefined ? current.agentTeamMode : parseAgentTeamMode(body.agentTeamMode)
        const favoriteModels = body.favoriteModels === undefined ? current.favoriteModels : (parseFavoriteModels(body.favoriteModels) ?? [])
        const lastPickerTab = body.lastPickerTab === undefined ? current.lastPickerTab : body.lastPickerTab
        const addition = promptPatch(body.systemPromptAppend, false)
        const systemPromptAppend = addition === undefined
          ? current.systemPromptAppend
          : { ...current.systemPromptAppend, ...addition }
        const harnessSystemPrompts = harnessPromptPatch(current.harnessSystemPrompts, body.harnessSystemPrompts)
        const dshPromptSections = dshPromptSectionsPatch(current.dshPromptSections, body.dshPromptSections)
        const modelAvailability = mergeModelAvailability(current.modelAvailability, parseModelAvailability(body.modelAvailability))
        const mergedAppearance = mergeAppearance(current.appearance, appearance)
        const saved: RemoteBridgeSettings = {
          ...flags,
          ...(mergedAppearance === undefined ? {} : { appearance: mergedAppearance }),
          ...(claudeRuntime === undefined ? {} : { claudeRuntime }),
          ...(runtimePaths === undefined ? {} : { runtimePaths }),
          ...(modelAvailability === undefined ? {} : { modelAvailability }),
          dshRemoteMode: body.dshRemoteMode ?? current.dshRemoteMode,
          ...(body.team === undefined && current.team === undefined ? {} : {
            team: body.team === undefined ? current.team : parseTeamSettings(body.team),
          }),
          ...(body.disabled === undefined && current.disabled === undefined ? {} : { disabled: { ...current.disabled, ...body.disabled } }),
          ...(body.defaults === undefined && current.defaults === undefined ? {} : { defaults: { ...current.defaults, ...body.defaults } }),
          ...(body.rememberSelection === undefined && current.rememberSelection === undefined
            ? {}
            : { rememberSelection: body.rememberSelection ?? current.rememberSelection }),
          ...(handoff === undefined ? {} : { handoff }),
          ...(sharedTools === undefined ? {} : { sharedTools }),
          ...(modelEfforts === undefined ? {} : { modelEfforts }),
          ...(agentTeamMode === undefined ? {} : { agentTeamMode }),
          ...(favoriteModels === undefined ? {} : { favoriteModels }),
          ...(lastPickerTab === undefined ? {} : { lastPickerTab }),
          ...(body.githubStarClicked === true || (body.githubStarClicked === undefined && current.githubStarClicked === true)
            ? { githubStarClicked: true }
            : {}),
          ...(body.autoCheckUpdates === undefined && current.autoCheckUpdates === undefined
            ? {}
            : { autoCheckUpdates: body.autoCheckUpdates ?? current.autoCheckUpdates }),
          promptSettingsVersion: PROMPT_SETTINGS_VERSION,
          ...(systemPromptAppend === undefined ? {} : { systemPromptAppend }),
          ...(body.debugOutgoingInstructions === undefined && current.debugOutgoingInstructions === undefined ? {} : {
            debugOutgoingInstructions: body.debugOutgoingInstructions ?? current.debugOutgoingInstructions,
          }),
          ...(body.userMessageOnly === undefined && current.userMessageOnly === undefined ? {} : {
            userMessageOnly: body.userMessageOnly ?? current.userMessageOnly,
          }),
          ...(harnessSystemPrompts === undefined ? {} : { harnessSystemPrompts }),
          ...(dshPromptSections === undefined ? {} : { dshPromptSections }),
          // `lastSelection` is written by the runtime when a selection commits;
          // a panel save must not drop the recorded selection.
          ...(current.lastSelection === undefined ? {} : { lastSelection: current.lastSelection }),
        }
        if (body.team !== undefined && body.expectedTeamRevision !== templateRevision(current.team)) {
          json(response, 409, { error: 'Team settings changed. Reopen settings before editing.' })
          return
        }
        writeRemoteBridgeSettings(saved)
        if (body.runtimePaths !== undefined) {
          for (const id of EXTERNAL_HARNESS_IDS) {
            if (isRuntimePathHarness(id) && runtimePaths?.[id] !== current.runtimePaths?.[id]) await options?.refreshRuntimeDiscovery?.(id)
          }
        }
        if (body.claudeRuntime !== undefined) await options?.refreshClaudeDiscovery?.()
        if (body.disabled !== undefined || body.modelAvailability !== undefined || body.runtimePaths !== undefined || body.claudeRuntime !== undefined) {
          options?.onCatalogSettingsChanged?.()
        }
        if (body.agentTeamMode !== undefined && agentTeamMode !== undefined && agentTeamMode !== 'manual') {
          const agents = (ctx as unknown as { get(key: string): unknown }).get('agents') as
            | { list?(): Iterable<{ session?: { header?: { parentSession?: unknown } } }> }
            | undefined
          if (typeof agents?.list === 'function') {
            for (const liveAgent of agents.list()) {
              if (liveAgent.session?.header?.parentSession === undefined) {
                await syncAgentTeamMode(ctx as unknown as ServiceLookup, liveAgent, agentTeamMode)
              }
            }
          }
        }
        const view = await withDetection(saved)
        json(response, 200, body.team === undefined ? view : { ...view, teamRevision: templateRevision(saved.team) })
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
        const sessions = (ctx as unknown as ServiceLookup).get('sessions') as LiveSessionLookup | undefined
        const sessionCwd = sessions?.get(sessionId)?.header?.cwd
        const runtimeFacade = (ctx as unknown as ServiceLookup).get('federatedHarness') as {
          resolveOpenFilePath?: (rawPath: string, sid: string, cwd: string | undefined) => Promise<string>
        } | undefined
        const resolver = options?.resolveOpenFilePath
          ?? (runtimeFacade?.resolveOpenFilePath !== undefined
            ? (rawPath: string, sid: string, cwd: string | undefined) => runtimeFacade.resolveOpenFilePath!(rawPath, sid, cwd)
            : undefined)
        const resolvedPath = resolver !== undefined ? await resolver(path, sessionId, sessionCwd) : path
        recordOpenFile(sessionId, resolvedPath)
        json(response, 200, { queued: true, path: resolvedPath })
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
    path: PROMPT_SECTIONS_CATALOG_ROUTE,
    handler: async (request, response) => {
      const method = request.method ?? 'GET'
      if (method !== 'GET' && method !== 'HEAD') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const catalog: DshPromptCatalog = options?.listPromptSections === undefined
          ? { source: 'unavailable', sections: [], collaborationPrompt: COLLABORATION_SYSTEM_PROMPT }
          : await options.listPromptSections()
        json(response, 200, catalog)
      } catch (error) {
        ctx.logger.debug('federated-harness: cannot read DSH prompt sections catalog: %s', error)
        json(response, 200, { source: 'unavailable', sections: [], collaborationPrompt: COLLABORATION_SYSTEM_PROMPT })
      }
    },
  }))
  disposers.push(webServer.register({
    kind: 'exact',
    path: SHARED_TOOLS_CATALOG_ROUTE,
    handler: async (request, response) => {
      const method = request.method ?? 'GET'
      if (method !== 'GET' && method !== 'HEAD') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      const settings = readRemoteBridgeSettings()
      let catalog: Awaited<ReturnType<typeof settingsToolCatalog>>
      try {
        catalog = await settingsToolCatalog(ctx)
      } catch (error) {
        ctx.logger.debug('federated-harness: cannot read shared tool catalog: %s', error)
        json(response, 503, { error: 'DSH tool catalog unavailable' })
        return
      }
      // The auto-inject group owns dsh_open_file and dsh_goal_update (plugin
      // tools, never listed here) and the curated job tools, which supersede
      // the registry's own job_output/job_kill entries. The rest of the
      // registry groups by its providing MCP server — `mcp__<server>__<tool>`
      // public names — so one switch serves a whole server's tool set; tools
      // outside that namespace are per-tool.
      const memberTools: readonly string[] = sharedMemberTools((settings.team?.members.length ?? 0) > 0)
      const dynamicAlwaysShared = options?.listAlwaysSharedTools?.()
        ?? ((ctx as unknown as { get?(key: string): unknown }).get?.('federatedHarness') as { listAlwaysSharedTools?: () => readonly string[] } | undefined)?.listAlwaysSharedTools?.()
        ?? []
      const dynamicAlwaysSet = new Set(dynamicAlwaysShared)
      const autoInjected = new Set([OPEN_FILE_TOOL, GOAL_UPDATE_TOOL, 'job_output', 'job_kill', 'present', ...memberTools, ...dynamicAlwaysSet])
      const servers = new Map<string, { name: string; description: string; shared: boolean }[]>()
      const core: { name: string; description: string; shared: boolean }[] = []
      for (const tool of catalog) {
        if (autoInjected.has(tool.name)) continue
        const entry = {
          name: tool.name,
          description: tool.description,
          shared: tool.name === SIDE_TOOL ? sideToolEnabled(ctx, settings) : settings.sharedTools?.[tool.name] === true,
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
        automaticallyShared: catalog
          .filter(tool => memberTools.includes(tool.name) || dynamicAlwaysSet.has(tool.name))
          .map(tool => sharedToolWireName(tool.name)),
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
    path: SHARED_CAPABILITIES_CATALOG_ROUTE,
    handler: async (request, response) => {
      const method = request.method ?? 'GET'
      if (method !== 'GET' && method !== 'HEAD') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      const settings = readRemoteBridgeSettings()
      let rawTools: Awaited<ReturnType<typeof settingsToolCatalog>> = []
      let toolsAvailable = true
      try {
        rawTools = await settingsToolCatalog(ctx)
      } catch (error) {
        toolsAvailable = false
        ctx.logger.debug('federated-harness: cannot read shared tool catalog: %s', error)
      }
      let promptCatalog: DshPromptCatalog
      try {
        promptCatalog = options?.listPromptSections === undefined
          ? { source: 'unavailable', sections: [], collaborationPrompt: COLLABORATION_SYSTEM_PROMPT }
          : await options.listPromptSections()
      } catch (error) {
        ctx.logger.debug('federated-harness: cannot read DSH prompt sections catalog: %s', error)
        promptCatalog = { source: 'unavailable', sections: [], collaborationPrompt: COLLABORATION_SYSTEM_PROMPT }
      }
      if (!toolsAvailable && promptCatalog.sections.length === 0) {
        json(response, 503, { error: 'DSH capabilities catalog unavailable' })
        return
      }
      const footerTools = new Set(sharedMemberTools((settings.team?.members.length ?? 0) > 0))
      const runtimeFacade = (ctx as unknown as { get?(key: string): unknown }).get?.('federatedHarness') as {
        listAlwaysSharedTools?: () => readonly string[]
        listSharedBundles?: () => readonly SharedBundleRegistration[]
      } | undefined
      const dynamicAlwaysShared = options?.listAlwaysSharedTools?.()
        ?? runtimeFacade?.listAlwaysSharedTools?.()
        ?? []
      const dynamicAlwaysSet = new Set(dynamicAlwaysShared)
      if (dynamicAlwaysSet.has(SESSION_CREATE_TOOL)) footerTools.add(SESSION_CREATE_TOOL)
      const builtInAutoInjected = new Set([OPEN_FILE_TOOL, GOAL_UPDATE_TOOL, 'job_output', 'job_kill', 'present', ...footerTools])
      const capabilityTools: CapabilityToolInput[] = []
      for (const tool of rawTools) {
        if (builtInAutoInjected.has(tool.name)) continue
        const isDynamicAlways = dynamicAlwaysSet.has(tool.name)
        capabilityTools.push({
          name: tool.name,
          description: tool.description,
          shared: isDynamicAlways
            ? true
            : tool.name === SIDE_TOOL
              ? sideToolEnabled(ctx, settings)
              : settings.sharedTools?.[tool.name] === true,
          ...(isDynamicAlways ? { alwaysShared: true } : {}),
          ...(tool.guidanceSection === undefined ? {} : { guidanceSection: tool.guidanceSection }),
        })
      }
      const explicitBundles = options?.listSharedBundles?.() ?? runtimeFacade?.listSharedBundles?.() ?? []
      const profileDir = options?.resolveProfileDir?.()
      const cachePath = join(options?.federatedRoot ?? federatedRoot(), 'plugin-bundle-scan-cache.json')
      const unified = buildSharedCapabilitiesCatalog({
        tools: capabilityTools,
        promptCatalog,
        automaticallyShared: rawTools
          .filter(tool => footerTools.has(tool.name))
          .map(tool => sharedToolWireName(tool.name)),
        explicitBundles,
        ...(profileDir === undefined ? {} : { profileDir }),
        cachePath,
      })
      json(response, 200, unified)
    },
  }))
  disposers.push(webServer.register({
    kind: 'exact',
    path: SESSION_SEARCH_ROUTE,
    handler: async (request, response, peer) => {
      const method = request.method ?? 'GET'
      if (method === 'GET' || method === 'HEAD') {
        json(response, 200, readSessionSearchStatus(ctx))
        return
      }
      if (method !== 'POST' && method !== 'PUT') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      if (request.headers?.origin !== undefined && !admittedBrowser(ctx, request, peer)) {
        json(response, 403, { error: 'Authenticated browser required' })
        return
      }
      let body: unknown
      try {
        body = await readBody(request, 1024)
      } catch (error: unknown) {
        json(response, 400, { error: error instanceof Error ? error.message : String(error) })
        return
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body) || typeof (body as { enabled?: unknown }).enabled !== 'boolean') {
        json(response, 400, { error: 'enabled must be a boolean' })
        return
      }
      try {
        const updated = await setSessionSearchEnabled(ctx, (body as { enabled: boolean }).enabled)
        options?.onSessionSearchChanged?.()
        json(response, 200, updated)
      } catch (error: unknown) {
        json(response, 409, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  }))
  disposers.push(webServer.register({
    kind: 'exact',
    path: AUTO_APPROVE_REVIEWS_ROUTE,
    handler: async (request, response) => {
      observeRequestLocale(request.headers, reviewer, options?.toolSummary)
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
      const normalizedSince = Number.isFinite(since) ? since : 0
      const isSessionPoll = callId === null && action === null && sessionId !== ''
      // Fast-path 304 for hydrated session polls when nothing changed since the client's last ETag.
      if (isSessionPoll && reviewer.isHydrated(sessionId)) {
        const fastEtag = `"r:${sessionId}:${reviewer.sessionRevision(sessionId)}:${normalizedSince}"`
        if (etagMatches(request.headers?.['if-none-match'], fastEtag)) {
          notModified(response, fastEtag)
          return
        }
      }
      // A transcript row knows the call it belongs to. Native call ids and the
      // ids DSH logs for the same call can differ, so the row may also name the
      // exact action text the reviewer recorded.
      const byCall = callId === null ? [] : await reviewer.listByCall(callId)
      const found: readonly AutoApproveReview[] = byCall.length > 0
        ? byCall
        : (action !== null
          ? await reviewer.listByAction(action)
          : (sessionId === '' ? [] : await reviewer.list(sessionId, normalizedSince)))
      const reviews = found

      if (isSessionPoll) {
        const etag = `"r:${sessionId}:${reviewer.sessionRevision(sessionId)}:${normalizedSince}"`
        if (etagMatches(request.headers?.['if-none-match'], etag)) {
          notModified(response, etag)
          return
        }
        json(response, 200, { reviews }, { etag })
        return
      }
      json(response, 200, { reviews })
    },
  }))
  if (options?.toolSummary !== undefined) {
    const toolSummary = options.toolSummary
    disposers.push(webServer.register({
      kind: 'exact',
      path: TOOL_SUMMARY_SETTINGS_ROUTE,
      handler: async (request, response) => {
        observeRequestLocale(request.headers, reviewer, toolSummary)
        const method = request.method ?? 'GET'
        if (method === 'GET' || method === 'HEAD') {
          const [settings, providers] = await Promise.all([toolSummary.settings(), toolSummary.models()])
          json(response, 200, {
            settings,
            defaults: DEFAULT_TOOL_SUMMARY_SETTINGS,
            providers,
            automaticModel: automaticReviewModel(providers),
            detectedLocale: toolSummary.detectedLocale(),
          })
          return
        }
        if (method === 'DELETE') {
          toolSummary.clearCache()
          json(response, 200, { cleared: true })
          return
        }
        if (method !== 'POST' && method !== 'PUT') {
          json(response, 405, { error: 'method not allowed' })
          return
        }
        try {
          const body = await readBody(request, 16 * 1024)
          if (typeof body === 'object' && body !== null && !Array.isArray(body)
            && (body as { action?: unknown }).action === 'clear-cache') {
            toolSummary.clearCache()
            json(response, 200, { cleared: true, settings: await toolSummary.settings() })
            return
          }
          const saved = await toolSummary.saveSettings(body)
          json(response, 200, saved)
        } catch (error: unknown) {
          json(response, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }))
    disposers.push(webServer.register({
      kind: 'exact',
      path: TOOL_SUMMARY_ITEMS_ROUTE,
      handler: async (request, response) => {
        observeRequestLocale(request.headers, reviewer, toolSummary)
        const method = request.method ?? 'GET'
        if (method !== 'GET' && method !== 'HEAD') {
          json(response, 405, { error: 'method not allowed' })
          return
        }
        const url = new URL(request.url ?? TOOL_SUMMARY_ITEMS_ROUTE, 'http://localhost')
        const sessionId = url.searchParams.get('sessionId') ?? ''
        const since = Number.parseInt(url.searchParams.get('since') ?? '0', 10)
        const normalizedSince = Number.isFinite(since) && since > 0 ? since : 0
        const settings = await toolSummary.settings()
        const enabledFlag = settings.enabled ? '1' : '0'
        const thinkingFlag = settings.summarizeThinking ? '1' : '0'
        if (sessionId !== '' && toolSummary.isHydrated(sessionId)) {
          const fastEtag = `"ts:${enabledFlag}:${thinkingFlag}:${sessionId}:${toolSummary.revision(sessionId)}:${normalizedSince}"`
          if (etagMatches(request.headers?.['if-none-match'], fastEtag)) {
            notModified(response, fastEtag)
            return
          }
        }
        const items = sessionId === '' ? [] : toolSummary.list(sessionId, normalizedSince)
        const revision = sessionId === '' ? 0 : toolSummary.revision(sessionId)
        const etag = `"ts:${enabledFlag}:${thinkingFlag}:${sessionId}:${revision}:${normalizedSince}"`
        if (etagMatches(request.headers?.['if-none-match'], etag)) {
          notModified(response, etag)
          return
        }
        json(
          response,
          200,
          { enabled: settings.enabled, summarizeThinking: settings.summarizeThinking, revision, items },
          { etag },
        )
      },
    }))
  }
  if (options?.costControl !== undefined) {
    const costControl = options.costControl
    disposers.push(webServer.register({
      kind: 'exact',
      path: COST_CONTROL_ROUTE,
      handler: async (request, response, peer) => {
        const method = request.method ?? 'GET'
        if (method === 'GET' || method === 'HEAD') {
          if (!admittedBrowser(ctx, request, peer)) {
            json(response, 403, { error: 'Forbidden' })
            return
          }
          try {
            json(response, 200, await costControl.getSnapshot())
          } catch (error: unknown) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        if (method === 'POST' || method === 'PUT') {
          if (!isAuthenticatedSameOriginJsonPost(ctx, request, peer)) {
            json(response, 403, { error: 'Forbidden' })
            return
          }
          let body: unknown
          try {
            body = await readBody(request, 64 * 1024)
          } catch (error: unknown) {
            json(response, 400, { error: error instanceof Error ? error.message : String(error) })
            return
          }
          const parsed = costControlPatchSchema.safeParse(body)
          if (!parsed.success) {
            json(response, 400, { error: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') })
            return
          }
          try {
            const updated = await costControl.update(parsed.data as CostControlPatch)
            json(response, 200, updated)
          } catch (error: unknown) {
            json(response, 500, { error: error instanceof Error ? error.message : String(error) })
          }
          return
        }
        json(response, 405, { error: 'method not allowed' })
      },
    }))
    disposers.push(webServer.register({
      kind: 'exact',
      path: CACHE_SESSION_STATUS_ROUTE,
      handler: (request, response, peer) => {
        const method = request.method ?? 'GET'
        if (method !== 'GET' && method !== 'HEAD') {
          json(response, 405, { error: 'method not allowed' })
          return
        }
        if (!admittedBrowser(ctx, request, peer)) {
          json(response, 403, { error: 'Forbidden' })
          return
        }
        const url = new URL(request.url ?? '/', 'http://local')
        const sessionId = url.searchParams.get('sessionId') ?? ''
        try {
          json(response, 200, costControl.getSessionCacheStatus(sessionId))
        } catch (error: unknown) {
          json(response, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }))
  }
  disposers.push(registerNotesRoute(ctx, webServer, options))
  return disposers
}

/**
 * Register the notes panel route (session and project scopes).
 *
 * Session notes path off the session id; project notes need the workspace
 * the session belongs to, which the live session store names exactly.
 * @param ctx - owning Cordis Context; the `sessions` service is optional.
 * @param webServer - web server registrar the route lands on.
 * @param options - federated root the notes files live under; defaults to
 *   the DSH home so a bare registration reads the standard location.
 * @returns the route disposer.
 */
export function registerNotesRoute(
  ctx: Context,
  webServer: ControlRouteHost,
  options?: { readonly federatedRoot?: string; readonly localHarnesses?: () => Promise<readonly HarnessId[]> },
): () => void {
  const NOTES_ROUTE = `${CONTROL_ROUTE_PREFIX}/notes`
  const NOTES_CAP_BYTES = 64 * 1024
  const notesRoot = options?.federatedRoot ?? federatedRoot()
  /**
   * Session id → workspace record last written by this route. The record only
   * exists so a later open of the same session (a restart, an inactive tab)
   * resolves the same workspace without a live session.
   */
  const rememberedWorkspaces = new Map<string, string>()

  /** Read a JSON record and return its non-empty string `cwd`. */
  const recordCwd = async (path: string): Promise<string | undefined> => {
    try {
      const record = JSON.parse(await readFile(path, 'utf8')) as { cwd?: unknown }
      return typeof record.cwd === 'string' && record.cwd !== '' ? record.cwd : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Persist the resolved workspace next to the session so a later read finds
   * it without a live session. Best effort: the answer never depends on it.
   */
  const rememberWorkspace = async (sessionId: string, cwd: string): Promise<void> => {
    if (rememberedWorkspaces.get(sessionId) === cwd) return
    rememberedWorkspaces.set(sessionId, cwd)
    try {
      const directory = join(notesRoot, 'sessions', encodeURIComponent(sessionId))
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await writeFile(join(directory, 'workspace.json'), `${JSON.stringify({ sessionId, cwd }, null, 2)}\n`, 'utf8')
    } catch {
      // Diagnostics only: the live session answers every read while it exists.
    }
  }

  /**
   * Resolve the workspace a session's project notes belong to. The live
   * session store is authoritative — its header carries the absolute cwd the
   * session was created with, for native and federated turns alike. The file
   * records are older writers' hints and only trusted when they name this
   * session. There is deliberately no directory-wide guess: a workspace that
   * cannot be named answers "unknown" instead of another workspace's notes,
   * because showing the wrong project's notes reads as if every project shared
   * one file.
   */
  const resolveProjectCwd = async (sessionId: string): Promise<{ readonly cwd: string; readonly source: string } | undefined> => {
    const sessions: LiveSessionLookup | undefined = ctx.get('sessions')
    const liveCwd = sessions?.get(sessionId)?.header?.cwd
    if (typeof liveCwd === 'string' && liveCwd !== '') {
      await rememberWorkspace(sessionId, liveCwd)
      return { cwd: liveCwd, source: 'live-session' }
    }
    const directory = join(notesRoot, 'sessions', encodeURIComponent(sessionId))
    for (const [file, source] of [
      ['workspace.json', 'workspace-record'],
      ['dsh.handoff.v2.json', 'handoff-envelope'],
    ] as const) {
      const cwd = await recordCwd(join(directory, file))
      if (cwd !== undefined) return { cwd, source }
    }
    try {
      const active = JSON.parse(await readFile(join(notesRoot, 'sessions', 'active-session.json'), 'utf8')) as {
        readonly sessionId?: unknown
        readonly cwd?: unknown
      }
      // One shared record across sessions: only this session's entry counts.
      if (active.sessionId === sessionId && typeof active.cwd === 'string' && active.cwd !== '') {
        return { cwd: active.cwd, source: 'active-session' }
      }
    } catch {
      // No active-session record.
    }
    // No workspace-wide guess. An unresolved workspace answers "unknown" below
    // instead of borrowing the most recently touched project's notes.
    return undefined
  }

  return webServer.register({
    kind: 'exact',
    path: NOTES_ROUTE,
    handler: async (request, response) => {
      const method = request.method ?? 'GET'
      const url = new URL(request.url ?? '/', 'http://local')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const scope = url.searchParams.get('scope') === 'project' ? 'project' : 'session'
      if (sessionId === '') { json(response, 400, { error: 'sessionId is required' }); return }

      // The panel names the workspace it is showing: the client reads the cwd
      // from the session list it already holds, which is the only side that
      // knows which project the user is looking at. Host-side resolution is
      // the fallback for callers that do not send one.
      const requestedCwd = url.searchParams.get('cwd') ?? ''
      const clientCwd = scope === 'project' && isAbsolute(requestedCwd) ? requestedCwd : ''
      const resolved = clientCwd !== ''
        ? undefined
        : scope !== 'project'
          ? undefined
          : await resolveProjectCwd(sessionId)
      // Remember the panel's workspace before answering: the record is what a
      // later read (or a notes tool call) resolves without a live session.
      if (clientCwd !== '') await rememberWorkspace(sessionId, clientCwd)
      const cwd = clientCwd !== '' ? clientCwd : resolved?.cwd ?? ''
      const facts = clientCwd !== ''
        ? { cwd: clientCwd, source: 'client-cwd' }
        : resolved === undefined
          ? {}
          : { cwd: resolved.cwd, source: resolved.source }

      if (scope === 'project' && cwd === '') {
        // Nothing saved yet for an unresolved workspace: a write has no file
        // to land in, so it fails loud instead of silently dropping the edit.
        if (method === 'PUT') {
          json(response, 409, { error: 'the workspace of this session is unknown; open a turn first so its workspace can be resolved' })
          return
        }
        json(response, 200, { content: '', updatedAt: null, scope, note: 'no workspace resolved yet — run a turn first' })
        return
      }

      const filePath = scope === 'project'
        ? projectNotesFile(notesRoot, cwd)
        : sessionNotesFile(notesRoot, sessionId)

      if (method === 'GET' || method === 'HEAD') {
        try {
          const content = await readFile(filePath, 'utf8')
          const stats = await stat(filePath)
          json(response, 200, { content, updatedAt: stats.mtime.toISOString(), scope, ...facts })
        } catch {
          json(response, 200, { content: '', updatedAt: null, scope, ...facts })
        }
        return
      }
      if (method === 'PUT') {
        const body = await readBody(request) as { content?: unknown; expectedUpdatedAt?: unknown }
        const content = typeof body?.content === 'string' ? body.content : ''
        if (Buffer.byteLength(content, 'utf8') > NOTES_CAP_BYTES) {
          json(response, 413, { error: `notes are capped at ${String(NOTES_CAP_BYTES)} bytes` })
          return
        }
        // A writer that read the file names the version it edited; a notes tool
        // call in between makes that version stale, and the write is refused
        // rather than erasing the newer entries.
        if (body?.expectedUpdatedAt !== undefined) {
          const current = await stat(filePath).then(stats => stats.mtime.toISOString(), () => null)
          if (current !== body.expectedUpdatedAt) {
            json(response, 409, { error: 'the notes changed since they were read', code: 'notes-conflict' })
            return
          }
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
  })
}
