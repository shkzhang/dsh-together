/** Full Runtime entries with published native Tools; only provider output is controlled. */
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, ToolsService, NativeToolExecutor, nativeModule } from './native-sdk.mjs'
import { FederatedHarnessRuntime } from '../../src/runtime.ts'
import { testAgent } from '../harness.ts'
import { testPreStep } from '../tool-turn-fixture.ts'
import { atomicWriteJson } from '../../src/state.ts'
import { connect } from './mcp-cases.mjs'
const { SessionProjectionRegistry } = await nativeModule('@deepseek-ai/dsh-session-projection')
const { TokenMeter } = await nativeModule('@deepseek-ai/dsh-token-meter')
const { Session, SessionId, SESSION_FORMAT_VERSION } = await nativeModule('@deepseek-ai/dsh-session')
function deferred() { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
const selection = { provider: 'fixture-native', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' }
const message = text => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
async function mount(t, withTools = true) {
  const root = await mkdtemp(join(tmpdir(), 'together-lifecycle-'))
  const ctx = new Context(), driver = new AsyncLocalStorage(), controls = new Map(), agents = new Map(), sets = [], clients = []
  t.after(async () => {
    for (const control of controls.values()) { control.body.resolve(); control.finish.resolve(); control.controller.abort() }
    await Promise.all([...controls.values()].map(control => control.settled))
    await Promise.all(clients.map(client => client.close()))
    await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true })
  })
  ctx.provide('systemPrompt', { tools: () => () => {}, context: () => () => {}, getContextOrder: () => 0 })
  await ctx.plugin(SessionProjectionRegistry); await ctx.plugin(TokenMeter)
  if (withTools) {
    const tools = new ToolsService(ctx); tools.setExecutor(new NativeToolExecutor(ctx))
    const resolve = tools.resolve.bind(tools)
    tools.resolve = async options => {
      assert.deepEqual(options.modelSelection, selection)
      assert.equal(driver.getStore(), options.agent)
      const admitted = await resolve(options), originalDispose = admitted.dispose.bind(admitted)
      const record = { agent: options.agent, admitted, disposed: 0 }; sets.push(record)
      return { view: scope => admitted.view(scope), dispose: () => { record.disposed++; originalDispose() } }
    }
    tools.register({ name: 'team_task_list', description: 'lifecycle probe', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object', properties: {}, additionalProperties: false }, render: () => [{ type: 'text', text: 'owned result' }] },
      execute: async (_args, execution) => {
        const control = controls.get(String(execution.agent.id))
        assert.equal(execution.agent, control.agent); assert.ok(execution.signal instanceof AbortSignal); assert.equal(execution.signal.aborted, control.controller.signal.aborted)
        assert.equal(driver.getStore(), control.agent)
        control.entered.resolve()
        await control.body.promise
        execution.signal.throwIfAborted()
        control.executed++
        return {}
      } }, { when: async activation => {
        assert.equal(activation.agent, agents.get(String(activation.agent.id)))
        assert.deepEqual(activation.modelSelection, selection)
        return true
      } })
  }
  const settings = join(root, 'settings.json')
  await atomicWriteJson(settings, { dshRemoteMode: 'native', sharedTools: { team_task_list: true } })
  await ctx.plugin(pluginCtx => { new FederatedHarnessRuntime(pluginCtx, {
    handoffRoot: join(root, 'sessions'), remoteSettingsPath: settings,
    newConversationDefaults: { harness: 'dsh', mode: 'default' }, lightweightSessionReferences: false, maxHistoryMessages: 20,
  }) })
  const runtime = ctx.federatedHarness
  const close = runtime.closeSharedToolTurn.bind(runtime)
  runtime.closeSharedToolTurn = turn => {
    controls.get(String(turn.agent.id))?.closing.resolve()
    return close(turn)
  }
  runtime.register({ info: { id: 'codex', name: 'Controlled Codex', transport: 'managed-cli', capabilities: [] },
    async runTurn(request) {
      const control = controls.get(String(request.agent.id))
      assert.equal(driver.getStore(), control.agent)
      const directory = join(root, 'sessions', String(request.agent.id))
      // Read the actual manifest published by the entry, not a reconstructed admission.
      control.directory = directory
      control.manifest = JSON.parse(await readFile(join(directory, 'shared-tools.json'), 'utf8'))
      control.started.resolve()
      if (withTools) {
        const client = connect(['--handoff', directory, '--session', String(request.agent.id)])
        clients.push(client)
        control.response = client.rpc('tools/call', { name: 'dt_team_task_list', arguments: { owner: String(request.agent.id) } })
          .then(value => ({ value }), error => ({ error }))
      }
      await control.finish.promise
      if (control.mode === 'failure') throw new Error('controlled provider failure')
      request.signal.throwIfAborted()
      request.emit({ type: 'assistant', id: 'reply-' + control.turn, phase: 'final', content: [{ type: 'text', text: 'Done.' }] })
      return { status: 'completed', binding: { nativeSessionId: String(request.agent.id), cursor: control.turn, updatedAt: 'fixture' } }
    } })
  function agent(kind) {
    const id = SessionId(kind), session = Session.create(id, undefined, { version: SESSION_FORMAT_VERSION, id, createdAt: 1,
      cwd: root, isSeeded: false, delegationDepth: kind === 'member' ? 1 : 0,
      ...(kind === 'member' ? { parentSession: SessionId('root') } : {}) })
    const owner = testAgent(ctx, session); agents.set(kind, owner); return owner
  }
  async function start(kind, owner, turn, mode = 'success') {
    const control = { agent: owner, turn, mode, controller: new AbortController(), started: deferred(), entered: deferred(),
      body: deferred(), finish: deferred(), closing: deferred(), executed: 0 }
    controls.set(kind, control)
    owner.session.append('turn/start', { turn })
    if (kind === 'member') owner.session.append('step/start', { turn, step: 1 })
    const messages = [message('Run lifecycle probe')]
    const run = () => kind === 'root'
      ? testPreStep(ctx, ctx, 'agent/pre-step', { agent: owner, messages, modelSelection: selection,
        turn, step: 1, signal: control.controller.signal }, async () => ({ kind: 'enter', messages }))
      : runtime.runMemberTurn(owner, { schema: 'dsh.team-member.v1', allowSubagents: false, maxDepth: 1,
        member: { id: 'member', harness: 'codex', model: 'gpt-5.6-luna', name: 'Fixture', description: '', instructions: '' } },
      { ...selection, messages, signal: control.controller.signal }, () => {}, () => {})
    control.settled = driver.run(owner, run).then(value => ({ value }), error => ({ error }))
    await Promise.race([control.started.promise, control.settled.then(result => {
      if (result.error) throw result.error
      throw new Error('provider exited before entering the test barrier')
    })])
    control.bodyEntered = () => Promise.race([control.entered.promise, control.response.then(result => {
      if (result.error) throw result.error
      throw new Error('tool settled before its execution barrier: ' + JSON.stringify(result.value))
    })])
    return control
  }
  return { ctx, runtime, root, sets, agent, start }
}
export function registerLifecycleCases(test) {
  test('full root/member entries overlap across two turns without sharing admissions, signals or driver context', async t => {
    const f = await mount(t), root = f.agent('root'), member = f.agent('member'), ids = new Set()
    await f.runtime.select(root, 'codex', 'default')
    for (const turn of [1, 2]) {
      const a = await f.start('root', root, turn), b = await f.start('member', member, turn)
      await Promise.all([a.bodyEntered(), b.bodyEntered()])
      assert.equal(f.sets.length, turn * 2)
      assert.equal(f.sets.filter(set => set.disposed === 0).length, 2)
      for (const control of [a, b]) {
        assert.equal(control.manifest.sessionId, String(control.agent.id))
        assert.ok(!ids.has(control.manifest.turnId)); ids.add(control.manifest.turnId)
        assert.deepEqual(control.manifest.tools.map(tool => tool.dshTool), ['team_task_list'])
        control.body.resolve(); control.finish.resolve()
      }
      for (const control of [a, b]) {
        const result = await control.settled; if (result.error) throw result.error
        assert.equal((await control.response).value.result.isError, false)
        assert.equal(control.executed, 1)
        assert.equal(existsSync(join(control.directory, 'shared-tools.json')), false)
        control.agent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
      }
      assert.ok(f.sets.every(set => set.disposed === 1))
    }
  })
  for (const kind of ['root', 'member']) for (const mode of ['failure', 'abort']) {
    test(`full ${kind} ${mode} drains an accepted MCP execution before disposing admission`, async t => {
      const f = await mount(t), owner = f.agent(kind)
      if (kind === 'root') await f.runtime.select(owner, 'codex', 'default')
      const control = await f.start(kind, owner, 1, mode)
      await control.bodyEntered()
      let finished = false; void control.settled.then(() => { finished = true })
      if (mode === 'abort') control.controller.abort(new Error('controlled cancellation'))
      control.finish.resolve()
      await control.closing.promise
      assert.equal(finished, false); assert.equal(f.sets[0].disposed, 0)
      assert.equal(JSON.parse(readFileSync(join(control.directory, 'shared-tools.json'))).turnId, control.manifest.turnId)
      control.body.resolve()
      const result = await control.settled
      assert.ok(result.error || mode === 'abort')
      const response = await control.response; if (response.error) throw response.error
      assert.equal(response.value.result.isError, mode === 'abort')
      assert.equal(control.executed, mode === 'abort' ? 0 : 1)
      assert.equal(f.sets[0].disposed, 1)
      assert.equal(existsSync(join(control.directory, 'shared-tools.json')), false)
    })
  }
  test('full root/member entries run twice without the optional Tools service', async t => {
    const f = await mount(t, false), root = f.agent('root'), member = f.agent('member')
    await f.runtime.select(root, 'codex', 'default')
    for (const turn of [1, 2]) for (const [kind, owner] of [['root', root], ['member', member]]) {
      const control = await f.start(kind, owner, turn)
      assert.deepEqual(control.manifest.tools, []); control.finish.resolve()
      const result = await control.settled; if (result.error) throw result.error
      assert.equal(existsSync(join(control.directory, 'shared-tools.json')), false)
      owner.session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    assert.equal(f.sets.length, 0)
  })
}
