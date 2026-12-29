import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AutoApproveReviewer, AutoApproveSettingsStore } from '../src/auto-approve.ts'
import { exemptReleaseAgeBlockers } from '../src/client/extension-manager.ts'
import { registerControlRoutes, type ControlRouteHost } from '../src/control-routes.ts'
import { DESKTOP_RUNTIME_PATH_HEADER } from '../src/invocations.ts'
import {
  PLUGIN_RELEASE_AGE_DIAGNOSE_ROUTE,
  PLUGIN_RELEASE_AGE_EXEMPT_ROUTE,
  parseReleaseAgeFailure,
} from '../src/plugin-update-contract.ts'
import {
  diagnoseProfileRemoval,
  exemptProfileReleaseAgeBlockers,
  mergeMinimumReleaseAgeExcludesInYaml,
  readProfileLockedPackages,
  resolveActiveProfileDir,
} from '../src/profile-release-age.ts'

type Route = Parameters<ControlRouteHost['register']>[0]
type RouteRequest = Parameters<Route['handler']>[0]

class WebHost extends Service {
  readonly routes = new Map<string, Route>()
  constructor(ctx: Context) { super(ctx, 'webServer') }
  register(route: Route): () => void {
    this.routes.set(route.path, route)
    return () => { this.routes.delete(route.path) }
  }
}

function makeRequest(
  method: string,
  body?: unknown,
  headers?: Record<string, string | undefined>,
  remoteAddress = '127.0.0.1',
): RouteRequest {
  const listeners = new Map<string, (value?: unknown) => void>()
  return {
    method,
    headers: headers ?? {},
    socket: { remoteAddress },
    on(event, listener) {
      listeners.set(event, listener)
      if (event === 'end') {
        queueMicrotask(() => {
          if (body !== undefined) listeners.get('data')?.(JSON.stringify(body))
          listeners.get('end')?.()
        })
      }
    },
  }
}

async function invokeRoute(route: Route, req: RouteRequest, peer?: unknown) {
  let status = 0
  let rawBody = ''
  const response = {
    writeHead(code: number) { status = code },
    end(chunk?: string) { rawBody += chunk ?? '' },
  }
  await route.handler(req, response, peer)
  return { status, body: rawBody ? JSON.parse(rawBody) as Record<string, unknown> : undefined }
}

describe('parseReleaseAgeFailure', () => {
  it('parses pnpm lockfile supply-chain minimumReleaseAge violations with ANSI and multiple scoped packages', () => {
    const raw = [
      '\u001b[31m×\u001b[39m Lockfile failed supply-chain policy check (36 entries in 1.7s)',
      '[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 2 lockfile entries failed verification:',
      '  @harness-together/goal-plus@0.1.3 was published at 2026-12-24T07:51:37.409Z, within the minimumReleaseAge cutoff (2026-12-23T14:19:06.189Z)',
      '  @harness-together/smart-titles@0.1.3 was published at 2026-12-24T07:54:58.284Z, within the minimumReleaseAge cutoff (2026-12-23T14:19:06.189Z)',
    ].join('\r\n')

    const parsed = parseReleaseAgeFailure(raw)
    expect(parsed).toEqual({
      code: 'ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION',
      cutoff: '2026-12-23T14:19:06.189Z',
      packages: [
        {
          name: '@harness-together/goal-plus',
          version: '0.1.3',
          spec: '@harness-together/goal-plus@0.1.3',
          publishedAt: '2026-12-24T07:51:37.409Z',
        },
        {
          name: '@harness-together/smart-titles',
          version: '0.1.3',
          spec: '@harness-together/smart-titles@0.1.3',
          publishedAt: '2026-12-24T07:54:58.284Z',
        },
      ],
    })
  })

  it('parses ERR_PNPM_NO_MATURE_MATCHING_VERSION and JSON-escaped logs', () => {
    const raw = 'ERR_PNPM_NO_MATURE_MATCHING_VERSION\\nVersion 0.1.27-beta.6 of dsh-harness-together does not meet the minimumReleaseAge constraint'
    const parsed = parseReleaseAgeFailure(raw)
    expect(parsed).toEqual({
      code: 'ERR_PNPM_NO_MATURE_MATCHING_VERSION',
      packages: [
        {
          name: 'dsh-harness-together',
          version: '0.1.27-beta.6',
          spec: 'dsh-harness-together@0.1.27-beta.6',
        },
      ],
    })
  })

  it('recognizes ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED even without named package lines', () => {
    const parsed = parseReleaseAgeFailure('ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED: policy check failed')
    expect(parsed).toEqual({
      code: 'ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED',
      packages: [],
    })
  })

  it('does not infer packages from publication notices or incomplete diagnostics', () => {
    const code = 'ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED'
    const notice = 'dsh-harness-together@0.1.29-beta.6 was published at 2026-12-29T12:00:00.000Z'
    expect(parseReleaseAgeFailure(`${code} 1 resolution-policy violation was produced\n${notice}`))
      .toEqual({ code, violationCount: 1, packages: [] })
    expect(parseReleaseAgeFailure(`${code} 4 resolution-policy violations were produced\nlib@1.0.0 violates minimumReleaseAge`))
      .toEqual({ code, violationCount: 4, packages: [], incomplete: true })
  })

  it('ignores non-release-age errors and invalid version tokens', () => {
    expect(parseReleaseAgeFailure('EPERM: operation not permitted, rename package.json')).toBeUndefined()
    const parsed = parseReleaseAgeFailure('ERR_PNPM_NO_MATURE_MATCHING_VERSION Version latest of dsh-harness-together does not meet the minimumReleaseAge')
    expect(parsed).toEqual({
      code: 'ERR_PNPM_NO_MATURE_MATCHING_VERSION',
      packages: [],
    })
  })
})

