import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  attachTurnUsage,
  parseZcodeTurnResult,
  timelineHasText,
  zcodeFallbackEvent,
  zcodeFamilySelection,
  zcodeModelsFromEndpointRegistry,
  zcodePersonalProviders,
  zcodeTimelineEvents,
  type HarnessEvent,
  type ZcodeTimelineRow,
} from '../src/providers/zcode-protocol.ts'
import { probeZcodeBinary } from '../src/providers/zcode.ts'
import { parseFederatedState } from '../src/state.ts'
import { zcodePermissionModeFor, type HarnessPermission } from '../src/permissions.ts'

function permission(overrides: Partial<HarnessPermission> = {}): HarnessPermission {
  return { sandbox: 'workspace-write', approval: 'ask', network: false, autoApprove: false, ...overrides }
}

describe('zcodePermissionModeFor', () => {
  it('plans in plan mode regardless of the sandbox', () => {
    expect(zcodePermissionModeFor(permission({ sandbox: 'danger-full-access' }), 'plan')).toBe('plan')
  })

  it('runs fail-closed while the DSH knobs would ask', () => {
    expect(zcodePermissionModeFor(permission(), 'default')).toBe('build')
    expect(zcodePermissionModeFor(permission({ sandbox: 'read-only' }), 'default')).toBe('build')
  })

  it('lets the workspace edit once the Session answers approvals itself', () => {
    expect(zcodePermissionModeFor(permission({ approval: 'never' }), 'default')).toBe('edit')
    expect(zcodePermissionModeFor(permission({ autoApprove: true }), 'default')).toBe('edit')
  })

  it('reaches full access only from an explicit full-access Session', () => {
    expect(zcodePermissionModeFor(permission({ sandbox: 'danger-full-access' }), 'default')).toBe('yolo')
  })
})

describe('parseZcodeTurnResult', () => {
  it('reads the settled session, turn, response, and usage', () => {
    const payload = parseZcodeTurnResult(JSON.stringify({
      sessionId: 'sess_a',
      turnId: 'turn_1',
      response: 'done',
      usage: {
        inputTokens: 10, outputTokens: 2, totalTokens: 12,
        cacheReadTokens: 4, cacheWriteTokens: 0,
      },
    }))
    expect(payload).toEqual({
      sessionId: 'sess_a',
      turnId: 'turn_1',
      response: 'done',
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadTokens: 4 },
    })
  })

  it('keeps a result without usage and drops zero cache columns', () => {
    const payload = parseZcodeTurnResult(JSON.stringify({
      sessionId: 'sess_a', turnId: 'turn_1', response: '', usage: { inputTokens: 1 },
    }))
    expect(payload.usage).toBeUndefined()
  })

  it('refuses stdout that holds no complete turn result', () => {
    expect(() => parseZcodeTurnResult('not json')).toThrow(/no turn result/u)
    expect(() => parseZcodeTurnResult('[]')).toThrow(/not an object/u)
    expect(() => parseZcodeTurnResult('{}')).toThrow(/lacks its session/u)
  })
})

function row(rowid: number, partId: string, role: string, data: unknown): ZcodeTimelineRow {
  return { rowid, partId, role, data }
}

describe('zcodeTimelineEvents', () => {
  it('groups text and reasoning per step and expands each tool into its pair', () => {
    const events = zcodeTimelineEvents([
      row(1, 'p-user', 'user', { type: 'text', text: 'the prompt' }),
      row(2, 'p-1', 'assistant', { type: 'step-start' }),
      row(3, 'p-2', 'assistant', { type: 'reasoning', text: 'thinking' }),
      row(4, 'p-3', 'assistant', {
        type: 'tool', callID: 'call_1', tool: 'Write',
        state: { status: 'completed', input: { file_path: '/w/a' }, output: 'created' },
      }),
      row(5, 'p-4', 'assistant', {
        type: 'step-finish', reason: 'tool-calls',
        tokens: { total: 5, input: 4, output: 1, cache: { read: 2, write: 0 } },
      }),
      row(6, 'p-5', 'assistant', { type: 'text', text: 'done' }),
    ])
    // A step that ran tools flushes its text before its tokens exist, so its
    // assistant group carries no usage of its own; the tool-carrying step's
    // accounting arrives later as the turn aggregate.
    expect(events).toEqual([
      {
        type: 'assistant', id: 'p-2', phase: 'final',
        content: [{ type: 'reasoning', text: 'thinking' }],
      },
      { type: 'tool-started', id: 'call_1', name: 'Write', arguments: { file_path: '/w/a' } },
      { type: 'tool-completed', id: 'call_1', output: 'created', isError: false },
      { type: 'assistant', id: 'p-5', phase: 'final', content: [{ type: 'text', text: 'done' }] },
    ])
  })

  it('marks a tool the state did not complete as an error and stringifies its output', () => {
    const events = zcodeTimelineEvents([
      row(1, 'p-1', 'assistant', {
        type: 'tool', callID: 'call_9', tool: 'Bash',
        state: { status: 'failed', input: {}, output: { note: 'denied' } },
      }),
    ])
    expect(events).toEqual([
      { type: 'tool-started', id: 'call_9', name: 'Bash', arguments: {} },
      {
        type: 'tool-completed', id: 'call_9',
        output: expect.stringContaining('"note"'), isError: true,
      },
    ])
  })

  it('skips user rows and unknown part kinds instead of failing the turn', () => {
    expect(zcodeTimelineEvents([
      row(1, 'p-1', 'user', { type: 'text', text: 'echo' }),
      row(2, 'p-2', 'assistant', { type: 'future-part', data: 1 }),
    ])).toEqual([])
    expect(timelineHasText(zcodeTimelineEvents([]))).toBe(false)
  })
})

