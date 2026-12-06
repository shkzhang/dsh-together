import { describe, it } from 'vitest'
// The portable case modules are shared with the bounded offline node:test runner.
// @ts-expect-error Test-only JavaScript modules are executed by Vitest and node:test.
import { registerNativeCases, registerCompatibilityCases } from './conditional-tools/native-cases.mjs'
// @ts-expect-error Test-only JavaScript module, same assertions as the offline runner.
import { registerMcpCases } from './conditional-tools/mcp-cases.mjs'
// @ts-expect-error Test-only JavaScript module, same assertions as the offline runner.
import { registerReceiptCases } from './conditional-tools/receipt-cases.mjs'
// @ts-expect-error Test-only JavaScript module shared with the native integration runner.
import { registerApprovalCases } from './conditional-tools/approval-cases.mjs'

// @ts-expect-error Test-only full Runtime cases use an isolated published SDK.
import { registerLifecycleCases } from './conditional-tools/lifecycle-cases.mjs'

function test(name: string, body: (context: { after(cleanup: () => unknown): void }) => Promise<void>) {
  it(name, async () => {
    const cleanups: (() => unknown)[] = []
    try { await body({ after: cleanup => { cleanups.unshift(cleanup) } }) }
    finally { for (const cleanup of cleanups) await cleanup() }
  })
}

describe('conditional shared-tool admission and v0.1.7 receipts', () => {
  registerNativeCases(test)
  registerCompatibilityCases(test)
  registerMcpCases(test)
  registerReceiptCases(test)
  registerApprovalCases(test)
  registerLifecycleCases(test)
})
