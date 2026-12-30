/** Classify which registry calls need a DSH approval before dispatch. */

/** Tool-name prefixes the gate asks about by default: MCP tools from either bridge. */
export const DEFAULT_GATED_TOOL_PREFIXES: readonly string[] = ['mcp__']

/**
 * Tools exempt from the optional proactive review. Mandatory host review
 * is classified separately; a read-only plugin tool can still expose data.
 */
export const READ_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'glob',
  'grep',
  'todo_write',
  'skill',
  'dsh_notes_read',
  'dsh_tool_search',
  'list_harness_models',
  'list_team_members',
  'get_team_member_template',
  'get_team_member_output',
])

/**
 * Whether one tool call can change anything the sandbox cannot already
 * account for. Pure-read tools answer false; every other tool — including
 * unrecognised names, MCP tools, and future additions — answers true, so an
 * unknown tool is reviewed rather than silently passed.
 * @param toolName - public tool name the model called.
 * @returns true when the call enters the review pipeline.
 */
export function isEffectfulTool(toolName: string): boolean {
  return !READ_TOOLS.has(toolName)
}

/** Global tools whose own sandbox or session policy governs execution. */
const HOST_GOVERNED_TOOLS: ReadonlySet<string> = new Set([
  'bash', 'pwsh', 'read', 'glob', 'grep', 'write', 'edit', 'apply_patch',
  'web_fetch', 'web_search', 'todo_write', 'skill',
  'job_list', 'job_output', 'job_kill', 'update_goal', 'exit_plan_mode',
  'manage_team_member_template',
])

/**
 * @param toolName - registered name, not the external Harness's wire alias.
 * @param isHostDefinition - whether the call resolves to a definition a scope outside the agent's own layer offers.
 * @returns whether the call requires approval even in native-request mode.
 */
export function requiresHostToolReview(toolName: string, isHostDefinition: boolean): boolean {
  // Only the registry can provide run_code. It checks each nested tool dispatch.
  return toolName !== 'run_code' && !(isHostDefinition && HOST_GOVERNED_TOOLS.has(toolName))
}

/**
 * Whether the definition a call runs is one a scope outside the agent's own layer offers.
 * The host's own tools live in the global layer or, since DSH 0.3 composes them per Agent,
 * in the scope of the preset the Agent runs under, so the unscoped view alone cannot tell a
 * host definition from a same-name replacement the agent's own scope registered.
 * @param resolved - definition the call runs.
 * @param inherited - definitions the same name resolves to in the global view and in each ancestor scope.
 * @returns true when one of them is the same definition object.
 */
export function isInheritedDefinition(resolved: unknown, inherited: Iterable<unknown>): boolean {
  if (resolved === undefined || resolved === null) return false
  for (const candidate of inherited) {
    if (candidate === resolved) return true
  }
  return false
}

/**
 * @param toolName - public tool name the model called.
 * @param prefixes - configured gate prefixes.
 * @returns whether this call asks DSH before it runs.
 */
export function gatedTool(toolName: string, prefixes: readonly string[]): boolean {
  return prefixes.some(prefix => prefix !== '' && toolName.startsWith(prefix))
}

/** Longest action text one review carries: enough for a command line or a patch. */
export const MAX_ACTION_TEXT = 2_000

/**
 * Render a gated call's arguments for the reviewer. The reviewer decides on
 * this text, and the audit record keeps it so a tool card can show the call the
 * verdict was about.
 * @param args - model arguments of the gated call.
 * @param limit - maximum visible characters; Infinity retains full text for rule matching.
 * @returns the action text, empty when the arguments cannot be serialized.
 */
export function actionText(args: unknown, limit = MAX_ACTION_TEXT): string {
  let text: string | undefined
  if (typeof args === 'string') {
    text = args
  } else {
    try {
      const serialized = JSON.stringify(args)
      if (typeof serialized === 'string') text = serialized
    } catch {
      // A non-serializable argument set is left out of the ask; the review still runs.
    }
  }
  if (text === undefined || text === '{}' || text === 'null') return ''
  return text.length > limit ? `${text.slice(0, limit)}\u2026` : text
}

/**
 * @param toolName - public tool name the model called.
 * @returns the `ask` decision the tool layer turns into an approval request.
 */
export function requestReview(
  toolName: string,
  args: unknown,
): { readonly kind: 'ask'; readonly reason: string } {
  const text = actionText(args)
  const detail = text === ''
    ? ''
    : ` \u2014 ${text.length > 400 ? `${text.slice(0, 400)}\u2026` : text}`
  return {
    kind: 'ask',
    reason: `${toolName} needs a DSH decision before it runs${detail}`,
  }
}
