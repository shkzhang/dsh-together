import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { ToolCallId, createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AutoApproveReviewer, AutoApproveSettingsStore, DEFAULT_SYSTEM_PROMPT,
  parseAutoApproveSettings, parseAutoApproveVerdict, reviewEvidence, reviewSubjectAction,
  type AutoApproveReview, type AutoApproveSettings,
} from '../src/auto-approve.ts'
import { bridgeReadRule } from '../src/readonly-approval.ts'
import { testSession } from './harness.ts'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** Minimal host face the reviewer reads: the LLM route and a logger. */
function host(llm?: unknown): Context {
  return {
    get: (name: string) => (name === 'llm' ? llm : undefined),
    logger: { warn: () => {}, debug: () => {}, info: () => {} },
  } as unknown as Context
}

function streamingLlm(text: string) {
  return {
    stream: () => (async function* () {
      yield { type: 'text-delta', text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }
}

/** One person message, the shape the loop logs for the user's own input. */
function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** One settled assistant message, logged the way a turn commits one. */
function assistant(session: ReturnType<typeof testSession>, text: string): void {
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text }],
      source: { provider: 'federated/codex', model: 'gpt-test' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
}

/** One already-recorded review, so prior verdicts have a shape to reuse. */
function priorReview(overrides: Partial<AutoApproveReview> = {}): AutoApproveReview {
  return {
    id: 'prior',
    sessionId: 'review-evidence',
    toolName: 'bash',
    status: 'denied',
    source: 'model',
    rationale: 'removes files outside the build directory',
    startedAt: 1,
    settledAt: 2,
    ...overrides,
  }
}

function settingsStore(overrides: Partial<AutoApproveSettings> = {}): AutoApproveSettingsStore {
  const settings = { ...parseAutoApproveSettings({}), ...overrides }
  return { read: async () => settings, save: async value => parseAutoApproveSettings(value) } as unknown as AutoApproveSettingsStore
}

function reviewerFor(
  store: AutoApproveSettingsStore,
  options: { readonly llm?: unknown; readonly preset?: string; readonly audit?: (record: unknown) => void } = {},
): AutoApproveReviewer {
  return new AutoApproveReviewer(host(options.llm), store, {
    autoApprovePresets: ['auto-approve'],
    permissionDefaults: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
    presets: () => ({ current: () => options.preset ?? 'auto-approve' }),
    ...(options.audit === undefined ? {} : { audit: options.audit }),
    now: () => 1_700_000_000_000,
  })
}

describe('parseAutoApproveSettings', () => {
  it('fills every missing field from the documented defaults', () => {
    expect(parseAutoApproveSettings({})).toEqual({
      enabled: true,
      network: false,
      provider: 'sub2api',
      model: 'gpt-5.6-luna',
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      allowList: [],
      allowedDshTools: ['dsh_notes_read', 'dsh_context_read', 'skill'],
      denyList: [],
      timeoutMs: 20_000,
      onError: 'ask',
      maxTokens: 512,
    })
  })

  it('respects explicit selections including empty or malformed lists', () => {
    for (const value of [[], null, 'skill']) expect(parseAutoApproveSettings({ allowedDshTools: value }).allowedDshTools).toEqual([])
    expect(parseAutoApproveSettings({ allowedDshTools: ['custom'] }).allowedDshTools).toEqual(['custom'])
  })

  it('seeds absent files and legacy objects but not corrupt documents or saved revocations', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'approval-readers-'))
    roots.push(directory)
    const path = join(directory, 'settings.json')
    const readIds = async () => (await new AutoApproveSettingsStore(path).read()).allowedDshTools
    expect(await readIds()).toContain('skill')
    await writeFile(path, '{"denyList":["private"]}')
    expect(await readIds()).toContain('dsh_context_read')
    for (const body of ['{', 'null', '[]', '{"allowedDshTools":[]}']) {
      await writeFile(path, body)
      expect(await readIds()).toEqual([])
    }
  })

  it('keeps supplied lists and drops blank entries', () => {
    const parsed = parseAutoApproveSettings({
      model: '  gpt-5.6-luna  ',
      allowList: ['npm test', '  ', 7],
      denyList: ['rm -rf'],
      timeoutMs: -5,
    })
    expect(parsed.model).toBe('gpt-5.6-luna')
    expect(parsed.allowList).toEqual(['npm test'])
    expect(parsed.denyList).toEqual(['rm -rf'])
    expect(parsed.timeoutMs).toBe(20_000)
  })
})

