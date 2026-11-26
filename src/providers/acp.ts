/** Shared ACP turn driver; product launch details are supplied by the Host profile. */
import { Buffer } from 'node:buffer'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { HarnessModelInfo, HarnessProvider, HarnessProviderInfo, HarnessRuntimeDetails, HarnessTurnRequest, HarnessTurnResult, RemoteMcpInjection } from '../contracts.ts'
import { AcpConnection, acpObject } from './acp-connection.ts'
import { codexIntegrationVersion, resolveHostExecutable } from './codex-launch.ts'

/** Resolved deployment settings for a native ACP agent. */
export interface AcpProviderConfig {
  readonly binaryPath?: string
  readonly model?: string
  readonly models: readonly HarnessModelInfo[]
  readonly env: Readonly<Record<string, string>>
  readonly startupTimeoutMs: number
  readonly disposeGraceMs: number
}

/** Product information and its official stdio launcher. */
export interface AcpProduct {
  readonly id: 'copilot' | 'opencode'
  readonly name: string
  readonly command: string
  readonly argv: readonly string[]
}

/** GitHub Copilot CLI in local ACP mode (no TCP listener). */
export const COPILOT_ACP: AcpProduct = { id: 'copilot', name: 'GitHub Copilot', command: 'copilot', argv: ['--acp', '--stdio'] }

/** OpenCode's local ACP launcher, not the shared HTTP service. */
export const OPENCODE_ACP: AcpProduct = { id: 'opencode', name: 'OpenCode', command: 'opencode', argv: ['acp'] }

/** Metadata for the selector without starting the CLI. */
export function acpProviderInfo(product: AcpProduct, config: AcpProviderConfig): HarnessProviderInfo {
  return {
    id: product.id, name: product.name, transport: 'managed-cli', models: config.models,
    ...(config.model === undefined ? {} : { defaultModel: config.model }),
    capabilities: [
      { id: 'native-session', availability: 'conditional', detail: 'Resumes only when ACP session/load is advertised.' },
      { id: 'permissions', availability: 'conditional', detail: 'Requires a full-access DSH Session with interactive approval. ACP does not enforce the DSH filesystem or network sandbox.' },
      { id: 'plan', availability: 'unavailable', detail: 'DSH plan-mode enforcement is not provided by this adapter.' },
    ],
  }
}

const cancelled = { outcome: { outcome: 'cancelled' } } as const
const stopReasons = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'])

function mcpEntry(name: string, launch: RemoteMcpInjection) {
  return { name, command: launch.command, args: launch.args, env: Object.entries(launch.env ?? {}).map(([name, value]) => ({ name, value })) }
}

function contentText(value: unknown): string {
  const content = acpObject(value)
  return content?.type === 'text' && typeof content.text === 'string' ? content.text : ''
}

/** Managed ACP adapter for ordinary DSH turns. */
export class AcpManagedProvider implements HarnessProvider {
  readonly info: HarnessProviderInfo
  private readonly active = new Map<string, { child: SubprocessHandle; connection?: AcpConnection }>()
  private disposed = false

  constructor(private readonly ctx: Context, private readonly product: AcpProduct, private readonly config: AcpProviderConfig) {
    this.info = acpProviderInfo(product, config)
  }

  /** Describe the resolved executable without creating or authenticating a native session. */
  async inspectRuntime(probe: boolean): Promise<HarnessRuntimeDetails> {
    let launch: Awaited<ReturnType<typeof resolveHostExecutable>>
    try { launch = await resolveHostExecutable(this.product.command, this.config.binaryPath, this.config.env) }
    catch { return { status: 'unavailable' } }
    if (!probe) return { ...launch, status: 'resolved' }
    let child: SubprocessHandle | undefined
    try {
      const signal = AbortSignal.timeout(this.config.startupTimeoutMs)
      child = this.ctx.subprocess.spawn({
        argv: [launch.executable, '--version'], cwd: process.cwd(), env: this.config.env,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
        graceMs: this.config.disposeGraceMs, signal,
      })
      const outcome = await child.done
      signal.throwIfAborted()
      const text = child.collected.stdout?.readFrom(0).text ?? ''
      const version = /\b(\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?)(?:\s|$)/iu.exec(text)?.[1]
      return outcome.exitCode === 0 && version !== undefined ? { ...launch, status: 'verified', version } : { ...launch, status: 'probe-failed' }
    } catch {
      return { ...launch, status: 'probe-failed' }
    } finally {
      if (child !== undefined) { child.terminate(); await child.waitForExit() }
    }
  }

