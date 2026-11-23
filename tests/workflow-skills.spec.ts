import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { registerWorkflowSkills } from '../src/managed-skills.ts'
import { readDshSkill } from '../src/skill-access.ts'
import { materializeTeamSkill, TEAM_SKILL_MARKDOWN, NOTES_SKILL_MARKDOWN } from '../src/federated-mcp.ts'

it('discovers and reads workflow skills through the real DSH registry and bridge lookup', async () => {
  const ctx = new Context()
  await ctx.plugin(SkillRegistry)
  const dispose = registerWorkflowSkills(ctx, { notes: true, handoff: false })
  try {
    const skills = ctx.get('skills')!
    expect((await skills.list()).map(skill => skill.name)).toEqual(['dsh-federated-notes', 'dsh-team-members'])
    for (const name of ['dsh-federated-notes', 'dsh-team-members']) {
      const loaded = await readDshSkill(ctx, name)
      expect(loaded.ok).toBe(true)
      expect(loaded.text).toContain('lead')
    }
    expect((await readDshSkill(ctx, 'dsh-federated-notes')).text).toBe(NOTES_SKILL_MARKDOWN.replace(/^---\n[\s\S]*?\n---\n/, ''))
    expect((await readDshSkill(ctx, 'dsh-team-members')).text).toContain('when the user explicitly requests team member template management')
    dispose()
    expect(await skills.list()).toEqual([])
  } finally { dispose(); await ctx.fiber.dispose() }
})

it('respects notes/handoff switches without hiding the team workflow', async () => {
  const ctx = new Context()
  await ctx.plugin(SkillRegistry)
  const dispose = registerWorkflowSkills(ctx, { notes: false, handoff: false })
  try { expect((await ctx.get('skills')!.list()).map(skill => skill.name)).toEqual(['dsh-team-members']) }
  finally { dispose(); await ctx.fiber.dispose() }
})

it('refreshes managed team files but preserves a user-owned skill', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fh-team-skill-'))
  const path = join(root, 'skills/dsh-team-members/SKILL.md')
  try {
    expect(await materializeTeamSkill(path)).toBe('written')
    expect(await readFile(path, 'utf8')).toBe(TEAM_SKILL_MARKDOWN)
    await writeFile(path, '<!-- managed-by: dsh-federated-harness -->\nstale')
    await materializeTeamSkill(path)
    expect(await readFile(path, 'utf8')).toBe(TEAM_SKILL_MARKDOWN)
    await writeFile(path, 'user-owned')
    expect(await materializeTeamSkill(path)).toBe('foreign')
    expect(await readFile(path, 'utf8')).toBe('user-owned')
  } finally { await rm(root, { recursive: true, force: true }) }
})
