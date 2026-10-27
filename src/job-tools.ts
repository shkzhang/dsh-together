/**
 * Host-side execution of the auto-injected background-job tools. `dsh_job_run`
 * starts a workspace command through the registry `bash` tool's background
 * form and answers with the job id at once; `dsh_job_output` and `dsh_job_kill`
 * relay to the matching registry job tools. Every call executes with the
 * turn's own agent through the registry pipeline, so the job is owned by that
 * agent, sandbox and approval rules apply unchanged, and tool-jobs delivers
 * the completion notice to it in-session — which wakes an idle agent and, on
 * a federated session, reaches the harness as its next external turn.
 * @module dsh-federated-harness/job-tools
 */

import { executeDshTool } from './shared-tool-catalog.ts'
import type { ServiceLookup } from './permissions.ts'

/** The curated job tools and the registry tool each one dispatches to. */
const REGISTRY_TARGET: Readonly<Record<string, string>> = {
  dsh_job_run: 'bash',
  dsh_job_output: 'job_output',
  dsh_job_kill: 'job_kill',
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
    readonly signal: AbortSignal
    readonly callId: string
  },
): Promise<{ readonly ok: boolean; readonly text: string } | undefined> {
  const target = REGISTRY_TARGET[options.tool]
  if (target === undefined) return undefined
  const raw = (typeof options.args === 'object' && options.args !== null ? options.args : {}) as JobToolArgs
  let registryArgs: Record<string, unknown>
  if (options.tool === 'dsh_job_run') {
    const command = optionalText(raw.command)
    if (command === undefined) {
      return { ok: false, text: 'command is required' }
    }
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
      registryArgs = {
        job_id: jobId,
        ...(raw.wait === true ? { wait: true } : {}),
        ...(typeof raw.timeout_ms === 'number' ? { timeout_ms: raw.timeout_ms } : {}),
      }
    } else {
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
    signal: options.signal,
    callId: options.callId,
  })
}
