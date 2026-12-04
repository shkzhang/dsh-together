import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fixture, projectFile } from './runtime-fixture.mjs'
const root = dirname(fileURLToPath(import.meta.url))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
export function connect(args) {
  const child = spawn(process.execPath, [projectFile('mcp-server/federated-mcp.mjs'), ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
  let sequence = 0, buffer = '', errors = ''
  const pending = new Map()
  child.stdout.on('data', chunk => {
    buffer += chunk
    let at
    while ((at = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1)
      pending.get(message.id)?.(message); pending.delete(message.id)
    }
  })
  child.stderr.on('data', chunk => { errors += chunk })
  return { child, errors: () => errors,
    rpc(method, params = {}) {
      const id = ++sequence
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => { pending.delete(id); reject(new Error('MCP fixture timeout: ' + errors)) }, 5000)
        pending.set(id, result => { clearTimeout(timeout); resolve(result) })
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
    },
    async close() {
      child.stdin.end()
      if (child.exitCode === null) await new Promise(resolve => { const timeout = setTimeout(() => { child.kill(); resolve() }, 2000); child.once('exit', () => { clearTimeout(timeout); resolve() }) })
    } }
}
export async function waitRequest(directory) {
  const path = join(directory, 'dsh-tool-requests')
  for (let i = 0; i < 60; i++) {
    if (existsSync(path)) {
      const file = readdirSync(path).find(f => f.endsWith('.request.json'))
      if (file) return { path: join(path, file), data: JSON.parse(readFileSync(join(path, file))) }
    }
    await delay(20)
  }
  throw new Error('request was not written')
}

export function registerMcpCases(test) {
test('two live static clients with global pointer already B reject all four team tools before Host dispatch', async t => {
  const f = fixture(); t.after(() => f.dispose())
  const a = await f.harness.prepareSharedToolTurn(f.agent('a'), f.directory('a'), f.signal, f.selection)
  const b = await f.harness.prepareSharedToolTurn(f.agent('b'), f.directory('b'), f.signal, f.selection)
  const pointer = join(f.temporary, 'active-session.json')
  writeFileSync(pointer, JSON.stringify({ handoffDir: b.directory, sessionId: 'b' }))
  const ca = connect(['--sessions-root', f.temporary]), cb = connect(['--sessions-root', f.temporary])
  t.after(() => ca.close()); t.after(() => cb.close())
  assert.equal((await ca.rpc('initialize')).result.serverInfo.name, 'dsh-together')
  assert.equal((await cb.rpc('initialize')).result.serverInfo.name, 'dsh-together')
  const list = await ca.rpc('tools/list')
  assert.ok(!list.result.tools.some(x => /dsh_tool_team_task_(create|list|get|update)$/.test(x.name)))
  for (const task of ['create', 'list', 'get', 'update']) {
    const response = await ca.rpc('tools/call', { name: 'dsh_tool_team_task_' + task, arguments: {} })
    assert.equal(response.result.isError, true)
    assert.match(response.result.content[0].text, /session-bound/)
  }
  await f.harness.drainToolRequests()
  assert.equal(f.executions(), 0)
  assert.equal(existsSync(join(b.directory, 'dsh-tool-requests')), false)
  assert.equal(existsSync(join(a.directory, 'dsh-tool-requests')), false)
})

test('bound A remains A while global pointer is B; actual MCP envelope executes through native A admission', async t => {
  const f = fixture(); t.after(() => f.dispose())
  const a = await f.harness.prepareSharedToolTurn(f.agent('a'), f.directory('a'), f.signal, f.selection)
  const b = await f.harness.prepareSharedToolTurn(f.agent('b'), f.directory('b'), f.signal, f.selection)
  writeFileSync(join(f.temporary, 'active-session.json'), JSON.stringify({ handoffDir: b.directory, sessionId: 'b' }))
  const client = connect(['--handoff', a.directory, '--session', 'a']); t.after(() => client.close())
  assert.ok((await client.rpc('tools/list')).result.tools.some(x => x.name === 'dsh_tool_team_task_list'))
  const pending = client.rpc('tools/call', { name: 'dsh_tool_team_task_list', arguments: {} })
  const request = await waitRequest(a.directory)
  assert.equal(request.data.sessionId, 'a'); assert.equal(request.data.turnId, a.lease.turnId)
  assert.equal(request.data.source, 'session-bound')
  await f.harness.drainToolRequests(); await Promise.allSettled([...a.lease.pending])
  assert.equal((await pending).result.isError, false)
  assert.equal(f.executions(), 1)
  assert.equal(existsSync(join(b.directory, 'dsh-tool-requests')), false)
})

test('static non-team call fixes directory/session/turn once and does not switch response directory while waiting', async t => {
  const f = fixture(); t.after(() => f.dispose())
  const a = await f.harness.prepareSharedToolTurn(f.agent('a'), f.directory('a'), f.signal, f.selection)
  const b = await f.harness.prepareSharedToolTurn(f.agent('b'), f.directory('b'), f.signal, f.selection)
  const pointer = join(f.temporary, 'active-session.json')
  writeFileSync(pointer, JSON.stringify({ handoffDir: a.directory, sessionId: 'a' }))
  const client = connect(['--sessions-root', f.temporary]); t.after(() => client.close())
  const pending = client.rpc('tools/call', { name: 'dsh_skill_read', arguments: { name: 'probe' } })
  const request = await waitRequest(a.directory)
  assert.equal(request.data.sessionId, 'a'); assert.equal(request.data.turnId, a.lease.turnId)
  assert.equal(request.data.source, 'static')
  writeFileSync(pointer, JSON.stringify({ handoffDir: b.directory, sessionId: 'b' }))
  writeFileSync(request.path.replace('.request.json', '.response.json'), JSON.stringify({ ok: true, text: 'A response only' }))
  assert.equal((await pending).result.content[0].text, 'A response only')
  assert.equal(existsSync(join(b.directory, 'dsh-tool-requests')), false)
})

test('actual static MCP envelope cannot admit non-Team when tools while unconditional tools still execute', async t => {
  const f = fixture(); t.after(() => f.dispose())
  let conditional = 0, unconditional = 0
  function probe(name, execute, options) {
    f.tools.register({ name, description: 'actual static envelope probe',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object', properties: {}, additionalProperties: false },
        render: () => [{ type: 'text', text: 'native ordinary success' }] }, execute }, options)
  }
  probe('other', async () => { conditional++; return {} }, { when: async () => true })
  probe('present', async () => { unconditional++; return {} })
  const a = await f.harness.prepareSharedToolTurn(f.agent('a'), f.directory('a'), f.signal, f.selection)
  writeFileSync(join(f.temporary, 'active-session.json'), JSON.stringify({ handoffDir: a.directory, sessionId: 'a' }))
  const client = connect(['--sessions-root', f.temporary]); t.after(() => client.close())
  for (const name of ['other', 'present']) {
    const pending = client.rpc('tools/call', { name: 'dsh_tool_' + name, arguments: {} })
    const request = await waitRequest(a.directory)
    assert.equal(request.data.source, 'static')
    await f.harness.drainToolRequests(); await Promise.allSettled([...a.lease.pending])
    const response = await pending
    assert.equal(response.result.isError, name === 'other')
    if (name === 'other') assert.match(response.result.content[0].text, /unknown tool/i)
  }
  assert.equal(conditional, 0); assert.equal(unconditional, 1)
})

}
