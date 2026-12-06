/** A real published pre-admission Tools service must not receive registry dispatch. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFileSync, writeFileSync } from 'node:fs'
import { fixture } from './runtime-fixture.mjs'
import { Context } from './native-sdk.mjs'
import { runAdmittedTurn } from '../../src/shared-tool-turn.ts'
export async function legacyToolsCase(t) {
  const root = resolve(process.env.TOGETHER_LEGACY_TOOLS_ROOT)
  assert.equal(JSON.parse(readFileSync(resolve(root, 'package.json'))).version, '0.2.0-rc.2')
  const { default: LegacyTools } = await import(/* @vite-ignore */ pathToFileURL(resolve(root, 'lib/index.js')).href)
  const f = fixture(); t.after(() => f.dispose())
  const ctx = new Context(); t.after(() => ctx.fiber.dispose())
  ctx.provide('systemPrompt', { tools: () => () => {} })
  new LegacyTools(ctx)
  const tools = ctx.get('tools')
  assert.equal(typeof tools.resolve, 'undefined')
  let dispatches = 0
  tools.execute = async () => { dispatches++; throw new Error('legacy registry execution must remain disabled') }
  f.setToolsService(tools)
  let providers = 0
  for (const kind of ['root', 'member']) {
    const owner = f.agent(kind)
    const turn = kind === 'root'
      ? await f.harness.rootAdmission({ agent: owner, signal: f.signal }, f.directory(kind), { selected: { mode: 'default' } }, 'codex')
      : await f.harness.memberAdmission(owner, f.directory(kind), f.signal, {})
    const manifest = JSON.parse(readFileSync(resolve(turn.directory, 'shared-tools.json')))
    assert.deepEqual(manifest.tools, [])
    await runAdmittedTurn(turn, async () => {
      providers++
      const input = resolve(turn.directory, 'legacy.request.json'), output = resolve(turn.directory, 'legacy.response.json')
      writeFileSync(input, JSON.stringify({ id: 'legacy', tool: 'team_task_list', arguments: {}, source: 'session-bound', sessionId: kind, turnId: turn.lease.turnId }))
      await turn.lease.track(() => f.harness.executeSharedToolRequest(kind, turn, input, output))
      assert.equal(JSON.parse(readFileSync(output)).ok, false)
    }, next => f.harness.closeSharedToolTurn(next))
  }
  assert.equal(providers, 2); assert.equal(dispatches, 0)
}
