import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { createScope } from '@deepseek-ai/dsh-scope'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_SKILL_PAGE_BYTES,
  MAX_SKILL_PAGE_BYTES,
  MIN_SKILL_PAGE_BYTES,
  lookupDshSkill,
  managedSkillMarkdown,
  materializeDshSkill,
  readDshSkill,
  type SkillBody,
} from '../src/skill-access.ts'
import type { ServiceLookup } from '../src/permissions.ts'
import { testAgent, testSession } from './harness.ts'

const GENUI: SkillBody = {
  name: 'genui',
  description: 'GenUI dsh-ui component/schema reference.',
  content: '# GenUI reference\n\n- stat: {"type":"stat","label","value"}\n- table: {"type":"table","columns":[],"rows":[]}\n',
}

/** A lookup whose skills service holds one skill, or none. */
function lookupWith(skill?: SkillBody): ServiceLookup {
  const skills = {
    get(name: string) {
      if (skill === undefined || name !== skill.name) return Promise.resolve(undefined)
      return Promise.resolve(skill)
    },
    list() {
      return Promise.resolve(skill === undefined ? [] : [{ name: skill.name }])
    },
  }
  return { get: (name: string) => (name === 'skills' ? skills : undefined) } as unknown as ServiceLookup
}

describe('readDshSkill', () => {
  it('loads a member-only skill through the real scoped registry', async () => {
    const ctx = new Context()
    const registry = ctx.plugin(SkillRegistry)
    await registry
    const agent = testAgent(ctx, testSession('/workspace/project', 'real-scoped-skill'))
    const scope = createScope(ctx, agent)
    try {
      const service = scope.ctx.get('skills')
      if (service === undefined) throw new Error('Registry missing')
      service.register({ name: 'genui-plus', description: 'Scoped UI reference', content: '# scoped reference', source: 'memory' })
      await expect(readDshSkill(ctx, 'genui-plus')).resolves.toMatchObject({ ok: false })
      await expect(readDshSkill(ctx, 'genui-plus', { scope: agent, cwd: agent.session.header.cwd })).resolves.toEqual({ ok: true, text: '# scoped reference' })
    } finally {
      await scope.dispose()
      registry.dispose()
      await registry.await()
    }
  })
  it('uses the caller workspace, agent view, and signal for both body and available names', async () => {
    const ctx = new Context()
    const agent = testAgent(ctx, testSession('/workspace/project', 'scoped-skill'))
    const options = { cwd: agent.session.header.cwd, scope: agent, signal: new AbortController().signal }
    const plus = { ...GENUI, name: 'genui-plus' }
    const get = vi.fn(async (name, view) => name === plus.name && view === options ? plus : undefined)
    const list = vi.fn(async view => view === options ? [{ name: plus.name }] : [])
    const lookup: ServiceLookup = { get: name => name === 'skills' ? { get, list } : undefined }
    await expect(readDshSkill(lookup, plus.name)).resolves.toMatchObject({ ok: false })
    await expect(readDshSkill(lookup, plus.name, options)).resolves.toEqual({ ok: true, text: plus.content })
    await expect(readDshSkill(lookup, 'missing', options)).resolves.toMatchObject({ text: expect.stringContaining('available: genui-plus') })
    expect(list).toHaveBeenLastCalledWith(options)
    expect(get).toHaveBeenLastCalledWith('missing', options)
  })

  it('rejects a cancelled lookup and a skill hidden from model invocation', async () => {
    const get = vi.fn(async () => ({ ...GENUI, invocation: { modelInvocable: false } }))
    const lookup: ServiceLookup = { get: () => ({ get }) }
    await expect(readDshSkill(lookup, 'genui')).resolves.toMatchObject({ ok: false, text: expect.stringContaining('not model-invocable') })
    get.mockClear()
    await expect(readDshSkill(lookup, 'genui', { signal: AbortSignal.abort() })).rejects.toThrow()
    expect(get).not.toHaveBeenCalled()
  })
  it('returns the skill body verbatim under the cap', async () => {
    await expect(readDshSkill(lookupWith(GENUI), 'genui')).resolves.toEqual({ ok: true, text: GENUI.content })
  })

  it('explains an unknown name and names what is available', async () => {
    await expect(readDshSkill(lookupWith(GENUI), 'nope')).resolves.toEqual({
      ok: false,
      text: 'no DSH skill named "nope"; available: genui',
    })
  })

  it('reports discovery failures instead of treating them as an empty catalog', async () => {
    const lookup: ServiceLookup = { get: () => ({
      get: async () => undefined,
      list: async () => { throw new Error('Skill directory unavailable') },
    }) }
    await expect(readDshSkill(lookup, 'genui-plus')).rejects.toThrow('Skill directory unavailable')
  })

  it('refuses an empty name and an absent service', async () => {
    await expect(readDshSkill(lookupWith(), '')).resolves.toMatchObject({ ok: false })
    await expect(readDshSkill({ get: () => undefined } as ServiceLookup, 'genui'))
      .resolves.toMatchObject({ ok: false, text: expect.stringContaining('unavailable') })
  })

  it('paginates an oversized body across UTF-8 pages without losing content', async () => {
    const content = 'A'.repeat(20_000) + 'B'.repeat(20_000)
    const big: SkillBody = { ...GENUI, content }
    const first = await readDshSkill(lookupWith(big), 'genui')
    expect(first.ok).toBe(true)
    expect(first.text).toContain(`[skill page ended at byte ${String(DEFAULT_SKILL_PAGE_BYTES)} of 40000`)
    expect(first.text).toContain(`dsh_skill_read({ name: "genui", offset: ${String(DEFAULT_SKILL_PAGE_BYTES)} })`)

    const second = await readDshSkill(lookupWith(big), 'genui', { offset: DEFAULT_SKILL_PAGE_BYTES })
    expect(second.ok).toBe(true)
    expect(second.text).toContain(`[skill page ended at byte ${String(DEFAULT_SKILL_PAGE_BYTES * 2)} of 40000`)

    const third = await readDshSkill(lookupWith(big), 'genui', { offset: DEFAULT_SKILL_PAGE_BYTES * 2 })
    expect(third.ok).toBe(true)
    expect(third.text).toContain(`[end of skill (bytes ${String(DEFAULT_SKILL_PAGE_BYTES * 2)}–40000 of 40000)]`)

    // Reassemble all pages by stripping footers.
    const stripFooter = (text: string) => text.replace(/\n\n\[(?:skill page ended|end of skill)[^\]]+\]$/, '')
    expect(stripFooter(first.text) + stripFooter(second.text) + stripFooter(third.text)).toBe(content)
  })

  it('aligns paged reads to UTF-8 code-point boundaries and clamps limit', async () => {
    const chunk = '技能文档🚀' // 16 UTF-8 bytes per repeat
    const content = chunk.repeat(40) // 640 bytes
    const utf8Skill: SkillBody = { ...GENUI, content }

    // Clamps below minimum (10 -> MIN_SKILL_PAGE_BYTES = 256) and aligns multibyte chars.
    let offset = 0
    let combined = ''
    let pages = 0
    while (pages < 10) {
      const res = await readDshSkill(lookupWith(utf8Skill), 'genui', { offset, limit: 10 })
      expect(res.ok).toBe(true)
      expect(res.text).not.toContain('\uFFFD')
      const match = /continue with dsh_skill_read\(\{ name: "genui", offset: (\d+) \}\)\]$/.exec(res.text)
      combined += res.text.replace(/\n\n\[(?:skill page ended|end of skill)[^\]]+\]$/, '')
      pages += 1
      if (match === null) break
      offset = Number(match[1])
    }
    expect(combined).toBe(content)
    expect(pages).toBe(Math.ceil(Buffer.byteLength(content, 'utf8') / MIN_SKILL_PAGE_BYTES))

    // Offset landing inside a multibyte sequence skips to next code point cleanly.
    const mid = await readDshSkill(lookupWith(utf8Skill), 'genui', { offset: 1, limit: 256 })
    expect(mid.ok).toBe(true)
    expect(mid.text).not.toContain('\uFFFD')
    expect(mid.text.startsWith('能文档🚀')).toBe(true)

    // Offset past the end returns clear guidance.
    const past = await readDshSkill(lookupWith(utf8Skill), 'genui', { offset: 99999 })
    expect(past.ok).toBe(true)
    expect(past.text).toContain('past the end')

    // Limit above MAX_SKILL_PAGE_BYTES clamps to MAX_SKILL_PAGE_BYTES.
    const huge: SkillBody = { ...GENUI, content: 'z'.repeat(MAX_SKILL_PAGE_BYTES + 1000) }
    const capped = await readDshSkill(lookupWith(huge), 'genui', { limit: MAX_SKILL_PAGE_BYTES * 2 })
    expect(capped.ok).toBe(true)
    expect(capped.text).toContain(`page ended at byte ${String(MAX_SKILL_PAGE_BYTES)} of ${String(MAX_SKILL_PAGE_BYTES + 1000)}`)
  })
})

