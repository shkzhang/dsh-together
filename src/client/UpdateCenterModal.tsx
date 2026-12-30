/** Pure React Update Center dialog for Together and installed companion extensions. */
import { useEffect, useState, useSyncExternalStore } from 'react'
import { Button, IconRefreshOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  PLUGIN_VERSION,
  type ReleaseAgeFailureInfo,
  type SuiteUpdateCheckItem,
} from '../plugin-update-contract.ts'
import {
  applyExtensionDetailed,
  exemptReleaseAgeBlockers,
  findExtension,
  type Extension,
  type ExtensionActions,
  type Plan,
} from './extension-manager.ts'
import { openSelfUpdateOverlay } from './self-update-overlay.ts'
import type { SuiteUpdateStore } from './update-checker-store.ts'
import css from './UpdateCenterModal.module.css'

const EXTENSION_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  together: 'Harness Together',
  'dsh-orbit': 'Orbit',
  'dsh-cc-switch': 'CC Switch',
  'dsh-side-chat': 'Side Chat',
  'dsh-smart-titles': 'Smart Titles',
  'dsh-goal-plus': 'Goal Plus',
  'dsh-intelligent-ui': 'Intelligent UI',
  'dsh-style-plus': 'Style Plus',
  'dsh-rewind': 'Rewind',
  'dsh-remote-ssh': 'Remote SSH',
}

interface RowOperationState {
  readonly kind: 'updating' | 'updated' | 'restart-required' | 'failed'
  readonly detail?: string
  readonly releaseAgeFailure?: ReleaseAgeFailureInfo
  readonly exempting?: boolean
}

export interface UpdateCenterModalProps extends PropsLocale<'federatedHarness'> {
  readonly store: SuiteUpdateStore
  readonly loadExtensions?: ExtensionActions['loadExtensions']
  readonly subscribePluginEvents?: ExtensionActions['subscribePluginEvents']
}

