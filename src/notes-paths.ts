/**
 * One place that names where the shared notes live. The plugin's federated
 * root holds the per-session handoff directories and the per-workspace
 * `projects/` directory; the DSH-native tools, the notes route, and the
 * handoff injection all resolve through here, so a note written by one
 * channel is the file the others read.
 *
 * @module dsh-federated-harness/notes-paths
 */
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * The plugin's shared state root: handoff directories plus project notes.
 *
 * The root derives from the configured handoff root, so a deployment that
 * moves the handoff root keeps one notes location across every channel. The
 * default resolves from `DSH_HOME` at each call: a caller that changes the
 * home (a test) sees its own directory rather than this module's load-time
 * snapshot.
 * @param handoffRoot - Configured handoff root, when a deployment sets one.
 * @returns Absolute federated root holding `sessions/` and `projects/`.
 */
export function federatedRoot(handoffRoot?: string): string {
  if (handoffRoot !== undefined && handoffRoot !== '') return dirname(handoffRoot)
  return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'federated-harness')
}

/**
 * Project notes file of one workspace — shared by every conversation there.
 * @param root - Federated root from {@link federatedRoot}.
 * @param cwd - Absolute workspace root.
 * @returns Path of the workspace's `notes.md`.
 */
export function projectNotesFile(root: string, cwd: string): string {
  return join(root, 'projects', encodeURIComponent(cwd), 'notes.md')
}

/**
 * Session notes file of one conversation.
 * @param root - Federated root from {@link federatedRoot}.
 * @param sessionId - The Session id the notes belong to.
 * @returns Path of the session's `notes.md`.
 */
export function sessionNotesFile(root: string, sessionId: string): string {
  return join(root, 'sessions', encodeURIComponent(sessionId), 'notes.md')
}
