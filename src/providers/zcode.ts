import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type {
  HarnessProvider,
  HarnessProviderInfo,
  HarnessModelInfo,
  HarnessTurnRequest,
  HarnessTurnResult,
} from '../contracts.ts'
import { zcodePermissionModeFor } from '../permissions.ts'
import {
  attachTurnUsage,
  timelineHasText,
  zcodeFallbackEvent,
  zcodeFamilySelection,
  zcodeModelsFromEndpointRegistry,
  zcodePersonalProviders,
  zcodeTimelineEvents,
  zcodeUsage,
  type ZcodeTimelineRow,
} from './zcode-protocol.ts'
import {
  ZcodeAppServerClient,
  type ZcodeAppServerEvents,
  type ZcodePermissionDecision,
  type ZcodePermissionRequest,
  type ZcodeUserInputRequest,
} from './zcode-appserver.ts'

/**
 * Deployment-owned ZCode process and selection settings. ZCode has no
 * standalone CLI distribution: the agent core ships inside the desktop app's
 * bundle, so `binary` names the bundled `zcode.cjs` when the installed app is
 * not where this provider probes for it.
 */
export interface ZcodeProviderConfig {
  readonly models: readonly HarnessModelInfo[]
  readonly env: Record<string, string>
  readonly disposeGraceMs: number
  /** Absolute path of the bundled `zcode.cjs` agent core. */
  readonly binary?: string
  /** Root of the ZCode installation; defaults to `~/.zcode` (or `ZCODE_HOME`). */
  readonly home?: string
  /** Session database of the ZCode installation, when it is not the default. */
  readonly dbPath?: string
}

/** Environment variable the ZCode desktop app itself spawns the core with. */
const BINARY_ENV = 'GLM_BINARY_PATH'

/** Locations the bundled agent core is probed for, after any explicit config. */
const BINARY_PROBES: readonly string[] = [
  '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
  '~/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
]

/** Default session database of a ZCode installation. */
export function zcodeDbPath(home: string): string {
  return join(home, 'cli', 'db', 'db.sqlite')
}

/**
 * Resolve the root of the ZCode installation this provider reads: an explicit
 * config value, then `ZCODE_HOME`, then the user's default `~/.zcode`.
 * @param config - provider configuration carrying an explicit override.
 * @param env - environment the `ZCODE_HOME` override is read from.
 * @returns the installation root holding `v2/` and `cli/`.
 */
export function resolveZcodeHome(
  config: Pick<ZcodeProviderConfig, 'home'> = {},
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (config.home !== undefined) return expand(config.home)
  const fromEnv = env['ZCODE_HOME']
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : join(homedir(), '.zcode')
}

