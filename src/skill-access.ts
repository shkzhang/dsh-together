/**
 * DSH-skill access for external harnesses. A federated leg carries the DSH
 * skill catalog (one description line per skill) but no way to open one: the
 * full component vocabularies and protocols live in skill bodies that only
 * DSH-native models receive. This module closes that gap from two sides —
 * `dsh_skill_read` lets a harness pull any skill's body or companion resource
 * files on demand with UTF-8 byte pagination, and the materializer copies
 * named skills into each harness's own skills directory so they read as native
 * skills with the same managed-marker policy as the plugin's own skills.
 * @module dsh-federated-harness/skill-access
 */

import { mkdir, open, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ServiceLookup } from './permissions.ts'

/** Default byte page size: matches dsh_notes_read / dsh_context_read and stays under common MCP truncation limits. */
export const DEFAULT_SKILL_PAGE_BYTES = 16 * 1024

/** Minimum page size accepted by `dsh_skill_read`. */
export const MIN_SKILL_PAGE_BYTES = 256

/** Maximum byte page size accepted by `dsh_skill_read`. */
export const MAX_SKILL_PAGE_BYTES = 96 * 1024

/** Bytes inspected at the head of a companion resource file to detect binary data. */
const BINARY_SNIFF_BYTES = 4096

/** Maximum entries rendered in one directory listing or companion resource summary. */
const MAX_DIR_LISTING_ENTRIES = 200
const MAX_COMPANION_SUMMARY_ENTRIES = 16

/** Directory and boilerplate names omitted from companion resource summaries. */
const IGNORED_SUMMARY_ENTRIES = new Set([
  'SKILL.md',
  'node_modules',
  'lib',
  'dist',
  'coverage',
  'vendor',
  'src',
  'tests',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  'tsdown.config.ts',
  'vitest.config.ts',
  'cordis.patch.yml',
])

/** Standard skill companion directories ordered first in summaries. */
const PRIORITY_RESOURCE_DIRS = new Set(['references', 'assets', 'scripts', 'templates', 'data', 'resources'])

/** Directory names skipped when browsing a skill's resource directory. */
const SKIPPED_BROWSE_ENTRIES = new Set(['.git', 'node_modules', '.DS_Store'])

/** Marker line the managed writer refuses to overwrite foreign files without. */
const SKILL_MANAGED_MARKER = '<!-- managed-by: dsh-federated-harness -->'

/** The registry surface this module reads, resolved from the host context. */
interface SkillsService {
  get(name: string, options?: DshSkillLookupOptions): Promise<SkillBody | undefined>
  list(options?: DshSkillLookupOptions): Promise<readonly { name: string }[]>
}

/** The caller's workspace and registry view, shared by discovery and loading. */
export interface DshSkillLookupOptions {
  readonly cwd?: string | undefined
  readonly scope?: Agent | undefined
  readonly signal?: AbortSignal | undefined
}

/** Lookup options plus optional companion-resource path and UTF-8 byte paging window. */
export interface DshSkillReadOptions extends DshSkillLookupOptions {
  /** Optional relative path within the skill's resource directory (file to read or directory to list). */
  readonly resource?: string | undefined
  /** Starting UTF-8 byte offset (default 0, aligned to UTF-8 code-point boundaries). */
  readonly offset?: number | undefined
  /** Maximum UTF-8 bytes per page (default 16384, clamped to 256–98304). */
  readonly limit?: number | undefined
}

/** The definition slice the registry returns for one loaded skill. */
export interface SkillBody {
  readonly name: string
  readonly description?: string
  readonly content: string
  readonly invocation?: { readonly modelInvocable: boolean }
  /** Directory the skill's relative links (references, assets) resolve against. */
  readonly resourceBase?: { readonly kind: string; readonly path: string }
}

interface Utf8Page {
  readonly total: number
  readonly requestedOffset: number
  readonly offset: number
  readonly end: number
  readonly hasMore: boolean
  readonly pastEnd: boolean
  readonly text: string
}

function isUtf8Continuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80
}

function utf8Start(buffer: Uint8Array, start: number): number {
  let index = start
  while (index < buffer.length && isUtf8Continuation(buffer[index]!)) index += 1
  return index
}

function utf8End(buffer: Uint8Array, end: number): number {
  let index = Math.min(end, buffer.length)
  while (index > 0 && index < buffer.length && isUtf8Continuation(buffer[index]!)) index -= 1
  return index
}

