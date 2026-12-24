import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Fiber } from '@deepseek-ai/cordis'
import Include, { type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import Loader, { Group } from '@deepseek-ai/cordis-plugin-loader'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import * as Together from '../src/index.ts'
import * as PresetBootstrap from '../src/permission-preset.ts'
import { readPermission } from '../src/permissions.ts'
import { testAgent } from './harness.ts'

const bundlePath = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))
const bundle = loadOverlayPatches('Together permission preset test', bundlePath)
const base = loadOverlayPatches('DSH base bundle', fileURLToPath(new URL('../../../packages/bundle/base/cordis.patch.yml', import.meta.url)))
const permissionRow = base.flatMap(patch => patch.insert ?? []).find(entry => entry.id === 'permission')!
let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  vi.unstubAllEnvs()
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function boot(profile: PatchOptions[] = []): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-together-permission-'))
  vi.stubEnv('DSH_HOME', root)
  const settings = join(root, 'federated-harness')
  await mkdir(settings)
  await writeFile(join(settings, 'auto-approve.json'), JSON.stringify({ provider: 'deepseek', model: 'deepseek-v4.1-flash' }))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, JSON.stringify([
    { id: 'core', name: 'cordis:group', group: true, config: [{ ...permissionRow }] },
  ]))
  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(ApprovalService)
  ctx.provide('shell', {
    sandboxMode: 'workspace-write',
    resolve() { throw new Error('permission tests do not execute commands') },
    run() { throw new Error('permission tests do not execute commands') },
    start() { throw new Error('permission tests do not execute commands') },
  })
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, {
    include: Include,
    group: Group,
    'dsh-harness-together': Together,
    'dsh-harness-together/permission-preset': PresetBootstrap,
    '@deepseek-ai/dsh-permission-presets': PermissionPresetService,
  })
  // Module names use the same Loader import path as installed packages.
  const modules = ctx.loader.builtins
  ctx.loader.internal = Object.create(ctx.loader.internal ?? null, {
    import: { value: async (name: string) => {
      if (Object.hasOwn(modules, name)) return modules[name]
      throw new Error(`unexpected test module ${name}`)
    } },
  })
  await ctx.loader.create({ name: 'cordis:include', config: {
    path: pathToFileURL(configPath).href, patches: [...structuredClone(bundle), ...profile],
  } })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) {
    if (entry.fiber?.state === 3) await entry.fiber.await()
  }
  return ctx
}

