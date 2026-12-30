/** Correlate a configured member's full output with a single queued completion. */
import { hash } from 'node:crypto'
import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SharedToolReceipt } from './shared-tool-results.ts'
import { MEMBER_TOOLS } from './team-settings.ts'

// Some hosts omit stopReason. The child's durable outcome is mandatory on every host.
const settlement = z.object({ kind: z.literal('subagent-settled'), form: z.literal('notice'),
  senderSessionId: z.string(), stopReason: z.literal('completed').optional() })

/** A settlement has no child turn number. Require a unique, exact closing message in the child's history. */
export function readSettlement(caller: Agent, child: SessionId, events: readonly SessionEvent[]): string | undefined {
  const notices = [...caller.inbox.nextStep, ...caller.inbox.nextTurn].filter(message =>
    settlement.safeParse(message.source).data?.senderSessionId === child)
  if (!notices.length) return undefined
  const terminal = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
  if (terminal?.type !== 'turn/end' || terminal.data.reason.kind !== 'completed') return undefined
  const replies = events.filter(event => event.type === 'assistant/message')
  const last = replies.at(-1)
  if (!last || last.data.turn !== terminal.data.turn) return undefined
  // The output reader returns text only. A private reasoning block is not a deliverable.
  if (last.data.message.content.some(block => block.type !== 'text' && block.type !== 'reasoning')) return undefined
  const text = (reply: typeof last) => reply.data.message.content.flatMap(block => block.type === 'text' && block.text ? [block.text] : [])
  const closing = text(last)
  if (closing.length === 0 || replies.some(reply => reply.data.turn !== terminal.data.turn && text(reply).join('\n\n') === closing.join('\n\n'))) return undefined
  const matches = notices.filter(message => {
    // The host prepends a summary and a closing-message label, independent of their locale.
    return message.content.length === closing.length + 2 && closing.every((value, index) => {
      const block = message.content[index + 2]
      return block?.type === 'text' && block.text === value
    })
  })
  return matches.length === 1 ? matches[0]!.id : undefined
}

const readMeta = z.object({ memberSettlementId: z.string(), memberPageDigest: z.string() })
const page = z.object({
  id: z.string(), cursor: z.number().int().nonnegative(), nextCursor: z.number().int().nonnegative(), hasMore: z.boolean(),
  lastOutcome: z.object({ turn: z.number().int(), reason: z.object({ kind: z.literal('completed') }) }),
})
type Page = z.infer<typeof page>

/** Keep the notice id out of model text and detect summaries or truncation after rendering. */
export function memberReadMeta(value: unknown) {
  const { text, memberSettlementId } = z.object({ text: z.string(), memberSettlementId: z.string().optional() }).parse(value)
  return memberSettlementId === undefined ? null : { memberSettlementId, memberPageDigest: hash('sha256', text) }
}

/** One external parent turn. A tool execution alone is not evidence the provider received its result. */
export class DeliveredMemberReads {
  private readonly reads = new Map<string, Page[]>()

  /** Only accept unmodified pages delivered via a verified receipt on the main provider stream. */
  readonly observe = (receipt: SharedToolReceipt, output: string): void => {
    if (receipt.tool !== MEMBER_TOOLS[2]) return
    const meta = readMeta.safeParse(receipt.result.meta).data
    const { text } = receipt.result
    if (!meta || hash('sha256', text) !== meta.memberPageDigest) return
    if (!output.includes(text) && !output.includes(JSON.stringify(text).slice(1, -1))) return
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { return /* Non-JSON output cannot acknowledge a page. */ }
    const part = page.safeParse(parsed).data
    if (!part) return
    const pages = this.reads.get(meta.memberSettlementId) ?? []
    pages.push(part)
    this.reads.set(meta.memberSettlementId, pages)
  }

  /** Remove only the original pending id after all pages of the same child's turn have arrived. */
  consume(agent: Agent): void {
    if (!this.reads.size) return
    const pending: readonly UserMessage[] = [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
    for (const message of pending) {
      const pages = this.reads.get(message.id)
      if (!pages) continue
      const sender = settlement.safeParse(message.source).data?.senderSessionId
      const turn = pages[0]?.lastOutcome.turn
      if (!pages.every(p => p.id === sender && p.lastOutcome.turn === turn)) continue
      let through = 0
      for (const part of pages.sort((a, b) => a.cursor - b.cursor)) {
        if (part.cursor > through) break
        through = Math.max(through, part.nextCursor)
        if (!part.hasMore) {
          agent.inbox.remove(message.id)
          break
        }
      }
    }
  }
}
