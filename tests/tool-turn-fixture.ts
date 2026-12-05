/** Inert plumbing for legacy provider fixtures; native admission/policy is tested separately. */
import type { Context } from '@deepseek-ai/cordis'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export function sharedToolEnvelope(directory: string) {
  const { sessionId, turnId } = JSON.parse(readFileSync(join(directory, 'shared-tools.json'), 'utf8')) as { sessionId: string; turnId: string }
  return { sessionId, turnId, source: 'session-bound' as const }
}

export function testPreStep<Result>(ctx: Context, carrier: unknown, event: 'agent/pre-step',
  payload: object, next: () => Result | Promise<Result>): Promise<Result> {
  // Preserve absence/broken services. This helper supplies only a captured native selection.
  const dispatch = ctx.waterfall.bind(ctx) as (...args: unknown[]) => Promise<Result>
  return dispatch(carrier, event, { modelSelection: { provider: 'fixture', model: 'deepseek-v4.1-flash' }, ...payload }, next)
}
