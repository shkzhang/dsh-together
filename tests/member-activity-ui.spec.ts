// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemberActivityRows } from '../src/client/MemberActivityRows.tsx'
import { toolviewLookup, type ToolviewEntry } from '../src/client/OfficialToolCard.tsx'
import { zh, type FederatedHarnessKey } from '../src/client/locales.ts'
import { memberToolCallId, type MemberActivitySnapshot } from '../src/team-activity.ts'
import { AUTO_APPROVE_REVIEWS_ROUTE } from '../src/invocations.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('member activity rows', () => {
  it('shows live and settled approvals only beside the matching member call', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    const host = document.createElement('div')
    const root = createRoot(host)
    const callId = memberToolCallId(1, 2, 'native')
    let status = 'reviewing'
    const request = vi.fn(async () => Response.json({ reviews: [{ callId, status, source: 'model' }] }))
    vi.stubGlobal('fetch', request)
    const rows = [{ kind: 'tool' as const, id: 'native', name: 'read', args: '{}' }]
    const props = { sessionId: 'child-id', turn: 1, rows, live: true, load: vi.fn(), t: (key: FederatedHarnessKey) => zh[key] }
    try {
      await act(async () => {
        root.render([createElement(MemberActivityRows, { ...props, key: 'older', step: 1 }),
          createElement(MemberActivityRows, { ...props, key: 'current', step: 2 })])
      })
      expect(request).toHaveBeenCalledOnce()
      expect(request).toHaveBeenCalledWith(`${AUTO_APPROVE_REVIEWS_ROUTE}?sessionId=child-id`, expect.anything())
      const timelines = host.querySelectorAll('section')
      expect(timelines[0]?.querySelector('[data-federated-review-inline]')).toBeNull()
      expect(timelines[1]?.querySelector('[data-federated-review-inline]')?.getAttribute('data-status')).toBe('reviewing')
      status = 'approved'
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
      expect(timelines[1]?.querySelector('[data-federated-review-inline]')?.getAttribute('data-status')).toBe('approved')
    } finally {
      await act(async () => { root.unmount() })
    }
    await vi.advanceTimersByTimeAsync(5_000)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('shows running tools, unfolds the settled details and keeps the saved row without polling', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    const host = document.createElement('div')
    const root = createRoot(host)
    const makeSnapshot = (settled: boolean): MemberActivitySnapshot => ({
      revision: settled ? 2 : 1,
      rows: [
        { kind: 'text', text: '先检查文件' },
        { kind: 'tool', name: 'read', args: '{"path":"fixture.txt"}',
          ...(settled ? { output: '读取失败', isError: true } : {}) },
      ],
    })
    const load = vi.fn(async (_turn: number, _step: number, after: number) => makeSnapshot(after === 1))
    const props = { turn: 1, step: 1, load, t: (key: FederatedHarnessKey) => zh[key] }
    try {
      await act(async () => { root.render(createElement(MemberActivityRows, { ...props, live: true, rows: null })) })
      expect(host.textContent).toContain('先检查文件read运行中')
      const disclosure = host.querySelector<HTMLElement>('[role="button"]')!
      await act(async () => { disclosure.click() })
      expect(host.textContent).toContain('fixture.txt')
      await act(async () => { await vi.advanceTimersByTimeAsync(500) })
      expect(host.textContent).toContain('读取失败')
      await act(async () => { disclosure.click() })
      expect(host.textContent).toContain('read失败')
      expect(load.mock.calls).toEqual([[1, 1, 0], [1, 1, 1]])

      await act(async () => { root.render(createElement(MemberActivityRows, { ...props, live: false, rows: makeSnapshot(true).rows })) })
      await act(async () => { await vi.advanceTimersByTimeAsync(500) })
      expect(load).toHaveBeenCalledTimes(2)
      expect(host.textContent).toContain('read失败')
    } finally {
      await act(async () => { root.unmount() })
    }
  })

  it('renders recorded calls on the Desktop card registered for their name and falls back when none fits', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    const root = createRoot(host)
    const seen: Record<string, unknown>[] = []
    const ReadCard = (props: Record<string, unknown>) => {
      seen.push(props)
      const block = props.block as { args: { text(key: string): string | undefined }; meta?: unknown; content?: { text: string }[] }
      return createElement('button', { 'data-card': 'read', onClick: () => (props.openFile as (path: string) => void)(block.args.text('file_path') ?? '') },
        `${String(props.phase)}:${block.args.text('file_path') ?? ''}:${(props.t as (key: string) => string)('card')}:${String(props.resolved)}`)
    }
    const Broken = () => { throw new Error('card failed') }
    const entries: ToolviewEntry[] = [
      { component: ReadCard, options: { key: 'read' }, locale: 'conversation', inject: ((sessionId: string) => ({ resolved: `r:${sessionId}` })) as never },
      { component: Broken, options: { key: 'bash' } },
      { component: ReadCard, options: { key: 'read_image' }, children: { 'tool.call.images': {} } },
    ]
    const openFile = vi.fn()
    const cards = { entryFor: toolviewLookup({ entriesOfSlot: () => entries })!, translate: (ns: string) => (key: string) => `${ns}.${key}`, home: () => '/home/u' }
    const chat = { sessionId: 's1', cwd: '/w', openFile, loadImage: () => undefined, useDisclosure: () => ({ open: false }), useContextMenu: () => ({}) }
    const rows = [
      { kind: 'tool' as const, id: 'c1', name: 'read', args: '{"file_path":"/w/a.ts"}', output: '1→x', isError: false, meta: { path: '/w/a.ts' } },
      { kind: 'tool' as const, id: 'c2', name: 'bash', args: '{"command":"ls"}', output: 'ok' },
      { kind: 'tool' as const, id: 'c3', name: 'read_image', args: '{}', output: 'img' },
      { kind: 'tool' as const, id: 'c4', name: 'mcp__x', args: '{}', output: 'done' },
    ]
    try {
      await act(async () => {
        root.render(createElement(MemberActivityRows, { turn: 2, step: 3, live: false, rows, load: vi.fn(),
          t: (key: FederatedHarnessKey) => zh[key], cards, chat }))
      })
      const card = host.querySelector<HTMLButtonElement>('[data-card="read"]')!
      expect(card.textContent).toBe('result:/w/a.ts:conversation.card:r:s1')
      expect(seen[0]).toMatchObject({ callId: 'federated-member:2:3:c1', toolName: 'read', cwd: '/w', home: '/home/u',
        block: { kind: 'tool-result', isError: false, meta: { path: '/w/a.ts' }, content: [{ type: 'text', text: '1→x' }] } })
      await act(async () => { card.click() })
      expect(openFile).toHaveBeenCalledWith('/w/a.ts')
      // The failing card, the card needing its own slot and the unregistered tool keep the plain rows.
      expect(host.querySelectorAll('[data-card]')).toHaveLength(1)
      expect(host.textContent).toContain('bash')
      expect(host.textContent).toContain('read_image')
      expect(host.textContent).toContain('mcp__x')
    } finally {
      await act(async () => { root.unmount() })
    }
  })
})
