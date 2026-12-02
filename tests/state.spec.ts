import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FederatedStateStore, parseFederatedState } from '../src/state.ts'
import { testSession } from './harness.ts'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-federated-state-'))
  roots.push(root)
  return root
}

describe('FederatedStateStore', () => {
  it('creates defaults in memory and persists serialized selection and binding updates', async () => {
    const cwd = await workspace()
    const session = testSession(cwd, 'state-updates')
    const store = new FederatedStateStore('.federated', 'dsh', 'default')

    await expect(store.read(session)).resolves.toMatchObject({
      schema: 'dsh.federated.state.v1',
      dshSessionId: 'state-updates',
      selected: { harness: 'dsh', mode: 'default' },
      bindings: {},
    })

    const select = store.select(session, 'codex', 'plan')
    const bind = store.bind(session, 'codex', {
      nativeSessionId: 'thread-1',
      cursor: 7,
      model: 'gpt-test',
      updatedAt: '2026-09-10T00:00:00.000Z',
    })
    await Promise.all([select, bind])

    const persisted = parseFederatedState(
      JSON.parse(await readFile(store.pathFor(cwd, session.id), 'utf8')) as unknown,
      String(session.id),
    )
    expect(persisted.selected).toEqual({
      harness: 'codex',
      mode: 'plan',
      previousHarness: 'codex',
    })
    expect(persisted.bindings.codex).toMatchObject({
      nativeSessionId: 'thread-1',
      cursor: 7,
      model: 'gpt-test',
    })
    if (process.platform !== 'win32') {
      expect((await stat(store.pathFor(cwd, session.id))).mode & 0o777).toBe(0o600)
    }
  })

  it('keeps handoff pending after an ACP thread is allocated until its prompt is accepted', async () => {
    const cwd = await workspace()
    const session = testSession(cwd, 'state-acp-handoff')
    const store = new FederatedStateStore('.federated', 'opencode', 'default')
    const binding = { nativeSessionId: 'native-acp', cursor: 0, updatedAt: 'time' }
    await store.bindAllocated(session, 'opencode', binding, true)
    const reloaded = new FederatedStateStore('.federated', 'opencode', 'default')
    await expect(reloaded.read(session)).resolves.toMatchObject({ bindings: { opencode: binding }, handoffRequired: true })
    await store.bind(session, 'opencode', { ...binding, cursor: 1 })
    await expect(store.read(session)).resolves.toMatchObject({ lastRunHarness: 'opencode', handoffRequired: false })
  })

  it('preserves a newly selected route when an earlier route confirms its prompt', async () => {
    const session = testSession(await workspace(), 'state-accepted-route-change')
    const store = new FederatedStateStore('.federated', 'antigravity', 'default')
    await store.select(session, 'codex', 'default')
    await store.bind(session, 'antigravity', { nativeSessionId: 'accepted', cursor: 1, updatedAt: 'time' })
    const reloaded = new FederatedStateStore('.federated', 'dsh', 'default')
    await expect(reloaded.read(session)).resolves.toMatchObject({
      selected: { harness: 'codex' }, lastRunHarness: 'antigravity', handoffRequired: true,
    })
  })

  it('rejects state from another Session and malformed bindings', () => {
    expect(() => parseFederatedState({
      schema: 'dsh.federated.state.v1',
      dshSessionId: 'other',
      selected: { harness: 'dsh', mode: 'default' },
      bindings: {},
      updatedAt: 'time',
    }, 'expected')).toThrow(/another DSH session/u)

    expect(() => parseFederatedState({
      schema: 'dsh.federated.state.v1',
      dshSessionId: 'expected',
      selected: { harness: 'codex', mode: 'default' },
      bindings: { codex: { nativeSessionId: '', cursor: -1, updatedAt: 'time' } },
      updatedAt: 'time',
    }, 'expected')).toThrow(/invalid codex binding/u)
  })

  it('keeps the native identities a Claude binding carries and drops a legacy edit queue', () => {
    const parsed = parseFederatedState({
      schema: 'dsh.federated.state.v1',
      dshSessionId: 'expected',
      selected: { harness: 'claude', mode: 'default' },
      bindings: {
        claude: {
          nativeSessionId: 'native-session-1',
          cursor: 3,
          updatedAt: 'time',
          promptUuid: 'prompt-1',
          rewindToUuid: 'entry-1',
          lastUuid: 'entry-2',
        },
      },
      // A sidecar written while the edit queue existed still loads.
      pendingEdit: {
        harness: 'claude',
        promptUuid: 'prompt-1',
        rewindToUuid: 'entry-1',
        range: { startSeq: 2, endSeq: 4, shadowed: [2, 3, 4] },
      },
      updatedAt: 'time',
    }, 'expected')

    expect(parsed.bindings.claude).toEqual({
      nativeSessionId: 'native-session-1',
      cursor: 3,
      updatedAt: 'time',
      promptUuid: 'prompt-1',
      rewindToUuid: 'entry-1',
      lastUuid: 'entry-2',
    })
    expect('pendingEdit' in parsed).toBe(false)
  })

  it('reads the same defaults from the grouped and the legacy constructor forms', async () => {
    const cwd = await workspace()
    const session = testSession(cwd, 'state-defaults')
    const grouped = new FederatedStateStore('.federated', { harness: 'codex', mode: 'plan' })
    const legacy = new FederatedStateStore('.federated', 'codex', 'plan')

    // Each store instance stamps its own default, so only the configured state
    // is comparable between them.
    const withoutTime = ({ updatedAt: _time, ...rest }: Awaited<ReturnType<typeof grouped.read>>) => rest
    expect(withoutTime(await legacy.read(session))).toEqual(withoutTime(await grouped.read(session)))
    expect((await legacy.read(session)).selected).toMatchObject({ harness: 'codex', mode: 'plan' })

    // A legacy profile that names only the Harness keeps the default mode.
    const harnessOnly = new FederatedStateStore('.federated', 'claude')
    expect((await harnessOnly.read(session)).selected).toMatchObject({ harness: 'claude', mode: 'default' })
  })

  it('seeds a fresh Session from the remembered-selection seed', async () => {
    const cwd = await workspace()
    const session = testSession(cwd, 'state-seeded')
    const store = new FederatedStateStore(
      '.federated',
      { harness: 'dsh', mode: 'default' },
      undefined,
      () => ({ harness: 'codex', mode: 'plan', model: 'gpt-6-astra', effort: 'high' }),
    )
    expect((await store.read(session)).selected).toEqual({
      harness: 'codex',
      mode: 'plan',
      model: 'gpt-6-astra',
      effort: 'high',
    })
  })

  it('flags a handoff on route changes and clears it after a completed turn', async () => {
    const cwd = await workspace()
    const session = testSession(cwd, 'state-handoff-flag')
    const store = new FederatedStateStore('.federated', 'dsh', 'default')

    const toCodex = await store.select(session, 'codex', 'default')
    expect(toCodex.handoffRequired).toBe(true)

    const bound = await store.bind(session, 'codex', {
      nativeSessionId: 'thread-1',
      cursor: 3,
      updatedAt: '2026-09-11T00:00:00.000Z',
    })
    expect(bound.handoffRequired).toBe(false)

    // Re-selecting the same route keeps the product conversation continuous…
    const sameRoute = await store.select(session, 'codex', 'plan')
    expect(sameRoute.handoffRequired).toBe(false)

    // …while a detour through DSH needs a fresh handoff on the way back only
    // once DSH actually serves a turn: until then the Codex binding is still
    // current, so switching straight back resumes the native thread instead
    // of re-summarizing. The runtime drops `lastRunHarness` on a DSH-served
    // turn, which is what re-arms the handoff on the next route change.
    await store.select(session, 'dsh', 'default')
    const backToCodex = await store.select(session, 'codex', 'default')
    expect(backToCodex.handoffRequired).toBe(false)
    expect(backToCodex.lastRunHarness).toBe('codex')

    // A DSH-served turn ends the external leg's currency: the way back now
    // needs a handoff again, and the dead leg can no longer author summaries.
    const served = await store.dropLastRun(session)
    expect(served.lastRunHarness).toBeUndefined()
    const afterDsh = await store.select(session, 'dsh', 'default')
    expect(afterDsh.handoffRequired).toBe(true)
    const backAgain = await store.select(session, 'codex', 'default')
    expect(backAgain.handoffRequired).toBe(true)
    expect(backAgain.lastRunHarness).toBeUndefined()
  })
})
