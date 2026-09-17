import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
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
  parseZcodeTurnResult,
  timelineHasText,
  zcodeFallbackEvent,
  zcodeFamilySelection,
  zcodeModelsFromEndpointRegistry,
  zcodePersonalProviders,
  zcodeTimelineEvents,
  type ZcodeTimelineRow,
  type ZcodeTurnResultPayload,
} from './zcode-protocol.ts'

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
      { id: 'native-session-resume', availability: 'native', detail: 'ZCode session ids are persisted by the CLI and resumed with --resume on later DSH turns.' },
      { id: 'shell-and-file-tools', availability: 'native', detail: 'ZCode keeps its own tools, skills, plugins, and MCP configuration.' },
      { id: 'approvals', availability: 'conditional', detail: 'The headless CLI has no permission channel: a Session whose approvals ask runs fail-closed (writes are denied inside ZCode), an auto-approving or never-asking Session edits inside the workspace.' },
      { id: 'mid-turn-steering', availability: 'unavailable', detail: 'A message sent while a headless turn runs waits for the next DSH step.' },
      { id: 'model-catalog', availability: 'native', detail: 'Model rows and reasoning levels are read from the endpoint registry the ZCode app caches, including models of personal providers configured inside ZCode.' },
      { id: 'per-session-model', availability: 'unavailable', detail: 'ZCode selects its model at the account level; a model chosen in the Harness selector is recorded but not applied.' },
      { id: 'live-text-stream', availability: 'unavailable', detail: 'The headless CLI prints its result when the turn settles, so assistant text and tool activity appear together after the turn.' },
    ],
    models,
  }
}

/** Extension each supported image media type is attached with. */
const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

async function readStream(stream: SubprocessHandle['stdout']): Promise<string> {
  if (stream === undefined) {
    throw new Error('federated-harness: ZCode subprocess opened without its output pipe')
  }
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk as Uint8Array))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Read the collected stderr tail of a settled ZCode process. Collect-mode
 * output stays readable after exit, and `readFrom(0)` once the outcome
 * settled is the whole bounded stream.
 * @param child - settled subprocess handle spawned with a collected stderr.
 * @returns the captured stderr text, empty when none was captured.
 */
function readCollectedStderr(child: SubprocessHandle): string {
  return child.collected.stderr?.readFrom(0).text ?? ''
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

/** Headless ZCode provider: one CLI process per external turn. */
export class ZcodeManagedProvider implements HarnessProvider {
  readonly info: HarnessProviderInfo
  private readonly binary: string
  private readonly children = new Set<SubprocessHandle>()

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

  async runTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    if (request.model !== undefined) {
      this.ctx.logger.warn(
        'federated-harness: ZCode selects its model at the account level; the requested model %s was recorded but not applied',
        request.model,
      )
    }
    const directory = await mkdtemp(join(tmpdir(), 'dsh-zcode-'))
    try {
      const argv: string[] = [
        process.execPath,
        this.binary,
        '--prompt',
        request.prompt,
        '--json',
        '--cwd',
        request.cwd,
        '--mode',
        zcodePermissionModeFor(request.permission, request.mode),
      ]
      if (request.binding !== undefined) {
        argv.push('--resume', request.binding.nativeSessionId)
      }
      for (const [index, image] of request.images.entries()) {
        const extension = IMAGE_EXTENSIONS[image.mediaType]
        if (extension === undefined) {
          throw new Error(`federated-harness: ZCode cannot attach ${image.mediaType}`)
        }
        const path = join(directory, `attach-${index}.${extension}`)
        await writeFile(path, image.data)
        argv.push('--attach', path)
      }
      // A DSH Desktop host runs inside Electron, whose execPath only executes
      // a plain Node script in Node mode.
      const env = process.versions.electron === undefined
        ? this.config.env
        : { ...this.config.env, ELECTRON_RUN_AS_NODE: '1' }
      const child = this.ctx.subprocess.spawn({
        argv,
        cwd: request.cwd,
        stdio: {
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: { maxBytes: 64 * 1024 },
        },
        graceMs: this.config.disposeGraceMs,
        signal: request.signal,
        env,
      })
      this.children.add(child)
      try {
        const stdout = await readStream(child.stdout)
        const outcome = await child.done
        if (request.signal.aborted) {
          throw new Error('federated-harness: ZCode turn was interrupted before it settled')
        }
        if (outcome.exitCode !== 0) {
          throw new Error(`federated-harness: ZCode exited with code ${String(outcome.exitCode)}: ${
            readCollectedStderr(child).trim().slice(-2_000)
          }`)
        }
        const payload = parseZcodeTurnResult(stdout)
        const previous = request.binding?.nativeSessionId
        if (previous !== undefined && previous !== payload.sessionId) {
          throw new Error(`federated-harness: ZCode resumed a different session: expected ${previous}, got ${payload.sessionId}`)
        }
        return await this.project(request, payload)
      } finally {
        this.children.delete(child)
      }
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => {})
    }
  }

  /**
   * Project the settled turn: the session timeline past the binding cursor
   * when its database is readable, otherwise the turn's own result text.
   */
  private async project(
    request: HarnessTurnRequest,
    payload: ZcodeTurnResultPayload,
  ): Promise<HarnessTurnResult> {
    const dbPath = this.dbPath()
    const rows = await readZcodeTimeline(dbPath, payload.sessionId, request.binding?.cursor ?? 0)
    const timeline = rows === undefined ? [] : attachTurnUsage(zcodeTimelineEvents(rows), payload.usage)
    if (timeline.length > 0 && timelineHasText(timeline)) {
      for (const event of timeline) request.emit(event)
    } else {
      request.emit(zcodeFallbackEvent(payload))
    }
    return {
      binding: {
        nativeSessionId: payload.sessionId,
        cursor: rows === undefined || rows.length === 0
          ? (request.binding?.cursor ?? 0)
          : Math.max(...rows.map(row => row.rowid)),
        updatedAt: new Date().toISOString(),
      },
      status: 'completed',
    }
  }

  /** Stop every turn this provider still drives, called on registration disposal. */
  dispose(): void {
    for (const child of this.children) child.terminate()
    this.children.clear()
  }
}
