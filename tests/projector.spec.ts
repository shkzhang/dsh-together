import { describe, expect, it } from 'vitest'
import {
  ToolCallId,
  createAssistantMessage,
  createUserMessage,
  expandAssistantStream,
} from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { DshTurnProjector, rewriteCodexCitations, streamForContent } from '../src/projector.ts'
import { testSession } from './harness.ts'

function user(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

describe('DshTurnProjector', () => {
  it('projects native assistant and tool events into paired replayable DSH events', () => {
    const session = testSession('/tmp/federated-projector', 'projector-complete')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'codex:native')

    projector.begin([user('fix the file')])
    projector.accept({
      type: 'assistant',
      id: 'native-assistant-1',
      phase: 'commentary',
      content: [
        { type: 'reasoning', text: 'Inspect first.' },
        {
          type: 'tool-call',
          id: ToolCallId('codex:call-1'),
          name: 'codex.file_change',
          arguments: '{"path":"a.ts"}',
        },
      ],
    })
    projector.accept({
      type: 'tool-started',
      id: 'call-1',
      name: 'codex.file_change',
      arguments: { path: 'a.ts' },
    })
    projector.accept({
      type: 'tool-completed',
      id: 'call-1',
      output: 'updated a.ts',
      isError: false,
      meta: { federatedHarness: { harness: 'codex' } },
    })
    projector.accept({
      type: 'assistant',
      id: 'native-assistant-2',
      phase: 'final',
      content: [{ type: 'text', text: 'Done.' }],
      model: 'gpt-test',
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
    })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const events = session.snapshotEvents()
    expect(events.map(event => event.type)).toEqual([
      'turn/start',
      'step/start',
      'user/message',
      'assistant/message',
      'tool/call',
      'tool/result',
      'step/end',
      'step/start',
      'assistant/message',
      'step/end',
      'turn/end',
    ])
    expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(2)
    const call = events.find(event => event.type === 'tool/call')
    const result = events.find(event => event.type === 'tool/result')
    expect(call?.type === 'tool/call' ? call.data.callId : undefined).toBe('codex:call-1')
    expect(result?.sourceEventSeqs).toEqual([call?.seq])
    expect(result?.type === 'tool/result' ? result.data.meta : undefined)
      .toEqual({ federatedHarness: { harness: 'codex' } })
    expect(session.deriveMessages().map(message => message.role)).toEqual([
      'user', 'assistant', 'user', 'assistant',
    ])

    const replay = Session.create(SessionId('projector-replay'), events)
    expect(replay.deriveMessages()).toEqual(session.deriveMessages())
  })

  it('keeps an edited message as its own row and replaces the turn it rewrote', () => {
    const session = testSession('/tmp/federated-projector', 'projector-edit')
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    const startSeq = session.append('user/message', user('first question'), { surfaceOp: 'append' }).seq
    const endSeq = session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'first answer' }],
        source: { provider: 'federated/codex', model: 'codex:native' },
      }),
      stream: [],
    }, { surfaceOp: 'append' }).seq
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    session.append('turn/start', { turn: 2 })
    const projector = new DshTurnProjector(session, 2, 1, 'codex', 'codex:native', {
      replaceRange: { startSeq, endSeq, shadowed: [startSeq, endSeq] },
    })
    projector.begin([user('second question')])
    projector.accept({
      type: 'assistant',
      id: 'edit-answer',
      phase: 'final',
      content: [{ type: 'text', text: 'second answer' }],
    })
    projector.finish()
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    expect(session.snapshotEvents().map(event => event.type)).toEqual([
      'turn/start', 'step/start', 'user/message', 'assistant/message', 'step/end', 'turn/end',
      'turn/start', 'step/start', 'user/message', 'system/message', 'assistant/message', 'step/end',
      'turn/end',
    ])
    // The edited message stays an append row — the client only draws a
    // `user/message` the surface appended — and the empty replacement projects
    // to no model message of its own.
    const edited = session.snapshotEvents().filter(event => event.type === 'user/message').at(-1)
    expect(edited?.type).toBe('user/message')
    expect(edited?.surfaceOp).toBe('append')
    expect(session.deriveMessages().flatMap(message => message.content
      .flatMap(block => block.type === 'text' ? [block.text] : [])))
      .toEqual(['second question', 'second answer'])
  })

  it('synthesizes an unknown tool call before an orphan native result', () => {
    const session = testSession('/tmp/federated-projector', 'projector-orphan')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'claude', 'claude:native')

    projector.begin([user('continue')])
    projector.accept({ type: 'tool-completed', id: 'late', output: 'late output', isError: false })
    projector.accept({
      type: 'assistant',
      id: 'final',
      phase: 'final',
      content: [{ type: 'text', text: 'Recovered.' }],
    })
    projector.finish()

    const call = session.snapshotEvents().find(event => event.type === 'tool/call')
    expect(call?.type === 'tool/call' ? call.data : undefined).toMatchObject({
      callId: 'claude:late',
      name: 'claude.unknown',
    })
  })

  it('keeps one narration-plus-tool Step to a single assistant message', () => {
    const session = testSession('/tmp/federated-projector', 'projector-narration')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'codex:native')

    projector.begin([user('read the file')])
    // Codex reports narration and the following command as separate items; the
    // chat surface keeps only the last message of a Step, so both must land in
    // that Step's single message.
    projector.accept({
      type: 'assistant',
      id: 'narration',
      phase: 'commentary',
      content: [{ type: 'text', text: 'Reading the file now.' }],
    })
    projector.accept({
      type: 'tool-started',
      id: 'cmd-1',
      name: 'codex.command_execution',
      arguments: { command: 'sed -n 1,20p hello.txt' },
    })
    projector.accept({ type: 'tool-completed', id: 'cmd-1', output: 'Hello 1', isError: false })
    projector.accept({
      type: 'assistant',
      id: 'final',
      phase: 'final',
      content: [{ type: 'text', text: 'It says Hello 1.' }],
    })
    projector.finish()

    const messages = session.snapshotEvents().filter(event => event.type === 'assistant/message')
    expect(messages).toHaveLength(2)
    const blocks = messages[0]?.type === 'assistant/message' ? messages[0].data.message.content : []
    expect(blocks.map(block => block.type)).toEqual(['text', 'tool-call'])
    expect(blocks[0]).toMatchObject({ type: 'text', text: 'Reading the file now.' })
    expect(blocks[1]).toMatchObject({ type: 'tool-call', id: 'codex:cmd-1', name: 'codex.command_execution' })
    const order = session.snapshotEvents().map(event => event.type)
    expect(order.indexOf('assistant/message')).toBeLessThan(order.indexOf('tool/call'))
  })

  it('settles every open tool with an error when the provider fails', () => {
    const session = testSession('/tmp/federated-projector', 'projector-failure')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'codex:native')

    projector.begin([user('run it')])
    projector.accept({ type: 'tool-started', id: 'cmd', name: 'codex.command_execution', arguments: {} })
    projector.fail(new Error('native process exited'))

    const result = session.snapshotEvents().find(event => event.type === 'tool/result')
    const block = result?.type === 'tool/result' ? result.data.message.content[0] : undefined
    expect(block?.type === 'tool-result' ? block.isError : undefined).toBe(true)
    expect(block?.type === 'tool-result' ? block.content : undefined)
      .toEqual([{ type: 'text', text: expect.stringContaining('native process exited') }])
    expect(session.snapshotEvents().at(-1)?.type).toBe('step/end')
  })

  it('requires a visible assistant answer before successful settlement', () => {
    const session = testSession('/tmp/federated-projector', 'projector-empty')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'claude', 'claude:native')
    projector.begin([user('answer')])
    projector.accept({
      type: 'assistant',
      id: 'reasoning-only',
      phase: 'unknown',
      content: [{ type: 'reasoning', text: 'hidden work' }],
    })

    expect(() => projector.finish()).toThrow('without an assistant response')
    projector.fail(new Error('invalid native result'))
  })
})

describe('rewriteCodexCitations', () => {
  it('turns citation directives and local-path links into inline-code mentions', () => {
    expect(rewriteCodexCitations('See :codex-file-citation{path="/w/a.ts" purpose="source"}.')).toBe('See `/w/a.ts`.')
    expect(rewriteCodexCitations('Read [a.html](/Users/x/a.html) now')).toBe('Read `/Users/x/a.html` now')
  })

  it('leaves images and remote links untouched', () => {
    expect(rewriteCodexCitations('![shot](/Users/x/a.png)')).toBe('![shot](/Users/x/a.png)')
    expect(rewriteCodexCitations('[docs](https://example.com)')).toBe('[docs](https://example.com)')
  })
})

describe('streamForContent', () => {
  it('records complete blocks, usage, and the finish reason', () => {
    const records = streamForContent(
      [{ type: 'text', text: 'hello' }],
      'stop',
      { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
    )

    expect(expandAssistantStream(records).map(record => record.chunk.type)).toEqual([
      'block-start', 'text-delta', 'block-end', 'usage', 'finish',
    ])
  })
})
