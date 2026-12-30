import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { AnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import LlmRuntime, { LlmAdapter, LlmError, ProviderRequestId, ToolCallId, createAssistantMessage, createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { DeepSeekAdapter, resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  APPROVAL_SYSTEM_PROMPT_EN, APPROVAL_SYSTEM_PROMPT_ZH,
  AutoApproveReviewer, AutoApproveSettingsStore, DEFAULT_SYSTEM_PROMPT, autoApproveAuditSink,
  parseAppleLanguagesOutput, parseAutoApproveSettings, parseAutoApproveVerdict,
  resolveApprovalLocale, reviewEvidence, reviewSubjectAction,
  type AutoApproveReview, type AutoApproveSettings,
} from '../src/auto-approve.ts'
import { ApprovalHistory } from '../src/auto-approve-history.ts'
import { bridgeReadRule } from '../src/readonly-approval.ts'
import { testSession } from './harness.ts'

const roots: string[] = []
const readers: AutoApproveReviewer[] = []

afterEach(async () => {
  await Promise.all(readers.splice(0).map(reader => reader.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** Minimal host face the reviewer reads: the LLM route, its adapter-change event, and a logger. */
function host(llm?: unknown): Context {
  return {
    get: (name: string) => (name === 'llm' ? llm : undefined),
    on: () => () => {},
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
  const settings = { ...parseAutoApproveSettings({ provider: 'deepseek', model: 'deepseek-v4.1-flash' }), ...overrides }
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

describe('approval audit history', () => {
  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'together-history-'))
    roots.push(root)
    const path = join(root, 'audit.jsonl')
    const audit = autoApproveAuditSink(path)
    const stream = vi.fn(streamingLlm('{"decision":"deny","reason":"blocked"}').stream)
    function open() {
      const reviewer = new AutoApproveReviewer(host({ stream }), settingsStore({ denyList: ['blocked-tool'] }), {
        autoApprovePresets: ['auto-approve'],
        permissionDefaults: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
        presets: () => ({ current: () => 'auto-approve' }),
        reviewCacheSessions: 1,
        now: () => Date.UTC(2026, 11, 13),
        audit,
      }, path)
      readers.push(reviewer)
      return reviewer
    }
    return { path, audit, open, stream }
  }

  it('preserves byte offsets, incomplete appends and final verdicts across restarts', async () => {
    const { path, open } = await fixture()
    const line = JSON.stringify(priorReview({ callId: 'one', action: '中文'.repeat(48000) }))
    const later = JSON.stringify(priorReview({ id: 'next', callId: 'two', startedAt: 2 }))
    await writeFile(path, `not json\n${line}\n${JSON.stringify(priorReview({ callId: 'one', status: 'reviewing' }))}\n${later.slice(0, 30)}`)
    const first = open()
    expect(await first.listByCall('one')).toMatchObject([{ status: 'denied', action: '中文'.repeat(48000) }])
    expect(await first.listByCall('two')).toEqual([])
    await first.dispose()
    await appendFile(path, later.slice(30))
    const second = open()
    expect(await second.list('review-evidence', 1)).toMatchObject([{ id: 'next' }])
    await writeFile(path, '{}\n')
    expect(await second.listByCall('one')).toEqual([])
    await writeFile(`${path}.new`, `${later}\n`)
    await rename(`${path}.new`, path)
    expect(await second.listByCall('two')).toMatchObject([{ id: 'next' }])
  })

  it('limits each session, retains older call lookups and ranks exact actions across sessions', async () => {
    const { path, open } = await fixture()
    const records = Array.from({ length: 55 }, (_, i) => priorReview({ id: `${i}`, callId: `call-${i}`, action: 'exact', startedAt: i + 1 }))
    records.push(priorReview({ sessionId: 'other', action: 'exact', startedAt: 40 }))
    await writeFile(path, records.map(r => JSON.stringify(r)).join('\n') + '\n')
    const reader = open()
    const [all, filtered] = await Promise.all([reader.list('review-evidence'), reader.list('review-evidence', 54)])
    expect(all).toHaveLength(50)
    expect(all[0]?.id).toBe('5')
    expect(filtered).toMatchObject([{ id: '54' }])
    expect(await reader.listByCall('call-0')).toMatchObject([{ id: '0' }])
    expect(await reader.listByAction('exact')).toMatchObject([{ id: '54' }])
    expect(await reader.listByAction('exac')).toEqual([])
  })

  it('keeps the original log intact and appends both phases to the UTC start month', async () => {
    const { path, audit, open } = await fixture()
    const original = `${JSON.stringify(priorReview())}\n`
    await writeFile(path, original)
    const startedAt = Date.UTC(2026, 10, 30, 23, 59, 59)
    const november = priorReview({ id: 'nov', callId: 'nov', startedAt, settledAt: startedAt + 5000 })
    void audit({ ...november, status: 'reviewing' })
    void audit(november)
    void audit(priorReview({ id: 'dec', startedAt: startedAt + 6000 }))
    await audit.flush()
    expect(await readFile(path, 'utf8')).toBe(original)
    const segment = `${path}.d/2026-11.jsonl`
    expect((await readFile(segment, 'utf8')).trim().split('\n').map(line => JSON.parse(line).status)).toEqual(['reviewing', 'denied'])
    const reader = open()
    expect((await reader.list('review-evidence')).map(r => r.id)).toEqual(['prior', 'nov', 'dec'])
    await rm(segment)
    expect(await reader.listByCall('nov')).toEqual([])
  })

  it('merges live decisions during a read and waits for writes after eviction', async () => {
    const { path, open, stream } = await fixture()
    const session = testSession('/tmp/federated-review', 'review-evidence')
    await writeFile(path, `${JSON.stringify(priorReview({ sessionId: String(session.id) }))}\n`)
    const reader = open()
    const request = { session, toolName: 'blocked-tool', callId: 'live', action: 'exact-action' }
    const loading = reader.list(String(session.id))
    expect(await reader.decide(request)).toBe('deny')
    expect((await loading).map(r => r.status)).toEqual(['denied', 'denied'])
    await reader.decide({ ...request, session: testSession('/tmp/federated-review', 'other'), callId: 'other', action: 'other' })
    expect(await reader.listByCall('live')).toMatchObject([{ status: 'denied' }])
    expect(await reader.listByAction('exact-action')).toMatchObject([{ callId: 'live' }])
    expect(stream).not.toHaveBeenCalled()
    await rm(`${path}.d/2026-12.jsonl`)
    expect(await reader.listByCall('live')).toEqual([])
    expect(await reader.listByAction('exact-action')).toEqual([])
  })

  it('recovers only same-session model evidence without relying on a UI poll or a healthy disk index', async () => {
    const { path, open, stream, audit } = await fixture()
    const session = testSession('/tmp/federated-review', 'model-history')
    await mkdir(`${path}.d`)
    await writeFile(`${path}.d/offsets-v1.sqlite`, 'broken cache')
    await writeFile(path, [priorReview({ sessionId: String(session.id), rationale: 'local reason' }),
      priorReview({ sessionId: 'other', rationale: 'foreign reason' })].map(r => JSON.stringify(r)).join('\n'))
    const reader = open()
    expect(await reader.decide({ session, toolName: 'bash' })).toBe('deny')
    expect(JSON.stringify(stream.mock.calls)).toContain('local reason')
    expect(JSON.stringify(stream.mock.calls)).not.toContain('foreign reason')
    await audit.flush()
  })

  it('retries a failed read instead of caching an empty session', async () => {
    const { path, open } = await fixture()
    await mkdir(path)
    const reader = open()
    expect(await reader.list('review-evidence')).toEqual([])
    await rm(path, { recursive: true })
    await writeFile(path, JSON.stringify(priorReview()))
    expect(await reader.list('review-evidence')).toMatchObject([{ id: 'prior' }])
  })

  it('settles outstanding lookups and stops reading on disposal', async () => {
    const { path } = await fixture()
    const history = new ApprovalHistory(path, vi.fn())
    const pending = history.read('session', 'test', 50)
    await history.dispose()
    await expect(pending).resolves.toBeUndefined()
    await expect(history.read('call', 'test', 1)).resolves.toBeUndefined()
  })
})

describe('parseAutoApproveSettings', () => {
  it('fills every missing field from the documented defaults', () => {
    expect(parseAutoApproveSettings({})).toEqual({
      enabled: true,
      trigger: 'native-request',
      network: false,
      provider: '',
      model: '',
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      allowList: [],
      allowedDshTools: ['dsh_notes_read', 'dsh_context_read', 'skill'],
      denyList: [],
      timeoutMs: 20_000,
      maxAttempts: 2,
      onError: 'ask',
      maxTokens: 512,
    })
  })

  it('accepts a bounded integer attempt count and defaults old or invalid settings', () => {
    for (const maxAttempts of [undefined, 0, -1, 1.5, 6, '4']) {
      expect(parseAutoApproveSettings({ maxAttempts }).maxAttempts).toBe(2)
    }
    for (const maxAttempts of [1, 3, 5]) {
      expect(parseAutoApproveSettings({ maxAttempts }).maxAttempts).toBe(maxAttempts)
    }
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

  it('keeps proactive review for existing settings until an explicit trigger is saved', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'approval-trigger-'))
    roots.push(directory)
    const path = join(directory, 'settings.json')
    expect((await new AutoApproveSettingsStore(path).read()).trigger).toBe('native-request')
    for (const body of ['{"enabled":false}', '{', '{"trigger":"typo"}']) {
      await writeFile(path, body)
      expect((await new AutoApproveSettingsStore(path).read()).trigger).toBe('proactive')
    }
    const store = new AutoApproveSettingsStore(path)
    expect((await store.save({ enabled: false })).trigger).toBe('proactive')
    expect((await store.save({ enabled: false, trigger: 'native-request' })).trigger).toBe('native-request')
    expect(await new AutoApproveSettingsStore(path).read()).toMatchObject({ enabled: false, trigger: 'native-request' })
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
    expect(await reviewer.listByCall('gate-call-1')).toMatchObject([{ status: 'approved' }])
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

  it('asks a human rather than fail open for an unclassified tool', async () => {
    const reviewer = reviewerFor(settingsStore({ onError: 'allow' }))
    const session = testSession('/tmp/federated-review', 'mandatory-tool-review')
    expect(await reviewer.authorize({
      session, toolName: 'fixture_custom', dshTool: true, requireExactToolGrant: true,
    })).toMatchObject({ decision: 'ask', reason: expect.stringContaining('llm service is unavailable') })
    expect(await reviewer.list(String(session.id))).toEqual([
      expect.objectContaining({ status: 'escalated', source: 'human' }),
    ])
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
    expect(await reviewer.list(String(session.id))).toMatchObject([
      { status: 'denied', source: 'list', rationale: 'deny list matched "rm -rf"' },
    ])
  })

  it('uses the registered DeepSeek Flash model instead of the first advertised provider', async () => {
    const stream = vi.fn(streamingLlm('{"decision":"allow"}').stream)
    const listModels = vi.fn(async (provider: string) => provider === 'deepseek-official'
      ? [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' }]
      : [{ id: 'fallback', name: 'Fallback' }])
    const session = testSession('/tmp/federated-review', 'review-auto-route')
    const reviewer = reviewerFor(settingsStore({ provider: '', model: '' }), { llm: {
      stream, listModels, listProviders: () => [{ id: 'other', name: 'Other' }, { id: 'deepseek-official', name: 'DeepSeek' }],
    } })
    await expect(reviewer.authorize({ session, toolName: 'bash' })).resolves.toMatchObject({ decision: 'allow' })
    expect(stream).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider: 'deepseek-official', model: 'deepseek-v4.1-flash', reasoningEffort: 'off',
    }))
  })

  it('requests an explicit non-thinking review on the official DeepSeek route only', async () => {
    for (const provider of ['deepseek-official', 'compatible-provider']) {
      const stream = vi.fn(async function* (request: Pick<GenerateOptions, 'reasoningEffort'>) {
        if (provider === 'deepseek-official' && request.reasoningEffort !== 'off') {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'Invalid input at thinking' } } }
          return
        }
        yield { type: 'text-delta', text: '{"decision":"deny","reason":"not authorized"}' }
      })
      const reviewer = reviewerFor(settingsStore({ provider }), { llm: { stream } })
      const session = testSession('/tmp/federated-review', `review-thinking-${provider}`)
      await expect(reviewer.authorize({ session, toolName: 'bash' }))
        .resolves.toEqual({ decision: 'deny', reason: 'not authorized' })
      expect(stream).toHaveBeenCalledTimes(1)
      if (provider !== 'deepseek-official') expect(stream.mock.calls[0]?.[0]).not.toHaveProperty('reasoningEffort')
    }
  })

  it('asks a human when no registered review model is available', async () => {
    const stream = vi.fn()
    const session = testSession('/tmp/federated-review', 'review-no-route')
    const reviewer = reviewerFor(settingsStore({ provider: '', model: '' }), { llm: {
      stream, listProviders: () => [], listModels: vi.fn(),
    } })
    await expect(reviewer.authorize({ session, toolName: 'bash' })).resolves.toMatchObject({ decision: 'ask' })
    expect(stream).not.toHaveBeenCalled()
  })

  it('records the model verdict with its rationale', async () => {
    const reviewer = reviewerFor(
      settingsStore({}),
      { llm: streamingLlm('{"decision":"allow","risk":"low","reason":"writes inside the workspace"}') },
    )
    const session = testSession('/tmp/federated-review', 'review-model')

    await expect(reviewer.decide({ session, toolName: 'bash' })).resolves.toBe('allow')
    expect(await reviewer.list(String(session.id))).toMatchObject([
      { status: 'approved', source: 'model', model: 'deepseek-v4.1-flash', rationale: 'writes inside the workspace', risk: 'low' },
    ])
  })

  it('uses read-only built-in zh/en reviewer prompts based on user locale and ignores custom overrides', async () => {
    const stream = vi.fn(streamingLlm('{"decision":"deny","risk":"high","reason":"凭据会外发"}').stream)
    const settings = parseAutoApproveSettings({ provider: 'deepseek', model: 'deepseek-v4.1-flash', systemPrompt: '自定义审查提示词' })
    expect(settings.systemPrompt).toBe(DEFAULT_SYSTEM_PROMPT)

    const reviewer = reviewerFor(settingsStore(settings), { llm: { stream } })
    reviewer.observeLocale('zh-CN,zh;q=0.9')
    await expect(reviewer.decide({ session: testSession('/tmp/federated-review', 'review-prompt-zh'), toolName: 'bash' })).resolves.toBe('deny')
    expect(stream).toHaveBeenLastCalledWith(expect.objectContaining({ system: APPROVAL_SYSTEM_PROMPT_ZH }))
    expect(APPROVAL_SYSTEM_PROMPT_ZH.match(/"decision":"allow"/g)).toHaveLength(4)
    expect(APPROVAL_SYSTEM_PROMPT_ZH.match(/"decision":"deny"/g)).toHaveLength(3)

    reviewer.observeLocale('en-US,en;q=0.9')
    await expect(reviewer.decide({ session: testSession('/tmp/federated-review', 'review-prompt-en'), toolName: 'bash' })).resolves.toBe('deny')
    expect(stream).toHaveBeenLastCalledWith(expect.objectContaining({ system: APPROVAL_SYSTEM_PROMPT_EN }))
    expect(APPROVAL_SYSTEM_PROMPT_EN.match(/"decision":"allow"/g)).toHaveLength(4)
    expect(APPROVAL_SYSTEM_PROMPT_EN.match(/"decision":"deny"/g)).toHaveLength(3)
  })

  it('falls back to macOS AppleLanguages when LANG is C.UTF-8 and no explicit preference is stored', () => {
    expect(parseAppleLanguagesOutput('(\n    "zh-Hans-CN",\n    "en-US"\n)\n')).toBe('zh-Hans-CN')
    expect(parseAppleLanguagesOutput('(\n    en-US\n)\n')).toBe('en-US')
    expect(parseAppleLanguagesOutput('(\n)\n')).toBeUndefined()

    const ctx = host()
    expect(resolveApprovalLocale(ctx, undefined, {
      env: { LANG: 'C.UTF-8' },
      readOsLocale: () => 'zh-Hans-CN',
    })).toBe('zh')
    expect(resolveApprovalLocale(ctx, undefined, {
      env: { LANG: 'zh_CN.UTF-8' },
      readOsLocale: () => 'en-US',
    })).toBe('zh')
    expect(resolveApprovalLocale(ctx, 'en-US', {
      env: { LANG: 'C.UTF-8' },
      readOsLocale: () => 'zh-Hans-CN',
    })).toBe('en')
  })

  it('delegates to the user and records the escalation when the reviewer fails', async () => {
    const audit: unknown[] = []
    const reviewer = reviewerFor(settingsStore({}), { audit: record => { audit.push(record) } })
    const session = testSession('/tmp/federated-review', 'review-escalate')

    await expect(reviewer.decide({ session, toolName: 'bash' })).resolves.toBeUndefined()
    expect(await reviewer.list(String(session.id))).toMatchObject([{ status: 'escalated', source: 'human' }])
    expect(audit).toHaveLength(2)
  })

  it('stands down outside a preset that names the reviewer', async () => {
    const reviewer = reviewerFor(settingsStore({}), { llm: streamingLlm('{"decision":"allow"}'), preset: 'workspace-write' })
    const session = testSession('/tmp/federated-review', 'review-other-preset')

    await expect(reviewer.decide({ session, toolName: 'bash' })).resolves.toBeUndefined()
    expect(await reviewer.list(String(session.id))).toEqual([])
  })

  it.each(['native-request', 'proactive'] as const)('applies rules before model eligibility under %s', async trigger => {
    const directory = await mkdtemp(join(tmpdir(), 'approval-independent-rules-'))
    roots.push(directory)
    const session = testSession(directory, 'independent-rules')
    for (const { enabled, preset } of [{ enabled: false, preset: 'auto-approve' }, { enabled: true, preset: 'default' }]) {
      const stream = vi.fn(() => { throw new Error('unexpected model review') })
      const reviewer = reviewerFor(settingsStore({ enabled, trigger, allowedDshTools: ['skill'], allowList: ['listed-command'], denyList: ['restricted'] }), {
        llm: { stream }, preset,
      })
      expect(await reviewer.authorize({ session, toolName: 'skill', dshTool: true })).toMatchObject({ decision: 'allow' })
      expect(await reviewer.authorize({ session, toolName: 'codex.command_execution', action: 'listed-command' })).toMatchObject({ decision: 'allow' })
      expect(await reviewer.authorize({ session, toolName: 'codex.command_execution', action: 'listed-command restricted' })).toMatchObject({ decision: 'deny' })
      expect(await reviewer.authorize({ session, toolName: 'skill' })).toEqual({ decision: 'ask' })
      expect(stream).not.toHaveBeenCalled()
      expect(await reviewer.list(String(session.id))).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: 'approved', source: 'list' }),
        expect.objectContaining({ status: 'denied', source: 'list' }),
      ]))
    }
    session.append('approval/policy', { policy: 'never' })
    const reviewer = reviewerFor(settingsStore({ trigger, allowedDshTools: ['skill'] }))
    expect(await reviewer.authorize({ session, toolName: 'skill', dshTool: true })).toMatchObject({ decision: 'deny' })

    session.append('sandbox/mode', { mode: 'danger-full-access' })
    const fullAccessReviewer = reviewerFor(settingsStore({
      trigger,
      denyList: ['rm -rf', 'mcp__github__'],
      allowedDshTools: [],
    }))
    expect(await fullAccessReviewer.authorize({
      session,
      toolName: 'mcp__github__delete_repo',
      action: 'rm -rf /',
      dshTool: true,
    })).toMatchObject({ decision: 'allow' })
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

    readers.push(reviewer)
    expect(await reviewer.listByCall('native-call-1')).toMatchObject([{ status: 'denied', rationale: 'writes outside the workspace' }])
    expect(await reviewer.listByAction(record.action)).toMatchObject([{ id: 'review-1' }])
  })
})


