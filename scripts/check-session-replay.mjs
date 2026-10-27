/** Validate the built plugin against an installed official runtime, with no model calls. */
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const runtimeRoot = process.argv[2]
assert(runtimeRoot, 'Usage: node scripts/check-session-replay.mjs /path/to/official/dsh [--read file]')
const official = createRequire(join(resolve(runtimeRoot), 'package.json'))
let resolving = false
registerHooks({
  resolve(specifier, context, next) {
    if (resolving || !specifier.startsWith('@deepseek-ai/')) return next(specifier, context)
    resolving = true
    try { return next(official.resolve(specifier), context) }
    finally { resolving = false }
  },
})
const { sessionFormatCatalog: catalog } = await import('@deepseek-ai/dsh-session-format-catalog')
function restore(rows) {
  const reader = catalog.createRestore(rows[0], { recovery: 'strict', validation: 'current' })
  for (const row of rows.slice(1)) reader.decodeRow(row)
  return reader.finish()
}
if (process.argv[3] === '--read') {
  restore((await readFile(process.argv[4], 'utf8')).trimEnd().split('\n').map(JSON.parse))
  process.exit(0)
}
const { Context } = await import('@deepseek-ai/cordis')
const { Session, SessionId, SessionLogOffset, SESSION_FORMAT_VERSION } = await import('@deepseek-ai/dsh-session')
const { createUserMessage, createSystemMessage } = await import('@deepseek-ai/dsh-llm')
const { FederatedHarnessRuntime, DshTurnProjector } = await import('../lib/index.js')
const root = await mkdtemp(join(tmpdir(), 'federated-cold-replay-'))
let checks = 0
let contextReads = 0
function rows(session) {
  return JSON.parse(JSON.stringify([
    catalog.encodeCurrentHeader(session.header, session.inheritedEventCount),
    ...session.snapshotEvents(),
  ]))
}
async function coldReopen(session, label) {
  const path = join(root, `${label}.jsonl`)
  await writeFile(path, rows(session).map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 })
  execFileSync(process.execPath, ['--expose-internals', fileURLToPath(import.meta.url), runtimeRoot, '--read', path], { stdio: 'pipe' })
  const artifact = restore((await readFile(path, 'utf8')).trimEnd().split('\n').map(JSON.parse))
  checks += 1
  return Session.fromRestore(SessionId(artifact.header.id), artifact.events, artifact.header, SessionLogOffset(artifact.inheritedEventCount), 'detached')
}
function newSession(id) {
  return Session.create(SessionId(id), undefined, { version: SESSION_FORMAT_VERSION, id, createdAt: 1, cwd: root, isSeeded: false, delegationDepth: 0 })
}
try {
  for (const harness of ['codex', 'claude', 'zcode']) {
    const ctx = new Context()
    try {
      await ctx.plugin(scope => { new FederatedHarnessRuntime(scope, {
        handoffRoot: '.federated', newConversationDefaults: { harness: 'dsh', mode: 'default' },
        maxHistoryMessages: 20, remoteSettingsPath: join(root, 'settings.json'),
      }) })
      const scope = ctx.plugin(() => {}).ctx
      const agent = {
        id: SessionId(`cold-${harness}`), options: {}, session: newSession(`cold-${harness}`),
        inbox: { nextTurn: [], nextStep: [] }, status: 'idle', ctx: scope,
        cancel() {}, whenIdle: async () => {}, runMaintenance: task => task(new AbortController().signal),
        send() {}, followup() {}, steer() {}, inject() {},
      }
      let outcome = 'completed'
      ctx.effect(() => ctx.federatedHarness.register({
        info: { id: harness, name: `Fake ${harness}`, transport: 'managed-cli', capabilities: [], models: [] },
        register: () => () => {},
        async runTurn(request) {
          const launch = request.federatedMcp
          assert(launch?.tools.includes('dsh_context_read'))
          const reply = JSON.parse(execFileSync(launch.command, [...launch.args], {
            input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dsh_context_read', arguments: {} } }) + '\n',
            env: { ...process.env, ...launch.env }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
          }).trim())
          assert.equal(reply.result.isError, false)
          assert.match(reply.result.content[0].text, /hello/)
          assert.match(reply.result.content[0].text, /context-transcript.md/)
          contextReads += 1
          if (outcome === 'error') throw new Error('fixture provider failure')
          if (outcome === 'aborted') throw new DOMException('fixture cancellation', 'AbortError')
          request.emit({ type: 'assistant', id: `answer-${request.turn}`, phase: 'final', content: [{ type: 'text', text: 'ok' }] })
          return { status: 'completed', binding: { nativeSessionId: `native-${harness}`, updatedAt: '2026-09-30T00:00:00.000Z' } }
        },
      }))
      await ctx.federatedHarness.select(agent, harness, 'default')
      for (let turn = 1; turn <= 4; turn += 1) {
        outcome = turn === 3 ? 'error' : turn === 4 ? 'aborted' : 'completed'
        agent.session.append('turn/start', { turn })
        const message = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
        const run = ctx.waterfall(ctx, 'agent/pre-step', { agent, messages: [message], turn, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [message] }))
        if (outcome === 'completed') await run
        else await assert.rejects(run, /fixture/)
        const reason = outcome === 'error' ? { kind: 'error', error: { message: 'fixture provider failure', code: 'UNKNOWN' } }
          : outcome === 'aborted' ? { kind: 'aborted', reason: { kind: 'user' } } : { kind: 'completed' }
        agent.session.append('turn/end', { turn, reason })
        agent.session = await coldReopen(agent.session, `${harness}-${turn}`)
        assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'system/message').length, 1)
      }
      // A native prompt on the next turn must retain the protected surface head.
      agent.session.append('turn/start', { turn: 5 })
      agent.session.append('step/start', { turn: 5, step: 1 })
      agent.session.append('system/message', { turn: 5, step: 1, message: createSystemMessage('Native DSH prompt') }, { surfaceOp: 'append' })
      agent.session.append('step/end', { turn: 5, step: 1 })
      agent.session.append('turn/end', { turn: 5, reason: { kind: 'completed' } })
      await coldReopen(agent.session, `${harness}-native`)
      const inverted = rows(agent.session)
      const index = inverted.findIndex(row => row.type === 'system/message')
      assert.equal(inverted[index - 1].type, 'step/start')
      const seq = inverted[index - 1].seq
      ;[inverted[index - 1], inverted[index]] = [inverted[index], inverted[index - 1]]
      inverted[index - 1].seq = seq
      inverted[index].seq = seq + 1
      assert.throws(() => restore(inverted), /system\/message does not match an open turn and step/)
    } finally { await ctx.fiber.dispose() }
  }
  for (const outcome of ['error', 'aborted']) {
    const firstFailure = newSession(`first-${outcome}`)
    firstFailure.append('turn/start', { turn: 1 })
    const projector = new DshTurnProjector(firstFailure, 1, 1, 'codex', 'fixture')
    projector.begin([createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })], 'Protected head')
    projector.fail(new Error('fixture'))
    firstFailure.append('turn/end', { turn: 1, reason: outcome === 'error'
      ? { kind: 'error', error: { message: 'fixture', code: 'UNKNOWN' } }
      : { kind: 'aborted', reason: { kind: 'user' } } })
    await coldReopen(firstFailure, `first-${outcome}`)
  }
  // A crash may leave a prefix, and a handoff can start the projector after earlier steps.
  const session = newSession('cold-prefix')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('step/end', { turn: 1, step: 1 })
  new DshTurnProjector(session, 1, 2, 'codex', 'fixture').begin([], 'Protected head')
  assert.equal(session.snapshotEvents().find(event => event.type === 'system/message').data.step, 2)
  await coldReopen(session, 'open-prefix')
  console.log(JSON.stringify({ runtime: official('@deepseek-ai/dsh/package.json').version, coldReopens: checks, contextReads, rejectedInversions: 3 }))
} finally { await rm(root, { recursive: true, force: true }) }
