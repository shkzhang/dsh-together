import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { codexModelsFromList } from '../catalog.ts'
import type {
  HarnessProvider,
  HarnessProviderInfo,
  HarnessModelInfo,
  HarnessTurnRequest,
  HarnessTurnResult,
} from '../contracts.ts'
import { CodexIpcClient, codexIpcSocketPath } from './codex-ipc.ts'
import { runOwnedTurn, steerOwnedTurn } from './codex-owned.ts'
import { CodexAppServerProtocol, codexTurnInput, isActiveWriterConflict } from './codex-protocol.ts'

interface CodexManifest {
  readonly bin: { readonly codex: string }
}

/** Deployment-owned Codex process and thread settings. */
export interface CodexProviderConfig {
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
  readonly sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly approvalPolicy: 'untrusted' | 'on-request' | 'never'
  readonly disposeGraceMs: number
}

export function codexProviderInfo(models: readonly HarnessModelInfo[], defaultModel?: string): HarnessProviderInfo {
  return {
  id: 'codex',
  name: 'Codex',
  transport: 'managed-cli',
  capabilities: [
    { id: 'native-session-resume', availability: 'native', detail: 'Persistent Codex thread id is resumed on later DSH turns.' },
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

let bin: string | undefined

/** Turn one provider-level home setting into the child process environment. */
function spawnEnv(config: CodexProviderConfig): Record<string, string> {
  return config.home === undefined
    ? config.env
    : { ...config.env, CODEX_HOME: config.home }
}

/**
 * Rewrite the app-server's write-conflict refusal into an actionable message
 * for the case the attached-owner path cannot take either: the same thread is
 * open in another Codex client and that client did not accept the turn.
 */
function describeStartFailure(error: unknown, binding: HarnessTurnRequest['binding']): Error {
  const message = error instanceof Error ? error.message : String(error)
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

function codexArgv(): string[] {
  if (bin === undefined) {
    const packageJson = createRequire(import.meta.url).resolve('@openai/codex/package.json')
    const manifest = JSON.parse(readFileSync(packageJson, 'utf8')) as CodexManifest
    bin = resolve(dirname(packageJson), manifest.bin.codex)
  }
  return [process.execPath, bin, 'app-server', '--stdio']
}

async function dispose(protocol: CodexAppServerProtocol, child: SubprocessHandle): Promise<void> {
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

/** Persistent-thread Codex provider over one managed app-server process per turn. */
export class CodexManagedProvider implements HarnessProvider {
  readonly info: HarnessProviderInfo

  constructor(
    private readonly ctx: Context,
    private readonly config: CodexProviderConfig,
  ) {
    this.info = codexProviderInfo(config.models, config.model)
  }

  /** Read the signed-in account's Codex model catalog from the app server. */
  async listModels(): Promise<readonly HarnessModelInfo[]> {
    const child = this.ctx.subprocess.spawn({
      argv: codexArgv(),
      cwd: process.cwd(),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: this.config.disposeGraceMs,
      env: spawnEnv(this.config),
      signal: AbortSignal.timeout(MODEL_PROBE_TIMEOUT_MS),
    })
    const transport = new JsonRpcLineTransport(
      child.stdout as NonNullable<SubprocessHandle['stdout']>,
      child.stdin as NonNullable<SubprocessHandle['stdin']>,
    )
    try {
      transport.start()
      await transport.request('initialize', {
        clientInfo: { name: 'dsh-federated-harness', title: 'DSH Federated Harness', version: '0.1.0' },
        capabilities: { experimentalApi: false, requestAttestation: false },
      })
      transport.notify('initialized')
      await transport.flush()
      return codexModelsFromList(await transport.request('model/list', {}))
    } finally {
      transport.close()
      try {
        child.stdin?.end()
      } catch {
        // The managed range below remains the cleanup authority after concurrent stdin closure.
      }
      child.terminate()
      await child.waitForExit().catch(() => {})
      await child.done.catch(() => {})
    }
  }

  async runTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    const child = this.ctx.subprocess.spawn({
      argv: codexArgv(),
      cwd: request.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: this.config.disposeGraceMs,
      env: spawnEnv(this.config),
      signal: request.signal,
    })
    const protocol = new CodexAppServerProtocol(
      child.stdout as NonNullable<SubprocessHandle['stdout']>,
      child.stdin as NonNullable<SubprocessHandle['stdin']>,
      {
        cwd: request.cwd,
        mode: request.mode,
        sandbox: this.config.sandbox,
        approvalPolicy: this.config.approvalPolicy,
        interaction: request.interaction,
        signal: request.signal,
        emit: request.emit,
        ...((request.model ?? this.config.model) === undefined ? {} : { model: request.model ?? this.config.model }),
        ...((request.effort ?? this.config.effort) === undefined ? {} : { effort: request.effort ?? this.config.effort }),
        ...(request.binding === undefined ? {} : { binding: request.binding }),
      },
    )
    const onAbort = (): void => { protocol.interrupt() }
    request.signal.addEventListener('abort', onAbort, { once: true })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      this.ctx.logger.debug('federated-harness Codex stderr: %s', String(chunk).trimEnd())
    })
    try {
      try {
        await protocol.initialize()
      } catch (error: unknown) {
        const owned = await this.runOwnedTurn(request, protocol, error)
        if (owned === undefined) throw describeStartFailure(error, request.binding)
        return owned
      }
      // An edited message replaces the turn it rewrote instead of stacking on
      // top of it, so the product's next request cannot see both.
      if (request.replacesTurnId !== undefined && request.binding !== undefined) {
        await protocol.revert(request.binding.nativeSessionId, request.replacesTurnId)
      }
      const result = await protocol.run(request.prompt, request.images, request.steering)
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
      await dispose(protocol, child)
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
    if (this.config.attachedOwner === false || threadId === undefined || !isActiveWriterConflict(cause)) {
      return undefined
    }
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
          input: codexTurnInput(message.text, message.images),
          cwd: request.cwd,
        })
      })
      let outcome: Awaited<ReturnType<typeof runOwnedTurn>>
      try {
        outcome = await runOwnedTurn({
          threadId,
          text: request.prompt,
          input: codexTurnInput(request.prompt, request.images),
          cwd: request.cwd,
          ...(model === undefined ? {} : { model }),
          ...(effort === undefined ? {} : { effort }),
          signal: request.signal,
          emit: request.emit,
          ipc,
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
