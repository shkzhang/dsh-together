import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { fixture, methodText, source } from './runtime-fixture.mjs'
import { executeDshTool, resolveDshToolAdmission, dshToolCatalog } from '../../src/shared-tool-catalog.ts'
import { nativeToolSelection, publishTurnManifest, invalidateTurnManifest, runAdmittedTurn, sharedPlanExitNote } from '../../src/shared-tool-turn.ts'
const tick = () => new Promise(resolve => setImmediate(resolve))
async function setup(t, options) { const f = fixture(options); t.after(() => f.dispose()); return f }
const manifest = turn => JSON.parse(readFileSync(join(turn.directory, 'shared-tools.json'), 'utf8'))
function registerProbe(f, name, body, options) {
  return f.tools.register({ name, description: 'bounded native pipeline regression probe',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object', properties: {}, additionalProperties: false },
      render: () => [{ type: 'text', text: 'probe success' }] }, execute: body }, options)
}
async function request(f, turn, data, name = 'request') {
  const p = join(turn.directory, name + '.request.json'), out = join(turn.directory, name + '.response.json')
  writeFileSync(p, JSON.stringify({ id: name, tool: 'team_task_list', source: 'session-bound', arguments: {}, ...data }))
  await turn.lease.track(() => f.harness.executeSharedToolRequest(turn.lease.sessionId, turn, p, out))
  return JSON.parse(readFileSync(out, 'utf8'))
}

