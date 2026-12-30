import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import type { HarnessEvent, HarnessInteractionBridge, HarnessSteerSink } from '../src/contracts.ts'
import { DshTurnProjector } from '../src/projector.ts'
import { transcriptContent } from '../src/harness-progress.ts'
import { testSession } from './harness.ts'
import {
  CodexAppServerProtocol,
  codexToolCompleted,
  codexToolStarted,
  fileChangesOutsideWorkspace, codexRolloutTool,
} from '../src/providers/codex-protocol.ts'

describe('Codex item mapping', () => {
  it('unwraps MCP text, preserves the native envelope and respects MCP isError', () => {
    const result = { content: [{ type: 'text', text: 'transcript missing' }], structuredContent: null, _meta: { trace: 'native' }, isError: true }
    expect(codexToolCompleted({ id: 'context-1', type: 'mcpToolCall', status: 'completed', result })).toMatchObject({
      type: 'tool-completed', output: 'transcript missing', isError: true,
      meta: { federatedHarness: { harness: 'codex', mcpResult: result, mcpError: null } },
    })
    expect(codexToolCompleted({ id: 'context-2', type: 'mcpToolCall', status: 'completed', result: { content: [{ type: 'text', text: 'shared context' }] } })).toMatchObject({ output: 'shared context', isError: false })
  })

  it('strips ANSI escape sequences from command output', () => {
    // Codex's aggregatedOutput carries the raw terminal stream; the DSH-native
    // tool card renders it verbatim and shows ESC[2m/ESC[31m as mojibake.
    expect(codexToolCompleted({
      id: 'ansi-1',
      type: 'commandExecution',
      status: 'completed',
      aggregatedOutput: '\u001b[2m2026-11-01T08:31:02.907Z\u001b[0m \u001b[2m175\u001b[0m \u001b[31mnpm WARN deprecated\u001b[0m left-pad@1.0.0',
    })).toMatchObject({
      output: '2026-11-01T08:31:02.907Z 175 npm WARN deprecated left-pad@1.0.0',
      isError: false,
    })
  })


  it('maps image generation and MCP items without losing native result metadata', () => {
    expect(codexToolStarted({
      id: 'image-1',
      type: 'imageGeneration',
      revisedPrompt: 'a small robot',
      transparentBackground: true,
    })).toEqual({
      type: 'tool-started',
      id: 'image-1',
      name: 'codex.image_generation',
      arguments: { revisedPrompt: 'a small robot', transparentBackground: true },
    })

    expect(codexToolCompleted({
      id: 'image-1',
      type: 'imageGeneration',
      status: 'completed',
      savedPath: '/workspace/robot.png',
      revisedPrompt: 'a small robot',
      result: { size: '1024x1024' },
    })).toMatchObject({
      type: 'tool-completed',
      id: 'image-1',
      output: expect.stringContaining('/workspace/robot.png'),
      isError: false,
      meta: {
        federatedHarness: {
          harness: 'codex',
          artifact: { kind: 'image', path: '/workspace/robot.png' },
          revisedPrompt: 'a small robot',
        },
      },
    })

    // The wire result carries the whole PNG inline; the transcript must show
    // the saved path and the revised prompt, never the base64 wall.
    expect(codexToolStarted({
      id: 'image-2',
      type: 'imageGeneration',
      revisedPrompt: null,
      transparentBackground: null,
    })).toMatchObject({ arguments: {} })
    expect(codexToolCompleted({
      id: 'image-2',
      type: 'imageGeneration',
      status: 'completed',
      savedPath: '/workspace/big.png',
      revisedPrompt: null,
      result: { data: 'iVBORw0KGgoAAAANSUhEUg' },
    })).toMatchObject({
      output: 'Generated image: /workspace/big.png',
    })

    expect(codexToolCompleted({
      id: 'mcp-1',
      type: 'mcpToolCall',
      status: 'failed',
      error: { message: 'remote failure' },
    })).toMatchObject({
      type: 'tool-completed',
      id: 'mcp-1',
      isError: true,
      output: expect.stringContaining('remote failure'),
    })
  })
})