describe('parseAutoApproveVerdict', () => {
  it('reads the JSON object a review returns', () => {
    expect(parseAutoApproveVerdict('{"decision":"deny","risk":"high","reason":"deletes the home directory"}'))
      .toEqual({ decision: 'deny', risk: 'high', reason: 'deletes the home directory' })
  })

  it('reads JSON wrapped in prose and a bare decision word', () => {
    expect(parseAutoApproveVerdict('Sure:\n{"decision":"allow"}\n')).toEqual({ decision: 'allow' })
    expect(parseAutoApproveVerdict('DENY')).toEqual({ decision: 'deny' })
  })

  it('refuses to read an unusable answer as a decision', () => {
    expect(parseAutoApproveVerdict('I am not sure about this one.')).toBeUndefined()
    expect(parseAutoApproveVerdict('')).toBeUndefined()
  })
})

describe('reviewSubjectAction', () => {
  it('recovers the attempted command from the Session tool call', () => {
    const session = testSession('/tmp/federated-review', 'review-action')
    session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: ToolCallId('call-1'),
      name: 'bash',
      arguments: '{\n  "command": "rm -rf build"\n}',
    })

    expect(reviewSubjectAction(session, 'call-1')).toContain('rm -rf build')
    expect(reviewSubjectAction(session, 'call-2')).toBeUndefined()
  })
})

describe('reviewEvidence', () => {
  it('collects the conversation and this Session earlier verdicts, oldest first', () => {
    const session = testSession('/tmp/federated-review', 'review-evidence')
    session.append('user/message', user('请清理构建产物'), { surfaceOp: 'append' })
    assistant(session, '先确认构建目录')

    expect(reviewEvidence(session, [priorReview()])).toEqual([
      'user: 请清理构建产物',
      'assistant: 先确认构建目录',
      'previous review: denied bash \u2014 removes files outside the build directory',
    ])
  })

  it('bounds one long message so a pasted document cannot crowd out the decision', () => {
    const session = testSession('/tmp/federated-review', 'review-evidence-clip')
    session.append('user/message', user('y'.repeat(450)), { surfaceOp: 'append' })

    expect(reviewEvidence(session, [])).toEqual([`user: ${'y'.repeat(400)}\u2026`])
  })

  it('keeps the newest messages and the newest settled verdicts', () => {
    const session = testSession('/tmp/federated-review', 'review-evidence-window')
    for (let index = 0; index < 15; index += 1) assistant(session, `answer ${String(index)}`)
    const prior = Array.from({ length: 6 }, (_, index) => priorReview({
      id: `p${String(index)}`,
      rationale: `reason ${String(index)}`,
    }))
    prior.push(priorReview({ id: 'pending', status: 'reviewing' }))

    const evidence = reviewEvidence(session, prior)
    expect(evidence.slice(0, 2)).toEqual(['assistant: answer 3', 'assistant: answer 4'])
    expect(evidence).toHaveLength(16)
    expect(evidence.slice(-4)).toEqual([
      'previous review: denied bash \u2014 reason 2',
      'previous review: denied bash \u2014 reason 3',
      'previous review: denied bash \u2014 reason 4',
      'previous review: denied bash \u2014 reason 5',
    ])
  })
})

