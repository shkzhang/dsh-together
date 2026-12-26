/** Codex progress belongs to the process disclosure, even when it shares a step with an answer. */
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'

/** The original position lets transcript exports restore the order of native items. */
export type CodexProgress = { readonly id: string; readonly index: number; readonly text: string }

/** Keep a narration-only step visible when the provider never delivered a separate answer. */
export function separateCodexProgress(blocks: ContentBlock[], progress: CodexProgress[]) {
  if (progress.length > 0) {
    const positions = new Set(progress.map(row => row.index))
    const content = blocks.filter((_, index) => !positions.has(index))
    if (content.some(block => block.type === 'tool-call' || (block.type === 'text' && block.text.trim() !== ''))) {
      return { content, codexProgress: progress }
    }
  }
  return { content: blocks }
}

/** Read only the explicit, ordered Codex annotations created by this projector. */
export function codexProgressOf(message: Message): readonly CodexProgress[] {
  if (message.role !== 'assistant' || message.source?.provider !== 'federated/codex') return []
  const replay = message.source.replayState
  if (typeof replay !== 'object' || replay === null
    || !('schema' in replay) || replay.schema !== 'dsh.federated.replay.v1'
    || !('harness' in replay) || replay.harness !== 'codex'
    || !('codexProgress' in replay) || !Array.isArray(replay.codexProgress)) return []
  const rows: CodexProgress[] = []
  for (const row of replay.codexProgress) {
    if (typeof row !== 'object' || row === null || typeof row.id !== 'string' || typeof row.text !== 'string'
      || !Number.isSafeInteger(row.index) || row.index <= (rows.at(-1)?.index ?? -1)
      || row.index > message.content.length + rows.length) return []
    rows.push({ id: row.id, index: row.index, text: row.text })
  }
  return rows
}

/** Reassemble the full transcript for handoff, leaving the copyable answer untouched. */
export function transcriptContent(message: Message): readonly ContentBlock[] {
  const rows = codexProgressOf(message)
  if (rows.length === 0) return message.content
  const blocks: ContentBlock[] = []
  let cursor = 0
  for (const row of rows) {
    while (blocks.length < row.index) blocks.push(message.content[cursor++]!)
    blocks.push({ type: 'text', text: row.text })
  }
  return blocks.concat(message.content.slice(cursor))
}
