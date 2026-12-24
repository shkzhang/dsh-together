import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { sessionFormatCatalog as catalog } from '@deepseek-ai/dsh-session-format-catalog'
import { SharedToolEventMapper, SharedToolReceipts, recordSharedToolResult } from '../src/shared-tool-results.ts'
import { DshTurnProjector } from '../src/projector.ts'
import { MemberActivity, parseMemberActivityRows } from '../src/team-activity.ts'
import { toolCardBlock } from '../src/client/OfficialToolCard.tsx'
import { testSession } from './harness.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function directory(): string {
  const root = mkdtempSync(join(tmpdir(), 'together-shared-'))
  roots.push(root)
  return root
}
const attachment = { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), mediaType: 'image/png' as const, bytes: 128, width: 32, height: 32 }
const content: ContentBlock[] = [{ type: 'text', text: 'Generated one image' }, { type: 'image', attachment }]
const meta = { kind: 'dsh-image-gen', attachment, provider: 'test', model: 'test', output: 'png', prompt: 'test image' }

function mapper(root: string, session = 's', turn = 1, owner = 's') {
  return new SharedToolEventMapper('codex', new Set(['generate_image']), new SharedToolReceipts(root, session, turn), owner)
}

describe('shared result receipts', () => {
  it('never matches results merely because their text is identical', () => {
    const root = directory()
    const one = recordSharedToolResult(root, 's', 1, 'generate_image', { prompt: 'one' }, { ok: true, text: 'Same first line', meta: { id: 1 } })
    const two = recordSharedToolResult(root, 's', 1, 'generate_image', { prompt: 'two' }, { ok: true, text: 'Same first line', meta: { id: 2 } })
    const receipts = new SharedToolReceipts(root, 's', 1)
    expect(receipts.take('unrelated', 'Same first line')).toEqual([])
    expect(receipts.take('second', `Same first line\n${two}`)[0]?.result.meta).toEqual({ id: 2 })
    expect(receipts.take('first', JSON.stringify([{ type: 'text', text: `Same first line\n${one}` }]))[0]?.result.meta).toEqual({ id: 1 })
    expect(new SharedToolReceipts(root, 's', 1).take('different-call', one)).toEqual([])
    expect(new SharedToolReceipts(root, 's', 1).take('first', one)[0]?.result.meta).toEqual({ id: 1 })
  })

  it('rejects foreign sessions, old turns, fabricated and malformed receipts', () => {
    const root = directory()
    const marker = recordSharedToolResult(root, 's', 1, 'generate_image', {}, { ok: true, text: 'ok' })
    expect(new SharedToolReceipts(root, 'foreign', 1).take('x', marker)).toEqual([])
    expect(new SharedToolReceipts(root, 's', 2).take('x', marker)).toEqual([])
    expect(new SharedToolReceipts(root, 's', 1).take('x', '[dsh-shared-result:00000000-0000-4000-8000-000000000000]')).toEqual([])
    const id = /result:(.*)\]/u.exec(marker)?.[1]
    const path = join(root, 'shared-tool-results', `${id}.json`)
    writeFileSync(path, '{broken')
    expect(new SharedToolReceipts(root, 's', 1).take('x', marker)).toEqual([])
    const other = recordSharedToolResult(root, 's', 1, 'generate_image', {}, { ok: true, text: 'ok' })
    const otherPath = join(root, 'shared-tool-results', `${/result:(.*)\]/u.exec(other)![1]}.json`)
    const corrupt = JSON.parse(readFileSync(otherPath, 'utf8'))
    corrupt.arguments = '{broken'
    writeFileSync(otherPath, JSON.stringify(corrupt))
    expect(new SharedToolReceipts(root, 's', 1).take('x', other)).toEqual([])
  })

  it('restores original image content and custom metadata, including after cold Session replay', () => {
    const root = directory()
    const marker = recordSharedToolResult(root, 's', 1, 'generate_image', { prompt: 'test image' }, { ok: true, text: 'Generated one image', content, meta })
    const session = testSession(root, 's')
    session.append('turn/start', { turn: 1 })
    const project = new DshTurnProjector(session, 1, 1, 'codex', 'native', { toolOnlyFinish: true })
    const events = mapper(root)
    project.begin([])
    const start = { type: 'tool-started' as const, id: 'image', name: 'mcp__dsh_federated__dsh_tool_generate_image', arguments: { prompt: 'test image' } }
    const done = { type: 'tool-completed' as const, id: 'image', output: `Generated one image\n${marker}`, isError: false }
    for (const native of [start, done, done]) for (const event of events.accept(native)) project.accept(event)
    project.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const rows = [catalog.encodeCurrentHeader(session.header, session.inheritedEventCount), ...session.snapshotEvents()]
    const restore = catalog.createRestore(rows[0], { recovery: 'strict', validation: 'current' })
    for (const row of rows.slice(1)) restore.decodeRow(row)
    const artifact = restore.finish()
    const reopened = Session.fromRestore(SessionId(artifact.header.id), artifact.events, artifact.header, artifact.inheritedEventCount, 'detached')
    for (const view of [session, reopened]) {
      expect(view.snapshotEvents().filter(event => event.type === 'tool/call').map(event => event.data.name)).toEqual(['generate_image'])
      const results = view.snapshotEvents().filter(event => event.type === 'tool/result')
      expect(results).toHaveLength(1)
      expect(results[0]?.data.message.content).toEqual(content)
      expect(results[0]?.data.meta).toEqual(meta)
    }
    expect(reopened.deriveMessages().map(message => ({ role: message.role, content: message.content }))).toMatchSnapshot()
  })

  it.each([
    ['codex', 'mcp__dsh_federated__dsh_tool_', 'plain'],
    ['claude', 'mcp__dsh-federated__dsh_tool_', 'array'],
    ['zcode', 'dsh_tool_', 'envelope'],
    ['antigravity', 'Run mcp_dsh-federated_dsh_tool_', 'plain'],
  ] as const)('restores ordinary artifact/GenUI/custom metadata on %s through the same mapper', (harness, prefix, format) => {
    const root = directory()
    for (const tool of ['artifact', 'render_ui', 'generate_image']) {
      const presentation = { kind: tool, items: [{ title: 'existing native presentation' }] }
      const marker = recordSharedToolResult(root, 's', 1, tool, { title: 'a' }, { ok: true, text: 'result', meta: presentation })
      const events = new SharedToolEventMapper(harness, new Set([tool]), new SharedToolReceipts(root, 's', 1), 's')
      const name = `${prefix}${tool}`
      const assistant = events.accept({ type: 'assistant', id: 'answer', phase: 'unknown', content: [
        { type: 'tool-call', id: ToolCallId(`${harness === 'claude' || harness === 'codex' ? `${harness}:` : ''}call`), name, arguments: '{"title":"a"}' },
      ] })
      expect(assistant[0]).toMatchObject({ content: [{ name: tool }] })
      expect(events.accept({ type: 'tool-args-delta', id: 'call', name, delta: '{' })[0]).toMatchObject({ name: tool })
      events.accept({ type: 'tool-started', id: 'call', name, arguments: { title: 'a' } })
      const blocks = [{ type: 'text', text: `result\n${marker}` }]
      const output = format === 'plain' ? blocks[0]!.text : JSON.stringify(format === 'array' ? blocks : { content: blocks })
      expect(events.accept({ type: 'tool-completed', id: 'call', output, isError: false })[0])
        .toMatchObject({ id: 'call', output: 'result', presentationMeta: presentation })
    }
  })

  it.each([
    ['mcp__other__dsh_tool_generate_image', true],
    ['mcp__dsh_federated__dsh_tool_generate_image', false],
  ] as const)('does not assign local metadata to an unrelated or unshared native call', (name, shared) => {
    const root = directory()
    const events = new SharedToolEventMapper('codex', new Set(shared ? ['generate_image'] : []), new SharedToolReceipts(root, 's', 1), 's')
    expect(events.accept({ type: 'tool-started', id: 'a', name, arguments: {} })[0]).toMatchObject({ name })
    expect(events.accept({ type: 'tool-completed', id: 'a', output: 'Generated one image', isError: false })[0])
      .not.toHaveProperty('presentationMeta')
  })

  it('keeps a wrapper and produces one separate pair per authentic shared call', () => {
    const root = directory()
    const one = recordSharedToolResult(root, 's', 1, 'generate_image', { prompt: 'one' }, { ok: true, text: 'one', content, meta })
    const two = recordSharedToolResult(root, 's', 1, 'generate_image', { prompt: 'two' }, { ok: false, text: 'two', meta: { kind: 'failure' } })
    const events = mapper(root)
    events.accept({ type: 'tool-started', id: 'wrapper', name: 'functions.exec', arguments: { code: 'two calls' } })
    const output = events.accept({ type: 'tool-completed', id: 'wrapper', output: `${two}\n${one}`, isError: false })
    expect(output.map(event => event.type)).toEqual(['tool-completed', 'tool-started', 'tool-completed', 'tool-started', 'tool-completed'])
    expect(output[0]).toMatchObject({ id: 'wrapper', isError: false })
    expect(output[1]).toMatchObject({ name: 'generate_image', arguments: { prompt: 'two' }, historyItem: false })
    expect(output[2]).toMatchObject({ isError: true, presentationMeta: { kind: 'failure' } })
    expect(output[3]).toMatchObject({ name: 'generate_image', arguments: { prompt: 'one' } })
    expect(output[4]).toMatchObject({ content, presentationMeta: meta })
  })

  it('restores member cards without dropping image blocks on saved-row replay', () => {
    const root = directory()
    const args = { prompt: 'long prompt '.repeat(600) }
    const marker = recordSharedToolResult(root, 's', 1, 'generate_image', args, { ok: true, text: 'image', content, meta })
    const events = mapper(root)
    const activity = new MemberActivity()
    for (const event of events.accept({ type: 'tool-started', id: 'a', name: 'mcp__dsh_federated__dsh_tool_generate_image', arguments: args })) activity.accept(event)
    for (const event of events.accept({ type: 'tool-completed', id: 'a', output: marker, isError: false })) activity.accept(event)
    const rows = parseMemberActivityRows(JSON.parse(JSON.stringify(activity.process(false))))
    expect(rows[0]).toMatchObject({ kind: 'tool', name: 'generate_image', meta, content })
    const row = rows[0]
    if (row?.kind !== 'tool') throw new Error('missing tool row')
    expect(JSON.parse(row.args)).toEqual(args)
    expect(toolCardBlock({ ...row, callId: 'member:a', turn: 1, step: 1 })).toMatchObject({ phase: 'result', block: { content, meta } })
    const id = /result:(.*)\]/u.exec(marker)?.[1]
    expect(JSON.parse(readFileSync(join(root, 'shared-tool-results', `${id}.json`), 'utf8')).result.content).toEqual(content)
  })

  it('maps Run mcp_dsh_* builtin and shared tools in place and tolerates Antigravity toolSummary', () => {
    const root = directory()
    const queryArgs = { action: 'read', sessionId: 'session-1' }
    const queryMarker = recordSharedToolResult(root, 's', 1, 'dsh_session_query', queryArgs, { ok: true, text: '{"items":[]}' })
    const pluginArgs = { target: 'pdf' }
    const pluginMarker = recordSharedToolResult(root, 's', 1, 'latex_build', pluginArgs, { ok: true, text: 'built', meta: { pdf: 'main.pdf' } })

    const events = new SharedToolEventMapper('antigravity', new Set(['dsh_session_query', 'latex_build']), new SharedToolReceipts(root, 's', 1), 's')
    // Builtin dsh_session_query under short `dsh` namespace with Antigravity `Run ` + `toolSummary`: single in-place row
    expect(events.accept({
      type: 'tool-started',
      id: 'acp:1:q',
      name: 'Run mcp_dsh_dsh_session_query',
      arguments: { ...queryArgs, toolSummary: 'Read referenced DSH session' },
    })).toEqual([expect.objectContaining({ type: 'tool-started', id: 'acp:1:q', name: 'dsh_session_query' })])
    const queryDone = events.accept({ type: 'tool-completed', id: 'acp:1:q', output: `{"items":[]}\n\n${queryMarker}`, isError: false })
    expect(queryDone).toHaveLength(1)
    expect(queryDone[0]).toMatchObject({ type: 'tool-completed', id: 'acp:1:q', output: '{"items":[]}', isError: false })

    // Builtin dsh_skill_read under legacy `Run mcp_dsh-federated_` maps cleanly to `dsh_skill_read`
    expect(events.accept({
      type: 'tool-started',
      id: 'acp:1:s',
      name: 'Run mcp_dsh-federated_dsh_skill_read',
      arguments: { name: 'intelligent-ui', toolSummary: 'Read skill' },
    })).toEqual([expect.objectContaining({ type: 'tool-started', id: 'acp:1:s', name: 'dsh_skill_read' })])

    // Shared plugin tool under `Run mcp_dsh_dt_` with `toolSummary` replaces in place and preserves plugin presentationMeta
    expect(events.accept({
      type: 'tool-started',
      id: 'acp:1:l',
      name: 'Run mcp_dsh_dt_latex_build',
      arguments: { ...pluginArgs, toolSummary: 'Compile LaTeX' },
    })).toEqual([expect.objectContaining({ type: 'tool-started', id: 'acp:1:l', name: 'latex_build' })])
    const pluginDone = events.accept({ type: 'tool-completed', id: 'acp:1:l', output: `built\n\n${pluginMarker}`, isError: false })
    expect(pluginDone).toHaveLength(1)
    expect(pluginDone[0]).toMatchObject({ type: 'tool-completed', id: 'acp:1:l', output: 'built', presentationMeta: { pdf: 'main.pdf' } })
  })
})
