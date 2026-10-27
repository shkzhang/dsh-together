import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CommandId, type CommandId as CommandIdType } from '@deepseek-ai/dsh-commands'
import { FederatedStateStore } from '../src/state.ts'
import { inheritedHarnessSelection } from '../src/runtime.ts'
import { testSession } from './harness.ts'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-federated-fork-'))
  roots.push(root)
  return root
}

let commandCounter = 0

/** Append one logged /harness selection record, the shape the command service writes. */
function runHarnessCommand(session: ReturnType<typeof testSession>, args: string): CommandIdType {
  commandCounter += 1
  const commandId = CommandId(`harness-${String(commandCounter)}`)
  session.append('command/run', {
    commandId,
    name: 'harness',
    args,
    source: { kind: 'user' },
  })
  return commandId
}

describe('fork inheritance', () => {
  it('reduces the logged /harness commands into the selection the menu renders', () => {
    const cwd = '/tmp'
    const session = testSession(cwd, 'fork-reduction')
    expect(inheritedHarnessSelection(session, new Map())).toBeUndefined()

    runHarnessCommand(session, 'codex plan')
    expect(inheritedHarnessSelection(session, new Map())).toMatchObject({
      harness: 'codex',
      mode: 'plan',
    })

    runHarnessCommand(session, 'claude default claude-opus high')
    expect(inheritedHarnessSelection(session, new Map())).toMatchObject({
      harness: 'claude',
      mode: 'default',
      model: 'claude-opus',
      effort: 'high',
      previousHarness: 'codex',
    })

    // A dsh selection drops the external model, exactly like the projection.
    runHarnessCommand(session, 'dsh')
    expect(inheritedHarnessSelection(session, new Map())).toEqual({
      harness: 'dsh',
      mode: 'default',
      previousHarness: 'claude',
    })
  })

  it('keeps a command-unnamed mode and lets logged plan/mode events move it', () => {
    const cwd = '/tmp'
    const session = testSession(cwd, 'fork-plan-modes')

    runHarnessCommand(session, 'codex plan gpt-5.3')
    // A mode-less model pick keeps the mode so far, mirroring select().
    runHarnessCommand(session, 'codex gpt-5.3 max')
    expect(inheritedHarnessSelection(session, new Map())).toMatchObject({
      harness: 'codex',
      mode: 'plan',
      model: 'gpt-5.3',
      effort: 'max',
    })

    // The native plan command owns the mode the same way: its logged state
    // moves the inherited selection, and a later named mode overrides again.
    session.append('plan/mode', { active: false })
    expect(inheritedHarnessSelection(session, new Map())).toMatchObject({
      harness: 'codex',
      mode: 'default',
    })
    runHarnessCommand(session, 'claude plan')
    const switched = inheritedHarnessSelection(session, new Map())
    expect(switched).toMatchObject({
      harness: 'claude',
      mode: 'plan',
    })
    // A harness switch with no named model drops the previous harness's model.
    expect(switched?.model).toBeUndefined()
  })

  it('marks a Session without a sidecar unpersisted, and adoption persists the inherited selection without bindings', async () => {
    const cwd = await workspace()
    const parent = testSession(cwd, 'fork-parent')
    const store = new FederatedStateStore('.federated', 'dsh', 'default')

    await store.read(parent)
    expect(store.isUnpersisted(parent)).toBe(true)

    await store.select(parent, 'codex', 'default', 'gpt-5.3')
    expect(store.isUnpersisted(parent)).toBe(false)

    // The fork inherits the parent's events but owns no sidecar.
    const fork = testSession(cwd, 'fork-child')
    await expect(store.read(fork)).resolves.toMatchObject({ selected: { harness: 'dsh' } })
    expect(store.isUnpersisted(fork)).toBe(true)

    const adopted = await store.adoptInheritedSelection(fork, {
      harness: 'codex',
      mode: 'default',
      model: 'gpt-5.3',
      previousHarness: 'dsh',
    })
    expect(adopted.selected).toMatchObject({ harness: 'codex', model: 'gpt-5.3' })
    expect(adopted.bindings).toEqual({})
    expect(store.isUnpersisted(fork)).toBe(false)

    // The adopted sidecar survives a fresh store, keyed to the fork's own id.
    const reloaded = new FederatedStateStore('.federated', 'dsh', 'default')
    await expect(reloaded.read(fork)).resolves.toMatchObject({
      dshSessionId: 'fork-child',
      selected: { harness: 'codex', model: 'gpt-5.3' },
      bindings: {},
    })
  })
})
