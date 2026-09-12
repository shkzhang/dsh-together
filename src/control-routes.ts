/**
 * Host HTTP surface for the reviewer's settings panel and the review rows the
 * transcript shows. The Web client reads and writes through these routes
 * instead of a Typert namespace, because both consumers are plain browser
 * components on the same origin and the review feed is a poll.
 * @module dsh-federated-harness/control-routes
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_AUTO_APPROVE_SETTINGS,
  type AutoApproveReview, type AutoApproveReviewer, type AutoApproveSettings,
} from './auto-approve.ts'
import {
  AUTO_APPROVE_REVIEWS_ROUTE, AUTO_APPROVE_SETTINGS_ROUTE,
} from './invocations.ts'

export { CONTROL_ROUTE_PREFIX, AUTO_APPROVE_SETTINGS_ROUTE, AUTO_APPROVE_REVIEWS_ROUTE } from './invocations.ts'

/** Minimal HTTP request shape the route handler reads. */
interface RouteRequest {
  readonly method?: string
  readonly url?: string
  on(event: 'data', listener: (chunk: unknown) => void): unknown
  on(event: 'end', listener: () => void): unknown
  on(event: 'error', listener: (error: unknown) => void): unknown
}

/** Minimal HTTP response shape the route handler writes. */
interface RouteResponse {
  writeHead(status: number, headers: Record<string, string>): void
  end(body?: string): void
}

/** Registrar the DSH web server exposes for host-owned routes. */
export interface ControlRouteHost {
  register(route: {
    readonly kind: 'exact'
    readonly path: string
    readonly handler: (request: RouteRequest, response: RouteResponse) => Promise<void> | void
  }): () => void
}

function json(response: RouteResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(JSON.stringify(value))
}

async function readBody(request: RouteRequest): Promise<unknown> {
  const chunks: string[] = []
  await new Promise<void>((resolve, reject) => {
    request.on('data', (chunk) => { chunks.push(String(chunk)) })
    request.on('end', () => { resolve() })
    request.on('error', reject)
  })
  const text = chunks.join('')
  if (text.trim() === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('federated-harness: control request body must be JSON')
  }
}

/**
 * Register the reviewer's settings and review routes.
 * @param ctx - owning Cordis Context; the `webServer` service is optional.
 * @param reviewer - reviewer the routes read and write.
 * @returns disposers for every registered route.
 */
export function registerControlRoutes(ctx: Context, reviewer: AutoApproveReviewer): readonly (() => void)[] {
  const webServer = (ctx as unknown as { get(key: string): unknown }).get('webServer') as
    | ControlRouteHost
    | undefined
  if (webServer === undefined || typeof webServer.register !== 'function') {
    ctx.logger.debug('federated-harness: no web server; the auto-approve settings panel stays hidden')
    return []
  }
  const disposers: Array<() => void> = []
  disposers.push(webServer.register({
    kind: 'exact',
    path: AUTO_APPROVE_SETTINGS_ROUTE,
    handler: async (request, response) => {
      const method = request.method ?? 'GET'
      if (method === 'GET' || method === 'HEAD') {
        // The panel offers a "restore defaults" action, so the answer
        // carries the shipped document beside the stored one.
        json(response, 200, {
          settings: await reviewer.settings(),
          defaults: DEFAULT_AUTO_APPROVE_SETTINGS,
        })
        return
      }
      if (method !== 'POST' && method !== 'PUT') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      try {
        const saved: AutoApproveSettings = await reviewer.saveSettings(await readBody(request))
        json(response, 200, saved)
      } catch (error: unknown) {
        json(response, 400, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  }))
  disposers.push(webServer.register({
    kind: 'exact',
    path: AUTO_APPROVE_REVIEWS_ROUTE,
    handler: (request, response) => {
      const method = request.method ?? 'GET'
      if (method !== 'GET' && method !== 'HEAD') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      const url = new URL(request.url ?? AUTO_APPROVE_REVIEWS_ROUTE, 'http://localhost')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const callId = url.searchParams.get('callId')
      const action = url.searchParams.get('action')
      const since = Number.parseInt(url.searchParams.get('since') ?? '0', 10)
      // A transcript row knows the call it belongs to. Native call ids and the
      // ids DSH logs for the same call can differ, so the row may also name the
      // exact action text the reviewer recorded.
      const byCall = callId === null ? [] : reviewer.listByCall(callId)
      const found: readonly AutoApproveReview[] = byCall.length > 0
        ? byCall
        : (action !== null
          ? reviewer.listByAction(action)
          : (sessionId === '' ? [] : reviewer.list(sessionId, Number.isFinite(since) ? since : 0)))
      const reviews = found

      json(response, 200, { reviews })
    },
  }))
  return disposers
}
