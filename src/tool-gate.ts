/**
 * DSH-native tool families that ask DSH before they run. Codex reviews and
 * asks for these families on its own route (MCP tool calls, network access,
 * file changes, commands), while a DSH-registered tool — a managed MCP tool
 * from `@deepseek-ai/dsh-mcp-client` or `dsh-mcp-connector`, for one — has no
 * product-side approval at all. Turning the downstream `allow` into an `ask`
 * routes that call through the same approval chain as every external Harness,
 * so one decision point (`approval/request`, where the reviewer answers) covers
 * all three routes.
 *
 * The comprehensive gate adds native effectful tools (bash, write, edit,
 * subagent) to the review surface: a bash command that writes nothing the
 * local sandbox can see — an SSH command whose `rm -rf` runs on a remote
 * machine, for one — passes the sandbox silently, so only the reviewer can
 * judge it. Pure-read tools stay outside the gate; they change nothing the
 * sandbox has an opinion about, and sending every file read to an LLM would
 * tax every turn for zero security gain (the industry survey: Codex CLI,
 * Claude Code, and Cursor all fast-path reads before any classifier).
 * @module dsh-federated-harness/tool-gate
 */

/** Tool-name prefixes the gate asks about by default: MCP tools from either bridge. */
export const DEFAULT_GATED_TOOL_PREFIXES: readonly string[] = ['mcp__']

/**
 * Native tools the comprehensive gate never reviews: they read or manage
 * agent-internal state only, and the sandbox already confines their file
 * access. Everything else — bash, write, edit, subagent, MCP tools, network
 * tools — is effectful and enters the review pipeline.
 */
export const READ_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'glob',
  'grep',
  'todo_write',
  'skill',
  'dsh_notes_read',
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

/**
 * Shell first-words whose only effect is reading or reporting. A command
 * starting with one of these cannot write, delete, or reach the network
 * through the shell (the sandbox still confines any file reads). This is the
 * deterministic fast path the industry survey found in Codex CLI, Claude
 * Code, and Cursor: obvious reads never reach the LLM classifier.
 */
const SAFE_BASH_WORDS: ReadonlySet<string> = new Set([
  'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'ls', 'dir',
  'wc', 'file', 'stat', 'du', 'df', 'which', 'type', 'whereis', 'whence',
  'echo', 'printf', 'pwd', 'whoami', 'id', 'uname', 'hostname', 'date',
  'env', 'printenv', 'true', 'false', 'test', '[',
  'sort', 'uniq', 'cut', 'tr', 'rev', 'column', 'jq', 'yq', 'base64',
  'md5', 'shasum', 'sha256sum', 'cksum', 'ps', 'top', 'lsof', 'sysctl',
  'git',
  'sed', 'awk', 'diff', 'cmp', 'comm', 'tree', 'readlink', 'realpath',
  'basename', 'dirname', 'seq', 'yes', 'sleep', 'cd', 'pushd', 'popd',
])

/**
 * Git subcommands whose only effect is reading repository state; a `git`
 * first-word must also name one of these for the call to stay read-only.
 */
const SAFE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'tag', 'remote', 'rev-parse',
  'describe', 'shortlog', 'reflog', 'blame', 'ls-files', 'ls-remote',
  'config', '--version', '-v', '--help', '-h', 'help', 'check-ignore',
  'cat-file', 'hash-object', 'name-rev', 'symbolic-ref', 'for-each-ref',
])

/**
 * Whether one word of a compound shell command names an operation that
 * cannot change state.
 * @param word - the first word of one sub-command (already lower-cased).
 * @param rest - the remaining words of that sub-command, for subcommand checks.
 */
function safeWord(word: string, rest: readonly string[]): boolean {
  if (SAFE_BASH_WORDS.has(word)) {
    // `git` and version-manager commands carry their own risk: `git push`
    // writes to a remote, `npm install` changes node_modules. Only the
    // read-only sub-commands pass.
    if (word === 'git') {
      const sub = rest.find(token => !token.startsWith('-'))
      return sub !== undefined && SAFE_GIT_SUBCOMMANDS.has(sub)
    }
    // `sed` without `-i` is a stream filter; with `-i` it edits in place.
    if (word === 'sed') return !rest.some(token => token === '-i' || token.startsWith('-i'))
    // `awk` without `system()` is a text transformer.
    if (word === 'awk') return !rest.join(' ').includes('system(')
    // `find` with `-delete` or `-exec rm` is destructive.
    if (word === 'find') return !rest.some(token => token === '-delete' || token === '-exec' || token === '-execdir')
    return true
  }
  return false
}

/**
 * Whether one bash command line is provably read-only: every sub-command's
 * first word is a known-safe reader, no redirection writes, and no
 * sub-command stripping is confused by quoting. A command that fails any
 * check is reviewed, so a false negative costs an LLM round trip, not a
 * security hole.
 * @param command - the full bash command string.
 * @returns true when the command cannot change any state the reviewer
 * would care about.
 */
export function bashIsReadonly(command: string): boolean {
  // A command carrying a write redirection is never read-only.
  if (/(?<![12>])>{1,2}(?!&[0-9]|\/dev\/null|\$)/.test(command)) return false
  // Split compound commands: `;`, `&&`, `||`, and `|` all join sub-commands.
  const parts = command.split(/(?:;|&&|\|\||\|)/)
  for (const part of parts) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    // Strip leading env-var assignments (`FOO=bar cmd`) to find the command word.
    const tokens = trimmed.split(/\s+/)
    let index = 0
    while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index]!)) index += 1
    const word = (tokens[index] ?? '').toLowerCase()
    const rest = tokens.slice(index + 1).map(token => token.toLowerCase())
    if (word === '') continue // a redirect-only segment changes nothing
    if (!safeWord(word, rest)) return false
  }
  return true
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
