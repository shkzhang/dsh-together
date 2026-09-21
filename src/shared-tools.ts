/**
 * Host-side store backing the shareable DSH tools: the federated MCP server
 * reports a tool call over the web routes, the store holds it until the web
 * client of that Session polls it in and performs the DSH-side action.
 *
 * The store is a bounded ring per Session — an external harness that calls a
 * shared tool in a loop can queue no more than the ring holds, and entries
 * nobody polls age out.
 * @module dsh-federated-harness/shared-tools
 */

/** One queued shared-tool request the client is yet to perform. */
export interface SharedToolRequest {
  readonly id: number
  readonly kind: 'open-file'
  readonly sessionId: string
  readonly path: string
  readonly at: number
}

/** Requests held per Session, newest last. */
const RING_PER_SESSION = 16
/** Unpolled requests older than this are dropped when a new one lands. */
const REQUEST_TTL_MS = 10 * 60_000

const rings = new Map<string, SharedToolRequest[]>()
let nextId = 1

/**
 * Queue one open-file request from the federated MCP server.
 * @param sessionId - DSH Session the file belongs to.
 * @param path - Workspace-relative or absolute path to open.
 * @returns The queued request.
 */
export function recordOpenFile(sessionId: string, path: string): SharedToolRequest {
  const ring = rings.get(sessionId) ?? []
  const now = Date.now()
  const kept = ring.filter(request => now - request.at < REQUEST_TTL_MS).slice(-RING_PER_SESSION + 1)
  const request: SharedToolRequest = {
    id: nextId,
    kind: 'open-file',
    sessionId,
    path,
    at: now,
  }
  nextId += 1
  kept.push(request)
  rings.set(sessionId, kept)
  return request
}

/**
 * Read and clear the requests one Session has queued past a cursor.
 * @param sessionId - DSH Session whose requests are read.
 * @param since - Id of the last request the caller performed.
 * @returns Requests newer than the cursor, oldest first.
 */
export function drainOpenFiles(sessionId: string, since: number): readonly SharedToolRequest[] {
  const ring = rings.get(sessionId)
  if (ring === undefined) return []
  return ring.filter(request => request.id > since)
}

/** Drop the requests of sessions that never polled them; test seam. */
export function pruneSharedToolRequests(): void {
  const now = Date.now()
  for (const [sessionId, ring] of rings) {
    const kept = ring.filter(request => now - request.at < REQUEST_TTL_MS)
    if (kept.length === 0) rings.delete(sessionId)
    else if (kept.length !== ring.length) rings.set(sessionId, kept)
  }
}
