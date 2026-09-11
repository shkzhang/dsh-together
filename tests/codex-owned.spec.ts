import { describe, expect, it, vi } from 'vitest'
import type { HarnessEvent } from '../src/contracts.ts'
import { runOwnedTurn, steerOwnedTurn } from '../src/providers/codex-owned.ts'
import type { CodexTurnSnapshot } from '../src/providers/codex-protocol.ts'

const RUNNING_COMMAND = {
  type: 'commandExecution',
  id: 'exec-1',
  status: 'inProgress',
  command: 'pwd',
  cwd: '/workspace',
}
const FINISHED_COMMAND = { ...RUNNING_COMMAND, status: 'completed', aggregatedOutput: '/workspace\n', exitCode: 0 }
const ANSWER = { type: 'agentMessage', id: 'msg-1', text: 'Done.', phase: 'final_answer' }

function fakeIpc() {
  return {
    startTurn: vi.fn(async () => {}),
    steerTurn: vi.fn(async () => {}),
    interruptTurn: vi.fn(async () => {}),
  }
}

/** Read the scripted turn pages in order, repeating the last one forever. */
function turns(readings: readonly (readonly CodexTurnSnapshot[])[]): () => Promise<readonly CodexTurnSnapshot[]> {
  let index = 0
  return async () => {
    const page = readings[Math.min(index, readings.length - 1)] ?? []
    index += 1
    return page
  }
}

describe('runOwnedTurn', () => {
  it('projects the owner turn items once each and stops at a terminal status', async () => {
    const ipc = fakeIpc()
    const events: HarnessEvent[] = []
    const outcome = await runOwnedTurn({
      threadId: 'thread-1',
      text: 'run pwd',
      input: [{ type: 'text', text: 'run pwd', text_elements: [] }],
      cwd: '/workspace',
      signal: new AbortController().signal,
      emit: event => { events.push(event) },
      ipc,
      pollMs: 1,
      readTurns: turns([
        [{ id: 'turn-1', status: 'completed', items: [] }],
        [{ id: 'turn-2', status: 'inProgress', items: [RUNNING_COMMAND] }],
        [{ id: 'turn-2', status: 'inProgress', items: [RUNNING_COMMAND, FINISHED_COMMAND] }],
        [{ id: 'turn-2', status: 'completed', items: [RUNNING_COMMAND, FINISHED_COMMAND, ANSWER] }],
      ]),
    })

    expect(ipc.startTurn).toHaveBeenCalledWith('thread-1', expect.objectContaining({
      text: 'run pwd',
      cwd: '/workspace',
      input: [{ type: 'text', text: 'run pwd', text_elements: [] }],
    }))
    expect(outcome).toEqual({ status: 'completed', turnId: 'turn-2' })
    // The running item reports its start once, its result once, and the
    // message arrives last even though every poll repeats the whole turn.
    expect(events.map(event => event.type)).toEqual(['tool-started', 'tool-completed', 'assistant'])
    expect(events[0]).toMatchObject({ name: 'bash' })
    expect(events[2]).toMatchObject({ content: [{ type: 'text', text: 'Done.' }] })
  })

  it('interrupts the owner turn when the caller aborts', async () => {
    const ipc = fakeIpc()
    const controller = new AbortController()
    let reads = 0
    const outcome = await runOwnedTurn({
      threadId: 'thread-1',
      text: 'long task',
      input: [],
      cwd: '/workspace',
      signal: controller.signal,
      emit: () => {},
      ipc,
      pollMs: 1,
      readTurns: async () => {
        reads += 1
        // The first read establishes the baseline; the owner's turn then
        // arrives, and the caller aborts while it runs.
        if (reads === 1) return [{ id: 'turn-1', status: 'completed', items: [] }]
        controller.abort()
        return [{ id: 'turn-2', status: 'inProgress', items: [] }]
      },
    })

    expect(ipc.interruptTurn).toHaveBeenCalledWith('thread-1', 'turn-2')
    expect(outcome).toMatchObject({ status: 'interrupted' })
  })

  it('still interrupts when the abort cancels the poll read itself', async () => {
    const ipc = fakeIpc()
    const controller = new AbortController()
    let reads = 0
    const outcome = await runOwnedTurn({
      threadId: 'thread-1',
      text: 'long task',
      input: [],
      cwd: '/workspace',
      signal: controller.signal,
      emit: () => {},
      ipc,
      pollMs: 1,
      readTurns: async () => {
        reads += 1
        if (reads === 1) return [{ id: 'turn-1', status: 'completed', items: [] }]
        controller.abort()
        throw new Error('the history read was canceled')
      },
    })

    expect(ipc.interruptTurn).toHaveBeenCalledWith('thread-1', undefined)
    expect(outcome).toMatchObject({ status: 'interrupted' })
  })

  it('reports a failed owner turn instead of a silent success', async () => {
    const ipc = fakeIpc()
    const outcome = await runOwnedTurn({
      threadId: 'thread-1',
      text: 'task',
      input: [],
      cwd: '/workspace',
      signal: new AbortController().signal,
      emit: () => {},
      ipc,
      pollMs: 1,
      readTurns: turns([
        [{ id: 'turn-1', status: 'completed', items: [] }],
        [{ id: 'turn-2', status: 'failed', items: [] }],
      ]),
    })

    expect(outcome).toMatchObject({ status: 'failed', turnId: 'turn-2' })
  })
})

describe('steerOwnedTurn', () => {
  it('sends the message and workspace the owner needs', async () => {
    const ipc = fakeIpc()
    await steerOwnedTurn(ipc, {
      threadId: 'thread-1',
      text: 'keep going',
      input: [{ type: 'text', text: 'keep going', text_elements: [] }],
      cwd: '/workspace',
    })

    expect(ipc.steerTurn).toHaveBeenCalledWith('thread-1', expect.objectContaining({
      text: 'keep going',
      cwd: '/workspace',
      input: [{ type: 'text', text: 'keep going', text_elements: [] }],
    }))
  })
})
