import { z } from 'zod'
import { codexSkills } from './codex-skills.ts'
import { compactCodexThread } from './codex-compact.ts'
import { forkCodexThread } from './codex-fork.ts'
import { NativeQuotaCache, codexQuota, type NativeQuotaSlot } from '../native-quota.ts'
import { resolveApprovalLocale } from '../auto-approve.ts'
import { nativeHarnessError } from '../harness-errors.ts'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { codexModelsFromList } from '../catalog.ts'
import type {
  HarnessProvider,
  HarnessProviderInfo,
  HarnessBinding,
  HarnessSkill,
  HarnessModelInfo,
  HarnessTurnRequest,
  HarnessTurnResult,
  HarnessRuntimeDetails,
  RemoteMcpInjection,
} from '../contracts.ts'
import { resolveCodexLaunch, WindowsCliWrapper, type CodexLaunch, type CodexLaunchMode } from './codex-launch.ts'
import { CodexIpcClient, codexIpcSocketPath } from './codex-ipc.ts'
import { runOwnedTurn, steerOwnedTurn } from './codex-owned.ts'
import {
  CodexAppServerProtocol,
  CodexStreamLostError,
  codexInitializeParams,
  isActiveWriterConflict,
} from './codex-protocol.ts'
import type { CodexProtocolResult } from './codex-protocol.ts'

type CodexAppServerLaunch = CodexLaunch & { readonly clientVersion: string }

/** Deployment-owned Codex process and thread settings. */
export interface CodexProviderConfig {
  /** Choose the Host CLI or the bundled compatibility distribution. */
  readonly launchMode: CodexLaunchMode
  /** Explicit absolute Host CLI path in system mode. */
  readonly binaryPath?: string
  /** Deadline for the selected CLI to report its version. */
  readonly versionProbeTimeoutMs: number
  readonly model?: string
  readonly effort?: string
  readonly models: readonly HarnessModelInfo[]
  readonly env: Record<string, string>
  /**
   * Isolated Codex home for managed processes. Setting one gives DSH its own
   * thread store, so a Codex app holding a thread no longer blocks a turn.
   */
  readonly home?: string
  /**
   * Whether a thread another Codex client owns may run its turn through that
   * client. Enabled by default: the desktop app's local IPC router can start
   * the turn for us and the app-server still serves the turn's record.
   */
  readonly attachedOwner?: boolean
  /**
   * How long the app-server may stay silent mid-turn before the turn record is
   * consulted, in milliseconds. A quiet app-server is normal while a native
   * tool runs, so the read is a catch-up, not a failure.
   */
  readonly stallMs: number
  /** Failed record reads that mean the stream is gone rather than quiet. */
  readonly streamAttempts: number
  /** How long a reconnected app-server may follow a turn record before giving up. */
  readonly recoverDeadlineMs: number
  /** Wait between record reads of a followed turn, in milliseconds. */
  readonly recoverPollMs: number
  readonly disposeGraceMs: number
}

export function codexProviderInfo(models: readonly HarnessModelInfo[], defaultModel?: string): HarnessProviderInfo {
  return {
  id: 'codex',
  name: 'Codex',
  transport: 'managed-cli',
  capabilities: [
    { id: 'plan', availability: 'native', detail: 'Codex uses app-server plan collaboration mode.' },
    { id: 'native-session-resume', availability: 'native', detail: 'Persistent Codex thread id is resumed on later DSH turns.' },
    { id: 'remote-exec', availability: 'bridged', detail: 'Remote-SSH mirror workspaces register the dsh-remote-ssh MCP server through -c config overrides.' },
    { id: 'shell-and-file-tools', availability: 'native', detail: 'Codex executes its own CLI tools in the DSH workspace.' },
    { id: 'web-search', availability: 'native', detail: 'Codex app-server web search items are projected as DSH tools.' },
    { id: 'approvals', availability: 'bridged', detail: 'Codex approval requests use the DSH approval UI and audit log.' },
    { id: 'user-input', availability: 'bridged', detail: 'Codex structured questions use the DSH question UI.' },
    { id: 'mid-turn-steering', availability: 'native', detail: 'A message sent while a turn runs is forwarded into the active Codex turn.' },
    { id: 'owner-shared-write', availability: 'conditional', detail: 'When another Codex client has the thread open, DSH asks that client to run the turn through the local IPC router and follows the turn record; approvals stay in that client.' },
    { id: 'image-generation', availability: 'conditional', detail: 'Native app-server image generation is retained when the selected Codex account exposes it; saved paths are projected into DSH.' },
    { id: 'computer-use', availability: 'unavailable', detail: 'Managed CLI has no Codex Desktop computer-use host; an attached native-host provider is required.' },
  ],
  models,
  ...(defaultModel === undefined ? {} : { defaultModel }),
  }
}

/** The CODEX_HOME managed children read, including explicit environment overrides. */
export function resolveCodexHome(config: CodexProviderConfig): string {
  const explicitEnv = process.platform === 'win32'
    ? Object.entries(config.env).findLast(([key]) => key.toUpperCase() === 'CODEX_HOME')?.[1]
    : config.env.CODEX_HOME
  return config.home ?? ((explicitEnv ?? process.env.CODEX_HOME) || join(homedir(), '.codex'))
}

