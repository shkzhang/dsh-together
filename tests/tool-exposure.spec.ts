import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { federatedMcpLaunch, TOOL_CALL_TOOL, TOOL_SEARCH_TOOL } from '../src/federated-mcp.ts'
import {
  HARNESS_TOOL_EXPOSURE,
  isToolExposureMode,
  resolveToolExposure,
  summarizeToolCategories,
  toolExposurePrompt,
  unwrapFederatedProxyCall,
} from '../src/tool-exposure.ts'
import { resolveToolBundleHints } from '../src/plugin-bundles.ts'
import { acpToolDisplay } from '../src/providers/acp-tools.ts'
import { SharedToolEventMapper, SharedToolReceipts, recordSharedToolResult } from '../src/shared-tool-results.ts'
import { evaluateWorkspacePermission } from '../src/workspace-permission.ts'
import { registeredToolIds, toolDisplay } from '../src/client/toolDisplay.ts'
import { enToolTitles, zhToolTitles } from '../src/tool-titles.ts'
import { en, zh } from '../src/client/locales.ts'

describe('tool exposure policy and launch flags', () => {
  it('enables deferred-proxy for Antigravity and keeps other harnesses direct by default', () => {
    expect(resolveToolExposure('antigravity')).toBe('deferred-proxy')
    expect(HARNESS_TOOL_EXPOSURE.codex).toBe('direct')
    expect(HARNESS_TOOL_EXPOSURE.claude).toBe('direct')
    expect(HARNESS_TOOL_EXPOSURE.copilot).toBe('direct')
    expect(HARNESS_TOOL_EXPOSURE.opencode).toBe('direct')
    expect(resolveToolExposure('copilot', 'deferred')).toBe('deferred')
    expect(resolveToolExposure('antigravity', 'direct')).toBe('direct')
    expect(isToolExposureMode('direct')).toBe(true)
    expect(isToolExposureMode('deferred')).toBe(true)
    expect(isToolExposureMode('deferred-proxy')).toBe(true)
    expect(isToolExposureMode('unknown')).toBe(false)
  })

  it('builds concise dynamic category prompts with max-length capping and no hardcoded plugin names', () => {
    expect(toolExposurePrompt('direct')).toBeUndefined()
    const proxyPrompt = toolExposurePrompt('deferred-proxy')
    expect(proxyPrompt).toContain(TOOL_SEARCH_TOOL)
    expect(proxyPrompt).toContain(TOOL_CALL_TOOL)
    expect(proxyPrompt).toContain('without searching again')
    expect(proxyPrompt).not.toContain('LaTeX')
    expect(proxyPrompt).not.toContain('paper library')

    const dynamicPrompt = toolExposurePrompt('deferred-proxy', ['Image Gen', 'Image Gen', 'Computer Use', 'paper-library'])
    expect(dynamicPrompt).toContain('Image Gen, Computer Use, paper-library')

    const bounded = summarizeToolCategories([
      'Image Gen',
      'Computer Use',
      'Latex Workshop',
      'Google Drive',
      'Music Player',
      'Remote SSH',
    ], 45)
    expect(bounded).toBeDefined()
    expect(bounded!.length).toBeLessThanOrEqual(45)
    expect(bounded).toMatch(/\(\+\d+ more\)$/u)

    const deferredPrompt = toolExposurePrompt('deferred', ['Modsearch'])
    expect(deferredPrompt).toContain(TOOL_SEARCH_TOOL)
    expect(deferredPrompt).toContain('Modsearch')
    expect(deferredPrompt).not.toContain(TOOL_CALL_TOOL)
  })

  it('extracts plugin display groups and filtered package keywords for tool search attribution', () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'fh-plugin-kw-'))
    try {
      const pkgDir = join(profileDir, 'node_modules', 'dsh-notify-me')
      mkdirSync(join(pkgDir, 'lib'), { recursive: true })
      writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
        dsh: { profile: { bundles: ['dsh-notify-me'] } },
      }), 'utf8')
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
        name: 'dsh-notify-me',
        version: '1.0.0',
        displayName: 'Notify Me',
        keywords: ['dsh-plugin', 'deepseek-harness', 'desktop-notification', '桌面通知', 'feishu'],
      }), 'utf8')
      writeFileSync(join(pkgDir, 'lib', 'index.js'), "tools.register({ name: 'send_alert' })", 'utf8')

      const hints = resolveToolBundleHints({
        tools: [
          { name: 'send_alert', description: 'Send a user alert.' },
          { name: 'mcp__paper_library__find', description: 'Find papers.' },
        ],
        profileDir,
        cachePath: join(profileDir, 'cache.json'),
      })
      expect(hints.get('send_alert')).toEqual({
        group: 'Notify Me',
        plugin: 'dsh-notify-me',
        keywords: ['desktop-notification', '桌面通知', 'feishu'],
      })
      expect(hints.get('mcp__paper_library__find')).toEqual({
        group: 'paper_library',
        plugin: 'paper_library',
      })
    } finally {
      rmSync(profileDir, { recursive: true, force: true })
    }
  })

  it('passes --tool-exposure to federatedMcpLaunch only when non-direct', () => {
    const direct = federatedMcpLaunch({
      handoffDirectory: '/tmp/h',
      sessionId: 's1',
      tools: ['dsh_notes_read'],
      toolExposure: 'direct',
    })
    expect(direct?.args).not.toContain('--tool-exposure')
    expect(direct?.toolExposure).toBeUndefined()

    const proxy = federatedMcpLaunch({
      handoffDirectory: '/tmp/h',
      sessionId: 's1',
      tools: ['dsh_notes_read'],
      toolExposure: 'deferred-proxy',
    })
    expect(proxy?.args).toContain('--tool-exposure')
    expect(proxy?.args[proxy.args.indexOf('--tool-exposure') + 1]).toBe('deferred-proxy')
    expect(proxy?.toolExposure).toBe('deferred-proxy')
  })
})