describe('mergeMinimumReleaseAgeExcludesInYaml', () => {
  it('creates a valid YAML block when file is empty', () => {
    const result = mergeMinimumReleaseAgeExcludesInYaml('', [
      { name: '@harness-together/goal-plus', version: '0.1.3' },
      { name: 'dsh-harness-together', version: '0.1.27-beta.6' },
    ], '\n')
    expect(result.changed).toBe(true)
    expect(result.added).toEqual(['@harness-together/goal-plus@0.1.3', 'dsh-harness-together@0.1.27-beta.6'])
    expect(result.content).toBe(
      "packages:\n  - .\nminimumReleaseAgeExclude:\n  - '@harness-together/goal-plus@0.1.3'\n  - dsh-harness-together@0.1.27-beta.6\n",
    )
  })

  it('preserves CRLF line endings, comments, and trailing keys on Windows', () => {
    const existing = [
      '# DSH profile workspace',
      'minimumReleaseAge: 1440',
      'minimumReleaseAgeExclude:',
      '  - dsh-harness-together@0.1.27-beta.5 # installed yesterday',
      '',
      '# Keep built dependencies section',
      'onlyBuiltDependencies:',
      '  - esbuild',
      '',
    ].join('\r\n')

    const result = mergeMinimumReleaseAgeExcludesInYaml(existing, [
      { name: 'dsh-harness-together', version: '0.1.27-beta.6' },
      { name: '@harness-together/goal-plus', version: '0.1.3' },
    ], '\r\n')

    expect(result.changed).toBe(true)
    expect(result.content).toContain('\r\n')
    expect(result.content).not.toMatch(/(?<!\r)\n/u)
    expect(result.content).toContain('  - dsh-harness-together@0.1.27-beta.5 || 0.1.27-beta.6 # installed yesterday\r\n')
    expect(result.content).toContain("  - '@harness-together/goal-plus@0.1.3'\r\n")
    expect(result.content).toContain('# Keep built dependencies section\r\nonlyBuiltDependencies:\r\n  - esbuild\r\n')
  })

  it('converts flow sequences (`[]` and `[a@1.0.0]`) and merges duplicate same-package rows (#883)', () => {
    const emptyFlow = mergeMinimumReleaseAgeExcludesInYaml('minimumReleaseAgeExclude: []\n', [
      { name: '@harness-together/smart-titles', version: '0.1.3' },
    ])
    expect(emptyFlow.content).toBe("minimumReleaseAgeExclude:\n  - '@harness-together/smart-titles@0.1.3'\n")

    const duplicateRows = [
      'minimumReleaseAgeExclude:',
      '  - dsh-harness-together@0.1.26',
      '  - dsh-harness-together@0.1.27-beta.4',
      "  - '@harness-together/goal-plus@0.1.2'",
      '',
    ].join('\n')
    const merged = mergeMinimumReleaseAgeExcludesInYaml(duplicateRows, [
      { name: 'dsh-harness-together', version: '0.1.27-beta.5' },
    ])
    expect(merged.changed).toBe(true)
    expect(merged.content).toBe([
      'minimumReleaseAgeExclude:',
      '  - dsh-harness-together@0.1.26 || 0.1.27-beta.4 || 0.1.27-beta.5',
      "  - '@harness-together/goal-plus@0.1.2'",
      '',
    ].join('\n'))
  })

  it('recognizes bare-name, scope wildcard, global wildcard, and folded multi-line rules as already covered', () => {
    const existing = [
      'minimumReleaseAgeExclude:',
      "  - '@harness-together/*'",
      '  - dsh-harness-together@0.1.27-beta.4 ||',
      '    0.1.27-beta.5',
      '',
    ].join('\n')

    const res = mergeMinimumReleaseAgeExcludesInYaml(existing, [
      { name: '@harness-together/goal-plus', version: '0.1.3' },
      { name: 'dsh-harness-together', version: '0.1.27-beta.5' },
    ])
    expect(res.changed).toBe(false)
    expect(res.content).toBe(existing)
    expect(res.alreadyExcluded).toEqual([
      '@harness-together/goal-plus@0.1.3',
      'dsh-harness-together@0.1.27-beta.5',
    ])
  })
})

