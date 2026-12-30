/**
 * Standalone floating self-update & recovery modal mounted directly on `document.body`.
 *
 * Because DSH unloads Together's client bundle during HMR updates (`removing` step),
 * a React modal inside Together's settings tree would disappear mid-update. Mounting
 * this overlay as plain DOM on `document.body` and holding `rootCtx`-bound handles
 * ensures the progress stepper, pnpm logs, cancel control, and emergency recovery UI
 * survive the entire update lifecycle—even if both the install and auto-rollback fail.
 */
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { en, zh, type FederatedHarnessKey } from './locales.ts'
import {
  PLUGIN_PACKAGE_NAME,
  PLUGIN_REPOSITORY_URL,
  comparePluginVersions,
  parseReleaseAgeFailure,
  summarizeChangelogBetween,
  type PluginReleaseEntry,
  type ReleaseAgeExemptEntry,
  type ReleaseAgeFailureInfo,
  type SuiteUpdateCheckItem,
} from '../plugin-update-contract.ts'
import {
  NPM_MIRROR_REGISTRY,
  OFFICIAL_NPM_REGISTRY,
  applyExtensionDetailed,
  applySelfUpdate,
  diagnoseRemovalBlockers,
  exemptReleaseAgeBlockers,
  findExtension,
  loadSelfUpdateDialogData,
  matchesPluginLog,
  readBetaChannelEnabled,
  recoverSelfBundle,
  syncInstalledExtensions,
  writeBetaChannelEnabled,
  type Extension,
  type ExtensionActions,
  type Manager,
  type Plan,
  type PluginInstallLogChunk,
  type PluginInstallProgress,
  type PluginUpdateProgress,
  type PluginUpdateStep,
  type SelectableVersionOption,
  type SelfUpdateDialogData,
  type SelfUpdateOutcome,
  type SubscribePluginManagerEvents,
  type SyncInstalledExtensionsResult,
  type VersionChannelKind,
} from './extension-manager.ts'
import { renderReleaseMarkdown } from './release-markdown.ts'
import type { SuiteUpdateStore } from './update-checker-store.ts'

const OVERLAY_GLOBAL_KEY = Symbol.for('dsh-together.self-update-overlay')
const STYLE_ATTR = 'data-together-self-update-style'
const MAX_LOG_LINES = 250

type Translate = PropsLocale<'federatedHarness'>['t']

export interface OpenSelfUpdateOverlayOptions {
  readonly currentVersion: string
  readonly t: Translate
  readonly loadExtensions?: ExtensionActions['loadExtensions']
  readonly subscribePluginEvents?: SubscribePluginManagerEvents
  readonly fetcher?: typeof fetch
  readonly storage?: Pick<Storage, 'getItem' | 'setItem'>
  readonly updateStore?: SuiteUpdateStore
  readonly initialTab?: 'together' | 'extensions'
  readonly triggerManualCheck?: boolean
  readonly onOutcome?: (outcome: SelfUpdateOutcome) => void
  readonly onClose?: () => void
}

export interface SelfUpdateOverlayHandle {
  readonly root: HTMLDivElement
  readonly close: () => void
  readonly isBusy: () => boolean
}

type OverlayView =
  | { readonly kind: 'loading' }
  | { readonly kind: 'load-error'; readonly detail: string }
  | {
      readonly kind: 'select'
      readonly data: SelfUpdateDialogData
      readonly selectedChannel?: VersionChannelKind
      readonly registry: string | null
      readonly userPickedRegistry: boolean
      readonly syncExtensions: boolean
      readonly refreshing?: boolean
    }
  | {
      readonly kind: 'running'
      readonly data: SelfUpdateDialogData
      readonly mode: 'switch' | 'recover'
      readonly fromVersion: string
      readonly targetVersion: string
      readonly registry: string | null
      readonly requestId: string
      readonly step: PluginUpdateStep | 'applying' | 'syncExtensions'
      readonly failedAtStep?: 'checking' | 'removing' | 'installing' | 'applying' | 'syncExtensions'
      readonly attempt?: PluginInstallProgress['attempt']
      readonly cancelling: boolean
      readonly startedAt: number
      readonly logs: string[]
      readonly logsExpanded: boolean
      readonly syncExtensions: boolean
    }
  | {
      readonly kind: 'result'
      readonly data: SelfUpdateDialogData
      readonly mode: 'switch' | 'recover'
      readonly fromVersion: string
      readonly targetVersion: string
      readonly registry: string | null
      readonly outcome: SelfUpdateOutcome
      readonly logs: string[]
      readonly logsExpanded: boolean
      readonly diagnosed?: readonly ReleaseAgeExemptEntry[]
      readonly diagnosing?: boolean
      readonly exempting?: boolean
      readonly exemptError?: string
      readonly syncExtensions?: boolean
      readonly extensionSyncResult?: SyncInstalledExtensionsResult
    }

interface GlobalOverlayStore {
  active?: SelfUpdateOverlayHandle | undefined
}

function getGlobalStore(): GlobalOverlayStore {
  const host = globalThis as Record<PropertyKey, unknown>
  let store = host[OVERLAY_GLOBAL_KEY] as GlobalOverlayStore | undefined
  if (!store) {
    store = {}
    host[OVERLAY_GLOBAL_KEY] = store
  }
  return store
}

