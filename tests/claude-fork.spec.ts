import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import { claudeForkSeedItem, isClaudeUuid } from '../src/claude-fork.ts'
import { ClaudeManagedProvider } from '../src/providers/claude.ts'
import { claudeConfigDirFromEnv, forkClaudeThread } from '../src/providers/claude-fork.ts'
import { FederatedStateStore } from '../src/state.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'together-claude-fork-'))
  roots.push(root)
  return root
}

const UUID_PARENT = '11111111-1111-4111-8111-111111111111'
const UUID_MSG_1 = '22222222-2222-4222-8222-222222222222'
const UUID_MSG_2 = '33333333-3333-4333-8333-333333333333'
const UUID_USER_1 = '44444444-4444-4444-8444-444444444444'
const UUID_USER_2 = '55555555-5555-4555-8555-555555555555'
const UUID_FORKED = '66666666-6666-4666-8666-666666666666'

function claudeAnswer(id: string, phase = 'unknown'): object {
  return {
    type: 'assistant/message',
    seq: 0,
    time: 0,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: {
          kind: 'model',
          provider: 'federated/claude',
          model: 'claude-sonnet-4-5',
          replayState: { schema: 'dsh.federated.replay.v1', harness: 'claude', nativeMessageId: id, phase },
        },
      },
      stream: [],
    },
  }
}

function fence(
  nativeId: string,
  options: { reason?: string; cut?: 'turn-end' | 'mid-turn'; phase?: string; postSeedEvents?: object[] } = {},
): Session {
  const reason = options.reason ?? 'blocked'
  const prefix: object[] = options.cut === 'mid-turn'
    ? [{ type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } }, claudeAnswer(nativeId, options.phase ?? 'unknown')]
    : [
        { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } },
        claudeAnswer(nativeId, options.phase ?? 'unknown'),
        { type: 'step/end', seq: 1, time: 0, data: { turn: 1, step: 1 } },
        { type: 'turn/end', seq: 2, time: 0, data: { turn: 1, reason: { kind: reason } } },
      ]
  const events = [
    ...prefix,
    { type: 'session/end-seed', seq: prefix.length, time: 0, data: { inherited: true } },
    ...(options.postSeedEvents ?? [{ type: 'user/message', seq: prefix.length + 1, time: 0, data: { content: [] } }]),
  ]
  return {
    id: 'fork-child',
    header: { cwd: '/tmp', isSeeded: true },
    inheritedEventCount: prefix.length,
    snapshotEvents: () => events,
  } as unknown as Session
}

describe('Claude seeded fork detection', () => {
  it('accepts completed or blocked Claude turns with valid transcript UUIDs', () => {
    expect(isClaudeUuid(UUID_MSG_1)).toBe(true)
    expect(isClaudeUuid('claude-message-1')).toBe(false)
    expect(claudeForkSeedItem(fence(UUID_MSG_1, { reason: 'completed', phase: 'unknown' }))).toBe(UUID_MSG_1)
    expect(claudeForkSeedItem(fence(UUID_MSG_1, { reason: 'blocked', phase: 'final' }))).toBe(UUID_MSG_1)
  })

  it('rejects open cuts, aborted turns, non-UUID ids, and non-Claude answers', () => {
    expect(claudeForkSeedItem(fence(UUID_MSG_1, { cut: 'mid-turn' }))).toBeUndefined()
    expect(claudeForkSeedItem(fence(UUID_MSG_1, { reason: 'aborted' }))).toBeUndefined()
    expect(claudeForkSeedItem(fence('claude-message-1'))).toBeUndefined()
    expect(claudeForkSeedItem(fence('synthetic-tool-1'))).toBeUndefined()
    expect(claudeForkSeedItem(fence('claude:step-1-1'))).toBeUndefined()
    expect(claudeForkSeedItem(fence(UUID_MSG_1, { phase: 'commentary' }))).toBeUndefined()

    const dsh = fence(UUID_MSG_1)
    ;(dsh.snapshotEvents() as any[]).find(e => e.type === 'assistant/message').data.message.source.provider = 'deepseek'
    expect(claudeForkSeedItem(dsh)).toBeUndefined()
  })

  it('rejects trailing tool calls, trailing user messages, or post-seed assistant turns', () => {
    const trailingTool = fence(UUID_MSG_1)
    const toolEvents = trailingTool.snapshotEvents() as any[]
    toolEvents.splice(Number(trailingTool.inheritedEventCount) - 1, 0, {
      type: 'tool/call', seq: 99, time: 0, data: { name: 'bash', callId: 'claude:tool-1' },
    })
    ;(trailingTool as any).inheritedEventCount += 1
    expect(claudeForkSeedItem(trailingTool)).toBeUndefined()

    const trailingUser = fence(UUID_MSG_1)
    const userEvents = trailingUser.snapshotEvents() as any[]
    userEvents.splice(Number(trailingUser.inheritedEventCount) - 1, 0, {
      type: 'user/message', seq: 99, time: 0, data: { content: [] },
    })
    ;(trailingUser as any).inheritedEventCount += 1
    expect(claudeForkSeedItem(trailingUser)).toBeUndefined()

    const postSeedTurn = fence(UUID_MSG_1, {
      postSeedEvents: [
        { type: 'user/message', seq: 5, time: 0, data: { content: [] } },
        { type: 'assistant/message', seq: 6, time: 0, data: { message: { role: 'assistant', source: { kind: 'model', provider: 'deepseek' } } } },
      ],
    })
    expect(claudeForkSeedItem(postSeedTurn)).toBeUndefined()
  })
})