describe('resolveActiveProfileDir & exemptProfileReleaseAgeBlockers', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-release-age-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function seedProfile(dir: string, options?: { lockfile?: string; pkg?: Record<string, unknown>; workspace?: string }) {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify(options?.pkg ?? {
      dsh: { profile: 'desktop' },
      dependencies: {
        'dsh-harness-together': '0.1.27-beta.5',
        '@harness-together/goal-plus': '0.1.3',
      },
    }, null, 2))
    if (options?.lockfile !== undefined) {
      await writeFile(join(dir, 'pnpm-lock.yaml'), options.lockfile)
    }
    if (options?.workspace !== undefined) {
      await writeFile(join(dir, 'pnpm-workspace.yaml'), options.workspace)
    }
  }

  async function seedRemovalProbe() {
    const dir = join(root, 'profile')
    const name = '@harness-together/cc-switch'
    const platform = `${name}-darwin-arm64`
    const version = '0.4.4'
    const entries = [{ name, version }, { name: platform, version }]
    const workspace = 'minimumReleaseAge: 600\nminimumReleaseAgeExclude:\n  - dsh-harness-together@0.1.29-beta.6\n'
    const lockfile = `packages:\n  '${name}@0.4.3': {}\n  stable@1.2.3: {}\n`
    await seedProfile(dir, { workspace, lockfile, pkg: { dependencies: {
      [name]: version, 'dsh-harness-together': '0.1.29-beta.4', stable: '1.2.3', local: 'link:../dev', range: '^2.0.0',
    } } })
    const installed = join(dir, 'node_modules', name)
    await mkdir(installed, { recursive: true })
    await writeFile(join(installed, 'package.json'), JSON.stringify({ name, version, optionalDependencies: { [platform]: version } }))
    const cache = join(root, 'cache')
    for (const kind of ['metadata', 'metadata-full']) {
      const registry = join(cache, 'v12', kind, 'https%3A+registry.npmjs.org')
      await mkdir(join(registry, '@harness-together'), { recursive: true })
      for (const pin of entries) await writeFile(join(registry, `${pin.name}.jsonl`), '{}')
    }
    const entry = join(root, 'pnpm.mjs')
    await writeFile(entry, `
      import assert from 'node:assert/strict'
      import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
      import { join } from 'node:path'
      const cwd = process.cwd()
      assert.equal(realpathSync(process.env.HOME), cwd)
      assert.equal(realpathSync(process.env.PNPM_CONFIG_CACHE_DIR), join(cwd, 'cache'))
      assert.equal(process.env.DSH_HOME, undefined)
      assert.equal(existsSync('pnpm-lock.yaml'), false)
      assert.equal(existsSync('node_modules'), false)
      assert.deepEqual(JSON.parse(readFileSync('package.json')).dependencies, { '${name}': '${version}' })
      const policy = JSON.parse(readFileSync('pnpm-workspace.yaml'))
      assert.equal(policy.minimumReleaseAgeStrict, true)
      assert.equal(policy.minimumReleaseAge, 600)
      for (const arg of ['install', '--offline', '--lockfile-only', '--ignore-scripts', '--config.ignore-pnpmfile=true']) {
        assert.ok(process.argv.slice(2).includes(arg))
      }
      writeFileSync(new URL('./probe-path', import.meta.url), cwd)
      console.error('[ERR_PNPM_NO_MATURE_MATCHING_VERSION]')
      console.error('Version ${version} of ${name} does not meet the minimumReleaseAge constraint')
      console.error('Version ${version} of ${platform} does not meet the minimumReleaseAge constraint')
      process.exitCode = 1
    `)
    const ctx = { profileContext: { dir, packageManager: { command: process.execPath, args: [entry] } } }
    return { options: { ctx, env: { PNPM_CONFIG_CACHE_DIR: cache } }, dir, workspace, lockfile, entries, cache, entry }
  }

  it('isolates offline resolution and rechecks the exact confirmed set, including optional pins outside the lockfile', async () => {
    const { options, dir, workspace, lockfile, entries } = await seedRemovalProbe()
    const workspaceFile = join(dir, 'pnpm-workspace.yaml')
    const manifest = await readFile(join(dir, 'package.json'), 'utf8')
    expect(await diagnoseProfileRemoval(options)).toEqual(entries)
    const probePath = await readFile(join(root, 'probe-path'), 'utf8')
    await expect(stat(probePath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(workspaceFile, 'utf8')).toBe(workspace)
    for (const invalid of [entries.slice(0, 1), [entries[0]!, entries[0]!], [entries[0]!, { name: 'stable', version: '1.2.3' }]]) {
      await expect(exemptProfileReleaseAgeBlockers({ entries: invalid, diagnosed: true }, options))
        .resolves.toMatchObject({ ok: false, code: 'no-eligible-entries' })
    }
    expect(await readFile(workspaceFile, 'utf8')).toBe(workspace)
    const confirmed = await exemptProfileReleaseAgeBlockers({ entries, diagnosed: true }, options)
    expect(confirmed).toMatchObject({ ok: true, added: entries.map(p => `${p.name}@${p.version}`), skipped: [] })
    expect(await readFile(workspaceFile, 'utf8')).toBe(workspace + entries.map(p => `  - '${p.name}@${p.version}'\n`).join(''))
    expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe(manifest)
    expect(await readFile(join(dir, 'pnpm-lock.yaml'), 'utf8')).toBe(lockfile)
  })

  it('rejects stale findings, unknown metadata and a caller-supplied target without writing', async () => {
    const { options, entries, dir, workspace, cache, entry } = await seedRemovalProbe()
    const request = { entries, diagnosed: true as const }
    await expect(exemptProfileReleaseAgeBlockers({ ...request, targetSpec: entries[0]! }, options))
      .resolves.toMatchObject({ ok: false })
    await writeFile(entry, `console.error('ERR_PNPM_NO_MATURE_MATCHING_VERSION unknown@1.0.0 violates minimumReleaseAge'); process.exitCode=1`)
    expect(await diagnoseProfileRemoval(options)).toEqual([])
    await rm(cache, { recursive: true })
    expect(await diagnoseProfileRemoval(options)).toEqual([])
    await expect(exemptProfileReleaseAgeBlockers(request, options)).resolves.toMatchObject({ ok: false })
    expect(await readFile(join(dir, 'pnpm-workspace.yaml'), 'utf8')).toBe(workspace)
  })

  it('resolves Tier 1 profileContext safely even when child ctx throws Cordis 4.2 strict inject error on .root, .baseDir, and .profileContext', async () => {
    const profileDir = join(root, 'profiles', 'desktop')
    await seedProfile(profileDir)
    const services = new Map<string, unknown>([['profileContext', { dir: profileDir }]])
    const strictProxyCtx = new Proxy({ get: (key: string) => services.get(key) }, {
      get(target, prop, receiver) {
        if (prop === 'get') return Reflect.get(target, prop, receiver)
        if (typeof prop === 'symbol') return undefined
        throw new Error(`cannot get property "${String(prop)}" without inject`)
      },
    })

    expect(resolveActiveProfileDir({ ctx: strictProxyCtx, env: {}, homeDir: root }))
      .toEqual({ dir: profileDir, source: 'profileContext' })

    // When profileContext is absent, every strict trap (.root, .loader, .baseDir, .dshHomePath)
    // must be swallowed so moduleFilePath / env fallbacks still resolve cleanly.
    services.clear()
    const hoistedFile = join(profileDir, 'node_modules', 'dsh-harness-together', 'dist', 'index.js')
    await mkdir(join(profileDir, 'node_modules', 'dsh-harness-together', 'dist'), { recursive: true })
    expect(resolveActiveProfileDir({
      ctx: strictProxyCtx,
      moduleFilePath: hoistedFile,
      env: {},
      homeDir: root,
    })).toEqual({ dir: profileDir, source: 'moduleAncestor' })
  })

  it('resolves Tier 2 loader.baseDir and Tier 3 DSH_PROFILE_DIR / DSH_HOME+DSH_PROFILE', async () => {
    const loaderProfile = join(root, 'loader-profile')
    await seedProfile(loaderProfile)
    expect(resolveActiveProfileDir({
      ctx: { loader: { baseDir: loaderProfile } },
      env: {},
      homeDir: root,
    })).toEqual({ dir: loaderProfile, source: 'loaderBaseDir' })

    const envProfile = join(root, 'custom-profile')
    await seedProfile(envProfile)
    expect(resolveActiveProfileDir({
      env: { DSH_PROFILE_DIR: envProfile },
      homeDir: root,
    })).toEqual({ dir: envProfile, source: 'envProfileDir' })

    const namedProfile = join(root, 'my-dsh', 'profiles', 'work')
    await seedProfile(namedProfile)
    expect(resolveActiveProfileDir({
      env: { DSH_HOME: join(root, 'my-dsh'), DSH_PROFILE: 'work' },
      homeDir: root,
    })).toEqual({ dir: namedProfile, source: 'envProfileName' })
  })

  it('resolves Tier 4 modulePath for both hoisted node_modules and pnpm virtual store', async () => {
    const profileDir = join(root, 'profiles', 'desktop')
    await seedProfile(profileDir)

    const hoistedFile = join(profileDir, 'node_modules', 'dsh-harness-together', 'dist', 'index.js')
    await mkdir(join(profileDir, 'node_modules', 'dsh-harness-together', 'dist'), { recursive: true })
    expect(resolveActiveProfileDir({
      moduleFilePath: hoistedFile,
      env: {},
      homeDir: root,
    })).toEqual({ dir: profileDir, source: 'moduleAncestor' })

    const pnpmVirtualFile = join(
      profileDir,
      'node_modules',
      '.pnpm',
      'dsh-harness-together@0.1.27-beta.5',
      'node_modules',
      'dsh-harness-together',
      'dist',
      'index.js',
    )
    expect(resolveActiveProfileDir({
      moduleFilePath: pnpmVirtualFile,
      env: {},
      homeDir: root,
    })).toEqual({ dir: profileDir, source: 'moduleAncestor' })
  })

  it('verifies Tier 5 default fallback only accepts profiles referencing Together or requested entries', async () => {
    const dshHome = join(root, '.dsh')
    const unrelatedProfile = join(dshHome, 'profiles', 'desktop')
    await seedProfile(unrelatedProfile, { pkg: { dependencies: { 'some-other-plugin': '1.0.0' } } })

    expect(resolveActiveProfileDir({
      env: { DSH_HOME: dshHome },
      homeDir: root,
      requiredEntries: [{ name: '@harness-together/goal-plus', version: '0.1.3' }],
    })).toBeUndefined()

    const matchingWeb = join(dshHome, 'profiles', 'web')
    await seedProfile(matchingWeb)
    expect(resolveActiveProfileDir({
      env: { DSH_HOME: dshHome },
      homeDir: root,
      requiredEntries: [{ name: '@harness-together/goal-plus', version: '0.1.3' }],
    })).toEqual({ dir: matchingWeb, source: 'defaultFallback' })
  })

  it('only exempts entries verified in pnpm-lock.yaml or Together targetSpec and skips arbitrary packages', async () => {
    const profileDir = join(root, 'profiles', 'desktop')
    const lockfile = [
      'lockfileVersion: \'9.0\'',
      'packages:',
      '  \'@harness-together/goal-plus@0.1.3\':',
      '    resolution: {integrity: sha512-abc}',
      '  \'@harness-together/smart-titles@0.1.3\':',
      '    resolution: {integrity: sha512-def}',
      'snapshots:',
      '  \'@harness-together/goal-plus@0.1.3(react@19.0.0)\': {}',
      '',
    ].join('\n')
    await seedProfile(profileDir, {
      lockfile,
      workspace: 'onlyBuiltDependencies:\n  - esbuild\n',
    })

    const locked = readProfileLockedPackages(profileDir)
    expect(locked.has('@harness-together/goal-plus@0.1.3')).toBe(true)
    expect(locked.has('@harness-together/smart-titles@0.1.3')).toBe(true)

    const result = await exemptProfileReleaseAgeBlockers(
      {
        entries: [
          { name: '@harness-together/goal-plus', version: '0.1.3' },
          { name: '@harness-together/smart-titles', version: '0.1.3' },
          { name: 'dsh-harness-together', version: '0.1.27-beta.6' },
          { name: 'evil-unrelated-pkg', version: '9.9.9' },
        ],
        targetSpec: { name: 'dsh-harness-together', version: '0.1.27-beta.6' },
      },
      { env: { DSH_PROFILE_DIR: profileDir }, homeDir: root },
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.added).toEqual([
      '@harness-together/goal-plus@0.1.3',
      '@harness-together/smart-titles@0.1.3',
      'dsh-harness-together@0.1.27-beta.6',
    ])
    expect(result.skipped).toEqual(['evil-unrelated-pkg@9.9.9'])

    const written = await readFile(join(profileDir, 'pnpm-workspace.yaml'), 'utf8')
    expect(written).toContain('onlyBuiltDependencies:\n  - esbuild\n')
    expect(written).toContain("  - '@harness-together/goal-plus@0.1.3'\n")
    expect(written).toContain("  - '@harness-together/smart-titles@0.1.3'\n")
    expect(written).toContain('  - dsh-harness-together@0.1.27-beta.6\n')
    expect(written).not.toContain('evil-unrelated-pkg')
  })
})

