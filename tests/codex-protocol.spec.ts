import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import type { HarnessEvent, HarnessSteerSink } from '../src/contracts.ts'
import {
  CodexAppServerProtocol,
  codexToolCompleted,
  codexToolStarted,
} from '../src/providers/codex-protocol.ts'

describe('Codex item mapping', () => {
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
        'tool-started', 'tool-completed', 'assistant',
      ])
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

  it('forwards mid-turn input to the active turn and refuses it once the turn settles', async () => {
    const clientInput = new PassThrough()
    const clientOutput = new PassThrough()
    const server = new JsonRpcLineTransport(clientOutput, clientInput)
    const steered: Array<Record<string, unknown>> = []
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
      cwd: '/workspace',
      permission: { sandbox: 'workspace-write', approval: 'ask', autoApprove: false },
      mode: 'default',
      interaction: { approve: async () => true, ask: async () => ({ selected: [] }) },
      signal: new AbortController().signal,
      emit: () => {},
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
    } finally {
      protocol.close()
      server.close()
      clientInput.destroy()
      clientOutput.destroy()
    }
  })
})