/**
 * The federated sessions root for one turn: the directory holding the
 * handoff directory the runtime passes through the federated MCP launch
 * args (the same root the runtime's active-session record lives in).
 */
function sessionsRootOf(request: HarnessTurnRequest): string {
  const handoff = request.federatedMcp?.args.find((_arg, index) => request.federatedMcp?.args[index - 1] === '--handoff')
  return handoff === undefined
    ? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'federated-harness', 'sessions')
    : dirname(handoff)
}

/**
 * Developer instructions one turn carries: the unified handoff rules first,
 * then the user-configured system-prompt fragment from the Harness settings.
 * Both append to Codex's own native instructions; absent means no seam value.
 */
function developerInstructions(request: HarnessTurnRequest): string | undefined {
  const parts = [request.unifiedPrompt, request.customSystemPrompt]
    .filter((part): part is string => part !== undefined && part.trim() !== '')
  return parts.length === 0 ? undefined : parts.join('\n\n')
}

/**
 * Rewrite the app-server's write-conflict refusal into an actionable message
 * for the case the attached-owner path cannot take either: the same thread is
 * open in another Codex client and that client did not accept the turn.
 */
export function describeStartFailure(error: unknown, binding: HarnessTurnRequest['binding']): Error {
  const message = error instanceof Error ? error.message : String(error)
  if (/cloud config bundle|cloudConfigBundle/iu.test(message)) {
    return new Error(
      'federated-harness: Codex 启动时等待 OpenAI 云端配置超时（cloud config bundle timeout）。'
      + '通常是因为 ~/.codex/auth.json 中存在 ChatGPT 登录态（auth_mode = "chatgpt"），Codex 启动时会请求 OpenAI 刷新登录态或拉取云端配置，但在无代理或网络受限时超时（即使 config.toml 使用了自定义服务商也可能触发）。'
      + '请检查可访问 OpenAI 的代理/网络设置；若仅使用自定义服务商 API Key，请检查 ~/.codex/auth.json 是否残留了旧的 ChatGPT 登录信息（例如配置切换工具开启了“保留官方登录”）。 '
      + `Original error: ${message}`,
      { cause: error },
    )
  }
  if (!isActiveWriterConflict(error)) {
    return error instanceof Error ? error : new Error(message)
  }
  const thread = binding?.nativeSessionId ?? 'this thread'
  return new Error(
    `federated-harness: Codex ${thread} is already open in another Codex client, `
    + 'which did not accept the turn through the local IPC router, so the managed '
    + 'app-server cannot write to it. Keep that client running so it can own the '
    + 'turn, close the thread there, start a new Codex session, or set codex.home in '
    + 'the Bundle config to give DSH its own isolated Codex home. '
    + `Original error: ${message}`,
  )
}

/**
 * Append `-c` config overrides that register one MCP server for this turn
 * (方案2 for the remote bridge, the federated surface for the handoff). Codex
 * parses each override value as TOML on its dotted key path, so a server needs
 * an underscore id, its argv rides as a TOML array string, and launch
 * environment entries use a TOML inline table. Codex spawns the server as
 * `command args…`, so the args array is the launch argv itself — unlike the
 * managed app-server, there is no interpreter indirection that would consume
 * a leading binary path.
 */
export function codexMcpOverrides(id: string, mcp: RemoteMcpInjection): string[] {
  const json = JSON.stringify(mcp.args)
  const env = mcp.env === undefined
    ? undefined
    : `{${Object.entries(mcp.env).map(([key, value]) => `${JSON.stringify(key)}=${JSON.stringify(value)}`).join(',')}}`
  return [
    '-c', `mcp_servers.${id}.command=${JSON.stringify(mcp.command)}`,
    '-c', `mcp_servers.${id}.args=${json}`,
    ...(env === undefined ? [] : ['-c', `mcp_servers.${id}.env=${env}`]),
  ]
}

/** argv fragments registering every MCP server one turn carries. */
function codexMcpArgv(request: HarnessTurnRequest): string[] {
  return [
    ...(request.remoteMcp === undefined ? [] : codexMcpOverrides('dsh_remote_ssh', request.remoteMcp)),
    ...(request.federatedMcp === undefined ? [] : codexMcpOverrides('dsh', request.federatedMcp)),
  ]
}

/** Managed marker + server block the host writes into CODEX_HOME/config.toml. */
const STATIC_MCP_BEGIN = '# dsh-federated-harness managed MCP (sessions-root mode)'
const STATIC_MCP_END = '# end dsh-federated-harness managed MCP'

/**
 * Ensure CODEX_HOME/config.toml carries the dsh_federated MCP server in
 * sessions-root mode, so codex discovers its tools exactly like any
 * user-configured server (the active-session record resolves the live
 * session's handoff directory per tool call). Idempotent: rewrites the
 * managed block when the sessions root moves.
 * @param home - resolved CODEX_HOME (isolated or user default).
 * @param sessionsRoot - the host's handoff sessions directory.
 */