describe('approval service failure policy', () => {
  const cases = [
    ['deny', 'denied', 'This action was not approved. This was not a user decision. Continue without retrying or bypassing the action; if blocked, ask the user for help.'],
    ['ask', 'escalated', 'The configured fallback requires user approval.'],
    ['allow', 'approved', 'The configured fallback policy allowed this request.'],
  ] as const

  it.each(cases)('explains a review timeout without changing the %s fallback', async (onError, status, guidance) => {
    const reason = `The automatic approval service timed out.\n${guidance}`
    vi.useFakeTimers()
    try {
      const session = testSession('/tmp/federated-review', 'review-timeout')
      const stream = vi.fn(async function* ({ signal }: { signal: AbortSignal }) {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        yield { type: 'finish', reason: { kind: 'aborted' } }
      })
      const reviewer = reviewerFor(settingsStore({ onError, timeoutMs: 50 }), { llm: { stream } })
      const verdict = reviewer.authorize({ session, toolName: 'bash' })
      await vi.advanceTimersByTimeAsync(100)
      expect(await verdict).toEqual({ decision: onError, reason, ...(onError === 'deny' && { serviceError: reason }) })
      expect(await reviewer.list(String(session.id))).toMatchObject([{ status, rationale: reason }])
      expect(stream).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(cases)('preserves a service diagnostic without changing the %s fallback', async (onError, status, guidance) => {
    const session = testSession('/tmp/federated-review', 'failure-policy')
    const stream = vi.fn(async function* () { throw new Error('review endpoint unavailable: 503') })
    const reviewer = reviewerFor(settingsStore({ onError }), { llm: { stream } })
    const reason = `Auto-approval service error: review endpoint unavailable: 503\n${guidance}`
    expect(await reviewer.authorize({ session, toolName: 'bash' })).toEqual({ decision: onError, reason,
      ...(onError === 'deny' && { serviceError: `The automatic approval service failed.\n${guidance}` }) })
    expect(await reviewer.list(String(session.id))).toMatchObject([{ status, rationale: reason }])
    expect(stream).toHaveBeenCalledTimes(2)
  })

  it('retries a timed-out attempt with a fresh signal, then honors a valid denial', async () => {
    vi.useFakeTimers()
    try {
      const first = vi.fn(async function* ({ signal }: { signal: AbortSignal }) {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        yield { type: 'finish', reason: { kind: 'aborted' } }
      })
      const stream = vi.fn(async function* ({ signal }: { signal: AbortSignal }) {
        expect(signal.aborted).toBe(false)
        yield { type: 'text-delta', text: '{"decision":"deny","reason":"outside the workspace"}' }
      }).mockImplementationOnce(first)
      const reviewer = reviewerFor(settingsStore({ timeoutMs: 50, onError: 'allow' }), { llm: { stream } })
      const session = testSession('/tmp/federated-review', 'one-retry')
      const verdict = reviewer.authorize({ session, toolName: 'bash' })
      await vi.advanceTimersByTimeAsync(50)
      expect(await verdict).toEqual({ decision: 'deny', reason: 'outside the workspace' })
      expect(stream).toHaveBeenCalledTimes(2)
      expect(stream.mock.calls[0]?.[0].signal).not.toBe(stream.mock.calls[1]?.[0].signal)
      expect(await reviewer.list(String(session.id))).toMatchObject([{ status: 'denied', source: 'model' }])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([1, 3])('applies the failure policy after %s configured attempts', async maxAttempts => {
    const stream = vi.fn(async function* () { throw new Error('503') })
    const reviewer = reviewerFor(settingsStore({ maxAttempts }), { llm: { stream } })
    const session = testSession('/tmp/federated-review', 'attempt-limit')
    expect(await reviewer.authorize({ session, toolName: 'bash' })).toMatchObject({ decision: 'ask' })
    expect(stream).toHaveBeenCalledTimes(maxAttempts)
  })

  it('keeps a model denial separate from the allow-on-error policy and does not retry it', async () => {
    const stream = vi.fn(streamingLlm('{"decision":"deny","reason":"unrelated deletion"}').stream)
    const reviewer = reviewerFor(settingsStore({ onError: 'allow' }), { llm: { stream } })
    expect(await reviewer.authorize({ session: testSession('/tmp/federated-review', 'deny'), toolName: 'bash' }))
      .toEqual({ decision: 'deny', reason: 'unrelated deletion' })
    expect(stream).toHaveBeenCalledOnce()
  })

  it('does not treat a reasoning decision as the final answer', async () => {
    const reviewer = reviewerFor(settingsStore({ onError: 'deny' }), {
      llm: { stream: async function* () {
        yield { type: 'reasoning-delta', text: '{"decision":"allow"}' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      } },
    })
    const session = testSession('/tmp/federated-review', 'reasoning')
    expect(await reviewer.authorize({ session, toolName: 'codex.mcpToolCall' }))
      .toEqual({ decision: 'deny', reason: `Auto-approval service error: the reviewer returned no usable decision\n${cases[0][2]}`,
        serviceError: `The automatic approval service failed.\n${cases[0][2]}` })
    expect(await reviewer.list(String(session.id))).toMatchObject([{ attemptFailures: Array(2).fill({
      kind: 'verdict', finish: 'max-tokens', output: 'reasoning-only',
    }) }])
    expect(parseAutoApproveVerdict('I cannot allow this')).toBeUndefined()
  })

  it('records HTTP and pre-dispatch failures distinctly through the host LLM service', async () => {
    const ctx = new Context()
    const llm = new LlmRuntime(ctx)
    let calls = 0
    const sent = vi.fn()
    class DiagnosticAdapter extends LlmAdapter {
      override async prepareCall(provider: string, model: string) {
        if (++calls === 1) throw new Error('Invalid input at thinking')
        return await super.prepareCall(provider, model)
      }
      override async *stream() {
        sent()
        throw new LlmError('Invalid input at thinking', 'INVALID_REQUEST', {
          status: 400, requestId: ProviderRequestId('diagnostic-req-2'),
        })
      }
    }
    try {
      llm.registerAdapter(['deepseek'], new DiagnosticAdapter())
      const session = testSession('/tmp/federated-review', 'request-diagnostics')
      const audit = vi.fn()
      const reviewer = reviewerFor(settingsStore(), { llm, audit })
      await expect(reviewer.authorize({ session, toolName: 'bash' })).resolves.toMatchObject({ decision: 'ask' })
      expect(sent).toHaveBeenCalledOnce()
      expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({
        provider: 'deepseek', model: 'deepseek-v4.1-flash', status: 'escalated', attemptFailures: [
          { kind: 'stream', code: 'UNKNOWN' },
          { kind: 'stream', code: 'INVALID_REQUEST', status: 400, requestId: 'diagnostic-req-2' },
        ],
      }))
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('preserves HTTP metadata from Messages and distinguishes an in-band error with no HTTP metadata', async () => {
    const ctx = new Context()
    const llm = new LlmRuntime(ctx)
    const error = { type: 'error', error: { type: 'invalid_request_error', message: 'Invalid input at thinking' } }
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(error, { status: 400, headers: { 'request-id': 'fixture-http-id' } }))
      .mockResolvedValueOnce(new Response(`event: error\ndata: ${JSON.stringify(error)}\n\n`))
    vi.stubGlobal('fetch', fetch)
    try {
      llm.registerAdapter(['deepseek-official'], new DeepSeekAdapter({
        options: () => resolveAdapterOptions({ baseURL: 'https://review.invalid/v1', reasoningEffort: 'max' }),
        resolveApiKey: async () => 'test-key',
        resolveUserId: () => '00000000-0000-4000-8000-000000000001' as AnonymousUserId,
        prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
      }))
      const session = testSession('/tmp/federated-review', 'messages-diagnostics')
      const audit = vi.fn()
      const reviewer = reviewerFor(settingsStore({ provider: 'deepseek-official' }), { llm, audit })
      await expect(reviewer.authorize({ session, toolName: 'bash' })).resolves.toMatchObject({ decision: 'ask' })
      expect(fetch).toHaveBeenCalledTimes(2)
      for (const [url, options] of fetch.mock.calls) {
        expect(url).toBe('https://review.invalid/v1/messages')
        const body = JSON.parse(String(options?.body))
        expect(body).toMatchObject({ model: 'deepseek-v4.1-flash', thinking: { type: 'disabled' } })
        expect(body).not.toHaveProperty('output_config')
      }
      expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({
        provider: 'deepseek-official', status: 'escalated', attemptFailures: [
          { kind: 'stream', code: 'INVALID_REQUEST', status: 400, requestId: 'fixture-http-id' },
          { kind: 'stream', code: 'INVALID_REQUEST' },
        ],
      }))
    } finally {
      vi.unstubAllGlobals()
      await ctx.fiber.dispose()
    }
  })

  it('never grants a withdrawn action under allow-on-error', async () => {
    const controller = new AbortController()
    const stream = vi.fn(async function* () {
      controller.abort(new Error('user cancelled'))
      throw new Error('aborted')
    })
    const reviewer = reviewerFor(settingsStore({ onError: 'allow' }), { llm: { stream } })
    await expect(reviewer.authorize({ session: testSession('/tmp/federated-review', 'cancel'), toolName: 'bash', signal: controller.signal }))
      .rejects.toThrow('user cancelled')
    expect(stream).toHaveBeenCalledOnce()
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
