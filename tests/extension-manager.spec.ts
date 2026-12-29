import { expect, it, vi } from 'vitest'
import {
  EXTENSION_COMPAT_MANIFEST,
  NPM_MIRROR_REGISTRY,
  OFFICIAL_NPM_REGISTRY,
  applyExtension,
  applyExtensionDetailed,
  applySelfUpdate,
  checkSelfUpdate,
  checkUpdate,
  checkUpdateDetailed,
  exemptReleaseAgeBlockers,
  extensions,
  findExtension,
  findInstalledRegistryExtensions,
  findOutdatedInstalledExtensions,
  inspectLocal,
  inspectPublished,
  isExperimentalExtension,
  listExtensions,
  loadSelfUpdateDialogData,
  matchesPluginLog,
  pickSmartRegistry,
  publishedPackageName,
  readPreviousVersion,
  recordRunningVersion,
  recoverSelfBundle,
  rememberPreviousVersion,
  selectCompatibleExtensionCandidate,
  syncInstalledExtensions,
} from '../src/client/extension-manager.ts'
import { DESKTOP_RUNTIME_PATH_HEADER } from '../src/invocations.ts'
import { PLUGIN_RELEASE_AGE_EXEMPT_ROUTE } from '../src/plugin-update-contract.ts'

const name = 'dsh-side-chat'
const ok = <T>(value: T) => Promise.resolve({ ok: true as const, value })
const bundle = { name, enabled: false, version: '1.0.0', source: 'link:/dev/chat' }
const listBundles = () => ok([bundle])

it('looks up mounted namespaces on demand and respects unavailable management', async () => {
  const manager = { listBundles: vi.fn(listBundles) }
  const get = (key: string) => key === 'remote.pluginManager' ? manager : undefined
  await expect(listExtensions(get)).resolves.toMatchObject({ bundles: [bundle] })
  await expect(listExtensions(key => get(key) ?? { list: () => ok({ managementAvailable: false }) })).rejects.toThrow('management-unavailable')
  expect(manager.listBundles).toHaveBeenCalledOnce()
  await expect(listExtensions(() => undefined)).rejects.toThrow('remote.pluginManager')
})

it('supports both DSH 0.3.0+ options-taking listBundles and DSH 0.2.2 zero-arg listBundles', async () => {
  const v3ListBundles = vi.fn(async (...args: unknown[]) => {
    if (args.length !== 1) throw new Error(`client api: pluginManager/listBundles expected 1 argument(s), got ${String(args.length)}`)
    return { ok: true as const, value: [bundle] }
  })
  await expect(listExtensions(key => key === 'remote.pluginManager' ? { listBundles: v3ListBundles } : undefined))
    .resolves.toMatchObject({ bundles: [bundle] })
  expect(v3ListBundles).toHaveBeenCalledTimes(1)
  expect(v3ListBundles).toHaveBeenCalledWith({})

  const v2ListBundles = vi.fn(async (...args: unknown[]) => {
    if (args.length !== 0) throw new Error(`client api: pluginManager/listBundles expected 0 argument(s), got ${String(args.length)}`)
    return { ok: true as const, value: [bundle] }
  })
  await expect(listExtensions(key => key === 'remote.pluginManager' ? { listBundles: v2ListBundles } : undefined))
    .resolves.toMatchObject({ bundles: [bundle] })
  expect(v2ListBundles.mock.calls).toEqual([[{}], []])
})

it('retains transport and application errors', async () => {
  await expect(listExtensions(() => ({ list: async () => ({ ok: false, error: { message: 'denied' } }) }))).rejects.toThrow('denied')
  const manager = { listBundles, setBundleEnabled: () => ok({ application: 'failed', error: { code: 'locked' } }) }
  await expect(applyExtension(async () => ({ manager, bundles: [bundle] }), { name, packageName: name, kind: 'toggle', enabled: true })).rejects.toThrow('locked')
})

it('rejects implicit npm installs and checks local metadata before installing disabled', async () => {
  const inspect = vi.fn(async () => ({ ok: true as const, value: { status: 'accepted', name, version: '1.0.0', kind: 'path', bundle: true } }))
  const installBundle = vi.fn(() => ok({ application: 'applied' }))
  const manager = { listBundles, inspect, installBundle }
  const signal = new AbortController().signal
  await expect(inspectLocal(manager, name, name, signal)).rejects.toThrow('absolute-path')
  expect(inspect).not.toHaveBeenCalled()
  await expect(inspectLocal(manager, 'dsh-smart-titles', '/chat', signal)).rejects.toThrow('dsh-smart-titles')
  const plan = await inspectLocal(manager, name, '/chat', signal)
  expect(installBundle).not.toHaveBeenCalled()
  await applyExtension(async () => ({ manager, bundles: [] }), plan)
  expect(installBundle).toHaveBeenCalledWith('/chat', expect.objectContaining({ enabled: false, requestId: expect.any(String) }))
  expect(installBundle.mock.calls[0]?.[1]).not.toHaveProperty('expected')
})

it('filters registry releases and refuses to replace a local link even after a profile change', async () => {
  const stable = { version: '1.1.0', bundle: true, prerelease: false }
  const listVersions = vi.fn(() => ok({ status: 'listed' as const, registry: null, installed: '1.0.0', versions: [
    { ...stable, version: '3.0.0', incompatible: {} }, { ...stable, version: '2.1.0', deprecated: 'old' },
    { ...stable, version: '2.0.0', bundle: false }, { ...stable, version: '1.2.0-beta', prerelease: true }, stable,
  ] }))
  const updateBundle = vi.fn(() => ok({ result: { application: 'restart-required' } }))
  const manager = { listBundles, listVersions, updateBundle }
  await expect(checkUpdate(manager, name, bundle)).rejects.toThrow('not-updatable')
  expect(listVersions).not.toHaveBeenCalled()
  const registry = { ...bundle, name: '@harness-together/side-chat', source: '@harness-together/side-chat', update: 'registry' as const }
  const plan = await checkUpdate(manager, name, registry)
  expect(plan?.version).toBe('1.1.0')
  await expect(applyExtension(async () => ({ manager, bundles: [bundle] }), plan!)).rejects.toThrow('profile-changed')
  expect(updateBundle).not.toHaveBeenCalled()
  await expect(applyExtension(async () => ({ manager, bundles: [registry] }), plan!)).resolves.toBe('restart-required')
})

