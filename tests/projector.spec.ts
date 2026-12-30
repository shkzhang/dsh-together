import { describe, expect, it, vi } from 'vitest'
import {
  ToolCallId,
  assistantStreamFirstTokenTime,
  createAssistantMessage,
  createUserMessage,
  expandAssistantStream,
} from '@deepseek-ai/dsh-llm'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { sessionFormatCatalog as catalog } from '@deepseek-ai/dsh-session-format-catalog'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { DshTurnProjector, rewriteCodexCitations, streamForContent } from '../src/projector.ts'
import { testSession } from './harness.ts'
import { deterministicDigest, renderTranscript } from '../src/handoff-v2.ts'
import { harnessProgressOf, transcriptContent } from '../src/harness-progress.ts'
import { ClaudeMessageMapper } from '../src/providers/claude-protocol.ts'

/**
 * Reopen the finished Session through the shipped storage reader: encode its
 * header and rows exactly as the JSONL log stores them, then restore.
 *
 * This is the check a person's history load performs, so a projection that
 * produces rows the current format rejects fails here instead of in the GUI on
 * the next restart.
 * @param session - the projected Session to encode and restore.
 * @returns the restored Session.
 */
function reopen(session: Session): Session {
  const rows = [catalog.encodeCurrentHeader(session.header, session.inheritedEventCount), ...session.snapshotEvents()]
  const restore = catalog.createRestore(rows[0], { recovery: 'strict', validation: 'current' })
  for (const row of rows.slice(1)) restore.decodeRow(row)
  const artifact = restore.finish()
  return Session.fromRestore(SessionId(artifact.header.id), artifact.events, artifact.header, artifact.inheritedEventCount, 'detached')
}

