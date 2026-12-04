/** Shared ACP turn driver; product launch details are supplied by the Host profile. */
import { nativeTodos } from '../native-tasks.ts'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { Buffer } from 'node:buffer'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { HarnessModelInfo, HarnessProvider, HarnessProviderInfo, HarnessReasoningEffort, HarnessRuntimeDetails, HarnessSteerMessage, HarnessTurnImage, HarnessTurnRequest, HarnessTurnResult, RemoteMcpInjection } from '../contracts.ts'
import type { AcpHarnessId } from '../harness-ids.ts'
import { NativeQuotaCache, grokQuota, type NativeQuota, type QuotaValues, type NativeQuotaSlot } from '../native-quota.ts'
import { AcpConnection, AcpRequestError, acpObject } from './acp-connection.ts'
import { askAcpForm } from './acp-elicitation.ts'
import { prepareAcpRules } from './acp-instructions.ts'
import { openAcpMcpHttp } from './acp-mcp-http.ts'
import { resolveHostExecutable } from './codex-launch.ts'
import { resolveCursorLaunch, type CursorLaunch } from './cursor-launch.ts'
import { readCursorCliQuota } from './cursor-quota.ts'
import { readStandaloneCliQuota } from './quota-cli.ts'
import { acpToolDisplay, acpToolReady, mergeAcpTool, type AcpToolState } from './acp-tools.ts'

const require = createRequire(import.meta.url)
const pluginManifest = z.object({ version: z.string().min(1) })

/** Resolved deployment settings for a native ACP agent. */
export interface AcpProviderConfig {
  readonly binaryPath?: string
  readonly model?: string
  readonly models: readonly HarnessModelInfo[]
  readonly env: Readonly<Record<string, string>>
  readonly startupTimeoutMs: number
  /** How long an ACP prompt may take to settle after an interjection requests its cancellation. */
  readonly steerCancelTimeoutMs: number
  /** Cursor TUI settling time before requesting the built-in usage completion. */
  readonly quotaWarmupMs: number
  readonly disposeGraceMs: number
}

/** Product information and its official stdio launcher. */
export interface AcpProduct {
  readonly id: AcpHarnessId
  readonly name: string
  readonly command: string
  readonly argv: readonly string[]
}

/** GitHub Copilot CLI in local ACP mode (no TCP listener). */
export const COPILOT_ACP: AcpProduct = { id: 'copilot', name: 'GitHub Copilot', command: 'copilot', argv: ['--acp', '--stdio'] }

/** OpenCode's local ACP launcher, not the shared HTTP service. */
export const OPENCODE_ACP: AcpProduct = { id: 'opencode', name: 'OpenCode', command: 'opencode', argv: ['acp'] }

/** Google Antigravity CLI's native ACP server. */
export const ANTIGRAVITY_ACP: AcpProduct = { id: 'antigravity', name: 'Antigravity', command: 'agy', argv: ['acp'] }

/** Cursor CLI's native ACP server. Use binaryPath for an alternate executable name. */
export const CURSOR_ACP: AcpProduct = { id: 'cursor', name: 'Cursor', command: 'agent', argv: ['acp'] }

/** Grok Build's native ACP server, without background update checks in the child. */
export const GROK_ACP: AcpProduct = { id: 'grok', name: 'Grok CLI', command: 'grok', argv: ['--no-auto-update', 'agent', 'stdio'] }

/** Metadata for the selector without starting the CLI. */
export function acpProviderInfo(product: AcpProduct, config: AcpProviderConfig): HarnessProviderInfo {
  return {
    id: product.id, name: product.name, transport: 'managed-cli', models: config.model === undefined || config.models.some(item => item.id === config.model)
      ? config.models : [...config.models, { id: config.model, name: config.model }],
    ...(config.model === undefined ? {} : { defaultModel: config.model }),
    capabilities: [
      { id: 'native-session', availability: 'conditional', detail: 'Resumes only when ACP session/load or session/resume is advertised.' },
      { id: 'mid-turn-steering', availability: 'conditional', detail: 'An interjection cancels the active ACP prompt and continues in the same session after it settles.' },
      { id: 'permissions', availability: 'conditional', detail: 'Native tools use the Harness permission policy. DSH handles requests the Harness sends; it does not sandbox the ACP process.' },
      { id: 'plan', availability: 'unavailable', detail: 'DSH plan-mode enforcement is not provided by this adapter.' },
    ],
  }
}

const cancelled = { outcome: { outcome: 'cancelled' } } as const
const stopReasons = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'])

interface AcpPrompt {
  readonly interactionSignal: AbortSignal
  cancel(forSteering: boolean): void
}

interface QueuedSteer {
  readonly message: HarnessSteerMessage
  accept(): void
  reject(error: Error): void
}

function mcpEntry(name: string, launch: RemoteMcpInjection) {
  return { name, command: launch.command, args: launch.args, env: Object.entries(launch.env ?? {}).map(([name, value]) => ({ name, value })) }
}

