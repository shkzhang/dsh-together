/**
 * Client-side controller and reactive store for suite-wide automatic & manual
 * update checks (`dsh-harness-together` + installed companion extensions).
 *
 * Lifecycle rules:
 * - Enabled by default (`settings.autoCheckUpdates !== false`); users can disable
 *   automatic checks in settings at any time without affecting manual checks.
 * - Runs once shortly after DSH startup (~18s) and every 6 hours thereafter,
 *   plus a catch-up check on tab visibility if the machine slept past 6 hours.
 * - Auto checks only surface releases published >= 24 hours ago (enforced by
 *   the Host checker using Strategy A) and deduplicate the first-discovery
 *   Toast by update signature in localStorage.
 */
import { BRIDGE_SETTINGS_ROUTE, DESKTOP_RUNTIME_PATH_HEADER } from '../invocations.ts'
import {
  AUTO_UPDATE_INTERVAL_MS,
  AUTO_UPDATE_STARTUP_DELAY_MS,
  PLUGIN_AUTO_UPDATE_CHECK_ROUTE,
  PLUGIN_PACKAGE_NAME,
  PLUGIN_VERSION,
  comparePluginVersions,
  normalizePluginVersion,
  suiteUpdateCheckResponseSchema,
  type SuiteUpdateCheckItem,
  type SuiteUpdateCheckResponse,
  type SuiteUpdateTarget,
} from '../plugin-update-contract.ts'
import { clientLocaleHeaders } from './client-locale-header.ts'
import {
  findInstalledRegistryExtensions,
  readBetaChannelEnabled,
  type ExtensionActions,
} from './extension-manager.ts'
import { HARNESS_SETTINGS_CHANGED } from './settingsState.ts'

/** localStorage key deduplicating the first-discovery Toast per set of updates. */
export const AUTO_UPDATE_TOAST_SIG_STORAGE = 'dsh-together:auto-update-toast-sig:v1'

export interface SuiteUpdateToast {
  readonly id: number
  readonly signature: string
  readonly count: number
  readonly hasTogether: boolean
  readonly extensionCount: number
  readonly firstId?: string
  readonly firstVersion?: string
}

export interface OpenCenterOptions {
  readonly tab?: 'together' | 'extensions'
  readonly manualCheck?: boolean
}

export interface SuiteUpdateState {
  readonly autoCheckEnabled: boolean
  readonly checking: boolean
  readonly lastMode?: 'auto' | 'manual'
  readonly lastCheckedAt?: string
  readonly error?: string
  readonly items: readonly SuiteUpdateCheckItem[]
  readonly availableUpdates: readonly SuiteUpdateCheckItem[]
  readonly heldBackUpdates: readonly SuiteUpdateCheckItem[]
  readonly toast: SuiteUpdateToast | null
  readonly centerOpen: boolean
  readonly centerTab?: 'together' | 'extensions'
  readonly centerManualCheck?: boolean
}

export interface SuiteUpdateStore {
  subscribe(listener: () => void): () => void
  getSnapshot(): SuiteUpdateState
  start(): () => void
  checkNow(mode: 'auto' | 'manual', options?: { readonly force?: boolean }): Promise<SuiteUpdateCheckResponse | undefined>
  setAutoCheckEnabled(enabled: boolean): void
  openCenter(options?: OpenCenterOptions): void
  closeCenter(): void
  dismissToast(): void
  markItemUpdated(packageName: string, newVersion: string): void
}

export interface CreateSuiteUpdateStoreOptions {
  readonly loadExtensions?: ExtensionActions['loadExtensions']
  readonly fetcher?: typeof fetch
  readonly storage?: Pick<Storage, 'getItem' | 'setItem'>
  readonly now?: () => number
  readonly startupDelayMs?: number
  readonly intervalMs?: number
  readonly currentVersion?: string
}

function readStoredSignature(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined): string | null {
  try {
    return storage?.getItem(AUTO_UPDATE_TOAST_SIG_STORAGE) ?? null
  } catch {
    return null
  }
}

function writeStoredSignature(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined, sig: string): void {
  try {
    storage?.setItem(AUTO_UPDATE_TOAST_SIG_STORAGE, sig)
  } catch {
    // Private/restricted storage falls back to per-session memory deduplication.
  }
}

