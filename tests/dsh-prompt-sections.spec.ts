import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  READ_ORIGINAL_SECTIONS,
  createDshPromptSectionController,
  interpolateSectionText,
  isTopLevelAgent,
} from '../src/dsh-prompt-sections.ts'
import {
  TOGETHER_USER_SECTION_NAME,
  type SystemPromptSettings,
} from '../src/system-prompts.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

interface FakeSection {
  name: string
  text: string
  interpolate?: boolean
}

function fakeHarnessEnv(initialSections: readonly FakeSection[], variables: Record<string, string | undefined> = {}) {
  const lifecycleListeners = new Map<string, Set<(arg: unknown) => void>>()
  const waterfallListeners = new Set<(assembly: { sections: FakeSection[]; variables: Record<string, string | undefined> }, context: Record<PropertyKey, unknown>, next: () => Promise<{ sections: FakeSection[]; variables: Record<string, string | undefined> }>) => Promise<{ sections: FakeSection[]; variables: Record<string, string | undefined> }>>()
  const rootAgents: unknown[] = []

  const runAssemble = async (context: Record<PropertyKey, unknown> = {}) => {
    const base = {
      sections: initialSections.map(s => ({ ...s })),
      variables: { ...variables },
    }
    const list = [...waterfallListeners]
    const invoke = async (index: number): Promise<typeof base> => {
      const listener = list[index]
      if (listener === undefined) return base
      return listener(base, context, () => invoke(index + 1))
    }
    return invoke(0)
  }

  const sp = { assemble: vi.fn(runAssemble) }

  const makeAgent = (id: string, header?: { origin?: string; delegationDepth?: number }) => {
    const agent = {
      id,
      session: { id, header },
      ctx: {
        get: (key: string) => (key === 'systemPrompt' ? sp : undefined),
        inject: (_deps: readonly string[], callback: (scope: unknown) => (() => void) | void) => {
          const scope = {
            on: (event: string, listener: (a: { sections: FakeSection[]; variables: Record<string, string | undefined> }, c: Record<PropertyKey, unknown>, n: () => Promise<{ sections: FakeSection[]; variables: Record<string, string | undefined> }>) => Promise<{ sections: FakeSection[]; variables: Record<string, string | undefined> }>) => {
              if (event === 'system-prompt/assemble') waterfallListeners.add(listener)
              return () => { waterfallListeners.delete(listener) }
            },
          }
          const dispose = callback(scope)
          return () => { if (typeof dispose === 'function') dispose() }
        },
      },
    }
    return agent
  }

  const ctx = {
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() },
    get: (key: string) => {
      if (key === 'agents') return { roots: () => rootAgents }
      if (key === 'systemPrompt') return {
        assemble: vi.fn(async () => ({
          sections: initialSections.filter(s => !s.name.startsWith('tool:')).map(s => ({ ...s })),
          variables: { ...variables },
        })),
      }
      return undefined
    },
    on: (event: string, listener: (arg: unknown) => void) => {
      let set = lifecycleListeners.get(event)
      if (set === undefined) {
        set = new Set()
        lifecycleListeners.set(event, set)
      }
      set.add(listener)
      return () => { set?.delete(listener) }
    },
  }

  const emit = (event: string, payload: unknown) => {
    for (const listener of lifecycleListeners.get(event) ?? []) listener(payload)
  }

  return { ctx, sp, rootAgents, makeAgent, emit }
}