describe('CodexAppServerProtocol', () => {
  it('identifies bridge reads from Codex approval metadata rather than arguments or a sibling call', async () => {
    const input = new PassThrough(), output = new PassThrough()
    const server = new JsonRpcLineTransport(output, input)
    server.onRequest(async method => method === 'initialize' ? { userAgent: 'fixture' } : { thread: { id: 'reader-thread' } })
    server.start()
    const approve = vi.fn(async (ask: { bridgeRead?: string }) => ask.bridgeRead === 'skill')
    const protocol = new CodexAppServerProtocol(input, output, {
      clientVersion: '0.123.4',
      cwd: '/workspace', model: 'gpt-5.6-luna', mode: 'default', mcpServers: ['dsh_federated'],
      permission: { sandbox: 'workspace-write', approval: 'ask', autoApprove: true },
      interaction: { approve, ask: async () => ({ selected: [] }) }, signal: new AbortController().signal, emit: () => {}, stallMs: 60000, streamAttempts: 1,
    })
    try {
      await protocol.initialize()
      for (const [serverName, tool, sensitive, expected] of [
        ['dsh_federated', 'dsh_skill_read', false, 'accept'], ['other', 'dsh_skill_read', false, 'decline'],
        ['dsh_federated', 'dsh_notes_write', false, 'decline'], ['dsh_federated', 'dsh_skill_read', true, 'decline'],
      ] as const) {
        const result = await server.request('mcpServer/elicitation/request', { threadId: 'reader-thread', turnId: 'turn', mode: 'form', serverName,
          message: 'dsh_skill_read', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: tool, codex_sensitive_action: sensitive, tool_params: { name: 'dsh_skill_read' } } })
        expect(result.action).toBe(expected)
      }
      const wire = 'dsh_skill_read'
      const message = `Allow the dsh_federated MCP server to run tool "${wire}"?`
      const meta = { codex_approval_kind: 'mcp_tool_call', tool_description: `[DSH reader: ${wire}]\nRead skill`, tool_params: { name: 'dsh-production-deploy' } }
      const params = { threadId: 'reader-thread', turnId: 'turn', mode: 'form', serverName: 'dsh_federated', message, requestedSchema: { type: 'object', properties: {} }, _meta: meta }
      for (const [override, expected] of [
        [{}, 'accept'], [{ serverName: 'other' }, 'decline'], [{ mode: 'url' }, 'decline'],
        [{ message: message.replace(wire, 'dsh_notes_write') }, 'decline'],
        [{ _meta: { ...meta, tool_description: undefined } }, 'decline'],
        [{ _meta: { ...meta, tool_name: 'dsh_notes_append' } }, 'decline'],
        [{ _meta: { ...meta, codex_strict_auto_review: true } }, 'decline'],
        [{ _meta: { ...meta, codex_sensitive_action: true } }, 'decline'],
      ] as const) {
        const result = await server.request('mcpServer/elicitation/request', { ...params, ...override })
        expect(result.action).toBe(expected)
      }
    } finally { protocol.close(); server.close(); input.destroy(); output.destroy() }
  })

  it.each([false, true])('disables native multi-agent tools for a configured member (resume=%s)', async resume => {
    const input = new PassThrough()
    const output = new PassThrough()
    const server = new JsonRpcLineTransport(output, input)
    const requests: Array<{ method: string; params: Record<string, unknown> }> = []
    server.onRequest(async (method, params) => {
      requests.push({ method, params })
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'member-thread' } }
      throw new Error(`Unexpected fixture request: ${method}`)
    })
    server.start()
    const protocol = new CodexAppServerProtocol(input, output, {
      clientVersion: '0.123.4',
      cwd: '/workspace', model: 'gpt-5.6-luna', allowSubagents: false,
      mode: 'default', permission: { sandbox: 'workspace-write', approval: 'on-request', autoApprove: false },
      interaction: { approve: async () => true, ask: async () => ({ selected: [] }) },
      signal: new AbortController().signal, emit: () => {}, stallMs: 60_000, streamAttempts: 1,
      ...(resume ? { binding: { nativeSessionId: 'member-thread', updatedAt: '2026-11-18T00:00:00Z' } } : {}),
    })
    try {
      await protocol.initialize()
      expect(requests.find(request => request.method === (resume ? 'thread/resume' : 'thread/start'))?.params)
        .toMatchObject({ config: { 'features.multi_agent': false } })
    } finally {
      protocol.close()
      server.close()
      input.destroy()
      output.destroy()
    }
  })

  it('resumes a thread, bridges native interaction, and emits ordered turn events', async () => {
    const clientInput = new PassThrough()
    const clientOutput = new PassThrough()
    const server = new JsonRpcLineTransport(clientOutput, clientInput)
    const events: HarnessEvent[] = []
    const approve = vi.fn(async () => true)
    const ask = vi.fn(async () => ({ selected: ['First'], custom: 'typed answer' }))
    const requests: Array<{ method: string; params: Record<string, unknown> }> = []
    const notifications: string[] = []
    let nativeFlow: Promise<void> | undefined

    server.onNotification((method) => { notifications.push(method) })
    server.onRequest(async (method, params) => {
      requests.push({ method, params })
      switch (method) {
        case 'initialize':
          return { userAgent: 'fake-codex' }
        case 'thread/resume':
          return { thread: { id: 'thread-1', model: 'gpt-test', path: '/tmp/codex-session.jsonl' } }
        case 'turn/start': {
          const turnId = 'turn-1'
          nativeFlow = Promise.resolve().then(async () => {
            const approval = await server.request('item/commandExecution/requestApproval', {
              threadId: 'thread-1',
              turnId,
              itemId: 'command-1',
              command: 'pwd',
              cwd: '/workspace',
              reason: 'needs a shell',
            })
            expect(approval).toEqual({ decision: 'accept' })

            const answers = await server.request('item/tool/requestUserInput', {
              threadId: 'thread-1',
              turnId,
              questions: [{
                id: 'choice',
                header: 'Choose',
                question: 'Which option?',
                options: [{ label: 'First' }, { label: 'Second' }],
              }],
            })
            expect(answers).toEqual({
              answers: { choice: { answers: ['First', 'typed answer'] } },
            })

            server.notify('thread/tokenUsage/updated', {
              threadId: 'thread-1',
              tokenUsage: {
                last: {
                  inputTokens: 10,
                  cachedInputTokens: 3,
                  cacheWriteInputTokens: 2,
                  outputTokens: 4,
                  reasoningOutputTokens: 1,
                  totalTokens: 14,
                  modelContextWindow: 272_000,
                },
              },
            })
            server.notify('item/completed', {
              threadId: 'thread-1',
              turnId,
              item: {
                id: 'command-1',
                type: 'commandExecution',
                status: 'completed',
                command: 'pwd',
                cwd: '/workspace',
                aggregatedOutput: '/workspace\n',
                exitCode: 0,
              },
            })
            server.notify('item/completed', {
              threadId: 'thread-1',
              turnId,
              item: {
                id: 'message-1',
                type: 'agentMessage',
                phase: 'final_answer',
                text: 'Codex completed the task.',
              },
            })
            server.notify('turn/completed', {
              threadId: 'thread-1',
              turn: { id: turnId, status: 'completed' },
            })
          })
          return { turn: { id: turnId } }
        }
        case 'thread/revert':
          return {}
        default:
          throw new Error(`unexpected request ${method}`)
      }
    })
    server.start()

    const protocol = new CodexAppServerProtocol(clientInput, clientOutput, {
      clientVersion: '0.123.4',
      cwd: '/workspace',
      model: 'gpt-test',
      effort: 'high',
      permission: { sandbox: 'workspace-write', approval: 'ask', autoApprove: false },
      mode: 'plan',
      binding: {
        nativeSessionId: 'thread-1',
        cursor: 8,
        model: 'gpt-test',
        updatedAt: '2026-09-11T00:00:00.000Z',
      },
      interaction: { approve, ask },
      signal: new AbortController().signal,
      emit: event => { events.push(event) },
      stallMs: 60_000,
      streamAttempts: 1,
    })

    try {
      await protocol.initialize()
      const result = await protocol.run('continue from handoff')
      await nativeFlow
      // An edit rewrites history instead of stacking a second request on it.
      await protocol.revert('thread-1', 'turn-1')
      expect(requests.find(request => request.method === 'thread/revert')?.params)
        .toEqual({ threadId: 'thread-1', beforeTurnId: 'turn-1' })

      expect(notifications).toContain('initialized')
      expect(requests.find(request => request.method === 'initialize')?.params)
        .toMatchObject({
          clientInfo: { name: 'codex-tui', version: '0.123.4' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        })
      expect(requests.find(request => request.method === 'thread/resume')?.params)
        .toMatchObject({
          threadId: 'thread-1',
          cwd: '/workspace',
          excludeTurns: true,
          approvalsReviewer: 'user',
        })
      expect(requests.find(request => request.method === 'turn/start')?.params)
        .toMatchObject({
          threadId: 'thread-1',
          effort: 'high',
          collaborationMode: {
            mode: 'plan',
            settings: { model: 'gpt-test', developer_instructions: null },
          },
        })
      expect(approve).toHaveBeenCalledWith(expect.objectContaining({
        nativeCallId: 'command-1',
        toolName: 'codex.command_execution',
        reason: 'needs a shell',
      }))
      expect(ask).toHaveBeenCalledWith(expect.objectContaining({
        id: 'choice',
        options: ['First', 'Second'],
      }))
      expect(events.map(event => event.type)).toEqual([
        'tool-started', 'accounting', 'tool-completed', 'assistant',
      ])
      // Codex resolves the window inside its own catalog, so the capacity only
      // reaches DSH through this notification.
      expect(events.find(event => event.type === 'accounting')).toEqual({
        type: 'accounting',
        contextWindow: 272_000,
      })
      const assistant = events.find(event => event.type === 'assistant')
      expect(assistant?.type === 'assistant' ? assistant : undefined).toMatchObject({
        phase: 'final',
        content: [{ type: 'text', text: 'Codex completed the task.' }],
        usage: {
          inputTokens: 5,
          outputTokens: 4,
          totalTokens: 14,
          cacheReadTokens: 3,
          cacheWriteTokens: 2,
          reasoningTokens: 1,
        },
      })
      expect(result).toEqual({
        nativeSessionId: 'thread-1',
        turnId: 'turn-1',
        cursor: 6,
        model: 'gpt-test',
        transcriptPath: '/tmp/codex-session.jsonl',
        status: 'completed',
      })
    } finally {
      protocol.close()
      server.close()
      clientInput.destroy()
      clientOutput.destroy()
    }
  })

  it('streams reasoning deltas on the reasoning channel and message deltas as text', async () => {
    const clientInput = new PassThrough()
    const clientOutput = new PassThrough()
    const server = new JsonRpcLineTransport(clientOutput, clientInput)
    const events: HarnessEvent[] = []
    let nativeFlow: Promise<void> | undefined

    server.onRequest(async (method, params) => {
      switch (method) {
        case 'initialize':
          return { userAgent: 'fake-codex' }
        case 'thread/resume':
          return { thread: { id: 'thread-1', model: 'gpt-test', path: '/tmp/codex-session.jsonl' } }
        case 'turn/start': {
          const turnId = 'turn-1'
          nativeFlow = Promise.resolve().then(async () => {
            server.notify('item/reasoning/summaryTextDelta', {
              threadId: 'thread-1', turnId, itemId: 'reasoning-1', delta: 'thinking ',
            })
            server.notify('item/reasoning/textDelta', {
              threadId: 'thread-1', turnId, itemId: 'reasoning-1', delta: 'hard.',
            })
            server.notify('item/agentMessage/delta', {
              threadId: 'thread-1', turnId, itemId: 'message-1', delta: 'Answer',
            })
            server.notify('item/completed', {
              threadId: 'thread-1', turnId,
              item: { id: 'message-1', type: 'agentMessage', phase: 'final_answer', text: 'Answer' },
            })
            server.notify('turn/completed', {
              threadId: 'thread-1', turn: { id: turnId, status: 'completed' },
            })
          })
          return { turn: { id: turnId } }
        }
        default:
          throw new Error(`unexpected request ${method}`)
      }
    })
    server.start()

    const protocol = new CodexAppServerProtocol(clientInput, clientOutput, {
      clientVersion: '0.123.4',
      cwd: '/workspace',
      permission: { sandbox: 'workspace-write', approval: 'never', autoApprove: false },
      mode: 'default',
      binding: {
        nativeSessionId: 'thread-1',
        cursor: 0,
        model: 'gpt-test',
        updatedAt: '2026-09-21T00:00:00.000Z',
      },
      interaction: { approve: vi.fn(async () => true), ask: vi.fn() },
      signal: new AbortController().signal,
      emit: event => { events.push(event) },
      stallMs: 60_000,
      streamAttempts: 1,
    })

    try {
      await protocol.initialize()
      await protocol.run('stream it')
      await nativeFlow
      expect(events.filter(event => event.type === 'assistant-delta')).toEqual([
        { type: 'assistant-delta', id: 'reasoning-1', text: 'thinking ', channel: 'reasoning' },
        { type: 'assistant-delta', id: 'reasoning-1', text: 'hard.', channel: 'reasoning' },
        { type: 'assistant-delta', id: 'message-1', text: 'Answer' },
      ])
    } finally {
      protocol.close()
      server.close()
      clientInput.destroy()
      clientOutput.destroy()
    }
  })

  it('forwards mid-turn input to the active turn and refuses it once the turn settles', async () => {
    const clientInput = new PassThrough()
    const clientOutput = new PassThrough()
    const server = new JsonRpcLineTransport(clientOutput, clientInput)
    const steered: Array<Record<string, unknown>> = []
    const onMessage = vi.fn()
    let releaseTurn: () => void = () => {}
    // The fake turn stays open until the steering request arrives, so the test
    // steers a genuinely live turn rather than an already settled one.
    const turnReleased = new Promise<void>((resolve) => { releaseTurn = resolve })

    server.onRequest(async (method, params) => {
      switch (method) {
        case 'initialize':
          return { userAgent: 'fake-codex' }
        case 'thread/start':
          return { thread: { id: 'thread-steer', model: 'gpt-test' } }
        case 'turn/start': {
          void turnReleased.then(() => {
            server.notify('item/completed', {
              threadId: 'thread-steer',
              turnId: 'turn-steer',
              item: { id: 'message-1', type: 'agentMessage', phase: 'final_answer', text: 'Steered.' },
            })
            server.notify('turn/completed', {
              threadId: 'thread-steer',
              turn: { id: 'turn-steer', status: 'completed' },
            })
          })
          return { turn: { id: 'turn-steer' } }
        }
        case 'turn/steer':
          steered.push(params)
          releaseTurn()
          return {}
        default:
          throw new Error(`unexpected request ${method}`)
      }
    })
    server.start()

    const protocol = new CodexAppServerProtocol(clientInput, clientOutput, {
      clientVersion: '0.123.4',
      cwd: '/workspace',
      permission: { sandbox: 'workspace-write', approval: 'ask', autoApprove: false },
      mode: 'default',
      interaction: { approve: async () => true, ask: async () => ({ selected: [] }) },
      signal: new AbortController().signal,
      emit: () => {},
      onMessage,
      stallMs: 60_000,
      streamAttempts: 1,
    })

    try {
      await protocol.initialize()
      let steer: HarnessSteerSink | undefined
      const running = protocol.run('start the refactor', [], sink => { steer = sink })
      await vi.waitFor(() => { expect(steer).toBeDefined() })
      await steer?.({ text: 'also update the docs', images: [] })
      await expect(running).resolves.toMatchObject({ status: 'completed' })

      expect(steered).toEqual([{
        threadId: 'thread-steer',
        expectedTurnId: 'turn-steer',
        input: [{ type: 'text', text: 'also update the docs', text_elements: [] }],
      }])
      // The sink lives only as long as its turn: a later message belongs to
      // the next DSH step, which the runtime restores from the inbox.
      await expect(steer?.({ text: 'too late', images: [] })).rejects
        .toThrow(/no active turn to steer/u)
      expect(onMessage.mock.calls).toEqual([[['start the refactor'], []], [['also update the docs'], []]])
    } finally {
      protocol.close()
      server.close()
      clientInput.destroy()
      clientOutput.destroy()
    }
  })
})

