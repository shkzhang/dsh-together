// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { notesEntries, serializeNotes } from '../src/notes-entries.ts'
import { NotesPanel } from '../src/client/NotesPanel.tsx'
import { en, zh } from '../src/client/locales.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => ({
  ...await import('../../../packages/client/ui-primitives/src/icons/index.tsx'),
  SegmentedTabs: (await import('../../../packages/client/ui-primitives/src/SegmentedTabs.tsx')).SegmentedTabs,
}))

const PROJECT = [
  '# 项目笔记（已压缩）',
  '',
  '> 保留当前事实。',
  '',
  '## 环境与工作方式',
  '',
  '长期事实 `pnpm` 正文。',
  '',
  '## 2026-11-18 15:32 · 2026-11-18 · Intelligent UI 要点',
  '',
  'GenUI 正文',
  '',
  '## 2026-11-20 13:36',
  '',
  '- 新建技能 `ccf`',
  '',
].join('\n')

describe('notes entries', () => {
  it('round-trips the preamble and every section unchanged', () => {
    const entries = notesEntries(PROJECT)
    expect(entries.map(entry => entry.heading)).toEqual(['', '环境与工作方式', '2026-11-18 15:32 · 2026-11-18 · Intelligent UI 要点', '2026-11-20 13:36'])
    expect(serializeNotes(entries)).toBe(PROJECT.trimEnd() + '\n')
    expect(serializeNotes([])).toBe('')
  })
})

describe('NotesPanel', () => {
  let container: HTMLDivElement
  let root: Root
  let files: Record<string, string>
  let versions: Record<string, string>
  const puts: string[] = []

  beforeEach(() => {
    files = { session: '', project: PROJECT }
    versions = { session: '2026-11-29T14:31:00.000Z', project: '2026-11-29T14:31:00.000Z' }
    puts.length = 0
    vi.stubGlobal('fetch', vi.fn(async (url: URL, init?: RequestInit) => {
      const scope = url.searchParams.get('scope')!
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { content: string; expectedUpdatedAt?: string | null }
        if (body.expectedUpdatedAt !== versions[scope]) return Response.json({ code: 'notes-conflict' }, { status: 409 })
        files[scope] = body.content
        versions[scope] = new Date(Date.parse(versions[scope]!) + 1000).toISOString()
        puts.push(files[scope]!)
        return Response.json({ ok: true })
      }
      return Response.json({ content: files[scope], updatedAt: versions[scope] })
    }))
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    container.remove()
    vi.unstubAllGlobals()
  })

  const render = async (t?: (key: keyof typeof zh) => string) => {
    await act(async () => { root.render(createElement(NotesPanel, { sessionId: 's1', ...t === undefined ? {} : { t } })) })
    await act(async () => { await Promise.resolve() })
  }
  const tab = (index: number) => container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index]!
  const rows = () => [...container.querySelectorAll<HTMLButtonElement>('[aria-expanded]')]
  const titles = () => rows().map(row => row.querySelector('span')?.textContent)
  const click = async (element: HTMLElement) => { await act(async () => { element.click() }) }
  const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === text)!

  it('lists sections with the preamble title, local stamps and no repeated stamp in titles', async () => {
    await render()
    expect(container.textContent).toContain(zh['notes.empty'])
    await click(tab(1))
    expect(titles()).toEqual(['项目笔记（已压缩）', '环境与工作方式', 'Intelligent UI 要点', '新建技能 ccf'])
    expect(container.querySelectorAll('time')).toHaveLength(2)
    expect(container.querySelector('time')?.getAttribute('title')).toBe('2026-11-18 15:32 UTC')
    expect(container.textContent).toContain('4 条')
  })

  it('follows the bound locale', async () => {
    await render(key => en[key])
    expect(tab(0).textContent).toBe(en['notes.sessionTab'])
    expect(container.textContent).toContain(en['notes.empty'])
  })

  it('filters by heading or body text', async () => {
    await render()
    await click(tab(1))
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!
    await act(async () => { Simulate.change(search, { target: { value: 'genui' } as HTMLInputElement }) })
    expect(titles()).toEqual(['Intelligent UI 要点'])
    expect(container.textContent).toContain('GenUI 正文')
    await act(async () => { Simulate.change(search, { target: { value: 'missing' } as HTMLInputElement }) })
    expect(container.textContent).toContain(zh['notes.noMatch'])
  })

  it('edits one section in place and keeps the preamble and other sections byte-identical', async () => {
    await render()
    await click(tab(1))
    await click(rows()[2]!)
    await click(button(zh['notes.edit']))
    const [title] = container.querySelectorAll<HTMLInputElement>('input:not([type])')
    const body = container.querySelector<HTMLTextAreaElement>('textarea')!
    expect(title!.value).toBe('Intelligent UI 要点')
    await act(async () => { Simulate.change(title!, { target: { value: '新标题' } as HTMLInputElement }) })
    await act(async () => { Simulate.change(body, { target: { value: '新正文' } as HTMLTextAreaElement }) })
    await click(button(zh['notes.save']))
    expect(puts).toEqual([PROJECT.replace('2026-11-18 15:32 · 2026-11-18 · Intelligent UI 要点\n\nGenUI 正文', '2026-11-18 15:32 · 新标题\n\n新正文')])
  })

  it('refuses to overwrite notes written elsewhere, reloads them and keeps the draft', async () => {
    await render()
    await click(tab(1))
    await click(rows()[2]!)
    await click(button(zh['notes.edit']))
    const body = container.querySelector<HTMLTextAreaElement>('textarea')!
    await act(async () => { Simulate.change(body, { target: { value: '我的修改' } as HTMLTextAreaElement }) })
    // A notes tool call prepends nothing but appends a new entry while the editor is open.
    files.project = `${PROJECT}\n## 2026-11-29 14:50 · 模型追加\n\n新进展\n`
    versions.project = '2026-11-29T14:50:00.000Z'
    await click(button(zh['notes.save']))
    expect(puts).toEqual([])
    expect(container.textContent).toContain(zh['notes.conflict'])
    expect(titles()).toContain('模型追加')
    expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('我的修改')
    await click(button(zh['notes.save']))
    expect(notesEntries(puts[0]!).map(entry => entry.heading)).toContain('2026-11-29 14:50 · 模型追加')
    expect(puts[0]).toContain('我的修改')
  })

  it('deletes only after a confirming second click', async () => {
    await render()
    await click(tab(1))
    await click(rows()[1]!)
    await click(button(zh['notes.delete']))
    expect(puts).toEqual([])
    await click(button(zh['notes.deleteConfirm']))
    expect(notesEntries(puts[0]!).map(entry => entry.heading)).toEqual(['', '2026-11-18 15:32 · 2026-11-18 · Intelligent UI 要点', '2026-11-20 13:36'])
    expect(puts[0]!.startsWith('# 项目笔记（已压缩）\n\n> 保留当前事实。\n\n## ')).toBe(true)
  })

  it('appends a stamped entry after the existing text', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-29T14:40:00Z'))
    try {
      await render()
      await click(container.querySelector<HTMLButtonElement>(`[aria-label="${zh['notes.add']}"]`)!)
      const body = container.querySelector<HTMLTextAreaElement>('textarea')!
      await act(async () => { Simulate.change(body, { target: { value: '进展' } as HTMLTextAreaElement }) })
      await click(button(zh['notes.save']))
      expect(puts).toEqual(['## 2026-11-29 14:40\n\n进展\n'])
    } finally {
      vi.useRealTimers()
    }
  })
})
