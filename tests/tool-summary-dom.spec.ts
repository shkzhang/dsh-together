// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import {
  SUMMARY_MODE_ATTRIBUTE,
  SUMMARY_NODE_ATTRIBUTE,
  THINK_SUMMARY_MODE_ATTRIBUTE,
  THINK_SUMMARY_NODE_ATTRIBUTE,
  THINK_SUMMARY_PREFIX_ATTRIBUTE,
  THINK_SUMMARY_TEXT_ATTRIBUTE,
  classifyToolSummaryMutations,
  isOwnToolSummaryMutation,
  parseAssistantStepKey,
  reconcileThinkingSummaries,
  reconcileToolSummaries,
} from '../src/client/toolSummaryDom.ts'
import { THINKING_SUMMARY_TOOL_NAME } from '../src/invocations.ts'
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

  it('reconciles settled thinking summaries as 已思考/Thought XXXX while leaving running thoughts untouched', () => {
    expect(parseAssistantStepKey('14:assistant-step1:2')).toEqual({ turn: 1, step: 2 })
    expect(parseAssistantStepKey('12:user-message1')).toBeUndefined()

    const root = document.createElement('div')
    root.setAttribute('data-conversation-content', '')
    root.innerHTML = `
      <div data-chat-node-key="14:assistant-step1:2" data-chat-flow-kind="assistant-step">
        <div data-variant="think" data-state="ok" data-preview="true">
          <div data-disclosure-row>
            <span class="_2eCYlW_leading ijfCxa_leading">icon</span>
            <span class="_2OeeeW_root">
              <span class="_2OeeeW_content">
                <span class="_2OeeeW_text _2eCYlW_title ijfCxa_title">思考</span>
                <span class="ijfCxa_separator" data-shimmer-decoration="true"></span>
                <span class="ijfCxa_summary"><span class="ijfCxa_summaryText"><span class="_2OeeeW_text">原始首行思考</span></span></span>
              </span>
            </span>
          </div>
        </div>
        <div data-variant="think" data-state="ok" data-expanded="true">
          <div data-disclosure-row aria-expanded="true">
            <span class="_2eCYlW_leading ijfCxa_leading">icon</span>
            <span class="_2OeeeW_root">
              <span class="_2OeeeW_content">
                <span class="_2OeeeW_text _2eCYlW_title ijfCxa_title">Think</span>
              </span>
            </span>
          </div>
        </div>
      </div>
      <div data-chat-node-key="14:assistant-step2:1" data-chat-flow-kind="assistant-step">
        <div data-variant="think" data-state="running" data-preview="true">
          <div data-disclosure-row>
            <span class="_2eCYlW_leading ijfCxa_leading">icon</span>
            <span class="_2OeeeW_root" data-shimmer="true">
              <span class="_2OeeeW_content">
                <span class="_2OeeeW_text _2eCYlW_title ijfCxa_title">思考</span>
                <span class="ijfCxa_summary"><span class="ijfCxa_summaryText">流式思考中</span></span>
              </span>
            </span>
          </div>
        </div>
      </div>
    `
    document.body.appendChild(root)

    const zhRecord: ToolSummaryRecord = {
      sessionId: 's1',
      callId: 'think:1:2:0',
      toolName: THINKING_SUMMARY_TOOL_NAME,
      summary: '排查端口冲突原因',
      locale: 'zh',
      createdAt: 1,
    }
    const enRecord: ToolSummaryRecord = {
      sessionId: 's1',
      callId: 'think:1:2:1',
      toolName: THINKING_SUMMARY_TOOL_NAME,
      summary: 'Check port conflict',
      locale: 'en',
      createdAt: 2,
    }
    const runningRecord: ToolSummaryRecord = {
      sessionId: 's1',
      callId: 'think:2:1:0',
      toolName: THINKING_SUMMARY_TOOL_NAME,
      summary: '不应覆盖流式思考',
      locale: 'zh',
      createdAt: 3,
    }
    const map = new Map<string, ToolSummaryRecord>([
      [zhRecord.callId, zhRecord],
      [enRecord.callId, enRecord],
      [runningRecord.callId, runningRecord],
    ])

    reconcileThinkingSummaries(root, map)

    const thinkRows = root.querySelectorAll('[data-variant="think"] [data-disclosure-row]')
    const row0 = thinkRows[0]!
    expect(row0.getAttribute(THINK_SUMMARY_MODE_ATTRIBUTE)).toBe('replace')
    const badge0 = row0.querySelector(`[${THINK_SUMMARY_NODE_ATTRIBUTE}]`)!
    expect(badge0.querySelector(`[${THINK_SUMMARY_PREFIX_ATTRIBUTE}]`)?.textContent).toBe('已思考')
    expect(badge0.querySelector(`[${THINK_SUMMARY_TEXT_ATTRIBUTE}]`)?.textContent).toBe('排查端口冲突原因')
    expect(badge0.getAttribute('title')).toBe('原始首行思考')

    // Native TextShimmer wrapper is targeted for hiding in both collapsed and expanded rows,
    // while leading icon and our injected badge remain untouched.
    const hiddenSelector = `[data-variant='think'][data-state='ok'] [data-disclosure-row][${THINK_SUMMARY_MODE_ATTRIBUTE}='replace'] > :not([class*='leading']):not([${THINK_SUMMARY_NODE_ATTRIBUTE}])`
    expect(Array.from(root.querySelectorAll(hiddenSelector)).map(el => el.className)).toEqual([
      '_2OeeeW_root',
      '_2OeeeW_root',
    ])

    const row1 = thinkRows[1]!
    const badge1 = row1.querySelector(`[${THINK_SUMMARY_NODE_ATTRIBUTE}]`)!
    expect(badge1.querySelector(`[${THINK_SUMMARY_PREFIX_ATTRIBUTE}]`)?.textContent).toBe('Thought')
    expect(badge1.querySelector(`[${THINK_SUMMARY_TEXT_ATTRIBUTE}]`)?.textContent).toBe('Check port conflict')
    expect(badge1.getAttribute('title')).toBe('Thought Check port conflict')

    // Running thinking block stays completely untouched.
    const runningRow = thinkRows[2]!
    expect(runningRow.getAttribute(THINK_SUMMARY_MODE_ATTRIBUTE)).toBeNull()
    expect(runningRow.querySelector(`[${THINK_SUMMARY_NODE_ATTRIBUTE}]`)).toBeNull()

    // Idempotent second pass reuses the exact same badge node.
    reconcileThinkingSummaries(root, map)
    expect(row0.querySelector(`[${THINK_SUMMARY_NODE_ATTRIBUTE}]`)).toBe(badge0)

    // MutationObserver filter recognizes our thinking badge nodes and attributes.
    expect(isOwnToolSummaryMutation([{
      type: 'childList',
      target: row0,
      addedNodes: [badge0] as unknown as NodeList,
      removedNodes: [] as unknown as NodeList,
    } as MutationRecord])).toBe(true)
    expect(isOwnToolSummaryMutation([{
      type: 'attributes',
      target: row0,
      attributeName: THINK_SUMMARY_MODE_ATTRIBUTE,
      addedNodes: [] as unknown as NodeList,
      removedNodes: [] as unknown as NodeList,
    } as MutationRecord])).toBe(true)

    // Clearing removes all thinking summary badges and attributes.
    reconcileThinkingSummaries(root, new Map())
    expect(root.querySelector(`[${THINK_SUMMARY_NODE_ATTRIBUTE}]`)).toBeNull()
    expect(root.querySelector(`[${THINK_SUMMARY_MODE_ATTRIBUTE}]`)).toBeNull()
  })

  it('ignores streaming prose, code, and running thinking previews while catching tool and settled thinking changes', () => {
    const root = document.createElement('div')
    root.innerHTML = `
      <div data-chat-group-part="response">
        <div class="markdown"><p>streaming text</p><pre><code>const x = 1</code></pre></div>
      </div>
      <div data-chat-node-key="14:assistant-step1:1" data-chat-flow-kind="assistant-step">
        <div data-variant="think" data-state="running">
          <div data-disclosure-row>
            <span class="_2eCYlW_leading">icon</span>
            <span class="_2OeeeW_root"><span class="_2OeeeW_content"><span class="ijfCxa_summaryText">streaming...</span></span></span>
          </div>
          <div class="ijfCxa_thinkBody"><p>expanded reasoning</p></div>
        </div>
      </div>
      <div data-chat-call-id="c-1">
        <div data-tool="bash" data-state="running">
          <div data-disclosure-row><span class="summary_abc">npm test</span></div>
        </div>
      </div>
    `
    document.body.appendChild(root)

    // 1. Streaming prose & code mutations trigger zero scans / zero wakes.
    const proseP = root.querySelector('[data-chat-group-part="response"] p')!
    const codeEl = root.querySelector('code')!
    const proseChunk = document.createElement('span')
    expect(classifyToolSummaryMutations([
      { type: 'childList', target: proseP, addedNodes: [proseChunk] as unknown as NodeList, removedNodes: [] as unknown as NodeList } as MutationRecord,
      { type: 'childList', target: codeEl, addedNodes: [document.createTextNode('2')] as unknown as NodeList, removedNodes: [] as unknown as NodeList } as MutationRecord,
    ])).toEqual({ tools: false, thinking: false, wakeTools: false, wakeThinking: false })

    // 2. Streaming expanded thinking body & live running thinking preview trigger zero scans / zero wakes.
    const thinkBodyP = root.querySelector('.ijfCxa_thinkBody p')!
    const runningSummary = root.querySelector('.ijfCxa_summaryText')!
    expect(classifyToolSummaryMutations([
      { type: 'childList', target: thinkBodyP, addedNodes: [document.createTextNode('more')] as unknown as NodeList, removedNodes: [] as unknown as NodeList } as MutationRecord,
      { type: 'childList', target: runningSummary, addedNodes: [document.createTextNode('more')] as unknown as NodeList, removedNodes: [] as unknown as NodeList } as MutationRecord,
    ])).toEqual({ tools: false, thinking: false, wakeTools: false, wakeThinking: false })

    // 3. Thinking row settling (`data-state` attribute change) targets only thinking.
    const thinkRoot = root.querySelector('[data-variant="think"]')!
    expect(classifyToolSummaryMutations([
      { type: 'attributes', target: thinkRoot, attributeName: 'data-state', addedNodes: [] as unknown as NodeList, removedNodes: [] as unknown as NodeList } as MutationRecord,
    ])).toEqual({ tools: false, thinking: true, wakeTools: false, wakeThinking: true })

    // 4. Newly inserted tool call row targets only tools.
    const newTool = document.createElement('div')
    newTool.setAttribute('data-chat-call-id', 'c-2')
    expect(classifyToolSummaryMutations([
      { type: 'childList', target: root, addedNodes: [newTool] as unknown as NodeList, removedNodes: [] as unknown as NodeList } as MutationRecord,
    ])).toEqual({ tools: true, thinking: false, wakeTools: true, wakeThinking: false })

    // 5. Newly inserted response block is skipped without scanning its subtree.
    const newResponse = document.createElement('div')
    newResponse.setAttribute('data-chat-group-part', 'response')
    newResponse.innerHTML = '<p>hello world</p>'
    expect(classifyToolSummaryMutations([
      { type: 'childList', target: root, addedNodes: [newResponse] as unknown as NodeList, removedNodes: [] as unknown as NodeList } as MutationRecord,
    ])).toEqual({ tools: false, thinking: false, wakeTools: false, wakeThinking: false })
  })
})