describe('CodexAppServerProtocol recovery', () => {
  /**
   * One protocol over a fake app-server answering `respond`.
   * @param respond - Handler for every request the protocol sends.
   * @param options - Optional event sink and recovery timing under test.
   */
  function connect(
    respond: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>,
    options: { readonly stallMs?: number; readonly streamAttempts?: number; readonly emit?: (event: HarnessEvent) => void; readonly approve?: HarnessInteractionBridge['approve'] } = {},
  ) {
    const clientInput = new PassThrough()
    const clientOutput = new PassThrough()
    const server = new JsonRpcLineTransport(clientOutput, clientInput)
    const events: HarnessEvent[] = []
    server.onRequest(async (method, params) => respond(method, params))
    const protocol = new CodexAppServerProtocol(clientInput, clientOutput, {
      clientVersion: '0.123.4',
      cwd: '/workspace',
      permission: { sandbox: 'workspace-write', approval: 'ask', autoApprove: false },
      mode: 'default',
      binding: { nativeSessionId: 'thread-1', cursor: 0, updatedAt: '2026-09-14T00:00:00.000Z' },
      interaction: { approve: options.approve ?? (async () => true), ask: async () => ({ selected: [] }) },
      signal: new AbortController().signal,
      emit: event => { events.push(event); options.emit?.(event) },
      stallMs: options.stallMs ?? 60_000,
      streamAttempts: options.streamAttempts ?? 1,
    })
    server.start()
    return { protocol, events, server, clientInput, clientOutput }
  }

  it('charges each response once, including reports after the final item without a rollout', async () => {
    const connection = connect(method => {
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: 'thread-1' } }
      if (method === 'turn/start') return { turn: { id: 'turn-1' } }
      throw new Error(`unexpected request ${method}`)
    })
    try {
      await connection.protocol.initialize()
      const route = { threadId: 'thread-1', turnId: 'turn-1' }
      const report = (outputTokens: number, totalTokens: number, turnId = route.turnId) => {
        connection.server.notify('thread/tokenUsage/updated', {
          ...route, turnId, tokenUsage: {
            last: { inputTokens: 10, cachedInputTokens: 6, outputTokens, totalTokens: 10 + outputTokens },
            total: { totalTokens },
          },
        })
      }
      const message = (id: string, phase: string) => connection.server.notify('item/completed', {
        ...route, item: { type: 'agentMessage', id, phase, text: id },
      })
      report(400, 50_000, 'older')
      await nextTurn()
      const active = Promise.withResolvers<void>()
      const running = connection.protocol.run('go', [], () => { active.resolve() })
      await active.promise
      report(400, 50_000, 'older')
      report(2, 50_012)
      report(2, 50_012)
      message('first', 'commentary')
      message('second', 'commentary')
      report(2, 50_024)
      message('answer', 'final_answer')
      report(4, 50_038)
      connection.server.notify('turn/completed', { ...route, turn: { id: route.turnId, status: 'completed' } })
      await running
      expect(connection.events.flatMap(e => e.type === 'assistant' ? [e.usage] : [])).toEqual([
        { inputTokens: 4, cacheReadTokens: 6, outputTokens: 2, totalTokens: 12 },
        undefined,
        { inputTokens: 8, cacheReadTokens: 12, outputTokens: 6, totalTokens: 26 },
      ])
    } finally {
      connection.protocol.close()
      connection.server.close()
      connection.clientInput.destroy()
      connection.clientOutput.destroy()
    }
  })

  it('recovers only the outstanding usage of the followed turn from the rollout tail', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-codex-usage-'))
    const path = join(root, 'rollout-fixture-thread-1.jsonl')
    const turnId = 'active'
    const row = (thread: string, id: string, tokens: number) => JSON.stringify({
      type: 'token_usage_record',
      payload: {
        thread_id: thread, turn_id: id, thread_token_usage: { input_tokens: 500, output_tokens: 400 },
        turn_token_usage: { input_tokens: 40, cached_input_tokens: 24, output_tokens: tokens, total_tokens: 40 + tokens },
      },
    })
    const items = [{ type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'done' }]
    const connection = connect(method => {
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: 'thread-1', path } }
      if (method === 'thread/turns/list') return { data: [{ id: turnId, status: 'completed', items }] }
      throw new Error(`unexpected request ${method}`)
    })
    try {
      await writeFile(path, [
        row('thread-1', turnId, 5), row('thread-1', turnId, 12),
        row('thread-1', 'other', 77), row('thread-2', turnId, 88), '{',
      ].join('\n'))
      await connection.protocol.initialize()
      const usage = connection.protocol.usage
      usage.observe({ last: { inputTokens: 10, cachedInputTokens: 6, outputTokens: 3, totalTokens: 13 } })
      expect(usage.take()?.outputTokens).toBe(3)
      usage.observe({ last: { inputTokens: 10, cachedInputTokens: 6, outputTokens: 2, totalTokens: 12 } })
      await connection.protocol.follow(turnId, { pollMs: 0, deadlineMs: 0 })
      await connection.protocol.follow(turnId, { pollMs: 0, deadlineMs: 0 })
      expect(connection.events.filter(event => event.type === 'assistant')).toMatchObject([{
        id: 'answer', usage: { inputTokens: 12, cacheReadTokens: 18, outputTokens: 9, totalTokens: 39 },
      }])
      expect(usage.take()).toBeUndefined()
    } finally {
      connection.protocol.close()
      connection.server.close()
      connection.clientInput.destroy()
      connection.clientOutput.destroy()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('retains structured errors from a failed turn read after reconnect', async () => {
    const error = { message: 'No quota', codexErrorInfo: 'usageLimitExceeded' }
    const connection = connect(method => {
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: 'thread-1' } }
      if (method === 'thread/turns/list') return { data: [{ id: 'old', status: 'failed', error, items: [] }] }
      throw new Error(`unexpected request ${method}`)
    })
    try {
      await connection.protocol.initialize()
      await expect(connection.protocol.follow('old', { pollMs: 0, deadlineMs: 0 })).resolves.toEqual({ status: 'failed', turnId: 'old', error })
    } finally {
      connection.protocol.close()
      connection.server.close()
      connection.clientInput.destroy()
      connection.clientOutput.destroy()
    }
  })

  it('looks up the leading skill in the receiving app server and sends the original handoff plus a native skill input', async () => {
    const requests: { method: string; params: Record<string, unknown> }[] = []
    const path = join(tmpdir(), 'skills', 'review', 'SKILL.md')
    const connection = connect((method, params) => {
      requests.push({ method, params })
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: 'thread-1' } }
      if (method === 'skills/list') return { data: [{ cwd: '/workspace', skills: [{ name: 'review', path, enabled: true }] }] }
      if (method === 'turn/start') return { turn: { id: 'turn-skill' } }
      if (method === 'turn/steer') return {}
      throw new Error(`unexpected request ${method}`)
    })
    try {
      await connection.protocol.initialize()
      const active = Promise.withResolvers<void>()
      const prompt = 'Handoff context\n$review src'
      const running = connection.protocol.run(prompt, [], () => { active.resolve() }, '$review src')
      await active.promise
      await connection.protocol.steer({ text: '$review docs', images: [] })
      connection.server.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-skill', status: 'completed' } })
      await connection.server.flush()
      await running
      expect(requests.slice(-4)).toMatchObject([
        { method: 'skills/list', params: { cwds: ['/workspace'] } },
        { method: 'turn/start', params: { input: [{ type: 'text', text: prompt }, { type: 'skill', name: 'review', path }] } },
        { method: 'skills/list', params: { cwds: ['/workspace'] } },
        { method: 'turn/steer', params: { expectedTurnId: 'turn-skill', input: [{ type: 'text', text: '$review docs' }, { type: 'skill', name: 'review', path }] } },
      ])
    } finally {
      connection.protocol.close()
      connection.server.close()
      connection.clientInput.destroy()
      connection.clientOutput.destroy()
    }
  })

  it('normalizes Codex plans and retains the structured terminal failure', async () => {
    const connection = connect(method => {
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: 'thread-1' } }
      if (method === 'turn/start') return { turn: { id: 'turn-plan' } }
      throw new Error(`unexpected request ${method}`)
    })
    try {
      await connection.protocol.initialize()
      const active = Promise.withResolvers<void>()
      const running = connection.protocol.run('do it', [], () => { active.resolve() })
      const assertion = expect(running).rejects.toMatchObject({ code: 'FEDERATED_HARNESS_AUTH' })
      await active.promise
      connection.server.notify('turn/plan/updated', { threadId: 'thread-1', turnId: 'turn-plan', plan: [{ step: 'Inspect source', status: 'inProgress' }] })
      connection.server.notify('turn/plan/updated', { threadId: 'thread-1', turnId: 'turn-plan', plan: [] })
      connection.server.notify('error', { threadId: 'thread-1', turnId: 'turn-plan', willRetry: true, error: {
        message: 'temporary error', codexErrorInfo: 'responseStreamDisconnected',
      } })
      connection.server.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-plan', status: 'failed', error: {
        message: 'Request rejected', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } },
      } } })
      await connection.server.flush()
      await assertion
      expect(connection.events.filter(event => event.type === 'tasks')).toEqual([
        { type: 'tasks', todos: [{ content: 'Inspect source', status: 'in_progress' }] }, { type: 'tasks', todos: [] },
      ])
    } finally {
      connection.protocol.close()
      connection.server.close()
      connection.clientInput.destroy()
      connection.clientOutput.destroy()
    }
  })

  it.each(['live', 'follow'] as const)('places missing Codex failures around the original items (%s)', async delivery => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-codex-rollout-'))
    const path = join(root, 'rollout-fixture-thread-1.jsonl')
    const turnId = 'turn-active'
    const row = (type: string, payload: object) => JSON.stringify({ type, payload })
    const turn = (id: string, records: readonly string[]) => [
      row('event_msg', { type: 'task_started', turn_id: id }),
      ...records,
      row('event_msg', { type: 'task_complete', turn_id: id }),
    ]
    const call = (id: string) => row('response_item', { type: 'function_call', id: `fc_${id}`, name: 'exec_command', call_id: id,
      arguments: JSON.stringify({ cmd: 'fixture-command', workdir: root }) })
    const result = (id: string, exit: number) => row('response_item', { type: 'function_call_output', call_id: id,
      output: `Chunk ID: 123\nWall time: 0.01 seconds\nProcess exited with code ${exit}\nOriginal token count: 4\nOutput:\nOperation not permitted\n` })
    const rawItem = (id: string, type: string) => row('event_msg', { type: 'item_completed', turn_id: turnId, item: { type, id } })
    const command = (id: string, status: string) => ({ type: 'commandExecution', id, command: 'fixture-command', status })
    const commentary = { type: 'agentMessage', id: 'commentary', phase: 'commentary', text: 'Trying now.' }
    const reasoning = { type: 'reasoning', id: 'reasoning', summary: ['That did not work.'] }
    const native = { ...command('native-failure', 'failed'), exitCode: 2, aggregatedOutput: 'Native result' }
    const partial = command('partial', 'inProgress')
    const answer = { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'Done.' }
    const items = [commentary, reasoning, native, partial, answer]
    const session = testSession(root, 'codex-rollout-position')
    session.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(session, 1, 1, 'codex', 'native')
    projector.begin([createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'do it' }] })])
    const connection = connect(method => {
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: 'thread-1', path } }
      if (method === 'turn/start') return { turn: { id: turnId } }
      if (method === 'thread/turns/list') return { data: [{ id: turnId, status: 'completed', items }] }
      throw new Error(`unexpected request ${method}`)
    }, { emit: event => projector.accept(event) })
    try {
      await writeFile(path, [
        ...turn('turn-before', [call('old'), result('old', 1)]),
        ...turn(turnId, [
          rawItem('commentary', 'AgentMessage'), call('raw-failure'), result('raw-failure', 1),
          rawItem('reasoning', 'Reasoning'), call('native-failure'), result('native-failure', 2),
          call('partial'), result('partial', 3), call('success'), result('success', 0),
          call('unplaced'), result('unplaced', 4),
        ]),
        ...turn('turn-after', [call('later'), result('later', 1)]),
      ].join('\n'))
      await connection.protocol.initialize()
      if (delivery === 'follow') {
        await expect(connection.protocol.follow(turnId, { pollMs: 0, deadlineMs: 0 })).resolves.toMatchObject({ status: 'completed' })
      } else {
        const active = Promise.withResolvers<void>()
        const running = connection.protocol.run('do it', [], () => { active.resolve() })
        await active.promise
        const params = { threadId: 'thread-1', turnId }
        const complete = (item: object) => connection.server.notify('item/completed', { ...params, item })
        complete(commentary)
        connection.server.notify('item/reasoning/summaryTextDelta', { ...params, itemId: reasoning.id, delta: 'That did not work.' })
        complete(reasoning)
        complete(native)
        connection.server.notify('item/started', { ...params, item: partial })
        complete(answer)
        connection.server.notify('turn/completed', { ...params, turn: { id: turnId, status: 'completed' } })
        await running
      }
      const events = connection.events.filter(event => event.type === 'assistant' || event.type === 'assistant-delta'
        || event.type === 'tool-started' || event.type === 'tool-completed')
      expect(events).toMatchObject([
        { type: 'assistant', id: 'commentary' },
        { type: 'tool-started', id: 'raw-failure', name: 'bash', historyItem: false, arguments: { command: 'fixture-command', workdir: root } },
        { type: 'tool-completed', id: 'raw-failure', output: 'Operation not permitted\n', isError: true,
          meta: { federatedHarness: { exitCode: 1 } } },
        ...(delivery === 'live' ? [{ type: 'assistant-delta', id: 'reasoning' }] : []),
        { type: 'assistant', id: 'reasoning' },
        { type: 'tool-started', id: 'native-failure' },
        { type: 'tool-completed', id: 'native-failure', output: 'Native result', isError: true },
        { type: 'tool-started', id: 'partial' },
        { type: 'tool-completed', id: 'partial', output: 'Operation not permitted\n', isError: true },
        { type: 'tool-started', id: 'unplaced', historyItem: false,
          arguments: { description: 'Recovered from Codex log (original position unavailable)' } },
        { type: 'tool-completed', id: 'unplaced', output: expect.stringContaining('original position unavailable'), isError: true },
        { type: 'assistant', id: 'answer' },
      ])
      projector.finish()
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const visible = session.deriveMessages().flatMap(message => message.role === 'tool'
        ? [String(message.toolCallId)]
        : message.role === 'assistant' ? transcriptContent(message).flatMap(block =>
          block.type === 'text' || block.type === 'reasoning' ? [block.text] : []) : [])
      expect(visible).toEqual([
        'Trying now.', 'codex:raw-failure', 'That did not work.', 'codex:native-failure',
        'codex:partial', 'codex:unplaced', 'Done.',
      ])
      expect(session.deriveMessages().flatMap(message => message.role === 'assistant'
        ? message.content.flatMap(block => block.type === 'text' ? [block.text] : []) : [])).toEqual(['Trying now.', 'Done.'])
      expect(projector.progress().lastNativeItemId).toBe('answer')
    } finally {
      connection.protocol.close()
      connection.server.close()
      connection.clientInput.destroy()
      connection.clientOutput.destroy()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([false, true])('checks a late final-answer anchor against already published items (past anchor: %s)', async pastAnchor => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-codex-late-rollout-'))
    const path = join(root, 'rollout-fixture-thread-1.jsonl')
    const params = { threadId: 'thread-1', turnId: 'turn-active' }
    const append = (...rows: object[]) => appendFile(path, rows.map(row => `${JSON.stringify(row)}\n`).join(''))
    const connection = connect(method => {
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: params.threadId, path } }
      if (method === 'turn/start') return { turn: { id: params.turnId } }
      throw new Error(`unexpected request ${method}`)
    })
    try {
      await append(
        { type: 'event_msg', payload: { type: 'task_started', turn_id: params.turnId } },
        { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'raw', arguments: '{"cmd":"fixture-command"}' } },
        ...(pastAnchor ? [{ type: 'response_item', payload: { type: 'message', id: 'progress', role: 'assistant' } }] : []),
        { type: 'response_item', payload: { type: 'function_call_output', call_id: 'raw',
          output: 'Chunk ID: 123\nWall time: 0.01 seconds\nProcess exited with code 1\nOutput:\nfixture failure' } },
      )
      await connection.protocol.initialize()
      const active = Promise.withResolvers<void>()
      const running = connection.protocol.run('do it', [], () => { active.resolve() })
      await active.promise
      if (pastAnchor) connection.server.notify('item/completed', { ...params, item: { type: 'agentMessage', id: 'progress', phase: 'commentary', text: 'Progress.' } })
      connection.server.notify('item/agentMessage/delta', { ...params, itemId: 'answer', delta: 'Done.' })
      connection.server.notify('item/completed', { ...params, item: { type: 'agentMessage', id: 'answer', text: 'Done.' } })
      // This request is answered only after all preceding notifications have been projected.
      await connection.server.request('item/tool/requestUserInput', { ...params, questions: [] })
      const preview = [
        ...(pastAnchor ? [{ type: 'assistant', id: 'progress' }] : []),
        { type: 'assistant-delta', id: 'answer' },
      ]
      expect(connection.events.filter(event => 'id' in event)).toMatchObject(preview)
      await append(
        { type: 'response_item', payload: { type: 'message', id: 'answer', role: 'assistant' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: params.turnId } },
      )
      connection.server.notify('turn/completed', { ...params, turn: { id: params.turnId, status: 'completed' } })
      await running
      expect(connection.events.filter(event => 'id' in event)).toMatchObject([
        ...preview,
        { type: 'tool-started', id: 'raw', historyItem: false },
        { type: 'tool-completed', id: 'raw', output: pastAnchor
          ? expect.stringContaining('original position unavailable') : 'fixture failure' },
        { type: 'assistant', id: 'answer' },
      ])
    } finally {
      connection.protocol.close()
      connection.server.close()
      connection.clientInput.destroy()
      connection.clientOutput.destroy()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([false, true])('settles an active turn when closed (interrupt first: %s)', async interruptFirst => {
    const methods: string[] = []
    const connection = connect(async method => {
      methods.push(method)
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: 'thread-1' } }
      if (method === 'turn/start') return { turn: { id: 'turn-close' } }
      if (method === 'turn/interrupt') return {}
      throw new Error(`unexpected request ${method}`)
    })
    try {
      await connection.protocol.initialize()
      const active = Promise.withResolvers<void>()
      let status: string | undefined
      const running = connection.protocol.run('do it', [], () => { active.resolve() })
        .then(result => { status = result.status; return result })
      await active.promise
      if (interruptFirst) connection.protocol.interrupt()
      connection.protocol.close()
      connection.protocol.close()
      // Close settles locally before the next event-loop turn, without a native terminal or timer.
      await nextTurn()
      expect(status).toBe('interrupted')
      await expect(running).resolves.toMatchObject({ nativeSessionId: 'thread-1', turnId: 'turn-close' })
      expect(methods).not.toContain('thread/turns/list')
    } finally {
      connection.protocol.close()
      connection.server.close()
      connection.clientInput.destroy()
      connection.clientOutput.destroy()
    }
  })

  it.each(['completed', 'failed'])('preserves a native %s terminal received before close', async status => {
    const connection = connect(async method => {
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: 'thread-1' } }
      if (method === 'turn/start') return { turn: { id: 'turn-terminal' } }
      throw new Error(`unexpected request ${method}`)
    })
    try {
      await connection.protocol.initialize()
      const active = Promise.withResolvers<void>()
      const running = connection.protocol.run('do it', [], () => { active.resolve() })
      const assertion = status === 'completed'
        ? expect(running).resolves.toMatchObject({ status })
        : expect(running).rejects.toThrow('status failed')
      await active.promise
      connection.server.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-terminal', status } })
      await connection.server.flush()
      connection.protocol.close()
      await assertion
    } finally {
      connection.protocol.close()
      connection.server.close()
      connection.clientInput.destroy()
      connection.clientOutput.destroy()
    }
  })

  it('rejects a pending turn-start request on close without waiting for its response', async () => {
    const starting = Promise.withResolvers<void>()
    const response = Promise.withResolvers<unknown>()
    const connection = connect(async method => {
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: 'thread-1' } }
      if (method === 'turn/start') { starting.resolve(); return response.promise }
      throw new Error(`unexpected request ${method}`)
    })
    try {
      await connection.protocol.initialize()
      const running = connection.protocol.run('do it')
      const assertion = expect(running).rejects.toThrow(/closed/iu)
      await starting.promise
      connection.protocol.close()
      await assertion
    } finally {
      connection.protocol.close()
      connection.server.close()
      response.resolve({ turn: { id: 'turn-late' } })
      await nextTurn()
      connection.clientInput.destroy()
      connection.clientOutput.destroy()
    }
  })

  it.each([
    { label: 'recovers the unread tail despite a late confirmation', overlap: true },
    { label: 'does not replay a thread without a matching item', overlap: false },
  ])('$label', async ({ overlap }) => {
    const { codexProjectedItemIds } = await import('../src/runtime.ts')
    const session = testSession('/tmp/fh-codex-catchup', 'codex-catchup')
    const old = new DshTurnProjector(session, 1, 0, 'codex', 'gpt-test')
    old.begin([])
    old.accept({ type: 'assistant', id: 'progress', phase: 'commentary', content: [{ type: 'text', text: 'checking' }] })
    old.accept({ type: 'tool-started', id: 'recorded-tool', name: 'bash', arguments: { command: 'pnpm test' } })
    old.accept({ type: 'tool-completed', id: 'recorded-tool', output: 'pass', isError: false })
    old.accept({ type: 'assistant', id: 'confirmation', phase: 'final', content: [{ type: 'text', text: 'confirm?' }] })
    old.fail(new Error('interrupted'))
    const projected = codexProjectedItemIds(session)
    expect([...projected]).toEqual(['progress', 'recorded-tool', 'confirmation'])

    const recordedTool = {
      id: 'recorded-tool',
      type: 'commandExecution',
      status: 'completed',
      command: 'pnpm test',
      cwd: '/workspace',
      aggregatedOutput: 'pass',
      exitCode: 0,
    }
    const connection = connect(async (method) => {
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: 'thread-1', model: 'gpt-test' } }
      if (method === 'thread/turns/list') {
        return {
          data: [{
            id: 'turn-10',
            status: 'completed',
            items: [
              { ...recordedTool, id: 'unread-tool' },
              { ...recordedTool, id: 'unfinished-tool', status: 'inProgress' },
              { id: 'unread-text', type: 'agentMessage', phase: 'commentary', text: 'checking' },
            ],
          }, {
            id: 'turn-9',
            status: 'interrupted',
            items: [
              { id: overlap ? 'confirmation' : 'other-confirmation', type: 'agentMessage', phase: 'final_answer', text: 'confirm?' },
              { id: overlap ? 'progress' : 'other-progress', type: 'agentMessage', phase: 'commentary', text: 'checking' },
              { ...recordedTool, id: overlap ? recordedTool.id : 'other-tool' },
            ],
          }],
        }
      }
      throw new Error(`unexpected request ${method}`)
    })
    try {
      await connection.protocol.initialize()
      await connection.protocol.catchUp(projected)
      await connection.protocol.catchUp(projected)
      expect(connection.events.map(event => `${event.type}:${'id' in event ? event.id : ''}`))
        .toEqual(overlap ? ['tool-started:unread-tool', 'tool-completed:unread-tool', 'assistant:unread-text'] : [])
    } finally {
      connection.protocol.close()
      connection.server.close()
      connection.clientInput.destroy()
      connection.clientOutput.destroy()
    }
  })

  it('settles a quiet turn from the record the app-server still serves', async () => {
    const connection = connect(async (method) => {
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: 'thread-1', model: 'gpt-test' } }
      if (method === 'turn/start') return { turn: { id: 'turn-7' } }
      if (method === 'thread/turns/list') {
        return {
          data: [{
            id: 'turn-7',
            status: 'completed',
            items: [{ id: 'm-1', type: 'agentMessage', phase: 'final_answer', text: 'finished while quiet' }],
          }],
        }
      }
      throw new Error(`unexpected request ${method}`)
    }, { stallMs: 5 })
    try {
      await connection.protocol.initialize()
      await expect(connection.protocol.run('do it')).resolves
        .toMatchObject({ status: 'completed', turnId: 'turn-7' })
      expect(connection.events).toContainEqual({
        type: 'assistant',
        id: 'm-1',
        phase: 'final',
        content: [{ type: 'text', text: 'finished while quiet' }],
      })
    } finally {
      connection.protocol.close()
      connection.server.close()
      connection.clientInput.destroy()
      connection.clientOutput.destroy()
    }
  })

  it('reports a lost stream instead of waiting forever', async () => {
    const connection = connect(async (method) => {
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: 'thread-1', model: 'gpt-test' } }
      if (method === 'turn/start') return { turn: { id: 'turn-8' } }
      if (method === 'thread/turns/list') throw new Error('stream is gone')
      throw new Error(`unexpected request ${method}`)
    }, { stallMs: 5, streamAttempts: 2 })
    try {
      await connection.protocol.initialize()
      await expect(connection.protocol.run('do it')).rejects.toThrow(/stopped answering mid-turn/u)
    } finally {
      connection.protocol.close()
      connection.server.close()
      connection.clientInput.destroy()
      connection.clientOutput.destroy()
    }
  })

  it.each(['accepted', 'unsupported', 'mcp-no-completion'])('declines a call and returns only its approval error to the active turn (%s)', async mode => {
    const diagnostic = 'The automatic approval service timed out.'
    const messages: Record<string, unknown>[] = []
    const connection = connect((method, params) => {
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: 'thread-1' } }
      if (method === 'turn/start') return { turn: { id: 'turn-1' } }
      if (method === 'turn/steer') {
        messages.push(params)
        if (mode === 'unsupported') throw Error('turn is not steerable')
        return {}
      }
      throw Error(`unexpected ${method}`)
    }, { approve: async input => { input.onApprovalError?.(diagnostic); return false } })
    try {
      await connection.protocol.initialize()
      const active = Promise.withResolvers<void>()
      const running = connection.protocol.run('initial request', [], () => active.resolve())
      await active.promise
      const ids = { threadId: 'thread-1', turnId: 'turn-1' }
      if (mode === 'mcp-no-completion') {
        connection.server.notify('item/started', { ...ids, item: { type: 'mcpToolCall', id: 'cmd', server: 'dsh', tool: 'write', arguments: {} } })
        const result = await connection.server.request('mcpServer/elicitation/request', {
          ...ids, mode: 'form', serverName: 'dsh', _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: {} },
        })
        expect(result).toMatchObject({ action: 'decline' })
      } else {
        const result = await connection.server.request('item/commandExecution/requestApproval', { ...ids, itemId: 'cmd', command: 'do-not-replay' })
        expect(result).toEqual({ decision: 'decline' })
        connection.server.notify('item/completed', { ...ids, item: { type: 'commandExecution', id: 'cmd', status: 'declined', aggregatedOutput: 'denied' } })
      }
      connection.server.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } })
      await connection.server.flush()
      await expect(running).resolves.toMatchObject({ status: 'completed' })
      expect(messages).toMatchObject([{ expectedTurnId: 'turn-1', input: [{ type: 'text', text: diagnostic }] }])
      expect(connection.events.filter(event => event.type === 'tool-completed')).toMatchObject([{ id: 'cmd', output: diagnostic, isError: true }])
    } finally {
      connection.protocol.close(); connection.server.close(); connection.clientInput.destroy(); connection.clientOutput.destroy()
    }
  })

  it('shows the recorded approval reason on the completed file-change card', async () => {
    const connection = connect(async (method) => {
      if (method === 'initialize') return { userAgent: 'fake-codex' }
      if (method === 'thread/resume') return { thread: { id: 'thread-1', model: 'gpt-test' } }
      if (method === 'turn/start') {
        void (async () => {
          // Codex asks only after its own sandboxed attempt failed; the reason
          // is the sole failure account it never repeats on the item.
          const decision = await connection.server.request('item/fileChange/requestApproval', {
            threadId: 'thread-1',
            turnId: 'turn-1',
            itemId: 'patch-1',
            startedAtMs: 1,
            reason: 'command failed; retry without sandbox?',
          })
          expect(decision).toEqual({ decision: 'accept' })
          connection.server.notify('item/completed', {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: {
              id: 'patch-1',
              type: 'fileChange',
              status: 'completed',
              changes: [{
                path: '/workspace/main.tex',
                kind: { type: 'update', move_path: null },
                diff: '@@ -1,1 +1,1 @@\n-old\n+new\n',
              }],
            },
          })
          connection.server.notify('turn/completed', {
            threadId: 'thread-1',
            turn: { id: 'turn-1', status: 'completed' },
          })
        })()
        return { turn: { id: 'turn-1' } }
      }
      throw new Error(`unexpected request ${method}`)
    })
    try {
      await connection.protocol.initialize()
      await connection.protocol.run('edit the file')
      const card = connection.events.find(event => event.type === 'tool-completed')
      const output = card?.type === 'tool-completed' ? card.output : ''
      expect(output).toContain('Codex asked to retry outside its sandbox: command failed; retry without sandbox?')
    } finally {
      connection.protocol.close()
      connection.server.close()
      connection.clientInput.destroy()
      connection.clientOutput.destroy()
    }
  })
})

