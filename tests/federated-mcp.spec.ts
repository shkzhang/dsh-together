import { describe, expect, it } from 'vitest'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  CONTEXT_TOOL, GOAL_UPDATE_TOOL, NOTES_READ_TOOL, NOTES_WRITE_TOOL, OPEN_FILE_TOOL,
  UNIFIED_SKILL_MARKDOWN, NOTES_SKILL_MARKDOWN,
  federatedMcpLaunch, materializeNotesSkill, materializeUnifiedSkill,
  notesMechanismPrompt, unifiedHandoffPrompt,
} from '../src/federated-mcp.ts'
import { recordOpenFile, drainOpenFiles, pruneSharedToolRequests } from '../src/shared-tools.ts'

describe('unified prompt', () => {
  it('states the routing rules and names the active tools in English', () => {
    expect(unifiedHandoffPrompt(true)).toContain('dsh_notes_write')
    expect(unifiedHandoffPrompt(true)).toContain('dsh_context_read')
    expect(unifiedHandoffPrompt(false)).not.toContain('dsh_notes_write')
    expect(unifiedHandoffPrompt(true)).toContain('federated routing')
  })
})

describe('notes mechanism prompt', () => {
  it('names the notes tools without handoff takeover language', () => {
    const prompt = notesMechanismPrompt()
    for (const fragment of ['dsh_notes_append', 'dsh_notes_read', 'dsh_notes_write', 'dsh_context_read']) {
      expect(prompt).toContain(fragment)
    }
    expect(prompt).toContain('session notes')
    // Handoffs inject the workspace project notes as a bounded excerpt; the
    // prompt must name that carrier so a harness trusts it without a read.
    expect(prompt).toContain('projectNotes')
    expect(prompt).toContain('dsh_notes_read({scope:"project"})')
    expect(prompt).not.toContain('take over')
    expect(prompt).not.toContain('another assistant')
  })
})

describe('unified skill materialization', () => {
  it('writes only managed files and never touches a foreign skill', async () => {
    const root = await tempDir('fh-skill')
    const skillPath = join(root, 'skills', 'dsh-federated-handoff', 'SKILL.md')
    expect(await materializeUnifiedSkill(skillPath)).toBe('written')
    expect(await materializeUnifiedSkill(skillPath)).toBe('written')
    await rm(root, { recursive: true, force: true })
    const foreignRoot = await tempDir('fh-skill-foreign')
    const foreignPath = join(foreignRoot, 'SKILL.md')
    await writeFile(foreignPath, 'user-authored skill', 'utf8')
    expect(await materializeUnifiedSkill(foreignPath)).toBe('foreign')
    await rm(foreignRoot, { recursive: true, force: true })
  })

  it('documents the handoff protocol and the tool names', () => {
    for (const tool of [CONTEXT_TOOL, NOTES_WRITE_TOOL, OPEN_FILE_TOOL]) {
      expect(UNIFIED_SKILL_MARKDOWN).toContain(tool)
    }
    expect(UNIFIED_SKILL_MARKDOWN).toContain('managed-by: dsh-federated-harness')
  })
})

describe('notes skill materialization', () => {
  it('writes only managed files and never touches a foreign skill', async () => {
    const root = await tempDir('fh-notes-skill')
    const skillPath = join(root, 'skills', 'dsh-federated-notes', 'SKILL.md')
    expect(await materializeNotesSkill(skillPath)).toBe('written')
    expect(await materializeNotesSkill(skillPath)).toBe('written')
    await rm(root, { recursive: true, force: true })
    const foreignRoot = await tempDir('fh-notes-skill-foreign')
    const foreignPath = join(foreignRoot, 'SKILL.md')
    await writeFile(foreignPath, 'user-authored skill', 'utf8')
    expect(await materializeNotesSkill(foreignPath)).toBe('foreign')
    await rm(foreignRoot, { recursive: true, force: true })
  })

  it('documents the notes tools and keeps the managed marker after the frontmatter', () => {
    for (const tool of [NOTES_READ_TOOL, NOTES_WRITE_TOOL, 'dsh_notes_append']) {
      expect(NOTES_SKILL_MARKDOWN).toContain(tool)
    }
    expect(NOTES_SKILL_MARKDOWN.indexOf('managed-by: dsh-federated-harness'))
      .toBeGreaterThan(NOTES_SKILL_MARKDOWN.indexOf('---', 4))
  })
})

describe('federated MCP launch', () => {
  it('builds the launch line with the enabled tool list', () => {
    const launch = federatedMcpLaunch({
      handoffDirectory: '/tmp/fh/dir',
      sessionId: 'sess-1',
      tools: [CONTEXT_TOOL, NOTES_READ_TOOL, NOTES_WRITE_TOOL],
      httpOrigin: 'http://127.0.0.1:3080',
    })
    expect(launch?.command).toBe(process.execPath)
    expect(launch?.args.join(' ')).toContain('--handoff /tmp/fh/dir')
    expect(launch?.args.join(' ')).toContain('--session sess-1')
    expect(launch?.tools).toEqual([CONTEXT_TOOL, NOTES_READ_TOOL, NOTES_WRITE_TOOL])
    expect(launch?.env?.DSH_FEDERATED_HTTP).toBe('http://127.0.0.1:3080')
    expect(launch?.env?.ELECTRON_RUN_AS_NODE).toBeUndefined()
  })

  it('returns undefined with no tools and adds Electron Node mode when asked', () => {
    expect(federatedMcpLaunch({
      handoffDirectory: '/d', sessionId: 's', tools: [],
    })).toBeUndefined()
    const electron = federatedMcpLaunch({
      handoffDirectory: '/d', sessionId: 's', tools: [OPEN_FILE_TOOL], electron: true,
    })
    expect(electron?.env?.ELECTRON_RUN_AS_NODE).toBe('1')
  })

  it('names every auto-injected owned tool so the launch list and the poller agree', () => {
    // dsh_open_file and dsh_goal_update ride every external turn; the poller
    // executes both ahead of the per-tool shared-tools gate.
    expect(GOAL_UPDATE_TOOL).toBe('dsh_goal_update')
    expect(OPEN_FILE_TOOL).toBe('dsh_open_file')
  })
})

describe('shared tool request ring', () => {
  it('queues per Session and drains past a cursor', () => {
    recordOpenFile('sess-a', 'src/index.ts')
    const second = recordOpenFile('sess-a', 'README.md')
    expect(drainOpenFiles('sess-a', 0).map(request => request.path))
      .toEqual(['src/index.ts', 'README.md'])
    expect(drainOpenFiles('sess-a', second.id)).toEqual([])
    expect(drainOpenFiles('sess-b', 0)).toEqual([])
  })

  it('bounds the ring per Session', () => {
    for (let index = 0; index < 24; index += 1) {
      recordOpenFile('sess-ring', `file-${String(index)}`)
    }
    const drained = drainOpenFiles('sess-ring', 0)
    expect(drained.length).toBeLessThanOrEqual(16)
    expect(drained.at(-1)?.path).toBe('file-23')
    pruneSharedToolRequests()
  })
})

async function tempDir(prefix: string): Promise<string> {
  const directory = `/tmp/${prefix}-${crypto.randomUUID()}`
  await mkdir(directory, { recursive: true, mode: 0o700 })
  return directory
}
