import { describe, expect, it } from 'vitest'
import { assertClaudeResult, ClaudeMessageMapper } from '../src/providers/claude-protocol.ts'

describe('ClaudeMessageMapper', () => {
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
            type: 'tool-call',
            id: 'claude:tool-1',
            name: 'Read',
            arguments: '{\n  "file_path": "/workspace/a.ts"\n}',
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
    expect(final).toEqual([{
      type: 'assistant',
      id: 'result-1',
      phase: 'final',
      content: [{ type: 'text', text: 'The task is complete.' }],
      model: 'claude-test-2',
      usage: {
        inputTokens: 10,
        outputTokens: 4,
        totalTokens: 19,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
      },
    }])
    expect(mapper.sessionId).toBe('claude-session')
    expect(mapper.model).toBe('claude-test-2')
    expect(mapper.cursor).toBe(4)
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
    } as never)).toEqual([])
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
