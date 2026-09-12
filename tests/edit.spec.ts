import { describe, expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { appendEditReplacement, editedUserMessage, lastUserTurnRange } from '../src/edit.ts'
import { parseEditCommand } from '../src/runtime.ts'
import { testSession } from './harness.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface ContentBlockMap {
    /** Attachment standing in for the durable image refs one edit has to keep. */
    'test-attachment': { readonly type: 'test-attachment'; readonly id: string }
  }
}

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function context(text: string) {
  // Injected context arrives as a plugin-sourced user message, not as the
  // person's own input.
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt', form: 'relay' },
  })
}

function assistant(session: ReturnType<typeof testSession>, text: string, turn: number, step: number): void {
  session.append('assistant/message', {
    turn,
    step,
    message: createAssistantMessage({
      content: [{ type: 'text', text }],
      source: { provider: 'federated/codex', model: 'gpt-test' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
}

function texts(session: ReturnType<typeof testSession>): readonly string[] {
  return session.deriveMessages().flatMap(message =>
    message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
}

describe('lastUserTurnRange', () => {
  it('spans the last person turn and every node it produced', () => {
    const session = testSession('/tmp/federated-edit', 'edit-range')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', user('first question'), { surfaceOp: 'append' })
    assistant(session, 'first answer', 1, 1)
    session.append('turn/start', { turn: 2 })
    const second = user('second question')
    const secondSeq = session.append('user/message', second, { surfaceOp: 'append' }).seq
    session.append('user/message', context('runtime context'), { surfaceOp: 'append' })
    const answerSeq = session.append('assistant/message', {
      turn: 2,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'second answer' }],
        source: { provider: 'federated/codex', model: 'gpt-test' },
      }),
      stream: [],
    }, { surfaceOp: 'append' }).seq

    // Context injections are user-role nodes too, so only the person's own
    // message starts the range the edit rewrites.
    expect(lastUserTurnRange(session)).toEqual({
      startSeq: secondSeq,
      endSeq: answerSeq,
      shadowed: session.snapshotEvents().map(event => event.seq).slice(secondSeq),
    })
  })

  it('reports a Session whose messages are all injected context', () => {
    const session = testSession('/tmp/federated-edit', 'edit-range-context')
    session.append('user/message', context('runtime context'), { surfaceOp: 'append' })
    expect(lastUserTurnRange(session)).toBeUndefined()
  })
})

describe('editedUserMessage', () => {
  it('replaces the retyped text, keeps attachments, and owns a fresh identity', () => {
    const previous = createUserMessage({
      content: [
        { type: 'text', text: 'old text' },
        { type: 'test-attachment', id: 'attachment-1' },
      ],
      source: { kind: 'user' },
    })
    const edited = editedUserMessage(previous, 'new text')
    expect(edited.content).toEqual([
      { type: 'text', text: 'new text' },
      { type: 'test-attachment', id: 'attachment-1' },
    ])
    expect(String(edited.id)).not.toBe(String(previous.id))
  })
})

describe('appendEditReplacement', () => {
  it('drops the replaced turn without adding a model message', () => {
    const session = testSession('/tmp/federated-edit', 'edit-replacement')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', user('question to rewrite'), { surfaceOp: 'append' })
    assistant(session, 'answer to drop', 1, 1)
    const range = lastUserTurnRange(session)
    if (range === undefined) throw new Error('fixture must expose an editable range')

    session.append('turn/start', { turn: 2 })
    session.append('user/message', editedUserMessage(user('question to rewrite'), 'rewritten question'), {
      surfaceOp: 'append',
    })
    appendEditReplacement(session, 2, 1, range)

    // The model reads the rewritten turn once: the empty replacement projects
    // to no message of its own.
    expect(texts(session)).toEqual(['rewritten question'])
    expect(session.snapshotEvents().map(event => event.type)).toEqual([
      'turn/start', 'user/message', 'assistant/message', 'turn/start', 'user/message', 'system/message',
    ])
  })
})

describe('parseEditCommand', () => {
  it('recognizes the edit subcommand and its text', () => {
    expect(parseEditCommand('edit use the other file')).toBe('use the other file')
    expect(parseEditCommand('  edit   换一个方案  ')).toBe('换一个方案')
    expect(parseEditCommand('edit')).toBe('')
    expect(parseEditCommand('codex default')).toBeUndefined()
  })
})