function normalizeOffset(offset: number | undefined): number {
  if (typeof offset !== 'number' || !Number.isFinite(offset) || offset <= 0) return 0
  return Math.floor(offset)
}

function normalizeLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return DEFAULT_SKILL_PAGE_BYTES
  return Math.min(Math.max(Math.floor(limit), MIN_SKILL_PAGE_BYTES), MAX_SKILL_PAGE_BYTES)
}

function sliceUtf8BufferPage(buffer: Buffer, offsetArg?: number, limitArg?: number): Utf8Page {
  const total = buffer.length
  const requestedOffset = normalizeOffset(offsetArg)
  if (total === 0) {
    return { total: 0, requestedOffset, offset: 0, end: 0, hasMore: false, pastEnd: false, text: '' }
  }
  if (requestedOffset >= total) {
    return { total, requestedOffset, offset: total, end: total, hasMore: false, pastEnd: true, text: '' }
  }
  const begin = utf8Start(buffer, requestedOffset)
  if (begin >= total) {
    return { total, requestedOffset, offset: total, end: total, hasMore: false, pastEnd: true, text: '' }
  }
  const limit = normalizeLimit(limitArg)
  const rawEnd = Math.min(begin + limit, total)
  const end = rawEnd < total ? Math.max(begin, utf8End(buffer, rawEnd)) : total
  return {
    total,
    requestedOffset,
    offset: begin,
    end,
    hasMore: end < total,
    pastEnd: false,
    text: buffer.subarray(begin, end).toString('utf8'),
  }
}

async function readFileUtf8Page(
  filePath: string,
  displayPath: string,
  offsetArg?: number,
  limitArg?: number,
): Promise<{ readonly ok: true; readonly page: Utf8Page } | { readonly ok: false; readonly text: string }> {
  const handle = await open(filePath, 'r')
  try {
    const info = await handle.stat()
    const total = info.size
    const requestedOffset = normalizeOffset(offsetArg)
    if (total === 0) {
      return {
        ok: true,
        page: { total: 0, requestedOffset, offset: 0, end: 0, hasMore: false, pastEnd: false, text: '' },
      }
    }
    // Sniff the head for NUL bytes so binary assets fail clearly instead of returning garbled UTF-8.
    const sniffLen = Math.min(BINARY_SNIFF_BYTES, total)
    const sniffBuf = Buffer.alloc(sniffLen)
    const sniffRead = await handle.read(sniffBuf, 0, sniffLen, 0)
    if (sniffBuf.subarray(0, sniffRead.bytesRead).includes(0)) {
      return {
        ok: false,
        text: `DSH skill resource "${displayPath}" is a binary file (${String(total)} bytes) and cannot be read as text; path: ${filePath}`,
      }
    }
    if (requestedOffset >= total) {
      return {
        ok: true,
        page: { total, requestedOffset, offset: total, end: total, hasMore: false, pastEnd: true, text: '' },
      }
    }
    const limit = normalizeLimit(limitArg)
    // Read up to 6 extra bytes (at most 3 leading continuation bytes + trailing codepoint lookahead).
    const chunkLen = Math.min(limit + 6, total - requestedOffset)
    const chunk = Buffer.alloc(chunkLen)
    const { bytesRead } = await handle.read(chunk, 0, chunkLen, requestedOffset)
    const loaded = chunk.subarray(0, bytesRead)
    const leadSkip = utf8Start(loaded, 0)
    const begin = requestedOffset + leadSkip
    if (begin >= total || leadSkip >= loaded.length) {
      return {
        ok: true,
        page: { total, requestedOffset, offset: total, end: total, hasMore: false, pastEnd: true, text: '' },
      }
    }
    const avail = Math.min(limit, loaded.length - leadSkip)
    const sliceEnd = leadSkip + avail
    const reachedEof = requestedOffset + sliceEnd >= total
    const endInChunk = reachedEof ? sliceEnd : Math.max(leadSkip, utf8End(loaded, sliceEnd))
    const end = requestedOffset + endInChunk
    return {
      ok: true,
      page: {
        total,
        requestedOffset,
        offset: begin,
        end,
        hasMore: end < total,
        pastEnd: false,
        text: loaded.subarray(leadSkip, endInChunk).toString('utf8'),
      },
    }
  } finally {
    await handle.close()
  }
}

