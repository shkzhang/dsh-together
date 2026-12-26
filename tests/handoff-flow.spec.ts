import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { boundSummary, summarizeHandoffPrompt } from '../src/summarize.ts'
import { HandoffSummarizeProjector, HANDOFF_TOOL_NAME, logHandoffDeliverCard } from '../src/handoff-projector.ts'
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

function firstResultMessage(session: { snapshotEvents(): { type: string }[] }): ({ isError?: boolean; content: unknown[] } & Record<string, unknown>) | undefined {
  const result = session.snapshotEvents().find(event => event.type === 'tool/result') as unknown as {
    data: { message: { isError?: boolean; content: unknown[] } & Record<string, unknown> }
  }
  return result.data.message
}

describe('handoff summarize projector', () => {
  it('folds the whole summarization turn into one synthetic tool card', () => {
    const session = testSession('/tmp/fh-card', 'handoff-card')
    const frames: AssistantStreamFrame[] = []
    const base = new DshTurnProjector(session, 3, 0, 'codex', 'gpt-5.6-luna', {
      toolOnlyFinish: true, emitFrame: frame => frames.push(frame),
    })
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
    expect(frames).toMatchObject([
      { type: 'start', turn: 3, step: 0 },
      { type: 'chunk', chunk: { type: 'tool-call-delta', name: HANDOFF_TOOL_NAME, argumentsDelta: 'GOAL: ' } },
      { type: 'chunk', chunk: { type: 'tool-call-delta', name: HANDOFF_TOOL_NAME, argumentsDelta: 'ship the login.' } },
    ])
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
    // The whole summary is the card's own result: it stays inside the tool
    // card instead of spilling into the chat surface as a visible answer step.
    const resultMessage = (results[0] as unknown as { data: { message: { role: string; isError?: boolean; content: unknown[] } } }).data.message
    expect(resultMessage.role).toBe('tool')
    expect(resultMessage.isError).toBe(false)
    expect(JSON.stringify(resultMessage.content)).toContain('GOAL: ship the login.')
    // One step: the card's tool container step carries the result; no extra
    // answer step follows, and the next projector offsets by exactly one. The
    // single assistant message holds the tool-call block and no visible text.
    expect(events.filter(event => event.type === 'step/start')).toHaveLength(1)
    expect(events.filter(event => event.type === 'step/end')).toHaveLength(1)
    const assistantRows = events.filter(event => event.type === 'assistant/message') as unknown as {
      data: { message: { content: { type: string; text?: string }[] } }
    }[]
    expect(assistantRows).toHaveLength(1)
    expect(frames.at(-1)).toMatchObject({ type: 'end', outcome: { kind: 'committed' } })
    expect(assistantRows[0]?.data.message.content.every(block => block.type === 'tool-call')).toBe(true)
    expect(card.stepsConsumed()).toBe(1)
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
    const empty = firstResultMessage(session)
    expect(empty?.isError).toBe(true)
    expect(empty === undefined ? undefined : JSON.stringify(empty.content)).toContain('empty summary')

    const failed = testSession('/tmp/fh-card', 'handoff-card-fail')
    const failing = new HandoffSummarizeProjector(
      new DshTurnProjector(failed, 1, 0, 'codex', 'fake-gpt', { toolOnlyFinish: true }),
      { phase: 'summarize', source: 'codex', requestedMode: 'summary', strategy: 'summary', prompt: 'p' },
    )
    failing.begin()
    failing.fail(new Error('service unavailable'))
    const failedMessage = firstResultMessage(failed)
    expect(failedMessage?.isError).toBe(true)
    expect(failedMessage === undefined ? undefined : JSON.stringify(failedMessage.content))
      .toContain('service unavailable')
    expect(failedMessage === undefined ? undefined : JSON.stringify(failedMessage.content))
      .toContain('Falling back to the deterministic digest')
  })

  it('does not leak the synthetic card into the resume scan', async () => {
    const { codexProjectedItemIds, lastProjectedNativeItem } = await import('../src/runtime.ts')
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
    expect([...codexProjectedItemIds(session)]).toEqual(['msg_7'])
  })

  it('logs the delivery card with the complete prompt as one closed step', () => {
    const session = testSession('/tmp/fh-card', 'handoff-card-deliver')
    const projector = new DshTurnProjector(session, 2, 3, 'codex', 'fake-gpt', { toolOnlyFinish: true })
    logHandoffDeliverCard(projector, {
      phase: 'deliver',
      from: 'dsh',
      to: 'codex',
      strategy: 'summary',
      prompt: 'Continue the DeepSeek Harness session.\nA bounded handoff envelope…',
      briefChars: 512,
      transcriptBytes: 4096,
      directory: '/tmp/handoff-dir',
    })
    const events = session.snapshotEvents()
    const calls = events.filter(event => event.type === 'tool/call')
    expect(calls).toHaveLength(1)
    const argumentsText = (calls[0] as unknown as { data: { arguments: string } }).data.arguments
    expect(JSON.parse(argumentsText)).toMatchObject({
      phase: 'deliver',
      from: 'dsh',
      to: 'codex',
      strategy: 'summary',
      prompt: 'Continue the DeepSeek Harness session.\nA bounded handoff envelope…',
    })
    // One closed step at the caller-given position; the next projector
    // continues at step 4.
    expect(events.filter(event => event.type === 'step/start')).toHaveLength(1)
    expect((events.find(event => event.type === 'step/start') as unknown as { data: { turn: number; step: number } }).data)
      .toEqual({ turn: 2, step: 3 })
    const results = events.filter(event => event.type === 'tool/result')
    expect(results).toHaveLength(1)
    const resultMessage = (results[0] as unknown as { data: { message: { isError?: boolean; content: unknown[] } } }).data.message
    expect(resultMessage === undefined ? undefined : JSON.stringify(resultMessage.content))
      .toContain('已把交接上下文投递给 codex')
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

  it('drops late deltas after settlement and reports actual steps consumed by the wrapped projector', () => {
    const session = testSession('/tmp/fh-card', 'handoff-card-late-delta')
    session.append('turn/start', { turn: 5 })
    const base = new DshTurnProjector(session, 5, 1, 'antigravity', 'gemini-4-neon', { toolOnlyFinish: true })
    expect(base.stepsConsumed()).toBe(0)
    const card = new HandoffSummarizeProjector(base, {
      phase: 'summarize', source: 'antigravity', requestedMode: 'auto', strategy: 'summary', prompt: 'p',
    })
    card.begin()
    expect(card.stepsConsumed()).toBe(1)
    card.accept({ type: 'assistant-delta', id: 'i1', text: 'partial' })
    card.fail(new Error('timed out'))
    // Late fragments arriving after fail/finish must not open a stray step or mutate the summary.
    card.accept({ type: 'assistant-delta', id: 'i1', text: ' trailing noise' })
    card.accept({ type: 'assistant', id: 'i1', phase: 'final', content: [{ type: 'text', text: 'late text' }] })

    expect(card.stepsConsumed()).toBe(1)
    expect(card.summaryText()).toBe('')
    const starts = session.snapshotEvents().filter(event => event.type === 'step/start')
    const ends = session.snapshotEvents().filter(event => event.type === 'step/end')
    expect(starts).toHaveLength(1)
    expect(ends).toHaveLength(1)

    // If the underlying projector ever advances by more than one step,
    // stepsConsumed() reports the actual count so the next projector never collides.
    const multiSession = testSession('/tmp/fh-card', 'handoff-card-multi-step')
    multiSession.append('turn/start', { turn: 5 })
    const multiBase = new DshTurnProjector(multiSession, 5, 1, 'codex', 'gpt-test', { toolOnlyFinish: true })
    const multiCard = new HandoffSummarizeProjector(multiBase, {
      phase: 'summarize', source: 'codex', requestedMode: 'auto', strategy: 'summary', prompt: 'p',
    })
    multiCard.begin()
    multiBase.accept({ type: 'tool-started', id: 'extra', name: 'bash', arguments: {} })
    multiBase.accept({ type: 'tool-completed', id: 'extra', output: 'ok', isError: false })
    multiCard.finish()
    expect(multiCard.stepsConsumed()).toBe(2)

    const next = new DshTurnProjector(multiSession, 5, 1 + multiCard.stepsConsumed(), 'codex', 'gpt-test', { toolOnlyFinish: true })
    logHandoffDeliverCard(next, {
      phase: 'deliver', from: 'codex', to: 'codex', strategy: 'summary',
      prompt: 'go', briefChars: 10, transcriptBytes: 100, directory: '/tmp/d',
    })
    const stepNumbers = multiSession.snapshotEvents()
      .filter(event => event.type === 'step/start')
      .map(event => (event as unknown as { data: { step: number } }).data.step)
    expect(stepNumbers).toEqual([1, 2, 3])
  })
})
