/** Settings-only install requests for separately distributed Harness runtimes. */
import { isAcpHarness, type AcpHarnessId } from './harness-ids.ts'

export type CliHarnessId = 'codex' | AcpHarnessId

export const CLI_INSTALL_ROUTE = '/api/federated-harness/cli-install'

/** Check a Harness ID before looking up its fixed distribution channel. */
export function isCliHarness(id: unknown): id is CliHarnessId {
  return id === 'codex' || isAcpHarness(id)
}

export type CliInstallPlan =
  | { readonly kind: 'manual'; readonly url: string; readonly reason: 'platform' | 'extractor' }
  | { readonly kind: 'install'; readonly url: string; readonly channel: string; readonly version: string; readonly ticket: string }

export type CliInstallResult = { readonly status: 'ready' | 'install-failed' | 'version-failed' | 'protocol-failed' | 'authentication-required' | 'expired' | 'busy'; readonly version?: string | undefined }
