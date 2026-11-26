/** Routing IDs accepted by the Host, sidecar, and settings client. */
export const EXTERNAL_HARNESS_IDS = ['codex', 'claude', 'zcode', 'copilot', 'opencode'] as const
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
export function isAcpHarness(value: unknown): value is 'copilot' | 'opencode' {
  return value === 'copilot' || value === 'opencode'
}