describe('POST plugin-release-age-exempt route auth & DSH version compatibility', () => {
  let root: string
  let ctx: Context
  let host: WebHost
  let reviewer: AutoApproveReviewer
  let dispose: readonly (() => void)[]
  const exemptReleaseAge = vi.fn()
  const diagnoseReleaseAge = vi.fn()

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-release-age-route-'))
    vi.stubEnv('DSH_HOME', root)
    ctx = new Context()
    host = new WebHost(ctx)
    reviewer = new AutoApproveReviewer(ctx, new AutoApproveSettingsStore(join(root, 'approvals.json')), {
      autoApprovePresets: [],
      permissionDefaults: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
      presets: () => undefined,
    }, join(root, 'audit.jsonl'))
    diagnoseReleaseAge.mockReset().mockResolvedValue([])
    exemptReleaseAge.mockReset().mockResolvedValue({
      ok: true,
      profileDir: join(root, 'profiles', 'desktop'),
      workspaceFile: join(root, 'profiles', 'desktop', 'pnpm-workspace.yaml'),
      added: ['@harness-together/goal-plus@0.1.3'],
      alreadyExcluded: [],
      skipped: [],
    })
    dispose = registerControlRoutes(ctx, reviewer, {
      onCatalogSettingsChanged: vi.fn(),
      federatedRoot: join(root, 'federated-harness'),
      diagnoseReleaseAge,
      exemptReleaseAge,
    })
  })

  afterEach(async () => {
    for (const release of dispose) release()
    await reviewer.dispose()
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  it('accepts only authenticated same-origin diagnostic POSTs with no caller-supplied settings', async () => {
    const route = host.routes.get(PLUGIN_RELEASE_AGE_DIAGNOSE_ROUTE)!
    const headers = { host: '127.0.0.1:49216', 'content-type': 'application/json', [DESKTOP_RUNTIME_PATH_HEADER]: '1' }
    const peer = { id: 'peer-1' }
    expect((await invokeRoute(route, makeRequest('GET', {}, headers), peer)).status).toBe(405)
    expect((await invokeRoute(route, makeRequest('POST', { cwd: '/tmp' }, headers), peer)).status).toBe(400)
    expect((await invokeRoute(route, makeRequest('POST', {}, { ...headers, origin: 'https://evil.example' }), peer)).status).toBe(403)
    expect((await invokeRoute(route, makeRequest('POST', {}, { ...headers, [DESKTOP_RUNTIME_PATH_HEADER]: undefined }), peer)).status).toBe(403)
    expect(diagnoseReleaseAge).not.toHaveBeenCalled()
    expect(await invokeRoute(route, makeRequest('POST', {}, headers), peer)).toEqual({ status: 200, body: { entries: [] } })
    expect(diagnoseReleaseAge).toHaveBeenCalledOnce()
    expect(exemptReleaseAge).not.toHaveBeenCalled()
  })

  it('admits DSH 0.3.0+ Desktop proxy via peer + desktop header and rejects missing header or cross-origin', async () => {
    const route = host.routes.get(PLUGIN_RELEASE_AGE_EXEMPT_ROUTE)!
    expect(route).toBeDefined()

    const payload = { entries: [{ name: '@harness-together/goal-plus', version: '0.1.3' }] }

    // DSH 0.3.0+: peer present, Desktop proxy strips Origin -> allowed with DESKTOP_RUNTIME_PATH_HEADER
    const okDesktop = await invokeRoute(route, makeRequest('POST', payload, {
      host: '127.0.0.1:49216',
      'content-type': 'application/json',
      [DESKTOP_RUNTIME_PATH_HEADER]: '1',
    }), { id: 'peer-1' })
    expect(okDesktop.status).toBe(200)
    expect(okDesktop.body?.ok).toBe(true)
    expect(exemptReleaseAge).toHaveBeenCalledTimes(1)

    // Missing Desktop header when Origin is absent -> 403
    const noHeader = await invokeRoute(route, makeRequest('POST', payload, {
      host: '127.0.0.1:49216',
      'content-type': 'application/json',
    }), { id: 'peer-1' })
    expect(noHeader.status).toBe(403)

    // Cross-origin Origin -> 403
    const crossOrigin = await invokeRoute(route, makeRequest('POST', payload, {
      host: '127.0.0.1:49216',
      origin: 'https://evil.example',
      'content-type': 'application/json',
      [DESKTOP_RUNTIME_PATH_HEADER]: '1',
    }), { id: 'peer-1' })
    expect(crossOrigin.status).toBe(403)

    // Remote authenticated dsh web (same-origin LAN host) -> 200
    const lanBrowser = await invokeRoute(route, makeRequest('POST', payload, {
      host: '192.168.1.50:49216',
      origin: 'http://192.168.1.50:49216',
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
    }, '192.168.1.10'), { id: 'peer-2' })
    expect(lanBrowser.status).toBe(200)
  })

  it('supports DSH 0.2.2 connection.requestRejection and DSH 0.2.3 connection.admit', async () => {
    const route = host.routes.get(PLUGIN_RELEASE_AGE_EXEMPT_ROUTE)!
    const payload = { entries: [{ name: '@harness-together/goal-plus', version: '0.1.3' }] }

    // DSH 0.2.2 style: connection.requestRejection(req) -> undefined means admitted, 401 means rejected
    ctx.provide('connection', {
      requestRejection: (req: RouteRequest) => (req.headers?.cookie === 'ok=1' ? undefined : 401),
    })

    const rejected = await invokeRoute(route, makeRequest('POST', payload, {
      host: '127.0.0.1:1234',
      origin: 'http://127.0.0.1:1234',
      'content-type': 'application/json',
    }))
    expect(rejected.status).toBe(403)

    const admitted022 = await invokeRoute(route, makeRequest('POST', payload, {
      host: '127.0.0.1:1234',
      origin: 'http://127.0.0.1:1234',
      cookie: 'ok=1',
      'content-type': 'application/json',
    }))
    expect(admitted022.status).toBe(200)

    // DSH 0.2.3 style: connection.admit(req) -> { peer } or { rejection: 401 }
    ctx.set('connection', {
      admit: (req: RouteRequest) => (req.headers?.cookie === 'ok=2' ? { peer: {} } : { rejection: 401 }),
    })

    const admitted023 = await invokeRoute(route, makeRequest('POST', payload, {
      host: '127.0.0.1:1234',
      origin: 'http://127.0.0.1:1234',
      cookie: 'ok=2',
      'content-type': 'application/json',
    }))
    expect(admitted023.status).toBe(200)
  })

  it('rejects invalid payloads with 400', async () => {
    const route = host.routes.get(PLUGIN_RELEASE_AGE_EXEMPT_ROUTE)!
    const bad = await invokeRoute(route, makeRequest('POST', {
      entries: [{ name: '../etc/passwd', version: 'latest' }],
    }, {
      host: '127.0.0.1:49216',
      'content-type': 'application/json',
      [DESKTOP_RUNTIME_PATH_HEADER]: '1',
    }), { id: 'peer-1' })
    expect(bad.status).toBe(400)
    expect(exemptReleaseAge).not.toHaveBeenCalled()
  })

  it('end-to-end: real Cordis ctx.inject([webServer]) + real HTTP server + real exemptReleaseAgeBlockers client retry across 404 unload -> re-enable -> 200 write', async () => {
    const profileDir = join(root, 'profiles', 'desktop')
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      dsh: { profile: 'desktop' },
      dependencies: {
        'dsh-harness-together': '0.1.27-beta.9',
        '@harness-together/goal-plus': '0.1.3',
        '@harness-together/smart-titles': '0.1.3',
      },
    }, null, 2))
    await writeFile(join(profileDir, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'",
      'packages:',
      "  '@harness-together/goal-plus@0.1.3':",
      '    resolution: {integrity: sha512-abc}',
      "  '@harness-together/smart-titles@0.1.3':",
      '    resolution: {integrity: sha512-def}',
      '',
    ].join('\n'))
    await writeFile(join(profileDir, 'pnpm-workspace.yaml'), [
      'packages:',
      '  - .',
      'minimumReleaseAgeExclude:',
      '  - dsh-harness-together@0.1.27-beta.9',
      'onlyBuiltDependencies:',
      '  - node-pty',
      '',
    ].join('\n'))

    const realCtx = new Context()
    const realWeb = new WebHost(realCtx)
    realCtx.provide('profileContext', { dir: profileDir })
    const realReviewer = new AutoApproveReviewer(realCtx, new AutoApproveSettingsStore(join(root, 'real-approvals.json')), {
      autoApprovePresets: [],
      permissionDefaults: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
      presets: () => undefined,
    }, join(root, 'real-audit.jsonl'))

    let mountedDisposers: readonly (() => void)[] = []
    const mountPluginRoutes = () => {
      realCtx.inject(['webServer'], (routeCtx) => {
        mountedDisposers = registerControlRoutes(routeCtx, realReviewer, {
          onCatalogSettingsChanged: vi.fn(),
          federatedRoot: join(root, 'federated-harness'),
          exemptReleaseAge: request => exemptProfileReleaseAgeBlockers(request, {
            ctx: routeCtx,
            env: {},
            homeDir: root,
          }),
        })
      })
    }

    // Start with routes unloaded (simulating DSH removeBundle unloading Together before pnpm failed).
    const server = createServer((req, res) => {
      const route = realWeb.routes.get(req.url ?? '')
      if (!route) {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('Not Found')
        return
      }
      void route.handler(req as unknown as RouteRequest, res, { id: 'desktop-peer' })
    })
    await new Promise<void>(resolveListen => { server.listen(0, '127.0.0.1', () => resolveListen()) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP server address')
    const baseUrl = `http://127.0.0.1:${address.port}`

    try {
      let enabledCalls = 0
      const result = await exemptReleaseAgeBlockers(
        [
          { name: '@harness-together/goal-plus', version: '0.1.3' },
          { name: '@harness-together/smart-titles', version: '0.1.3' },
        ],
        {
          targetSpec: { name: 'dsh-harness-together', version: '0.1.27-beta.10' },
          fetcher: (input, init) => fetch(`${baseUrl}${String(input)}`, init),
          ensureHostEnabled: async () => {
            enabledCalls += 1
            mountPluginRoutes()
          },
          sleep: async () => {},
        },
      )

      expect(enabledCalls).toBe(1)
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.data.profileDir).toBe(profileDir)
      expect(result.data.added).toEqual([
        '@harness-together/goal-plus@0.1.3',
        '@harness-together/smart-titles@0.1.3',
      ])

      const written = await readFile(join(profileDir, 'pnpm-workspace.yaml'), 'utf8')
      expect(written).toContain("  - '@harness-together/goal-plus@0.1.3'\n")
      expect(written).toContain("  - '@harness-together/smart-titles@0.1.3'\n")
      expect(written).toContain('onlyBuiltDependencies:\n  - node-pty\n')
    } finally {
      for (const release of mountedDisposers) release()
      await new Promise<void>(resolveClose => { server.close(() => resolveClose()) })
      await realReviewer.dispose()
      await realCtx.fiber.dispose()
    }
  })

  it('real Cordis ctx.inject([webServer]) without profileContext never throws on routeCtx.baseDir/loader and falls back cleanly', async () => {
    const profileDir = join(root, 'fallback-profile')
    await mkdir(join(profileDir, 'node_modules', 'dsh-harness-together', 'dist'), { recursive: true })
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      dsh: { profile: 'desktop' },
      dependencies: {
        'dsh-harness-together': '0.1.27-beta.9',
        '@harness-together/goal-plus': '0.1.3',
      },
    }, null, 2))
    await writeFile(join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')

    const realCtx = new Context()
    const realWeb = new WebHost(realCtx)
    const realReviewer = new AutoApproveReviewer(realCtx, new AutoApproveSettingsStore(join(root, 'fb-approvals.json')), {
      autoApprovePresets: [],
      permissionDefaults: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
      presets: () => undefined,
    }, join(root, 'fb-audit.jsonl'))

    let disposers: readonly (() => void)[] = []
    await new Promise<void>(resolveMounted => {
      realCtx.inject(['webServer'], (routeCtx) => {
        disposers = registerControlRoutes(routeCtx, realReviewer, {
          onCatalogSettingsChanged: vi.fn(),
          federatedRoot: join(root, 'federated-harness'),
          exemptReleaseAge: request => exemptProfileReleaseAgeBlockers(request, {
            ctx: routeCtx,
            moduleFilePath: join(profileDir, 'node_modules', 'dsh-harness-together', 'dist', 'index.js'),
            env: {},
            homeDir: root,
          }),
        })
        resolveMounted()
      })
    })

    try {
      const route = realWeb.routes.get(PLUGIN_RELEASE_AGE_EXEMPT_ROUTE)!
      const res = await invokeRoute(route, makeRequest('POST', {
        entries: [{ name: '@harness-together/goal-plus', version: '0.1.3' }],
      }, {
        host: '127.0.0.1:49216',
        'content-type': 'application/json',
        [DESKTOP_RUNTIME_PATH_HEADER]: '1',
      }), { id: 'peer-1' })

      expect(res.status).toBe(200)
      expect(res.body?.ok).toBe(true)
      expect(res.body?.profileDir).toBe(profileDir)
      const written = await readFile(join(profileDir, 'pnpm-workspace.yaml'), 'utf8')
      expect(written).toContain("  - '@harness-together/goal-plus@0.1.3'\n")
    } finally {
      for (const release of disposers) release()
      await realReviewer.dispose()
      await realCtx.fiber.dispose()
    }
  })
})