function formatRelativeAge(
  iso: string | undefined,
  t: PropsLocale<'federatedHarness'>['t'],
): string | undefined {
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

/**
 * Modal showing detected updates for Harness Together and installed companion extensions,
 * supporting manual full-catalog checks (including releases < 24h old), per-item upgrades,
 * batch extension updates, and handoff to the surviving DOM self-update overlay for Together.
 */
export function UpdateCenterModal({
  store,
  loadExtensions,
  subscribePluginEvents,
  t,
}: UpdateCenterModalProps) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const [rowState, setRowState] = useState<Readonly<Record<string, RowOperationState>>>({})
  const [batchUpdating, setBatchUpdating] = useState(false)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !batchUpdating) {
        store.closeCenter()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [store, batchUpdating])

  async function updateExtensionItem(item: SuiteUpdateCheckItem): Promise<boolean> {
    if (!loadExtensions || !item.targetVersion || item.id === 'together') return false
    const extId = item.id as Extension
    setRowState(prev => ({ ...prev, [item.packageName]: { kind: 'updating' } }))
    try {
      const { bundles } = await loadExtensions()
      const current = findExtension(bundles, extId)
      if (!current || current.name !== item.packageName || current.update !== 'registry' || current.readOnlyReason) {
        setRowState(prev => ({
          ...prev,
          [item.packageName]: { kind: 'failed', detail: t('updates.center.localUnsupported') },
        }))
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
      const outcome = await applyExtensionDetailed(loadExtensions, plan, {
        ...(item.registry ? { registryOverride: item.registry } : {}),
      })
      if (outcome.status === 'applied' || outcome.status === 'restart-required') {
        setRowState(prev => ({
          ...prev,
          [item.packageName]: {
            kind: outcome.status === 'restart-required' ? 'restart-required' : 'updated',
          },
        }))
        store.markItemUpdated(item.packageName, item.targetVersion)
        return true
      }
      setRowState(prev => ({
        ...prev,
        [item.packageName]: {
          kind: 'failed',
          detail: outcome.detail ?? outcome.status,
          ...(outcome.releaseAgeFailure ? { releaseAgeFailure: outcome.releaseAgeFailure } : {}),
        },
      }))
      return false
    } catch (error) {
      setRowState(prev => ({
        ...prev,
        [item.packageName]: {
          kind: 'failed',
          detail: error instanceof Error ? error.message : String(error),
        },
      }))
      return false
    }
  }

  async function exemptAndRetry(item: SuiteUpdateCheckItem, failure: ReleaseAgeFailureInfo): Promise<void> {
    if (!item.targetVersion) return
    const entries = failure.packages.length > 0
      ? failure.packages.map(p => ({ name: p.name, version: p.version }))
      : [{ name: item.packageName, version: item.targetVersion }]
    setRowState(prev => {
      const prevDetail = prev[item.packageName]?.detail
      return {
        ...prev,
        [item.packageName]: {
          kind: 'failed',
          ...(prevDetail !== undefined ? { detail: prevDetail } : {}),
          releaseAgeFailure: failure,
          exempting: true,
        },
      }
    })
    const res = await exemptReleaseAgeBlockers(entries, {
      targetSpec: { name: item.packageName, version: item.targetVersion },
    })
    if (!res.ok) {
      setRowState(prev => ({
        ...prev,
        [item.packageName]: { kind: 'failed', detail: res.error, releaseAgeFailure: failure },
      }))
      return
    }
    await updateExtensionItem(item)
  }

  function openTogetherSelfUpdate(): void {
    store.closeCenter()
    openSelfUpdateOverlay({
      currentVersion: PLUGIN_VERSION,
      t,
      ...(loadExtensions ? { loadExtensions } : {}),
      ...(subscribePluginEvents ? { subscribePluginEvents } : {}),
      onOutcome: outcome => {
        if (outcome.status === 'applied' || outcome.status === 'restart-required') {
          store.markItemUpdated('dsh-harness-together', outcome.version)
        }
      },
    })
  }

  async function updateAllExtensions(): Promise<void> {
    const extItems = state.availableUpdates.filter(item => item.id !== 'together')
    if (extItems.length === 0 || batchUpdating) return
    setBatchUpdating(true)
    try {
      for (const item of extItems) {
        await updateExtensionItem(item)
      }
    } finally {
      setBatchUpdating(false)
    }
  }

  const orderedUpdates = [...state.availableUpdates].sort((a, b) => {
    if (a.id === 'together') return -1
    if (b.id === 'together') return 1
    return a.id.localeCompare(b.id)
  })
  const extensionUpdates = orderedUpdates.filter(item => item.id !== 'together')
  const blockedItems = state.items.filter(item => item.blockedByTogetherVersion !== undefined)
  const modeLabel = state.lastMode === 'manual'
    ? t('updates.center.modeManual')
    : t('updates.center.modeAuto')

  return (
    <div
      className={css.backdrop}
      role="presentation"
      data-together-update-center="open"
      onClick={event => {
        if (event.target === event.currentTarget && !batchUpdating) store.closeCenter()
      }}
    >
      <div className={css.dialog} role="dialog" aria-modal="true" aria-label={t('updates.center.title')}>
        <header className={css.header}>
          <div className={css.headerTitle}>
            <div className={css.titleRow}>
              <h2 className={css.title}>{t('updates.center.title')}</h2>
              {state.lastMode && <span className={css.modeTag}>{modeLabel}</span>}
            </div>
            <p className={css.subtitle}>
              {state.lastCheckedAt
                ? t('updates.center.lastChecked', {
                  time: new Date(state.lastCheckedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                })
                : t('updates.center.neverChecked')}
            </p>
          </div>
          <div className={css.headerActions}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={state.checking || batchUpdating}
              icon={<IconRefreshOutlineRegular size={14} />}
              onClick={() => { void store.checkNow('manual', { force: true }) }}
            >
              {state.checking ? t('settings.plugin.checking') : t('updates.center.manualCheck')}
            </Button>
          </div>
        </header>

        <div className={css.body}>
          {state.error && (
            <div className={css.errorBanner} role="alert">
              {t('updates.center.checkError', { detail: state.error })}
            </div>
          )}

          {orderedUpdates.length === 0 && !state.checking && (
            <div className={css.empty}>
              <span>{t('updates.center.upToDate')}</span>
            </div>
          )}

          {orderedUpdates.map(item => {
            const displayName = EXTENSION_DISPLAY_NAMES[item.id] ?? item.id
            const ageText = formatRelativeAge(item.targetPublishedAt, t)
            const op = rowState[item.packageName]
            const isTogether = item.id === 'together'
            return (
              <div className={css.row} key={item.packageName} data-update-package={item.packageName}>
                <div className={css.rowMain}>
                  <div className={css.rowInfo}>
                    <div className={css.nameLine}>
                      <span className={css.name}>{displayName}</span>
                      <span className={css.pkg}>{item.packageName}</span>
                    </div>
                    <div className={css.versionLine}>
                      <span className={css.verArrow}>v{item.installedVersion} → v{item.targetVersion}</span>
                      {item.withinReleaseAgeCooldown && (
                        <span className={css.cooldownTag}>{t('updates.center.within24h')}</span>
                      )}
                      {ageText && <span className={css.ageText}>{ageText}</span>}
                    </div>
                  </div>
                  <div className={css.rowActions}>
                    {isTogether ? (
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        disabled={batchUpdating}
                        onClick={openTogetherSelfUpdate}
                      >
                        {t('updates.center.openTogetherModal')}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={batchUpdating || op?.kind === 'updating' || !loadExtensions}
                        onClick={() => { void updateExtensionItem(item) }}
                      >
                        {op?.kind === 'updating' ? t('settings.plugin.updating') : t('updates.center.updateItem')}
                      </Button>
                    )}
                  </div>
                </div>

                {op?.kind === 'updated' && (
                  <div className={css.rowStatus} data-tone="success">{t('updates.center.itemUpdated')}</div>
                )}
                {op?.kind === 'restart-required' && (
                  <div className={css.rowStatus} data-tone="success">{t('updates.center.itemRestart')}</div>
                )}
                {op?.kind === 'failed' && (
                  <div className={css.rowStatus} data-tone="error">
                    <span>{t('settings.plugin.updateFailed', { detail: op.detail ?? '' })}</span>
                    {op.releaseAgeFailure && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={op.exempting}
                        onClick={() => { void exemptAndRetry(item, op.releaseAgeFailure!) }}
                      >
                        {op.exempting ? t('settings.plugin.updating') : t('updates.center.exemptAndRetry')}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )
          })}

          {state.heldBackUpdates.length > 0 && (
            <div className={css.heldBackBanner} data-together-held-back="true">
              <span>{t('updates.center.heldBackHint', { count: String(state.heldBackUpdates.length) })}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={state.checking || batchUpdating}
                onClick={() => { void store.checkNow('manual', { force: true }) }}
              >
                {t('updates.center.showAllNow')}
              </Button>
            </div>
          )}

          {blockedItems.length > 0 && (
            <div className={css.rowStatus} data-tone="warn">
              {t('updates.center.blockedByTogether', {
                packages: blockedItems
                  .map(item => `${EXTENSION_DISPLAY_NAMES[item.id] ?? item.id} v${item.blockedByTogetherVersion}`)
                  .join('、'),
              })}
            </div>
          )}
        </div>

        <footer className={css.footer}>
          <span className={css.footerMeta}>
            {state.autoCheckEnabled ? t('updates.center.autoOn') : t('updates.center.autoOff')}
          </span>
          <div className={css.footerButtons}>
            {extensionUpdates.length > 0 && loadExtensions && (
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={batchUpdating || state.checking}
                onClick={() => { void updateAllExtensions() }}
              >
                {batchUpdating
                  ? t('settings.plugin.updating')
                  : t('updates.center.updateAllExtensions', { count: String(extensionUpdates.length) })}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={batchUpdating}
              onClick={() => { store.closeCenter() }}
            >
              {t('settings.plugin.modal.close')}
            </Button>
          </div>
        </footer>
      </div>
    </div>
  )
}