export function ensureStaticMcpConfig(home: string, sessionsRoot: string): void {
  const configPath = join(home, 'config.toml')
  let text = ''
  try {
    text = readFileSync(configPath, 'utf8')
  } catch (error) {
    // A missing config is created below. Any other read failure leaves the
    // user's file alone: writing the block alone would replace their settings.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
  }
  // Inside Electron the MCP command is the Electron binary: codex spawns it
  // without our child env, so the server needs the Node-mode marker spelled
  // in its own env sub-table or the helper exits with "Unable to find helper
  // app" and codex drops every tool the server would have listed.
  const electronNodeMode = process.versions.electron !== undefined
  const block = [
    STATIC_MCP_BEGIN,
    '[mcp_servers.dsh]',
    'type = "stdio"',
    `command = ${JSON.stringify(process.execPath)}`,
    'args = [',
    `  ${JSON.stringify(join(dirname(fileURLToPath(import.meta.url)), 'federated-mcp.js'))},`,
    `  "--sessions-root", ${JSON.stringify(sessionsRoot)},`,
    ']',
    ...(electronNodeMode
      ? ['', '[mcp_servers.dsh.env]', `ELECTRON_RUN_AS_NODE = ${JSON.stringify('1')}`]
      : []),
    STATIC_MCP_END,
  ].join('\n')
  const begin = text.indexOf(STATIC_MCP_BEGIN)
  const end = text.indexOf(STATIC_MCP_END)
  let next: string
  if (begin >= 0 && end > begin) {
    next = text.slice(0, begin) + block + text.slice(end + STATIC_MCP_END.length)
  } else {
    next = text.trim() === '' ? block : `${text.trimEnd()}\n\n${block}\n`
  }
  if (next === text) return
  try {
    mkdirSync(home, { recursive: true })
    // Replace the link target, not a symlinked config itself, and never leave a half-written file.
    const target = existsSync(configPath) ? realpathSync(configPath) : configPath
    const temp = `${target}.${String(process.pid)}.${String(Date.now())}.tmp`
    try {
      writeFileSync(temp, next.endsWith('\n') ? next : `${next}\n`, 'utf8')
      renameSync(temp, target)
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    }
  } catch (error) {
    // A read-only config (for example one managed by another tool) keeps its
    // content; managed turns pass the same server with `-c` overrides.
    void error
  }
}

async function stopAppServer(protocol: Pick<CodexAppServerProtocol, 'close'>, child: SubprocessHandle): Promise<void> {
  protocol.close()
  try {
    child.stdin?.end()
  } catch {
    // The managed range below remains the cleanup authority after concurrent stdin closure.
  }
  child.terminate()
  await child.waitForExit()
  await child.done.catch(() => {})
}

/** Upper bound for one native model probe, covering app-server start and `model/list`. */
const MODEL_PROBE_TIMEOUT_MS = 30_000

/** Stderr tail kept from a probe, where the app-server states its own refusal. */
const MODEL_PROBE_STDERR_BYTES = 4_000

/** What a probe collected from its app-server child while it ran. */
interface ModelProbeFacts {
  stderr: string
  exit: SubprocessOutcome | undefined
  timedOut: boolean
}

/**
 * Explain a probe that produced no catalog. The JSON-RPC transport reports only
 * that its input closed, so the child's stderr and exit facts — the app-server's
 * own account of why it stopped — are what the message has to carry instead.
 * @param cause - The failure the transport reported.
 * @param facts - What the probe collected from the child.
 * @returns The failure to raise, naming the timeout, the exit, and the stderr.
 */
function describeProbeFailure(cause: unknown, facts: ModelProbeFacts): Error {
  const detail = facts.stderr.trim()
  const parts = [
    facts.timedOut
      ? `federated-harness: Codex model probe produced no catalog within ${MODEL_PROBE_TIMEOUT_MS / 1_000}s`
      : `federated-harness: Codex model probe produced no catalog: ${cause instanceof Error ? cause.message : String(cause)}`,
    ...(facts.exit === undefined
      ? []
      : [facts.exit.signal === null
          ? `app-server exited with code ${facts.exit.exitCode ?? 'unknown'}`
          : `app-server was killed by ${facts.exit.signal}`]),
    ...(detail === '' ? [] : [`app-server stderr: ${detail}`]),
  ]
  return new Error(parts.join('; '))
}

/** One app-server process this provider is currently driving, with its stream. */
interface LiveTurn {
  readonly protocol: CodexAppServerProtocol
  readonly child: SubprocessHandle
}

/** Persistent-thread Codex provider over one managed app-server process per turn. */
const OFFICIAL_OPENAI_HOSTS = new Set(['api.openai.com', 'chatgpt.com'])

function isOfficialOpenAiUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase()
    return OFFICIAL_OPENAI_HOSTS.has(host) || host.endsWith('.openai.com') || host.endsWith('.chatgpt.com')
  } catch {
    return false
  }
}

const codexAccountSchema = z.object({
  account: z.object({ type: z.literal('chatgpt') }),
  requiresOpenaiAuth: z.literal(true),
})

const codexConfigSchema = z.object({
  config: z.object({
    model_provider: z.string().nullish(),
    model_providers: z.record(z.string(), z.object({
      base_url: z.string().nullish(),
    }).passthrough().nullish()).nullish(),
  }).passthrough().optional(),
}).passthrough()

