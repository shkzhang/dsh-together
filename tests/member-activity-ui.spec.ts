// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemberActivityRows } from '../src/client/MemberActivityRows.tsx'
import { zh, type FederatedHarnessKey } from '../src/client/locales.ts'
import type { MemberActivitySnapshot } from '../src/team-activity.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('member activity rows', () => {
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
})
