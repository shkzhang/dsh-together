/** Shared ACP turn driver; product launch details are supplied by the Host profile. */
import type { NativeCommand } from '../session-commands.ts'
import { AcpCommands } from './acp-commands.ts'
import { nativeTodos } from '../native-tasks.ts'
import { approvalToolError } from '../approval-origin.ts'
import { createLlmError, type FederatedFailureCode } from '../harness-errors.ts'
import { Buffer } from 'node:buffer'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { HarnessBinding, HarnessModelInfo, HarnessProvider, HarnessProviderInfo, HarnessReasoningEffort, HarnessRuntimeDetails, HarnessSteerMessage, HarnessTurnImage, HarnessTurnRequest, HarnessTurnResult, RemoteMcpInjection } from '../contracts.ts'
import type { AcpHarnessId } from '../harness-ids.ts'
import { NativeQuotaCache, grokQuota, type NativeQuota, type QuotaValues, type NativeQuotaSlot } from '../native-quota.ts'
import { isAntigravityDesktop } from '../antigravity-path.ts'
import { AcpConnection, AcpProbeError, AcpRequestError, acpObject } from './acp-connection.ts'
import { askAcpForm } from './acp-elicitation.ts'
import { prepareAcpRules } from './acp-instructions.ts'
import { openAcpMcpHttp } from './acp-mcp-http.ts'
import { kimiLaunchEnv, resolveHostExecutable, WindowsCliWrapper } from './codex-launch.ts'
import { resolveCursorLaunch, type CursorLaunch } from './cursor-launch.ts'
import { readCursorCliQuota } from './cursor-quota.ts'
import { kimiCatalog } from './kimi-catalog.ts'
import { readStandaloneCliQuota } from './quota-cli.ts'
import { acpToolDisplay, acpToolReady, mergeAcpTool, type AcpToolState } from './acp-tools.ts'
import { unwrapFederatedProxyCall } from '../tool-exposure.ts'
import { evaluateWorkspacePermission } from '../workspace-permission.ts'

const require = createRequire(import.meta.url)
const pluginManifest = z.object({ version: z.string().min(1) })

/** Resolved deployment settings for a native ACP agent. */
export interface AcpProviderConfig {
  readonly binaryPath?: string
  readonly model?: string
  readonly models: readonly HarnessModelInfo[]
  readonly env: Readonly<Record<string, string>>
  readonly startupTimeoutMs: number
  /** Maximum wait for an asynchronous directory after ACP opens a session. */
  readonly commandDiscoveryTimeoutMs?: number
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
  readonly formElicitation?: true
}

/** GitHub Copilot CLI in local ACP mode (no TCP listener). */
export const COPILOT_ACP: AcpProduct = { id: 'copilot', name: 'GitHub Copilot', command: 'copilot', argv: ['--acp', '--stdio'] }

/** OpenCode's local ACP launcher, not the shared HTTP service. */
export const OPENCODE_ACP: AcpProduct = { id: 'opencode', name: 'OpenCode', command: 'opencode', argv: ['acp'], formElicitation: true }

/** Google Antigravity CLI's native ACP server. */
export const ANTIGRAVITY_ACP: AcpProduct = { id: 'antigravity', name: 'Antigravity', command: 'agy', argv: ['acp'] }

/** Cursor CLI's native ACP server. Use binaryPath for an alternate executable name. */
export const CURSOR_ACP: AcpProduct = { id: 'cursor', name: 'Cursor', command: 'agent', argv: ['acp'] }

/** Grok Build's native ACP server, without background update checks in the child. */
export const GROK_ACP: AcpProduct = { id: 'grok', name: 'Grok CLI', command: 'grok', argv: ['--no-auto-update', 'agent', 'stdio'] }

/** Kimi Code CLI's multi-session ACP server, using its own account and provider configuration. */
export const KIMI_ACP: AcpProduct = { id: 'kimi', name: 'Kimi Code', command: 'kimi', argv: ['acp'], formElicitation: true }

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
const ANTIGRAVITY_ERROR_BANNER = /^\n\u26a0 ([\s\S]+?)\n$/u
const ANTIGRAVITY_STEP_MESSAGE_ID = /^step-\d+$/u

function parseAntigravityErrorBanner(delta: string): string | undefined {
  const match = ANTIGRAVITY_ERROR_BANNER.exec(delta)
  const detail = match?.[1]?.trim()
  return detail !== undefined && detail !== '' ? detail : undefined
}

function classifyAntigravityErrorBanner(message: string): FederatedFailureCode {
  if (/\b(?:quota|credits?|billing|usage\s+limit)\b|额度|配额/iu.test(message)) return 'FEDERATED_HARNESS_QUOTA'
  if (/\b(?:429|rate[\s_-]*limit|too\s+many\s+requests|resource_exhausted)\b|限流|过于频繁/iu.test(message)) return 'FEDERATED_HARNESS_RATE_LIMIT'
  if (/\b(?:401|403|unauthenticated|unauthorized|authentication|invalid[\s_-]*api[\s_-]*key|sign[\s_-]*in|credential|oauth)\b|未登录|登录已过期|鉴权|认证失败/iu.test(message)) return 'FEDERATED_HARNESS_AUTH'
  if (/\b(?:context[\s_-]*(?:window|length)|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|maximum\s+context|token\s+limit)\b|上下文(?:过长|超限)/iu.test(message)) return 'FEDERATED_HARNESS_CONTEXT_LIMIT'
  if (/\b(?:408|504|timeout|timed\s+out|deadline[\s_-]*exceeded)\b|超时/iu.test(message)) return 'FEDERATED_HARNESS_TIMEOUT'
  if (/\b(?:502|503|bad\s+gateway|service\s+unavailable|econnreset|econnrefused|connection\s+(?:reset|refused|closed)|network\s+error)\b/iu.test(message)) return 'FEDERATED_HARNESS_TRANSPORT'
  return 'FEDERATED_HARNESS_FAILED'
}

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

function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined
}

interface RawAcpUsage {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly thought: number
  readonly total?: number
}

