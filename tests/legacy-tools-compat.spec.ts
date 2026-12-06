import { describe, it } from 'vitest'
// @ts-expect-error Isolated published legacy SDK case, shared with offline verification.
import { legacyToolsCase } from './conditional-tools/legacy-cases.mjs'

describe.skipIf(!process.env.TOGETHER_LEGACY_TOOLS_ROOT)('published Tools 0.2.0-rc.2 fallback', () => {
  it('keeps ordinary provider work but never executes the legacy registry', async () => {
    const cleanups: (() => Promise<void>)[] = []
    try { await legacyToolsCase({ after: (cleanup: () => Promise<void>) => { cleanups.unshift(cleanup) } }) }
    finally { for (const cleanup of cleanups) await cleanup() }
  })
})
