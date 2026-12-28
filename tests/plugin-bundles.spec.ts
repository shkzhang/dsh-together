import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildSharedCapabilitiesCatalog,
  guidanceSectionFromToolDef,
  mcpServerFromToolName,
  resolveCompanionCapabilities,
  scanProfileBundles,
} from '../src/plugin-bundles.ts'
import {
  CORE_PROMPTS_BUNDLE_ID,
  OFFICIAL_STANDALONE_BUNDLE_ID,
  buildBundlesTogglePatch,
  computeBundleStatus,
  isTogetherCompanionPackage,
} from '../src/plugin-bundles-contract.ts'
import { COLLABORATION_SYSTEM_PROMPT, type DshPromptCatalog } from '../src/system-prompts.ts'

describe('plugin-bundles attribution engine', () => {
  const tempDirs: string[] = []

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('extracts MCP server names and ToolDefinition.guidance section names accurately', () => {
    expect(mcpServerFromToolName('mcp__paper_library__search_papers')).toBe('paper_library')
    expect(mcpServerFromToolName('web_search')).toBeUndefined()
    expect(guidanceSectionFromToolDef('read', 'Read file guidance')).toBe('tool:read')
    expect(guidanceSectionFromToolDef('schedule_create', { section: 'tool:schedule', text: 'hi' })).toBe('tool:schedule')
    expect(guidanceSectionFromToolDef('write', { text: () => 'dynamic' })).toBe('tool:write')
    expect(guidanceSectionFromToolDef('noop', undefined)).toBeUndefined()
  })

  it('unifies third-party plugins via static scan while ignoring UI metadata tables', () => {
    const profileDir = makeTempDir('dsh-profile-')
    const cachePath = join(profileDir, 'cache.json')

    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      name: 'desktop-profile',
      dsh: {
        profile: {
          bundles: [
            '@deepseek-ai/dsh-base',
            'dsh-harness-together',
            'dsh-remote-ssh',
            'dsh-music-player',
            '@acme/dsh-ui-meta',
          ],
        },
      },
    }))

    // Plugin 1: defines tools via tools.register + systemPrompt.section with const
    const sshDir = join(profileDir, 'node_modules', 'dsh-remote-ssh', 'src')
    mkdirSync(sshDir, { recursive: true })
    writeFileSync(join(profileDir, 'node_modules', 'dsh-remote-ssh', 'package.json'), JSON.stringify({
      name: 'dsh-remote-ssh',
      version: '1.0.0',
      description: 'Remote SSH workspace tools',
    }))
    writeFileSync(join(sshDir, 'index.ts'), `
      const SSH_SECTION = 'plugin:remote-ssh'
      export function apply(ctx: any) {
        ctx.systemPrompt.section({ name: SSH_SECTION, text: 'Use remote_exec carefully.' })
        ctx.tools.register({ name: 'remote_exec', description: 'Run remote command', parameters: {} })
        ctx.tools.register({ name: 'remote_ls', description: 'List remote dir', parameters: {} })
      }
    `)

    // Plugin 2: defines tools via defineTool + object literal with parameters + multiple sections
    const musicDir = join(profileDir, 'node_modules', 'dsh-music-player', 'src')
    mkdirSync(musicDir, { recursive: true })
    writeFileSync(join(profileDir, 'node_modules', 'dsh-music-player', 'package.json'), JSON.stringify({
      name: 'dsh-music-player',
      version: '1.2.0',
      displayName: 'Music Player',
      description: 'Play music and news',
    }))
    writeFileSync(join(musicDir, 'tools.ts'), `
      const t1 = defineTool({ name: 'music_play', description: 'Play track', parameters: {} })
      const rawTools = [{ name: 'news_broadcast', description: 'Play news', parameters: { type: 'object' } }]
      ctx.systemPrompt.section({ name: 'tool:music-player', text: 'Music guidance' })
      ctx.systemPrompt.section('tool:music-player-news', 'News guidance')
    `)

    // Plugin 3: has a sub-LLM ToolSchema literal referencing 'read' WITH parameters -> must NOT steal official guidance-owned `read`
    const uiMetaDir = join(profileDir, 'node_modules', '@acme', 'dsh-ui-meta', 'src')
    mkdirSync(uiMetaDir, { recursive: true })
    writeFileSync(join(profileDir, 'node_modules', '@acme', 'dsh-ui-meta', 'package.json'), JSON.stringify({
      name: '@acme/dsh-ui-meta',
      version: '0.1.0',
    }))
    writeFileSync(join(uiMetaDir, 'summary.ts'), `
      export const SUMMARY_TOOLS = [{ name: 'read', description: 'Internal read example', parameters: { type: 'object' } }]
    `)

    const promptCatalog: DshPromptCatalog = {
      source: 'live',
      collaborationPrompt: COLLABORATION_SYSTEM_PROMPT,
      sections: [
        { name: 'plugin:remote-ssh', text: 'SSH guide', chars: 9, category: 'plugin', index: 0 },
        { name: 'tool:music-player', text: 'Music guide', chars: 11, category: 'tool', index: 1 },
        { name: 'tool:music-player-news', text: 'News guide', chars: 10, category: 'tool', index: 2 },
        { name: 'mcp:paper_library', text: 'Paper search guide', chars: 18, category: 'mcp', index: 3 },
        { name: 'tool:read', text: 'Read guide', chars: 10, category: 'tool', index: 4 },
        { name: 'tool:schedule', text: 'Schedule guide', chars: 14, category: 'tool', index: 5 },
        { name: 'harness:identity', text: 'Identity', chars: 8, category: 'core', index: 6 },
      ],
    }

    const catalog = buildSharedCapabilitiesCatalog({
      profileDir,
      cachePath,
      promptCatalog,
      automaticallyShared: ['dsh_tool_spawn_team_member'],
      tools: [
        { name: 'remote_exec', description: 'Run SSH command', shared: false },
        { name: 'remote_ls', description: 'List SSH files', shared: false },
        { name: 'music_play', description: 'Play music', shared: false },
        { name: 'news_broadcast', description: 'Broadcast news', shared: false },
        { name: 'mcp__paper_library__search_papers', description: 'Search papers', shared: false },
        { name: 'read', description: 'Read file', shared: false, guidanceSection: 'tool:read' },
        { name: 'schedule_create', description: 'Create schedule', shared: false, guidanceSection: 'tool:schedule' },
        { name: 'schedule_list', description: 'List schedules', shared: false, guidanceSection: 'tool:schedule' },
        { name: 'todo_write', description: 'Write todo', shared: false },
      ],
    })

    const byId = new Map(catalog.bundles.map(b => [b.id, b]))

    // Third-party static scan bundles unify tools + prompts cleanly
    const ssh = byId.get('plugin:dsh-remote-ssh')
    expect(ssh?.kind).toBe('plugin')
    expect(ssh?.source).toBe('static-scan')
    expect(ssh?.tools.map(t => t.name)).toEqual(['remote_exec', 'remote_ls'])
    expect(ssh?.prompts.map(p => p.name)).toEqual(['plugin:remote-ssh'])

    const music = byId.get('plugin:dsh-music-player')
    expect(music?.label).toBe('Music Player')
    expect(music?.tools.map(t => t.name)).toEqual(['music_play', 'news_broadcast'])
    expect(music?.prompts.map(p => p.name)).toEqual(['tool:music-player', 'tool:music-player-news'])

    // Anti-false-positive: @acme/dsh-ui-meta must NOT claim official `read`
    expect(byId.get('plugin:@acme/dsh-ui-meta')).toBeUndefined()
    expect(byId.get('official:tool:read')?.tools.map(t => t.name)).toEqual(['read'])
    expect(byId.get('official:tool:read')?.prompts.map(p => p.name)).toEqual(['tool:read'])

    // MCP pairing unifies tools + mcp:<server> prompt
    const mcp = byId.get('mcp:paper_library')
    expect(mcp?.kind).toBe('mcp')
    expect(mcp?.tools.map(t => t.name)).toEqual(['mcp__paper_library__search_papers'])
    expect(mcp?.prompts.map(p => p.name)).toEqual(['mcp:paper_library'])

    // Multi-tool ToolDefinition.guidance groups schedule_create + schedule_list with tool:schedule
    const schedule = byId.get('official:tool:schedule')
    expect(schedule?.tools.map(t => t.name)).toEqual(['schedule_create', 'schedule_list'])
    expect(schedule?.prompts.map(p => p.name)).toEqual(['tool:schedule'])

    // Standalone tools and core prompts land in clean fallback buckets
    expect(byId.get(OFFICIAL_STANDALONE_BUNDLE_ID)?.tools.map(t => t.name)).toEqual(['todo_write'])
    expect(byId.get(CORE_PROMPTS_BUNDLE_ID)?.prompts.map(p => p.name)).toEqual(['harness:identity'])

    // Cache hit & invalidation on version/mtime change
    const secondScan = scanProfileBundles(profileDir, cachePath)
    expect(secondScan.find(s => s.packageName === 'dsh-remote-ssh')?.tools).toContain('remote_exec')
    writeFileSync(join(sshDir, 'index.ts'), `
      export function apply(ctx: any) {
        ctx.tools.register({ name: 'remote_exec_v2', description: 'Updated', parameters: {} })
      }
    `)
    const future = new Date(Date.now() + 5000)
    utimesSync(sshDir, future, future)
    const thirdScan = scanProfileBundles(profileDir, cachePath)
    expect(thirdScan.find(s => s.packageName === 'dsh-remote-ssh')?.tools).toEqual(['remote_exec_v2'])
  })

  it('honors explicit runtime registrations over static scan and handles managed bundles', () => {
    const promptCatalog: DshPromptCatalog = {
      source: 'live',
      collaborationPrompt: COLLABORATION_SYSTEM_PROMPT,
      sections: [
        { name: 'intelligent-ui:openui', text: 'UI', externalText: 'Brief UI', chars: 2, category: 'plugin', index: 0, alwaysShared: true },
        { name: 'custom:sec', text: 'Custom', chars: 6, category: 'plugin', index: 1 },
      ],
    }

    const catalog = buildSharedCapabilitiesCatalog({
      promptCatalog,
      automaticallyShared: [],
      explicitBundles: [
        {
          id: '@harness-together/intelligent-ui',
          label: 'Intelligent UI',
          tools: ['artifact', 'genui_validate'],
          prompts: ['intelligent-ui:openui'],
        },
        {
          id: 'my-custom-plugin',
          label: 'My Custom Plugin',
          tools: ['custom_run'],
          prompts: ['custom:sec'],
        },
      ],
      tools: [
        { name: 'artifact', description: 'Artifact', shared: true, alwaysShared: true },
        { name: 'genui_validate', description: 'Validate UI', shared: true, alwaysShared: true },
        { name: 'custom_run', description: 'Run custom', shared: false },
      ],
    })

    const uiBundle = catalog.bundles.find(b => b.id === 'plugin:@harness-together/intelligent-ui')!
    expect(uiBundle.source).toBe('explicit')
    expect(computeBundleStatus(uiBundle, undefined, undefined).state).toBe('managed')
    expect(buildBundlesTogglePatch([uiBundle], false)).toEqual({})

    const customBundle = catalog.bundles.find(b => b.id === 'plugin:my-custom-plugin')!
    expect(computeBundleStatus(customBundle, {}, {}).state).toBe('off')
    expect(computeBundleStatus(customBundle, { custom_run: true }, {}).state).toBe('partial')
    expect(computeBundleStatus(customBundle, { custom_run: true }, { shared: { 'custom:sec': true } }).state).toBe('on')
    expect(buildBundlesTogglePatch([customBundle], true)).toEqual({
      sharedTools: { custom_run: true },
      dshPromptSections: { shared: { 'custom:sec': true } },
    })
  })

  it('locks all enabled Together companion extensions as always-shared (managed) across prompts and tools', () => {
    expect(isTogetherCompanionPackage('@harness-together/goal-plus')).toBe(true)
    expect(isTogetherCompanionPackage('@harness-together/side-chat')).toBe(true)
    expect(isTogetherCompanionPackage('dsh-goal-plus')).toBe(true)
    expect(isTogetherCompanionPackage('dsh-remote-ssh')).toBe(true)
    expect(isTogetherCompanionPackage('@harness-together/remote-ssh')).toBe(true)
    expect(isTogetherCompanionPackage('acme-custom-plugin')).toBe(false)

    const profileDir = makeTempDir('dsh-companion-profile-')
    const cachePath = join(profileDir, 'cache.json')
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      name: 'desktop-profile',
      dsh: {
        profile: {
          bundles: ['@harness-together/goal-plus', 'dsh-remote-ssh'],
        },
      },
    }))

    const goalDir = join(profileDir, 'node_modules', '@harness-together', 'goal-plus', 'src')
    mkdirSync(goalDir, { recursive: true })
    writeFileSync(join(profileDir, 'node_modules', '@harness-together', 'goal-plus', 'package.json'), JSON.stringify({
      name: '@harness-together/goal-plus',
      version: '0.1.3',
      description: 'Independent Goal Plus mode',
    }))
    writeFileSync(join(goalDir, 'index.js'), `
      ctx.systemPrompt.section({ name: 'dsh-goal-plus', text: 'Goal Plus policy' })
      ctx.tools.register({ name: 'get_goal_plus', description: 'Read Goal Plus', parameters: {} })
      ctx.tools.register({ name: 'update_goal_plus', description: 'Update Goal Plus', parameters: {} })
    `)

    const resolved = resolveCompanionCapabilities({ profileDir, cachePath })
    expect(resolved.tools.has('get_goal_plus')).toBe(true)
    expect(resolved.tools.has('update_goal_plus')).toBe(true)
    expect(resolved.prompts.has('dsh-goal-plus')).toBe(true)

    const catalog = buildSharedCapabilitiesCatalog({
      profileDir,
      cachePath,
      automaticallyShared: [],
      promptCatalog: {
        source: 'live',
        collaborationPrompt: COLLABORATION_SYSTEM_PROMPT,
        sections: [
          { name: 'dsh-goal-plus', text: 'Goal Plus policy', chars: 16, category: 'plugin', index: 0 },
        ],
      },
      tools: [
        { name: 'get_goal_plus', description: 'Read Goal Plus', shared: false },
        { name: 'update_goal_plus', description: 'Update Goal Plus', shared: false },
      ],
    })

    const goalBundle = catalog.bundles.find(b => b.packageName === '@harness-together/goal-plus')!
    expect(goalBundle).toBeDefined()
    expect(goalBundle.prompts.every(p => p.alwaysShared === true)).toBe(true)
    expect(goalBundle.tools.every(t => t.alwaysShared === true && t.shared === true)).toBe(true)
    expect(computeBundleStatus(goalBundle, { get_goal_plus: false }, { shared: { 'dsh-goal-plus': false } }).state).toBe('managed')
    expect(buildBundlesTogglePatch([goalBundle], false)).toEqual({})
  })
})
