import { describe, expect, it } from 'vitest'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { FederatedSessionState } from '../src/contracts.ts'
import {
  createHandoffEnvelope, deterministicDigest, handoffV2Prompt,
  PROJECT_NOTES_EXCERPT_BYTES, readNotes, readProjectNotes,
  replaceHandoffFiles, renderTranscript,
  writeTranscriptExport, DEFAULT_HANDOFF_LIMITS,
} from '../src/handoff-v2.ts'
import { createHandoffDocument } from '../src/handoff.ts'
import { testSession } from './harness.ts'

function user(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

function assistant(text: string) {
  return createAssistantMessage({
    content: [{ type: 'text', text }],
    source: { provider: 'dsh', model: 'fake' },
  })
}

function state(overrides: Partial<FederatedSessionState['selected']> = {}): FederatedSessionState {
  return {
    schema: 'dsh.federated.state.v1',
    dshSessionId: 'handoff-v2',
    selected: { harness: 'claude', mode: 'default', previousHarness: 'codex', ...overrides },
    bindings: {},
    updatedAt: '2026-09-22T00:00:00.000Z',
  }
}

function filledSession() {
  const session = testSession('/tmp/federated-workspace', 'handoff-v2')
  session.append('user/message', user('build the login form'), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1, step: 1, message: assistant('Added the form component.'),
  }, { surfaceOp: 'append' })
  session.append('user/message', user('also add validation'), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1, step: 2, message: assistant('Validation added to the email field.'),
  }, { surfaceOp: 'append' })
  return session
}

describe('deterministic digest', () => {
  it('lists the user requests newest-last and the newest assistant answer', () => {
    const digest = deterministicDigest(filledSession())
    expect(digest).toContain('build the login form')
    expect(digest).toContain('also add validation')
    expect(digest).toContain('Validation added to the email field.')
    expect(digest.indexOf('build the login form')).toBeLessThan(digest.indexOf('also add validation'))
  })

  it('caps each carried request and the assistant answer', () => {
    const session = testSession('/tmp/federated-workspace', 'handoff-v2-cap')
    session.append('user/message', user('x'.repeat(5_000)), { surfaceOp: 'append' })
    session.append('assistant/message', { turn: 1, step: 1, message: assistant('y'.repeat(20_000)) }, { surfaceOp: 'append' })
    const digest = deterministicDigest(session)
    expect(digest.length).toBeLessThan(12_000 + 6_000)
    expect(digest).toContain('[truncated]')
  })
})

describe('transcript export', () => {
  it('excludes only legacy Claude telemetry in both handoffs and the digest', () => {
    const session = filledSession()
    const telemetry = JSON.stringify({ type: 'system', subtype: 'task_progress', uuid: 'progress', task_id: 'job', summary: 'epoch 12' })
    const result = '<task-notification><summary>Monitor finished</summary></task-notification>'
    const approval = 'Approval rejected for Write'
    const source = { kind: 'federated-background', harness: 'claude', form: 'notice', summary: 'Claude Code' } as const
    for (const [nativeId, text] of [['progress', telemetry], ['result', result], ['approval', approval]] as const) {
      session.append('user/message', createUserMessage({ source: { ...source, nativeId }, content: [{ type: 'text', text }] }), { surfaceOp: 'append' })
    }
    session.append('user/message', user(telemetry), { surfaceOp: 'append' })
    const document = createHandoffDocument({ session, state: state(), target: 'codex', currentMessages: [], providers: [], maxHistoryMessages: 3 })
    expect(document.history.map(message => message.content[0])).toEqual([result, approval, telemetry].map(text => ({ type: 'text', text })))
    for (const text of [renderTranscript(session), deterministicDigest(session)]) {
      expect(text).toContain(result)
      expect(text).toContain(approval)
      expect(text.split('epoch 12')).toHaveLength(2)
    }
    expect(session.deriveMessages().filter(message => message.content[0]?.type === 'text' && message.content[0].text === telemetry)).toHaveLength(2)
  })

  it('writes a tail-capped export and reports the cut', async () => {
    const directory = await mkdtemp('handoff-transcript')
    const session = testSession(directory, 'handoff-v2-export')
    for (let index = 0; index < 200; index += 1) {
      session.append('user/message', user(`line ${String(index)} ${'z'.repeat(200)}`), { surfaceOp: 'append' })
    }
    const facts = await writeTranscriptExport(join(directory, 'transcript.md'), session, 16)
    expect(facts.truncated).toBe(true)
    expect(facts.bytes).toBeLessThanOrEqual(16 * 1024 + 128)
    const text = await readFile(join(directory, 'transcript.md'), 'utf8')
    expect(text.startsWith('[… transcript truncated')).toBe(true)
    expect(text).toContain('line 199')
    expect(text).not.toContain('line 0\n')
  })
})

