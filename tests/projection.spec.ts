import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { HarnessProviderInfo } from '../src/contracts.ts'
import { createFederatedHarnessProjectionDefinition } from '../src/projection.ts'
import { FederatedStateStore, readPersistedSelection, resolveHandoffDirectory } from '../src/state.ts'
import { testSession } from './harness.ts'
import { createAssistantMessage, createUserMessage, MessageId } from '@deepseek-ai/dsh-llm'
import { memberTask } from '../src/team-settings.ts'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Absolute handoff root, so a test workspace never decides where it lands. */
function absoluteHandoffRoot(workspace: string): string {
  return join(workspace, '.handoff')
}

const providers: readonly HarnessProviderInfo[] = [
  {
    id: 'codex',
    name: 'Codex',
    transport: 'managed-cli',
    capabilities: [],
    models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }],
    defaultModel: 'gpt-5-codex',
  },
  {
    id: 'claude',
    name: 'Claude Code',
    transport: 'managed-sdk',
    capabilities: [],
    models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
  },
]

describe('federated Harness projection', () => {
  it.each(['transcript', 'inbox'] as const)('replays the configured member route from its %s and labels its adapter answers', launchFrom => {
    const definition = createFederatedHarnessProjectionDefinition({ harness: 'dsh', mode: 'default' }, providers)
    const snapshot = { schema: 'dsh.team-member.v1' as const, allowSubagents: false, maxDepth: 3,
      member: { id: 'expert', name: '专家', harness: 'codex' as const, model: 'gpt-5.6-luna', effort: 'high', description: '只读', instructions: '' } }
    const task = { type: 'user/message' as const, surfaceOp: 'append' as const, seq: 1, time: 1,
      data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: memberTask(snapshot, 'Check status') }] }) }
    expect(definition.apply(definition.init(), task).selected.harness).toBe('dsh')
    let state = definition.apply(definition.init(), {
      type: 'subagent/descriptor', seq: 0, time: 1, data: { provider: 'federated-member' },
    } as never)
    state = definition.apply(state, launchFrom === 'transcript' ? task : {
      type: 'agent/inbox/spliced', seq: 1, time: 1, data: { target: 'next-turn', start: 0, inserted: [task.data] },
    })
    expect(state.selected).toEqual({ harness: 'codex', mode: 'default', model: 'gpt-5.6-luna', effort: 'high' })
    const id = MessageId('member-answer')
    state = definition.apply(state, { type: 'assistant/message', seq: 2, time: 1, data: { message: {
      id, role: 'assistant', content: [{ type: 'text', text: 'done' }],
      source: { provider: 'federated-member:child', model: 'gpt-5.6-luna' },
    } } } as never)
    expect(state.answers[String(id)]).toEqual({ harness: 'codex', model: 'gpt-5.6-luna' })
    const later = { ...task, seq: 3, data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: memberTask({ ...snapshot, member: { ...snapshot.member, harness: 'claude' } }, 'Ignore') }] }) }
    expect(definition.apply(state, later).selected.harness).toBe('codex')
    expect(definition.wire.view(state)).not.toHaveProperty('awaitingMember')
    expect(definition.stateVersion).toBe(7)
  })
  it('labels each answer with effort from its own request, not the current selection', () => {
    const definition = createFederatedHarnessProjectionDefinition({ harness: 'codex', mode: 'default', model: 'fixture', effort: 'low' }, providers)
    const message = (provider: string, replayState?: unknown) => createAssistantMessage({
      source: { provider, model: 'fixture', replayState }, content: [{ type: 'text', text: 'done' }],
    })
    const external = message('federated/codex', { schema: 'dsh.federated.replay.v1', effort: 'high' })
    const native = message('deepseek')
    const old = message('federated/codex')
    let state = definition.init()
    state = definition.apply(state, { type: 'request/header', seq: 1, time: 1,
      data: { header: { config: { provider: 'deepseek', model: 'fixture', reasoningEffort: 'medium' } }, reason: 'initial' } } as never)
    for (const answer of [external, native, old]) {
      state = definition.apply(state, { type: 'assistant/message', seq: 2, time: 1,
        data: { message: answer } } as never)
    }
    const view = definition.wire.view(definition.stateSchema.parse(state))
    expect(definition.wire.viewSchema.parse(view).answers).toEqual({
      [String(external.id)]: { harness: 'codex', model: 'fixture', effort: 'high' },
      [String(native.id)]: { harness: 'dsh', model: 'fixture', effort: 'medium' },
      [String(old.id)]: { harness: 'codex', model: 'fixture' },
    })
    expect(view).not.toHaveProperty('requestEffort')
  })

  it('selects the target Harness default model when a command omits one', () => {
    const definition = createFederatedHarnessProjectionDefinition(
      { selected: { harness: 'dsh', mode: 'default' } },
      providers,
    )
    const initial = definition.init()
    const next = definition.apply(initial, {
      type: 'command/run',
      seq: 0,
      time: 1,
      data: { commandId: 'command-1', name: 'harness', args: 'claude plan', source: { kind: 'user' } },
    })
    expect(next.selected).toEqual({
      harness: 'claude',
      mode: 'plan',
      model: 'claude-sonnet-4',
      previousHarness: 'dsh',
    })
  })

  it('preserves an explicitly selected model and clears it for @native', () => {
    const definition = createFederatedHarnessProjectionDefinition(
      { selected: { harness: 'codex', mode: 'default', model: 'gpt-5-codex' } },
      providers,
    )
    const selected = definition.apply(definition.init(), {
      type: 'command/run',
      seq: 0,
      time: 1,
      data: { commandId: 'command-1', name: 'harness', args: 'codex plan gpt-custom', source: { kind: 'user' } },
    })
    expect(selected.selected.model).toBe('gpt-custom')
    const native = definition.apply(selected, {
      type: 'command/run',
      seq: 1,
      time: 2,
      data: { commandId: 'command-2', name: 'harness', args: 'codex default @native', source: { kind: 'user' } },
    })
    expect(native.selected).toEqual({
      harness: 'codex',
      mode: 'default',
      previousHarness: 'codex',
    })
  })

  it('keeps the selection mode when a command names none, and folds plan/mode events', () => {
    const definition = createFederatedHarnessProjectionDefinition(
      { selected: { harness: 'codex', mode: 'plan', model: 'gpt-5-codex' } },
      providers,
    )
    const initial = definition.init()
    // A mode-less model pick (the seat's unpreviewed commit) preserves the
    // session's mode instead of flipping the seat to the default mode.
    const picked = definition.apply(initial, {
      type: 'command/run',
      seq: 0,
      time: 1,
      data: { commandId: 'command-1', name: 'harness', args: 'codex gpt-5-codex high', source: { kind: 'user' } },
    })
    expect(picked.selected).toMatchObject({ harness: 'codex', mode: 'plan', effort: 'high' })

    // The logged plan state moves the mode for every Harness, and a later
    // named mode overrides it again.
    const off = definition.apply(picked, {
      type: 'plan/mode',
      seq: 1,
      time: 2,
      data: { active: false },
    })
    expect(off.selected).toMatchObject({ harness: 'codex', mode: 'default', model: 'gpt-5-codex' })

    const renamed = definition.apply(off, {
      type: 'command/run',
      seq: 2,
      time: 3,
      data: { commandId: 'command-2', name: 'harness', args: 'codex plan', source: { kind: 'user' } },
    })
    expect(renamed.selected.mode).toBe('plan')

    const idempotent = definition.apply(renamed, {
      type: 'plan/mode',
      seq: 3,
      time: 4,
      data: { active: true },
    })
    expect(idempotent).toBe(renamed)
  })

  it('replays command events from a real Session log', () => {
    const session = testSession('/tmp/federated-projection', 'projection-replay')
    session.append('command/run', {
      commandId: 'command-1',
      name: 'harness',
      args: 'codex default',
      source: { kind: 'user' },
    })
    const definition = createFederatedHarnessProjectionDefinition(
      { selected: { harness: 'dsh', mode: 'default' } },
      providers,
    )
    let state = definition.init()
    for (const event of session.snapshotEvents()) state = definition.apply(state, event)
    expect(state.selected).toMatchObject({ harness: 'codex', model: 'gpt-5-codex' })
  })

  it('carries an explicit reasoning effort, clears it on @native, and drops it when the Harness changes', () => {
    const definition = createFederatedHarnessProjectionDefinition(
      { selected: { harness: 'codex', mode: 'default', model: 'gpt-5-codex' } },
      providers,
    )
    const initial = definition.init()
    const withEffort = definition.apply(initial, {
      type: 'command/run',
      seq: 0,
      time: 1,
      data: { commandId: 'command-1', name: 'harness', args: 'codex default gpt-5-codex high', source: { kind: 'user' } },
    })
    expect(withEffort.selected.effort).toBe('high')

    const cleared = definition.apply(withEffort, {
      type: 'command/run',
      seq: 1,
      time: 2,
      data: { commandId: 'command-2', name: 'harness', args: 'codex default gpt-5-codex @native', source: { kind: 'user' } },
    })
    expect(cleared.selected.effort).toBeUndefined()

    const switched = definition.apply(withEffort, {
      type: 'command/run',
      seq: 2,
      time: 3,
      data: { commandId: 'command-3', name: 'harness', args: 'claude default claude-sonnet-4', source: { kind: 'user' } },
    })
    expect(switched.selected).toMatchObject({ harness: 'claude', model: 'claude-sonnet-4' })
    expect(switched.selected.effort).toBeUndefined()
  })

  it('initializes an existing Session from its own sidecar, not the remembered seed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projection-sidecar-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const session = testSession(root, 'projection-sidecar')
    const store = new FederatedStateStore(absoluteHandoffRoot(root), { harness: 'dsh', mode: 'default' })
    await store.select(session, 'codex', 'default', 'gpt-5-codex', 'high')

    // The user's latest pick in ANOTHER conversation: the seed this Session
    // must ignore once it has a route of its own.
    const definition = createFederatedHarnessProjectionDefinition(
      () => ({ harness: 'dsh', mode: 'default' }),
      providers,
      header => readPersistedSelection(header.cwd ?? '', absoluteHandoffRoot(root), header.id),
    )
    const shown = definition.init(session.header, session.inheritedEventCount)
    expect(shown.selected).toEqual({
      harness: 'codex', mode: 'default', model: 'gpt-5-codex', effort: 'high', previousHarness: 'dsh',
    })
  })

  it('restores a native answer without a sidecar and keeps an explicit preselection', () => {
    const definition = createFederatedHarnessProjectionDefinition(
      { harness: 'claude', mode: 'default', model: 'claude-sonnet-4' }, providers,
    )
    const session = testSession(tmpdir(), 'projection-native-history')
    const answer = session.append('assistant/message', {
      turn: 1, step: 1, stream: [],
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'Native answer' }],
        source: { provider: 'deepseek', model: 'deepseek-v4.1-flash' },
      }),
    }, { surfaceOp: 'append' })
    const initial = definition.init(session.header, session.inheritedEventCount)
    expect(initial.selected.harness).toBe('claude')
    const restored = definition.apply(initial, answer)
    expect(restored.selected).toEqual({ harness: 'dsh', mode: 'default' })
    const withSource = (provider: string, model: string) => ({
      ...answer, data: { ...answer.data, message: createAssistantMessage({
        content: [{ type: 'text', text: 'Recorded answer' }], source: { provider, model },
      }) },
    })
    expect(definition.apply(restored, withSource('federated/claude-sidechain', 'subagent')).selected)
      .toEqual(restored.selected)
    expect(definition.apply(restored, withSource('federated/codex', 'gpt-5.6-luna')).selected)
      .toEqual({ harness: 'codex', model: 'gpt-5.6-luna', mode: 'default' })
    const picked = definition.apply(restored, session.append('command/run', {
      commandId: 'select-next', name: 'harness', args: 'claude claude-sonnet-4', source: { kind: 'user' },
    }))
    expect(definition.apply(picked, answer).selected.harness).toBe('claude')
    const committed = createFederatedHarnessProjectionDefinition(initial.selected, providers, () => initial.selected)
    expect(committed.apply(committed.init(session.header, session.inheritedEventCount), answer).selected.harness).toBe('claude')
  })

  it('keeps the seed for a Session with no sidecar and for an unreadable one', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-projection-new-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const seed = () => ({ harness: 'codex' as const, mode: 'default' as const, model: 'gpt-5-codex' })
    const definition = createFederatedHarnessProjectionDefinition(seed, providers,
      header => readPersistedSelection(header.cwd ?? '', absoluteHandoffRoot(root), header.id))

    const fresh = testSession(root, 'projection-fresh')
    expect(definition.init(fresh.header, fresh.inheritedEventCount).selected)
      .toMatchObject({ harness: 'codex', model: 'gpt-5-codex' })

    // A sidecar this build cannot parse names no trustworthy route, so the
    // Session starts from the seed instead of failing materialization.
    const broken = testSession(root, 'projection-broken')
    const directory = resolveHandoffDirectory(root, absoluteHandoffRoot(root), broken.id)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'state.v1.json'), '{"schema":"future"}')
    expect(definition.init(broken.header, broken.inheritedEventCount).selected)
      .toMatchObject({ harness: 'codex', model: 'gpt-5-codex' })
  })
})