it('retries an unreachable registry with the approved mirror and keeps the exact inspected source', async () => {
  const registry = 'https://registry.npmmirror.com/'
  const packageName = '@harness-together/side-chat'
  const inspect = vi.fn().mockResolvedValueOnce({ ok: true, value: { status: 'refused', problem: 'network' } }).mockResolvedValueOnce({ ok: true,
    value: { status: 'accepted', name: packageName, version: '0.1.0', kind: 'registry', registry, bundle: true } })
  const plan = await inspectPublished({ listBundles, inspect }, name, new AbortController().signal)
  expect(inspect.mock.calls[1]?.[1]).toEqual({ registry })
  expect(plan).toMatchObject({ registry, spec: `${packageName}@0.1.0` })
})

it('installs the inspected scoped release, never the unrelated unscoped registry package', async () => {
  const packageName = '@harness-together/side-chat'
  const registry = 'https://registry.npmjs.org/'
  const inspect = vi.fn(() => ok({ status: 'accepted', name: packageName, version: '0.1.0', kind: 'registry', registry, bundle: true }))
  const installBundle = vi.fn(() => ok({ application: 'applied' }))
  const manager = { listBundles, inspect, installBundle }
  expect(findExtension([{ ...bundle, source: '^1.0.0', update: 'registry' }], name)).toBeUndefined()
  expect(extensions).toContain('dsh-goal-plus')
  expect(extensions).toContain('dsh-style-plus')
  expect(publishedPackageName('dsh-goal-plus')).toBe('@harness-together/goal-plus')
  expect(publishedPackageName('dsh-style-plus')).toBe('@harness-together/style-plus')
  expect(findExtension([{ name: 'dsh-goal-plus', enabled: true, version: '0.1.1', source: 'link:/dev/goal-plus' }], 'dsh-goal-plus')?.name).toBe('dsh-goal-plus')
  expect(findExtension([{ name: 'dsh-style-plus', enabled: true, version: '0.20.0', source: 'link:/dev/style-plus' }], 'dsh-style-plus')?.name).toBe('dsh-style-plus')
  expect(findExtension([{ name: '@harness-together/style-plus', enabled: true, version: '0.20.0', source: '0.20.0', update: 'registry' }], 'dsh-style-plus')?.name).toBe('@harness-together/style-plus')
  expect(findExtension([{ name: '@harness-together/goal-plus', enabled: true, version: '0.1.1', source: '0.1.1', update: 'registry' }], 'dsh-goal-plus')?.name).toBe('@harness-together/goal-plus')
  const plan = await inspectPublished(manager, name, new AbortController().signal)
  expect(installBundle).not.toHaveBeenCalled()
  await applyExtension(async () => ({ manager, bundles: [] }), plan)
  expect(installBundle).toHaveBeenCalledWith(`${packageName}@0.1.0`, expect.objectContaining({ registry, saveExact: true, enabled: false, requestId: expect.any(String) }))
  expect(installBundle.mock.calls[0]?.[1]).not.toHaveProperty('expected')
  await expect(applyExtension(async () => ({ manager, bundles: [bundle] }), plan)).rejects.toThrow('profile-changed')
})

it('checks Together self-update on official npm first, falls back to configured registry, and reports non-registry installs', async () => {
  const selfBundle = { name: 'dsh-harness-together', enabled: true, version: '0.1.12', source: '0.1.12', update: 'registry' as const }
  const stable = { version: '0.1.13', bundle: true, prerelease: false }
  const listVersions = vi.fn()
    .mockResolvedValueOnce({ ok: true as const, value: { status: 'refused' as const, reason: 'network timeout' } })
    .mockResolvedValueOnce({ ok: true as const, value: { status: 'listed' as const, registry: 'https://registry.npmmirror.com/', installed: '0.1.12', versions: [
      { ...stable, version: '0.2.0', incompatible: {} }, { ...stable, version: '0.1.14-rc.1', prerelease: true }, stable,
    ] } })
  const updateBundle = vi.fn(() => ok({ from: '0.1.12', to: '0.1.13', step: 'install', result: { application: 'restart-required' } }))
  const load = async () => ({ manager: { listBundles, listVersions, updateBundle }, bundles: [selfBundle] })

  const checked = await checkSelfUpdate(load, '0.1.12')
  expect(listVersions.mock.calls).toEqual([
    ['dsh-harness-together', { registry: OFFICIAL_NPM_REGISTRY }],
    ['dsh-harness-together', {}],
  ])
  expect(checked).toEqual({
    kind: 'ready',
    plan: {
      packageName: 'dsh-harness-together',
      version: '0.1.13',
      installed: '0.1.12',
      registry: 'https://registry.npmmirror.com/',
      source: '0.1.12',
    },
  })

  await expect(applySelfUpdate(load, checked.kind === 'ready' ? checked.plan : (() => { throw new Error('expected ready') })()))
    .resolves.toEqual({ status: 'restart-required', version: '0.1.13' })
  expect(updateBundle).toHaveBeenCalledWith('dsh-harness-together', '0.1.13', expect.objectContaining({
    registry: 'https://registry.npmmirror.com/',
    requestId: expect.any(String),
  }))

  const localLoad = async () => ({
    manager: { listBundles, listVersions, updateBundle },
    bundles: [{ name: 'dsh-harness-together', enabled: true, version: '0.1.12', source: 'file:/tmp/dsh-harness-together-0.1.12.tgz' }],
  })
  listVersions.mockClear()
  await expect(checkSelfUpdate(localLoad, '0.1.12')).resolves.toEqual({ kind: 'unsupported' })
  expect(listVersions).not.toHaveBeenCalled()
})