describe('handoff envelope', () => {
  it('carries an authored summary as the brief', async () => {
    const session = filledSession()
    const directory = await mkdtemp('handoff-envelope')
    const transcript = await writeTranscriptExport(join(directory, 'transcript.md'), session, 256)
    const envelope = createHandoffEnvelope({
      session,
      state: state(),
      target: 'claude',
      currentMessages: [user('continue here')],
      providers: [],
      limits: DEFAULT_HANDOFF_LIMITS,
      requestedMode: 'summary',
      strategy: 'summary',
      summary: 'GOAL: ship login. NEXT: validation tests.',
      transcript,
    })
    expect(envelope.brief).toBe('GOAL: ship login. NEXT: validation tests.')
    expect(envelope.briefSource).toBe('harness-summary')
    expect(envelope.handoff).toEqual({ mode: 'summary', requestedMode: 'summary' })
  })

  it('falls back to the deterministic digest and records why', async () => {
    const session = filledSession()
    const directory = await mkdtemp('handoff-envelope-fallback')
    const transcript = await writeTranscriptExport(join(directory, 'transcript.md'), session, 256)
    const envelope = createHandoffEnvelope({
      session,
      state: state(),
      target: 'claude',
      currentMessages: [user('continue here')],
      providers: [],
      limits: DEFAULT_HANDOFF_LIMITS,
      requestedMode: 'auto',
      strategy: 'summary',
      transcript,
      fellBackFrom: 'summary',
      fallbackReason: 'quota exhausted',
    })
    expect(envelope.briefSource).toBe('deterministic')
    expect(envelope.brief).toContain('also add validation')
    expect(envelope.handoff).toEqual({
      mode: 'summary',
      requestedMode: 'auto',
      fellBackFrom: 'summary',
      fallbackReason: 'quota exhausted',
    })
  })

  it('minimal carries no brief and caps the summary budget', async () => {
    const session = filledSession()
    const directory = await mkdtemp('handoff-envelope-minimal')
    const transcript = await writeTranscriptExport(join(directory, 'transcript.md'), session, 256)
    const minimal = createHandoffEnvelope({
      session, state: state(), target: 'claude', currentMessages: [],
      providers: [], limits: DEFAULT_HANDOFF_LIMITS,
      requestedMode: 'minimal', strategy: 'minimal', transcript,
    })
    expect(minimal.brief).toBeUndefined()
    expect(minimal.briefSource).toBe('none')
    const bounded = createHandoffEnvelope({
      session, state: state(), target: 'claude', currentMessages: [],
      providers: [],
      limits: { ...DEFAULT_HANDOFF_LIMITS, summaryBudgetTokens: 64 },
      requestedMode: 'summary', strategy: 'summary',
      summary: 's'.repeat(10_000), transcript,
    })
    expect(bounded.brief?.length).toBeLessThanOrEqual(64 * 4 + 32)
  })

  it('marks stale notes and writes fixed file names', async () => {
    const session = filledSession()
    const directory = await mkdtemp('handoff-envelope-notes')
    await writeFile(join(directory, 'notes.md'), 'goal notes', 'utf8')
    const transcript = await writeTranscriptExport(join(directory, 'transcript.md'), session, 256)
    const notes = await readNotes(join(directory, 'notes.md'))
    expect(notes?.content).toBe('goal notes')
    const stale = { content: notes?.content ?? '', updatedAt: '2020-01-01T00:00:00.000Z' }
    const envelope = createHandoffEnvelope({
      session, state: state(), target: 'claude', currentMessages: [],
      providers: [], limits: DEFAULT_HANDOFF_LIMITS,
      requestedMode: 'notes', strategy: 'notes', notes: stale, transcript,
    })
    expect(envelope.notes?.stale).toBe(true)
    await replaceHandoffFiles(directory, envelope)
    const persisted = JSON.parse(await readFile(join(directory, 'dsh.handoff.v2.json'), 'utf8')) as typeof envelope
    expect(persisted.schema).toBe('dsh.handoff.v2')
  })
})