describe('Claude inherited fork ancestor discovery', () => {
  it('resolves direct parentSession and multi-hop parentSessionId ancestry chains', async () => {
    const root = await workspace()
    const store = new FederatedStateStore('.federated', 'dsh', 'default')

    const grandparentDir = join(root, '.federated', 'grandparent')
    await mkdir(grandparentDir, { recursive: true })
    await writeFile(join(grandparentDir, 'state.v1.json'), JSON.stringify({
      schema: 'dsh.federated.state.v1',
      dshSessionId: 'grandparent',
      selected: { harness: 'claude', mode: 'default' },
      bindings: {
        claude: { nativeSessionId: UUID_PARENT, cursor: 2, updatedAt: '2026-12-23T00:00:00.000Z', lastUuid: UUID_MSG_2 },
      },
      lastRunHarness: 'claude',
      handoffRequired: false,
      updatedAt: '2026-12-23T00:00:00.000Z',
    }))

    // Intermediate fork persisted selection without ever running a Claude turn.
    const middleDir = join(root, '.federated', 'middle')
    await mkdir(middleDir, { recursive: true })
    await writeFile(join(middleDir, 'state.v1.json'), JSON.stringify({
      schema: 'dsh.federated.state.v1',
      dshSessionId: 'middle',
      parentSessionId: 'grandparent',
      selected: { harness: 'claude', mode: 'default' },
      bindings: {},
      updatedAt: '2026-12-23T00:00:00.000Z',
    }))

    const grandchild = {
      id: 'grandchild',
      header: { cwd: root, isSeeded: true, parentSession: 'middle' },
      inheritedEventCount: 4,
    } as unknown as Session

    await expect(store.claudeInheritedForkCandidates(grandchild)).resolves.toEqual([UUID_PARENT])
  })

  it('falls back to sibling Claude bindings when parentSession is absent', async () => {
    const root = await workspace()
    const store = new FederatedStateStore('.federated', 'dsh', 'default')
    const siblingDir = join(root, '.federated', 'sibling-1')
    await mkdir(siblingDir, { recursive: true })
    await writeFile(join(siblingDir, 'state.v1.json'), JSON.stringify({
      schema: 'dsh.federated.state.v1',
      dshSessionId: 'sibling-1',
      selected: { harness: 'claude', mode: 'default' },
      bindings: {
        claude: { nativeSessionId: UUID_PARENT, cursor: 1, updatedAt: '2026-12-23T00:00:00.000Z' },
      },
      updatedAt: '2026-12-23T00:00:00.000Z',
    }))

    const orphan = {
      id: 'fork-orphan',
      header: { cwd: root, isSeeded: true },
      inheritedEventCount: 4,
    } as unknown as Session

    await expect(store.claudeInheritedForkCandidates(orphan)).resolves.toEqual([UUID_PARENT])
  })
})