describe('DSH prompt section controller', () => {
  it('distinguishes top-level agents (delegationDepth 0) from subagents', () => {
    expect(isTopLevelAgent({ session: { header: { delegationDepth: 0 } } } as never)).toBe(true)
    expect(isTopLevelAgent({ session: { header: { origin: 'user', delegationDepth: 0 } } } as never)).toBe(true)
    expect(isTopLevelAgent({ session: { header: { origin: 'subagent' } } } as never)).toBe(false)
    expect(isTopLevelAgent({ session: { header: { delegationDepth: 1 } } } as never)).toBe(false)
  })

  it('interpolates known variables and leaves missing placeholders intact', () => {
    expect(interpolateSectionText('Hello {{user}} on {{missing}}', { user: 'Alice' })).toBe('Hello Alice on {{missing}}')
    expect(interpolateSectionText('Literal {{user}}', { user: 'Alice' }, false)).toBe('Literal {{user}}')
  })

  it('discovers scoped sections, excludes Together internal sections, caches to disk, and falls back when no agent is live', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fh-dsh-sections-'))
    roots.push(root)
    const env = fakeHarnessEnv([
      { name: 'harness:identity', text: 'You are DSH on {{os}}.' },
      { name: 'tool:bash', text: 'Run bash safely.' },
      { name: 'plugin:extra', text: 'Extra guidance.' },
      { name: TOGETHER_USER_SECTION_NAME, text: 'Together own section' },
    ], { os: 'macOS' })

    const settings: SystemPromptSettings = {}
    const controller = createDshPromptSectionController(env.ctx as never, {
      federatedRoot: root,
      readSettings: () => settings,
    })

    const agent = env.makeAgent('session-1', { delegationDepth: 0 })
    env.rootAgents.push(agent)
    env.emit('agent/created', agent)

    const liveCatalog = await controller.listSections()
    expect(liveCatalog.source).toBe('live')
    expect(liveCatalog.sections.map(s => s.name)).toEqual(['harness:identity', 'tool:bash', 'plugin:extra'])
    expect(liveCatalog.sections[0]?.text).toBe('You are DSH on macOS.')
    controller.dispose()

    // A fresh controller without any live agent restores the cached scoped list.
    const coldEnv = fakeHarnessEnv([{ name: 'harness:identity', text: 'Global only' }])
    const coldController = createDshPromptSectionController(coldEnv.ctx as never, {
      federatedRoot: root,
      readSettings: () => settings,
    })
    const cachedCatalog = await coldController.listSections()
    expect(cachedCatalog.source).toBe('cached')
    expect(cachedCatalog.sections.map(s => s.name)).toEqual(['harness:identity', 'tool:bash', 'plugin:extra'])
    coldController.dispose()
  })

  it('filters disabled DSH sections in-place on native turns without touching READ_ORIGINAL reads or subagents', async () => {
    const env = fakeHarnessEnv([
      { name: 'harness:identity', text: 'Identity' },
      { name: 'tool:bash', text: 'Bash docs' },
      { name: 'plugin:extra', text: 'Extra docs' },
      { name: TOGETHER_USER_SECTION_NAME, text: 'Together' },
    ])
    let settings: SystemPromptSettings = {
      dshPromptSections: {
        harnesses: { dsh: { 'tool:bash': 'off' } },
      },
    }
    const controller = createDshPromptSectionController(env.ctx as never, {
      readSettings: () => settings,
    })

    const topAgent = env.makeAgent('session-top', { delegationDepth: 0 })
    env.rootAgents.push(topAgent)
    env.emit('agent/created', topAgent)

    // Normal DSH turn clears disabled section text in-place while preserving order.
    const normalAssembly = await env.sp.assemble({ agent: topAgent, scope: topAgent })
    expect(normalAssembly.sections.map(s => [s.name, s.text])).toEqual([
      ['harness:identity', 'Identity'],
      ['tool:bash', ''],
      ['plugin:extra', 'Extra docs'],
      [TOGETHER_USER_SECTION_NAME, 'Together'],
    ])

    // READ_ORIGINAL bypasses our filter so Settings UI still sees original text.
    const originalAssembly = await env.sp.assemble({ agent: topAgent, scope: topAgent, [READ_ORIGINAL_SECTIONS]: true })
    expect(originalAssembly.sections.find(s => s.name === 'tool:bash')?.text).toBe('Bash docs')

    // Re-enabling DSH section takes effect immediately on the next assembly.
    settings = {}
    const restoredAssembly = await env.sp.assemble({ agent: topAgent, scope: topAgent })
    expect(restoredAssembly.sections.find(s => s.name === 'tool:bash')?.text).toBe('Bash docs')
    controller.dispose()
  })

  it('collects only enabled DSH sections for external Harnesses and short-circuits when none are enabled', async () => {
    const env = fakeHarnessEnv([
      { name: 'harness:identity', text: 'Identity for {{env}}' },
      { name: 'tool:read', text: 'Read tool' },
      { name: 'plugin:custom', text: 'Plugin custom' },
      { name: TOGETHER_USER_SECTION_NAME, text: 'Should never duplicate' },
    ], { env: 'prod' })
    const controller = createDshPromptSectionController(env.ctx as never, {
      readSettings: () => ({}),
    })
    const agent = env.makeAgent('session-ext', { delegationDepth: 0 })

    // Default external Harness: zero enabled DSH sections -> fast-path without calling assemble.
    expect(await controller.collectSelectedSectionsForHarness(agent as never, undefined, 'codex')).toEqual([])
    expect(env.sp.assemble).not.toHaveBeenCalled()

    // Shared + per-Harness override semantics.
    const selections = {
      shared: { 'harness:identity': true, 'tool:read': true },
      harnesses: {
        grok: { 'tool:read': 'off' as const },
        claude: { 'plugin:custom': 'on' as const },
      },
    }
    expect(await controller.collectSelectedSectionsForHarness(agent as never, selections, 'codex'))
      .toEqual(['Identity for prod', 'Read tool'])
    expect(await controller.collectSelectedSectionsForHarness(agent as never, selections, 'grok'))
      .toEqual(['Identity for prod'])
    expect(await controller.collectSelectedSectionsForHarness(agent as never, selections, 'claude'))
      .toEqual(['Identity for prod', 'Read tool', 'Plugin custom'])
    controller.dispose()
  })
})
