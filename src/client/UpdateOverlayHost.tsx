/**
 * Official `shell.overlay` host rendering:
 * 1. The first-discovery top-center `<Toast />` from `@deepseek-ai/dsh-client-ui-primitives`
 * 2. The pure React `<UpdateCenterModal />` when opened from the pill, Toast, or settings.
 */
import { useSyncExternalStore } from 'react'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ExtensionActions } from './extension-manager.ts'
import { UpdateCenterModal } from './UpdateCenterModal.tsx'
import type { SuiteUpdateStore } from './update-checker-store.ts'

export interface UpdateOverlayHostProps extends PropsLocale<'federatedHarness'> {
  readonly store: SuiteUpdateStore
  readonly loadExtensions?: ExtensionActions['loadExtensions']
  readonly subscribePluginEvents?: ExtensionActions['subscribePluginEvents']
}

/** Render official Toast notifications and the Update Center inside `shell.overlay`. */
export function UpdateOverlayHost({
  store,
  loadExtensions,
  subscribePluginEvents,
  t,
}: UpdateOverlayHostProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const toast = state.autoCheckEnabled && !state.centerOpen ? state.toast : null

  const toastText = toast
    ? (toast.count === 1 && toast.hasTogether
      ? t('updates.toast.together', { version: toast.firstVersion ?? '' })
      : t('updates.toast.count', { count: String(toast.count) }))
    : ''

  return (
    <>
      {toast && (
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
      )}
      {state.centerOpen && (
        <UpdateCenterModal
          store={store}
          t={t}
          {...(loadExtensions ? { loadExtensions } : {})}
          {...(subscribePluginEvents ? { subscribePluginEvents } : {})}
        />
      )}
    </>
  )
}
