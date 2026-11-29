/** Pure `## `-section parsing shared by the Host notes tools and the notes panel. */

/** One `## `-headed notes entry; the text before the first heading has heading ''. */
export interface NotesEntry {
  readonly heading: string
  readonly body: string
}

/**
 * Split notes text into entries at line-start `## ` headings. The text before
 * the first heading is one entry whose heading is '' (omitted when blank).
 * @param content - Full notes text.
 * @returns Entries in file order.
 */
export function notesEntries(content: string): NotesEntry[] {
  const starts: number[] = []
  const pattern = /^## /gm
  for (let match = pattern.exec(content); match !== null; match = pattern.exec(content)) starts.push(match.index)
  const entries: NotesEntry[] = []
  const preamble = content.slice(0, starts.at(0) ?? content.length).trim()
  if (preamble !== '') entries.push({ heading: '', body: preamble })
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i] ?? 0
    const lineEnd = content.indexOf('\n', start)
    const headEnd = lineEnd === -1 ? content.length : lineEnd
    entries.push({
      heading: content.slice(start + 3, headEnd).trim(),
      body: content.slice(headEnd, starts[i + 1] ?? content.length).trim(),
    })
  }
  return entries
}

/**
 * @param entries - Entries from {@link notesEntries}, possibly edited.
 * @returns `## heading` plus body blocks, `\n\n`-joined with a trailing newline; the
 * heading-less preamble is written as plain text.
 */
export function serializeNotes(entries: readonly NotesEntry[]): string {
  if (entries.length === 0) return ''
  const blocks = entries.map(entry => (entry.heading === '' ? entry.body : `## ${entry.heading}\n\n${entry.body}`.trimEnd()))
  return `${blocks.join('\n\n')}\n`
}

/** UTC minute stamp written by every notes appender, `YYYY-MM-DD HH:mm`. */
export function notesStamp(now = new Date()): string {
  return now.toISOString().replace('T', ' ').slice(0, 16)
}
