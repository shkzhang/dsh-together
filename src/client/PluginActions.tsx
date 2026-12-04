/** Repository links and an explicit, read-only release check beside the settings title. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, IconLinkOutlineRegular, IconRefreshOutlineRegular, LinkIconRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  PLUGIN_FEEDBACK_URL, PLUGIN_REPOSITORY_URL, PLUGIN_UPDATE_ROUTE, PLUGIN_VERSION,
  pluginReleaseSchema, pluginUpdateState, type PluginRelease,
} from '../plugin-update-contract.ts'
import css from './PluginActions.module.css'

type CheckState = { readonly kind: 'idle' | 'checking' | 'failed' }
  | { readonly kind: 'done'; readonly release: PluginRelease }

/**
 * Render the title, package version, external links, and a cancellable update lookup.
 * @param props - Settings locale and the existing auto-save indicator.
 * @returns A wrapping title row and an in-place release status; mounting never queries GitHub.
 */
export function PluginActions({ t, saveStatus }: PropsLocale<'federatedHarness'> & { readonly saveStatus: ReactNode }) {
  const [state, setState] = useState<CheckState>({ kind: 'idle' })
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => { pending.current?.abort() }, [])

  async function check() {
    if (pending.current !== null) return
    const controller = new AbortController()
    pending.current = controller
    setState({ kind: 'checking' })
    try {
      const response = await fetch(PLUGIN_UPDATE_ROUTE, { signal: controller.signal, cache: 'no-store', credentials: 'same-origin' })
      if (!response.ok) throw new Error(`Release lookup failed: HTTP ${response.status}`)
      const release = pluginReleaseSchema.parse(await response.json())
      if (!controller.signal.aborted) setState({ kind: 'done', release })
    } catch (error) {
      // Closing settings cancels only this lookup; other failures remain visible for retry.
      if (!controller.signal.aborted) { void error; setState({ kind: 'failed' }) }
    } finally {
      if (pending.current === controller) pending.current = null
    }
  }

  const release = state.kind === 'done' ? state.release : undefined
  const latest = release?.tag.replace(/^v/u, '')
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
            icon={<IconRefreshOutlineRegular size={16} />} disabled={state.kind === 'checking'}
            onClick={() => { void check() }}>{t(state.kind === 'checking' ? 'settings.plugin.checking' : 'settings.plugin.check')}</Button>
        </nav>
      </div>
      {saveStatus}
    </header>
    <div className={css.result} role="status" aria-live="polite" data-error={state.kind === 'failed' || undefined}>
      {state.kind === 'failed' && t('settings.plugin.failed')}
      {release !== undefined && latest !== undefined && <>
        <span>{t(`settings.plugin.${pluginUpdateState(PLUGIN_VERSION, latest)}`, { current: PLUGIN_VERSION, latest })}</span>
        <a className={css.release} href={`${PLUGIN_REPOSITORY_URL}/releases/tag/${release.tag}`}
          target="_blank" rel="noopener noreferrer">{t('settings.plugin.release')}</a>
      </>}
    </div>
  </div>
}