export function registerNativeCases(test) {
test('optional Tools absent keeps ordinary root/member provider work alive with an empty registry catalog', async t => {
  const f = await setup(t)
  f.setToolsService(undefined)
  let providerRuns = 0
  const root = await f.harness.rootAdmission({ agent: f.agent('root'), signal: f.signal },
    f.directory('root'), { selected: { mode: 'plan' } }, 'codex')
  const member = await f.harness.memberAdmission(f.agent('member'), f.directory('member'), f.signal, {})
  for (const turn of [root, member]) {
    assert.equal(turn.lease.admission, undefined)
    assert.deepEqual(manifest(turn).tools, [])
    assert.equal(sharedPlanExitNote('plan', 'codex', turn.lease), '')
    assert.equal(await runAdmittedTurn(turn, async () => { providerRuns++; return 'ordinary provider result' },
      next => f.harness.closeSharedToolTurn(next)), 'ordinary provider result')
  }
  assert.equal(providerRuns, 2); assert.equal(f.harness.turnAgents.size, 0)
})

test('present but malformed/broken resolve fails closed without provider work or legacy execution', async t => {
  const f = await setup(t)
  let executed = 0, providerRuns = 0
  for (const resolve of [null, async () => { throw new Error('broken condition admission') }]) {
    f.setToolsService({ schemas: () => [], execute: async () => { executed++; return { results: [] } },
      ...(resolve === undefined ? {} : { resolve }) })
    await assert.rejects((async () => {
      const turn = await f.harness.rootAdmission({ agent: f.agent('a'), signal: f.signal, modelSelection: f.selection },
        f.directory('a'), { selected: { mode: 'default' } }, 'codex')
      await runAdmittedTurn(turn, async () => { providerRuns++ }, next => f.harness.closeSharedToolTurn(next))
    })(), /invalid DSH|broken condition/)
    assert.equal(f.harness.turnAgents.size, 0)
  }
  assert.equal(providerRuns, 0); assert.equal(executed, 0)
})

test('Tools appearing after an absent admission cannot publish or execute any registry-backed request in that turn', async t => {
  const f = await setup(t)
  let executions = 0
  registerProbe(f, 'present', async () => { executions++; return {} })
  const execute = f.tools.execute.bind(f.tools)
  let dispatches = 0
  f.tools.execute = async (...args) => { dispatches++; return execute(...args) }
  f.setToolsService(undefined)
  const turn = await f.harness.prepareSharedToolTurn(f.agent('a'), f.directory('a'), f.signal, undefined)
  f.setToolsService(f.tools)
  await f.harness.writeSharedToolsManifest(turn.directory, { harness: 'codex' }, turn.agent, turn.lease)
  assert.deepEqual(manifest(turn).tools, [])
  for (const [index, tool] of ['present', 'team_task_list', 'dsh_goal_update', 'dsh_job_run', 'dsh_job_output', 'dsh_job_kill'].entries()) {
    const response = await request(f, turn, { sessionId: 'a', turnId: turn.lease.turnId, tool,
      source: index % 2 ? 'static' : 'session-bound' }, 'late-service-' + index)
    assert.equal(response.ok, false); assert.match(response.error, /unavailable when.*turn started/)
  }
  assert.equal(dispatches, 0); assert.equal(executions, 0); assert.equal(f.executions(), 0)
  assert.deepEqual(f.special, [])
  await f.harness.closeSharedToolTurn(turn)
  const next = await f.harness.prepareSharedToolTurn(f.agent('a'), f.directory('a'), f.signal, f.selection)
  assert.equal((await request(f, next, { sessionId: 'a', turnId: next.lease.turnId, tool: 'present' }, 'next-turn')).ok, true)
  assert.equal(dispatches, 1); assert.equal(executions, 1)
})

test('real current Tools reproduces old unknown; admitted bridge lists and executes successfully', async t => {
  const f = await setup(t), agent = f.agent('a'), lookup = { get: () => f.tools }
  const old = await executeDshTool(lookup, { name: 'team_task_list', arguments: {}, agent, signal: f.signal, callId: 'old' })
  assert.equal(old.ok, false); assert.match(old.text, /unknown tool/)
  const turn = await f.harness.prepareSharedToolTurn(agent, f.directory('a'), f.signal, f.selection)
  assert.equal(manifest(turn).tools[0].dshTool, 'team_task_list')
  const fresh = await request(f, turn, { sessionId: 'a', turnId: turn.lease.turnId })
  assert.equal(fresh.ok, true); assert.equal(f.executions(), 1)
})

test('native condition disabled removes listing and execution; no fallback', async t => {
  const f = await setup(t); f.setGate(async () => false)
  const turn = await f.harness.prepareSharedToolTurn(f.agent('a'), f.directory('a'), f.signal, f.selection)
  assert.deepEqual(manifest(turn).tools, [])
  assert.equal((await request(f, turn, { sessionId: 'a', turnId: turn.lease.turnId })).ok, false)
  assert.equal(f.executions(), 0)
})

test('static ordinary dispatch keeps non-Team when denied and unconditional tool allowed; bound dispatch uses admission', async t => {
  const f = await setup(t)
  let conditional = 0, unconditional = 0
  registerProbe(f, 'other', async () => { conditional++; return {} }, { when: async () => true })
  registerProbe(f, 'present', async () => { unconditional++; return {} })
  const turn = await f.harness.prepareSharedToolTurn(f.agent('a'), f.directory('a'), f.signal, f.selection)
  assert.ok(manifest(turn).tools.some(tool => tool.dshTool === 'other'))
  const identity = { sessionId: 'a', turnId: turn.lease.turnId }
  const refused = await request(f, turn, { ...identity, source: 'static', tool: 'other' }, 'static-when')
  assert.equal(refused.ok, false); assert.match(refused.text, /unknown tool/i)
  assert.equal(conditional, 0)
  assert.equal((await request(f, turn, { ...identity, source: 'static', tool: 'present' }, 'static-plain')).ok, true)
  assert.equal(unconditional, 1)
  assert.equal((await request(f, turn, { ...identity, source: 'session-bound', tool: 'other' }, 'bound-when')).ok, true)
  assert.equal(conditional, 1)
  const unknown = await request(f, turn, { ...identity, source: undefined, tool: 'present' }, 'unknown-source')
  assert.equal(unknown.ok, false); assert.match(unknown.error, /connection source/)
  assert.equal(unconditional, 1)
})

test('current native guard still refuses admitted bridge calls before the real tool body', async t => {
  const f = await setup(t), owner = f.agent('a')
  const turn = await f.harness.prepareSharedToolTurn(owner, f.directory('a'), f.signal, f.selection)
  let guarded = 0
  const lift = f.tools.guard(exec => {
    assert.equal(exec.agent, owner); assert.ok(exec.signal instanceof AbortSignal); assert.equal(exec.signal.aborted, f.signal.aborted)
    guarded++
    return 'v4 native guard denial'
  })
  const identity = { sessionId: 'a', turnId: turn.lease.turnId }
  const denied = await request(f, turn, identity, 'guarded')
  assert.equal(denied.ok, false); assert.match(denied.text, /v4 native guard denial/)
  assert.equal(guarded, 1); assert.equal(f.executions(), 0)
  lift()
  assert.equal((await request(f, turn, identity, 'unguarded')).ok, true)
  assert.equal(guarded, 1); assert.equal(f.executions(), 1)
})

test('condition uses captured native route and effort, never the external member route', async t => {
  const f = await setup(t), seen = []
  const external = { provider: 'external-provider', model: 'external-model', reasoningEffort: 'ultra' }
  f.setGate(async activation => { seen.push(activation.modelSelection); return activation.modelSelection.provider === 'native-provider' })
  const turn = await f.harness.prepareSharedToolTurn(f.agent('a'), f.directory('a'), f.signal, f.selection)
  assert.deepEqual(seen[0], f.selection); assert.notDeepEqual(seen[0], external)
  await f.harness.closeSharedToolTurn(turn)
  const noEffort = { provider: 'native-provider', model: 'native-model' }
  await f.harness.prepareSharedToolTurn(f.agent('a'), f.directory('a'), f.signal, noEffort)
  assert.deepEqual(seen[1], noEffort); assert.equal(Object.hasOwn(seen[1], 'reasoningEffort'), false)
  assert.deepEqual(nativeToolSelection(noEffort), noEffort)
  assert.match(methodText('preStep'), /payload\.modelSelection/)
  assert.match(methodText('runMemberTurn'), /prepareSharedToolTurn\(agent, directory, signal, options\)/)
})

test('condition exception/abort/malformed API or missing selection fail closed and release reservation', async t => {
  const f = await setup(t)
  f.setGate(async () => { throw new Error('condition failed') })
  await assert.rejects(f.harness.prepareSharedToolTurn(f.agent('a'), f.directory('a'), f.signal, f.selection), /activat|condition/i)
  assert.equal(f.harness.turnAgents.size, 0)
  const controller = new AbortController(); controller.abort()
  await assert.rejects(f.harness.prepareSharedToolTurn(f.agent('a'), f.directory('a'), controller.signal, f.selection), /abort/i)
  await assert.rejects(resolveDshToolAdmission({ get: () => ({ resolve: null }) }, {}, f.selection, f.signal), /invalid DSH/)
  await assert.rejects(resolveDshToolAdmission({ get: () => f.tools }, {}, undefined, f.signal), /captured native/)
})

test('schema error terminates and disposes; never fabricates plan exit', async t => {
  const f = await setup(t), raw = f.tools.schemas.bind(f.tools)
  const resolve = f.tools.resolve.bind(f.tools), owner = f.agent('a')
  let captured, disposed = 0
  f.tools.resolve = async context => {
    captured = await resolve(context)
    assert.equal(captured.view(owner).size, 1)
    return { view: captured.view, dispose() { disposed++; captured.dispose() } }
  }
  f.tools.schemas = () => { throw new Error('schemas failed') }
  await assert.rejects(f.harness.prepareSharedToolTurn(owner, f.directory('a'), f.signal, f.selection), /schemas failed/)
  assert.equal(f.harness.turnAgents.size, 0)
  assert.equal(captured.view(owner).size, 0)
  assert.equal(disposed, 1)
  f.tools.schemas = raw
  f.tools.resolve = resolve
  const turn = await f.harness.prepareSharedToolTurn(f.agent('a'), f.directory('a'), f.signal, f.selection, { harness: 'codex' })
  assert.ok(!manifest(turn).tools.some(x => x.dshTool === 'exit_plan_mode'))
  assert.equal(sharedPlanExitNote('plan', 'codex', turn.lease), '')
})

test('publication failure disposes actual native admission and preserves another manifest', async t => {
  const f = await setup(t)
  const directory = f.directory('a'); mkdirSync(directory)
  const previous = { sessionId: 'a', turnId: 'other-live-turn', tools: [] }
  writeFileSync(join(directory, 'shared-tools.json'), JSON.stringify(previous))
  const real = f.harness.writeSharedToolsManifest
  let admission, owner, disposed = 0
  f.harness.writeSharedToolsManifest = async (_d, _p, agent, lease) => {
    admission = lease.admission; owner = agent
    assert.equal(admission.view(owner).size, 1)
    lease.admission = { view: admission.view, dispose() { disposed++; admission.dispose() } }
    throw new Error('publish failed')
  }
  await assert.rejects(f.harness.prepareSharedToolTurn(f.agent('a'), directory, f.signal, f.selection), /publish failed/)
  assert.equal(admission.view(owner).size, 0)
  assert.equal(disposed, 1)
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'shared-tools.json'))), previous)
  f.harness.writeSharedToolsManifest = real
})

