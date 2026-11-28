import { describe, expect, it } from 'vitest'
import {
  assertClaudeResult, claudeApiFailure, ClaudeMessageMapper,
} from '../src/providers/claude-protocol.ts'

describe('claudeApiFailure', () => {
  const assistant = (text: string, model = 'claude-opus') => ({
    type: 'assistant',
    session_id: 'claude-session',
    uuid: 'entry-1',
    parent_tool_use_id: null,
    message: { model, content: [{ type: 'text', text }] },
  }) as never

  it('reads a gateway rejection out of the assistant text the CLI prints', () => {
    const message = 'API Error: 503 Account selection failed: no available OpenAI accounts'
      + ' supporting model: deepseek-v4.1-flash (pool=0).'
    expect(claudeApiFailure(assistant(message))).toBe(message)
  })

  it('reads the connectivity failure the CLI reports the same way', () => {
    const message = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)"
    expect(claudeApiFailure(assistant(message))).toBe(message)
  })

  it('preserves a synthetic 400 without treating a real answer that quotes it as a rejection', () => {
    const text = "API Error: 400 Invalid discriminator value. Expected 'user' | 'assistant' at messages.1.role"
    expect(claudeApiFailure(assistant(text, '<synthetic>'))).toBe(text)
    expect(claudeApiFailure(assistant(text))).toBeUndefined()
  })

  it('leaves synthetic rate limits to the native retry policy', () => {
    expect(claudeApiFailure(assistant('API Error: 429 Rate limited', '<synthetic>'))).toBeUndefined()
  })

  it('leaves an ordinary answer and a terminal result alone', () => {
    expect(claudeApiFailure(assistant('OK'))).toBeUndefined()
    expect(claudeApiFailure({ type: 'result', subtype: 'success', is_error: false, result: '' } as never))
      .toBeUndefined()
  })
})

describe('ClaudeMessageMapper retry rows', () => {
  it('reports each scheduled retry and the attempt that follows its wait', () => {
    const mapper = new ClaudeMessageMapper()
    expect(mapper.accept({
      type: 'system',
      subtype: 'api_retry',
      attempt: 2,
      max_retries: 5,
      retry_delay_ms: 8788,
      error_status: 503,
      error: 'api_error',
      uuid: 'entry-retry',
      session_id: 'claude-session',
    } as never)).toEqual([{
      type: 'model-retry',
      phase: 'scheduled',
      retry: 2,
      maxRetries: 5,
      delayMs: 8788,
      failure: { message: 'API error (503) · attempt 2/5', code: 'api_error', status: 503 },
    }])

    // The message after the wait is the attempt that wait was for.
    const after = mapper.accept({
      type: 'assistant',
      session_id: 'claude-session',
      uuid: 'entry-next',
      parent_tool_use_id: null,
      message: { model: 'deepseek-v4.1-flash', content: [{ type: 'text', text: 'hi' }] },
    } as never)
    expect(after[0]).toEqual({ type: 'model-retry', phase: 'started', retry: 2 })
  })

  it('reads a retry that never got an answer as a connection failure', () => {
    const mapper = new ClaudeMessageMapper()
    expect(mapper.accept({
      type: 'system',
      subtype: 'api_retry',
      attempt: 1,
      max_retries: 3,
      retry_delay_ms: 500,
      error_status: null,
      error: 'api_error',
      uuid: 'entry-timeout',
      session_id: 'claude-session',
    } as never)[0]).toMatchObject({
      phase: 'scheduled',
      failure: { message: 'API error (no response) · attempt 1/3' },
    })
  })
})

describe('ClaudeMessageMapper model reporting', () => {
  it('keeps the model a turn ran on when the CLI reports a synthetic message', () => {
    const mapper = new ClaudeMessageMapper()
    mapper.accept({
      type: 'assistant',
      session_id: 'claude-session',
      uuid: 'entry-1',
      parent_tool_use_id: null,
      message: { model: 'deepseek-v4.1-flash', content: [{ type: 'text', text: 'answer' }] },
    } as never)
    expect(mapper.model).toBe('deepseek-v4.1-flash')

    // The CLI labels the notices it writes itself `<synthetic>`, and recording
    // that as the answering model would leave the reply without a brand.
    mapper.accept({
      type: 'assistant',
      session_id: 'claude-session',
      uuid: 'entry-2',
      parent_tool_use_id: null,
      message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 503' }] },
    } as never)
    expect(mapper.model).toBe('deepseek-v4.1-flash')
  })
})

