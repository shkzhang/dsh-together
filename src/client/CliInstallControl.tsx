/** Inline confirmation for the local Host's official CLI install plan. */
import { useRef, useState } from 'react'
import { Button, StateDot, type StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { z } from 'zod'
import { CLI_INSTALL_ROUTE, type CliHarnessId, type CliInstallPlan, type CliInstallResult } from '../cli-install-contract.ts'
import { DESKTOP_RUNTIME_PATH_HEADER, isDesktopRuntimeEditor } from '../invocations.ts'
import css from './RuntimeComponent.module.css'
import rows from './SettingsRows.module.css'

const officialUrl = z.url({ protocol: /^https$/u })
const planSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('manual'), reason: z.enum(['platform', 'extractor']), url: officialUrl }),
  z.object({ kind: z.literal('install'), version: z.string(), channel: z.string(), ticket: z.uuid(), url: officialUrl }),
])
const resultSchema = z.object({ status: z.enum(['ready', 'install-failed', 'version-failed', 'protocol-failed', 'authentication-required', 'expired', 'busy']), version: z.string().optional() })

/** Dot tone of each outcome: only a verified install is done; a busy or expired confirmation and a sign-in prompt are retryable warnings. */
const RESULT_TONE: Record<CliInstallResult['status'] | 'plan-failed', Extract<StateDotState, 'done' | 'warning' | 'error'>> = {
  ready: 'done',
  busy: 'warning',
  expired: 'warning',
  'authentication-required': 'warning',
  'plan-failed': 'error',
  'install-failed': 'error',
  'version-failed': 'error',
  'protocol-failed': 'error',
}

async function post(harness: CliHarnessId, request: { action: 'plan' } | { action: 'install'; ticket: string }): Promise<unknown> {
  const response = await fetch(CLI_INSTALL_ROUTE, {
    method: 'POST', credentials: 'same-origin', headers: {
      'content-type': 'application/json',
      ...(isDesktopRuntimeEditor(window.location) ? { [DESKTOP_RUNTIME_PATH_HEADER]: '1' } : {}),
    }, body: JSON.stringify({ harness, ...request }),
  })
  if (!response.ok) throw new Error('CLI installation request failed')
  return response.json()
}

interface Props extends PropsLocale<'federatedHarness'> {
  readonly id: CliHarnessId
  readonly disabled: boolean
  readonly onReady: () => void
}

/**
 * @param props - The local CLI ID, localized copy and runtime refresh callback.
 * @returns An install action, explicit confirmation and independent probe status.
 */
export function CliInstallControl({ id, t, disabled, onReady }: Props) {
  const [plan, setPlan] = useState<CliInstallPlan>()
  const [result, setResult] = useState<CliInstallResult | { status: 'plan-failed' }>()
  const [busy, setBusy] = useState<'planning' | 'installing'>()
  const pending = useRef(false)
  const fetchPlan = async () => {
    if (pending.current || disabled) return
    pending.current = true
    setResult(undefined)
    setPlan(undefined)
    setBusy('planning')
    try { setPlan(planSchema.parse(await post(id, { action: 'plan' }))) }
    catch (error) { void error; setResult({ status: 'plan-failed' }) }
    finally { pending.current = false; setBusy(undefined) }
  }
  const install = async (confirmed: Extract<CliInstallPlan, { kind: 'install' }>) => {
    if (pending.current || disabled) return
    pending.current = true
    setBusy('installing')
    setResult(undefined)
    try {
      const received = resultSchema.parse(await post(id, { action: 'install', ticket: confirmed.ticket }))
      setResult(received)
      if (received.status !== 'busy') setPlan(undefined)
      if (received.status === 'ready') onReady()
    } catch (error) {
      void error
      setResult({ status: 'install-failed' })
      setPlan(undefined)
    } finally { pending.current = false; setBusy(undefined) }
  }
  const outcome = result === undefined ? undefined : RESULT_TONE[result.status]
  return <div className={css.subrow} aria-busy={busy !== undefined}>
    <div className={css.subhead}>
      <span className={css.subtitle}>{t('manage.cliTitle')}</span>
      {plan === undefined
        ? <button type="button" className={rows.textButton} disabled={disabled || busy !== undefined}
          onClick={() => { void fetchPlan() }}>{t(busy === 'planning' ? 'manage.cliPlanning' : 'manage.cliCheck')}</button>
        : plan.kind === 'manual'
          ? <a className={rows.textButton} href={plan.url} target="_blank" rel="noreferrer">{t('manage.cliOfficial')}</a> : null}
    </div>
    {plan?.kind === 'install' ? <div className={css.plan}>
      <div className={css.planInfo} role="status">
        <span className={css.planRelease}>
          {busy === 'installing' ? <StateDot state="ongoing" /> : null}
          <code className={rows.mono}>{plan.version}</code> · <a className={css.link} href={plan.url} target="_blank" rel="noreferrer">{plan.channel}</a>
        </span>
        <span className={css.note}>{t('manage.cliConfirmHint')}</span>
      </div>
      <div className={css.planActions}>
        <button type="button" className={rows.textButton} disabled={busy !== undefined}
          onClick={() => setPlan(undefined)}>{t('manage.cliCancel')}</button>
        <Button variant="primary" size="sm" disabled={disabled || busy !== undefined}
          onClick={() => { void install(plan) }}>{t(busy === 'installing' ? 'manage.cliInstalling' : 'manage.cliConfirm')}</Button>
      </div>
    </div> : plan?.kind === 'manual' ? <p className={css.note} role="status">{t(`manage.cliManual.${plan.reason}`)}</p> : null}
    {result === undefined || outcome === undefined ? null : <p className={css.result} data-tone={outcome === 'error' ? 'error' : undefined}
      role={outcome === 'done' ? 'status' : 'alert'}>
      <span className={css.resultMark}><StateDot state={outcome} /></span>
      <span>
        {'version' in result && result.version !== undefined ? <><code className={rows.mono}>{result.version}</code> · </> : null}
        {t(`manage.cliResult.${result.status}`)}
      </span>
    </p>}
  </div>
}
