/** Profile selection, live extension availability, and hosted extension settings. */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Button, Switch, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  EXTENSION_COMPAT_MANIFEST,
  applyExtensionDetailed,
  checkUpdateDetailed,
  exemptReleaseAgeBlockers,
  extensions,
  findExtension,
  findInstalledRegistryExtensions,
  findOutdatedInstalledExtensions,
  inspectLocal,
  inspectPublished,
  isExperimentalExtension,
  isExtensionVersionBelowMin,
  matchesPluginLog,
  publishedPackageName,
  syncInstalledExtensions,
  type Extension,
  type ExtensionActions,
  type Plan,
  type PluginInstallLogChunk,
  type PluginInstallProgress,
  type PluginUpdateProgress,
  type PluginUpdateStep,
  type SyncExtensionProgress,
} from './extension-manager.ts'
import {
  normalizePluginVersion,
  parseReleaseAgeFailure,
  type ReleaseAgeExemptEntry,
  type ReleaseAgeFailureInfo,
} from '../plugin-update-contract.ts'
import { EMPTY_EXTENSION_SETTINGS_SNAPSHOT } from './extension-settings-contract.ts'
import { ExtensionIntroView } from './ExtensionIntroView.tsx'
import { SettingsSubviewLead } from './SettingsSubviewLead.tsx'
import type { SuiteUpdateState, SuiteUpdateStore } from './update-checker-store.ts'
import css from './ExtensionsPanel.module.css'
import rows from './SettingsRows.module.css'

const EMPTY_UPDATE_STATE: SuiteUpdateState = {
  autoCheckEnabled: true,
  checking: false,
  items: [],
  availableUpdates: [],
  heldBackUpdates: [],
  toast: null,
  centerOpen: false,
}

type Profile = Awaited<ReturnType<NonNullable<ExtensionActions['loadExtensions']>>>
type Notice = {
  name: Extension
  text: string
  error?: boolean
  logs?: readonly string[]
  releaseAgeFailure?: ReleaseAgeFailureInfo
  retryAction?: Plan
  exempting?: boolean
  exemptError?: string
}
interface ActiveExtensionOp {
  readonly name: Extension
  readonly requestId: string
  readonly step: PluginUpdateStep | 'applying'
  readonly attempt?: PluginInstallProgress['attempt']
  readonly cancelling: boolean
  readonly logs: readonly string[]
  readonly logsExpanded: boolean
}
interface ActiveSettingsView {
  readonly key: string
  readonly title: string
  readonly extension?: Extension
  readonly packageName?: string
}

const MAX_EXT_LOG_LINES = 150
function appendExtLogs(buf: string[], chunk: PluginInstallLogChunk): void {
  for (const line of chunk.text.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n').split('\n')) {
    const trimmed = line.trimEnd()
    if (trimmed) buf.push(trimmed)
  }
  if (buf.length > MAX_EXT_LOG_LINES) buf.splice(0, buf.length - MAX_EXT_LOG_LINES)
}

function message(error: unknown) { return error instanceof Error ? error.message : String(error) }

function ActionIconButton({
  label,
  icon,
  onClick,
  disabled,
  primary,
  spinning,
  action,
}: {
  readonly label: string
  readonly icon: ReactNode
  readonly onClick: () => void
  readonly disabled?: boolean
  readonly primary?: boolean
  readonly spinning?: boolean
  readonly action?: string
}) {
  return (
    <Tooltip label={label} side="top" portal>
      <button
        type="button"
        className={primary ? `${css.iconBtn} ${css.iconBtnPrimary}` : css.iconBtn}
        aria-label={label}
        disabled={disabled}
        data-ext-action={action}
        data-spinning={spinning ? 'true' : undefined}
        onClick={onClick}
      >
        {icon}
      </button>
    </Tooltip>
  )
}

function IntroActionIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.25v3.5" />
      <circle cx="8" cy="5.1" r="0.7" fill="currentColor" stroke="none" />
    </svg>
  )
}

function SettingsActionIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="2.2" />
      <path d="M6.8 2.2h2.4l.4 1.55a4.6 4.6 0 0 1 1.15.48l1.38-.82 1.7 1.7-.82 1.38c.2.36.37.75.48 1.15l1.55.4v2.4l-1.55.4a4.6 4.6 0 0 1-.48 1.15l.82 1.38-1.7 1.7-1.38-.82a4.6 4.6 0 0 1-1.15.48l-.4 1.55H6.8l-.4-1.55a4.6 4.6 0 0 1-1.15-.48l-1.38.82-1.7-1.7.82-1.38a4.6 4.6 0 0 1-.48-1.15L1.06 9.2V6.8l1.55-.4c.11-.4.28-.79.48-1.15l-.82-1.38 1.7-1.7 1.38.82c.36-.2.75-.37 1.15-.48l.4-1.55Z" />
    </svg>
  )
}

function RefreshActionIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.45-3.73" />
      <path d="M13.5 2.75v2.75h-2.75" />
    </svg>
  )
}

function UpgradeActionIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 12.25V4" />
      <path d="M4.75 7.25 8 4l3.25 3.25" />
      <path d="M3.5 13.75h9" />
    </svg>
  )
}

function LocalInstallActionIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 4.25A1.5 1.5 0 0 1 3.5 2.75h2.7l1.3 1.5h5A1.5 1.5 0 0 1 14 5.75v6A1.5 1.5 0 0 1 12.5 13.25h-9A1.5 1.5 0 0 1 2 11.75v-7.5Z" />
    </svg>
  )
}

function DownloadActionIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2.75v7.5" />
      <path d="M5 7.5 8 10.5l3-3" />
      <path d="M2.75 11.75v.75A1.25 1.25 0 0 0 4 13.75h8a1.25 1.25 0 0 0 1.25-1.25v-.75" />
    </svg>
  )
}

function SyncAllActionIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13 6.2A5.25 5.25 0 0 0 3.7 4.4" />
      <path d="M3.2 2.4v2.5h2.5" />
      <path d="M3 9.8a5.25 5.25 0 0 0 9.3 1.8" />
      <path d="M12.8 13.6v-2.5h-2.5" />
    </svg>
  )
}

function ManagePluginsActionIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1.2" />
      <rect x="9" y="2.25" width="4.75" height="4.75" rx="1.2" />
      <rect x="2.25" y="9" width="4.75" height="4.75" rx="1.2" />
      <path d="M11.375 9v4.75M9 11.375h4.75" />
    </svg>
  )
}