describe('ClaudeMessageMapper', () => {
  it('tracks the last main-thread chain entry a later rewrite resumes after', () => {
    const mapper = new ClaudeMessageMapper()
    expect(mapper.chainUuid).toBeUndefined()

    mapper.accept({
      type: 'assistant',
      session_id: 'claude-session',
      uuid: 'entry-1',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'answer' }] },
    } as never)
    expect(mapper.chainUuid).toBe('entry-1')

    // A subagent frame belongs to a sidechain, so the fork point must not move.
    mapper.accept({
      type: 'assistant',
      session_id: 'claude-session',
      uuid: 'sidechain-1',
      parent_tool_use_id: 'tool-1',
      message: { content: [{ type: 'text', text: 'subagent answer' }] },
    } as never)
    expect(mapper.chainUuid).toBe('entry-1')

    // A tool result is a chain entry of the main thread.
    mapper.accept({
      type: 'user',
      session_id: 'claude-session',
      uuid: 'entry-2',
      parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] },
    } as never)
    expect(mapper.chainUuid).toBe('entry-2')
  })

  it('maps native assistant, tool, result, model, and usage messages in stream order', () => {
    const mapper = new ClaudeMessageMapper()

    expect(mapper.accept({
      type: 'system',
      subtype: 'init',
      session_id: 'claude-session',
      model: 'claude-test',
      claude_code_version: '2.1.0',
    } as never)).toEqual([{
      type: 'status',
      status: 'initialized',
      detail: 'Claude Code 2.1.0',
    }])

    const assistant = mapper.accept({
      type: 'assistant',
      session_id: 'claude-session',
      uuid: 'assistant-1',
      message: {
        model: 'claude-test-2',
        content: [
          { type: 'thinking', thinking: 'Inspect the repository.' },
          { type: 'text', text: 'I will inspect it.' },
          { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/workspace/a.ts' } },
        ],
      },
    } as never)
    expect(assistant).toEqual([
      {
        type: 'assistant',
        id: 'assistant-1',
        phase: 'unknown',
        content: [
          { type: 'reasoning', text: 'Inspect the repository.' },
          { type: 'text', text: 'I will inspect it.' },
          {
            // 广告块与 tool-started 必须同源：session 格式要求 tool/call 行逐字
            // 复制它继续的那条广告，两份不同拼写会让日志无法重放。
            type: 'tool-call',
            id: 'claude:tool-1',
            name: 'read',
            arguments: '{"file_path":"/workspace/a.ts"}',
          },
        ],
        model: 'claude-test-2',
      },
      {
        type: 'tool-started',
        id: 'tool-1',
        name: 'read',
        arguments: { file_path: '/workspace/a.ts' },
      },
    ])

    expect(mapper.accept({
      type: 'user',
      session_id: 'claude-session',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'tool-1',
          content: [{ type: 'text', text: 'source text' }],
        }],
      },
      tool_use_result: { content: 'file contents', lineCount: 1 },
    } as never)).toEqual([{
      type: 'tool-completed',
      id: 'tool-1',
      output: '{\n  "content": "file contents",\n  "lineCount": 1\n}',
      isError: false,
    }])

    const final = mapper.accept({
      type: 'result',
      subtype: 'success',
      session_id: 'claude-session',
      uuid: 'result-1',
      is_error: false,
      result: 'The task is complete.',
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 2,
        output_tokens: 4,
      },
    } as never)
    // The result's `usage` is a turn-wide aggregate over requests the assistant
    // messages already reported one by one, so it never rides this message:
    // only text that never streamed becomes its own row.
    expect(final).toEqual([{
      type: 'assistant',
      id: 'result-1',
      phase: 'final',
      content: [{ type: 'text', text: 'The task is complete.' }],
      model: 'claude-test-2',
    }, { type: 'run-settled' }])
    expect(mapper.sessionId).toBe('claude-session')
    expect(mapper.model).toBe('claude-test-2')
    expect(mapper.cursor).toBe(4)
  })

  it('reports each request usage once across the messages that repeat it', () => {
    const mapper = new ClaudeMessageMapper()
    const frame = {
      type: 'assistant',
      session_id: 'claude-session',
      uuid: 'assistant-1',
      message: {
        id: 'msg_api_1',
        model: 'claude-test-2',
        content: [{ type: 'text', text: 'Reading.' }],
        usage: {
          input_tokens: 10,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 2,
          output_tokens: 4,
        },
      },
    }
    expect(mapper.accept(frame as never)).toEqual([{
      type: 'assistant',
      id: 'assistant-1',
      phase: 'unknown',
      content: [{ type: 'text', text: 'Reading.' }],
      model: 'claude-test-2',
      usage: {
        inputTokens: 10,
        outputTokens: 4,
        totalTokens: 19,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
      },
    }])
    // The same API request streamed again: billed once, so the row carries the
    // text without a second usage sample.
    expect(mapper.accept({ ...frame, uuid: 'assistant-2' } as never)).toEqual([{
      type: 'assistant',
      id: 'assistant-2',
      phase: 'unknown',
      content: [{ type: 'text', text: 'Reading.' }],
      model: 'claude-test-2',
    }])
  })

  it('publishes the admitted context window from the result model usage', () => {
    const mapper = new ClaudeMessageMapper()
    expect(mapper.accept({
      type: 'result',
      subtype: 'success',
      session_id: 'claude-session',
      uuid: 'result-1',
      is_error: false,
      result: '',
      usage: {},
      modelUsage: {
        'claude-test-2': { inputTokens: 1, outputTokens: 1, contextWindow: 200_000 },
        'claude-haiku': { inputTokens: 1, outputTokens: 1, contextWindow: 64_000 },
      },
    } as never)).toEqual([{ type: 'accounting', contextWindow: 200_000 }, { type: 'run-settled' }])
  })

  it('does not duplicate a final result already present in assistant text', () => {
    const mapper = new ClaudeMessageMapper()
    mapper.accept({
      type: 'assistant',
      session_id: 'claude-session',
      uuid: 'assistant',
      message: { content: [{ type: 'text', text: 'Finished.' }] },
    } as never)

    expect(mapper.accept({
      type: 'result',
      subtype: 'success',
      session_id: 'claude-session',
      uuid: 'result',
      is_error: false,
      result: 'Finished.',
      usage: {},
    } as never)).toEqual([{ type: 'run-settled' }])
  })

  it('streams thinking deltas on the reasoning channel and text deltas as text', () => {
    const mapper = new ClaudeMessageMapper()
    expect(mapper.accept({
      type: 'stream_event',
      session_id: 'claude-session',
      uuid: 'entry-think',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'pondering' },
      },
    } as never)).toEqual([{
      type: 'assistant-delta',
      id: 'claude-block-0',
      text: 'pondering',
      channel: 'reasoning',
    }])
    expect(mapper.accept({
      type: 'stream_event',
      session_id: 'claude-session',
      uuid: 'entry-text',
      event: {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: 'hello' },
      },
    } as never)).toEqual([{
      type: 'assistant-delta',
      id: 'claude-block-1',
      text: 'hello',
    }])
  })
})

