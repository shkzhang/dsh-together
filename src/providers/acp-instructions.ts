/** Process-local instruction sources for ACP launchers with an additive rules entry point. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AcpHarnessId } from '../harness-ids.ts'

const copilotDirs = 'COPILOT_CUSTOM_INSTRUCTIONS_DIRS'
const openCodeConfig = 'OPENCODE_CONFIG'
const openCodeContent = 'OPENCODE_CONFIG_CONTENT'

type RuleLaunch = {
  readonly flags: readonly string[]
  readonly afterCommand?: true
  readonly text: string
  readonly env: Readonly<Record<string, string>>
  /** Release only after the process that owns this snapshot is gone. */
  close(): Promise<void>
}

function envValue(name: string, overlay: NodeJS.ProcessEnv, inherited: NodeJS.ProcessEnv): string | undefined {
  const read = (env: NodeJS.ProcessEnv) => process.platform === 'win32'
    ? Object.entries(env).findLast(([key]) => key.toUpperCase() === name)?.[1]
    : env[name]
  return read(overlay) ?? read(inherited)
}

/**
 * Prepare a private, immutable snapshot before starting a turn's ACP child.
 * @param harness - ACP product to launch.
 * @param parts - Host instructions followed by the configured shared and product instructions.
 * @param env - Explicit child environment overrides.
 * @param inherited - Parent environment, only read for the product's instruction switches.
 * @returns A native rules launch overlay, or undefined when instructions must travel over ACP.
 */
export async function prepareAcpRules(
  harness: AcpHarnessId,
  parts: readonly string[],
  env: Readonly<Record<string, string>>,
  inherited: NodeJS.ProcessEnv = process.env,
): Promise<RuleLaunch | undefined> {
  if (parts.length === 0 || (harness !== 'copilot' && harness !== 'opencode' && harness !== 'cursor' && harness !== 'antigravity')) return undefined
  const existingDirs = envValue(copilotDirs, env, inherited)
  const hasContent = envValue(openCodeContent, env, inherited) !== undefined
  if (harness === 'opencode' && hasContent && envValue(openCodeConfig, env, inherited) !== undefined) return undefined
  const root = await mkdtemp(join(tmpdir(), 'dsh-acp-rules-'))
  const close = () => rm(root, { recursive: true, force: true })
  const body = parts.join('\n\n') + '\n'
  const write = (path: string, text: string) => writeFile(path, text, { mode: 0o600, flag: 'wx' })
  try {
    if (harness === 'copilot') {
      // Commas delimit directories in Copilot's environment variable.
      if (root.includes(',')) {
        await close()
        return undefined
      }
      await write(join(root, 'dsh-together.instructions.md'), body)
      const dirs = existingDirs ? `${existingDirs},${root}` : root
      return { flags: [], text: body, env: overlayEnv(env, copilotDirs, dirs), close }
    }
    if (harness === 'opencode') {
      const instructions = join(root, 'instructions.md')
      await write(instructions, body)
      const config = JSON.stringify({ instructions: [instructions] })
      if (!hasContent) return { flags: [], text: body, env: overlayEnv(env, openCodeContent, config), close }
      const file = join(root, 'opencode.json')
      await write(file, config)
      return { flags: [], text: body, env: overlayEnv(env, openCodeConfig, file), close }
    }
    if (harness === 'antigravity') {
      await write(join(root, 'AGENTS.md'), body)
      return { flags: ['--add-dir', root], afterCommand: true, text: body, env, close }
    }
    await mkdir(join(root, '.cursor-plugin'), { mode: 0o700 })
    await mkdir(join(root, 'rules'), { mode: 0o700 })
    await write(join(root, '.cursor-plugin', 'plugin.json'), JSON.stringify({ name: 'dsh-together-instructions' }))
    await write(join(root, 'rules', 'dsh-together.mdc'), `---\ndescription: Instructions for the current DSH turn\nalwaysApply: true\n---\n${body}`)
    return { flags: ['--plugin-dir', root], text: body, env, close }
  } catch (error) {
    try { await close() } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Could not prepare or remove the private ACP instruction files')
    }
    throw error
  }
}

function overlayEnv(env: Readonly<Record<string, string>>, name: string, value: string): Readonly<Record<string, string>> {
  const next = { ...env }
  if (process.platform === 'win32') {
    for (const key of Object.keys(next)) if (key.toUpperCase() === name) delete next[key]
  }
  return { ...next, [name]: value }
}
