/**
 * Result-metadata synthesis for external-Harness tool rows.
 *
 * The stock chat groups and cards key on DSH's own tool vocabulary: a name in
 * the activity whitelist buckets the row into "commands"/"read"/"search"/…,
 * and the native cards (terminal, read, search) derive from the persisted
 * `tool/result` metadata the DSH tool presenters write. External Harnesses
 * have no presenter, so without this module every foreign row falls back to
 * the generic "已调用工具" bucket and card. Providers already rename their
 * tools onto the DSH vocabulary (Bash→bash, Read→read, …); this module
 * derives the matching metadata from the result text the product reported.
 */

/** Upper bound of parsed lines per card: a summary surface, not a pager. */
const MAX_META_LINES = 400

interface DerivedReadMeta {
  path: string
  offset: number
  lines: { number: number; text: string }[]
  totalLines: number
}

/** Claude Code's `Read` numbers every line as `<spaces><n>→<text>`. */
const NUMBERED_LINE = /^\s*(\d+)[→\t ]?(.*)$/

function parseArguments(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

function readMeta(args: Record<string, unknown>, output: string): DerivedReadMeta | undefined {
  const path = args.file_path
  if (typeof path !== 'string' || path.trim() === '') return undefined
  const lines: { number: number; text: string }[] = []
  for (const row of output.split(/\r?\n/)) {
    if (row.trim() === '') continue
    const match = NUMBERED_LINE.exec(row)
    if (match === null || match[1] === undefined || match[2] === undefined) continue
    const number = Number(match[1])
    if (!Number.isInteger(number) || number < 1) continue
    if (lines.length > 0 && number <= lines[lines.length - 1]!.number) continue
    if (lines.length >= MAX_META_LINES) break
    lines.push({ number, text: match[2] })
  }
  if (lines.length === 0) return undefined
  const argOffset: unknown = args.offset
  return {
    path,
    offset: typeof argOffset === 'number' && Number.isInteger(argOffset) && argOffset >= 1
      ? argOffset
      : lines[0]!.number,
    lines,
    totalLines: lines[lines.length - 1]!.number,
  }
}

/** Claude Code's `Grep` renders each hit as `path:line:content`. */
const GREP_HIT = /^(.+?):(\d+):(.*)$/

function grepMeta(output: string): { shape: 'matches'; truncated: boolean; total: number; files: { path: string; matches: { lineNumber: number; line: string }[] }[] } | undefined {
  const files = new Map<string, { lineNumber: number; line: string }[]>()
  let total = 0
  for (const text of output.split(/\r?\n/)) {
    if (text.trim() === '') continue
    const match = GREP_HIT.exec(text)
    if (match === null || match[1] === undefined || match[2] === undefined || match[3] === undefined) return undefined
    const path = match[1]
    const lineNumber = Number(match[2])
    if (path === '' || !Number.isInteger(lineNumber) || lineNumber < 1) return undefined
    if (total >= MAX_META_LINES) continue
    const group = files.get(path) ?? []
    group.push({ lineNumber, line: match[3] })
    files.set(path, group)
    total += 1
  }
  if (total === 0) return undefined
  return {
    shape: 'matches',
    truncated: false,
    total,
    files: [...files.entries()].map(([path, matches]) => ({ path, matches })),
  }
}

function pathsMeta(output: string): { shape: 'paths'; truncated: boolean; total: number; paths: string[] } | undefined {
  const paths = output.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
  if (paths.length === 0) return undefined
  if (paths.some(path => path.includes('\t') || /\s\s/.test(path))) return undefined
  return { shape: 'paths', truncated: false, total: paths.length, paths: paths.slice(0, MAX_META_LINES) }
}

/**
 * Derive the native card metadata for one settled tool row, or undefined to
 * keep the provider-supplied metadata (possibly none, so the generic card).
 */
export function deriveResultMeta(name: string, argumentsText: string, output: string): unknown {
  const args = parseArguments(argumentsText)
  if (name === 'read') {
    return readMeta(args, output)
  }
  if (name === 'grep') {
    return grepMeta(output) ?? pathsMeta(output)
  }
  if (name === 'glob') {
    return pathsMeta(output)
  }
  return undefined
}

/**
 * The card metadata one settled external tool row carries, shared by the root
 * transcript, projected subagent sessions and configured-member activity so a
 * call renders on the same card wherever it appears.
 * @param name - card-facing tool name.
 * @param argumentsText - JSON text of the call arguments.
 * @param output - result text the product reported.
 * @param isError - whether the call failed; failed rows keep only provider metadata.
 * @param provided - metadata the provider reported, which wins over derivation.
 * @returns the metadata to persist, or undefined for the generic card.
 */
export function toolResultMeta(name: string, argumentsText: string, output: string, isError: boolean, provided?: unknown): unknown {
  if (provided !== undefined) return provided
  return isError ? undefined : deriveResultMeta(name, argumentsText, output)
}