describe('Claude Bash calls', () => {
  it('retains whether the call requested execution without the sandbox', () => {
    const mapper = new ClaudeMessageMapper()
    const events = mapper.accept({
      type: 'assistant', session_id: 'session', uuid: 'entry', parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: 'call-1', name: 'Bash',
        input: { command: 'pwd', description: 'Working directory', dangerouslyDisableSandbox: true } }] },
    } as never)
    const call = events.find(event => event.type === 'tool-started')
    expect(call).toMatchObject({ name: 'bash', arguments: { command: 'pwd', dangerouslyDisableSandbox: true } })
  })
})

describe('assertClaudeResult', () => {
  it('accepts a non-empty success and rejects native failure details', () => {
    expect(assertClaudeResult({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'done',
    } as never)).toBe('completed')

    expect(() => assertClaudeResult({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['tool failed', 'model stopped'],
      result: '',
    } as never)).toThrow('tool failed; model stopped')
  })
})

describe('Claude background notices', () => {
  it('keeps string and text-block task inputs verbatim and folds repeated native ids', () => {
    const mapper = new ClaudeMessageMapper()
    const text = '<task-notification><task-id>monitor-1</task-id><summary>Monitor event: training</summary><event>epoch 12</event></task-notification>'
    const message = { type: 'user', uuid: 'notification-1', session_id: 'native', message: { content: text } } as never
    expect(mapper.accept(message)).toEqual([{
      type: 'native-notice', id: 'notification-1', summary: 'Monitor event: training', text, modelInput: true,
    }])
    expect(mapper.accept(message)).toEqual([])
    expect(mapper.accept({ type: 'user', uuid: 'notification-2', session_id: 'native',
      message: { content: [{ type: 'text', text }] } } as never)).toEqual([{
      type: 'native-notice', id: 'notification-2', summary: 'Monitor event: training', text, modelInput: true,
    }])
  })

  it('counts task telemetry without projecting any of it into the conversation', () => {
    const mapper = new ClaudeMessageMapper()
    const frames = [
      { subtype: 'background_tasks_changed', tasks: [] },
      { subtype: 'session_state_changed', state: 'running' },
      { subtype: 'task_notification', task_id: 'monitor-1', status: 'stopped', summary: 'Monitor expired' },
      { subtype: 'task_started', task_id: 'monitor-1', description: 'Monitor training' },
      { subtype: 'task_progress', task_id: 'monitor-1', description: 'epoch 12' },
      { subtype: 'task_updated', task_id: 'monitor-1', patch: { status: 'killed' } },
      { subtype: 'background_tasks_changed', tasks: [{ task_id: 'ambient', ambient: true }] },
    ]
    for (const [index, frame] of frames.entries()) {
      const message = { type: 'system', session_id: 'native', uuid: `task-frame-${index}`, ...frame }
      expect(mapper.accept(message as never)).toEqual([])
    }
    expect(mapper.cursor).toBe(frames.length)
  })

  it('does not mistake a tool output or an ordinary prompt for a new native input', () => {
    const mapper = new ClaudeMessageMapper()
    expect(mapper.accept({ type: 'user', uuid: 'human', message: { content: 'hello' } } as never)).toEqual([])
    expect(mapper.accept({ type: 'user', uuid: 'tool', message: {
      content: [{ type: 'tool_result', tool_use_id: 'read-1', content: '<task-notification>in a file</task-notification>' }],
    } } as never)).toEqual([{ type: 'tool-completed', id: 'read-1', output: '<task-notification>in a file</task-notification>', isError: false }])
  })
})

