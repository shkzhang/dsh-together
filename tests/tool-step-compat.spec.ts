/**
 * Unit tests for DSH 0.3 ToolStep admission compatibility alongside DSH 0.2.x
 * `tools.resolve()` admission, including goal-update and job-tools passthrough.
 */

import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  StepAdmission,
  dshToolCatalog,
  executeDshTool,
  resolveDshToolAdmission,
  type ToolStepSnapshot,
} from '../src/shared-tool-catalog.ts'
import { executeGoalUpdate } from '../src/goal-update.ts'
import { executeSharedJobTool } from '../src/job-tools.ts'

interface FakeToolDef {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

class FakeToolsService {
  readonly defs: readonly FakeToolDef[]
  readonly executed: unknown[] = []
  unavailable = false

  constructor(defs: readonly FakeToolDef[]) {
    this.defs = defs
  }

  get(name: string) {
    return this.defs.find(def => def.name === name)
  }

  getAll() {
    if (this.unavailable) {
      const error = new Error('registry unavailable')
      error.name = 'ToolRegistryUnavailableError'
      throw error
    }
    return this.defs
  }

  setRoot() {}
  guard() { return () => {} }

  async execute(input: {
    readonly calls: readonly { readonly id: string; readonly name: string; readonly arguments: unknown }[]
    readonly agent?: unknown
    readonly toolStep?: unknown
    readonly toolSet?: unknown
    readonly signal?: AbortSignal
  }) {
    this.executed.push(input)
    return {
      results: input.calls.map(call => ({
        callId: call.id,
        result: {
          content: [{ type: 'text', text: `ok:${call.name}` }],
          isError: false,
        },
      })),
    }
  }
}

class FakeToolStep implements ToolStepSnapshot {
  readonly declarations: readonly FakeToolDef[]

  constructor(
    readonly agent: unknown,
    declarations: readonly FakeToolDef[],
  ) {
    this.declarations = declarations
  }

  declares(definition: unknown): boolean {
    return this.declarations.includes(definition as FakeToolDef)
  }

