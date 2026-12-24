import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SharedToolLease, publishTurnManifest } from '../src/shared-tool-turn.ts'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-shared-lease-'))
  roots.push(dir)
  return dir
}

describe('SharedToolLease close drain and orphan abort', () => {
  it('lets an accepted shared tool finish cleanly within the drain window before disposing', async () => {
    const dir = await tempDir()
    const lease = new SharedToolLease('sess-0', dir, 2_000)
    const dispose = vi.fn()
    lease.admission = { view: () => new Map(), dispose }
    publishTurnManifest(dir, 'sess-0', lease.turnId, [])
    lease.accepting = true

    const gate = Promise.withResolvers<void>()
    let sawAbortDuringWork = false
    const inFlight = lease.track(async () => {
      await gate.promise
      sawAbortDuringWork = lease.signal.aborted
      return 'done'
    })

    const closing = lease.close()
    expect(lease.accepting).toBe(false)
    expect(lease.signal.aborted).toBe(false)
    expect(dispose).not.toHaveBeenCalled()

    gate.resolve()
    await expect(inFlight).resolves.toBe('done')
    await closing

    expect(sawAbortDuringWork).toBe(false)
    expect(lease.signal.aborted).toBe(true)
    expect(dispose).toHaveBeenCalledOnce()
    await expect(stat(join(dir, 'shared-tools.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('aborts lease.signal when an orphaned shared tool exceeds the drain timeout', async () => {
    const dir = await tempDir()
    const lease = new SharedToolLease('sess-1', dir, 40)
    const dispose = vi.fn()
    lease.admission = { view: () => new Map(), dispose }
    publishTurnManifest(dir, 'sess-1', lease.turnId, [])
    lease.accepting = true

    let aborted = false
    const started = Promise.withResolvers<void>()
    const inFlight = lease.track(() => new Promise<void>((resolve) => {
      lease.signal.addEventListener('abort', () => {
        aborted = true
        resolve()
      }, { once: true })
      started.resolve()
    }))
    await started.promise

    expect(lease.signal.aborted).toBe(false)
    await lease.close()
    await inFlight

    expect(aborted).toBe(true)
    expect(lease.signal.aborted).toBe(true)
    expect(dispose).toHaveBeenCalledOnce()
    await expect(stat(join(dir, 'shared-tools.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('bounds close() with drain timeout when an orphaned tool ignores abort and never settles', async () => {
    const dir = await tempDir()
    const lease = new SharedToolLease('sess-2', dir, 40)
    const dispose = vi.fn()
    lease.admission = { view: () => new Map(), dispose }
    publishTurnManifest(dir, 'sess-2', lease.turnId, [])
    lease.accepting = true

    // Simulate an orphaned tool call that ignores AbortSignal and hangs forever.
    void lease.track(() => new Promise<void>(() => {}))

    const start = Date.now()
    await lease.close()
    const elapsed = Date.now() - start

    expect(lease.signal.aborted).toBe(true)
    expect(elapsed).toBeLessThan(1_000)
    expect(dispose).toHaveBeenCalledOnce()
    await expect(stat(join(dir, 'shared-tools.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
