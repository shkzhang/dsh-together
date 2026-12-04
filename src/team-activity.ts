/** Display-only projection of an external team member's native events. */
import { parseToolResultContent } from './tool-result-content.ts'
import type { HarnessEvent } from './contracts.ts'
import { toolResultMeta } from './tool-cards.ts'

/** One entry in the order it first appeared in the native turn. */
export type MemberActivityRow =
  | { readonly kind: 'text' | 'reasoning'; readonly text: string }
  | {
    readonly kind: 'tool'
    /** Native call id, stable while the row is live; absent on rows saved by older versions. */
    readonly id?: string
    readonly name: string
    readonly args: string
    readonly output?: string
    readonly isError?: boolean
    /** Original shared-tool metadata or metadata derived from native output. */
    readonly meta?: unknown
    readonly content?: import('@deepseek-ai/dsh-llm').ContentBlock[]
  }

const PREVIEW_CHARS = 4096

/** @param turn - DSH turn. @param step - DSH step. @param nativeId - Adapter call ID. @returns The member's session-local card ID. */
export function memberToolCallId(turn: number, step: number, nativeId: string): string {
  return `federated-member:${turn}:${step}:${nativeId}`
}

function preview(text: string): string {
  return text.length <= PREVIEW_CHARS ? text : `${text.slice(0, PREVIEW_CHARS)}…`
}

function argsText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? ''
}

/** The latest projected rows and a cursor allowing clients to skip unchanged data. */
export interface MemberActivitySnapshot {
  readonly revision: number
  readonly rows: readonly MemberActivityRow[]
}

/** Ordered member narration and tool activity; tool facts never enter the LLM stream. */
export class MemberActivity {
  private readonly rows: MemberActivityRow[] = []
  private readonly prose = new Map<string, number>()
  private readonly tools = new Map<string, number>()
  private revision = 0
  private processEnd = 0

  /** @param event - The next native event of this run. */
  accept(event: HarnessEvent): void {
    switch (event.type) {
      case 'assistant-delta': {
        if (event.text === '') return
        const kind = event.channel ?? 'text'
        const id = `${kind}/${event.id}`
        const old = this.rows[this.prose.get(id) ?? -1]
        this.write(this.prose, id, { kind, text: (old === undefined || old.kind === 'tool' ? '' : old.text) + event.text })
        return
      }
      case 'assistant': {
        const seen = new Map<string, number>()
        for (const [index, block] of event.content.entries()) {
          if (block.type === 'tool-call') {
            this.startTool(block.id.replace(/^(?:claude|codex):/u, ''), block.name, block.arguments)
            continue
          }
          if (block.type !== 'text' && block.type !== 'reasoning') continue
          const occurrence = seen.get(block.type) ?? 0
          seen.set(block.type, occurrence + 1)
          const streamed = event.blockIds?.[index] ?? (occurrence === 0 ? event.id : `${event.id}/${occurrence}`)
          this.write(this.prose, `${block.type}/${streamed}`, { kind: block.type, text: block.text })
        }
        if (event.phase === 'commentary') this.processEnd = this.rows.length
        return
      }
      case 'tool-started':
        this.startTool(event.id, event.name, argsText(event.arguments))
        return
      case 'tool-completed': {
        const previous = this.tool(event.id)
        if (previous?.output !== undefined) return
        const name = previous?.name ?? ''
        const args = event.presentationArguments ?? previous?.args ?? ''
        const output = preview(event.output)
        const meta = event.presentationMeta !== undefined ? event.presentationMeta : toolResultMeta(name, args, output, event.isError, event.meta)
        this.write(this.tools, event.id, { kind: 'tool', id: event.id, name, args, output, isError: event.isError,
          ...(meta === undefined ? {} : { meta }),
          ...(event.content === undefined ? {} : { content: [...event.content] }) })
        if (previous === undefined) this.processEnd = this.rows.length
        return
      }
      default:
        return
    }
  }

