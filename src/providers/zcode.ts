import { NativeQuotaCache, type NativeQuota, type NativeQuotaSlot } from '../native-quota.ts'
import { DEFAULT_ZCODE_QUOTA_TIMEOUT_MS, readZcodeActivePlanQuota, readZcodeCodingPlanQuota, readZcodePersonalQuota, type ZcodeQuotaConfig } from './zcode-quota.ts'
import { bridgeReadRule } from '../readonly-approval.ts'
import { approvalToolError } from '../approval-origin.ts'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join, dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {
  HarnessEvent,
  HarnessProvider,
  HarnessProviderInfo,
  HarnessRuntimeDetails,
  HarnessModelInfo,
  HarnessTurnImage,
  HarnessTurnRequest,
  HarnessTurnResult,
  RemoteMcpInjection,
} from '../contracts.ts'
import { zcodePermissionModeFor } from '../permissions.ts'
import { evaluateWorkspacePermission } from '../workspace-permission.ts'
import {
  attachTurnUsage,
  timelineHasText,
  zcodeFallbackEvent,
  zcodeModelsFromEndpointRegistry,
  zcodeNativeCallKey,
  zcodePersonalProviders,
  zcodeTimelineEvents,
  zcodeTimelineToolStates,
  zcodeTurnFailure,
  zcodeUsage,
  object,
  type ZcodeTimelineRow,
  type ZcodeTimelineToolState,
} from './zcode-protocol.ts'
import { zcodeToolDisplay } from './zcode-tools.ts'
import { findMacZcodeCore, findWindowsZcodeCore } from './zcode-discovery.ts'
import { runtimePathExists, zcodeCorePath } from '../runtime-paths.ts'
import {
  readZcodeUserProviderConfig,
  writeZcodeManagedProviderConfig,
  zcodeDesktopAppVersion,
  zcodeDshHome,
  zcodeManagedProviderConfigPath,
  zcodeManagedProviderConfig,
  zcodePlanRules,
} from './zcode-plans.ts'
import {
  ZcodeAppServerClient,
  describeServerExit,
  readCollectedStderr,
  type ZcodeAppServerEvents,
  type ZcodePermissionDecision,
  type ZcodePermissionRequest,
  type ZcodeToolCallEvent,
  type ZcodeToolResultEvent,
  type ZcodeUserInputAnswer,
  type ZcodeUserInputRequest,
  type ZcodeUserQuestion,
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
  readonly codingPlanQuota?: false | ZcodeQuotaConfig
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

/**
 * Resolve the interpreter that runs the ZCode agent core.
 *
 * Under DSH Desktop the host is Electron, whose `execPath` is the app binary
 * itself. Starting the core that way only works while the core is in Node mode,
 * and the core re-derives every child it starts — MCP servers, the workflow
 * sandbox, shell calls — from *its own* `process.execPath`. Any child that
 * loses the Node-mode marker therefore launches the Electron app instead of a
 * script, which is what puts a row of app windows on screen. Handing the core a
 * real Node interpreter removes the marker from the chain entirely: no
 * descendant can become a window, and the core cannot mistake itself for the
 * desktop app it was extracted from.
 *
 * @param env - environment the desktop host publishes its bundled Node in.
 * @returns the interpreter path, or the process executable when it already is
 * a plain Node runtime.
 */
export function resolveZcodeInterpreter(env: NodeJS.ProcessEnv = process.env): string {
  if (process.versions.electron === undefined) return process.execPath
  const published = env['DSH_DESKTOP_NODE_EXECUTABLE']
  if (typeof published === 'string' && published.length > 0 && existsSync(published)) return published
  // The desktop build ships its own Node under the resources root; that copy
  // is the one the host's runtime shim would have used.
  const resources = (process as NodeJS.Process & { readonly resourcesPath?: string }).resourcesPath
  const node = process.platform === 'win32' ? 'node.exe' : 'node'
  if (typeof resources === 'string' && resources.length > 0) {
    const bundled = join(resources, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', node)
    if (existsSync(bundled)) return bundled
  }
  for (const entry of (env['PATH'] ?? '').split(delimiter)) {
    if (entry.length === 0) continue
    const candidate = join(entry, node)
    // A shim re-enters the Electron binary in Node mode; the point here is a
    // process that cannot become an app window at all.
    if (candidate === process.execPath || !existsSync(candidate)) continue
    return candidate
  }
  return process.execPath
}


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
 * The provider config seed the installed app ships beside its agent core:
 * `<bundle>/Resources/config/provider/zcode-builtin.json`. The CLI's own probe
 * (`<entrypoint dir>/provider/…`, then five `..` up) never reaches this path —
 * it assumes a checkout layout one level deeper — so a host that is not the
 * ZCode desktop app has to pass the file through the environment instead.
 * @param binary - absolute path of the `zcode.cjs` entrypoint.
 * @returns the seed path, or undefined when this bundle carries none.
 */
export function zcodeBundledProviderSeed(binary: string): string | undefined {
  const resources = dirname(dirname(binary))
  const candidates = [
    join(resources, 'config', 'provider', 'zcode-builtin.json'),
    join(dirname(binary), 'provider', 'zcode-builtin.json'),
  ]
  return candidates.find(candidate => existsSync(candidate))
}

/**
 * Find the newest app-cached registry under `<home>/v2/runtime/provider`.
 * @param home - root of the ZCode installation.
 * @param version - desktop bundle version to match, if known.
 * @returns the newest cached `zcode-builtin.json`, or undefined when none.
 */
export async function newestZcodeRuntimeConfig(home: string, version?: string): Promise<string | undefined> {
  const root = join(home, 'v2', 'runtime', 'provider')
  if (!existsSync(root)) return undefined
  let files: readonly string[]
  try {
    files = (await readdir(root, { recursive: true }))
      .filter((entry): entry is string => typeof entry === 'string')
      .filter(path => {
        const parts = path.split(/[\\/]/u)
        return parts.length > 1 && parts.at(-1) === 'zcode-builtin.json' && (version === undefined || parts[1] === version)
      })
      .map(entry => join(root, entry))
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
  return newest?.path
}

interface ZcodeLaunch {
  readonly executable: string
  readonly source: 'explicit' | 'env' | 'app'
}

/**
 * Probe for the bundled agent core this provider drives.
 * @param config - provider configuration carrying an explicit override.
 * @param env - environment used for overrides and local installation paths.
 * @param probes - exact bundle locations to probe in place of platform discovery.
 * @returns the core path and how it was found, or undefined when absent.
 * @throws when an explicitly configured `binary` does not exist.
 */
export function probeZcodeLaunch(
  config: Pick<ZcodeProviderConfig, 'binary'> = {},
  env: NodeJS.ProcessEnv = process.env,
  probes?: readonly string[],
): ZcodeLaunch | undefined {
  if (config.binary !== undefined) {
    if (!runtimePathExists('zcode', config.binary)) {
      throw new Error(`federated-harness: zcode.binary ${JSON.stringify(config.binary)} does not contain a readable core`)
    }
    return { executable: zcodeCorePath(config.binary), source: 'explicit' }
  }
  const inherited = env[BINARY_ENV]
  if (inherited && existsSync(inherited)) return { executable: inherited, source: 'env' }
  const executable = probes !== undefined
    ? probes.map(expand).find(candidate => existsSync(candidate))
    : process.platform === 'win32'
      ? findWindowsZcodeCore(env)
      : process.platform === 'darwin' ? findMacZcodeCore(homedir())
      : BINARY_PROBES.map(expand).find(candidate => existsSync(candidate))
  return executable === undefined ? undefined : { executable, source: 'app' }
}

/** Server id the remote-workspace MCP server is registered under. */
export const ZCODE_REMOTE_MCP_ID = 'dsh-remote-ssh'

/**
 * Register the remote-workspace MCP server (方案2) in the workspace-scope
 * config ZCode sessions auto-connect. ZCode exposes no per-turn MCP seam: each
 * session reads `<cwd>/.zcode/config.json` (strict schema — unknown keys drop a
 * server) when it starts, so the document is merged idempotently before
 * `session/create`. Creating the `.zcode` file would shadow a same-scope
 * `.agents/mcp.json`, so when nothing is registered yet those servers are
 * carried over into the merged document.
 * @param cwd - the mirror workspace the turn runs in.
 * @param mcp - launch line of the dsh-remote-ssh MCP server.
 */
export async function writeZcodeWorkspaceMcp(cwd: string, mcp: RemoteMcpInjection): Promise<void> {
  const dir = join(cwd, '.zcode')
  const path = join(dir, 'config.json')
  let document: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    document = object(parsed) ?? {}
  } catch {
    // Absent or corrupt file: the merge below creates a fresh document.
  }
  const mcpNode = object(document['mcp'])
  const servers: Record<string, unknown> = { ...(object(mcpNode?.['servers']) ?? {}) }
  if (Object.keys(servers).length === 0 && !existsSync(path)) {
    const agentsPath = join(cwd, '.agents', 'mcp.json')
    if (existsSync(agentsPath)) {
      try {
        const agents = object(JSON.parse(await readFile(agentsPath, 'utf8')))
        const carried = object(agents?.['mcpServers'])
        if (carried !== undefined) Object.assign(servers, carried)
      } catch {
        // The fallback file is unreadable; leaving it out keeps the merge valid.
      }
    }
  }
  servers[ZCODE_REMOTE_MCP_ID] = {
    type: 'stdio',
    command: mcp.command,
    args: [...mcp.args],
    ...(mcp.env === undefined ? {} : { env: { ...mcp.env } }),
  }
  document['mcp'] = { ...mcpNode, servers }
  const text = `${JSON.stringify(document, null, 2)}\n`
  try {
    if (await readFile(path, 'utf8') === text) return
  } catch {
    // Absent file: fall through and write it.
  }
  await mkdir(dir, { recursive: true })
  await writeFile(path, text, 'utf8')
}

const ZCODE_MCP_READY_TIMEOUT_MS = 1_500
const ZCODE_MCP_READY_POLL_MS = 30
const ZCODE_MCP_READY_SETTLE_MS = 50

function federatedHandoffDir(mcp: RemoteMcpInjection | undefined): string | undefined {
  if (mcp === undefined) return undefined
  const index = mcp.args.indexOf('--handoff')
  if (index < 0) return undefined
  const dir = mcp.args[index + 1]
  return typeof dir === 'string' && dir.length > 0 ? dir : undefined
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * ZCode's app-server runs MCP startup in background (`mcpStartupPolicy: "background"`),
 * so an immediate `session/send` after `session/create` can start Turn 1 with zero
 * `dsh_federated` tools before the child bridge finishes `tools/list`. Wait briefly
 * for the bridge's `.mcp-ready.json` stamp when a fresh session or fresh server starts.
 */
async function waitForZcodeFederatedMcpReady(
  mcp: RemoteMcpInjection | undefined,
  sinceMs: number,
  signal: AbortSignal,
): Promise<void> {
  const dir = federatedHandoffDir(mcp)
  if (dir === undefined || !existsSync(dir)) return
  const markerPath = join(dir, '.mcp-ready.json')
  const deadline = Date.now() + ZCODE_MCP_READY_TIMEOUT_MS
  while (!signal.aborted) {
    try {
      const parsed = object(JSON.parse(await readFile(markerPath, 'utf8')))
      const ts = typeof parsed?.ts === 'number' ? parsed.ts : undefined
      if (ts !== undefined && ts >= sinceMs) {
        await sleepAbortable(ZCODE_MCP_READY_SETTLE_MS, signal)
        return
      }
    } catch {
      // Marker not written yet.
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) return
    await sleepAbortable(Math.min(ZCODE_MCP_READY_POLL_MS, remaining), signal)
  }
}

/** ZCode's own subagent tools, removed from a member session that may not delegate. */
export const ZCODE_DELEGATION_TOOLS: readonly string[] = ['Agent', 'Task']

export function zcodeProviderInfo(models: readonly HarnessModelInfo[]): HarnessProviderInfo {
  return {
    id: 'zcode',
    name: 'ZCode',
    transport: 'managed-cli',
    capabilities: [
      { id: 'plan', availability: 'native', detail: 'ZCode uses the app-server plan permission mode.' },
      { id: 'native-session-resume', availability: 'native', detail: 'ZCode session ids are resumed through the app-server protocol on later DSH turns.' },
      { id: 'remote-exec', availability: 'conditional', detail: 'A turn in a dsh-remote-ssh mirror workspace registers the remote MCP server in the workspace `.zcode/config.json` before the session starts, so ZCode auto-connects it (tools `mcp__dsh-remote-ssh__remote_*`). A session created before the registration picks it up on its next session in that workspace.' },
      { id: 'shell-and-file-tools', availability: 'native', detail: 'ZCode keeps its own tools, skills, plugins, and MCP configuration.' },
      { id: 'handoff-import', availability: 'native', detail: 'A turn that takes over the conversation imports the bounded handoff brief and unified rules through ZCode\'s native imported history, and the federated MCP server (context read, notes, shared DSH tools) attaches per session with session isolation.' },
      { id: 'approvals', availability: 'bridged', detail: 'A workspace-write Session runs ZCode in its edit mode so routine workspace work asks nothing; the asks that remain — risky operations the product still flags — round-trip through the DSH approval UI, audit log, and auto-approve reviewer.' },
      { id: 'user-input', availability: 'bridged', detail: 'Structured questions the product asks are presented through DSH user questions.' },
      { id: 'live-text-stream', availability: 'native', detail: 'Assistant text and reasoning stream while the turn runs, and tool calls publish their cards and results as the product reports them.' },
      { id: 'mid-turn-steering', availability: 'unavailable', detail: 'The protocol rejects a second prompt for the same session while a turn runs, so a mid-turn message waits for the next DSH step.' },
      { id: 'model-catalog', availability: 'native', detail: 'Model rows and reasoning levels come from the ZCode provider registry, personal providers, and the bridge for eligible authenticated plans.' },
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
  readonly live: ZcodeLiveTurn
  settle: (payload: Record<string, unknown>) => void
  fail: (error: Error) => void
}

/** The assistant message currently streaming, as its deltas accumulated. */
interface StreamingMessage {
  readonly id: string
  text: string
  reasoning: string
}

/**
 * Live projection of one running ZCode turn. Streamed text and reasoning
 * publish transient deltas while they arrive; each model message settles as an
 * assistant event when its tools schedule or the turn ends; tool lifecycle
 * events publish DSH tool cards the moment the product itself shows them. The
 * durable per-turn projection then skips the timeline replay — its facts are
 * already on the DSH transcript — and settles the calls the live stream left
 * open from the product's own persisted timeline instead.
 */
class ZcodeLiveTurn {
  private message: StreamingMessage | undefined
  private sawFacts = false
  /**
   * Calls already published, by native call identity ({@link zcodeNativeCallKey}).
   * The model stream, the scheduler row, the permission bridge, and the
   * subagent relay all report one call — the relay as the namespaced
   * `tool_subagent_agent_<agent>_call_<hex>` and then again as the bare
   * `call_<hex>` with no result ever following — and a second start would
   * open a call nothing settles, so the first id published for a call wins.
   */
  private readonly scheduled = new Map<string, string>()
  /** Published calls this turn has not seen a result for. */
  private readonly unsettled = new Set<string>()
  /** Native tool name per call, recorded when its arguments begin streaming. */
  private readonly toolNames = new Map<string, string>()

  constructor(private readonly emit: (event: HarnessEvent) => void) {}

  /**
   * Whether any live fact arrived this turn. False means the event stream
   * never delivered (an unsubscribed session, a lost subscription race), so
   * the settled projection replays the persisted timeline instead.
   */
  worked(): boolean {
    return this.sawFacts
  }

  /** One streamed text delta of the message currently accumulating. */
  text(delta: string, messageId: string | undefined): void {
    this.open(messageId)
    this.message!.text += delta
    if (delta !== '') {
      this.sawFacts = true
      this.emit({ type: 'assistant-delta', id: messageId ?? 'zcode-delta', text: delta })
    }
  }

  /** One streamed reasoning delta, published on the live reasoning channel. */
  reasoning(delta: string, messageId: string | undefined): void {
    this.open(messageId)
    this.message!.reasoning += delta
    if (delta !== '') {
      this.sawFacts = true
      this.emit({ type: 'assistant-delta', id: messageId ?? 'zcode-delta', text: delta, channel: 'reasoning' })
    }
  }

  /** The model began writing one call's arguments; its fragments name it. */
  toolInputStart(toolCallId: string, toolName: string): void {
    this.toolNames.set(toolCallId, toolName)
  }

  /** One streamed fragment of a call's arguments, presented through its DSH card. */
  toolInputDelta(toolCallId: string, delta: string): void {
    const nativeName = this.toolNames.get(toolCallId)
    if (nativeName === undefined) return
    this.sawFacts = true
    this.emit({
      type: 'tool-args-delta',
      id: toolCallId,
      name: zcodeToolDisplay(nativeName, undefined).name,
      delta,
    })
  }

  /** Start accumulating into the message the stream is writing, settling any earlier one. */
  private open(messageId: string | undefined): void {
    const id = messageId ?? 'zcode-delta'
    if (this.message?.id === id) return
    this.flush()
    this.message = { id, text: '', reasoning: '' }
  }

  /** The model scheduled one native call: the message's text precedes its calls. */
  toolCall(event: ZcodeToolCallEvent): void {
    // The model stream reports a call with its complete input first; the
    // scheduler row, the permission bridge, and the subagent relay all
    // re-report the same call, and the projector would absorb the duplicate —
    // dropping it here keeps one row. The subagent relay's bare re-report is
    // the one that matters: its start opens a call whose result is only ever
    // delivered for the namespaced twin, so anything matching on the call's
    // native identity instead of the wire string is what keeps the twin's
    // completion settling it.
    const key = zcodeNativeCallKey(event.toolCallId)
    const published = this.scheduled.get(key)
    if (published !== undefined) return
    this.scheduled.set(key, event.toolCallId)
    this.unsettled.add(event.toolCallId)
    this.sawFacts = true
    this.flush()
    const display = zcodeToolDisplay(event.toolName, event.input)
    this.emit({
      type: 'tool-started',
      id: event.toolCallId,
      name: display.name,
      arguments: display.arguments,
    })
  }

  /** Resolve the same native id as the tool stream, even when a denied call has no later result. */
  reviewFailed(toolCallId: string, diagnostic: string): void {
    const id = this.scheduled.get(zcodeNativeCallKey(toolCallId))
    if (id !== undefined && this.unsettled.delete(id)) this.emit(approvalToolError(id, diagnostic))
  }

  /** One native call settled with the output the product itself displays. */
  toolResult(event: ZcodeToolResultEvent): void {
    this.sawFacts = true
    // A result can arrive under the twin id shape of the start that was
    // published; the call it settles is the one this turn opened.
    const id = this.scheduled.get(zcodeNativeCallKey(event.toolCallId)) ?? event.toolCallId
    this.unsettled.delete(id)
    const meta: Record<string, unknown> = { harness: 'zcode' }
    if (event.durationMs !== undefined) meta['durationMs'] = event.durationMs
    if (event.exitCode !== undefined) meta['exitCode'] = event.exitCode
    this.emit({
      type: 'tool-completed',
      id,
      output: event.output,
      isError: event.isError,
      meta: { federatedHarness: meta },
    })
  }

  /**
   * Settle the calls this turn published that the live stream never resolved,
   * from the state the product persisted for them. The app server's live
   * delivery can drop a result outright (observed for Agent calls that
   * outlive its event flow), and an open call would both hold every later
   * fact back and fail the turn at finish — the timeline is the authority
   * the product itself keeps for what those calls produced. A call still
   * in flight there stays open, leaving the turn's own settle semantics in
   * charge of it.
   * @param states - timeline tool states of this turn's native session.
   * @returns the settled `tool-completed` events, in publication order.
   */
  reconcileOpenCalls(
    states: ReadonlyMap<string, ZcodeTimelineToolState>,
  ): readonly HarnessEvent[] {
    const events: HarnessEvent[] = []
    for (const id of this.unsettled) {
      const state = states.get(id)
      if (state === undefined) continue
      if (state.status === 'pending' || state.status === 'running') continue
      this.unsettled.delete(id)
      events.push({
        type: 'tool-completed',
        id,
        output: state.output,
        isError: state.status !== 'completed',
        meta: { federatedHarness: { harness: 'zcode' } },
      })
    }
    return events
  }

  /**
   * Settle the message still streaming, so partial narrator text survives a
   * turn the product failed. Called before the turn's error propagates.
   */
  abandon(): void {
    this.flush()
  }

  /** Publish the message currently accumulating as its settled assistant event. */
  private flush(): void {
    const current = this.message
    this.message = undefined
    if (current === undefined) return
    const content = messageContent(current)
    if (content.length === 0) return
    this.emit({ type: 'assistant', id: current.id, phase: 'final', content })
  }

  /**
   * Settle the turn's tail: the message still streaming is its final text and
   * carries the aggregate usage; a completion whose stream never delivered
   * publishes the product's own assembled response instead.
   * @param payload - `turn.completed` event payload.
   */
  complete(payload: Record<string, unknown>): void {
    const usage = zcodeUsage(payload.usage)
    const response = typeof payload.response === 'string' ? payload.response : ''
    const trailing = this.message
    this.message = undefined
    const content = trailing === undefined ? [] : messageContent(trailing)
    if (trailing !== undefined && content.length > 0) {
      this.sawFacts = true
      this.emit({
        type: 'assistant',
        id: trailing.id,
        phase: 'final',
        content,
        ...(usage === undefined ? {} : { usage }),
      })
      return
    }
    if (response !== '') {
      this.sawFacts = true
      this.emit({
        type: 'assistant',
        id: text(payload.turnId) ?? 'zcode-final',
        phase: 'final',
        content: [{ type: 'text', text: response }],
        ...(usage === undefined ? {} : { usage: usage! }),
      })
    }
  }
}

/** Ordered content blocks of one accumulated message; reasoning precedes text. */
function messageContent(message: StreamingMessage): ContentBlock[] {
  return [
    ...(message.reasoning === '' ? [] : [{ type: 'reasoning' as const, text: message.reasoning }]),
    ...(message.text === '' ? [] : [{ type: 'text' as const, text: message.text }]),
  ]
}

/**
 * The native value one selected option label carries. The product keys its
 * answer by the option's `value` ("approve" for the plan Approve button), so
 * a bare label answers nothing when the two differ.
 * @param question - the structured question the option belongs to.
 * @param label - the option label the DSH answerer selected.
 * @returns the option's native value, or the label itself when it carries none.
 */
function nativeOptionValue(question: ZcodeUserQuestion | undefined, label: string | undefined): string {
  if (label === undefined) return ''
  return question?.options.find(option => option.label === label)?.value ?? label
}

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

/** New requests follow the selected core. A replaced app-server finishes its own outstanding requests. */
export class ZcodeManagedProvider implements HarnessProvider {
  readonly info: HarnessProviderInfo
  private readonly cores = new Set<ZcodeCore>()
  private current: ZcodeCore | undefined
  private pin: string | undefined
  private readonly quota = new NativeQuotaCache()
  private readonly lifetime = new AbortController()
  private quotaAttempt: Promise<void> | undefined

  /** @returns The latest quota attempt, without issuing a new query. */
  readQuota(): Promise<NativeQuota> {
    return this.config.codingPlanQuota === false ? Promise.resolve({ status: 'unsupported' }) : this.quota.read()
  }

  /** @param slot - Durable storage for this Harness's last quota result. */
  persistQuota(slot: NativeQuotaSlot): void {
    this.quota.persist(slot)
  }

  private startQuotaProbe(): void {
    const config = this.config.codingPlanQuota
    if (config === false || this.quotaAttempt !== undefined || this.lifetime.signal.aborted) return
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(config?.timeoutMs ?? DEFAULT_ZCODE_QUOTA_TIMEOUT_MS)])
    const work = config === undefined
      ? this.readDesktopPlanQuota(signal)
      : readZcodeCodingPlanQuota(config, signal)
    this.quotaAttempt = Promise.allSettled([work, this.quota.collect(() => work, signal)])
      .then(() => { this.quotaAttempt = undefined })
  }

  private async readDesktopPlanQuota(signal: AbortSignal) {
    const home = resolveZcodeHome(this.config)
    const [active, availability, settings] = await Promise.all([
      readJsonOptional(join(home, 'v2', 'config.json')),
      readJsonOptional(join(home, 'v2', 'coding-plan-cache.json')),
      readJsonOptional(join(home, 'v2', 'setting.json')),
    ])
    const official = await readZcodeActivePlanQuota(active, availability, settings, signal)
    return official ?? readZcodePersonalQuota(await readZcodeUserProviderConfig(home), signal)
  }

  constructor(
    private readonly ctx: Context,
    private readonly config: ZcodeProviderConfig,
    launch?: ZcodeLaunch,
    private readonly savedPath?: () => string | undefined,
  ) {
    this.info = zcodeProviderInfo(config.models)
    this.pin = config.binary ?? savedPath?.()
    const initial = launch ?? probeZcodeLaunch(this.pin === undefined ? {} : { binary: this.pin })
    if (!initial) throw new Error('federated-harness: no ZCode agent core found; install ZCode Desktop or configure its zcode.cjs path')
    this.current = new ZcodeCore(ctx, config, initial)
    this.cores.add(this.current)
  }

  private selected(): ZcodeCore | undefined {
    this.lifetime.signal.throwIfAborted()
    const pin = this.config.binary ?? this.savedPath?.()
    const previous = this.current
    if (previous && pin === this.pin && runtimePathExists('zcode', pin ?? previous.launch.executable)) return previous
    this.current = undefined
    if (previous && !previous.users) void this.retire(previous)
    this.pin = pin
    if (pin !== undefined && !runtimePathExists('zcode', pin)) return undefined
    const launch = probeZcodeLaunch(pin === undefined ? {} : { binary: pin })
    if (!launch) return undefined
    this.current = new ZcodeCore(this.ctx, this.config, launch)
    this.cores.add(this.current)
    return this.current
  }

  private async retire(core: ZcodeCore): Promise<void> {
    await core.dispose()
    this.cores.delete(core)
  }

  private async withCore<T>(work: (core: ZcodeCore) => Promise<T>): Promise<T> {
    const core = this.selected()
    if (!core) throw new Error('federated-harness: selected ZCode core is unavailable')
    core.users++
    try { return await work(core) }
    finally {
      core.users--
      if (core !== this.current && !core.users) await this.retire(core)
    }
  }

  /** @returns The selected core and its app version without launching the product. */
  async inspectRuntime(): Promise<HarnessRuntimeDetails> {
    const launch = this.selected()?.launch
    if (!launch) return { status: 'unavailable', ...(this.pin !== undefined && { source: 'explicit', executable: this.pin }) }
    const version = zcodeDesktopAppVersion(launch.executable)
    return { status: 'resolved', ...launch, ...(version === undefined ? {} : { version }) }
  }

  /** @returns The registry belonging to the core selected for this request. */
  listModels(): Promise<readonly HarnessModelInfo[]> {
    return this.withCore(core => {
      this.startQuotaProbe()
      return core.listModels()
    })
  }

  runTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    return this.withCore(core => core.runTurn(request))
  }

  async dispose(): Promise<void> {
    this.lifetime.abort()
    await Promise.allSettled([this.quotaAttempt, ...Array.from(this.cores, core => this.retire(core))])
  }
}

/** An app-server, its registry and its session callbacks all belong to the same executable. */
class ZcodeCore {
  users = 0
  private closing: Promise<void> | undefined
  private server: {
    readonly client: ZcodeAppServerClient
    readonly child: SubprocessHandle
    readonly builtinPath: string | undefined
    readonly personalPath: string
    readonly managedPath: string | undefined
    registryRevision: string
    canRefreshRegistry: boolean
  } | undefined
  private registryWork = Promise.resolve()
  private readonly active = new Map<string, ActiveZcodeTurn>()
  private readonly lifetime = new AbortController()

  constructor(private readonly ctx: Context, private readonly config: ZcodeProviderConfig, readonly launch: ZcodeLaunch) {}

  private get binary(): string { return this.launch.executable }

  /** Read the home directory this provider resolves its product facts from. */
  private home(): string {
    return resolveZcodeHome(this.config)
  }

  private dbPath(): string {
    return this.config.dbPath ?? zcodeDbPath(this.home())
  }

  /** Resolve the built-in registry used for both model discovery and app-server launch. */
  private async builtinProviderConfigPath(): Promise<string | undefined> {
    const inherited = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim()
    if (inherited) return inherited
    const home = this.home()
    const version = zcodeDesktopAppVersion(this.binary)
    const cached = await newestZcodeRuntimeConfig(home, version)
    return cached ?? zcodeBundledProviderSeed(this.binary)
      ?? (version === undefined ? undefined : await newestZcodeRuntimeConfig(home))
  }

  /** Read the registry sources the current process uses, or choose them for its first turn. */
  private async readRegistry() {
    const home = this.home()
    const server = this.server
    const builtinPath = server === undefined ? await this.builtinProviderConfigPath() : server.builtinPath
    const builtin = builtinPath === undefined ? undefined : await readJsonOptional(builtinPath)
    const personalPath = server?.personalPath
      ?? (process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim() || join(home, 'v2', 'provider_config.json'))
    const [userConfig, activeConfig, planCache, setting] = await Promise.all([
      readJsonOptional(personalPath),
      readJsonOptional(join(home, 'v2', 'config.json')),
      readJsonOptional(join(home, 'v2', 'coding-plan-cache.json')),
      readJsonOptional(join(home, 'v2', 'setting.json')),
    ])
    const planRules = zcodePlanRules(activeConfig, planCache, object(setting)?.modelProviderFamilySelectedKeys, builtin)
    // The child cannot switch files over stdio. Keep its source until it exits;
    // a child already using the managed merge must also see plans being removed.
    const managedPath = server === undefined
      ? (planRules.length === 0 ? undefined : zcodeManagedProviderConfigPath(zcodeDshHome()))
      : server.managedPath
    const managed = managedPath === undefined ? undefined : zcodeManagedProviderConfig(userConfig, planRules)
    const personal = managed ?? userConfig
    const models = zcodeModelsFromEndpointRegistry({ builtin, personal: zcodePersonalProviders(personal, builtin) })
    const revision = createHash('sha256').update(JSON.stringify([builtin, personal])).digest('hex')
    return { server, builtinPath, builtin, personalPath, managedPath, managed, models, revision }
  }

  /** Serialize config writes, registry acknowledgments and startup, not turns on the shared server. */
  private withRegistry<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.registryWork.then(() => {
      this.lifetime.signal.throwIfAborted()
      return work()
    })
    this.registryWork = pending.then(() => undefined, () => undefined)
    return pending
  }

  /**
   * List personal and bridged account models using the app-server registry.
   * @returns the model rows with provider-qualified ids and registry metadata.
   * @throws when the selected built-in registry is missing or unreadable.
   */
  listModels(): Promise<readonly HarnessModelInfo[]> {
    return this.withRegistry(async () => {
      const registry = await this.readRegistry()
      const path = registry.builtinPath
      if (registry.builtin === undefined) {
        throw new Error(path === undefined
          ? `federated-harness: no ZCode endpoint registry under ${JSON.stringify(join(this.home(), 'v2', 'runtime', 'provider'))} — open the ZCode desktop app once so it caches its registry`
          : `federated-harness: cannot read ZCode endpoint registry ${JSON.stringify(path)}`)
      }
      await this.syncRegistry(registry)
      return registry.models
    })
  }

  private readonly clientEvents: ZcodeAppServerEvents = {
    onDelta: (sessionId, delta, assistantMessageId) => {
      this.active.get(sessionId)?.live.text(delta, assistantMessageId)
    },
    onReasoningDelta: (sessionId, delta, assistantMessageId) => {
      this.active.get(sessionId)?.live.reasoning(delta, assistantMessageId)
    },
    onToolInputStart: (sessionId, toolCallId, toolName) => {
      this.active.get(sessionId)?.live.toolInputStart(toolCallId, toolName)
    },
    onToolInputDelta: (sessionId, toolCallId, delta) => {
      this.active.get(sessionId)?.live.toolInputDelta(toolCallId, delta)
    },
    onToolCall: event => {
      this.active.get(event.sessionId)?.live.toolCall(event)
    },
    onToolResult: event => {
      this.active.get(event.sessionId)?.live.toolResult(event)
    },
    onPermission: async request => await this.answerPermission(request),
    onUserInput: async request => await this.answerUserInput(request),
    onTurnCompleted: (sessionId, payload) => {
      const turn = this.active.get(sessionId)
      if (turn === undefined) return
      turn.live.complete(payload)
      turn.settle(payload)
    },
    onTurnFailed: (sessionId, payload) => {
      const turn = this.active.get(sessionId)
      if (turn === undefined) return
      turn.live.abandon()
      turn.fail(zcodeTurnFailure(payload))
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
    if (turn.request.orbit) {
      const allowed = !turn.request.signal.aborted && turn.request.orbit.tools.some(t => request.toolName === `mcp__orbit__${t.name}`)
      return allowed ? { decision: 'allow' } : { decision: 'deny', reason: 'Tool is not part of this Orbit session.' }
    }
    // The model stream already published this call before the ask; publishing
    // it again is what keeps the ask anchored to a row when the stream's own
    // event never arrived, and the projector ignores the duplicate.
    if (request.toolCallId !== undefined) {
      turn.live.toolCall({
        sessionId: request.sessionId,
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        input: request.input,
      })
    }
    // The stop must unblock a turn suspended on this ask: race the approval
    // against the turn signal, so an aborted turn denies immediately instead
    // of waiting for a reviewer or a human who may never answer.
    const deniedOnAbort = new Promise<boolean>(resolve => {
      if (turn.request.signal.aborted) resolve(false)
      else turn.request.signal.addEventListener('abort', () => resolve(false), { once: true })
    })
    // Should a delegation still ask, the member policy answers it without the approval UI.
    if (turn.request.allowSubagents === false && ZCODE_DELEGATION_TOOLS.includes(request.toolName)) {
      return { decision: 'deny', reason: 'This DeepSeek Harness team member may not launch its own subagents.' }
    }
    const permission = turn.request.permission
    if (permission.sandbox === 'danger-full-access' && permission.approval === 'never') {
      return { decision: 'allow' }
    }
    if (permission.sandbox === 'read-only') {
      const verdict = evaluateWorkspacePermission({
        permission,
        cwd: turn.request.cwd,
        toolName: request.toolName,
        arguments: request.input,
      })
      if (verdict.decision === 'allow') return { decision: 'allow' }
      if (verdict.decision === 'deny') return { decision: 'deny', reason: verdict.reason }
    }
    let approvalError: string | undefined
    const allowed = await Promise.race([
      turn.request.interaction.approve({
        onApprovalError: message => { approvalError = message },
        nativeCallId: request.toolCallId ?? request.requestId,
        ...(turn.request.federatedMcp && bridgeReadRule('dsh', request.toolName)),
        toolName: request.toolName,
        ...(request.reason === undefined ? {} : { reason: request.reason }),
        arguments: request.input,
        signal: turn.request.signal,
      }),
      deniedOnAbort,
    ])
    if (allowed) return { decision: 'allow' }
    if (approvalError && request.toolCallId !== undefined && !turn.request.signal.aborted) {
      turn.live.reviewFailed(request.toolCallId, approvalError)
    }
    return {
      decision: 'deny',
      reason: approvalError ?? 'Rejected by the DeepSeek Harness approval policy.',
    }
  }

  private async answerUserInput(
    request: ZcodeUserInputRequest,
  ): Promise<ZcodeUserInputAnswer | undefined> {
    const turn = this.active.get(request.sessionId)
    if (turn === undefined) return undefined
    const noAnswer = new Promise<undefined>(resolve => {
      if (turn.request.signal.aborted) resolve(undefined)
      else turn.request.signal.addEventListener('abort', () => resolve(undefined), { once: true })
    })
    const question = request.questions?.[0]
    const answer = await Promise.race([
      turn.request.interaction.ask({
        id: request.requestId,
        question: request.question,
        ...(request.header === undefined ? {} : { header: request.header }),
        ...(request.options === undefined ? {} : { options: [...request.options] }),
        ...(question?.multiSelect === true ? { multiSelect: true } : {}),
        signal: turn.request.signal,
      }),
      noAnswer,
    ])
    if (answer === undefined) return { action: 'cancel' }
    const custom = answer.custom ?? ''
    const selected = [...answer.selected]
    if (custom === '' && selected.length === 0) return { action: 'decline' }
    if (request.interaction === 'plan_approval') {
      // The plan ask accepts through `content.answer`: the Approve option's
      // native value ("approve") or the reviewer's free-text conditions.
      return {
        action: 'accept',
        content: { answer: custom !== '' ? custom : nativeOptionValue(question, selected[0]) },
      }
    }
    // AskUserQuestion answers ride the same shape, and this bridge surfaces
    // the ask's first question, so the single-question `answer` key is the
    // one the product reads back; a multi-select answer stays an array.
    const values = selected.map(label => nativeOptionValue(question, label))
    return {
      action: 'accept',
      content: { answer: custom !== '' ? custom : values.length === 1 ? values[0] : values },
    }
  }

  /** Refresh the running registry and await its acknowledgment before admitting a turn. */
  private async syncRegistry(registry: Awaited<ReturnType<ZcodeCore['readRegistry']>>): Promise<void> {
    const { server, managedPath, managed, revision } = registry
    if (server === undefined || server.registryRevision === revision) return
    if (managedPath !== undefined && managed !== undefined) await writeZcodeManagedProviderConfig(managedPath, managed)
    if (server.canRefreshRegistry) {
      try {
        await server.client.request('provider/refreshRegistry', { reason: 'dsh-together-provider-config-changed' })
      } catch (error: unknown) {
        const code = object(error)?.code
        if (code !== -32601 && code !== -32019) throw error
        // Older cores without the RPC retain their native config-loading behavior.
        server.canRefreshRegistry = false
        this.ctx.logger.warn('federated-harness: this ZCode core does not support explicit provider registry refresh')
      }
    }
    server.registryRevision = revision
  }

  private async startClient(cwd: string, registry: Awaited<ReturnType<ZcodeCore['readRegistry']>>): Promise<ZcodeAppServerClient> {
    const { builtinPath, personalPath, managedPath, managed, revision } = registry
    if (managedPath !== undefined && managed !== undefined) await writeZcodeManagedProviderConfig(managedPath, managed)
    this.lifetime.signal.throwIfAborted()
    const appVersion = this.config.env.ZCODE_APP_VERSION ?? zcodeDesktopAppVersion(this.binary) ?? process.env.ZCODE_APP_VERSION
    const env: Record<string, string> = {
      ...this.config.env,
      ...(builtinPath === undefined ? {} : { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtinPath }),
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: managedPath ?? personalPath,
      ...(appVersion === undefined ? {} : { ZCODE_APP_VERSION: appVersion }),
      ...(process.versions.electron === undefined ? {} : { ELECTRON_RUN_AS_NODE: '1' }),
    }
    const child = this.ctx.subprocess.spawn({
      argv: [resolveZcodeInterpreter(), this.binary, 'app-server', '--stdio'],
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
    this.server = { client, child, builtinPath, personalPath, managedPath, registryRevision: revision, canRefreshRegistry: true }
    // When the server process dies, in-flight and later turns must learn why:
    // the close reason carries the exit facts and the product's own stderr.
    void child.done.then(
      outcome => {
        if (this.server?.client !== client) return
        client.close(new Error(describeServerExit(outcome, readCollectedStderr(child))))
        this.server = undefined
      },
      () => {
        if (this.server?.client !== client) return
        client.close(new Error('federated-harness: ZCode app server failed before it could run'))
        this.server = undefined
      },
    )
    return client
  }

  /**
   * Resolve the model selection one turn asked for into the protocol's
   * provider/model pair, using the registry read before opening the turn.
   * @param model - selected model row id, when one was chosen.
   * @param effort - selected reasoning level, when one was chosen.
   * @param rows - rows built from the current registry sources.
   * @returns the modelSelection params, or undefined to keep the product's own default.
   */
  private modelSelection(
    model: string | undefined,
    effort: string | undefined,
    rows: readonly HarnessModelInfo[],
  ): Record<string, unknown> | undefined {
    if (model === undefined) return undefined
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
    const { orbit } = request
    if (orbit && (request.binding || request.continuation || request.importHistory || request.remoteMcp || request.federatedMcp || (orbit.tools.length && !orbit.endpoint))) {
      throw new Error('Orbit requires an isolated ZCode session')
    }
    // The app-server has no session-local append field. Snapshot the compatibility
    // text before opening the thread; never edit the user's shared AGENTS.md.
    const promptPrefix = [request.unifiedPrompt, request.customSystemPrompt]
      .filter((part): part is string => part !== undefined && part.trim() !== '')
      .map(part => part.trim())
      .join('\n\n---\n\n')
    // Remote-workspace turns register the dsh-remote-ssh MCP server (方案2) in
    // the workspace config before the session starts: ZCode sessions read it
    // at creation, so a resumed session only needs the file to already hold
    // the entry, which the first turn in this workspace wrote.
    if (request.remoteMcp !== undefined) {
      await writeZcodeWorkspaceMcp(request.cwd, request.remoteMcp)
    }
    const { client, models, freshServer } = await this.withRegistry(async () => {
      request.signal.throwIfAborted()
      const registry = await this.readRegistry()
      await this.syncRegistry(registry)
      this.lifetime.signal.throwIfAborted()
      request.signal.throwIfAborted()
      const fresh = registry.server === undefined
      const client = registry.server?.client ?? await this.startClient(request.cwd, registry)
      return { client, models: registry.builtin === undefined ? [] : registry.models, freshServer: fresh }
    })
    const selection = this.modelSelection(request.model, request.effort, models)
    const workspace = { workspacePath: request.cwd, workspaceKey: request.cwd }
    // Session-scoped federated MCP server (context read, notes, shared DSH
    // tools): the create/resume params accept stdio servers with `isolation:
    // 'session'`, so no workspace file needs to exist for it and nothing leaks
    // into sessions the user runs themselves. `alwaysLoad: true` prevents ZCode
    // from deferring federated tools when its own tool-search mode is enabled.
    const federatedServers = orbit?.endpoint ? [{
      name: 'orbit', type: 'http', url: orbit.endpoint.url, headers: orbit.endpoint.headers, isolation: 'session',
    }] : request.federatedMcp === undefined ? [] : [{
      name: 'dsh',
      command: request.federatedMcp.command,
      args: [...request.federatedMcp.args],
      env: Object.entries(request.federatedMcp.env ?? {}).map(([name, value]) => ({ name, value })),
      isolation: 'session',
      alwaysLoad: true,
    }]
    // A configured member must not delegate on its own: ZCode drops its
    // subagent tools from a session given them in `toolDenylist`, on create
    // and on every resume.
    const toolPolicy = orbit ? {
      titleGenerationEnabled: false, persistence: 'deferred',
      toolAllowlist: orbit.tools.length ? orbit.tools.map(tool => `mcp__orbit__${tool.name}`) : ['mcp__orbit__no_tools'],
    } : request.allowSubagents === false ? { toolDenylist: [...ZCODE_DELEGATION_TOOLS] } : {}
    let sessionId = request.binding?.nativeSessionId
    const isNewSession = sessionId === undefined
    const mcpConnectStartedAt = Date.now()
    if (sessionId !== undefined) {
      await client.request('session/resume', {
        sessionId,
        workspace,
        ...(federatedServers.length === 0 ? {} : { mcpServers: federatedServers }),
        ...toolPolicy,
      })
      // The permission mode only rides session/create: a resumed session kept
      // the one it was created with, so a seat that left plan mode still ran
      // plan on the product side. Every turn restates the mode the DSH Session
      // holds, the way the Codex turn restates its sandbox and approval
      // policies.
      await client.request('session/setMode', {
        sessionId,
        mode: zcodePermissionModeFor(request.permission, request.mode),
      })
    } else {
      const created = await client.request('session/create', {
        workspace,
        mode: zcodePermissionModeFor(request.permission, request.mode),
        ...toolPolicy,
        ...(federatedServers.length === 0 ? {} : { mcpServers: federatedServers }),
        // ZCode has no system-prompt seam: the unified rules and the bounded
        // handoff brief ride the session's imported history instead, which the
        // product renders as native conversation rows.
        ...(request.importHistory === undefined ? {} : {
          importedHistory: {
            source: 'claudeCode',
            title: request.importHistory.title,
            messages: request.importHistory.messages.map(message => ({
              role: message.role,
              content: message.content,
            })),
          },
        }),
      })
      const session = created.session as Record<string, unknown> | undefined
      sessionId = text(session?.sessionId) ?? text(created.sessionId)
      if (sessionId === undefined) {
        throw new Error('federated-harness: ZCode session/create reported no session id')
      }
      // A fresh session reports its identity the moment the product owns it,
      // so a turn that fails later still leaves the resume handle durable; a
      // resumed one (binding present) already is durable.
      request.onBinding?.({
        nativeSessionId: sessionId,
        cursor: 0,
        updatedAt: new Date().toISOString(),
      })
    }
    const close = async () => {
      // session/send promotes deferred sessions. Only this turn's fresh Orbit id may be removed.
      if (orbit) await client.request('session/close', { sessionId })
    }
    try {
      await client.request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' })
      if ((isNewSession || freshServer) && !orbit && request.federatedMcp !== undefined) {
        await waitForZcodeFederatedMcpReady(request.federatedMcp, mcpConnectStartedAt, request.signal)
        request.signal.throwIfAborted()
      }
    } catch (error) {
      await close()
      throw error
    }

    let settleCompletion: (payload: Record<string, unknown>) => void = () => {}
    let failCompletion: (error: Error) => void = () => {}
    let settled = false
    // The settle watchdog belongs to ONE stop: a steering redirect opens the
    // next leg immediately, and a stale watchdog would kill that new leg.
    let stopWatchdog: ReturnType<typeof setTimeout> | undefined
    const settleInterrupted = (): void => {
      if (settled) return
      this.ctx.logger.warn(
        'federated-harness: ZCode session/stop did not settle turn %s within 5s — settling locally as interrupted',
        sessionId!,
      )
      settled = true
      settleCompletion({ resultType: 'cancelled' })
    }
    const armStopWatchdog = (): void => {
      clearTimeout(stopWatchdog)
      stopWatchdog = setTimeout(settleInterrupted, 5_000)
      stopWatchdog.unref?.()
    }
    const onAbort = (): void => {
      this.ctx.logger.info(
        'federated-harness: ZCode turn %s aborted — sending session/stop',
        sessionId!,
      )
      // The watchdog covers every stop outcome, not only an accepted one: a
      // rejected or lost request (the app server died mid-turn) must still
      // settle the leg, or the turn hangs with no way to stop it.
      armStopWatchdog()
      void client.request('session/stop', { sessionId: sessionId! })
        .then(() => {
          this.ctx.logger.info('federated-harness: ZCode session/stop accepted for %s', sessionId!)
        })
        .catch((error: unknown) => {
          this.ctx.logger.warn(
            'federated-harness: ZCode session/stop failed for %s: %s',
            sessionId!,
            error instanceof Error ? error.message : String(error),
          )
        })
    }
    request.signal.addEventListener('abort', onAbort, { once: true })
    // ZCode resolves capacity inside its own model registry instead of
    // reporting it with a turn's usage, so the route row that carries the
    // context-meter denominator is published from the catalog here. Without it
    // every ZCode turn leaves the composer meter hidden.
    if (request.model !== undefined) {
      const capacity = models.find(row => row.id === request.model)?.contextWindow
      if (capacity !== undefined) request.emit({ type: 'accounting', model: request.model, contextWindow: capacity })
    }
    const live = new ZcodeLiveTurn(request.emit)
    // The protocol rejects a second prompt while a turn runs, so a mid-turn
    // interjection redirects by interrupting the native turn and opening the
    // next one with the interjection as its prompt — the native session
    // history carries the context across.
    let pendingSteer: { readonly text: string; readonly images: readonly HarnessTurnImage[] } | undefined
    request.steering(async message => {
      this.ctx.logger.info(
        'federated-harness: ZCode steering received (%s) — interrupting the native turn',
        message.text.slice(0, 60),
      )
      pendingSteer = { text: message.text, images: message.images }
      onAbort()
    })
    this.active.set(sessionId, {
      request,
      live,
      settle: settleCompletion,
      fail: failCompletion,
    })
    const runLeg = async (content: string, images: readonly HarnessTurnImage[], instructions: readonly string[] = []): Promise<Record<string, unknown>> => {
      // The new leg invalidates any pending stop watchdog from the previous leg.
      clearTimeout(stopWatchdog)
      settled = false
      const leg = new Promise<Record<string, unknown>>((resolve, reject) => {
        settleCompletion = (payload) => { settled = true; resolve(payload) }
        failCompletion = reject
      })
      // The leg's own rejection stays observed even when runTurn already left
      // it behind through another throw, so the race below never surfaces as
      // an unhandled rejection.
      void leg.catch(() => {})
      // A leg must never outlive the app server it runs on. A config reload
      // disposes the provider mid-turn and a crash ends the process, and
      // neither delivers a turn event: without this race the leg — and with
      // it the DSH turn — hangs with no stop able to settle it.
      client.whenDead().catch((error: unknown) => {
        failCompletion(error instanceof Error ? error : new Error(String(error)))
      })
      this.active.set(sessionId, {
        request,
        live,
        settle: settleCompletion,
        fail: failCompletion,
      })
      const sendResponse = await client.request('session/send', {
        sessionId,
        content,
        attachments: images.map((image, index) => ({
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
      request.onMessage?.([content], images)
      for (const text of instructions) request.onInstructions?.('prefix', text)
      return await leg
    }
    try {
      const instructions = [...(promptPrefix === '' ? [] : [promptPrefix]), ...(request.promptInstructions ?? [])]
      let payload = await runLeg(promptPrefix === '' ? request.prompt : `${promptPrefix}\n\n---\n\n${request.prompt}`, request.images, instructions)
      let resultType = text(payload.resultType) ?? 'success'
      this.ctx.logger.info('federated-harness: ZCode turn %s settled as %s', sessionId!, resultType)
      // A queued interjection stopped this leg: continue on the same native
      // session with the interjection as the next prompt.
      while (resultType === 'cancelled' && pendingSteer !== undefined && !request.signal.aborted) {
        const steer = pendingSteer
        pendingSteer = undefined
        this.ctx.logger.info('federated-harness: ZCode steering redirect — continuing with the interjection')
        payload = await runLeg(steer.text, steer.images)
        resultType = text(payload.resultType) ?? 'success'
        this.ctx.logger.info('federated-harness: ZCode turn %s settled as %s', sessionId!, resultType)
      }
      if (resultType.startsWith('error_')) {
        const response = typeof payload.response === 'string' ? payload.response : ''
        throw new Error(`federated-harness: ZCode turn ended ${resultType}${response === '' ? '' : `: ${response.slice(0, 300)}`}`)
      }
      return await this.project(request, sessionId!, payload, live, resultType === 'cancelled' ? 'interrupted' : 'completed')
    } finally {
      live.abandon()
      request.signal.removeEventListener('abort', onAbort)
      this.active.delete(sessionId!)
      await close()
    }
  }

  /**
   * Project the settled turn. A turn whose live events arrived already holds
   * its durable rows on the DSH transcript, so only the binding cursor moves
   * and the calls the live stream left open settle from the persisted
   * timeline; a turn whose event stream never delivered falls back to the
   * timeline — tool cards, reasoning, settled text — and finally to the
   * completion's own response.
   */
  private async project(
    request: HarnessTurnRequest,
    sessionId: string,
    completion: Record<string, unknown>,
    live: ZcodeLiveTurn,
    status: HarnessTurnResult['status'],
  ): Promise<HarnessTurnResult> {
    const rows = await readZcodeTimeline(this.dbPath(), sessionId, request.binding?.cursor ?? 0)
    const cursor = rows === undefined || rows.length === 0
      ? (request.binding?.cursor ?? 0)
      : Math.max(...rows.map(row => row.rowid))
    if (!live.worked()) {
      const timeline = rows === undefined
        ? []
        : attachTurnUsage(zcodeTimelineEvents(rows), zcodeUsage(completion.usage))
      if (timeline.length > 0 && timelineHasText(timeline)) {
        for (const event of timeline) request.emit(event)
        return { binding: this.binding(sessionId, cursor), status }
      }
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
      return { binding: this.binding(sessionId, cursor), status }
    }
    for (const event of live.reconcileOpenCalls(zcodeTimelineToolStates(rows ?? []))) {
      request.emit(event)
    }
    return { binding: this.binding(sessionId, cursor), status }
  }

  private binding(sessionId: string, cursor: number): HarnessTurnResult['binding'] {
    return {
      nativeSessionId: sessionId,
      cursor,
      updatedAt: new Date().toISOString(),
    }
  }

  /** Stop the app server and every turn it still drives, called on disposal. */
  dispose(): Promise<void> {
    if (this.closing) return this.closing
    this.lifetime.abort()
    const server = this.server
    this.server = undefined
    server?.client.close(new Error('federated-harness: ZCode provider disposed while a turn may still run'))
    server?.child.terminate()
    this.closing = Promise.allSettled([this.registryWork, server?.child.done]).then(() => undefined)
    return this.closing
  }
}
