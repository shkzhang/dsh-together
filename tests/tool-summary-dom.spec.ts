// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import {
  SUMMARY_MODE_ATTRIBUTE,
  SUMMARY_NODE_ATTRIBUTE,
  isOwnToolSummaryMutation,
  reconcileToolSummaries,
} from '../src/client/toolSummaryDom.ts'
import { sameReviews } from '../src/client/use-session-reviews.ts'
import { sameToolSummaries } from '../src/client/use-session-tool-summaries.ts'
import type { ToolSummaryRecord } from '../src/tool-summary-store.ts'

afterEach(() => {
  document.body.replaceChildren()
})

function record(callId: string, summary: string, toolName = 'bash'): ToolSummaryRecord {
  return { sessionId: 's1', callId, toolName, summary, locale: 'zh', createdAt: 1 }
}

describe('toolSummaryDom reconciliation', () => {
  it('replaces non-file tool summaries cleanly without mutating React text nodes and keeps clickable file links intact', () => {
    const root = document.createElement('div')
    root.setAttribute('data-conversation-content', '')
    root.innerHTML = `
      <div data-chat-call-id="c-bash">
        <div data-tool="bash" data-state="ok">
          <div data-disclosure-row>
            <span class="title_abc">Bash</span>
            <span class="sep_abc">·</span>
            <span class="summary_abc">git status -sb</span>
          </div>
        </div>
      </div>
      <div data-chat-call-id="c-read">
        <div data-tool="read" data-state="ok">
          <div data-disclosure-row>
            <span class="title_abc">读取</span>
            <button type="button" class="fileLink_abc">src/auto-approve.ts</button>
            <span class="summarySuffix_abc">L1-80</span>
          </div>
        </div>
      </div>
      <div data-chat-call-id="c-mcp">
        <div data-tool="federated-mcp" data-state="ok">
          <div class="row_xyz">
            <span class="title_xyz">读取笔记</span>
            <span class="summary_xyz">{}</span>
          </div>
        </div>
      </div>
      <div data-chat-call-id="c-handoff">
        <div data-tool="federated_handoff" data-state="ok">
          <div class="row_xyz"><span class="summary_xyz">DSH → Codex</span></div>
        </div>
      </div>
    `
    document.body.appendChild(root)

    const map = new Map<string, ToolSummaryRecord>([
      ['c-bash', record('c-bash', '检查 Git 状态与分支', 'bash')],
      ['c-read', record('c-read', '阅读自动审批实现', 'read')],
      ['c-mcp', record('c-mcp', '读取会话共享笔记', 'dsh_notes_read')],
      ['c-handoff', record('c-handoff', '不应覆盖交接卡', 'federated_handoff')],
    ])

    reconcileToolSummaries(root, map)

    // Native bash row: replace mode, original React summary untouched, tooltip holds raw command.
    const bashRow = root.querySelector('[data-chat-call-id="c-bash"] [data-disclosure-row]')!
    expect(bashRow.getAttribute(SUMMARY_MODE_ATTRIBUTE)).toBe('replace')
    expect(bashRow.querySelector('.summary_abc')?.textContent).toBe('git status -sb')
    const bashBadge = bashRow.querySelector(`[${SUMMARY_NODE_ATTRIBUTE}]`)!
    expect(bashBadge.getAttribute(SUMMARY_NODE_ATTRIBUTE)).toBe('replace')
    expect(bashBadge.textContent).toBe('检查 Git 状态与分支')
    expect(bashBadge.getAttribute('title')).toBe('git status -sb')

    // Native read row: append mode keeps clickable fileLink and inserts summary right after it.
    const readRow = root.querySelector('[data-chat-call-id="c-read"] [data-disclosure-row]')!
    expect(readRow.getAttribute(SUMMARY_MODE_ATTRIBUTE)).toBe('append')
    const fileLink = readRow.querySelector('.fileLink_abc')!
    expect(fileLink.textContent).toBe('src/auto-approve.ts')
    expect(fileLink.nextElementSibling?.getAttribute(SUMMARY_NODE_ATTRIBUTE)).toBe('append')
    expect(fileLink.nextElementSibling?.textContent).toBe('阅读自动审批实现')

    // Federated MCP card gets replaced cleanly too.
    const mcpRow = root.querySelector('[data-chat-call-id="c-mcp"] .row_xyz')!
    expect(mcpRow.getAttribute(SUMMARY_MODE_ATTRIBUTE)).toBe('replace')
    expect(mcpRow.querySelector(`[${SUMMARY_NODE_ATTRIBUTE}]`)?.textContent).toBe('读取会话共享笔记')

    // Handoff card stays untouched.
    expect(root.querySelector(`[data-chat-call-id="c-handoff"] [${SUMMARY_NODE_ATTRIBUTE}]`)).toBeNull()

    // Idempotent second pass reuses the exact same badge node.
    reconcileToolSummaries(root, map)
    expect(bashRow.querySelector(`[${SUMMARY_NODE_ATTRIBUTE}]`)).toBe(bashBadge)

    // Clearing summaries removes all injected badges and attributes cleanly.
    reconcileToolSummaries(root, new Map())
    expect(root.querySelector(`[${SUMMARY_NODE_ATTRIBUTE}]`)).toBeNull()
    expect(root.querySelector(`[${SUMMARY_MODE_ATTRIBUTE}]`)).toBeNull()
  })

  it('identifies own summary mutations and deduplicates equal review/summary snapshots', () => {
    const badge = document.createElement('span')
    badge.setAttribute(SUMMARY_NODE_ATTRIBUTE, 'replace')
    const other = document.createElement('div')
    expect(isOwnToolSummaryMutation([{
      type: 'childList',
      target: document.body,
      addedNodes: [badge] as unknown as NodeList,
      removedNodes: [] as unknown as NodeList,
    } as MutationRecord])).toBe(true)
    expect(isOwnToolSummaryMutation([{
      type: 'childList',
      target: document.body,
      addedNodes: [other] as unknown as NodeList,
      removedNodes: [] as unknown as NodeList,
    } as MutationRecord])).toBe(false)

    const revA = [{ callId: 'c1', status: 'approved' as const, source: 'model' as const, rationale: 'safe' }]
    const revB = [{ callId: 'c1', status: 'approved' as const, source: 'model' as const, rationale: 'safe' }]
    const revC = [{ callId: 'c1', status: 'denied' as const, source: 'model' as const, rationale: 'unsafe' }]
    expect(sameReviews(revA, revB)).toBe(true)
    expect(sameReviews(revA, revC)).toBe(false)

    expect(sameToolSummaries([record('c1', '摘要 A')], [record('c1', '摘要 A')])).toBe(true)
    expect(sameToolSummaries([record('c1', '摘要 A')], [record('c1', '摘要 B')])).toBe(false)
  })
})
