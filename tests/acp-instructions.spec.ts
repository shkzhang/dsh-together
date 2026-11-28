/** Rules are private to a turn and preserve existing provider configuration. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { prepareAcpRules } from '../src/providers/acp-instructions.ts'

describe('ACP rule snapshots', () => {
  it('keeps overlapping Copilot launches isolated without dropping inherited directories', async () => {
    const inherited = { COPILOT_CUSTOM_INSTRUCTIONS_DIRS: '/native/user-rules,/native/team-rules' }
    const [first, second] = await Promise.all([
      prepareAcpRules('copilot', ['Host', 'Shared', 'First'], {}, inherited),
      prepareAcpRules('copilot', ['Host', 'Shared', 'Second'], {}, inherited),
    ])
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    try {
      const firstDirs = first!.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS!.split(',')
      const secondDirs = second!.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS!.split(',')
      expect(firstDirs.slice(0, -1)).toEqual(['/native/user-rules', '/native/team-rules'])
      expect(secondDirs.slice(0, -1)).toEqual(firstDirs.slice(0, -1))
      expect(firstDirs.at(-1)).not.toBe(secondDirs.at(-1))
      const rule = (dirs: string[]) => join(dirs.at(-1)!, 'dsh-together.instructions.md')
      expect(await readFile(rule(firstDirs), 'utf8')).toBe('Host\n\nShared\n\nFirst\n')
      await first!.close()
      await expect(readFile(rule(firstDirs))).rejects.toHaveProperty('code', 'ENOENT')
      expect(await readFile(rule(secondDirs), 'utf8')).toBe('Host\n\nShared\n\nSecond\n')
    } finally {
      await Promise.all([first?.close(), second?.close()])
    }
  })

  it('uses the unused OpenCode override without re-serializing the existing config', async () => {
    const content = '{ /* JSONC from the user */ "instructions": ["existing.md"] }'
    const native = await prepareAcpRules('opencode', ['New instructions'], { OPENCODE_CONFIG_CONTENT: content }, {})
    expect(native).toBeDefined()
    try {
      expect(native!.env.OPENCODE_CONFIG_CONTENT).toBe(content)
      const config = JSON.parse(await readFile(native!.env.OPENCODE_CONFIG!, 'utf8')) as { instructions: string[] }
      expect(await readFile(config.instructions[0]!, 'utf8')).toBe('New instructions\n')
    } finally { await native?.close() }
    const explicit = await prepareAcpRules('opencode', ['New instructions'], { OPENCODE_CONFIG: '/native/user.jsonc' }, {})
    expect(explicit).toBeDefined()
    try {
      expect(explicit!.env.OPENCODE_CONFIG).toBe('/native/user.jsonc')
      expect(JSON.parse(explicit!.env.OPENCODE_CONFIG_CONTENT!).instructions).toHaveLength(1)
    } finally { await explicit?.close() }
  })
})