function formatPagedText(
  page: Utf8Page,
  target: { readonly name: string; readonly resource?: string },
): string {
  const subject = target.resource === undefined ? 'skill' : `skill resource "${target.resource}"`
  if (page.pastEnd) {
    return `(offset ${String(page.requestedOffset)} is past the end of ${String(page.total)} bytes for ${subject} — start over at offset 0)`
  }
  if (page.total === 0 && target.resource !== undefined) {
    return `(skill resource "${target.resource}" is empty)`
  }
  if (page.hasMore) {
    const nextCall = target.resource === undefined
      ? `dsh_skill_read({ name: ${JSON.stringify(target.name)}, offset: ${String(page.end)} })`
      : `dsh_skill_read({ name: ${JSON.stringify(target.name)}, resource: ${JSON.stringify(target.resource)}, offset: ${String(page.end)} })`
    return `${page.text}\n\n[${subject} page ended at byte ${String(page.end)} of ${String(page.total)} — continue with ${nextCall}]`
  }
  if (page.offset > 0) {
    return `${page.text}\n\n[end of ${subject} (bytes ${String(page.offset)}–${String(page.end)} of ${String(page.total)})]`
  }
  return page.text
}

function isContainedRelative(rel: string): boolean {
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function toPosixRelative(rel: string): string {
  return rel === '' ? '.' : rel.replaceAll('\\', '/')
}

/** Build a compact one-line summary of companion resources under a skill directory. */
async function summarizeCompanionResources(baseDir: string): Promise<string | undefined> {
  try {
    const realBase = await realpath(baseDir)
    const entries = await readdir(realBase, { withFileTypes: true })
    const dirs: { name: string; priority: number; label: string }[] = []
    const files: string[] = []
    for (const entry of entries) {
      if (entry.name.startsWith('.') || IGNORED_SUMMARY_ENTRIES.has(entry.name)) continue
      let isDir = entry.isDirectory()
      let isFile = entry.isFile()
      if (entry.isSymbolicLink()) {
        try {
          const target = await realpath(join(realBase, entry.name))
          if (!isContainedRelative(relative(realBase, target))) continue
          const targetInfo = await stat(target)
          isDir = targetInfo.isDirectory()
          isFile = targetInfo.isFile()
        } catch {
          continue
        }
      }
      if (isDir) {
        try {
          const children = (await readdir(join(realBase, entry.name))).filter(name => !name.startsWith('.'))
          if (children.length === 0) continue
          dirs.push({
            name: entry.name,
            priority: PRIORITY_RESOURCE_DIRS.has(entry.name) ? 0 : 1,
            label: `${entry.name}/ (${String(children.length)})`,
          })
        } catch {
          // Skip unreadable subdirectories when summarizing.
        }
      } else if (isFile) {
        files.push(entry.name)
      }
    }
    dirs.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name))
    files.sort((a, b) => a.localeCompare(b))
    const labels = [...dirs.map(dir => dir.label), ...files]
    if (labels.length === 0) return undefined
    const shown = labels.slice(0, MAX_COMPANION_SUMMARY_ENTRIES)
    const extra = labels.length - shown.length
    return extra > 0 ? `${shown.join(', ')} (+${String(extra)} more)` : shown.join(', ')
  } catch {
    return undefined
  }
}

async function listResourceDirectory(
  realTarget: string,
  realBase: string,
  skillName: string,
  displayPath: string,
): Promise<string> {
  const entries = await readdir(realTarget, { withFileTypes: true })
  const dirs: string[] = []
  const files: string[] = []
  for (const entry of entries) {
    if (SKIPPED_BROWSE_ENTRIES.has(entry.name)) continue
    const childPath = join(realTarget, entry.name)
    const childRel = relative(realBase, childPath)
    if (!isContainedRelative(childRel)) continue
    let isDir = entry.isDirectory()
    if (entry.isSymbolicLink()) {
      try {
        const resolved = await realpath(childPath)
        if (!isContainedRelative(relative(realBase, resolved))) continue
        isDir = (await stat(resolved)).isDirectory()
      } catch {
        continue
      }
    }
    const posix = childRel.replaceAll('\\', '/')
    if (isDir) dirs.push(`${posix}/`)
    else files.push(posix)
  }
  dirs.sort((a, b) => a.localeCompare(b))
  files.sort((a, b) => a.localeCompare(b))
  const all = [...dirs, ...files]
  if (all.length === 0) {
    return `Resources in "${skillName}" (${displayPath}): (empty directory)`
  }
  const shown = all.slice(0, MAX_DIR_LISTING_ENTRIES)
  const omitted = all.length - shown.length
  const lines = [
    `Resources in "${skillName}" (${displayPath}):`,
    ...shown.map(item => `- ${item}`),
  ]
  if (omitted > 0) lines.push(`... (+${String(omitted)} more entries)`)
  lines.push('', `Read a file with dsh_skill_read({ name: ${JSON.stringify(skillName)}, resource: "<path>" }).`)
  return lines.join('\n')
}

