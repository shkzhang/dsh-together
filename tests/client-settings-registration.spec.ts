// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => new Proxy({}, {
  has(_target, prop) {
    return typeof prop === 'string' && prop !== 'then'
  },
  get(_target, prop) {
    if (prop === '__esModule') return true
    if (prop === 'then' || typeof prop === 'symbol') return undefined
    return () => null
  },
}))

import { apply, resolveRootContext } from '../src/client/index.tsx'
import { zh } from '../src/client/locales.ts'

const CORDIS_ROOT = Symbol.for('cordis.root')

describe('resolveRootContext & settings.section registration on Cordis 4.2+', () => {
  it('resolves Symbol.for("cordis.root") without touching string .root on Cordis 4.2+ proxies', () => {
    const root = { id: 'root' }
    const child = new Proxy({ [CORDIS_ROOT]: root }, {
      get(target, prop, receiver) {
        if (prop === 'root') throw new Error('cannot get property "root" without inject')
        return Reflect.get(target, prop, receiver)
      },
    })
    expect(resolveRootContext(child)).toBe(root)
  })

  it('falls back to legacy .root on Cordis 4.0.x and to scope when .root throws', () => {
    const legacyRoot = { id: 'legacy-root' }
    expect(resolveRootContext({ root: legacyRoot })).toBe(legacyRoot)

    const strictChild = new Proxy({ id: 'child' }, {
      get(target, prop, receiver) {
        if (prop === 'root') throw new Error('cannot get property "root" without inject')
        return Reflect.get(target, prop, receiver)
      },
    })
    expect(resolveRootContext(strictChild)).toBe(strictChild)
  })

  it('registers settings.section ("智能体引擎") when child scope enforces Cordis 4.2+ strict inject proxy', async () => {
    const registeredSlots: Array<Record<string, unknown>> = []
    const rootRemoteOn = vi.fn(() => () => undefined)
    const rootListBundles = vi.fn(async () => ({ ok: true as const, value: [] }))

    const rootServices: Record<string, unknown> = {
      remote: { $on: rootRemoteOn },
      'remote.pluginManager': { listBundles: rootListBundles },
    }
    const rootCtx = {
      get(key: string) {
        return rootServices[key]
      },
    }

    const slots = {
      inject(_name: string, cb: () => void) {
        cb()
        return () => undefined
      },
      register(meta: Record<string, unknown>) {
        registeredSlots.push(meta)
        return () => undefined
      },
      subscribe: () => () => undefined,
      getEntries: () => [],
    }
    const locale = {
      register: () => () => undefined,
      bind: () => (key: keyof typeof zh) => zh[key],
      t: (key: keyof typeof zh) => zh[key],
      subscribe: () => () => undefined,
    }
    const childRemote = {
      $on: vi.fn(() => () => undefined),
      $call: vi.fn(async () => ({})),
      commands: { register: () => () => undefined },
      session: { modelCatalog: async () => ({ ok: true, value: {} }) },
    }
    const injectedServices: Record<string, unknown> = {
      slots,
      locale,
      remote: childRemote,
      'remote.commands': childRemote.commands,
      'remote.session': childRemote.session,
      sessions: { subscribe: () => () => undefined, get: () => null, list: () => [], on: () => () => undefined },
      uiConversation: {
        register: () => () => undefined,
        events: { register: () => () => undefined },
      },
      modelDirectories: { register: () => () => undefined },
      modelSelection: { register: () => () => undefined },
    }

    const makeStrictScope = (allowed: ReadonlySet<string>): Record<PropertyKey, unknown> => {
      const target: Record<PropertyKey, unknown> = {
        [CORDIS_ROOT]: rootCtx,
        effect(fn: () => (() => void) | void) {
          fn()
          return () => undefined
        },
        on: () => () => undefined,
        provide: () => () => undefined,
        get: (key: string) => injectedServices[key],
        inject(deps: readonly string[], callback: (scope: unknown) => void) {
          if (deps.every(dep => dep in injectedServices)) {
            callback(makeStrictScope(new Set([...allowed, ...deps])))
          }
          return () => undefined
        },
      }
      return new Proxy(target, {
        get(t, prop, receiver) {
          if (typeof prop === 'symbol' || Reflect.has(t, prop)) {
            return Reflect.get(t, prop, receiver)
          }
          if (typeof prop === 'string' && allowed.has(prop)) {
            return injectedServices[prop]
          }
          throw new Error(`cannot get property "${String(prop)}" without inject`)
        },
      })
    }

    const pluginCtx = makeStrictScope(new Set([
      'slots', 'locale', 'sessions', 'uiConversation', 'remote', 'remote.commands', 'remote.session', 'modelDirectories',
    ]))

    apply(pluginCtx as never)

    const settingsSection = registeredSlots.find(s => s.name === 'settings.section' && s.id === 'federated-harness')
    expect(settingsSection).toBeDefined()
    expect((settingsSection?.label as () => string)()).toBe(zh['perm.nav'])

    const injected = (settingsSection?.inject as () => {
      loadExtensions: () => Promise<unknown>
      subscribePluginEvents: (handlers: { onInstallState?: () => void }) => () => void
    })()

    await injected.loadExtensions()
    expect(rootListBundles).toHaveBeenCalledOnce()

    const unsub = injected.subscribePluginEvents({ onInstallState: () => undefined })
    expect(rootRemoteOn).toHaveBeenCalledWith('plugin-manager/install-state', expect.any(Function))
    unsub()
  })
})