function ensureStyles(): void {
  if (typeof document === 'undefined') return
  const cssText = `
.together-su-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(15, 23, 42, 0.52);
  backdrop-filter: blur(6px);
  font-family: var(--dsw-font-family-sans, "PingFang SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
  color: var(--dsw-alias-label-primary, #1f2328);
  -webkit-font-smoothing: antialiased;
}
.together-su-backdrop *,
.together-su-backdrop *::before,
.together-su-backdrop *::after {
  box-sizing: border-box;
}
.together-su-dialog,
.together-su-title,
.together-su-btn,
.together-su-select {
  font-family: inherit;
}
.together-su-dialog {
  width: min(760px, 100%);
  max-height: min(88vh, 800px);
  display: flex;
  flex-direction: column;
  border-radius: 16px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.24));
  background: var(--dsw-alias-bg-base, var(--dsw-alias-bg-layer-1, #ffffff));
  box-shadow: var(--dsw-elevation-prominent, 0 24px 60px rgba(0, 0, 0, 0.28));
  overflow: hidden;
}
.together-su-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 15px 20px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.18));
  background: var(--dsw-alias-bg-base, var(--dsw-alias-bg-layer-1, #ffffff));
}
.together-su-title-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex-wrap: wrap;
}
.together-su-title {
  margin: 0;
  font-size: 16px;
  font-weight: 500;
  line-height: 1.35;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.45;
  white-space: nowrap;
  background: var(--dsw-alias-bg-layer-3, rgba(128, 128, 128, 0.12));
  color: var(--dsw-alias-label-secondary, #57606a);
}
.together-su-pill[data-tone="brand"] {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #3b82f6) 14%, transparent);
  color: var(--dsw-alias-brand-primary, #2563eb);
}
.together-su-pill[data-tone="warn"] {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 16%, transparent);
  color: var(--dsw-alias-state-warn-label, #b45309);
}
.together-su-pill[data-tone="danger"] {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 15%, transparent);
  color: var(--dsw-alias-label-error, #dc2626);
}
.together-su-pill[data-tone="success"] {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 15%, transparent);
  color: var(--dsw-alias-state-success-primary, #059669);
}
.together-su-body {
  padding: 18px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
  scrollbar-gutter: stable;
}
.together-su-loading {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  min-height: 180px;
  padding: 28px 16px;
  color: var(--dsw-alias-label-secondary, #57606a);
  font-size: 13px;
}
.together-su-spinner {
  width: 24px;
  height: 24px;
  border-radius: 999px;
  border: 2px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  border-top-color: var(--dsw-alias-brand-primary, #2563eb);
  animation: together-su-spin 0.8s linear infinite;
}
.together-su-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 20px;
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.18));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.03));
}
.together-su-footer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-left: auto;
}
.together-su-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 32px;
  padding: 0 13px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, #1f2328);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
}
.together-su-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.1));
}
.together-su-btn:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #2563eb);
  outline-offset: 2px;
}
.together-su-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.together-su-btn[data-variant="primary"] {
  border-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #2563eb));
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #2563eb));
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
}
.together-su-btn[data-variant="primary"]:hover:not(:disabled) {
  border-color: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #1d4ed8)));
  background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #1d4ed8)));
}
.together-su-btn[data-variant="danger"] {
  border-color: var(--dsw-alias-label-error, #dc2626);
  background: var(--dsw-alias-label-error, #dc2626);
  color: var(--dsw-alias-label-on-color, #ffffff);
}
.together-su-btn[data-variant="ghost"] {
  border-color: transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.together-su-section-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.together-su-section-heading {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.together-su-beta-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px 4px 12px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.04));
  color: var(--dsw-alias-label-secondary, #57606a);
  font-size: 12px;
  line-height: 1.4;
  cursor: pointer;
  user-select: none;
  transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease;
}
.together-su-beta-toggle:hover {
  border-color: var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.36));
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08));
}
.together-su-beta-toggle[data-checked="true"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 10%, transparent);
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 28px;
  height: 16px;
  flex: none;
}
.together-su-switch input {
  position: absolute;
  inset: 0;
  opacity: 0;
  margin: 0;
  cursor: pointer;
}
.together-su-switch-track {
  width: 28px;
  height: 16px;
  border-radius: 999px;
  background: var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.34));
  position: relative;
  transition: background-color 150ms ease;
}
.together-su-switch-track::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 12px;
  height: 12px;
  border-radius: 999px;
  background: var(--dsw-alias-label-primary-foreground, #ffffff);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.24);
  transition: transform 150ms ease;
}
.together-su-switch input:checked + .together-su-switch-track {
  background: var(--dsw-alias-brand-primary, #2563eb);
}
.together-su-switch input:checked + .together-su-switch-track::after {
  transform: translateX(12px);
}
.together-su-switch input:focus-visible + .together-su-switch-track {
  outline: 2px solid var(--dsw-alias-brand-primary, #2563eb);
  outline-offset: 2px;
}
.together-su-beta-loading {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #6e7781);
}
.together-su-channels {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.together-su-channels[data-columns="3"] {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
@media (max-width: 640px) {
  .together-su-channels,
  .together-su-channels[data-columns="3"] {
    grid-template-columns: 1fr;
  }
}
.together-su-card {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
  padding: 13px 14px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.24));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.04));
  color: inherit;
  text-align: left;
  font: inherit;
  cursor: pointer;
  transition: border-color 140ms ease, background-color 140ms ease, box-shadow 140ms ease;
}
.together-su-card:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 65%, transparent);
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.07));
}
.together-su-card:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #2563eb);
  outline-offset: 2px;
}
.together-su-card[aria-pressed="true"] {
  border-color: var(--dsw-alias-brand-primary, #2563eb);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 8%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 45%, transparent);
}
.together-su-card:disabled {
  opacity: 0.56;
  cursor: not-allowed;
}
.together-su-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.together-su-card-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.together-su-card-version {
  font-size: 17px;
  font-weight: 500;
  line-height: 1.3;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, #1f2328);
  word-break: break-word;
}
.together-su-card-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.together-su-card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: auto;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #6e7781);
}
.together-su-card-meta {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #6e7781);
}
.together-su-mirror-dot {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--dsw-alias-state-success-primary, #059669);
}
.together-su-mirror-dot::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: currentColor;
  flex: none;
}
.together-su-notes {
  display: flex;
  flex-direction: column;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.03));
  overflow: hidden;
}
.together-su-notes-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 11px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
  background: var(--dsw-alias-bg-layer-3, rgba(128, 128, 128, 0.05));
}
.together-su-notes-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}
.together-su-notes-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-notes-scroll {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 14px 16px;
  max-height: 310px;
  overflow-y: auto;
  scrollbar-gutter: stable;
}
.together-su-note-entry {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 12px;
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
}
.together-su-note-entry:first-child {
  padding-top: 0;
  border-top: 0;
}
.together-su-note-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.together-su-note-meta {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #6e7781);
}
.together-su-note-ver {
  font-size: 13px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-note-empty {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--dsw-alias-label-tertiary, #6e7781);
}
/* Markdown typography for rendered release notes */
.together-su-md {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 13px;
  line-height: 1.65;
  color: var(--dsw-alias-label-secondary, #4b5563);
  overflow-wrap: anywhere;
}
.together-su-md-p {
  margin: 0;
}
.together-su-md-h {
  margin: 6px 0 0;
  font-weight: 500;
  line-height: 1.4;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-md-h:first-child {
  margin-top: 0;
}
.together-su-md-h1,
.together-su-md-h2 {
  font-size: 14px;
  padding-bottom: 4px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.14));
}
.together-su-md-h3 {
  font-size: 13.5px;
}
.together-su-md-h4 {
  font-size: 13px;
}
.together-su-md strong {
  font-weight: 500;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-md em {
  font-style: italic;
}
.together-su-md del {
  text-decoration: line-through;
  opacity: 0.78;
}
.together-su-md-ul,
.together-su-md-ol {
  margin: 0;
  padding-left: 20px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.together-su-md-li > .together-su-md-ul,
.together-su-md-li > .together-su-md-ol {
  margin-top: 4px;
}
.together-su-md-code {
  padding: 1px 5px;
  border-radius: 5px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.18));
  background: var(--dsw-alias-bg-layer-3, rgba(128, 128, 128, 0.1));
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-md-pre {
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
  background: var(--dsw-alias-bg-layer-3, rgba(128, 128, 128, 0.08));
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.55;
  color: var(--dsw-alias-label-primary, #1f2328);
  overflow-x: auto;
  white-space: pre;
}
.together-su-md-quote {
  margin: 0;
  padding: 6px 12px;
  border-left: 3px solid var(--dsw-alias-brand-primary, #2563eb);
  border-radius: 0 6px 6px 0;
  background: var(--dsw-alias-bg-layer-3, rgba(128, 128, 128, 0.06));
  color: var(--dsw-alias-label-secondary, #57606a);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.together-su-md-hr {
  margin: 4px 0;
  border: 0;
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.18));
}
.together-su-md-table-wrap {
  overflow-x: auto;
}
.together-su-md-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.together-su-md-table th,
.together-su-md-table td {
  padding: 6px 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
  text-align: left;
  vertical-align: top;
}
.together-su-md-table th {
  font-weight: 500;
  background: var(--dsw-alias-bg-layer-3, rgba(128, 128, 128, 0.08));
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-md-link,
.together-su-link {
  color: var(--dsw-alias-brand-primary, #2563eb);
  text-decoration: none;
  font-size: 12px;
  font-weight: 500;
}
.together-su-md-link {
  font-size: inherit;
}
.together-su-md-link:hover,
.together-su-link:hover {
  text-decoration: underline;
  text-underline-offset: 2px;
}
.together-su-registry {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.together-su-select {
  height: 32px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  background: var(--dsw-alias-bg-base, #ffffff);
  color: var(--dsw-alias-label-primary, #1f2328);
  font: inherit;
  font-size: 12px;
}
.together-su-select:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #2563eb);
  outline-offset: 1px;
}
.together-su-banner {
  padding: 12px 14px;
  border-radius: 10px;
  font-size: 13px;
  line-height: 1.55;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.05));
  overflow-wrap: anywhere;
}
.together-su-banner[data-tone="info"] {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 32%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 8%, transparent);
}
.together-su-banner[data-tone="success"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 36%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 10%, transparent);
}
.together-su-banner[data-tone="warn"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 42%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 10%, transparent);
}
.together-su-banner[data-tone="danger"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 42%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 10%, transparent);
  color: var(--dsw-alias-label-error, #b91c1c);
}
.together-su-release-age {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.together-su-release-age-title {
  font-size: 13.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-blockers {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.together-su-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 42%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 12%, transparent);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.45;
  color: var(--dsw-alias-label-primary, #1f2328);
  word-break: break-all;
}
.together-su-release-age-note {
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.together-su-release-age-error {
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-error, #b91c1c);
}
.together-su-steps {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.together-su-step {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 10px;
  font-size: 13px;
  color: var(--dsw-alias-label-tertiary, #6e7781);
}
.together-su-step[data-state="active"] {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 9%, transparent);
  color: var(--dsw-alias-label-primary, #1f2328);
  font-weight: 500;
}
.together-su-step[data-state="done"] {
  color: var(--dsw-alias-label-secondary, #374151);
}
.together-su-step[data-state="failed"] {
  color: var(--dsw-alias-label-error, #b91c1c);
  font-weight: 500;
}
.together-su-step[data-state="warn"] {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 14%, transparent);
  color: var(--dsw-alias-state-warn-label, #b45309);
  font-weight: 500;
}
.together-su-dot {
  width: 18px;
  height: 18px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  flex: none;
  border: 1.5px solid currentColor;
}
.together-su-step[data-state="done"] .together-su-dot {
  background: var(--dsw-alias-state-success-primary, #10b981);
  border-color: var(--dsw-alias-state-success-primary, #10b981);
  color: #ffffff;
}
.together-su-step[data-state="failed"] .together-su-dot {
  background: var(--dsw-alias-state-error-primary, #dc2626);
  border-color: var(--dsw-alias-state-error-primary, #dc2626);
  color: #ffffff;
}
.together-su-step[data-state="active"] .together-su-dot {
  border-color: var(--dsw-alias-brand-primary, #2563eb);
  border-top-color: transparent;
  animation: together-su-spin 0.85s linear infinite;
}
@keyframes together-su-spin {
  to { transform: rotate(360deg); }
}
.together-su-progress-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #6e7781);
}
.together-su-logs-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.together-su-logs-pre {
  margin: 0;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: rgba(15, 23, 42, 0.92);
  color: #e2e8f0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.5;
  max-height: 180px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}
.together-su-sync-opt {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 13px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.04));
  cursor: pointer;
}
.together-su-sync-opt input[type="checkbox"] {
  margin: 2px 0 0;
  width: 15px;
  height: 15px;
  accent-color: var(--dsw-alias-brand-primary, #2563eb);
  flex: none;
  cursor: pointer;
}
.together-su-sync-opt-text {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.together-su-sync-opt-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-sync-opt-note {
  font-size: 12px;
  line-height: 1.45;
  color: var(--dsw-alias-label-tertiary, #6e7781);
}
.together-su-sync-result {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.04));
  font-size: 12.5px;
}
.together-su-sync-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.together-su-sync-title {
  font-weight: 500;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-sync-summary {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.together-su-sync-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.together-su-sync-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.together-su-sync-row[data-tone="error"] {
  color: var(--dsw-alias-label-error, #b91c1c);
}
.together-su-sync-row[data-tone="success"] {
  color: var(--dsw-alias-state-success-primary, #059669);
}
.together-su-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 20px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.03));
}
.together-su-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #57606a);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}
.together-su-tab:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.09));
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-tab[aria-selected="true"] {
  border-color: var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.24));
  background: var(--dsw-alias-bg-base, var(--dsw-alias-bg-layer-1, #ffffff));
  color: var(--dsw-alias-label-primary, #1f2328);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
}
.together-su-tab:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.together-su-tab-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-brand-primary, #2563eb);
  flex: none;
}
.together-su-ext-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.together-su-ext-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #6e7781);
}
.together-su-ext-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.together-su-ext-row {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.04));
}
.together-su-ext-main {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.together-su-ext-info {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.together-su-ext-name-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.together-su-ext-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-ext-pkg {
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary, #6e7781);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
.together-su-ext-ver-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #6e7781);
}
.together-su-ext-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.together-su-ext-status[data-tone="success"] {
  color: var(--dsw-alias-state-success-primary, #059669);
}
.together-su-ext-status[data-tone="danger"] {
  color: var(--dsw-alias-label-error, #dc2626);
}
.together-su-ext-status[data-tone="warn"] {
  color: var(--dsw-alias-state-warn-label, #b45309);
}
.together-su-ext-empty {
  padding: 28px 16px;
  text-align: center;
  font-size: 13px;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.together-su-held-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.05));
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #57606a);
}
`
  let style = document.head.querySelector(`style[${STYLE_ATTR}]`) as HTMLStyleElement | null
  if (!style) {
    style = document.createElement('style')
    style.setAttribute(STYLE_ATTR, '1')
    style.setAttribute('data-plugin', PLUGIN_PACKAGE_NAME)
    document.head.appendChild(style)
  }
  if (style.textContent !== cssText) {
    style.textContent = cssText
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function formatDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const parsed = Date.parse(raw)
  if (Number.isNaN(parsed)) return undefined
  return new Date(parsed).toISOString().slice(0, 10)
}

function formatElapsed(startedAt: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
  const mm = String(Math.floor(seconds / 60)).padStart(2, '0')
  const ss = String(seconds % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

function formatRegistryLabel(registry: string | null | undefined, t: Translate): string {
  if (registry === NPM_MIRROR_REGISTRY) return t('settings.plugin.modal.registry.mirror')
  if (registry === OFFICIAL_NPM_REGISTRY) return t('settings.plugin.modal.registry.official')
  return registry || t('settings.plugin.modal.registry.default')
}

function alternateRegistry(registry: string | null): string {
  return registry === NPM_MIRROR_REGISTRY ? OFFICIAL_NPM_REGISTRY : NPM_MIRROR_REGISTRY
}

function appendLogChunk(logs: string[], chunk: PluginInstallLogChunk): void {
  const lines = chunk.text.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n').split('\n')
  for (const line of lines) {
    const trimmed = line.trimEnd()
    if (!trimmed) continue
    logs.push(trimmed)
  }
  if (logs.length > MAX_LOG_LINES) {
    logs.splice(0, logs.length - MAX_LOG_LINES)
  }
}

function formatFallbackMessage(
  template: string,
  params?: Record<string, unknown>,
): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
    params[name] !== undefined ? String(params[name]) : `{${name}}`,
  )
}

/**
 * Wrap host `t` with a bundled local-dictionary fallback.
 * During HMR self-update (`removeBundle`), DSH unregisters Together's `federatedHarness`
 * locale namespace, causing the host `t(key)` to return raw key strings (`settings.plugin.modal.*`).
 * Snapshotting the active language up front keeps every label readable across unload & recovery.
 */
export function createResilientTranslator(hostT: Translate): Translate {
  let detectedEnglish = false
  try {
    const closeText = hostT('settings.plugin.modal.close')
    if (closeText === en['settings.plugin.modal.close']) {
      detectedEnglish = true
    } else if (closeText === zh['settings.plugin.modal.close']) {
      detectedEnglish = false
    } else if (typeof document !== 'undefined' && document.documentElement?.lang) {
      detectedEnglish = !/^zh\b/i.test(document.documentElement.lang)
    } else if (typeof navigator !== 'undefined' && navigator.language) {
      detectedEnglish = !/^zh\b/i.test(navigator.language)
    }
  } catch {
    detectedEnglish = false
  }
  const fallback = detectedEnglish ? en : zh

  return ((key: FederatedHarnessKey, params?: Record<string, unknown>) => {
    try {
      const translated = (hostT as (k: FederatedHarnessKey, p?: Record<string, unknown>) => string)(key, params)
      if (translated && translated !== key && !translated.startsWith('federatedHarness.')) {
        return translated
      }
    } catch {
      // Fall back to bundled dictionary when host locale is unloaded.
    }
    const template = fallback[key] ?? en[key] ?? key
    return formatFallbackMessage(template, params)
  }) as Translate
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function extensionLabel(name: Extension, t: Translate): string {
  if (name === 'dsh-orbit') return t('extensions.orbit')
  if (name === 'dsh-cc-switch') return t('extensions.ccSwitch')
  if (name === 'dsh-side-chat') return t('extensions.side')
  if (name === 'dsh-smart-titles') return t('extensions.smartTitles')
  if (name === 'dsh-intelligent-ui') return t('extensions.intelligentUi')
  if (name === 'dsh-style-plus') return t('extensions.stylePlus')
  if (name === 'dsh-rewind') return t('extensions.rewind')
  if (name === 'dsh-remote-ssh') return t('extensions.remoteSsh')
  return t('extensions.goalPlus')
}

function resolveResultReleaseAgeFailure(
  outcome: SelfUpdateOutcome,
  logs: readonly string[],
): ReleaseAgeFailureInfo | undefined {
  if (outcome.status !== 'failed') return undefined
  const combined = logs.length > 0 ? `${outcome.detail}\n${logs.join('\n')}` : outcome.detail
  return parseReleaseAgeFailure(combined) ?? outcome.releaseAgeFailure
}

/** Close any active standalone self-update overlay (useful for tests and cleanup). */
export function closeSelfUpdateOverlay(): void {
  const store = getGlobalStore()
  if (store.active) {
    store.active.close()
  }
}

/**
 * Open (or focus) the persistent multi-version self-update & recovery floating modal.
 * Safe to call repeatedly; if an install is already in flight, keeps the live progress intact.
 */
export function openSelfUpdateOverlay(options: OpenSelfUpdateOverlayOptions): SelfUpdateOverlayHandle {
  ensureStyles()
  const store = getGlobalStore()
  if (store.active) {
    if (store.active.isBusy()) return store.active
    store.active.close()
  }

  const t = createResilientTranslator(options.t)
  const isEnglish = t('settings.plugin.modal.close') === 'Close'
  const backdrop = el('div', 'together-su-backdrop')
  backdrop.dataset.togetherSelfUpdateOverlay = 'true'
  const dialog = el('div', 'together-su-dialog')
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-labelledby', 'together-su-dialog-title')
  backdrop.appendChild(dialog)
  document.body.appendChild(backdrop)

  let view: OverlayView = { kind: 'loading' }
  let activeTab: 'together' | 'extensions' = options.updateStore && options.initialTab === 'extensions'
    ? 'extensions'
    : 'together'
  interface ExtRowOp {
    readonly kind: 'updating' | 'updated' | 'restart-required' | 'failed'
    readonly detail?: string
    readonly releaseAgeFailure?: ReleaseAgeFailureInfo
    readonly exempting?: boolean
  }
  const extOps = new Map<string, ExtRowOp>()
  let extBatchBusy = false
  let includeBeta = readBetaChannelEnabled(options.storage)
  let closed = false
  let loadController: AbortController | undefined
  let disposeEvents: (() => void) | undefined
  let unsubscribeUpdateStore: (() => void) | undefined
  let elapsedTimer: ReturnType<typeof setInterval> | undefined
  let elapsedNode: HTMLElement | null = null
  let logPreNode: HTMLPreElement | null = null
  let logToggleBtn: HTMLButtonElement | null = null

  function isBusy(): boolean {
    return extBatchBusy || view.kind === 'running' || (view.kind === 'result' && Boolean(view.exempting))
  }

  function formatRelativeAge(iso: string | undefined): string | undefined {
    if (!iso) return undefined
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) return undefined
    const diffMs = Math.max(0, Date.now() - ms)
    const hours = Math.floor(diffMs / (60 * 60 * 1000))
    if (hours < 1) return t('updates.age.justNow')
    if (hours < 24) return t('updates.age.hours', { count: String(hours) })
    const days = Math.floor(hours / 24)
    return t('updates.age.days', { count: String(days) })
  }

  async function updateExtensionItem(item: SuiteUpdateCheckItem): Promise<boolean> {
    if (!options.loadExtensions || !item.targetVersion || item.id === 'together') return false
    const extId = item.id as Extension
    extOps.set(item.packageName, { kind: 'updating' })
    render()
    try {
      const { bundles } = await options.loadExtensions()
      const current = findExtension(bundles, extId)
      if (!current || current.name !== item.packageName || current.update !== 'registry' || current.readOnlyReason) {
        extOps.set(item.packageName, { kind: 'failed', detail: t('updates.center.localUnsupported') })
        render()
        return false
      }
      const plan: Extract<Plan, { kind: 'update' }> = {
        name: extId,
        packageName: item.packageName,
        kind: 'update',
        version: item.targetVersion,
        registry: item.registry ?? null,
        installed: current.version ?? item.installedVersion,
        source: current.source,
      }
      const outcome = await applyExtensionDetailed(options.loadExtensions, plan, {
        ...(item.registry ? { registryOverride: item.registry } : {}),
      })
      if (outcome.status === 'applied' || outcome.status === 'restart-required') {
        extOps.set(item.packageName, {
          kind: outcome.status === 'restart-required' ? 'restart-required' : 'updated',
        })
        options.updateStore?.markItemUpdated(item.packageName, item.targetVersion)
        render()
        return true
      }
      extOps.set(item.packageName, {
        kind: 'failed',
        detail: outcome.detail ?? outcome.status,
        ...(outcome.releaseAgeFailure ? { releaseAgeFailure: outcome.releaseAgeFailure } : {}),
      })
      render()
      return false
    } catch (error) {
      extOps.set(item.packageName, {
        kind: 'failed',
        detail: errorMessage(error),
      })
      render()
      return false
    }
  }

  async function exemptAndRetryExtension(item: SuiteUpdateCheckItem, failure: ReleaseAgeFailureInfo): Promise<void> {
    if (!item.targetVersion) return
    const entries = failure.packages.length > 0
      ? failure.packages.map(p => ({ name: p.name, version: p.version }))
      : [{ name: item.packageName, version: item.targetVersion }]
    const prevDetail = extOps.get(item.packageName)?.detail
    extOps.set(item.packageName, {
      kind: 'failed',
      ...(prevDetail !== undefined ? { detail: prevDetail } : {}),
      releaseAgeFailure: failure,
      exempting: true,
    })
    render()
    const res = await exemptReleaseAgeBlockers(entries, {
      targetSpec: { name: item.packageName, version: item.targetVersion },
    })
    if (!res.ok) {
      extOps.set(item.packageName, {
        kind: 'failed',
        detail: res.error,
        releaseAgeFailure: failure,
      })
      render()
      return
    }
    await updateExtensionItem(item)
  }

  async function updateAllExtensions(): Promise<void> {
    const uStore = options.updateStore
    if (!uStore || extBatchBusy) return
    const extItems = uStore.getSnapshot().availableUpdates.filter(item => item.id !== 'together')
    if (extItems.length === 0) return
    extBatchBusy = true
    render()
    try {
      for (const item of extItems) {
        if (closed) break
        await updateExtensionItem(item)
      }
    } finally {
      extBatchBusy = false
      render()
    }
  }

  function stopRuntimeSubscriptions(): void {
    disposeEvents?.()
    disposeEvents = undefined
    if (elapsedTimer !== undefined) {
      clearInterval(elapsedTimer)
      elapsedTimer = undefined
    }
  }

  function close(): void {
    if (closed) return
    closed = true
    loadController?.abort()
    loadController = undefined
    unsubscribeUpdateStore?.()
    unsubscribeUpdateStore = undefined
    stopRuntimeSubscriptions()
    document.removeEventListener('keydown', onKeyDown)
    backdrop.remove()
    if (store.active === handle) {
      store.active = undefined
    }
    options.onClose?.()
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && !isBusy()) {
      event.preventDefault()
      close()
    }
  }

  backdrop.addEventListener('click', event => {
    if (event.target === backdrop && !isBusy()) {
      close()
    }
  })
  document.addEventListener('keydown', onKeyDown)

  function getSelectedOption(data: SelfUpdateDialogData, channel?: VersionChannelKind): SelectableVersionOption | undefined {
    if (!channel) return undefined
    return data.options.find(item => item.channel === channel)
  }

  function entrySummaryText(entry: PluginReleaseEntry): string | undefined {
    if (isEnglish) return entry.summaryEn ?? entry.summary
    return entry.summary ?? entry.summaryEn
  }

  async function refreshCatalog(refreshOptions?: {
    readonly keepSelectView?: boolean
    readonly selectChannelAfterLoad?: VersionChannelKind
  }): Promise<void> {
    if (closed) return
    loadController?.abort()
    const controller = new AbortController()
    loadController = controller
    const prevSelect = refreshOptions?.keepSelectView && view.kind === 'select' ? view : undefined
    if (prevSelect) {
      view = { ...prevSelect, refreshing: true }
    } else {
      view = { kind: 'loading' }
    }
    render()

    try {
      const data = await loadSelfUpdateDialogData({
        currentVersion: options.currentVersion,
        includeBeta,
        ...(options.loadExtensions ? { loadExtensions: options.loadExtensions } : {}),
        ...(options.fetcher ? { fetcher: options.fetcher } : {}),
        ...(options.storage ? { storage: options.storage } : {}),
        signal: controller.signal,
      })
      if (closed || controller.signal.aborted) return
      const preferredChannel = refreshOptions?.selectChannelAfterLoad
        ?? (prevSelect?.selectedChannel && getSelectedOption(data, prevSelect.selectedChannel)
          ? prevSelect.selectedChannel
          : undefined)
      const nextChannel = preferredChannel && getSelectedOption(data, preferredChannel)
        ? preferredChannel
        : data.defaultSelection
      const nextOpt = getSelectedOption(data, nextChannel)
      view = {
        kind: 'select',
        data,
        ...(nextChannel ? { selectedChannel: nextChannel } : {}),
        registry: prevSelect?.userPickedRegistry
          ? prevSelect.registry
          : (nextOpt?.registry ?? data.defaultRegistry),
        userPickedRegistry: Boolean(prevSelect?.userPickedRegistry),
        syncExtensions: prevSelect
          ? prevSelect.syncExtensions
          : (data.installedRegistryExtensions?.length ?? 0) > 0,
        refreshing: false,
      }
      render()
    } catch (error) {
      if (closed || controller.signal.aborted) return
      view = { kind: 'load-error', detail: errorMessage(error) }
      render()
    } finally {
      if (loadController === controller) loadController = undefined
    }
  }

  function attachProgressListeners(requestId: string): void {
    stopRuntimeSubscriptions()
    if (options.subscribePluginEvents) {
      disposeEvents = options.subscribePluginEvents({
        onUpdateState(progress: PluginUpdateProgress) {
          if (closed || view.kind !== 'running' || progress.requestId !== requestId) return
          const failedAtStep = progress.step === 'restoring'
            ? (view.step === 'restoring' ? view.failedAtStep : view.step)
            : undefined
          view = {
            ...view,
            step: progress.step,
            ...(failedAtStep ? { failedAtStep } : {}),
          }
          render()
        },
        onInstallState(progress: PluginInstallProgress) {
          if (closed || view.kind !== 'running' || progress.requestId !== requestId) return
          const nextStep = view.step === 'restoring'
            ? 'restoring'
            : progress.phase === 'applying'
              ? 'applying'
              : 'installing'
          const nextCancelling = progress.phase === 'cancelling' ? true : view.cancelling
          view = {
            ...view,
            step: nextStep,
            cancelling: nextCancelling,
            ...(progress.attempt ? { attempt: progress.attempt } : {}),
          }
          render()
        },
        onInstallLog(chunk: PluginInstallLogChunk) {
          if (closed || view.kind !== 'running') return
          if (!matchesPluginLog(chunk, requestId, PLUGIN_PACKAGE_NAME)) return
          appendLogChunk(view.logs, chunk)
          if (logPreNode) {
            logPreNode.textContent = view.logs.length > 0 ? view.logs.join('\n') : t('settings.plugin.modal.logs.empty')
            logPreNode.scrollTop = logPreNode.scrollHeight
          }
          if (logToggleBtn && !view.logsExpanded) {
            logToggleBtn.textContent = t('settings.plugin.modal.logs.show', { count: view.logs.length })
          }
        },
      })
    }

    elapsedTimer = setInterval(() => {
      if (closed || view.kind !== 'running') {
        if (elapsedTimer !== undefined) {
          clearInterval(elapsedTimer)
          elapsedTimer = undefined
        }
        return
      }
      if (elapsedNode) {
        elapsedNode.textContent = t('settings.plugin.modal.progress.elapsed', { time: formatElapsed(view.startedAt) })
      }
    }, 1000)
  }

  async function startSwitch(
    data: SelfUpdateDialogData,
    targetVersion: string,
    registry: string | null,
    syncExtensions = false,
  ): Promise<void> {
    if (closed || !options.loadExtensions) return
    const requestId = crypto.randomUUID()
    const fromVersion = data.installedVersion
    const shouldSyncExtensions = Boolean(
      syncExtensions
      && comparePluginVersions(targetVersion, fromVersion) > 0
      && (data.installedRegistryExtensions?.length ?? 0) > 0,
    )
    const logs: string[] = []
    view = {
      kind: 'running',
      data,
      mode: 'switch',
      fromVersion,
      targetVersion,
      registry,
      requestId,
      step: 'checking',
      cancelling: false,
      startedAt: Date.now(),
      logs,
      logsExpanded: false,
      syncExtensions: shouldSyncExtensions,
    }
    attachProgressListeners(requestId)
    render()

    let outcome: SelfUpdateOutcome
    try {
      outcome = await applySelfUpdate(
        options.loadExtensions,
        {
          packageName: PLUGIN_PACKAGE_NAME,
          version: targetVersion,
          installed: fromVersion,
          registry,
          source: data.bundleSource,
        },
        {
          requestId,
          registryOverride: registry,
          logs,
          onStep(step) {
            if (closed || view.kind !== 'running' || view.requestId !== requestId) return
            const failedAtStep = step === 'restoring'
              ? (view.step === 'restoring' ? view.failedAtStep : view.step)
              : undefined
            view = {
              ...view,
              step,
              ...(failedAtStep ? { failedAtStep } : {}),
            }
            render()
          },
        },
      )
    } catch (error) {
      outcome = { status: 'failed', detail: errorMessage(error) }
    } finally {
      stopRuntimeSubscriptions()
    }

    if (closed) return

    let extensionSyncResult: SyncInstalledExtensionsResult | undefined
    if (
      shouldSyncExtensions
      && (outcome.status === 'applied' || outcome.status === 'restart-required')
      && options.loadExtensions
    ) {
      if (view.kind === 'running') {
        view = { ...view, step: 'syncExtensions', cancelling: false }
        render()
      }
      try {
        extensionSyncResult = await syncInstalledExtensions(options.loadExtensions, {
          enforceUpperBound: false,
          registryOverride: registry,
        })
      } catch (error) {
        extensionSyncResult = {
          items: (data.installedRegistryExtensions ?? []).map(ext => ({
            name: ext.name,
            packageName: ext.packageName,
            status: 'failed' as const,
            ...(ext.version ? { fromVersion: ext.version } : {}),
            detail: errorMessage(error),
          })),
          updatedCount: 0,
          upToDateCount: 0,
          skippedLocalCount: 0,
          failedCount: data.installedRegistryExtensions?.length ?? 0,
          restartRequired: false,
          releaseAgeEntries: [],
        }
      }
    }

    if (closed) return
    const policy = resolveResultReleaseAgeFailure(outcome, logs)
    const diagnoseCount = outcome.status === 'failed' && outcome.failedStep === 'remove'
      && policy?.code === 'ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED' && !policy.packages.length && !policy.incomplete
      ? policy.violationCount : undefined
    if (policy && outcome.status === 'failed' && !logs.join('\n').includes(outcome.detail)) logs.push(outcome.detail)
    view = {
      kind: 'result',
      data,
      mode: 'switch',
      fromVersion,
      targetVersion,
      registry,
      outcome,
      logs,
      logsExpanded: outcome.status === 'failed' && !policy?.packages.length,
      diagnosing: Boolean(diagnoseCount),
      syncExtensions: shouldSyncExtensions,
      ...(extensionSyncResult ? { extensionSyncResult } : {}),
    }
    render()
    options.onOutcome?.(outcome)
    if (diagnoseCount) {
      const entries = await diagnoseRemovalBlockers(diagnoseCount, options.fetcher)
      // A delayed response must never populate a later attempt's exemption list.
      if (closed || view.kind !== 'result' || view.outcome !== outcome) return
      view = { ...view, diagnosing: false, ...(entries.length ? { diagnosed: entries } : {}) }
      render()
    }
  }

  async function startRecovery(
    data: SelfUpdateDialogData,
    version: string,
    registry: string | null,
    fromVersion: string,
  ): Promise<void> {
    if (closed) return
    let manager: Manager | undefined = data.hostManager
    if (!manager && options.loadExtensions) {
      try { manager = (await options.loadExtensions()).manager }
      catch { /* fall back to error below */ }
    }
    if (!manager) {
      view = {
        kind: 'result',
        data,
        mode: 'recover',
        fromVersion,
        targetVersion: version,
        registry,
        outcome: { status: 'failed', failedStep: 'restore', detail: 'management-unavailable', needsManualRecovery: true },
        logs: [],
        logsExpanded: false,
      }
      render()
      return
    }

    const requestId = crypto.randomUUID()
    const logs: string[] = []
    view = {
      kind: 'running',
      data,
      mode: 'recover',
      fromVersion,
      targetVersion: version,
      registry,
      requestId,
      step: 'installing',
      cancelling: false,
      startedAt: Date.now(),
      logs,
      logsExpanded: true,
      syncExtensions: false,
    }
    attachProgressListeners(requestId)
    render()

    let outcome: SelfUpdateOutcome
    try {
      outcome = await recoverSelfBundle(manager, version, { registry, requestId })
    } catch (error) {
      outcome = { status: 'failed', failedStep: 'restore', detail: errorMessage(error), needsManualRecovery: true }
    } finally {
      stopRuntimeSubscriptions()
    }

    if (closed) return
    const policy = resolveResultReleaseAgeFailure(outcome, logs)
    if (policy && outcome.status === 'failed' && !logs.join('\n').includes(outcome.detail)) logs.push(outcome.detail)
    view = {
      kind: 'result',
      data,
      mode: 'recover',
      fromVersion,
      targetVersion: version,
      registry,
      outcome,
      logs,
      logsExpanded: outcome.status === 'failed' && !policy?.packages.length,
    }
    render()
    options.onOutcome?.(outcome)
  }

  async function requestCancel(): Promise<void> {
    if (closed || view.kind !== 'running' || view.cancelling) return
    const manager = view.data.hostManager
    if (!manager?.cancelInstall) return
    const requestId = view.requestId
    view = { ...view, cancelling: true }
    render()
    try {
      await manager.cancelInstall(requestId)
    } catch {
      // Host will still settle the active promise cleanly.
    }
  }

  function renderHeader(currentVersion: string, allowClose: boolean): HTMLElement {
    const header = el('div', 'together-su-header')
    const titleWrap = el('div', 'together-su-title-wrap')
    const title = el('h3', 'together-su-title', t('settings.plugin.modal.title'))
    title.id = 'together-su-dialog-title'
    const currentPill = el('span', 'together-su-pill', t('settings.plugin.modal.currentTag', { version: currentVersion }))
    titleWrap.append(title, currentPill)
    header.appendChild(titleWrap)

    const closeBtn = el('button', 'together-su-btn', t('settings.plugin.modal.close'))
    closeBtn.type = 'button'
    closeBtn.dataset.variant = 'ghost'
    closeBtn.disabled = !allowClose
    closeBtn.addEventListener('click', () => { if (!isBusy()) close() })
    header.appendChild(closeBtn)
    return header
  }

  function renderLogsSection(
    logs: string[],
    expanded: boolean,
    onToggle: () => void,
  ): HTMLElement {
    const box = el('div', 'together-su-logs-box')
    const toggle = el(
      'button',
      'together-su-btn',
      expanded
        ? t('settings.plugin.modal.logs.hide')
        : t('settings.plugin.modal.logs.show', { count: logs.length }),
    )
    toggle.type = 'button'
    toggle.dataset.variant = 'ghost'
    toggle.dataset.role = 'toggle-logs'
    toggle.addEventListener('click', onToggle)
    logToggleBtn = toggle
    box.appendChild(toggle)

    if (expanded) {
      const pre = el(
        'pre',
        'together-su-logs-pre',
        logs.length > 0 ? logs.join('\n') : t('settings.plugin.modal.logs.empty'),
      )
      logPreNode = pre
      box.appendChild(pre)
      pre.scrollTop = pre.scrollHeight
    } else {
      logPreNode = null
    }
    return box
  }

  function renderTabBar(): HTMLElement | null {
    const uStore = options.updateStore
    if (!uStore) return null
    const snap = uStore.getSnapshot()
    const hasTogetherUpdate = snap.availableUpdates.some(item => item.id === 'together')
    const extCount = snap.availableUpdates.filter(item => item.id !== 'together').length

    const bar = el('div', 'together-su-tabs')
    bar.setAttribute('role', 'tablist')

    const togetherTab = el('button', 'together-su-tab')
    togetherTab.type = 'button'
    togetherTab.setAttribute('role', 'tab')
    togetherTab.dataset.tab = 'together'
    togetherTab.setAttribute('aria-selected', String(activeTab === 'together'))
    togetherTab.disabled = isBusy()
    togetherTab.appendChild(el('span', undefined, t('updates.tab.together')))
    if (hasTogetherUpdate) {
      togetherTab.appendChild(el('span', 'together-su-tab-dot'))
    }
    togetherTab.addEventListener('click', () => {
      if (activeTab === 'together' || isBusy()) return
      activeTab = 'together'
      render()
    })

    const extTab = el('button', 'together-su-tab')
    extTab.type = 'button'
    extTab.setAttribute('role', 'tab')
    extTab.dataset.tab = 'extensions'
    extTab.setAttribute('aria-selected', String(activeTab === 'extensions'))
    extTab.disabled = isBusy()
    extTab.appendChild(el('span', undefined, t('updates.tab.extensions')))
    if (extCount > 0) {
      const badge = el('span', 'together-su-pill', String(extCount))
      badge.dataset.tone = 'brand'
      extTab.appendChild(badge)
    }
    extTab.addEventListener('click', () => {
      if (activeTab === 'extensions' || isBusy()) return
      activeTab = 'extensions'
      render()
    })

    bar.append(togetherTab, extTab)
    return bar
  }

  function renderExtensionsTab(currentVersion: string): void {
    const uStore = options.updateStore!
    const snap = uStore.getSnapshot()
    dialog.appendChild(renderHeader(currentVersion, !isBusy()))
    const tabs = renderTabBar()
    if (tabs) dialog.appendChild(tabs)

    const body = el('div', 'together-su-body')
    const toolbar = el('div', 'together-su-ext-toolbar')
    const meta = el('div', 'together-su-ext-meta')
    if (snap.lastMode) {
      const modePill = el(
        'span',
        'together-su-pill',
        snap.lastMode === 'manual' ? t('updates.center.modeManual') : t('updates.center.modeAuto'),
      )
      meta.appendChild(modePill)
    }
    meta.appendChild(el(
      'span',
      undefined,
      snap.lastCheckedAt
        ? t('updates.center.lastChecked', {
          time: new Date(snap.lastCheckedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        })
        : t('updates.center.neverChecked'),
    ))
    toolbar.appendChild(meta)

    const checkBtn = el(
      'button',
      'together-su-btn',
      snap.checking ? t('settings.plugin.checking') : t('updates.center.manualCheck'),
    )
    checkBtn.type = 'button'
    checkBtn.dataset.role = 'manual-check-extensions'
    checkBtn.disabled = snap.checking || extBatchBusy
    checkBtn.addEventListener('click', () => {
      void uStore.checkNow('manual', { force: true })
    })
    toolbar.appendChild(checkBtn)
    body.appendChild(toolbar)

    if (snap.error) {
      const err = el('div', 'together-su-banner', t('updates.center.checkError', { detail: snap.error }))
      err.dataset.tone = 'danger'
      err.setAttribute('role', 'alert')
      body.appendChild(err)
    }

    const extUpdates = snap.availableUpdates
      .filter(item => item.id !== 'together')
      .sort((a, b) => a.id.localeCompare(b.id))
    const heldBackExts = snap.heldBackUpdates.filter(item => item.id !== 'together')
    const blockedExts = snap.items.filter(item => item.id !== 'together' && item.blockedByTogetherVersion !== undefined)

    if (snap.checking && extUpdates.length === 0) {
      const loading = el('div', 'together-su-loading')
      loading.setAttribute('role', 'status')
      loading.append(el('span', 'together-su-spinner'), el('span', undefined, t('settings.plugin.checking')))
      body.appendChild(loading)
    } else if (extUpdates.length === 0) {
      body.appendChild(el('div', 'together-su-ext-empty', t('updates.center.upToDate')))
    } else {
      const list = el('div', 'together-su-ext-list')
      for (const item of extUpdates) {
        const row = el('div', 'together-su-ext-row')
        row.dataset.updatePackage = item.packageName
        const main = el('div', 'together-su-ext-main')
        const info = el('div', 'together-su-ext-info')

        const nameLine = el('div', 'together-su-ext-name-line')
        nameLine.append(
          el('span', 'together-su-ext-name', extensionLabel(item.id as Extension, t)),
          el('span', 'together-su-ext-pkg', item.packageName),
        )
        info.appendChild(nameLine)

        const verLine = el('div', 'together-su-ext-ver-line')
        const verPill = el('span', 'together-su-pill', `v${item.installedVersion} → v${item.targetVersion}`)
        verPill.dataset.tone = 'brand'
        verLine.appendChild(verPill)
        if (item.withinReleaseAgeCooldown) {
          const coolPill = el('span', 'together-su-pill', t('updates.center.within24h'))
          coolPill.dataset.tone = 'warn'
          verLine.appendChild(coolPill)
        }
        const ageText = formatRelativeAge(item.targetPublishedAt)
        if (ageText) verLine.appendChild(el('span', undefined, ageText))
        info.appendChild(verLine)

        const op = extOps.get(item.packageName)
        const btn = el(
          'button',
          'together-su-btn',
          op?.kind === 'updating' ? t('settings.plugin.updating') : t('updates.center.updateItem'),
        )
        btn.type = 'button'
        btn.disabled = extBatchBusy || op?.kind === 'updating' || !options.loadExtensions
        btn.addEventListener('click', () => { void updateExtensionItem(item) })

        main.append(info, btn)
        row.appendChild(main)

        if (op?.kind === 'updated') {
          const st = el('div', 'together-su-ext-status', t('updates.center.itemUpdated'))
          st.dataset.tone = 'success'
          row.appendChild(st)
        } else if (op?.kind === 'restart-required') {
          const st = el('div', 'together-su-ext-status', t('updates.center.itemRestart'))
          st.dataset.tone = 'success'
          row.appendChild(st)
        } else if (op?.kind === 'failed') {
          const st = el('div', 'together-su-ext-status')
          st.dataset.tone = 'danger'
          st.appendChild(el('span', undefined, t('settings.plugin.updateFailed', { detail: op.detail ?? '' })))
          if (op.releaseAgeFailure) {
            const exemptBtn = el(
              'button',
              'together-su-btn',
              op.exempting ? t('settings.plugin.updating') : t('updates.center.exemptAndRetry'),
            )
            exemptBtn.type = 'button'
            exemptBtn.disabled = Boolean(op.exempting)
            exemptBtn.addEventListener('click', () => { void exemptAndRetryExtension(item, op.releaseAgeFailure!) })
            st.appendChild(exemptBtn)
          }
          row.appendChild(st)
        }
        list.appendChild(row)
      }
      body.appendChild(list)
    }

    if (heldBackExts.length > 0) {
      const held = el('div', 'together-su-held-row')
      held.dataset.togetherHeldBack = 'true'
      held.appendChild(el('span', undefined, t('updates.center.heldBackHint', { count: String(heldBackExts.length) })))
      const showBtn = el('button', 'together-su-btn', t('updates.center.showAllNow'))
      showBtn.type = 'button'
      showBtn.disabled = snap.checking || extBatchBusy
      showBtn.addEventListener('click', () => { void uStore.checkNow('manual', { force: true }) })
      held.appendChild(showBtn)
      body.appendChild(held)
    }

    if (blockedExts.length > 0) {
      const warn = el(
        'div',
        'together-su-ext-status',
        t('updates.center.blockedByTogether', {
          packages: blockedExts
            .map(item => `${extensionLabel(item.id as Extension, t)} v${item.blockedByTogetherVersion}`)
            .join('、'),
        }),
      )
      warn.dataset.tone = 'warn'
      body.appendChild(warn)
    }

    dialog.appendChild(body)

    const footer = el('div', 'together-su-footer')
    footer.appendChild(el(
      'span',
      'together-su-ext-meta',
      snap.autoCheckEnabled ? t('updates.center.autoOn') : t('updates.center.autoOff'),
    ))
    const actions = el('div', 'together-su-footer-actions')
    if (extUpdates.length > 0 && options.loadExtensions) {
      const allBtn = el(
        'button',
        'together-su-btn',
        extBatchBusy
          ? t('settings.plugin.updating')
          : t('updates.center.updateAllExtensions', { count: String(extUpdates.length) }),
      )
      allBtn.type = 'button'
      allBtn.dataset.variant = 'primary'
      allBtn.disabled = extBatchBusy || snap.checking
      allBtn.addEventListener('click', () => { void updateAllExtensions() })
      actions.appendChild(allBtn)
    }
    const closeBtn = el('button', 'together-su-btn', t('settings.plugin.modal.close'))
    closeBtn.type = 'button'
    closeBtn.disabled = isBusy()
    closeBtn.addEventListener('click', () => { if (!isBusy()) close() })
    actions.appendChild(closeBtn)
    footer.appendChild(actions)
    dialog.appendChild(footer)
  }

  function render(): void {
    if (closed) return
    elapsedNode = null
    logPreNode = null
    logToggleBtn = null
    dialog.replaceChildren()

    if (options.updateStore && activeTab === 'extensions' && view.kind !== 'running' && view.kind !== 'result') {
      const currentVer = view.kind === 'select' ? view.data.currentVersion : options.currentVersion
      renderExtensionsTab(currentVer)
      return
    }

    if (view.kind === 'loading') {
      dialog.appendChild(renderHeader(options.currentVersion, true))
      const tabs = renderTabBar()
      if (tabs) dialog.appendChild(tabs)
      const body = el('div', 'together-su-body')
      const loading = el('div', 'together-su-loading')
      loading.setAttribute('role', 'status')
      loading.append(el('span', 'together-su-spinner'), el('span', undefined, t('settings.plugin.modal.loading')))
      body.appendChild(loading)
      dialog.appendChild(body)
      return
    }

    if (view.kind === 'load-error') {
      dialog.appendChild(renderHeader(options.currentVersion, true))
      const tabs = renderTabBar()
      if (tabs) dialog.appendChild(tabs)
      const body = el('div', 'together-su-body')
      const banner = el('div', 'together-su-banner', `${t('settings.plugin.modal.loadError')} (${view.detail})`)
      banner.dataset.tone = 'danger'
      banner.setAttribute('role', 'alert')
      body.appendChild(banner)
      dialog.appendChild(body)

      const footer = el('div', 'together-su-footer')
      const actions = el('div', 'together-su-footer-actions')
      const retryBtn = el('button', 'together-su-btn', t('settings.plugin.modal.retry'))
      retryBtn.type = 'button'
      retryBtn.dataset.variant = 'primary'
      retryBtn.addEventListener('click', () => { void refreshCatalog() })
      const closeBtn = el('button', 'together-su-btn', t('settings.plugin.modal.close'))
      closeBtn.type = 'button'
      closeBtn.addEventListener('click', () => close())
      actions.append(closeBtn, retryBtn)
      footer.appendChild(actions)
      dialog.appendChild(footer)
      return
    }

    if (view.kind === 'select') {
      const selectView = view
      const { data } = selectView
      const selected = getSelectedOption(data, selectView.selectedChannel)
      dialog.appendChild(renderHeader(data.currentVersion, true))
      const tabs = renderTabBar()
      if (tabs) dialog.appendChild(tabs)

      const body = el('div', 'together-su-body')

      if (data.restartPendingVersion) {
        const pending = el('div', 'together-su-banner', t('settings.plugin.restartPending', { version: data.restartPendingVersion }))
        pending.dataset.tone = 'info'
        body.appendChild(pending)
      }

      if (!data.canSelfUpdate) {
        const noticeText = data.unsupportedReason === 'non-registry'
          ? t('settings.plugin.unsupported')
          : t('extensions.unknown')
        const notice = el('div', 'together-su-banner', noticeText)
        notice.dataset.tone = 'warn'
        body.appendChild(notice)
      }

      // Section header: version heading + manual opt-in switch for Beta releases.
      const sectionBar = el('div', 'together-su-section-bar')
      sectionBar.appendChild(el('span', 'together-su-section-heading', t('settings.plugin.modal.versionsHeading')))

      const betaToggle = el('label', 'together-su-beta-toggle')
      betaToggle.dataset.checked = String(includeBeta)
      betaToggle.title = t('settings.plugin.modal.betaToggle.hint')
      const switchWrap = el('span', 'together-su-switch')
      const betaInput = document.createElement('input')
      betaInput.type = 'checkbox'
      betaInput.checked = includeBeta
      betaInput.setAttribute('role', 'switch')
      betaInput.setAttribute('aria-checked', String(includeBeta))
      betaInput.dataset.role = 'include-beta-toggle'
      betaInput.addEventListener('change', () => {
        if (view.kind !== 'select') return
        const nextIncludeBeta = betaInput.checked
        includeBeta = nextIncludeBeta
        writeBetaChannelEnabled(nextIncludeBeta, options.storage)
        const nextTargetChannel = nextIncludeBeta
          ? 'beta'
          : (view.selectedChannel === 'beta' ? 'stable' : view.selectedChannel)
        void refreshCatalog({
          keepSelectView: true,
          ...(nextTargetChannel ? { selectChannelAfterLoad: nextTargetChannel } : {}),
        })
      })
      const switchTrack = el('span', 'together-su-switch-track')
      switchWrap.append(betaInput, switchTrack)
      betaToggle.append(
        switchWrap,
        el('span', undefined, t('settings.plugin.modal.betaToggle.label')),
      )
      if (selectView.refreshing) {
        betaToggle.appendChild(el('span', 'together-su-beta-loading', t('settings.plugin.modal.betaToggle.loading')))
      }
      sectionBar.appendChild(betaToggle)
      body.appendChild(sectionBar)

      // Channel cards: stable + previous by default; include beta card only when manually enabled.
      const orderedChannels: readonly VersionChannelKind[] = includeBeta
        ? ['stable', 'beta', 'previous']
        : ['stable', 'previous']
      const channelsGrid = el('div', 'together-su-channels')
      channelsGrid.dataset.columns = String(orderedChannels.length)
      for (const channel of orderedChannels) {
        const option = getSelectedOption(data, channel)
        const card = el('button', 'together-su-card')
        card.type = 'button'
        card.dataset.channel = channel
        card.setAttribute('aria-pressed', String(option !== undefined && selectView.selectedChannel === channel))

        const cardTop = el('div', 'together-su-card-top')
        cardTop.appendChild(el('span', 'together-su-card-label', t(`settings.plugin.modal.channel.${channel}`)))
        if (option) {
          const relationBadge = el('span', 'together-su-pill', t(`settings.plugin.modal.badge.${option.relation}`))
          if (option.relation === 'upgrade') relationBadge.dataset.tone = 'brand'
          else if (option.relation === 'downgrade') relationBadge.dataset.tone = 'warn'
          cardTop.appendChild(relationBadge)
        }
        card.appendChild(cardTop)

        if (!option) {
          card.disabled = true
          card.appendChild(el('span', 'together-su-card-meta', t(`settings.plugin.modal.empty.${channel}`)))
        } else {
          card.appendChild(el('span', 'together-su-card-version', `v${option.version}`))

          const badges = el('div', 'together-su-card-badges')
          if (option.fromHistory) {
            badges.appendChild(el('span', 'together-su-pill', t('settings.plugin.modal.badge.history')))
          }
          if (option.prerelease) {
            const betaBadge = el('span', 'together-su-pill', t('settings.plugin.modal.badge.beta'))
            betaBadge.dataset.tone = 'warn'
            badges.appendChild(betaBadge)
          }
          if (option.incompatible) {
            const incBadge = el('span', 'together-su-pill', t('settings.plugin.modal.badge.incompatible'))
            incBadge.dataset.tone = 'danger'
            badges.appendChild(incBadge)
          }
          if (badges.childElementCount > 0) {
            card.appendChild(badges)
          }

          const date = formatDate(option.publishedAt)
          if (date || option.mirrorSynced) {
            const cardFoot = el('div', 'together-su-card-foot')
            cardFoot.appendChild(el('span', undefined, date ?? ''))
            if (option.mirrorSynced) {
              cardFoot.appendChild(el('span', 'together-su-mirror-dot', t('settings.plugin.modal.badge.mirrorReady')))
            }
            card.appendChild(cardFoot)
          }

          card.addEventListener('click', () => {
            if (view.kind !== 'select') return
            view = {
              ...view,
              selectedChannel: channel,
              registry: view.userPickedRegistry ? view.registry : option.registry,
            }
            render()
          })
        }
        channelsGrid.appendChild(card)
      }
      body.appendChild(channelsGrid)

      // Relative changelog panel rendered as structured Markdown.
      if (selected) {
        const summary = summarizeChangelogBetween(data.currentVersion, selected.version, data.catalog.releases)
        const notesBox = el('div', 'together-su-notes')
        notesBox.dataset.role = 'changelog'

        const notesBar = el('div', 'together-su-notes-bar')
        const notesTitleWrap = el('div', 'together-su-notes-title-wrap')
        const headingText = summary.direction === 'upgrade'
          ? t('settings.plugin.modal.notes.upgrade', { from: summary.from, to: summary.to, count: summary.entries.length })
          : summary.direction === 'downgrade'
            ? t('settings.plugin.modal.notes.downgrade', { from: summary.from, to: summary.to, count: summary.entries.length })
            : t('settings.plugin.modal.notes.same', { version: summary.from })
        notesTitleWrap.appendChild(el('span', 'together-su-notes-title', headingText))
        notesBar.appendChild(notesTitleWrap)
        if (summary.entries.length > 0) {
          notesBar.appendChild(el('span', 'together-su-pill', t('settings.plugin.modal.notes.count', { count: summary.entries.length })))
        }
        notesBox.appendChild(notesBar)

        const notesScroll = el('div', 'together-su-notes-scroll')
        if (summary.entries.length === 0) {
          notesScroll.appendChild(el('p', 'together-su-note-empty', t('settings.plugin.modal.notes.empty')))
          const releasesLink = el('a', 'together-su-link', t('settings.plugin.release'))
          releasesLink.href = `${PLUGIN_REPOSITORY_URL}/releases`
          releasesLink.target = '_blank'
          releasesLink.rel = 'noopener noreferrer'
          notesScroll.appendChild(releasesLink)
        } else {
          for (const entry of summary.entries) {
            const item = el('div', 'together-su-note-entry')
            const head = el('div', 'together-su-note-head')
            const meta = el('div', 'together-su-note-meta')
            meta.appendChild(el('span', 'together-su-note-ver', `v${entry.version}`))
            if (entry.prerelease) {
              const pill = el('span', 'together-su-pill', t('settings.plugin.modal.badge.beta'))
              pill.dataset.tone = 'warn'
              meta.appendChild(pill)
            }
            const pubDate = formatDate(entry.publishedAt)
            if (pubDate) {
              meta.appendChild(el('span', undefined, pubDate))
            }
            head.appendChild(meta)

            const link = el('a', 'together-su-link', `${t('settings.plugin.modal.notes.github')} (${entry.tag})`)
            link.href = entry.url ?? `${PLUGIN_REPOSITORY_URL}/releases/tag/${entry.tag}`
            link.target = '_blank'
            link.rel = 'noopener noreferrer'
            head.appendChild(link)
            item.appendChild(head)

            const text = entrySummaryText(entry)
            if (text && text.trim()) {
              item.appendChild(renderReleaseMarkdown(text))
            } else {
              item.appendChild(el('p', 'together-su-note-empty', t('settings.plugin.modal.notes.empty')))
            }
            notesScroll.appendChild(item)
          }
        }
        notesBox.appendChild(notesScroll)
        body.appendChild(notesBox)
      }

      if (
        selected?.relation === 'upgrade'
        && data.canSelfUpdate
        && (data.installedRegistryExtensions?.length ?? 0) > 0
      ) {
        const extCount = data.installedRegistryExtensions!.length
        const syncLabel = el('label', 'together-su-sync-opt')
        const checkbox = document.createElement('input')
        checkbox.type = 'checkbox'
        checkbox.checked = selectView.syncExtensions
        checkbox.dataset.role = 'sync-extensions-toggle'
        checkbox.addEventListener('change', () => {
          if (view.kind !== 'select') return
          view = { ...view, syncExtensions: checkbox.checked }
          render()
        })
        const textWrap = el('span', 'together-su-sync-opt-text')
        textWrap.appendChild(el('span', 'together-su-sync-opt-title', t('settings.plugin.modal.syncExtensions.label', { count: extCount })))
        textWrap.appendChild(el('span', 'together-su-sync-opt-note', t('settings.plugin.modal.syncExtensions.note')))
        syncLabel.append(checkbox, textWrap)
        body.appendChild(syncLabel)
      }

      dialog.appendChild(body)

      // Footer: registry selector + primary install/rollback action.
      const footer = el('div', 'together-su-footer')
      if (data.canSelfUpdate) {
        const regWrap = el('label', 'together-su-registry')
        regWrap.appendChild(el('span', undefined, t('settings.plugin.modal.registry.label')))
        const select = el('select', 'together-su-select')
        select.dataset.role = 'registry-select'
        const choices: Array<{ value: string; label: string }> = [
          { value: NPM_MIRROR_REGISTRY, label: t('settings.plugin.modal.registry.mirror') },
          { value: OFFICIAL_NPM_REGISTRY, label: t('settings.plugin.modal.registry.official') },
          { value: '', label: t('settings.plugin.modal.registry.default') },
        ]
        for (const choice of choices) {
          const opt = document.createElement('option')
          opt.value = choice.value
          opt.textContent = choice.label
          select.appendChild(opt)
        }
        select.value = selectView.registry ?? ''
        select.addEventListener('change', () => {
          if (view.kind !== 'select') return
          view = {
            ...view,
            registry: select.value || null,
            userPickedRegistry: true,
          }
          render()
        })
        regWrap.appendChild(select)
        footer.appendChild(regWrap)
      }

      const actions = el('div', 'together-su-footer-actions')
      const refreshBtn = el('button', 'together-su-btn', t('settings.plugin.modal.refresh'))
      refreshBtn.type = 'button'
      refreshBtn.disabled = Boolean(selectView.refreshing)
      refreshBtn.addEventListener('click', () => { void refreshCatalog({ keepSelectView: true }) })
      actions.appendChild(refreshBtn)

      if (selected && data.canSelfUpdate) {
        const isCurrent = selected.relation === 'current'
        const isDowngradeBlocked = selected.relation === 'downgrade' && !data.canDowngrade
        const primaryDisabled = isCurrent || selected.incompatible || isDowngradeBlocked
        const actionLabel = selected.incompatible
          ? t('settings.plugin.modal.action.incompatible')
          : isCurrent
            ? t('settings.plugin.modal.action.current')
            : selected.relation === 'downgrade'
              ? t('settings.plugin.modal.action.downgrade', { version: selected.version })
              : selected.prerelease
                ? t('settings.plugin.modal.action.beta', { version: selected.version })
                : t('settings.plugin.modal.action.upgrade', { version: selected.version })

        const primaryBtn = el('button', 'together-su-btn', actionLabel)
        primaryBtn.type = 'button'
        primaryBtn.dataset.variant = 'primary'
        primaryBtn.dataset.role = 'apply-version'
        primaryBtn.disabled = primaryDisabled
        primaryBtn.addEventListener('click', () => {
          if (view.kind !== 'select' || primaryDisabled) return
          void startSwitch(data, selected.version, view.registry, view.syncExtensions)
        })
        actions.appendChild(primaryBtn)
      }

      footer.appendChild(actions)
      dialog.appendChild(footer)
      return
    }

    if (view.kind === 'running') {
      const running = view
      dialog.appendChild(renderHeader(running.data.currentVersion, false))
      const body = el('div', 'together-su-body')

      const titleBanner = el(
        'div',
        'together-su-banner',
        running.mode === 'recover'
          ? t('settings.plugin.modal.progress.recoverTitle', { version: running.targetVersion })
          : t('settings.plugin.modal.progress.title', { from: running.fromVersion, to: running.targetVersion }),
      )
      titleBanner.dataset.tone = 'info'
      titleBanner.setAttribute('role', 'status')
      body.appendChild(titleBanner)

      body.appendChild(el('div', 'together-su-card-meta', t('settings.plugin.modal.progress.hint')))

      const metaRow = el('div', 'together-su-progress-meta')
      const regText = running.attempt
        ? t('settings.plugin.modal.step.attempt', {
            registry: formatRegistryLabel(running.attempt.registry, t),
            index: running.attempt.index,
            total: running.attempt.total,
          })
        : formatRegistryLabel(running.registry, t)
      metaRow.appendChild(el('span', undefined, regText))
      const elapsed = el('span', undefined, t('settings.plugin.modal.progress.elapsed', { time: formatElapsed(running.startedAt) }))
      elapsedNode = elapsed
      metaRow.appendChild(elapsed)
      body.appendChild(metaRow)

      const stepOrder: readonly ('checking' | 'removing' | 'installing' | 'applying' | 'syncExtensions')[] = running.mode === 'recover'
        ? ['installing', 'applying']
        : running.syncExtensions
          ? ['checking', 'removing', 'installing', 'applying', 'syncExtensions']
          : ['checking', 'removing', 'installing', 'applying']
      const activeIdx = running.step === 'restoring'
        ? (running.failedAtStep ? stepOrder.indexOf(running.failedAtStep) : -1)
        : Math.max(0, stepOrder.indexOf(running.step))

      const stepList = el('ol', 'together-su-steps')
      stepOrder.forEach((stepKey, idx) => {
        const li = el('li', 'together-su-step')
        const state = running.step === 'restoring'
          ? (activeIdx >= 0
              ? (idx < activeIdx ? 'done' : idx === activeIdx ? 'failed' : 'pending')
              : 'pending')
          : (idx < activeIdx ? 'done' : idx === activeIdx ? 'active' : 'pending')
        li.dataset.state = state
        li.dataset.step = stepKey
        const dotText = state === 'done' ? '✓' : state === 'failed' ? '×' : ''
        const dot = el('span', 'together-su-dot', dotText)
        const label = t(`settings.plugin.modal.step.${stepKey}`, {
          from: running.fromVersion,
          to: running.targetVersion,
        })
        li.append(dot, el('span', undefined, label))
        stepList.appendChild(li)
      })

      if (running.step === 'restoring') {
        const li = el('li', 'together-su-step')
        li.dataset.state = 'warn'
        li.dataset.step = 'restoring'
        li.append(
          el('span', 'together-su-dot', '!'),
          el('span', undefined, t('settings.plugin.modal.step.restoring', { from: running.fromVersion })),
        )
        stepList.appendChild(li)
      }
      body.appendChild(stepList)

      body.appendChild(renderLogsSection(running.logs, running.logsExpanded, () => {
        if (view.kind !== 'running') return
        view = { ...view, logsExpanded: !view.logsExpanded }
        render()
      }))

      dialog.appendChild(body)

      const footer = el('div', 'together-su-footer')
      const actions = el('div', 'together-su-footer-actions')
      if (running.data.hostManager?.cancelInstall && (running.step === 'installing' || running.step === 'checking')) {
        const cancelBtn = el(
          'button',
          'together-su-btn',
          t(running.cancelling ? 'settings.plugin.modal.action.cancelling' : 'settings.plugin.modal.action.cancel'),
        )
        cancelBtn.type = 'button'
        cancelBtn.dataset.role = 'cancel-install'
        cancelBtn.disabled = running.cancelling
        cancelBtn.addEventListener('click', () => { void requestCancel() })
        actions.appendChild(cancelBtn)
      }
      footer.appendChild(actions)
      dialog.appendChild(footer)
      return
    }

    // Result & Fail-Safe Recovery View
    const resultView = view
    const { outcome } = resultView
    const needsRecovery = (outcome.status === 'failed' || outcome.status === 'cancelled') && Boolean(outcome.needsManualRecovery)
    const releaseAgeFailure = resolveResultReleaseAgeFailure(outcome, resultView.logs)
    const retryTargetVersion = needsRecovery ? resultView.fromVersion : resultView.targetVersion
    const exemptionEntries = resultView.diagnosed ?? releaseAgeFailure?.packages.map(({ name, version }) => ({ name, version })) ?? []
    const failedStep = outcome.status === 'failed' ? outcome.failedStep : undefined
    const stage = failedStep ? t(`settings.plugin.modal.failure.${failedStep}`) : undefined

    dialog.appendChild(renderHeader(
      outcome.status === 'applied' ? outcome.version : resultView.data.currentVersion,
      !resultView.exempting,
    ))
    const body = el('div', 'together-su-body')

    if (releaseAgeFailure) {
      const banner = el('div', 'together-su-banner')
      banner.dataset.tone = needsRecovery ? 'danger' : 'warn'
      banner.dataset.role = 'release-age-banner'
      banner.setAttribute('role', 'alert')

      const content = el('div', 'together-su-release-age')
      content.appendChild(el('div', 'together-su-release-age-title', stage ?? t('settings.plugin.modal.releaseAge.title')))
      if (needsRecovery) {
        content.appendChild(el('div', undefined, t('settings.plugin.modal.releaseAge.bodyLost', { from: resultView.fromVersion })))
      } else if (outcome.status === 'failed' && outcome.restoredFrom) {
        content.appendChild(el('div', undefined, t('settings.plugin.modal.releaseAge.body', { from: outcome.restoredFrom })))
      }
      if (exemptionEntries.length > 0) {
        content.appendChild(el('div', undefined, t(resultView.diagnosed
          ? 'settings.plugin.modal.releaseAge.diagnosed' : 'settings.plugin.modal.releaseAge.named')))
        const chips = el('div', 'together-su-blockers')
        for (const entry of exemptionEntries) {
          chips.appendChild(el('code', 'together-su-chip', `${entry.name}@${entry.version}`))
        }
        content.appendChild(chips)
        content.appendChild(el('div', 'together-su-release-age-note', t('settings.plugin.modal.releaseAge.scopeNote')))
      } else {
        const count = releaseAgeFailure.violationCount
        content.appendChild(el('div', undefined, resultView.diagnosing
          ? t('settings.plugin.modal.releaseAge.diagnosing')
          : count ? t('settings.plugin.modal.releaseAge.unknownCount', { count })
            : t('settings.plugin.modal.releaseAge.unknown')))
      }

      if (resultView.exemptError) {
        content.appendChild(el(
          'div',
          'together-su-release-age-error',
          t('settings.plugin.modal.releaseAge.failed', { detail: resultView.exemptError }),
        ))
      }

      banner.appendChild(content)
      body.appendChild(banner)
    } else {
      let bannerText: string
      let bannerTone: 'success' | 'warn' | 'danger'
      if (outcome.status === 'applied') {
        bannerText = t('settings.plugin.modal.result.applied', { version: outcome.version })
        bannerTone = 'success'
      } else if (outcome.status === 'restart-required') {
        bannerText = t('settings.plugin.modal.result.restart', { version: outcome.version })
        bannerTone = 'success'
      } else if (outcome.status === 'cancelled') {
        bannerText = outcome.restoredFrom
          ? t('settings.plugin.modal.result.cancelledRestored', { from: outcome.restoredFrom })
          : t('settings.plugin.modal.result.cancelledLost', { from: resultView.fromVersion })
        bannerTone = outcome.needsManualRecovery ? 'danger' : 'warn'
      } else {
        bannerText = outcome.restoredFrom
          ? t('settings.plugin.modal.result.failedRestored', { from: outcome.restoredFrom, detail: outcome.detail })
          : outcome.needsManualRecovery
            ? t('settings.plugin.modal.result.failedLost', { from: resultView.fromVersion, detail: outcome.detail })
            : t('settings.plugin.updateFailed', { detail: outcome.detail })
        bannerTone = 'danger'
      }

      const banner = el('div', 'together-su-banner', stage ? `${stage}: ${bannerText}` : bannerText)
      banner.dataset.tone = bannerTone
      banner.setAttribute('role', bannerTone === 'danger' ? 'alert' : 'status')
      body.appendChild(banner)
    }

    if (resultView.extensionSyncResult && resultView.extensionSyncResult.items.length > 0) {
      const syncRes = resultView.extensionSyncResult
      const box = el('div', 'together-su-sync-result')
      box.dataset.role = 'extension-sync-result'
      const head = el('div', 'together-su-sync-head')
      head.appendChild(el('span', 'together-su-sync-title', t('settings.plugin.modal.syncResult.title')))
      head.appendChild(el('span', 'together-su-sync-summary', t('settings.plugin.modal.syncResult.summary', {
        updated: syncRes.updatedCount,
        upToDate: syncRes.upToDateCount,
        failed: syncRes.failedCount,
      })))
      box.appendChild(head)

      const list = el('ul', 'together-su-sync-list')
      for (const item of syncRes.items) {
        const li = el('li', 'together-su-sync-row')
        let detail = ''
        if (item.status === 'updated' || item.status === 'restart-required') {
          li.dataset.tone = 'success'
          detail = t('settings.plugin.modal.syncResult.updated', {
            from: item.fromVersion ?? '?',
            to: item.toVersion ?? '?',
          })
        } else if (item.status === 'up-to-date') {
          detail = t('settings.plugin.modal.syncResult.upToDate', {
            version: item.fromVersion ?? '?',
          })
        } else if (item.status === 'skipped-local') {
          detail = t('settings.plugin.modal.syncResult.skippedLocal')
        } else {
          li.dataset.tone = 'error'
          detail = t('settings.plugin.modal.syncResult.failed', {
            detail: item.detail ?? item.status,
          })
        }
        li.append(el('span', undefined, extensionLabel(item.name, t)), el('span', undefined, detail))
        list.appendChild(li)
      }
      box.appendChild(list)
      if (syncRes.releaseAgeEntries.length > 0) {
        box.appendChild(el('div', 'together-su-release-age-note', t('settings.plugin.modal.syncResult.releaseAgeHint')))
      }
      body.appendChild(box)
    }

    if (resultView.logs.length > 0) {
      body.appendChild(renderLogsSection(resultView.logs, resultView.logsExpanded, () => {
        if (view.kind !== 'result') return
        view = { ...view, logsExpanded: !view.logsExpanded }
        render()
      }))
    }
    dialog.appendChild(body)

    const footer = el('div', 'together-su-footer')
    const actions = el('div', 'together-su-footer-actions')

    if (releaseAgeFailure && exemptionEntries.length > 0) {
      const exemptBtn = el(
        'button',
        'together-su-btn',
        resultView.exempting
          ? t('settings.plugin.modal.releaseAge.applying')
          : needsRecovery
            ? t('settings.plugin.modal.releaseAge.actionRecover', { version: retryTargetVersion })
            : t('settings.plugin.modal.releaseAge.action', { version: retryTargetVersion }),
      )
      exemptBtn.type = 'button'
      exemptBtn.dataset.variant = 'primary'
      exemptBtn.dataset.role = 'exempt-release-age-retry'
      exemptBtn.disabled = Boolean(resultView.exempting)
      exemptBtn.addEventListener('click', () => {
        if (closed || view.kind !== 'result' || view.exempting) return
        const { exemptError: _prevError, ...restView } = view
        view = { ...restView, exempting: true }
        render()
        void (async () => {
          const result = await exemptReleaseAgeBlockers(exemptionEntries, {
            ...(resultView.diagnosed
              ? { diagnosed: true }
              : { targetSpec: { name: PLUGIN_PACKAGE_NAME, version: retryTargetVersion } }),
            ...(options.fetcher ? { fetcher: options.fetcher } : {}),
            ...(resultView.data.hostManager?.setBundleEnabled
              ? {
                  ensureHostEnabled: async () => {
                    await resultView.data.hostManager?.setBundleEnabled?.(PLUGIN_PACKAGE_NAME, true)
                  },
                }
              : {}),
          })
          if (closed || view.kind !== 'result' || view.outcome !== resultView.outcome) return
          if (!result.ok) {
            view = { ...view, exempting: false, exemptError: result.error }
            render()
            return
          }
          if (needsRecovery) {
            void startRecovery(resultView.data, resultView.fromVersion, resultView.registry, resultView.fromVersion)
          } else {
            void startSwitch(resultView.data, resultView.targetVersion, resultView.registry, Boolean(resultView.syncExtensions))
          }
        })()
      })
      actions.appendChild(exemptBtn)
    }

    if (needsRecovery) {
      const recoverMirrorBtn = el(
        'button',
        'together-su-btn',
        t('settings.plugin.modal.action.recoverMirror', { version: resultView.fromVersion }),
      )
      recoverMirrorBtn.type = 'button'
      if (!exemptionEntries.length) recoverMirrorBtn.dataset.variant = 'danger'
      recoverMirrorBtn.dataset.role = 'recover-mirror'
      recoverMirrorBtn.disabled = Boolean(resultView.exempting)
      recoverMirrorBtn.addEventListener('click', () => {
        void startRecovery(resultView.data, resultView.fromVersion, NPM_MIRROR_REGISTRY, resultView.fromVersion)
      })

      const recoverOfficialBtn = el(
        'button',
        'together-su-btn',
        t('settings.plugin.modal.action.recoverOfficial', { version: resultView.fromVersion }),
      )
      recoverOfficialBtn.type = 'button'
      recoverOfficialBtn.dataset.role = 'recover-official'
      recoverOfficialBtn.disabled = Boolean(resultView.exempting)
      recoverOfficialBtn.addEventListener('click', () => {
        void startRecovery(resultView.data, resultView.fromVersion, OFFICIAL_NPM_REGISTRY, resultView.fromVersion)
      })

      actions.append(recoverOfficialBtn, recoverMirrorBtn)
    }

    if (outcome.status === 'failed' || outcome.status === 'cancelled') {
      const nextRegistry = alternateRegistry(resultView.registry)
      const retryOtherBtn = el(
        'button',
        'together-su-btn',
        t('settings.plugin.modal.action.retryOtherRegistry', { version: resultView.targetVersion }),
      )
      retryOtherBtn.type = 'button'
      retryOtherBtn.dataset.role = 'retry-other-registry'
      retryOtherBtn.disabled = Boolean(resultView.exempting)
      retryOtherBtn.addEventListener('click', () => {
        if (needsRecovery) {
          void startRecovery(resultView.data, resultView.targetVersion, nextRegistry, resultView.fromVersion)
        } else {
          void startSwitch(resultView.data, resultView.targetVersion, nextRegistry, Boolean(resultView.syncExtensions))
        }
      })
      actions.appendChild(retryOtherBtn)

      if (!needsRecovery) {
        const backBtn = el('button', 'together-su-btn', t('settings.plugin.modal.action.back'))
        backBtn.type = 'button'
        backBtn.disabled = Boolean(resultView.exempting)
        backBtn.addEventListener('click', () => { void refreshCatalog() })
        actions.appendChild(backBtn)
      }
    }

    const closeBtn = el('button', 'together-su-btn', t('settings.plugin.modal.close'))
    closeBtn.type = 'button'
    closeBtn.disabled = Boolean(resultView.exempting)
    if (outcome.status === 'applied' || outcome.status === 'restart-required') {
      closeBtn.dataset.variant = 'primary'
    }
    closeBtn.addEventListener('click', () => { if (!isBusy()) close() })
    actions.appendChild(closeBtn)

    footer.appendChild(actions)
    dialog.appendChild(footer)
  }

  const handle: SelfUpdateOverlayHandle = {
    root: backdrop,
    close,
    isBusy,
  }
  store.active = handle
  if (options.updateStore) {
    unsubscribeUpdateStore = options.updateStore.subscribe(() => {
      if (!closed) render()
    })
    if (options.triggerManualCheck) {
      void options.updateStore.checkNow('manual', { force: true })
    }
  }
  void refreshCatalog()
  return handle
}
