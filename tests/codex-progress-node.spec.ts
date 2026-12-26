import { describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ConversationNodeAssembler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatNode, ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import { assistantText } from '../../../packages/client/ui-chat/src/client/chat/turn-assistant.ts'
import { turnProcessAlwaysOpen } from '../../../packages/client/ui-chat/src/client/contract/turn-process.ts'
import { assistantDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/assistant.ts'
import { chatViewDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts'
import { messageDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/message.ts'
import { toolDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/tool.ts'
import { turnProcessDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/turn-process.ts'
import { turnTailDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/turn-tail.ts'
import { CODEX_PROGRESS_NODE, codexProgressDefinition } from '../src/client/codex-progress-node.ts'
import { DshTurnProjector } from '../src/projector.ts'
import { testSession } from './harness.ts'

function transcript(withTool: boolean, interrupted = false) {
  const session = testSession('/tmp', 'progress-ui')
  session.append('turn/start', { turn: 1 })
  const projector = new DshTurnProjector(session, 1, 1, 'codex', 'gpt-5.6-luna')
  projector.begin([createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'check' }] })])
  projector.accept({ type: 'assistant', id: 'a', phase: 'commentary', content: [{ type: 'text', text: 'Checking.' }] })
  if (withTool) {
    projector.accept({ type: 'tool-started', id: 't', name: 'read', arguments: {} })
    projector.accept({ type: 'tool-completed', id: 't', output: 'ok', isError: false })
  }
  if (interrupted) projector.fail(new Error('stopped'))
  else {
    projector.accept({ type: 'assistant', id: 'b', phase: 'final', content: [{ type: 'text', text: 'Answer.' }] })
    projector.finish()
  }
  session.append('turn/end', {
    turn: 1,
    reason: interrupted ? { kind: 'aborted', reason: { kind: 'user' } } : { kind: 'completed' },
  })
  return session.snapshotEvents().map(event => ({ type: 'event' as const, event }))
}

function assemble() {
  return new ConversationNodeAssembler({
    entries: () => [messageDefinition, assistantDefinition, toolDefinition, turnProcessDefinition, turnTailDefinition, codexProgressDefinition],
    fallbackEntry: () => undefined,
  }, { entries: () => [chatViewDefinition] })
}

function read(assembler: ConversationNodeAssembler) {
  assembler.flush()
  const chat = assembler.snapshot('chat') as ChatSnapshot
  const nodes = chat.order.flatMap(key => {
    const node = chat.nodes.get(key) as ChatNode | undefined
    return node?.visibility === 'visible' ? [node] : []
  })
  const progress = nodes.filter(node => node.kind === CODEX_PROGRESS_NODE)
  const closing = nodes.find(node => node.kind === 'turn-tail')?.data.closing
  return { chat, nodes, progress, copy: closing ? assistantText(closing.blocks) : null }
}

describe('Codex commentary in Chat', () => {
  it('leaves an older reply with a step-level phase and no progress metadata unchanged', () => {
    const entries = transcript(false)
    const legacy = entries.map(entry => {
      const event = entry.event
      if (event.type !== 'assistant/message') return entry
      const { message } = event.data
      const source = { ...message.source, replayState: {
        schema: 'dsh.federated.replay.v1', harness: 'codex', nativeMessageId: 'legacy', phase: 'commentary',
      } }
      return { ...entry, event: { ...event, data: { ...event.data, message: { ...message, source } } } }
    })
    const assembler = assemble()
    assembler.replaceWindow(legacy, false)
    assembler.activateTarget('chat')
    const { progress, copy } = read(assembler)
    expect(progress).toHaveLength(0)
    expect(copy).toBe('Answer.')
  })

  it.each([true, false])('folds progress independently of the reply preference and copies only the answer (tool: %s)', withTool => {
    const assembler = assemble()
    assembler.replaceWindow(transcript(withTool), false)
    assembler.activateTarget('chat')
    const { chat, nodes, progress, copy } = read(assembler)
    expect(copy).toBe('Answer.')
    expect(progress).toMatchObject([{ groupTree: 'process', data: { rows: [{ text: 'Checking.' }] } }])
    const row = progress[0]!
    const process = chat.nodes.processSource(row.key).getSnapshot()!
    expect(process).toMatchObject({ turnClosed: true, hasExternalProcess: true, hasInterleavedInput: false })
    if ('hasNonReplyProcess' in process) {
      expect((process as { readonly hasNonReplyProcess?: boolean }).hasNonReplyProcess).toBe(true)
    }
    expect(row.anchorSeq).toBeGreaterThanOrEqual(process.spec.processStartSeq)
    expect(row.anchorSeq).toBeLessThan(process.spec.answerAnchorSeq!)
    const processIndex = nodes.findIndex(node => node.kind === 'turn-process')
    expect(processIndex).toBeGreaterThanOrEqual(0)
    expect(processIndex).toBeLessThan(nodes.indexOf(row))
    if (withTool) expect(nodes.indexOf(row)).toBeLessThan(nodes.findIndex(node => node.kind === 'tool-call'))
    expect(turnProcessAlwaysOpen(row)).toBe(false)
  })

  it('keeps the progress of an interrupted tool step open', () => {
    const assembler = assemble()
    assembler.replaceWindow(transcript(true, true), false)
    assembler.activateTarget('chat')
    const { progress } = read(assembler)
    expect(progress).toHaveLength(1)
    expect(turnProcessAlwaysOpen(progress[0])).toBe(true)
  })

  it('streams the original text, then settles it once before the final answer', () => {
    const entries = transcript(false)
    const first = entries.findIndex(entry => entry.event.type === 'assistant/message')
    const assembler = assemble()
    assembler.replaceWindow(entries.slice(0, first), false)
    assembler.activateTarget('chat')
    assembler.append({
      type: 'transient',
      event: { type: 'assistant/live-chunk', seq: entries[first]!.event.seq - 0.5, time: 1,
        data: { turn: 1, step: 1, attemptId: 'live' as never, chunk: { type: 'text-delta', index: 0, text: 'Checking.' } } },
    })
    const live = read(assembler)
    expect(live.progress).toHaveLength(0)
    expect(live.nodes.find(node => node.kind === 'assistant-step')?.data.blocks).toMatchObject([{ text: 'Checking.' }])
    for (const event of entries.slice(first)) assembler.append(event)
    const { nodes, progress, copy } = read(assembler)
    expect(progress).toHaveLength(1)
    expect(copy).toBe('Answer.')
    expect(nodes.indexOf(progress[0]!)).toBeLessThan(nodes.findIndex(node => node.kind === 'assistant-step'))
  })
})