  /** Execute one prompt on a new ACP connection; load the existing native session when bound. */
  async runTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    if (request.permission.sandbox !== 'danger-full-access' || request.permission.approval !== 'ask'
      || request.permission.autoApprove || !request.permission.network) {
      throw new Error(`${this.product.name} ACP requires DSH full access, network access, and interactive approval; it cannot enforce the DSH sandbox.`)
    }
    if (request.mode !== 'default' || request.effort !== undefined || request.replacesRange !== undefined
      || request.replacesTurnId !== undefined || request.replacesPromptUuid !== undefined || request.rewindToUuid !== undefined) {
      throw new Error(`${this.product.name} ACP does not support DSH plan mode, reasoning overrides, or editing prior native turns.`)
    }
    const key = String(request.dshSessionId)
    if (this.disposed || this.active.has(key)) throw new Error('ACP session is unavailable or already running')
    request.signal.throwIfAborted()
    const launch = await resolveHostExecutable(this.product.command, this.config.binaryPath, this.config.env)
    request.signal.throwIfAborted()
    if (this.disposed || this.active.has(key)) throw new Error('ACP session is unavailable or already running')
    const child = this.ctx.subprocess.spawn({
      argv: [launch.executable, ...this.product.argv], cwd: request.cwd, env: this.config.env,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 4096 } }, graceMs: this.config.disposeGraceMs,
    })
    const active: { child: SubprocessHandle; connection?: AcpConnection } = { child }
    this.active.set(key, active)
    void child.done.then(() => active.connection?.close(new Error('ACP process exited')), () => active.connection?.close(new Error('ACP process failed')))
    let sessionId: string | undefined
    let prompting = false
    const approvalLifetime = new AbortController()
    const approvalSignal = AbortSignal.any([request.signal, approvalLifetime.signal])
    const cancel = () => {
      if (prompting && sessionId !== undefined) {
        try { active.connection?.notify('session/cancel', { sessionId }) }
        catch { /* Termination in finally still stops the child when the pipe is closed. */ }
      }
    }
    request.signal.addEventListener('abort', cancel, { once: true })
    try {
      if (child.stdin === undefined || child.stdout === undefined) throw new Error('ACP subprocess did not expose stdio')
      const tools = new Set<string>()
      let ordinal = 0
      let text = ''
      let thought = ''
      const prefix = `acp:${(request.binding?.cursor ?? 0) + 1}`
      const flush = (phase: 'commentary' | 'final') => {
        if (text === '' && thought === '') return
        request.emit({ type: 'assistant', id: `${prefix}:${ordinal}`, phase, content: [
          ...(thought === '' ? [] : [{ type: 'reasoning' as const, text: thought }]),
          ...(text === '' ? [] : [{ type: 'text' as const, text }]),
        ] })
        text = ''; thought = ''; ordinal += 1
      }
      const connection = new AcpConnection(child.stdin, child.stdout, async (method, params, isRequest) => {
        const frame = acpObject(params)
        if (isRequest && method === 'session/request_permission') {
          if (!prompting || frame?.sessionId !== sessionId || approvalSignal.aborted || !Array.isArray(frame?.options)) return cancelled
          const call = acpObject(frame.toolCall)
          const allow = frame.options.map(acpObject).find(option => option?.kind === 'allow_once' && typeof option.optionId === 'string')
          const reject = frame.options.map(acpObject).find(option => option?.kind === 'reject_once' && typeof option.optionId === 'string')
          if (typeof call?.toolCallId !== 'string' || allow === undefined) return cancelled
          const approved = await request.interaction.approve({
            nativeCallId: `${prefix}:${call.toolCallId}`, toolName: typeof call.title === 'string' ? call.title : 'ACP tool',
            arguments: call.rawInput, signal: approvalSignal,
          })
          const chosen = approved ? allow : reject
          return approvalSignal.aborted || chosen === undefined ? cancelled : { outcome: { outcome: 'selected', optionId: chosen.optionId } }
        }
        if (isRequest) throw new Error('Unsupported ACP client method')
        if (method !== 'session/update' || !prompting || frame?.sessionId !== sessionId) return
        const update = acpObject(frame?.update)
        const kind = update?.sessionUpdate
        if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
          const delta = contentText(update?.content)
          if (delta === '') return
          const reasoning = kind === 'agent_thought_chunk'
          if (reasoning) thought += delta
          else text += delta
          request.emit({ type: 'assistant-delta', id: `${prefix}:${ordinal}`, text: delta, ...(reasoning ? { channel: 'reasoning' as const } : {}) })
        } else if ((kind === 'tool_call' || kind === 'tool_call_update') && typeof update?.toolCallId === 'string') {
          const id = `${prefix}:${update.toolCallId}`
          if (!tools.has(id)) {
            flush('commentary')
            tools.add(id)
            request.emit({ type: 'tool-started', id, name: typeof update.title === 'string' ? update.title : 'ACP tool', arguments: update.rawInput ?? {} })
          }
          if (update.status === 'completed' || update.status === 'failed') {
            const blocks = Array.isArray(update.content) ? update.content.map(item => contentText(acpObject(item)?.content)).filter(Boolean) : []
            const output = blocks.join('\n') || (typeof update.rawOutput === 'string' ? update.rawOutput : '')
            request.emit({ type: 'tool-completed', id, output, isError: update.status === 'failed' })
          }
        }
      })
      active.connection = connection
      const startup = AbortSignal.any([request.signal, AbortSignal.timeout(this.config.startupTimeoutMs)])
      const initialized = acpObject(await connection.request('initialize', {
        protocolVersion: 1, clientCapabilities: {},
        clientInfo: { name: 'dsh-together', version: codexIntegrationVersion() },
      }, startup))
      if (initialized?.protocolVersion !== 1) throw new Error('Unsupported ACP protocol version')
      const capabilities = acpObject(initialized.agentCapabilities)
      if (request.images.length > 0 && acpObject(capabilities?.promptCapabilities)?.image !== true) {
        throw new Error(`${this.product.name} did not advertise ACP image support`)
      }
      const mcpServers = [
        ...(request.federatedMcp === undefined ? [] : [mcpEntry('dsh-federated', request.federatedMcp)]),
        ...(request.remoteMcp === undefined ? [] : [mcpEntry('dsh-remote', request.remoteMcp)]),
      ]
      let opened: Record<string, unknown> | undefined
      if (request.binding === undefined) {
        opened = acpObject(await connection.request('session/new', { cwd: request.cwd, mcpServers }, startup))
        if (typeof opened?.sessionId !== 'string' || opened.sessionId.length === 0) throw new Error('ACP did not return a session ID')
        sessionId = opened.sessionId
      } else {
        if (capabilities?.loadSession !== true) throw new Error(`${this.product.name} did not advertise ACP session/load; the existing thread was not replaced`)
        sessionId = request.binding.nativeSessionId
        opened = acpObject(await connection.request('session/load', { sessionId, cwd: request.cwd, mcpServers }, startup))
      }
      const model = request.model ?? this.config.model
      const binding = { nativeSessionId: sessionId, cursor: request.binding?.cursor ?? 0, updatedAt: new Date().toISOString(), ...(model === undefined ? {} : { model }) }
      if (request.binding === undefined) {
        if (request.persistBinding !== undefined) await request.persistBinding(binding)
        else request.onBinding?.(binding)
      }
      if (model !== undefined) {
        const options: unknown[] = Array.isArray(opened?.configOptions) ? opened.configOptions : []
        const option = options.map(acpObject).find(item => item?.category === 'model' && typeof item.id === 'string')
        if (option !== undefined) await connection.request('session/set_config_option', { sessionId, configId: option.id, value: model }, startup)
        else await connection.request('session/set_model', { sessionId, modelId: model }, startup)
      }
      const textBlocks = [request.unifiedPrompt, request.customSystemPrompt,
        request.structuredHandoff?.context, request.structuredHandoff?.userText ?? request.prompt,
      ].filter((text): text is string => text !== undefined && text !== '').map(text => ({ type: 'text', text }))
      request.signal.throwIfAborted()
      const receipt = await request.structuredHandoff?.recordAttempt(sessionId)
      prompting = true
      const response = acpObject(await connection.request('session/prompt', { sessionId, prompt: [
        ...textBlocks,
        ...request.images.map(image => ({ type: 'image', data: Buffer.from(image.data).toString('base64'), mimeType: image.mediaType })),
      ] }, request.signal))
      prompting = false
      if (typeof response?.stopReason !== 'string' || !stopReasons.has(response.stopReason)) throw new Error('ACP returned an unknown turn stop reason')
      await receipt?.acknowledge(response.stopReason)
      flush('final')
      return { binding: { ...binding, cursor: binding.cursor + 1 }, status: response.stopReason === 'cancelled' ? 'interrupted' : 'completed' }
    } finally {
      request.signal.removeEventListener('abort', cancel)
      approvalLifetime.abort()
      active.connection?.close()
      child.terminate()
      try { await child.waitForExit() }
      finally { if (this.active.get(key) === active) this.active.delete(key) }
    }
  }

  /** Close all ACP connections and wait for their managed process ranges. */
  async dispose(): Promise<void> {
    this.disposed = true
    const active = [...this.active.values()]
    for (const { child, connection } of active) { connection?.close(); child.terminate() }
    await Promise.all(active.map(({ child }) => child.waitForExit()))
  }
}
