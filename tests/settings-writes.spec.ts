// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useQueuedWrite, type QueuedWrite } from '../src/client/useQueuedWrite.ts'
import { SystemPromptsPanel } from '../src/client/SystemPromptsPanel.tsx'
import type { HarnessSettingsModel } from '../src/client/settingsState.ts'
import type { RemoteBridgeSettings } from '../src/remote-bridge.ts'
import { zh } from '../src/client/locales.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({ Switch: () => null }))

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  vi.unstubAllGlobals()
})

type Patch = Readonly<Record<string, boolean>>

describe('queued settings writes', () => {
  it('folds every failed value into the retry and lets newer edits win', async () => {
    const sent: Patch[] = []
    let online = false
    const send = vi.fn(async (value: Patch) => {
      sent.push(value)
      if (!online) throw new Error('offline')
      return value
    })
    let queue: QueuedWrite<Patch> | undefined
    function Probe() {
      const current = useQueuedWrite<Patch>(send, () => {}, (pending, next) => ({ ...pending, ...next }))
      useEffect(() => { queue = current })
      return null
    }
    await act(async () => { root.render(createElement(Probe)) })
    await act(async () => { queue!.push({ a: false }) })
    await act(async () => { queue!.push({ b: false }) })
    expect(queue!.failed).toBe(true)
    online = true
    await act(async () => { queue!.push({ c: true }) })
    // A later success does not hide the earlier failures.
    expect(queue!.failed).toBe(true)
    await act(async () => { queue!.push({ a: true }, 10_000) })
    await act(async () => { queue!.retry() })
    expect(sent.at(-1)).toEqual({ a: true, b: false })
    expect(queue!.failed).toBe(false)
  })
})

describe('system prompt editor', () => {
  it('keeps text typed while an earlier version is being confirmed', async () => {
    const saveSoon = vi.fn()
    const model = (text?: string): HarnessSettingsModel => ({
      settings: { systemPromptAppend: text === undefined ? {} : { text } } as RemoteBridgeSettings,
      loading: false, saving: false, saved: false, error: undefined,
      refreshDiscovery: async () => {}, reload: () => {}, save: () => {}, saveSoon, flush: () => {}, retry: () => {},
    })
    const t = (key: keyof typeof zh) => zh[key]
    await act(async () => { root.render(createElement(SystemPromptsPanel, { t, model: model('') })) })
    const textarea = container.querySelector('textarea')!
    await act(async () => { Simulate.change(textarea, { target: { value: 'abc' } as HTMLTextAreaElement }) })
    await act(async () => { Simulate.change(textarea, { target: { value: 'abcd' } as HTMLTextAreaElement }) })
    await act(async () => { root.render(createElement(SystemPromptsPanel, { t, model: model('abc') })) })
    expect(textarea.value).toBe('abcd')
    await act(async () => { root.render(createElement(SystemPromptsPanel, { t, model: model('abcd') })) })
    expect(textarea.value).toBe('abcd')
    await act(async () => { root.render(createElement(SystemPromptsPanel, { t, model: model('from another window') })) })
    expect(textarea.value).toBe('from another window')
  })
})
