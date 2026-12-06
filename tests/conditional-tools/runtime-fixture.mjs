/** Bounded production-method integration with current public native Tools.
 * Agent/session events, settings, systemPrompt and owned special handlers are fixtures.
 * The actual receipt writer/reader, catalog, lease and five Runtime methods are unmodified.
 */
import ts from 'typescript'
import assert from 'node:assert/strict'
import { readFileSync, realpathSync, mkdtempSync, rmSync } from 'node:fs'
import * as files from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { AsyncLocalStorage } from 'node:async_hooks'
import { Context, ToolsService, NativeToolExecutor } from './native-sdk.mjs'
import * as catalog from '../../src/shared-tool-catalog.ts'
import { SharedToolLease, publishTurnManifest } from '../../src/shared-tool-turn.ts'
import * as receipts from '../../src/shared-tool-results.ts'
import { sharedToolTitle } from '../../src/tool-titles.ts'
import { TEAM_TASK_TOOLS } from '../../src/team-settings.ts'

export const repositoryRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
if (process.env.TASK_TOOLS_ROOT) assert.equal(realpathSync(process.env.TASK_TOOLS_ROOT), repositoryRoot)
export function projectFile(name) {
  const path = realpathSync(join(repositoryRoot, name))
  const within = relative(repositoryRoot, path)
  assert.ok(within !== '..' && !within.startsWith('../') && !isAbsolute(within), name)
  return path
}
export const sourcePaths = ['src/runtime.ts', 'src/shared-tool-catalog.ts', 'src/shared-tool-turn.ts',
  'mcp-server/federated-mcp.mjs', 'src/shared-tool-results.ts'].map(projectFile)
export const source = ts.createSourceFile(sourcePaths[0], readFileSync(sourcePaths[0], 'utf8'), ts.ScriptTarget.Latest, true)
assert.equal(source.parseDiagnostics.length, 0)
const runtime = source.statements.find(n => ts.isClassDeclaration(n) && n.members.some(m => m.name?.getText(source) === 'prepareSharedToolTurn'))
export const methodText = name => runtime.members.find(m => m.name?.getText(source) === name).getText(source)
const methods = ['prepareSharedToolTurn', 'closeSharedToolTurn', 'writeSharedToolsManifest', 'drainToolRequests', 'executeSharedToolRequest']
// Execute the exact production root/member admission call expressions, not a reconstructed selection.
function entry(name, parameters) {
  const method = runtime.members.find(m => m.name?.getText(source) === name)
  const calls = []
  const visit = node => { if (ts.isCallExpression(node) && node.expression.getText(source) === 'this.prepareSharedToolTurn') calls.push(node); ts.forEachChild(node, visit) }
  visit(method); assert.equal(calls.length, 1, name)
  return `async ${name === 'preStep' ? 'rootAdmission' : 'memberAdmission'}(${parameters}) { return await ${calls[0].getText(source)} }`
}
const compiled = ts.transpileModule('class Harness {' + methods.map(methodText).join('\n') +
  entry('preStep', 'payload, handoffDirectory, state, harness') +
  entry('runMemberTurn', 'agent, directory, signal, options') + '}', {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }, reportDiagnostics: true,
})
assert.equal(compiled.diagnostics.length, 0)
export { receipts }

export function fixture({ readFile = files.readFile } = {}) {
  const temporary = mkdtempSync(join(process.env.TASK_TOOLS_TEMP_ROOT ?? tmpdir(), 'conditional-tools-'))
  const ctx = new Context()
  ctx.provide('systemPrompt', { tools: () => () => {}, context: () => () => {}, getContextOrder: () => 0 })
  const tools = new ToolsService(ctx)
  tools.setExecutor(new NativeToolExecutor(ctx))
  const special = []
  const settings = { sharedTools: { team_task_list: true, exit_plan_mode: true, other: true, present: true } }
  const bindings = { ...files, readFile, join, AsyncLocalStorage, SharedToolLease, publishTurnManifest, ...catalog, ...receipts,
    readRemoteBridgeSettings: () => settings,
    sharedMemberTools: () => [], TEAM_TASK_TOOLS, TEMPLATE_TOOLS: ['get_team_member_template', 'manage_team_member_template'],
    sharedToolTitle, SESSION_QUERY_TOOL: 'dsh_session_query', GOAL_UPDATE_TOOL: 'dsh_goal_update', SKILL_READ_TOOL: 'dsh_skill_read',
    recordOpenFile: (...args) => { special.push(['open', ...args]) },
    executeGoalUpdate: async () => { special.push('goal'); throw new Error('unexpected owned handler') },
    readDshSkill: async () => { special.push('skill'); throw new Error('unexpected owned handler') },
    executeSharedJobTool: async ({ tool }) => {
      if (['dsh_job_run', 'dsh_job_output', 'dsh_job_kill'].includes(tool)) special.push(['job', tool])
      return undefined
    },
    describeFailure: error => error.message,
  }
  const entries = Object.entries(bindings).filter(([name]) => name !== 'default')
  const Harness = new Function(...entries.map(([name]) => name), compiled.outputText + '\nreturn Harness')(...entries.map(([, value]) => value))
  const harness = new Harness()
  let activeTools = tools
  harness.ctx = { get: name => name === 'tools' ? activeTools : undefined, logger: { warn() {} } }
  harness.config = { remoteSettingsPath: join(temporary, 'settings.json') }
  harness.state = { read: async () => ({ selected: { mode: 'default' } }) }
  harness.turnAgents = new Map()
  harness.inFlightToolRequests = new Set()
  let executions = 0
  let gate = async () => true
  let body = async () => { executions++; return {} }
  tools.register({ name: 'team_task_list', description: 'synthetic conditional probe through real native Tools',
    parameters: { type: 'object', properties: {} }, output: { schema: { type: 'object', properties: {}, additionalProperties: false },
      render: () => [{ type: 'text', text: 'native success' }] }, execute: async (...args) => body(...args) },
    { when: async activation => gate(activation) })
  const signal = new AbortController().signal
  // Valid turn/start event shapes with independently mutable per-session histories.
  const agent = (id, turn = 1) => {
    const events = [{ seq: 1, type: 'turn/start', data: { turn } }]
    return { id, session: { id, header: {}, snapshotEvents: () => events.slice() }, events }
  }
  const selection = { provider: 'native-provider', model: 'native-model', reasoningEffort: 'low' }
  return { harness, tools, ctx, temporary, special, signal, selection, agent, settings,
    setToolsService: value => { activeTools = value },
    setGate: next => { gate = next }, setBody: next => { body = next }, executions: () => executions,
    directory: id => join(temporary, id),
    async dispose() {
      for (const turn of [...harness.turnAgents.values()]) await harness.closeSharedToolTurn(turn)
      await ctx.fiber.dispose(); rmSync(temporary, { recursive: true, force: true })
    } }
}
