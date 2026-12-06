/** Exact arguments for approvals raised inside one shared registry dispatch. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { actionText } from './tool-gate.ts'

interface SharedToolReview {
  readonly agent?: unknown
  readonly name: string
  readonly callId: string
  readonly arguments: unknown
}
const currentReview = new AsyncLocalStorage<SharedToolReview>()

/**
 * Keep bridge arguments available while the native pipeline asks for approval.
 * @param call Exact dispatched call and owning Agent.
 * @param work Native registry execution; its result and errors are unchanged.
 * @returns The native execution result.
 */
export function withSharedToolReview<T>(call: SharedToolReview, work: () => T): T {
  return currentReview.run(call, work)
}

/**
 * IPC ids need not match the external Harness's projected tool ids.
 * @param session Session owning the approval request.
 * @param name Registered tool name under review.
 * @param callId Native pipeline call id.
 * @returns Full action text only for this exact session, tool and call.
 */
export function sharedToolReviewAction(session: unknown, name: string, callId?: string): string | undefined {
  const call = currentReview.getStore()
  if (call === undefined || call.callId !== callId || call.name !== name) return undefined
  const agent = call.agent
  if (agent === null || typeof agent !== 'object' || !('session' in agent) || agent.session !== session) return undefined
  return actionText(call.arguments, Infinity)
}
