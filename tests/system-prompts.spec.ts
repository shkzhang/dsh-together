import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SYSTEM_PROMPT, PROMPT_HARNESSES, systemPromptFor } from '../src/system-prompts.ts'
import { readRemoteBridgeSettings } from '../src/remote-bridge.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('prompt additions', () => {
  it('provides the English environment template by default', () => {
    expect(systemPromptFor({}, 'codex')).toBe(DEFAULT_SYSTEM_PROMPT)
    expect(DEFAULT_SYSTEM_PROMPT).toMatchSnapshot()
  })

  it.each(PROMPT_HARNESSES)('appends shared instructions before the %s addition', harness => {
    expect(systemPromptFor({
      systemPromptAppend: { text: 'Shared instructions' },
      harnessSystemPrompts: { [harness]: { text: 'Harness instructions' } },
    }, harness)).toBe('Shared instructions\n\nHarness instructions')
  })

  it('keeps independent additions enabled when shared instructions are disabled', () => {
    const settings = {
      systemPromptAppend: { enabled: false },
      harnessSystemPrompts: { claude: { text: 'Claude only' }, codex: { enabled: false, text: 'Off' } },
    }
    expect(systemPromptFor(settings, 'claude')).toBe('Claude only')
    expect(systemPromptFor(settings, 'codex')).toBeUndefined()
    expect(systemPromptFor(settings, 'dsh')).toBeUndefined()
  })

  it('does not replace intentionally empty shared text with the template', () => {
    expect(systemPromptFor({ systemPromptAppend: { text: '' } }, 'dsh')).toBeUndefined()
    expect(systemPromptFor({ systemPromptAppend: { text: '  ' } }, 'dsh')).toBeUndefined()
  })

  it('reads legacy opt-outs and independently configured additions without overwriting them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fh-prompts-'))
    roots.push(root)
    const path = join(root, 'settings.json')
    await writeFile(path, JSON.stringify({
      systemPromptAppend: { enabled: false, text: '' },
      harnessSystemPrompts: { claude: { enabled: true, text: 'Keep this' }, codex: { enabled: false }, other: { text: 'Ignored' } },
    }))
    const settings = readRemoteBridgeSettings(path)
    expect(settings.systemPromptAppend).toEqual({ enabled: false, text: '' })
    expect(settings.harnessSystemPrompts).toEqual({ claude: { enabled: true, text: 'Keep this' }, codex: { enabled: false } })
    expect(systemPromptFor(settings, 'claude')).toBe('Keep this')
  })
})
