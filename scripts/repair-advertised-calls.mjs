/**
 * Repair a federated Session log whose assistant `tool-call` blocks disagree
 * with the `tool/call` row they advertise.
 *
 * The Claude adapter used to render one call twice: the assistant message
 * carried the product's own view of it (native name `Bash`, pretty-printed
 * input) while the `tool/call` row carried the DSH view the projector built
 * (`bash`, compact arguments). The v4 reader pairs the row with its
 * advertisement and rejects the whole log when the two spellings differ, so
 * such a Session stops loading entirely.
 *
 * The row is the authority: it is the rendering DSH's own Sessions store, and
 * every healthy federated log in this installation agrees with it. This script
 * rewrites the advertisement to the row's rendering — the same call with the
 * same arguments, so nothing the model acted on changes meaning.
 *
 * Usage:
 *   node repair-advertised-calls.mjs <session.v4.jsonl.zstd> [--apply]
 *
 * Without --apply the script only reports. A repaired log is validated through
 * the shipped session-format catalog before it replaces anything, and the
 * original is kept beside it.
 */

import { execFileSync } from 'node:child_process'
import { copyFileSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

const APP = '/Applications/DeepSeek Harness.app/Contents/Resources'
const catalogPath = `${APP}/app.asar/dsh/node_modules/@deepseek-ai/dsh-session-format-catalog/lib/index.js`

/**
 * Read the rows of one compressed Session log.
 * @param path - `.jsonl.zstd` or plain `.jsonl` log path.
 * @returns parsed rows in log order.
 */
function readRows(path) {
  const bytes = path.endsWith('.zstd')
    ? execFileSync('/usr/bin/env', ['zstd', '-dc', path], { maxBuffer: 1024 * 1024 * 1024 })
    : readFileSync(path)
  return bytes.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line))
}

/**
 * Validate rows exactly the way a history load does.
 * @param rows - complete log rows, header first.
 * @returns the restored event count.
 * @throws the reader's SessionFormatError when the log cannot be read back.
 */
async function validate(rows) {
  const { sessionFormatCatalog } = await import(catalogPath)
  const restore = sessionFormatCatalog.createRestore(rows[0], { recovery: 'strict', validation: 'current' })
  for (const row of rows.slice(1)) restore.decodeRow(row)
  return restore.finish().events.length
}

/**
 * Point each advertisement at the rendering its `tool/call` row settled on, in
 * both the message content and the stream record that mirrors it.
 * @param rows - complete log rows, header first.
 * @returns the calls that changed.
 */
function repair(rows) {
  const rowsByCall = new Map()
  for (const row of rows) {
    if (row.type === 'tool/call') rowsByCall.set(row.data?.callId, { name: row.data.name, arguments: row.data.arguments })
  }
  const changed = []
  for (const row of rows) {
    if (row.type !== 'assistant/message') continue
    for (const block of row.data?.message?.content ?? []) {
      if (block?.type !== 'tool-call') continue
      const source = rowsByCall.get(block.id)
      if (source === undefined) continue
      if (source.name === block.name && source.arguments === block.arguments) continue
      changed.push({
        seq: row.seq,
        callId: block.id,
        from: `${block.name} ${String(block.arguments).slice(0, 50)}`,
        to: `${source.name} ${String(source.arguments).slice(0, 50)}`,
      })
      block.name = source.name
      block.arguments = source.arguments
    }
    // The stream record repeats the same blocks; leaving it on the old
    // rendering would make the row disagree with its own snapshot.
    for (const entry of row.data?.stream ?? []) {
      const block = entry?.chunk?.block
      if (block?.type === 'tool-call') {
        const source = rowsByCall.get(block.id)
        if (source !== undefined) {
          block.name = source.name
          block.arguments = source.arguments
        }
      }
      if (entry?.type === 'tool-call-chunks') {
        const source = rowsByCall.get(entry.id)
        if (source !== undefined) {
          entry.name = source.name
          entry.args = [source.arguments]
        }
      }
    }
  }
  return changed
}

const target = process.argv[2]
if (target === undefined) {
  console.error('usage: node repair-advertised-calls.mjs <session.v4.jsonl.zstd> [--apply]')
  process.exit(2)
}
if (!existsSync(target)) {
  console.error(`repair-advertised-calls: no such log: ${target}`)
  process.exit(2)
}
const apply = process.argv.includes('--apply')
const rows = readRows(target)
const before = await validate(rows).then(events => ({ ok: true, events }), error => ({ ok: false, error: String(error.message ?? error) }))
if (before.ok) {
  console.log(JSON.stringify({ target, status: 'already-readable', events: before.events }))
  process.exit(0)
}
const changed = repair(rows)
const after = await validate(rows).then(events => ({ ok: true, events }), error => ({ ok: false, error: String(error.message ?? error) }))
const report = {
  target,
  status: after.ok ? 'repairable' : 'unrepairable',
  before: before.error,
  repairedCalls: changed.length,
  after,
  ...(apply && after.ok ? {} : { samples: changed.slice(0, 5) }),
}
console.log(JSON.stringify(report, null, 2))
if (!apply) process.exit(after.ok ? 0 : 1)
if (!after.ok) process.exit(1)

const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
const staged = join(dirname(target), `.${stamp}.repair.v4.jsonl`)
const packed = join(dirname(target), `.${stamp}.repair.v4.jsonl.zstd`)
writeFileSync(staged, rows.map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 })
writeFileSync(packed, execFileSync('/usr/bin/env', ['zstd', '-q', '-c', staged], { maxBuffer: 1024 * 1024 * 1024 }), { mode: 0o600 })
const revalidated = await validate(readRows(packed)).then(events => ({ ok: true, events }), error => ({ ok: false, error: String(error.message ?? error) }))
if (!revalidated.ok) {
  console.error(`repair-advertised-calls: staged log failed validation: ${revalidated.error}`)
  process.exit(1)
}
// The backup keeps the log's own name so restoring is a single move.
const backup = `${target}.before-advertisement-repair-${stamp}`
copyFileSync(target, backup)
renameSync(packed, target)
console.log(JSON.stringify({ target, backup, written: revalidated.events, repairedCalls: changed.length }))
