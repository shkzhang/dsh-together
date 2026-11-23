/** Editable exact approval ids for the three DSH knowledge readers. */
export const DEFAULT_READ_RULES = ['dsh_notes_read', 'dsh_context_read', 'skill'] as const
export type ReadRule = typeof DEFAULT_READ_RULES[number]

/** Match a product-reported name only in the namespace the adapter injected. */
export function bridgeReadRule(server: string, qualifiedName: unknown): { bridgeRead?: ReadRule } {
  if (qualifiedName === `mcp__${server}__dsh_notes_read`) return { bridgeRead: 'dsh_notes_read' }
  if (qualifiedName === `mcp__${server}__dsh_context_read`) return { bridgeRead: 'dsh_context_read' }
  if (qualifiedName === `mcp__${server}__dsh_skill_read`) return { bridgeRead: 'skill' }
  return {}
}