function expand(path: string): string {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

/**
 * Probe for the bundled agent core this provider drives.
 * @param config - provider configuration carrying an explicit override.
 * @param env - environment the probe reads `GLM_BINARY_PATH` from.
 * @param probes - bundle locations probed after the environment.
 * @returns the absolute path of the `zcode.cjs` script, or undefined when no
 * probed location holds one.
 * @throws when an explicitly configured `binary` does not exist — that is a
 * self-contained misconfiguration the deployment must fix, not an absent
 * product.
 */
export function probeZcodeBinary(
  config: Pick<ZcodeProviderConfig, 'binary'> = {},
  env: NodeJS.ProcessEnv = process.env,
  probes: readonly string[] = BINARY_PROBES,
): string | undefined {
  if (config.binary !== undefined) {
    if (!existsSync(config.binary)) {
      throw new Error(`federated-harness: zcode.binary ${JSON.stringify(config.binary)} does not exist`)
    }
    return config.binary
  }
  const fromEnv = env[BINARY_ENV]
  const candidates = [
    ...(typeof fromEnv === 'string' && fromEnv.length > 0 ? [fromEnv] : []),
    ...probes.map(expand),
  ]
  return candidates.find(candidate => existsSync(candidate))
}

/**
 * Resolve the bundled agent core or fail the turn that needs it.
 * @param config - provider configuration carrying an explicit override.
 * @returns the absolute path of the `zcode.cjs` script.
 * @throws when no configured, inherited, or probed location holds one.
 */
export function resolveZcodeBinary(config: Pick<ZcodeProviderConfig, 'binary'> = {}): string {
  const fromEnv = process.env[BINARY_ENV]
  const candidates = [
    ...(config.binary === undefined ? [] : [config.binary]),
    ...(typeof fromEnv === 'string' && fromEnv.length > 0 ? [fromEnv] : []),
    ...BINARY_PROBES.map(expand),
  ]
  const resolved = candidates.find(candidate => existsSync(candidate))
  if (resolved !== undefined) return resolved
  throw new Error(
    'federated-harness: no ZCode agent core found. Install the ZCode desktop app, '
    + `or set zcode.binary in the Bundle config (or ${BINARY_ENV}) to the bundled `
    + `zcode.cjs. Probed: ${candidates.join(', ')}`,
  )
}

export function zcodeProviderInfo(models: readonly HarnessModelInfo[]): HarnessProviderInfo {
  return {
    id: 'zcode',
    name: 'ZCode',
    transport: 'managed-cli',
    capabilities: [
      { id: 'native-session-resume', availability: 'native', detail: 'ZCode session ids are resumed through the app-server protocol on later DSH turns.' },
      { id: 'shell-and-file-tools', availability: 'native', detail: 'ZCode keeps its own tools, skills, plugins, and MCP configuration.' },
      { id: 'approvals', availability: 'bridged', detail: 'The app server asks for permission decisions and DSH answers them through its approval UI, audit log, and auto-approve reviewer.' },
      { id: 'user-input', availability: 'bridged', detail: 'Structured questions the product asks are presented through DSH user questions.' },
      { id: 'live-text-stream', availability: 'native', detail: 'Assistant text deltas stream from the app server while the turn runs; tool activity is projected when it settles.' },
      { id: 'mid-turn-steering', availability: 'unavailable', detail: 'The protocol rejects a second prompt for the same session while a turn runs, so a mid-turn message waits for the next DSH step.' },
      { id: 'model-catalog', availability: 'native', detail: 'Model rows and reasoning levels are read from the endpoint registry the ZCode app caches, including models of personal providers configured inside ZCode.' },
      { id: 'per-session-model', availability: 'native', detail: 'A model chosen in the Harness selector is sent to the turn as the protocol modelSelection, personal provider rows included.' },
    ],
    models,
  }
}

interface ZcodeSqlite {
  readonly DatabaseSync: new (
    path: string,
    options?: { readonly?: boolean },
  ) => {
    prepare(sql: string): { all(...params: unknown[]): unknown[] }
    close(): void
  }
}

/**
 * Load Node's built-in SQLite binding. The specifier stays behind a variable
 * because `node:sqlite` types arrive with newer @types/node than every engine
 * in DSH's support range ships, and a missing binding only costs the timeline
 * enrichment, never the turn.
 */
async function loadSqlite(): Promise<ZcodeSqlite | undefined> {
  try {
    const specifier = 'node:sqlite'
    return await import(specifier) as ZcodeSqlite
  } catch {
    return undefined
  }
}

/**
 * Read one session's timeline rows past the binding cursor. The CLI owns the
 * database and the desktop app shares it over WAL, so the read stays read-only
 * and any failure falls back to the turn's settled result.
 * @param dbPath - session database of the ZCode installation.
 * @param sessionId - native session this turn belongs to.
 * @param cursor - last row id a previous turn already projected.
 * @returns rows past the cursor in row order, or undefined when unreadable.
 */
export async function readZcodeTimeline(
  dbPath: string,
  sessionId: string,
  cursor: number,
): Promise<readonly ZcodeTimelineRow[] | undefined> {
  if (!existsSync(dbPath)) return undefined
  const sqlite = await loadSqlite()
  if (sqlite === undefined) return undefined
  let database: InstanceType<ZcodeSqlite['DatabaseSync']> | undefined
  try {
    database = new sqlite.DatabaseSync(dbPath, { readonly: true })
    const rows = database.prepare(
      'SELECT p.rowid AS rowid, p.id AS partId, m.data AS messageData, p.data AS partData '
      + 'FROM part p JOIN message m ON m.id = p.message_id '
      + 'WHERE p.session_id = ? AND p.rowid > ? ORDER BY p.rowid',
    ).all(sessionId, cursor)
    const timeline: ZcodeTimelineRow[] = []
    for (const row of rows) {
      const entry = typeof row === 'object' && row !== null ? row as Record<string, unknown> : {}
      const rowid = Number(entry.rowid)
      const partId = typeof entry.partId === 'string' ? entry.partId : undefined
      if (!Number.isSafeInteger(rowid) || partId === undefined) continue
      let role: unknown
      let partData: unknown
      try {
        role = (JSON.parse(String(entry.messageData)) as { readonly role?: unknown }).role
        partData = JSON.parse(String(entry.partData))
      } catch {
        continue
      }
      if (typeof role !== 'string') continue
      timeline.push({ rowid, partId, role, data: partData })
    }
    return timeline
  } catch {
    return undefined
  } finally {
    database?.close()
  }
}

/** One in-flight turn the app server's live events route to. */
interface ActiveZcodeTurn {
  readonly request: HarnessTurnRequest
  settle: (payload: Record<string, unknown>) => void
}

/**
 * Read the newest endpoint registry the installed app cached. Every app
 * version writes its own copy, so the newest `zcode-builtin.json` under the
 * provider runtime is the registry the installed app actually runs with.
 * @param home - root of the ZCode installation.
 * @returns the parsed registry, or undefined when no copy is readable.
 */
async function readEndpointRegistry(home: string): Promise<unknown> {
  const root = join(home, 'v2', 'runtime', 'provider')
  if (!existsSync(root)) return undefined
  let files: readonly string[]
  try {
    files = (await readdir(root, { recursive: true }))
      .filter((entry): entry is string => typeof entry === 'string')
      .map(entry => join(root, entry))
      .filter(path => path.endsWith('/zcode-builtin.json'))
  } catch {
    return undefined
  }
  let newest: { readonly path: string; readonly mtime: number } | undefined
  for (const path of files) {
    try {
      const mtime = (await stat(path)).mtimeMs
      if (newest === undefined || mtime > newest.mtime) newest = { path, mtime }
    } catch {
      continue
    }
  }
  if (newest === undefined) return undefined
  try {
    return JSON.parse(await readFile(newest.path, 'utf8'))
  } catch {
    return undefined
  }
}

/** Read one optional JSON document under the installation root. */
async function readJsonOptional(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * ZCode provider over the product's own app-server protocol: one long-lived
 * `app-server --stdio` process serves every session, assistant text streams
 * live, permission questions round-trip through DSH, and each settled turn is
 * projected from the session's persisted timeline.
 */
export class ZcodeManagedProvider implements HarnessProvider {
  readonly info: HarnessProviderInfo
  private readonly binary: string
  private client: ZcodeAppServerClient | undefined
  private clientChild: SubprocessHandle | undefined
  private readonly active = new Map<string, ActiveZcodeTurn>()

  constructor(
    private readonly ctx: Context,
    private readonly config: ZcodeProviderConfig,
  ) {
    this.info = zcodeProviderInfo(config.models)
    this.binary = resolveZcodeBinary(config)
  }

  /** Read the home directory this provider resolves its product facts from. */
  private home(): string {
    return resolveZcodeHome(this.config)
  }

  private dbPath(): string {
    return this.config.dbPath ?? zcodeDbPath(this.home())
  }

  /**
   * Read the model catalog out of the product's own local caches: the
   * endpoint registry the app refreshes, the plan authentication cache, the
   * provider-family selections, and the personal providers configured inside
   * ZCode. Reading credentials is structurally impossible here — the personal
   * reader keeps a field whitelist — and any unreadable cache leaves the
   * catalog to the profile.
   * @returns the models the installed ZCode offers, plan models first.
   * @throws when no endpoint registry exists because the app never ran.
   */
  async listModels(): Promise<readonly HarnessModelInfo[]> {
    const home = this.home()
    const builtin = await readEndpointRegistry(home)
    if (builtin === undefined) {
      throw new Error(
        `federated-harness: no ZCode endpoint registry under ${JSON.stringify(join(home, 'v2', 'runtime', 'provider'))} `
        + '— open the ZCode desktop app once so it caches its registry',
      )
    }
    return zcodeModelsFromEndpointRegistry({
      builtin,
      planCache: await readJsonOptional(join(home, 'v2', 'coding-plan-cache.json')),
      familySelection: zcodeFamilySelection(await readJsonOptional(join(home, 'v2', 'setting.json'))),
      personal: zcodePersonalProviders(await readJsonOptional(join(home, 'v2', 'provider_config.json'))),
    })
  }

  private readonly clientEvents: ZcodeAppServerEvents = {
    onDelta: (sessionId, delta, assistantMessageId) => {
      this.active.get(sessionId)?.request.emit({
        type: 'assistant-delta',
        id: assistantMessageId ?? `zcode-delta-${sessionId}`,
        text: delta,
      })
    },
    onPermission: async request => await this.answerPermission(request),
    onUserInput: async request => await this.answerUserInput(request),
    onTurnCompleted: (sessionId, payload) => {
      this.active.get(sessionId)?.settle(payload)
    },
  }

  private async answerPermission(request: ZcodePermissionRequest): Promise<ZcodePermissionDecision> {
    const turn = this.active.get(request.sessionId)
    if (turn === undefined) {
      return {
        decision: 'deny',
        reason: 'Rejected: this turn is no longer watched by DeepSeek Harness.',
      }
    }
    // The call becomes visible before the ask, exactly as the streaming
    // products show it; the settled projection from the timeline answers it.
    if (request.toolCallId !== undefined) {
      turn.request.emit({
        type: 'tool-started',
        id: request.toolCallId,
        name: request.toolName,
        arguments: request.input ?? {},
      })
    }
    const allowed = await turn.request.interaction.approve({
      nativeCallId: request.toolCallId ?? request.requestId,
      toolName: request.toolName,
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      arguments: request.input,
      signal: turn.request.signal,
    })
    if (allowed) return { decision: 'allow' }
    return {
      decision: 'deny',
      reason: 'Rejected by the DeepSeek Harness approval policy.',
    }
  }

  private async answerUserInput(
    request: ZcodeUserInputRequest,
  ): Promise<{ readonly answer: string } | undefined> {
    const turn = this.active.get(request.sessionId)
    if (turn === undefined) return undefined
    const answer = await turn.request.interaction.ask({
      id: request.requestId,
      question: request.question,
      ...(request.header === undefined ? {} : { header: request.header }),
      ...(request.options === undefined ? {} : { options: [...request.options] }),
      signal: turn.request.signal,
    })
    const custom = answer.custom ?? answer.selected.join(', ')
    return custom === '' ? undefined : { answer: custom }
  }

  /** The long-lived app server, started on the first turn that needs it. */
  private ensureClient(cwd: string): ZcodeAppServerClient {
    if (this.client !== undefined) return this.client
    // A DSH Desktop host runs inside Electron, whose execPath only executes
    // a plain Node script in Node mode.
    const env = process.versions.electron === undefined
      ? this.config.env
      : { ...this.config.env, ELECTRON_RUN_AS_NODE: '1' }
    const child = this.ctx.subprocess.spawn({
      argv: [process.execPath, this.binary, 'app-server', '--stdio'],
      cwd,
      stdio: {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: { maxBytes: 64 * 1024 },
      },
      graceMs: this.config.disposeGraceMs,
      env,
    })
    const client = new ZcodeAppServerClient(child, this.clientEvents)
    this.client = client
    this.clientChild = child
    void child.done.finally(() => {
      if (this.client === client) {
        client.close()
        this.client = undefined
        this.clientChild = undefined
      }
    })
    return client
  }

  /**
   * Resolve the model selection one turn asked for into the protocol's
   * provider/model pair, using the same catalog the selector reads.
   * @param model - selected model row id, when one was chosen.
   * @param effort - selected reasoning level, when one was chosen.
   * @returns the modelSelection params, or undefined to keep the product's own default.
   */
  private async modelSelection(
    model: string | undefined,
    effort: string | undefined,
  ): Promise<Record<string, unknown> | undefined> {
    if (model === undefined) return undefined
    const rows = await this.listModels().catch(() => [] as readonly HarnessModelInfo[])
    const row = rows.find(candidate => candidate.id === model)
    if (row?.providerId === undefined) {
      this.ctx.logger.warn(
        'federated-harness: ZCode model %s has no addressable provider; the product default runs instead',
        model,
      )
      return undefined
    }
    const modelId = row.id.includes('/') ? row.id.slice(row.id.indexOf('/') + 1) : row.id
    return {
      providerId: row.providerId,
      modelId,
      ...(effort === undefined ? {} : { options: { reasoningLevel: effort } }),
    }
  }

  async runTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    const client = this.ensureClient(request.cwd)
    const workspace = { workspacePath: request.cwd, workspaceKey: request.cwd }
    let sessionId = request.binding?.nativeSessionId
    if (sessionId !== undefined) {
      await client.request('session/resume', { sessionId, workspace })
    } else {
      const created = await client.request('session/create', {
        workspace,
        mode: zcodePermissionModeFor(request.permission, request.mode),
      })
      const session = created.session as Record<string, unknown> | undefined
      sessionId = text(session?.sessionId) ?? text(created.sessionId)
      if (sessionId === undefined) {
        throw new Error('federated-harness: ZCode session/create reported no session id')
      }
    }
    await client.request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' })

    let settleCompletion: (payload: Record<string, unknown>) => void = () => {}
    const completion = new Promise<Record<string, unknown>>(resolve => {
      settleCompletion = resolve
    })
    const onAbort = (): void => {
      void client.request('session/stop', { sessionId: sessionId! }).catch(() => {})
    }
    request.signal.addEventListener('abort', onAbort, { once: true })
    this.active.set(sessionId, { request, settle: settleCompletion })
    try {
      const selection = await this.modelSelection(request.model, request.effort)
      const sendResponse = await client.request('session/send', {
        sessionId,
        content: request.prompt,
        attachments: request.images.map((image, index) => ({
          kind: 'file',
          filename: image.name ?? `attachment-${index}`,
          mimeType: image.mediaType,
          sizeBytes: image.data.byteLength,
          dataBase64: Buffer.from(image.data).toString('base64'),
        })),
        ...(selection === undefined ? {} : { modelSelection: selection }),
      })
      if (sendResponse.accepted !== true) {
        throw new Error(`federated-harness: ZCode refused the turn: ${JSON.stringify(sendResponse).slice(0, 300)}`)
      }
      const payload = await completion
      return await this.project(request, sessionId!, payload)
    } finally {
      request.signal.removeEventListener('abort', onAbort)
      this.active.delete(sessionId!)
    }
  }

  /**
   * Project the settled turn: streamed deltas already rendered live, so the
   * durable projection comes from the session timeline past the binding
   * cursor — tool cards, reasoning, settled text — with the completion's own
   * response as the fallback.
   */
  private async project(
    request: HarnessTurnRequest,
    sessionId: string,
    completion: Record<string, unknown>,
  ): Promise<HarnessTurnResult> {
    const rows = await readZcodeTimeline(this.dbPath(), sessionId, request.binding?.cursor ?? 0)
    const timeline = rows === undefined
      ? []
      : attachTurnUsage(zcodeTimelineEvents(rows), zcodeUsage(completion.usage))
    if (timeline.length > 0 && timelineHasText(timeline)) {
      for (const event of timeline) request.emit(event)
    } else {
      const response = typeof completion.response === 'string' ? completion.response : ''
      if (response === '') {
        throw new Error(`federated-harness: ZCode turn settled without a response: ${JSON.stringify(completion).slice(0, 300)}`)
      }
      request.emit(zcodeFallbackEvent({
        sessionId,
        turnId: text(completion.turnId) ?? sessionId,
        response,
        ...(zcodeUsage(completion.usage) === undefined ? {} : { usage: zcodeUsage(completion.usage)! }),
      }))
    }
    return {
      binding: {
        nativeSessionId: sessionId,
        cursor: rows === undefined || rows.length === 0
          ? (request.binding?.cursor ?? 0)
          : Math.max(...rows.map(row => row.rowid)),
        updatedAt: new Date().toISOString(),
      },
      status: 'completed',
    }
  }

  /** Stop the app server and every turn it still drives, called on disposal. */
  async dispose(): Promise<void> {
    this.client?.close()
    this.client = undefined
    this.clientChild?.terminate()
    this.clientChild = undefined
  }
}
