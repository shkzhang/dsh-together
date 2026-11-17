import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('Harness selector menu material', () => {
  it('pairs the official menu fill with its backdrop filter in both themes', () => {
    const stylesheet = readFileSync(new URL('../src/client/HarnessSelector.module.css', import.meta.url), 'utf8')
    const menu = stylesheet.match(/\.menu\s*\{([^}]+)\}/u)?.[1]
    expect(menu).toBeDefined()
    expect(menu).toContain('background: var(--dsw-specific-menu);')
    expect(menu).toContain('backdrop-filter: var(--dsw-menu-backdrop-filter);')
  })
})