/**
 * Official ChatGPT subscription limits only apply when Codex routes inference
 * through the built-in OpenAI provider, not when a third-party `model_provider`
 * or custom `base_url` handles turns alongside an official login.
 */
function isOfficialCodexProvider(configResult: unknown, env: Readonly<Record<string, string>>): boolean {
  const envBaseUrl = process.platform === 'win32'
    ? Object.entries(env).findLast(([key]) => key.toUpperCase() === 'OPENAI_BASE_URL')?.[1]
    : env.OPENAI_BASE_URL
  if (typeof envBaseUrl === 'string' && envBaseUrl.trim() !== '' && !isOfficialOpenAiUrl(envBaseUrl.trim())) {
    return false
  }
  const parsed = codexConfigSchema.safeParse(configResult)
  const cfg = parsed.success ? parsed.data.config : undefined
  const provider = cfg?.model_provider?.trim()
  if (provider !== undefined && provider !== '' && provider.toLowerCase() !== 'openai') {
    return false
  }
  const baseUrl = cfg?.model_providers?.[provider || 'openai']?.base_url?.trim()
  if (baseUrl !== undefined && baseUrl !== '' && !isOfficialOpenAiUrl(baseUrl)) {
    return false
  }
  return true
}

export class CodexManagedProvider implements HarnessProvider {
  readonly info: HarnessProviderInfo
  /** Turns this provider drives, so DSH quitting stops every one of them. */
  private readonly live = new Set<LiveTurn>()
  private readonly skillRequests = new Map<string, Promise<readonly HarnessSkill[]>>()
  private readonly utilities = new Map<AbortController, Promise<unknown>>()

  constructor(
    private readonly ctx: Context,
    private readonly config: CodexProviderConfig,
    private readonly managedPath?: () => Promise<string | undefined>,
    private readonly savedPath?: () => string | undefined,
  ) {
    this.info = codexProviderInfo(config.models, config.model)
  }

  private configuredPath(): string | undefined {
    return this.config.binaryPath ?? this.savedPath?.()
  }

  private async resolveLaunch(pin: string | undefined): Promise<CodexLaunch> {
    if (pin !== undefined) return resolveCodexLaunch({ ...this.config, binaryPath: pin })
    const binaryPath = await this.managedPath?.()
    if (binaryPath === undefined) return resolveCodexLaunch(this.config)
    const launch = await resolveCodexLaunch({ ...this.config, launchMode: 'system', binaryPath })
    return { ...launch, source: 'managed' }
  }

  /**
   * @param probe - Run `--version` when requested, without starting an app-server.
   * @returns The local CLI source, executable and, after a successful probe, version.
   */
  async inspectRuntime(probe: boolean): Promise<HarnessRuntimeDetails> {
    let launch: CodexLaunch
    const pin = this.configuredPath()
    try {
      launch = await this.resolveLaunch(pin)
    } catch (error) {
      // Do not forward filesystem errors or environment data to the settings client.
      this.ctx.logger.debug('Codex launch resolution failed: %s', error)
      if (error instanceof WindowsCliWrapper) return { status: 'unavailable', windowsWrapper: true }
      return pin === undefined
        ? { status: 'unavailable' }
        : { status: 'unavailable', source: 'explicit', executable: pin }
    }
    const { source, executable } = launch
    if (!probe) return { status: 'resolved', source, executable }
    try {
      return { status: 'verified', source, executable, version: await this.readVersion(launch) }
    } catch (error) {
      // The status is public to the settings page; subprocess diagnostics stay on the Host.
      this.ctx.logger.debug('Codex version probe failed: %s', error)
      return { status: 'probe-failed', source, executable }
    }
  }

  /**
   * @returns The version reported by the selected CLI without starting the app-server.
   */
  async probeVersion(): Promise<{ readonly source: CodexLaunch['source']; readonly executable: string; readonly version: string }> {
    const launch = await this.resolveLaunch(this.configuredPath())
    return { source: launch.source, executable: launch.executable, version: await this.readVersion(launch) }
  }

  private async readVersion(launch: CodexLaunch, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(this.config.versionProbeTimeoutMs)
    const probeSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    const child = this.ctx.subprocess.spawn({
      argv: [...launch.argv, '--version'],
      cwd: process.cwd(),
      stdio: { stdin: 'ignore', stdout: { maxBytes: 1_024 }, stderr: { maxBytes: 1_024 } },
      graceMs: this.config.disposeGraceMs,
      env: launch.env,
      signal: probeSignal,
    })
    try {
      const outcome = await child.done
      probeSignal.throwIfAborted()
      if (outcome.exitCode !== 0) {
        const detail = child.collected.stderr?.readFrom(0).text.trim()
        throw new Error(`Codex --version failed (${outcome.signal ?? outcome.exitCode})${detail ? `: ${detail}` : ''}`)
      }
      const version = child.collected.stdout?.readFrom(0).text.trim().match(/^codex-cli (\S+)$/u)?.[1]
      if (version === undefined) throw new Error('Codex --version returned no recognized CLI version')
      return version
    } catch (error) {
      signal?.throwIfAborted()
      if (timeout.aborted) throw new Error(`Codex --version did not finish within ${this.config.versionProbeTimeoutMs} ms`, { cause: error })
      throw error
    } finally {
      child.terminate()
      await child.waitForExit()
    }
  }