function contentText(value: unknown): string {
  const content = acpObject(value)
  return content?.type === 'text' && typeof content.text === 'string' ? content.text : ''
}

export async function initializeAcp(connection: AcpConnection, signal: AbortSignal, cursorParameters = false, formElicitation = false): Promise<Record<string, unknown>> {
  const initialized = acpObject(await connection.request('initialize', {
    protocolVersion: 1, clientCapabilities: {
      ...(cursorParameters ? { _meta: { parameterizedModelPicker: true } } : {}),
      ...(formElicitation ? { elicitation: { form: {} } } : {}),
    },
    clientInfo: { name: 'dsh-harness-together', version: pluginManifest.parse(require('dsh-harness-together/package.json')).version },
  }, signal))
  if (initialized?.protocolVersion !== 1) throw new Error('Unsupported ACP protocol version')
  return initialized
}

function configOption(opened: Record<string, unknown> | undefined, category: string) {
  if (!Array.isArray(opened?.configOptions)) return undefined
  return opened.configOptions.map(acpObject).find(option => option?.category === category && typeof option.id === 'string')
}

function reasoningOption(product: AcpHarnessId, opened: Record<string, unknown> | undefined) {
  if (product === 'cursor' && Array.isArray(opened?.configOptions)) {
    const options = opened.configOptions.map(acpObject).filter(option =>
      option?.category === 'thought_level' && typeof option.id === 'string')
    const effort = options.find(option => thoughtLevels(option).some(level => level.id !== 'true' && level.id !== 'false'))
    if (effort !== undefined) return effort
  }
  return configOption(opened, 'thought_level')
}

function optionValues(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    const options = acpObject(item)?.options
    return Array.isArray(options) ? options : [item]
  })
}

async function selectAntigravityApprovalMode(
  connection: AcpConnection,
  sessionId: string,
  opened: Record<string, unknown> | undefined,
  configured: Record<string, unknown> | undefined,
  signal: AbortSignal,
): Promise<void> {
  // Keep Auto in the DSH answerer, not in Antigravity: native Auto can approve actions before ACP sees them.
  const mode = configOption(configured, 'mode') ?? configOption(opened, 'mode')
  if (mode !== undefined) {
    if (mode.currentValue === 'default') return
    if (mode.type !== 'select' || !optionValues(mode.options).some(option => acpObject(option)?.value === 'default')) {
      throw new Error('Antigravity did not offer its Default approval mode for this session.')
    }
    const response = acpObject(await connection.request('session/set_config_option', {
      sessionId, configId: mode.id, value: 'default',
    }, signal))
    const applied = configOption(response, 'mode')?.currentValue
    if (applied !== undefined && applied !== 'default') throw new Error('Antigravity did not enter its Default approval mode.')
    return
  }
  const legacy = acpObject(configured?.modes) ?? acpObject(opened?.modes)
  if (legacy === undefined || legacy.currentModeId === 'default') return
  if (!Array.isArray(legacy.availableModes) || !legacy.availableModes.some(option => acpObject(option)?.id === 'default')) {
    throw new Error('Antigravity did not offer its Default approval mode for this session.')
  }
  await connection.request('session/set_mode', { sessionId, modeId: 'default' }, signal)
}

function thoughtLevels(option: Record<string, unknown> | undefined): readonly HarnessReasoningEffort[] {
  if (option?.type !== 'select') return []
  const rows = new Map<string, HarnessReasoningEffort>()
  for (const value of optionValues(option.options)) {
    const entry = acpObject(value)
    if (typeof entry?.value !== 'string' || !/^\S+$/u.test(entry.value) || rows.has(entry.value)) continue
    rows.set(entry.value, { id: entry.value, name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : entry.value })
  }
  const levels = [...rows.values()]
  return levels.every(level => effortOrder.includes(level.id))
    ? levels.sort((left, right) => effortOrder.indexOf(left.id) - effortOrder.indexOf(right.id))
    : levels
}