test('Codex plan hint requires an actually published and admitted exit tool in this turn', async t => {
  const f = await setup(t), owner = f.agent('a')
  let enabled = false
  registerProbe(f, 'exit_plan_mode', async () => ({}), { when: async () => enabled })
  const missing = await f.harness.prepareSharedToolTurn(owner, f.directory('a'), f.signal, f.selection, { harness: 'codex' })
  assert.equal(sharedPlanExitNote('plan', 'codex', missing.lease), '')
  await f.harness.closeSharedToolTurn(missing)
  enabled = true
  const published = await f.harness.prepareSharedToolTurn(owner, f.directory('a'), f.signal, f.selection, { harness: 'codex' })
  assert.ok(manifest(published).tools.some(tool => tool.dshTool === 'exit_plan_mode'))
  assert.match(sharedPlanExitNote('plan', 'codex', published.lease), /dt_exit_plan_mode/)
  assert.equal(sharedPlanExitNote('default', 'codex', published.lease), '')
  assert.equal(sharedPlanExitNote('plan', 'claude', published.lease), '')
  assert.match(methodText('preStep'), /sharedPlanExitNote\(state\.selected\.mode, harness, toolTurn\.lease\)/)
})

for (const outcome of ['normal close', 'signal abort']) {
  test(`accepted request paused during readFile survives ${outcome} only when not aborted`, async t => {
    let release, seen
    const paused = new Promise(resolve => { seen = resolve })
    const barrier = new Promise(resolve => { release = resolve })
    const f = await setup(t, { readFile: async (...args) => {
      const data = await readFile(...args)
      if (String(args[0]).replaceAll('\\', '/').endsWith('/accepted.request.json')) { seen(); await barrier }
      return data
    } })
    const owner = f.agent('a'), controller = new AbortController()
    let raw, disposed = 0
    const resolve = f.tools.resolve.bind(f.tools)
    f.tools.resolve = async context => {
      raw = await resolve(context)
      return { view: raw.view, dispose() { disposed++; raw.dispose() } }
    }
    const turn = await f.harness.prepareSharedToolTurn(owner, f.directory('a'), controller.signal, f.selection)
    const work = request(f, turn, { sessionId: 'a', turnId: turn.lease.turnId }, 'accepted')
    await paused // Production has read the file; its awaited readFile has not returned for assertion.
    if (outcome === 'signal abort') controller.abort()
    const closing = f.harness.closeSharedToolTurn(turn)
    assert.equal(turn.lease.accepting, false)
    assert.equal(disposed, 0); assert.equal(raw.view(owner).size, 1)
    await assert.rejects(turn.lease.track(async () => { throw new Error('must not start') }), /ended/)
    release()
    const result = await work
    await closing; await f.harness.closeSharedToolTurn(turn)
    assert.equal(result.ok, outcome === 'normal close')
    assert.equal(f.executions(), outcome === 'normal close' ? 1 : 0)
    if (outcome === 'signal abort') assert.match(result.error, /abort/i)
    assert.equal(disposed, 1); assert.equal(raw.view(owner).size, 0)
    assert.equal(f.harness.turnAgents.size, 0)
  })
}

