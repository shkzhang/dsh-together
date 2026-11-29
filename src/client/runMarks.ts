/** Brand assets used by external Harness working indicators. */
import type { HarnessId } from '../contracts.ts'
import { harnessIcon } from './icons.ts'

/** @param harness - Routed product. @returns Its logo, or an empty string for DSH's unchanged native indicator. */
export function runMarkSvg(harness: HarnessId): string {
  return harness === 'dsh' ? '' : harnessIcon(harness)
}