function user(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

/** Model-visible facts of one message: its role, its calls, and the calls it answers. */
function messageShape(session: Session) {
  return session.deriveMessages().map(message => ({
    role: message.role,
    calls: message.content.flatMap(block => block.type === 'tool-call' ? [String(block.id)] : []),
    results: message.role === 'tool' ? [String(message.toolCallId)] : [],
  }))
}

/**
 * Assert the pairing every provider rebuilds this history with: a call stays
 * open until its own result row answers it, and no other row may appear in
 * between. A call whose result arrives after later content makes the rebuild
 * invent a second result for it — the duplicate tool output a gateway rejects.
 * @param shape - model-visible message facts in transcript order.
 */
function expectAdjacentCallResults(shape: ReturnType<typeof messageShape>): void {
  let open: string[] = []
  for (const message of shape) {
    if (message.calls.length === 0 && message.results.length > 0) {
      for (const answered of message.results) open = open.filter(callId => callId !== answered)
      continue
    }
    expect(open, `a row follows unanswered calls ${open.join(', ')}`).toEqual([])
    open = [...message.calls]
  }
  expect(open).toEqual([])
}

describe('DshTurnProjector', () => {
  it('keeps merged Codex usage without charging a same-tick response to decode speed', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    try {
      const session = testSession('/tmp', 'same-tick')
      session.append('turn/start', { turn: 1 })
      const projector = new DshTurnProjector(session, 1, 1, 'codex', 'gpt-5.6-luna')
      projector.begin([user('check')])
      projector.delta({ type: 'assistant-delta', id: 'a', text: 'now' })
      projector.accept({
        type: 'assistant', id: 'a', phase: 'commentary', content: [{ type: 'text', text: 'now' }],
        usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 5, totalTokens: 10 },
      })
      projector.accept({
        type: 'tool-started', id: 't', name: 'read', arguments: {},
        usage: { inputTokens: 1, outputTokens: 4, reasoningTokens: 1, totalTokens: 5 },
      })
      projector.accept({ type: 'tool-completed', id: 't', output: 'ok', isError: false })
      projector.accept({ type: 'assistant', id: 'b', phase: 'final', content: [{ type: 'text', text: 'done' }] })
      projector.finish()
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const messages = reopen(session).snapshotEvents().filter(row => row.type === 'assistant/message')
      expect(messages[0]!.data.usage).toEqual({ inputTokens: 3, outputTokens: 7, cacheReadTokens: 5, reasoningTokens: 1, totalTokens: 15 })
      expect(assistantStreamFirstTokenTime(messages[0]!.data.stream)).toBeUndefined()
      expect(messages[1]!.data.usage).toBeUndefined()
    } finally {
      clock.mockRestore()
    }
  })

  it('preserves the first nonempty fragment per step through restore without a live subscriber', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    try {
      const session = testSession('/tmp', 'stream-speed')
      session.append('turn/start', { turn: 1 })
      const projector = new DshTurnProjector(session, 1, 1, 'codex', 'gpt-5.6-luna')
      projector.begin([user('check')])
      const usage = { inputTokens: 10, outputTokens: 50 }
      projector.delta({ type: 'assistant-delta', id: 'a', text: '' })
      clock.mockReturnValue(1_200)
      projector.delta({ type: 'assistant-delta', id: 'a', text: 'checking', channel: 'reasoning' })
      clock.mockReturnValue(1_350)
      projector.delta({ type: 'assistant-delta', id: 'a', text: 'now' })
      clock.mockReturnValue(1_700)
      projector.accept({ type: 'assistant', id: 'a', phase: 'commentary', content: [{ type: 'text', text: 'checking now' }], usage })
      projector.accept({ type: 'tool-started', id: 't', name: 'read', arguments: {} })
      clock.mockReturnValue(9_100)
      projector.toolArgsDelta({ type: 'tool-args-delta', id: 'u', name: 'read', delta: '{}' })
      clock.mockReturnValue(9_300)
      projector.accept({ type: 'tool-completed', id: 't', output: 'ok', isError: false })
      clock.mockReturnValue(9_600)
      projector.accept({ type: 'tool-started', id: 'u', name: 'read', arguments: {} })
      projector.accept({ type: 'tool-completed', id: 'u', output: 'ok', isError: false })
      clock.mockReturnValue(10_000)
      projector.accept({ type: 'assistant', id: 'b', phase: 'final', content: [{ type: 'text', text: 'done' }], usage })
      projector.finish()
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const messages = reopen(session).snapshotEvents().filter(row => row.type === 'assistant/message')
      expect(messages.map(row => assistantStreamFirstTokenTime(row.data.stream))).toEqual([1_200, 9_100, undefined])
      expect(messages[0]!.time).toBe(1_700)
      expect(messages[2]!.data).toMatchObject({ usage, message: { content: [{ type: 'text', text: 'done' }] } })
    } finally {
      clock.mockRestore()
    }
  })

  it('keeps the App Server history cursor when recording a raw Codex failure', () => {
    const session = testSession('/tmp', 'codex-failure-cursor')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'native')
    projector.begin([user('run a command')])
    projector.accept({ type: 'assistant', id: 'last-native-item', phase: 'final', content: [{ type: 'text', text: 'The command failed.' }] })
    const id = 'raw-failure'
    projector.accept({ type: 'tool-started', id, name: 'bash', arguments: { command: 'touch example.tmp' }, historyItem: false })
    projector.accept({ type: 'tool-completed', id, output: 'Operation not permitted', isError: true })
    expect(projector.progress()).toEqual({ lastNativeItemId: 'last-native-item', openCalls: 0 })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(reopen(session).snapshotEvents().filter(event => event.type === 'tool/call' || event.type === 'tool/result')).toMatchObject([
      { type: 'tool/call', data: { callId: 'codex:raw-failure', name: 'bash' } },
      { type: 'tool/result', data: { message: { toolCallId: 'codex:raw-failure', isError: true } } },
    ])
  })

  it('replays Monitor startup, a deduplicated answer, and a background notification as separate settled turns', () => {
    const session = testSession('/tmp', 'monitor-replay')
    const mapper = new ClaudeMessageMapper()
    session.append('turn/start', { turn: 1 })
    const first = new DshTurnProjector(session, 1, 1, 'claude', 'deepseek-v4.1-flash')
    first.begin([user('monitor training')])
    const initial = [
      { type: 'assistant', uuid: 'start-monitor', message: { content: [{ type: 'tool_use', id: 'monitor-call', name: 'Monitor', input: { timeout_ms: 1800000 } }] } },
      { type: 'user', uuid: 'monitor-result', message: { content: [{ type: 'tool_result', tool_use_id: 'monitor-call', content: '{"taskId":"monitor-1"}' }] } },
      { type: 'assistant', uuid: 'first-answer', message: { content: [{ type: 'text', text: 'Monitor started.' }] } },
      { type: 'result', subtype: 'success', uuid: 'first-result', is_error: false, result: 'Monitor started.' },
    ]
    for (const message of initial) for (const event of mapper.accept(message as never)) first.accept(event)
    // Settlement publishes the answer before finish or process EOF, even when result text repeats.
    expect(session.snapshotEvents().filter(event => event.type === 'step/start')).toHaveLength(2)
    expect(session.snapshotEvents().filter(event => event.type === 'step/end')).toHaveLength(2)
    first.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    const second = new DshTurnProjector(session, 2, 1, 'claude', 'deepseek-v4.1-flash', { toolOnlyFinish: true })
    second.begin([])
    const notification = '<task-notification><task-id>monitor-1</task-id><summary>Monitor expired</summary><event>stopped</event></task-notification>'
    for (const message of [
      { type: 'system', subtype: 'task_notification', uuid: 'expired', task_id: 'monitor-1', status: 'stopped', summary: 'Monitor expired' },
      { type: 'user', uuid: 'native-notification', message: { content: notification } },
      { type: 'assistant', uuid: 'background-answer', message: { content: [{ type: 'text', text: 'Monitoring finished.' }] } },
      { type: 'result', subtype: 'success', uuid: 'background-result', is_error: false, result: 'Monitoring finished.' },
    ]) for (const event of mapper.accept(message as never)) second.accept(event)
    second.finish()
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const restored = reopen(session)
    expectAdjacentCallResults(messageShape(restored))
    expect(restored.deriveMessages().map(message => ({
      role: message.role,
      source: message.source.kind,
      content: message.content,
      ...(message.role === 'assistant' ? { phase: message.source.phase } : {}),
    }))).toMatchInlineSnapshot(`
      [
        {
          "content": [
            {
              "text": "monitor training",
              "type": "text",
            },
          ],
          "role": "user",
          "source": "user",
        },
        {
          "content": [
            {
              "arguments": "{"timeout_ms":1800000}",
              "id": "claude:monitor-call",
              "name": "Monitor",
              "type": "tool-call",
            },
          ],
          "phase": undefined,
          "role": "assistant",
          "source": "model",
        },
        {
          "content": [
            {
              "text": "{"taskId":"monitor-1"}",
              "type": "text",
            },
          ],
          "role": "tool",
          "source": "tool",
        },
        {
          "content": [
            {
              "text": "Monitor started.",
              "type": "text",
            },
          ],
          "phase": undefined,
          "role": "assistant",
          "source": "model",
        },
        {
          "content": [
            {
              "text": "<task-notification><task-id>monitor-1</task-id><summary>Monitor expired</summary><event>stopped</event></task-notification>",
              "type": "text",
            },
          ],
          "role": "user",
          "source": "federated-background",
        },
        {
          "content": [
            {
              "text": "Monitoring finished.",
              "type": "text",
            },
          ],
          "phase": undefined,
          "role": "assistant",
          "source": "model",
        },
      ]
    `)
  })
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
      'user', 'assistant', 'tool', 'assistant',
    ])

    const replay = Session.create(SessionId('projector-replay'), events)
    expect(replay.deriveMessages()).toEqual(session.deriveMessages())
  })

  it('logs the admitted context window for a leg that makes no DSH request', () => {
    const session = testSession('/tmp/federated-projector', 'projector-context')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'claude', 'claude:native')

    projector.begin([user('continue')])
    projector.accept({ type: 'accounting', contextWindow: 200_000 })
    projector.accept({
      type: 'assistant',
      id: 'native-assistant',
      phase: 'final',
      content: [{ type: 'text', text: 'Done.' }],
      model: 'claude-test-2',
    })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const contexts = session.snapshotEvents().filter(event => event.type === 'request/context')
      .map(event => event.type === 'request/context' ? event.data : undefined)
    // The capacity report arrives before any message names a model, so it logs
    // the fallback route; the answer then moves the route to the model it
    // actually ran on. Capacity rides both rows, so pressure stays resolvable
    // across the change.
    expect(contexts).toEqual([
      { provider: 'federated/claude', model: 'claude:native', contextWindow: 200_000 },
      { provider: 'federated/claude', model: 'claude-test-2', contextWindow: 200_000 },
    ])
    expect(session.requestContext()).toMatchObject({ contextWindow: 200_000 })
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

  it('keeps product model-retry notifications off the log', () => {
    const session = testSession('/tmp/federated-projector', 'projector-retry-off')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'codex:native')

    projector.begin([user('run the check')])
    projector.accept({
      type: 'model-retry',
      phase: 'scheduled',
      retry: 1,
      maxRetries: 5,
      delayMs: 500,
      failure: { message: '503 Service Unavailable', code: 'api_error', status: 503 },
    })
    projector.accept({ type: 'model-retry', phase: 'started', retry: 1 })
    projector.accept({
      type: 'assistant',
      id: 'after-retry',
      phase: 'final',
      content: [{ type: 'text', text: 'Recovered.' }],
    })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // An llm/retry row must match the open native request/header, and a
    // projected turn has none — so the retries stay off the log entirely.
    const types = session.snapshotEvents().map(event => event.type)
    expect(types).not.toContain('llm/retry')
    expect(types).not.toContain('llm/retry-started')
    const replay = Session.create(SessionId('projector-retry-off-replay'), session.snapshotEvents())
    expect(replay.deriveMessages()).toEqual(session.deriveMessages())
  })

  it('keeps Codex progress with its tool step without making it a reply', () => {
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

    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const restored = reopen(session)
    const messages = restored.snapshotEvents().filter(event => event.type === 'assistant/message')
    expect(messages).toHaveLength(2)
    expect(messages[0]!.data.message.content).toMatchObject([
      { type: 'text', text: 'Reading the file now.' },
      { type: 'tool-call', id: 'codex:cmd-1', name: 'codex.command_execution' },
    ])
    expect(messages[0]!.data.message.source.replayState).not.toHaveProperty('progress')
    expect(messages[1]!.data.message.source.replayState).not.toHaveProperty('progress')
    expect(renderTranscript(restored)).toContain('Reading the file now.')
    expectAdjacentCallResults(messageShape(restored))
    const order = session.snapshotEvents().map(event => event.type)
    expect(order.indexOf('assistant/message')).toBeLessThan(order.indexOf('tool/call'))
  })

  it('splits sequential Codex commentary and final answer into separate steps so DSH foldedReplies controls visibility and copy text', async () => {
    const session = testSession('/tmp', 'codex-phases')
    const frames: AssistantStreamFrame[] = []
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'gpt-5.6-luna', { emitFrame: frame => frames.push(frame) })
    projector.begin([user('check')])
    for (const [id, phase, text] of [
      ['a', 'commentary', 'First update.'],
      ['b', 'commentary', 'Second update.'],
      ['c', 'final', 'Answer.'],
    ] as const) {
      projector.delta({ type: 'assistant-delta', id, text })
      projector.accept({ type: 'assistant', id, phase, content: [{ type: 'text', text }], usage: { inputTokens: 8, outputTokens: 2 } })
    }
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const restored = reopen(session)
    const messages = restored.snapshotEvents().filter(row => row.type === 'assistant/message')
    expect(messages).toHaveLength(3)
    expect(messages.map(row => row.data.message.content)).toEqual([
      [{ type: 'text', text: 'First update.' }],
      [{ type: 'text', text: 'Second update.' }],
      [{ type: 'text', text: 'Answer.' }],
    ])
    expect(messages.map(row => row.data.message.source.replayState)).toMatchObject([
      { phase: 'commentary', nativeMessageId: 'a' },
      { phase: 'commentary', nativeMessageId: 'b' },
      { phase: 'final', nativeMessageId: 'c' },
    ])
    expect(messages.reduce((sum, row) => sum + (row.data.usage?.inputTokens ?? 0), 0)).toBe(24)
    expect(messages.reduce((sum, row) => sum + (row.data.usage?.outputTokens ?? 0), 0)).toBe(6)
    expect(frames.flatMap(frame => frame.type === 'chunk' && frame.chunk.type === 'text-delta'
      ? [frame.chunk.text] : [])).toEqual(['First update.', 'Second update.', 'Answer.'])
    expect(renderTranscript(restored)).toContain('First update.')
    expect(renderTranscript(restored)).toContain('Second update.')
    expect(renderTranscript(restored)).toContain('Answer.')
    expect(deterministicDigest(restored)).toContain('## Newest assistant answer\nAnswer.')
    const { codexProjectedItemIds } = await import('../src/runtime.ts')
    expect(codexProjectedItemIds(restored)).toEqual(new Set(['a', 'b', 'c']))
  })

  it('keeps reasoning and untagged text distinct from Codex final answer in separate steps', () => {
    const session = testSession('/tmp', 'codex-interleaved')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'gpt-5.6-luna')
    projector.begin([user('go')])
    projector.accept({ type: 'assistant', id: 'unknown', phase: 'unknown', content: [{ type: 'text', text: 'Untyped.' }] })
    projector.accept({ type: 'assistant', id: 'check', phase: 'commentary', content: [
      { type: 'text', text: 'Checking.' }, { type: 'reasoning', text: 'Note.' }, { type: 'text', text: 'Verified.' },
    ] })
    projector.accept({ type: 'assistant', id: 'end', phase: 'final', content: [{ type: 'text', text: 'Done.' }] })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const rows = reopen(session).snapshotEvents().filter(event => event.type === 'assistant/message')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.data.message.content).toEqual([
      { type: 'text', text: 'Untyped.' },
      { type: 'text', text: 'Checking.' },
      { type: 'reasoning', text: 'Note.' },
      { type: 'text', text: 'Verified.' },
    ])
    expect(rows[1]!.data.message.content).toEqual([{ type: 'text', text: 'Done.' }])
    expect(renderTranscript(reopen(session))).not.toContain('Note.')
  })

  it.each(['completed', 'interrupted'] as const)('retains a sole Codex update when a turn ends without a final answer (%s)', reason => {
    const session = testSession('/tmp', 'codex-no-answer')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'gpt-5.6-luna')
    projector.begin([user('go')])
    projector.accept({ type: 'assistant', id: 'a', phase: 'commentary', content: [{ type: 'text', text: 'Still checking.' }] })
    if (reason === 'interrupted') projector.fail(new Error('cancelled'))
    else projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: reason } })
    const row = reopen(session).snapshotEvents().find(event => event.type === 'assistant/message')
    expect(row?.data.message.content).toEqual([{ type: 'text', text: 'Still checking.' }])
    expect(row?.data.message.source.replayState).not.toHaveProperty('progress')
  })

  it('keeps ACP commentary as ordinary text in its tool step so DSH foldedReplies controls folding', () => {
    const session = testSession('/tmp', 'antigravity-progress')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'antigravity', 'gemini-4-neon')
    projector.begin([user('inspect')])
    projector.accept({
      type: 'assistant',
      id: 'acp:1:0',
      phase: 'commentary',
      content: [
        { type: 'reasoning', text: 'Need to inspect the repo.' },
        { type: 'text', text: '读取仓库文件以确认实现。' },
      ],
    })
    projector.accept({ type: 'tool-started', id: 'acp:1:call-1', name: 'read', arguments: { path: 'src/projector.ts' } })
    projector.accept({ type: 'tool-completed', id: 'acp:1:call-1', output: 'ok', isError: false })
    projector.accept({
      type: 'assistant',
      id: 'acp:1:1',
      phase: 'final',
      content: [
        { type: 'reasoning', text: 'Ready to answer.' },
        { type: 'text', text: '最终结论。' },
      ],
    })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const restored = reopen(session)
    const messages = restored.snapshotEvents().filter(event => event.type === 'assistant/message')
    expect(messages).toHaveLength(2)
    expect(messages[0]!.data.message.content).toMatchObject([
      { type: 'reasoning', text: 'Need to inspect the repo.' },
      { type: 'text', text: '读取仓库文件以确认实现。' },
      { type: 'tool-call', id: 'antigravity:acp:1:call-1', name: 'read' },
    ])
    expect(messages[0]!.data.message.source.replayState).not.toHaveProperty('progress')
    expect(messages[1]!.data.message.content).toEqual([
      { type: 'reasoning', text: 'Ready to answer.' },
      { type: 'text', text: '最终结论。' },
    ])
    expect(messages[1]!.data.message.source.replayState).not.toHaveProperty('progress')
    expect(transcriptContent(messages[0]!.data.message)).toMatchObject([
      { type: 'reasoning', text: 'Need to inspect the repo.' },
      { type: 'text', text: '读取仓库文件以确认实现。' },
      { type: 'tool-call', id: 'antigravity:acp:1:call-1', name: 'read' },
    ])
    expect(renderTranscript(restored)).toContain('读取仓库文件以确认实现。')
    expect(deterministicDigest(restored)).toContain('## Newest assistant answer\n最终结论。')
  })

  it('retains Antigravity commentary when a steered step has reasoning but no tool call or answer', () => {
    const session = testSession('/tmp', 'antigravity-steered-narration')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'antigravity', 'gemini-4-neon')
    projector.begin([user('go')])
    projector.accept({
      type: 'assistant',
      id: 'acp:1:0',
      phase: 'commentary',
      content: [
        { type: 'reasoning', text: 'Thinking.' },
        { type: 'text', text: '先看一下。' },
      ],
    })
    projector.accept({ type: 'run-settled', phase: 'commentary' })
    projector.accept({ type: 'assistant', id: 'acp:1:redirect-1:1', phase: 'final', content: [{ type: 'text', text: '已按新要求处理。' }] })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const messages = reopen(session).snapshotEvents().filter(event => event.type === 'assistant/message')
    expect(messages[0]!.data.message.content).toEqual([
      { type: 'reasoning', text: 'Thinking.' },
      { type: 'text', text: '先看一下。' },
    ])
    expect(messages[0]!.data.message.source.replayState).not.toHaveProperty('progress')
  })

  it('keeps untagged intermediate text from harnesses like Claude as ordinary text and reads legacy codexProgress', () => {
    const session = testSession('/tmp', 'claude-narration')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'claude', 'deepseek-v4.1-flash')
    projector.begin([user('go')])
    projector.accept({ type: 'assistant', id: 'a', phase: 'unknown', content: [{ type: 'text', text: 'Start.' }] })
    projector.accept({ type: 'assistant', id: 'b', phase: 'final', content: [{ type: 'text', text: 'End.' }] })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const row = reopen(session).snapshotEvents().find(event => event.type === 'assistant/message')
    expect(row?.data.message.content).toEqual([{ type: 'text', text: 'Start.' }, { type: 'text', text: 'End.' }])
    expect(row?.data.message.source.replayState).not.toHaveProperty('progress')
    const legacy = {
      ...row!.data.message,
      content: [{ type: 'text' as const, text: 'Answer.' }],
      source: {
        kind: 'model' as const,
        provider: 'federated/codex',
        model: 'gpt-5.6-luna',
        replayState: {
          schema: 'dsh.federated.replay.v1',
          harness: 'codex',
          nativeMessageId: 'legacy',
          phase: 'final',
          codexProgress: [{ id: 'p1', index: 0, text: 'Old progress.' }],
        },
      },
    }
    expect(harnessProgressOf(legacy)).toEqual([{ id: 'p1', index: 0, text: 'Old progress.' }])
    expect(transcriptContent(legacy)).toEqual([
      { type: 'text', text: 'Old progress.' },
      { type: 'text', text: 'Answer.' },
    ])
  })

  it('settles every open tool with an error when the provider fails', () => {
    const session = testSession('/tmp/federated-projector', 'projector-failure')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'codex:native')

    projector.begin([user('run it')])
    projector.accept({ type: 'tool-started', id: 'cmd', name: 'codex.command_execution', arguments: {} })
    projector.fail(new Error('native process exited'))

    const result = session.snapshotEvents().find(event => event.type === 'tool/result')
    expect(result?.type === 'tool/result' ? result.data.message.isError : undefined).toBe(true)
    expect(result?.type === 'tool/result' ? result.data.message.content : undefined)
      .toEqual([{ type: 'text', text: expect.stringContaining('native process exited') }])
    expect(session.snapshotEvents().at(-1)?.type).toBe('step/end')
  })

  it('keeps a call paired with its result when the product reports a later call first', () => {
    const session = testSession('/tmp/federated-projector', 'projector-overlapping-calls')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'codex:native')

    projector.begin([user('compile the baseline')])
    // Codex waits for approval on the first command and starts a second one,
    // completed, before the first cell reports completed — the interleaving that
    // used to leave the first result in a later Step than its call.
    projector.accept({
      type: 'assistant',
      id: 'native-1',
      phase: 'commentary',
      content: [
        { type: 'text', text: 'Compiling now.' },
        {
          type: 'tool-call',
          id: ToolCallId('codex:exec-b'),
          name: 'codex.command_execution',
          arguments: '{"command":"latexmk"}',
        },
      ],
    })
    projector.accept({
      type: 'tool-started',
      id: 'exec-b',
      name: 'codex.command_execution',
      arguments: { command: 'latexmk' },
    })
    projector.accept({
      type: 'tool-started',
      id: 'exec-d',
      name: 'codex.command_execution',
      arguments: { command: 'ls' },
    })
    projector.accept({ type: 'tool-completed', id: 'exec-d', output: 'listing', isError: false })
    projector.accept({ type: 'tool-completed', id: 'exec-b', output: 'compiled', isError: false })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const shape = messageShape(session)
    expect(shape).toEqual([
      { role: 'user', calls: [], results: [] },
      { role: 'assistant', calls: ['codex:exec-b'], results: [] },
      { role: 'tool', calls: [], results: ['codex:exec-b'] },
      { role: 'assistant', calls: ['codex:exec-d'], results: [] },
      { role: 'tool', calls: [], results: ['codex:exec-d'] },
    ])
    expectAdjacentCallResults(shape)
    const calls = session.snapshotEvents().flatMap(event => event.type === 'tool/call' ? [event.data] : [])
    const results = session.snapshotEvents().flatMap(event => event.type === 'tool/result' ? [event.data] : [])
    // Each result stays in the Step its own call opened, and the held call opens
    // that later Step instead of sharing the one the first call still owned.
    expect(results.map(result => result.step)).toEqual(calls.map(call => call.step))
    expect(calls.map(call => call.step)).toEqual([1, 2])
  })

  it('never reopens a settled call when the same native start arrives twice', () => {
    const session = testSession('/tmp/federated-projector', 'projector-duplicate-start')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'codex:native')

    projector.begin([user('clone the repository')])
    // One native command reaches the projector twice: the product's own item
    // stream and the approval bridge both report it. The second copy is held
    // behind the open call, so it is replayed after that call's result — the
    // order where reopening it left every later fact withheld forever.
    projector.accept({
      type: 'tool-started',
      id: 'exec-1',
      name: 'bash',
      arguments: { command: 'git clone https://example.test/repo' },
    })
    projector.accept({
      type: 'tool-started',
      id: 'exec-1',
      name: 'codex.command_execution',
      arguments: { command: 'git clone https://example.test/repo' },
    })
    projector.accept({ type: 'tool-completed', id: 'exec-1', output: 'cloned', isError: false })
    projector.accept({
      type: 'tool-started',
      id: 'exec-2',
      name: 'bash',
      arguments: { command: 'pnpm test' },
    })
    projector.accept({ type: 'tool-completed', id: 'exec-2', output: 'pass', isError: false })
    projector.accept({
      type: 'assistant',
      id: 'final',
      phase: 'final',
      content: [{ type: 'text', text: 'Repository cloned and tests pass.' }],
    })
    projector.finish()

    const calls = session.snapshotEvents().flatMap(event => event.type === 'tool/call' ? [String(event.data.callId)] : [])
    expect(calls).toEqual(['codex:exec-1', 'codex:exec-2'])
    const results = session.snapshotEvents()
      .flatMap(event => event.type === 'tool/result' ? [String(event.data.message.toolCallId)] : [])
    expect(results).toEqual(['codex:exec-1', 'codex:exec-2'])
    expectAdjacentCallResults(messageShape(session))
    const texts = session.deriveMessages().flatMap(message => message.content
      .flatMap(block => block.type === 'text' ? [block.text] : []))
    expect(texts).toContain('Repository cloned and tests pass.')
  })

  it('releases a call the product never answers once it moves on', () => {
    const session = testSession('/tmp/federated-projector', 'projector-dropped-result')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'codex:native', { stalledCallMs: 0 })

    projector.begin([user('run the build')])
    projector.accept({ type: 'tool-started', id: 'exec-lost', name: 'bash', arguments: { command: 'pnpm build' } })
    // The result for `exec-lost` never arrives while the product keeps working;
    // without the release the whole turn stayed withheld behind it.
    projector.accept({
      type: 'assistant',
      id: 'later-1',
      phase: 'commentary',
      content: [{ type: 'text', text: 'Build output looks wrong, checking the types.' }],
    })
    projector.accept({
      type: 'assistant',
      id: 'later-2',
      phase: 'final',
      content: [{ type: 'text', text: 'Finished the review.' }],
    })
    projector.finish()

    const result = session.snapshotEvents()
      .find(event => event.type === 'tool/result' && String(event.data.message.toolCallId) === 'codex:exec-lost')
    expect(result?.type === 'tool/result' ? result.data.message.isError : undefined).toBe(true)
    expect(result?.type === 'tool/result' ? result.data.message.content : undefined)
      .toEqual([{ type: 'text', text: expect.stringContaining('never reached DSH') }])
    expectAdjacentCallResults(messageShape(session))
    const texts = session.deriveMessages().flatMap(message => message.content
      .flatMap(block => block.type === 'text' ? [block.text] : []))
    expect(texts).toContain('Finished the review.')
  })

  it('releases a stalled call from the timer while the product stays silent', () => {
    vi.useFakeTimers()
    const session = testSession('/tmp/federated-projector', 'projector-timer-release')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'zcode', 'zcode:native', { stalledCallMs: 200 })
    try {
      projector.begin([user('plan the migration')])
      projector.startStallTimer()
      projector.accept({ type: 'tool-started', id: 'call-lost', name: 'bash', arguments: { command: 'ls' } })
      // The result never arrives and nothing else is reported either — the
      // silence of a turn suspended on an ask. Only the timer can surface the
      // call and the facts already held behind it.
      projector.accept({
        type: 'assistant',
        id: 'later-1',
        phase: 'final',
        content: [{ type: 'text', text: 'Waiting for the approval before continuing.' }],
      })
      vi.advanceTimersByTime(150)
      expect(session.snapshotEvents().some(event => event.type === 'tool/result'
        && String(event.data.message.toolCallId) === 'zcode:call-lost')).toBe(false)
      vi.advanceTimersByTime(100)
      const released = session.snapshotEvents()
        .find(event => event.type === 'tool/result' && String(event.data.message.toolCallId) === 'zcode:call-lost')
      expect(released?.type === 'tool/result' ? released.data.message.isError : undefined).toBe(true)
      // A result that finally arrives after the release must not reopen the
      // pair or duplicate the row; the held message publishes at the settle
      // like every drained fact does.
      projector.accept({ type: 'tool-completed', id: 'call-lost', output: 'late output', isError: false })
      projector.finish()
      const rows = session.snapshotEvents()
        .filter(event => event.type === 'tool/result' && String(event.data.message.toolCallId) === 'zcode:call-lost')
      expect(rows).toHaveLength(1)
      expect(session.deriveMessages().flatMap(message => message.content
        .flatMap(block => block.type === 'text' ? [block.text] : [])))
        .toContain('Waiting for the approval before continuing.')
      expectAdjacentCallResults(messageShape(session))
    } finally {
      projector.stopStallTimer()
      vi.useRealTimers()
    }
  })

  it('holds one mid-turn user message until the open call has its result', () => {
    const session = testSession('/tmp/federated-projector', 'projector-overlapping-steer')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'codex:native')

    projector.begin([user('compile the baseline')])
    projector.accept({
      type: 'assistant',
      id: 'native-1',
      phase: 'commentary',
      content: [{
        type: 'tool-call',
        id: ToolCallId('codex:exec-b'),
        name: 'codex.command_execution',
        arguments: '{"command":"latexmk"}',
      }],
    })
    projector.accept({
      type: 'tool-started',
      id: 'exec-b',
      name: 'codex.command_execution',
      arguments: { command: 'latexmk' },
    })
    projector.steer(user('also check the appendix'))
    projector.accept({ type: 'tool-completed', id: 'exec-b', output: 'compiled', isError: false })
    projector.accept({
      type: 'assistant',
      id: 'native-2',
      phase: 'final',
      content: [{ type: 'text', text: 'Both are done.' }],
    })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const shape = messageShape(session)
    expectAdjacentCallResults(shape)
    expect(shape.map(message => message.role)).toEqual([
      'user', 'assistant', 'tool', 'user', 'assistant',
    ])
    // The steered message keeps its own row, after the result it waited behind.
    expect(session.deriveMessages().flatMap(message => message.content
      .flatMap(block => block.type === 'text' ? [block.text] : [])))
      .toEqual(['compile the baseline', 'compiled', 'also check the appendix', 'Both are done.'])
  })

  it('writes the facts a failure released only after the open calls settle', () => {
    const session = testSession('/tmp/federated-projector', 'projector-overlapping-failure')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'codex:native')

    projector.begin([user('compile the baseline')])
    projector.accept({
      type: 'assistant',
      id: 'native-1',
      phase: 'commentary',
      content: [{ type: 'text', text: 'Compiling now.' }],
    })
    projector.accept({
      type: 'tool-started',
      id: 'exec-b',
      name: 'codex.command_execution',
      arguments: { command: 'latexmk' },
    })
    projector.accept({
      type: 'tool-started',
      id: 'exec-d',
      name: 'codex.command_execution',
      arguments: { command: 'ls' },
    })
    projector.accept({ type: 'tool-completed', id: 'exec-d', output: 'listing', isError: false })
    projector.fail(new Error('native process exited'))

    const shape = messageShape(session)
    expectAdjacentCallResults(shape)
    const calls = session.snapshotEvents().flatMap(event => event.type === 'tool/call' ? [event.data] : [])
    const results = session.snapshotEvents().flatMap(event => event.type === 'tool/result' ? [event.data] : [])
    expect(results.map(result => result.step)).toEqual(calls.map(call => call.step))
    // The call the product never settled reports the interruption, and the batch
    // that waited behind it still reaches the transcript.
    const interrupted = results[0]?.message
    expect(interrupted?.isError).toBe(true)
    expect(interrupted?.content)
      .toEqual([{ type: 'text', text: expect.stringContaining('native process exited') }])
    expect(session.snapshotEvents().at(-1)?.type).toBe('step/end')
  })

  it.each([true, false])('treats a recorded approval service failure, not every tool error, as a visible response (%s)', serviceFailure => {
    const session = testSession('/tmp/federated-projector', `projector-denied-${serviceFailure}`)
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'antigravity', 'antigravity:native')
    projector.begin([user('work')])
    projector.accept({ type: 'tool-started', id: 'run', name: 'run_command', arguments: {} })
    const output = 'The automatic approval service timed out.'
    projector.accept({ type: 'tool-completed', id: 'run', output, isError: true, ...(serviceFailure && { approvalServiceError: true as const }) })
    projector.accept({ type: 'tool-completed', id: 'run', output: 'user denied permission', isError: true })
    if (!serviceFailure) {
      expect(() => projector.finish()).toThrow('without an assistant response')
      return
    }
    projector.finish()
    const results = reopen(session).snapshotEvents().flatMap(event => event.type === 'tool/result' ? [event.data.message] : [])
    expect(results).toMatchObject([{ isError: true, content: [{ type: 'text', text: output }] }])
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

  it('writes the advertised call verbatim when the tool event renders it differently', () => {
    const session = testSession('/tmp/federated-projector', 'projector-advertisement-wins')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'claude', 'claude:native')

    projector.begin([user('check the working tree')])
    // A product reports one call twice: its assistant item carries the native
    // name and pretty-printed input, its tool event carries the DSH display
    // name and the normalized arguments. The row has to repeat the message it
    // continues, or the stored log cannot be read back.
    projector.accept({
      type: 'assistant',
      id: 'native-1',
      phase: 'commentary',
      content: [{
        type: 'tool-call',
        id: ToolCallId('claude:call_1'),
        name: 'bash',
        arguments: '{"command":"git status"}',
      }],
    })
    projector.accept({
      type: 'tool-started',
      id: 'call_1',
      name: 'bash',
      arguments: { command: 'git', description: 'Show the working tree' },
    })
    projector.accept({ type: 'tool-completed', id: 'call_1', output: 'clean', isError: false })
    projector.accept({
      type: 'assistant',
      id: 'native-2',
      phase: 'final',
      content: [{ type: 'text', text: 'Clean.' }],
    })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const call = session.snapshotEvents().find(event => event.type === 'tool/call')
    expect(call?.type === 'tool/call' ? call.data : undefined).toMatchObject({
      name: 'bash',
      arguments: '{"command":"git status"}',
    })
    // The history load runs the strict current-format validation; a row that
    // disagrees with its advertisement throws there.
    const restored = reopen(session)
    expect(restored.deriveMessages().map(message => message.role)).toEqual([
      'user', 'assistant', 'tool', 'assistant',
    ])
  })
})

