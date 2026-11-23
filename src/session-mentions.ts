/** Lightweight resolution for canonical session references in direct user text. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { freezeMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_QUERY_TOOL } from './session-query-tool.ts'

const originalMessages = new WeakMap<UserMessage, UserMessage>()

const mention = /@\[((?:\\.|[^\\\]])*)\]\(dsh-session:([^\s)]*)\)|dsh-session:([A-Za-z0-9_-]+)/gu

/** @param message Direct or injected user-role message. @returns The original or a replacement with only ids and a retrieval hint. */
export function resolveSessionMentions(message: UserMessage): UserMessage {
  if (message.source.kind !== 'user') return message
  const ids = new Set<string>()
  let changed = false
  const content = message.content.map(block => {
    if (block.type !== 'text') return block
    const text = block.text.replace(mention, (_match: string, _label: string | undefined, markdown: string | undefined, bare: string | undefined) => {
      changed = true
      const payload = markdown ?? bare ?? ''
      if (payload.length <= 2048) {
        try {
          const id: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
          if (typeof id === 'string' && id.length > 0 && id.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(id)
            && !id.includes('dsh-session:') && Buffer.from(JSON.stringify(id)).toString('base64url') === payload) {
            ids.add(id)
            return `@${id}`
          }
        } catch (_error: unknown) { /* Invalid JSON is rendered as an inert reference. */ }
      }
      return '@(invalid session reference)'
    })
    return { ...block, text }
  })
  if (!changed) return message
  if (ids.size > 0) content.push({ type: 'text', text: `Referenced DSH session ids: ${JSON.stringify([...ids])}. To read relevant history, call ${SESSION_QUERY_TOOL} with action="read" and sessionId.` })
  return freezeMessage({ ...message, content })
}

/**
 * Recover the accepted draft from this plugin's pre-step rewrite. Other
 * pre-step listeners' messages are returned unchanged.
 * @param message Accepted message from pre-step.
 * @returns The original message when the lightweight resolver replaced it.
 */
export function originalReferenceMessage(message: UserMessage): UserMessage {
  return originalMessages.get(message) ?? message
}

/**
 * Project references for an external model without changing the stored draft.
 * @param message Direct or injected user-role input.
 * @param lightweightSessions Whether to substitute session ids for canonical references.
 * @returns Model input with path and session lookup guidance where applicable.
 */
export function modelReferenceMessage(message: UserMessage, lightweightSessions: boolean): UserMessage {
  if (message.source.kind !== 'user') return message
  const original = originalReferenceMessage(message)
  const model = lightweightSessions && original === message ? resolveSessionMentions(message) : message
  const hasFilePath = original.content.some(block => block.type === 'text' &&
    /(?<!\S)(?:@"[^"\n]+"|@(?!\[)[^\s]+)/u.test(block.text.replace(mention, '')))
  if (!hasFilePath) return model
  return freezeMessage({ ...model, content: [...model.content, {
    type: 'text',
    text: 'File references use @path (or @"path with spaces"). Read the referenced path with your file tool only if needed; relative paths start at the workspace root. A trailing slash denotes a directory.',
  }] })
}

/** @param ctx Plugin context. @param isTaskOnly Whether a member requires literal text. @returns Disposer for the inner pre-step resolver. */
export function installLightweightSessionReferences(ctx: Context, isTaskOnly: (agent: Agent) => boolean = () => false): () => void {
  // The native snapshot resolver and federated router prepend and consume the
  // decision after next(); this listener must run inside both of them.
  return ctx.on('agent/pre-step', async ({ agent }, next) => {
    if (isTaskOnly(agent)) return next()
    const decision = await next()
    if (decision.kind === 'reject') return decision
    return { ...decision, messages: decision.messages.map(message => {
      const resolved = resolveSessionMentions(message)
      if (resolved !== message) originalMessages.set(resolved, message)
      return resolved
    }) }
  })
}
