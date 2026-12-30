import { DEFAULT_HANDOFF_LIMITS } from '../src/handoff-v2.ts'
import { HandoffSummarizeProjector } from '../src/handoff-projector.ts'
import { MODEL_INVOCATIONS } from '../src/invocations.ts'
import { TYPERT_MANIFEST, FederatedHarnessCatalogService } from '../src/remote.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import type { HarnessProvider, HarnessTurnRequest } from '../src/contracts.ts'
import { testAgent } from './harness.ts'
import { protocolTurn } from './native-context-fixture.ts'

class MemoryData extends SessionDataService {
  protected async createData(): Promise<never> { throw Error('unexpected storage write') }
  async open(): Promise<never> { throw Error('unexpected storage read') }
}
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'together-observation-'))
  const ctx = new Context()
  cleanups.push(() => rm(root, { recursive: true, force: true }), async () => { await ctx.fiber.dispose() })
  await ctx.plugin(MemoryData); await ctx.plugin(SessionStore); await ctx.plugin(CommandRuntime)
  const data = new ArraySessionData({ header: { version: SESSION_FORMAT_VERSION, id: SessionId('observer'), cwd: root,
    createdAt: 1, isSeeded: false, delegationDepth: 0 }, events: [], inheritedEventCount: SessionLogOffset(0) }, ctx.sessionData)
  const session = ctx.sessions.prepare(data, { mode: 'create' }); ctx.sessions.enter(session); ctx.sessions.announce(session)
  const compact = vi.fn(async () => {})
  let runtime!: FederatedHarnessRuntime
  const provider: HarnessProvider = {
    info: { id: 'codex', name: 'Codex', transport: 'managed-cli', capabilities: [] }, compactThread: compact,
    async runTurn(request) {
      await protocolTurn(request.emit)
      return { status: 'completed', binding: { nativeSessionId: 'thread', updatedAt: new Date().toISOString() } }
    },
  }
  await ctx.plugin(scope => { runtime = new FederatedHarnessRuntime(scope, { handoffRoot: root, remoteSettingsPath: join(root, 'settings.json') }); runtime.register(provider) })
  const agent = testAgent(ctx, session)
  runtime['liveAgents'] = { get: id => id === session.id ? agent : undefined }
  await runtime.select(agent, 'codex', 'default')
  const request = { agent, signal: new AbortController().signal, binding: { nativeSessionId: 'thread', updatedAt: new Date().toISOString() }, emit: vi.fn() } as unknown as HarnessTurnRequest
  const run = async () => {
    const result = await runtime['runProfileTurn'](provider, request)
    const state = await runtime['state'].bind(session, 'codex', result.binding)
    runtime['syncCommands'](agent, state)
  }
  const command = async (line: string) => (await ctx.commands.execute(agent, line, [], new AbortController().signal))?.result
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'fixture' }] }), { surfaceOp: 'append' })
  return { ctx, runtime, session, agent, provider, request, run, command, compact }
}

