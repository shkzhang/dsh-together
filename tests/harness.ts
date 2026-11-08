import type { Context } from '@deepseek-ai/cordis'
import type { Agent, Inbox } from '@deepseek-ai/dsh-agent'
import {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
  type Session as SessionType,
} from '@deepseek-ai/dsh-session'

/** Create a detached workspace Session for plugin unit tests. */
export function testSession(cwd: string, value = 'federated-test'): SessionType {
  const id = SessionId(value)
  return Session.create(id, undefined, {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: 1,
    cwd,
    isSeeded: false,
    // The v4 header requires it; a Session the storage reader can reopen needs
    // the same fields a real one carries.
    delegationDepth: 0,
  })
}

/** Create a complete inert Agent handle around a detached Session. */
export function testAgent(ctx: Context, session: SessionType): Agent {
  const scope = ctx.plugin(() => {})
  const inbox: Inbox = {
    nextTurn: [],
    nextStep: [],
    clear() {},
    append() {},
    prepend() {},
    replace: () => false,
    remove: () => false,
    splice: () => [],
  }
  return {
    id: session.id,
    options: {},
    session,
    inbox,
    status: 'idle',
    ctx: scope.ctx,
    cancel() {},
    whenIdle: () => Promise.resolve(),
    runMaintenance: task => task(new AbortController().signal),
    send() {},
    followup() {},
    steer() {},
    inject() {},
  }
}
