/**
 * Host-side execution of the auto-injected background-job tools. `dsh_job_run`
 * starts a workspace command through the active registry shell tool (`bash` on
 * Unix, `pwsh` on Windows) in its background form and answers with the job id
 * at once; `dsh_job_output` and `dsh_job_kill` relay to the matching registry
 * job tools. Every call executes with the turn's own agent through the registry
 * pipeline, so the job is owned by that agent, sandbox and approval rules apply
 * unchanged, and tool-jobs delivers the completion notice to it in-session —
 * which wakes an idle agent and, on a federated session, reaches the harness as
 * its next external turn.
 * @module dsh-federated-harness/job-tools
 */

import { dshToolCatalog, executeDshTool } from './shared-tool-catalog.ts'
import type { ServiceLookup } from './permissions.ts'
import type { ToolAdmission } from './shared-tool-turn.ts'

/** The curated job tools handled by this module. */
const JOB_TOOL_NAMES = new Set(['dsh_job_run', 'dsh_job_output', 'dsh_job_kill'])

/** Platform-ordered shell tool candidates for `dsh_job_run`. */
const SHELL_TOOL_ORDER = {
  win32: ['pwsh', 'bash'],
  unix: ['bash', 'pwsh'],
} as const

/**
 * Pick the registry shell tool to run a background command on. Checks the
 * currently admitted/registered catalog first (preferring `pwsh` on Windows and
 * `bash` on Unix, with cross-fallback when only the other is mounted) and falls
 * back to the platform default when the catalog is unavailable.
 */
export function resolveBackgroundShellTool(
  lookup: ServiceLookup,
  agent: unknown,
  toolSet?: ToolAdmission,
  platform: NodeJS.Platform = process.platform,
): 'bash' | 'pwsh' {
  const order = platform === 'win32' ? SHELL_TOOL_ORDER.win32 : SHELL_TOOL_ORDER.unix
  try {
    const available = new Set(dshToolCatalog(lookup, agent, toolSet).map(entry => entry.name))
    for (const candidate of order) {
      if (available.has(candidate)) return candidate
    }
  } catch {
    // Fall through to the platform default so executeDshTool surfaces any
    // admission or registry error directly.
  }
  return order[0]
}

/** Harness-shaped call arguments as received from the federated MCP server. */
interface JobToolArgs {
  readonly command?: unknown
  readonly description?: unknown
  readonly workdir?: unknown
  readonly job_id?: unknown
  readonly wait?: unknown
  readonly timeout_ms?: unknown
  readonly reason?: unknown
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

/**
 * Execute one curated job tool on behalf of the harness.
 * @returns the registry outcome text the federated MCP server relays, or
 *   `undefined` when `tool` is not one of the curated job tools.
 */
export async function executeSharedJobTool(
  lookup: ServiceLookup,
  options: {
    readonly tool: string
    readonly args: unknown
    readonly agent: unknown
    readonly toolSet?: ToolAdmission
    readonly signal: AbortSignal
    readonly callId: string
    readonly platform?: NodeJS.Platform
  },
): Promise<{ readonly ok: boolean; readonly text: string } | undefined> {
  if (!JOB_TOOL_NAMES.has(options.tool)) return undefined
  const raw = (typeof options.args === 'object' && options.args !== null ? options.args : {}) as JobToolArgs
  let target: string
  let registryArgs: Record<string, unknown>
  if (options.tool === 'dsh_job_run') {
    const command = optionalText(raw.command)
    if (command === undefined) {
      return { ok: false, text: 'command is required' }
    }
    target = resolveBackgroundShellTool(lookup, options.agent, options.toolSet, options.platform)
    registryArgs = {
      command,
      description: optionalText(raw.description) ?? command.slice(0, 80),
      run_in_background: true,
      ...(optionalText(raw.workdir) === undefined ? {} : { workdir: raw.workdir }),
    }
  } else {
    const jobId = optionalText(raw.job_id)
    if (jobId === undefined) {
      return { ok: false, text: `${options.tool} requires job_id` }
    }
    if (options.tool === 'dsh_job_output') {
      target = 'job_output'
      registryArgs = {
        job_id: jobId,
        ...(raw.wait === true ? { wait: true } : {}),
        ...(typeof raw.timeout_ms === 'number' ? { timeout_ms: raw.timeout_ms } : {}),
      }
    } else {
      target = 'job_kill'
      registryArgs = {
        job_id: jobId,
        ...(optionalText(raw.reason) === undefined ? {} : { reason: raw.reason }),
      }
    }
  }
  return await executeDshTool(lookup, {
    name: target,
    arguments: registryArgs,
    agent: options.agent,
    ...(options.toolSet === undefined ? {} : { toolSet: options.toolSet }),
    signal: options.signal,
    callId: options.callId,
  })
}
