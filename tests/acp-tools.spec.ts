import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { acpToolDisplay, acpToolReady, mergeAcpTool, type AcpToolState } from '../src/providers/acp-tools.ts'

const cwd = '/work/repo'
const show = (state: AcpToolState) => acpToolDisplay(state, cwd)

describe('ACP tool cards', () => {
  it('shows file reads from each product as clickable read cards', () => {
    // Antigravity titles a read with a relative path and sends the absolute one as Path.
    expect(show({ kind: 'read', title: 'File ../../tmp/s01.png', rawInput: { Path: '/tmp/s01.png' } }))
      .toEqual({ name: 'read', arguments: { file_path: '/tmp/s01.png' } })
    expect(show({ title: 'File plugins/a/locales.ts', rawInput: { Path: 'plugins/a/locales.ts', StartLine: 10, EndLine: 29 } }))
      .toEqual({ name: 'read', arguments: { file_path: resolve(cwd, 'plugins/a/locales.ts'), offset: 10, limit: 20 } })
    expect(show({ title: 'read_file', rawInput: { target_file: 'src/x.ts', limit: 40 } }))
      .toEqual({ name: 'read', arguments: { file_path: resolve(cwd, 'src/x.ts'), limit: 40 } })
    expect(show({ kind: 'read', title: 'Read SKILL.md', rawInput: { path: '/u/SKILL.md' } }))
      .toEqual({ name: 'read', arguments: { file_path: '/u/SKILL.md' } })
    expect(show({ kind: 'read', title: 'Viewing ...docs/architecture.md', rawInput: { path: '/w/docs/architecture.md', view_range: [5, 9] } }))
      .toEqual({ name: 'read', arguments: { file_path: '/w/docs/architecture.md', offset: 5, limit: 5 } })
    expect(show({ kind: 'read', title: 'read', locations: [{ path: '/w/a.ts', line: 3 }] }))
      .toEqual({ name: 'read', arguments: { file_path: '/w/a.ts', offset: 3 } })
  })

  it('shows edits and writes from diffs and product fields', () => {
    expect(show({ kind: 'edit', title: 'edit', content: [{ type: 'diff', path: '/w/a.ts', oldText: 'a', newText: 'b' }] }))
      .toEqual({ name: 'edit', arguments: { file_path: '/w/a.ts', old_string: 'a', new_string: 'b' } })
    expect(show({ kind: 'edit', title: 'write', content: [{ type: 'diff', path: '/w/new.ts', oldText: null, newText: 'x' }] }))
      .toEqual({ name: 'write', arguments: { file_path: '/w/new.ts', content: 'x' } })
    expect(show({ title: 'File ../drive.mjs', rawInput: { Path: '/tmp/drive.mjs', Target: 'old', Replacement: 'new' } }))
      .toEqual({ name: 'edit', arguments: { file_path: '/tmp/drive.mjs', old_string: 'old', new_string: 'new' } })
    expect(show({ title: 'File ../build.py', rawInput: { Path: '/tmp/build.py', Content: 'print(1)', Overwrite: true } }))
      .toEqual({ name: 'write', arguments: { file_path: '/tmp/build.py', content: 'print(1)' } })
  })

  it('shows commands, searches and web calls through their cards', () => {
    expect(show({ title: 'cd /tmp && ls', rawInput: { CommandLine: 'cd /tmp && ls', toolSummary: 'List files', WaitMsBeforeAsync: 500 } }))
      .toEqual({ name: 'bash', arguments: { command: 'cd /tmp && ls', description: 'List files' } })
    expect(show({ kind: 'execute', title: 'shell', rawInput: { command: ['git', 'status'], cwd: '/w' } }))
      .toEqual({ name: 'bash', arguments: { command: 'git status', workdir: '/w' } })
    // Meaningful ACP title and explanation/summary fields map to bash description; raw echoes stay filtered.
    expect(show({ kind: 'execute', title: 'Check git status and branch', rawInput: { command: 'git status -sb' } }))
      .toEqual({ name: 'bash', arguments: { command: 'git status -sb', description: 'Check git status and branch' } })
    expect(show({ kind: 'execute', title: 'Run git status -sb', rawInput: { command: 'git status -sb' } }))
      .toEqual({ name: 'bash', arguments: { command: 'git status -sb' } })
    expect(show({ kind: 'execute', title: 'terminal', rawInput: { command: 'pnpm test', explanation: 'Run test suite' } }))
      .toEqual({ name: 'bash', arguments: { command: 'pnpm test', description: 'Run test suite' } })
    expect(show({ kind: 'search', title: 'grep', rawInput: { pattern: 'TODO', path: 'src' } }))
      .toEqual({ name: 'grep', arguments: { pattern: 'TODO', path: resolve(cwd, 'src') } })
    expect(show({ kind: 'search', title: 'Find', rawInput: { pattern: '**/*.ts' } }))
      .toEqual({ name: 'glob', arguments: { pattern: '**/*.ts' } })
    expect(show({ kind: 'search', title: '"DeepSeek-V3 release date" on Web', rawInput: { query: 'DeepSeek-V3 release date' } }))
      .toEqual({ name: 'web_search', arguments: { queries: ['DeepSeek-V3 release date'] } })
    expect(show({ kind: 'fetch', title: 'webfetch', rawInput: { url: 'https://example.com' } }))
      .toEqual({ name: 'web_fetch', arguments: { url: 'https://example.com' } })
  })

  it('shows product subagent launches in the DSH subagent group', () => {
    expect(show({ kind: 'think', title: 'task', rawInput: { description: 'Scan docs', prompt: 'List the docs', subagent_type: 'general' } }))
      .toEqual({ name: 'subagent_task', arguments: { description: 'Scan docs', prompt: 'List the docs', subagent_type: 'general' } })
    expect(show({ title: 'Agent: review', rawInput: { prompt: 'Review the diff' } }))
      .toEqual({ name: 'subagent_task', arguments: { prompt: 'Review the diff' } })
    // A read whose input happens to carry an `agent` field stays a read.
    expect(show({ kind: 'read', title: 'read', rawInput: { filePath: '/w/a.ts', agent: 'x' } }).name).toBe('read')
    expect(show({ title: 'Run mcp_x_task', rawInput: { subagent_type: 'x' } }).name).toBe('Run mcp_x_task')
  })

  it('keeps MCP and other product calls as they are', () => {
    const open = { title: 'Run mcp_dsh-federated_dsh_open_file', rawInput: { path: 'a.ts', toolSummary: 'open' } }
    expect(show(open)).toEqual({ name: open.title, arguments: open.rawInput })
    expect(show({ title: 'Run update_steps', rawInput: { steps: [] } })).toEqual({ name: 'Run update_steps', arguments: { steps: [] } })
    expect(show({ kind: 'think', title: 'Update TODOs' })).toEqual({ name: 'Update TODOs', arguments: {} })
    expect(show({ kind: 'read', title: 'read' })).toEqual({ name: 'read', arguments: {} })
  })

  it('waits for input that arrives in a later update', () => {
    let state = mergeAcpTool(undefined, { toolCallId: 't', title: 'read', kind: 'read', status: 'pending', rawInput: {} })
    expect(acpToolReady(state)).toBe(false)
    state = mergeAcpTool(state, { toolCallId: 't', status: 'pending', rawInput: { filePath: '/w/a.ts' } })
    expect(acpToolReady(state)).toBe(true)
    expect(show(state)).toEqual({ name: 'read', arguments: { file_path: '/w/a.ts' } })
    expect(acpToolReady(mergeAcpTool(undefined, { status: 'in_progress' }))).toBe(true)
  })
})