describe('Claude forkClaudeThread helper and official SDK integration', () => {
  it('validates UUIDs, passes upToMessageId and dir, and restores CLAUDE_CONFIG_DIR', async () => {
    const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
    let observedConfigDir: string | undefined
    const fakeFork = vi.fn(async (_sessionId: string, _options?: { dir?: string; upToMessageId?: string }) => {
      observedConfigDir = process.env.CLAUDE_CONFIG_DIR
      return { sessionId: UUID_FORKED }
    })
    try {
      const binding = await forkClaudeThread(
        fakeFork,
        UUID_PARENT,
        UUID_MSG_1,
        '/tmp/project',
        new AbortController().signal,
        { model: 'claude-sonnet-4-5', configDir: '/tmp/custom-claude-config' },
      )
      expect(fakeFork).toHaveBeenCalledWith(UUID_PARENT, { dir: '/tmp/project', upToMessageId: UUID_MSG_1 })
      expect(observedConfigDir).toBe('/tmp/custom-claude-config')
      expect(process.env.CLAUDE_CONFIG_DIR).toBe(originalConfigDir)
      expect(binding).toMatchObject({ nativeSessionId: UUID_FORKED, cursor: 0, model: 'claude-sonnet-4-5' })
      expect(Date.parse(binding.updatedAt)).not.toBeNaN()
    } finally {
      if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    }

    expect(claudeConfigDirFromEnv({ CLAUDE_CONFIG_DIR: '/custom/dir' })).toBe('/custom/dir')
    await expect(forkClaudeThread(fakeFork, 'not-a-uuid', UUID_MSG_1, '/tmp', new AbortController().signal))
      .rejects.toThrow(/parent session UUID/u)
    await expect(forkClaudeThread(fakeFork, UUID_PARENT, 'not-a-uuid', '/tmp', new AbortController().signal))
      .rejects.toThrow(/transcript message UUID/u)
    await expect(forkClaudeThread(async () => ({ sessionId: UUID_PARENT }), UUID_PARENT, UUID_MSG_1, '/tmp', new AbortController().signal))
      .rejects.toThrow(/no new session id/u)
  })

  it('slices a real Claude transcript file up to upToMessageId via the official SDK without mutating the parent', async () => {
    const root = await workspace()
    const configDir = join(root, 'claude-config')
    const projectCwd = join(root, 'repo')
    await mkdir(projectCwd, { recursive: true })
    // Claude Agent SDK resolves `dir` via realpath (on macOS `/var` -> `/private/var`)
    // before encoding non-alphanumeric characters to '-'.
    const canonicalCwd = await realpath(projectCwd)
    const encodedProject = canonicalCwd.replace(/[^a-zA-Z0-9]/g, '-')
    const projectTranscriptDir = join(configDir, 'projects', encodedProject)
    await mkdir(projectTranscriptDir, { recursive: true })

    const parentTranscriptPath = join(projectTranscriptDir, `${UUID_PARENT}.jsonl`)
    const parentLines = [
      {
        type: 'user',
        uuid: UUID_USER_1,
        parentUuid: null,
        sessionId: UUID_PARENT,
        cwd: projectCwd,
        timestamp: '2026-12-23T00:00:01.000Z',
        message: { role: 'user', content: 'Turn 1 question' },
      },
      {
        type: 'assistant',
        uuid: UUID_MSG_1,
        parentUuid: UUID_USER_1,
        sessionId: UUID_PARENT,
        cwd: projectCwd,
        timestamp: '2026-12-23T00:00:02.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 answer' }] },
      },
      {
        type: 'user',
        uuid: UUID_USER_2,
        parentUuid: UUID_MSG_1,
        sessionId: UUID_PARENT,
        cwd: projectCwd,
        timestamp: '2026-12-23T00:00:03.000Z',
        message: { role: 'user', content: 'Turn 2 question' },
      },
      {
        type: 'assistant',
        uuid: UUID_MSG_2,
        parentUuid: UUID_USER_2,
        sessionId: UUID_PARENT,
        cwd: projectCwd,
        timestamp: '2026-12-23T00:00:04.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 2 answer' }] },
      },
    ]
    const parentRaw = `${parentLines.map(line => JSON.stringify(line)).join('\n')}\n`
    await writeFile(parentTranscriptPath, parentRaw, 'utf8')

    const provider = new ClaudeManagedProvider({} as never, {
      models: [],
      env: { CLAUDE_CONFIG_DIR: configDir },
      disposeGraceMs: 1_000,
    })

    const forked = await provider.forkThread(
      UUID_PARENT,
      UUID_MSG_1,
      projectCwd,
      new AbortController().signal,
      'claude-sonnet-4-5',
    )

    expect(isClaudeUuid(forked.nativeSessionId)).toBe(true)
    expect(forked.nativeSessionId).not.toBe(UUID_PARENT)
    expect(forked.cursor).toBe(0)
    expect(forked.model).toBe('claude-sonnet-4-5')

    // Parent transcript remains completely untouched.
    expect(await readFile(parentTranscriptPath, 'utf8')).toBe(parentRaw)

    // Forked transcript contains Turn 1 and omits Turn 2.
    const forkedRaw = await readFile(join(projectTranscriptDir, `${forked.nativeSessionId}.jsonl`), 'utf8')
    expect(forkedRaw).toContain('Turn 1 question')
    expect(forkedRaw).toContain('Turn 1 answer')
    expect(forkedRaw).not.toContain('Turn 2 question')
    expect(forkedRaw).not.toContain('Turn 2 answer')
  })
})