  private async resolveAppServerLaunch(signal?: AbortSignal): Promise<CodexAppServerLaunch> {
    const launch = await this.resolveLaunch(this.configuredPath())
    const clientVersion = launch.source === 'bundled' ? launch.version : await this.readVersion(launch, signal)
    return { ...launch, clientVersion }
  }

  private readonly quota = new NativeQuotaCache()

  async prepareAccountSwitch(): Promise<void> {
    if (resolve(resolveCodexHome(this.config)) !== join(homedir(), '.codex')
      || (this.config.env.HOME && resolve(this.config.env.HOME) !== homedir())) throw new Error('HARNESS_CUSTOM_HOME')
    if (this.live.size || this.utilities.size || this.quota.probing) throw new Error('HARNESS_BUSY')
    await this.quota.forget()
  }

  /** @returns Limits collected by the latest model probe, without another native request. */
  readQuota() { return this.quota.read() }

  /** @param slot - Durable storage for this Harness's last quota result. */
  persistQuota(slot: NativeQuotaSlot): void {
    this.quota.persist(slot)
  }

  /** Check the active provider, not a potentially stale login file left by a previous account. */
  async refreshOAuthQuota(signal: AbortSignal): Promise<void> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(MODEL_PROBE_TIMEOUT_MS)])
    await this.quota.refresh(() => this.utility(process.cwd(), deadline, async (transport, version, lifetime) => {
      transport.start()
      await transport.request('initialize', codexInitializeParams(version), lifetime)
      transport.notify('initialized')
      await transport.flush()
      const auth = await transport.request('account/read', { refreshToken: false }, lifetime)
      if (!codexAccountSchema.safeParse(auth).success) return
      const cfg = await transport.request('config/read', { includeLayers: false }, lifetime).catch(() => undefined)
      if (!isOfficialCodexProvider(cfg, this.config.env)) {
        await this.quota.forget()
        return
      }
      return codexQuota(await transport.request('account/rateLimits/read', {}, lifetime))
    }), deadline)
  }

  /** Read the signed-in account's Codex model catalog from the app server. */
  async listModels(): Promise<readonly HarnessModelInfo[]> {
    const facts: ModelProbeFacts = { stderr: '', exit: undefined, timedOut: false }
    try {
      return await this.probeModels(facts)
    } catch (error: unknown) {
      throw describeProbeFailure(error, facts)
    }
  }

  /**
   * Run one app-server probe for the catalog.
   * @param facts - Collector the caller reads once this probe fails.
   * @returns The signed-in account's model catalog.
   * @throws when the app-server stops before answering `model/list`.
   */
  private async probeModels(facts: ModelProbeFacts): Promise<readonly HarnessModelInfo[]> {
    const launch = await this.resolveAppServerLaunch()
    const timeout = AbortSignal.timeout(MODEL_PROBE_TIMEOUT_MS)
    const child = this.ctx.subprocess.spawn({
      argv: [...launch.argv, 'app-server'],
      cwd: process.cwd(),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: this.config.disposeGraceMs,
      env: launch.env,
      signal: timeout,
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      facts.stderr = `${facts.stderr}${String(chunk)}`.slice(-MODEL_PROBE_STDERR_BYTES)
    })
    const transport = new JsonRpcLineTransport(
      child.stdout as NonNullable<SubprocessHandle['stdout']>,
      child.stdin as NonNullable<SubprocessHandle['stdin']>,
    )
    const close = async (): Promise<void> => {
      transport.close()
      try {
        child.stdin?.end()
      } catch (error) {
        // The subprocess remains responsible for teardown after stdin closes.
        void error
      }
      child.terminate()
      await child.waitForExit().catch(() => {})
    }
    try {
      transport.start()
      await transport.request('initialize', codexInitializeParams(launch.clientVersion))
      transport.notify('initialized')
      await transport.flush()
      const models = codexModelsFromList(await transport.request('model/list', {}))
      void this.quota.collectForProbe(async () => {
        const cfg = await transport.request('config/read', { includeLayers: false }, timeout).catch(() => undefined)
        if (!isOfficialCodexProvider(cfg, this.config.env)) {
          await this.quota.clearStored()
          return { windows: [] }
        }
        return codexQuota(await transport.request('account/rateLimits/read', {}, timeout))
      }, timeout, close)
        .catch(error => this.ctx.logger.debug('Codex model probe cleanup failed: %s', error))
      return models
    } catch (error) {
      facts.timedOut = timeout.aborted
      await close()
      facts.exit = await child.done.catch(() => undefined)
      throw error
    }
  }

  /** Share only in-flight discovery. A new menu must see the current account and enabled skills. */
  async listSkills(cwd: string) {
    const pending = this.skillRequests.get(cwd)
    if (pending) return pending
    const request = this.utility(cwd, AbortSignal.timeout(MODEL_PROBE_TIMEOUT_MS), async (transport, version, signal) => {
      transport.start()
      await transport.request('initialize', codexInitializeParams(version), signal)
      transport.notify('initialized')
      await transport.flush()
      const result = await transport.request('skills/list', { cwds: [cwd] }, signal)
      return codexSkills(result, cwd).map(({ name, description }) => ({ name, description }))
    })
    this.skillRequests.set(cwd, request)
    try { return await request } finally { this.skillRequests.delete(cwd) }
  }

  async compactThread(thread: string, cwd: string, signal: AbortSignal): Promise<void> {
    return this.utility(cwd, AbortSignal.any([signal, AbortSignal.timeout(this.config.recoverDeadlineMs)]),
      (transport, version, deadline) => compactCodexThread(transport, version, thread, cwd, deadline))
  }

  forkThread(thread: string, lastTurnId: string, cwd: string, signal: AbortSignal, model?: string): Promise<HarnessBinding> {
    return this.utility(cwd, AbortSignal.any([signal, AbortSignal.timeout(this.config.recoverDeadlineMs)]),
      (transport, version, deadline) => forkCodexThread(transport, version, thread, lastTurnId, cwd, deadline, model))
  }

  private async utility<T>(cwd: string, signal: AbortSignal,
    run: (transport: JsonRpcLineTransport, version: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    const operation = this.runUtility(cwd, AbortSignal.any([controller.signal, signal]), controller, run)
    this.utilities.set(controller, operation)
    try { return await operation } finally { this.utilities.delete(controller) }
  }

  private async runUtility<T>(cwd: string, signal: AbortSignal, controller: AbortController,
    run: (transport: JsonRpcLineTransport, version: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    const launch = await this.resolveAppServerLaunch(signal)
    signal.throwIfAborted()
    const child = this.ctx.subprocess.spawn({
      argv: [...launch.argv, 'app-server'], cwd, env: launch.env, signal,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: MODEL_PROBE_STDERR_BYTES } },
      graceMs: this.config.disposeGraceMs,
    })
    const transport = new JsonRpcLineTransport(child.stdout!, child.stdin!)
    void child.done.then(() => controller.abort(new Error('Codex exited before completing the request')), error => controller.abort(error))
    try {
      return await run(transport, launch.clientVersion, signal)
    } finally {
      await stopAppServer(transport, child)
    }
  }

  async runTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    request.signal.throwIfAborted()
    const launch = await this.resolveAppServerLaunch(request.signal)
    request.signal.throwIfAborted()
    const mcpArgv = request.orbit ? [] : codexMcpArgv(request)
    if (!request.orbit) ensureStaticMcpConfig(resolveCodexHome(this.config), sessionsRootOf(request))
    const instructions = developerInstructions(request)
    const child = this.ctx.subprocess.spawn({
      argv: [...launch.argv, 'app-server', ...mcpArgv],
      cwd: request.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: this.config.disposeGraceMs,
      env: launch.env,
      signal: request.signal,
    })
    const protocol = new CodexAppServerProtocol(
      child.stdout as NonNullable<SubprocessHandle['stdout']>,
      child.stdin as NonNullable<SubprocessHandle['stdin']>,
      {
        clientVersion: launch.clientVersion,
        locale: resolveApprovalLocale(this.ctx),
        ...(request.orbit && { orbit: request.orbit }),
        cwd: request.cwd,
        mode: request.mode,
        ...(request.allowSubagents === undefined ? {} : { allowSubagents: request.allowSubagents }),
        permission: request.permission,
        interaction: request.interaction,
        signal: request.signal,
        emit: request.emit,
        ...(instructions === undefined ? {} : { developerInstructions: instructions }),
        ...(request.onMessage === undefined ? {} : { onMessage: request.onMessage }),
        ...(request.onInstructions === undefined ? {} : {
          onDeveloperInstructions: (text: string) => request.onInstructions?.('system', text),
          onPromptAccepted: () => {
            for (const text of request.promptInstructions ?? []) request.onInstructions?.('prefix', text)
          },
        }),
        ...((request.model ?? this.config.model) === undefined ? {} : { model: request.model ?? this.config.model }),
        ...((request.effort ?? this.config.effort) === undefined ? {} : { effort: request.effort ?? this.config.effort }),
        ...(request.binding === undefined ? {} : { binding: request.binding }),
        stallMs: this.config.stallMs,
        streamAttempts: this.config.streamAttempts,
        ...(request.federatedMcp === undefined ? {} : { mcpServers: ['dsh'] }),
        ...(request.onBinding === undefined || request.binding !== undefined ? {} : {
          // Only a fresh thread needs the early report: a resumed one is
          // already durable, and this turn's settled binding supersedes it.
          onThread: (facts: { nativeSessionId: string; model?: string; transcriptPath?: string }) => {
            request.onBinding?.({
              ...facts,
              cursor: 0,
              updatedAt: new Date().toISOString(),
            })
          },
        }),
      },
    )
    const live: LiveTurn = { protocol, child }
    this.live.add(live)
    const onAbort = (): void => { protocol.interrupt() }
    request.signal.addEventListener('abort', onAbort, { once: true })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      this.ctx.logger.debug('federated-harness Codex stderr: %s', String(chunk).trimEnd())
    })
    try {
      try {
        await protocol.initialize()
      } catch (error: unknown) {
        if (request.orbit) throw error
        const owned = await this.runOwnedTurn(request, protocol, error)
        if (owned === undefined) throw describeStartFailure(error, request.binding)
        return owned
      }
      // A resumed thread may hold turns this Session never saw; publishing them
      // first is what keeps the Codex conversation and the DSH transcript the
      // same story after a crash, a quit, or another client's turn.
      if (request.binding !== undefined && request.codexProjectedItemIds !== undefined) {
        await protocol.catchUp(request.codexProjectedItemIds)
      }
      // An edited message replaces the turn it rewrote instead of stacking on
      // top of it, so the product's next request cannot see both.
      if (request.replacesTurnId !== undefined && request.binding !== undefined) {
        await protocol.revert(request.binding.nativeSessionId, request.replacesTurnId)
      }
      let result: CodexProtocolResult
      try {
        result = await protocol.run(request.prompt, request.images, request.steering, request.structuredHandoff?.userText)
      } catch (error: unknown) {
        // A stream that stopped answering is recoverable: the thread record
        // still holds the turn, so the conversation reconnects instead of
        // failing on an app-server that is already gone.
        if (request.orbit || !(error instanceof CodexStreamLostError)) throw error
        return await this.reconnect(request, protocol, error, launch)
      }
      return {
        status: result.status,
        binding: {
          nativeSessionId: result.nativeSessionId,
          turnId: result.turnId,
          cursor: (request.binding?.cursor ?? 0) + result.cursor,
          updatedAt: new Date().toISOString(),
          ...(result.model === undefined ? {} : { model: result.model }),
          ...(result.transcriptPath === undefined ? {} : { transcriptPath: result.transcriptPath }),
        },
      }
    } finally {
      request.signal.removeEventListener('abort', onAbort)
      this.live.delete(live)
      await stopAppServer(protocol, child)
    }
  }

  /**
   * Stop every turn this provider still owns. DSH quitting must not leave a
   * bound Codex conversation running in the background: the turn stops with the
   * Session that asked for it, and the thread record keeps what it had reached.
   */
  async dispose(): Promise<void> {
    for (const controller of this.utilities.keys()) controller.abort()
    await Promise.allSettled(this.utilities.values())
    const live = [...this.live]
    this.live.clear()
    await Promise.all(live.map(async turn => {
      turn.protocol.interrupt()
      await stopAppServer(turn.protocol, turn.child)
    }))
  }

  /**
   * Reconnect after the app-server stopped answering mid-turn. A fresh
   * app-server resumes the same thread, and the turn record carries every fact
   * the lost stream never delivered — so a turn that is still running stays
   * visible, and one that already ended settles instead of hanging.
   * @param request - The turn that lost its stream.
   * @param lost - The protocol whose stream died, source of what it delivered.
   * @param cause - Failure to raise when the record cannot be followed.
   * @param launch - The executable, overrides, and client version resolved at turn start.
   * @returns The followed turn's outcome and the updated thread binding.
   */
  private async reconnect(
    request: HarnessTurnRequest,
    lost: CodexAppServerProtocol,
    cause: CodexStreamLostError,
    launch: CodexAppServerLaunch,
  ): Promise<HarnessTurnResult> {
    const binding = request.binding
    if (binding === undefined) throw cause
    request.emit({ type: 'native-context', threadId: binding.nativeSessionId, state: 'unknown' })
    this.ctx.logger.warn(
      'federated-harness: reconnecting Codex thread %s after the app-server stopped answering',
      binding.nativeSessionId,
    )
    request.emit({
      type: 'status',
      status: 'reconnect',
      detail: `Codex stream lost; resuming thread ${binding.nativeSessionId}`,
    })
    // The reconnected app-server must keep the remote-workspace MCP server
    // (方案2): without the same `-c` overrides the resumed thread would lose
    // every remote tool mid-conversation.
    const mcpArgv = codexMcpArgv(request)
    const instructions = developerInstructions(request)
    ensureStaticMcpConfig(resolveCodexHome(this.config), sessionsRootOf(request))
    const child = this.ctx.subprocess.spawn({
      argv: [...launch.argv, 'app-server', ...mcpArgv],
      cwd: request.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: this.config.disposeGraceMs,
      env: launch.env,
      signal: request.signal,
    })
    const protocol = new CodexAppServerProtocol(
      child.stdout as NonNullable<SubprocessHandle['stdout']>,
      child.stdin as NonNullable<SubprocessHandle['stdin']>,
      {
        clientVersion: launch.clientVersion,
        locale: resolveApprovalLocale(this.ctx),
        cwd: request.cwd,
        mode: request.mode,
        ...(request.allowSubagents === undefined ? {} : { allowSubagents: request.allowSubagents }),
        permission: request.permission,
        interaction: request.interaction,
        signal: request.signal,
        emit: request.emit,
        ...(instructions === undefined ? {} : { developerInstructions: instructions }),
        ...(request.onMessage === undefined ? {} : { onMessage: request.onMessage }),
        ...(request.onInstructions === undefined ? {} : {
          onDeveloperInstructions: (text: string) => request.onInstructions?.('system', text),
          onPromptAccepted: () => {
            for (const text of request.promptInstructions ?? []) request.onInstructions?.('prefix', text)
          },
        }),
        ...((request.model ?? this.config.model) === undefined ? {} : { model: request.model ?? this.config.model }),
        ...((request.effort ?? this.config.effort) === undefined ? {} : { effort: request.effort ?? this.config.effort }),
        binding,
        stallMs: this.config.stallMs,
        streamAttempts: this.config.streamAttempts,
        // The lost connection's own record of what it published, so the
        // catch-up read repeats nothing DSH already shows.
        delivered: lost.deliveredKeys(),
        ...(mcpArgv.some(flag => flag.includes('mcp_servers.dsh.')) ? { mcpServers: ['dsh'] } : {}),
      },
      lost.usage,
    )
    const live: LiveTurn = { protocol, child }
    this.live.add(live)
    try {
      await protocol.initialize()
      const followed = await protocol.follow(lost.activeTurnId(), {
        pollMs: this.config.recoverPollMs,
        deadlineMs: this.config.recoverDeadlineMs,
      })
      if (followed.status === 'unknown') throw cause
      if (followed.status === 'failed') {
        throw nativeHarnessError(`federated-harness: the Codex turn ${followed.turnId ?? 'unknown'} failed while reconnecting`, followed.error)
      }
      return {
        status: followed.status === 'interrupted' ? 'interrupted' : 'completed',
        binding: {
          nativeSessionId: binding.nativeSessionId,
          ...(followed.turnId === undefined ? {} : { turnId: followed.turnId }),
          cursor: binding.cursor,
          updatedAt: new Date().toISOString(),
          ...(binding.model === undefined ? {} : { model: binding.model }),
          ...(binding.transcriptPath === undefined ? {} : { transcriptPath: binding.transcriptPath }),
        },
      }
    } finally {
      this.live.delete(live)
      await stopAppServer(protocol, child)
    }
  }

  /**
   * Run the turn through the client that already owns this thread. Codex
   * refuses a second writer for one thread, but the desktop app's local IPC
   * router lets another client ask the owner to run the turn and the
   * app-server keeps serving that turn's record, which this path follows.
   * @param request - The routed turn, including the retained thread binding.
   * @param protocol - Connected app-server client, used read-only here.
   * @param cause - The failure that made the managed resume impossible.
   * @returns The turn result, or undefined when no owner could take it.
   */
  private async runOwnedTurn(
    request: HarnessTurnRequest,
    protocol: CodexAppServerProtocol,
    cause: unknown,
  ): Promise<HarnessTurnResult | undefined> {
    const threadId = request.binding?.nativeSessionId
    if (request.allowSubagents !== undefined || this.config.attachedOwner === false || threadId === undefined || !isActiveWriterConflict(cause)) {
      return undefined
    }
    request.emit({ type: 'native-context', threadId, state: 'unknown' })
    const socketPath = codexIpcSocketPath(this.config.home)
    if (!existsSync(socketPath)) return undefined
    let ipc: CodexIpcClient
    try {
      ipc = await CodexIpcClient.open(socketPath)
    } catch (error: unknown) {
      this.ctx.logger.debug(
        'federated-harness: Codex IPC router unusable at %s: %s',
        socketPath,
        error instanceof Error ? error.message : String(error),
      )
      return undefined
    }
    const model = request.model ?? this.config.model
    const effort = request.effort ?? this.config.effort
    try {
      request.steering(async (message) => {
        await steerOwnedTurn(ipc, {
          threadId,
          text: message.text,
          input: await protocol.turnInput(message.text, message.images),
          cwd: request.cwd,
        })
        request.onMessage?.([message.text], message.images)
      })
      let outcome: Awaited<ReturnType<typeof runOwnedTurn>>
      try {
        outcome = await runOwnedTurn({
          threadId,
          text: request.prompt,
          input: await protocol.turnInput(request.prompt, request.images, request.structuredHandoff?.userText),
          cwd: request.cwd,
          ...(model === undefined ? {} : { model }),
          ...(effort === undefined ? {} : { effort }),
          signal: request.signal,
          emit: request.emit,
          ipc,
          onPromptAccepted: () => {
            request.onMessage?.([request.prompt], request.images)
            for (const text of request.promptInstructions ?? []) request.onInstructions?.('prefix', text)
          },
          readTurns: (id, limit) => protocol.readTurns(id, limit),
        })
      } catch (error: unknown) {
        // Keep the actionable guidance and add what the attached attempt hit.
        throw new Error(
          `${describeStartFailure(cause, request.binding).message} `
          + `Attached attempt failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (outcome.status === 'failed') {
        throw new Error(
          `federated-harness: the Codex client that owns this thread reported turn ${outcome.turnId ?? 'unknown'} as failed`,
        )
      }
      return {
        status: outcome.status === 'interrupted' ? 'interrupted' : 'completed',
        binding: {
          nativeSessionId: threadId,
          cursor: (request.binding?.cursor ?? 0) + 1,
          updatedAt: new Date().toISOString(),
          ...(request.binding?.model === undefined ? {} : { model: request.binding.model }),
          ...(request.binding?.transcriptPath === undefined ? {} : { transcriptPath: request.binding.transcriptPath }),
        },
      }
    } finally {
      ipc.close()
    }
  }
}
