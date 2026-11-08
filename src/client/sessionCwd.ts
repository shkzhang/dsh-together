/**
 * The workspace directory a Session belongs to, read from the client's own
 * session list. The notes panel sends it with every project-scope request so
 * the Host never has to infer which workspace the user is looking at: a
 * host-side inference collapses to a shared record the moment the session is
 * not live, which is how one workspace's notes appeared under every project.
 *
 * The binding is one assignment from `apply`; lookups read the current
 * snapshot at call time, so a session opened after boot resolves as well.
 *
 * @module dsh-federated-harness/client/sessionCwd
 */

/** The slice of the client session service this reader needs. */
export interface SessionCwdSource {
  readonly list: {
    getSnapshot(): {
      readonly byId: Readonly<Record<string, { readonly cwd?: string } | undefined>>
    }
  }
}

let source: SessionCwdSource | undefined

/**
 * Bind the client session service once.
 * @param sessions - the client `sessions` service face.
 */
export function bindSessionCwd(sessions: SessionCwdSource): void {
  source = sessions
}

/**
 * Workspace directory of one Session.
 * @param sessionId - Session whose project notes are requested.
 * @returns the absolute cwd, or undefined when the list has not learned it yet.
 */
export function sessionCwdOf(sessionId: string): string | undefined {
  if (sessionId === '') return undefined
  try {
    const cwd = source?.list.getSnapshot().byId[sessionId]?.cwd
    return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
  } catch {
    // A store that is not ready answers "unknown" and the Host resolves instead.
    return undefined
  }
}