it('detects pending restarts, incompatible releases, profile changes, and automatic rollbacks during self-update', async () => {
  const selfBundle = { name: 'dsh-harness-together', enabled: true, version: '0.1.13', source: '0.1.13', update: 'registry' as const }
  const listVersions = vi.fn()
  const updateBundle = vi.fn(() => ok({
    from: '0.1.12',
    to: '0.1.13',
    step: 'install',
    result: { application: 'failed', error: { code: 'operation-error', diagnostic: 'ERR_PNPM_FETCH_500' } },
    restore: { application: 'applied' },
  }))
  await expect(checkSelfUpdate(async () => ({ manager: { listBundles, listVersions, updateBundle }, bundles: [selfBundle] }), '0.1.12'))
    .resolves.toEqual({ kind: 'restart-pending', version: '0.1.13' })
  expect(listVersions).not.toHaveBeenCalled()

  const olderBundle = { ...selfBundle, version: '0.1.12', source: '0.1.12' }
  listVersions.mockResolvedValueOnce({
    ok: true as const,
    value: { status: 'listed' as const, registry: OFFICIAL_NPM_REGISTRY, installed: '0.1.12', versions: [{ version: '0.2.0', bundle: true, prerelease: false, incompatible: { reason: 'dsh' } }] },
  })
  await expect(checkSelfUpdate(async () => ({ manager: { listBundles, listVersions, updateBundle }, bundles: [olderBundle] }), '0.1.12'))
    .resolves.toEqual({ kind: 'incompatible', version: '0.2.0' })

  const plan = { packageName: 'dsh-harness-together', version: '0.1.13', installed: '0.1.12', registry: OFFICIAL_NPM_REGISTRY, source: '0.1.12' }
  await expect(applySelfUpdate(async () => ({ manager: { listBundles, updateBundle }, bundles: [{ name: olderBundle.name, enabled: olderBundle.enabled, version: olderBundle.version, source: 'link:/dev/together' }] }), plan))
    .rejects.toThrow('profile-changed')
  await expect(applySelfUpdate(async () => ({ manager: { listBundles, updateBundle }, bundles: [olderBundle] }), plan))
    .resolves.toEqual({ status: 'failed', failedStep: 'install', detail: 'ERR_PNPM_FETCH_500', restoredFrom: '0.1.12' })
})

it('tracks previous version history and selects mirror registry automatically when synced', () => {
  const store = new Map<string, string>()
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v) },
  }
  expect(recordRunningVersion('0.1.25', storage)).toBeUndefined()
  expect(readPreviousVersion('0.1.25', storage)).toBeUndefined()
  expect(recordRunningVersion('0.1.26', storage)).toBe('0.1.25')
  expect(readPreviousVersion('0.1.26', storage)).toBe('0.1.25')
  rememberPreviousVersion('0.1.26', '0.1.27-beta.1', storage)
  expect(readPreviousVersion('0.1.27-beta.1', storage)).toBe('0.1.26')

  expect(pickSmartRegistry('0.1.26', { mirrorSynced: { '0.1.26': true }, preferredRegistry: OFFICIAL_NPM_REGISTRY })).toBe(NPM_MIRROR_REGISTRY)
  expect(pickSmartRegistry('0.1.27-beta.1', { mirrorSynced: { '0.1.27-beta.1': false }, preferredRegistry: OFFICIAL_NPM_REGISTRY })).toBe(OFFICIAL_NPM_REGISTRY)
})

