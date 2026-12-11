import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { testAgent, testSession } from './harness.ts'

const temps: string[] = []
afterEach(async () => {
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function setup(agentTeams?: unknown, agentTeamMode?: 'disabled' | 'enabled' | 'manual') {
  const dir = await mkdtemp(join(tmpdir(), 'together-team-task-share-'))
  temps.push(dir)
  const settingsPath = join(dir, 'settings.json')
  await writeFile(settingsPath, JSON.stringify({
    dshRemoteMode: 'native',
    sharedTools: {},
    team: { members: [] },
    ...(agentTeamMode === undefined ? {} : { agentTeamMode }),
  }), 'utf8')
  const ctx = new Context()
  const executed: string[] = []
  const admission = { view: () => new Map([['team_task_list', {}]]), dispose: vi.fn() }
  ctx.provide('tools' as never, {
    resolve: vi.fn(async () => admission),
    schemas: () => [{ name: 'team_task_list', description: 'List shared tasks', parameters: { type: 'object', properties: {} } }],
    execute: vi.fn(async ({ calls }: { calls: readonly { id: string; name: string }[] }) => {
      executed.push(...calls.map(c => c.name))
      return { results: calls.map(c => ({ callId: c.id, result: { isError: false, content: [{ type: 'text', text: '{"tasks":[]}' }] } })) }
    }),
  })
  if (agentTeams !== undefined) ctx.provide('agentTeams' as never, agentTeams)
  const runtime = new FederatedHarnessRuntime(ctx, {
    handoffRoot: join(dir, 'sessions'),
    remoteSettingsPath: settingsPath,
    newConversationDefaults: { harness: 'dsh', mode: 'default' },
    lightweightSessionReferences: false,
    maxHistoryMessages: 20,
  })
  const session = testSession(dir, 'session-team-auto')
  const agent = testAgent(ctx, session)
  const handoffDir = join(dir, 'sessions', String(session.id))
  const internals = runtime as unknown as {
    prepareSharedToolTurn: (agent: unknown, directory: string, signal: AbortSignal, selection: unknown) => Promise<{
      agent: unknown; directory: string; lease: { turnId: string; publishedTools: ReadonlySet<string> }
    }>
    executeSharedToolRequest: (sessionKey: string, turn: unknown, reqPath: string, resPath: string) => Promise<void>
    closeSharedToolTurn: (turn: unknown) => Promise<void>
  }
  return { dir, handoffDir, agent, session, internals, executed }
}

describe('official Agent Teams auto-sharing without configured Together members', () => {
  it('publishes and executes admitted team_task_list in manual mode when agentTeams.isEnabled(agent) is true', async () => {
    const { handoffDir, agent, session, internals, executed } = await setup({ isEnabled: () => true }, 'manual')
    const turn = await internals.prepareSharedToolTurn(agent, handoffDir, new AbortController().signal, { provider: 'p', model: 'm' })
    try {
      expect(turn.lease.publishedTools.has('team_task_list')).toBe(true)
      const manifest = JSON.parse(await readFile(join(handoffDir, 'shared-tools.json'), 'utf8')) as { tools: { dshTool: string }[] }
      expect(manifest.tools.map(t => t.dshTool)).toContain('team_task_list')

      const reqPath = join(handoffDir, 'req.json')
      const resPath = join(handoffDir, 'res.json')
      await writeFile(reqPath, JSON.stringify({
        id: 'req-1', sessionId: String(session.id), turnId: turn.lease.turnId, source: 'session-bound', tool: 'team_task_list', arguments: {},
      }), 'utf8')
      await internals.executeSharedToolRequest(String(session.id), turn, reqPath, resPath)
      const res = JSON.parse(await readFile(resPath, 'utf8')) as { ok: boolean; text: string }
      expect(res.ok).toBe(true)
      expect(res.text).toContain('{"tasks":[]}')
      expect(executed).toEqual(['team_task_list'])
    } finally {
      await internals.closeSharedToolTurn(turn)
    }
  })

  it('auto-enables official Agent Teams and shares team_task_list when agentTeamMode is enabled', async () => {
    let enabled = false
    const setEnabled = vi.fn(async (_agent: unknown, next: boolean) => { enabled = next })
    const { handoffDir, agent, internals } = await setup({ isEnabled: () => enabled, setEnabled }, 'enabled')
    const turn = await internals.prepareSharedToolTurn(agent, handoffDir, new AbortController().signal, { provider: 'p', model: 'm' })
    try {
      expect(setEnabled).toHaveBeenCalledWith(agent, true)
      expect(turn.lease.publishedTools.has('team_task_list')).toBe(true)
    } finally {
      await internals.closeSharedToolTurn(turn)
    }
  })

  it('defaults to disabled mode, disables active Agent Teams, and does not auto-share team_task_list', async () => {
    let enabled = true
    const setEnabled = vi.fn(async (_agent: unknown, next: boolean) => { enabled = next })
    const { handoffDir, agent, internals } = await setup({ isEnabled: () => enabled, setEnabled })
    const turn = await internals.prepareSharedToolTurn(agent, handoffDir, new AbortController().signal, { provider: 'p', model: 'm' })
    try {
      expect(setEnabled).toHaveBeenCalledWith(agent, false)
      expect(turn.lease.publishedTools.has('team_task_list')).toBe(false)
    } finally {
      await internals.closeSharedToolTurn(turn)
    }
  })

  it.each([
    ['absent agentTeams service', undefined],
    ['legacy agentTeams without isEnabled', { tryMembership: () => undefined }],
    ['throwing isEnabled', { isEnabled: () => { throw new Error('UNAUTHORIZED') } }],
    ['disabled Team mode', { isEnabled: () => false }],
  ])('degrades cleanly without auto-sharing team_task_list when %s', async (_label, agentTeams) => {
    const { handoffDir, agent, internals } = await setup(agentTeams, 'manual')
    const turn = await internals.prepareSharedToolTurn(agent, handoffDir, new AbortController().signal, { provider: 'p', model: 'm' })
    try {
      expect(turn.lease.publishedTools.has('team_task_list')).toBe(false)
    } finally {
      await internals.closeSharedToolTurn(turn)
    }
  })
})
