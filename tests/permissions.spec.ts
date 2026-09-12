import { describe, expect, it } from 'vitest'
import {
  claudeDisallowedToolsFor, claudePermissionModeFor, codexApprovalFor, codexSandboxPolicyFor,
  readPermission, type HarnessPermission,
} from '../src/permissions.ts'
import { testSession } from './harness.ts'

function permission(overrides: Partial<HarnessPermission> = {}): HarnessPermission {
  return { sandbox: 'workspace-write', approval: 'ask', network: false, autoApprove: false, ...overrides }
}

describe('readPermission', () => {
  it('folds the logged knobs over the deployment defaults', () => {
    const session = testSession('/tmp/federated-perm', 'perm-fold')
    session.append('sandbox/mode', { mode: 'read-only' })
    session.append('approval/policy', { policy: 'never' })

    expect(readPermission(session, { sandbox: 'danger-full-access', approval: 'ask' }))
      .toEqual({ sandbox: 'read-only', approval: 'never', network: false, autoApprove: false })
  })

  it('routes a named preset to the plugin reviewer while asks can still reach it', () => {
    const session = testSession('/tmp/federated-perm', 'perm-preset')
    const presets = { current: () => 'auto-approve' }

    expect(readPermission(session, {}, presets))
      .toMatchObject({ preset: 'auto-approve', autoApprove: true })

    // The `never` policy rejects every ask inside the approval service, so no
    // answerer answers and the reviewer must stand down.
    session.append('approval/policy', { policy: 'never' })
    expect(readPermission(session, {}, presets)).toMatchObject({ autoApprove: false })
  })

  it('keeps the deployment default when no preset service is composed', () => {
    const session = testSession('/tmp/federated-perm', 'perm-default')
    expect(readPermission(session)).toEqual({ sandbox: 'workspace-write', approval: 'ask', network: false, autoApprove: false })
  })
})

describe('harness translation', () => {
  it('never sends Codex a sandbox wider than the DSH knob', () => {
    expect(codexSandboxPolicyFor('read-only')).toEqual({ type: 'readOnly', networkAccess: false })
    expect(codexSandboxPolicyFor('workspace-write', true)).toEqual({ type: 'workspaceWrite', networkAccess: true })
    expect(codexSandboxPolicyFor('workspace-write')).toEqual({ type: 'workspaceWrite', networkAccess: false })
    expect(codexSandboxPolicyFor('danger-full-access')).toEqual({ type: 'dangerFullAccess' })

    // A read-only Session asks strictly, and a full-access Session keeps DSH
    // out of the loop exactly as the preset intends.
    // Codex itself runs with on-request, and the sandbox still blocks escapes.
    expect(codexApprovalFor(permission({ sandbox: 'read-only' }))).toBe('on-request')
    expect(codexApprovalFor(permission())).toBe('on-request')
    expect(codexApprovalFor(permission({ sandbox: 'danger-full-access', approval: 'never' }))).toBe('never')
  })

  it('never sends Claude Code a permission mode wider than the DSH knob', () => {
    expect(claudePermissionModeFor(permission({ sandbox: 'read-only' }), 'default')).toBe('dontAsk')
    expect(claudePermissionModeFor(permission(), 'default')).toBe('default')
    expect(claudePermissionModeFor(permission({ sandbox: 'danger-full-access' }), 'default'))
      .toBe('bypassPermissions')
    // Plan mode owns the answer regardless of the sandbox knob.
    expect(claudePermissionModeFor(permission({ sandbox: 'danger-full-access' }), 'plan')).toBe('plan')

    // A read-only turn also removes the write tools, so a broad pre-approval
    // rule in the user's own Claude settings cannot re-enable them.
    expect(claudeDisallowedToolsFor(permission({ sandbox: 'read-only' })))
      .toEqual(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch'])
    // "No direct network" removes Claude's own network tools.
    expect(claudeDisallowedToolsFor(permission())).toEqual(['WebFetch', 'WebSearch'])
    expect(claudeDisallowedToolsFor(permission({ network: true }))).toEqual([])
  })
})
