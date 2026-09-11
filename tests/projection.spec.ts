import { describe, expect, it } from 'vitest'
import type { HarnessProviderInfo } from '../src/contracts.ts'
import { createFederatedHarnessProjectionDefinition } from '../src/projection.ts'
import { testSession } from './harness.ts'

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
})
