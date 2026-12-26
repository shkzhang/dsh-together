/** Fork an independent Claude Code session through the official Agent SDK. */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ForkSessionOptions, ForkSessionResult } from '@anthropic-ai/claude-agent-sdk'
import type { HarnessBinding } from '../contracts.ts'
import { isClaudeUuid } from '../claude-fork.ts'

export type ClaudeForkSessionFn = (
  sessionId: string,
  options?: ForkSessionOptions,
) => Promise<ForkSessionResult>

/**
 * Serialize temporary `process.env.CLAUDE_CONFIG_DIR` overrides because the
 * Claude Agent SDK's `forkSession` resolves the config directory from the
 * current process environment rather than an options field.
 */
let configDirQueue: Promise<void> = Promise.resolve()

async function withClaudeConfigDir<T>(
  configDir: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (configDir === undefined || configDir === process.env.CLAUDE_CONFIG_DIR) {
    return await run()
  }
  const previousTurn = configDirQueue
  let release!: () => void
  configDirQueue = new Promise<void>(resolveQueue => { release = resolveQueue })
  await previousTurn
  const previousEnv = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = configDir
  try {
    return await run()
  } finally {
    if (previousEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousEnv
    release()
  }
}

/**
 * Resolve the Claude config directory configured for a provider environment,
 * when it differs from the default host `~/.claude`.
 * @param env - Deployment environment overrides configured for the Claude provider.
 * @returns Explicit config directory path, or undefined to use the host default.
 */
export function claudeConfigDirFromEnv(env: Readonly<Record<string, string>>): string | undefined {
  const explicit = env.CLAUDE_CONFIG_DIR?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  const customHome = env.HOME?.trim()
  if (customHome !== undefined && customHome !== '' && resolve(customHome) !== resolve(homedir())) {
    return join(customHome, '.claude')
  }
  return undefined
}

/**
 * Create a new Claude Code session from an existing session's transcript
 * sliced inclusively through `upToMessageId`. The parent session file stays
 * untouched, and the returned binding owns all later turns of the fork.
 *
 * @param forkSessionFn - Official SDK `forkSession` implementation.
 * @param parentSessionId - Source Claude native session UUID.
 * @param upToMessageId - Inclusive transcript message UUID closing the inherited prefix.
 * @param cwd - Workspace path used by the SDK to locate the project's transcript directory.
 * @param signal - Cancellation signal for the active turn.
 * @param options - Optional model override and custom Claude config directory.
 * @returns Binding fields naming the independent forked Claude session.
 */
export async function forkClaudeThread(
  forkSessionFn: ClaudeForkSessionFn,
  parentSessionId: string,
  upToMessageId: string,
  cwd: string,
  signal: AbortSignal,
  options: { readonly model?: string; readonly configDir?: string } = {},
): Promise<HarnessBinding> {
  signal.throwIfAborted()
  if (!isClaudeUuid(parentSessionId)) {
    throw new Error('Claude session fork requires a valid parent session UUID')
  }
  if (!isClaudeUuid(upToMessageId)) {
    throw new Error('Claude session fork requires a valid transcript message UUID')
  }
  const forked = await withClaudeConfigDir(
    options.configDir,
    () => forkSessionFn(parentSessionId, { dir: cwd, upToMessageId }),
  )
  signal.throwIfAborted()
  if (typeof forked?.sessionId !== 'string' || forked.sessionId === '' || forked.sessionId === parentSessionId) {
    throw new Error('Claude SDK returned no new session id for the fork')
  }
  return {
    nativeSessionId: forked.sessionId,
    cursor: 0,
    updatedAt: new Date().toISOString(),
    ...(options.model === undefined ? {} : { model: options.model }),
  }
}