async function readSkillResource(
  skill: SkillBody,
  rawResource: string,
  options: DshSkillReadOptions,
): Promise<{ readonly ok: boolean; readonly text: string }> {
  const base = skill.resourceBase
  if (base === undefined || base.kind !== 'directory' || base.path === '') {
    return { ok: false, text: `DSH skill "${skill.name}" does not have a local resource directory` }
  }
  if (rawResource.includes('\0')) {
    return { ok: false, text: 'resource path must not contain NUL bytes' }
  }
  if (isAbsolute(rawResource) || /^[a-zA-Z]:/.test(rawResource) || rawResource.startsWith('\\\\') || rawResource.startsWith('/')) {
    return { ok: false, text: `resource path "${rawResource}" must be relative to the skill directory` }
  }
  options.signal?.throwIfAborted()
  const baseDir = resolve(base.path)
  const normalizedInput = rawResource.replaceAll('\\', '/')
  const candidate = resolve(baseDir, normalizedInput)
  const lexicalRel = relative(baseDir, candidate)
  if (!isContainedRelative(lexicalRel)) {
    return { ok: false, text: `resource path "${rawResource}" escapes the skill resource directory` }
  }
  if (lexicalRel !== '' && lexicalRel.split(sep).includes('.git')) {
    return { ok: false, text: `resource path "${rawResource}" is not accessible` }
  }
  let realBase: string
  try {
    realBase = await realpath(baseDir)
  } catch {
    return { ok: false, text: `DSH skill "${skill.name}" resource directory is unavailable` }
  }
  let realTarget: string
  try {
    realTarget = await realpath(candidate)
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      const summary = await summarizeCompanionResources(realBase)
      const hint = summary === undefined ? '' : `; available top-level resources: ${summary}`
      return { ok: false, text: `resource "${normalizedInput}" not found in DSH skill "${skill.name}"${hint}` }
    }
    throw error
  }
  const realRel = relative(realBase, realTarget)
  if (!isContainedRelative(realRel)) {
    return { ok: false, text: `resource path "${rawResource}" resolves outside the skill resource directory` }
  }
  if (realRel !== '' && realRel.split(sep).includes('.git')) {
    return { ok: false, text: `resource path "${rawResource}" is not accessible` }
  }
  const displayPath = toPosixRelative(realRel)
  const info = await stat(realTarget)
  if (info.isDirectory()) {
    const listing = await listResourceDirectory(realTarget, realBase, skill.name, displayPath)
    const page = sliceUtf8BufferPage(Buffer.from(listing, 'utf8'), options.offset, options.limit)
    return { ok: true, text: formatPagedText(page, { name: skill.name, resource: displayPath }) }
  }
  if (!info.isFile()) {
    return { ok: false, text: `resource "${displayPath}" in DSH skill "${skill.name}" is not a readable regular file` }
  }
  const fileRead = await readFileUtf8Page(realTarget, displayPath, options.offset, options.limit)
  if (!fileRead.ok) return fileRead
  return { ok: true, text: formatPagedText(fileRead.page, { name: skill.name, resource: displayPath }) }
}

function resourceHintLine(skill: SkillBody): string | undefined {
  const base = skill.resourceBase
  if (base === undefined || base.kind !== 'directory' || base.path === '') return undefined
  return `> Relative paths in this skill resolve against \`${base.path}\`. Load companion files with \`dsh_skill_read\` (pass \`name: ${JSON.stringify(skill.name)}\` and \`resource: "<relative-path>"\`, or \`resource: "."\` to list files), or read them with your file tools.`
}

/**
 * The skill body as an external harness should read it: a skill whose links
 * point at sibling files names the directory they live in, because the harness
 * reads the body outside that directory (a tool result or a copied SKILL.md).
 * @param skill - the registry's parsed skill definition.
 * @returns the body, prefixed with its resource directory when it has one.
 */
export function skillBodyForHarness(skill: SkillBody): string {
  const hint = resourceHintLine(skill)
  if (hint === undefined) return skill.content
  return `${hint}\n\n${skill.content}`
}

/**
 * Resolve one DSH skill's full definition by name.
 * @param lookup - host service lookup carrying `skills`.
 * @param name - skill name exactly as the catalog lists it.
 * @param options - current agent scope, workspace, and cancellation signal.
 * @returns the parsed skill, an explaining failure when the service or the
 *   skill is absent, or undefined is never returned — failures carry `ok`.
 */
