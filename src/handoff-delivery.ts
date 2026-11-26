/** Local receipts for ACP handoff attempts. No prompt content is stored here. */
import { mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import type { ExternalHarnessId } from './contracts.ts'
import { atomicWriteJson } from './state.ts'

/** Prepare one receipt before native input is written. A previous attempt is never retried automatically. */
export async function beginHandoffDelivery(input: {
  readonly directory: string
  readonly harness: ExternalHarnessId
  readonly turn: number
  readonly sequence: number
  readonly nativeSessionId: string
  readonly transcriptDigest: string
}): Promise<{ readonly acknowledge: (stopReason: string) => Promise<void> }> {
  const directory = join(input.directory, 'delivery')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, `${input.harness}-${input.turn}-${input.sequence}.json`)
  const { directory: _directory, ...identity } = input
  const record = { schema: 'dsh.handoff.delivery.v1', ...identity, attemptedAt: new Date().toISOString() }
  let file: Awaited<ReturnType<typeof open>>
  try { file = await open(path, 'wx', 0o600) }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new Error('This handoff already has a delivery attempt; its prompt was not resent. Check the native session before retrying.')
    }
    throw error
  }
  try {
    await file.writeFile(`${JSON.stringify({ ...record, status: 'unconfirmed' }, null, 2)}\n`, 'utf8')
    await file.sync()
  } finally { await file.close() }
  if (process.platform !== 'win32') {
    for (const path of [directory, input.directory]) {
      const handle = await open(path, 'r')
      try { await handle.sync() }
      finally { await handle.close() }
    }
  }
  return { acknowledge: async stopReason => {
    await atomicWriteJson(path, { ...record, status: 'acknowledged', stopReason, acknowledgedAt: new Date().toISOString() })
  } }
}