const effortOrder: readonly string[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']

function catalogFromSession(product: AcpHarnessId, opened: Record<string, unknown> | undefined): readonly HarnessModelInfo[] {
  const models = new Map<string, HarnessModelInfo>()
  const add = (values: unknown, to: Map<string, HarnessModelInfo>) => {
    if (!Array.isArray(values)) return
    for (const value of values) {
      const entry = acpObject(value)
      if (entry === undefined) continue
      const id = typeof entry.value === 'string' ? entry.value : entry.modelId
      if (typeof id !== 'string' || id.trim() === '') continue
      to.set(id, { id, name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : id,
        ...(typeof entry.description === 'string' ? { description: entry.description } : {}) })
    }
  }
  const legacy = acpObject(opened?.models)
  const legacyRows = new Map<string, HarnessModelInfo>()
  add(legacy?.availableModels, legacyRows)
  // The model picker options carry native display order. Legacy rows supplement
  // them without shifting modern rows that also have a legacy ID.
  if (Array.isArray(opened?.configOptions)) for (const value of opened.configOptions) {
    const option = acpObject(value)
    if (option?.category === 'model') add(optionValues(option.options), models)
  }
  for (const [id, row] of legacyRows) if (!models.has(id)) models.set(id, row)
  const modelOption = configOption(opened, 'model')
  const modernIds = new Set(optionValues(modelOption?.options).map(value => acpObject(value)?.value))
  const redundant = new Set<string>()
  const current = modelOption?.currentValue ?? legacy?.currentModelId
  const thought = reasoningOption(product, opened)
  const levels = thoughtLevels(thought)
  for (const [id, model] of models) {
    const variants = product === 'antigravity' && modernIds.has(id)
      ? effortOrder.filter(level => legacyRows.has(`${id}-${level}`) && !modernIds.has(`${id}-${level}`)) : []
    const modelLevels = id === current && levels.length > 0 ? levels
      : variants.length > 1 ? variants.map(level => ({ id: level, name: level })) : []
    if (modelLevels.length > 0) {
      const currentLevel = thought?.currentValue
      const aliases = modelLevels.flatMap(level => {
        if (!variants.includes(level.id)) return []
        const alias = `${id}-${level.id}`
        redundant.add(alias)
        return [{ id: alias, effort: level.id }]
      })
      models.set(id, { ...model, reasoningEfforts: modelLevels,
        ...(aliases.length === 0 ? {} : { reasoningModelAliases: aliases }),
        ...(id === current && typeof currentLevel === 'string' && modelLevels.some(level => level.id === currentLevel)
          ? { defaultReasoningEffort: currentLevel } : {}) })
    } else if (product === 'cursor') {
      const parameters = /\[([^\[\]]*)\]$/u.exec(id)?.[1]?.split(',') ?? []
      const effort = parameters.map(parameter => /^(?:reasoning_effort|effort|reasoning)=([a-z]+)$/u.exec(parameter)?.[1])
        .find(level => level !== undefined)
      if (effort !== undefined) models.set(id, { ...model, defaultReasoningEffort: effort })
    }
  }
  return [...models.values()].filter(model => !redundant.has(model.id))
}

function cursorCatalog(payload: unknown): readonly HarnessModelInfo[] {
  const rows = acpObject(payload)?.models
  if (!Array.isArray(rows)) throw new Error('Cursor ACP did not return its model catalog')
  return rows.flatMap(value => {
    const row = acpObject(value)
    if (typeof row?.value !== 'string' || !/^\S+$/u.test(row.value)) return []
    return catalogFromSession('cursor', { configOptions: [
      { id: 'model', category: 'model', currentValue: row.value, options: [row] },
      ...(Array.isArray(row.configOptions) ? row.configOptions : []),
    ] })
  })
}

/** Managed ACP adapter for ordinary DSH turns. */
export class AcpManagedProvider implements HarnessProvider {
  readonly info: HarnessProviderInfo
  private readonly active = new Map<string, { child: SubprocessHandle; connection?: AcpConnection }>()
  private disposed = false
  private readonly catalogLifetime = new AbortController()
  private catalogProbe: Promise<readonly HarnessModelInfo[]> | undefined
  private readonly quota = new NativeQuotaCache()
  private quotaWork: Promise<void> | undefined

  constructor(private readonly ctx: Context, private readonly product: AcpProduct, private readonly config: AcpProviderConfig,
    private readonly managedPath?: () => Promise<string | undefined>) {
    this.info = acpProviderInfo(product, config)
  }

  /** @returns Models advertised by the CLI before any prompt is sent. */
  async listModels(): Promise<readonly HarnessModelInfo[]> {
    this.catalogLifetime.signal.throwIfAborted()
    if (this.catalogProbe !== undefined) return this.catalogProbe
    const pending = this.probeModels()
    this.catalogProbe = pending
    try { return await pending }
    finally { this.catalogProbe = undefined }
  }

  /** @returns The latest account quota read; this never starts a process. */
  readQuota(): Promise<NativeQuota> {
    const id = this.product.id
    return id === 'cursor' || id === 'grok' || id === 'copilot' || id === 'antigravity' || id === 'opencode'
      ? this.quota.read() : Promise.resolve({ status: 'unsupported' })
  }

  /** @param slot - Durable storage for this Harness's last quota result. */
  persistQuota(slot: NativeQuotaSlot): void {
    this.quota.persist(slot)
  }

  private startQuota(work: () => Promise<QuotaValues>, signal: AbortSignal, release?: () => Promise<void>): boolean {
    if (this.quotaWork !== undefined || signal.aborted) return false
    // The cache settles on timeout; keep the native operation owned until its teardown finishes.
    const operation = Promise.resolve().then(() => {
      signal.throwIfAborted()
      return work()
    })
    void this.quota.collect(() => operation, signal)
    this.quotaWork = operation.catch(() => { /* The cache reports an unavailable result. */ })
      .then(release).catch(() => { /* Quota teardown must not fail the model catalog. */ })
      .finally(() => { this.quotaWork = undefined })
    return true
  }

  private async resolveLaunch(): Promise<CursorLaunch> {
    const configured = this.config.binaryPath
    const managed = configured === undefined ? await this.managedPath?.() : undefined
    let launch: CursorLaunch
    if (this.product.id === 'cursor') launch = await resolveCursorLaunch(configured ?? managed, this.config.env)
    else {
      const executable = await resolveHostExecutable(this.product.command, configured ?? managed, this.config.env)
      launch = { ...executable, argv: [executable.executable], env: this.config.env }
    }
    return managed === undefined ? launch : { ...launch, source: 'managed' }
  }

  private async probeModels(): Promise<readonly HarnessModelInfo[]> {
    const signal = AbortSignal.any([this.catalogLifetime.signal, AbortSignal.timeout(this.config.startupTimeoutMs)])
    const launch = await this.resolveLaunch()
    signal.throwIfAborted()
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-acp-models-'))
    let child: SubprocessHandle | undefined
    let connection: AcpConnection | undefined
    let quotaOwnsProbe = false
    const close = async () => {
      connection?.close()
      try {
        if (child !== undefined) { child.terminate(); await child.waitForExit() }
      } finally { await rm(cwd, { recursive: true, force: true }) }
    }
    try {
      signal.throwIfAborted()
      child = this.ctx.subprocess.spawn({
        argv: [...launch.argv, ...this.product.argv], cwd, env: launch.env,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 4096 } }, graceMs: this.config.disposeGraceMs,
      })
      if (child.stdin === undefined || child.stdout === undefined) throw new Error('ACP subprocess did not expose stdio')
      connection = new AcpConnection(child.stdin, child.stdout, async (method, _params, isRequest) => {
        if (!isRequest) return undefined
        if (method === 'session/request_permission') return cancelled
        throw new Error('ACP model discovery does not provide host capabilities')
      })
      void child.done.then(() => connection?.close(new LlmError('ACP process exited', 'FEDERATED_HARNESS_PROCESS_EXIT')), () => connection?.close(new LlmError('ACP process failed', 'FEDERATED_HARNESS_PROCESS_EXIT')))
      await initializeAcp(connection, signal, this.product.id === 'cursor')
      if (this.product.id === 'cursor') {
        const quotaSignal = AbortSignal.any([this.catalogLifetime.signal, AbortSignal.timeout(this.config.startupTimeoutMs)])
        this.startQuota(() => readCursorCliQuota(this.ctx, launch.argv, { ...this.config, env: launch.env }, quotaSignal), quotaSignal)
        try {
          return cursorCatalog(await connection.request('cursor/list_available_models', {}, signal))
        } catch (error: unknown) {
          if (!(error instanceof AcpRequestError) || error.code !== -32601) throw error
        }
      }
      const opened = acpObject(await connection.request('session/new', { cwd, mcpServers: [] }, signal))
      if (typeof opened?.sessionId !== 'string' || opened.sessionId.length === 0) throw new Error('ACP did not return a session ID')
      const id = this.product.id
      const models = catalogFromSession(id, opened)
      if (id === 'grok') {
        const cli = connection
        quotaOwnsProbe = this.startQuota(async () => grokQuota(await cli.request('_x.ai/billing', {}, signal)), signal, close)
      } else if (id === 'copilot' || id === 'antigravity' || id === 'opencode') {
        const quotaSignal = AbortSignal.any([this.catalogLifetime.signal, AbortSignal.timeout(this.config.startupTimeoutMs)])
        this.startQuota(() => readStandaloneCliQuota(this.ctx, id, launch.executable, this.config, quotaSignal), quotaSignal)
      }
      return models
    } finally {
      if (!quotaOwnsProbe) await close()
    }
  }

  /** Describe the resolved executable without creating or authenticating a native session. */
  async inspectRuntime(probe: boolean): Promise<HarnessRuntimeDetails> {
    let launch: CursorLaunch
    try { launch = await this.resolveLaunch() }
    catch { return { status: 'unavailable' } }
    const { executable, source } = launch
    if (!probe) return { executable, source, status: 'resolved' }
    let child: SubprocessHandle | undefined
    try {
      const signal = AbortSignal.timeout(this.config.startupTimeoutMs)
      child = this.ctx.subprocess.spawn({
        argv: [...launch.argv, '--version'], cwd: process.cwd(), env: launch.env,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
        graceMs: this.config.disposeGraceMs, signal,
      })
      const outcome = await child.done
      signal.throwIfAborted()
      const text = child.collected.stdout?.readFrom(0).text ?? ''
      // OpenCode prefixes its version with v; Copilot ends its version sentence with a period.
      const version = /\bv?(\d+\.\d+\.\d+(?:-[a-z0-9-]+(?:\.[a-z0-9-]+)*)?(?:\+[a-z0-9-]+(?:\.[a-z0-9-]+)*)?)(?=\.?(?:\s|$))/iu.exec(text)?.[1]
      return outcome.exitCode === 0 && version !== undefined ? { executable, source, status: 'verified', version } : { executable, source, status: 'probe-failed' }
    } catch {
      return { executable, source, status: 'probe-failed' }
    } finally {
      if (child !== undefined) { child.terminate(); await child.waitForExit() }
    }
  }

  /** Execute one prompt on a new ACP connection; load the existing native session when bound. */
  async runTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    if (request.permission.sandbox === 'read-only') {
      throw new Error(`${this.product.name} uses native tool permissions and cannot enforce DSH read-only mode. Use a Harness that supports DSH read-only restrictions.`)
    }
    if (request.permission.approval !== 'ask') {
      throw new Error(`${this.product.name} requires a DSH preset that can answer native permission requests. Choose interactive or automatic approval.`)
    }
    if (request.mode !== 'default' || request.replacesRange !== undefined
      || request.replacesTurnId !== undefined || request.replacesPromptUuid !== undefined || request.rewindToUuid !== undefined) {
      throw new Error(`${this.product.name} ACP does not support DSH plan mode or editing prior native turns.`)
    }
    const key = String(request.dshSessionId)
    if (this.disposed || this.active.has(key)) throw new Error('ACP session is unavailable or already running')
    request.signal.throwIfAborted()
    const launch = await this.resolveLaunch()
    request.signal.throwIfAborted()
    const systemParts = [request.unifiedPrompt, request.customSystemPrompt]
      .filter((text): text is string => text !== undefined && text.trim() !== '')
    const nativeRules = await prepareAcpRules(this.product.id, systemParts, launch.env)
    let child: SubprocessHandle
    try {
      request.signal.throwIfAborted()
      if (this.disposed || this.active.has(key)) throw new Error('ACP session is unavailable or already running')
      child = this.ctx.subprocess.spawn({
        argv: nativeRules?.afterCommand === true
          ? [...launch.argv, ...this.product.argv, ...nativeRules.flags]
          : [...launch.argv, ...(nativeRules?.flags ?? []), ...this.product.argv],
        cwd: request.cwd, env: nativeRules?.env ?? launch.env,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 4096 } }, graceMs: this.config.disposeGraceMs,
      })
    } catch (error) {
      await nativeRules?.close()
      throw error
    }
    const active: { child: SubprocessHandle; connection?: AcpConnection } = { child }
    this.active.set(key, active)
    void child.done.then(() => active.connection?.close(new LlmError('ACP process exited', 'FEDERATED_HARNESS_PROCESS_EXIT')), () => active.connection?.close(new LlmError('ACP process failed', 'FEDERATED_HARNESS_PROCESS_EXIT')))
    let sessionId: string | undefined
    let activePrompt: AcpPrompt | undefined
    let promptAccepted: Promise<void> | undefined
    const pendingSteers: QueuedSteer[] = []
    const approvalLifetime = new AbortController()
    const httpBridges: Awaited<ReturnType<typeof openAcpMcpHttp>>[] = []
    const approvalSignal = AbortSignal.any([request.signal, approvalLifetime.signal])
    const cancel = () => {
      try { activePrompt?.cancel(false) }
      catch { /* Termination in finally still stops the child when the pipe is closed. */ }
    }
    request.signal.addEventListener('abort', cancel, { once: true })
    try {
      if (child.stdin === undefined || child.stdout === undefined) throw new Error('ACP subprocess did not expose stdio')
      // Calls are shown once their input is known; some agents send it in a later update.
      const tools = new Map<string, { state: AcpToolState; started: boolean; done: boolean }>()
      const showTool = (id: string, update: Record<string, unknown>, force: boolean): void => {
        const known = tools.get(id) ?? { state: {}, started: false, done: false }
        known.state = mergeAcpTool(known.state, update)
        tools.set(id, known)
        if (known.started || !(force || acpToolReady(known.state))) return
        known.started = true
        flush('commentary')
        const display = acpToolDisplay(known.state, request.cwd)
        request.emit({ type: 'tool-started', id, name: display.name, arguments: display.arguments })
      }
      let ordinal = 0
      let formOrdinal = 0
      let text = ''
      let thought = ''
      const turnPrefix = `acp:${(request.binding?.cursor ?? 0) + 1}`
      let prefix = turnPrefix
      const flush = (phase: 'commentary' | 'final') => {
        if (text === '' && thought === '') return
        request.emit({ type: 'assistant', id: `${prefix}:${ordinal}`, phase, content: [
          ...(thought === '' ? [] : [{ type: 'reasoning' as const, text: thought }]),
          ...(text === '' ? [] : [{ type: 'text' as const, text }]),
        ] })
        text = ''; thought = ''; ordinal += 1
      }
      const confirmPromptAccepted = (): Promise<void> => {
        promptAccepted ??= request.onPromptAccepted?.({ ...binding, cursor: binding.cursor + 1 }) ?? Promise.resolve()
        return promptAccepted
      }
      const connection = new AcpConnection(child.stdin, child.stdout, async (method, params, isRequest) => {
        const frame = acpObject(params)
        const interactionSignal = activePrompt?.interactionSignal
        if (isRequest && method === 'session/request_permission') {
          if (interactionSignal === undefined || frame?.sessionId !== sessionId || interactionSignal.aborted || !Array.isArray(frame?.options)) return cancelled
          const call = acpObject(frame.toolCall)
          const allow = frame.options.map(acpObject).find(option => option?.kind === 'allow_once' && typeof option.optionId === 'string')
          const reject = frame.options.map(acpObject).find(option => option?.kind === 'reject_once' && typeof option.optionId === 'string')
          if (typeof call?.toolCallId !== 'string') return cancelled
          await confirmPromptAccepted()
          if (allow === undefined) return cancelled
          // The approval attaches to a visible call.
          const callId = `${prefix}:${call.toolCallId}`
          showTool(callId, call, true)
          const state = tools.get(callId)!.state
          const display = acpToolDisplay(state, request.cwd)
          // ACP cannot remove a product's own subagent tool, so a member that
          // may not delegate refuses the launch when the product asks for it.
          if (request.allowSubagents === false && display.name === 'subagent_task') {
            this.ctx.logger?.info('federated-harness: %s member subagent launch refused by the delegation policy', this.product.name)
            return reject === undefined ? cancelled : { outcome: { outcome: 'selected', optionId: reject.optionId } }
          }
          try {
            const approved = await request.interaction.approve({
              nativeCallId: callId, toolName: typeof call.title === 'string' ? call.title : 'ACP tool',
              arguments: state.rawInput ?? display.arguments, signal: interactionSignal,
            })
            const chosen = approved ? allow : reject
            return interactionSignal.aborted || chosen === undefined ? cancelled : { outcome: { outcome: 'selected', optionId: chosen.optionId } }
          } catch (error) {
            if (interactionSignal.aborted) return cancelled
            throw error
          }
        }
        if (isRequest && method === 'elicitation/create' && this.product.id === 'opencode') {
          if (interactionSignal === undefined || frame === undefined || frame.sessionId !== sessionId || frame.requestId != null || interactionSignal.aborted) return { action: 'cancel' }
          await confirmPromptAccepted()
          try { return await askAcpForm(frame, `${prefix}:form:${++formOrdinal}`, request.interaction.ask, interactionSignal) }
          catch (error) {
            if (interactionSignal.aborted) return { action: 'cancel' }
            this.ctx.logger?.warn('federated-harness: ACP form could not be shown: %s', error instanceof Error ? error.name : 'unknown')
            return { action: 'decline' }
          }
        }
        if (isRequest) throw new Error('Unsupported ACP client method')
        if (method !== 'session/update' || activePrompt === undefined || frame?.sessionId !== sessionId) return
        const update = acpObject(frame?.update)
        const kind = update?.sessionUpdate
        if (kind === 'plan') {
          const todos = nativeTodos(update?.entries)
          if (todos !== undefined) {
            await confirmPromptAccepted()
            request.emit({ type: 'tasks', todos })
          }
        } else if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
          const delta = contentText(update?.content)
          if (delta === '') return
          await confirmPromptAccepted()
          const reasoning = kind === 'agent_thought_chunk'
          if (reasoning) thought += delta
          else text += delta
          request.emit({ type: 'assistant-delta', id: `${prefix}:${ordinal}`, text: delta, ...(reasoning ? { channel: 'reasoning' as const } : {}) })
        } else if ((kind === 'tool_call' || kind === 'tool_call_update') && typeof update?.toolCallId === 'string') {
          await confirmPromptAccepted()
          const id = `${prefix}:${update.toolCallId}`
          const settled = update.status === 'completed' || update.status === 'failed'
          showTool(id, update, settled)
          const known = tools.get(id)!
          if (!known.done && settled) {
            known.done = true
            const blocks = Array.isArray(update.content) ? update.content.map(item => contentText(acpObject(item)?.content)).filter(Boolean) : []
            const output = blocks.join('\n') || (typeof update.rawOutput === 'string' ? update.rawOutput : '')
            request.emit({ type: 'tool-completed', id, output, isError: update.status === 'failed' })
          }
        }
      })
      active.connection = connection
      const startup = AbortSignal.any([request.signal, AbortSignal.timeout(this.config.startupTimeoutMs)])
      const model = request.model ?? this.config.model
      // Existing variant IDs still require Cursor's original variant mode.
      const cursorParameters = this.product.id === 'cursor' && !/\[[^\[\]]*\]$/u.test(model ?? '')
      const initialized = await initializeAcp(connection, startup, cursorParameters, this.product.id === 'opencode')
      const capabilities = acpObject(initialized.agentCapabilities)
      const supportsImages = acpObject(capabilities?.promptCapabilities)?.image === true
      if (request.images.length > 0 && !supportsImages) {
        throw new Error(`${this.product.name} did not advertise ACP image support`)
      }
      const mcpServers = []
      for (const [name, launch] of [['dsh-federated', request.federatedMcp], ['dsh-remote', request.remoteMcp]] as const) {
        if (launch === undefined) continue
        if (this.product.id !== 'copilot') {
          mcpServers.push(mcpEntry(name, launch))
          continue
        }
        if (acpObject(capabilities?.mcpCapabilities)?.http !== true) {
          throw new Error('GitHub Copilot did not advertise ACP HTTP MCP support for DSH tools.')
        }
        const bridge = await openAcpMcpHttp(this.ctx, name, launch, request.cwd, approvalSignal, this.config.disposeGraceMs)
        httpBridges.push(bridge)
        mcpServers.push(bridge.entry)
      }
      const sessionCapabilities = acpObject(capabilities?.sessionCapabilities)
      const systemBlocks = nativeRules === undefined ? systemParts.map(text => ({ type: 'text', text })) : []
      const nativeSystemPrompt = acpObject(sessionCapabilities?.systemPrompt) !== undefined && systemBlocks.length > 0
      const sessionParams = { cwd: request.cwd, mcpServers,
        ...(nativeSystemPrompt ? { systemPrompt: { mode: 'append', content: systemBlocks } } : {}),
      }
      let opened: Record<string, unknown> | undefined
      if (request.binding === undefined) {
        opened = acpObject(await connection.request('session/new', sessionParams, startup))
        if (typeof opened?.sessionId !== 'string' || opened.sessionId.length === 0) throw new Error('ACP did not return a session ID')
        sessionId = opened.sessionId
      } else {
        const method = capabilities?.loadSession === true ? 'session/load'
          : acpObject(sessionCapabilities?.resume) !== undefined ? 'session/resume' : undefined
        if (method === undefined) throw new Error(`${this.product.name} did not advertise ACP session/load or session/resume; the existing thread was not replaced`)
        sessionId = request.binding.nativeSessionId
        opened = acpObject(await connection.request(method, { sessionId, ...sessionParams }, startup))
      }
      if (nativeRules !== undefined) request.onInstructions?.('rules', nativeRules.text)
      if (nativeSystemPrompt) for (const { text } of systemBlocks) request.onInstructions?.('system', text)
      const binding = { nativeSessionId: sessionId, cursor: request.binding?.cursor ?? 0, updatedAt: new Date().toISOString(), ...(model === undefined ? {} : { model }) }
      if (request.binding === undefined) {
        if (request.persistBinding !== undefined) await request.persistBinding(binding)
        else request.onBinding?.(binding)
      }
      const sessionOptions = opened
      const modelOption = configOption(opened, 'model')
      let nativeModel = model
      let effort = request.effort
      if (this.product.id === 'antigravity' && model !== undefined && modelOption !== undefined) {
        const variants = optionValues(modelOption.options).map(acpObject)
        const legacy = acpObject(opened?.models)?.availableModels
        if (!variants.some(option => option?.value === model) && Array.isArray(legacy)
          && legacy.some(option => acpObject(option)?.modelId === model)) {
          const alias = variants.find(option => typeof option?.value === 'string'
            && effortOrder.some(level => `${option.value}-${level}` === model))?.value
          if (typeof alias === 'string') {
            nativeModel = alias
            effort ??= model.slice(alias.length + 1)
          }
        }
      }
      if (nativeModel !== undefined && nativeModel !== modelOption?.currentValue) {
        if (modelOption !== undefined) {
          opened = acpObject(await connection.request('session/set_config_option', { sessionId, configId: modelOption.id, value: nativeModel }, startup))
        } else {
          opened = acpObject(await connection.request('session/set_model', { sessionId, modelId: nativeModel }, startup))
        }
      }
      if (this.product.id === 'cursor' && !cursorParameters) effort = undefined
      if (effort !== undefined) {
        const option = reasoningOption(this.product.id, opened)
        if (option === undefined || !thoughtLevels(option).some(level => level.id === effort)) {
          throw new Error(`${this.product.name} did not advertise reasoning effort ${effort} for the selected model.`)
        }
        if (this.product.id === 'cursor' && Array.isArray(opened?.configOptions)) {
          const thinking = opened.configOptions.map(acpObject).find(candidate => candidate?.category === 'thought_level'
            && candidate.id === 'thinking' && candidate !== option && thoughtLevels(candidate).some(level => level.id === 'true'))
          if (thinking?.currentValue === 'false') {
            await connection.request('session/set_config_option', { sessionId, configId: thinking.id, value: 'true' }, startup)
          }
        }
        if (option.currentValue !== effort) {
          opened = acpObject(await connection.request('session/set_config_option', { sessionId, configId: option.id, value: effort }, startup)) ?? opened
        }
      }
      if (this.product.id === 'antigravity') {
        await selectAntigravityApprovalMode(connection, sessionId, sessionOptions, opened, startup)
      }
      const turnBlocks = [request.structuredHandoff?.context, request.structuredHandoff?.userText ?? request.prompt]
        .filter((text): text is string => text !== undefined && text !== '')
      request.signal.throwIfAborted()
      const receipt = await request.structuredHandoff?.recordAttempt(sessionId)
      const runPrompt = async (blocks: readonly string[], images: readonly HarnessTurnImage[], onSubmitted?: () => void) => {
        const interactions = new AbortController()
        let cancelSent = false
        let timer: ReturnType<typeof setTimeout> | undefined
        activePrompt = {
          interactionSignal: AbortSignal.any([approvalSignal, interactions.signal]),
          cancel: forSteering => {
            if (cancelSent) return
            connection.notify('session/cancel', { sessionId })
            cancelSent = true
            interactions.abort()
            if (forSteering) timer = setTimeout(() => connection.close(
              new Error(`${this.product.name} did not finish stopping its ACP prompt; the interjection was not sent.`),
            ), this.config.steerCancelTimeoutMs)
          },
        }
        try {
          const response = acpObject(await connection.request('session/prompt', { sessionId, prompt: [
            ...blocks.map(text => ({ type: 'text', text })),
            ...images.map(image => ({ type: 'image', data: Buffer.from(image.data).toString('base64'), mimeType: image.mediaType })),
          ] }, request.signal, () => {
            try { request.onMessage?.(blocks, images) }
            finally { onSubmitted?.() }
          }))
          if (typeof response?.stopReason !== 'string' || !stopReasons.has(response.stopReason)) throw new Error('ACP returned an unknown turn stop reason')
          await confirmPromptAccepted()
          return response.stopReason
        } finally {
          activePrompt = undefined
          clearTimeout(timer)
          interactions.abort()
        }
      }
      request.steering(async message => {
        if (request.signal.aborted || activePrompt === undefined) throw new Error('ACP has no active prompt to steer')
        if (message.images.length > 0 && !supportsImages) throw new Error(`${this.product.name} did not advertise ACP image support`)
        activePrompt.cancel(true)
        const delivery = Promise.withResolvers<void>()
        pendingSteers.push({ message, accept: delivery.resolve, reject: delivery.reject })
        await delivery.promise
      })
      let stopReason = await runPrompt([...(nativeSystemPrompt ? [] : systemBlocks.map(block => block.text)), ...turnBlocks], request.images, () => {
        if (!nativeSystemPrompt) for (const { text } of systemBlocks) request.onInstructions?.('prefix', text)
        if (request.structuredHandoff !== undefined) {
          if (request.structuredHandoff.context) request.onInstructions?.('prefix', request.structuredHandoff.context)
        } else {
          for (const text of request.promptInstructions ?? []) request.onInstructions?.('prefix', text)
        }
      })
      await receipt?.acknowledge(stopReason)
      let redirect = 0
      while (pendingSteers.length > 0) {
        request.signal.throwIfAborted()
        flush('commentary')
        for (const [id, known] of tools) {
          if (known.done) continue
          showTool(id, {}, true)
          request.emit({ type: 'tool-completed', id, output: 'ACP prompt stopped before the tool settled.', isError: true })
        }
        tools.clear()
        request.emit({ type: 'run-settled', phase: 'commentary' })
        prefix = `${turnPrefix}:redirect-${++redirect}`
        const batch = pendingSteers.slice()
        stopReason = await runPrompt(
          batch.map(({ message }) => message.text).filter(text => text !== ''),
          batch.flatMap(({ message }) => message.images),
          () => { for (const queued of pendingSteers.splice(0, batch.length)) queued.accept() },
        )
      }
      flush('final')
      return { binding: { ...binding, cursor: binding.cursor + 1 }, status: stopReason === 'cancelled' ? 'interrupted' : 'completed' }
    } finally {
      try {
        // An abort can race the state write started by a native notification.
        await promptAccepted
      } finally {
        for (const queued of pendingSteers) queued.reject(new Error('ACP ended before the interjection could be sent'))
        request.signal.removeEventListener('abort', cancel)
        approvalLifetime.abort()
        active.connection?.close()
        child.terminate()
        try {
          await Promise.all([
            child.waitForExit().then(async exited => { if (exited) await nativeRules?.close() }),
            ...httpBridges.map(bridge => bridge.close()),
          ])
        } finally { if (this.active.get(key) === active) this.active.delete(key) }
      }
    }
  }

  /** Close all ACP connections and wait for their managed process ranges. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.catalogLifetime.abort(new Error('ACP provider disposed'))
    const active = [...this.active.values()]
    for (const { child, connection } of active) { connection?.close(); child.terminate() }
    await Promise.all([
      ...active.map(({ child }) => child.waitForExit()),
      this.catalogProbe?.catch(() => { /* The catalog caller receives the failure. */ }),
      this.quotaWork,
    ])
  }
}
