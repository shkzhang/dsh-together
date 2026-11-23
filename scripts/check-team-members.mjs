/** Run the built plugin against an isolated official runtime with scripted adapters only. */
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const runtimeRoot = process.argv[2]
assert(runtimeRoot, 'Usage: node scripts/check-team-members.mjs /path/to/official/dsh [--update]')
const official = createRequire(join(resolve(runtimeRoot), 'package.json'))
let resolving = false
registerHooks({ resolve(specifier, context, next) {
  if (resolving || !specifier.startsWith('@deepseek-ai/')) return next(specifier, context)
  resolving = true
  try { return next(official.resolve(specifier), context) }
  finally { resolving = false }
} })

const { Context, Service } = await import('@deepseek-ai/cordis')
const { default: Loader } = await import('@deepseek-ai/cordis-plugin-loader')
const { default: Llm, LlmAdapter } = await import('@deepseek-ai/dsh-llm')
const { default: Sessions, SessionId } = await import('@deepseek-ai/dsh-session')
const { default: Projections } = await import('@deepseek-ai/dsh-session-projection')
const { default: Prompts } = await import('@deepseek-ai/dsh-system-prompt')
const { default: LocalFiles } = await import('@deepseek-ai/dsh-fs-local')
const { default: WorkingDirectory } = await import('@deepseek-ai/dsh-working-directory')
const { default: Tools } = await import('@deepseek-ai/dsh-tools')
const NativeTools = await import('@deepseek-ai/dsh-tool-executor-native')
const { default: Agents } = await import('@deepseek-ai/dsh-agent')
const { default: Loop } = await import('@deepseek-ai/dsh-agent-loop')
const Persistence = await import('@deepseek-ai/dsh-session-persistence-jsonl')
const { default: SessionQuery } = await import('@deepseek-ai/dsh-session-query')
const { default: Subagents } = await import('@deepseek-ai/dsh-subagent')
const { default: Approval } = await import('@deepseek-ai/dsh-user-approval')
const { default: PermissionPresets } = await import('@deepseek-ai/dsh-permission-presets')
const { default: Teams } = await import('@deepseek-ai/dsh-agent-team')
const teamTools = await import('@deepseek-ai/dsh-tool-subagent-control')
const { FederatedHarnessRuntime, ConfiguredMembers, createFederatedHarnessProjectionDefinition } = await import('../lib/index.js')

