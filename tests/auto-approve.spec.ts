import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AutoApproveReviewer, AutoApproveSettingsStore, DEFAULT_SYSTEM_PROMPT,
  parseAutoApproveSettings, parseAutoApproveVerdict, reviewSubjectAction,
  type AutoApproveSettings,
} from '../src/auto-approve.ts'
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
      denyList: [],
      timeoutMs: 20_000,
      maxTokens: 512,
    })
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
    expect(parseAutoApproveVerdict('DENY — that would publish credentials.')).toEqual({ decision: 'deny' })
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

describe('AutoApproveReviewer', () => {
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