describe('ClaudeMessageMapper sidechain frames', () => {
  const sidechainAssistant = {
    type: 'assistant',
    session_id: 'claude-session',
    uuid: 'side-1',
    parent_tool_use_id: 'call_00_pcRNZLkb7vgQ8p7w6yof9806',
    message: {
      model: 'deepseek-v4.1-flash',
      content: [
        { type: 'text', text: 'subagent progress note' },
        { type: 'tool_use', id: 'side-tool-1', name: 'Read', input: { file_path: '/w/a.ts' } },
      ],
    },
  } as never
  const sidechainUser = {
    type: 'user',
    session_id: 'claude-session',
    uuid: 'side-2',
    parent_tool_use_id: 'call_00_pcRNZLkb7vgQ8p7w6yof9806',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'side-tool-1', content: 'file body' }],
    },
  } as never

  it('maps subagent frames to sidechain events, never chain events', () => {
    const mapper = new ClaudeMessageMapper()
    expect(mapper.accept(sidechainAssistant)).toEqual([{
      type: 'sidechain',
      parent: 'call_00_pcRNZLkb7vgQ8p7w6yof9806',
      frame: {
        kind: 'assistant',
        blocks: [
          { type: 'text', text: 'subagent progress note' },
          { type: 'tool-call', id: 'side-tool-1', name: 'Read', arguments: JSON.stringify({ file_path: '/w/a.ts' }, null, 2) },
        ],
        model: 'deepseek-v4.1-flash',
      },
    }])
    expect(mapper.accept(sidechainUser)).toEqual([{
      type: 'sidechain',
      parent: 'call_00_pcRNZLkb7vgQ8p7w6yof9806',
      frame: { kind: 'tool-result', id: 'side-tool-1', output: 'file body', isError: false },
    }])
  })

  it('keeps the chain point and the main-chain mapping untouched', () => {
    const mapper = new ClaudeMessageMapper()
    mapper.accept(sidechainAssistant)
    mapper.accept(sidechainUser)
    const mainChain = mapper.accept({
      type: 'user',
      session_id: 'claude-session',
      uuid: 'main-1',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'call_00_pcRNZLkb7vgQ8p7w6yof9806',
          content: 'subagent final answer',
        }],
      },
    } as never)
    expect(mainChain).toEqual([{
      type: 'tool-completed',
      id: 'call_00_pcRNZLkb7vgQ8p7w6yof9806',
      output: expect.stringContaining('subagent final answer'),
      isError: false,
    }])
    expect(mapper.chainUuid).toBe('main-1')
  })
})