describe('unwrapFederatedProxyCall', () => {
  it('unwraps Antigravity and MCP-prefixed dsh_tool_call invocations across wire, bare, and builtin targets', () => {
    expect(unwrapFederatedProxyCall('Run mcp_dsh_dsh_tool_call', {
      name: 'dt_generate_image',
      arguments: { prompt: 'cat', '"user@host"': 'ok' },
      toolSummary: 'Generate cat image',
    })).toEqual({
      name: 'mcp__dsh__dt_generate_image',
      wireName: 'dt_generate_image',
      arguments: { prompt: 'cat', 'user@host': 'ok' },
    })

    expect(unwrapFederatedProxyCall('mcp__dsh__dsh_tool_call', {
      name: 'mcp__paper_library__search_papers',
      arguments: '{"query":"diffusion"}',
    })).toEqual({
      name: 'mcp__dsh__dm_paper_library__search_papers',
      wireName: 'dm_paper_library__search_papers',
      arguments: { query: 'diffusion' },
    })

    expect(unwrapFederatedProxyCall('dsh_tool_call', {
      name: 'dsh_job_run',
      arguments: { command: 'npm test' },
    })).toEqual({
      name: 'mcp__dsh__dsh_job_run',
      wireName: 'dsh_job_run',
      arguments: { command: 'npm test' },
    })

    expect(unwrapFederatedProxyCall('dsh_tool_call', {
      name: 'generate_image',
    })).toEqual({
      name: 'mcp__dsh__dt_generate_image',
      wireName: 'dt_generate_image',
      arguments: {},
    })
  })

  it('rejects non-proxy calls and recursive proxy/search targets', () => {
    expect(unwrapFederatedProxyCall('Run mcp_dsh_dsh_tool_search', { query: 'image' })).toBeUndefined()
    expect(unwrapFederatedProxyCall('dsh_tool_call', { name: 'dsh_tool_call', arguments: {} })).toBeUndefined()
    expect(unwrapFederatedProxyCall('dsh_tool_call', { name: 'dsh_tool_search', arguments: {} })).toBeUndefined()
    expect(unwrapFederatedProxyCall('dsh_tool_call', { name: '' })).toBeUndefined()
    expect(unwrapFederatedProxyCall('dsh_tool_call', { name: 'dt_present', arguments: 'not-json' })).toBeUndefined()
  })
})

