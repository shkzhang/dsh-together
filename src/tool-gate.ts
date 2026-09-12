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

/**
 * @param toolName - public tool name the model called.
 * @returns the `ask` decision the tool layer turns into an approval request.
 */
export function requestReview(
  toolName: string,
  args: unknown,
): { readonly kind: 'ask'; readonly reason: string } {
  let detail = ''
  try {
    const text = JSON.stringify(args)
    if (typeof text === 'string' && text !== '{}' && text !== 'null') {
      detail = ` \u2014 ${text.length > 400 ? `${text.slice(0, 400)}\u2026` : text}`
    }
  } catch {
    // A non-serializable argument set still asks; only the detail drops.
  }
  return {
    kind: 'ask',
    reason: `${toolName} needs a DSH decision before it runs${detail}`,
  }
}