describe('AutoApproveReviewer', () => {
  it('reviews the arguments a gate passes before the call reaches the log', async () => {
    const questions: string[] = []
    const audit: unknown[] = []
    const llm = {
      stream: (ask: { messages: readonly { content: readonly { text?: string }[] }[] }) => (async function* () {
        questions.push(ask.messages[0]?.content[0]?.text ?? '')
        yield { type: 'text-delta', text: '{"decision":"allow","risk":"low","reason":"reads a public page"}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })(),
    }
    const reviewer = reviewerFor(settingsStore({}), { llm, audit: record => { audit.push(record) } })
    const session = testSession('/tmp/federated-review', 'review-gate-action')
    session.append('user/message', user('请用 web_fetch 抓取 https://example.com'), { surfaceOp: 'append' })

    await expect(reviewer.authorize({
      session,
      toolName: 'web_fetch',
      callId: 'gate-call-1',
      action: '{"url":"https://example.com"}',
      reason: 'a gated web_fetch call is about to run',
    })).resolves.toEqual({ decision: 'allow', reason: 'reads a public page' })

    // The reviewer decides on the URL itself, not on a placeholder.
    expect(questions[0]).toContain('{"url":"https://example.com"}')
    // And it weighs the user's own request, which is what authorizes the call.
    expect(questions[0]).toContain('user: 请用 web_fetch 抓取 https://example.com')
    expect(audit.at(-1)).toMatchObject({
      toolName: 'web_fetch',
      callId: 'gate-call-1',
      action: '{"url":"https://example.com"}',
      status: 'approved',
    })
    expect(reviewer.listByCall('gate-call-1')).toMatchObject([{ status: 'approved' }])
  })

  it('defaults to identified DSH knowledge reads, not writes or names mentioned by other tools', async () => {
    const session = testSession('/tmp/federated-review', 'reader-defaults')
    const llm = streamingLlm('{"decision":"deny","reason":"not a default reader"}')
    const reviewer = reviewerFor(settingsStore(), { llm })
    for (const [wire, id] of [['dsh_notes_read', 'dsh_notes_read'], ['dsh_context_read', 'dsh_context_read'], ['dsh_skill_read', 'skill']]) {
      const fields = bridgeReadRule('dsh-federated', `mcp__dsh-federated__${wire}`)
      expect(fields).toEqual({ bridgeRead: id })
      expect(await reviewer.decide({ session, toolName: 'codex.mcpToolCall', ...fields })).toBe('allow')
      expect(await reviewer.decide({ session, toolName: id!, dshTool: true })).toBe('allow')
      for (const name of [wire, `mcp__other__${wire}`, `mcp__dsh-federated__${wire}_extra`, 'mcp__dsh-federated__dsh_notes_write']) {
        expect(await reviewer.decide({ session, toolName: name!, action: wire, ...bridgeReadRule('dsh-federated', name) })).toBe('deny')
      }
    }
    for (const overrides of [{ allowedDshTools: [] }, { denyList: ['dsh_skill_read'] }]) {
      expect(await reviewerFor(settingsStore(overrides), { llm }).decide({ session, toolName: 'codex.mcpToolCall', bridgeRead: 'skill' })).toBe('deny')
    }
  })

  it('allows only the selected DSH id, after deny rules and independently of text rules', async () => {
    const id = 'mcp__docs__read'
    const reviewer = reviewerFor(settingsStore({ allowedDshTools: [id], denyList: ['private'], allowList: ['legacy-token'] }),
      { llm: streamingLlm('{"decision":"deny","reason":"not authorized"}') })
    const session = testSession('/tmp/federated-review', 'review-exact-tool')
    const decide = (toolName: string, action: string, dshTool: boolean) => reviewer.decide({ session, toolName, action, dshTool })
    expect(await decide(id, '', true)).toBe('allow')
    expect(await decide(id, 'private', true)).toBe('deny')
    expect(await decide('mcp__other__read', id, true)).toBe('deny')
    expect(await decide(id.toUpperCase(), '', true)).toBe('deny')
    expect(await decide(id, '', false)).toBe('deny')
    expect(await decide('unrelated', 'legacy-token', false)).toBe('allow')
  })

  it('answers from the deny list before any model call', async () => {
    const llm = { stream: vi.fn() }
    const reviewer = reviewerFor(settingsStore({ denyList: ['rm -rf'] }), { llm })
    const session = testSession('/tmp/federated-review', 'review-deny')
    session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: ToolCallId('call-1'),
      name: 'bash',
      arguments: '{\n  "command": "rm -rf build"\n}',
    })

    await expect(reviewer.decide({ session, toolName: 'bash', callId: 'call-1' })).resolves.toBe('deny')
    expect(llm.stream).not.toHaveBeenCalled()
    expect(reviewer.list(String(session.id))).toMatchObject([
      { status: 'denied', source: 'list', rationale: 'deny list matched "rm -rf"' },
    ])
  })

  it('records the model verdict with its rationale', async () => {
    const reviewer = reviewerFor(
      settingsStore({}),
      { llm: streamingLlm('{"decision":"allow","risk":"low","reason":"writes inside the workspace"}') },
    )
    const session = testSession('/tmp/federated-review', 'review-model')

    await expect(reviewer.decide({ session, toolName: 'bash' })).resolves.toBe('allow')
    expect(reviewer.list(String(session.id))).toMatchObject([
      { status: 'approved', source: 'model', model: 'gpt-5.6-luna', rationale: 'writes inside the workspace', risk: 'low' },
    ])
  })

  it.each([undefined, '自定义审查提示词'])('sends the resolved reviewer prompt (%s)', async systemPrompt => {
    const stream = vi.fn(streamingLlm('{"decision":"deny","risk":"high","reason":"凭据会外发"}').stream)
    const settings = parseAutoApproveSettings({ systemPrompt })
    const reviewer = reviewerFor(settingsStore(settings), { llm: { stream } })
    await expect(reviewer.decide({ session: testSession('/tmp/federated-review', 'review-prompt'), toolName: 'bash' })).resolves.toBe('deny')
    const expected = systemPrompt ?? DEFAULT_SYSTEM_PROMPT
    expect(stream).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ system: expected }))
    if (systemPrompt === undefined) {
      expect(expected).toContain('.env')
      expect(expected.match(/"decision":"deny"/g)).toHaveLength(2)
      expect(expected).toContain('"decision":"allow"')
    }
  })

  it('delegates to the user and records the escalation when the reviewer fails', async () => {
    const audit: unknown[] = []
    const reviewer = reviewerFor(settingsStore({}), { audit: record => { audit.push(record) } })
    const session = testSession('/tmp/federated-review', 'review-escalate')

    await expect(reviewer.decide({ session, toolName: 'bash' })).resolves.toBeUndefined()
    expect(reviewer.list(String(session.id))).toMatchObject([{ status: 'escalated', source: 'human' }])
    expect(audit).toHaveLength(2)
  })

  it('stands down outside a preset that names the reviewer', async () => {
    const reviewer = reviewerFor(settingsStore({}), { llm: streamingLlm('{"decision":"allow"}'), preset: 'workspace-write' })
    const session = testSession('/tmp/federated-review', 'review-other-preset')

    await expect(reviewer.decide({ session, toolName: 'bash' })).resolves.toBeUndefined()
    expect(reviewer.list(String(session.id))).toEqual([])
  })

  it('finds a review that ran before this process started', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-federated-audit-'))
    roots.push(directory)
    const auditPath = join(directory, 'auto-approve-audit.jsonl')
    const record = {
      id: 'review-1',
      sessionId: 'session-audit',
      toolName: 'bash',
      callId: 'native-call-1',
      action: '{"command":"echo hi > ~/outside.txt"}',
      status: 'denied',
      source: 'model',
      rationale: 'writes outside the workspace',
      model: 'gpt-5.6-luna',
      startedAt: 1,
      settledAt: 2,
    }
    await writeFile(auditPath, `${JSON.stringify(record)}\n`, 'utf8')

    const reviewer = new AutoApproveReviewer(host(), settingsStore({}), {
      autoApprovePresets: ['auto-approve'],
      permissionDefaults: () => ({}),
      presets: () => undefined,
    }, auditPath)

    expect(reviewer.listByCall('native-call-1')).toMatchObject([{ status: 'denied', rationale: 'writes outside the workspace' }])
    expect(reviewer.listByAction(record.action)).toMatchObject([{ id: 'review-1' }])
  })
})


