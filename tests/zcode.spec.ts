import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  attachTurnUsage,
  parseZcodeTurnResult,
  timelineHasText,
  zcodeFallbackEvent,
  zcodeTimelineEvents,
  type HarnessEvent,
  type ZcodeTimelineRow,
} from '../src/providers/zcode-protocol.ts'
import { probeZcodeBinary } from '../src/providers/zcode.ts'
import { parseFederatedState } from '../src/state.ts'
import { zcodePermissionModeFor, type HarnessPermission } from '../src/permissions.ts'

function permission(overrides: Partial<HarnessPermission> = {}): HarnessPermission {
  return { sandbox: 'workspace-write', approval: 'ask', network: false, autoApprove: false, ...overrides }
}

describe('zcodePermissionModeFor', () => {
  it('plans in plan mode regardless of the sandbox', () => {
    expect(zcodePermissionModeFor(permission({ sandbox: 'danger-full-access' }), 'plan')).toBe('plan')
  })

  it('runs fail-closed while the DSH knobs would ask', () => {
    expect(zcodePermissionModeFor(permission(), 'default')).toBe('build')
    expect(zcodePermissionModeFor(permission({ sandbox: 'read-only' }), 'default')).toBe('build')
  })

  it('lets the workspace edit once the Session answers approvals itself', () => {
    expect(zcodePermissionModeFor(permission({ approval: 'never' }), 'default')).toBe('edit')
    expect(zcodePermissionModeFor(permission({ autoApprove: true }), 'default')).toBe('edit')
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
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadTokens: 4 },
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
      { type: 'tool-started', id: 'call_1', name: 'Write', arguments: { file_path: '/w/a' } },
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
      { type: 'tool-started', id: 'call_9', name: 'Bash', arguments: {} },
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

describe('probeZcodeBinary', () => {
  it('fails loud on an explicitly configured core that does not exist', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-federated-zcode-'))
    roots.push(root)
    expect(() => probeZcodeBinary({ binary: join(root, 'missing.cjs') }, {}, []))
      .toThrow(/zcode\.binary/u)
  })

  it('returns the configured core, then the environment, then a probe', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-federated-zcode-'))
    roots.push(root)
    const configured = join(root, 'configured.cjs')
    const inherited = join(root, 'inherited.cjs')
    const bundled = join(root, 'bundled.cjs')
    for (const path of [configured, inherited, bundled]) await writeFile(path, '')
    expect(probeZcodeBinary({ binary: configured }, { GLM_BINARY_PATH: inherited }, [bundled]))
      .toBe(configured)
    expect(probeZcodeBinary({}, { GLM_BINARY_PATH: inherited }, [bundled])).toBe(inherited)
    expect(probeZcodeBinary({}, {}, [bundled])).toBe(bundled)
  })

  it('reports an absent product without throwing', () => {
    expect(probeZcodeBinary({}, {}, [])).toBeUndefined()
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
    }, 'sess-dsh')).toThrow(/invalid ZCode binding/u)
  })
})
