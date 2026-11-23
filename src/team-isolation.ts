/** Plain-text model requests for configured members launched without workspace context. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { freezeMessage, type GenerateOptions, type RequestMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import { type TeamMemberConfig, type TeamMemberSnapshot } from './team-settings.ts'
import { loggedMemberLaunch, loggedMemberSnapshot } from './team-launch-log.ts'

const PROTOCOL = 'dsh.team-task-only.v1'
const SYSTEM = 'Complete the explicitly supplied task using only the text in this conversation. No tools, files, attachments, or outside context are available. Return your result directly. If the supplied material is insufficient, say what is missing.'

/** @param member Configured model route. @returns Exact native route, or throws before child admission. */
export function taskOnlyRoute(member: TeamMemberConfig): { provider: string; model: string } {
  if (member.harness !== 'dsh' || member.provider === undefined || /^(?:federated[/-]|federated-member:)/u.test(member.provider)) {
    throw new Error('task-only requires a native DSH model route. External Harnesses cannot guarantee this context policy.')
  }
  return { provider: member.provider, model: member.model }
}

const parentMessageSource = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('agent-message'), senderSessionId: z.string() }),
  z.object({ kind: z.literal('team-message'), senderId: z.string() }),
])
const isolatedReply = z.object({ response: z.object({ schema: z.literal(PROTOCOL), sessionId: z.string() }) })

function textBlocks(content: readonly { type: string; text?: string }[]): { type: 'text'; text: string }[] {
  return content.flatMap(block => block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== ''
    ? [{ type: 'text' as const, text: block.text }] : [])
}

function history(agent: Agent, route: ReturnType<typeof taskOnlyRoute>): RequestMessage[] {
  const { session } = agent
  const launch = loggedMemberLaunch(session)
  if (launch?.snapshot.contextMode !== 'task-only') throw new Error('task-only member has no own isolated launch task.')
  const messages: RequestMessage[] = [{ role: 'user', content: [{ type: 'text', text: launch.task }] }]
  for (const event of session.snapshotEvents(launch.nextOffset)) {
    if (event.type === 'user/message' && event.surfaceOp === 'append') {
      const { id, source, content } = event.data
      // The same task can appear in both the inbox and the transcript.
      if (id === launch.messageId) continue
      const relay = parentMessageSource.safeParse(source)
      const fromParent = relay.success && session.header.parentSession === (relay.data.kind === 'agent-message'
        ? relay.data.senderSessionId : relay.data.senderId)
      if (source.kind !== 'user' && !fromParent) continue
      // Both official relay paths prepend a separate sender label.
      const text = textBlocks(fromParent ? content.slice(1) : content)
      if (text.length > 0) messages.push({ role: 'user', content: text })
    } else if (event.type === 'assistant/message' && event.surfaceOp === 'append' && !event.data.interrupted) {
      const { message } = event.data
      const marker = isolatedReply.safeParse(message.source.replayState)
      if (!marker.success || marker.data.response.sessionId !== agent.id) continue
      const content = textBlocks(message.content)
      if (content.length > 0) messages.push(freezeMessage({ role: 'assistant', id: message.id, content, source: { kind: 'model', ...route } }))
    }
  }
  return messages
}

async function* blocked(reason: string): AsyncIterable<StreamChunk> {
  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TEAM_TASK_ONLY', message: reason } } }
}

/** Guards ordinary and auxiliary LLM calls for a live or restoring configured child. */
export class TaskOnlyRequests {
  private readonly filtered = new WeakSet<GenerateOptions>()

  /** @param ctx Plugin scope. @param snapshot Live instance policy resolved by the member runtime. */
  constructor(private readonly ctx: Context, private readonly snapshot: (agent: Agent) => TeamMemberSnapshot | undefined) {}

  /** @param options Original host request. @param next Normal LLM dispatch. @returns The safe stream or a refusal. */
  stream(options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    if (options.sessionId === undefined || this.filtered.has(options)) return next()
    const agent = this.ctx.agents.get(options.sessionId)
    if (agent === undefined) {
      const session = this.ctx.sessions?.get(options.sessionId)
      return session !== undefined && loggedMemberSnapshot(session)?.contextMode === 'task-only'
        ? blocked('task-only member must be active before requesting a model.') : next()
    }
    const snapshot = this.snapshot(agent)
    if (snapshot?.contextMode !== 'task-only') return next()
    if (options.purpose !== undefined) return blocked('Auxiliary model calls are disabled for task-only members.')
    return this.run(agent, snapshot, options)
  }

  private async *run(agent: Agent, snapshot: TeamMemberSnapshot, options: GenerateOptions): AsyncIterable<StreamChunk> {
    const route = taskOnlyRoute(snapshot.member)
    if (options.provider !== route.provider || options.model !== route.model) {
      yield* blocked('The task-only member’s launch model cannot be changed.')
      return
    }
    const request = {
      ...route,
      ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      system: SYSTEM,
      messages: history(agent, route),
    }
    const clean: GenerateOptions = { ...request, sessionId: agent.id, ...(options.signal === undefined ? {} : { signal: options.signal }) }
    // The second pass must match this exact new object, not all calls by the member.
    this.filtered.add(clean)
    let attemptedTool = false
    try {
      for await (const chunk of this.ctx.llm.stream(clean)) {
        if (chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')
          || (chunk.type === 'block-end' && chunk.block.type === 'tool-call')) {
          attemptedTool = true
          continue
        }
        if (chunk.type !== 'finish') { yield chunk; continue }
        yield {
          ...chunk,
          ...(attemptedTool ? { reason: { kind: 'error' as const, failure: { code: 'TEAM_TASK_ONLY', message: 'The isolated model attempted a tool call.' } } } : {}),
          replayState: { response: { schema: PROTOCOL, sessionId: agent.id, request } },
        }
      }
    } finally {
      this.filtered.delete(clean)
    }
  }
}