test('cleanup waits accepted native execution, then disposes once', async t => {
  const f = await setup(t), agent = f.agent('a')
  let finish, started
  const began = new Promise(resolve => { started = resolve })
  f.setBody(async () => { started(); await new Promise(resolve => { finish = resolve }); return {} })
  let raw, disposed = 0
  const resolve = f.tools.resolve.bind(f.tools)
  f.tools.resolve = async context => {
    raw = await resolve(context)
    return { view: raw.view, dispose() { disposed++; raw.dispose() } }
  }
  const turn = await f.harness.prepareSharedToolTurn(agent, f.directory('a'), f.signal, f.selection)
  const work = request(f, turn, { sessionId: 'a', turnId: turn.lease.turnId })
  await began
  const close = f.harness.closeSharedToolTurn(turn)
  await tick(); assert.equal(disposed, 0); assert.equal(raw.view(agent).size, 1)
  await assert.rejects(turn.lease.track(async () => {}), /ended/)
  finish(); await work; await close; await f.harness.closeSharedToolTurn(turn)
  assert.equal(disposed, 1); assert.equal(raw.view(agent).size, 0); assert.equal(f.harness.turnAgents.size, 0)
  assert.match(methodText('preStep'), /runAdmittedTurn<SharedToolTurn, PreStepDecision>/)
  assert.match(methodText('runMemberTurn'), /runAdmittedTurn<SharedToolTurn, MemberTurnResult>/)
})

