// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createModelMenuOptionsHost,
  ModelMenuOptions,
  type ModelMenuOptionEntry,
} from '../src/client/ModelMenuOptions.tsx'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ModelMenuOptions', () => {
  it('renders conversation.input.model.options entries with runtime, injected, locale, and owner props', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    const root = createRoot(host)
    const dismiss = vi.fn()
    const reportFailure = vi.fn()
    const selectTeamMode = vi.fn()
    const useProjection = vi.fn(() => ({ enabled: true }))
    const useSession = vi.fn(() => ({ subagent: null }))
    const listeners = new Set<() => void>()
    let entries: ModelMenuOptionEntry[] = []

    function FakeTeamToggle(props: Record<string, unknown>) {
      const t = props.t as (key: string) => string
      return createElement('div', { 'data-option': 'team', 'data-session': props.sessionId },
        createElement('span', null, t('mode.label')),
        createElement('button', {
          type: 'button',
          'data-action': 'toggle',
          disabled: props.locked === true,
          onClick: () => {
            (props.selectTeamMode as (enabled: boolean) => void)(false)
            ;(props.dismiss as () => void)()
          },
        }, 'toggle'),
        createElement('button', {
          type: 'button',
          'data-action': 'fail',
          onClick: () => { (props.reportFailure as (message: string) => void)('save failed') },
        }, 'fail'),
      )
    }

    const slots = {
      entriesOfSlot: (name: string) => name === 'conversation.input.model.options' ? entries : [],
      subscribe: (name: string, listener: () => void) => {
        if (name === 'conversation.input.model.options') listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }
    const locale = {
      bind: (ns: string) => (key: string) => `${ns}:${key}`,
    }
    const optionsHost = createModelMenuOptionsHost(slots, locale)
    expect(optionsHost).toBeDefined()

    try {
      await act(async () => {
        root.render(createElement(ModelMenuOptions, {
          host: optionsHost,
          sessionId: 'session-root',
          runtime: { useProjection, useSession },
          owner: { locked: false, dismiss, reportFailure },
        }))
      })
      expect(host.querySelector('[data-option="team"]')).toBeNull()

      // Late registration triggers reactive re-render via slots.subscribe.
      entries = [{
        component: FakeTeamToggle,
        options: { id: 'agent-team' },
        locale: 'agent-team',
        inject: ((sessionId: string) => ({ selectTeamMode: (v: boolean) => selectTeamMode(sessionId, v) })) as never,
      }]
      await act(async () => {
        for (const listener of listeners) listener()
      })

      const row = host.querySelector('[data-option="team"]')
      expect(row?.textContent).toContain('agent-team:mode.label')
      expect(row?.getAttribute('data-session')).toBe('session-root')

      await act(async () => {
        ;(host.querySelector('[data-action="toggle"]') as HTMLButtonElement).click()
      })
      expect(selectTeamMode).toHaveBeenCalledWith('session-root', false)
      expect(dismiss).toHaveBeenCalledOnce()

      await act(async () => {
        ;(host.querySelector('[data-action="fail"]') as HTMLButtonElement).click()
      })
      expect(reportFailure).toHaveBeenCalledWith('save failed')
    } finally {
      await act(async () => { root.unmount() })
    }
    expect(listeners.size).toBe(0)
  })

  it('degrades cleanly on older hosts without entriesOfSlot, subscribe, or declared option slots', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    expect(createModelMenuOptionsHost({}, {})).toBeUndefined()

    const throwingHost = createModelMenuOptionsHost({
      entriesOfSlot: () => { throw new Error('slot not declared') },
    }, {})
    expect(throwingHost?.entries()).toEqual([])

    const fallbackHost = createModelMenuOptionsHost({
      entriesOfSlot: () => [
        {
          component: () => { throw new Error('incompatible component') },
          options: { id: 'broken' },
        },
        {
          component: () => createElement('span', { 'data-child-slot': 'yes' }, 'ignored'),
          options: { id: 'has-children' },
          children: { 'nested.slot': {} },
        },
        {
          component: (props: Record<string, unknown>) => createElement('span', { 'data-ok': 'yes' }, (props.t as (k: string) => string)('raw.key')),
          options: { id: 'healthy' },
        },
      ],
    }, {})

    const container = document.createElement('div')
    const root = createRoot(container)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await act(async () => {
        root.render(createElement(ModelMenuOptions, {
          host: fallbackHost,
          sessionId: 'sess-1',
          runtime: {},
          owner: { locked: false, dismiss: vi.fn(), reportFailure: vi.fn() },
        }))
      })
      expect(container.querySelector('[data-child-slot]')).toBeNull()
      expect(container.querySelector('[data-ok="yes"]')?.textContent).toBe('raw.key')
    } finally {
      consoleError.mockRestore()
      await act(async () => { root.unmount() })
    }
  })
})
