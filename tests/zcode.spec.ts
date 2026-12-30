import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  attachTurnUsage,
  parseZcodeTurnResult,
  timelineHasText,
  zcodeFallbackEvent,
  zcodeFamilySelection,
  zcodeModelsFromEndpointRegistry,
  zcodeNativeCallKey,
  zcodePersonalProviders,
  zcodeTimelineEvents,
  zcodeTimelineToolStates,
  type HarnessEvent,
  type ZcodeTimelineRow,
} from '../src/providers/zcode-protocol.ts'
import { ZcodeManagedProvider, probeZcodeLaunch, resolveZcodeHome, writeZcodeWorkspaceMcp, zcodeBundledProviderSeed, zcodeDbPath } from '../src/providers/zcode.ts'
import { ZcodeAppServerClient, applySessionEvent, type ZcodeAppServerEvents } from '../src/providers/zcode-appserver.ts'
import { zcodeToolDisplay } from '../src/providers/zcode-tools.ts'
import type { HarnessTurnRequest } from '../src/contracts.ts'
import type { SubprocessHandle, SubprocessSpawnSpec, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import { parseFederatedState } from '../src/state.ts'
import { zcodePermissionModeFor, type HarnessPermission } from '../src/permissions.ts'

function permission(overrides: Partial<HarnessPermission> = {}): HarnessPermission {
  return { sandbox: 'workspace-write', approval: 'ask', network: false, autoApprove: false, ...overrides }
}

describe('zcodePermissionModeFor', () => {
  it('plans in plan mode regardless of the sandbox', () => {
    expect(zcodePermissionModeFor(permission({ sandbox: 'danger-full-access' }), 'plan')).toBe('plan')
  })

  it('runs a workspace-write Session in the edit mode so routine work asks nothing', () => {
    expect(zcodePermissionModeFor(permission(), 'default')).toBe('edit')
    expect(zcodePermissionModeFor(permission({ autoApprove: true }), 'default')).toBe('edit')
    expect(zcodePermissionModeFor(permission({ approval: 'never' }), 'default')).toBe('edit')
  })

  it('keeps a read-only Session on the bridged ask mode, where DSH decides writes', () => {
    expect(zcodePermissionModeFor(permission({ sandbox: 'read-only' }), 'default')).toBe('build')
  })

  it('reaches full access only from an explicit full-access Session', () => {
    expect(zcodePermissionModeFor(permission({ sandbox: 'danger-full-access' }), 'default')).toBe('yolo')
  })
})

describe('parseZcodeTurnResult', () => {
  it('reads the settled session, turn, response, and usage', () => {
    const payload = parseZcodeTurnResult(JSON.stringify({
      sessionId: 'sess_a',
      turnId: 'turn_1',
      response: 'done',
      usage: {
        inputTokens: 10, outputTokens: 2, totalTokens: 12,
        cacheReadTokens: 4, cacheWriteTokens: 0,
      },
    }))
    expect(payload).toEqual({
      sessionId: 'sess_a',
      turnId: 'turn_1',
      response: 'done',
      // ZCode's `inputTokens` counts the whole prompt, so the cached share is
      // not prompt input: the uncached remainder is 10 - 4 and the total is
      // recomputed from the published buckets rather than echoed.
      usage: { inputTokens: 6, outputTokens: 2, totalTokens: 12, cacheReadTokens: 4 },
    })
  })

  it('keeps a result without usage and drops zero cache columns', () => {
    const payload = parseZcodeTurnResult(JSON.stringify({
      sessionId: 'sess_a', turnId: 'turn_1', response: '', usage: { inputTokens: 1 },
    }))
    expect(payload.usage).toBeUndefined()
  })

  it('refuses stdout that holds no complete turn result', () => {
    expect(() => parseZcodeTurnResult('not json')).toThrow(/no turn result/u)
    expect(() => parseZcodeTurnResult('[]')).toThrow(/not an object/u)
    expect(() => parseZcodeTurnResult('{}')).toThrow(/lacks its session/u)
  })
})

function row(rowid: number, partId: string, role: string, data: unknown): ZcodeTimelineRow {
  return { rowid, partId, role, data }
}

describe('zcodeNativeCallKey', () => {
  it('reduces both id shapes of one call to the shared call hex', () => {
    expect(zcodeNativeCallKey('call_c6abb02b42a44faaba8c75e9')).toBe('c6abb02b42a44faaba8c75e9')
    expect(zcodeNativeCallKey(
      'tool_subagent_agent_36a891ef-f826-440a-8a29-1b7436384313_call_c6abb02b42a44faaba8c75e9',
    )).toBe('c6abb02b42a44faaba8c75e9')
  })

  it('passes an id of no known shape through unchanged', () => {
    expect(zcodeNativeCallKey('toolu_01Abc')).toBe('toolu_01Abc')
  })
})

describe('zcodeTimelineToolStates', () => {
  it('indexes each tool row by its call id, last row winning', () => {
    const states = zcodeTimelineToolStates([
      row(1, 'p-1', 'assistant', {
        type: 'tool', callID: 'call_1', tool: 'Agent',
        state: { status: 'completed', input: {}, output: 'report' },
      }),
      row(2, 'p-2', 'assistant', {
        type: 'tool', callID: 'call_1', tool: 'Agent',
        state: { status: 'failed', input: {}, output: { note: 'denied' } },
      }),
      row(3, 'p-3', 'assistant', { type: 'text', text: 'prose' }),
      row(4, 'p-4', 'user', { type: 'tool', callID: 'call_2', state: { status: 'completed' } }),
    ])
    expect(states.get('call_1')).toEqual({
      status: 'failed',
      output: expect.stringContaining('"note"'),
    })
    expect(states.has('call_2')).toBe(false)
  })

  it('keeps a tool row with no state as an empty output', () => {
    const states = zcodeTimelineToolStates([
      row(1, 'p-1', 'assistant', { type: 'tool', callID: 'call_3', tool: 'Bash' }),
    ])
    expect(states.get('call_3')).toEqual({ status: undefined, output: '' })
  })
})

describe('zcodeTimelineEvents', () => {
  it('groups text and reasoning per step and expands each tool into its pair', () => {
    const events = zcodeTimelineEvents([
      row(1, 'p-user', 'user', { type: 'text', text: 'the prompt' }),
      row(2, 'p-1', 'assistant', { type: 'step-start' }),
      row(3, 'p-2', 'assistant', { type: 'reasoning', text: 'thinking' }),
      row(4, 'p-3', 'assistant', {
        type: 'tool', callID: 'call_1', tool: 'Write',
        state: { status: 'completed', input: { file_path: '/w/a' }, output: 'created' },
      }),
      row(5, 'p-4', 'assistant', {
        type: 'step-finish', reason: 'tool-calls',
        tokens: { total: 5, input: 4, output: 1, cache: { read: 2, write: 0 } },
      }),
      row(6, 'p-5', 'assistant', { type: 'text', text: 'done' }),
    ])
    // A step that ran tools flushes its text before its tokens exist, so its
    // assistant group carries no usage of its own; the tool-carrying step's
    // accounting arrives later as the turn aggregate.
    expect(events).toEqual([
      {
        type: 'assistant', id: 'p-2', phase: 'final',
        content: [{ type: 'reasoning', text: 'thinking' }],
      },
      { type: 'tool-started', id: 'call_1', name: 'write', arguments: { file_path: '/w/a' } },
      { type: 'tool-completed', id: 'call_1', output: 'created', isError: false },
      { type: 'assistant', id: 'p-5', phase: 'final', content: [{ type: 'text', text: 'done' }] },
    ])
  })

  it('marks a tool the state did not complete as an error and stringifies its output', () => {
    const events = zcodeTimelineEvents([
      row(1, 'p-1', 'assistant', {
        type: 'tool', callID: 'call_9', tool: 'Bash',
        state: { status: 'failed', input: {}, output: { note: 'denied' } },
      }),
    ])
    expect(events).toEqual([
      { type: 'tool-started', id: 'call_9', name: 'bash', arguments: {} },
      {
        type: 'tool-completed', id: 'call_9',
        output: expect.stringContaining('"note"'), isError: true,
      },
    ])
  })

  it('skips user rows and unknown part kinds instead of failing the turn', () => {
    expect(zcodeTimelineEvents([
      row(1, 'p-1', 'user', { type: 'text', text: 'echo' }),
      row(2, 'p-2', 'assistant', { type: 'future-part', data: 1 }),
    ])).toEqual([])
    expect(timelineHasText(zcodeTimelineEvents([]))).toBe(false)
  })
})

describe('zcodeFallbackEvent', () => {
  it('carries the settled response and the turn usage', () => {
    const event = zcodeFallbackEvent(parseZcodeTurnResult(JSON.stringify({
      sessionId: 'sess_a', turnId: 'turn_7', response: 'summary',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    })))
    expect(event).toEqual({
      type: 'assistant', id: 'turn_7', phase: 'final',
      content: [{ type: 'text', text: 'summary' }],
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    })
  })
})

describe('attachTurnUsage', () => {
  const text: HarnessEvent = {
    type: 'assistant', id: 'p-1', phase: 'final', content: [{ type: 'text', text: 'done' }],
  }

  it('puts the aggregate on the last assistant event when no step reported', () => {
    const usage = { inputTokens: 4, outputTokens: 1, totalTokens: 5 }
    const attached = attachTurnUsage([
      { type: 'tool-started', id: 'c1', name: 'Write', arguments: {} },
      text,
      { type: 'tool-completed', id: 'c1', output: 'ok', isError: false },
    ], usage)
    expect(attached[1]).toEqual({ ...text, usage })
  })

  it('keeps events unchanged once a step reported or there is no aggregate', () => {
    const reported: HarnessEvent = { ...text, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
    expect(attachTurnUsage([reported], { inputTokens: 9, outputTokens: 9, totalTokens: 18 }))
      .toEqual([reported])
    expect(attachTurnUsage([text], undefined)).toEqual([text])
    expect(attachTurnUsage([], { inputTokens: 1, outputTokens: 1, totalTokens: 2 })).toEqual([])
  })
})

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('probeZcodeLaunch', () => {
  it('launches the bundled core from a chosen application, not the application path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-federated-zcode-'))
    roots.push(root)
    const app = join(root, 'ZCode Preview.app')
    const resources = join(app, 'Contents', 'Resources', 'glm')
    await mkdir(resources, { recursive: true })
    await writeFile(join(app, 'Contents', 'Info.plist'), '')
    expect(() => probeZcodeLaunch({ binary: app }, {}, [])).toThrow(/readable core/u)
    const core = join(resources, 'zcode.cjs')
    await writeFile(core, '')
    expect(probeZcodeLaunch({ binary: app }, {}, [])).toEqual({ executable: core, source: 'explicit' })
  })

  it('fails loud on an explicitly configured core that does not exist', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-federated-zcode-'))
    roots.push(root)
    expect(() => probeZcodeLaunch({ binary: join(root, 'missing.cjs') }, {}, []))
      .toThrow(/zcode\.binary/u)
  })

  it('returns the configured core, then the environment, then a probe', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-federated-zcode-'))
    roots.push(root)
    const configured = join(root, 'configured.cjs')
    const inherited = join(root, 'inherited.cjs')
    const bundled = join(root, 'bundled.cjs')
    for (const path of [configured, inherited, bundled]) await writeFile(path, '')
    expect(probeZcodeLaunch({ binary: configured }, { GLM_BINARY_PATH: inherited }, [bundled]))
      .toEqual({ executable: configured, source: 'explicit' })
    expect(probeZcodeLaunch({}, { GLM_BINARY_PATH: inherited }, [bundled])).toEqual({ executable: inherited, source: 'env' })
    expect(probeZcodeLaunch({}, {}, [bundled])).toEqual({ executable: bundled, source: 'app' })
  })

  it('reports an absent product without throwing', () => {
    expect(probeZcodeLaunch({}, {}, [])).toBeUndefined()
  })
})