describe('Together auto-approval preset on a composed host', () => {
  it('adds the menu entry once without selecting it or replacing built-in presets', async () => {
    const ctx = await boot()
    expect(ctx.permissionPresets.catalog().options.map(option => option.value)).toEqual([
      'read-only', 'workspace-write', 'danger-full-access', 'auto-approve',
    ])
    expect(ctx.permissionPresets.resolve('auto-approve').name).toBe('自动审批')
    const session = ctx.sessions.create(SessionId('preset-clean'))
    expect(readPermission(session, {}, ctx.permissionPresets)).toMatchObject({ preset: 'workspace-write', autoApprove: false })
    ctx.permissionPresets.set(session, 'auto-approve')
    expect(readPermission(session, {}, ctx.permissionPresets)).toMatchObject({ preset: 'auto-approve', sandbox: 'workspace-write', approval: 'ask', autoApprove: true })
  })

  it('accepts the released Cordis config callback with the Fiber as a parameter', async () => {
    const ctx = await boot()
    const [hook] = ctx.events.dispatch('waterfall', ['internal/config'])
    const permission = [...ctx.loader.entries()].find(entry => entry.options.id === 'permission')!.fiber!
    const unrelated = [...ctx.loader.entries()].find(entry => entry.options.id === 'dsh-harness-together')!.fiber!
    const validated = PermissionPresetService.Config({})
    const compose = vi.fn(() => validated)
    expect(hook(permission, compose)).toMatchObject({
      presets: { 'auto-approve': { sandbox: 'workspace-write', approval: 'ask' } },
      defaultPreset: validated.defaultPreset,
    })
    expect(compose).toHaveBeenCalledTimes(1)
    expect(hook(unrelated, compose)).toBe(validated)
    expect(hook({}, compose)).toBe(validated)
  })

  it.each(['ask', 'never'] as const)('preserves an existing same-ID preset with approval %s', async approval => {
    const existing = { name: '第三方审批', sandbox: 'read-only', approval, description: 'Keep this description' }
    const ctx = await boot([{ id: 'permission', config: { defaultPreset: 'custom-ask', presets: {
      'custom-ask': { sandbox: 'workspace-write', approval: 'ask' },
      'auto-approve': existing,
    } } }])
    expect(ctx.permissionPresets.resolve('auto-approve')).toMatchObject(existing)
    expect(ctx.permissionPresets.catalog().options.map(option => option.value)).toEqual(['custom-ask', 'auto-approve'])
    const session = ctx.sessions.create(SessionId(`preset-${approval}`))
    expect(ctx.permissionPresets.current(session)).toBe('custom-ask')
    ctx.permissionPresets.set(session, 'auto-approve')
    expect(readPermission(session, {}, ctx.permissionPresets)).toMatchObject({ preset: 'auto-approve', autoApprove: approval === 'ask', approval })
    const stream = vi.fn(async function* () {
      yield { type: 'text-delta', text: '{"decision":"allow"}' }
    })
    ctx.provide('llm', { stream })
    const human = vi.fn(async () => 'rejected' as const)
    ctx.on('approval/request', human)
    const agent = testAgent(ctx, session)
    session.append('turn/start', { turn: 1 })
    await expect(ctx.approval.request({ agent, toolName: 'codex.command_execution' }))
      .resolves.toBe(approval === 'ask' ? 'allowed-once' : 'rejected')
    expect(stream).toHaveBeenCalledTimes(approval === 'ask' ? 1 : 0)
    expect(human).not.toHaveBeenCalled()
  })

  it('keeps a same-label preset independent unless its ID is explicitly configured', async () => {
    const ctx = await boot([{ id: 'permission', config: { presets: {
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'third-party': { name: '自动审批', sandbox: 'workspace-write', approval: 'ask' },
    } } }])
    expect(ctx.permissionPresets.resolve('third-party').name).toBe('自动审批')
    expect(ctx.permissionPresets.resolve('auto-approve').name).toBe('Together · 自动审批')
    const session = ctx.sessions.create(SessionId('preset-label'))
    ctx.permissionPresets.set(session, 'third-party')
    expect(readPermission(session, {}, ctx.permissionPresets).autoApprove).toBe(false)
    expect(readPermission(session, {}, ctx.permissionPresets, ['third-party']).autoApprove).toBe(true)
  })

  it('keeps the host schema defaults when the Profile omits the preset table', async () => {
    const ctx = await boot([{ id: 'permission', config: {} }])
    expect(ctx.permissionPresets.catalog().options.map(option => option.value)).toEqual([
      'workspace-write', 'danger-full-access', 'auto-approve',
    ])
  })

  it('preserves an explicit default that uses a different policy', async () => {
    const ctx = await boot([{ id: 'permission', config: { defaultPreset: 'read-only', presets: {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    } } }])
    const session = ctx.sessions.create(SessionId('preset-explicit-default'))
    expect(ctx.permissionPresets.current(session)).toBe('read-only')
    expect(ctx.permissionPresets.catalog().options.map(option => option.value)).toEqual(['read-only', 'workspace-write', 'auto-approve'])
  })

  it('does not add a reviewer that would become the first match for legacy permission knobs', async () => {
    const ctx = await boot([{ id: 'permission', config: { defaultPreset: 'read-only', presets: {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
    } } }])
    expect(ctx.permissionPresets.catalog().options.map(option => option.value)).toEqual(['read-only'])
  })

  it('does not silently turn a missing inferred default into auto-approval', async () => {
    await expect(boot([{ id: 'permission', config: { presets: {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
    } } }])).rejects.toThrow(/defaults match no preset/)
  })

  it('does not add a preset when the main Together entry is disabled at startup', async () => {
    const ctx = await boot([{ id: 'dsh-harness-together', disabled: true }])
    expect(ctx.permissionPresets.catalog().options.map(option => option.value)).not.toContain('auto-approve')
  })

  it('still injects auto-approve during live hot-enable before the main Together row enters the loader', async () => {
    const ctx = await boot([{ id: 'permission', config: { defaultPreset: 'auto-approve' } }])
    const [hook] = ctx.events.dispatch('waterfall', ['internal/config'])
    const permission = [...ctx.loader.entries()].find(entry => entry.options.id === 'permission')!.fiber!
    const mainEntry = [...ctx.loader.entries()].find(entry => entry.options.name === 'dsh-harness-together')!
    // Simulate bundle hot-enable where permission-preset activates before the main row is registered.
    const spy = vi.spyOn(ctx.loader, 'entries').mockImplementation(function* () {
      for (const entry of [permission.entry!]) yield entry
    })
    try {
      expect(mainEntry.options.name).toBe('dsh-harness-together')
      const baseConfig = {
        defaultPreset: 'auto-approve',
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
          'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
        },
      }
      const resolved = hook(permission, () => baseConfig) as { presets?: Record<string, unknown> }
      expect(resolved.presets).toHaveProperty('auto-approve')
    } finally {
      spy.mockRestore()
    }
  })

  it('applies Together session-search preference to session-query-sqlite at boot without mutating legacy schemas', async () => {
    const ctx = await boot()
    const [hook] = ctx.events.dispatch('waterfall', ['internal/config'])
    const sqliteFiber = Object.assign(Object.create(Fiber.prototype), {
      entry: { options: { id: 'session-query-sqlite', name: '@deepseek-ai/dsh-session-query-sqlite' } },
      parent: { fiber: {} },
      runtime: {
        Config: {
          '~standard': {
            validate: (input: Record<string, unknown>) => ({ value: { path: ':memory:', openAt: 'startup', ...input } }),
          },
        },
      },
    })
    const baseCfg = { path: ':memory:', openAt: 'never' }
    // Without a saved Together preference, leave host config untouched.
    expect(hook(sqliteFiber, () => baseCfg)).toBe(baseCfg)

    // Saved enabled=true upgrades ':memory:' (or omitted path) to Together's on-disk SQLite path and first-search.
    const expectedDbPath = join(root!, 'federated-harness', 'session-query.sqlite')
    await writeFile(join(root!, 'federated-harness', 'session-search.json'), JSON.stringify({ enabled: true }))
    expect(hook(sqliteFiber, () => baseCfg)).toEqual({ path: expectedDbPath, openAt: 'first-search' })
    expect(hook(sqliteFiber, () => ({ openAt: 'never' }))).toEqual({ path: expectedDbPath, openAt: 'first-search' })
    // Explicit custom on-disk paths configured by the host profile are preserved.
    expect(hook(sqliteFiber, () => ({ path: '/tmp/custom-idx.db', openAt: 'never' }))).toEqual({ path: '/tmp/custom-idx.db', openAt: 'first-search' })

    // Saved enabled=false switches openAt to never without creating a persistent DB path.
    await writeFile(join(root!, 'federated-harness', 'session-search.json'), JSON.stringify({ enabled: false }))
    expect(hook(sqliteFiber, () => baseCfg)).toEqual({ path: ':memory:', openAt: 'never' })
    expect(hook(sqliteFiber, () => ({ path: '/tmp/idx.db', openAt: 'first-search' }))).toEqual({ path: '/tmp/idx.db', openAt: 'never' })

    // Older DSH schema without openAt stays untouched.
    const legacyFiber = Object.assign(Object.create(Fiber.prototype), {
      entry: { options: { id: 'session-query-sqlite', name: '@deepseek-ai/dsh-session-query-sqlite' } },
      parent: { fiber: {} },
      runtime: {
        Config: {
          '~standard': {
            validate: (input: Record<string, unknown>) => ({ value: { path: input.path ?? ':memory:' } }),
          },
        },
      },
    })
    const legacyCfg = { path: ':memory:' }
    expect(hook(legacyFiber, () => legacyCfg)).toBe(legacyCfg)
  })
})