it('builds 3 selectable channels (previous, stable default, beta) and supports safe downgrade with automatic restore', async () => {
  const store = new Map<string, string>()
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v) },
  }
  recordRunningVersion('0.1.24', storage)
  recordRunningVersion('0.1.25', storage)

  const selfBundle = { name: 'dsh-harness-together', enabled: true, version: '0.1.25', source: '0.1.25', update: 'registry' as const }
  const listVersions = vi.fn(async () => ok({
    status: 'listed' as const,
    registry: OFFICIAL_NPM_REGISTRY,
    installed: '0.1.25',
    versions: [
      { version: '0.1.27-beta.1', bundle: true, prerelease: true },
      { version: '0.1.26', bundle: true, prerelease: false },
    ],
  }))
  const removeBundle = vi.fn(async () => ok({ application: 'applied' }))
  const installBundle = vi.fn(async () => ok({ application: 'applied' }))
  const updateBundle = vi.fn(async () => ok({ from: '0.1.25', to: '0.1.26', step: 'install', result: { application: 'applied' } }))
  const manager = { listBundles, listVersions, updateBundle, removeBundle, installBundle }
  const load = async () => ({ manager, bundles: [selfBundle] })

  const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
    latestStable: '0.1.26',
    latestBeta: '0.1.27-beta.1',
    mirrorSynced: { '0.1.24': true, '0.1.26': true, '0.1.27-beta.1': false },
    releases: [
      { version: '0.1.27-beta.1', tag: 'v0.1.27-beta.1', prerelease: true, summary: 'Beta notes', source: 'github' },
      { version: '0.1.26', tag: 'v0.1.26', prerelease: false, summary: 'Stable notes', source: 'github' },
      { version: '0.1.24', tag: 'v0.1.24', prerelease: false, summary: 'Old notes', source: 'github' },
    ],
  })))

  const stableOnly = await loadSelfUpdateDialogData({
    currentVersion: '0.1.25',
    loadExtensions: load,
    fetcher,
    storage,
  })
  expect(stableOnly.includeBeta).toBe(false)
  expect(fetcher).toHaveBeenLastCalledWith('/api/federated-harness/plugin-releases', expect.objectContaining({ cache: 'no-store' }))
  expect(stableOnly.options.map(o => [o.channel, o.version, o.relation, o.registry])).toEqual([
    ['previous', '0.1.24', 'downgrade', NPM_MIRROR_REGISTRY],
    ['stable', '0.1.26', 'upgrade', NPM_MIRROR_REGISTRY],
  ])

  const dialog = await loadSelfUpdateDialogData({
    currentVersion: '0.1.25',
    includeBeta: true,
    loadExtensions: load,
    fetcher,
    storage,
  })
  expect(dialog.includeBeta).toBe(true)
  expect(fetcher).toHaveBeenLastCalledWith('/api/federated-harness/plugin-releases?includeBeta=1', expect.objectContaining({ cache: 'no-store' }))
  expect(dialog.defaultSelection).toBe('stable')
  expect(dialog.canSelfUpdate).toBe(true)
  expect(dialog.canDowngrade).toBe(true)
  expect(dialog.options.map(o => [o.channel, o.version, o.relation, o.registry])).toEqual([
    ['previous', '0.1.24', 'downgrade', NPM_MIRROR_REGISTRY],
    ['stable', '0.1.26', 'upgrade', NPM_MIRROR_REGISTRY],
    ['beta', '0.1.27-beta.1', 'upgrade', OFFICIAL_NPM_REGISTRY],
  ])

  // Downgrade invokes removeBundle + installBundle(exact)
  const steps: string[] = []
  const down = await applySelfUpdate(load, {
    packageName: 'dsh-harness-together',
    version: '0.1.24',
    installed: '0.1.25',
    registry: NPM_MIRROR_REGISTRY,
    source: '0.1.25',
  }, { requestId: 'req-down', onStep: s => steps.push(s) })
  expect(down).toEqual({ status: 'applied', version: '0.1.24' })
  expect(steps).toEqual(['removing', 'installing'])
  expect(removeBundle).toHaveBeenCalledWith('dsh-harness-together')
  expect(installBundle).toHaveBeenCalledWith('dsh-harness-together@0.1.24', expect.objectContaining({
    registry: NPM_MIRROR_REGISTRY,
    saveExact: true,
    enabled: true,
    requestId: 'req-down',
  }))

  // Failed downgrade restores previous version automatically
  installBundle
    .mockResolvedValueOnce({ ok: true, value: { application: 'failed', error: { code: 'network', diagnostic: 'ECONNRESET' } } })
    .mockResolvedValueOnce({ ok: true, value: { application: 'applied' } })
  const failedDown = await applySelfUpdate(load, {
    packageName: 'dsh-harness-together',
    version: '0.1.24',
    installed: '0.1.25',
    registry: NPM_MIRROR_REGISTRY,
    source: '0.1.25',
  })
  expect(failedDown).toEqual({ status: 'failed', failedStep: 'install', detail: 'ECONNRESET', restoredFrom: '0.1.25' })

  // Failed downgrade + failed auto-restore signals needsManualRecovery, recoverable via recoverSelfBundle
  installBundle
    .mockResolvedValueOnce({ ok: true, value: { application: 'failed', error: { code: 'network', diagnostic: 'ETIMEDOUT' } } })
    .mockResolvedValueOnce({ ok: true, value: { application: 'failed', error: { code: 'network' } } })
  const lost = await applySelfUpdate(load, {
    packageName: 'dsh-harness-together',
    version: '0.1.24',
    installed: '0.1.25',
    registry: NPM_MIRROR_REGISTRY,
    source: '0.1.25',
  })
  expect(lost).toEqual({ status: 'failed', failedStep: 'install', detail: 'ETIMEDOUT', needsManualRecovery: true })

  installBundle.mockResolvedValueOnce({ ok: true, value: { application: 'applied' } })
  expect(await recoverSelfBundle(manager, '0.1.25', { registry: OFFICIAL_NPM_REGISTRY, requestId: 'req-rec' }))
    .toEqual({ status: 'applied', version: '0.1.25' })
  expect(installBundle).toHaveBeenLastCalledWith('dsh-harness-together@0.1.25', {
    registry: OFFICIAL_NPM_REGISTRY,
    saveExact: true,
    enabled: true,
    requestId: 'req-rec',
  })
})

it('exposes rollback and cancel details in applyExtensionDetailed', async () => {
  const registryBundle = { ...bundle, name: '@harness-together/side-chat', source: '0.1.0', version: '0.1.0', update: 'registry' as const }
  const updateBundle = vi.fn()
    .mockResolvedValueOnce(ok({
      from: '0.1.0',
      to: '0.2.0',
      result: { application: 'failed', error: { code: 'err', diagnostic: 'BROKEN' } },
      restore: { application: 'applied' },
    }))
    .mockResolvedValueOnce(ok({
      from: '0.1.0',
      to: '0.2.0',
      result: { application: 'cancelled' },
      restore: { application: 'applied' },
    }))
  const load = async () => ({ manager: { listBundles, updateBundle }, bundles: [registryBundle] })
  const plan = { name, packageName: '@harness-together/side-chat', kind: 'update' as const, version: '0.2.0', registry: null, installed: '0.1.0', source: '0.1.0' }
  expect(await applyExtensionDetailed(load, plan, { requestId: 'ext-1' })).toEqual({
    status: 'failed',
    detail: 'BROKEN',
    restoredFrom: '0.1.0',
  })
  expect(await applyExtensionDetailed(load, plan, { requestId: 'ext-2' })).toEqual({
    status: 'cancelled',
    restoredFrom: '0.1.0',
  })
})

