/**
 * DSH-skill access for external harnesses. A federated leg carries the DSH
 * skill catalog (one description line per skill) but no way to open one: the
 * full component vocabularies and protocols live in skill bodies that only
 * DSH-native models receive. This module closes that gap from two sides —
 * `dsh_skill_read` lets a harness pull any skill's body on demand, and the
 * materializer copies named skills into each harness's own skills directory
 * so they read as native skills with the same managed-marker policy as the
 * plugin's own skills.
 * @module dsh-federated-harness/skill-access
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ServiceLookup } from './permissions.ts'

/** Skill bodies stay bounded: one read answers, without flooding the context. */
const SKILL_BODY_CAP_BYTES = 96 * 1024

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

/** The definition slice the registry returns for one loaded skill. */
export interface SkillBody {
  readonly name: string
  readonly description?: string
  readonly content: string
  readonly invocation?: { readonly modelInvocable: boolean }
  /** Directory the skill's relative links (references, assets) resolve against. */
  readonly resourceBase?: { readonly kind: string; readonly path: string }
}

/**
 * The skill body as an external harness should read it: a skill whose links
 * point at sibling files names the directory they live in, because the harness
 * reads the body outside that directory (a tool result or a copied SKILL.md).
 * @param skill - the registry's parsed skill definition.
 * @returns the body, prefixed with its resource directory when it has one.
 */
export function skillBodyForHarness(skill: SkillBody): string {
  const base = skill.resourceBase
  if (base === undefined || base.kind !== 'directory' || base.path === '') return skill.content
  return `> Relative paths in this skill resolve against \`${base.path}\`. Read those files with your file tools.\n\n${skill.content}`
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
 * Read one DSH skill's full body by name, bounded to the read cap.
 * @param lookup - host service lookup carrying `skills`.
 * @param name - skill name exactly as the catalog lists it.
 * @param options - current agent scope, workspace, and cancellation signal.
 * @returns the skill's markdown body, or an explaining failure.
 */
export async function readDshSkill(
  lookup: ServiceLookup,
  name: string,
  options: DshSkillLookupOptions = {},
): Promise<{ readonly ok: boolean; readonly text: string }> {
  if (name.trim() === '') {
    return { ok: false, text: 'name is required: the skill id exactly as the skill catalog lists it' }
  }
  const found = await lookupDshSkill(lookup, name, options)
  if (!found.ok) return { ok: false, text: found.reason }
  const body = skillBodyForHarness(found.skill)
  if (Buffer.byteLength(body, 'utf8') <= SKILL_BODY_CAP_BYTES) {
    return { ok: true, text: body }
  }
  return {
    ok: true,
    text: `${body.slice(0, SKILL_BODY_CAP_BYTES)}\n\n[skill body truncated at ${String(SKILL_BODY_CAP_BYTES)} bytes]`,
  }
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
