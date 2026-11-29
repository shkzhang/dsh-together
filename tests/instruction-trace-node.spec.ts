import { describe, expect, it } from 'vitest'
import { createMessage } from '@deepseek-ai/dsh-llm'
import { ConversationNodeAssembler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { SessionEvent, SessionEventMap } from '@deepseek-ai/dsh-session/types'
import { chatViewDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts'
import { messageDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/message.ts'
import { assistantDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/assistant.ts'
import { turnProcessDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/turn-process.ts'
import { unknownFallbackDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/fallback.ts'
import { INSTRUCTION_TRACE_NODE, instructionTraceDefinition } from '../src/client/instruction-trace-node.ts'

function entry<T extends keyof SessionEventMap>(seq: number, type: T, data: SessionEventMap[T], surfaceOp?: 'append') {
  return { type: 'event' as const, event: { seq, time: seq, type, data, surfaceOp } as SessionEvent }
}

const firstTurn = [
  entry(1, 'turn/start', { turn: 1 }),
  entry(2, 'step/start', { turn: 1, step: 1 }),
  ...['one', 'two', 'three'].map((value, index) => entry(index + 3, 'user/message', createMessage({
    role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: value }],
  }), 'append')),
]

function assembler() {
  const value = new ConversationNodeAssembler(
    { entries: () => [instructionTraceDefinition, messageDefinition, assistantDefinition, turnProcessDefinition], fallbackEntry: () => unknownFallbackDefinition },
    { entries: () => [chatViewDefinition] },
  )
  value.replaceWindow(firstTurn, false)
  value.activateTarget('chat')
  return value
}

function visibleNodes(value: ConversationNodeAssembler) {
  const snapshot = value.snapshot('chat') as ChatSnapshot
  return snapshot.order.map(key => snapshot.nodes.get(key)!).filter(node => node.visibility === 'visible')
}

describe('instruction trace placement', () => {
  it('anchors only one live diagnostic after the first human message and before its reply', () => {
    const value = assembler()
    const readable = () => visibleNodes(value).filter(node => ['user', INSTRUCTION_TRACE_NODE, 'assistant-step'].includes(node.kind))
    expect(readable().map(node => node.kind)).toEqual(['user', INSTRUCTION_TRACE_NODE, 'user', 'user'])
    expect(readable()[1]?.data).toEqual({ turn: 1, live: true })
    value.append(entry(6, 'assistant/message', { message: createMessage({
      role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock' },
      content: [{ type: 'text', text: 'reply' }],
    }), turn: 1, step: 1, stream: [] }, 'append'))
    value.append(entry(7, 'step/end', { turn: 1, step: 1 }))
    value.append(entry(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))
    value.flush()
    expect(readable().map(node => node.kind)).toEqual(['user', INSTRUCTION_TRACE_NODE, 'user', 'user', 'assistant-step'])
    expect(readable()[1]?.data).toEqual({ turn: 1, live: false })
  })
})
