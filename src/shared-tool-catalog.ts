/**
 * Discovery and host-side execution of DSH's registered tools for sharing
 * with external harnesses over the federated MCP server.
 *
 * Discovery reads the tool registry's schemas; execution dispatches through
 * the registry's own pipeline (policy, gates, and approval included), so a
 * shared tool runs under exactly the same rules as a DSH-native call.
 * @module dsh-federated-harness/shared-tool-catalog
 */

import type { ServiceLookup } from './permissions.ts'

/** One shareable DSH tool as discovered from the registry. */
export interface DshToolCatalogEntry {
  readonly name: string
  readonly description: string
  /** JSON schema of the tool's parameters, as registered. */
  readonly parameters: unknown
}

interface ToolSchemasView {
  schemas(scope?: unknown): { name: string; description?: string; parameters?: unknown }[]
  execute(exec: {
    callId: string
    name: string
    arguments: unknown
    agent?: unknown
    signal: AbortSignal
  }): Promise<{ isError?: boolean; content?: { type: string; text?: string }[]; value?: unknown }>
}

/**
 * Enumerate every registered DSH tool with its schema. Order follows the
 * registry; an unavailable tool service yields an empty catalog.
 */
export function dshToolCatalog(lookup: ServiceLookup): DshToolCatalogEntry[] {
  const tools = (lookup as unknown as { get(name: string): unknown }).get('tools') as ToolSchemasView | undefined
  if (tools === undefined || typeof tools.schemas !== 'function') return []
  try {
    return tools.schemas().map(schema => ({
      name: schema.name,
      description: schema.description ?? '',
      parameters: schema.parameters ?? { type: 'object', properties: {} },
    }))
  } catch {
    return []
  }
}

/**
 * Execute one DSH tool on behalf of a shared-tool request. The call flows
 * through the registry pipeline (policy, guards, gates), so sharing a tool
 * never bypasses the rules a DSH-native call would run under.
 * @returns the flattened text of the tool's content blocks.
 */
export async function executeDshTool(
  lookup: ServiceLookup,
  options: {
    readonly name: string
    readonly arguments: unknown
    readonly agent?: unknown
    readonly signal: AbortSignal
    readonly callId: string
  },
): Promise<{ readonly ok: boolean; readonly text: string }> {
  const tools = (lookup as unknown as { get(name: string): unknown }).get('tools') as ToolSchemasView | undefined
  if (tools === undefined || typeof tools.execute !== 'function') {
    return { ok: false, text: 'the DSH tool service is unavailable' }
  }
  const result = await tools.execute({
    callId: options.callId,
    name: options.name,
    arguments: options.arguments,
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    signal: options.signal,
  })
  const text = (result.content ?? [])
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
  if (result.isError === true) return { ok: false, text: text === '' ? 'tool failed' : text }
  return { ok: true, text: text === '' ? JSON.stringify(result.value ?? null) : text }
}