  static capture(tools: unknown, agent: unknown): FakeToolStep {
    const service = tools as FakeToolsService
    return new FakeToolStep(agent, service.getAll())
  }
}

const fakeAgent = { id: 'agent-1' } as unknown as Agent

describe('DSH 0.3 ToolStep admission compatibility', () => {
  it('captures StepAdmission on DSH 0.3 tools services and passes toolStep on execution', async () => {
    const service = new FakeToolsService([
      { name: 'update_goal', description: 'Update goal', parameters: { type: 'object', properties: {} } },
      { name: 'bash', description: 'Run command', parameters: { type: 'object', properties: {} } },
      { name: 'custom_tool', description: 'Custom tool', parameters: { type: 'object', properties: {} } },
    ])
    const goals = { get: () => ({ id: 'goal-1', revision: 1 }) }
    const lookup = {
      get: (name: string) => name === 'tools' ? service : name === 'goals' ? goals : undefined,
    }
    const loader = async () => ({ toolsCtor: FakeToolsService, toolStep: FakeToolStep })

    const admission = await resolveDshToolAdmission(lookup, fakeAgent, undefined, new AbortController().signal, loader)
    expect(admission).toBeInstanceOf(StepAdmission)

    const catalog = dshToolCatalog(lookup, fakeAgent, admission)
    expect(catalog.map(item => item.name)).toEqual(['update_goal', 'bash', 'custom_tool'])

    const custom = await executeDshTool(lookup, {
      agent: fakeAgent,
      name: 'custom_tool',
      arguments: { x: 1 },
      signal: new AbortController().signal,
      callId: 'c1',
      toolSet: admission,
    })
    expect(custom).toMatchObject({ ok: true, text: 'ok:custom_tool' })
    expect(service.executed[0]).toMatchObject({
      agent: fakeAgent,
      toolStep: expect.any(FakeToolStep),
    })

    const goal = await executeGoalUpdate(lookup, {
      agent: fakeAgent,
      args: { action: 'complete', reason: 'done' },
      signal: new AbortController().signal,
      callId: 'c2',
      toolSet: admission,
    })
    expect(goal).toMatchObject({ ok: true, text: 'ok:update_goal' })
    expect(service.executed[1]).toMatchObject({
      toolStep: expect.any(FakeToolStep),
    })

    const job = await executeSharedJobTool(lookup, {
      tool: 'dsh_job_run',
      agent: fakeAgent,
      args: { command: 'echo hi' },
      signal: new AbortController().signal,
      callId: 'c3',
      toolSet: admission,
    })
    expect(job).toMatchObject({ ok: true, text: 'ok:bash' })
    expect(service.executed[2]).toMatchObject({
      toolStep: expect.any(FakeToolStep),
    })

    const winService = new FakeToolsService([
      { name: 'pwsh', description: 'PowerShell', parameters: { type: 'object', properties: {} } },
      { name: 'job_output', description: 'Job output', parameters: { type: 'object', properties: {} } },
    ])
    const winLookup = { get: (name: string) => name === 'tools' ? winService : undefined }
    const winAdmission = await resolveDshToolAdmission(winLookup, fakeAgent, undefined, new AbortController().signal, loader)
    expect(winAdmission).toBeInstanceOf(StepAdmission)
    const winJob = await executeSharedJobTool(winLookup, {
      tool: 'dsh_job_run',
      agent: fakeAgent,
      args: { command: 'Write-Output hi' },
      signal: new AbortController().signal,
      callId: 'c4',
      toolSet: winAdmission,
      platform: 'win32',
    })
    expect(winJob).toMatchObject({ ok: true, text: 'ok:pwsh' })
    expect(winService.executed[0]).toMatchObject({
      calls: [expect.objectContaining({ name: 'pwsh', arguments: expect.objectContaining({ run_in_background: true }) })],
      toolStep: expect.any(FakeToolStep),
    })
  })

  it('degrades cleanly when ToolRegistryUnavailableError occurs during StepAdmission capture or un-admitted catalog read', async () => {
    const service = new FakeToolsService([])
    service.unavailable = true
    const lookup = { get: (name: string) => name === 'tools' ? service : undefined }
    const loader = async () => ({ toolsCtor: FakeToolsService, toolStep: FakeToolStep })

    await expect(resolveDshToolAdmission(lookup, fakeAgent, undefined, new AbortController().signal, loader))
      .resolves.toBeUndefined()
    expect(dshToolCatalog(lookup, fakeAgent)).toEqual([])
  })

  it('rejects execution when StepAdmission is disposed, mismatched by agent, or registry changes', async () => {
    const service = new FakeToolsService([
      { name: 'custom_tool', description: 'Custom tool', parameters: { type: 'object', properties: {} } },
    ])
    const otherService = new FakeToolsService([])
    const lookup = { get: (name: string) => name === 'tools' ? service : undefined }
    const loader = async () => ({ toolsCtor: FakeToolsService, toolStep: FakeToolStep })

    const admission = await resolveDshToolAdmission(lookup, fakeAgent, undefined, new AbortController().signal, loader)
    expect(admission).toBeInstanceOf(StepAdmission)

    const otherAgent = { id: 'agent-2' } as unknown as Agent
    await expect(executeDshTool(lookup, {
      agent: otherAgent,
      name: 'custom_tool',
      arguments: {},
      signal: new AbortController().signal,
      callId: 'c1',
      toolSet: admission,
    })).rejects.toThrow(/another agent/u)

    await expect(executeDshTool(
      { get: (name: string) => name === 'tools' ? otherService : undefined },
      {
        agent: fakeAgent,
        name: 'custom_tool',
        arguments: {},
        signal: new AbortController().signal,
        callId: 'c2',
        toolSet: admission,
      },
    )).rejects.toThrow(/changed during this turn/u)

    admission!.dispose()
    await expect(executeDshTool(lookup, {
      agent: fakeAgent,
      name: 'custom_tool',
      arguments: {},
      signal: new AbortController().signal,
      callId: 'c3',
      toolSet: admission,
    })).rejects.toThrow(/changed during this turn|disposed|active/u)
  })

  it('preserves DSH 0.2 tools.resolve() admission when present', async () => {
    const resolved = {
      view: () => new Map([['legacy_tool', {}]]),
      dispose: vi.fn(() => {}),
    }
    const execute = vi.fn(async () => ({
      results: [{ callId: 'c1', result: { content: [{ type: 'text', text: 'legacy-ok' }], isError: false } }],
    }))
    const legacyService = {
      resolve: vi.fn(async () => resolved),
      schemas: vi.fn(() => [{ name: 'legacy_tool', description: 'Legacy', parameters: { type: 'object' } }]),
      execute,
    }
    const lookup = { get: (name: string) => name === 'tools' ? legacyService : undefined }
    const admission = await resolveDshToolAdmission(
      lookup,
      fakeAgent,
      { provider: 'p', model: 'm' },
      new AbortController().signal,
    )
    expect(admission).toBe(resolved)
    expect(dshToolCatalog(lookup, fakeAgent, admission)).toEqual([{ name: 'legacy_tool', description: 'Legacy', parameters: { type: 'object' } }])
    await executeDshTool(lookup, {
      agent: fakeAgent,
      name: 'legacy_tool',
      arguments: {},
      signal: new AbortController().signal,
      callId: 'c1',
      toolSet: admission,
    })
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ toolSet: resolved }))
  })
})
