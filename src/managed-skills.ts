/** Built-in workflow skills shared by the DSH registry and native Harness homes. */
import type { ServiceLookup } from './permissions.ts'
import { NOTES_SKILL_MARKDOWN, TEAM_SKILL_MARKDOWN, UNIFIED_SKILL_MARKDOWN } from './federated-mcp.ts'

interface WorkflowSkillRegistry {
  register(skill: { name: string; description: string; content: string; source: 'memory' }): () => void
}

/** Register workflow bodies through the public skill registry; no filesystem approval is widened.
 * @param lookup Scope containing the skill service. @param enabled Existing skill-injection switches.
 * @returns A disposer for the registrations owned by this plugin.
 */
export function registerWorkflowSkills(lookup: ServiceLookup, enabled: { notes: boolean; handoff: boolean }): () => void {
  const skills = lookup.get('skills') as WorkflowSkillRegistry | undefined
  if (skills === undefined) throw new Error('Workflow skill registration requires the DSH skill service.')
  const disposers: (() => void)[] = []
  try {
    for (const [active, name, markdown] of [
      [enabled.notes, 'dsh-federated-notes', NOTES_SKILL_MARKDOWN],
      [enabled.handoff, 'dsh-federated-handoff', UNIFIED_SKILL_MARKDOWN],
      [true, 'dsh-team-members', TEAM_SKILL_MARKDOWN],
    ] as const) {
      if (!active) continue
      const description = /^description: (.+)$/m.exec(markdown)?.[1]
      if (description === undefined) throw new Error(`Missing workflow description: ${name}`)
      disposers.push(skills.register({ name, description, content: markdown.replace(/^---\n[\s\S]*?\n---\n/, ''), source: 'memory' }))
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) dispose()
    throw error
  }
  return () => { for (const dispose of disposers.splice(0).reverse()) dispose() }
}
