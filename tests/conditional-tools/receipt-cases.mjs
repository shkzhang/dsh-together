import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, receipts, sourcePaths, repositoryRoot } from './runtime-fixture.mjs'
import { connect, waitRequest } from './mcp-cases.mjs'

export function registerReceiptCases(test) {
  test('production root/member admission callsites resolve their different native selections once; external effort never fills gaps', async t => {
    const f = fixture(); t.after(() => f.dispose())
    const seen = []
    f.setGate(async input => { seen.push([input.agent, input.modelSelection]); return true })
    const root = f.agent('root', 7), member = f.agent('member', 19)
    const rootSelection = { provider: 'root-native', model: 'root-model', reasoningEffort: 'low' }
    const memberSelection = { provider: 'member-native', model: 'member-model', reasoningEffort: 'high' }
    const a = await f.harness.rootAdmission({ agent: root, signal: f.signal, modelSelection: rootSelection },
      f.directory('root'), { selected: { mode: 'default' } }, 'codex')
    const b = await f.harness.memberAdmission(member, f.directory('member'), f.signal,
      { ...memberSelection, snapshot: { member: { model: 'external-model', effort: 'ultra' } } })
    assert.deepEqual(seen, [[root, rootSelection], [member, memberSelection]])
    assert.notEqual(a.lease.turnId, b.lease.turnId)
    await f.harness.closeSharedToolTurn(b)
    const noEffort = { provider: 'member-native', model: 'member-model', snapshot: { member: { effort: 'ultra' } } }
    await f.harness.memberAdmission(member, f.directory('member'), f.signal, noEffort)
    assert.deepEqual(seen[2][1], { provider: 'member-native', model: 'member-model' })
    assert.equal(Object.hasOwn(seen[2][1], 'reasoningEffort'), false)
    assert.equal(sourcePaths.length, 5)
    assert.ok(sourcePaths.every(path => path.startsWith(repositoryRoot + '/')))
  })

  for (const ok of [true, false]) {
    test(`v0.1.7 ${ok ? 'success' : 'failure'} content/meta survives native pipeline, actual MCP marker and cold receipt for root/member`, async t => {
      const f = fixture(); t.after(() => f.dispose())
      const attachment = { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 8, width: 2, height: 2 }
      const text = ok ? 'structured native output' : 'native wrapper refusal reason'
      const content = [{ type: 'text', text }, { type: 'image', attachment }]
      const meta = { kind: 'fixture-card', failed: !ok, sequence: 17 }
      f.tools.register({ name: 'other', description: 'conditional structured output',
        parameters: { type: 'object', properties: { request: { type: 'string' } }, required: ['request'] },
        output: { schema: { type: 'object', properties: {}, additionalProperties: false },
          render: () => content, presentationMeta: () => meta }, execute: async () => ({}) }, { when: async () => true })
      // A real native around-dispatch extension authors a failed structured result.
      // The current native pipeline validates/settles it; tools.execute is not replaced.
      if (!ok) f.ctx.on('tools/execute', async (exec, next) => exec.name === 'other'
        ? { isError: true, error: { message: text }, content, meta } : next())
      const owners = [f.agent('root', 7), f.agent('member', 19)]
      const turns = []
      for (const owner of owners) {
        const turn = await f.harness.prepareSharedToolTurn(owner, f.directory(owner.id), f.signal,
          { provider: owner.id + '-native', model: owner.id + '-model', reasoningEffort: owner.id === 'root' ? 'low' : 'high' })
        turns.push(turn)
      }
      const returned = []
      for (const [i, turn] of turns.entries()) {
        const client = connect(['--handoff', turn.directory, '--session', owners[i].id]); t.after(() => client.close())
        const args = { request: owners[i].id }
        const pending = client.rpc('tools/call', { name: 'dsh_tool_other', arguments: args })
        const envelope = await waitRequest(turn.directory)
        assert.equal(envelope.data.sessionId, owners[i].id)
        assert.equal(envelope.data.source, 'session-bound')
        await f.harness.drainToolRequests(); await Promise.allSettled([...turn.lease.pending])
        const response = (await pending).result
        assert.equal(response.isError, !ok)
        const markerText = response.content[0].text
        assert.ok(markerText.includes(text)); assert.match(markerText, /\[dsh-shared-result:[0-9a-f-]{36}\]/)
        if (!ok) assert.ok(markerText.startsWith('DSH tool failed: '))
        const reader = new receipts.SharedToolReceipts(turn.directory, owners[i].id, owners[i].events[0].data.turn)
        const receipt = reader.take('cold-owner:' + owners[i].id, JSON.stringify(response.content))[0]
        assert.ok(receipt)
        assert.deepEqual(receipt.result, { ok, text, content, meta })
        assert.equal(receipt.sessionId, owners[i].id)
        assert.equal(receipt.turn, i === 0 ? 7 : 19)
        assert.deepEqual(JSON.parse(receipt.arguments), args)
        returned.push({ markerText, receipt })
      }
      // Close native admissions and discard the first receipt readers: cold reads use disk only.
      for (const turn of turns) await f.harness.closeSharedToolTurn(turn)
      for (const [i, turn] of turns.entries()) {
        const owner = owners[i], other = owners[1 - i]
        const cold = new receipts.SharedToolReceipts(turn.directory, owner.id, owner.events[0].data.turn)
        assert.deepEqual(cold.take('cold-owner:' + owner.id, returned[i].markerText)[0], returned[i].receipt)
        assert.deepEqual(new receipts.SharedToolReceipts(turn.directory, other.id, owner.events[0].data.turn)
          .take('foreign', returned[i].markerText), [])
        assert.deepEqual(new receipts.SharedToolReceipts(turn.directory, owner.id, other.events[0].data.turn)
          .take('wrong-turn', returned[i].markerText), [])
        assert.deepEqual(cold.take('other-display-owner', returned[i].markerText), [])
        assert.deepEqual(cold.take('cold-owner:' + owner.id, returned[1 - i].markerText), [])
        const files = readdirSync(join(turn.directory, 'shared-tool-results')).filter(name => name.endsWith('.json'))
        assert.equal(files.length, 1)
        assert.deepEqual(JSON.parse(readFileSync(join(turn.directory, 'shared-tool-results', files[0]))).result,
          { ok, text, content, meta })
        // Replay through the real mapper, after the earlier collector has gone out of scope.
        const mapper = new receipts.SharedToolEventMapper('codex', new Set(['other']),
          new receipts.SharedToolReceipts(turn.directory, owner.id, owner.events[0].data.turn), 'cold-owner')
        mapper.accept({ type: 'tool-started', id: owner.id, name: 'mcp__dsh_federated__dsh_tool_other', arguments: { request: owner.id } })
        // Exact same durable owner (cold-owner:<session>) may replay its own claim.
        const replay = mapper.accept({ type: 'tool-completed', id: owner.id, output: returned[i].markerText, isError: !ok })
        assert.deepEqual(replay[0].content, content)
        assert.deepEqual(replay[0].presentationMeta, meta)
        assert.equal(replay[0].isError, !ok)
      }
    })
  }
}
