import { readFileSync } from 'node:fs'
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
import { CodexAppServerProtocol } from './codex-protocol.ts'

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
 * Rewrite the app-server's write-conflict refusal into an actionable message:
 * the same thread is already open in another Codex client, which the managed
 * provider cannot share.
 */
function describeStartFailure(error: unknown, binding: HarnessTurnRequest['binding']): Error {
  const message = error instanceof Error ? error.message : String(error)
  if (!/active writer/iu.test(message)) {
    return error instanceof Error ? error : new Error(message)
  }
  const thread = binding?.nativeSessionId ?? 'this thread'
  return new Error(
    `federated-harness: Codex ${thread} is already open in another Codex client, `
    + 'so the managed app-server cannot write to it. Close that client, start a new '
    + 'Codex session, or set codex.home in the Bundle config to give DSH its own '
    + 'isolated Codex home (DSH then keeps separate threads and never contends). '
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
      await protocol.initialize().catch((error: unknown) => {
        throw describeStartFailure(error, request.binding)
      })
      const result = await protocol.run(request.prompt, request.images, request.steering)
      return {
        status: result.status,
        binding: {
          nativeSessionId: result.nativeSessionId,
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
}