function readRawAcpUsage(value: unknown): RawAcpUsage | undefined {
  const obj = acpObject(value)
  if (obj === undefined) return undefined
  const input = nonNegInt(obj.inputTokens ?? obj.input_tokens)
  const output = nonNegInt(obj.outputTokens ?? obj.output_tokens)
  if (input === undefined || output === undefined) return undefined
  const cacheRead = nonNegInt(
    obj.cachedReadTokens ?? obj.cacheReadTokens ?? obj.cacheReadInputTokens
    ?? obj.cached_read_tokens ?? obj.cache_read_input_tokens,
  ) ?? 0
  const cacheWrite = nonNegInt(
    obj.cachedWriteTokens ?? obj.cacheWriteTokens ?? obj.cacheCreationInputTokens
    ?? obj.cached_write_tokens ?? obj.cache_creation_input_tokens,
  ) ?? 0
  const thought = nonNegInt(
    obj.thoughtTokens ?? obj.reasoningTokens ?? obj.reasoningOutputTokens
    ?? obj.thought_tokens ?? obj.reasoning_tokens,
  ) ?? 0
  const total = nonNegInt(obj.totalTokens ?? obj.total_tokens)
  return { input, output, cacheRead, cacheWrite, thought, ...(total === undefined ? {} : { total }) }
}

function diffCumulativeRawUsage(current: RawAcpUsage, previous: RawAcpUsage): RawAcpUsage {
  // Copilot CLI currently accumulates PromptResponse.usage monotonically across
  // prompts within one ACP process; if a future version resets per-turn, keep current.
  if (
    current.input < previous.input
    || current.output < previous.output
    || current.cacheRead < previous.cacheRead
    || current.cacheWrite < previous.cacheWrite
    || current.thought < previous.thought
    || (current.total !== undefined && previous.total !== undefined && current.total < previous.total)
  ) {
    return current
  }
  const deltaTotal = current.total !== undefined && previous.total !== undefined
    ? current.total - previous.total
    : undefined
  return {
    input: current.input - previous.input,
    output: current.output - previous.output,
    cacheRead: current.cacheRead - previous.cacheRead,
    cacheWrite: current.cacheWrite - previous.cacheWrite,
    thought: current.thought - previous.thought,
    ...(deltaTotal === undefined ? {} : { total: deltaTotal }),
  }
}

function addRawAcpUsage(a: RawAcpUsage, b: RawAcpUsage): RawAcpUsage {
  const total = a.total !== undefined && b.total !== undefined ? a.total + b.total : undefined
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    thought: a.thought + b.thought,
    ...(total === undefined ? {} : { total }),
  }
}

function subtractEmittedRawUsage(total: RawAcpUsage, emitted: RawAcpUsage): RawAcpUsage | undefined {
  const input = Math.max(0, total.input - emitted.input)
  const output = Math.max(0, total.output - emitted.output)
  const cacheRead = Math.max(0, total.cacheRead - emitted.cacheRead)
  const cacheWrite = Math.max(0, total.cacheWrite - emitted.cacheWrite)
  const thought = Math.max(0, total.thought - emitted.thought)
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && thought === 0) {
    return undefined
  }
  const deltaTotal = total.total !== undefined && emitted.total !== undefined
    ? Math.max(0, total.total - emitted.total)
    : undefined
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    thought,
    ...(deltaTotal === undefined ? {} : { total: deltaTotal }),
  }
}

function mergeTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const inputTokens = a.inputTokens + b.inputTokens
  const outputTokens = a.outputTokens + b.outputTokens
  const cacheReadTokens = (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0)
  const cacheWriteTokens = (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0)
  const reasoningTokens = (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0)
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  }
}

/**
 * Normalize an ACP `PromptResponse.usage` (or `_meta.usage` / `turnUsage`) object
 * into DSH's disjoint `TokenUsage` contract:
 * - `inputTokens` is uncached prompt tokens only.
 * - `outputTokens` includes `reasoningTokens` (so `reasoningTokens <= outputTokens`).
 * - `totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens`.
 */
export function parseAcpUsage(
  value: unknown,
  options?: { readonly inclusiveInputHint?: boolean },
): TokenUsage | undefined {
  const raw = readRawAcpUsage(value)
  if (raw === undefined) return undefined
  return normalizeRawAcpUsage(raw, options)
}

function normalizeRawAcpUsage(
  raw: RawAcpUsage,
  options?: { readonly inclusiveInputHint?: boolean },
): TokenUsage | undefined {
  const cacheTotal = raw.cacheRead + raw.cacheWrite
  // OpenCode reports thoughtTokens disjoint from outputTokens (total = input + cache + output + thought),
  // whereas DSH TokenUsage requires reasoningTokens <= outputTokens.
  const thoughtDisjoint = raw.thought > 0 && (
    raw.thought > raw.output
    || (raw.total !== undefined && (
      raw.input + cacheTotal + raw.output + raw.thought === raw.total
      || raw.input + raw.output + raw.thought === raw.total
    ))
  )
  const outputTokens = thoughtDisjoint ? raw.output + raw.thought : raw.output

  // Determine whether raw.input already includes cached prompt tokens (e.g. Copilot, Grok _meta.usage)
  // vs uncached-only (e.g. Antigravity, OpenCode).
  let inputIncludesCache = Boolean(options?.inclusiveInputHint)
  if (cacheTotal > 0 && raw.total !== undefined) {
    const inclusiveSum = raw.input + outputTokens
    const disjointSum = raw.input + cacheTotal + outputTokens
    const inclusiveErr = Math.abs(raw.total - inclusiveSum)
    const disjointErr = Math.abs(raw.total - disjointSum)
    if (inclusiveErr < disjointErr) inputIncludesCache = true
    else if (disjointErr < inclusiveErr) inputIncludesCache = false
  }

  const inputTokens = inputIncludesCache
    ? Math.max(0, raw.input - cacheTotal)
    : raw.input
  const totalTokens = inputTokens + cacheTotal + outputTokens
  if (totalTokens <= 0) return undefined

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(raw.cacheRead > 0 ? { cacheReadTokens: raw.cacheRead } : {}),
    ...(raw.cacheWrite > 0 ? { cacheWriteTokens: raw.cacheWrite } : {}),
    ...(raw.thought > 0 && raw.thought <= outputTokens ? { reasoningTokens: raw.thought } : {}),
  }
}

