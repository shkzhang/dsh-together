/** Local diagnostics replay without entering the shared conversation transcript. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readInstructionTraces, recordInstructionTrace } from '../src/instruction-trace.ts'

it('replays exact instruction text in its own session and turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-instruction-trace-'))
  try {
    const system = { harness: 'claude', channel: 'system', text: 'Shared\n\nPrivate scope  \n' } as const
    const prefix = { harness: 'grok', channel: 'prefix', text: '\nAlternate delivery' } as const
    expect(await readInstructionTraces(root, 'a', 2)).toEqual([])
    recordInstructionTrace(root, 'a', 2, system)
    recordInstructionTrace(root, 'a', 2, prefix)
    recordInstructionTrace(root, '../a', 2, prefix)
    expect(await readInstructionTraces(root, 'a', 2)).toEqual([system, prefix])
    expect(await readInstructionTraces(root, '../a', 2)).toEqual([prefix])
    expect(await readInstructionTraces(root, 'a', 3)).toEqual([])
  } finally { await rm(root, { recursive: true, force: true }) }
})