describe('managedSkillMarkdown', () => {
  it('rebuilds the frontmatter and carries the managed marker', () => {
    const markdown = managedSkillMarkdown(GENUI)
    expect(markdown.startsWith('---\nname: genui\ndescription: GenUI dsh-ui component/schema reference.\n<!-- managed-by: dsh-federated-harness -->\n---\n\n')).toBe(true)
    expect(markdown).toContain(GENUI.content)
  })
})

describe('skill resource directory', () => {
  const routed: SkillBody = { ...GENUI, content: '# GenUI\n\nSee [compare](references/compare.md).\n', resourceBase: { kind: 'directory', path: '/opt/genui' } }

  it('names the directory relative links resolve against, in both the read and the copied file', async () => {
    const hint = '> Relative paths in this skill resolve against `/opt/genui`.'
    const read = await readDshSkill(lookupWith(routed), 'genui')
    expect(read.text.startsWith(hint)).toBe(true)
    expect(read.text).toContain('dsh_skill_read')
    expect(read.text).toContain('See [compare](references/compare.md).')
    const markdown = managedSkillMarkdown(routed)
    expect(markdown).toContain(`---\n\n${hint}`)
    expect(markdown.indexOf(hint)).toBeGreaterThan(markdown.indexOf('<!-- managed-by: dsh-federated-harness -->'))
  })

  it('leaves a skill without a resource directory unchanged', async () => {
    expect((await readDshSkill(lookupWith(GENUI), 'genui')).text).toBe(GENUI.content)
    expect(managedSkillMarkdown(GENUI)).not.toContain('Relative paths in this skill')
    await expect(readDshSkill(lookupWith(GENUI), 'genui', { resource: 'references/foo.md' }))
      .resolves.toMatchObject({ ok: false, text: expect.stringContaining('does not have a local resource directory') })
  })

  it('summarizes, lists, reads, and paginates companion resource files safely', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-skill-resources-'))
    const outside = await mkdtemp(join(tmpdir(), 'dsh-skill-outside-'))
    try {
      await mkdir(join(root, 'references'), { recursive: true })
      await mkdir(join(root, 'assets'), { recursive: true })
      await mkdir(join(root, '.git'), { recursive: true })
      await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true })
      await writeFile(join(root, 'SKILL.md'), '# Skill\n', 'utf8')
      await writeFile(join(root, 'NOTES.md'), 'top-level note\n', 'utf8')
      await writeFile(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
      await writeFile(join(root, 'references', 'compare.md'), '# Compare\n中文说明🎯\n'.repeat(30), 'utf8')
      await writeFile(join(root, 'assets', 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]))
      await writeFile(join(outside, 'secret.txt'), 'top secret\n', 'utf8')
      await symlink(join(outside, 'secret.txt'), join(root, 'references', 'escape.txt'))

      const skill: SkillBody = {
        ...GENUI,
        content: '# GenUI\n\nSee [compare](references/compare.md).\n',
        resourceBase: { kind: 'directory', path: root },
      }

      // Main skill read includes companion summary without noisy directories.
      const main = await readDshSkill(lookupWith(skill), 'genui')
      expect(main.ok).toBe(true)
      expect(main.text).toContain('> Companion resources: assets/ (1), references/ (2), NOTES.md')
      expect(main.text).not.toContain('node_modules')
      expect(main.text).not.toContain('.git')

      // Directory listing via "." and subdirectory.
      const rootList = await readDshSkill(lookupWith(skill), 'genui', { resource: '.' })
      expect(rootList.ok).toBe(true)
      expect(rootList.text).toContain('- assets/')
      expect(rootList.text).toContain('- references/')
      expect(rootList.text).toContain('- NOTES.md')
      expect(rootList.text).not.toContain('.git')
      expect(rootList.text).not.toContain('node_modules')

      const refList = await readDshSkill(lookupWith(skill), 'genui', { resource: 'references' })
      expect(refList.ok).toBe(true)
      expect(refList.text).toContain('- references/compare.md')
      expect(refList.text).not.toContain('escape.txt')

      // Paged file read reassembles exact UTF-8 content.
      const expectedCompare = '# Compare\n中文说明🎯\n'.repeat(30)
      let offset = 0
      let reassembled = ''
      for (let i = 0; i < 10; i += 1) {
        const page = await readDshSkill(lookupWith(skill), 'genui', {
          resource: 'references/compare.md',
          offset,
          limit: 256,
        })
        expect(page.ok).toBe(true)
        expect(page.text).not.toContain('\uFFFD')
        const nextMatch = /continue with dsh_skill_read\(\{ name: "genui", resource: "references\/compare\.md", offset: (\d+) \}\)\]$/.exec(page.text)
        reassembled += page.text.replace(/\n\n\[(?:skill resource "references\/compare\.md" page ended|end of skill resource "references\/compare\.md")[^\]]+\]$/, '')
        if (nextMatch === null) break
        offset = Number(nextMatch[1])
      }
      expect(reassembled).toBe(expectedCompare)

      // Binary files are rejected cleanly instead of returning garbled text.
      const bin = await readDshSkill(lookupWith(skill), 'genui', { resource: 'assets/icon.png' })
      expect(bin.ok).toBe(false)
      expect(bin.text).toContain('binary file')

      // Missing files explain available top-level resources.
      const missing = await readDshSkill(lookupWith(skill), 'genui', { resource: 'references/nope.md' })
      expect(missing.ok).toBe(false)
      expect(missing.text).toContain('not found')
      expect(missing.text).toContain('references/ (2)')

      // Path traversal, absolute paths, symlink escapes, .git, and NUL bytes are blocked.
      for (const bad of ['../secret.txt', 'references/../../secret.txt', '/etc/passwd', 'C:\\Windows\\win.ini', 'references/escape.txt', '.git/HEAD', 'bad\0path']) {
        const denied = await readDshSkill(lookupWith(skill), 'genui', { resource: bad })
        expect(denied.ok).toBe(false)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })
})

