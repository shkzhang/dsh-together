/** Local diagnostic records, kept outside the shared transcript and model history. */
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { InstructionTrace } from './invocations.ts'
import { parseInstructionTraces } from './invocations.ts'

function location(root: string, sessionId: string, turn: number): { directory: string; file: string } {
  if (!Number.isSafeInteger(turn) || turn < 0) throw new Error('Invalid instruction trace turn')
  const directory = join(root, 'instruction-traces', createHash('sha256').update(sessionId).digest('hex'))
  return { directory, file: join(directory, `${turn}.jsonl`) }
}

/** Record one provider submission without modifying any Session message. */
export function recordInstructionTrace(root: string, sessionId: string, turn: number, trace: InstructionTrace): void {
  const { directory, file } = location(root, sessionId, turn)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  appendFileSync(file, `${JSON.stringify(trace)}\n`, { encoding: 'utf8', mode: 0o600 })
}

/** Read one Session turn for the diagnostic card, or no records if never enabled. */
export async function readInstructionTraces(root: string, sessionId: string, turn: number): Promise<readonly InstructionTrace[]> {
  const { file } = location(root, sessionId, turn)
  let raw: string
  try { raw = await readFile(file, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return parseInstructionTraces(raw.split('\n').filter(Boolean).map(line => JSON.parse(line)))
}