const root = await mkdtemp(join(tmpdir(), 'fh-team-official-test-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = root
const ctx = new Context()
const requests = []
const created = new Map()
const approvals = []
const modes = { dsh: 'auto-approve', codex: 'read-only', claude: 'workspace-write' }
function checkPermission(agent, mode) {
  const events = agent.session.snapshotEvents(agent.session.inheritedEventCount)
  assert.equal(events.findLast(event => event.type === 'sandbox/mode')?.data.mode, mode === 'auto-approve' ? 'workspace-write' : mode)
  assert.equal(events.findLast(event => event.type === 'approval/policy')?.data.policy, mode === 'auto-approve' ? 'ask' : 'never')
  if (mode === 'auto-approve') assert.equal(ctx.permissionPresets.current(agent.session), mode)
  assert.equal(events.findIndex(event => event.type === 'approval/policy' && event.data.policy === 'never') >= 0, true)
}
class TestShell extends Service {
  sandboxMode = 'workspace-write'
  constructor(scope) { super(scope, 'shell') }
}
ctx.on('agent/created', ({ agent }) => { created.set(agent.id, agent) })
const releases = new Map()
const waitingStarts = new Map()
function nextStart(id) {
  const ready = Promise.withResolvers()
  const timer = setTimeout(() => ready.reject(new Error(`Timed out starting ${id}`)), 5000)
  waitingStarts.set(id, ready.resolve)
  return ready.promise.finally(() => { clearTimeout(timer); waitingStarts.delete(id) })
}
async function completionGate(id, signal) {
  signal?.throwIfAborted()
  const gate = Promise.withResolvers()
  releases.set(id, gate.resolve)
  waitingStarts.get(id)?.()
  const abort = () => gate.resolve()
  signal?.addEventListener('abort', abort, { once: true })
  try { await gate.promise }
  finally { signal?.removeEventListener('abort', abort) }
}
class FixtureAdapter extends LlmAdapter {
  async *stream(options) {
    requests.push({ provider: options.provider, model: options.model, sessionId: options.sessionId })
    if (options.sessionId !== 'fixture-lead') {
      const agent = created.get(options.sessionId)
      checkPermission(agent, modes.dsh)
      assert.equal(await ctx.approval.request({ agent, toolName: 'offline-probe' }), 'allowed-once')
    }
    const text = options.sessionId === 'fixture-lead' ? 'Parent received the member result.' : 'DSH member finished.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    if (options.sessionId !== 'fixture-lead') await completionGate(options.sessionId, options.signal)
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function loadedConfig(name, plugin, config) {
  ctx.loader.builtins[name] = plugin
  const id = await ctx.loader.create({ id: name, name: `cordis:${name}`, config })
  await ctx.loader.resolve(id).fiber.await()
}

function until(label, test) {
  return new Promise((resolve, reject) => {
    let dispose = () => {}
    const timer = setTimeout(() => { dispose(); reject(new Error(`Timed out: ${label}`)) }, 5000)
    const check = () => {
      try {
        const result = test()
        if (!result) return
        clearTimeout(timer)
        dispose()
        resolve(result)
      } catch (error) { clearTimeout(timer); dispose(); reject(error) }
    }
    dispose = ctx.on('session/event', check)
    check()
  })
}

try {
  for (const [plugin, config] of [[Llm], [Sessions], [Projections], [Prompts, {}], [LocalFiles], [WorkingDirectory, { defaultDirectory: root }], [Tools, {}], [NativeTools], [Agents], [Loop, { agents: [] }], [Persistence, { root: join(root, 'persisted') }], [SessionQuery], [Loader]]) {
    await ctx.plugin(plugin, config)
  }
  await ctx.plugin(Approval, {})
  await ctx.plugin(TestShell)
  await ctx.plugin(PermissionPresets, { presets: { 'auto-approve': { sandbox: 'workspace-write', approval: 'ask', name: 'Automatic approval', description: 'Offline fixture preset' } } })
  ctx.on('approval/request', request => { approvals.push(request.agent.id); return 'allowed-once' })
  await loadedConfig('member-test-subagents', Subagents, { maxDepth: 3 })
  await ctx.plugin(Teams, {})
  await ctx.plugin(teamTools)
  ctx.llm.registerAdapter(['fixture'], new FixtureAdapter())
  const roles = ['dsh', 'codex', 'claude'].map(harness => ({
    id: `${harness}-reviewer`, name: `${harness} reviewer`, harness,
    ...(harness === 'dsh' ? { provider: 'fixture' } : {}),
    model: harness === 'codex' ? 'gpt-5.6-luna' : 'deepseek-v4.1-flash',
    permissionMode: modes[harness], description: 'Offline fixture only', instructions: 'Do not edit files.',
  }))
  await (await import('node:fs/promises')).mkdir(join(root, 'federated-harness'), { recursive: true })
  await writeFile(join(root, 'federated-harness/settings.json'), JSON.stringify({ team: { members: roles, allowSubagents: false } }))
  let runtime
  await ctx.plugin(scope => {
    runtime = new FederatedHarnessRuntime(scope, { handoffRoot: join(root, 'handoffs'), newConversationDefaults: { harness: 'dsh', mode: 'default' }, maxHistoryMessages: 20 })
    for (const harness of ['codex', 'claude']) scope.effect(() => runtime.register({
      info: { id: harness, name: harness, transport: 'managed-cli', capabilities: [], models: [] },
      async runTurn(request) {
        requests.push({ provider: harness, model: request.model, sessionId: request.agent.id, prompt: request.prompt })
        assert.equal(request.allowSubagents, false)
        checkPermission(request.agent, modes[harness])
        assert.equal(request.permission.sandbox, modes[harness])
        assert.equal(request.permission.approval, 'never')
        assert.equal(await request.interaction.approve({ nativeCallId: 'fixture-ask', toolName: 'offline-probe', signal: request.signal }), false)
        assert(!request.agent.session.snapshotEvents().some(event => event.type === 'approval/asked'))
        assert.match(request.customSystemPrompt, /Do not edit files\./)
        assert(!request.prompt.includes('<dsh-team-member>'))
        request.emit({ type: 'assistant-delta', id: 'native-answer', text: 'Native ' })
        request.emit({ type: 'tool-started', id: 'native-read', name: 'Read', arguments: { path: 'fixture.ts' } })
        request.emit({ type: 'tool-completed', id: 'native-read', output: 'fixture', isError: false })
        request.emit({ type: 'assistant', id: 'native-answer', phase: 'final', content: [{ type: 'text', text: 'Native member finished.' }] })
        await completionGate(request.agent.id, request.signal)
        return { status: 'completed', binding: { nativeSessionId: `native-${harness}`, cursor: 1, updatedAt: '2026-11-18T00:00:00Z' } }
      },
    }))
    scope.inject(['subagents', 'agents', 'sessions', 'tools', 'llm'], memberCtx => {
      memberCtx.effect(() => new ConfiguredMembers(memberCtx, runtime, { maxDepth: 3, catalogPageSize: 16, outputPageChars: 16000 }).install())
    })
  })
  await ctx.fiber.await()
  assert.equal(typeof ctx.subagents?.startActivation, 'function', 'official subagents must be active')
  assert.equal(typeof ctx.agentTeams?.isEnabled, 'function', 'official Agent Teams must be active')
  const handle = await ctx.agents.create({ sessionId: SessionId('fixture-lead'), agentOptions: { provider: 'fixture', model: 'deepseek-v4.1-flash' }, meta: { cwd: root } })
  const parent = handle.agent
  const detail = await ctx.tools.execute({ agent: parent, signal: new AbortController().signal, calls: [{ id: 'template-detail', name: 'get_team_member_template', arguments: { id: roles[0].id } }] })
  assert.equal(JSON.parse(detail.results[0].result.content[0].text).member.id, roles[0].id)
  const summaries = []
  for (const role of roles) {
    const launch = await ctx.tools.execute({ agent: parent, signal: new AbortController().signal, calls: [{ id: `spawn-${role.harness}`, name: 'spawn_team_member', arguments: { member: role.id, task: `Review the ${role.harness} fixture without editing files.` } }] })
    const value = launch.results[0].result
    assert(!value.isError, JSON.stringify({ harness: role.harness, value, children: [...created.values()].filter(agent => agent.session.header.parentSession === parent.id).map(agent => ({ id: agent.id, terminal: agent.session.snapshotEvents().findLast(event => event.type === 'turn/end'), errors: agent.session.snapshotEvents().filter(event => event.type.includes('error')) })) }))
    const identity = JSON.parse(value.content.map(block => block.text ?? '').join(''))
    const child = ctx.agents.get(SessionId(identity.id))
    assert(child, `official child must be live: ${JSON.stringify(identity)}`)
    const denied = await ctx.tools.execute({ agent: child, signal: new AbortController().signal, calls: [{ id: 'recursive-spawn', name: 'spawn_team_member', arguments: { member: role.id, task: 'Do not actually start this.' } }] })
    assert.equal(denied.results[0].result.isError, true)
    if (!releases.has(child.id)) await Promise.race([nextStart(child.id), child.whenIdle()])
    releases.get(child.id)?.()
    const terminal = await until(`${role.harness} child completed`, () => child.session.snapshotEvents().findLast(event => event.type === 'turn/end'))
    await child.whenIdle()
    assert.equal(terminal.data.reason.kind, 'completed', JSON.stringify(terminal.data))
    const notice = await until(`${role.harness} parent notified`, () => parent.session.snapshotEvents().find(event => event.type === 'user/message' && event.data.source.kind === 'subagent-settled' && event.data.source.senderSessionId === child.id))
    const output = await ctx.tools.execute({ agent: parent, signal: new AbortController().signal, calls: [{ id: 'member-output', name: 'get_team_member_output', arguments: { id: child.id, limit: 5 } }] })
    assert(!output.results[0].result.isError, JSON.stringify(output))
    const page = JSON.parse(output.results[0].result.content.map(block => block.text ?? '').join(''))
    assert(page.hasMore && page.text.length === 5)
    assert.equal(page.status, 'unloaded')
    const stranger = await ctx.agents.create({ sessionId: SessionId(`stranger-${role.harness}`), agentOptions: parent.options, meta: { cwd: root } })
    const forbidden = await ctx.tools.execute({ agent: stranger.agent, signal: new AbortController().signal, calls: [{ id: 'unauthorized-output', name: 'get_team_member_output', arguments: { id: child.id } }] })
    assert.equal(forbidden.results[0].result.isError, true)
    await stranger.dispose()
    const assistantTexts = child.session.snapshotEvents().flatMap(event => event.type === 'assistant/message' ? event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []) : [])
    const childRequests = requests.filter(request => request.sessionId === child.id)
    assert.equal(childRequests.length, 1, JSON.stringify(childRequests))
    assert.equal(childRequests[0].model, role.model)
    await writeFile(join(root, 'federated-harness/settings.json'), JSON.stringify({ team: { members: roles.map(member => member.id === role.id ? { ...member, instructions: 'Changed template must not replace a running member snapshot.' } : member), allowSubagents: false } }))
    const originalPermissionEvents = child.session.snapshotEvents().filter(event => event.type === 'sandbox/mode' || event.type === 'approval/policy').map(event => event.data)
    const ready = nextStart(child.id)
    const resent = await ctx.tools.execute({ agent: parent, signal: new AbortController().signal, calls: [{ id: 'resume-member', name: 'send_message', arguments: { agent: identity.target, message: 'Continue the same offline review.' } }] })
    assert(!resent.results[0].result.isError, JSON.stringify(resent))
    await ready
    const resumed = ctx.agents.get(child.id)
    assert(resumed && resumed !== child, 'send_message must cold-resume the child')
    releases.get(child.id)?.()
    const resumedTerminal = await until(`${role.harness} resumed completion`, () => resumed.session.snapshotEvents().filter(event => event.type === 'turn/end')[1])
    assert.equal(resumedTerminal.data.reason.kind, 'completed', JSON.stringify(resumedTerminal.data))
    assert.equal(requests.filter(request => request.sessionId === child.id).length, 2)
    assert.deepEqual(resumed.session.snapshotEvents().filter(event => event.type === 'sandbox/mode' || event.type === 'approval/policy').map(event => event.data), originalPermissionEvents)
    assert.equal(approvals.filter(id => id === child.id).length, role.harness === 'dsh' ? 2 : 0)
    await writeFile(join(root, 'federated-harness/settings.json'), JSON.stringify({ team: { members: roles, allowSubagents: false } }))
    const definition = createFederatedHarnessProjectionDefinition({ harness: 'dsh', mode: 'default' }, [])
    let projection = definition.init()
    for (const event of resumed.session.snapshotEvents()) projection = definition.apply(projection, event)
    assert.equal(projection.selected.harness, role.harness)
    const answerHarnesses = Object.values(projection.answers).map(answer => answer.harness)
    assert(answerHarnesses.length > 0)
    assert(answerHarnesses.every(harness => harness === role.harness))
    summaries.push({ harness: role.harness, model: childRequests[0].model, outcome: terminal.data.reason.kind, notification: notice.data.source.kind, assistantTexts, recursionDenied: true, pagedOutput: true, coldResume: true, foreignOutputDenied: true, projectedHarness: projection.selected.harness, answerHarness: answerHarnesses.at(-1) })
  }
  const expected = new URL('../tests/fixtures/configured-member-session.json', import.meta.url)
  if (process.argv.includes('--update')) {
    await mkdir(new URL('../tests/fixtures/', import.meta.url), { recursive: true })
    await writeFile(expected, JSON.stringify(summaries, null, 2) + '\n')
  }
  else assert.deepEqual(summaries, JSON.parse(await readFile(expected, 'utf8')))
  console.log(JSON.stringify({ officialRuntime: JSON.parse(await readFile(join(runtimeRoot, 'desktop-runtime.json'), 'utf8')).release.version, realModelRequests: 0, sessions: summaries }, null, 2))
} finally {
  for (const release of releases.values()) release()
  await ctx.fiber.dispose()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(root, { recursive: true, force: true })
}