describe('materializeDshSkill', () => {
  it('writes the skill under the home and refreshes managed updates', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-federated-skillmat-'))
    try {
      const markdown = managedSkillMarkdown(GENUI)
      await expect(materializeDshSkill(home, 'genui', markdown)).resolves.toBe('written')
      const written = await readFile(join(home, 'skills/genui/SKILL.md'), 'utf8')
      expect(written).toBe(markdown)
      // Same content again: no rewrite needed.
      await expect(materializeDshSkill(home, 'genui', markdown)).resolves.toBe('unchanged')
      // A managed update replaces the file.
      const updated = `${markdown}\nExtra section.\n`
      await expect(materializeDshSkill(home, 'genui', updated)).resolves.toBe('written')
      await expect(readFile(join(home, 'skills/genui/SKILL.md'), 'utf8')).resolves.toBe(updated)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('never touches a foreign file at the managed path', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-federated-skillmat-'))
    try {
      const foreign = join(home, 'skills/genui/SKILL.md')
      await mkdir(join(home, 'skills/genui'), { recursive: true })
      await writeFile(foreign, '# my own genui notes\n', 'utf8')
      await expect(materializeDshSkill(home, 'genui', managedSkillMarkdown(GENUI))).resolves.toBe('foreign')
      await expect(readFile(foreign, 'utf8')).resolves.toBe('# my own genui notes\n')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe('lookupDshSkill', () => {
  it('returns the parsed skill for a catalog name', async () => {
    await expect(lookupDshSkill(lookupWith(GENUI), 'genui')).resolves.toEqual({ ok: true, skill: GENUI })
  })
})
