// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { watchSettingsNav } from '../src/client/settingsNavMark.ts'

// The production bundle loads SVG source text; Vite's default asset import is a URL.
vi.mock('../assets/together-mono.svg', () => import('../assets/together-mono.svg?raw'))

/** The mark attribute the decoration writes. */
const MARK = '[data-federated-harness-nav-mark]'

describe('settings navigation mark', () => {
  afterEach(() => { document.body.innerHTML = '' })

  it('draws the plugin mark on its own row and hides the shipped icon there', () => {
    document.body.innerHTML = `
      <div role="dialog">
        <button type="button"><svg data-shipped="ours"></svg><span>智能体引擎</span></button>
        <button type="button"><svg data-shipped="other"></svg><span>Models</span></button>
      </div>`
    const dispose = watchSettingsNav()
    const [ours, other] = document.querySelectorAll('button')
    // The shipped icon is hidden inline: its own class outranks the [hidden] rule.
    const shipped = ours?.querySelector<HTMLElement>('[data-federated-harness-nav-hidden]')
    expect(shipped).not.toBeNull()
    expect(shipped?.style.display).toBe('none')
    const mark = ours?.querySelector(MARK)
    expect(mark).not.toBeNull()
    expect(mark?.getAttribute('aria-hidden')).toBe('true')
    expect(mark?.querySelector('svg g')?.getAttribute('stroke')).toBe('currentColor')
    expect(mark?.querySelector('svg rect')).not.toBeNull()
    expect(mark?.querySelectorAll('svg path')).toHaveLength(5)
    expect(zh['perm.nav']).toBe('智能体引擎')
    expect(en['perm.nav']).toBe('Agent Engine')
    expect(other?.querySelector(MARK)).toBeNull()
    expect(other?.querySelector('[data-federated-harness-nav-hidden]')).toBeNull()
    dispose()
    expect(document.querySelector(MARK)).toBeNull()
    expect(ours?.querySelector('[data-federated-harness-nav-hidden]')).toBeNull()
  })

  it('decorates the row that the dialog mounts later', async () => {
    const dispose = watchSettingsNav()
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.innerHTML = `<button type="button"><svg></svg><span>${en['perm.nav']}</span></button>`
    document.body.append(dialog)
    await Promise.resolve()
    expect(document.querySelector(MARK)).not.toBeNull()
    dispose()
  })
})
