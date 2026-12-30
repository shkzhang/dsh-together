/** Durable, per-call receipts for tools executed by the federated MCP bridge. */
import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ExternalHarnessId, HarnessEvent, HarnessToolCompletedEvent } from './contracts.ts'
import { federatedBuiltinToolName, sharedDshToolName } from './shared-tool-catalog.ts'
import { unwrapFederatedProxyCall } from './tool-exposure.ts'
import { isToolResultContent } from './tool-result-content.ts'

/** Original registry output. Attachment blocks and presentation metadata are preserved for standard tool/result publication. */
export interface SharedToolResult {
  readonly ok: boolean
  readonly text: string
  readonly content?: readonly ContentBlock[]
  readonly meta?: JsonValue
}

/** One authentic bridge execution, recorded before its MCP response is released. */
export interface SharedToolReceipt {
  readonly id: string
  readonly sessionId: string
  readonly turn: number
  readonly tool: string
  readonly arguments: string
  readonly result: SharedToolResult
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

const receiptSchema = z.object({
  id: z.uuid(), sessionId: z.string(), turn: z.number().int().nonnegative(), tool: z.string().min(1), arguments: z.string().refine(value => {
    try { return object(JSON.parse(value)) !== undefined }
    catch (error) { return false /* Corrupt durable arguments cannot become a display call. */ }
  }),
  result: z.object({ ok: z.boolean(), text: z.string(), content: z.array(z.custom<ContentBlock>(isToolResultContent)).optional(), meta: z.json().optional() }),
})

/**
 * Persist the complete result and return a correlation marker for text-only MCP clients.
 * @param directory - Executing Session's handoff directory.
 * @param sessionId - Executing root or configured-member identity.
 * @param turn - Current DSH turn.
 * @param tool - Admitted bare DSH tool name.
 * @param args - Arguments actually dispatched to the registry.
 * @param result - Settled registry output; this function never executes a tool.
 * @returns Small text marker that the external Harness can echo verbatim.
 */
export function recordSharedToolResult(directory: string, sessionId: string, turn: number, tool: string, args: unknown, result: SharedToolResult): string {
  const id = randomUUID()
  const root = join(directory, 'shared-tool-results')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const receipt: SharedToolReceipt = { id, sessionId, turn, tool, arguments: JSON.stringify(args), result }
  writeFileSync(join(root, `${id}.json`), JSON.stringify(receipt), { flag: 'wx', mode: 0o600 })
  return `[dsh-shared-result:${id}]`
}

/** Durable receipt reader shared by the root and its native sidechain projectors. */
export class SharedToolReceipts {
  constructor(private readonly directory: string, private readonly sessionId: string, private readonly turn: number | (() => number)) {}

  /**
   * Resolve exact markers, never text similarity. File/schema failures leave the native result intact.
   * @param owner - Stable call identity, scoped to its destination Session.
   * @param output - Native output or a serialized MCP/wrapper result.
   * @returns Authentic current-turn results, each belonging to this display owner only.
   */
  take(owner: string, output: string): SharedToolReceipt[] {
    const found: SharedToolReceipt[] = []
    for (const id of new Set([...output.matchAll(/\[dsh-shared-result:([0-9a-f-]{36})\]/gu)].map(match => match[1]))) {
      if (id === undefined || !z.uuid().safeParse(id).success) continue
      const root = join(this.directory, 'shared-tool-results')
      let raw: unknown
      try { raw = JSON.parse(readFileSync(join(root, `${id}.json`), 'utf8')) }
      catch (error) { continue /* Missing or incomplete receipts never invent a local tool result. */ }
      const parsed = receiptSchema.safeParse(raw)
      if (!parsed.success) continue
      const receipt = parsed.data
      if (receipt.id !== id || receipt.turn !== (typeof this.turn === 'number' ? this.turn : this.turn()) || receipt.sessionId !== this.sessionId) continue
      const claimPath = join(root, `${id}.owner`)
      const temporary = `${claimPath}.${randomUUID()}.tmp`
      try {
        writeFileSync(temporary, owner, { flag: 'wx', mode: 0o600 })
        linkSync(temporary, claimPath)
      }
      catch (error) {
        if (object(error)?.code !== 'EEXIST') continue
        try { if (readFileSync(claimPath, 'utf8') !== owner) continue }
        catch (failure) { continue /* A claim must be readable before its result is used. */ }
      } finally {
        try { rmSync(temporary, { force: true }) }
        catch (error) { /* A leftover private claim file cannot claim a receipt. */ }
      }
      found.push({ ...receipt, result: {
        ok: receipt.result.ok, text: receipt.result.text,
        ...(receipt.result.content === undefined ? {} : { content: receipt.result.content }),
        ...(receipt.result.meta === undefined ? {} : { meta: receipt.result.meta }),
      } })
    }
    return found
  }
}

/**
 * Map shared results without executing tools. Direct calls retain their native IDs;
 * wrappers retain their own row and gain a separate pair for each real bridge call.
 */
export class SharedToolEventMapper {
  private readonly calls = new Map<string, { name: string; original: string; args: unknown }>()
  private readonly completed = new Set<string>()