describe('ZCode runtime inspection', () => {
  it('reports the source selected at registration without launching the core', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-federated-zcode-'))
    roots.push(root)
    const inherited = join(root, 'inherited.cjs')
    const explicit = join(root, 'explicit.cjs')
    await Promise.all([writeFile(inherited, ''), writeFile(explicit, '')])
    const config = { models: [], env: {}, disposeGraceMs: 3_000 }
    vi.stubEnv('GLM_BINARY_PATH', inherited)
    try {
      const fromEnv = new ZcodeManagedProvider({} as never, config)
      const fromConfig = new ZcodeManagedProvider({} as never, { ...config, binary: explicit })
      vi.stubEnv('GLM_BINARY_PATH', undefined)
      await expect(fromEnv.inspectRuntime()).resolves.toEqual({ status: 'resolved', source: 'env', executable: inherited })
      await expect(fromConfig.inspectRuntime()).resolves.toEqual({ status: 'resolved', source: 'explicit', executable: explicit })
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('zcode home resolution', () => {
  it('prefers the configured root, then the environment, then the user default', () => {
    expect(resolveZcodeHome({ home: '/opt/zcode' })).toBe('/opt/zcode')
    expect(resolveZcodeHome({ home: '~/z-alt' })).toBe(join(homedir(), 'z-alt'))
    expect(resolveZcodeHome({}, { ZCODE_HOME: '/env/zcode' })).toBe('/env/zcode')
    expect(zcodeDbPath('/opt/zcode')).toBe(join('/opt/zcode', 'cli', 'db', 'db.sqlite'))
  })
})

describe('zcode sidecar state', () => {
  it('round-trips a ZCode selection and binding through the state schema', () => {
    const state = parseFederatedState({
      schema: 'dsh.federated.state.v1',
      dshSessionId: 'sess-dsh',
      selected: { harness: 'zcode', mode: 'plan' },
      bindings: {
        zcode: { nativeSessionId: 'sess_native', cursor: 42, updatedAt: '2026-09-17T00:00:00.000Z' },
      },
      lastRunHarness: 'zcode',
      updatedAt: '2026-09-17T00:00:00.000Z',
    }, 'sess-dsh')
    expect(state.selected.harness).toBe('zcode')
    expect(state.bindings.zcode?.nativeSessionId).toBe('sess_native')
    expect(state.bindings.zcode?.cursor).toBe(42)
    expect(() => parseFederatedState({
      schema: 'dsh.federated.state.v1',
      dshSessionId: 'sess-dsh',
      selected: { harness: 'zcode', mode: 'default' },
      bindings: { zcode: { nativeSessionId: '', cursor: 1, updatedAt: 'x' } },
      updatedAt: 'x',
    }, 'sess-dsh')).toThrow(/invalid zcode binding/u)
  })
})

/** File that exists, so the provider's binary probe resolves it. */
// The fake subprocess does not read the file, but launch validation requires one.
const existingFile = fileURLToPath(import.meta.url)

/**
 * Scripted ZCode app server: a PassThrough pair the test drives like the real
 * stdio protocol. Frames the client writes are recorded and answered by the
 * script; frames the test pushes arrive as server traffic, so runTurn runs
 * against the real protocol client code.
 */
function scriptedAppServer(script: {
  readonly sessionId?: string
  readonly modelSelectionExpected?: boolean
  readonly permission?: { readonly allowed: boolean }
  /** Stream a tool round live: one Bash call, its result, and the final text. */
  readonly liveTools?: boolean
  /** Deliver no deltas: only the settled completion reaches the client. */
  readonly silentStream?: boolean
  /** Fail the turn instead of completing it. */
  readonly turnFailed?: boolean
  readonly registry?: {
    readonly initialModelIds: readonly string[]
    readonly refresh: () => Promise<readonly string[]>
  }
  /** Re-ask the permission once, the way the server does after a slow answer. */
  readonly duplicateAsk?: boolean
  /** Exit the app-server process right after session/send, with this stderr. */
  readonly crashAfterSend?: string
  /** Accept session/send, stream one delta, then exit: a mid-leg death with no turn event. */
  readonly crashMidLeg?: string
  /** Send one `interaction/requestUserInput` (plan approval or a generic ask) before completing. */
  readonly userInput?: { readonly planApproval?: boolean; readonly duplicate?: boolean }
  /** Never answer session/stop: the stop watchdog must settle the turn. */
  readonly silentStop?: boolean
  /** The first session/send completes cancelled (a steering stop); later ones succeed. */
  readonly cancelFirstSend?: boolean
  /**
   * Relay one subagent's inner call twice, the app server's observed wire
   * behavior: the namespaced id carries the full lifecycle while the bare
   * re-report never settles — delivered here in either id order.
   */
  readonly subagentRelay?: 'namespaced-first' | 'bare-first'
  /** Start this call and never deliver its result, the dropped Agent-call result. */
  readonly droppedResult?: string
  /** Observe incoming client JSON-RPC request methods as they arrive. */
  readonly onRequest?: (method: string) => void
}): {
  readonly handle: SubprocessHandle
  readonly written: () => readonly Record<string, unknown>[]
  readonly push: (frame: Record<string, unknown>) => void
} {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const frames: Record<string, unknown>[] = []
  const done = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>()
  const crash = () => done.resolve({ exitCode: 1, signal: null })
  const crashStderr = script.crashAfterSend ?? script.crashMidLeg
  let registeredModels = script.registry?.initialModelIds
  const send = (frame: Record<string, unknown>): void => {
    stdout.write(`${JSON.stringify(frame)}\n`)
  }
  const reply = (id: unknown, result: Record<string, unknown>): void => {
    send({ id, result })
  }
  stdin.on('data', chunk => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim() === '') continue
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      frames.push(frame)
      const method = frame.method
      if (typeof method === 'string') script.onRequest?.(method)
      if (method === 'provider/refreshRegistry' && script.registry !== undefined) {
        void script.registry.refresh().then(models => {
          registeredModels = models
          reply(frame.id, { refreshed: true })
        })
        return
      }
      if (method === 'session/create') {
        send({
          id: 'server-1',
          method: 'session/requestRuntimePreferences',
          params: { sessionId: script.sessionId ?? 'sess_turn_1', scope: 'runtime-materialization' },
        })
        return
      }
      if (method === 'session/requestRuntimePreferences' || frame.result !== undefined) {
        // The client's runtime-prefs answer completes session/create.
        if (frames.some(earlier => earlier.method === 'session/create')) {
          reply(1, { session: { sessionId: script.sessionId ?? 'sess_turn_1' } })
        }
        return
      }
      if (method === 'session/close') { reply(frame.id as number, { closed: true }); return }
      if (method === 'session/subscribe') {
        // 回显真实 id：resume 与 setMode 之后 subscribe 的请求 id 不再固定。
        reply(frame.id as number, { eventSeq: 0, events: [] })
        return
      }
      if (method === 'session/send') {
        const params = frame.params as { modelSelection?: { providerId: string; modelId: string } }
        const selected = params.modelSelection
        if (selected !== undefined && registeredModels !== undefined && !registeredModels.includes(selected.modelId)) {
          send({ id: frame.id, error: { code: -32000, message: `Provider Registry 中不存在 Model: ${selected.providerId}/${selected.modelId}` } })
          return
        }
        // 回显真实 id：多腿回合（steering 重定向）的第二腿请求 id 不同。
        reply(frame.id as number, { accepted: true, sessionId: script.sessionId ?? 'sess_turn_1', stateRevision: 1 })
        const firstSend = frames.filter(earlier => earlier.method === 'session/send').length === 1
        const session = script.sessionId ?? 'sess_turn_1'
        const event = (type: string, payload: Record<string, unknown>): void => {
          send({ method: 'session/event', params: { sessionId: session, type, payload } })
        }
        if (script.silentStream !== true) {
          event('model.streaming', { kind: 'reasoning_delta', delta: 'think ', assistantMessageId: 'msg_1', done: false })
          event('model.streaming', { kind: 'text_delta', delta: 'he', assistantMessageId: 'msg_1', done: false })
        }
        // cancelFirstSend: the FIRST leg stays pending (its streamed facts
        // stay live) until its stop arrives; the redirect leg completes here.
        if (script.cancelFirstSend === true && firstSend) {
          return
        }
        if (script.permission !== undefined) {
          const ask = (id: string): void => {
            send({
              id,
              method: 'interaction/requestPermission',
              params: {
                sessionId: script.sessionId ?? 'sess_turn_1',
                requestId: `perm_${id}`,
                toolCallId: 'call_1',
                toolName: 'Write',
                input: { file_path: '/w/a' },
                riskLevel: 'medium',
                options: [
                  { kind: 'allow_once', optionId: 'allow_once' },
                  { kind: 'deny', optionId: 'deny' },
                ],
              },
            })
          }
          ask('server-2')
          if (script.duplicateAsk === true) ask('server-3')
        }
        if (script.crashMidLeg !== undefined) {
          crash?.()
          return
        }
        if (script.userInput !== undefined) {
          if (script.userInput.planApproval === true) {
            send({
              id: 'ask-plan',
              method: 'interaction/requestUserInput',
              params: {
                sessionId: session,
                requestId: 'req_plan',
                toolCallId: 'call_plan',
                toolName: 'ExitPlanMode',
                turnId: 'turn_1',
                prompt: 'Exit plan mode to proceed.',
                input: { plan: 'the plan' },
                questions: [{
                  header: 'Plan',
                  question: 'Review this implementation plan.',
                  options: [{ label: 'Approve', value: 'approve', description: 'Exit plan mode and start implementation.' }],
                }],
                schema: { interaction: 'plan_approval', toolName: 'ExitPlanMode' },
              },
            })
          } else {
            const params = {
              sessionId: session,
              requestId: 'req_ask',
              toolCallId: 'call_ask',
              toolName: 'AskUserQuestion',
              turnId: 'turn_1',
              prompt: '',
              input: { questions: [{ question: 'Which?', header: 'Pick' }] },
              questions: [{
                header: 'Pick',
                question: 'Which?',
                options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }],
              }],
              schema: { toolName: 'AskUserQuestion' },
            }
            send({ id: 'ask-generic', method: 'interaction/requestUserInput', params })
            // 真实 app server 在无应答时按 1s、2s、4s… 重发同一 params，帧 id 换新。
            if (script.userInput.duplicate === true) {
              send({ id: 'ask-generic-2', method: 'interaction/requestUserInput', params })
            }
          }
        }
        if (script.liveTools === true) {
          event('model.streaming', {
            kind: 'tool_input_start',
            toolCallId: 'call_1',
            toolName: 'Bash',
            assistantMessageId: 'msg_1',
          })
          event('model.streaming', {
            kind: 'tool_input_delta',
            toolCallId: 'call_1',
            delta: '{"command":"ls"}',
            assistantMessageId: 'msg_1',
          })
          event('model.streaming', {
            kind: 'tool_call',
            toolCallId: 'call_1',
            toolName: 'Bash',
            input: { command: 'ls' },
            assistantMessageId: 'msg_1',
          })
          event('tool.updated', {
            kind: 'result',
            toolCallId: 'call_1',
            result: {
              success: true,
              content: 'listed',
              perf: { totalMs: 5, detail: { kind: 'command', command: { exitCode: 0 } } },
            },
          })
          event('model.streaming', { kind: 'text_delta', delta: 'do', assistantMessageId: 'msg_2', done: false })
          event('model.streaming', { kind: 'text_delta', delta: 'ne', assistantMessageId: 'msg_2', done: false })
        }
        if (script.turnFailed === true) {
          event('turn.failed', {
            error: { type: 'unknown_error', code: 'invalid_model_request', message: 'Reasoning level is required' },
            turnPhase: 'model_creation',
          })
          return
        }
        if (script.subagentRelay !== undefined) {
          const relay = 'tool_subagent_agent_36a891ef-f826-440a-8a29-1b7436384313_call_9f'
          const bare = 'call_9f'
          const first = script.subagentRelay === 'namespaced-first' ? relay : bare
          const second = script.subagentRelay === 'namespaced-first' ? bare : relay
          event('model.streaming', {
            kind: 'tool_call',
            toolCallId: first,
            toolName: 'WebFetch',
            input: { url: 'https://export.arxiv.org/api/query' },
            assistantMessageId: 'msg_2',
          })
          // The lifecycle only ever rides the namespaced id.
          event('tool.updated', {
            kind: 'result',
            toolCallId: relay,
            result: { success: true, content: 'papers' },
          })
          event('model.streaming', {
            kind: 'tool_call',
            toolCallId: second,
            toolName: 'WebFetch',
            input: { url: 'https://export.arxiv.org/api/query' },
            assistantMessageId: 'msg_2',
          })
        }
        if (script.droppedResult !== undefined) {
          event('model.streaming', {
            kind: 'tool_call',
            toolCallId: script.droppedResult,
            toolName: 'Agent',
            input: { description: 'research' },
            assistantMessageId: 'msg_2',
          })
        }
        if (script.crashAfterSend !== undefined) {
          crash?.()
          return
        }
        event('turn.completed', {
          response: 'done',
          resultType: 'success',
          usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
        })
        return
      }
      if (method === 'session/stop') {
        if (script.silentStop === true) return
        reply(frame.id as number, {})
        if (script.cancelFirstSend === true) {
          send({ method: 'session/event', params: { sessionId: script.sessionId ?? 'sess_turn_1', type: 'turn.completed', payload: { response: '', resultType: 'cancelled' } } })
        }
        return
      }
      if (method === 'session/resume') {
        reply(frame.id as number, { messages: [] })
        return
      }
      if (method === 'session/setMode') {
        reply(frame.id as number, { mode: (frame.params as Record<string, unknown>).mode })
        return
      }
    }
  })
  return {
    handle: {
      stdin,
      stdout,
      stderr: undefined,
      control: undefined,
      collected: crashStderr === undefined ? {} : {
        stderr: { readFrom: () => ({ nextOffset: crashStderr.length, text: crashStderr }) },
      },
      done: done.promise,
      terminate: () => done.resolve({ exitCode: null, signal: 'SIGTERM' }),
      waitForExit: () => Promise.resolve(true),
    } as unknown as SubprocessHandle,
    written: () => frames,
    push: send,
  }
}