const NOOP_SUBSCRIBE = () => () => {}
const EMPTY_SNAPSHOT = () => EMPTY_EXTENSION_SETTINGS_SNAPSHOT

function ExtensionIcon({ kind }: { kind: Extension | 'custom' }) {
  if (kind === 'dsh-orbit') {
    return <span className={css.icon}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="2.7" fill="currentColor" stroke="none" />
      <ellipse cx="12" cy="12" rx="9" ry="4.4" transform="rotate(-26 12 12)" />
      <circle cx="19.3" cy="8.4" r="1.75" fill="currentColor" stroke="none" />
    </svg></span>
  }
  if (kind === 'dsh-cc-switch') {
    return <span className={css.icon}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4.5" width="18" height="6.5" rx="3.25" />
      <circle cx="16.25" cy="7.75" r="1.75" fill="currentColor" stroke="none" />
      <rect x="3" y="13" width="18" height="6.5" rx="3.25" />
      <circle cx="7.75" cy="16.25" r="1.75" fill="currentColor" stroke="none" />
    </svg></span>
  }
  if (kind === 'dsh-side-chat') {
    return <span className={css.icon}><svg width="22" height="22" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12.5 1.75H3.4A1.9 1.9 0 0 0 1.5 3.65v7.7a1.9 1.9 0 0 0 1.9 1.9H5M5 2v11" />
      <path d="M8.6 5h4.3a1.6 1.6 0 0 1 1.6 1.6v4a1.6 1.6 0 0 1-1.6 1.6h-1.6L8.4 14.4v-2.2A1.6 1.6 0 0 1 7 10.6v-4A1.6 1.6 0 0 1 8.6 5Z" />
      <path d="M9.6 8.6h.05m2.2 0h.05" strokeWidth="1.6" />
    </svg></span>
  }
  if (kind === 'dsh-smart-titles') {
    return <span className={css.icon}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12.2 4.5H6.2a2.7 2.7 0 0 0-2.7 2.7v10.6a2.7 2.7 0 0 0 2.7 2.7h10.6a2.7 2.7 0 0 0 2.7-2.7v-5.6" />
      <path d="M7.5 11.4h6.8" />
      <path d="M7.5 15.2h4.4" />
      <path d="M17.6 2.8c.38 2.35 1.25 3.22 3.6 3.6-2.35.38-3.22 1.25-3.6 3.6-.38-2.35-1.25-3.22-3.6-3.6 2.35-.38 3.22-1.25 3.6-3.6Z" />
    </svg></span>
  }
  if (kind === 'dsh-goal-plus') {
    return <span className={css.icon}><svg width="22" height="22" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7.5 3A5.5 5.5 0 1 0 13 8.5" />
      <circle cx="7.5" cy="8.5" r="2.75" />
      <circle cx="7.5" cy="8.5" r="0.9" fill="currentColor" stroke="none" />
      <path d="M12.5 1.75V5.25M10.75 3.5H14.25" />
    </svg></span>
  }
  if (kind === 'dsh-style-plus') {
    return <span className={css.icon}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11.2 2.75C6.55 2.75 2.75 6.45 2.75 11.1c0 4.65 3.75 8.35 8.45 8.35 1.15 0 2-.8 2-1.85 0-.48-.2-.92-.52-1.26-.28-.3-.44-.7-.44-1.12 0-.95.77-1.72 1.72-1.72h1.64c2.15 0 3.85-1.65 3.85-3.75 0-3.95-3.7-7-8.25-7Z" />
      <circle cx="7.2" cy="10.6" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="9.8" cy="7.1" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="14.3" cy="7.7" r="1.15" fill="currentColor" stroke="none" />
      <path d="M18.6 15.4l.72 2.28 2.28.72-2.28.72-.72 2.28-.72-2.28-2.28-.72 2.28-.72.72-2.28Z" fill="currentColor" stroke="none" />
    </svg></span>
  }
  if (kind === 'dsh-rewind') {
    return <span className={css.icon}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </svg></span>
  }
  if (kind === 'dsh-remote-ssh') {
    return <span className={css.icon}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="3.5" width="18" height="6" rx="2" />
      <circle cx="7" cy="6.5" r="0.9" fill="currentColor" stroke="none" />
      <path d="M10.5 6.5h6.5" />
      <rect x="3" y="12" width="11.5" height="6" rx="2" />
      <circle cx="7" cy="15" r="0.9" fill="currentColor" stroke="none" />
      <path d="M15.5 14.2 18 16.4l-2.5 2.2M19.2 19h2.3" />
    </svg></span>
  }
  return <span className={css.icon}><svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="3" width="6" height="6" rx="1.5" />
    <rect x="11" y="3" width="6" height="6" rx="1.5" />
    <rect x="3" y="11" width="6" height="6" rx="1.5" />
    <path d="M14 11v6M11 14h6" />
  </svg></span>
}

