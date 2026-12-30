/**
 * Official `shell.overlay` host rendering:
 * 1. The first-discovery top-center `<Toast />` from `@deepseek-ai/dsh-client-ui-primitives`
 *    (which portals directly to `document.body`).
 * 2. Lifecycle bridge opening the single unified `self-update-overlay` (mounted on
 *    `document.body` at high z-index above settings plugins and surviving Together HMR)
 *    whenever the user clicks the sidebar pill, Toast action, or settings check button.
 */
import { useEffect, useSyncExternalStore } from 'react'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { PLUGIN_PACKAGE_NAME, PLUGIN_VERSION } from '../plugin-update-contract.ts'
import type { ExtensionActions } from './extension-manager.ts'
import { openSelfUpdateOverlay } from './self-update-overlay.ts'
import type { SuiteUpdateStore } from './update-checker-store.ts'

export interface UpdateOverlayHostProps extends PropsLocale<'federatedHarness'> {
  readonly store: SuiteUpdateStore
  readonly loadExtensions?: ExtensionActions['loadExtensions']
  readonly subscribePluginEvents?: ExtensionActions['subscribePluginEvents']
}

/** Render official Toast notifications and bridge the unified update overlay. */
export function UpdateOverlayHost({
  store,
  loadExtensions,
  subscribePluginEvents,
  t,
}: UpdateOverlayHostProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const toast = state.autoCheckEnabled && !state.centerOpen ? state.toast : null

  useEffect(() => {
    if (!state.centerOpen) return
    const snap = store.getSnapshot()
    const hasTogetherUpdate = snap.availableUpdates.some(item => item.id === 'together')
    const hasExtUpdate = snap.availableUpdates.some(item => item.id !== 'together')
    const initialTab = snap.centerTab ?? (!hasTogetherUpdate && hasExtUpdate ? 'extensions' : 'together')
    const handle = openSelfUpdateOverlay({
      currentVersion: PLUGIN_VERSION,
      t,
      updateStore: store,
      initialTab,
      ...(snap.centerManualCheck ? { triggerManualCheck: true } : {}),
      ...(loadExtensions ? { loadExtensions } : {}),
      ...(subscribePluginEvents ? { subscribePluginEvents } : {}),
      onOutcome: outcome => {
        if (outcome.status === 'applied' || outcome.status === 'restart-required') {
          store.markItemUpdated(PLUGIN_PACKAGE_NAME, outcome.version)
        }
      },
      onClose: () => {
        store.closeCenter()
      },
    })
    return () => {
      if (!handle.isBusy()) handle.close()
    }
  }, [state.centerOpen, store, loadExtensions, subscribePluginEvents, t])

  const toastText = toast
    ? (toast.count === 1 && toast.hasTogether
      ? t('updates.toast.together', { version: toast.firstVersion ?? '' })
      : t('updates.toast.count', { count: String(toast.count) }))
    : ''

  return toast ? (
    <Toast
      key={toast.id}
      text={toastText}
      holdMs={6000}
      actions={[
        {
          prefix: ' · ',
          label: t('updates.toast.action'),
          onClick: () => { store.openCenter() },
        },
      ]}
      onDone={() => { store.dismissToast() }}
    />
  ) : null
}