describe('Codex protocol → runtime → status and Remote', () => {
  it('registers and validates the current-thread read through the existing Remote service', async () => {
    const f = await fixture(); await f.run()
    const service = Object.create(FederatedHarnessCatalogService.prototype)
    Object.assign(service, { runtime: f.runtime })
    const before = f.session.snapshotEvents().length
    const view = await service.readNativeContext(String(f.session.id))
    expect(f.session.snapshotEvents()).toHaveLength(before)
    const descriptor = MODEL_INVOCATIONS.find(entry => entry.method === 'readNativeContext')!
    const parser = descriptor.result!.create()
    expect(parser.parse(view)).toMatchObject({ contextTokens: 25, compactionObserved: true })
    expect(() => parser.parse({ state: 'sample', contextTokens: -1 })).toThrow()
    expect(() => parser.parse({ ...view, threadId: 'secret' })).toThrow()
    expect(JSON.stringify(view)).not.toContain('thread')
    const lookup = vi.spyOn(f.ctx, 'get')
    expect(TYPERT_MANIFEST.model.services[0]!.members.some(member => member.name === 'readNativeContext')).toBe(true)
    expect(await service.readNativeContext('unavailable')).toEqual({ state: 'unknown' })
    expect(lookup).not.toHaveBeenCalledWith('sessionController')
    await f.runtime.select(f.agent, 'dsh', 'default')
    expect(await service.readNativeContext(String(f.session.id))).toEqual({ state: 'unknown' })
  })
  it('shows a settled sample, preserves it across ordinary starts, and retains pending auto compaction', async () => {
    const f = await fixture(); await f.run()
    expect(await f.runtime.readNativeContext(String(f.session.id))).toMatchObject({ state: 'sample', contextTokens: 25, compactionObserved: true })
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('Compaction observed') })
    expect(await f.command('/hcompact status')).toMatchObject({ kind: 'success', text: expect.stringContaining('25 tokens / 2000') })
    f.session.append('turn/start', { turn: 1 })
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('25 tokens') })
    expect(await f.command('/hcompact')).toMatchObject({ kind: 'success' })
    expect((await f.runtime['state'].read(f.session)).pendingCompaction?.mode).toBe('auto')
    expect(f.compact).not.toHaveBeenCalled()
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('auto:') })
    expect(f.request.emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'native-context' }))
    expect(f.session.snapshotEvents().some(event => String(event.type).startsWith('plugin:'))).toBe(false)
  })
  it.each(['/hcompact native', '/codex-compact'])('invalidates pre-compression input after manual success: %s', async line => {
    const f = await fixture(); await f.run()
    expect(await f.command(line)).toMatchObject({ kind: 'success' })
    expect(f.compact).toHaveBeenCalledOnce()
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('awaiting a new input sample') })
  })
  it.each(['disabled target', 'invalid model', 'selection failure'])('preserves the current Codex observation after a failed switch: %s', async failure => {
    const f = await fixture(); await f.run()
    f.runtime.register({ ...f.provider, info: { ...f.provider.info, id: 'claude', name: 'Claude' } })
    if (failure === 'disabled target') await writeFile(join(f.session.header.cwd!, 'settings.json'), JSON.stringify({ disabled: { claude: true } }))
    if (failure === 'invalid model') await writeFile(join(f.session.header.cwd!, 'settings.json'), JSON.stringify({ modelAvailability: { claude: { blocked: false } } }))
    if (failure === 'selection failure') vi.spyOn(f.runtime['state'], 'select').mockRejectedValueOnce(Error('selection refused'))
    await expect(f.runtime.select(f.agent, 'claude', 'default', failure === 'invalid model' ? 'blocked' : undefined)).rejects.toThrow()
    expect((await f.runtime['state'].read(f.session)).selected.harness).toBe('codex')
    expect(await f.runtime.readNativeContext(String(f.session.id))).toMatchObject({ state: 'sample', contextTokens: 25, compactionObserved: true })
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('25 tokens') })
  })
  it('hides observations while auto is pending and restores them on immediate cancel without a native operation', async () => {
    const f = await fixture(); await f.run()
    const runTurn = vi.spyOn(f.provider, 'runTurn')
    expect(await f.command('/hcompact auto')).toMatchObject({ kind: 'success' })
    expect(await f.runtime.readNativeContext(String(f.session.id))).toEqual({ state: 'unknown' })
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('not observed') })
    expect(await f.command('/hcompact cancel')).toMatchObject({ kind: 'success' })
    expect(await f.runtime.readNativeContext(String(f.session.id))).toMatchObject({ state: 'sample', contextTokens: 25, compactionObserved: true })
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('25 tokens') })
    expect(runTurn).not.toHaveBeenCalled()
    expect(f.compact).not.toHaveBeenCalled()
  })
  it.each(['completed', 'failed'])('never restores internal summary input after cancel when rotation did not launch: %s summary', async outcome => {
    const f = await fixture(); await f.run()
    await f.command('/hcompact auto')
    const accept = vi.spyOn(HandoffSummarizeProjector.prototype, 'accept')
    f.provider.runTurn = async request => {
      request.emit({ type: 'native-context', threadId: 'thread', state: 'sample', contextTokens: 999 })
      if (outcome === 'failed') throw Error('summary failed')
      request.emit({ type: 'assistant', id: 'summary', phase: 'final', content: [{ type: 'text', text: 'Keep the completed work.' }] })
      return { status: 'completed', binding: f.request.binding! }
    }
    const result = await f.runtime['runSummarizeTurn']({ agent: f.agent, target: 'codex', turn: 1, firstStep: 1,
      parentSignal: new AbortController().signal, currentMessages: [], limits: DEFAULT_HANDOFF_LIMITS,
      requestedMode: 'auto', directory: f.session.header.cwd!, emitFrame: () => {}, nextRevision: () => 1,
      recordCard: false, source: { harness: 'codex', provider: f.provider, binding: f.request.binding! } })
    if (outcome === 'completed') expect(result.summary).toBe('Keep the completed work.')
    else expect(result.reason).toContain('summary failed')
    expect(accept).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'native-context' }))
    // A target setup failure can stop rotation before another provider turn starts.
    await f.command('/hcompact cancel')
    expect(await f.runtime.readNativeContext(String(f.session.id))).toEqual({ state: 'unknown' })
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('not observed') })
    expect((await f.runtime['state'].read(f.session)).bindings.codex?.nativeSessionId).toBe('thread')
    accept.mockRestore()
  })
  it('hides samples on switch and on a failed native maintenance command', async () => {
    const f = await fixture(); await f.run()
    await f.runtime.select(f.agent, 'dsh', 'default')
    expect((await f.command('/hcompact status'))?.text).not.toContain('Recent input')
    await f.runtime.select(f.agent, 'codex', 'default')
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('not observed') })
    await f.run(); f.compact.mockRejectedValueOnce(Error('maintenance refused'))
    expect(await f.command('/hcompact native')).toMatchObject({ kind: 'error' })
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('not observed') })
  })
  it('does not write Codex telemetry for non-Codex route switches', async () => {
    const f = await fixture()
    f.runtime.register({ ...f.provider, info: { ...f.provider.info, id: 'claude', name: 'Claude' } })
    await f.runtime.select(f.agent, 'dsh', 'default')
    const count = () => f.session.snapshotEvents().filter(event => String(event.type) === 'plugin:together/native-context').length
    const before = count()
    await f.runtime.select(f.agent, 'claude', 'default')
    await f.runtime.select(f.agent, 'dsh', 'default')
    expect(count()).toBe(before)
    expect((await f.command('/hcompact status'))?.text).not.toContain('Codex')
  })
  it('rejects a wrong-thread runtime sample even when the provider settles successfully', async () => {
    const f = await fixture(); await f.run()
    f.provider.runTurn = async request => {
      request.emit({ type: 'native-context', threadId: 'wrong', state: 'sample', contextTokens: 999 })
      expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('not observed') })
      return { status: 'completed', binding: f.request.binding! }
    }
    await f.run()
    const records = f.session.snapshotEvents().filter(event => String(event.type) === 'plugin:together/native-context')
    expect(records).toEqual([])
    expect(await f.runtime.readNativeContext(String(f.session.id))).toEqual({ state: 'unknown' })
    expect(JSON.stringify(records)).not.toContain('999')
  })
  it('keeps valid input through an ordinary silent turn but hides it on an unexpected binding change', async () => {
    const f = await fixture(); await f.run()
    f.provider.runTurn = async () => ({ status: 'completed', binding: f.request.binding! })
    await f.run()
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('25 tokens') })
    f.provider.runTurn = async () => ({ status: 'completed', binding: { ...f.request.binding!, nativeSessionId: 'other-thread' } })
    await f.run()
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('not observed') })
  })
  it.each(['fresh', 'edit', 'native command'])('hides input before unobserved %s paths, including failure rollback', async mode => {
    const f = await fixture(); await f.run()
    f.provider.runTurn = async () => {
      expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('not observed') })
      throw Error('refused')
    }
    const request = { ...f.request, ...(mode === 'fresh' ? { binding: undefined } : mode === 'edit' ? { replacesTurnId: 'turn' } : { nativeCommand: 'review' }) }
    await expect(f.runtime['runProfileTurn'](f.provider, request as never)).rejects.toThrow('refused')
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('not observed') })
  })
  it.each(['interrupted', 'aborted completed'] as const)('hides samples and compaction facts after normal cancellation settlement: %s', async outcome => {
    const f = await fixture(); await f.run()
    expect(await f.runtime.readNativeContext(String(f.session.id))).toMatchObject({ state: 'sample', compactionObserved: true })
    const controller = new AbortController()
    if (outcome === 'aborted completed') controller.abort(new Error('cancelled'))
    const result = { status: outcome === 'interrupted' ? 'interrupted' as const : 'completed' as const, binding: f.request.binding! }
    const runTurn = vi.fn(async () => result)
    f.provider.runTurn = runTurn
    await expect(f.runtime['runProfileTurn'](f.provider, { ...f.request, signal: controller.signal })).resolves.toBe(result)
    expect(runTurn).toHaveBeenCalledOnce()
    expect(await f.runtime.readNativeContext(String(f.session.id))).toEqual({ state: 'unknown' })
    const status = await f.command('/hcompact status')
    expect(status).toMatchObject({ kind: 'success', text: expect.stringContaining('not observed') })
    expect(status?.text).not.toContain('25 tokens')
    expect(status?.text).not.toContain('Compaction observed')
  })
  it('clears observations on unobserved reconnect and failures in every runProfileTurn caller', async () => {
    const f = await fixture(); await f.run()
    f.provider.runTurn = async request => {
      request.emit({ type: 'native-context', threadId: 'thread', state: 'unknown' })
      return { status: 'completed', binding: f.request.binding! }
    }
    await f.run()
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('not observed') })
    f.provider.runTurn = async () => { throw Error('lost') }
    await expect(f.run()).rejects.toThrow('lost')
    expect(await f.command('/hcompact status')).toMatchObject({ text: expect.stringContaining('not observed') })
  })
})