export async function lookupDshSkill(
  lookup: ServiceLookup,
  name: string,
  options: DshSkillLookupOptions = {},
): Promise<{ readonly ok: true; readonly skill: SkillBody } | { readonly ok: false; readonly reason: string }> {
  const skills = lookup.get('skills') as SkillsService | undefined
  if (skills === undefined || typeof skills.get !== 'function') {
    return { ok: false, reason: 'the DSH skill service is unavailable in this deployment' }
  }
  options.signal?.throwIfAborted()
  const skill = await skills.get(name, options)
  if (skill?.invocation?.modelInvocable === false) {
    return { ok: false, reason: `DSH skill "${name}" is not model-invocable` }
  }
  if (skill === undefined || typeof skill.content !== 'string') {
    const available = await skills.list(options)
    const names = available.map(entry => entry.name).join(', ')
    return { ok: false, reason: `no DSH skill named "${name}"${names === '' ? '' : `; available: ${names}`}` }
  }
  return { ok: true, skill }
}

/**
 * Read one DSH skill's body or one of its companion resource files, paginated
 * on UTF-8 code-point boundaries.
 * @param lookup - host service lookup carrying `skills`.
 * @param name - skill name exactly as the catalog lists it.
 * @param options - agent scope, workspace, cancellation signal, optional
 *   `resource` relative path, and optional UTF-8 byte `offset`/`limit`.
 * @returns the requested markdown page or resource content, or an explaining failure.
 */
export async function readDshSkill(
  lookup: ServiceLookup,
  name: string,
  options: DshSkillReadOptions = {},
): Promise<{ readonly ok: boolean; readonly text: string }> {
  if (name.trim() === '') {
    return { ok: false, text: 'name is required: the skill id exactly as the skill catalog lists it' }
  }
  const found = await lookupDshSkill(lookup, name, options)
  if (!found.ok) return { ok: false, text: found.reason }
  const rawResource = options.resource?.trim()
  if (rawResource !== undefined && rawResource !== '') {
    return readSkillResource(found.skill, rawResource, options)
  }
  const hint = resourceHintLine(found.skill)
  let body: string
  if (hint === undefined) {
    body = found.skill.content
  } else {
    const basePath = found.skill.resourceBase!.path
    const summary = await summarizeCompanionResources(basePath)
    const header = summary === undefined ? hint : `${hint}\n> Companion resources: ${summary}`
    body = `${header}\n\n${found.skill.content}`
  }
  const page = sliceUtf8BufferPage(Buffer.from(body, 'utf8'), options.offset, options.limit)
  return { ok: true, text: formatPagedText(page, { name: found.skill.name }) }
}

/**
 * Build one managed skill file for a DSH skill body: the skill's own
 * frontmatter plus the plugin's marker, so the harness loads the body
 * verbatim as its own skill and the marker keeps the file managed.
 * @param skill - the registry's parsed skill definition.
 * @returns the managed file content.
 */
export function managedSkillMarkdown(skill: SkillBody): string {
  const description = skill.description === undefined ? '' : `description: ${skill.description}\n`
  return `---\nname: ${skill.name}\n${description}${SKILL_MANAGED_MARKER}\n---\n\n${skillBodyForHarness(skill)}`
}

/**
 * Copy one DSH skill's body into a harness skills directory under the
 * managed-marker policy: a file the plugin did not write is never touched,
 * and unchanged content is left alone.
 * @param home - the harness's skills home (e.g. `~/.codex`); the skill lands
 *   at `<home>/skills/<name>/SKILL.md`.
 * @param name - the skill's directory/name.
 * @param markdown - the full managed skill file, marker included.
 * @returns 'written', 'foreign' when a non-managed file occupies the path,
 *   'unchanged' when the file already carries this content.
 */
export async function materializeDshSkill(
  home: string,
  name: string,
  markdown: string,
): Promise<'written' | 'foreign' | 'unchanged'> {
  const skillPath = join(home, 'skills', name, 'SKILL.md')
  try {
    const existing = await readFile(skillPath, 'utf8')
    if (!existing.includes(SKILL_MANAGED_MARKER)) return 'foreign'
    if (existing === markdown) return 'unchanged'
  } catch {
    // Absent file: the write below creates it.
  }
  await mkdir(dirname(skillPath), { recursive: true, mode: 0o755 })
  await writeFile(skillPath, markdown, 'utf8')
  return 'written'
}