function curatedTitle(name: Extension, t: PropsLocale<'federatedHarness'>['t']): string {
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

export interface ExtensionsPanelProps extends PropsLocale<'federatedHarness'>, ExtensionActions {
  readonly closeSettings?: () => void
  readonly expEnabled?: boolean
  readonly updateStore?: SuiteUpdateStore
}

/** Only probe active interfaces while the tab is visible. */
export function ExtensionsPanel({
  t,
  loadExtensions,
  subscribePluginEvents,
  openPlugins,
  openPluginBundle,
  extensionSettings,
  renderExtensionSettings,
  closeSettings,
  expEnabled = false,
  updateStore,
}: ExtensionsPanelProps) {
  const [profile, setProfile] = useState<Profile>()
  const [problem, setProblem] = useState<string>()
  const [ready, setReady] = useState<Partial<Record<Extension, boolean>>>({})
  const [revision, refresh] = useState(0)
  const [notice, setNotice] = useState<Notice>()
  const [noticeLogsExpanded, setNoticeLogsExpanded] = useState(false)
  const [editing, setEditing] = useState<Extension>()
  const [path, setPath] = useState('')
  const [plan, setPlan] = useState<Plan>()
  const [busy, setBusy] = useState<Extension>()
  const [syncing, setSyncing] = useState<SyncExtensionProgress | 'idle'>()
  const [syncNotice, setSyncNotice] = useState<{ text: string; error?: boolean; releaseAgeEntries?: readonly ReleaseAgeExemptEntry[]; exempting?: boolean; exemptError?: string }>()
  const [activeOp, setActiveOp] = useState<ActiveExtensionOp>()
  const [activeSettings, setActiveSettings] = useState<ActiveSettingsView>()
  const [activeIntro, setActiveIntro] = useState<Extension>()
  const pending = useRef<AbortController>()
  useEffect(() => () => pending.current?.abort(), [])

  const settingsSnapshot = useSyncExternalStore(
    extensionSettings ? extensionSettings.subscribe : NOOP_SUBSCRIBE,
    extensionSettings ? extensionSettings.getSnapshot : EMPTY_SNAPSHOT,
    extensionSettings ? extensionSettings.getSnapshot : EMPTY_SNAPSHOT,
  )
  const updateState = useSyncExternalStore(
    updateStore ? updateStore.subscribe : NOOP_SUBSCRIBE,
    updateStore ? updateStore.getSnapshot : () => EMPTY_UPDATE_STATE,
    () => EMPTY_UPDATE_STATE,
  )

  useEffect(() => {
    if (!expEnabled) {
      setActiveIntro(current => (current && isExperimentalExtension(current) ? undefined : current))
      setActiveSettings(current => (current?.extension && isExperimentalExtension(current.extension) ? undefined : current))
    }
  }, [expEnabled])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    if (expEnabled) {
      void (async () => {
        let connected = false
        try {
          const response = await fetch('/api/dsh-orbit/status', { cache: 'no-store', signal })
          const data = response.ok ? await response.json() : undefined
          connected = data?.ok === true && data?.apiVersion === 1
        } catch (error) { /* An absent Orbit plugin has no status endpoint. */ }
        if (!signal.aborted) setReady(old => ({ ...old, 'dsh-orbit': connected }))
      })()
    }
    void (async () => {
      let connected = false
      try {
        const response = await fetch('/api/cc-switch/profiles', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request',
            method: 'cc-switch/profiles',
            rpcId: 'together-probe',
            payload: { app: 'codex', op: 'storeStatus' },
          }),
          cache: 'no-store',
          signal,
        })
        const data = response.ok ? await response.json() : undefined
        connected = data?.result?.ok === true && typeof data?.result?.value?.store === 'object'
      } catch (error) { /* An absent CC Switch plugin has no profiles endpoint. */ }
      if (!signal.aborted) setReady(old => ({ ...old, 'dsh-cc-switch': connected }))
    })()
    void (async () => {
      let connected = false
      try {
        const response = await fetch('/dsh-side-chat/api/together-status', { cache: 'no-store', signal })
        const data = response.ok ? await response.json() : undefined
        connected = data?.detected === true && data?.apiVersion === 1
      } catch (error) { /* An absent Side Chat has no status endpoint. */ }
      if (!signal.aborted) setReady(old => ({ ...old, 'dsh-side-chat': connected }))
    })()
    void (async () => {
      let connected = false
      try {
        const response = await fetch('/api/smart-titles/settings', { cache: 'no-store', signal })
        const data = response.ok ? await response.json() : undefined
        connected = typeof data?.settings?.enabled === 'boolean'
      } catch (error) { /* An absent Smart Titles plugin has no settings endpoint. */ }
      if (!signal.aborted) setReady(old => ({ ...old, 'dsh-smart-titles': connected }))
    })()
    void (async () => {
      let connected = false
      try {
        const response = await fetch('/api/dsh-goal-plus/status', { cache: 'no-store', signal })
        const data = response.ok ? await response.json() : undefined
        connected = data?.ok === true && data?.apiVersion === 1
      } catch (error) { /* An absent Goal Plus plugin has no status endpoint. */ }
      if (!signal.aborted) setReady(old => ({ ...old, 'dsh-goal-plus': connected }))
    })()
    void (async () => {
      let connected = false
      try {
        const response = await fetch('/dsh-style-plus/username', { cache: 'no-store', signal })
        const data = response.ok ? await response.json() : undefined
        connected = typeof data?.username === 'string'
      } catch (error) { /* An absent Style Plus plugin has no username endpoint. */ }
      if (!signal.aborted) setReady(old => ({ ...old, 'dsh-style-plus': connected }))
    })()
    void (async () => {
      let connected = false
      try {
        const response = await fetch('/api/dsh-rewind/status', { cache: 'no-store', signal })
        const data = response.ok ? await response.json() : undefined
        connected = data?.ok === true
      } catch (error) { /* An absent Message Rewind plugin has no status endpoint. */ }
      if (!signal.aborted) setReady(old => ({ ...old, 'dsh-rewind': connected }))
    })()
    void (async () => {
      let connected = false
      try {
        const response = await fetch('/api/remote-ssh/state', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request',
            method: 'remote-ssh/state',
            rpcId: 'together-probe',
            payload: {},
          }),
          cache: 'no-store',
          signal,
        })
        const data = response.ok ? await response.json() : undefined
        connected = data?.result?.ok === true && Array.isArray(data?.result?.value?.devices)
      } catch (error) { /* An absent Remote SSH plugin has no state endpoint. */ }
      if (!signal.aborted) setReady(old => ({ ...old, 'dsh-remote-ssh': connected }))
    })()
    void (async () => {
      try {
        const result = await loadExtensions?.()
        if (!signal.aborted) { setProfile(result); setProblem(result ? undefined : t('extensions.unknown')) }
      } catch (error) {
        if (!signal.aborted) { setProfile(undefined); setProblem(`${t('extensions.unknown')} · ${message(error)}`) }
      }
    })()
    return () => controller.abort()
  }, [loadExtensions, revision, t, expEnabled])

  // If a currently open extension settings entry unmounts, return to the list.
  const openTogetherEntry = activeSettings && renderExtensionSettings
    ? settingsSnapshot.togetherEntries.get(activeSettings.key)
    : undefined

  function reset() { setEditing(undefined); setPath(''); setPlan(undefined) }
  async function run(name: Extension, work: (signal: AbortSignal) => Promise<void>, write = false) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(name); setNotice(undefined); setNoticeLogsExpanded(false)
    try { await work(controller.signal) }
    catch (error) { setNotice({ name, text: `${t('extensions.failed')} · ${message(error)}`, error: true }) }
    finally {
      pending.current = undefined; setBusy(undefined); setActiveOp(undefined)
      if (write) { reset(); setProfile(undefined); refresh(n => n + 1) }
    }
  }
  function apply(action: Parameters<typeof applyExtensionDetailed>[1]) {
    void run(action.name, async () => {
      if (action.kind === 'toggle') {
        const outcome = await applyExtensionDetailed(loadExtensions, action)
        if (outcome.status === 'restart-required') setNotice({ name: action.name, text: t('extensions.restart') })
        else if (outcome.status === 'failed') {
          setNotice({ name: action.name, text: `${t('extensions.failed')} · ${outcome.detail ?? outcome.status}`, error: true })
        }
        return
      }

      const requestId = crypto.randomUUID()
      const logsBuf: string[] = []
      setActiveOp({
        name: action.name,
        requestId,
        step: action.kind === 'update' ? 'checking' : 'installing',
        cancelling: false,
        logs: [],
        logsExpanded: false,
      })

      const dispose = subscribePluginEvents?.({
        onUpdateState(progress: PluginUpdateProgress) {
          if (progress.requestId !== requestId) return
          setActiveOp(curr => (curr && curr.requestId === requestId ? { ...curr, step: progress.step } : curr))
        },
        onInstallState(progress: PluginInstallProgress) {
          if (progress.requestId !== requestId) return
          setActiveOp(curr => {
            if (!curr || curr.requestId !== requestId) return curr
            const nextStep = curr.step === 'restoring'
              ? 'restoring'
              : progress.phase === 'applying'
                ? 'applying'
                : 'installing'
            return {
              ...curr,
              step: nextStep,
              cancelling: progress.phase === 'cancelling' ? true : curr.cancelling,
              ...(progress.attempt ? { attempt: progress.attempt } : {}),
            }
          })
        },
        onInstallLog(chunk: PluginInstallLogChunk) {
          if (!matchesPluginLog(chunk, requestId, action.packageName)) return
          appendExtLogs(logsBuf, chunk)
          const snapshot = [...logsBuf]
          setActiveOp(curr => (curr && curr.requestId === requestId ? { ...curr, logs: snapshot } : curr))
        },
      })

      try {
        const outcome = await applyExtensionDetailed(loadExtensions, action, { requestId })
        if (outcome.status === 'applied' || outcome.status === 'restart-required') {
          if (action.kind === 'update' || action.kind === 'install') {
            updateStore?.markItemUpdated(action.packageName, action.version)
          }
        }
        if (outcome.status === 'restart-required') {
          setNotice({ name: action.name, text: t('extensions.restart') })
        } else if (outcome.status === 'cancelled') {
          setNotice({
            name: action.name,
            text: outcome.restoredFrom
              ? t('extensions.progress.cancelledRestored', { from: outcome.restoredFrom })
              : t('extensions.progress.cancelled'),
            ...(logsBuf.length > 0 ? { logs: [...logsBuf] } : {}),
          })
        } else if (outcome.status === 'failed') {
          const combinedText = [outcome.detail ?? '', ...logsBuf].filter(Boolean).join('\n')
          const mergedFailure = parseReleaseAgeFailure(combinedText) ?? outcome.releaseAgeFailure
          setNotice({
            name: action.name,
            text: outcome.restoredFrom
              ? t('extensions.progress.failedRestored', { from: outcome.restoredFrom, detail: outcome.detail ?? '' })
              : `${t('extensions.failed')} · ${outcome.detail ?? outcome.status}`,
            error: true,
            ...(logsBuf.length > 0 ? { logs: [...logsBuf] } : {}),
            ...(mergedFailure ? { releaseAgeFailure: mergedFailure, retryAction: action } : {}),
          })
        }
      } finally {
        dispose?.()
      }
    }, true)
  }
  async function cancelActiveOp() {
    if (!activeOp || activeOp.cancelling || !profile?.manager.cancelInstall) return
    const { requestId } = activeOp
    setActiveOp(curr => (curr && curr.requestId === requestId ? { ...curr, cancelling: true } : curr))
    try { await profile.manager.cancelInstall(requestId) }
    catch { /* host settles the active operation */ }
  }
  function renderProgressBox(name: Extension) {
    if (!activeOp || activeOp.name !== name) return null
    const stepText = t(`extensions.progress.${activeOp.step}`)
    const attemptText = activeOp.attempt?.registry
      ? ` · ${activeOp.attempt.registry} (${activeOp.attempt.index}/${activeOp.attempt.total})`
      : ''
    const canCancel = Boolean(profile?.manager.cancelInstall && (activeOp.step === 'installing' || activeOp.step === 'checking'))
    return <div className={css.progressBox} role="status" aria-live="polite">
      <div className={css.progressRow}>
        <span className={css.progressLabel}>{stepText}{attemptText}</span>
        <div className={css.controls}>
          {activeOp.logs.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setActiveOp(curr => (curr ? { ...curr, logsExpanded: !curr.logsExpanded } : curr))}
            >
              {t(activeOp.logsExpanded ? 'extensions.progress.logsHide' : 'extensions.progress.logsShow')}
            </Button>
          )}
          {canCancel && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={activeOp.cancelling}
              onClick={() => { void cancelActiveOp() }}
            >
              {t(activeOp.cancelling ? 'extensions.progress.cancelling' : 'extensions.progress.cancel')}
            </Button>
          )}
        </div>
      </div>
      {activeOp.logsExpanded && (
        <pre className={css.progressLogs}>{activeOp.logs.join('\n')}</pre>
      )}
    </div>
  }
  function releaseAgeEntriesForNotice(item: Notice): ReleaseAgeExemptEntry[] {
    return item.releaseAgeFailure?.packages.map(({ name, version }) => ({ name, version })) ?? []
  }
  async function exemptAndRetryNotice(item: Notice) {
    if (!item.retryAction || item.exempting || busy !== undefined) return
    const entries = releaseAgeEntriesForNotice(item)
    if (entries.length === 0) return
    const targetVersion = normalizePluginVersion(item.retryAction.version)
    setNotice(curr => {
      if (!curr || curr.name !== item.name) return curr
      const { exemptError: _prev, ...rest } = curr
      return { ...rest, exempting: true }
    })
    const result = await exemptReleaseAgeBlockers(entries, {
      ...(targetVersion ? { targetSpec: { name: item.retryAction.packageName, version: targetVersion } } : {}),
    })
    if (!result.ok) {
      setNotice(curr => (curr && curr.name === item.name
        ? { ...curr, exempting: false, exemptError: result.error }
        : curr))
      return
    }
    apply(item.retryAction)
  }
  function renderNoticeContent(item: Notice) {
    const entries = item.releaseAgeFailure && item.retryAction ? releaseAgeEntriesForNotice(item) : []
    return <>
      {item.releaseAgeFailure && item.retryAction && entries.length > 0 ? (
        <div className={css.releaseAgeBox} data-release-age-notice={item.name}>
          <div className={css.releaseAgeTitle}>{t('extensions.releaseAge.title')}</div>
          <div className={css.releaseAgeChips}>
            {entries.map(entry => (
              <code key={`${entry.name}@${entry.version}`} className={css.releaseAgeChip}>
                {entry.name}@{entry.version}
              </code>
            ))}
          </div>
          <div className={css.releaseAgeNote}>{t('extensions.releaseAge.scopeNote')}</div>
          {item.exemptError && (
            <div className={css.error}>{t('extensions.releaseAge.failed', { detail: item.exemptError })}</div>
          )}
          <div className={css.controls}>
            <Button
              type="button"
              size="sm"
              disabled={Boolean(item.exempting) || busy !== undefined}
              onClick={() => { void exemptAndRetryNotice(item) }}
            >
              {t(item.exempting ? 'extensions.releaseAge.applying' : 'extensions.releaseAge.action')}
            </Button>
          </div>
        </div>
      ) : (
        <span className={item.error ? css.error : undefined}>{item.text}</span>
      )}
      {item.logs && item.logs.length > 0 && (
        <div className={css.progressBox}>
          <div className={css.progressRow}>
            <Button type="button" size="sm" variant="outline" onClick={() => setNoticeLogsExpanded(open => !open)}>
              {t(noticeLogsExpanded ? 'extensions.progress.logsHide' : 'extensions.progress.logsShow')}
            </Button>
          </div>
          {noticeLogsExpanded && <pre className={css.progressLogs}>{item.logs.join('\n')}</pre>}
        </div>
      )}
    </>
  }
  function openBundleSafe(packageName: string) {
    if (!openPluginBundle) return
    try { openPluginBundle(packageName) }
    catch (error) { setProblem(message(error)) }
  }

  if (activeSettings && openTogetherEntry && renderExtensionSettings) {
    const resolvedPackageName = activeSettings.packageName
      ?? (activeSettings.extension ? findExtension(profile?.bundles ?? [], activeSettings.extension)?.name : undefined)
      ?? profile?.bundles.find(b => b.name === activeSettings.key)?.name
    return <div className={css.subview} data-extension-settings={activeSettings.key}>
      <div className={css.subviewHeader}>
        <SettingsSubviewLead parent={t('settings.tab.extensions')} backLabel={t('extensions.back')}
          title={activeSettings.extension === 'dsh-intelligent-ui' ? curatedTitle(activeSettings.extension, t) : openTogetherEntry.label ?? activeSettings.title} onBack={() => setActiveSettings(undefined)} />
        {resolvedPackageName && openPluginBundle && (
          <button
            type="button"
            className={css.pluginLinkButton}
            onClick={() => openBundleSafe(resolvedPackageName)}
          >
            <span>{t('extensions.openInPlugins')}</span>
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6 3.5h6.5V10" />
              <path d="M12.5 3.5 5.5 10.5" />
            </svg>
          </button>
        )}
      </div>
      <div className={css.subviewBody}>
        {renderExtensionSettings(activeSettings.key, {
          host: 'together',
          back: () => setActiveSettings(undefined),
          ...(closeSettings ? { closeSettings } : {}),
        })}
      </div>
    </div>
  }

  const locked = busy !== undefined || syncing !== undefined
  const installedRegistry = profile ? findInstalledRegistryExtensions(profile.bundles) : []
  const outdatedRegistry = profile ? findOutdatedInstalledExtensions(profile.bundles) : []
  const canBatchSync = Boolean(
    profile?.manager.listVersions
    && profile?.manager.updateBundle
    && installedRegistry.length > 0,
  )

  async function runBatchSync(onlyBelowMin: boolean) {
    if (locked || !loadExtensions || !canBatchSync) return
    setSyncNotice(undefined)
    setNotice(undefined)
    reset()
    setSyncing('idle')
    try {
      const result = await syncInstalledExtensions(loadExtensions, {
        enforceUpperBound: true,
        onlyBelowMin,
        onProgress(progress) {
          setSyncing(progress)
        },
      })
      for (const item of result.items) {
        if ((item.status === 'updated' || item.status === 'restart-required') && item.toVersion) {
          updateStore?.markItemUpdated(item.packageName, item.toVersion)
        }
      }
      if (result.failedCount > 0) {
        const failedDetail = result.items
          .filter(i => i.status === 'failed' || i.status === 'cancelled')
          .map(i => `${curatedTitle(i.name, t)}: ${i.detail ?? i.status}`)
          .join('; ')
        setSyncNotice({
          text: t('extensions.compat.syncPartial', {
            updated: result.updatedCount,
            failed: result.failedCount,
            detail: failedDetail,
          }),
          error: true,
          ...(result.releaseAgeEntries.length > 0 ? { releaseAgeEntries: result.releaseAgeEntries } : {}),
        })
      } else if (result.updatedCount > 0) {
        setSyncNotice({
          text: t('extensions.compat.syncDone', {
            updated: result.updatedCount,
            upToDate: result.upToDateCount,
          }),
        })
      } else {
        setSyncNotice({ text: t('extensions.compat.syncNone') })
      }
    } catch (error) {
      setSyncNotice({ text: `${t('extensions.failed')} · ${message(error)}`, error: true })
    } finally {
      setSyncing(undefined)
      setProfile(undefined)
      refresh(n => n + 1)
    }
  }

  async function exemptAndRetrySync() {
    const entries = syncNotice?.releaseAgeEntries
    if (!entries || entries.length === 0 || syncNotice?.exempting || locked) return
    setSyncNotice(curr => {
      if (!curr) return curr
      const { exemptError: _prev, ...rest } = curr
      return { ...rest, exempting: true }
    })
    const res = await exemptReleaseAgeBlockers(entries)
    if (!res.ok) {
      setSyncNotice(curr => (curr ? { ...curr, exempting: false, exemptError: res.error } : curr))
      return
    }
    await runBatchSync(false)
  }
  const claimedKeys = new Set<string>()
  const visibleExtensions = expEnabled
    ? extensions
    : extensions.filter(name => !isExperimentalExtension(name))
  for (const name of extensions) {
    const bundle = profile && findExtension(profile.bundles, name)
    const publishedName = publishedPackageName(name)
    for (const candidate of [name, bundle?.name, publishedName]) {
      if (candidate) claimedKeys.add(candidate)
    }
  }
  const curatedRows = visibleExtensions.map(name => {
    const bundle = profile && findExtension(profile.bundles, name)
    const publishedName = publishedPackageName(name)
    const keyCandidates = [name, bundle?.name, publishedName].filter((v): v is string => Boolean(v))
    const togetherEntryKey = keyCandidates.find(key => settingsSnapshot.togetherEntries.has(key))
    const hasOfficialConfig = keyCandidates.some(key => settingsSnapshot.officialBundleConfigs.has(key))
    const liveReady = ready[name] === true || togetherEntryKey !== undefined
    return { name, bundle, togetherEntryKey, hasOfficialConfig, liveReady }
  })

  const customEntries = [...settingsSnapshot.togetherEntries.values()]
    .filter(entry => !claimedKeys.has(entry.key))

  if (activeIntro) {
    const row = curatedRows.find(item => item.name === activeIntro)
    if (row) {
      const { name, bundle, togetherEntryKey, hasOfficialConfig } = row
      const manager = profile?.manager
      const title = curatedTitle(name, t)
      const disabled = locked || !!plan || !!editing
      const canOpenInlineSettings = togetherEntryKey !== undefined && renderExtensionSettings !== undefined
      const canOpenOfficialSettings = !canOpenInlineSettings && hasOfficialConfig && bundle !== undefined && openPluginBundle !== undefined
      const packageLabel = [bundle?.name ?? publishedPackageName(name), bundle?.version ? `v${bundle.version}` : undefined].filter(Boolean).join(' · ')

      return <div className={css.subview} data-extension-intro={name}>
        <div className={css.subviewHeader}>
          <SettingsSubviewLead parent={t('settings.tab.extensions')} backLabel={t('extensions.back')}
            title={title} onBack={() => { reset(); setActiveIntro(undefined) }} />
          <div className={css.controls}>
            {busy === name && <span role="status" className={css.srOnly}>{t('extensions.busy')}</span>}
            {canOpenInlineSettings && (
              <ActionIconButton
                label={t('extensions.settings')}
                icon={<SettingsActionIcon />}
                action="settings"
                disabled={disabled}
                onClick={() => {
                  setActiveIntro(undefined)
                  setActiveSettings({
                    key: togetherEntryKey,
                    title,
                    extension: name,
                    ...(bundle?.name ? { packageName: bundle.name } : {}),
                  })
                }}
              />
            )}
            {canOpenOfficialSettings && (
              <ActionIconButton
                label={t('extensions.settings')}
                icon={<SettingsActionIcon />}
                action="settings"
                disabled={disabled}
                onClick={() => openBundleSafe(bundle.name)}
              />
            )}
            {bundle ? (
              <>
                {(canOpenInlineSettings || canOpenOfficialSettings) && (
                  <span className={css.controlDivider} aria-hidden="true" />
                )}
                <Switch
                  label={title}
                  checked={bundle.enabled}
                  disabled={disabled || !!bundle.readOnlyReason || !manager?.setBundleEnabled}
                  onChange={enabled => apply({ kind: 'toggle', name, packageName: bundle.name, enabled })}
                />
              </>
            ) : manager?.inspect && manager.installBundle && (
              <>
                <ActionIconButton
                  label={t('extensions.local')}
                  icon={<LocalInstallActionIcon />}
                  action="local"
                  disabled={disabled}
                  onClick={() => { setNotice(undefined); setEditing(name) }}
                />
                <ActionIconButton
                  label={t('extensions.install')}
                  icon={<DownloadActionIcon />}
                  action="install"
                  primary
                  disabled={disabled}
                  onClick={() => void run(name, async signal => setPlan(await inspectPublished(manager, name, signal)))}
                />
              </>
            )}
            {bundle && openPluginBundle && (
              <button
                type="button"
                className={css.pluginLinkButton}
                onClick={() => openBundleSafe(bundle.name)}
              >
                <span>{t('extensions.openInPlugins')}</span>
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M6 3.5h6.5V10" />
                  <path d="M12.5 3.5 5.5 10.5" />
                </svg>
              </button>
            )}
          </div>
        </div>
        {editing === name && !plan && manager && <form className={css.introActionBox} onSubmit={event => {
          event.preventDefault(); void run(name, async signal => setPlan(await inspectLocal(manager, name, path, signal)))
        }}><label>{t('extensions.directory')}<input className={`${rows.plate} ${css.path}`} value={path} disabled={locked} onChange={event => setPath(event.target.value)} /></label>
          <div className={css.controls}><Button type="button" size="sm" disabled={locked} onClick={reset}>{t('extensions.cancel')}</Button>
            <Button type="submit" size="sm" disabled={locked || !path.trim()}>{t('extensions.inspect')}</Button></div></form>}
        {plan?.name === name && <div className={css.introActionBox}>
          <div>{plan.packageName} · {plan.kind === 'update' && `${plan.installed} → `}{plan.version}</div>
          <div>{plan.kind === 'install' ? plan.registry ?? plan.spec : plan.registry ?? t('extensions.registry')}</div>
          {plan.kind === 'install' && <div>{plan.description}</div>}
          {plan.newerRequiresTogetherUpdate && (
            <div className={css.compatNote}>{t('extensions.compat.newerNeedsTogether', { version: plan.newerRequiresTogetherUpdate })}</div>
          )}
          <div>{t('extensions.trust')}</div>
          <div className={css.controls}><Button size="sm" disabled={locked} onClick={reset}>{t('extensions.cancel')}</Button>
            <Button size="sm" disabled={locked} onClick={() => apply(plan)}>{t(plan.kind === 'install' ? 'extensions.confirm' : 'extensions.update')}</Button></div>
        </div>}
        {activeOp?.name === name && <div className={css.introActionBox}>{renderProgressBox(name)}</div>}
        {notice?.name === name && <div className={css.introActionBox} role={notice.error ? 'alert' : 'status'}>{renderNoticeContent(notice)}</div>}
        <div className={css.subviewBody}>
          <ExtensionIntroView
            extension={name}
            title={title}
            packageLabel={packageLabel}
            icon={<ExtensionIcon kind={name} />}
            t={t}
          />
        </div>
      </div>
    }
  }

  return <div className={css.list}>
    {!profile && !problem && <div role="status">{t('settings.loading')}</div>}
    {outdatedRegistry.length > 0 && canBatchSync && (
      <div className={css.compatBanner} data-compat-sync-banner="true" role="status">
        <div className={css.compatBannerCopy}>
          <div className={css.compatBannerTitle}>{t('extensions.compat.bannerTitle', { count: outdatedRegistry.length })}</div>
          <div className={css.compatBannerDetail}>{t('extensions.compat.bannerDetail')}</div>
        </div>
        <Button size="sm" disabled={locked} onClick={() => { void runBatchSync(true) }}>
          {t('extensions.compat.syncAction')}
        </Button>
      </div>
    )}
    {syncing !== undefined && (
      <div className={css.syncBanner} role="status" aria-live="polite">
        {syncing === 'idle'
          ? t('extensions.busy')
          : t('extensions.compat.syncing', {
              index: syncing.index,
              total: syncing.total,
              name: curatedTitle(syncing.name, t),
            })}
      </div>
    )}
    {syncNotice && (
      <div className={css.syncBanner} role={syncNotice.error ? 'alert' : 'status'}>
        <span className={syncNotice.error ? css.error : undefined}>{syncNotice.text}</span>
        {syncNotice.releaseAgeEntries && syncNotice.releaseAgeEntries.length > 0 && (
          <div className={css.releaseAgeBox} style={{ marginTop: 6 }}>
            <div className={css.releaseAgeTitle}>{t('extensions.releaseAge.title')}</div>
            <div className={css.releaseAgeChips}>
              {syncNotice.releaseAgeEntries.map(entry => (
                <code key={`${entry.name}@${entry.version}`} className={css.releaseAgeChip}>
                  {entry.name}@{entry.version}
                </code>
              ))}
            </div>
            <div className={css.releaseAgeNote}>{t('extensions.releaseAge.scopeNote')}</div>
            {syncNotice.exemptError && (
              <div className={css.error}>{t('extensions.releaseAge.failed', { detail: syncNotice.exemptError })}</div>
            )}
            <div className={css.controls}>
              <Button
                type="button"
                size="sm"
                disabled={Boolean(syncNotice.exempting) || locked}
                onClick={() => { void exemptAndRetrySync() }}
              >
                {t(syncNotice.exempting ? 'extensions.releaseAge.applying' : 'extensions.releaseAge.action')}
              </Button>
            </div>
          </div>
        )}
      </div>
    )}
    {curatedRows.map(({ name, bundle, togetherEntryKey, hasOfficialConfig, liveReady }) => {
      const manager = profile?.manager
      const title = curatedTitle(name, t)
      const detail = t(`extensions.${name}`)
      const state = !profile
        ? (liveReady ? 'ready' : undefined)
        : !bundle
          ? 'missing'
          : bundle.error
            ? 'error'
            : !bundle.enabled
              ? 'disabled'
              : ready[name] === false && togetherEntryKey === undefined
                ? 'pending'
                : undefined
      const disabled = locked || !!plan || !!editing
      const canOpenInlineSettings = togetherEntryKey !== undefined && renderExtensionSettings !== undefined
      const canOpenOfficialSettings = !canOpenInlineSettings && hasOfficialConfig && bundle !== undefined && openPluginBundle !== undefined
      const isOutdatedRegistry = Boolean(
        bundle?.update === 'registry'
        && !bundle.readOnlyReason
        && isExtensionVersionBelowMin(name, bundle.version),
      )
      const detectedUpdate = bundle?.update === 'registry' && !bundle.readOnlyReason
        ? updateState.availableUpdates.find(item => item.id === name && item.targetVersion !== undefined)
        : undefined
      const canCheckUpdate = Boolean(
        bundle?.update === 'registry'
        && !bundle.readOnlyReason
        && manager?.listVersions
        && manager.updateBundle,
      )

      return <div key={name} className={css.item}>
        <ExtensionIcon kind={name} />
        <div
          className={`${css.copy} ${css.copyClickable}`}
          title={[bundle?.name ?? name, bundle?.version, bundle?.source].filter(Boolean).join(' · ')}
          onClick={() => { if (!disabled) { setNotice(undefined); setActiveIntro(name) } }}
        >
          <div className={css.title}>
            <span>{title}</span>
            {isExperimentalExtension(name) && (
              <span className={rows.experimentTag}>{t('settings.experiments.tag')}</span>
            )}
            {detectedUpdate?.targetVersion && (
              <span className={css.updateTag} data-extension-update={name}>
                v{detectedUpdate.installedVersion} → v{detectedUpdate.targetVersion}
              </span>
            )}
            {isOutdatedRegistry && !detectedUpdate && (
              <span className={css.compatTag} data-extension-outdated={name}>
                {t('extensions.compat.outdatedBadge', { min: EXTENSION_COMPAT_MANIFEST[name].minVersion })}
              </span>
            )}
          </div>
          <div className={css.detail} title={detail}>{detail}</div>
        </div>
        <div className={css.controls}>
          {busy === name && <span role="status" className={css.srOnly}>{t('extensions.busy')}</span>}
          {canOpenInlineSettings && (
            <ActionIconButton
              label={t('extensions.settings')}
              icon={<SettingsActionIcon />}
              action="settings"
              disabled={disabled}
              onClick={() => setActiveSettings({
                key: togetherEntryKey,
                title,
                extension: name,
                ...(bundle?.name ? { packageName: bundle.name } : {}),
              })}
            />
          )}
          {canOpenOfficialSettings && (
            <ActionIconButton
              label={t('extensions.settings')}
              icon={<SettingsActionIcon />}
              action="settings"
              disabled={disabled}
              onClick={() => openBundleSafe(bundle.name)}
            />
          )}
          <ActionIconButton
            label={t('extensions.intro')}
            icon={<IntroActionIcon />}
            action="intro"
            disabled={disabled}
            onClick={() => { setNotice(undefined); setActiveIntro(name) }}
          />
          {canCheckUpdate && bundle && manager && (
            <ActionIconButton
              label={detectedUpdate?.targetVersion
                ? t('settings.plugin.update', { version: detectedUpdate.targetVersion })
                : t('extensions.check')}
              icon={detectedUpdate?.targetVersion ? <UpgradeActionIcon /> : <RefreshActionIcon />}
              action={detectedUpdate?.targetVersion ? 'update' : 'check'}
              primary={Boolean(detectedUpdate?.targetVersion)}
              spinning={busy === name && !detectedUpdate?.targetVersion}
              disabled={disabled}
              onClick={() => {
                if (detectedUpdate?.targetVersion) {
                  setNotice(undefined)
                  setPlan({
                    name,
                    packageName: bundle.name,
                    kind: 'update',
                    version: detectedUpdate.targetVersion,
                    registry: detectedUpdate.registry ?? null,
                    installed: bundle.version ?? detectedUpdate.installedVersion,
                    source: bundle.source,
                    ...(detectedUpdate.blockedByTogetherVersion
                      ? { newerRequiresTogetherUpdate: detectedUpdate.blockedByTogetherVersion }
                      : {}),
                  })
                  return
                }
                void run(name, async () => {
                  const checked = await checkUpdateDetailed(manager, name, bundle)
                  if (checked.status === 'update') setPlan(checked.plan)
                  else if (checked.blockedNewerVersion) {
                    setNotice({ name, text: t('extensions.compat.latestWithNewer', { version: checked.blockedNewerVersion }) })
                  } else {
                    setNotice({ name, text: t('extensions.latest') })
                  }
                })
              }}
            />
          )}
          {bundle ? (
            <>
              <span className={css.controlDivider} aria-hidden="true" />
              <Switch label={title} checked={bundle.enabled} disabled={disabled || !!bundle.readOnlyReason || !manager?.setBundleEnabled}
                onChange={enabled => apply({ kind: 'toggle', name, packageName: bundle.name, enabled })} />
            </>
          ) : manager?.inspect && manager.installBundle && (
            <>
              <span className={css.controlDivider} aria-hidden="true" />
              <ActionIconButton
                label={t('extensions.local')}
                icon={<LocalInstallActionIcon />}
                action="local"
                disabled={disabled}
                onClick={() => { setNotice(undefined); setEditing(name) }}
              />
              <ActionIconButton
                label={t('extensions.install')}
                icon={<DownloadActionIcon />}
                action="install"
                primary
                disabled={disabled}
                onClick={() => void run(name, async signal => setPlan(await inspectPublished(manager, name, signal)))}
              />
            </>
          )}
        </div>
        {state && <div className={css.extra}><span className={bundle?.error ? css.error : undefined}>{t(`extensions.${state}`)}{bundle?.error && ` · ${bundle.error.diagnostic ?? bundle.error.code}`}</span></div>}
        {editing === name && !plan && manager && <form className={css.extra} onSubmit={event => {
          event.preventDefault(); void run(name, async signal => setPlan(await inspectLocal(manager, name, path, signal)))
        }}><label>{t('extensions.directory')}<input className={`${rows.plate} ${css.path}`} value={path} disabled={locked} onChange={event => setPath(event.target.value)} /></label>
          <div className={css.controls}><Button type="button" size="sm" disabled={locked} onClick={reset}>{t('extensions.cancel')}</Button>
            <Button type="submit" size="sm" disabled={locked || !path.trim()}>{t('extensions.inspect')}</Button></div></form>}
        {plan?.name === name && <div className={css.extra}>
          <div>{plan.packageName} · {plan.kind === 'update' && `${plan.installed} → `}{plan.version}</div>
          <div>{plan.kind === 'install' ? plan.registry ?? plan.spec : plan.registry ?? t('extensions.registry')}</div>
          {plan.kind === 'install' && <div>{plan.description}</div>}
          {plan.newerRequiresTogetherUpdate && (
            <div className={css.compatNote}>{t('extensions.compat.newerNeedsTogether', { version: plan.newerRequiresTogetherUpdate })}</div>
          )}
          <div>{t('extensions.trust')}</div>
          <div className={css.controls}><Button size="sm" disabled={locked} onClick={reset}>{t('extensions.cancel')}</Button>
            <Button size="sm" disabled={locked} onClick={() => apply(plan)}>{t(plan.kind === 'install' ? 'extensions.confirm' : 'extensions.update')}</Button></div>
        </div>}
        {activeOp?.name === name && <div className={css.extra}>{renderProgressBox(name)}</div>}
        {notice?.name === name && <div className={css.extra} role={notice.error ? 'alert' : 'status'}>{renderNoticeContent(notice)}</div>}
      </div>
    })}
    {customEntries.length > 0 && renderExtensionSettings && (
      <>
        <div className={css.groupTitle}>{t('extensions.customGroup')}</div>
        {customEntries.map(entry => {
          const matchedBundle = profile?.bundles.find(b => b.name === entry.key)
          const title = entry.label ?? entry.key
          const detail = t('extensions.customDesc')
          return <div key={entry.key} className={css.item}>
            <ExtensionIcon kind="custom" />
            <div className={css.copy} title={entry.key}>
              <div className={css.title}>{title}</div>
              <div className={css.detail} title={detail}>{detail}</div>
            </div>
            <div className={css.controls}>
              <ActionIconButton
                label={t('extensions.settings')}
                icon={<SettingsActionIcon />}
                action="settings"
                disabled={locked || !!plan || !!editing}
                onClick={() => setActiveSettings({
                  key: entry.key,
                  title,
                  ...(matchedBundle?.name ? { packageName: matchedBundle.name } : {}),
                })}
              />
            </div>
          </div>
        })}
      </>
    )}
    <div className={css.footer}>
      {problem && <span role="alert" className={css.error}>{problem}</span>}
      {canBatchSync && (
        <Button size="sm" variant="outline" icon={<SyncAllActionIcon />} disabled={locked} onClick={() => { void runBatchSync(false) }}>
          {t('extensions.compat.syncAllAction')}
        </Button>
      )}
      {openPlugins && (
        <Button size="sm" variant="outline" icon={<ManagePluginsActionIcon />} disabled={locked} onClick={() => {
          try { openPlugins() } catch (error) { setProblem(message(error)) }
        }}>
          {t('extensions.manage')}
        </Button>
      )}
      <ActionIconButton
        label={t('extensions.refresh')}
        icon={<RefreshActionIcon />}
        action="refresh"
        disabled={locked}
        onClick={() => { reset(); setNotice(undefined); setSyncNotice(undefined); refresh(n => n + 1) }}
      />
    </div>
  </div>
}
