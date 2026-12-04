/** Validate the built plugin against an installed official runtime, with no model calls. */
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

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
const { Context, Service } = await import('@deepseek-ai/cordis')
const { Session, SessionId, SessionLogOffset, SESSION_FORMAT_VERSION } = await import('@deepseek-ai/dsh-session')
const { createUserMessage, createSystemMessage, LlmError } = await import('@deepseek-ai/dsh-llm')
const { default: SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection')
const { default: TokenMeter } = await import('@deepseek-ai/dsh-token-meter')
const { FederatedHarnessRuntime, DshTurnProjector } = await import('../lib/index.js')
const root = await mkdtemp(join(tmpdir(), 'federated-cold-replay-'))
let checks = 0
let contextReads = 0
let nativeHandoffs = 0
let nativeCancellations = 0
let sharedResults = 0
let taskSnapshots = 0
let classifiedFailures = 0
const attachment = { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 128, width: 32, height: 32 }
const imageContent = [{ type: 'text', text: 'Offline image fixture' }, { type: 'image', attachment }]
const imageMeta = { kind: 'dsh-image-gen', attachment, prompt: 'offline fixture' }
class FixtureTools extends Service {
  calls = 0
  constructor(ctx) { super(ctx, 'tools') }
  schemas() { return [{ name: 'generate_image', description: 'Offline fixture', parameters: { type: 'object', properties: {} } }] }
  async execute({ calls, signal }) {
    signal.throwIfAborted()
    this.calls += calls.length
    return { results: calls.map(call => ({ callId: call.id, result: { content: imageContent, meta: imageMeta } })) }
  }
}
async function response(path) {
  const deadline = Date.now() + 10000
  while (true) {
    try { return JSON.parse(await readFile(path, 'utf8')) }
    catch (error) {
      if (error.code !== 'ENOENT' || Date.now() >= deadline) throw error
      await delay(10)
    }
  }
}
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
      const tools = new FixtureTools(ctx)
      await writeFile(join(root, 'settings.json'), JSON.stringify({ sharedTools: { generate_image: true } }))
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
      let cancellation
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
          if (outcome === 'error') throw new Error('fixture provider failure', { cause: { code: 'ETIMEDOUT' } })
          if (outcome === 'aborted') {
            cancellation.abort(new DOMException('fixture cancellation', 'AbortError'))
            throw request.signal.reason
          }
          if (outcome === 'interrupted') {
            request.emit({ type: 'tool-started', id: 'pending-command', name: 'bash', arguments: { command: 'echo done' } })
            return { status: 'interrupted', binding: { nativeSessionId: `native-${harness}`, updatedAt: '2026-11-12T00:00:00.000Z' } }
          }
          const directory = launch.args[launch.args.indexOf('--handoff') + 1]
          const requests = join(directory, 'dsh-tool-requests')
          await mkdir(requests, { recursive: true })
          const turn = request.agent.session.snapshotEvents().findLast(event => event.type === 'turn/start').data.turn
          const id = `image-${turn}`
          const name = harness === 'zcode' ? 'dsh_tool_generate_image'
            : harness === 'claude' ? 'mcp__dsh-federated__dsh_tool_generate_image' : 'mcp__dsh_federated__dsh_tool_generate_image'
          const args = { prompt: 'offline fixture' }
          request.emit({ type: 'tool-started', id, name, arguments: args })
          await writeFile(join(requests, `${id}.request.json`), JSON.stringify({ id, tool: 'generate_image', arguments: args }))
          const answer = await response(join(requests, `${id}.response.json`))
          assert.equal(answer.ok, true)
          assert.match(answer.text, /\[dsh-shared-result:[0-9a-f-]{36}\]/u)
          const completion = { type: 'tool-completed', id, output: answer.text, isError: false }
          request.emit(completion)
          request.emit(completion)
          request.emit({ type: 'tasks', todos: [{ content: 'Inspect generated image', status: 'in_progress' }] })
          request.emit({ type: 'assistant', id: `answer-${request.turn}`, phase: 'final', content: [{ type: 'text', text: 'ok' }] })
          return { status: 'completed', binding: { nativeSessionId: `native-${harness}`, updatedAt: '2026-09-30T00:00:00.000Z' } }
        },
      }))
      await ctx.federatedHarness.select(agent, harness, 'default')
      for (let turn = 1; turn <= 5; turn += 1) {
        outcome = turn === 3 ? 'error' : turn === 4 ? 'aborted' : turn === 5 ? 'interrupted' : 'completed'
        agent.session.append('turn/start', { turn })
        const message = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
        cancellation = new AbortController()
        const run = ctx.waterfall(ctx, 'agent/pre-step', { agent, messages: [message], turn, step: 1, signal: cancellation.signal }, async () => ({ kind: 'enter', messages: [message] }))
        let reason
        if (outcome === 'interrupted') {
          const failure = await run.catch(error => error)
          assert(failure instanceof LlmError)
          assert.equal(failure.failure.code, 'FEDERATED_HARNESS_INTERRUPTED')
          reason = { kind: 'error', error: failure.failure }
        } else {
          if (outcome === 'completed') { await run; reason = { kind: 'completed' } }
          else if (outcome === 'error') {
            const failure = await run.catch(error => error)
            assert(failure instanceof LlmError)
            assert.equal(failure.failure.code, 'FEDERATED_HARNESS_TIMEOUT')
            reason = { kind: 'error', error: failure.failure }
            classifiedFailures += 1
          } else {
            await assert.rejects(run, /fixture/)
            assert.equal(cancellation.signal.aborted, true)
            reason = { kind: 'aborted', reason: { kind: 'user' } }
          }
        }
        agent.session.append('turn/end', { turn, reason })
        agent.session = await coldReopen(agent.session, `${harness}-${turn}`)
        assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'system/message').length, 1)
        if (outcome === 'completed') {
          const all = agent.session.snapshotEvents()
          const events = all.slice(all.findIndex(event => event.type === 'turn/start' && event.data.turn === turn))
          const results = events.filter(event => event.type === 'tool/result' && event.data.meta?.kind === 'dsh-image-gen')
          assert.equal(results.length, 1)
          assert.deepEqual(results[0].data.message.content, imageContent)
          assert.deepEqual(results[0].data.meta, imageMeta)
          assert.equal(events.find(event => event.type === 'tool/call').data.name, 'generate_image')
          assert.equal(events.filter(event => event.type === 'todo/write').length, 1)
          assert.deepEqual(events.find(event => event.type === 'todo/write').data.todos, [{ content: 'Inspect generated image', status: 'in_progress' }])
          sharedResults += 1
          taskSnapshots += 1
        }
        if (outcome === 'interrupted') {
          const events = agent.session.snapshotEvents().filter(event => event.data.turn === turn)
          const result = events.find(event => event.type === 'tool/result')
          assert.equal(result.data.message.toolCallId, `${harness}:pending-command`)
          assert.equal(result.data.message.isError, true)
          assert.match(result.data.message.content[0].text, /interrupted the turn/)
          assert.equal(events.filter(event => event.type === 'step/start').length, events.filter(event => event.type === 'step/end').length)
          assert.equal(events.at(-1).type, 'turn/end')
          assert.deepEqual(events.at(-1).data.reason, reason)
        }
      }
      assert.equal(tools.calls, 2)
      // A native prompt on the next turn must retain the protected surface head.
      agent.session.append('turn/start', { turn: 6 })
      agent.session.append('step/start', { turn: 6, step: 1 })
      agent.session.append('system/message', { turn: 6, step: 1, message: createSystemMessage('Native DSH prompt') }, { surfaceOp: 'append' })
      agent.session.append('step/end', { turn: 6, step: 1 })
      agent.session.append('turn/end', { turn: 6, reason: { kind: 'completed' } })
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
      ? { kind: 'error', error: { message: 'fixture', code: 'FEDERATED_HARNESS_FAILED' } }
      : { kind: 'aborted', reason: { kind: 'user' } } })
    await coldReopen(firstFailure, `first-${outcome}`)
  }
  for (const harness of ['codex', 'claude', 'zcode']) {
    for (const mode of ['summary', 'auto', 'notes', 'minimal']) {
      for (const outcome of mode === 'summary' ? ['completed', 'error', 'aborted'] : ['completed']) {
        const ctx = new Context()
        try {
          await ctx.plugin(SessionProjectionRegistry)
          await ctx.plugin(TokenMeter)
          await ctx.plugin(scope => { new FederatedHarnessRuntime(scope, {
            handoffRoot: '.federated', newConversationDefaults: { harness: 'dsh', mode: 'default' },
            maxHistoryMessages: 20, remoteSettingsPath: join(root, 'native-settings.json'),
            handoffMode: mode,
            handoffLimits: { summaryBudgetTokens: 512, summaryTurnTimeoutMs: 2000,
              notesFreshnessMs: 1800000, transcriptTailKiB: 256, envelopeCapKiB: 256 },
          }) })
          const id = `native-${harness}-${mode}-${outcome}`
          const agent = {
            id: SessionId(id), session: newSession(id), options: {}, status: 'idle', ctx: ctx.plugin(() => {}).ctx,
            inbox: { nextTurn: [], nextStep: [] }, cancel() {}, whenIdle: async () => {},
            runMaintenance: task => task(new AbortController().signal), send() {}, followup() {}, steer() {}, inject() {},
          }
          const cancellation = new AbortController()
          let summaries = 0
          ctx.effect(() => ctx.federatedHarness.register({
            info: { id: harness, name: harness, transport: 'managed-cli', capabilities: [] },
            async runTurn(request) {
              summaries += 1
              assert.match(request.prompt, /HANDOFF SUMMARIZATION/)
              assert.equal(request.binding.nativeSessionId, `bound-${id}`)
              if (outcome === 'error') throw new Error('fixture source unavailable')
              if (outcome === 'aborted') cancellation.abort(new Error('fixture native cancellation'))
              request.emit({ type: 'assistant', id: 'summary', phase: 'final',
                content: [{ type: 'text', text: 'Preserve the goal and implement the pending fix.' }] })
              return { status: 'completed', binding: { nativeSessionId: `bound-${id}`, updatedAt: new Date().toISOString() } }
            },
          }))
          await ctx.federatedHarness.select(agent, harness, 'default')
          agent.session.append('turn/start', { turn: 1 })
          const projector = new DshTurnProjector(agent.session, 1, 1, harness, 'fixture')
          projector.begin([createUserMessage({ content: [{ type: 'text', text: 'Original goal' }], source: { kind: 'user' } })], 'Protected head')
          projector.accept({ type: 'tool-started', id: 'image', name: 'read', arguments: { path: '/tmp/image.png' } })
          projector.accept({ type: 'tool-completed', id: 'image', isError: false, output: JSON.stringify({ data: 'A'.repeat(1_048_576) }) })
          projector.accept({ type: 'assistant', id: 'final', phase: 'final', content: [{ type: 'text', text: 'Pending work' }] })
          projector.finish()
          agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
          await ctx.federatedHarness.state.bind(agent.session, harness, { nativeSessionId: `bound-${id}`, updatedAt: new Date().toISOString() })
          await ctx.federatedHarness.select(agent, 'dsh', 'default')
          if (mode === 'auto' || mode === 'notes') {
            const directory = ctx.federatedHarness.state.handoffDirectoryFor(root, agent.session.id)
            await writeFile(join(directory, 'notes.md'), 'Fresh shared notes: implement the pending fix.')
          }
          const original = agent.session.deriveMessages()
          agent.session.append('turn/start', { turn: 2 })
          const message = createUserMessage({ content: [{ type: 'text', text: 'Continue without deployment.' }], source: { kind: 'user' } })
          let nativeAdmitted = false
          const operation = ctx.waterfall(ctx, 'agent/pre-step', {
            agent, messages: [message], turn: 2, step: 1, signal: cancellation.signal,
          }, async () => {
            nativeAdmitted = true
            assert(ctx.get('tokenMeter').measure(agent.session).surfaceTokens < 1000)
            return { kind: 'enter', messages: [message] }
          })
          if (outcome === 'aborted') {
            await assert.rejects(operation, /fixture native cancellation/)
            assert.equal(nativeAdmitted, false)
            assert.deepEqual(agent.session.deriveMessages(), original)
            agent.session.append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
            nativeCancellations += 1
          } else {
            assert.deepEqual(await operation, { kind: 'enter', messages: [message] })
            assert.equal(ctx.get('compaction'), undefined)
            assert.equal(agent.session.deriveMessages().length, 2)
            assert.deepEqual(agent.session.deriveMessages()[0], original[0])
            assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'step/start' && event.data.turn === 2).length, 0)
            agent.session.append('step/start', { turn: 2, step: 1 })
            agent.session.append('user/message', message, { surfaceOp: 'append' })
            agent.session.append('step/end', { turn: 2, step: 1 })
            agent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
            nativeHandoffs += 1
          }
          assert.equal(summaries, mode === 'summary' ? 1 : 0)
          const restored = await coldReopen(agent.session, id)
          assert.deepEqual(restored.deriveMessages(), agent.session.deriveMessages())
        } finally { await ctx.fiber.dispose() }
      }
    }
  }
  // A crash may leave a prefix, and a handoff can start the projector after earlier steps.
  const session = newSession('cold-prefix')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('step/end', { turn: 1, step: 1 })
  new DshTurnProjector(session, 1, 2, 'codex', 'fixture').begin([], 'Protected head')
  assert.equal(session.snapshotEvents().find(event => event.type === 'system/message').data.step, 2)
  await coldReopen(session, 'open-prefix')
  console.log(JSON.stringify({ runtime: official('@deepseek-ai/dsh/package.json').version, coldReopens: checks, contextReads, rejectedInversions: 3, nativeHandoffs, nativeCancellations, sharedResults, taskSnapshots, classifiedFailures }))
} finally { await rm(root, { recursive: true, force: true }) }