describe('rewriteCodexCitations', () => {
  it('rewrites Codex directives while preserving native DSH absolute file links', () => {
    expect(rewriteCodexCitations('See :codex-file-citation{path="/w/a.ts" purpose="source"}.')).toBe('See `/w/a.ts`.')
    expect(rewriteCodexCitations('::browser-complete{title="检查了桌面窗口状态"}\n继续说明')).toBe('检查了桌面窗口状态\n继续说明')
    expect(rewriteCodexCitations('Read [a.html](/Users/x/a.html) now')).toBe('Read [a.html](/Users/x/a.html) now')
  })

  it('normalizes Antigravity file:// links, line ranges, images, and sandbox /work paths', () => {
    const exists = (p: string) => p === '/Users/skzhang/robot-demo/app.py'
    expect(
      rewriteCodexCitations('See [app.py](file:///Users/skzhang/robot-demo/app.py#L10-L20) and [`notes.md`](file:///Users/skzhang/My%20Notes.md#L5).'),
    ).toBe('See [app.py](/Users/skzhang/robot-demo/app.py#L10-L20) and [`notes.md`](/Users/skzhang/My%20Notes.md#L5).')

    expect(
      rewriteCodexCitations(
        '- [README.md](file:///work/README.md)\n- [app.py](file:///work/app.py#L12-L20)',
        { workspaceCwd: '/Users/skzhang/robot-demo', exists },
      ),
    ).toBe('- [README.md](README.md)\n- [app.py](app.py#L12-L20)')

    // When /work exists and is the actual workspace, keep /work paths intact.
    expect(
      rewriteCodexCitations('[app.py](file:///work/app.py)', { workspaceCwd: '/work', exists: () => true }),
    ).toBe('[app.py](/work/app.py)')

    // Windows file:///C:/ and localhost forms + file:// images.
    expect(rewriteCodexCitations('[win](file:///C:/work/a.ts#L3) and [win2](file:///C%3A/work/b.ts:7)')).toBe(
      '[win](C:/work/a.ts#L3) and [win2](C:/work/b.ts#L7)',
    )
    expect(rewriteCodexCitations('[loc](file://localhost/tmp/a.ts#L2)')).toBe('[loc](/tmp/a.ts#L2)')
    expect(rewriteCodexCitations('![shot](file:///Users/x/a.png)')).toBe('![shot](/Users/x/a.png)')
    expect(rewriteCodexCitations('[![shot](file:///Users/x/a.png)](file:///Users/x/a.png)')).toBe(
      '[![shot](/Users/x/a.png)](/Users/x/a.png)',
    )
  })

  it('normalizes cross-harness IDE schemes, :line suffixes, and non-standard line fragments', () => {
    expect(rewriteCodexCitations('[自动触发](plugins/dsh-genui/src/summary/host.ts:148)')).toBe(
      '[自动触发](plugins/dsh-genui/src/summary/host.ts#L148)',
    )
    expect(rewriteCodexCitations('[root](app.py:42) [range](src/a.ts:10-20) [col](src/b.ts:10:5)')).toBe(
      '[root](app.py#L42) [range](src/a.ts#L10-L20) [col](src/b.ts#L10)',
    )
    expect(rewriteCodexCitations('[a](src/a.ts#L10-20) [b](src/b.ts#L10C4-L20C8) [c](src/c.ts#15) [d](src/d.ts#L0)')).toBe(
      '[a](src/a.ts#L10-L20) [b](src/b.ts#L10-L20) [c](src/c.ts#L15) [d](src/d.ts)',
    )
    expect(rewriteCodexCitations('[vsc](vscode://file/Users/x/a.ts:12:3) [cur](cursor://file/C:/work/b.ts:9)')).toBe(
      '[vsc](/Users/x/a.ts#L12) [cur](C:/work/b.ts#L9)',
    )
  })

  it('leaves images, remote links, heading anchors, and code blocks untouched', () => {
    expect(rewriteCodexCitations('![shot](/Users/x/a.png)')).toBe('![shot](/Users/x/a.png)')
    expect(rewriteCodexCitations('[docs](https://example.com:8080/a#L10-20)')).toBe('[docs](https://example.com:8080/a#L10-20)')
    expect(rewriteCodexCitations('[mail](mailto:a@b.com) [sec](README.md#安装) [top](#intro)')).toBe(
      '[mail](mailto:a@b.com) [sec](README.md#安装) [top](#intro)',
    )
    const withCode = 'Use `[a.py](file:///work/a.py)` in docs:\n```md\n[a.py](file:///work/a.py)\n::browser-complete{title="raw"}\n```'
    expect(rewriteCodexCitations(withCode, { workspaceCwd: '/Users/x/proj', exists: () => false })).toBe(withCode)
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

  it('stamps firstTokenTime on the first token delta and completedTime on completion', () => {
    const records = streamForContent(
      [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'answer' }],
      'stop',
      { inputTokens: 10, outputTokens: 50, totalTokens: 60 },
      { firstTokenTime: 1_000, completedTime: 3_500 },
    )
    expect(assistantStreamFirstTokenTime(records)).toBe(1_000)
    const expanded = expandAssistantStream(records)
    expect(expanded.at(-1)?.time).toBe(3_500)
  })

  it('omits synthetic token deltas when firstTokenTime is null while preserving complete blocks', () => {
    const records = streamForContent(
      [{ type: 'tool-call', id: ToolCallId('agy:1'), name: 'read_file', arguments: '{"path":"a.ts"}' }],
      'tool-calls',
      { inputTokens: 10, outputTokens: 200, totalTokens: 210 },
      { firstTokenTime: null, completedTime: 5_000 },
    )
    expect(assistantStreamFirstTokenTime(records)).toBeUndefined()
    expect(expandAssistantStream(records).map(record => record.chunk.type)).toEqual([
      'block-start', 'block-end', 'usage', 'finish',
    ])
  })
})

/** Frames one projector published, reduced to the facts the client fold pairs on. */
function frameOutline(frames: readonly AssistantStreamFrame[]): unknown[] {
  return frames.map(frame => {
    switch (frame.type) {
      case 'start':
        return { type: 'start', turn: frame.turn, step: frame.step }
      case 'chunk':
        return { type: 'chunk', index: frame.index, chunk: frame.chunk }
      case 'end':
        return { type: 'end', index: frame.index, outcome: frame.outcome }
    }
  })
}

describe('DshTurnProjector live attempts', () => {
  /** One scripted streaming turn: reasoning, text, a tool's args, then a tail message. */
  function streamedTurn() {
    const session = testSession('/tmp/federated-projector', 'projector-live')
    session.append('turn/start', { turn: 1 })
    const frames: AssistantStreamFrame[] = []
    const projector = new DshTurnProjector(session, 1, 1, 'zcode', 'glm-test', {
      emitFrame: frame => { frames.push(frame) },
      nextRevision: (() => { let r = 0; return () => ++r })(),
    })
    projector.begin([user('stream it')])
    projector.accept({ type: 'assistant-delta', id: 'm1', text: 'Plan. ', channel: 'reasoning' })
    projector.accept({ type: 'assistant-delta', id: 'm1', text: 'Listing.' })
    projector.accept({ type: 'tool-args-delta', id: 'call-9', name: 'bash', delta: '{"command":"ls"' })
    projector.accept({ type: 'tool-args-delta', id: 'call-9', name: 'bash', delta: '}' })
    projector.accept({
      type: 'assistant',
      id: 'm1',
      phase: 'final',
      content: [
        { type: 'reasoning', text: 'Plan. ' },
        { type: 'text', text: 'Listing.' },
      ],
    })
    projector.accept({ type: 'tool-started', id: 'call-9', name: 'bash', arguments: { command: 'ls' } })
    projector.accept({ type: 'tool-completed', id: 'call-9', output: 'listed', isError: false })
    projector.accept({ type: 'assistant-delta', id: 'm2', text: 'Done.' })
    projector.accept({
      type: 'assistant',
      id: 'm2',
      phase: 'final',
      content: [{ type: 'text', text: 'Done.' }],
    })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const messages = session.snapshotEvents().filter(event => event.type === 'assistant/message')
    return { frames, firstSeq: messages[0]?.seq, secondSeq: messages[1]?.seq }
  }

  it('gives each streamed message its own attempt, committed to its own message', () => {
    const { frames, firstSeq, secondSeq } = streamedTurn()
    expect(frameOutline(frames)).toEqual([
      { type: 'start', turn: 1, step: 1 },
      { type: 'chunk', index: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'Plan. ' } },
      { type: 'chunk', index: 1, chunk: { type: 'text-delta', index: 1, text: 'Listing.' } },
      {
        type: 'chunk', index: 2,
        chunk: { type: 'tool-call-delta', index: 2, id: 'zcode:call-9', name: 'bash', argumentsDelta: '{"command":"ls"' },
      },
      { type: 'chunk', index: 3, chunk: { type: 'tool-call-delta', index: 2, id: 'zcode:call-9', name: 'bash', argumentsDelta: '}' } },
      { type: 'end', index: 4, outcome: { kind: 'committed', eventType: 'assistant/message', seq: firstSeq } },
      { type: 'start', turn: 1, step: 2 },
      { type: 'chunk', index: 0, chunk: { type: 'text-delta', index: 0, text: 'Done.' } },
      { type: 'end', index: 1, outcome: { kind: 'committed', eventType: 'assistant/message', seq: secondSeq } },
    ])
    expect(firstSeq).toBeDefined()
    expect(secondSeq).toBeDefined()
  })

  it('numbers every frame revision consecutively from 1 as the stream contract requires', () => {
    // The host stream accumulator folds only strictly consecutive revisions
    // that restart at 1 per attached lifecycle; any other numbering is
    // silently unreadable there. Start, each chunk, and end each allocate the
    // next revision, continuing across attempts of the same turn.
    const { frames } = streamedTurn()
    const revisions = frames.map(frame => frame.revision)
    expect(revisions).toEqual([
      1, 2, 3, 4, 5, 6, // attempt 1: start, four chunks, end
      7, 8, 9, // attempt 2: start, chunk, end
    ])
  })

  it('abandons an attempt whose message never published when the turn fails', () => {
    const session = testSession('/tmp/federated-projector', 'projector-live-fail')
    session.append('turn/start', { turn: 1 })
    const frames: AssistantStreamFrame[] = []
    const projector = new DshTurnProjector(session, 1, 1, 'zcode', 'glm-test', {
      emitFrame: frame => { frames.push(frame) },
      nextRevision: (() => { let r = 0; return () => ++r })(),
    })
    projector.begin([user('stream it')])
    projector.accept({ type: 'assistant-delta', id: 'm1', text: 'Partial narration' })
    projector.fail(new Error('product died'))
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(frameOutline(frames)).toEqual([
      { type: 'start', turn: 1, step: 1 },
      { type: 'chunk', index: 0, chunk: { type: 'text-delta', index: 0, text: 'Partial narration' } },
      { type: 'end', index: 1, outcome: { kind: 'abandoned' } },
    ])
  })

  it('streams fragments that arrived behind an open call into the step they settle in', () => {
    const session = testSession('/tmp/federated-projector', 'projector-live-queued')
    session.append('turn/start', { turn: 1 })
    const frames: AssistantStreamFrame[] = []
    const projector = new DshTurnProjector(session, 1, 1, 'zcode', 'glm-test', {
      emitFrame: frame => { frames.push(frame) },
      nextRevision: (() => { let r = 0; return () => ++r })(),
    })
    projector.begin([user('parallel turn')])
    projector.accept({ type: 'assistant-delta', id: 'm1', text: 'Intro.' })
    projector.accept({ type: 'assistant', id: 'm1', phase: 'final', content: [{ type: 'text', text: 'Intro.' }] })
    projector.accept({ type: 'tool-started', id: 'call-1', name: 'bash', arguments: { command: 'ls' } })
    // The next message streams while the call still owes its result.
    projector.accept({ type: 'assistant-delta', id: 'm2', text: 'Queued.' })
    projector.accept({ type: 'tool-completed', id: 'call-1', output: 'listed', isError: false })
    projector.accept({ type: 'assistant', id: 'm2', phase: 'final', content: [{ type: 'text', text: 'Queued.' }] })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const messages = session.snapshotEvents().filter(event => event.type === 'assistant/message')
    const outline = frameOutline(frames)
    expect(outline).toEqual([
      { type: 'start', turn: 1, step: 1 },
      { type: 'chunk', index: 0, chunk: { type: 'text-delta', index: 0, text: 'Intro.' } },
      { type: 'end', index: 1, outcome: { kind: 'committed', eventType: 'assistant/message', seq: messages[0]?.seq } },
      { type: 'start', turn: 1, step: 2 },
      { type: 'chunk', index: 0, chunk: { type: 'text-delta', index: 0, text: 'Queued.' } },
      { type: 'end', index: 1, outcome: { kind: 'committed', eventType: 'assistant/message', seq: messages[1]?.seq } },
    ])
  })

  it('commits flushed final text on abort/failure so the streamed answer survives reload', () => {
    const session = testSession('/tmp/federated-projector', 'projector-abort-flushed')
    session.append('turn/start', { turn: 1 })
    const frames: AssistantStreamFrame[] = []
    const projector = new DshTurnProjector(session, 1, 1, 'antigravity', 'gemini-4-neon', {
      emitFrame: frame => { frames.push(frame) },
      nextRevision: (() => { let r = 0; return () => ++r })(),
    })
    projector.begin([user('install plugin')])
    projector.accept({ type: 'tool-started', id: 'call-1', name: 'bash', arguments: { command: 'git status' } })
    projector.accept({ type: 'tool-completed', id: 'call-1', output: 'clean', isError: false })
    projector.accept({ type: 'assistant-delta', id: 'acp:1:0', text: 'Installed successfully.' })
    // ACP flushes buffered text right before abort propagates into projector.fail().
    projector.accept({ type: 'assistant', id: 'acp:1:0', phase: 'final', content: [{ type: 'text', text: 'Installed successfully.' }] })
    projector.fail(new Error('user aborted hung prompt'))
    session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })

    const messages = session.snapshotEvents().filter(event => event.type === 'assistant/message')
    const finalMsg = messages.at(-1)
    expect(finalMsg?.data.message.content).toEqual([{ type: 'text', text: 'Installed successfully.' }])
    expect(frameOutline(frames)).toEqual([
      { type: 'start', turn: 1, step: 2 },
      { type: 'chunk', index: 0, chunk: { type: 'text-delta', index: 0, text: 'Installed successfully.' } },
      { type: 'end', index: 1, outcome: { kind: 'committed', eventType: 'assistant/message', seq: finalMsg?.seq } },
    ])
  })

  it('preserves real decode timing on streamed steps and skips synthetic 0ms decode on unstreamed tool steps', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_700_000_000_000)
      const session = testSession('/tmp/federated-projector', 'projector-tps-timing')
      session.append('turn/start', { turn: 1 })
      const projector = new DshTurnProjector(session, 1, 1, 'antigravity', 'gemini-4-neon')
      projector.begin([user('inspect and summarize')])

      // Step 1: non-streamed tool-call-only step (no assistant-delta / tool-args-delta)
      vi.advanceTimersByTime(1_500)
      projector.accept({
        type: 'tool-started',
        id: 'call-1',
        name: 'read_file',
        arguments: { path: 'a.ts' },
        usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
      })
      vi.advanceTimersByTime(300)
      projector.accept({ type: 'tool-completed', id: 'call-1', output: 'ok', isError: false })

      // Step 2: streamed response lasting 2,000ms for 100 output tokens -> 50 tok/s
      vi.advanceTimersByTime(600)
      const firstDeltaAt = Date.now()
      projector.accept({ type: 'assistant-delta', id: 'm2', text: 'Part 1. ' })
      vi.advanceTimersByTime(2_000)
      projector.accept({ type: 'assistant-delta', id: 'm2', text: 'Part 2.' })
      projector.accept({
        type: 'assistant',
        id: 'm2',
        phase: 'final',
        content: [{ type: 'text', text: 'Part 1. Part 2.' }],
        usage: { inputTokens: 1200, outputTokens: 100, totalTokens: 1300 },
      })
      projector.finish()
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

      // Must pass strict V4 persistence validation (BlockAssembler deep-equality check)
      const restored = reopen(session)
      const messages = restored.snapshotEvents().filter(event => event.type === 'assistant/message')
      expect(messages).toHaveLength(2)

      // Step 1 (non-streamed tool call): no synthetic token delta -> no 0ms decode pollution
      const step1 = messages[0]!
      expect(assistantStreamFirstTokenTime(step1.data.stream)).toBeUndefined()

      // Step 2 (streamed text): real first-token timestamp preserved -> decodeMs === 2000ms
      const step2 = messages[1]!
      const step2FirstToken = assistantStreamFirstTokenTime(step2.data.stream)
      expect(step2FirstToken).toBe(firstDeltaAt)
      expect(step2.time - (step2FirstToken ?? 0)).toBe(2_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not fabricate sub-20ms decode duration for a single synchronous burst delta', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_700_000_010_000)
      const session = testSession('/tmp/federated-projector', 'projector-burst-guard')
      session.append('turn/start', { turn: 1 })
      const projector = new DshTurnProjector(session, 1, 1, 'codex', 'gpt-test')
      projector.begin([user('hi')])
      vi.advanceTimersByTime(1_000)
      // Single delta flushed synchronously 1ms before assistant settlement
      projector.accept({ type: 'assistant-delta', id: 'm1', text: 'Full buffered answer.' })
      vi.advanceTimersByTime(1)
      projector.accept({
        type: 'assistant',
        id: 'm1',
        phase: 'final',
        content: [{ type: 'text', text: 'Full buffered answer.' }],
        usage: { inputTokens: 100, outputTokens: 500, totalTokens: 600 },
      })
      projector.finish()
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

      const restored = reopen(session)
      const msg = restored.snapshotEvents().find(event => event.type === 'assistant/message')
      expect(msg).toBeDefined()
      expect(assistantStreamFirstTokenTime(msg!.data.stream)).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('assigns distinct live block indexes per item id across non-Codex harnesses', () => {
    const session = testSession('/tmp/federated-projector', 'projector-live-block-ids')
    session.append('turn/start', { turn: 1 })
    const frames: AssistantStreamFrame[] = []
    const projector = new DshTurnProjector(session, 1, 1, 'claude', 'claude-sonnet', {
      emitFrame: frame => { frames.push(frame) },
      nextRevision: (() => { let r = 0; return () => ++r })(),
    })
    projector.begin([user('check')])
    projector.accept({ type: 'assistant-delta', id: 'claude:m1:block:0', text: 'Thinking A.', channel: 'reasoning' })
    projector.accept({ type: 'assistant-delta', id: 'claude:m1:block:1', text: 'First paragraph.' })
    projector.accept({ type: 'assistant-delta', id: 'claude:m1:block:1', text: ' Still first.' })
    projector.accept({ type: 'assistant-delta', id: 'claude:m1:block:2', text: 'Thinking B.', channel: 'reasoning' })
    projector.accept({ type: 'assistant-delta', id: 'claude:m1:block:3', text: 'Second paragraph.' })
    projector.accept({
      type: 'assistant',
      id: 'm1',
      phase: 'final',
      content: [
        { type: 'reasoning', text: 'Thinking A.' },
        { type: 'text', text: 'First paragraph. Still first.' },
        { type: 'reasoning', text: 'Thinking B.' },
        { type: 'text', text: 'Second paragraph.' },
      ],
    })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const msg = session.snapshotEvents().find(event => event.type === 'assistant/message')
    expect(frameOutline(frames)).toEqual([
      { type: 'start', turn: 1, step: 1 },
      { type: 'chunk', index: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'Thinking A.' } },
      { type: 'chunk', index: 1, chunk: { type: 'text-delta', index: 1, text: 'First paragraph.' } },
      { type: 'chunk', index: 2, chunk: { type: 'text-delta', index: 1, text: ' Still first.' } },
      { type: 'chunk', index: 3, chunk: { type: 'reasoning-delta', index: 2, text: 'Thinking B.' } },
      { type: 'chunk', index: 4, chunk: { type: 'text-delta', index: 3, text: 'Second paragraph.' } },
      { type: 'end', index: 5, outcome: { kind: 'committed', eventType: 'assistant/message', seq: msg?.seq } },
    ])
  })
})
