import { describe, expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { rewindLastUserMessage } from '../src/rewind.ts'
import { parseEditCommand } from '../src/runtime.ts'
import { testSession } from './harness.ts'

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

describe('rewindLastUserMessage', () => {
  it('replaces the last user turn with the edited message', () => {
    const session = testSession('/tmp/federated-rewind', 'rewind-edit')
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    const first = user('first question')
    session.append('user/message', first, { surfaceOp: 'append' })
    assistant(session, 'first answer', 1, 1)
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    session.append('step/start', { turn: 2, step: 1 })
    const second = user('second question')
    session.append('user/message', second, { surfaceOp: 'append' })
    assistant(session, 'second answer', 2, 1)
    session.append('step/end', { turn: 2, step: 1 })

    const edited = rewindLastUserMessage(session, 'second question, corrected')
    expect(edited?.content).toEqual([{ type: 'text', text: 'second question, corrected' }])

    const messages = session.deriveMessages()
    expect(messages.flatMap(message =>
      message.content.flatMap(block => block.type === 'text' ? [block.text] : []))).toEqual([
      'first question',
      'first answer',
      'second question, corrected',
    ])
    // The replacement owns a fresh identity: reusing the edited message's id
    // would leave two surface nodes claiming it, which breaks client pairing.
    expect(String(edited?.id)).not.toBe(String(second.id))
  })

  it('edits the person message even when context injections follow it', () => {
    const session = testSession('/tmp/federated-rewind', 'rewind-context')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', user('real question'), { surfaceOp: 'append' })
    session.append('user/message', context('Current runtime context'), { surfaceOp: 'append' })
    assistant(session, 'answer', 1, 1)

    expect(rewindLastUserMessage(session, 'fixed question')?.content)
      .toEqual([{ type: 'text', text: 'fixed question' }])
    expect(session.deriveMessages().flatMap(message =>
      message.content.flatMap(block => block.type === 'text' ? [block.text] : [])))
      .toEqual(['fixed question'])
  })

  it('reports a Session with nothing to edit', () => {
    const session = testSession('/tmp/federated-rewind', 'rewind-empty')
    session.append('turn/start', { turn: 1 })
    expect(rewindLastUserMessage(session, 'anything')).toBeUndefined()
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