  constructor(private readonly harness: ExternalHarnessId, private readonly names: ReadonlySet<string>,
    private readonly receipts: SharedToolReceipts, private readonly owner: string,
    private readonly onDelivered?: (receipt: SharedToolReceipt, output: string) => void) {}

  private name(name: string): string {
    const shared = sharedDshToolName(this.harness, name)
    if (shared !== undefined && this.names.has(shared)) return shared
    return federatedBuiltinToolName(name) ?? name
  }

  private sameReceiptArgs(callArgs: unknown, receiptArgs: unknown): boolean {
    if (isDeepStrictEqual(callArgs, receiptArgs)) return true
    const callObject = object(callArgs)
    const receiptObject = object(receiptArgs)
    if (callObject === undefined || receiptObject === undefined) return false
    // Antigravity injects `toolSummary` into ACP rawInput while stripping it before MCP dispatch.
    if (!('toolSummary' in callObject) || 'toolSummary' in receiptObject) return false
    const { toolSummary: _ignored, ...rest } = callObject
    return isDeepStrictEqual(rest, receiptObject)
  }

  private args(value: unknown): unknown {
    if (typeof value !== 'string') return value
    try { return JSON.parse(value) }
    catch (error) { return value /* Invalid native arguments cannot match a registry object. */ }
  }

  /** @param event - Native execution fact. @returns Display facts, with raw DSH results where a receipt verifies them. */
  accept(event: HarnessEvent): HarnessEvent[] {
    if (event.type === 'assistant') return [{ ...event, content: event.content.map(block => {
      if (block.type !== 'tool-call') return block
      const id = block.id.replace(/^(?:claude|codex):/u, '')
      const parsedArgs = this.args(block.arguments)
      const unwrapped = unwrapFederatedProxyCall(block.name, parsedArgs)
      const effectiveName = unwrapped?.name ?? block.name
      const effectiveArgs = unwrapped !== undefined ? unwrapped.arguments : parsedArgs
      const name = this.name(effectiveName)
      this.calls.set(id, { name, original: effectiveName, args: effectiveArgs })
      if (unwrapped !== undefined) {
        return {
          ...block,
          name,
          arguments: JSON.stringify(effectiveArgs),
        }
      }
      return { ...block, name }
    }) }]
    if (event.type === 'tool-args-delta') return [{ ...event, name: this.name(event.name) }]
    if (event.type === 'tool-started') {
      const parsedArgs = this.args(event.arguments)
      const unwrapped = unwrapFederatedProxyCall(event.name, parsedArgs)
      const effectiveName = unwrapped?.name ?? event.name
      const effectiveArgs = unwrapped !== undefined ? unwrapped.arguments : parsedArgs
      const name = this.name(effectiveName)
      this.calls.set(event.id, { name, original: effectiveName, args: effectiveArgs })
      return unwrapped !== undefined
        ? [{ ...event, name, arguments: effectiveArgs }]
        : [{ ...event, name }]
    }
    if (event.type !== 'tool-completed') return [event]
    if (this.completed.has(event.id)) return []
    this.completed.add(event.id)
    const call = this.calls.get(event.id)
    const receipts = this.receipts.take(`${this.owner}:${event.id}`, event.output)
    if (!event.isError) {
      for (const entry of receipts) if (entry.result.ok) this.onDelivered?.(entry, event.output)
    }
    const receipt = receipts[0]
    if (receipts.length === 1 && receipt !== undefined && call?.name === receipt.tool && call.name !== call.original
      && this.sameReceiptArgs(call.args, this.args(receipt.arguments))) {
      return [this.result(event.id, receipt, event)]
    }
    const output = receipts.reduce((text, entry) => text.replaceAll(`[dsh-shared-result:${entry.id}]`, ''), event.output).trimEnd()
    return [{ ...event, output }, ...receipts.flatMap(entry => {
      const id = `dsh-shared:${entry.id}`
      return [
        { type: 'tool-started' as const, id, historyItem: false as const, name: entry.tool, arguments: JSON.parse(entry.arguments) },
        this.result(id, entry),
      ]
    })]
  }

  private result(id: string, receipt: SharedToolReceipt, native?: HarnessToolCompletedEvent): HarnessToolCompletedEvent {
    return {
      type: 'tool-completed', id, output: receipt.result.text, isError: !receipt.result.ok,
      presentationArguments: receipt.arguments,
      ...(receipt.result.content === undefined ? {} : { content: receipt.result.content }),
      ...(receipt.result.meta === undefined ? {} : { presentationMeta: receipt.result.meta }),
      meta: { federatedSharedReceipt: receipt.id, ...(native?.meta ?? {}) },
    }
  }
}