it('retries Windows EPERM during removeBundle and heals half-removed dependencies on rollback/recovery', async () => {
  const noSleep = async () => undefined
  const selfBundle = {
    name: 'dsh-harness-together',
    enabled: true,
    version: '0.1.27-beta.4',
    source: '0.1.27-beta.4',
    update: 'registry' as const,
  }

  // Case 1: `removeBundle` hits Windows EPERM once (after disabling bundle), succeeds on retry, then install succeeds.
  const removeBundle = vi.fn()
    .mockResolvedValueOnce(ok({
      application: 'failed',
      changed: true,
      error: { code: 'operation-error', diagnostic: "EPERM: operation not permitted, rename 'package.json.123' -> 'package.json'" },
    }))
    .mockResolvedValueOnce(ok({ application: 'applied', changed: true }))
  const installBundle = vi.fn().mockResolvedValueOnce(ok({ application: 'applied' }))
  const listSelfBundles = vi.fn(async () => ok([selfBundle]))
  const manager = { listBundles: listSelfBundles, removeBundle, installBundle }
  const load = async () => ({ manager, bundles: [selfBundle] })

  const retrySuccess = await applySelfUpdate(load, {
    packageName: 'dsh-harness-together',
    version: '0.1.27-beta.3',
    installed: '0.1.27-beta.4',
    registry: NPM_MIRROR_REGISTRY,
    source: '0.1.27-beta.4',
  }, { requestId: 'win-retry-1', sleep: noSleep })
  expect(retrySuccess).toEqual({ status: 'applied', version: '0.1.27-beta.3' })
  expect(removeBundle).toHaveBeenCalledTimes(2)
  expect(installBundle).toHaveBeenCalledTimes(1)

  // Case 2: All removeBundle attempts fail with EPERM after `changed: true` AND auto-recovery also fails ->
  // must NOT falsely report `restoredFrom`; must surface `needsManualRecovery: true`.
  const brokenSelfBundle = { ...selfBundle, enabled: false, error: { code: 'missing', diagnostic: 'cannot resolve profile bundle' } }
  const alwaysLockedRemove = vi.fn().mockResolvedValue(ok({
    application: 'failed',
    changed: true,
    error: { code: 'operation-error', diagnostic: 'EPERM: operation not permitted, rename package.json' },
  }))
  const blockedInstall = vi.fn().mockResolvedValue(ok({
    application: 'failed',
    error: { code: 'already-installed', diagnostic: 'dsh-harness-together is already installed' },
  }))
  const brokenLoad = async () => ({
    manager: {
      listBundles: vi.fn(async () => ok([brokenSelfBundle])),
      removeBundle: alwaysLockedRemove,
      installBundle: blockedInstall,
    },
    bundles: [selfBundle],
  })
  const needsRecovery = await applySelfUpdate(brokenLoad, {
    packageName: 'dsh-harness-together',
    version: '0.1.27-beta.3',
    installed: '0.1.27-beta.4',
    registry: NPM_MIRROR_REGISTRY,
    source: '0.1.27-beta.4',
  }, { requestId: 'win-fail-1', sleep: noSleep })
  expect(needsRecovery).toEqual({
    status: 'failed',
    failedStep: 'remove',
    detail: 'EPERM: operation not permitted, rename package.json',
    needsManualRecovery: true,
  })

  // Case 3: `recoverSelfBundle` cleans up a stale half-removed `dependencies` entry before reinstalling.
  const cleanupRemove = vi.fn().mockResolvedValue(ok({ application: 'applied', changed: true }))
  const cleanInstall = vi.fn().mockResolvedValue(ok({ application: 'applied' }))
  const recovered = await recoverSelfBundle({
    listBundles: vi.fn(async () => ok([brokenSelfBundle])),
    removeBundle: cleanupRemove,
    installBundle: cleanInstall,
  }, '0.1.27-beta.4', { registry: NPM_MIRROR_REGISTRY, requestId: 'rec-win-1', sleep: noSleep })
  expect(recovered).toEqual({ status: 'applied', version: '0.1.27-beta.4' })
  expect(cleanupRemove).toHaveBeenCalledWith('dsh-harness-together')
  expect(cleanInstall).toHaveBeenCalledWith('dsh-harness-together@0.1.27-beta.4', expect.objectContaining({
    registry: NPM_MIRROR_REGISTRY,
    saveExact: true,
    enabled: true,
  }))
})