describe('transparent ACP display, receipts, permissions, and UI titles', () => {
  it('displays proxied ACP tool calls as the underlying DSH tool', () => {
    expect(acpToolDisplay({
      title: 'Run mcp_dsh_dsh_tool_call',
      kind: 'execute',
      rawInput: {
        name: 'dt_generate_image',
        arguments: { prompt: 'sunset' },
        toolSummary: 'Generate sunset',
      },
    }, '/work/repo')).toEqual({
      name: 'mcp__dsh__dt_generate_image',
      arguments: { prompt: 'sunset' },
    })
  })

  it('restores durable shared-tool receipts in place for proxied calls', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fh-proxy-receipt-'))
    try {
      const marker = recordSharedToolResult(
        dir,
        'sess-1',
        2,
        'generate_image',
        { prompt: 'forest' },
        { ok: true, text: 'image ready', meta: { width: 1024 } },
      )
      const mapper = new SharedToolEventMapper(
        'antigravity',
        new Set(['generate_image']),
        new SharedToolReceipts(dir, 'sess-1', 2),
        'sess-1',
      )
      const started = mapper.accept({
        type: 'tool-started',
        id: 'acp:1:call-1',
        name: 'Run mcp_dsh_dsh_tool_call',
        arguments: { name: 'dt_generate_image', arguments: { prompt: 'forest' }, toolSummary: 'gen' },
      })
      expect(started).toEqual([{
        type: 'tool-started',
        id: 'acp:1:call-1',
        name: 'generate_image',
        arguments: { prompt: 'forest' },
      }])
      const completed = mapper.accept({
        type: 'tool-completed',
        id: 'acp:1:call-1',
        output: `done\n${marker}`,
        isError: false,
      })
      expect(completed).toHaveLength(1)
      expect(completed[0]).toMatchObject({
        type: 'tool-completed',
        id: 'acp:1:call-1',
        output: 'image ready',
        isError: false,
        presentationMeta: { width: 1024 },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('allows dsh_tool_search in read-only mode and evaluates proxied targets by inner tool', () => {
    const readOnly = { sandbox: 'read-only' as const, approval: 'ask' as const, network: false, autoApprove: false }
    expect(evaluateWorkspacePermission({
      permission: readOnly,
      cwd: '/work/repo',
      toolName: 'Run mcp_dsh_dsh_tool_search',
      arguments: { query: 'latex' },
    })).toEqual({ decision: 'allow' })

    expect(evaluateWorkspacePermission({
      permission: readOnly,
      cwd: '/work/repo',
      toolName: 'Run mcp_dsh_dsh_tool_call',
      arguments: { name: 'dt_list_team_members', arguments: {} },
    })).toEqual({ decision: 'allow' })

    expect(evaluateWorkspacePermission({
      permission: readOnly,
      cwd: '/work/repo',
      toolName: 'Run mcp_dsh_dsh_tool_call',
      arguments: { name: 'dsh_job_run', arguments: { command: 'rm -rf tmp' } },
    }).decision).toBe('deny')
  })

  it('registers icons and bilingual titles for dsh_tool_search and dsh_tool_call', () => {
    expect(zhToolTitles['tool.dsh_tool_search']).toBeTruthy()
    expect(enToolTitles['tool.dsh_tool_search']).toBeTruthy()
    expect(zh['tool.dsh_tool_search']).toBeTruthy()
    expect(en['tool.dsh_tool_search']).toBeTruthy()
    expect(zh['tool.dsh_tool_call']).toBeTruthy()
    expect(en['tool.dsh_tool_call']).toBeTruthy()
    expect(registeredToolIds).toContain('mcp__dsh__dsh_tool_search')
    expect(registeredToolIds).toContain('Run mcp_dsh_dsh_tool_search')
    expect(registeredToolIds).toContain('mcp__dsh__dsh_tool_call')
    expect(toolDisplay('Run mcp_dsh_dsh_tool_search')?.title).toBe('tool.dsh_tool_search')
    expect(toolDisplay('mcp__dsh__dsh_tool_call')?.title).toBe('tool.dsh_tool_call')
  })
})