describe('zcodeFallbackEvent', () => {
  it('carries the settled response and the turn usage', () => {
    const event = zcodeFallbackEvent(parseZcodeTurnResult(JSON.stringify({
      sessionId: 'sess_a', turnId: 'turn_7', response: 'summary',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    })))
    expect(event).toEqual({
      type: 'assistant', id: 'turn_7', phase: 'final',
      content: [{ type: 'text', text: 'summary' }],
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    })
  })
})

describe('attachTurnUsage', () => {
  const text: HarnessEvent = {
    type: 'assistant', id: 'p-1', phase: 'final', content: [{ type: 'text', text: 'done' }],
  }

  it('puts the aggregate on the last assistant event when no step reported', () => {
    const usage = { inputTokens: 4, outputTokens: 1, totalTokens: 5 }
    const attached = attachTurnUsage([
      { type: 'tool-started', id: 'c1', name: 'Write', arguments: {} },
      text,
      { type: 'tool-completed', id: 'c1', output: 'ok', isError: false },
    ], usage)
    expect(attached[1]).toEqual({ ...text, usage })
  })

  it('keeps events unchanged once a step reported or there is no aggregate', () => {
    const reported: HarnessEvent = { ...text, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
    expect(attachTurnUsage([reported], { inputTokens: 9, outputTokens: 9, totalTokens: 18 }))
      .toEqual([reported])
    expect(attachTurnUsage([text], undefined)).toEqual([text])
    expect(attachTurnUsage([], { inputTokens: 1, outputTokens: 1, totalTokens: 2 })).toEqual([])
  })
})

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('probeZcodeBinary', () => {
  it('fails loud on an explicitly configured core that does not exist', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-federated-zcode-'))
    roots.push(root)
    expect(() => probeZcodeBinary({ binary: join(root, 'missing.cjs') }, {}, []))
      .toThrow(/zcode\.binary/u)
  })

  it('returns the configured core, then the environment, then a probe', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-federated-zcode-'))
    roots.push(root)
    const configured = join(root, 'configured.cjs')
    const inherited = join(root, 'inherited.cjs')
    const bundled = join(root, 'bundled.cjs')
    for (const path of [configured, inherited, bundled]) await writeFile(path, '')
    expect(probeZcodeBinary({ binary: configured }, { GLM_BINARY_PATH: inherited }, [bundled]))
      .toBe(configured)
    expect(probeZcodeBinary({}, { GLM_BINARY_PATH: inherited }, [bundled])).toBe(inherited)
    expect(probeZcodeBinary({}, {}, [bundled])).toBe(bundled)
  })

  it('reports an absent product without throwing', () => {
    expect(probeZcodeBinary({}, {}, [])).toBeUndefined()
  })
})

describe('zcode sidecar state', () => {
  it('round-trips a ZCode selection and binding through the state schema', () => {
    const state = parseFederatedState({
      schema: 'dsh.federated.state.v1',
      dshSessionId: 'sess-dsh',
      selected: { harness: 'zcode', mode: 'plan' },
      bindings: {
        zcode: { nativeSessionId: 'sess_native', cursor: 42, updatedAt: '2026-09-17T00:00:00.000Z' },
      },
      lastRunHarness: 'zcode',
      updatedAt: '2026-09-17T00:00:00.000Z',
    }, 'sess-dsh')
    expect(state.selected.harness).toBe('zcode')
    expect(state.bindings.zcode?.nativeSessionId).toBe('sess_native')
    expect(state.bindings.zcode?.cursor).toBe(42)
    expect(() => parseFederatedState({
      schema: 'dsh.federated.state.v1',
      dshSessionId: 'sess-dsh',
      selected: { harness: 'zcode', mode: 'default' },
      bindings: { zcode: { nativeSessionId: '', cursor: 1, updatedAt: 'x' } },
      updatedAt: 'x',
    }, 'sess-dsh')).toThrow(/invalid ZCode binding/u)
  })
})