  private tool(id: string): Extract<MemberActivityRow, { kind: 'tool' }> | undefined {
    const row = this.rows[this.tools.get(id) ?? -1]
    return row?.kind === 'tool' ? row : undefined
  }

  private startTool(id: string, name: string, args: string): void {
    const previous = this.tool(id)
    if (previous?.name) return
    this.write(this.tools, id, { ...previous, kind: 'tool', id, name, args: preview(args) })
    if (previous === undefined) this.processEnd = this.rows.length
  }

  private write(index: Map<string, number>, id: string, row: MemberActivityRow): void {
    const position = index.get(id) ?? this.rows.length
    index.set(id, position)
    this.rows[position] = row
    this.revision += 1
  }

  /** @param after - Last client revision. @returns Only a changed live snapshot. */
  snapshot(after: number): MemberActivitySnapshot | null {
    return this.revision === after ? null : {
      revision: this.revision,
      rows: this.rows.map(row => row.kind === 'tool' ? row : { ...row, text: preview(row.text) }),
    }
  }

  /** @param completed - Whether the normal assistant row will carry the answer. @returns Display rows for replay. */
  process(completed: boolean): readonly MemberActivityRow[] {
    return this.rows.slice(0, completed ? this.processEnd : undefined)
      .map(row => row.kind === 'tool' ? row : { ...row, text: preview(row.text) })
  }

  /** @returns Only the answer, without the preceding live process. */
  answer(): readonly Exclude<MemberActivityRow, { kind: 'tool' }>[] {
    return this.rows.slice(this.processEnd).flatMap(row => row.kind === 'tool' || row.text === '' ? [] : [row])
  }
}

/** @param value - Untyped wire or replay rows. @returns Valid display rows only. */
export function parseMemberActivityRows(value: unknown): MemberActivityRow[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((row: unknown): MemberActivityRow[] => {
    if (typeof row !== 'object' || row === null || !('kind' in row)) return []
    if ((row.kind === 'text' || row.kind === 'reasoning') && 'text' in row && typeof row.text === 'string') {
      return [{ kind: row.kind, text: row.text }]
    }
    if (row.kind !== 'tool' || !('name' in row) || typeof row.name !== 'string'
      || !('args' in row) || typeof row.args !== 'string') return []
    const content = 'content' in row ? parseToolResultContent(row.content) : undefined
    return [{ kind: 'tool', name: row.name, args: row.args,
      ...(content === undefined ? {} : { content }),
      ...('id' in row && typeof row.id === 'string' ? { id: row.id } : {}),
      ...('output' in row && typeof row.output === 'string' ? { output: row.output } : {}),
      ...('isError' in row && typeof row.isError === 'boolean' ? { isError: row.isError } : {}),
      ...('meta' in row && row.meta !== undefined && row.meta !== null ? { meta: row.meta } : {}),
    }]
  })
}

/** @param value - Model replay response. @returns Display-only rows, including older tool traces, or null for other adapters. */
export function memberActivityFromReplay(value: unknown): readonly MemberActivityRow[] | null {
  if (typeof value !== 'object' || value === null || !('schema' in value) || value.schema !== 'dsh.team-native-turn.v1') return null
  if ('process' in value) return parseMemberActivityRows(value.process)
  if (!('events' in value) || !Array.isArray(value.events)) return []
  const activity = new MemberActivity()
  for (const event of value.events as readonly unknown[]) {
    if (typeof event !== 'object' || event === null || !('type' in event) || !('id' in event) || typeof event.id !== 'string') continue
    if (event.type === 'tool-started' && 'name' in event && typeof event.name === 'string' && 'arguments' in event) {
      activity.accept({ type: 'tool-started', id: event.id, name: event.name, arguments: event.arguments })
    } else if (event.type === 'tool-completed' && 'output' in event && typeof event.output === 'string'
      && 'isError' in event && typeof event.isError === 'boolean') {
      activity.accept({ type: 'tool-completed', id: event.id, output: event.output, isError: event.isError })
    }
  }
  return activity.process(false)
}
