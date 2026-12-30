/** Repository links and multi-version self-update modal trigger beside the settings title. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, IconLinkOutlineRegular, IconRefreshOutlineRegular, LinkIconRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  PLUGIN_FEEDBACK_URL, PLUGIN_PACKAGE_NAME, PLUGIN_REPOSITORY_URL, PLUGIN_VERSION,
} from '../plugin-update-contract.ts'
import type { ExtensionActions, SelfUpdateOutcome } from './extension-manager.ts'
import { openSelfUpdateOverlay } from './self-update-overlay.ts'
import type { SuiteUpdateStore } from './update-checker-store.ts'
import css from './PluginActions.module.css'

/** Browser-local key recording that this device has already clicked the GitHub Star button. */
export const GITHUB_STAR_CLICKED_STORAGE = 'dsh-together:github-star-clicked:v1'

function readGithubStarClicked(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(GITHUB_STAR_CLICKED_STORAGE) === '1'
  } catch {
    return false
  }
}

function writeGithubStarClicked(): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(GITHUB_STAR_CLICKED_STORAGE, '1')
    }
  } catch {
    // Hardened or private storage; host settings still persist across restarts.
  }
}

/** Animated icon stage morphing between the GitHub mark and a sparkling golden star. */
function GithubStarIcon() {
  return (
    <span className={css.starIconStage} aria-hidden="true" data-together-github-star-cue="true">
      <span className={css.githubLayer}>
        <LinkIconRegular kind="url" href={PLUGIN_REPOSITORY_URL} size={14} />
      </span>
      <span className={css.starLayer}>
        <svg className={css.starSvg} viewBox="0 0 24 24" fill="none">
          <g className={css.starSparks} strokeWidth="1.9" strokeLinecap="round">
            <path d="M12 1.2v2.4" />
            <path d="M20.5 5l-1.8 1.7" />
            <path d="M3.5 5l1.8 1.7" />
          </g>
          <path
            className={css.starFill}
            d="M12 4.3l2.32 4.7 5.18.75-3.75 3.66.89 5.16L12 16.13l-4.64 2.44.89-5.16-3.75-3.66 5.18-.75L12 4.3Z"
          />
          <path
            d="M12 4.3l2.32 4.7 5.18.75-3.75 3.66.89 5.16L12 16.13l-4.64 2.44.89-5.16-3.75-3.66 5.18-.75L12 4.3Z"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    </span>
  )
}

type UpdatePhase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'applied' | 'restart-required'; readonly version: string }
  | { readonly kind: 'cancelled'; readonly restoredFrom?: string }
  | { readonly kind: 'failed'; readonly detail: string; readonly restoredFrom?: string }

interface PluginActionsProps extends PropsLocale<'federatedHarness'> {
  readonly saveStatus: ReactNode
  readonly loadExtensions?: ExtensionActions['loadExtensions']
  readonly subscribePluginEvents?: ExtensionActions['subscribePluginEvents']
  /** Persisted per-device flag from host settings (survives desktop ephemeral ports). */
  readonly githubStarClicked?: boolean | undefined
  /** Whether host settings have finished loading (avoids flashing the cue if already dismissed). */
  readonly settingsLoaded?: boolean | undefined
  /** Notify host persistence when the user clicks the GitHub button for the first time. */
  readonly onGithubStarClick?: (() => void) | undefined
  /** Notify the suite update store when Together itself finishes updating. */
  readonly onTogetherUpdated?: ((version: string) => void) | undefined
  /** Shared suite update store so the unified modal also manages companion extension updates. */
  readonly updateStore?: SuiteUpdateStore | undefined
}

/**
 * Render the title, package version, external links, and the "Check for updates" trigger
 * that opens the persistent floating version-selector, changelog, and self-update modal.
 * Mounting never queries GitHub or npm.
 */
export function PluginActions({
  t,
  saveStatus,
  loadExtensions,
  subscribePluginEvents,
  githubStarClicked,
  settingsLoaded = true,
  onGithubStarClick,
  onTogetherUpdated,
  updateStore,
}: PluginActionsProps) {
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase>({ kind: 'idle' })
  const [starDismissed, setStarDismissed] = useState<boolean>(() => githubStarClicked === true || readGithubStarClicked())
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    if (githubStarClicked === true) {
      writeGithubStarClicked()
      setStarDismissed(true)
    }
  }, [githubStarClicked])

  function handleGithubClick() {
    if (!starDismissed) {
      writeGithubStarClicked()
      setStarDismissed(true)
      onGithubStarClick?.()
    }
    window.open(PLUGIN_REPOSITORY_URL, '_blank', 'noopener,noreferrer')
  }

  function handleOutcome(outcome: SelfUpdateOutcome) {
    if (!mounted.current) return
    if (outcome.status === 'applied' || outcome.status === 'restart-required') {
      setUpdatePhase({ kind: outcome.status, version: outcome.version })
      onTogetherUpdated?.(outcome.version)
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
      ...(updateStore ? { updateStore, triggerManualCheck: true } : {}),
      onOutcome: outcome => {
        if (outcome.status === 'applied' || outcome.status === 'restart-required') {
          updateStore?.markItemUpdated(PLUGIN_PACKAGE_NAME, outcome.version)
        }
        handleOutcome(outcome)
      },
    })
  }

  const showStarCue = settingsLoaded && !starDismissed && githubStarClicked !== true
  const isCompletedUpdate = updatePhase.kind === 'applied' || updatePhase.kind === 'restart-required'
  const isError = updatePhase.kind === 'failed'

  return <div className={css.shell}>
    <header className={css.header}>
      <div className={css.title}>
        <h2 className={css.heading}>{t('settings.title')}</h2>
        <span className={css.version}>v{PLUGIN_VERSION}</span>
        {saveStatus}
      </div>
      <nav className={css.actions} aria-label={t('settings.plugin.links')}>
        <Button type="button" variant="outline" size="sm"
          className={showStarCue ? `${css.action} ${css.githubStarBtn}` : css.action}
          data-github-star={showStarCue ? 'active' : 'dismissed'}
          title={showStarCue ? t('settings.plugin.githubStarTitle') : undefined}
          icon={showStarCue
            ? <GithubStarIcon />
            : <LinkIconRegular kind="url" href={PLUGIN_REPOSITORY_URL} size={14} />}
          onClick={handleGithubClick}>{t('settings.plugin.github')}</Button>
        <Button type="button" variant="outline" size="sm" className={css.action}
          icon={<IconLinkOutlineRegular size={14} />}
          onClick={() => { window.open(PLUGIN_FEEDBACK_URL, '_blank', 'noopener,noreferrer') }}>{t('settings.plugin.feedback')}</Button>
        <Button type="button" variant="outline" size="sm" className={css.action}
          icon={<IconRefreshOutlineRegular size={14} />}
          onClick={openUpdateModal}>{t('settings.plugin.check')}</Button>
      </nav>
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
