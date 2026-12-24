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
  parseReleaseAgeFailure,
  summarizeChangelogBetween,
  type PluginReleaseEntry,
  type ReleaseAgeExemptEntry,
  type ReleaseAgeFailureInfo,
} from '../plugin-update-contract.ts'
import {
  NPM_MIRROR_REGISTRY,
  OFFICIAL_NPM_REGISTRY,
  applySelfUpdate,
  exemptReleaseAgeBlockers,
  loadSelfUpdateDialogData,
  recoverSelfBundle,
  type ExtensionActions,
  type Manager,
  type PluginInstallLogChunk,
  type PluginInstallProgress,
  type PluginUpdateProgress,
  type PluginUpdateStep,
  type SelectableVersionOption,
  type SelfUpdateDialogData,
  type SelfUpdateOutcome,
  type SubscribePluginManagerEvents,
  type VersionChannelKind,
} from './extension-manager.ts'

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
    }
  | {
      readonly kind: 'running'
      readonly data: SelfUpdateDialogData
      readonly mode: 'switch' | 'recover'
      readonly fromVersion: string
      readonly targetVersion: string
      readonly registry: string | null
      readonly requestId: string
      readonly step: PluginUpdateStep | 'applying'
      readonly attempt?: PluginInstallProgress['attempt']
      readonly cancelling: boolean
      readonly startedAt: number
      readonly logs: string[]
      readonly logsExpanded: boolean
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
      readonly exempting?: boolean
      readonly exemptError?: string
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
  background: rgba(15, 23, 42, 0.56);
  backdrop-filter: blur(4px);
  font-family: var(--dsw-font-family-sans, "PingFang SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
  color: var(--dsw-alias-label-primary, #1f2328);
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
  width: min(740px, 100%);
  max-height: min(86vh, 760px);
  display: flex;
  flex-direction: column;
  border-radius: 16px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.24));
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, #ffffff));
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}
.together-su-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 20px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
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
  font-weight: 600;
  line-height: 1.3;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.5;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
  color: var(--dsw-alias-label-secondary, #57606a);
}
.together-su-pill[data-tone="brand"] {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #3b82f6) 14%, transparent);
  color: var(--dsw-alias-brand-primary, #2563eb);
}
.together-su-pill[data-tone="warn"] {
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
}
.together-su-pill[data-tone="danger"] {
  background: rgba(239, 68, 68, 0.15);
  color: var(--dsw-alias-label-error, #dc2626);
}
.together-su-pill[data-tone="success"] {
  background: rgba(16, 185, 129, 0.15);
  color: #059669;
}
.together-su-body {
  padding: 18px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.together-su-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 14px 20px;
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
  background: var(--dsw-alias-bg-layer-2, transparent);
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
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  background: var(--dsw-alias-bg-layer-1, transparent);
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
.together-su-btn:disabled {
  opacity: 0.52;
  cursor: not-allowed;
}
.together-su-btn[data-variant="primary"] {
  border-color: var(--dsw-alias-brand-primary, #2563eb);
  background: var(--dsw-alias-brand-primary, #2563eb);
  color: #ffffff;
}
.together-su-btn[data-variant="primary"]:hover:not(:disabled) {
  filter: brightness(1.06);
}
.together-su-btn[data-variant="danger"] {
  border-color: var(--dsw-alias-label-error, #dc2626);
  background: var(--dsw-alias-label-error, #dc2626);
  color: #ffffff;
}
.together-su-btn[data-variant="ghost"] {
  border-color: transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.together-su-channels {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
@media (max-width: 640px) {
  .together-su-channels {
    grid-template-columns: 1fr;
  }
}
.together-su-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.24));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.04));
  color: inherit;
  text-align: left;
  font: inherit;
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease, box-shadow 120ms ease;
}
.together-su-card:hover:not(:disabled) {
  border-color: var(--dsw-alias-brand-primary, #2563eb);
}
.together-su-card[aria-pressed="true"] {
  border-color: var(--dsw-alias-brand-primary, #2563eb);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 8%, transparent);
  box-shadow: 0 0 0 1px var(--dsw-alias-brand-primary, #2563eb);
}
.together-su-card:disabled {
  opacity: 0.56;
  cursor: not-allowed;
}
.together-su-card-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary, #6e7781);
}
.together-su-card-version {
  font-size: 16px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #1f2328);
  word-break: break-word;
}
.together-su-card-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.together-su-card-meta {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #6e7781);
}
.together-su-notes {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.04));
  max-height: 270px;
  overflow-y: auto;
}
.together-su-notes-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #1f2328);
}
.together-su-note-entry {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
}
.together-su-note-entry:first-of-type {
  padding-top: 0;
  border-top: 0;
}
.together-su-note-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  font-weight: 600;
}
.together-su-note-body {
  margin: 0;
  white-space: pre-wrap;
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary, #4b5563);
  overflow-wrap: anywhere;
}
.together-su-link {
  color: var(--dsw-alias-brand-primary, #2563eb);
  text-decoration: none;
  font-size: 12px;
  font-weight: 500;
}
.together-su-link:hover {
  text-decoration: underline;
}
.together-su-registry {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.together-su-select {
  height: 30px;
  padding: 0 8px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  color: var(--dsw-alias-label-primary, #1f2328);
  font: inherit;
  font-size: 12px;
}
.together-su-banner {
  padding: 12px 14px;
  border-radius: 10px;
  font-size: 13px;
  line-height: 1.55;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.06));
  overflow-wrap: anywhere;
}
.together-su-banner[data-tone="info"] {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 32%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 8%, transparent);
}
.together-su-banner[data-tone="success"] {
  border-color: rgba(16, 185, 129, 0.35);
  background: rgba(16, 185, 129, 0.1);
}
.together-su-banner[data-tone="warn"] {
  border-color: rgba(245, 158, 11, 0.4);
  background: rgba(245, 158, 11, 0.1);
}
.together-su-banner[data-tone="danger"] {
  border-color: rgba(239, 68, 68, 0.42);
  background: rgba(239, 68, 68, 0.1);
  color: var(--dsw-alias-label-error, #b91c1c);
}
.together-su-release-age {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.together-su-release-age-title {
  font-size: 13.5px;
  font-weight: 600;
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
  border: 1px solid rgba(245, 158, 11, 0.42);
  background: rgba(245, 158, 11, 0.12);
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
  gap: 8px;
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
.together-su-step[data-state="warn"] {
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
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
  background: #10b981;
  border-color: #10b981;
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
`
  let style = document.head.querySelector(`style[${STYLE_ATTR}]`) as HTMLStyleElement | null
  if (!style) {
    style = document.createElement('style')
    style.setAttribute(STYLE_ATTR, '1')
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

function resolveResultReleaseAgeFailure(
  outcome: SelfUpdateOutcome,
  logs: readonly string[],
): ReleaseAgeFailureInfo | undefined {
  if (outcome.status !== 'failed') return undefined
  const combined = logs.length > 0 ? `${outcome.detail}\n${logs.join('\n')}` : outcome.detail
  const parsed = parseReleaseAgeFailure(combined)
  const direct = outcome.releaseAgeFailure
  if (!direct) return parsed
  if (!parsed) return direct
  const merged = new Map<string, ReleaseAgeFailureInfo['packages'][number]>()
  for (const item of direct.packages) merged.set(item.spec, item)
  for (const item of parsed.packages) {
    if (!merged.has(item.spec)) merged.set(item.spec, item)
  }
  return {
    code: direct.code,
    packages: [...merged.values()],
    ...(direct.cutoff ?? parsed.cutoff ? { cutoff: direct.cutoff ?? parsed.cutoff } : {}),
  }
}

function buildExemptionEntries(
  failure: ReleaseAgeFailureInfo,
  fallbackTargetVersion: string,
): ReleaseAgeExemptEntry[] {
  if (failure.packages.length > 0) {
    return failure.packages.map(pkg => ({ name: pkg.name, version: pkg.version }))
  }
  return [{ name: PLUGIN_PACKAGE_NAME, version: fallbackTargetVersion }]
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
  let closed = false
  let loadController: AbortController | undefined
  let disposeEvents: (() => void) | undefined
  let elapsedTimer: ReturnType<typeof setInterval> | undefined
  let elapsedNode: HTMLElement | null = null
  let logPreNode: HTMLPreElement | null = null
  let logToggleBtn: HTMLButtonElement | null = null

  function isBusy(): boolean {
    return view.kind === 'running' || (view.kind === 'result' && Boolean(view.exempting))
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

  async function refreshCatalog(): Promise<void> {
    if (closed) return
    loadController?.abort()
    const controller = new AbortController()
    loadController = controller
    view = { kind: 'loading' }
    render()

    try {
      const data = await loadSelfUpdateDialogData({
        currentVersion: options.currentVersion,
        ...(options.loadExtensions ? { loadExtensions: options.loadExtensions } : {}),
        ...(options.fetcher ? { fetcher: options.fetcher } : {}),
        ...(options.storage ? { storage: options.storage } : {}),
        signal: controller.signal,
      })
      if (closed || controller.signal.aborted) return
      const defaultOpt = getSelectedOption(data, data.defaultSelection)
      view = {
        kind: 'select',
        data,
        ...(data.defaultSelection ? { selectedChannel: data.defaultSelection } : {}),
        registry: defaultOpt?.registry ?? data.defaultRegistry,
        userPickedRegistry: false,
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
          view = { ...view, step: progress.step }
          render()
        },
        onInstallState(progress: PluginInstallProgress) {
          if (closed || view.kind !== 'running' || progress.requestId !== requestId) return
          const nextStep = progress.phase === 'applying' ? 'applying' : view.step === 'restoring' ? 'restoring' : 'installing'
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
          if (chunk.requestId && chunk.requestId !== requestId) return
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
  ): Promise<void> {
    if (closed || !options.loadExtensions) return
    const requestId = crypto.randomUUID()
    const fromVersion = data.installedVersion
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
          onStep(step) {
            if (closed || view.kind !== 'running' || view.requestId !== requestId) return
            view = { ...view, step }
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
    const releaseAgeDetected = resolveResultReleaseAgeFailure(outcome, logs) !== undefined
    view = {
      kind: 'result',
      data,
      mode: 'switch',
      fromVersion,
      targetVersion,
      registry,
      outcome,
      logs,
      logsExpanded: outcome.status === 'failed' && !releaseAgeDetected,
    }
    render()
    options.onOutcome?.(outcome)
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
        outcome: { status: 'failed', detail: 'management-unavailable', needsManualRecovery: true },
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
    }
    attachProgressListeners(requestId)
    render()

    let outcome: SelfUpdateOutcome
    try {
      outcome = await recoverSelfBundle(manager, version, { registry, requestId })
    } catch (error) {
      outcome = { status: 'failed', detail: errorMessage(error), needsManualRecovery: true }
    } finally {
      stopRuntimeSubscriptions()
    }

    if (closed) return
    const releaseAgeDetected = resolveResultReleaseAgeFailure(outcome, logs) !== undefined
    view = {
      kind: 'result',
      data,
      mode: 'recover',
      fromVersion,
      targetVersion: version,
      registry,
      outcome,
      logs,
      logsExpanded: outcome.status === 'failed' && !releaseAgeDetected,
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

  function render(): void {
    if (closed) return
    elapsedNode = null
    logPreNode = null
    logToggleBtn = null
    dialog.replaceChildren()

    if (view.kind === 'loading') {
      dialog.appendChild(renderHeader(options.currentVersion, true))
      const body = el('div', 'together-su-body')
      const status = el('div', 'together-su-banner', t('settings.plugin.modal.loading'))
      status.setAttribute('role', 'status')
      body.appendChild(status)
      dialog.appendChild(body)
      return
    }

    if (view.kind === 'load-error') {
      dialog.appendChild(renderHeader(options.currentVersion, true))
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

      // 3 channel cards: previous (rollback), stable (default), beta.
      const channelsGrid = el('div', 'together-su-channels')
      const orderedChannels: readonly VersionChannelKind[] = ['previous', 'stable', 'beta']
      for (const channel of orderedChannels) {
        const option = getSelectedOption(data, channel)
        const card = el('button', 'together-su-card')
        card.type = 'button'
        card.dataset.channel = channel
        card.setAttribute('aria-pressed', String(option !== undefined && selectView.selectedChannel === channel))

        const label = el('span', 'together-su-card-label', t(`settings.plugin.modal.channel.${channel}`))
        card.appendChild(label)

        if (!option) {
          card.disabled = true
          card.appendChild(el('span', 'together-su-card-meta', t(`settings.plugin.modal.empty.${channel}`)))
        } else {
          card.appendChild(el('span', 'together-su-card-version', `v${option.version}`))
          const badges = el('div', 'together-su-card-badges')

          const relationBadge = el('span', 'together-su-pill', t(`settings.plugin.modal.badge.${option.relation}`))
          if (option.relation === 'upgrade') relationBadge.dataset.tone = 'brand'
          else if (option.relation === 'downgrade') relationBadge.dataset.tone = 'warn'
          badges.appendChild(relationBadge)

          if (option.fromHistory) {
            badges.appendChild(el('span', 'together-su-pill', t('settings.plugin.modal.badge.history')))
          }
          if (option.prerelease) {
            const betaBadge = el('span', 'together-su-pill', t('settings.plugin.modal.badge.beta'))
            betaBadge.dataset.tone = 'warn'
            badges.appendChild(betaBadge)
          }
          if (option.mirrorSynced) {
            const mirrorBadge = el('span', 'together-su-pill', t('settings.plugin.modal.badge.mirrorReady'))
            mirrorBadge.dataset.tone = 'success'
            badges.appendChild(mirrorBadge)
          }
          if (option.incompatible) {
            const incBadge = el('span', 'together-su-pill', t('settings.plugin.modal.badge.incompatible'))
            incBadge.dataset.tone = 'danger'
            badges.appendChild(incBadge)
          }
          card.appendChild(badges)

          const date = formatDate(option.publishedAt)
          if (date) {
            card.appendChild(el('span', 'together-su-card-meta', date))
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

      // Relative changelog panel for the selected version.
      if (selected) {
        const summary = summarizeChangelogBetween(data.currentVersion, selected.version, data.catalog.releases)
        const notesBox = el('div', 'together-su-notes')
        notesBox.dataset.role = 'changelog'

        const headingText = summary.direction === 'upgrade'
          ? t('settings.plugin.modal.notes.upgrade', { from: summary.from, to: summary.to, count: summary.entries.length })
          : summary.direction === 'downgrade'
            ? t('settings.plugin.modal.notes.downgrade', { from: summary.from, to: summary.to, count: summary.entries.length })
            : t('settings.plugin.modal.notes.same', { version: summary.from })
        notesBox.appendChild(el('div', 'together-su-notes-title', headingText))

        if (summary.entries.length === 0) {
          notesBox.appendChild(el('p', 'together-su-note-body', t('settings.plugin.modal.notes.empty')))
          const releasesLink = el('a', 'together-su-link', t('settings.plugin.release'))
          releasesLink.href = `${PLUGIN_REPOSITORY_URL}/releases`
          releasesLink.target = '_blank'
          releasesLink.rel = 'noopener noreferrer'
          notesBox.appendChild(releasesLink)
        } else {
          for (const entry of summary.entries) {
            const item = el('div', 'together-su-note-entry')
            const head = el('div', 'together-su-note-head')
            const left = el('span', undefined, `v${entry.version}${formatDate(entry.publishedAt) ? ` · ${formatDate(entry.publishedAt)}` : ''}`)
            head.appendChild(left)
            const link = el('a', 'together-su-link', entry.tag)
            link.href = entry.url ?? `${PLUGIN_REPOSITORY_URL}/releases/tag/${entry.tag}`
            link.target = '_blank'
            link.rel = 'noopener noreferrer'
            head.appendChild(link)
            item.appendChild(head)

            const text = entrySummaryText(entry)
            item.appendChild(el('pre', 'together-su-note-body', text || t('settings.plugin.modal.notes.empty')))
            notesBox.appendChild(item)
          }
        }
        body.appendChild(notesBox)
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
      const refreshBtn = el('button', 'together-su-btn', t('settings.plugin.modal.retry'))
      refreshBtn.type = 'button'
      refreshBtn.addEventListener('click', () => { void refreshCatalog() })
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
          void startSwitch(data, selected.version, view.registry)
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

      const stepOrder: readonly ('checking' | 'removing' | 'installing' | 'applying')[] = running.mode === 'recover'
        ? ['installing', 'applying']
        : ['checking', 'removing', 'installing', 'applying']
      const activeIdx = running.step === 'restoring'
        ? stepOrder.length
        : Math.max(0, stepOrder.indexOf(running.step))

      const stepList = el('ol', 'together-su-steps')
      stepOrder.forEach((stepKey, idx) => {
        const li = el('li', 'together-su-step')
        const state = idx < activeIdx ? 'done' : idx === activeIdx && running.step !== 'restoring' ? 'active' : 'pending'
        li.dataset.state = state
        li.dataset.step = stepKey
        const dot = el('span', 'together-su-dot', state === 'done' ? '✓' : '')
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
    const exemptionEntries = releaseAgeFailure
      ? buildExemptionEntries(releaseAgeFailure, retryTargetVersion)
      : []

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
      content.appendChild(el('div', 'together-su-release-age-title', t('settings.plugin.modal.releaseAge.title')))
      content.appendChild(el(
        'div',
        undefined,
        needsRecovery
          ? t('settings.plugin.modal.releaseAge.bodyLost')
          : t('settings.plugin.modal.releaseAge.body', {
              from: (outcome.status === 'failed' ? outcome.restoredFrom : undefined) ?? resultView.fromVersion,
            }),
      ))

      const chips = el('div', 'together-su-blockers')
      for (const entry of exemptionEntries) {
        chips.appendChild(el('code', 'together-su-chip', `${entry.name}@${entry.version}`))
      }
      content.appendChild(chips)
      content.appendChild(el('div', 'together-su-release-age-note', t('settings.plugin.modal.releaseAge.scopeNote')))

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

      const banner = el('div', 'together-su-banner', bannerText)
      banner.dataset.tone = bannerTone
      banner.setAttribute('role', bannerTone === 'danger' ? 'alert' : 'status')
      body.appendChild(banner)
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
            targetSpec: { name: PLUGIN_PACKAGE_NAME, version: retryTargetVersion },
            ...(options.fetcher ? { fetcher: options.fetcher } : {}),
            ...(resultView.data.hostManager?.setBundleEnabled
              ? {
                  ensureHostEnabled: async () => {
                    await resultView.data.hostManager?.setBundleEnabled?.(PLUGIN_PACKAGE_NAME, true)
                  },
                }
              : {}),
          })
          if (closed || view.kind !== 'result') return
          if (!result.ok) {
            view = { ...view, exempting: false, exemptError: result.error }
            render()
            return
          }
          if (needsRecovery) {
            void startRecovery(resultView.data, resultView.fromVersion, resultView.registry, resultView.fromVersion)
          } else {
            void startSwitch(resultView.data, resultView.targetVersion, resultView.registry)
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
      if (!releaseAgeFailure) recoverMirrorBtn.dataset.variant = 'danger'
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
          void startSwitch(resultView.data, resultView.targetVersion, nextRegistry)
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
  void refreshCatalog()
  return handle
}
