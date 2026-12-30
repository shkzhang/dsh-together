import { createRequire } from 'node:module'
import { Readable, Writable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { describe, expect, it, vi } from 'vitest'
import { CodexManagedProvider, type CodexProviderConfig } from '../src/providers/codex.ts'

const bundledVersion: string = createRequire(import.meta.url)('@openai/codex/package.json').version

/** One `model/list` result in the app-server's own frame shape. */
const MODEL_LIST_PAYLOAD = {
  data: [
    {
      model: 'gpt-5.6-luna',
      displayName: 'GPT-5.6-Luna',
      supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' }],
      defaultReasoningEffort: 'low',
    },
  ],
}

/** Assemble the handle around streams this fake owns; the provider reads only these members. */
function handle(
  stdout: Readable,
  stderr: Readable,
  stdin: Writable,
  outcome: SubprocessOutcome,
): SubprocessHandle {
  return {
    stdin,
    stdout,
    stderr,
    done: Promise.resolve(outcome),
    terminate: () => {},
    waitForExit: async () => true,
  } as unknown as SubprocessHandle
}

/** A JSON-RPC request the probe wrote to its child. */
interface WrittenRequest {
  readonly id?: number
  readonly method?: string
  readonly params?: unknown
}

/**
 * A child that answers the probe's two requests the way a live app-server
 * does, recording every request it received.
 * @param requests - Collector for the requests the probe writes.
 */
function answeringChild(
  requests: WrittenRequest[] = [],
  onQuota?: (reply: (result: object) => void) => void,
  account?: object,
  codexConfig?: object,
): SubprocessHandle {
  const stdout = new Readable({ read() {} })
  const stderr = new Readable({ read() {} })
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      // The transport's flush writes an empty string as a drain marker.
      const line = String(chunk)
      if (line.trim() !== '') {
        const message = JSON.parse(line) as WrittenRequest
        if (message.id !== undefined) {
          requests.push(message)
          const reply = (result: object): void => {
            stdout.push(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`)
          }
          if (message.method === 'skills/list') reply({ data: [{ cwd: '/workspace', skills: [
            { name: 'review', path: '/workspace/review/SKILL.md', interface: { shortDescription: 'Review\nchanges' } },
            { name: 'disabled', enabled: false, path: '/workspace/a/SKILL.md' },
            { name: 'duplicate', path: '/workspace/b/SKILL.md' }, { name: 'duplicate', path: '/workspace/c/SKILL.md' },
            { name: 'invalid', path: 'relative/SKILL.md' }, { name: 'invalid name', path: '/workspace/d/SKILL.md' },
          ] }, { cwd: '/another', skills: [{ name: 'secret', path: '/another/secret/SKILL.md' }] }] })
          else if (message.method === 'account/read' && account) reply(account)
          else if (message.method === 'config/read' && codexConfig) reply(codexConfig)
          else if (message.method === 'account/rateLimits/read' && onQuota !== undefined) onQuota(reply)
          else reply(message.method === 'model/list' ? MODEL_LIST_PAYLOAD : { userAgent: 'fake-app-server' })
        }
      }
      callback()
    },
  })
  return handle(stdout, stderr, stdin, { exitCode: 0, signal: null })
}

/**
 * A child that dies the way a mis-spawned app-server does: it writes to stderr,
 * never emits a JSON-RPC frame, and closes stdout.
 */
function dyingChild(stderrText: string, exitCode: number | null): SubprocessHandle {
  const stdout = new Readable({ read() {} })
  const stderr = new Readable({ read() {} })
  const stdin = new Writable({ write(_chunk, _encoding, callback) { callback() } })
  setImmediate(() => {
    stderr.push(stderrText)
    stderr.push(null)
    setImmediate(() => { stdout.push(null) })
  })
  return handle(stdout, stderr, stdin, { exitCode, signal: null })
}

/**
 * A child that says nothing and closes stdout only when the probe's abort
 * signal fires, which is what the provider does to a silent app-server.
 */
function hangingChild(controller: AbortController, stderrText: string): SubprocessHandle {
  const stdout = new Readable({ read() {} })
  const stderr = new Readable({ read() {} })
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      if (String(chunk).trim() !== '') {
        stderr.push(stderrText)
        controller.abort()
      }
      callback()
    },
  })
  controller.signal.addEventListener('abort', () => {
    stderr.push(null)
    stdout.push(null)
  }, { once: true })
  return handle(stdout, stderr, stdin, { exitCode: null, signal: 'SIGTERM' })
}

function versionChild(stdout = 'codex-cli 0.123.4\n'): SubprocessHandle {
  return {
    stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
    collected: { stdout: { readFrom: () => ({ text: stdout, nextOffset: stdout.length, lossy: false }) } },
    done: Promise.resolve({ exitCode: 0, signal: null }),
    terminate: vi.fn(), waitForExit: vi.fn(async () => true),
  }
}

/** Minimal host face the provider reads: the subprocess seam and a logger. */
function host(children: readonly SubprocessHandle[], specs: SubprocessSpawnSpec[]): Context {
  const queue = [...children]
  return {
    subprocess: {
      spawn: (spec: SubprocessSpawnSpec) => {
        specs.push(spec)
        return queue.shift() as SubprocessHandle
      },
    },
    logger: { warn: () => {}, debug: () => {}, info: () => {} },
  } as unknown as Context
}

function config(overrides: Partial<CodexProviderConfig> = {}): CodexProviderConfig {
  return {
    launchMode: 'bundled', models: [], env: {}, disposeGraceMs: 1_000, versionProbeTimeoutMs: 100,
    stallMs: 60_000, streamAttempts: 3, recoverDeadlineMs: 600_000, recoverPollMs: 1_000,
    ...overrides,
  }
}

/** Run `body` while the process reports an Electron host, as DSH Desktop does. */
async function withElectron(body: () => Promise<void>): Promise<void> {
  Object.defineProperty(process.versions, 'electron', { value: '43.3.0', configurable: true, writable: true })
  try {
    await body()
  } finally {
    Reflect.deleteProperty(process.versions, 'electron')
  }
}

/**
 * Run `body` while the process reports a plain Node host, as CI and the CLI do.
 * The runner itself may be DSH Desktop — an Electron process — so the branch
 * under test has to be stated instead of inherited from the environment.
 * @param body - Assertions that depend on a non-Electron host.
 */
async function withoutElectron(body: () => Promise<void>): Promise<void> {
  const previous = process.versions.electron
  const hadElectron = previous !== undefined
  Reflect.deleteProperty(process.versions, 'electron')
  try {
    await body()
  } finally {
    if (hadElectron) {
      Object.defineProperty(process.versions, 'electron', { value: previous, configurable: true, writable: true })
    }
  }
}

describe('Codex model probe', () => {
  it('discovers enabled, unambiguous skills for the selected workspace and account without opening a thread or publishing paths', async () => {
    const specs: SubprocessSpawnSpec[] = []
    const requests: WrittenRequest[] = []
    const exited = Promise.withResolvers<SubprocessOutcome>()
    const child = { ...answeringChild(requests), done: exited.promise, terminate: () => exited.resolve({ exitCode: 0, signal: null }) }
    const provider = new CodexManagedProvider(host([child], specs), config({ home: '/tmp/isolated-codex-home' }))
    try {
      const rows = [{ name: 'review', description: 'Review changes' }]
      expect(await Promise.all([provider.listSkills('/workspace'), provider.listSkills('/workspace')])).toEqual([rows, rows])
      expect(specs).toHaveLength(1)
      expect(requests.map(req => req.method)).toEqual(['initialize', 'skills/list'])
      expect(requests[1]?.params).toEqual({ cwds: ['/workspace'] })
      expect(specs[0]?.cwd).toBe('/workspace')
      expect(specs[0]?.env?.CODEX_HOME).toBe('/tmp/isolated-codex-home')
    } finally { await provider.dispose() }
  })

  it('rejects a host profile switch when the app server uses a separate home', async () => {
    const provider = new CodexManagedProvider(host([], []), config({ home: '/isolated/codex' }))
    await expect(provider.prepareAccountSwitch()).rejects.toThrow('HARNESS_CUSTOM_HOME')
  })

  it('reads the catalog from the app-server shim', async () => {
    await withoutElectron(async () => {
      const specs: SubprocessSpawnSpec[] = []
      const requests: WrittenRequest[] = []
      const provider = new CodexManagedProvider(
        host([answeringChild(requests)], specs),
        config({ home: '/tmp/isolated-codex-home' }),
      )
      const models = await provider.listModels()
      expect(models.map(model => model.id)).toEqual(['gpt-5.6-luna'])
      expect(models[0]?.reasoningEfforts?.map(effort => effort.id)).toEqual(['low'])
      expect(specs[0]?.argv.slice(2)).toEqual(['app-server'])
      expect(specs[0]?.argv[1]?.endsWith('codex.js')).toBe(true)
      expect(specs[0]?.env?.CODEX_HOME).toBe('/tmp/isolated-codex-home')
      expect(specs[0]?.env).not.toHaveProperty('CODEX_INTERNAL_ORIGINATOR_OVERRIDE')
      // Outside Electron the shim already runs as Node; the flag would be noise.
      expect(specs[0]?.env?.ELECTRON_RUN_AS_NODE).toBe(undefined)
      expect(requests.find(request => request.method === 'initialize')?.params).toMatchObject({
        clientInfo: { name: 'codex-tui', version: bundledVersion },
      })
    })
  })

  it.each([
    [{ account: { type: 'chatgpt' }, requiresOpenaiAuth: true }, true],
    [{ account: { type: 'chatgpt' }, requiresOpenaiAuth: false }, false],
    [{ account: { type: 'apiKey' }, requiresOpenaiAuth: true }, false],
    [{ account: null, requiresOpenaiAuth: true }, false],
  ] as const)('only reads automatic quota for a current ChatGPT login: %j', async (account, eligible) => {
    const requests: WrittenRequest[] = []
    const exited = Promise.withResolvers<SubprocessOutcome>()
    const child = {
      ...answeringChild(requests, reply => reply({ rateLimits: { primary: { usedPercent: 55, windowDurationMins: 300 } } }), account),
      done: exited.promise,
      terminate: () => exited.resolve({ exitCode: 0, signal: null }),
    }
    const provider = new CodexManagedProvider(host([child], []), config())
    try {
      await provider.refreshOAuthQuota(new AbortController().signal)
      expect(requests.map(item => item.method)).toEqual(['initialize', 'account/read', ...(eligible ? ['config/read', 'account/rateLimits/read'] : [])])
      expect(requests[1]?.params).toEqual({ refreshToken: false })
      expect(await provider.readQuota()).toMatchObject({ status: eligible ? 'ready' : 'not-loaded' })
    } finally { await provider.dispose() }
  })

  it.each([
    ['custom model_provider alongside official ChatGPT login', { config: { model_provider: 'custom', model_providers: { custom: { base_url: 'https://api.example.com/v1', requires_openai_auth: true } } } }, {}],
    ['openai provider overridden with third-party base_url', { config: { model_provider: 'openai', model_providers: { openai: { base_url: 'https://proxy.example.com/v1' } } } }, {}],
    ['OPENAI_BASE_URL env pointing to third-party endpoint', { config: { model_provider: null } }, { OPENAI_BASE_URL: 'https://relay.example.com/v1' }],
  ] as const)('skips official quota and clears stale stored quota when using %s', async (_label, codexConfig, env) => {
    const requests: WrittenRequest[] = []
    const exited = Promise.withResolvers<SubprocessOutcome>()
    const child = {
      ...answeringChild(
        requests,
        reply => reply({ rateLimits: { primary: { usedPercent: 0, windowDurationMins: 43_200 } } }),
        { account: { type: 'chatgpt' }, requiresOpenaiAuth: true },
        codexConfig,
      ),
      done: exited.promise,
      terminate: () => exited.resolve({ exitCode: 0, signal: null }),
    }
    const clear = vi.fn(async () => {})
    const provider = new CodexManagedProvider(host([child], []), config({ env }))
    provider.persistQuota({
      load: async () => ({ status: 'ready', observedAt: Date.now(), windows: [{ minutes: 43_200, usedPercent: 0 }] }),
      save: () => {},
      clear,
    })
    try {
      await provider.refreshOAuthQuota(new AbortController().signal)
      expect(requests.map(item => item.method)).toEqual(['initialize', 'account/read', 'config/read'])
      expect(clear).toHaveBeenCalledTimes(1)
    } finally { await provider.dispose() }
  })

  it('skips rateLimits and clears stored quota during model probe when a third-party model_provider is active', async () => {
    const requests: WrittenRequest[] = []
    const clear = vi.fn(async () => {})
    const provider = new CodexManagedProvider(
      host([answeringChild(
        requests,
        reply => reply({ rateLimits: { primary: { usedPercent: 0, windowDurationMins: 43_200 } } }),
        undefined,
        { config: { model_provider: 'custom', model_providers: { custom: { base_url: 'https://api.example.com/v1' } } } },
      )], []),
      config(),
    )
    provider.persistQuota({
      load: async () => ({ status: 'ready', observedAt: Date.now(), windows: [{ minutes: 43_200, usedPercent: 0 }] }),
      save: () => {},
      clear,
    })
    await expect(provider.listModels()).resolves.toMatchObject([{ id: 'gpt-5.6-luna' }])
    await vi.waitFor(async () => {
      expect(await provider.readQuota()).toEqual({ status: 'unavailable' })
    })
    expect(requests.map(request => request.method)).toEqual(['initialize', 'model/list', 'config/read'])
    expect(clear).toHaveBeenCalledTimes(1)
  })

  it('returns model rows while the same app-server is still reading quota', async () => {
    const specs: SubprocessSpawnSpec[] = []
    const requests: WrittenRequest[] = []
    let reply: ((result: object) => void) | undefined
    const provider = new CodexManagedProvider(host([answeringChild(requests, done => { reply = done })], specs), config())
    await expect(provider.readQuota()).resolves.toEqual({ status: 'not-loaded' })
    await expect(provider.listModels()).resolves.toMatchObject([{ id: 'gpt-5.6-luna' }])
    expect(specs).toHaveLength(1)
    await vi.waitFor(() => {
      expect(requests.map(request => request.method)).toEqual(['initialize', 'model/list', 'config/read', 'account/rateLimits/read'])
    })
    expect(reply).toBeTypeOf('function')
    reply?.({ rateLimits: { primary: { usedPercent: 75, windowDurationMins: 300 } } })
    await expect(provider.readQuota()).resolves.toMatchObject({ status: 'ready', windows: [{ minutes: 300, usedPercent: 75 }] })
    expect(specs).toHaveLength(1)
  })

  it('starts the shim in Node mode under an Electron host', async () => {
    await withElectron(async () => {
      const specs: SubprocessSpawnSpec[] = []
      const provider = new CodexManagedProvider(host([answeringChild()], specs), config())
      await provider.listModels()
      expect(specs[0]?.env?.ELECTRON_RUN_AS_NODE).toBe('1')
    })
  })

  it('reports the selected executable and CLI version separately from the integration', async () => {
    const specs: SubprocessSpawnSpec[] = []
    const child = versionChild()
    await withElectron(async () => {
      const provider = new CodexManagedProvider(host([child], specs), config({ launchMode: 'system', binaryPath: process.execPath }))
      await expect(provider.probeVersion()).resolves.toEqual({ source: 'explicit', executable: process.execPath, version: '0.123.4' })
      expect(specs[0]?.argv).toEqual([process.execPath, '--version'])
      expect(specs[0]?.env).not.toHaveProperty('ELECTRON_RUN_AS_NODE')
      expect(child.waitForExit).toHaveBeenCalledOnce()
    })
  })

  it('initializes discovery with the version reported by the selected system executable', async () => {
    const specs: SubprocessSpawnSpec[] = []
    const requests: WrittenRequest[] = []
    const provider = new CodexManagedProvider(host([versionChild(), answeringChild(requests)], specs),
      config({ launchMode: 'system', binaryPath: process.execPath }))
    await provider.listModels()
    expect(specs.map(spec => spec.argv)).toEqual([[process.execPath, '--version'], [process.execPath, 'app-server']])
    expect(requests.find(request => request.method === 'initialize')?.params).toMatchObject({
      clientInfo: { name: 'codex-tui', version: '0.123.4' },
    })
  })

  it('does not start model discovery when the system CLI version is unrecognized', async () => {
    const specs: SubprocessSpawnSpec[] = []
    const provider = new CodexManagedProvider(host([versionChild('unexpected output')], specs),
      config({ launchMode: 'system', binaryPath: process.execPath }))
    await expect(provider.listModels()).rejects.toThrow('Codex --version returned no recognized CLI version')
    expect(specs.map(spec => spec.argv)).toEqual([[process.execPath, '--version']])
  })

  it('names a version timeout and waits for the managed range', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort())
    const child: SubprocessHandle = {
      stdin: undefined, stdout: undefined, stderr: undefined, control: undefined, collected: {},
      done: Promise.resolve({ exitCode: null, signal: 'SIGTERM' }),
      terminate: vi.fn(), waitForExit: vi.fn(async () => true),
    }
    try {
      const provider = new CodexManagedProvider(host([child], []), config())
      await expect(provider.probeVersion()).rejects.toThrow('Codex --version did not finish within 100 ms')
      expect(child.terminate).toHaveBeenCalledOnce()
      expect(child.waitForExit).toHaveBeenCalledOnce()
    } finally {
      timeout.mockRestore()
    }
  })

  it('inspects the resolved executable without spawn and does not expose version stderr', async () => {
    const specs: SubprocessSpawnSpec[] = []
    const text = 'private native error'
    const child: SubprocessHandle = {
      stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
      collected: { stderr: { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) } },
      done: Promise.resolve({ exitCode: 1, signal: null }),
      terminate: vi.fn(), waitForExit: vi.fn(async () => true),
    }
    const provider = new CodexManagedProvider(host([child], specs), config({ launchMode: 'system', binaryPath: process.execPath }))
    await expect(provider.inspectRuntime(false)).resolves.toEqual({ status: 'resolved', source: 'explicit', executable: process.execPath })
    expect(specs).toEqual([])
    await expect(provider.inspectRuntime(true)).resolves.toEqual({ status: 'probe-failed', source: 'explicit', executable: process.execPath })
    expect(specs[0]?.argv).toEqual([process.execPath, '--version'])
  })

  it('reports the app-server stderr and exit status behind a closed JSON-RPC input', async () => {
    const specs: SubprocessSpawnSpec[] = []
    const provider = new CodexManagedProvider(
      host([dyingChild('Error: failed to initialize sqlite state runtime under /tmp/codex\n', 1)], specs),
      config(),
    )
    await expect(provider.listModels()).rejects.toThrow(
      'federated-harness: Codex model probe produced no catalog: JSON-RPC input closed; '
      + 'app-server exited with code 1; '
      + 'app-server stderr: Error: failed to initialize sqlite state runtime under /tmp/codex',
    )
  })

  it('names the probe timeout when the app-server stays silent', async () => {
    const controller = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    try {
      const specs: SubprocessSpawnSpec[] = []
      const provider = new CodexManagedProvider(
        host([hangingChild(controller, 'WARNING: proceeding, even though we could not create PATH aliases\n')], specs),
        config(),
      )
      await expect(provider.listModels()).rejects.toThrow(
        'federated-harness: Codex model probe produced no catalog within 30s; '
        + 'app-server was killed by SIGTERM; '
        + 'app-server stderr: WARNING: proceeding, even though we could not create PATH aliases',
      )
    } finally {
      timeout.mockRestore()
    }
  })
})
