import { describe, expect, it } from 'vitest'
import { executeSharedJobTool } from '../src/job-tools.ts'
import type { ServiceLookup } from '../src/permissions.ts'

const AGENT = { id: 'agent-1', status: 'running' }
const SIGNAL = new AbortController().signal

interface ExecutedCall {
  readonly name: string
  readonly arguments: unknown
  readonly agent: unknown
}

/** A lookup whose tools service records the registry dispatch. */
function lookupWith(result: { readonly isError?: boolean; readonly text: string }): {
  lookup: ServiceLookup
  executed: ExecutedCall[]
} {
  const executed: ExecutedCall[] = []
  const lookup = {
    get(name: string) {
      if (name !== 'tools') return undefined
      return {
        // The service settles a batch; a shared call is one element of it.
        execute(input: { calls: { id: string; name: string; arguments: unknown }[]; agent: unknown }) {
          const call = input.calls[0]
          executed.push({ name: call.name, arguments: call.arguments, agent: input.agent })
          return Promise.resolve({
            results: [{
              callId: call.id,
              result: { isError: result.isError, content: [{ type: 'text', text: result.text }] },
            }],
          })
        },
      }
    },
  } as unknown as ServiceLookup
  return { lookup, executed }
}

const OUTCOME = { text: 'started background job job-1' }

describe('executeSharedJobTool', () => {
  it('passes unknown tools through as undefined so the poller falls through', async () => {
    const { lookup } = lookupWith(OUTCOME)
    await expect(executeSharedJobTool(lookup, {
      tool: 'dsh_goal_update', args: {}, agent: AGENT, signal: SIGNAL, callId: 'call-1',
    })).resolves.toBeUndefined()
  })

  it('refuses a run without a command', async () => {
    const { lookup, executed } = lookupWith(OUTCOME)
    const outcome = await executeSharedJobTool(lookup, {
      tool: 'dsh_job_run', args: { description: 'build' }, agent: AGENT, signal: SIGNAL, callId: 'call-1',
    })
    expect(outcome).toEqual({ ok: false, text: 'command is required' })
    expect(executed).toEqual([])
  })

  it('starts a background bash job with a default description derived from the command', async () => {
    const { lookup, executed } = lookupWith(OUTCOME)
    const outcome = await executeSharedJobTool(lookup, {
      tool: 'dsh_job_run', args: { command: 'pnpm run build' }, agent: AGENT, signal: SIGNAL, callId: 'call-1',
    })
    expect(outcome).toEqual({ ok: true, text: 'started background job job-1', content: [{ type: 'text', text: 'started background job job-1' }] })
    expect(executed).toEqual([{
      name: 'bash',
      arguments: { command: 'pnpm run build', description: 'pnpm run build', run_in_background: true },
      agent: AGENT,
    }])
  })

  it('forwards the description and workdir on a run', async () => {
    const { lookup, executed } = lookupWith(OUTCOME)
    await executeSharedJobTool(lookup, {
      tool: 'dsh_job_run',
      args: { command: 'make test', description: 'suite', workdir: 'sub/dir' },
      agent: AGENT,
      signal: SIGNAL,
      callId: 'call-1',
    })
    expect(executed[0]?.arguments).toEqual({
      command: 'make test', description: 'suite', run_in_background: true, workdir: 'sub/dir',
    })
  })

  it('requires job_id on output and kill', async () => {
    const { lookup, executed } = lookupWith(OUTCOME)
    const output = await executeSharedJobTool(lookup, {
      tool: 'dsh_job_output', args: { wait: true }, agent: AGENT, signal: SIGNAL, callId: 'call-1',
    })
    expect(output).toEqual({ ok: false, text: 'dsh_job_output requires job_id' })
    const kill = await executeSharedJobTool(lookup, {
      tool: 'dsh_job_kill', args: {}, agent: AGENT, signal: SIGNAL, callId: 'call-1',
    })
    expect(kill).toEqual({ ok: false, text: 'dsh_job_kill requires job_id' })
    expect(executed).toEqual([])
  })

  it('relays job_output with the wait window and job_kill with its reason', async () => {
    const { lookup, executed } = lookupWith(OUTCOME)
    await executeSharedJobTool(lookup, {
      tool: 'dsh_job_output', args: { job_id: 'job-1', wait: true, timeout_ms: 30_000 },
      agent: AGENT, signal: SIGNAL, callId: 'call-1',
    })
    await executeSharedJobTool(lookup, {
      tool: 'dsh_job_kill', args: { job_id: 'job-1', reason: 'stale build' },
      agent: AGENT, signal: SIGNAL, callId: 'call-2',
    })
    expect(executed).toEqual([
      { name: 'job_output', arguments: { job_id: 'job-1', wait: true, timeout_ms: 30_000 }, agent: AGENT },
      { name: 'job_kill', arguments: { job_id: 'job-1', reason: 'stale build' }, agent: AGENT },
    ])
  })
})