describe('Codex file-change cards explain a sandbox refusal', () => {
  it('names every changed path whose real location escapes the workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-codex-root-'))
    const outside = await mkdtemp(join(tmpdir(), 'dsh-codex-outside-'))
    try {
      await mkdir(join(outside, 'sections'), { recursive: true })
      await writeFile(join(outside, 'sections', '03_method.tex'), 'body\n', 'utf8')
      // The workspace holds only a symlink to the real directory, which is how
      // an in-workspace path becomes a write outside the sandbox bound.
      await symlink(outside, join(root, 'paper'), 'dir')
      const target = join(root, 'paper', 'sections', '03_method.tex')
      expect(fileChangesOutsideWorkspace([{ path: target }], root)).toEqual([
        `${target} -> ${await realpath(join(outside, 'sections', '03_method.tex'))}`,
      ])
      const refused = codexToolCompleted({
        id: 'c-1',
        type: 'fileChange',
        status: 'declined',
        changes: [{ path: target, kind: { type: 'update', move_path: null }, diff: '@@ -1,1 +1,1 @@\n-body\n+changed\n' }],
      }, { cwd: root, approvalReason: 'command failed; retry without sandbox?' })
      const output = refused?.type === 'tool-completed' ? refused.output : ''
      expect(output).toContain('Codex reported this file change as declined.')
      expect(output).toContain('Codex asked to retry outside its sandbox: command failed; retry without sandbox?')
      expect(output).toContain('Outside the Session workspace:')
      expect(refused?.type === 'tool-completed' ? refused.isError : false).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('leaves an in-workspace change as the plain change list', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-codex-root-'))
    try {
      const changes = [{
        path: join(root, 'main.tex'),
        kind: { type: 'update', move_path: null },
        diff: '@@ -1,1 +1,1 @@\n-old\n+new\n',
      }]
      const completed = codexToolCompleted({
        id: 'c-2',
        type: 'fileChange',
        status: 'completed',
        changes,
      }, { cwd: root })
      expect(completed?.type === 'tool-completed' ? completed.output : '').toBe(JSON.stringify(changes, null, 2))
      expect(completed?.type === 'tool-completed' ? completed.isError : true).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not guess a workspace when the connection has none', () => {
    expect(fileChangesOutsideWorkspace([{ path: '/anywhere/main.tex' }], undefined)).toEqual([])
    const completed = codexToolCompleted({
      id: 'c-3',
      type: 'fileChange',
      status: 'completed',
      changes: [{ path: '/anywhere/main.tex', kind: { type: 'update' }, diff: '@@ -1,1 +1,1 @@\n-a\n+b\n' }],
    })
    expect(completed?.type === 'tool-completed' ? completed.output.startsWith('[') : false).toBe(true)
  })
})