describe('approval service failure policy', () => {
  it.each(['allow', 'deny', 'ask'] as const)('preserves the service error when configured to %s', async onError => {
    const session = testSession('/tmp/federated-review', 'failure-policy')
    const reviewer = reviewerFor(settingsStore({ onError }), {
      llm: { stream: async function* () { throw new Error('review endpoint unavailable: 503') } },
    })
    expect(await reviewer.authorize({ session, toolName: 'bash' })).toEqual({
      decision: onError, reason: 'Auto-approval service error: review endpoint unavailable: 503',
    })
    expect(reviewer.list(String(session.id))[0]?.rationale).toContain('503')
  })

  it('keeps a model denial separate from the allow-on-error policy', async () => {
    const reviewer = reviewerFor(settingsStore({ onError: 'allow' }), {
      llm: streamingLlm('{"decision":"deny","reason":"unrelated deletion"}'),
    })
    expect(await reviewer.authorize({ session: testSession('/tmp/federated-review', 'deny'), toolName: 'bash' }))
      .toEqual({ decision: 'deny', reason: 'unrelated deletion' })
  })

  it('does not treat a reasoning decision as the final answer', async () => {
    const reviewer = reviewerFor(settingsStore({ onError: 'deny' }), {
      llm: { stream: async function* () {
        yield { type: 'reasoning-delta', text: '{"decision":"allow"}' }
        yield { type: 'text-delta', text: 'No valid result' }
      } },
    })
    expect(await reviewer.authorize({ session: testSession('/tmp/federated-review', 'reasoning'), toolName: 'bash' }))
      .toMatchObject({ decision: 'deny', reason: expect.stringContaining('no usable decision') })
    expect(parseAutoApproveVerdict('I cannot allow this')).toBeUndefined()
  })

  it('never grants a withdrawn action under allow-on-error', async () => {
    const controller = new AbortController()
    const reviewer = reviewerFor(settingsStore({ onError: 'allow' }), {
      llm: { stream: async function* () {
        controller.abort(new Error('user cancelled'))
        throw new Error('aborted')
      } },
    })
    await expect(reviewer.authorize({ session: testSession('/tmp/federated-review', 'cancel'), toolName: 'bash', signal: controller.signal }))
      .rejects.toThrow('user cancelled')
  })

  it('keeps concurrent decisions paired with their own reason', async () => {
    const releases: (() => void)[] = []
    let number = 0
    const reviewer = reviewerFor(settingsStore(), { llm: { stream: async function* () {
      const id = ++number
      await new Promise<void>(resolve => releases.push(resolve))
      yield { type: 'text-delta', text: JSON.stringify({ decision: 'deny', reason: `reason ${id}` }) }
    } } })
    const session = testSession('/tmp/federated-review', 'parallel')
    const first = reviewer.authorize({ session, toolName: 'first' })
    const second = reviewer.authorize({ session, toolName: 'second' })
    await vi.waitFor(() => expect(releases).toHaveLength(2))
    releases[1]!()
    expect(await second).toMatchObject({ reason: 'reason 2' })
    releases[0]!()
    expect(await first).toMatchObject({ reason: 'reason 1' })
  })
})