describe('handoff prompt', () => {
  it('names the read tool when the MCP context tool is injected', async () => {
    const session = filledSession()
    const directory = await mkdtemp('handoff-prompt')
    const transcript = await writeTranscriptExport(join(directory, 'transcript.md'), session, 256)
    const envelope = createHandoffEnvelope({
      session, state: state(), target: 'claude', currentMessages: [],
      providers: [], limits: DEFAULT_HANDOFF_LIMITS,
      requestedMode: 'auto', strategy: 'summary', transcript,
    })
    expect(handoffV2Prompt(directory, envelope, true)).toContain('dsh_context_read')
    expect(handoffV2Prompt(directory, envelope, true)).toContain(directory)  // directPath 现在始终包含路径
    expect(handoffV2Prompt(directory, envelope, false)).toContain(JSON.stringify(join(directory, 'dsh.handoff.v2.json')))
  })

  it('restates the newest user request verbatim at the end', async () => {
    const session = filledSession()
    const directory = await mkdtemp('handoff-prompt-verbatim')
    const transcript = await writeTranscriptExport(join(directory, 'transcript.md'), session, 256)
    const envelope = createHandoffEnvelope({
      session, state: state(), target: 'claude',
      currentMessages: [user('最后这个问题必须明文复述：请修复登录超时')],
      providers: [], limits: DEFAULT_HANDOFF_LIMITS,
      requestedMode: 'summary', strategy: 'summary', transcript,
    })
    const prompt = handoffV2Prompt(directory, envelope, true)
    const verbatimIndex = prompt.indexOf('restated verbatim')
    expect(verbatimIndex).toBeGreaterThan(0)
    // The verbatim block sits at the end, after the carriers and the target.
    expect(prompt.indexOf('Target Harness:')).toBeLessThan(verbatimIndex)
    expect(prompt.lastIndexOf('请修复登录超时')).toBeGreaterThan(verbatimIndex)
    expect(prompt.trimEnd().endsWith('(end of verbatim request)')).toBe(true)
  })

  it('states when no new user input rides the envelope', async () => {
    const session = filledSession()
    const directory = await mkdtemp('handoff-prompt-empty')
    const transcript = await writeTranscriptExport(join(directory, 'transcript.md'), session, 256)
    const envelope = createHandoffEnvelope({
      session, state: state(), target: 'claude', currentMessages: [],
      providers: [], limits: DEFAULT_HANDOFF_LIMITS,
      requestedMode: 'summary', strategy: 'summary', transcript,
    })
    expect(handoffV2Prompt(directory, envelope, true)).toContain('records no new user input')
  })
})

describe('renderTranscript', () => {
  it('renders roles in order without empty rows', () => {
    const text = renderTranscript(filledSession())
    expect(text.indexOf('### user')).toBeLessThan(text.indexOf('### assistant'))
    expect(text).toContain('Added the form component.')
  })

  it('keeps a bounded head of the system prompt and drops its tail', () => {
    const session = testSession('/tmp/federated-workspace', 'handoff-v2-sys')
    session.append('system/message', {
      turn: 1, step: 0,
      message: { role: 'system', content: [{ type: 'text', text: `You are DSH.\n${'tool rule line.\n'.repeat(400)}` }], source: { provider: 'dsh', model: 'fake' } },
    } as never, { surfaceOp: 'append' })
    session.append('user/message', user('continue'), { surfaceOp: 'append' })
    const text = renderTranscript(session)
    expect(text).toContain('### system')
    expect(text).toContain('You are DSH.')
    expect(text).toContain('the tool-instruction tail is omitted')
    expect(text).not.toContain('tool rule line.\n'.repeat(100))
  })
})

async function mkdtemp(prefix: string): Promise<string> {
  const directory = join('/tmp', `${prefix}-${crypto.randomUUID()}`)
  await mkdir(directory, { recursive: true })
  await rm(directory, { recursive: true, force: true })
  await mkdir(directory, { recursive: true, mode: 0o700 })
  return directory
}
describe('attachment-aware transcript', () => {
  it('renders exported paths for known attachments and markers for the rest', () => {
    const session = testSession('/tmp/federated-workspace', 'handoff-v2-attach')
    session.append('user/message', {
      role: 'user',
      content: [
        { type: 'text', text: 'look at this' },
        { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } },
      ],
      source: { kind: 'user' },
    } as never, { surfaceOp: 'append' })
    const withPaths = renderTranscript(session, new Map([['att-1', '/tmp/exported/image-1.png']]))
    expect(withPaths).toContain('[image attachment: /tmp/exported/image-1.png]')
    const without = renderTranscript(session)
    expect(without).toContain('[image attachment]')
    expect(without).not.toContain('/tmp/exported')
  })
})