describe('Codex command titles', () => {
  it('summarizes the actions Codex parsed out of the command', () => {
    expect(codexToolStarted({
      id: 'c-1',
      type: 'commandExecution',
      command: '/bin/zsh -lc "cat a.tex; ls sections; rg TODO sections"',
      cwd: '/workspace',
      commandActions: [
        { type: 'read', command: 'cat a.tex', name: 'a.tex', path: '/workspace/a.tex' },
        { type: 'listFiles', command: 'ls sections', path: 'sections' },
        { type: 'search', command: 'rg TODO sections', query: 'TODO', path: 'sections' },
      ],
    })).toMatchObject({
      type: 'tool-started',
      name: 'bash',
      arguments: { description: 'Read a.tex; List files in sections; Search "TODO" in sections' },
    })
  })

  it('describes an unparsed heredoc by its program, without the shell wrapper', () => {
    expect(codexToolStarted({
      id: 'c-2',
      type: 'commandExecution',
      command: `/bin/zsh -lc "python3 - <<'PY'"`,
      commandActions: [{ type: 'unknown', command: 'python3' }],
    })).toMatchObject({ arguments: { description: 'Run inline python3 script' } })
  })

  it('describes a command Codex did not parse by its leading words', () => {
    expect(codexToolStarted({
      id: 'c-3',
      type: 'commandExecution',
      command: 'pnpm test',
      commandActions: [],
    })).toMatchObject({ arguments: { description: 'Run pnpm test' } })
  })

  it('bounds a long title and names an absent command', () => {
    const long = codexToolStarted({
      id: 'c-4',
      type: 'commandExecution',
      command: '/bin/zsh -lc "x"',
      commandActions: Array.from({ length: 12 }, (_, index) => ({
        type: 'read',
        name: `file-${index}.tex`,
        path: `/workspace/file-${index}.tex`,
      })),
    })
    const title = long?.type === 'tool-started' ? (long.arguments as { description?: string }) : {}
    expect(title.description?.endsWith('…')).toBe(true)
    expect((title.description ?? '').length).toBeLessThanOrEqual(120)
    expect(codexToolStarted({ id: 'c-5', type: 'commandExecution', commandActions: [] }))
      .toMatchObject({ arguments: { description: 'Codex command' } })
  })

  it('describes unparsed commands by intent instead of dumping the raw text', () => {
    const heredoc = codexToolStarted({
      id: 'c-6',
      type: 'commandExecution',
      command: "/bin/zsh -lc \"python3 - <<'PY'\nfrom pathlib import Path\nprint(1)\nPY\"",
      commandActions: [],
    })
    expect(heredoc).toMatchObject({ arguments: { description: 'Run inline python3 script' } })

    const plain = codexToolStarted({
      id: 'c-7',
      type: 'commandExecution',
      command: 'rg -n freeze src/train.py',
      commandActions: [],
    })
    expect(plain).toMatchObject({ arguments: { description: 'Run rg -n freeze' } })
  })

  it('supports Chinese command titles, common shell heuristics, and explicit justification', () => {
    expect(codexToolStarted({
      id: 'c-zh-1',
      type: 'commandExecution',
      command: '/bin/zsh -lc "cat a.ts; ls src; rg TODO src"',
      commandActions: [
        { type: 'read', name: 'a.ts', path: '/w/a.ts' },
        { type: 'listFiles', path: 'src' },
        { type: 'search', query: 'TODO', path: 'src' },
      ],
    }, 'zh')).toMatchObject({
      arguments: { description: '读取 a.ts；列出 src 中的文件；在 src 中搜索 "TODO"' },
    })

    expect(codexToolStarted({
      id: 'c-zh-2',
      type: 'commandExecution',
      command: '/bin/zsh -lc "git status -sb"',
      commandActions: [],
    }, 'zh')).toMatchObject({ arguments: { description: '检查 Git 状态' } })

    expect(codexToolStarted({
      id: 'c-zh-3',
      type: 'commandExecution',
      command: 'pnpm test',
      commandActions: [],
    }, 'zh')).toMatchObject({ arguments: { description: '运行测试' } })

    expect(codexToolStarted({
      id: 'c-zh-4',
      type: 'commandExecution',
      command: 'git diff',
      justification: '检查最近改动',
      commandActions: [],
    }, 'zh')).toMatchObject({ arguments: { description: '检查最近改动' } })
  })
})

