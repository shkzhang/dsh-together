import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { registerControlRoutes } from '../src/control-routes.ts'
import { SHARED_TOOLS_CATALOG_ROUTE } from '../src/invocations.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { installSessionCreate, resolveSessionCreatePolicy } from '../src/session-create.ts'
import { zhToolTitles } from '../src/tool-titles.ts'
import { en } from '../src/client/locales.ts'
import { toolDisplay } from '../src/client/toolDisplay.ts'
import type { AutoApproveReviewer } from '../src/auto-approve.ts'

function fakeAgent(id: string, origin?: 'subagent'): Agent {
  return {
    id,
    session: {
      id,
      header: origin ? { id, origin } : { id },
    },
  } as unknown as Agent
}

describe('registerAlwaysSharedTools', () => {
  it('registers, filters by agent predicate, handles throwing predicates, and disposes cleanly', () => {
    const ctx = new Context()
    const runtime = new FederatedHarnessRuntime(ctx, {
      defaultHarness: 'dsh',
      defaultMode: 'default',
    })

    const rootAgent = fakeAgent('root-1')
    const subAgent = fakeAgent('sub-1', 'subagent')

    const disposeRoot = runtime.registerAlwaysSharedTools(
      ['get_goal_plus', 'create_goal_plus', 'update_goal_plus', '  '],
      { when: agent => agent.session.header.origin !== 'subagent' },
    )
    const disposeVerifier = runtime.registerAlwaysSharedTools(
      ['submit_goal_plus_verification'],
      { when: agent => agent.session.header.origin === 'subagent' },
    )
    const disposeThrowing = runtime.registerAlwaysSharedTools(
      ['broken_tool'],
      { when: () => { throw new Error('boom') } },
    )

    // Without an agent (Settings catalog view), all registered tools are listed.
    expect(runtime.listAlwaysSharedTools()).toEqual([
      'get_goal_plus',
      'create_goal_plus',
      'update_goal_plus',
      'submit_goal_plus_verification',
      'broken_tool',
    ])

    // Root turn admits root tools only, not verifier or throwing predicate.
    expect(runtime.listAlwaysSharedTools(rootAgent)).toEqual([
      'get_goal_plus',
      'create_goal_plus',
      'update_goal_plus',
    ])
    expect(runtime.isAlwaysSharedTool('update_goal_plus', rootAgent)).toBe(true)
    expect(runtime.isAlwaysSharedTool('submit_goal_plus_verification', rootAgent)).toBe(false)
    expect(runtime.isAlwaysSharedTool('broken_tool', rootAgent)).toBe(false)

    // Verifier subagent turn admits submit_goal_plus_verification only.
    expect(runtime.listAlwaysSharedTools(subAgent)).toEqual(['submit_goal_plus_verification'])
    expect(runtime.isAlwaysSharedTool('submit_goal_plus_verification', subAgent)).toBe(true)
    expect(runtime.isAlwaysSharedTool('update_goal_plus', subAgent)).toBe(false)

    // Disposing removes tools immediately.
    disposeRoot()
    disposeVerifier()
    disposeThrowing()
    expect(runtime.listAlwaysSharedTools()).toEqual([])
    expect(runtime.isAlwaysSharedTool('update_goal_plus', rootAgent)).toBe(false)
  })

  it('exposes registered always-shared tools in /api/federated/shared-tools/catalog automaticallyShared and hides them from manual toggles', async () => {
    const routes = new Map<string, (req: unknown, res: unknown) => Promise<void> | void>()
    let registered: readonly string[] = ['get_goal_plus', 'update_goal_plus']
    const fakeCtx = {
      logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() },
      get(key: string) {
        if (key === 'webServer') {
          return {
            register(route: { path: string; handler: (req: unknown, res: unknown) => Promise<void> | void }) {
              routes.set(route.path, route.handler)
              return () => { routes.delete(route.path) }
            },
          }
        }
        if (key === 'tools') {
          return {
            getAll: () => [
              { name: 'get_goal_plus', description: 'Read Goal Plus', parameters: {} },
              { name: 'update_goal_plus', description: 'Update Goal Plus', parameters: {} },
              { name: 'custom_manual_tool', description: 'Manual tool', parameters: {} },
            ],
          }
        }
        return undefined
      },
    }
    const reviewer = {
      settings: () => ({}),
      update: vi.fn(),
      recent: () => [],
      observeLocale: vi.fn(),
    } as unknown as AutoApproveReviewer

    registerControlRoutes(fakeCtx as unknown as Context, reviewer, {
      listAlwaysSharedTools: () => registered,
    })

    const handler = routes.get(SHARED_TOOLS_CATALOG_ROUTE)
    expect(handler).toBeDefined()

    async function fetchCatalog() {
      let status = 0
      let body = ''
      await handler!({ method: 'GET', url: SHARED_TOOLS_CATALOG_ROUTE }, {
        writeHead(code: number) { status = code },
        end(text?: string) { body = text ?? '' },
      })
      expect(status).toBe(200)
      return JSON.parse(body) as {
        automaticallyShared: string[]
        groups: Array<{ id: string; tools: Array<{ name: string }> }>
      }
    }

    const withGoalPlus = await fetchCatalog()
    expect(withGoalPlus.automaticallyShared).toEqual(['dt_get_goal_plus', 'dt_update_goal_plus'])
    const coreNamesWith = withGoalPlus.groups.find(g => g.id === 'core')?.tools.map(t => t.name) ?? []
    expect(coreNamesWith).toEqual(['custom_manual_tool'])

    // Once unregistered, they disappear from automaticallyShared and return to manual catalog.
    registered = []
    const withoutGoalPlus = await fetchCatalog()
    expect(withoutGoalPlus.automaticallyShared).toEqual([])
    const coreNamesWithout = withoutGoalPlus.groups.find(g => g.id === 'core')?.tools.map(t => t.name) ?? []
    expect(coreNamesWithout).toEqual(['get_goal_plus', 'update_goal_plus', 'custom_manual_tool'])
  })

  it.each([false, true])('shares create_session for eligible callers only (allowSubagentSenders=%s)', async allowSubagentSenders => {
    const ctx = new Context()
    const runtime = new FederatedHarnessRuntime(ctx, {
      newConversationDefaults: { harness: 'dsh', mode: 'default' }, maxHistoryMessages: 20,
    })
    const unregister = vi.fn()
    class SessionTools extends Service {
      constructor() { super(ctx, 'tools') }
      get() { return undefined }
      register() { return unregister }
    }
    new SessionTools()
    try {
      const policy = resolveSessionCreatePolicy(allowSubagentSenders ? { allowSubagentSenders: true } : {})
      const dispose = installSessionCreate(ctx, runtime, policy)
      expect(runtime.listAlwaysSharedTools()).toEqual(['create_session'])
      expect(runtime.isAlwaysSharedTool('create_session', fakeAgent('root'))).toBe(true)
      expect(runtime.isAlwaysSharedTool('create_session', fakeAgent('child', 'subagent'))).toBe(allowSubagentSenders)
      dispose()
      expect(runtime.listAlwaysSharedTools()).toEqual([])
      expect(unregister).toHaveBeenCalledOnce()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('provides Chinese/English display titles and icons for session creation and Goal Plus bridged tools', () => {
    for (const id of [
      'dsh_tool_list_harness_models',
      'dsh_tool_create_session',
      'dsh_tool_get_goal_plus',
      'dsh_tool_create_goal_plus',
      'dsh_tool_update_goal_plus',
      'dsh_tool_submit_goal_plus_verification',
    ] as const) {
      expect(zhToolTitles[`tool.${id}`]).toBeTruthy()
      expect(en[`tool.${id}`]).toBeTruthy()
      expect(toolDisplay(id)?.title).toBe(`tool.${id}`)
      expect(toolDisplay(id.replace('dsh_tool_', 'dt_'))?.title).toBe(`tool.${id}`)
      expect(toolDisplay(`mcp_dsh-federated_${id.replace('dsh_tool_', 'dt_')}`)?.title).toBe(`tool.${id}`)
    }
  })
})
