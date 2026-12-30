// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HarnessRunLayer, type HarnessRunLayerProps } from '../src/client/HarnessRunLayer.tsx'
import type { HarnessId } from '../src/contracts.ts'

import { HARNESS_SETTINGS_CHANGED } from '../src/client/settingsState.ts'

const mounted: Root[] = []
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ settings: { appearance: { runAnimation: 'spin' } } })))
  vi.useFakeTimers()
})
afterEach(async () => {
  await act(async () => { for (const root of mounted.splice(0).reverse()) root.unmount() })
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function conversation(parent: Element = document.body): HTMLDivElement {
  const root = document.createElement('div')
  root.setAttribute('data-conversation-content', '')
  root.innerHTML = '<span class="runningIcon"><span class="runningWhale"></span></span>'
  parent.append(root)
  return root
}

async function mount(root: Element, harness: HarnessId): Promise<Root> {
  const seat = document.createElement('div')
  root.append(seat)
  const react = createRoot(seat)
  mounted.push(react)
  await act(async () => { react.render(createElement(HarnessRunLayer, {
    useProjection: (() => ({ selected: { harness, mode: 'default' }, providers: [], answers: {} })) as HarnessRunLayerProps['useProjection'],
    t: key => key,
  })) })
  return react
}

describe('running layer ownership', () => {
  it('checks inserted subtrees and replaced icon contents without rescanning the conversation', async () => {
    const root = conversation()
    await mount(root, 'codex')
    const scan = vi.spyOn(root, 'querySelectorAll')
    const row = document.createElement('div')
    row.innerHTML = '<span class="runningIcon"><span class="runningWhale"></span></span>'
    const box = row.firstElementChild!
    const mark = '[data-run-harness="codex"]'
    await act(async () => { root.append('new text', row) })
    expect(box.querySelectorAll(mark)).toHaveLength(1)
    const replacement = document.createElement('span')
    await act(async () => { box.replaceChildren(replacement) })
    expect(box.querySelectorAll(mark)).toHaveLength(1)
    expect(replacement.style.visibility).toBe('hidden')
    const extra = document.createElement('span')
    await act(async () => { row.append(extra) })
    await act(async () => { extra.className = 'runningIcon' })
    expect(extra.querySelectorAll(mark)).toHaveLength(1)
    const child = conversation()
    await act(async () => { root.append(child) })
    expect(child.querySelector(mark)).toBeNull()
    expect(scan).not.toHaveBeenCalled()
    scan.mockRestore()
  })

  it('keeps nested and adjacent marks independent during polling and parent unmount', async () => {
    const parent = conversation()
    const child = conversation(parent)
    const adjacent = conversation()
    const childLayer = await mount(child, 'codex')
    await mount(adjacent, 'zcode')
    const parentLayer = await mount(parent, 'claude')
    const mark = (root: Element) => root.querySelector('[data-run-harness]')?.getAttribute('data-run-harness')
    expect([mark(parent), mark(child), mark(adjacent)]).toEqual(['claude', 'codex', 'zcode'])
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(mark(child)).toBe('codex')
    await act(async () => { parentLayer.unmount() })
    mounted.splice(mounted.indexOf(parentLayer), 1)
    expect(parent.querySelector('.runningIcon')!.querySelector('[data-run-harness]')).toBeNull()
    expect(mark(child)).toBe('codex')
    expect(mark(adjacent)).toBe('zcode')
    await act(async () => { childLayer.unmount() })
    mounted.splice(mounted.indexOf(childLayer), 1)
    expect(mark(child)).toBeUndefined()
    expect(mark(adjacent)).toBe('zcode')
  })

  it('reads saved motion and applies a confirmed change without changing the routed Harness', async () => {
    const root = conversation()
    await mount(root, 'codex')
    expect(root.querySelector('[data-run-harness="codex"]')?.getAttribute('data-run-animation')).toBe('spin')
    await act(async () => window.dispatchEvent(new CustomEvent(HARNESS_SETTINGS_CHANGED, { detail: {
      appearance: { runAnimation: 'bounce' },
    } })))
    expect(root.querySelector('[data-run-harness="codex"]')?.getAttribute('data-run-animation')).toBe('bounce')
  })

  it('does not fall back to decorating the document without a conversation anchor', async () => {
    const other = conversation()
    await mount(document.body, 'codex')
    expect(other.querySelector('[data-run-harness]')).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('decorates newly mounted indicators within its own conversation', async () => {
    const root = conversation()
    await mount(root, 'codex')
    const box = document.createElement('span')
    box.className = 'runningIcon'
    await act(async () => { root.append(box); await Promise.resolve() })
    expect(box.querySelector('[data-run-harness]')?.getAttribute('data-run-harness')).toBe('codex')
  })
})
