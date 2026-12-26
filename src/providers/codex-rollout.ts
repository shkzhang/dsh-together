/** Read failed local commands and App Server item anchors from a Codex rollout. */
import { Buffer } from 'node:buffer'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { codexUsage } from './codex-usage.ts'

const MAX_TAIL_BYTES = 4 * 1024 * 1024

interface FailedCommand {
  readonly id: string
  readonly command: string
  readonly cwd?: string
  readonly exitCode: number
  readonly output: string
  readonly callPosition: number
  readonly resultPosition: number
}

/** Evidence in one bounded read of the requested turn. */
export interface CodexRolloutTurn {
  readonly anchors: ReadonlyMap<string, number>
  readonly failures: readonly FailedCommand[]
  readonly usage?: TokenUsage
}

const EMPTY_TURN: CodexRolloutTurn = { anchors: new Map(), failures: [] }

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function parse(line: string): Record<string, unknown> | undefined {
  try { return record(JSON.parse(line)) }
  catch (_error: unknown) { return undefined } // A partially written or malformed record is not evidence.
}

/** Bounded reader for the current turn; unchanged rollout bytes reuse the previous parse. */
export class CodexRolloutReader {
  private cached: { readonly path: string; readonly turnId: string; readonly stamp: string; readonly turn: CodexRolloutTurn } | undefined

  /**
   * Read the thread's own rollout tail, excluding records from adjacent turns.
   * @param path - Absolute rollout path returned by the local App Server.
   * @param threadId - The App Server's thread ID.
   * @param turnId - The App Server's turn ID.
   * @returns Native item positions and confirmed nonzero `exec_command` results.
   */
  async read(path: string, threadId: string, turnId: string): Promise<CodexRolloutTurn> {
    if (!isAbsolute(path) || !basename(path).startsWith('rollout-') || !basename(path).endsWith(`-${threadId}.jsonl`)) return EMPTY_TURN
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
      try {
        const stat = await file.stat({ bigint: true })
        if (!stat.isFile()) return EMPTY_TURN
        const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
        if (this.cached?.path === path && this.cached.turnId === turnId && this.cached.stamp === stamp) return this.cached.turn
        const size = Number(stat.size)
        if (!Number.isSafeInteger(size)) return EMPTY_TURN
        const buffer = Buffer.alloc(Math.min(size, MAX_TAIL_BYTES))
        const offset = size - buffer.length
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
        const lines = buffer.toString('utf8', 0, bytesRead).split('\n')
        if (offset > 0) lines.shift()
        const turn = rolloutTurn(lines, threadId, turnId)
        if (bytesRead === buffer.length) this.cached = { path, turnId, stamp, turn }
        return turn
      } finally {
        await file.close()
      }
    } catch (_error: unknown) {
      // Rollouts are optional and can be rotated or inaccessible to this host.
      return EMPTY_TURN
    }
  }
}

function rolloutTurn(lines: readonly string[], threadId: string, turnId: string): CodexRolloutTurn {
  let inTurn = false
  let usage: TokenUsage | undefined
  const anchors = new Map<string, number>()
  const calls = new Map<string, Pick<FailedCommand, 'command' | 'cwd' | 'callPosition'>>()
  const results = new Map<string, FailedCommand>()
  for (const [position, line] of lines.entries()) {
    const row = parse(line)
    const item = record(row?.payload)
    if (item === undefined) continue
    // A long turn can start before the bounded tail. Only self-identifying
    // records are safe to use without a task_started marker.
    if (row?.type === 'token_usage_record' && item.turn_id === turnId && item.thread_id === threadId) {
      usage = codexUsage(item.turn_token_usage) ?? usage
      continue
    }
    if (row?.type === 'event_msg' && item.type === 'task_started') {
      if (inTurn) break
      inTurn = item.turn_id === turnId
      continue
    }
    if (!inTurn) continue
    if (row?.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(String(item.type)) && item.turn_id === turnId) break
    const id = anchorId(row?.type, item, turnId)
    if (id !== undefined && !anchors.has(id)) anchors.set(id, position)
    if (row?.type !== 'response_item' || typeof item.call_id !== 'string' || item.call_id === '') continue
    if (item.type === 'function_call' && item.name === 'exec_command' && typeof item.arguments === 'string') {
      const args = parse(item.arguments)
      if (typeof args?.cmd !== 'string') continue
      calls.set(item.call_id, { command: args.cmd, callPosition: position, ...(typeof args.workdir === 'string' ? { cwd: args.workdir } : {}) })
    } else if (item.type === 'function_call_output' && typeof item.output === 'string') {
      const call = calls.get(item.call_id)
      if (call === undefined) continue
      const header = /^Chunk ID: [^\r\n]+\r?\nWall time: [^\r\n]+\r?\nProcess exited with code (-?\d+)\r?\n(?:Original token count: \d+\r?\n)?(?:Final )?[Oo]utput:\r?\n/u.exec(item.output)
      const exitCode = Number(header?.[1])
      if (header === null || !Number.isSafeInteger(exitCode) || exitCode === 0) continue
      results.set(item.call_id, { id: item.call_id, ...call, exitCode, resultPosition: position, output: item.output.slice(header[0].length) })
    }
  }
  return {
    anchors, failures: [...results.values()].sort((a, b) => a.callPosition - b.callPosition),
    ...(usage === undefined ? {} : { usage }),
  }
}

function anchorId(rowType: unknown, item: Record<string, unknown>, turnId: string): string | undefined {
  let id: unknown
  if (rowType === 'event_msg' && (item.type === 'item_started' || item.type === 'item_completed')) {
    if (item.turn_id === turnId) id = record(item.item)?.id
  } else if (rowType === 'response_item') {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') id = item.call_id
    else if (item.type === 'reasoning' || (item.type === 'message' && item.role === 'assistant')) id = item.id
  }
  return typeof id === 'string' && id !== '' ? id : undefined
}
