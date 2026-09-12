/**
 * DSH-native tool families that ask DSH before they run. Codex reviews and
 * asks for these families on its own route (MCP tool calls, network access,
 * file changes, commands), while a DSH-registered tool — a managed MCP tool
 * from `@deepseek-ai/dsh-mcp-client` or `dsh-mcp-connector`, for one — has no
 * product-side approval at all. Turning the downstream `allow` into an `ask`
 * routes that call through the same approval chain as every external Harness,
 * so one decision point (`approval/request`, where the reviewer answers) covers
 * all three routes.
 * @module dsh-federated-harness/tool-gate
 */

/** Tool-name prefixes the gate asks about by default: MCP tools from either bridge. */
export const DEFAULT_GATED_TOOL_PREFIXES: readonly string[] = ['mcp__']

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
 * @returns the action text, empty when the arguments cannot be serialized.
 */
export function actionText(args: unknown): string {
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
  return text.length > MAX_ACTION_TEXT ? `${text.slice(0, MAX_ACTION_TEXT)}\u2026` : text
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
