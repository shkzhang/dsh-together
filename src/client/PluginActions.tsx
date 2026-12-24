/** Repository links and multi-version self-update modal trigger beside the settings title. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, IconLinkOutlineRegular, IconRefreshOutlineRegular, LinkIconRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  PLUGIN_FEEDBACK_URL, PLUGIN_REPOSITORY_URL, PLUGIN_VERSION,
} from '../plugin-update-contract.ts'
import type { ExtensionActions, SelfUpdateOutcome } from './extension-manager.ts'
import { openSelfUpdateOverlay } from './self-update-overlay.ts'
import css from './PluginActions.module.css'

type UpdatePhase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'applied' | 'restart-required'; readonly version: string }
  | { readonly kind: 'cancelled'; readonly restoredFrom?: string }
  | { readonly kind: 'failed'; readonly detail: string; readonly restoredFrom?: string }

interface PluginActionsProps extends PropsLocale<'federatedHarness'> {
  readonly saveStatus: ReactNode
  readonly loadExtensions?: ExtensionActions['loadExtensions']
  readonly subscribePluginEvents?: ExtensionActions['subscribePluginEvents']
}

/**
 * Render the title, package version, external links, and the "Check for updates" trigger
 * that opens the persistent floating version-selector, changelog, and self-update modal.
 * Mounting never queries GitHub or npm.
 */
export function PluginActions({ t, saveStatus, loadExtensions, subscribePluginEvents }: PluginActionsProps) {
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase>({ kind: 'idle' })
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  function handleOutcome(outcome: SelfUpdateOutcome) {
    if (!mounted.current) return
    if (outcome.status === 'applied' || outcome.status === 'restart-required') {
      setUpdatePhase({ kind: outcome.status, version: outcome.version })
    } else if (outcome.status === 'cancelled') {
      setUpdatePhase({
        kind: 'cancelled',
        ...(outcome.restoredFrom ? { restoredFrom: outcome.restoredFrom } : {}),
      })
    } else {
      setUpdatePhase({
        kind: 'failed',
        detail: outcome.detail,
        ...(outcome.restoredFrom ? { restoredFrom: outcome.restoredFrom } : {}),
      })
    }
  }

  function openUpdateModal() {
    openSelfUpdateOverlay({
      currentVersion: PLUGIN_VERSION,
      t,
      ...(loadExtensions ? { loadExtensions } : {}),
      ...(subscribePluginEvents ? { subscribePluginEvents } : {}),
      onOutcome: handleOutcome,
    })
  }

  const isCompletedUpdate = updatePhase.kind === 'applied' || updatePhase.kind === 'restart-required'
  const isError = updatePhase.kind === 'failed'

  return <div className={css.shell}>
    <header className={css.header}>
      <div className={css.titleGroup}>
        <div className={css.title}>
          <h2 className={css.heading}>{t('settings.title')}</h2>
          <span className={css.version}>v{PLUGIN_VERSION}</span>
        </div>
        <nav className={css.actions} aria-label={t('settings.plugin.links')}>
          <Button type="button" variant="outline" size="sm" className={css.action}
            icon={<LinkIconRegular kind="url" href={PLUGIN_REPOSITORY_URL} size={16} />}
            onClick={() => { window.open(PLUGIN_REPOSITORY_URL, '_blank', 'noopener,noreferrer') }}>{t('settings.plugin.github')}</Button>
          <Button type="button" variant="outline" size="sm" className={css.action}
            icon={<IconLinkOutlineRegular size={16} />}
            onClick={() => { window.open(PLUGIN_FEEDBACK_URL, '_blank', 'noopener,noreferrer') }}>{t('settings.plugin.feedback')}</Button>
          <Button type="button" variant="outline" size="sm" className={css.action}
            icon={<IconRefreshOutlineRegular size={16} />}
            onClick={openUpdateModal}>{t('settings.plugin.check')}</Button>
        </nav>
      </div>
      {saveStatus}
    </header>
    <div className={css.result} role="status" aria-live="polite" data-error={isError || undefined}>
      {isCompletedUpdate && <span>{t(
        updatePhase.kind === 'restart-required' ? 'settings.plugin.restart' : 'settings.plugin.updated',
        { version: updatePhase.version },
      )}</span>}
      {updatePhase.kind === 'cancelled' && <span>{updatePhase.restoredFrom
        ? t('settings.plugin.modal.result.cancelledRestored', { from: updatePhase.restoredFrom })
        : t('extensions.progress.cancelled')}</span>}
      {updatePhase.kind === 'failed' && <span>{updatePhase.restoredFrom
        ? t('settings.plugin.rolledBack', { from: updatePhase.restoredFrom, detail: updatePhase.detail })
        : t('settings.plugin.updateFailed', { detail: updatePhase.detail })}</span>}
    </div>
  </div>
}