/** Deterministic signature identifying a discovered batch of target versions. */
export function computeUpdateSignature(items: readonly SuiteUpdateCheckItem[]): string {
  return items
    .filter(item => item.targetVersion !== undefined)
    .map(item => `${item.packageName}@${item.targetVersion}`)
    .sort()
    .join(',')
}

function deriveLists(items: readonly SuiteUpdateCheckItem[]): {
  readonly availableUpdates: readonly SuiteUpdateCheckItem[]
  readonly heldBackUpdates: readonly SuiteUpdateCheckItem[]
} {
  const availableUpdates = items.filter(item => item.targetVersion !== undefined)
  const heldBackUpdates = items.filter(item => item.targetVersion === undefined && item.heldBackVersion !== undefined)
  return { availableUpdates, heldBackUpdates }
}

/** Create the shared client update-check store & background scheduler. */
export function createSuiteUpdateStore(options: CreateSuiteUpdateStoreOptions = {}): SuiteUpdateStore {
  const fetcher = options.fetcher ?? fetch
  const storage = options.storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
  const now = options.now ?? (() => Date.now())
  const startupDelayMs = options.startupDelayMs ?? AUTO_UPDATE_STARTUP_DELAY_MS
  const intervalMs = options.intervalMs ?? AUTO_UPDATE_INTERVAL_MS
  const currentTogetherVersion = normalizePluginVersion(options.currentVersion ?? PLUGIN_VERSION) ?? PLUGIN_VERSION

  const listeners = new Set<() => void>()
  let state: SuiteUpdateState = {
    autoCheckEnabled: true,
    checking: false,
    items: [],
    availableUpdates: [],
    heldBackUpdates: [],
    toast: null,
    centerOpen: false,
  }
  let toastSeq = 0
  let lastToastedSignature: string | null = readStoredSignature(storage)
  let lastAutoCheckMs = 0
  let inflightCheck: Promise<SuiteUpdateCheckResponse | undefined> | undefined
  let started = false
  let disposed = false
  let startupTimer: ReturnType<typeof setTimeout> | undefined
  let periodicTimer: ReturnType<typeof setInterval> | undefined

  function emit(next: SuiteUpdateState): void {
    state = next
    for (const listener of listeners) listener()
  }

  function clearTimers(): void {
    if (startupTimer !== undefined) {
      clearTimeout(startupTimer)
      startupTimer = undefined
    }
    if (periodicTimer !== undefined) {
      clearInterval(periodicTimer)
      periodicTimer = undefined
    }
  }

  function scheduleTimers(runImmediateDelay: boolean): void {
    clearTimers()
    if (!started || disposed || !state.autoCheckEnabled) return
    if (runImmediateDelay) {
      startupTimer = setTimeout(() => {
        startupTimer = undefined
        if (!disposed && state.autoCheckEnabled) {
          void checkNow('auto')
        }
      }, startupDelayMs)
    }
    periodicTimer = setInterval(() => {
      if (!disposed && state.autoCheckEnabled) {
        void checkNow('auto')
      }
    }, intervalMs)
  }

  async function collectTargets(mode: 'auto' | 'manual'): Promise<SuiteUpdateTarget[]> {
    const targets: SuiteUpdateTarget[] = []
    let bundles: Awaited<ReturnType<NonNullable<ExtensionActions['loadExtensions']>>>['bundles'] = []
    if (options.loadExtensions) {
      try {
        const loaded = await options.loadExtensions()
        bundles = loaded.bundles
      } catch {
        // Plugin manager may be unavailable in read-only profiles; manual mode can still check Together.
        if (mode === 'auto') return []
      }
    } else if (mode === 'auto') {
      return []
    }

    const selfBundle = bundles.find(item => item.name === PLUGIN_PACKAGE_NAME)
    const selfIsRegistry = Boolean(selfBundle && selfBundle.update === 'registry' && !selfBundle.readOnlyReason)
    const selfVersion = normalizePluginVersion(selfBundle?.version ?? '') ?? currentTogetherVersion
    if (selfIsRegistry || mode === 'manual') {
      targets.push({
        id: 'together',
        packageName: PLUGIN_PACKAGE_NAME,
        installedVersion: selfVersion,
      })
    }

    for (const ext of findInstalledRegistryExtensions(bundles)) {
      const normalized = normalizePluginVersion(ext.version ?? '')
      if (!normalized) continue
      targets.push({
        id: ext.name,
        packageName: ext.packageName,
        installedVersion: normalized,
      })
    }
    return targets
  }

  async function checkNow(
    mode: 'auto' | 'manual',
    checkOptions?: { readonly force?: boolean },
  ): Promise<SuiteUpdateCheckResponse | undefined> {
    if (disposed) return undefined
    if (mode === 'auto' && !state.autoCheckEnabled) return undefined
    if (inflightCheck) return inflightCheck

    const task = (async (): Promise<SuiteUpdateCheckResponse | undefined> => {
      const { error: _prevErr, ...withoutError } = state
      emit({ ...withoutError, checking: true })
      try {
        const packages = await collectTargets(mode)
        if (disposed) return undefined
        if (packages.length === 0) {
          const empty: SuiteUpdateCheckResponse = {
            checkedAt: new Date(now()).toISOString(),
            mode,
            minReleaseAgeMs: 0,
            items: [],
          }
          if (mode === 'auto') lastAutoCheckMs = now()
          emit({
            ...state,
            checking: false,
            lastMode: mode,
            lastCheckedAt: empty.checkedAt,
            items: [],
            availableUpdates: [],
            heldBackUpdates: [],
            toast: null,
          })
          return empty
        }

        const includeBeta = readBetaChannelEnabled(storage)
        const response = await fetcher(PLUGIN_AUTO_UPDATE_CHECK_ROUTE, {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: {
            'content-type': 'application/json',
            [DESKTOP_RUNTIME_PATH_HEADER]: '1',
            ...clientLocaleHeaders(),
          },
          body: JSON.stringify({
            mode,
            includeBeta,
            force: checkOptions?.force ?? (mode === 'manual'),
            packages,
          }),
        })
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`)
        }
        const parsed = suiteUpdateCheckResponseSchema.parse(await response.json())
        if (disposed) return undefined
        if (mode === 'auto') lastAutoCheckMs = now()

        const { availableUpdates, heldBackUpdates } = deriveLists(parsed.items)
        let nextToast = state.toast

        if (mode === 'auto' && state.autoCheckEnabled && availableUpdates.length > 0 && !state.centerOpen) {
          const signature = computeUpdateSignature(availableUpdates)
          if (signature && signature !== lastToastedSignature) {
            lastToastedSignature = signature
            writeStoredSignature(storage, signature)
            toastSeq += 1
            const hasTogether = availableUpdates.some(item => item.id === 'together')
            const extensionCount = availableUpdates.filter(item => item.id !== 'together').length
            const first = availableUpdates[0]
            nextToast = {
              id: toastSeq,
              signature,
              count: availableUpdates.length,
              hasTogether,
              extensionCount,
              ...(first ? { firstId: first.id } : {}),
              ...(first?.targetVersion ? { firstVersion: first.targetVersion } : {}),
            }
          }
        } else if (availableUpdates.length === 0) {
          nextToast = null
        }

        const { error: _clearErr, ...cleanState } = state
        emit({
          ...cleanState,
          checking: false,
          lastMode: mode,
          lastCheckedAt: parsed.checkedAt,
          items: parsed.items,
          availableUpdates,
          heldBackUpdates,
          toast: nextToast,
        })
        return parsed
      } catch (error) {
        if (disposed) return undefined
        emit({
          ...state,
          checking: false,
          error: error instanceof Error ? error.message : String(error),
        })
        return undefined
      }
    })().finally(() => {
      inflightCheck = undefined
    })

    inflightCheck = task
    return task
  }

  function setAutoCheckEnabled(enabled: boolean): void {
    if (state.autoCheckEnabled === enabled) return
    if (!enabled) {
      clearTimers()
      emit({
        ...state,
        autoCheckEnabled: false,
        toast: null,
      })
      return
    }
    emit({ ...state, autoCheckEnabled: true })
    if (started && !disposed) {
      scheduleTimers(false)
      void checkNow('auto')
    }
  }

  function openCenter(openOptions?: OpenCenterOptions): void {
    const { centerTab: _t, centerManualCheck: _m, ...rest } = state
    emit({
      ...rest,
      centerOpen: true,
      toast: null,
      ...(openOptions?.tab ? { centerTab: openOptions.tab } : {}),
      ...(openOptions?.manualCheck ? { centerManualCheck: true } : {}),
    })
  }

  function closeCenter(): void {
    const { centerTab: _t, centerManualCheck: _m, ...rest } = state
    emit({ ...rest, centerOpen: false })
  }

  function dismissToast(): void {
    if (state.toast === null) return
    emit({ ...state, toast: null })
  }

  function markItemUpdated(packageName: string, newVersion: string): void {
    const normalized = normalizePluginVersion(newVersion) ?? newVersion
    const nextItems = state.items.map((item): SuiteUpdateCheckItem => {
      if (item.packageName !== packageName) return item
      const targetStillNewer = item.targetVersion !== undefined
        && comparePluginVersions(item.targetVersion, normalized) > 0
      const heldStillNewer = item.heldBackVersion !== undefined
        && comparePluginVersions(item.heldBackVersion, normalized) > 0
      const {
        targetVersion: _tv,
        targetPublishedAt: _tp,
        withinReleaseAgeCooldown: _wc,
        heldBackVersion: _hv,
        heldBackPublishedAt: _hp,
        ...rest
      } = item
      return {
        ...rest,
        installedVersion: normalized,
        ...(targetStillNewer && item.targetVersion ? {
          targetVersion: item.targetVersion,
          ...(item.targetPublishedAt ? { targetPublishedAt: item.targetPublishedAt } : {}),
          ...(item.withinReleaseAgeCooldown ? { withinReleaseAgeCooldown: true } : {}),
        } : {}),
        ...(heldStillNewer && item.heldBackVersion ? {
          heldBackVersion: item.heldBackVersion,
          ...(item.heldBackPublishedAt ? { heldBackPublishedAt: item.heldBackPublishedAt } : {}),
        } : {}),
      }
    })
    const { availableUpdates, heldBackUpdates } = deriveLists(nextItems)
    emit({
      ...state,
      items: nextItems,
      availableUpdates,
      heldBackUpdates,
      toast: availableUpdates.length === 0 ? null : state.toast,
    })
  }

  function start(): () => void {
    if (started) return () => undefined
    started = true
    disposed = false

    const handleSettingsChanged = (event: Event): void => {
      const detail = (event as CustomEvent<{ autoCheckUpdates?: unknown } | undefined>).detail
      if (detail && typeof detail.autoCheckUpdates === 'boolean') {
        setAutoCheckEnabled(detail.autoCheckUpdates)
      }
    }

    const handleVisibilityChange = (): void => {
      if (typeof document === 'undefined' || document.visibilityState !== 'visible') return
      if (!state.autoCheckEnabled || disposed) return
      if (lastAutoCheckMs > 0 && (now() - lastAutoCheckMs) >= intervalMs) {
        void checkNow('auto')
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener(HARNESS_SETTINGS_CHANGED, handleSettingsChanged)
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }

    // Read persisted `autoCheckUpdates` preference before arming timers (default true).
    void (async () => {
      let enabled = true
      try {
        const res = await fetcher(BRIDGE_SETTINGS_ROUTE, {
          headers: clientLocaleHeaders(),
          credentials: 'same-origin',
          cache: 'no-store',
        })
        if (res.ok) {
          const body = await res.json() as { settings?: { autoCheckUpdates?: unknown } }
          if (body?.settings?.autoCheckUpdates === false) enabled = false
        }
      } catch {
        // Default to enabled when settings cannot be read yet.
      }
      if (disposed) return
      emit({ ...state, autoCheckEnabled: enabled })
      if (enabled) {
        scheduleTimers(true)
      }
    })()

    return () => {
      disposed = true
      started = false
      clearTimers()
      if (typeof window !== 'undefined') {
        window.removeEventListener(HARNESS_SETTINGS_CHANGED, handleSettingsChanged)
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
      }
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => state,
    start,
    checkNow,
    setAutoCheckEnabled,
    openCenter,
    closeCenter,
    dismissToast,
    markItemUpdated,
  }
}
