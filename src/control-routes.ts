/**
 * Host HTTP surface for the reviewer's settings panel and the review rows the
 * transcript shows. The Web client reads and writes through these routes
 * instead of a Typert namespace, because both consumers are plain browser
 * components on the same origin and the review feed is a poll.
 * @module dsh-federated-harness/control-routes
 */

import type { Context } from '@deepseek-ai/cordis'
import type { AutoApproveReview, AutoApproveReviewer, AutoApproveSettings } from './auto-approve.ts'

/** Prefix every control route shares. */
export const CONTROL_ROUTE_PREFIX = '/api/federated-harness'

/** Settings route the panel loads and saves through. */
export const SETTINGS_ROUTE = `${CONTROL_ROUTE_PREFIX}/auto-approve`

/** Review feed route the transcript rows poll. */
export const REVIEWS_ROUTE = `${CONTROL_ROUTE_PREFIX}/auto-approve/reviews`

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
    path: SETTINGS_ROUTE,
    handler: async (request, response) => {
      const method = request.method ?? 'GET'
      if (method === 'GET' || method === 'HEAD') {
        json(response, 200, await reviewer.settings())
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
    path: REVIEWS_ROUTE,
    handler: (request, response) => {
      const method = request.method ?? 'GET'
      if (method !== 'GET' && method !== 'HEAD') {
        json(response, 405, { error: 'method not allowed' })
        return
      }
      const url = new URL(request.url ?? REVIEWS_ROUTE, 'http://localhost')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const since = Number.parseInt(url.searchParams.get('since') ?? '0', 10)
      const reviews: readonly AutoApproveReview[] = sessionId === ''
        ? []
        : reviewer.list(sessionId, Number.isFinite(since) ? since : 0)
      json(response, 200, { reviews })
    },
  }))
  return disposers
}