describe('transcript tool results', () => {
  it('renders tool results into the export instead of dropping them', () => {
    const session = testSession('/tmp/federated-workspace', 'handoff-tool-results')
    session.append('user/message', user('run the checks'), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: ToolCallId('t1'), name: 'bash', arguments: '{"command":"ls"}' }],
        source: { provider: 'dsh', model: 'fake' },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/result', {
      turn: 1, step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('t1'),
        content: [{ type: 'text', text: '7 dirs, 26 files' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    const text = renderTranscript(session)
    expect(text).toContain('[tool-call bash]')
    expect(text).toContain('[tool-result')
    expect(text).toContain('7 dirs, 26 files')
  })
})

describe('project notes injection', () => {
  it('reports a missing project notes file as absence', async () => {
    const directory = await mkdtemp('handoff-project-notes-missing')
    expect(await readProjectNotes(join(directory, 'notes.md'))).toBeUndefined()
  })

  it('caps the excerpt on a UTF-8 boundary and keeps the full size', async () => {
    const directory = await mkdtemp('handoff-project-notes-cap')
    const path = join(directory, 'notes.md')
    // 3 bytes per character: a 4096-byte cap always lands inside one.
    const body = `# 工作区项目笔记\n${'项目笔记内容'.repeat(600)}\n`
    const total = Buffer.byteLength(body, 'utf8')
    expect(total).toBeGreaterThan(PROJECT_NOTES_EXCERPT_BYTES)
    await writeFile(path, body, 'utf8')
    const excerpt = await readProjectNotes(path)
    expect(excerpt?.truncated).toBe(true)
    expect(excerpt?.bytes).toBe(total)
    expect(excerpt?.path).toBe(path)
    const contentBytes = Buffer.byteLength(excerpt?.content ?? '', 'utf8')
    expect(contentBytes).toBeLessThanOrEqual(PROJECT_NOTES_EXCERPT_BYTES)
    expect(contentBytes).toBeGreaterThan(0)
    expect(excerpt?.content).not.toContain('\uFFFD')
  })

  it('names the injected project notes and their file path in the prompt', async () => {
    const session = filledSession()
    const directory = await mkdtemp('handoff-project-notes-prompt')
    const transcript = await writeTranscriptExport(join(directory, 'transcript.md'), session, 256)
    const path = '/tmp/federated-workspace/projects/%2Ftmp%2Ffederated-workspace/notes.md'
    const envelope = createHandoffEnvelope({
      session, state: state(), target: 'claude', currentMessages: [],
      providers: [], limits: DEFAULT_HANDOFF_LIMITS,
      requestedMode: 'summary', strategy: 'summary', transcript,
      projectNotes: {
        content: '# 工作区项目笔记\n- 使用 Node 22',
        updatedAt: '2026-11-03T00:00:00.000Z',
        bytes: 42,
        truncated: false,
        path,
      },
    })
    expect(envelope.projectNotes?.content).toContain('工作区项目笔记')
    const prompt = handoffV2Prompt(directory, envelope, true)
    expect(prompt).toContain('project notes')
    expect(prompt).toContain(path)
    expect(prompt).toContain('dsh_notes_read({scope:"project"})')
  })

  it('trims the excerpt to fit the envelope cap and stays serializable', async () => {
    const session = filledSession()
    const directory = await mkdtemp('handoff-project-notes-trim')
    const transcript = await writeTranscriptExport(join(directory, 'transcript.md'), session, 256)
    const full = '项目笔记'.repeat(20_000)
    const total = Buffer.byteLength(full, 'utf8')
    const envelope = createHandoffEnvelope({
      session, state: state(), target: 'claude', currentMessages: [],
      providers: [],
      limits: { ...DEFAULT_HANDOFF_LIMITS, envelopeCapKiB: 8 },
      requestedMode: 'summary', strategy: 'summary',
      summary: 'brief that stays',
      transcript,
      projectNotes: {
        content: full,
        updatedAt: '2026-11-03T00:00:00.000Z',
        bytes: total,
        truncated: false,
        path: '/tmp/federated-workspace/projects/notes.md',
      },
    })
    const content = envelope.projectNotes?.content ?? ''
    expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(total)
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(0)
    // The envelope cap is measured in serialized characters, the same unit the
    // trimmer uses; the trimmed envelope fits it.
    expect(JSON.stringify(envelope).length).toBeLessThanOrEqual(8 * 1024)
    expect(envelope.projectNotes?.truncated).toBe(true)
    // The recorded file size is the full file, not the excerpt.
    expect(envelope.projectNotes?.bytes).toBe(total)
    expect(JSON.stringify(envelope)).toContain('projectNotes')
  })
})