// Kimi sends rawInput only after approval. Its initial pending call carries the arguments as one JSON text block.
function kimiPendingCall(update: Record<string, unknown>): Record<string, unknown> {
  if (update.status !== 'pending' || update.rawInput != null || !Array.isArray(update.content) || update.content.length !== 1) return update
  const block = acpObject(update.content[0])
  if (block?.type !== 'content') return update
  const text = contentText(block.content)
  if (!text.trimStart().startsWith('{')) return update
  let input: unknown
  try { input = JSON.parse(text) }
  catch { return update }
  return acpObject(input) === undefined ? update : { ...update, rawInput: input }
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

async function selectDefaultApprovalMode(
  product: AcpProduct,
  connection: AcpConnection,
  sessionId: string,
  opened: Record<string, unknown> | undefined,
  configured: Record<string, unknown> | undefined,
  signal: AbortSignal,
): Promise<void> {
  // Keep Auto in the DSH answerer: native Auto can approve actions before ACP sees them.
  const unavailable = `${product.name} did not offer its Default approval mode for this session.`
  const mode = configOption(configured, 'mode') ?? configOption(opened, 'mode')
  if (mode !== undefined) {
    if (mode.currentValue === 'default') return
    if (mode.type !== 'select' || !optionValues(mode.options).some(option => acpObject(option)?.value === 'default')) {
      throw new Error(unavailable)
    }
    const response = acpObject(await connection.request('session/set_config_option', {
      sessionId, configId: mode.id, value: 'default',
    }, signal))
    const applied = configOption(response, 'mode')?.currentValue
    if ((applied !== undefined || product.id === 'kimi') && applied !== 'default') {
      throw new Error(`${product.name} did not enter its Default approval mode.`)
    }
    return
  }
  const legacy = acpObject(configured?.modes) ?? acpObject(opened?.modes)
  if (legacy === undefined) {
    if (product.id === 'kimi') throw new Error(unavailable)
    return
  }
  if (legacy.currentModeId === 'default') return
  if (!Array.isArray(legacy.availableModes) || !legacy.availableModes.some(option => acpObject(option)?.id === 'default')) {
    throw new Error(unavailable)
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

class AntigravityDesktopError extends Error {
  constructor(readonly executable: string) {
    super('Select the Antigravity CLI (agy.exe), not the desktop app (Antigravity.exe).')
  }
}

/** Managed ACP adapter for ordinary DSH turns. */
export class AcpManagedProvider implements HarnessProvider {
  readonly info: HarnessProviderInfo
  private readonly active = new Map<string, { child: SubprocessHandle; connection?: AcpConnection }>()
  private disposed = false
  private readonly catalogLifetime = new AbortController()
  private readonly commandProbes = new Set<Promise<readonly NativeCommand[]>>()
  private readonly forkProbes = new Set<Promise<HarnessBinding>>()
  private readonly catalogProbes = new Map<string | undefined, Promise<readonly HarnessModelInfo[]>>()
  private readonly quota = new NativeQuotaCache()
  private quotaWork: Promise<void> | undefined

  constructor(private readonly ctx: Context, private readonly product: AcpProduct, private readonly config: AcpProviderConfig,
    private readonly managedPath?: () => Promise<string | undefined>, private readonly savedPath?: () => string | undefined) {
    this.info = acpProviderInfo(product, config)
  }

  /** @returns Models advertised by the CLI before any prompt is sent. */
  async listModels(): Promise<readonly HarnessModelInfo[]> {
    this.catalogLifetime.signal.throwIfAborted()
    const path = this.configuredPath()
    const running = this.catalogProbes.get(path)
    if (running !== undefined) return running
    const pending = this.probeModels(path).then(models => {
      if (models.length === 0) throw new AcpProbeError('acp-models')
      return models
    })
    this.catalogProbes.set(path, pending)
    try { return await pending }
    finally { this.catalogProbes.delete(path) }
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

  /** For ACP products without a native auth query, require a fresh, unique CC Switch OAuth selection. */
  async refreshOAuthQuota(signal: AbortSignal): Promise<void> {
    const id = this.product.id
    if (this.quotaWork || (id !== 'copilot' && id !== 'antigravity' && id !== 'grok' && id !== 'opencode')) return
    const app = id === 'antigravity' ? 'agy' : id === 'grok' ? 'grokbuild' : id
    const services: { get(name: string): unknown } = this.ctx
    const bridge = services.get('ccSwitchHost') as { activeOAuthKey?(app: string): Promise<string | undefined> } | undefined
    if (!bridge?.activeOAuthKey) return
    const lifetime = AbortSignal.any([signal, this.catalogLifetime.signal, AbortSignal.timeout(this.config.startupTimeoutMs)])
    await this.quota.refresh(async () => {
      const key = await bridge.activeOAuthKey?.(app)
      if (!key || lifetime.aborted) return
      const launch = await this.resolveLaunch(this.configuredPath())
      lifetime.throwIfAborted()
      const values = id === 'grok' ? await this.grokUsage(launch, lifetime)
        : await readStandaloneCliQuota(this.ctx, id, launch.executable, this.config, lifetime)
      if (await bridge.activeOAuthKey?.(app) === key) return values
      return undefined
    }, lifetime)
  }

  private async grokUsage(launch: CursorLaunch, signal: AbortSignal): Promise<QuotaValues> {
    const { child, connection } = await this.openProbe(launch, process.cwd())
    try {
      await initializeAcp(connection, signal, false)
      return grokQuota(await connection.request('_x.ai/billing', {}, signal))
    } finally {
      connection.close()
      child.terminate()
      await child.waitForExit()
    }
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

  private configuredPath(): string | undefined {
    return this.config.binaryPath ?? this.savedPath?.()
  }

  private async resolveLaunch(configured: string | undefined): Promise<CursorLaunch> {
    const managed = configured === undefined ? await this.managedPath?.() : undefined
    const path = configured ?? managed
    if (this.product.id === 'antigravity' && path !== undefined && isAntigravityDesktop(path)) {
      throw new AntigravityDesktopError(path)
    }
    let launch: CursorLaunch
    if (this.product.id === 'cursor') launch = await resolveCursorLaunch(path, this.config.env)
    else {
      const executable = await resolveHostExecutable(this.product.command, path, this.config.env)
      const env = this.product.id === 'kimi' ? await kimiLaunchEnv(this.config.env) : this.config.env
      launch = { ...executable, argv: [executable.executable], env }
    }
    return managed === undefined ? launch : { ...launch, source: 'managed' }
  }

  private async openProbe(launch: CursorLaunch, cwd: string, commands?: AcpCommands) {
    const child = this.ctx.subprocess.spawn({
      argv: [...launch.argv, ...this.product.argv], cwd, env: launch.env,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 4096 } }, graceMs: this.config.disposeGraceMs,
    })
    try {
      if (child.stdin === undefined || child.stdout === undefined) throw new Error('ACP subprocess did not expose stdio')
      const connection = new AcpConnection(child.stdin, child.stdout, async (method, params, isRequest) => {
        if (!isRequest) {
          if (method === 'session/update') commands?.accept(params)
          return
        }
        if (method === 'session/request_permission') return cancelled
        throw new Error('ACP discovery does not provide host capabilities')
      })
      void child.done.then(() => connection.close(createLlmError('ACP process exited', 'FEDERATED_HARNESS_PROCESS_EXIT')), () => connection.close(createLlmError('ACP process failed', 'FEDERATED_HARNESS_PROCESS_EXIT')))
      return { child, connection }
    } catch (error) {
      child.terminate()
      await child.waitForExit()
      throw error
    }
  }

  /** Preview workspace commands without resuming a conversation, sending a prompt or publishing DSH tools. */
  async listCommands(cwd: string, signal: AbortSignal): Promise<readonly NativeCommand[]> {
    const pending = this.probeCommands(cwd, AbortSignal.any([signal, this.catalogLifetime.signal, AbortSignal.timeout(this.config.startupTimeoutMs)]))
    this.commandProbes.add(pending)
    try { return await pending }
    finally { this.commandProbes.delete(pending) }
  }

  /**
   * Fork an existing ACP session at its current tail when the agent advertises
   * `sessionCapabilities.fork`. Mid-history cuts are rejected by the runtime
   * before calling this method because ACP `session/fork` has no turn boundary.
   */
  async forkThread(
    thread: string,
    _lastTurnId: string,
    cwd: string,
    signal: AbortSignal,
    model?: string,
  ): Promise<HarnessBinding> {
    if (this.disposed) throw new Error('ACP provider is disposed')
    const combined = AbortSignal.any([signal, this.catalogLifetime.signal, AbortSignal.timeout(this.config.startupTimeoutMs)])
    const pending = this.probeFork(thread, cwd, combined, model)
    this.forkProbes.add(pending)
    try { return await pending }
    finally { this.forkProbes.delete(pending) }
  }

  private async probeFork(
    thread: string,
    cwd: string,
    signal: AbortSignal,
    model?: string,
  ): Promise<HarnessBinding> {
    signal.throwIfAborted()
    if (thread === '') throw new Error(`${this.product.name} ACP fork requires a parent session ID`)
    const launch = await this.resolveLaunch(this.configuredPath())
    signal.throwIfAborted()
    const { connection, child } = await this.openProbe(launch, cwd)
    try {
      const initialized = await initializeAcp(connection, signal, this.product.id === 'cursor', this.product.formElicitation)
      const sessions = acpObject(acpObject(initialized.agentCapabilities)?.sessionCapabilities)
      if (acpObject(sessions?.fork) === undefined) {
        throw new Error(`${this.product.name} did not advertise ACP session/fork`)
      }
      const forked = acpObject(await connection.request('session/fork', { sessionId: thread, cwd, mcpServers: [] }, signal))
      const sessionId = forked?.sessionId
      if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId === thread) {
        throw new Error(`${this.product.name} ACP did not return a new session ID for session/fork`)
      }
      return {
        nativeSessionId: sessionId,
        cursor: 0,
        updatedAt: new Date().toISOString(),
        ...(model === undefined ? {} : { model }),
      }
    } finally {
      connection.close()
      child.terminate()
      await child.waitForExit()
    }
  }

  private async probeCommands(cwd: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const launch = await this.resolveLaunch(this.configuredPath())
    signal.throwIfAborted()
    const commands = new AcpCommands()
    const { connection, child } = await this.openProbe(launch, cwd, commands)
    try {
      const init = await initializeAcp(connection, signal, this.product.id === 'cursor', this.product.formElicitation)
      const sessions = acpObject(acpObject(init.agentCapabilities)?.sessionCapabilities)
      const opened = acpObject(await connection.request('session/new', { cwd, mcpServers: [] }, signal))
      const sessionId = opened?.sessionId
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('ACP did not return a session ID')
      try {
        return await commands.wait(sessionId, signal, this.config.commandDiscoveryTimeoutMs ?? this.config.startupTimeoutMs) ?? []
      } finally {
        // Only release the new probe, never a user's existing thread. Bound cleanup even on cancellation.
        const method = acpObject(sessions?.delete) ? 'session/delete' : acpObject(sessions?.close) ? 'session/close' : undefined
        if (method) await connection.request(method, { sessionId }, AbortSignal.timeout(this.config.disposeGraceMs)).catch(error => {
          this.ctx.logger?.debug('Together: ACP command probe cleanup failed: %s', error instanceof Error ? error.name : 'unknown')
        })
      }
    } finally {
      connection.close()
      child.terminate()
      await child.waitForExit()
    }
  }

  private async probeModels(path: string | undefined): Promise<readonly HarnessModelInfo[]> {
    const signal = AbortSignal.any([this.catalogLifetime.signal, AbortSignal.timeout(this.config.startupTimeoutMs)])
    let cwd: string | undefined
    let child: SubprocessHandle | undefined
    let connection: AcpConnection | undefined
    let phase: AcpProbeError['errorCode'] = 'acp-launch'
    let quotaOwnsProbe = false
    const close = async () => {
      connection?.close()
      try {
        if (child !== undefined) { child.terminate(); await child.waitForExit() }
      } finally { if (cwd !== undefined) await rm(cwd, { recursive: true, force: true }) }
    }
    try {
      const launch = await this.resolveLaunch(path)
      signal.throwIfAborted()
      cwd = await mkdtemp(join(tmpdir(), 'dsh-acp-models-'))
      signal.throwIfAborted()
      const probe = await this.openProbe(launch, cwd)
      child = probe.child
      connection = probe.connection
      phase = 'acp-initialize'
      const initialized = await initializeAcp(connection, signal, this.product.id === 'cursor')
      if (this.product.id === 'cursor') {
        phase = 'acp-models'
        const quotaSignal = AbortSignal.any([this.catalogLifetime.signal, AbortSignal.timeout(this.config.startupTimeoutMs)])
        this.startQuota(() => readCursorCliQuota(this.ctx, launch.argv, { ...this.config, env: launch.env }, quotaSignal), quotaSignal)
        try {
          return cursorCatalog(await connection.request('cursor/list_available_models', {}, signal))
        } catch (error: unknown) {
          if (!(error instanceof AcpRequestError) || error.code !== -32601) throw error
        }
      }
      phase = 'acp-session'
      const opened = acpObject(await connection.request('session/new', { cwd, mcpServers: [] }, signal))
      if (typeof opened?.sessionId !== 'string' || opened.sessionId.length === 0) throw new Error('ACP did not return a session ID')
      phase = 'acp-models'
      const id = this.product.id
      const models = catalogFromSession(id, opened)
      // Kimi persists even an empty catalog probe. Only remove the session just created in this temporary cwd.
      const sessions = acpObject(acpObject(initialized.agentCapabilities)?.sessionCapabilities)
      if (id === 'kimi' && acpObject(sessions?.delete) !== undefined) {
        await connection.request('session/delete', { sessionId: opened.sessionId }, signal).catch(error => {
          signal.throwIfAborted()
          this.ctx.logger?.debug('federated-harness: Kimi Code could not discard the catalog probe: %s', error instanceof Error ? error.name : 'unknown')
        })
      }
      if (id === 'kimi') {
        const enriched = await kimiCatalog(this.ctx, launch, cwd, models, signal, this.config.disposeGraceMs)
        this.catalogLifetime.signal.throwIfAborted()
        return enriched
      }
      if (id === 'grok') {
        const cli = connection
        quotaOwnsProbe = this.startQuota(async () => grokQuota(await cli.request('_x.ai/billing', {}, signal)), signal, close)
      } else if (id === 'copilot' || id === 'antigravity' || id === 'opencode') {
        const quotaSignal = AbortSignal.any([this.catalogLifetime.signal, AbortSignal.timeout(this.config.startupTimeoutMs)])
        this.startQuota(() => readStandaloneCliQuota(this.ctx, id, launch.executable, this.config, quotaSignal), quotaSignal)
      }
      return models
    } catch (error) {
      if (this.catalogLifetime.signal.aborted || error instanceof AntigravityDesktopError
        || (error instanceof AcpRequestError && error.authenticationRequired)) throw error
      throw new AcpProbeError(phase, error instanceof Error && error.name === 'TimeoutError')
    } finally {
      if (!quotaOwnsProbe) await close()
    }
  }

  /** Describe the resolved executable without creating or authenticating a native session. */
  async inspectRuntime(probe: boolean): Promise<HarnessRuntimeDetails> {
    let launch: CursorLaunch
    const path = this.configuredPath()
    try { launch = await this.resolveLaunch(path) }
    catch (error) {
      if (error instanceof AntigravityDesktopError) return { status: 'unavailable', executable: error.executable }
      return { status: 'unavailable', ...(error instanceof WindowsCliWrapper && { windowsWrapper: true }),
        ...(path !== undefined && { executable: path }) }
    }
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
      // A plain version string can come from an unrelated executable. listModels checks ACP without sending a prompt.
      return outcome.exitCode === 0 && version !== undefined ? { executable, source, status: 'resolved', version } : { executable, source, status: 'probe-failed' }
    } catch {
      return { executable, source, status: 'probe-failed' }
    } finally {
      if (child !== undefined) { child.terminate(); await child.waitForExit() }
    }
  }

  /** Execute one prompt on a new ACP connection; load the existing native session when bound. */
  async runTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    if (request.mode !== 'default') {
      throw new Error(`${this.product.name} ACP does not support DSH plan mode. Choose a plan-capable Harness; the request was not executed.`)
    }
    if (request.replacesRange !== undefined
      || request.replacesTurnId !== undefined || request.replacesPromptUuid !== undefined || request.rewindToUuid !== undefined) {
      throw new Error(`${this.product.name} ACP does not support editing prior native turns. Send a new message instead.`)
    }
    const antigravityBypass = this.product.id === 'antigravity'
      && request.permission.sandbox === 'danger-full-access'
      && request.permission.approval === 'never'
      && request.allowSubagents !== false
    const key = String(request.dshSessionId)
    if (this.disposed || this.active.has(key)) throw new Error('ACP session is unavailable or already running')
    request.signal.throwIfAborted()
    const launch = await this.resolveLaunch(this.configuredPath())
    request.signal.throwIfAborted()
    const systemParts = [request.unifiedPrompt, request.customSystemPrompt]
      .filter((text): text is string => text !== undefined && text.trim() !== '')
    const nativeRules = await prepareAcpRules(this.product.id, systemParts, launch.env)
    let child: SubprocessHandle
    try {
      request.signal.throwIfAborted()
      if (this.disposed || this.active.has(key)) throw new Error('ACP session is unavailable or already running')
      const extraFlags = antigravityBypass ? ['--dangerously-skip-permissions'] : []
      child = this.ctx.subprocess.spawn({
        argv: nativeRules?.afterCommand === true
          ? [...launch.argv, ...this.product.argv, ...nativeRules.flags, ...extraFlags]
          : [...launch.argv, ...(nativeRules?.flags ?? []), ...this.product.argv, ...extraFlags],
        cwd: request.cwd, env: nativeRules?.env ?? launch.env,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 4096 } }, graceMs: this.config.disposeGraceMs,
      })
    } catch (error) {
      await nativeRules?.close()
      throw error
    }
    const active: { child: SubprocessHandle; connection?: AcpConnection } = { child }
    this.active.set(key, active)
    void child.done.then(() => active.connection?.close(createLlmError('ACP process exited', 'FEDERATED_HARNESS_PROCESS_EXIT')), () => active.connection?.close(createLlmError('ACP process failed', 'FEDERATED_HARNESS_PROCESS_EXIT')))
    let sessionId: string | undefined
    const catalogs = new AcpCommands()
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
    let ordinal = 0
    let text = ''
    let thought = ''
    const seenTextMessageIds = new Set<string>()
    let pendingAntigravityError: { readonly messageId: string | undefined; readonly raw: string; readonly detail: string } | undefined
    const emitTextDelta = (delta: string): void => {
      text += delta
      request.emit({ type: 'assistant-delta', id: `${prefix}:${ordinal}`, text: delta })
    }
    const releasePendingAntigravityError = (): void => {
      if (pendingAntigravityError === undefined) return
      const released = pendingAntigravityError
      pendingAntigravityError = undefined
      if (released.messageId !== undefined) seenTextMessageIds.add(released.messageId)
      emitTextDelta(released.raw)
    }
    const turnPrefix = `acp:${(request.binding?.cursor ?? 0) + 1}`
    let prefix = turnPrefix
    let lastContextWindow: number | undefined
    let lastUpdateTurnUsage: RawAcpUsage | undefined
    let prevPromptUpdateRaw: RawAcpUsage | undefined
    let emittedPromptRaw: RawAcpUsage | undefined
    let pendingStepRaw: RawAcpUsage | undefined
    let pendingStepUsage: TokenUsage | undefined
    let prevCopilotRawUsage: RawAcpUsage | undefined
    let pendingTurnUsage: TokenUsage | undefined
    const takePendingStepUsage = (): TokenUsage | undefined => {
      if (pendingStepUsage === undefined || pendingStepRaw === undefined) return undefined
      const usage = pendingStepUsage
      emittedPromptRaw = emittedPromptRaw === undefined
        ? pendingStepRaw
        : addRawAcpUsage(emittedPromptRaw, pendingStepRaw)
      pendingStepUsage = undefined
      pendingStepRaw = undefined
      return usage
    }
    const emitContextWindow = (size: unknown): void => {
      const windowSize = nonNegInt(size)
      if (windowSize === undefined || windowSize <= 0 || windowSize === lastContextWindow) return
      lastContextWindow = windowSize
      request.emit({ type: 'accounting', contextWindow: windowSize })
    }
    const flush = (phase: 'commentary' | 'final', usage?: TokenUsage) => {
      if (text === '' && thought === '') return
      request.emit({
        type: 'assistant',
        id: `${prefix}:${ordinal}`,
        phase,
        content: [
          ...(thought === '' ? [] : [{ type: 'reasoning' as const, text: thought }]),
          ...(text === '' ? [] : [{ type: 'text' as const, text }]),
        ],
        ...(usage === undefined ? {} : { usage }),
      })
      text = ''; thought = ''; ordinal += 1
    }
    try {
      if (child.stdin === undefined || child.stdout === undefined) throw new Error('ACP subprocess did not expose stdio')
      // Calls are shown once their input is known; some agents send it in a later update.
      const tools = new Map<string, { state: AcpToolState; started: boolean; done: boolean }>()
      // ACP reject_once carries an option id, not a reason. Keep diagnostics
      // local to the prompt, never in the next human turn's inbox.
      const approvalErrors = new Set<string>()
      const showTool = (id: string, update: Record<string, unknown>, force: boolean): void => {
        releasePendingAntigravityError()
        const known = tools.get(id) ?? { state: {}, started: false, done: false }
        known.state = mergeAcpTool(known.state, update)
        tools.set(id, known)
        if (known.started || !(force || acpToolReady(known.state))) return
        known.started = true
        const stepUsage = takePendingStepUsage()
        let toolUsage: TokenUsage | undefined
        if (text !== '' || thought !== '') {
          flush('commentary', stepUsage)
        } else {
          toolUsage = stepUsage
        }
        const display = acpToolDisplay(known.state, request.cwd)
        request.emit({
          type: 'tool-started',
          id,
          name: display.name,
          arguments: display.arguments,
          ...(toolUsage === undefined ? {} : { usage: toolUsage }),
        })
      }
      let formOrdinal = 0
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
          const initialTitle = tools.get(callId)?.state.title
          showTool(callId, call, true)
          const state = tools.get(callId)!.state
          const display = acpToolDisplay(state, request.cwd)
          const unwrappedProxy = unwrapFederatedProxyCall(state.title, state.rawInput)
          // ACP cannot remove a product's own subagent tool, so a member that
          // may not delegate refuses the launch when the product asks for it.
          const kimiAgent = this.product.id === 'kimi' && [initialTitle, state.title].some(title => title === 'Agent' || title === 'AgentSwarm')
          if (request.allowSubagents === false && (display.name === 'subagent_task' || kimiAgent)) {
            this.ctx.logger?.info('federated-harness: %s member subagent launch refused by the delegation policy', this.product.name)
            return reject === undefined ? cancelled : { outcome: { outcome: 'selected', optionId: reject.optionId } }
          }
          const verdict = evaluateWorkspacePermission({
            permission: request.permission,
            cwd: request.cwd,
            toolName: display.name,
            ...(unwrappedProxy !== undefined ? {} : state.title === undefined ? {} : { title: state.title }),
            ...(unwrappedProxy !== undefined ? {} : state.kind === undefined ? {} : { kind: state.kind }),
            arguments: unwrappedProxy !== undefined ? display.arguments : (state.rawInput ?? display.arguments),
            ...(state.locations === undefined ? {} : { locations: state.locations }),
            ...(state.content === undefined ? {} : { content: state.content }),
          })
          if (verdict.decision === 'allow') {
            return interactionSignal.aborted ? cancelled : { outcome: { outcome: 'selected', optionId: allow.optionId } }
          }
          if (verdict.decision === 'deny') {
            this.ctx.logger?.info('federated-harness: %s tool %s denied by permission policy: %s', this.product.name, unwrappedProxy !== undefined ? display.name : (state.title ?? display.name), verdict.reason)
            return interactionSignal.aborted || reject === undefined
              ? cancelled
              : { outcome: { outcome: 'selected', optionId: reject.optionId } }
          }
          try {
            let approvalError: string | undefined
            const approved = await request.interaction.approve({
              onApprovalError: message => { approvalError = message },
              nativeCallId: callId, toolName: unwrappedProxy !== undefined ? display.name : (state.title ?? 'ACP tool'),
              arguments: unwrappedProxy !== undefined ? display.arguments : (state.rawInput ?? display.arguments), signal: interactionSignal,
            })
            if (!approved && approvalError && !interactionSignal.aborted) {
              const known = tools.get(callId)
              if (known && !known.done) {
                known.done = true
                request.emit(approvalToolError(callId, approvalError))
                approvalErrors.add(approvalError)
              }
            }
            const chosen = approved ? allow : reject
            return interactionSignal.aborted || chosen === undefined ? cancelled : { outcome: { outcome: 'selected', optionId: chosen.optionId } }
          } catch (error) {
            if (interactionSignal.aborted) return cancelled
            throw error
          }
        }
        if (isRequest && method === 'elicitation/create' && this.product.formElicitation) {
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
        if (method !== 'session/update' || typeof frame?.sessionId !== 'string'
          || (sessionId !== undefined && frame.sessionId !== sessionId)) return
        const update = acpObject(frame.update)
        const kind = update?.sessionUpdate
        if (kind === 'available_commands_update') {
          const commands = catalogs.accept(frame, sessionId)
          if (sessionId !== undefined && commands) request.onCommands?.(sessionId, commands)
          return
        }
        if (kind === 'usage_update') {
          emitContextWindow(update?.size)
          const meta = acpObject(update?._meta)
          const agTurnUsage = readRawAcpUsage(acpObject(meta?.antigravity)?.turnUsage)
          const updateRaw = agTurnUsage ?? readRawAcpUsage(meta?.usage)
          if (updateRaw !== undefined) {
            lastUpdateTurnUsage = updateRaw
            if (activePrompt !== undefined && this.product.id !== 'copilot') {
              const deltaRaw = prevPromptUpdateRaw !== undefined
                ? diffCumulativeRawUsage(updateRaw, prevPromptUpdateRaw)
                : updateRaw
              prevPromptUpdateRaw = updateRaw
              const stepUsage = normalizeRawAcpUsage(deltaRaw, {
                inclusiveInputHint: agTurnUsage === undefined && this.product.id === 'grok',
              })
              if (stepUsage !== undefined) {
                pendingStepRaw = pendingStepRaw === undefined ? deltaRaw : addRawAcpUsage(pendingStepRaw, deltaRaw)
                pendingStepUsage = pendingStepUsage === undefined ? stepUsage : mergeTokenUsage(pendingStepUsage, stepUsage)
              }
            }
          }
          return
        }
        if (activePrompt === undefined || sessionId === undefined) return
        if (kind === 'plan') {
          const todos = nativeTodos(update?.entries)
          if (todos !== undefined) {
            await confirmPromptAccepted()
            releasePendingAntigravityError()
            request.emit({ type: 'tasks', todos })
          }
        } else if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
          const delta = contentText(update?.content)
          if (delta === '') return
          await confirmPromptAccepted()
          const reasoning = kind === 'agent_thought_chunk'
          if (reasoning) {
            releasePendingAntigravityError()
            thought += delta
            request.emit({ type: 'assistant-delta', id: `${prefix}:${ordinal}`, text: delta, channel: 'reasoning' as const })
          } else {
            if (this.product.id === 'antigravity') {
              const messageId = typeof update?.messageId === 'string' && update.messageId !== '' ? update.messageId : undefined
              const detail = parseAntigravityErrorBanner(delta)
              const freshStep = messageId !== undefined
                ? ANTIGRAVITY_STEP_MESSAGE_ID.test(messageId) && !seenTextMessageIds.has(messageId) && pendingAntigravityError?.messageId !== messageId
                : text === '' && pendingAntigravityError === undefined
              if (detail !== undefined && freshStep) {
                // Antigravity ACP maps CORTEX_STEP_TYPE_ERROR_MESSAGE into a standalone
                // "\n⚠ <msg>\n" agent_message_chunk on its own step-<n> messageId and still
                // settles session/prompt with end_turn. Hold it until either more output arrives
                // or the prompt finishes so it becomes a DSH error instead of plain assistant text.
                if (pendingAntigravityError?.messageId !== undefined) seenTextMessageIds.add(pendingAntigravityError.messageId)
                pendingAntigravityError = { messageId, raw: delta, detail }
                return
              }
              releasePendingAntigravityError()
              if (messageId !== undefined) seenTextMessageIds.add(messageId)
            }
            emitTextDelta(delta)
          }
        } else if ((kind === 'tool_call' || kind === 'tool_call_update') && typeof update?.toolCallId === 'string') {
          await confirmPromptAccepted()
          const id = `${prefix}:${update.toolCallId}`
          const settled = update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled'
          showTool(id, kind === 'tool_call' && this.product.id === 'kimi' ? kimiPendingCall(update) : update, settled)
          const known = tools.get(id)!
          if (!known.done && settled) {
            known.done = true
            const blocks = Array.isArray(update.content) ? update.content.map(item => contentText(acpObject(item)?.content)).filter(Boolean) : []
            const output = blocks.join('\n') || (typeof update.rawOutput === 'string' ? update.rawOutput : '')
            request.emit({ type: 'tool-completed', id, output, isError: update.status === 'failed' || update.status === 'cancelled' })
          }
        }
      })
      active.connection = connection
      const startup = AbortSignal.any([request.signal, AbortSignal.timeout(this.config.startupTimeoutMs)])
      const model = request.model ?? this.config.model
      // Existing variant IDs still require Cursor's original variant mode.
      const cursorParameters = this.product.id === 'cursor' && !/\[[^\[\]]*\]$/u.test(model ?? '')
      const initialized = await initializeAcp(connection, startup, cursorParameters, this.product.formElicitation)
      const capabilities = acpObject(initialized.agentCapabilities)
      const supportsImages = acpObject(capabilities?.promptCapabilities)?.image === true
      if (request.images.length > 0 && !supportsImages) {
        throw new Error(`${this.product.name} did not advertise ACP image support`)
      }
      const mcpServers = []
      for (const [name, launch] of [['dsh', request.federatedMcp], ['dsh-remote', request.remoteMcp]] as const) {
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
      const antigravityMeta = this.product.id === 'antigravity'
        ? acpObject(acpObject(capabilities?._meta)?.antigravity)
        : undefined
      const antigravitySystemPrompt = !nativeSystemPrompt
        && acpObject(antigravityMeta?.systemPrompt)?.append === true
        && systemBlocks.length > 0
      // Antigravity ACP >=1.5.26 lazy-loads client MCP servers by default without listing them
      // in the model's system prompt; opt DSH-injected MCP servers into eager loading natively.
      const eagerMcpServers = this.product.id === 'antigravity' && mcpServers.length > 0
        ? mcpServers.map(server => server.name)
        : []
      const sessionMeta = antigravitySystemPrompt || eagerMcpServers.length > 0
        ? {
            antigravity: {
              ...(antigravitySystemPrompt ? { systemPrompt: { append: systemParts.join('\n\n') } } : {}),
              ...(eagerMcpServers.length > 0 ? { eagerMcpServers } : {}),
            },
          }
        : undefined
      const deliveredSystemPrompt = nativeSystemPrompt || antigravitySystemPrompt
      const sessionParams = { cwd: request.cwd, mcpServers,
        ...(nativeSystemPrompt ? { systemPrompt: { mode: 'append', content: systemBlocks } } : {}),
        ...(sessionMeta === undefined ? {} : { _meta: sessionMeta }),
      }
      let opened: Record<string, unknown> | undefined
      if (request.binding === undefined) {
        opened = acpObject(await connection.request('session/new', sessionParams, startup))
        if (typeof opened?.sessionId !== 'string' || opened.sessionId.length === 0) throw new Error('ACP did not return a session ID')
        sessionId = opened.sessionId
      } else {
        // Kimi's load replays the entire transcript; DSH already has that history.
        const resume = acpObject(sessionCapabilities?.resume) !== undefined
        const method = resume && (this.product.id === 'kimi' || capabilities?.loadSession !== true) ? 'session/resume'
          : capabilities?.loadSession === true ? 'session/load' : undefined
        if (method === undefined) throw new Error(`${this.product.name} did not advertise ACP session/load or session/resume; the existing thread was not replaced`)
        sessionId = request.binding.nativeSessionId
        opened = acpObject(await connection.request(method, { sessionId, ...sessionParams }, startup))
        if (this.product.id === 'kimi' && opened?.sessionId !== undefined && opened.sessionId !== sessionId) {
          throw new Error('Kimi Code returned a different session; the existing thread was not replaced.')
        }
      }
      if (nativeRules !== undefined) request.onInstructions?.('rules', nativeRules.text)
      if (deliveredSystemPrompt) for (const { text } of systemBlocks) request.onInstructions?.('system', text)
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
        if (this.product.id === 'kimi' && configOption(opened, 'model')?.currentValue !== nativeModel) {
          throw new Error('Kimi Code did not confirm the selected model.')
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
          const applied = acpObject(await connection.request('session/set_config_option', { sessionId, configId: option.id, value: effort }, startup))
          if (this.product.id === 'kimi' && reasoningOption('kimi', applied)?.currentValue !== effort) {
            throw new Error('Kimi Code did not confirm the selected thinking level.')
          }
          opened = applied ?? opened
        }
      }
      if ((this.product.id === 'antigravity' || this.product.id === 'kimi') && !antigravityBypass) {
        await selectDefaultApprovalMode(this.product, connection, sessionId, sessionOptions, opened, startup)
      }
      const turnBlocks = [request.structuredHandoff?.context, request.structuredHandoff?.userText ?? request.prompt]
        .filter((text): text is string => text !== undefined && text !== '')
      request.signal.throwIfAborted()
      if (request.nativeCommand) {
        const commands = await catalogs.wait(sessionId, startup, this.config.commandDiscoveryTimeoutMs ?? this.config.startupTimeoutMs)
        if (!commands?.some(row => row.name === request.nativeCommand)) {
          throw new Error(`ACP no longer advertises /${request.nativeCommand}`)
        }
      }
      const receipt = await request.structuredHandoff?.recordAttempt(sessionId)
      const runPrompt = async (blocks: readonly string[], images: readonly HarnessTurnImage[], onSubmitted?: () => void) => {
        const interactions = new AbortController()
        let cancelSent = false
        let timer: ReturnType<typeof setTimeout> | undefined
        lastUpdateTurnUsage = undefined
        prevPromptUpdateRaw = undefined
        emittedPromptRaw = undefined
        pendingStepRaw = undefined
        pendingStepUsage = undefined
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
          const banner = pendingAntigravityError
          pendingAntigravityError = undefined
          if (banner !== undefined && response.stopReason !== 'cancelled') {
            throw createLlmError(banner.detail, classifyAntigravityErrorBanner(banner.detail))
          }
          const responseRawUsage = readRawAcpUsage(response.usage)
          const responseMetaRawUsage = responseRawUsage === undefined
            ? readRawAcpUsage(acpObject(response._meta)?.usage)
            : undefined
          const selectedRaw = responseRawUsage ?? responseMetaRawUsage ?? lastUpdateTurnUsage
          lastUpdateTurnUsage = undefined
          pendingStepRaw = undefined
          pendingStepUsage = undefined
          let turnUsage: TokenUsage | undefined
          if (selectedRaw !== undefined) {
            let effectiveRaw: RawAcpUsage | undefined = this.product.id === 'copilot' && prevCopilotRawUsage !== undefined
              ? diffCumulativeRawUsage(selectedRaw, prevCopilotRawUsage)
              : selectedRaw
            if (this.product.id === 'copilot') prevCopilotRawUsage = selectedRaw
            else if (emittedPromptRaw !== undefined) {
              effectiveRaw = subtractEmittedRawUsage(effectiveRaw, emittedPromptRaw)
            }
            if (effectiveRaw !== undefined) {
              turnUsage = normalizeRawAcpUsage(effectiveRaw, {
                inclusiveInputHint: responseMetaRawUsage !== undefined && this.product.id === 'grok',
              })
            }
          }
          emittedPromptRaw = undefined
          prevPromptUpdateRaw = undefined
          pendingTurnUsage = turnUsage
          return response.stopReason
        } finally {
          pendingAntigravityError = undefined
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
      const instructions = deliveredSystemPrompt ? [] : systemBlocks.map(block => block.text)
      // ACP recognizes the slash at the beginning of the first text block only.
      const blocks = request.nativeCommand ? [...turnBlocks, ...instructions] : [...instructions, ...turnBlocks]
      let stopReason = await runPrompt(blocks, request.images, () => {
        if (!deliveredSystemPrompt) for (const { text } of systemBlocks) request.onInstructions?.('prefix', text)
        if (request.structuredHandoff !== undefined) {
          if (request.structuredHandoff.context) request.onInstructions?.('prefix', request.structuredHandoff.context)
        } else {
          for (const text of request.promptInstructions ?? []) request.onInstructions?.('prefix', text)
        }
      })
      await receipt?.acknowledge(stopReason)
      let redirect = 0
      let deliveredApprovalError = false
      while (pendingSteers.length > 0 || (stopReason === 'end_turn' && !deliveredApprovalError && approvalErrors.size > 0)) {
        request.signal.throwIfAborted()
        const redirectUsage = pendingTurnUsage
        pendingTurnUsage = undefined
        flush('commentary', redirectUsage)
        for (const [id, known] of tools) {
          if (known.done) continue
          showTool(id, {}, true)
          request.emit({ type: 'tool-completed', id, output: 'ACP prompt stopped before the tool settled.', isError: true })
        }
        tools.clear()
        request.emit({ type: 'run-settled', phase: 'commentary' })
        prefix = `${turnPrefix}:redirect-${++redirect}`
        const batch = pendingSteers.slice()
        const messages = batch.map(({ message }) => message.text).filter(text => text !== '')
        // Never replay the command or restart a cancelled/refused prompt.
        // A repeated failure still gets a tool error but cannot cause a loop.
        if (stopReason === 'end_turn' && !deliveredApprovalError && approvalErrors.size > 0) {
          messages.unshift(...approvalErrors)
          deliveredApprovalError = true
        }
        approvalErrors.clear()
        stopReason = await runPrompt(
          messages,
          batch.flatMap(({ message }) => message.images),
          () => { for (const queued of pendingSteers.splice(0, batch.length)) queued.accept() },
        )
      }
      // Interactive ACP tools (such as Antigravity's ask_question) can stay in
      // pending/in_progress when the prompt settles with `end_turn` awaiting the
      // user's reply. Close any started native calls before flushing the final
      // assistant text so DshTurnProjector never fails an otherwise completed turn.
      for (const [id, known] of tools) {
        if (!known.started || known.done) continue
        known.done = true
        const blocks = Array.isArray(known.state.content)
          ? known.state.content.map(item => contentText(acpObject(item)?.content)).filter(Boolean)
          : []
        const output = blocks.join('\n')
          || (stopReason === 'cancelled' ? 'ACP prompt stopped before the tool settled.' : '')
        request.emit({ type: 'tool-completed', id, output, isError: stopReason === 'cancelled' })
      }
      tools.clear()
      const finalUsage = pendingTurnUsage
      pendingTurnUsage = undefined
      flush('final', finalUsage)
      const commands = catalogs.get(sessionId)
      return { binding: { ...binding, ...(commands && { commands }), cursor: binding.cursor + 1 }, status: stopReason === 'cancelled' ? 'interrupted' : 'completed' }
    } finally {
      try {
        // An abort can race the state write started by a native notification.
        await promptAccepted
        // Commit any already-streamed assistant text or reasoning before the
        // turn aborts or fails so DSH persists it instead of dropping live output.
        flush('final')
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
      Promise.allSettled(this.catalogProbes.values()),
      Promise.allSettled(this.commandProbes),
      Promise.allSettled(this.forkProbes),
      this.quotaWork,
    ])
  }
}