it('does not misclassify ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION as a Windows EPERM lock or lost plugin', async () => {
  const noSleep = vi.fn(async () => {})
  const selfBundle = {
    name: 'dsh-harness-together',
    enabled: true,
    version: '0.1.27-beta.5',
    source: '0.1.27-beta.5',
    update: 'registry' as const,
  }
  const violationDiag = [
    '[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 2 lockfile entries failed verification:',
    '@harness-together/goal-plus@0.1.3 was published at 2026-12-24T07:51:37.409Z, within the minimumReleaseAge cutoff (2026-12-23T14:19:06.189Z)',
    '@harness-together/smart-titles@0.1.3 was published at 2026-12-24T07:54:58.284Z, within the minimumReleaseAge cutoff (2026-12-23T14:19:06.189Z)',
  ].join('\n')

  let bundleEnabled = true
  const removeBundle = vi.fn()
  const installBundle = vi.fn()
  const setBundleEnabled = vi.fn(async (_pkg: string, enabled: boolean) => {
    bundleEnabled = enabled
    return ok({ application: 'applied', changed: true })
  })
  const updateBundle = vi.fn(async () => {
    // Faithful DSH `removeBundle` behavior: disables & unloads the bundle BEFORE running `pnpm remove`.
    bundleEnabled = false
    return ok({
      from: '0.1.27-beta.5',
      to: '0.1.27-beta.6',
      step: 'remove',
      result: {
        application: 'failed',
        changed: true,
        error: { code: 'operation-error', diagnostic: violationDiag },
      },
    })
  })
  const listBundles = vi.fn(async () => ok([{ ...selfBundle, enabled: bundleEnabled }]))

  const upgradeRes = await applySelfUpdate(
    async () => ({
      manager: { listBundles, updateBundle, removeBundle, installBundle, setBundleEnabled },
      bundles: [{ ...selfBundle, enabled: bundleEnabled }],
    }),
    {
      packageName: 'dsh-harness-together',
      version: '0.1.27-beta.6',
      installed: '0.1.27-beta.5',
      registry: OFFICIAL_NPM_REGISTRY,
      source: '0.1.27-beta.5',
    },
    { requestId: 'rel-age-1', sleep: noSleep },
  )

  expect(upgradeRes.status).toBe('failed')
  if (upgradeRes.status !== 'failed') return
  expect(setBundleEnabled).toHaveBeenCalledWith('dsh-harness-together', true)
  expect(bundleEnabled).toBe(true)
  expect(upgradeRes.needsManualRecovery).toBeUndefined()
  expect(upgradeRes.restoredFrom).toBe('0.1.27-beta.5')
  expect(upgradeRes.releaseAgeFailure?.code).toBe('ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION')
  expect(upgradeRes.releaseAgeFailure?.packages.map(p => p.spec)).toEqual([
    '@harness-together/goal-plus@0.1.3',
    '@harness-together/smart-titles@0.1.3',
  ])
  expect(removeBundle).not.toHaveBeenCalled()
  expect(installBundle).not.toHaveBeenCalled()
  expect(noSleep).not.toHaveBeenCalled()

  // Downgrade path also stops immediately without 3x retry, re-enables bundle, and avoids false manual recovery.
  const downgradeRemove = vi.fn(async () => {
    bundleEnabled = false
    return ok({
      application: 'failed',
      changed: true,
      error: { code: 'operation-error', diagnostic: violationDiag },
    })
  })
  const downgradeRes = await applySelfUpdate(
    async () => ({
      manager: { listBundles, updateBundle, removeBundle: downgradeRemove, installBundle, setBundleEnabled },
      bundles: [{ ...selfBundle, enabled: bundleEnabled }],
    }),
    {
      packageName: 'dsh-harness-together',
      version: '0.1.26',
      installed: '0.1.27-beta.5',
      registry: OFFICIAL_NPM_REGISTRY,
      source: '0.1.27-beta.5',
    },
    { requestId: 'rel-age-2', sleep: noSleep },
  )
  expect(downgradeRemove).toHaveBeenCalledTimes(1)
  expect(bundleEnabled).toBe(true)
  expect(downgradeRes.status).toBe('failed')
  if (downgradeRes.status === 'failed') {
    expect(downgradeRes.restoredFrom).toBe('0.1.27-beta.5')
    expect(downgradeRes.needsManualRecovery).toBeUndefined()
    expect(downgradeRes.releaseAgeFailure?.packages).toHaveLength(2)
  }
})

it('associates requestless removal logs with the exact package, not other plugin operations', () => {
  const chunk = { argv: ['pnpm', 'remove', 'dsh-harness-together'], jobId: '1', cwd: '/tmp', stream: 'stderr' as const, text: 'pnpm error' }
  expect(matchesPluginLog(chunk, 'active', 'dsh-harness-together')).toBe(true)
  expect(matchesPluginLog(chunk, 'active', 'dsh-harness')).toBe(false)
  expect(matchesPluginLog({ ...chunk, requestId: 'other' }, 'active', 'dsh-harness-together')).toBe(false)
})

const anonymousPolicy = '[ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED] 4 resolution-policy violations were produced'

it.each([true, false])('checks the old bundle when only the removal log names the policy (present: %s)', async present => {
  const current = { name: 'dsh-harness-together', version: '0.1.29-beta.4', enabled: true, source: '0.1.29-beta.4', update: 'registry' as const }
  const manager = {
    listBundles: () => ok(present ? [{ ...current, enabled: false }] : []),
    updateBundle: () => ok({ step: 'remove', result: { application: 'failed' as const, changed: present,
      error: { code: 'operation-error', diagnostic: 'pnpm failed' } } }),
    removeBundle: vi.fn(), installBundle: vi.fn(),
    setBundleEnabled: vi.fn(() => ok({ application: 'applied' as const })),
  }
  const result = await applySelfUpdate(async () => ({ manager, bundles: [current] }), {
    packageName: current.name, version: '0.1.29-beta.6', installed: current.version, registry: null, source: current.source,
  }, { logs: [anonymousPolicy], sleep: async () => {} })
  expect(result).toMatchObject({ status: 'failed', failedStep: 'remove', releaseAgeFailure: { packages: [], violationCount: 4 },
    ...(present ? { restoredFrom: current.version } : { needsManualRecovery: true }) })
  expect(manager.setBundleEnabled).toHaveBeenCalledTimes(present ? 1 : 0)
  expect(manager.removeBundle).not.toHaveBeenCalled()
  expect(manager.installBundle).not.toHaveBeenCalled()
})

it('does not retry a downgrade removal if the policy refusal appeared only in the log', async () => {
  const current = { name: 'dsh-harness-together', version: '0.1.29-beta.4', enabled: true, source: '0.1.29-beta.4', update: 'registry' as const }
  const logs: string[] = []
  const manager = {
    listBundles: () => ok([current]),
    removeBundle: vi.fn(() => {
      logs.push(anonymousPolicy)
      return ok({ application: 'failed' as const, changed: true, error: { code: 'operation-error' } })
    }),
    installBundle: vi.fn(),
  }
  await expect(applySelfUpdate(async () => ({ manager, bundles: [current] }), {
    packageName: current.name, version: '0.1.29-beta.1', installed: current.version, registry: null, source: current.source,
  }, { logs, sleep: async () => {} })).resolves.toMatchObject({
    status: 'failed', failedStep: 'remove', restoredFrom: current.version, releaseAgeFailure: { violationCount: 4 },
  })
  expect(manager.removeBundle).toHaveBeenCalledOnce()
  expect(manager.installBundle).not.toHaveBeenCalled()
})

