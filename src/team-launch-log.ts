/** Recover configured member launches from the host session log. */
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { memberSnapshotFromTask, stripMemberSnapshot, TEAM_PROVIDER, type TeamMemberSnapshot } from './team-settings.ts'

/** @param session Candidate child. @returns Whether its official descriptor names this backend. */
export function isFederatedMember(session: Session): boolean {
  const events: readonly { type: string; data: unknown }[] = session.snapshotEvents()
  const descriptor = events.findLast(event => event.type === 'subagent/descriptor')
  return descriptor !== undefined && z.object({ provider: z.literal(TEAM_PROVIDER) }).safeParse(descriptor.data).success
}

/** @param session Child log. @returns The offset immediately after its own configured member descriptor, or undefined when absent. */
export function memberHistoryOffset(session: Session): SessionLogOffset | undefined {
  const events = session.snapshotEvents(session.inheritedEventCount)
  const descriptor = events.findIndex(event => String(event.type) === 'subagent/descriptor')
  if (descriptor < 0 || !z.object({ provider: z.literal(TEAM_PROVIDER) }).safeParse(events[descriptor]?.data).success) return undefined
  return SessionLogOffset(session.inheritedEventCount + descriptor + 1)
}

/** @param event Event from the child's first turn or its initial queue. @param beforeTurn Whether the first turn has yet to start. @returns A candidate launch input. */
export function memberLaunchInput(event: SessionEvent, beforeTurn: boolean) {
  const message = event.type === 'user/message' && event.surfaceOp === 'append' ? event.data
    : beforeTurn && event.type === 'agent/inbox/spliced' && event.data.target === 'next-turn'
      && event.data.start === 0 && event.data.removedCount === undefined ? event.data.inserted[0]
      : undefined
  return message?.source.kind === 'user' ? message : undefined
}

/** @param session Child log. @returns The initial role and task, even if consumed before a model request was logged. */
export function loggedMemberLaunch(session: Session) {
  const offset = memberHistoryOffset(session)
  if (offset === undefined) return undefined
  let started = false
  for (const [index, event] of session.snapshotEvents(offset).entries()) {
    if (event.type === 'turn/end') throw new Error('federated-harness: member launch snapshot is missing')
    if (event.type === 'turn/start') started = true
    const message = memberLaunchInput(event, !started)
    if (message === undefined) continue
    const first = message.content[0]
    if (first?.type !== 'text') throw new Error('federated-harness: member launch snapshot is missing')
    const snapshot = memberSnapshotFromTask(first.text)
    if (snapshot === undefined) throw new Error('federated-harness: member launch snapshot is missing')
    return { snapshot, task: stripMemberSnapshot(first.text), messageId: message.id, nextOffset: SessionLogOffset(offset + index + 1) }
  }
  return undefined
}

/** @param session Child log. @returns The role captured at launch. */
export function loggedMemberSnapshot(session: Session): TeamMemberSnapshot | undefined {
  return loggedMemberLaunch(session)?.snapshot
}
