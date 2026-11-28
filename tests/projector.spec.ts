import { describe, expect, it, vi } from 'vitest'
import {
  ToolCallId,
  createAssistantMessage,
  createUserMessage,
  expandAssistantStream,
} from '@deepseek-ai/dsh-llm'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { sessionFormatCatalog as catalog } from '@deepseek-ai/dsh-session-format-catalog'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { DshTurnProjector, rewriteCodexCitations, streamForContent } from '../src/projector.ts'
import { testSession } from './harness.ts'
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

  const renderName = 'mcp__dsh_federated__dsh_tool_render_ui'
  const receipt = '[genui-render]\nstatus=rendered\ntitle="Roles"\nrendered=1'
  const content = [{ type: 'text', text: receipt }]
  it.each([
    ['codex', renderName, receipt],
    ['claude', renderName, JSON.stringify(content)],
    ['zcode', 'dsh_tool_render_ui', JSON.stringify({ content })],
  ] as const)('preserves the GenUI toolview and presenter data on %s and after restore', (harness, name, output) => {
    const session = testSession('/tmp', 'render-replay')
    session.append('turn/start', { turn: 1 })
    const args = { spec: { title: 'Roles', items: [{ type: 'table', columns: ['Role'], rows: [['Writer']] }] } }
    const presentation = { ...args.spec, 'dsh-go/view': { kind: 'view' } }
    const presentRenderUi = vi.fn(() => presentation)
    const frames: AssistantStreamFrame[] = []
    const projector = new DshTurnProjector(session, 1, 1, harness, 'native', {
      presentRenderUi, emitFrame: frame => frames.push(frame), toolOnlyFinish: true,
    })
    projector.begin([user('show roles')])
    const id = 'call_1'
    projector.toolArgsDelta({ type: 'tool-args-delta', id, name, delta: '{' })
    if (harness === 'claude') projector.accept({ type: 'assistant', id: 'a', phase: 'unknown', content: [
      { type: 'tool-call', id: projector.callIdFor(id), name, arguments: JSON.stringify(args) },
    ] })
    projector.accept({ type: 'tool-started', id, name, arguments: args })
    projector.accept({ type: 'tool-completed', id, output, isError: false, meta: { federatedHarness: { harness } } })
    projector.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(presentRenderUi).toHaveBeenCalledWith(args, receipt)
    expect(frames).toContainEqual(expect.objectContaining({ chunk: expect.objectContaining({ name: 'render_ui' }) }))
    for (const view of [session, reopen(session)]) {
      expect(view.snapshotEvents().filter(e => e.type === 'tool/call').map(e => e.data.name)).toEqual(['render_ui'])
      expect(view.deriveMessages().flatMap(m => m.content.flatMap(b => b.type === 'tool-call' ? [b.name] : []))).toEqual(['render_ui'])
      expect(view.snapshotEvents().find(e => e.type === 'tool/result')?.data).toMatchObject({
        meta: { ...presentation, federatedHarness: { harness }, federatedToolName: name },
        message: { content: [{ type: 'text', text: output }] },
      })
    }
  })

  it.each([
    [renderName, receipt, true, true],
    [renderName, '[genui-render]\nstatus=invalid', false, true],
    ['mcp__other__dsh_tool_render_ui', receipt, false, true],
    [renderName, receipt, false, false],
  ] as const)('does not generate cards for failed, unrelated or unshared calls (%s %s %s %s)', (name, output, isError, shared) => {
    const session = testSession('/tmp')
    const presentRenderUi = vi.fn(() => ({ items: [] }))
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'native', { ...(shared ? { presentRenderUi } : {}), toolOnlyFinish: true })
    session.append('turn/start', { turn: 1 })
    projector.begin([user('show roles')])
    projector.accept({ type: 'tool-started', id: 'call', name, arguments: {} })
    projector.accept({ type: 'tool-completed', id: 'call', output, isError })
    projector.finish()
    expect(presentRenderUi).not.toHaveBeenCalled()
    expect(session.snapshotEvents().find(e => e.type === 'tool/call')?.data.name).toBe(shared && name === renderName ? 'render_ui' : name)
    expect(session.snapshotEvents().find(e => e.type === 'tool/result')?.data.meta ?? {}).not.toHaveProperty('items')
  })

  it('maps the Claude Code form of a shared render_ui call to the GenUI toolview', () => {
    const session = testSession('/tmp')
    const presentRenderUi = vi.fn(() => ({ items: [] }))
    const projector = new DshTurnProjector(session, 1, 1, 'claude', 'native', { presentRenderUi, toolOnlyFinish: true })
    session.append('turn/start', { turn: 1 })
    projector.begin([user('show roles')])
    projector.accept({ type: 'tool-started', id: 'call', name: 'mcp__dsh-federated__dsh_tool_render_ui', arguments: {} })
    projector.accept({ type: 'tool-completed', id: 'call', output: receipt, isError: false })
    projector.finish()
    expect(session.snapshotEvents().find(e => e.type === 'tool/call')?.data.name).toBe('render_ui')
    expect(session.snapshotEvents().find(e => e.type === 'tool/result')?.data.meta)
      .toMatchObject({ items: [], federatedToolName: 'mcp__dsh-federated__dsh_tool_render_ui' })
  })

  describe('shared artifact calls', () => {
    const note = 'Created "Plan" as art-abcd1234 (v1, 90 bytes). Put this marker on its own line in your answer, where it belongs:\n\n```dsh-ui\n{"artifact":"art-abcd1234"}\n```'
    const artifactMeta = { kind: 'artifact', action: 'create', id: 'art-abcd1234', version: 1, title: 'Plan', engine: 'dil', session: 'render-replay' }
    const args = { action: 'create', title: 'Plan', source: '<box><text>Plan</text></box>' }

    it.each([
      ['codex', 'mcp__dsh_federated__dsh_tool_artifact', note],
      ['claude', 'mcp__dsh-federated__dsh_tool_artifact', JSON.stringify([{ type: 'text', text: note }])],
      ['zcode', 'dsh_tool_artifact', JSON.stringify({ content: [{ type: 'text', text: note }] })],
    ] as const)('records the %s call as a native artifact call with its metadata, also after restore', (harness, name, output) => {
      const session = testSession('/tmp', 'render-replay')
      session.append('turn/start', { turn: 1 })
      const sharedResultMeta = vi.fn(() => artifactMeta)
      const projector = new DshTurnProjector(session, 1, 1, harness, 'native', { sharedResultMeta, toolOnlyFinish: true })
      projector.begin([user('plan it')])
      const id = 'call_1'
      if (harness === 'claude') projector.accept({ type: 'assistant', id: 'a', phase: 'unknown', content: [
        { type: 'tool-call', id: projector.callIdFor(id), name, arguments: JSON.stringify(args) },
      ] })
      projector.accept({ type: 'tool-started', id, name, arguments: args })
      projector.accept({ type: 'tool-completed', id, output, isError: false, meta: { federatedHarness: { harness } } })
      projector.finish()
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      expect(sharedResultMeta).toHaveBeenCalledWith('artifact', output)
      for (const view of [session, reopen(session)]) {
        expect(view.snapshotEvents().filter(e => e.type === 'tool/call').map(e => e.data.name)).toEqual(['artifact'])
        expect(view.deriveMessages().flatMap(m => m.content.flatMap(b => b.type === 'tool-call' ? [b.name] : []))).toEqual(['artifact'])
        expect(view.snapshotEvents().find(e => e.type === 'tool/result')?.data).toMatchObject({
          meta: { ...artifactMeta, federatedHarness: { harness }, federatedToolName: name },
          message: { content: [{ type: 'text', text: output }] },
        })
      }
    })

    it('keeps no artifact metadata on a failed call', () => {
      const session = testSession('/tmp')
      const sharedResultMeta = vi.fn(() => artifactMeta)
      const projector = new DshTurnProjector(session, 1, 1, 'codex', 'native', { sharedResultMeta, toolOnlyFinish: true })
      session.append('turn/start', { turn: 1 })
      projector.begin([user('plan it')])
      projector.accept({ type: 'tool-started', id: 'call', name: 'mcp__dsh_federated__dsh_tool_artifact', arguments: args })
      projector.accept({ type: 'tool-completed', id: 'call', output: 'artifact create: "source" is required.', isError: true })
      projector.finish()
      expect(sharedResultMeta).not.toHaveBeenCalled()
      expect(session.snapshotEvents().find(e => e.type === 'tool/call')?.data.name).toBe('artifact')
      expect(session.snapshotEvents().find(e => e.type === 'tool/result')?.data.meta)
        .toEqual({ federatedToolName: 'mcp__dsh_federated__dsh_tool_artifact' })
    })

    it.each([
      ['mcp__dsh_federated__dsh_tool_artifact', false],
      ['mcp__other__dsh_tool_artifact', true],
    ] as const)('keeps the harness name of %s when artifact is not shared (shared=%s)', (name, shared) => {
      const session = testSession('/tmp')
      const sharedResultMeta = vi.fn(() => artifactMeta)
      const projector = new DshTurnProjector(session, 1, 1, 'codex', 'native', { ...(shared ? { sharedResultMeta } : {}), toolOnlyFinish: true })
      session.append('turn/start', { turn: 1 })
      projector.begin([user('plan it')])
      projector.accept({ type: 'tool-started', id: 'call', name, arguments: args })
      projector.accept({ type: 'tool-completed', id: 'call', output: note, isError: false })
      projector.finish()
      expect(sharedResultMeta).not.toHaveBeenCalled()
      expect(session.snapshotEvents().find(e => e.type === 'tool/call')?.data.name).toBe(name)
      expect(session.snapshotEvents().find(e => e.type === 'tool/result')?.data.meta ?? {}).not.toHaveProperty('id')
    })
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
})
