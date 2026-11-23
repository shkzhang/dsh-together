import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { createScope } from '@deepseek-ai/dsh-scope'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  lookupDshSkill, managedSkillMarkdown, materializeDshSkill, readDshSkill,
} from '../src/skill-access.ts'
import type { ServiceLookup } from '../src/permissions.ts'
import { testAgent, testSession } from './harness.ts'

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

describe('skill resource directory', () => {
  const routed = { ...GENUI, content: '# GenUI\n\nSee [compare](references/compare.md).\n', resourceBase: { kind: 'directory', path: '/opt/genui' } }

  it('names the directory relative links resolve against, in both the read and the copied file', async () => {
    const hint = '> Relative paths in this skill resolve against `/opt/genui`.'
    const read = await readDshSkill(lookupWith(routed as typeof GENUI), 'genui')
    expect(read.text.startsWith(hint)).toBe(true)
    expect(read.text).toContain('See [compare](references/compare.md).')
    const markdown = managedSkillMarkdown(routed)
    expect(markdown).toContain(`---\n\n${hint}`)
    expect(markdown.indexOf(hint)).toBeGreaterThan(markdown.indexOf('<!-- managed-by: dsh-federated-harness -->'))
  })

  it('leaves a skill without a resource directory unchanged', async () => {
    expect((await readDshSkill(lookupWith(GENUI), 'genui')).text).toBe(GENUI.content)
    expect(managedSkillMarkdown(GENUI)).not.toContain('Relative paths in this skill')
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
