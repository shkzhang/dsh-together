import { describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { FederatedSessionState } from '../src/contracts.ts'
import { createHandoffDocument, handoffPrompt } from '../src/handoff.ts'
import { testSession } from './harness.ts'

function user(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

describe('handoff document', () => {
  it('keeps bounded prior history and complete current input separately', () => {
    const session = testSession('/tmp/federated-workspace', 'handoff')
    for (const text of ['one', 'two', 'three']) {
      session.append('user/message', user(text), { surfaceOp: 'append' })
    }
    const state: FederatedSessionState = {
      schema: 'dsh.federated.state.v1',
      dshSessionId: 'handoff',
      selected: { harness: 'claude', mode: 'plan', previousHarness: 'codex' },
      bindings: {},
      updatedAt: '2026-09-10T00:00:00.000Z',
    }
    const current = user('continue here')
    const document = createHandoffDocument({
      session,
      state,
      target: 'claude',
      currentMessages: [current],
      providers: [],
      maxHistoryMessages: 2,
    })

    expect(document.route).toEqual({ from: 'codex', to: 'claude', mode: 'plan' })
    expect(document.history.map(message => message.content[0]))
      .toEqual([{ type: 'text', text: 'two' }, { type: 'text', text: 'three' }])
    expect(document.currentInput).toEqual([current])
    expect(document.workspace.authority).toBe('workspace-and-git')
  })

  it('builds a small transfer prompt that names the durable context and mode', () => {
    const prompt = handoffPrompt('/workspace/.dsh/handoff.json', 'codex', 'plan')

    expect(prompt).toContain('Continue the DeepSeek Harness session.')
    expect(prompt).toContain('"/workspace/.dsh/handoff.json"')
    expect(prompt).toContain('schema dsh.handoff.v1')
    expect(prompt).toContain('Target Harness: codex.')
    expect(prompt).toContain('do not make workspace changes until the user approves a plan')
    expect(prompt).not.toContain('currentInput')
  })
})
