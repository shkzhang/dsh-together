/** Read account allowance from official, no-prompt CLI operations. */
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { get as httpGet, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { Message, StreamMessageReader, StreamMessageWriter, type RequestMessage } from 'vscode-jsonrpc/node.js'
import { antigravityQuota, copilotQuota, openCodeQuota, type QuotaValues } from '../native-quota.ts'
import { acpObject } from './acp-connection.ts'
import type { AcpProviderConfig } from './acp.ts'

const quotaCommands = {
  antigravity: ['--settings', '{"disableSlashCommands":false}', '--print', '/usage'],
  copilot: ['--server', '--stdio', '--no-auto-update'],
  opencode: ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'],
} as const

const MAX_USAGE_REPORT_BYTES = 16 * 1024

async function copilotAccountQuota(child: SubprocessHandle, signal: AbortSignal): Promise<QuotaValues> {
  if (child.stdout === undefined || child.stdin === undefined) throw new Error('Copilot quota server did not expose stdio')
  const reader = new StreamMessageReader(child.stdout)
  const writer = new StreamMessageWriter(child.stdin)
  let receive: ((message: Message) => void) | undefined
  const listening = reader.listen(message => receive?.(message))
  function request(id: number, method: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      let settled = false
      const cleanup = () => {
        settled = true
        receive = undefined
        signal.removeEventListener('abort', abort)
        close.dispose()
        error.dispose()
      }
      const fail = (reason: unknown) => {
        if (settled) return
        cleanup()
        reject(reason)
      }
      const abort = () => fail(signal.reason)
      const close = reader.onClose(() => fail(new Error('Copilot quota server closed its stream')))
      const error = reader.onError(fail)
      signal.addEventListener('abort', abort, { once: true })
      receive = message => {
        if (message.jsonrpc !== '2.0' || !Message.isResponse(message) || message.id !== id) return
        cleanup()
        if (message.error !== undefined) reject(new Error('Copilot quota request failed'))
        else resolve(message.result)
      }
      const request: RequestMessage = { jsonrpc: '2.0', id, method, params: {} }
      void writer.write(request).catch(fail)
    })
  }
  try {
    const handshake = acpObject(await request(1, 'connect'))
    if (handshake?.ok !== true || handshake.protocolVersion !== 3) throw new Error('Unsupported Copilot SDK protocol')
    return copilotQuota(await request(2, 'account.getQuota'))
  } finally {
    listening.dispose()
    reader.dispose()
    writer.dispose()
  }
}

function readLeaseLine(stdout: Readable, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    let text = ''
    const cleanup = () => {
      stdout.off('data', data).off('end', ended).off('close', ended).off('error', fail)
      signal.removeEventListener('abort', aborted)
    }
    const fail = (error: Error) => { cleanup(); reject(error) }
    const ended = () => fail(new Error('OpenCode server exited without issuing a lease'))
    const aborted = () => { cleanup(); reject(signal.reason) }
    const data = (chunk: Buffer) => {
      const newline = chunk.indexOf(10)
      text += chunk.subarray(0, newline < 0 ? chunk.length : newline).toString('latin1')
      if (text.length > MAX_USAGE_REPORT_BYTES) fail(new Error('OpenCode lease report is too large'))
      else if (newline >= 0) { cleanup(); resolve(text) }
    }
    stdout.on('data', data).once('end', ended).once('close', ended).once('error', fail)
    signal.addEventListener('abort', aborted, { once: true })
    if (stdout.readableEnded || stdout.destroyed) ended()
  })
}

async function openCodeAccountQuota(child: SubprocessHandle, password: string, signal: AbortSignal): Promise<QuotaValues> {
  if (child.stdout === undefined || child.stdin === undefined) throw new Error('OpenCode quota server did not expose stdio')
  const lease = acpObject(JSON.parse(await readLeaseLine(child.stdout, signal)))
  const address = typeof lease?.url === 'string' ? /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/u.exec(lease.url) : null
  const port = Number(address?.[1])
  if (address === null || port > 65535) throw new Error('Invalid OpenCode local server address')
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    httpGet({ host: '127.0.0.1', port, path: '/api/experimental/usage/limits',
      auth: `opencode:${password}`, agent: false, signal }, resolve).on('error', reject)
  })
  try {
    if (response.statusCode !== 200) return { windows: [] }
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of response) {
      if (!Buffer.isBuffer(chunk)) throw new Error('Invalid OpenCode quota response')
      bytes += chunk.length
      if (bytes > MAX_USAGE_REPORT_BYTES) throw new Error('OpenCode quota response is too large')
      chunks.push(chunk)
    }
    return openCodeQuota(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } finally { response.destroy() }
}

/** Run a native CLI command in a scratch directory without creating an agent turn.
 * @param ctx Host subprocess service owner.
 * @param product CLI to launch for account quota.
 * @param executable Resolved path already used for model discovery.
 * @param config Same environment and process teardown settings as the ACP adapter.
 * @param signal Deadline and provider lifetime.
 * @returns Allowance data exposed by the CLI, without its raw response. */
export async function readStandaloneCliQuota(
  ctx: Context, product: keyof typeof quotaCommands, executable: string, config: AcpProviderConfig, signal: AbortSignal,
): Promise<QuotaValues> {
  signal.throwIfAborted()
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-cli-quota-'))
  let child: SubprocessHandle | undefined
  try {
    signal.throwIfAborted()
    const password = product === 'opencode' ? randomBytes(32).toString('base64url') : undefined
    const env = password === undefined ? config.env
      : { ...config.env, OPENCODE_PASSWORD: password, OPENCODE_SERVER_PASSWORD: undefined }
    const stderr = { maxBytes: MAX_USAGE_REPORT_BYTES }
    child = ctx.subprocess.spawn({
      argv: [executable, ...quotaCommands[product]], cwd, env, signal, graceMs: config.disposeGraceMs,
      stdio: product === 'antigravity'
        ? { stdin: 'ignore', stdout: { maxBytes: MAX_USAGE_REPORT_BYTES }, stderr }
        : { stdin: 'pipe', stdout: 'pipe', stderr },
    })
    if (product === 'copilot') return await copilotAccountQuota(child, signal)
    if (password !== undefined) return await openCodeAccountQuota(child, password, signal)
    const outcome = await child.done
    signal.throwIfAborted()
    const report = child.collected.stdout?.readFrom(0)
    if (outcome.exitCode !== 0 || outcome.signal !== null || report === undefined || report.lossy) return { windows: [] }
    return antigravityQuota(report.text)
  } finally {
    try {
      if (child !== undefined) { child.terminate(); await child.waitForExit() }
    } finally { await rm(cwd, { recursive: true, force: true }) }
  }
}