it('keeps the original policy refusal if cleanup during manual recovery fails', async () => {
  const manager = {
    listBundles: () => ok([{ name: 'dsh-harness-together', version: '0.1.29-beta.4', enabled: false, error: { code: 'incomplete' } }]),
    removeBundle: vi.fn(() => ok({ application: 'failed' as const, changed: true, error: { code: 'operation-error', diagnostic: anonymousPolicy } })),
    installBundle: vi.fn(),
  }
  await expect(recoverSelfBundle(manager, '0.1.29-beta.4', { sleep: async () => {} })).resolves.toMatchObject({
    status: 'failed', failedStep: 'restore', detail: anonymousPolicy, needsManualRecovery: true,
    releaseAgeFailure: { packages: [], violationCount: 4 },
  })
  expect(manager.removeBundle).toHaveBeenCalledOnce()
  expect(manager.installBundle).not.toHaveBeenCalled()
})

it('does not retry after the host skips an unverified exemption', async () => {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({
    ok: true, profileDir: '/tmp', workspaceFile: 'pnpm-workspace.yaml', added: [], alreadyExcluded: [], skipped: ['lib@1.2.3'],
  })))
  await expect(exemptReleaseAgeBlockers([{ name: 'lib', version: '1.2.3' }], { fetcher })).resolves.toMatchObject({ ok: false })
})