describe('Codex rollout tool cards', () => {
  it('presents recorded subagent calls on the cards live Codex items use', () => {
    expect(codexRolloutTool('exec_command', JSON.stringify({ cmd: 'git status', workdir: '/w', justification: 'Check state' })))
      .toEqual({ name: 'bash', arguments: { command: 'git status', description: 'Check state', workdir: '/w' } })
    expect(codexRolloutTool('shell', JSON.stringify({ command: ['bash', '-lc', 'ls -la'], workdir: '/w' })))
      .toEqual({ name: 'bash', arguments: { command: 'ls -la', workdir: '/w' } })
    expect(codexRolloutTool('shell', JSON.stringify({ command: ['ls'] }))).toEqual({ name: 'bash', arguments: { command: 'ls' } })
    expect(codexRolloutTool('apply_patch', JSON.stringify('*** Begin Patch\n*** End Patch')))
      .toEqual({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** End Patch' } })
    expect(codexRolloutTool('web_search', JSON.stringify({ query: 'dsh' }))).toEqual({ name: 'web_search', arguments: { queries: ['dsh'] } })
    expect(codexRolloutTool('update_plan', JSON.stringify({ plan: [] }))).toEqual({ name: 'codex.update_plan', arguments: { plan: [] } })
    expect(codexRolloutTool('shell', '{not json')).toEqual({ name: 'codex.shell', arguments: { input: '{not json' } })
  })
})

it.each(['0.178.0', '0.179.0'])('requires isolated Codex dynamic tools before sending Router input (%s)', async clientVersion => {
  const input = new PassThrough(), output = new PassThrough()
  const server = new JsonRpcLineTransport(output, input)
  const start = vi.fn()
  server.onRequest(async (method, params) => {
    if (method === 'thread/start') start(params)
    return method === 'initialize' ? { userAgent: 'fixture' } : { thread: { id: 'orbit', ephemeral: true } }
  })
  server.start()
  const execute = vi.fn(async () => ({ result: { ok: true } }))
  const protocol = new CodexAppServerProtocol(input, output, {
    clientVersion, cwd: '/workspace', model: 'gpt-5.6-luna', mode: 'default', developerInstructions: 'Router',
    permission: { sandbox: 'read-only', approval: 'never', autoApprove: false, network: false },
    orbit: { execute, tools: [{ name: 'find', description: 'find', parameters: { type: 'object' } }] },
    interaction: { approve: async () => false, ask: async () => ({ selected: [] }) }, signal: new AbortController().signal,
    emit: () => {}, stallMs: 60000, streamAttempts: 1,
  })
  try {
    if (clientVersion === '0.178.0') {
      await expect(protocol.initialize()).rejects.toThrow('isolated Codex')
      expect(start).not.toHaveBeenCalled()
      return
    }
    await protocol.initialize()
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, isolatedDynamicTools: true,
      environments: [], developerInstructions: 'Router', dynamicTools: [{ name: 'find', description: 'find', type: 'function', inputSchema: { type: 'object' }, deferLoading: false }] }))
    for (const [tool, success] of [['find', true], ['shell', false]] as const) {
      const reply = await server.request('item/tool/call', { threadId: 'orbit', turnId: 'turn', callId: tool, tool, arguments: { query: 'test' } })
      expect(reply.success).toBe(success)
    }
    expect(execute).toHaveBeenCalledOnce()
  } finally { protocol.close(); server.close(); input.destroy(); output.destroy() }
})