test('production root/member provider finally helper releases on success, failure and abort', async t => {
  const f = await setup(t)
  for (const outcome of ['success', 'provider failure', 'abort']) {
    const agent = f.agent(outcome), controller = new AbortController()
    const turn = await f.harness.prepareSharedToolTurn(agent, f.directory(outcome), controller.signal, f.selection)
    const result = runAdmittedTurn(turn, async () => {
      if (outcome === 'provider failure') throw new Error('provider failed')
      if (outcome === 'abort') { controller.abort(); controller.signal.throwIfAborted() }
      return 'completed'
    }, t => f.harness.closeSharedToolTurn(t))
    if (outcome === 'success') assert.equal(await result, 'completed')
    else await assert.rejects(result)
    assert.equal(turn.lease.admission.view(agent).size, 0)
    assert.equal(f.harness.turnAgents.has(outcome), false)
  }
})

test('sessions and toolSets are isolated; disposed or foreign sets admit nothing', async t => {
  const f = await setup(t), a = f.agent('a'), b = f.agent('b')
  const ta = await f.harness.prepareSharedToolTurn(a, f.directory('a'), f.signal, f.selection)
  const tb = await f.harness.prepareSharedToolTurn(b, f.directory('b'), f.signal, f.selection)
  assert.equal(f.tools.schemas(b, ta.lease.admission).length, 0)
  await f.harness.closeSharedToolTurn(ta)
  assert.equal(f.tools.schemas(a, ta.lease.admission).length, 0)
  assert.equal(f.tools.schemas(b, tb.lease.admission).length, 1)
  assert.equal((await request(f, tb, { sessionId: 'b', turnId: tb.lease.turnId })).ok, true)
})

test('poller dispatch keeps originating driver, Agent and signal instead of the poller caller', async t => {
  const f = await setup(t), storage = new AsyncLocalStorage(), agent = f.agent('a')
  const originController = new AbortController()
  const turn = await storage.run('origin-A', () => f.harness.prepareSharedToolTurn(agent, f.directory('a'), originController.signal, f.selection))
  const seen = []
  f.setBody(async (_args, exec) => {
    const beforeAbort = exec.signal.aborted
    originController.abort()
    seen.push([storage.getStore(), exec.agent === agent, exec.signal instanceof AbortSignal && !beforeAbort && exec.signal.aborted])
    return {}
  })
  const dir = join(turn.directory, 'dsh-tool-requests'); mkdirSync(dir)
  writeFileSync(join(dir, 'driver.request.json'), JSON.stringify({ id: 'driver', tool: 'team_task_list', source: 'session-bound', sessionId: 'a', turnId: turn.lease.turnId }))
  await storage.run('unrelated-B', () => f.harness.drainToolRequests())
  await Promise.allSettled([...turn.lease.pending])
  assert.deepEqual(seen, [['origin-A', true, true]])
})

