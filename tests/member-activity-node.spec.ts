import { describe, expect, it } from 'vitest'
import { createMessage } from '@deepseek-ai/dsh-llm'
import { ConversationNodeAssembler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { SessionEvent, SessionEventMap } from '@deepseek-ai/dsh-session/types'
import { chatViewDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts'
import { messageDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/message.ts'
import { assistantDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/assistant.ts'
import { unknownFallbackDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/fallback.ts'
import { MEMBER_ACTIVITY_NODE, memberActivityDefinition, memberRouteDefinition } from '../src/client/member-activity-node.ts'

function entry<T extends keyof SessionEventMap>(seq: number, type: T, data: SessionEventMap[T], surfaceOp?: 'append') {
  return { type: 'event' as const, event: { seq, time: seq, type, data, surfaceOp } as SessionEvent }
}

const before = [
  entry(1, 'turn/start', { turn: 1 }),
  entry(2, 'step/start', { turn: 1, step: 1 }),
  entry(3, 'user/message', createMessage({
    role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect the fixture.' }],
  }), 'append'),
]

const rows = [
  { kind: 'text', text: 'Checking first.' },
  { kind: 'tool', name: 'read', args: '{}', output: 'ok', isError: false },
]

const answer = entry(5, 'assistant/message', {
  turn: 1, step: 1, stream: [],
  message: createMessage({
    role: 'assistant', source: { kind: 'model', provider: 'federated-member:fixture', model: 'fixture',
      replayState: { response: { schema: 'dsh.team-native-turn.v1', process: rows } } },
    content: [{ type: 'text', text: 'Done.' }],
  }),
}, 'append')

function assembler(replay = false, member = true) {
  const value = new ConversationNodeAssembler(
    { entries: () => [memberRouteDefinition, memberActivityDefinition, messageDefinition, assistantDefinition], fallbackEntry: () => unknownFallbackDefinition },
    { entries: () => [chatViewDefinition] },
  )
  const route = entry(4, 'request/context', { provider: member ? 'federated-member:fixture' : 'fixture', model: 'fixture' })
  value.replaceWindow([...before, route, ...(replay ? [answer] : [])], false)
  value.activateTarget('chat')
  return value
}

function nodes(value: ConversationNodeAssembler) {
  value.flush()
  const snapshot = value.snapshot('chat') as ChatSnapshot
  return snapshot.order.flatMap(key => {
    const node = snapshot.nodes.get(key)
    return node?.visibility === 'visible' && ['user', MEMBER_ACTIVITY_NODE, 'assistant-step'].includes(node.kind) ? [node] : []
  })
}

function liveStart(value: ConversationNodeAssembler) {
  value.append({
    type: 'transient',
    event: {
      type: 'assistant/live-chunk', seq: 4.5, time: 4,
      data: { turn: 1, step: 1, attemptId: 'member-attempt' as never, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
    },
  })
}

describe('read-only member activity chat projection', () => {
  it('anchors live and replayed activity after the input and before the ordinary answer', () => {
    const value = assembler()
    liveStart(value)
    expect(nodes(value).map(node => node.kind)).toEqual(['user', MEMBER_ACTIVITY_NODE])
    expect(nodes(value)[1]?.data).toEqual({ turn: 1, step: 1, live: true, rows: null })
    value.append(answer)
    value.append(entry(6, 'step/end', { turn: 1, step: 1 }))
    value.append(entry(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))
    const replayed = nodes(assembler(true))
    expect(replayed.map(node => node.kind)).toEqual(['user', MEMBER_ACTIVITY_NODE, 'assistant-step'])
    expect(replayed[1]?.data).toEqual({ turn: 1, step: 1, live: false, rows })
    expect(nodes(value).map(node => node.kind)).toEqual(replayed.map(node => node.kind))
    expect(nodes(value)[1]?.data).toEqual(replayed[1]?.data)
  })

  it('does not mount a live loader for an ordinary assistant step', () => {
    const value = assembler(false, false)
    liveStart(value)
    expect(nodes(value).map(node => node.kind)).toEqual(['user'])
  })
})
