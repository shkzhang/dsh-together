import assert from 'node:assert/strict'
import { join } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { fixture } from './runtime-fixture.mjs'
import { nativeModule } from './native-sdk.mjs'
import { readyClient, waitRequest } from './mcp-cases.mjs'
import { AutoApproveReviewer, AutoApproveSettingsStore } from '../../src/auto-approve.ts'

const { ApprovalService } = await nativeModule('@deepseek-ai/dsh-user-approval')
const { SessionProjectionRegistry } = await nativeModule('@deepseek-ai/dsh-session-projection')
const { Session, SessionId, SESSION_FORMAT_VERSION } = await nativeModule('@deepseek-ai/dsh-session')

export function registerApprovalCases(test) {
  for (const outcome of ['allowed-once', 'rejected', 'cancelled', 'no-answerer', 'no-service', 'throwing-answerer', 'signal-abort', 'model-allow', 'model-deny', 'model-timeout']) {
    test(`actual MCP/native approval chain: ${outcome}`, async t => {
      const f = fixture(); t.after(() => f.dispose())
      await f.ctx.plugin(SessionProjectionRegistry)
      if (outcome !== 'no-service') await f.ctx.plugin(ApprovalService, { policy: 'ask' })
      const id = SessionId('approval-' + outcome)
      const session = Session.create(id, undefined, { version: SESSION_FORMAT_VERSION, id, createdAt: 1,
        cwd: f.temporary, isSeeded: false, delegationDepth: 0 })
      session.append('turn/start', { turn: 1 })
      session.append('step/start', { turn: 1, step: 1 })
      const owner = { id, session, ctx: f.ctx }
      const controller = new AbortController(), driver = new AsyncLocalStorage()
      const turn = await driver.run(id, () => f.harness.prepareSharedToolTurn(owner, f.directory(id), controller.signal, f.selection))
      const action = { command: 'pwd', cwd: f.temporary, path: 'report.txt' }
      const asks = [], gates = [], questions = []
      f.ctx.on('tools/pre-execute', async exec => {
        gates.push(exec)
        assert.equal(exec.agent, owner); assert.deepEqual(exec.arguments, action)
        assert.equal(exec.toolSet, turn.lease.admission); assert.ok(exec.signal instanceof AbortSignal); assert.equal(exec.signal.aborted, controller.signal.aborted)
        return { kind: 'ask', reason: 'approval regression probe' }
      })
      let reviewer, release, entered
      const asked = new Promise(resolve => { entered = resolve })
      const held = new Promise(resolve => { release = resolve })
      t.after(() => release())
      if (outcome.startsWith('model-')) {
        f.ctx.provide('llm', { async *stream(options) {
          questions.push(options.messages.flatMap(m => m.content).filter(b => b.type === 'text').map(b => b.text).join('\n'))
          if (outcome === 'model-timeout') {
            await new Promise(resolve => { if (options.signal.aborted) resolve(); else options.signal.addEventListener('abort', resolve, { once: true }) })
            return
          }
          yield { type: 'text-delta', index: 0, text: JSON.stringify({ decision: outcome === 'model-allow' ? 'allow' : 'deny', risk: 'low', reason: 'fixture review' }) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        } })
        const store = new AutoApproveSettingsStore(join(f.temporary, 'review.json'))
        await store.save({ enabled: true, provider: 'deepseek', model: 'deepseek-v4.1-flash',
          allowedDshTools: [], allowList: [], denyList: [], onError: 'deny', timeoutMs: 20 })
        reviewer = new AutoApproveReviewer(f.ctx, store, {
          autoApprovePresets: ['auto-approve'], permissionDefaults: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
          presets: () => ({ current: () => 'auto-approve' }),
        })
      }
      if (!['no-answerer', 'no-service'].includes(outcome)) f.ctx.on('approval/request', async req => {
        asks.push(req)
        assert.equal(req.agent, owner); assert.ok(req.signal instanceof AbortSignal); assert.equal(req.signal.aborted, controller.signal.aborted)
        assert.equal(driver.getStore(), id)
        entered()
        if (outcome === 'signal-abort') { await held; return 'allowed-once' }
        if (outcome === 'throwing-answerer') throw new Error('unavailable fixture answerer')
        if (reviewer) {
          const verdict = await reviewer.authorize({ session, toolName: req.toolName, callId: req.callId,
            signal: req.signal, dshTool: true })
          return verdict.decision === 'allow' ? 'allowed-once' : 'rejected'
        }
        return outcome
      })
      const client = await readyClient(t, ['--handoff', turn.directory, '--session', id])
      const response = client.rpc('tools/call', { name: 'dt_team_task_list', arguments: action })
        .then(value => ({ value }), error => ({ error }))
      const request = await waitRequest(turn.directory)
      const callId = 'dsh-shared-' + request.data.id
      await f.harness.drainToolRequests()
      if (outcome === 'signal-abort') { await asked; controller.abort(); release() }
      const settled = await response
      if (settled.error) throw settled.error
      const result = settled.value
      const allowed = outcome === 'allowed-once' || outcome === 'model-allow'
      assert.equal(result.result.isError, !allowed)
      assert.equal(f.executions(), allowed ? 1 : 0)
      assert.equal(gates.length, 1)
      const audit = session.snapshotEvents().filter(e => e.type.startsWith('approval/'))
      assert.equal(audit.length, outcome === 'no-service' ? 0 : 2)
      if (audit.length) {
        assert.equal(audit[0].type, 'approval/asked'); assert.equal(audit[0].data.callId, callId)
        assert.equal(audit[1].type, 'approval/decided'); assert.equal(audit[1].data.id, audit[0].data.id)
        assert.equal(audit[1].data.outcome, allowed ? 'allowed-once' : outcome === 'signal-abort' || outcome === 'cancelled' ? 'cancelled'
          : ['no-answerer', 'throwing-answerer'].includes(outcome) ? 'unavailable' : 'rejected')
      }
      if (asks.length) assert.equal(asks[0].callId, callId)
      if (reviewer) {
        assert.ok(questions.length > 0)
        assert.ok(questions.every(q => q.includes('Attempted action: ' + JSON.stringify(action))))
        assert.equal((await reviewer.list(id)).at(-1).action, JSON.stringify(action))
        if (outcome === 'model-timeout') assert.match((await reviewer.list(id)).at(-1).rationale, /timed out/i)
      }
      await f.harness.closeSharedToolTurn(turn)
    })
  }
}