/** Endpoint-registry fixture trimmed from a real installation, credentials removed. */
const REGISTRY = {
  schemaVersion: 1,
  config: {
    providerConfigRules: {
      providerRules: [
        {
          providerId: 'account:bigmodel-individual-coding-plan',
          providerName: 'BigModel Individual Coding Plan',
          config: { builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'] },
        },
        {
          providerId: 'account:bigmodel-team-coding-plan',
          providerName: 'BigModel Team Coding Plan',
          config: { builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'] },
        },
        {
          providerId: 'account:bigmodel-start-plan',
          providerName: 'BigModel Start Plan',
          config: { builtinModelIds: ['GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo'] },
        },
        {
          providerId: 'account:zai-team-coding-plan',
          providerName: 'Z.AI Team Coding Plan',
          config: { builtinModelIds: ['GLM-5.3'] },
        },
      ],
    },
    modelConfigRules: {
      builtinProviderModelRules: [
        { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.3', config: { enabled: true } },
        { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.3-Flash', config: { enabled: true } },
        { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.2', config: { enabled: true } },
        { providerId: 'account:zai-team-coding-plan', modelId: 'GLM-5.3', config: { enabled: true } },
      ],
      providerSiteRules: [
        { modelMatch: 'glm-5\\.3$', config: { optionSpecs: { reasoningLevel: { values: ['low', 'high', 'max'] } } } },
        { modelMatch: 'glm-5\\.3-flash', config: { optionSpecs: { reasoningLevel: { values: ['low', 'high'] } } } },
        { modelMatch: 'deepseek-v4\\.1-flash', config: { optionSpecs: { reasoningLevel: { values: ['low', 'medium', 'high'] } } } },
        { modelMatch: '.*', config: {} },
      ],
    },
  },
}

const PLAN_CACHE = {
  version: 1,
  entryStatus: {
    items: {
      'builtin:bigmodel-coding-plan': { status: 'available' },
      'builtin:bigmodel-start-plan': { status: 'available' },
      'builtin:zai-coding-plan': { status: 'unavailable', reason: 'coding_plan_not_authenticated' },
    },
  },
}

/** Family selection in the extracted form {@link zcodeFamilySelection} returns. */
const FAMILY_SELECTION = { bigmodel: 'builtin:bigmodel-coding-plan' }

/** Personal provider fixture carrying a credential field the reader must ignore. */
const PERSONAL_CONFIG = {
  schemaVersion: 1,
  config: {
    providerConfigRules: {
      providerRules: [{
        providerId: '14b51cb1-e7c3-4170-bd79-cba0c21ab5e9',
        providerName: 'Sub2API',
        config: {
          access: { type: 'api-key', apiKey: 'not-a-real-secret' },
          personalModelIds: ['glm-5.3-flash', 'deepseek-v4.1-flash', 'glm-5.3'],
          modelOrder: ['deepseek-v4.1-flash', 'glm-5.3', 'glm-5.3-flash'],
        },
      }],
    },
  },
}

describe('zcodePersonalProviders', () => {
  it('reduces personal providers to ordered model rows and never reads access fields', () => {
    const providers = zcodePersonalProviders(PERSONAL_CONFIG)
    expect(providers).toEqual([{
      providerId: '14b51cb1-e7c3-4170-bd79-cba0c21ab5e9',
      providerName: 'Sub2API',
      models: ['deepseek-v4.1-flash', 'glm-5.3', 'glm-5.3-flash'],
    }])
    expect(JSON.stringify(providers)).not.toContain('not-a-real-secret')
  })

  it('skips builtin account providers and empty declarations', () => {
    expect(zcodePersonalProviders({
      config: { providerConfigRules: { providerRules: [
        { providerId: 'account:bigmodel-individual-coding-plan', config: { personalModelIds: ['GLM-5.3'] } },
        { providerId: 'empty', providerName: 'Empty', config: {} },
      ] } },
    })).toEqual([])
    expect(zcodePersonalProviders(undefined)).toEqual([])
  })
})

describe('zcodeFamilySelection', () => {
  it('reads the selected builtin plan key per family and ignores other shapes', () => {
    expect(zcodeFamilySelection({
      modelProviderFamilySelectedKeys: {
        bigmodel: 'coding-plan:builtin:bigmodel-coding-plan',
        zai: 'api:14b51cb1-e7c3-4170-bd79-cba0c21ab5e9',
        broken: 7,
      },
    })).toEqual({ bigmodel: 'builtin:bigmodel-coding-plan' })
    expect(zcodeFamilySelection(undefined)).toEqual({})
  })
})

describe('zcodeModelsFromEndpointRegistry', () => {
  it('lists available plan models, their reasoning levels, and personal provider rows', () => {
    const models = zcodeModelsFromEndpointRegistry({
      builtin: REGISTRY,
      planCache: PLAN_CACHE,
      familySelection: FAMILY_SELECTION,
      personal: zcodePersonalProviders(PERSONAL_CONFIG),
    })
    expect(models).toEqual([
      {
        id: 'GLM-5.3',
        name: 'GLM-5.3',
        reasoningEfforts: [
          { id: 'low', name: 'low' },
          { id: 'high', name: 'high' },
          { id: 'max', name: 'max' },
        ],
      },
      {
        id: 'GLM-5.3-Flash',
        name: 'GLM-5.3-Flash',
        reasoningEfforts: [
          { id: 'low', name: 'low' },
          { id: 'high', name: 'high' },
        ],
      },
      {
        id: 'sub2api/deepseek-v4.1-flash',
        name: 'deepseek-v4.1-flash',
        description: 'Sub2API',
        reasoningEfforts: [
          { id: 'low', name: 'low' },
          { id: 'medium', name: 'medium' },
          { id: 'high', name: 'high' },
        ],
      },
      {
        id: 'sub2api/glm-5.3',
        name: 'glm-5.3',
        description: 'Sub2API',
        reasoningEfforts: [
          { id: 'low', name: 'low' },
          { id: 'high', name: 'high' },
          { id: 'max', name: 'max' },
        ],
      },
      {
        id: 'sub2api/glm-5.3-flash',
        name: 'glm-5.3-flash',
        description: 'Sub2API',
        reasoningEfforts: [
          { id: 'low', name: 'low' },
          { id: 'high', name: 'high' },
        ],
      },
    ])
  })

  it('drops unselected and unusable plans even when their models differ', () => {
    // The start plan is authenticated and offers GLM-5.2/GLM-5-Turbo, but the
    // family selected the coding plan, and the signed-out zai family
    // contributes nothing — exactly the rows the product's picker shows.
    const models = zcodeModelsFromEndpointRegistry({
      builtin: REGISTRY,
      planCache: PLAN_CACHE,
      familySelection: FAMILY_SELECTION,
      personal: [],
    })
    expect(models.map(model => model.id)).toEqual(['GLM-5.3', 'GLM-5.3-Flash'])
  })

  it('excludes every builtin plan when the picker pointed the family elsewhere', () => {
    expect(zcodeModelsFromEndpointRegistry({
      builtin: REGISTRY,
      planCache: PLAN_CACHE,
      familySelection: { bigmodel: 'api:personal-provider' },
      personal: [],
    }).map(model => model.id)).toEqual([])
  })

  it('falls back to the coding plan, then to any usable plan, without a recorded selection', () => {
    expect(zcodeModelsFromEndpointRegistry({ builtin: REGISTRY, planCache: PLAN_CACHE, personal: [] })
      .map(model => model.id)).toEqual(['GLM-5.3', 'GLM-5.3-Flash'])
    expect(zcodeModelsFromEndpointRegistry({
      builtin: REGISTRY,
      planCache: { version: 1, entryStatus: { items: {
        'builtin:bigmodel-start-plan': { status: 'available' },
      } } },
      personal: [],
    }).map(model => model.id)).toEqual(['GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo'])
  })

  it('excludes a model the registry disabled and returns nothing without an available plan', () => {
    const disabled = {
      ...REGISTRY,
      config: {
        ...REGISTRY.config,
        modelConfigRules: {
          ...REGISTRY.config.modelConfigRules,
          builtinProviderModelRules: [
            ...REGISTRY.config.modelConfigRules.builtinProviderModelRules,
            { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.3', config: { enabled: false } },
          ],
        },
      },
    }
    expect(zcodeModelsFromEndpointRegistry({
      builtin: disabled,
      planCache: PLAN_CACHE,
      familySelection: FAMILY_SELECTION,
      personal: [],
    }).map(model => model.id)).toEqual(['GLM-5.3-Flash'])
    expect(zcodeModelsFromEndpointRegistry({ builtin: {}, planCache: undefined, personal: [] })).toEqual([])
  })
})
