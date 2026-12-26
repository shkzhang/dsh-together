/**
 * Display projection of ZCode's native tools onto the DSH tool cards. The DSH
 * client keys its tool rows on its own wire names (`bash`, `write`, `read`, …)
 * and derives each card from that name's argument fields, so a ZCode call
 * keeps its native identity (the call id stays the projector's native id)
 * while its name and arguments are presented through the card they fit. Calls
 * with no DSH counterpart keep the product's own name and arguments.
 * @module dsh-federated-harness/providers/zcode-tools
 */

/** One ZCode tool call as the DSH cards read it. */
export interface ZcodeToolDisplay {
  readonly name: string
  readonly arguments: unknown
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Copy the named fields the DSH card reads off one ZCode call's input.
 * @param input - native call input, when it parsed as an object.
 * @param fields - argument names the target card derives its view from.
 * @returns the card-shaped arguments object.
 */
function pick(input: unknown, fields: readonly string[]): Record<string, unknown> {
  const entry = record(input)
  const out: Record<string, unknown> = {}
  if (entry === undefined) return out
  for (const field of fields) {
    if (entry[field] !== undefined) out[field] = entry[field]
  }
  return out
}

/**
 * Present one ZCode tool call through the DSH card its arguments fit.
 * @param toolName - native tool name the model called.
 * @param input - native call input.
 * @returns the card-facing name and arguments; unknown tools pass through.
 */
export function zcodeToolDisplay(toolName: string, input: unknown): ZcodeToolDisplay {
  const query = string(record(input)?.query)
  switch (toolName) {
    case 'Bash': {
      const picked = pick(input, ['command', 'description', 'workdir'])
      if (picked.description === undefined) {
        const entry = record(input)
        const fallback = string(entry?.toolSummary) ?? string(entry?.explanation) ?? string(entry?.summary)
        if (fallback !== undefined) picked.description = fallback
      }
      return { name: 'bash', arguments: picked }
    }
    case 'Read':
      return { name: 'read', arguments: pick(input, ['file_path', 'offset', 'limit']) }
    case 'Write':
      return { name: 'write', arguments: pick(input, ['file_path', 'content']) }
    case 'Edit':
      return { name: 'edit', arguments: pick(input, ['file_path', 'old_string', 'new_string', 'replace_all']) }
    case 'Glob':
      return { name: 'glob', arguments: pick(input, ['pattern', 'path']) }
    case 'Grep':
      return { name: 'grep', arguments: pick(input, ['pattern', 'path', 'include']) }
    case 'WebFetch':
      return { name: 'web_fetch', arguments: pick(input, ['url', 'prompt']) }
    case 'WebSearch':
      // DSH's web card reads a `queries` array; ZCode names one `query`.
      return {
        name: 'web_search',
        arguments: query === undefined ? {} : { queries: [query] },
      }
    case 'TodoWrite':
      return { name: 'todo_write', arguments: pick(input, ['todos']) }
    default:
      return { name: toolName, arguments: input ?? {} }
  }
}
