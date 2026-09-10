import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type {
  HarnessProvider,
  HarnessProviderInfo,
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
  readonly env: Record<string, string>
  readonly sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly approvalPolicy: 'untrusted' | 'on-request' | 'never'
  readonly disposeGraceMs: number
}

const CODEX_INFO: HarnessProviderInfo = {
  id: 'codex',
  name: 'Codex',
  transport: 'managed-cli',
  capabilities: [
    { id: 'native-session-resume', availability: 'native', detail: 'Persistent Codex thread id is resumed on later DSH turns.' },
    { id: 'shell-and-file-tools', availability: 'native', detail: 'Codex executes its own CLI tools in the DSH workspace.' },
    { id: 'web-search', availability: 'native', detail: 'Codex app-server web search items are projected as DSH tools.' },
    { id: 'approvals', availability: 'bridged', detail: 'Codex approval requests use the DSH approval UI and audit log.' },
    { id: 'user-input', availability: 'bridged', detail: 'Codex structured questions use the DSH question UI.' },
    { id: 'image-generation', availability: 'conditional', detail: 'Native app-server image generation is retained when the selected Codex account exposes it; saved paths are projected into DSH.' },
    { id: 'computer-use', availability: 'unavailable', detail: 'Managed CLI has no Codex Desktop computer-use host; an attached native-host provider is required.' },
  ],
}

let bin: string | undefined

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

/** Persistent-thread Codex provider over one managed app-server process per turn. */
export class CodexManagedProvider implements HarnessProvider {
  readonly info = CODEX_INFO

  constructor(
    private readonly ctx: Context,
    private readonly config: CodexProviderConfig,
  ) {}

  async runTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    const child = this.ctx.subprocess.spawn({
      argv: codexArgv(),
      cwd: request.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: this.config.disposeGraceMs,
      env: this.config.env,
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
        ...(this.config.model === undefined ? {} : { model: this.config.model }),
        ...(request.binding === undefined ? {} : { binding: request.binding }),
      },
    )
    const onAbort = (): void => { protocol.interrupt() }
    request.signal.addEventListener('abort', onAbort, { once: true })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      this.ctx.logger.debug('federated-harness Codex stderr: %s', String(chunk).trimEnd())
    })
    try {
      await protocol.initialize()
      const result = await protocol.run(request.handoffPrompt)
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
