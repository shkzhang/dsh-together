/** Read the official Cursor TUI's built-in usage panel without sending a model prompt. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessTerminalHandle } from '@deepseek-ai/dsh-subprocess'
import { quotaResetDay, type NativeQuotaWindow, type QuotaValues } from '../native-quota.ts'
import type { AcpProviderConfig } from './acp.ts'

const COMPLETION = /→ +\/usage +Show plan and on-demand usage(?:\s|$)/u
const REPORT = /Monthly plan and on-demand usage[\s\S]*?\bOn-Demand +\S/u
const FAILURE = /(?:Failed to load usage data:|Not logged in\. Run \/login first\.|Usage details are not available for this plan in the CLI\.)/u
const MAX_SCREEN_BYTES = 128 * 1024
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const POOLS = [ ['Included', 'cursorIncluded'], ['Auto', 'cursorAuto'], ['API', 'cursorApi'] ] as const

function waitForScreen(terminal: SubprocessTerminalHandle, expected: RegExp, signal: AbortSignal, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const output = terminal.output
    const decoder = new StringDecoder('utf8')
    let raw = ''
    let bytes = 0
    const cleanup = () => {
      output.off('data', read).off('end', ended).off('close', ended).off('error', fail)
      signal.removeEventListener('abort', aborted)
    }
    const fail = (error: unknown) => { cleanup(); reject(error) }
    const aborted = () => fail(signal.reason)
    const ended = () => fail(new Error('Cursor usage terminal closed'))
    const read = (chunk: Buffer | string) => {
      bytes += Buffer.byteLength(chunk)
      if (bytes > MAX_SCREEN_BYTES) return fail(new Error('Cursor usage screen is too large'))
      raw += typeof chunk === 'string' ? chunk : decoder.write(chunk)
      const screen = stripVTControlCharacters(raw)
      if (FAILURE.test(screen)) return fail(new Error('Cursor did not return plan quota'))
      if (expected.test(screen)) { cleanup(); resolve(screen) }
    }
    signal.addEventListener('abort', aborted, { once: true })
    output.once('end', ended).once('close', ended).once('error', fail).on('data', read)
    if (output.readableEnded || output.destroyed) ended()
    else if (input !== undefined) void terminal.write(input).catch(fail)
  })
}

/**
 * Decode the individual-plan rows without inferring an absent pool or a reset time.
 * @param screen - plain text from the official English usage panel.
 * @returns Quota rows, or no rows when the panel is not recognized.
 */
export function parseCursorQuota(screen: string): QuotaValues {
  const panel = REPORT.exec(screen)?.[0]
  if (panel === undefined) return { windows: [] }
  const header = screen.slice(0, screen.indexOf(panel))
  const date = /\bUsage • [^\r\n]+?\bResets ([A-Z][a-z]{2}) ([0-9]{1,2})\b/u.exec(header)
  const resetsOn = date === null ? undefined : quotaResetDay({ month: MONTHS.indexOf(date[1]!) + 1, day: Number(date[2]) })
  const windows: NativeQuotaWindow[] = []
  for (const [name, pool] of POOLS) {
    const row = new RegExp(`(?:^|[\\r\\n]) +${name} +([0-9]+(?:\\.[0-9]+)?)% used\\b`, 'u').exec(panel)
    if (row === null || !Number.isFinite(Number(row[1]))) continue
    windows.push({ pool, period: 'month', usedPercent: Number(row[1]), ...(resetsOn === undefined ? {} : { resetsOn }) })
  }
  return { windows }
}

/**
 * Use a bounded PTY interaction with a newly created empty workspace.
 * @param ctx - owner of the managed subprocess service.
 * @param argv - Resolved executable prefix used by the Cursor ACP provider.
 * @param config - provider launch configuration.
 * @param signal - quota lookup deadline and provider shutdown signal.
 * @returns Only the visible account quota values; no terminal transcript is retained.
 */
export async function readCursorCliQuota(ctx: Context, argv: readonly [string, ...string[]], config: AcpProviderConfig, signal: AbortSignal): Promise<QuotaValues> {
  if (typeof ctx.subprocess.spawnTerminal !== 'function') return { windows: [] }
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-cursor-quota-'))
  let terminal: SubprocessTerminalHandle | undefined
  try {
    signal.throwIfAborted()
    terminal = await ctx.subprocess.spawnTerminal({ argv: [...argv, '--trust', '--mode', 'ask'], cwd,
      env: { ...config.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' },
      rows: 40, cols: 120, terminalType: 'xterm-256color', graceMs: config.disposeGraceMs, signal })
    void terminal.done.catch(() => { /* The output stream and deadline settle the read. */ })
    await waitForScreen(terminal, /\bAsk \(shift\+tab to cycle\)/u, signal)
    // Cursor can render its mode before it accepts input.
    if (config.quotaWarmupMs > 0) await delay(config.quotaWarmupMs, undefined, { signal })
    // Submit only after Cursor confirms that its built-in command is selected.
    await waitForScreen(terminal, COMPLETION, signal, '/usage')
    return parseCursorQuota(await waitForScreen(terminal, REPORT, signal, '\r'))
  } finally {
    try { await terminal?.terminate() }
    finally { await rm(cwd, { recursive: true, force: true }) }
  }
}