test('old A file and late A after same-session B starts execute zero calls in every branch', async t => {
  const f = await setup(t), agent = f.agent('same')
  const a = await f.harness.prepareSharedToolTurn(agent, f.directory('same'), f.signal, f.selection)
  const captured = { sessionId: 'same', turnId: a.lease.turnId }
  const requests = join(a.directory, 'dsh-tool-requests'); mkdirSync(requests)
  writeFileSync(join(requests, 'queued.request.json'), JSON.stringify({ id: 'queued', tool: 'team_task_list', ...captured }))
  await f.harness.closeSharedToolTurn(a)
  const b = await f.harness.prepareSharedToolTurn(agent, f.directory('same'), f.signal, f.selection)
  await f.harness.drainToolRequests(); await tick(); await Promise.allSettled([...b.lease.pending])
  assert.equal(JSON.parse(readFileSync(join(requests, 'queued.response.json'))).ok, false)
  for (const [i, tool] of ['team_task_list', 'dsh_open_file', 'dsh_goal_update', 'dsh_skill_read', 'dsh_job_run'].entries()) {
    assert.equal((await request(f, b, { ...captured, tool }, 'late' + i)).ok, false)
  }
  assert.equal((await request(f, b, {}, 'missing')).ok, false)
  assert.equal(f.executions(), 0); assert.deepEqual(f.special, [])
  invalidateTurnManifest(b.directory, a.lease.turnId)
  assert.equal(manifest(b).turnId, b.lease.turnId)
})

}

export function registerCompatibilityCases(test) {
  test('legacy registry without resolve degrades root/member turns without unadmitted execution', async t => {
    const f = await setup(t)
    let dispatched = 0, providers = 0
    const legacy = { schemas: () => [{ name: 'present' }], execute: async () => { dispatched++; return { results: [] } } }
    f.setToolsService(legacy)
    for (const [index, entry] of ['root', 'member'].entries()) {
      const agent = f.agent(entry)
      const turn = entry === 'root'
        ? await f.harness.rootAdmission({ agent, signal: f.signal }, f.directory(entry), { selected: { mode: 'default' } }, 'codex')
        : await f.harness.memberAdmission(agent, f.directory(entry), f.signal, {})
      assert.equal(turn.lease.admission, undefined)
      assert.deepEqual(manifest(turn).tools, [])
      const denied = await request(f, turn, { sessionId: entry, turnId: turn.lease.turnId, tool: 'present' }, 'legacy-' + index)
      assert.equal(denied.ok, false)
      await runAdmittedTurn(turn, async () => { providers++ }, next => f.harness.closeSharedToolTurn(next))
    }
    assert.equal(providers, 2); assert.equal(dispatched, 0)
  })
  test('registry replacement or removal cannot reuse admission for ordinary tools or goal/job proxies', async t => {
    const f = await setup(t), owner = f.agent('owner')
    const turn = await f.harness.prepareSharedToolTurn(owner, f.directory('owner'), f.signal, f.selection)
    let dispatched = 0
    for (const service of [undefined, { resolve: f.tools.resolve.bind(f.tools), execute: async () => { dispatched++; return { results: [] } } }]) {
      f.setToolsService(service)
      for (const [index, tool] of ['team_task_list', 'dsh_goal_update', 'dsh_job_output'].entries()) {
        const result = await request(f, turn, { sessionId: 'owner', turnId: turn.lease.turnId, tool }, 'replaced-' + index)
        assert.equal(result.ok, false); assert.match(result.error, /service changed/)
      }
    }
    assert.equal(dispatched, 0); assert.equal(f.executions(), 0); assert.deepEqual(f.special, [])
  })
}
