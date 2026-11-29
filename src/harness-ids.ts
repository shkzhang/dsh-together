/** Local ACP adapters that the user can opt into from the settings page. */
export const SETTINGS_OPT_IN_HARNESSES = ['copilot', 'opencode', 'antigravity', 'cursor', 'grok'] as const

/** Routing IDs accepted by the Host, sidecar, and settings client. */
export const ACP_HARNESS_IDS = SETTINGS_OPT_IN_HARNESSES
export type AcpHarnessId = typeof ACP_HARNESS_IDS[number]
export const EXTERNAL_HARNESS_IDS = ['codex', 'claude', 'zcode', ...ACP_HARNESS_IDS] as const
export const HARNESS_IDS = ['dsh', ...EXTERNAL_HARNESS_IDS] as const

/** Check an ID received from configuration, the Session log, or the client. */
export function isHarness(value: unknown): value is typeof HARNESS_IDS[number] {
  return HARNESS_IDS.some(id => id === value)
}

/** Check an ID eligible for an external adapter. */
export function isExternalHarness(value: unknown): value is typeof EXTERNAL_HARNESS_IDS[number] {
  return EXTERNAL_HARNESS_IDS.some(id => id === value)
}

/** Identify the products using the managed ACP stdio driver. */
export function isAcpHarness(value: unknown): value is AcpHarnessId {
  return ACP_HARNESS_IDS.some(id => id === value)
}

/** External adapters with a user-selectable local runtime file. */
export type RuntimePathHarnessId = 'codex' | 'zcode' | AcpHarnessId

/** Check whether the adapter launches a separately installed local file. */
export function isRuntimePathHarness(id: unknown): id is RuntimePathHarnessId {
  return id === 'codex' || id === 'zcode' || isAcpHarness(id)
}