function turnRequest(overrides: Partial<Record<string, unknown>> = {}): HarnessTurnRequest {
  return {
    dshSessionId: 'sess-dsh',
    cwd: '/w',
    mode: 'default',
    permission: permission(),
    prompt: 'do it',
    images: [],
    currentMessages: [],
    signal: new AbortController().signal,
    interaction: { approve: async () => true, ask: async () => ({ selected: [] }) },
    emit: () => {},
    steering: () => {},
    ...overrides,
  } as unknown as HarnessTurnRequest
}

function providerWith(
  handleReturn: SubprocessHandle,
  config: Partial<Parameters<typeof Object.getPrototypeOf>[never]> & Record<string, unknown> = {},
): ZcodeManagedProvider {
  return new ZcodeManagedProvider(
    {
      logger: { warn: () => {}, info: () => {} },
      subprocess: { spawn: () => handleReturn },
    } as never,
    {
      models: [], env: {}, disposeGraceMs: 3_000,
      binary: existingFile,
      home: '/nonexistent/zcode-home',
      dbPath: '/nonexistent/zcode-db.sqlite',
      ...config,
    },
  )
}

/**
 * Session database holding one assistant message whose tool rows record the
 * settled state the live delivery dropped: the Agent call completed with its
 * report, another call still in flight.
 */
async function timelineFixture(dbPath: string, sessionId: string): Promise<void> {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, sequence INTEGER)')
    db.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, sequence INTEGER)')
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
      .run('m1', sessionId, JSON.stringify({ role: 'assistant' }), 1)
    const part = db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)')
    part.run('p1', 'm1', sessionId, JSON.stringify({
      type: 'tool', callID: 'call_agent_1', tool: 'Agent',
      state: { status: 'completed', input: {}, output: 'the subagent report' },
    }), 2)
    part.run('p2', 'm1', sessionId, JSON.stringify({
      type: 'tool', callID: 'call_live', tool: 'Bash',
      state: { status: 'running', input: {}, output: '' },
    }), 3)
  } finally {
    db.close()
  }
}


describe('ZcodeAppServerClient ask folding', () => {
  /** @returns one permission ask frame the app server re-sends under a fresh transport id. */
  function permissionFrame(id: string, requestId: string): Record<string, unknown> {
    return {
      id,
      method: 'interaction/requestPermission',
      params: {
        sessionId: 'sess_ask',
        requestId,
        toolCallId: 'call_1',
        toolName: 'Write',
        input: { file_path: '/w/a' },
        riskLevel: 'medium',
        options: [
          { kind: 'allow_once', optionId: 'allow_once' },
          { kind: 'deny', optionId: 'deny' },
        ],
      },
    }
  }

  it('replies to re-sent frames from one decision and to a fresh request id from a new one', async () => {
    const server = scriptedAppServer({})
    const asked: string[] = []
    const events: ZcodeAppServerEvents = {
      onDelta: () => {},
      onReasoningDelta: () => {},
      onToolInputStart: () => {},
      onToolInputDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onPermission: async request => {
        asked.push(request.requestId)
        return { decision: asked.length === 1 ? 'allow' : 'deny' }
      },
      onUserInput: async () => undefined,
      onTurnCompleted: () => {},
      onTurnFailed: () => {},
    }
    const client = new ZcodeAppServerClient(server.handle, events)
    const written = (id: string): Record<string, unknown> | undefined =>
      server.written().find(frame => frame.id === id)
    server.push(permissionFrame('server-1', 'perm_one'))
    await vi.waitFor(() => expect(written('server-1')).toBeDefined())
    // 同一 requestId 的重发是同一个交互：沿用已给的决定，不再走一次审批链。
    server.push(permissionFrame('server-2', 'perm_one'))
    await vi.waitFor(() => expect(written('server-2')).toBeDefined())
    expect(asked).toEqual(['perm_one'])
    expect(written('server-2')).toMatchObject({ result: { decision: 'allow' } })
    // 同一 call 的新 requestId 是一次新决定：不能拿上一次的 allow 顶上。
    server.push(permissionFrame('server-3', 'perm_two'))
    await vi.waitFor(() => expect(written('server-3')).toBeDefined())
    expect(asked).toEqual(['perm_one', 'perm_two'])
    expect(written('server-3')).toMatchObject({ result: { decision: 'deny' } })
    client.close()
  })
})