it('re-enables host plugin and retries when release-age exemption endpoint transiently returns 404', async () => {
  let hostLoaded = false
  const ensureHostEnabled = vi.fn(async () => { hostLoaded = true })
  const fetcher = vi.fn(async () => {
    if (!hostLoaded) return new Response('Not Found', { status: 404 })
    return new Response(JSON.stringify({
      ok: true,
      profileDir: '/tmp/profile',
      workspaceFile: '/tmp/profile/pnpm-workspace.yaml',
      added: ['@harness-together/goal-plus@0.1.3'],
      alreadyExcluded: [],
      skipped: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  })

  const res = await exemptReleaseAgeBlockers(
    [{ name: '@harness-together/goal-plus', version: '0.1.3' }],
    {
      targetSpec: { name: 'dsh-harness-together', version: '0.1.27-beta.8' },
      fetcher: fetcher as typeof fetch,
      ensureHostEnabled,
      sleep: async () => {},
    },
  )
  expect(ensureHostEnabled).toHaveBeenCalledTimes(1)
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(res.ok).toBe(true)
})

it('sends authenticated POST to exempt release-age blockers and decodes responses', async () => {
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe(PLUGIN_RELEASE_AGE_EXEMPT_ROUTE)
    expect(init?.method).toBe('POST')
    expect(init?.credentials).toBe('same-origin')
    expect((init?.headers as Record<string, string>)?.[DESKTOP_RUNTIME_PATH_HEADER]).toBe('1')
    expect(JSON.parse(String(init?.body))).toEqual({
      entries: [{ name: '@harness-together/goal-plus', version: '0.1.3' }],
      targetSpec: { name: 'dsh-harness-together', version: '0.1.27-beta.6' },
    })
    return new Response(JSON.stringify({
      ok: true,
      profileDir: '/tmp/profile',
      workspaceFile: '/tmp/profile/pnpm-workspace.yaml',
      added: ['@harness-together/goal-plus@0.1.3'],
      alreadyExcluded: [],
      skipped: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  })

  const res = await exemptReleaseAgeBlockers(
    [{ name: '@harness-together/goal-plus', version: '0.1.3' }],
    { targetSpec: { name: 'dsh-harness-together', version: '0.1.27-beta.6' }, fetcher: fetcher as typeof fetch },
  )
  expect(res).toEqual({
    ok: true,
    data: {
      ok: true,
      profileDir: '/tmp/profile',
      workspaceFile: '/tmp/profile/pnpm-workspace.yaml',
      added: ['@harness-together/goal-plus@0.1.3'],
      alreadyExcluded: [],
      skipped: [],
    },
  })
})

it('includes dsh-rewind and dsh-remote-ssh in curated extensions and pins compatible minor ranges for tightly coupled extensions', async () => {
  expect(extensions).toContain('dsh-rewind')
  expect(publishedPackageName('dsh-rewind')).toBe('@harness-together/rewind')
  expect(extensions).toContain('dsh-remote-ssh')
  expect(publishedPackageName('dsh-remote-ssh')).toBe('@harness-together/remote-ssh')
  expect(EXTENSION_COMPAT_MANIFEST['dsh-remote-ssh']).toMatchObject({
    packageName: '@harness-together/remote-ssh',
    minVersion: '0.4.0',
    coupling: 'loose',
  })

  // Tightly coupled dsh-intelligent-ui is bounded to <0.17.0 in this Together release.
  const versions = [
    { version: '0.17.0', bundle: true, prerelease: false },
    { version: '0.16.2', bundle: true, prerelease: false },
    { version: '0.16.0', bundle: true, prerelease: false },
  ]
  const bounded = selectCompatibleExtensionCandidate('dsh-intelligent-ui', versions, {
    installed: '0.16.0',
    enforceUpperBound: true,
  })
  expect(bounded.best?.version).toBe('0.16.2')
  expect(bounded.blockedNewer?.version).toBe('0.17.0')

  const unbounded = selectCompatibleExtensionCandidate('dsh-intelligent-ui', versions, {
    installed: '0.16.0',
    enforceUpperBound: false,
  })
  expect(unbounded.best?.version).toBe('0.17.0')
  expect(unbounded.blockedNewer).toBeUndefined()

  // inspectPublished pins to exact compatible version and reports newerRequiresTogetherUpdate
  const listVersions = vi.fn(async () => ok({
    status: 'listed' as const,
    registry: OFFICIAL_NPM_REGISTRY,
    installed: '',
    versions,
  }))
  const inspect = vi.fn(async (spec: string) => ok({
    status: 'accepted' as const,
    name: '@harness-together/intelligent-ui',
    version: spec.split('@')[2] ?? '0.16.2',
    kind: 'registry' as const,
    registry: OFFICIAL_NPM_REGISTRY,
    bundle: true,
  }))
  const plan = await inspectPublished({ listBundles, listVersions, inspect }, 'dsh-intelligent-ui', new AbortController().signal)
  expect(inspect).toHaveBeenCalledWith('@harness-together/intelligent-ui@0.16.2', { registry: OFFICIAL_NPM_REGISTRY }, expect.any(AbortSignal))
  expect(plan).toMatchObject({
    kind: 'install',
    version: '0.16.2',
    spec: '@harness-together/intelligent-ui@0.16.2',
    newerRequiresTogetherUpdate: '0.17.0',
  })

  // checkUpdateDetailed respects upper bound and surfaces blockedNewerVersion when already at latest compatible patch
  const installedUi = {
    name: '@harness-together/intelligent-ui',
    enabled: true,
    version: '0.16.2',
    source: '0.16.2',
    update: 'registry' as const,
  }
  const checkRes = await checkUpdateDetailed(
    {
      listBundles,
      listVersions: async () => ok({ status: 'listed' as const, registry: OFFICIAL_NPM_REGISTRY, installed: '0.16.2', versions }),
    },
    'dsh-intelligent-ui',
    installedUi,
  )
  expect(checkRes).toEqual({ status: 'up-to-date', blockedNewerVersion: '0.17.0' })
})

it('syncs only installed registry-managed companion extensions and skips local links and uninstalled items', async () => {
  const bundles = [
    { name: '@harness-together/style-plus', enabled: true, version: '0.20.2', source: '0.20.2', update: 'registry' as const },
    { name: '@harness-together/intelligent-ui', enabled: true, version: '0.15.1', source: '0.15.1', update: 'registry' as const },
    { name: 'dsh-side-chat', enabled: true, version: '0.1.0', source: 'link:/dev/side-chat' },
  ]
  expect(findInstalledRegistryExtensions(bundles).map(item => item.name)).toEqual(['dsh-intelligent-ui', 'dsh-style-plus'])
  expect(findOutdatedInstalledExtensions(bundles).map(item => item.name)).toEqual(['dsh-intelligent-ui', 'dsh-style-plus'])

  const updateBundle = vi.fn(async (_pkg: string, version: string) => ok({
    from: '0.0.0',
    to: version,
    result: { application: 'restart-required' as const },
  }))
  const listVersions = vi.fn(async (pkg: string) => {
    if (pkg === '@harness-together/style-plus') {
      return ok({
        status: 'listed' as const,
        registry: OFFICIAL_NPM_REGISTRY,
        installed: '0.20.2',
        versions: [{ version: '0.20.5', bundle: true, prerelease: false }],
      })
    }
    return ok({
      status: 'listed' as const,
      registry: OFFICIAL_NPM_REGISTRY,
      installed: '0.15.1',
      versions: [
        { version: '0.17.0', bundle: true, prerelease: false },
        { version: '0.16.0', bundle: true, prerelease: false },
      ],
    })
  })
  const load = async () => ({ manager: { listBundles, listVersions, updateBundle }, bundles })

  const bounded = await syncInstalledExtensions(load, { enforceUpperBound: true })
  expect(bounded.updatedCount).toBe(2)
  expect(bounded.skippedLocalCount).toBe(1)
  expect(bounded.failedCount).toBe(0)
  expect(bounded.restartRequired).toBe(true)
  expect(updateBundle.mock.calls.map(c => [c[0], c[1]])).toEqual([
    ['@harness-together/intelligent-ui', '0.16.0'],
    ['@harness-together/style-plus', '0.20.5'],
  ])

  const blocked = await syncInstalledExtensions(async () => ({ bundles, manager: {
    listBundles, listVersions,
    updateBundle: () => ok({ result: { application: 'failed' as const, error: { code: 'operation-error', diagnostic: anonymousPolicy } } }),
  } }))
  expect(blocked.failedCount).toBe(2)
  expect(blocked.releaseAgeEntries).toEqual([])

  updateBundle.mockClear()
  const unbounded = await syncInstalledExtensions(load, { enforceUpperBound: false })
  expect(unbounded.updatedCount).toBe(2)
  expect(updateBundle.mock.calls.map(c => [c[0], c[1]])).toEqual([
    ['@harness-together/intelligent-ui', '0.17.0'],
    ['@harness-together/style-plus', '0.20.5'],
  ])
})

it('gates dsh-cc-switch behind the Experimental features switch with matching compatibility metadata', () => {
  expect(isExperimentalExtension('dsh-cc-switch')).toBe(true)
  expect(isExperimentalExtension('dsh-orbit')).toBe(true)
  expect(isExperimentalExtension('dsh-style-plus')).toBe(false)
  expect(publishedPackageName('dsh-cc-switch')).toBe('@harness-together/cc-switch')
  expect(EXTENSION_COMPAT_MANIFEST['dsh-cc-switch']).toEqual({
    packageName: '@harness-together/cc-switch',
    minVersion: '0.4.3',
    coupling: 'loose',
  })
})
