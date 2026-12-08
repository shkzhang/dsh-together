import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  COLLABORATION_SYSTEM_PROMPT,
  DEFAULT_SYSTEM_PROMPT,
  PROMPT_HARNESSES,
  classifyDshSectionCategory,
  hasAnyEnabledDshSection,
  mergeDshPromptSelections,
  migrateLegacySystemPromptAppend,
  nextDshSectionOverride,
  resolveDshSectionState,
  systemPromptFor,
} from '../src/system-prompts.ts'
import { readRemoteBridgeSettings, writeRemoteBridgeSettings } from '../src/remote-bridge.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('prompt additions', () => {
  it('provides the English environment template by default', () => {
    expect(DEFAULT_SYSTEM_PROMPT).toBe(COLLABORATION_SYSTEM_PROMPT)
    expect(systemPromptFor({}, 'codex')).toBe(COLLABORATION_SYSTEM_PROMPT)
    expect(systemPromptFor({}, 'dsh')).toBe(COLLABORATION_SYSTEM_PROMPT)
    expect(DEFAULT_SYSTEM_PROMPT).toMatchSnapshot()
  })

  it.each(PROMPT_HARNESSES)('assembles collaboration, selected DSH sections, shared custom, and %s custom in order', harness => {
    const result = systemPromptFor({
      systemPromptAppend: { text: 'Shared instructions' },
      harnessSystemPrompts: { [harness]: { text: 'Harness instructions' } },
    }, harness, { dshSections: ['DSH section A', 'DSH section B'] })
    const expected = harness === 'dsh'
      ? [COLLABORATION_SYSTEM_PROMPT, 'Shared instructions', 'Harness instructions'].join('\n\n')
      : [COLLABORATION_SYSTEM_PROMPT, 'DSH section A', 'DSH section B', 'Shared instructions', 'Harness instructions'].join('\n\n')
    expect(result).toBe(expected)
  })

  it('keeps independent additions enabled when shared custom is disabled or skipped via inheritShared', () => {
    const settings = {
      systemPromptAppend: { enabled: false, text: 'Shared hidden' },
      harnessSystemPrompts: {
        claude: { text: 'Claude only' },
        codex: { enabled: false, text: 'Off' },
      },
    }
    expect(systemPromptFor(settings, 'claude')).toBe(`${COLLABORATION_SYSTEM_PROMPT}\n\nClaude only`)
    expect(systemPromptFor(settings, 'codex')).toBe(COLLABORATION_SYSTEM_PROMPT)
    expect(systemPromptFor(settings, 'dsh')).toBe(COLLABORATION_SYSTEM_PROMPT)

    const optOut = {
      systemPromptAppend: { enabled: true, text: 'Shared text' },
      harnessSystemPrompts: {
        grok: { inheritShared: false, text: 'Grok only' },
        codex: { inheritShared: true, text: 'Codex extra' },
      },
    }
    expect(systemPromptFor(optOut, 'grok')).toBe(`${COLLABORATION_SYSTEM_PROMPT}\n\nGrok only`)
    expect(systemPromptFor(optOut, 'codex')).toBe(`${COLLABORATION_SYSTEM_PROMPT}\n\nShared text\n\nCodex extra`)
  })

  it('does not duplicate the built-in collaboration prompt when given legacy text', () => {
    expect(migrateLegacySystemPromptAppend({ enabled: true, text: DEFAULT_SYSTEM_PROMPT }, undefined))
      .toEqual({ enabled: true, text: '' })
    expect(migrateLegacySystemPromptAppend({ enabled: true, text: `${DEFAULT_SYSTEM_PROMPT}\n\nExtra line` }, undefined))
      .toEqual({ enabled: true, text: 'Extra line' })
    expect(migrateLegacySystemPromptAppend({ enabled: true, text: 'Completely custom' }, undefined))
      .toEqual({ enabled: true, text: 'Completely custom' })
    expect(systemPromptFor({ systemPromptAppend: { text: DEFAULT_SYSTEM_PROMPT } }, 'codex'))
      .toBe(COLLABORATION_SYSTEM_PROMPT)
    expect(systemPromptFor({ systemPromptAppend: { text: '' } }, 'dsh'))
      .toBe(COLLABORATION_SYSTEM_PROMPT)
    expect(systemPromptFor({ systemPromptAppend: { text: '  ' } }, 'dsh'))
      .toBe(COLLABORATION_SYSTEM_PROMPT)
  })

  it('reads legacy opt-outs, custom additions, and DSH section selections cleanly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fh-prompts-'))
    roots.push(root)
    const path = join(root, 'settings.json')
    await writeFile(path, JSON.stringify({
      systemPromptAppend: { enabled: false, text: '' },
      harnessSystemPrompts: {
        claude: { enabled: true, text: 'Keep this', inheritShared: false },
        codex: { enabled: false },
        other: { text: 'Ignored' },
      },
      dshPromptSections: {
        shared: { 'tool:read': true, 'tool:ignored': false },
        harnesses: {
          dsh: { 'tool:bash': 'off' },
          grok: { 'tool:read': 'off', 'plugin:alpha': 'on' },
          unknown: { 'tool:read': 'on' },
        },
      },
    }))
    const settings = readRemoteBridgeSettings(path)
    expect(settings.systemPromptAppend).toEqual({ enabled: false, text: '' })
    expect(settings.harnessSystemPrompts).toEqual({
      claude: { enabled: true, text: 'Keep this', inheritShared: false },
      codex: { enabled: false },
    })
    expect(settings.dshPromptSections).toEqual({
      shared: { 'tool:read': true },
      harnesses: {
        dsh: { 'tool:bash': 'off' },
        grok: { 'tool:read': 'off', 'plugin:alpha': 'on' },
      },
    })
    expect(systemPromptFor(settings, 'claude')).toBe(`${COLLABORATION_SYSTEM_PROMPT}\n\nKeep this`)

    // Clearing dshPromptSections removes the field from disk instead of keeping stale entries.
    writeRemoteBridgeSettings({ ...settings, dshPromptSections: {} }, path)
    expect(readRemoteBridgeSettings(path).dshPromptSections).toBeUndefined()
  })
})