describe('ZcodeManagedProvider.runTurn', () => {
  it('routes new turns to a replacement core without stopping a running turn', async () => {
    const home = await mkdtemp(join(tmpdir(), 'zcode-select-'))
    const first = join(home, 'first.cjs')
    const second = join(home, 'another core.cjs')
    await Promise.all([writeFile(first, ''), writeFile(second, '')])
    let pin = first
    const old = scriptedAppServer({ cancelFirstSend: true })
    const next = scriptedAppServer({})
    const stopOld = vi.spyOn(old.handle, 'terminate')
    const spawn = vi.fn((spec: SubprocessSpawnSpec) => spec.argv[1] === first ? old.handle : next.handle)
    const provider = new ZcodeManagedProvider({ subprocess: { spawn }, logger: { warn: vi.fn(), info: vi.fn() } } as never,
      { models: [], env: {}, disposeGraceMs: 3000, home, codingPlanQuota: false },
      { executable: first, source: 'explicit' }, () => pin)
    const pending = provider.runTurn(turnRequest())
    try {
      await vi.waitFor(() => expect(old.written().some(frame => frame.method === 'session/send')).toBe(true))
      pin = second
      await expect(provider.inspectRuntime()).resolves.toMatchObject({ executable: second })
      await expect(provider.runTurn(turnRequest({ dshSessionId: 'other' }))).resolves.toMatchObject({ status: 'completed' })
      expect(spawn.mock.calls.map(([spec]) => spec.argv[1])).toEqual([first, second])
      expect(stopOld).not.toHaveBeenCalled()
      old.push({ method: 'session/event', params: {
        sessionId: 'sess_turn_1', type: 'turn.completed',
        payload: { response: 'done', resultType: 'success', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
      } })
      await expect(pending).resolves.toMatchObject({ status: 'completed' })
      expect(stopOld).toHaveBeenCalledOnce()
      pin = join(home, 'missing.cjs')
      await expect(provider.inspectRuntime()).resolves.toMatchObject({ status: 'unavailable' })
      await expect(provider.runTurn(turnRequest())).rejects.toThrow('ZCode')
      expect(spawn).toHaveBeenCalledTimes(2)
    } finally {
      await provider.dispose()
      await pending.catch(() => undefined)
      await rm(home, { recursive: true, force: true })
    }
  })

  it('steering interrupts the native leg and redirects with the interjection, surviving the stop watchdog', async () => {
    vi.useRealTimers()
    const server = scriptedAppServer({ sessionId: 'sess_steer', cancelFirstSend: true, liveTools: true })
    const provider = providerWith(server.handle)
    let sink: ((message: { text: string; images: never[] }) => Promise<void>) | undefined
    const request = turnRequest({
      steering: registrar => { sink = registrar },
      signal: new AbortController().signal,
    })
    const events: HarnessEvent[] = []
    const run = provider.runTurn({ ...request, emit: (event: HarnessEvent) => { events.push(event) } })

    // 第一腿发出后，插话到达：sink 触发 session/stop
    await vi.waitFor(() => expect(server.written().some(frame => frame.method === 'session/send')).toBe(true))
    await sink?.({ text: '改成 pwd', images: [] })
    await vi.waitFor(() => expect(server.written().some(frame => frame.method === 'session/stop')).toBe(true))
    // 第一腿 cancelled settle → 重定向腿发出
    await vi.waitFor(() => expect(server.written().filter(frame => frame.method === 'session/send')).toHaveLength(2))
    const redirect = server.written().filter(frame => frame.method === 'session/send')[1]
    expect((redirect.params as { content: string }).content).toBe('改成 pwd')
    // 重定向腿完成
    await vi.waitFor(() => expect(events.some(event => event.type === 'assistant-delta')).toBe(true))
    const result = await run
    expect(result.status).toBe('completed')
    // 看门狗等待窗口：过期的看门狗不得把重定向腿结算成 cancelled
    await new Promise(resolve => setTimeout(resolve, 5300))
    expect(result.status).toBe('completed')
    expect(server.written().filter(frame => frame.method === 'session/send')).toHaveLength(2)
  }, 15000)

  it('bridges the v4 plan-approval ask: the Approve option surfaces and answers the native action', async () => {
    const server = scriptedAppServer({ userInput: { planApproval: true } })
    const provider = providerWith(server.handle)
    const asks: readonly { question: string; header?: string; options?: string[] }[] = []
    const result = await provider.runTurn(turnRequest({
      interaction: {
        approve: async () => true,
        ask: async input => {
          asks.push({ question: input.question, header: input.header, options: [...(input.options ?? [])] })
          return { selected: ['Approve'] }
        },
      },
    }))
    expect(result.status).toBe('completed')
    // The ask surfaced the structured question: header, text, and the Approve
    // option the flat legacy fields cannot carry.
    expect(asks).toEqual([{
      question: 'Review this implementation plan.',
      header: 'Plan',
      options: ['Approve'],
    }])
    // The reply is the product's strict v4 shape, keyed by the option's native
    // value — anything else the product rejects as "Permission request failed".
    const reply = server.written().find(frame => frame.id === 'ask-plan')
    expect(reply).toMatchObject({ id: 'ask-plan', result: { action: 'accept', content: { answer: 'approve' } } })
    await provider.dispose()
  })

  it('answers a generic v4 ask with the selected option value and a skip as decline', async () => {
    const server = scriptedAppServer({ userInput: {} })
    const provider = providerWith(server.handle)
    const result = await provider.runTurn(turnRequest({
      interaction: { approve: async () => true, ask: async () => ({ selected: ['B'] }) },
    }))
    expect(result.status).toBe('completed')
    expect(server.written().find(frame => frame.id === 'ask-generic'))
      .toMatchObject({ result: { action: 'accept', content: { answer: 'b' } } })
    await provider.dispose()

    // 跳过（空选择）回答 decline，而不是把整个请求报错。
    const skipped = scriptedAppServer({ userInput: {} })
    const skippedProvider = providerWith(skipped.handle)
    await skippedProvider.runTurn(turnRequest({
      interaction: { approve: async () => true, ask: async () => ({ selected: [] }) },
    }))
    expect(skipped.written().find(frame => frame.id === 'ask-generic'))
      .toMatchObject({ result: { action: 'decline' } })
    await skippedProvider.dispose()
  })

  it('folds a re-announced user-input ask into the answer already on its way', async () => {
    const server = scriptedAppServer({ userInput: { duplicate: true } })
    const provider = providerWith(server.handle)
    let asked = 0
    const result = await provider.runTurn(turnRequest({
      interaction: {
        approve: async () => true,
        ask: async () => {
          asked += 1
          return { selected: ['B'] }
        },
      },
    }))
    expect(result.status).toBe('completed')
    // 一次提问、两个帧都按同一个答案回复；修复前每帧都会再问一次。
    expect(asked).toBe(1)
    const replies = server.written()
      .filter(frame => frame.id === 'ask-generic' || frame.id === 'ask-generic-2')
    expect(replies).toHaveLength(2)
    for (const reply of replies) {
      expect(reply).toMatchObject({ result: { action: 'accept', content: { answer: 'b' } } })
    }
    await provider.dispose()
  })

  it('replies to a re-announce that arrives after the answer settled without asking again', async () => {
    const server = scriptedAppServer({ userInput: {} })
    const provider = providerWith(server.handle)
    let asked = 0
    const result = await provider.runTurn(turnRequest({
      interaction: {
        approve: async () => true,
        ask: async () => {
          asked += 1
          return { selected: ['A'] }
        },
      },
    }))
    expect(result.status).toBe('completed')
    // 迟到的重发（已在线上）沿用落定答案，而不是把弹窗再开一次。
    server.push({
      id: 'ask-generic-late',
      method: 'interaction/requestUserInput',
      params: {
        sessionId: 'sess_turn_1',
        requestId: 'req_ask',
        toolCallId: 'call_ask',
        toolName: 'AskUserQuestion',
        turnId: 'turn_1',
        prompt: '',
        input: { questions: [{ question: 'Which?', header: 'Pick' }] },
        questions: [{
          header: 'Pick',
          question: 'Which?',
          options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }],
        }],
        schema: { toolName: 'AskUserQuestion' },
      },
    })
    await vi.waitFor(() => expect(server.written()
      .some(frame => frame.id === 'ask-generic-late')).toBe(true))
    expect(asked).toBe(1)
    expect(server.written().find(frame => frame.id === 'ask-generic-late'))
      .toMatchObject({ result: { action: 'accept', content: { answer: 'a' } } })
    await provider.dispose()
  })

  it('answers a closed question with the product own cancel result instead of a failure', async () => {
    const server = scriptedAppServer({ userInput: {} })
    const provider = providerWith(server.handle)
    await provider.runTurn(turnRequest({
      interaction: {
        approve: async () => true,
        // 用户点「x」：DSH 的提问以 ASK_CANCELLED 拒绝，产品侧应收到它自己的 cancel 结果。
        ask: async () => await Promise.reject(Object.assign(
          new Error('the user cancelled ask_user_question'),
          { name: 'UserQuestionError', code: 'ASK_CANCELLED' },
        )),
      },
    }))
    expect(server.written().find(frame => frame.id === 'ask-generic'))
      .toMatchObject({ result: { action: 'cancel' } })
    await provider.dispose()
  })

  it('fails the turn when the app server dies mid-leg instead of hanging it', async () => {
    const server = scriptedAppServer({ crashMidLeg: 'Error: worker aborted' })
    const provider = providerWith(server.handle)
    // 修复前：turn.completed 永不到达、腿 promise 无死亡赛跑 → runTurn 永挂。
    await expect(provider.runTurn(turnRequest())).rejects.toThrow(
      /app server exited with code 1; stderr: Error: worker aborted/u,
    )
    await provider.dispose()
  })

  it('settles an aborted turn through the stop watchdog when the stop request is never answered', async () => {
    vi.useRealTimers()
    const server = scriptedAppServer({ silentStop: true, cancelFirstSend: true })
    const provider = providerWith(server.handle)
    const controller = new AbortController()
    const run = provider.runTurn(turnRequest({ signal: controller.signal }))
    await vi.waitFor(() => expect(server.written().some(frame => frame.method === 'session/send')).toBe(true))
    controller.abort()
    await vi.waitFor(() => expect(server.written().some(frame => frame.method === 'session/stop')).toBe(true))
    // stop 无应答且无 turn 事件：5 秒看门狗仍须把回合结算为 interrupted。
    const result = await run
    expect(result.status).toBe('interrupted')
    await provider.dispose()
  }, 12000)

  it('removes ZCode subagent tools from a member session that may not delegate', async () => {
    for (const allowSubagents of [false, undefined] as const) {
      const server = scriptedAppServer({ liveTools: true })
      const provider = providerWith(server.handle)
      await provider.runTurn(turnRequest(allowSubagents === undefined ? {} : { allowSubagents }))
      const params = server.written().find(frame => frame.method === 'session/create')?.params as Record<string, unknown>
      if (allowSubagents === false) expect(params.toolDenylist).toEqual(['Agent', 'Task'])
      else expect(params).not.toHaveProperty('toolDenylist')
      await provider.dispose()
    }
  })

  it('drives one app-server turn from its live events: stream, tool cards, settle', async () => {
    const events: HarnessEvent[] = []
    const server = scriptedAppServer({ liveTools: true })
    const provider = providerWith(server.handle)
    const result = await provider.runTurn(turnRequest({
      emit: (event: HarnessEvent) => { events.push(event) },
    }))

    const methods = server.written().map(frame => frame.method).filter(Boolean)
    expect(methods).toEqual([
      'session/create',
      'session/subscribe',
      'session/send',
    ])
    // The runtime-preferences answer carries the client's fixed preferences.
    const prefsAnswer = server.written().find(frame => frame.result !== undefined && frame.id === 'server-1')
    expect(prefsAnswer).toMatchObject({ id: 'server-1', result: { memoryEnabled: false } })
    // A workspace-write Session runs the product's edit mode: routine work
    // asks nothing, and the asks that remain bridge to DSH.
    expect(server.written().find(frame => frame.method === 'session/create')).toMatchObject({
      params: { mode: 'edit', workspace: { workspacePath: '/w', workspaceKey: '/w' } },
    })
    expect(result).toEqual({
      binding: { nativeSessionId: 'sess_turn_1', cursor: 0, updatedAt: expect.any(String) },
      status: 'completed',
    })
    // Live order: reasoning and text stream on their channels, the call's
    // arguments stream through the DSH bash card, the message settles when its
    // tool schedules, and the trailing streamed message carries the aggregate
    // usage. No timeline replay follows.
    expect(events).toEqual([
      { type: 'assistant-delta', id: 'msg_1', text: 'think ', channel: 'reasoning' },
      { type: 'assistant-delta', id: 'msg_1', text: 'he' },
      { type: 'tool-args-delta', id: 'call_1', name: 'bash', delta: '{"command":"ls"}' },
      {
        type: 'assistant', id: 'msg_1', phase: 'final',
        content: [{ type: 'reasoning', text: 'think ' }, { type: 'text', text: 'he' }],
      },
      { type: 'tool-started', id: 'call_1', name: 'bash', arguments: { command: 'ls' } },
      {
        type: 'tool-completed', id: 'call_1', output: 'listed', isError: false,
        meta: { federatedHarness: { harness: 'zcode', durationMs: 5, exitCode: 0 } },
      },
      { type: 'assistant-delta', id: 'msg_2', text: 'do' },
      { type: 'assistant-delta', id: 'msg_2', text: 'ne' },
      {
        type: 'assistant', id: 'msg_2', phase: 'final',
        content: [{ type: 'text', text: 'done' }],
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      },
    ])
    await provider.dispose()
  })

  it('publishes the completion response when nothing streamed', async () => {
    const events: HarnessEvent[] = []
    const server = scriptedAppServer({ silentStream: true })
    const provider = providerWith(server.handle)
    await provider.runTurn(turnRequest({
      emit: (event: HarnessEvent) => { events.push(event) },
    }))
    expect(events).toEqual([
      {
        type: 'assistant', id: 'zcode-final', phase: 'final',
        content: [{ type: 'text', text: 'done' }],
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      },
    ])
    await provider.dispose()
  })

  it('keeps the subagent relay bare re-report from opening a call nothing settles', async () => {
    const events: HarnessEvent[] = []
    const server = scriptedAppServer({ liveTools: true, subagentRelay: 'namespaced-first' })
    const provider = providerWith(server.handle)
    await provider.runTurn(turnRequest({
      emit: (event: HarnessEvent) => { events.push(event) },
    }))
    const relay = 'tool_subagent_agent_36a891ef-f826-440a-8a29-1b7436384313_call_9f'
    // The bare `call_9f` re-report is gone; the namespaced id carries the one
    // started/completed pair, so the transcript never holds a phantom call.
    expect(events.filter(event => event.type === 'tool-started').map(event => event.id))
      .toEqual(['call_1', relay])
    expect(events.filter(event => event.type === 'tool-completed').map(event => event.id))
      .toEqual(['call_1', relay])
    await provider.dispose()
  })

  it('settles a bare-started call when the relay result arrives under the namespaced id', async () => {
    const events: HarnessEvent[] = []
    const server = scriptedAppServer({ liveTools: true, subagentRelay: 'bare-first' })
    const provider = providerWith(server.handle)
    await provider.runTurn(turnRequest({
      emit: (event: HarnessEvent) => { events.push(event) },
    }))
    // The namespaced twin was dropped, and its result settles the call the
    // turn actually opened instead of synthesizing an unknown one.
    expect(events.filter(event => event.type === 'tool-started').map(event => event.id))
      .toEqual(['call_1', 'call_9f'])
    expect(events.filter(event => event.type === 'tool-completed').map(event => event.id))
      .toEqual(['call_1', 'call_9f'])
    await provider.dispose()
  })

  it('settles a dropped-result call from the persisted timeline at turn end', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-federated-zcode-reconcile-'))
    roots.push(home)
    const dbPath = join(home, 'db.sqlite')
    await timelineFixture(dbPath, 'sess_turn_1')
    const events: HarnessEvent[] = []
    const server = scriptedAppServer({ silentStream: true, droppedResult: 'call_agent_1' })
    const provider = providerWith(server.handle, { dbPath })
    const result = await provider.runTurn(turnRequest({
      emit: (event: HarnessEvent) => { events.push(event) },
    }))
    expect(result.status).toBe('completed')
    // The Agent call's result never rode the wire; the timeline's own settled
    // state lands as the call's answer, while the still-running call stays
    // with the turn's own settle semantics.
    expect(events).toEqual([
      { type: 'tool-started', id: 'call_agent_1', name: 'Agent', arguments: { description: 'research' } },
      {
        type: 'assistant', id: 'zcode-final', phase: 'final',
        content: [{ type: 'text', text: 'done' }],
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      },
      {
        type: 'tool-completed', id: 'call_agent_1', output: 'the subagent report',
        isError: false, meta: { federatedHarness: { harness: 'zcode' } },
      },
    ])
    await provider.dispose()
  })

  it.each([false, true])('returns the native permission decision and preserves the diagnostic (timeout=%s)', async timeout => {
    const events: HarnessEvent[] = []
    const server = scriptedAppServer({ permission: { allowed: false } })
    const provider = providerWith(server.handle)
    const diagnostic = 'The automatic approval service timed out.'
    const approve: HarnessTurnRequest['interaction']['approve'] = async input => {
      expect(input).toMatchObject({ nativeCallId: 'call_1', toolName: 'Write' })
      if (timeout) input.onApprovalError?.(diagnostic)
      return false
    }
    await provider.runTurn(turnRequest({
      emit: (event: HarnessEvent) => { events.push(event) },
      interaction: { approve, ask: async () => ({ selected: [] }) },
    }))
    const answer = server.written().find(frame => frame.id === 'server-2')
    expect(answer).toMatchObject({
      id: 'server-2',
      result: { decision: 'deny', reason: timeout ? diagnostic : 'Rejected by the DeepSeek Harness approval policy.' },
    })
    expect(events.some(event => event.type === 'tool-started' && event.id === 'call_1')).toBe(true)
    if (timeout) expect(events).toContainEqual({ type: 'tool-completed', id: 'call_1', isError: true, output: diagnostic, approvalServiceError: true })
    await provider.dispose()
  })

  it('answers a re-asked permission with the decision already on its way', async () => {
    const server = scriptedAppServer({ permission: { allowed: true }, duplicateAsk: true })
    const provider = providerWith(server.handle)
    let asked = 0
    await provider.runTurn(turnRequest({
      interaction: {
        approve: async () => {
          asked += 1
          return true
        },
        ask: async () => ({ selected: [] }),
      },
    }))
    expect(asked).toBe(1)
    const answers = server.written().filter(frame => frame.result !== undefined
      && (frame.id === 'server-2' || frame.id === 'server-3'))
    expect(answers).toHaveLength(2)
    for (const answer of answers) {
      expect(answer).toMatchObject({ result: { decision: 'allow' } })
    }
    await provider.dispose()
  })

  it('answers a permission re-send that lands after the decision with that settled decision', async () => {
    const server = scriptedAppServer({ permission: { allowed: true } })
    const provider = providerWith(server.handle)
    let asked = 0
    await provider.runTurn(turnRequest({
      interaction: {
        approve: async () => {
          asked += 1
          return true
        },
        ask: async () => ({ selected: [] }),
      },
    }))
    expect(asked).toBe(1)
    // 落定后才到的重发（同一 requestId）沿用已给的决定，不再弹一次授权。
    server.push({
      id: 'server-9',
      method: 'interaction/requestPermission',
      params: {
        sessionId: 'sess_turn_1',
        requestId: 'perm_server-2',
        toolCallId: 'call_1',
        toolName: 'Write',
        input: { file_path: '/w/a' },
        riskLevel: 'medium',
        options: [
          { kind: 'allow_once', optionId: 'allow_once' },
          { kind: 'deny', optionId: 'deny' },
        ],
      },
    })
    await vi.waitFor(() => expect(server.written().some(frame => frame.id === 'server-9')).toBe(true))
    expect(asked).toBe(1)
    expect(server.written().find(frame => frame.id === 'server-9'))
      .toMatchObject({ result: { decision: 'allow' } })
    await provider.dispose()
  })

  it('fails the turn with the product own error instead of hanging on it', async () => {
    const server = scriptedAppServer({ turnFailed: true })
    const provider = providerWith(server.handle)
    await expect(provider.runTurn(turnRequest())).rejects.toThrow(/ZCode turn failed: Reasoning level is required/u)
    await provider.dispose()
  })

  it('names the server exit and its stderr when the process dies mid-turn', async () => {
    const server = scriptedAppServer({ crashAfterSend: 'Error: missing auth cache at ~/.zcode' })
    const provider = providerWith(server.handle)
    await expect(provider.runTurn(turnRequest())).rejects.toThrow(
      /app server exited with code 1; stderr: Error: missing auth cache/u,
    )
    await provider.dispose()
  })

  it('resumes the bound session instead of creating one, and restates the mode', async () => {
    const server = scriptedAppServer({ sessionId: 'sess_bound' })
    const provider = providerWith(server.handle)
    const result = await provider.runTurn(turnRequest({
      binding: { nativeSessionId: 'sess_bound', cursor: 3, updatedAt: 'x' },
    }))
    const methods = server.written().map(frame => frame.method).filter(Boolean)
    // The resumed session was created under an earlier mode: every turn
    // restates the mode the DSH Session now holds, or the product side keeps
    // running the one it was created with (a plan session never left plan).
    expect(methods).toEqual(['session/resume', 'session/setMode', 'session/subscribe', 'session/send'])
    const setMode = server.written().find(frame => frame.method === 'session/setMode')
    expect(setMode).toMatchObject({ params: { sessionId: 'sess_bound', mode: 'edit' } })
    expect(result.binding).toMatchObject({ nativeSessionId: 'sess_bound' })
    await provider.dispose()
  })

  it('restates plan mode on a resumed session that was created under default', async () => {
    const server = scriptedAppServer({ sessionId: 'sess_bound' })
    const provider = providerWith(server.handle)
    await provider.runTurn(turnRequest({
      mode: 'plan',
      binding: { nativeSessionId: 'sess_bound', cursor: 3, updatedAt: 'x' },
    }))
    const setMode = server.written().find(frame => frame.method === 'session/setMode')
    expect(setMode).toMatchObject({ params: { sessionId: 'sess_bound', mode: 'plan' } })
    await provider.dispose()
  })

  it('uses the same account registry models for the catalog and the child managed config', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-federated-zcode-bridge-home-'))
    roots.push(home)
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-federated-zcode-bridge-dsh-'))
    roots.push(dshHome)
    const contents = join(home, 'ZCode.app', 'Contents')
    const binary = join(contents, 'Resources', 'glm', 'zcode.cjs')
    const seed = join(contents, 'Resources', 'config', 'provider', 'zcode-builtin.json')
    await mkdir(dirname(binary), { recursive: true })
    await writeFile(binary, '')
    await mkdir(dirname(seed), { recursive: true })
    await writeFile(seed, '{}')
    await writeFile(join(contents, 'Info.plist'), '<key>CFBundleShortVersionString</key><string>4.0.0</string>')
    const endpoint = join(home, 'v2', 'runtime', 'provider', 'darwin-aarch64', '4.0.0', 'endpoint-x')
    await mkdir(endpoint, { recursive: true })
    const registryPath = join(endpoint, 'zcode-builtin.json')
    await writeFile(registryPath, JSON.stringify({
      config: { providerConfigRules: { providerRules: [{
        providerId: 'account:bigmodel-individual-coding-plan',
        config: { builtinModelIds: ['GLM-5.4', 'GLM-5.3'] },
      }] } },
    }))
    const otherVersion = join(endpoint, '..', '..', '3.17.2', 'endpoint-x')
    await mkdir(otherVersion, { recursive: true })
    await writeFile(join(otherVersion, 'zcode-builtin.json'), '{}')
    await writeFile(join(home, 'v2', 'config.json'), JSON.stringify({
      provider: {
        'builtin:bigmodel-coding-plan': {
          name: 'BigModel - Coding Plan', kind: 'anthropic', enabled: true,
          options: { apiKey: 'keyid.keysecret', baseURL: 'https://open.bigmodel.cn/api/anthropic' },
          models: { 'GLM-5.3-Flash': {} },
        },
      },
    }))
    await writeFile(join(home, 'v2', 'coding-plan-cache.json'), JSON.stringify({
      version: 1,
      entryStatus: { items: { 'builtin:bigmodel-coding-plan': { status: 'available' } } },
    }))
    await writeFile(join(home, 'v2', 'provider_config.json'), JSON.stringify({
      schemaVersion: 1,
      config: { providerConfigRules: { providerRules: [
        { providerId: 'mine', providerName: 'Mine', config: { personalModelIds: ['m1'] } },
      ] } },
    }))
    // A ZCode-desktop-hosted parent carries this variable pointing at the
    // user's own file; the managed merge must still win.
    const inheritedBuiltin = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE
    const inheritedPersonal = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
    const inheritedDshHome = process.env.DSH_HOME
    const inheritedAppVersion = process.env.ZCODE_APP_VERSION
    process.env.ZCODE_APP_VERSION = '3.17.2'
    delete process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE
    process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = join(home, 'v2', 'provider_config.json')
    process.env.DSH_HOME = dshHome
    const managedPath = join(dshHome, 'federated-harness', 'zcode-provider-config.json')
    const server = scriptedAppServer({ registry: {
      initialModelIds: ['m1', 'GLM-5.4', 'GLM-5.3'],
      refresh: async () => {
        const managed: unknown = JSON.parse(await readFile(managedPath, 'utf8'))
        return zcodePersonalProviders(managed).flatMap(provider => provider.models)
      },
    } })
    let spec: SubprocessSpawnSpec | undefined
    const provider = new ZcodeManagedProvider(
      { logger: { warn: () => {}, info: () => {} }, subprocess: { spawn: s => { spec = s; return server.handle } } } as never,
      { models: [], env: {}, disposeGraceMs: 3000, binary, dbPath: '/nonexistent/zcode-db.sqlite', home, codingPlanQuota: false },
    )
    try {
      expect((await provider.listModels()).map(row => row.id)).toEqual([
        'mine/m1', 'bigmodel-coding-plan/GLM-5.4', 'bigmodel-coding-plan/GLM-5.3',
      ])
      const original = await provider.runTurn(turnRequest({ model: 'bigmodel-coding-plan/GLM-5.3' }))
      expect(spec?.env?.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(registryPath)
      expect(spec?.env?.ZCODE_APP_VERSION).toBe('4.0.0')
      expect(spec?.env?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE).toBe(managedPath)
      const managed = JSON.parse(await readFile(managedPath, 'utf8'))
      expect(managed.config.providerConfigRules.providerRules).toMatchObject([
        { providerId: 'mine' },
        { providerId: 'dsh-plan-bigmodel-coding-plan', config: {
          personalModelIds: ['GLM-5.4', 'GLM-5.3'], modelOrder: ['GLM-5.4', 'GLM-5.3'],
        } },
      ])
      await writeFile(registryPath, JSON.stringify({
        config: { providerConfigRules: { providerRules: [{
          providerId: 'account:bigmodel-individual-coding-plan',
          config: { builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'] },
        }] } },
      }))
      expect((await provider.listModels()).map(row => row.id)).toEqual([
        'mine/m1', 'bigmodel-coding-plan/GLM-5.3', 'bigmodel-coding-plan/GLM-5.3-Flash',
      ])
      await provider.runTurn(turnRequest({ binding: original.binding, model: 'bigmodel-coding-plan/GLM-5.3-Flash' }))
      expect(server.written().filter(frame => frame.method === 'provider/refreshRegistry')).toHaveLength(1)
    } finally {
      if (inheritedAppVersion === undefined) delete process.env.ZCODE_APP_VERSION
      else process.env.ZCODE_APP_VERSION = inheritedAppVersion
      if (inheritedBuiltin === undefined) delete process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE
      else process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = inheritedBuiltin
      if (inheritedPersonal === undefined) delete process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
      else process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = inheritedPersonal
      if (inheritedDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = inheritedDshHome
      await provider.dispose()
    }
  })

  it('separates compatibility instructions from the original ZCode user text', async () => {
    const server = scriptedAppServer({})
    const provider = providerWith(server.handle)
    try {
      const onMessage = vi.fn()
      await provider.runTurn(turnRequest({ unifiedPrompt: 'Host instructions', customSystemPrompt: 'Shared and Harness instructions', onMessage }))
      expect(onMessage).toHaveBeenCalledExactlyOnceWith(['Host instructions\n\n---\n\nShared and Harness instructions\n\n---\n\ndo it'], [])
      await provider.runTurn(turnRequest({ binding: { nativeSessionId: 'sess_turn_1', cursor: 1, updatedAt: 'fixture' },
        customSystemPrompt: 'Updated Harness instructions' }))
      await provider.runTurn(turnRequest({ binding: { nativeSessionId: 'sess_turn_1', cursor: 2, updatedAt: 'fixture' } }))
      expect(server.written().filter(frame => frame.method === 'session/send').map(frame => frame.params)).toMatchObject([
        { content: 'Host instructions\n\n---\n\nShared and Harness instructions\n\n---\n\ndo it' },
        { content: 'Updated Harness instructions\n\n---\n\ndo it' },
        { content: 'do it' },
      ])
    } finally { await provider.dispose() }
  })

  it('sends the selected model and effort as the protocol modelSelection', async () => {
    const registryRoot = await mkdtemp(join(tmpdir(), 'dsh-federated-zcode-home-'))
    roots.push(registryRoot)
    const endpoint = join(registryRoot, 'v2', 'runtime', 'provider', 'darwin-arm64', '1.0.0', 'endpoint-x')
    await mkdir(endpoint, { recursive: true })
    await writeFile(join(endpoint, 'zcode-builtin.json'), JSON.stringify(REGISTRY))
    await writeFile(join(registryRoot, 'v2', 'provider_config.json'), JSON.stringify(PERSONAL_CONFIG))
    const server = scriptedAppServer({})
    const provider = providerWith(server.handle, { home: registryRoot })
    await provider.runTurn(turnRequest({ model: 'sub2api/glm-5.3', effort: 'high' }))
    const send = server.written().find(frame => frame.method === 'session/send')
    expect(send).toMatchObject({
      params: {
        content: 'do it',
        modelSelection: {
          providerId: '14b51cb1-e7c3-4170-bd79-cba0c21ab5e9',
          modelId: 'glm-5.3',
          options: { reasoningLevel: 'high' },
        },
      },
    })
    await provider.dispose()
  })

  it.each([true, false])('admits a newly configured API model on the same process (picker refresh: %s)', async refreshPicker => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-together-zcode-refresh-'))
    roots.push(home)
    const endpoint = join(home, 'v2', 'runtime', 'provider', 'darwin-arm64', '1.0.0', 'endpoint-x')
    await mkdir(endpoint, { recursive: true })
    await writeFile(join(endpoint, 'zcode-builtin.json'), JSON.stringify(REGISTRY))
    const personalPath = join(home, 'v2', 'provider_config.json')
    const personal = (personalModelIds: readonly string[]) => ({
      schemaVersion: 1,
      config: { providerConfigRules: { providerRules: [{
        providerId: 'new-provider',
        providerName: 'iBrain',
        config: { personalModelIds },
      }] } },
    })
    await writeFile(personalPath, JSON.stringify(personal([])))
    const refreshStarted = Promise.withResolvers<void>()
    const ack = Promise.withResolvers<void>()
    const server = scriptedAppServer({ registry: {
      initialModelIds: [],
      refresh: async () => {
        refreshStarted.resolve()
        await ack.promise
        const parsed: ReturnType<typeof personal> = JSON.parse(await readFile(personalPath, 'utf8'))
        return parsed.config.providerConfigRules.providerRules[0]!.config.personalModelIds
      },
    } })
    const spawn = vi.fn(() => server.handle)
    const provider = new ZcodeManagedProvider(
      { logger: { warn: () => {}, info: () => {} }, subprocess: { spawn } } as never,
      { models: [], env: {}, disposeGraceMs: 3000, binary: existingFile, dbPath: '/nonexistent/zcode-db.sqlite', home, codingPlanQuota: false },
    )
    try {
      expect(await provider.listModels()).toEqual([])
      expect(spawn).not.toHaveBeenCalled()
      const original = await provider.runTurn(turnRequest())
      await writeFile(personalPath, JSON.stringify(personal(['glm-5.3'])))
      const catalog = refreshPicker ? provider.listModels() : undefined
      const request = turnRequest({ binding: original.binding, model: 'ibrain/glm-5.3', effort: 'high' })
      const turn = provider.runTurn(request)
      await refreshStarted.promise
      expect(server.written().filter(frame => frame.method === 'session/send')).toHaveLength(1)
      ack.resolve()
      if (catalog !== undefined) {
        expect(await catalog).toMatchObject([{ id: 'ibrain/glm-5.3', providerId: 'new-provider' }])
      }
      expect((await turn).binding.nativeSessionId).toBe(original.binding.nativeSessionId)
      expect(await provider.listModels()).toMatchObject([{ id: 'ibrain/glm-5.3' }])
      expect(server.written().filter(frame => frame.method === 'session/send').at(-1)).toMatchObject({
        params: { modelSelection: { providerId: 'new-provider', modelId: 'glm-5.3', options: { reasoningLevel: 'high' } } },
      })
      expect(server.written().filter(frame => frame.method === 'provider/refreshRegistry')).toHaveLength(1)
      expect(spawn).toHaveBeenCalledTimes(1)
    } finally {
      ack.resolve()
      await provider.dispose()
    }
  })
})
/** Endpoint-registry fixture trimmed from a real installation, credentials removed. */
const REGISTRY = {
  schemaVersion: 1,
  config: {
    providerConfigRules: {
      providerRules: [
        {
          providerId: 'account:bigmodel-individual-coding-plan',
          providerName: 'BigModel Individual Coding Plan',
          config: { builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'] },
        },
        {
          providerId: 'account:bigmodel-individual-coding-plan',
          providerName: 'BigModel Team Coding Plan',
          config: { builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'] },
        },
        {
          providerId: 'account:bigmodel-start-plan',
          providerName: 'BigModel Start Plan',
          config: { builtinModelIds: ['GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo'] },
        },
        {
          providerId: 'account:zai-team-coding-plan',
          providerName: 'Z.AI Team Coding Plan',
          config: { builtinModelIds: ['GLM-5.3'] },
        },
      ],
    },
    modelConfigRules: {
      builtinProviderModelRules: [
        { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.3', config: { enabled: true } },
        { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.3-Flash', config: { enabled: true } },
        { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.2', config: { enabled: true } },
        { providerId: 'account:zai-team-coding-plan', modelId: 'GLM-5.3', config: { enabled: true } },
      ],
      providerSiteRules: [
        { modelMatch: 'glm-5\\.3$', baseUrlMatch: 'https://example\\.com/api', config: { optionSpecs: { reasoningLevel: { values: ['low', 'high', 'max'] } } } },
        { modelMatch: 'glm-5\\.3-flash', baseUrlMatch: 'https://example\\.com/api', config: { optionSpecs: { reasoningLevel: { values: ['low', 'high'] } } } },
        { modelMatch: 'deepseek-v4\\.1-flash', baseUrlMatch: 'https://example\\.com/api', config: { optionSpecs: { reasoningLevel: { values: ['low', 'medium', 'high'] } } } },
        { modelMatch: '.*', config: {} },
      ],
    },
  },
}

/** Personal provider fixture carrying a credential field the reader must ignore. */
const PERSONAL_CONFIG = {
  schemaVersion: 1,
  config: {
    providerConfigRules: {
      providerRules: [{
        providerId: '14b51cb1-e7c3-4170-bd79-cba0c21ab5e9',
        providerName: 'Sub2API',
        config: {
          access: { type: 'api-key', apiKey: 'not-a-real-secret' },
          api: { type: 'anthropic-messages', baseUrl: 'https://example.com/api/' },
          personalModelIds: ['glm-5.3-flash', 'deepseek-v4.1-flash', 'glm-5.3'],
          modelOrder: ['deepseek-v4.1-flash', 'glm-5.3', 'glm-5.3-flash'],
        },
      }],
    },
  },
}

describe('zcodePersonalProviders', () => {
  it('reduces personal providers to ordered model rows and never reads access fields', () => {
    const providers = zcodePersonalProviders(PERSONAL_CONFIG)
    expect(providers).toEqual([{
      providerId: '14b51cb1-e7c3-4170-bd79-cba0c21ab5e9',
      providerName: 'Sub2API',
      models: ['deepseek-v4.1-flash', 'glm-5.3', 'glm-5.3-flash'],
      apiType: 'anthropic-messages',
      baseUrl: 'https://example.com/api/',
    }])
    expect(JSON.stringify(providers)).not.toContain('not-a-real-secret')
  })

  const templateRegistry = {
    config: { providerConfigRules: { templateRules: [
      { templateId: 'bigmodel-api', config: {
        api: { type: 'anthropic-messages', baseUrl: 'https://example.com/anthropic' },
        builtinModelIds: ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash'],
      } },
      { templateId: 'untouched', config: { builtinModelIds: ['unconfigured-model'] } },
    ] } },
  }

  it('lists a configured API template with no personal model IDs under its actual provider ID', () => {
    const personal = zcodePersonalProviders({ config: { providerConfigRules: { providerRules: [
      { providerId: 'configured-provider', providerName: 'BigModel Coding Plan (API)', templateId: 'bigmodel-api',
        config: { personalModelIds: [], modelOrder: [] } },
      { providerId: 'disabled-provider', enabled: false, templateId: 'bigmodel-api', config: {} },
      { providerId: 'unresolved-provider', templateId: 'unknown-template', config: {} },
    ] } } }, templateRegistry)
    expect(personal).toEqual([{
      providerId: 'configured-provider',
      providerName: 'BigModel Coding Plan (API)',
      templateId: 'bigmodel-api',
      models: ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash'],
      apiType: 'anthropic-messages',
      baseUrl: 'https://example.com/anthropic',
    }])
    expect(zcodeModelsFromEndpointRegistry({ builtin: templateRegistry, personal }).map(({ name, providerId }) => [name, providerId])).toEqual([
      ['GLM-5.4', 'configured-provider'], ['GLM-5.3', 'configured-provider'], ['GLM-5.3-Flash', 'configured-provider'],
    ])
  })

  it('merges inherited and personal models in native order without reviving stale order entries', () => {
    const personal = zcodePersonalProviders({ config: { providerConfigRules: { providerRules: [
      { providerId: 'ordered-provider', templateId: 'bigmodel-api', config: {
        personalModelIds: ['extra', 'GLM-5.3', 'later'],
        modelOrder: ['extra', 'removed', 'GLM-5.3-Flash', 'extra'],
        api: { baseUrl: 'https://example.com/override' },
      } },
    ] } } }, templateRegistry)
    expect(personal).toEqual([{
      providerId: 'ordered-provider',
      templateId: 'bigmodel-api',
      models: ['GLM-5.4', 'GLM-5.3', 'extra', 'GLM-5.3-Flash', 'later'],
      apiType: 'anthropic-messages',
      baseUrl: 'https://example.com/override',
    }])
  })

  it('skips builtin account providers and empty declarations', () => {
    expect(zcodePersonalProviders({
      config: { providerConfigRules: { providerRules: [
        { providerId: 'account:bigmodel-individual-coding-plan', config: { personalModelIds: ['GLM-5.3'] } },
        { providerId: 'empty', providerName: 'Empty', config: {} },
      ] } },
    })).toEqual([])
    expect(zcodePersonalProviders(undefined)).toEqual([])
  })
})

describe('zcodeModelsFromEndpointRegistry', () => {
  it('lists personal provider rows with their reasoning levels and qualified ids', () => {
    const models = zcodeModelsFromEndpointRegistry({
      builtin: REGISTRY,
      personal: zcodePersonalProviders(PERSONAL_CONFIG),
    })
    expect(models).toEqual([
      {
        id: 'sub2api/deepseek-v4.1-flash',
        name: 'deepseek-v4.1-flash',
        description: 'Sub2API',
        providerId: '14b51cb1-e7c3-4170-bd79-cba0c21ab5e9',
        reasoningEfforts: [
          { id: 'low', name: 'low' },
          { id: 'medium', name: 'medium' },
          { id: 'high', name: 'high' },
        ],
      },
      {
        id: 'sub2api/glm-5.3',
        name: 'glm-5.3',
        description: 'Sub2API',
        providerId: '14b51cb1-e7c3-4170-bd79-cba0c21ab5e9',
        reasoningEfforts: [
          { id: 'low', name: 'low' },
          { id: 'high', name: 'high' },
          { id: 'max', name: 'max' },
        ],
      },
      {
        id: 'sub2api/glm-5.3-flash',
        name: 'glm-5.3-flash',
        description: 'Sub2API',
        providerId: '14b51cb1-e7c3-4170-bd79-cba0c21ab5e9',
        reasoningEfforts: [
          { id: 'low', name: 'low' },
          { id: 'high', name: 'high' },
        ],
      },
    ])
  })

  it('inherits GLM family levels when the endpoint rule only maps request options', () => {
    const models = zcodeModelsFromEndpointRegistry({
      builtin: { config: { modelConfigRules: {
        modelRules: [
          { modelMatch: '.*', config: { optionSpecs: { reasoningLevel: { values: ['disabled', 'enabled'] } } } },
          { modelMatch: '(?:.*/)?glm[^/]*', config: { optionSpecs: { reasoningLevel: { values: ['low', 'high', 'max'] } } } },
        ],
        modelApiRules: [
          { modelMatch: '.*', apiTypeMatch: 'openai-responses', config: { optionSpecs: { reasoningLevel: { values: ['medium'] } } } },
        ],
        providerSiteRules: [
          { modelMatch: '.*glm-.*', baseUrlMatch: 'https://example\\.com/api', config: { optionSpecs: { reasoningLevel: { map: '{}' } } } },
          { modelMatch: '.*glm-.*', baseUrlMatch: 'https://other\\.example/api', config: { optionSpecs: { reasoningLevel: { values: ['high'] } } } },
        ],
      } } },
      personal: [
        { providerId: 'dsh-plan-bigmodel-coding-plan', providerName: 'BigModel Coding Plan', models: ['GLM-5.4'], apiType: 'anthropic-messages', baseUrl: 'https://example.com/api/' },
        { providerId: 'other', models: ['GLM-5.4'], apiType: 'openai-responses', baseUrl: 'https://other.example/api' },
        { providerId: 'responses', models: ['GLM-5.4'], apiType: 'openai-responses' },
      ],
    })
    expect(models[0]).toMatchObject({
      id: 'bigmodel-coding-plan/GLM-5.4',
      reasoningEfforts: ['low', 'high', 'max'].map(id => ({ id, name: id })),
    })
    expect(models[1]?.reasoningEfforts).toEqual([{ id: 'high', name: 'high' }])
    expect(models[2]?.reasoningEfforts).toEqual([{ id: 'medium', name: 'medium' }])
  })

  it('never offers official plan models — the adapter cannot serve them', () => {
    // Official plan models ride the product's account-provider management,
    // which a third-party host cannot replicate; a selectable plan row would
    // fail at model creation. Only personal providers are offered.
    const models = zcodeModelsFromEndpointRegistry({ builtin: REGISTRY, personal: [] })
    expect(models).toEqual([])
    expect(JSON.stringify(models)).not.toContain('GLM-5.3')
  })
})

describe('zcodeToolDisplay', () => {
  it('presents native file, command, and web tools through the DSH cards', () => {
    expect(zcodeToolDisplay('Bash', { command: 'ls', timeout: 5000, unknown: 1 }))
      .toEqual({ name: 'bash', arguments: { command: 'ls' } })
    expect(zcodeToolDisplay('Write', { file_path: '/w/a', content: 'x' }))
      .toEqual({ name: 'write', arguments: { file_path: '/w/a', content: 'x' } })
    expect(zcodeToolDisplay('Edit', { file_path: '/w/a', old_string: 'x', new_string: 'y', replace_all: false }))
      .toEqual({ name: 'edit', arguments: { file_path: '/w/a', old_string: 'x', new_string: 'y', replace_all: false } })
    expect(zcodeToolDisplay('Read', { file_path: '/w/a', offset: 2, limit: 4 }))
      .toEqual({ name: 'read', arguments: { file_path: '/w/a', offset: 2, limit: 4 } })
    expect(zcodeToolDisplay('Glob', { pattern: '*.ts', path: '/w' }))
      .toEqual({ name: 'glob', arguments: { pattern: '*.ts', path: '/w' } })
    expect(zcodeToolDisplay('WebFetch', { url: 'https://example.com', prompt: 'summarize' }))
      .toEqual({ name: 'web_fetch', arguments: { url: 'https://example.com', prompt: 'summarize' } })
    expect(zcodeToolDisplay('WebSearch', { query: 'zcode' }))
      .toEqual({ name: 'web_search', arguments: { queries: ['zcode'] } })
    expect(zcodeToolDisplay('TodoWrite', { todos: [{ content: 'a', status: 'pending' }] }))
      .toEqual({ name: 'todo_write', arguments: { todos: [{ content: 'a', status: 'pending' }] } })
  })

  it('passes tools with no DSH card through unchanged', () => {
    const args = { server: 'search', q: 'x' }
    expect(zcodeToolDisplay('mcp__search__find', args)).toEqual({ name: 'mcp__search__find', arguments: args })
    expect(zcodeToolDisplay('automation_list', undefined)).toEqual({ name: 'automation_list', arguments: {} })
  })
})

describe('zcode app-server protocol reducers', () => {
  const seen: string[] = []
  const recorder: ZcodeAppServerEvents = {
    onDelta: (sessionId, text, messageId) => {
      seen.push(`delta:${sessionId}:${text}:${messageId ?? ''}`)
    },
    onReasoningDelta: (sessionId, text, messageId) => {
      seen.push(`reasoning:${sessionId}:${text}:${messageId ?? ''}`)
    },
    onToolInputStart: (sessionId, toolCallId, toolName) => {
      seen.push(`tool-input-start:${sessionId}:${toolCallId}:${toolName}`)
    },
    onToolInputDelta: (sessionId, toolCallId, delta) => {
      seen.push(`tool-input-delta:${sessionId}:${toolCallId}:${delta}`)
    },
    onToolCall: event => {
      seen.push(`tool-call:${event.sessionId}:${event.toolCallId}:${event.toolName}:${JSON.stringify(event.input)}`)
    },
    onToolResult: event => {
      seen.push(`tool-result:${event.sessionId}:${event.toolCallId}:${event.output}:${String(event.isError)}:${String(event.exitCode ?? '')}`)
    },
    onPermission: async request => {
      seen.push(`permission:${request.toolName}`)
      return { decision: 'deny' }
    },
    onUserInput: async () => undefined,
    onTurnCompleted: (sessionId, payload) => {
      seen.push(`completed:${sessionId}:${String(payload.response)}`)
    },
    onTurnFailed: (sessionId, payload) => {
      seen.push(`failed:${sessionId}:${String((payload.error as { message?: string }).message)}`)
    },
  }

  it('routes streamed deltas and turn completion by session', () => {
    seen.length = 0
    applySessionEvent(recorder, {
      sessionId: 'sess_a',
      type: 'model.streaming',
      payload: { kind: 'text_delta', delta: 'he', assistantMessageId: 'msg_1' },
    })
    applySessionEvent(recorder, {
      sessionId: 'sess_a',
      type: 'model.streaming',
      payload: { kind: 'reasoning_delta', delta: 'quiet', assistantMessageId: 'msg_1' },
    })
    applySessionEvent(recorder, {
      sessionId: 'sess_b',
      type: 'turn.completed',
      payload: { response: 'done', resultType: 'success' },
    })
    expect(seen).toEqual([
      'delta:sess_a:he:msg_1',
      'reasoning:sess_a:quiet:msg_1',
      'completed:sess_b:done',
    ])
  })

  it('reports a streamed tool call and its settled result with the product own facts', () => {
    seen.length = 0
    applySessionEvent(recorder, {
      sessionId: 'sess_a',
      type: 'model.streaming',
      payload: {
        kind: 'tool_call',
        toolCallId: 'call_1',
        toolName: 'Bash',
        input: { command: 'ls' },
        assistantMessageId: 'msg_1',
      },
    })
    // The scheduled row alone names no input; it re-reports the same call.
    applySessionEvent(recorder, {
      sessionId: 'sess_a',
      type: 'tool.updated',
      payload: { kind: 'scheduled', toolCallId: 'call_1', toolName: 'Bash' },
    })
    applySessionEvent(recorder, {
      sessionId: 'sess_a',
      type: 'tool.updated',
      payload: {
        kind: 'result',
        toolCallId: 'call_1',
        result: {
          success: true,
          content: 'listed',
          perf: { totalMs: 12, detail: { kind: 'command', command: { exitCode: 0 } } },
        },
      },
    })
    applySessionEvent(recorder, {
      sessionId: 'sess_a',
      type: 'tool.updated',
      payload: {
        kind: 'error',
        toolCallId: 'call_2',
        error: { type: 'tool_execution_failed', message: 'not found' },
      },
    })
    expect(seen).toEqual([
      'tool-call:sess_a:call_1:Bash:{"command":"ls"}',
      'tool-call:sess_a:call_1:Bash:{}',
      'tool-result:sess_a:call_1:listed:false:0',
      'tool-result:sess_a:call_2:not found:true:',
    ])
  })

  it('streams a call\'s argument fragments as they arrive', () => {
    seen.length = 0
    applySessionEvent(recorder, {
      sessionId: 'sess_a',
      type: 'model.streaming',
      payload: { kind: 'tool_input_start', toolCallId: 'call_7', toolName: 'Edit', assistantMessageId: 'msg_1' },
    })
    applySessionEvent(recorder, {
      sessionId: 'sess_a',
      type: 'model.streaming',
      payload: { kind: 'tool_input_delta', toolCallId: 'call_7', delta: '{"file_path"', assistantMessageId: 'msg_1' },
    })
    applySessionEvent(recorder, {
      sessionId: 'sess_a',
      type: 'model.streaming',
      payload: { kind: 'tool_input_delta', toolCallId: 'call_7', delta: ':"/w/a"}', assistantMessageId: 'msg_1' },
    })
    // The end marker carries no fragment of its own.
    applySessionEvent(recorder, {
      sessionId: 'sess_a',
      type: 'model.streaming',
      payload: { kind: 'tool_input_end', toolCallId: 'call_7', assistantMessageId: 'msg_1' },
    })
    expect(seen).toEqual([
      'tool-input-start:sess_a:call_7:Edit',
      'tool-input-delta:sess_a:call_7:{"file_path"',
      'tool-input-delta:sess_a:call_7::"/w/a"}',
    ])
  })

  it('carries a failed turn to its own callback instead of a completion', () => {
    seen.length = 0
    applySessionEvent(recorder, {
      sessionId: 'sess_a',
      type: 'turn.failed',
      payload: { error: { type: 'unknown_error', message: 'model unreachable' }, turnPhase: 'model_creation' },
    })
    expect(seen).toEqual(['failed:sess_a:model unreachable'])
  })

})

describe('writeZcodeWorkspaceMcp', () => {
  it('creates the workspace .zcode/config.json with the remote server, idempotently', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'zcode-mcp-'))
    try {
      await writeZcodeWorkspaceMcp(cwd, { command: '/usr/bin/node', args: ['/srv/mcp-server.js', cwd] })
      const first: unknown = JSON.parse(await readFile(join(cwd, '.zcode', 'config.json'), 'utf8'))
      expect(first).toEqual({
        mcp: { servers: { 'dsh-remote-ssh': { type: 'stdio', command: '/usr/bin/node', args: ['/srv/mcp-server.js', cwd] } } },
      })
      await writeZcodeWorkspaceMcp(cwd, { command: '/usr/bin/node', args: ['/srv/mcp-server.js', cwd] })
      const second: unknown = JSON.parse(await readFile(join(cwd, '.zcode', 'config.json'), 'utf8'))
      expect(second).toEqual(first)
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('writes launch environment entries for an Electron-hosted MCP server', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'zcode-mcp-'))
    try {
      await writeZcodeWorkspaceMcp(cwd, {
        command: '/Applications/DSH Desktop Beta Helper',
        args: ['/srv/mcp-server.js', cwd],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      })
      const document = JSON.parse(await readFile(join(cwd, '.zcode', 'config.json'), 'utf8')) as {
        mcp: { servers: Record<string, { env?: Record<string, string> }> }
      }
      expect(document.mcp.servers['dsh-remote-ssh']?.env).toEqual({ ELECTRON_RUN_AS_NODE: '1' })
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('merges into an existing document and carries a same-scope .agents/mcp.json forward', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'zcode-mcp-'))
    try {
      await mkdir(join(cwd, '.zcode'))
      await writeFile(join(cwd, '.zcode', 'config.json'), JSON.stringify({
        ui: { locale: 'zh-CN' },
        mcp: { servers: { existing: { type: 'stdio', command: 'npx', args: ['-y', 'srv'] } } },
      }))
      await mkdir(join(cwd, '.agents'))
      await writeFile(join(cwd, '.agents', 'mcp.json'), JSON.stringify({
        mcpServers: { legacy: { command: 'node', args: ['legacy.js'] } },
      }))
      // The existing .zcode document already holds a server, so the fallback
      // file stays where it was and only the remote entry is added.
      await writeZcodeWorkspaceMcp(cwd, { command: 'node', args: ['mcp.js', cwd] })
      const merged = JSON.parse(await readFile(join(cwd, '.zcode', 'config.json'), 'utf8')) as {
        ui: unknown
        mcp: { servers: Record<string, unknown> }
      }
      expect(Object.keys(merged.mcp.servers).sort()).toEqual(['dsh-remote-ssh', 'existing'])
      expect(merged.ui).toEqual({ locale: 'zh-CN' })
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('carries a same-scope .agents/mcp.json forward when creating the .zcode document', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'zcode-mcp-'))
    try {
      await mkdir(join(cwd, '.agents'))
      await writeFile(join(cwd, '.agents', 'mcp.json'), JSON.stringify({
        mcpServers: { legacy: { command: 'node', args: ['legacy.js'] } },
      }))
      await writeZcodeWorkspaceMcp(cwd, { command: 'node', args: ['mcp.js', cwd] })
      const merged = JSON.parse(await readFile(join(cwd, '.zcode', 'config.json'), 'utf8')) as {
        mcp: { servers: Record<string, unknown> }
      }
      expect(Object.keys(merged.mcp.servers).sort()).toEqual(['dsh-remote-ssh', 'legacy'])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

it.each([true, false])('limits a fresh ZCode Router session to its own MCP tools and closes it after send (tools: %s)', async withTool => {
  const server = scriptedAppServer({})
  const provider = providerWith(server.handle)
  const endpoint = { name: 'orbit', url: 'http://127.0.0.1:9999/mcp', headers: [{ name: 'Authorization', value: 'Bearer test' }] }
  try {
    const request = turnRequest({ agent: undefined, unifiedPrompt: 'Orbit only', allowSubagents: false,
      permission: permission({ sandbox: 'read-only', approval: 'never', autoApprove: false, network: false }),
      orbit: { tools: withTool ? [{ name: 'find', description: 'find', parameters: { type: 'object' } }] : [], execute: vi.fn(), ...(withTool && { endpoint }) } })
    await expect(provider.runTurn(request)).resolves.toMatchObject({ status: 'completed' })
    const params = (name: string) => server.written().find(f => f.method === name)?.params
    expect(params('session/create')).toMatchObject({ titleGenerationEnabled: false, persistence: 'deferred',
      toolAllowlist: [withTool ? 'mcp__orbit__find' : 'mcp__orbit__no_tools'] })
    if (withTool) expect(params('session/create')).toMatchObject({ mcpServers: [{ ...endpoint, type: 'http', isolation: 'session' }] })
    else expect(params('session/create')).not.toHaveProperty('mcpServers')
    expect(params('session/send')).toMatchObject({ content: expect.stringContaining('Orbit only') })
    expect(params('session/close')).toEqual({ sessionId: 'sess_turn_1' })
    expect(params('session/resume')).toBeUndefined()
    await expect(provider.runTurn({ ...request, binding: { nativeSessionId: 'other', updatedAt: '2026-12-20' } })).rejects.toThrow('isolated')
    expect(server.written().filter(f => f.method === 'session/close')).toHaveLength(1)
  } finally { await provider.dispose() }
})

it('marks dsh_federated alwaysLoad and waits for .mcp-ready.json before Turn 1 session/send', async () => {
  const handoffDir = await mkdtemp(join(tmpdir(), 'zcode-mcp-ready-'))
  let sendAt = 0
  let readyAt = 0
  const server = scriptedAppServer({
    onRequest(method) {
      if (method === 'session/create') {
        setTimeout(() => {
          readyAt = Date.now()
          void writeFile(join(handoffDir, '.mcp-ready.json'), JSON.stringify({ sessionId: 's', turnId: 't', ts: readyAt }), 'utf8')
        }, 80)
      }
      if (method === 'session/send') sendAt = Date.now()
    },
  })
  const provider = providerWith(server.handle)
  try {
    await expect(provider.runTurn(turnRequest({
      federatedMcp: { command: 'node', args: ['federated-mcp.js', '--handoff', handoffDir, '--session', 's'], env: {} },
    }))).resolves.toMatchObject({ status: 'completed' })
    const created = server.written().find(f => f.method === 'session/create')?.params as { mcpServers?: Array<Record<string, unknown>> }
    expect(created.mcpServers).toEqual([expect.objectContaining({
      name: 'dsh',
      isolation: 'session',
      alwaysLoad: true,
    })])
    expect(readyAt).toBeGreaterThan(0)
    expect(sendAt).toBeGreaterThanOrEqual(readyAt)
  } finally {
    await provider.dispose()
    await rm(handoffDir, { recursive: true, force: true })
  }
})
