/**
 * Host-side execution of `dsh_goal_update`, the shared tool that lets an
 * external harness report goal progress — complete, blocked, or pause — on the
 * exact current goal. The call dispatches through DSH's real `update_goal`
 * registry tool with the turn's own agent, so every authority rule a native
 * model call runs under (open turn, direct human or exact goal round) applies
 * unchanged; this module only resolves the current goal ref the harness cannot
 * know and translates the harness-shaped arguments.
 * @module dsh-federated-harness/goal-update
 */

import { executeDshTool } from './shared-tool-catalog.ts'
import type { ServiceLookup } from './permissions.ts'

/** Goal state the update dispatch needs: the registry view's identity slice. */
interface CurrentGoal {
  readonly id: string
  readonly revision: number
}

/** The goal service surface this module reads, resolved from the host context. */
interface GoalsService {
  get(agent: unknown): CurrentGoal | undefined
}

/** Harness-facing actions, one-to-one with the `update_goal` actions they map to. */
const ACTIONS: readonly string[] = ['complete', 'blocked', 'pause']

/**
 * Execute one `dsh_goal_update` request on behalf of the harness.
 * @param lookup - host service lookup carrying `goals` and `tools`.
 * @param options - the turn's live agent, the harness arguments, and the
 *   registry execution identity.
 * @returns the outcome text the federated MCP server relays to the harness.
 */
export async function executeGoalUpdate(
  lookup: ServiceLookup,
  options: {
    readonly agent: unknown
    readonly args: unknown
    readonly signal: AbortSignal
    readonly callId: string
  },
): Promise<{ readonly ok: boolean; readonly text: string }> {
  const goals = lookup.get('goals') as GoalsService | undefined
  if (goals === undefined || typeof goals.get !== 'function') {
    return { ok: false, text: 'the goal service is unavailable in this deployment' }
  }
  const args = (typeof options.args === 'object' && options.args !== null ? options.args : {}) as {
    readonly action?: unknown
    readonly reason?: unknown
    readonly expected_revision?: unknown
  }
  const action = args.action
  if (typeof action !== 'string' || !ACTIONS.includes(action)) {
    return { ok: false, text: `action must be one of ${ACTIONS.join(', ')}` }
  }
  const reason = args.reason
  if (action === 'blocked' && (typeof reason !== 'string' || reason.trim().length === 0)) {
    return { ok: false, text: 'reason is required with action blocked' }
  }
  const goal = goals.get(options.agent)
  if (goal === undefined) {
    return { ok: false, text: 'this session has no current goal to update' }
  }
  if (args.expected_revision !== undefined
    && (typeof args.expected_revision !== 'number' || args.expected_revision !== goal.revision)) {
    return {
      ok: false,
      text: `stale goal revision: the current goal "${goal.id}" is at revision ${String(goal.revision)}; re-read it and retry`,
    }
  }
  return await executeDshTool(lookup, {
    name: 'update_goal',
    arguments: {
      goal_id: goal.id,
      revision: goal.revision,
      action,
      ...(action === 'blocked' ? { blocked_reason: reason } : {}),
    },
    agent: options.agent,
    signal: options.signal,
    callId: options.callId,
  })
}
