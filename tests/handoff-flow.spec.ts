import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { boundSummary, summarizeHandoffPrompt } from '../src/summarize.ts'
import { HandoffSummarizeProjector, HANDOFF_TOOL_NAME } from '../src/handoff-projector.ts'
import { DshTurnProjector } from '../src/projector.ts'
import { testSession } from './harness.ts'

function user(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

describe('summarize prompt', () => {
  it('is a short English prompt that never copies the context', () => {
    const prompt = summarizeHandoffPrompt(8192, 'Claude Code')
    expect(prompt).toContain('HANDOFF SUMMARIZATION')
    expect(prompt).toContain('Target assistant: Claude Code.')
    expect(prompt).toContain("under 4915 words")
    // The prompt is the whole request: bounded by construction.
    expect(prompt.length).toBeLessThan(1_500)
  })

  it('bounds the produced summary to the token budget', () => {
    const bounded = boundSummary('```markdown\nwrapped answer\n```', { summaryBudgetTokens: 8192, summaryTurnTimeoutMs: 1, notesFreshnessMs: 1, transcriptTailKiB: 16, envelopeCapKiB: 32 })
    expect(bounded).toBe('wrapped answer')
    const clipped = boundSummary('x'.repeat(10_000), { summaryBudgetTokens: 64, summaryTurnTimeoutMs: 1, notesFreshnessMs: 1, transcriptTailKiB: 16, envelopeCapKiB: 32 })
    expect(clipped.length).toBeLessThanOrEqual(64 * 4 + 64)
    expect(clipped).toContain('[truncated at the summary budget]')
  })
})

function firstResultBlock(session: { snapshotEvents(): { type: string }[] }): ({ type: string } & Record<string, unknown>) | undefined {
  const result = session.snapshotEvents().find(event => event.type === 'tool/result') as unknown as {
    data: { message: { content: ({ type: string } & Record<string, unknown>)[] } }
  }
  return result.data.message.content[0]
}

describe('handoff summarize projector', () => {
  it('folds the whole summarization turn into one synthetic tool card', () => {
    const session = testSession('/tmp/fh-card', 'handoff-card')
    const base = new DshTurnProjector(session, 3, 0, 'codex', 'fake-gpt', { toolOnlyFinish: true })
    const card = new HandoffSummarizeProjector(base, {
      phase: 'summarize',
      source: 'codex',
      requestedMode: 'auto',
      strategy: 'summary',
      prompt: 'Summarize for Claude Code.',
    })
    card.begin()
    card.accept({ type: 'assistant-delta', id: 'i1', text: 'GOAL: ' })
    card.accept({ type: 'assistant-delta', id: 'i1', text: 'ship the login.' })
    card.accept({ type: 'tool-started', id: 'native-1', name: 'shell', arguments: {} })
    card.accept({ type: 'tool-completed', id: 'native-1', output: 'noise', isError: false })
    card.accept({
      type: 'assistant',
      id: 'i1',
      phase: 'final',
      content: [{ type: 'text', text: 'GOAL: ship the login.' }],
      model: 'fake-gpt',
    })
    card.finish()

    const events = session.snapshotEvents()
    const calls = events.filter(event => event.type === 'tool/call')
    const results = events.filter(event => event.type === 'tool/result')
    expect(calls).toHaveLength(1)
    expect(results).toHaveLength(1)
    expect((calls[0] as unknown as { data: { name: string } }).data.name).toBe(HANDOFF_TOOL_NAME)
    const argumentsText = (calls[0] as unknown as { data: { arguments: string } }).data.arguments
    expect(argumentsText).toContain('Summarize for Claude Code.')
    expect(argumentsText).toContain('"source":"codex"')
    // The result is a status line; the summary itself lands as a visible
    // assistant text step so the chat surface renders it unfounded-foldable.
    const resultBlock = (results[0] as unknown as { data: { message: { content: ({ type: string } & Record<string, unknown>)[] } } }).data.message.content[0]
    expect(resultBlock?.type).toBe('tool-result')
    expect(resultBlock?.type === 'tool-result' ? JSON.stringify(resultBlock.content) : undefined)
      .toContain('Handoff brief captured')
    // Two steps: the card's tool container step, then the summary answer step.
    expect(events.filter(event => event.type === 'step/start')).toHaveLength(2)
    expect(events.filter(event => event.type === 'step/end')).toHaveLength(2)
    const answer = events.filter(event => event.type === 'assistant/message').at(-1) as unknown as {
      data: { message: { content: { type: string; text?: string }[] } }
    }
    expect(answer.data.message.content.at(-1)).toEqual({ type: 'text', text: 'GOAL: ship the login.' })
    // The turn logged two steps (card + visible answer), and the following
    // projector offsets by this count — undercounting reuses a step number.
    expect(card.stepsConsumed()).toBe(2)
    expect(card.summaryText()).toBe('GOAL: ship the login.')
  })

  it('settles the card as an error when the source produced nothing and reports failures', () => {
    const session = testSession('/tmp/fh-card', 'handoff-card-empty')
    const base = new DshTurnProjector(session, 1, 0, 'codex', 'fake-gpt', { toolOnlyFinish: true })
    const card = new HandoffSummarizeProjector(base, {
      phase: 'summarize', source: 'codex', requestedMode: 'summary', strategy: 'summary', prompt: 'p',
    })
    card.begin()
    card.finish()
    const emptyBlock = firstResultBlock(session)
    expect(emptyBlock?.type === 'tool-result' ? emptyBlock.isError : undefined).toBe(true)
    expect(emptyBlock?.type === 'tool-result' ? JSON.stringify(emptyBlock.content) : undefined).toContain('empty summary')

    const failed = testSession('/tmp/fh-card', 'handoff-card-fail')
    const failing = new HandoffSummarizeProjector(
      new DshTurnProjector(failed, 1, 0, 'codex', 'fake-gpt', { toolOnlyFinish: true }),
      { phase: 'summarize', source: 'codex', requestedMode: 'summary', strategy: 'summary', prompt: 'p' },
    )
    failing.begin()
    failing.fail(new Error('service unavailable'))
    const failedBlock = firstResultBlock(failed)
    expect(failedBlock?.type === 'tool-result' ? failedBlock.isError : undefined).toBe(true)
    const failedText = failedBlock?.type === 'tool-result' ? JSON.stringify(failedBlock.content) : undefined
    expect(failedText).toContain('service unavailable')
    expect(failedText).toContain('Falling back to the deterministic digest')
  })

  it('does not leak the synthetic card into the resume scan', async () => {
    const { lastProjectedNativeItem } = await import('../src/runtime.ts')
    const session = testSession('/tmp/fh-card', 'handoff-card-scan')
    session.append('tool/call', {
      turn: 1, step: 1,
      callId: 'codex:federated-handoff-x',
      name: HANDOFF_TOOL_NAME,
      arguments: '{}',
    })
    session.append('tool/call', {
      turn: 1, step: 1,
      callId: 'codex:msg_7',
      name: 'shell',
      arguments: '{}',
    })
    expect(lastProjectedNativeItem(session, 'codex')).toBe('msg_7')
  })
})

describe('assistant message of the card step', () => {
  it('carries the tool-call block so the transcript replays the card', async () => {
    const session = testSession('/tmp/fh-card', 'handoff-card-replay')
    session.append('user/message', user('q'), { surfaceOp: 'append' })
    const base = new DshTurnProjector(session, 2, 1, 'codex', 'fake-gpt', { toolOnlyFinish: true })
    const card = new HandoffSummarizeProjector(base, {
      phase: 'summarize', source: 'codex', requestedMode: 'auto', strategy: 'summary', prompt: 'p',
    })
    card.begin()
    card.accept({
      type: 'assistant',
      id: 'i1',
      phase: 'final',
      content: [{ type: 'text', text: 'summary body' }],
      model: 'fake-gpt',
    })
    card.finish()
    const assistant = session.snapshotEvents().find(event => event.type === 'assistant/message') as unknown as {
      data: { message: { content: { type: string }[] } }
    }
    expect(assistant.data.message.content.map(block => block.type)).toEqual(['tool-call'])
    expect((session.snapshotEvents().at(-1) as unknown as { type: string }).type).toBe('step/end')
  })
})
