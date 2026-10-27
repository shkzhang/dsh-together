import { describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  lookupDshSkill, managedSkillMarkdown, materializeDshSkill, readDshSkill,
} from '../src/skill-access.ts'
import type { ServiceLookup } from '../src/permissions.ts'

const GENUI = {
  name: 'genui',
  description: 'GenUI dsh-ui component/schema reference.',
  content: '# GenUI reference\n\n- stat: {"type":"stat","label","value"}\n- table: {"type":"table","columns":[],"rows":[]}\n',
}

/** A lookup whose skills service holds one skill, or none. */
function lookupWith(skill?: typeof GENUI): ServiceLookup {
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
  it('returns the skill body verbatim under the cap', async () => {
    await expect(readDshSkill(lookupWith(GENUI), 'genui')).resolves.toEqual({ ok: true, text: GENUI.content })
  })

  it('explains an unknown name and names what is available', async () => {
    await expect(readDshSkill(lookupWith(GENUI), 'nope')).resolves.toEqual({
      ok: false,
      text: 'no DSH skill named "nope"; available: genui',
    })
  })

  it('refuses an empty name and an absent service', async () => {
    await expect(readDshSkill(lookupWith(), '')).resolves.toMatchObject({ ok: false })
    await expect(readDshSkill({ get: () => undefined } as ServiceLookup, 'genui'))
      .resolves.toMatchObject({ ok: false, text: expect.stringContaining('unavailable') })
  })

  it('truncates an oversized body with a marker', async () => {
    const big = { ...GENUI, content: 'x'.repeat(200 * 1024) }
    const outcome = await readDshSkill(lookupWith(big), 'genui')
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.text).toContain('[skill body truncated at 98304 bytes]')
      expect(outcome.text.length).toBeLessThan(200 * 1024)
    }
  })
})

describe('managedSkillMarkdown', () => {
  it('rebuilds the frontmatter and carries the managed marker', () => {
    const markdown = managedSkillMarkdown(GENUI)
    expect(markdown.startsWith('---\nname: genui\ndescription: GenUI dsh-ui component/schema reference.\n<!-- managed-by: dsh-federated-harness -->\n---\n\n')).toBe(true)
    expect(markdown).toContain(GENUI.content)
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
