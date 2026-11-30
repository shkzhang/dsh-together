/** Verify a candidate without opening a coding session or sending a prompt. */
import { tmpdir } from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { type AcpProduct, type AcpProviderConfig, initializeAcp } from './providers/acp.ts'
import { AcpConnection, AcpRequestError, acpObject } from './providers/acp-connection.ts'
import { type CodexProviderConfig } from './providers/codex.ts'
import { resolveCodexLaunch } from './providers/codex-launch.ts'
import { codexInitializeParams } from './providers/codex-protocol.ts'
import { resolveCursorLaunch } from './providers/cursor-launch.ts'

type ProbeConfig = { readonly kind: 'codex'; readonly config: CodexProviderConfig }
  | { readonly kind: 'acp'; readonly config: AcpProviderConfig; readonly product: AcpProduct }

function reportedVersion(line: string, expected: string): boolean {
  return line.split(/\s+/u).some(word => word === expected || word === `v${expected}`
    || word === `${expected}.` || word === `v${expected}.`)
}

/**
 * @param ctx - Host managed subprocess service.
 * @param probe - The same adapter configuration used for normal launches.
 * @param executable - The staged file to verify, not the active executable.
 * @param version - Exact official version offered in the settings confirmation.
 * @param signal - Lifetime for the install operation.
 * @returns Version, protocol or authentication failure, or readiness to activate.
 */
export async function verifyCli(ctx: Context, probe: ProbeConfig, executable: string, version: string, signal: AbortSignal) {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-together-cli-check-'))
  let child: SubprocessHandle | undefined
  let phase: 'version-failed' | 'protocol-failed' = 'version-failed'
  let close: (() => void) | undefined
  const stop = async () => {
    close?.()
    close = undefined
    const running = child
    child = undefined
    if (running !== undefined) {
      running.terminate()
      await running.waitForExit()
    }
  }
  try {
    const launch = probe.kind === 'codex'
      ? await resolveCodexLaunch({ ...probe.config, binaryPath: executable })
      : probe.product.id === 'cursor'
        ? await resolveCursorLaunch(executable, probe.config.env)
        : { argv: [executable] as const, env: probe.config.env }
    // OpenCode's installer is separate from its ACP transport; don't update during the probe.
    const env = probe.kind === 'acp' && probe.product.id === 'opencode' ? { ...launch.env, OPENCODE_DISABLE_AUTOUPDATE: 'true' } : launch.env
    const noUpdate = probe.kind === 'acp' && probe.product.id === 'grok' ? ['--no-auto-update'] : []
    const versionSignal = AbortSignal.any([signal, AbortSignal.timeout(probe.kind === 'codex' ? probe.config.versionProbeTimeoutMs : probe.config.startupTimeoutMs)])
    child = ctx.subprocess.spawn({
      argv: [...launch.argv, ...noUpdate, '--version'], cwd, env, signal: versionSignal, graceMs: probe.config.disposeGraceMs,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 2048 }, stderr: { maxBytes: 2048 } },
    })
    const result = await child.done
    versionSignal.throwIfAborted()
    const reported = child.collected.stdout?.readFrom(0).text ?? ''
    if (result.exitCode !== 0 || !reportedVersion(reported, version)) return 'version-failed' as const
    await stop()

    phase = 'protocol-failed'
    const handshake = AbortSignal.any([signal, AbortSignal.timeout(probe.kind === 'codex' ? 15_000 : probe.config.startupTimeoutMs)])
    child = ctx.subprocess.spawn({
      argv: [...launch.argv, ...(probe.kind === 'codex' ? ['app-server'] : probe.product.argv)], cwd, env, signal: handshake,
      graceMs: probe.config.disposeGraceMs, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 2048 } },
    })
    if (child.stdin === undefined || child.stdout === undefined) return phase
    if (probe.kind === 'codex') {
      const transport = new JsonRpcLineTransport(child.stdout, child.stdin)
      close = () => transport.close()
      transport.start()
      const initialized = acpObject(await transport.request('initialize', codexInitializeParams(version), handshake))
      if (initialized === undefined) return phase
      transport.notify('initialized')
      await transport.flush()
    } else {
      const transport = new AcpConnection(child.stdin, child.stdout, async () => { throw new Error('No host capabilities in CLI verification') })
      close = () => transport.close()
      await initializeAcp(transport, handshake, probe.product.id === 'cursor', probe.product.id === 'opencode')
    }
    handshake.throwIfAborted()
    return 'ready' as const
  } catch (error) {
    if (error instanceof AcpRequestError && error.authenticationRequired) return 'authentication-required' as const
    ctx.logger.debug('federated-harness: CLI verification failed at %s: %s', phase, error)
    return phase
  } finally {
    try { await stop() }
    finally { await rm(cwd, { recursive: true, force: true }) }
  }
}