describe('Agent result envelope unwrapping', () => {
  const agentResult = (toolUseResult: unknown) => {
    const mapper = new ClaudeMessageMapper()
    return mapper.accept({
      type: 'user',
      session_id: 'claude-session',
      uuid: 'main-9',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_agent_1', content: [{ type: 'text', text: 'x' }] }],
      },
      tool_use_result: toolUseResult,
    } as never)
  }

  it('unwraps the subagent answer from the Agent result envelope', () => {
    const events = agentResult({
      status: 'completed',
      prompt: 'echo of the delegation prompt',
      agentId: 'a3e3080ee186e0387',
      agentType: 'Explore',
      content: [{ type: 'text', text: '任务1完成：顶层共 33 个条目。' }],
      usage: { input_tokens: 1343 },
    })
    expect(events).toEqual([{
      type: 'tool-completed',
      id: 'call_agent_1',
      output: '任务1完成：顶层共 33 个条目。',
      isError: false,
    }])
  })

  it('keeps the raw mirror for other tools and for envelopes without text', () => {
    const bash = agentResult({ stdout: 'file list', interrupted: false })
    expect(bash[0]).toMatchObject({ output: JSON.stringify({ stdout: 'file list', interrupted: false }, null, 2) })
    const empty = agentResult({ status: 'completed', content: [] })
    expect(JSON.parse((empty[0] as { output: string }).output)).toMatchObject({ status: 'completed' })
  })
})

describe('Anthropic usage counters', () => {
  /**
   * A usage object that names no counter is not a report of zero tokens. The
   * caller records the message id as billed when usage is present, so treating
   * it as zeros made every later sample of that same message look like a
   * duplicate and left the turn's totals empty.
   */
  it('reports nothing for a usage object that carries no counter', () => {
    const mapper = new ClaudeMessageMapper()
    const events = mapper.accept({
      type: 'assistant',
      message: { id: 'msg-partial', model: 'deepseek-v4.1-flash', content: [{ type: 'text', text: 'hi' }], usage: {} },
      uuid: 'u1',
    } as never)
    const assistant = events.find(event => event.type === 'assistant')
    expect(assistant !== undefined && 'usage' in assistant).toBe(false)
  })

  it('keeps a real zero input alongside a real output', () => {
    const mapper = new ClaudeMessageMapper()
    const events = mapper.accept({
      type: 'assistant',
      message: {
        id: 'msg-real',
        model: 'deepseek-v4.1-flash',
        content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 0, output_tokens: 909 },
      },
      uuid: 'u2',
    } as never)
    const assistant = events.find(event => event.type === 'assistant')
    // Named counters are honoured even when one of them is genuinely zero.
    expect(assistant?.type === 'assistant' ? assistant.usage : undefined).toEqual({
      inputTokens: 0,
      outputTokens: 909,
      totalTokens: 909,
    })
  })
})