describe('DSH section overlay semantics (Plan A)', () => {
  it('defaults DSH to native ON and external Harnesses to OFF, with Shared additive and Harness overrides winning', () => {
    expect(resolveDshSectionState(undefined, 'dsh', 'tool:bash')).toEqual({
      enabled: true, origin: 'dsh-native', inherited: true,
    })
    expect(resolveDshSectionState(undefined, 'codex', 'tool:bash')).toEqual({
      enabled: false, origin: 'default-off', inherited: false,
    })

    const selections = {
      shared: { 'plugin:alpha': true },
      harnesses: {
        dsh: { 'tool:bash': 'off' as const },
        grok: { 'plugin:alpha': 'off' as const },
        claude: { 'tool:read': 'on' as const },
      },
    }
    expect(resolveDshSectionState(selections, 'codex', 'plugin:alpha')).toEqual({
      enabled: true, origin: 'shared', inherited: true,
    })
    expect(resolveDshSectionState(selections, 'dsh', 'plugin:alpha')).toEqual({
      enabled: true, origin: 'shared', inherited: true,
    })
    expect(resolveDshSectionState(selections, 'grok', 'plugin:alpha')).toEqual({
      enabled: false, origin: 'override-off', inherited: true, override: 'off',
    })
    expect(resolveDshSectionState(selections, 'dsh', 'tool:bash')).toEqual({
      enabled: false, origin: 'override-off', inherited: true, override: 'off',
    })
    expect(resolveDshSectionState(selections, 'claude', 'tool:read')).toEqual({
      enabled: true, origin: 'override-on', inherited: false, override: 'on',
    })

    expect(hasAnyEnabledDshSection(undefined, 'codex')).toBe(false)
    expect(hasAnyEnabledDshSection(selections, 'codex')).toBe(true)
    expect(hasAnyEnabledDshSection(selections, 'grok')).toBe(false)
    expect(hasAnyEnabledDshSection(selections, 'claude')).toBe(true)
  })

  it('collapses toggles back to inherit when returning to inherited state', () => {
    const shared = { shared: { s1: true } }
    expect(nextDshSectionOverride(undefined, 'codex', 's1')).toBe('on')
    expect(nextDshSectionOverride({ harnesses: { codex: { s1: 'on' } } }, 'codex', 's1')).toBe('inherit')
    expect(nextDshSectionOverride(shared, 'grok', 's1')).toBe('off')
    expect(nextDshSectionOverride({ ...shared, harnesses: { grok: { s1: 'off' } } }, 'grok', 's1')).toBe('inherit')
    expect(nextDshSectionOverride(undefined, 'dsh', 's1')).toBe('off')
    expect(nextDshSectionOverride({ harnesses: { dsh: { s1: 'off' } } }, 'dsh', 's1')).toBe('inherit')

    const merged = mergeDshPromptSelections(
      { shared: { s1: true }, harnesses: { grok: { s1: 'off' } } },
      { shared: { s1: false }, harnesses: { grok: { s1: 'inherit' } } },
    )
    expect(merged).toEqual({})
  })

  it('classifies DSH section categories purely by generic namespace prefixes', () => {
    expect(classifyDshSectionCategory('tool:bash')).toBe('tool')
    expect(classifyDshSectionCategory('mcp:github')).toBe('mcp')
    expect(classifyDshSectionCategory('harness:identity')).toBe('core')
    expect(classifyDshSectionCategory('plan:policy')).toBe('core')
    expect(classifyDshSectionCategory('custom-plugin:guidance')).toBe('plugin')
  })
})
