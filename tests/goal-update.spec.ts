import { describe, expect, it } from 'vitest'
import { executeGoalUpdate } from '../src/goal-update.ts'
import type { ServiceLookup } from '../src/permissions.ts'

const AGENT = { id: 'agent-1', status: 'running' }
const SIGNAL = new AbortController().signal

interface ExecutedCall {
  readonly name: string
  readonly arguments: unknown
  readonly agent: unknown
}

/** A lookup whose goals service holds one goal and whose tools service records the dispatch. */
function lookupWith(options: {
  readonly goal?: { readonly id: string; readonly revision: number }
  /** Registry-shaped execute outcome; defaults to one text content block. */
  readonly result?: { readonly isError?: boolean; readonly text: string }
} = {}): { lookup: ServiceLookup; executed: ExecutedCall[] } {
  const executed: ExecutedCall[] = []
  const lookup = {
    get(name: string) {
      if (name === 'goals') {
        return {
          get(agent: unknown) {
            expect(agent).toBe(AGENT)
            return options.goal
          },
        }
      }
      if (name === 'tools') {
        return {
          // The service settles a batch; a shared call is one element of it.
          execute(input: { calls: { id: string; name: string; arguments: unknown }[]; agent: unknown }) {
            const call = input.calls[0]
            executed.push({ name: call.name, arguments: call.arguments, agent: input.agent })
            return Promise.resolve({
              results: [{
                callId: call.id,
                result: {
                  isError: options.result?.isError,
                  content: [{ type: 'text', text: options.result?.text ?? 'goal row' }],
                },
              }],
            })
          },
        }
      }
      return undefined
    },
  } as unknown as ServiceLookup
  return { lookup, executed }
}

describe('executeGoalUpdate', () => {
  it('reports a friendly failure when the goal service is absent', async () => {
    const outcome = await executeGoalUpdate({ get: () => undefined } as ServiceLookup, {
      agent: AGENT, args: { action: 'complete' }, signal: SIGNAL, callId: 'call-1',
    })
    expect(outcome).toEqual({ ok: false, text: 'the goal service is unavailable in this deployment' })
  })

  it('rejects unknown actions and blocked without a reason before touching the goal', async () => {
    const { lookup } = lookupWith({ goal: { id: 'goal-1', revision: 2 } })
    const badAction = await executeGoalUpdate(lookup, {
      agent: AGENT, args: { action: 'resume' }, signal: SIGNAL, callId: 'call-1',
    })
    expect(badAction.ok).toBe(false)
    const noReason = await executeGoalUpdate(lookup, {
      agent: AGENT, args: { action: 'blocked' }, signal: SIGNAL, callId: 'call-1',
    })
    expect(noReason).toEqual({ ok: false, text: 'reason is required with action blocked' })
  })

  it('reports a missing goal without dispatching', async () => {
    const { lookup, executed } = lookupWith({})
    const outcome = await executeGoalUpdate(lookup, {
      agent: AGENT, args: { action: 'complete' }, signal: SIGNAL, callId: 'call-1',
    })
    expect(outcome).toEqual({ ok: false, text: 'this session has no current goal to update' })
    expect(executed).toEqual([])
  })

  it('refuses a stale expected revision with the current revision named', async () => {
    const { lookup, executed } = lookupWith({ goal: { id: 'goal-1', revision: 3 } })
    const outcome = await executeGoalUpdate(lookup, {
      agent: AGENT, args: { action: 'complete', expected_revision: 2 }, signal: SIGNAL, callId: 'call-1',
    })
    expect(outcome.ok).toBe(false)
    expect(outcome.text).toContain('revision 3')
    expect(executed).toEqual([])
  })

  it('dispatches update_goal with the fresh current ref and relays the registry text', async () => {
    const { lookup, executed } = lookupWith({
      goal: { id: 'goal-1', revision: 4 },
      result: { text: '{"id":"goal-1","phase":"complete"}' },
    })
    const outcome = await executeGoalUpdate(lookup, {
      agent: AGENT, args: { action: 'complete' }, signal: SIGNAL, callId: 'call-1',
    })
    expect(outcome).toEqual({ ok: true, text: '{"id":"goal-1","phase":"complete"}', content: [{ type: 'text', text: '{"id":"goal-1","phase":"complete"}' }] })
    expect(executed).toEqual([{
      name: 'update_goal',
      arguments: { goal_id: 'goal-1', revision: 4, action: 'complete' },
      agent: AGENT,
    }])
  })

  it('carries the reason as blocked_reason on a blocked report', async () => {
    const { lookup, executed } = lookupWith({ goal: { id: 'goal-2', revision: 7 } })
    await executeGoalUpdate(lookup, {
      agent: AGENT, args: { action: 'blocked', reason: 'gateway quota exhausted' }, signal: SIGNAL, callId: 'call-1',
    })
    expect(executed).toEqual([{
      name: 'update_goal',
      arguments: { goal_id: 'goal-2', revision: 7, action: 'blocked', blocked_reason: 'gateway quota exhausted' },
      agent: AGENT,
    }])
  })

  it('relays an authority rejection from the registry as a failed outcome', async () => {
    const { lookup } = lookupWith({
      goal: { id: 'goal-1', revision: 1 },
      result: { isError: true, text: 'complete and blocked require a direct human turn or the current goal round' },
    })
    const outcome = await executeGoalUpdate(lookup, {
      agent: AGENT, args: { action: 'complete' }, signal: SIGNAL, callId: 'call-1',
    })
    expect(outcome).toEqual({
      ok: false,
      text: 'complete and blocked require a direct human turn or the current goal round',
      content: [{ type: 'text', text: 'complete and blocked require a direct human turn or the current goal round' }],
    })
  })
})