it('attaches each Codex tokenUsage snapshot to at most one assistant item (no double-counting)', async () => {
  const clientInput = new PassThrough()
  const clientOutput = new PassThrough()
  const server = new JsonRpcLineTransport(clientOutput, clientInput)
  server.onRequest(async method => {
    if (method === 'initialize') return { userAgent: 'codex-fixture' }
    if (method === 'thread/start') return { thread: { id: 'thread-dedup', path: '/tmp/codex-dedup.jsonl' }, model: 'gpt-6.3-astra' }
    if (method === 'turn/start') {
      queueMicrotask(() => {
        server.notify('turn/started', { threadId: 'thread-dedup', turn: { id: 'turn-1' } })
        server.notify('thread/tokenUsage/updated', {
          threadId: 'thread-dedup',
          tokenUsage: {
            total: { inputTokens: 142_479, cachedInputTokens: 130_829, outputTokens: 258, totalTokens: 142_737 },
            last: { inputTokens: 142_479, cachedInputTokens: 130_829, outputTokens: 258, totalTokens: 142_737 },
          },
        })
        server.notify('item/completed', {
          threadId: 'thread-dedup',
          turnId: 'turn-1',
          item: { id: 'msg-1', type: 'agentMessage', phase: 'commentary', text: 'Step 1' },
        })
        // Re-emit identical cumulative total before a second assistant item: must NOT re-arm usage.
        server.notify('thread/tokenUsage/updated', {
          threadId: 'thread-dedup',
          tokenUsage: {
            total: { inputTokens: 142_479, cachedInputTokens: 130_829, outputTokens: 258, totalTokens: 142_737 },
            last: { inputTokens: 142_479, cachedInputTokens: 130_829, outputTokens: 258, totalTokens: 142_737 },
          },
        })
        server.notify('item/completed', {
          threadId: 'thread-dedup',
          turnId: 'turn-1',
          item: { id: 'msg-2', type: 'agentMessage', phase: 'commentary', text: 'Step 2 (same request)' },
        })
        // New model request increments total -> arms fresh usage once.
        server.notify('thread/tokenUsage/updated', {
          threadId: 'thread-dedup',
          tokenUsage: {
            total: { inputTokens: 294_256, cachedInputTokens: 273_165, outputTokens: 961, totalTokens: 295_217 },
            last: { inputTokens: 151_777, cachedInputTokens: 142_336, outputTokens: 703, totalTokens: 152_480 },
          },
        })
        server.notify('item/completed', {
          threadId: 'thread-dedup',
          turnId: 'turn-1',
          item: { id: 'msg-3', type: 'agentMessage', phase: 'final_answer', text: 'Final' },
        })
        server.notify('turn/completed', { threadId: 'thread-dedup', turn: { id: 'turn-1', status: 'completed' } })
      })
      return { turn: { id: 'turn-1', status: 'inProgress' } }
    }
    throw new Error(`Unexpected method ${method}`)
  })
  server.start()

  const events: HarnessEvent[] = []
  const protocol = new CodexAppServerProtocol(clientInput, clientOutput, {
    clientVersion: '0.179.0',
    cwd: '/workspace',
    model: 'gpt-6.3-astra',
    mode: 'default',
    permission: { sandbox: 'read-only', approval: 'never', autoApprove: false, network: false },
    interaction: { approve: async () => false, ask: async () => ({ selected: [] }) },
    signal: new AbortController().signal,
    emit: event => { events.push(event) },
    stallMs: 60_000,
    streamAttempts: 1,
  })
  try {
    await protocol.initialize()
    await protocol.run('Do work')
    const assistants = events.filter((e): e is Extract<HarnessEvent, { type: 'assistant' }> => e.type === 'assistant')
    expect(assistants).toHaveLength(3)
    expect(assistants[0]?.usage).toMatchObject({ inputTokens: 11_650, outputTokens: 258, cacheReadTokens: 130_829 })
    expect(assistants[1]?.usage).toBeUndefined()
    expect(assistants[2]?.usage).toMatchObject({ inputTokens: 9_441, outputTokens: 703, cacheReadTokens: 142_336 })
  } finally {
    protocol.close()
    server.close()
    clientInput.destroy()
    clientOutput.destroy()
  }
})
