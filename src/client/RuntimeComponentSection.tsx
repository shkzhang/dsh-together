/**
 * The runtime group of one expanded Harness card. Level one is the detection
 * result with its refresh action; level two is the optional CLI install row;
 * level three is the manual path entry, a quiet disclosure that opens by itself
 * only when a path is saved or detection found nothing usable.
 * @module dsh-federated-harness/client/RuntimeComponentSection
 */
import { useId, useRef, useState, type ReactNode } from 'react'
import { IconRefreshOutlineRegular, StateDot, type StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { HarnessRuntimeDetails } from '../contracts.ts'
import type { FederatedRuntimeStatus } from '../invocations.ts'
import { GLYPH_CHEVRON } from './glyphs.ts'
import { Mark } from './Mark.tsx'
import css from './RuntimeComponent.module.css'
import rows from './SettingsRows.module.css'

type T = PropsLocale<'federatedHarness'>['t']

const RUNTIME_TONE: Record<HarnessRuntimeDetails['status'], StateDotState> = {
  resolved: 'done',
  verified: 'done',
  'probe-failed': 'warning',
  unavailable: 'error',
}

/**
 * Whether the manual path entry should be shown open without a click.
 * @param saved - The path saved in settings, empty when detection is automatic.
 * @param status - The last detection result of the local runtime.
 * @returns True when a saved path exists or detection found no usable runtime.
 */
export function runtimePathNeedsAttention(saved: string, status: HarnessRuntimeDetails['status'] | undefined): boolean {
  return saved !== '' || status === 'unavailable' || status === 'probe-failed'
}

interface SectionProps {
  readonly t: T
  /** Localized Harness name, the prefix of the refresh button's accessible name. */
  readonly harness: string
  readonly status: FederatedRuntimeStatus | undefined
  readonly loading: boolean
  readonly failed: boolean
  /** Whether the Harness runs under native permissions, which the result must disclose. */
  readonly nativePermissions: boolean
  readonly checkDisabled: boolean
  readonly onCheck: () => void
  /** Level-two and level-three rows. */
  readonly children?: ReactNode
}

/**
 * @param props - Localized copy, the detection state, the refresh handler and the rows below the result.
 * @returns The runtime group: title, detection result, refresh and the supplied rows.
 */
export function RuntimeComponentSection({ t, harness, status, loading, failed, nativePermissions, checkDisabled, onCheck, children }: SectionProps) {
  const titleId = useId()
  const facts = status?.runtime
  const tone: StateDotState = loading ? 'ongoing' : failed ? 'error' : facts === undefined ? 'idle' : RUNTIME_TONE[facts.status]
  const headline = failed ? t('manage.runtimeError')
    : facts !== undefined ? t(`manage.runtime.${facts.status}`)
      : loading ? t('manage.runtimeChecking') : undefined
  return <div className={css.section} role="group" aria-labelledby={titleId} aria-busy={loading}>
    <div className={css.head}>
      <h4 className={css.title} id={titleId}>{t('manage.runtimeComponent')}</h4>
      {status?.transport === undefined ? null : <span className={css.transport}>{t(`manage.transport.${status.transport}`)}</span>}
      <button type="button" className={`${rows.textButton} ${css.refresh}`} aria-label={`${harness} ${t('manage.check')}`}
        disabled={checkDisabled} onClick={onCheck}>
        <IconRefreshOutlineRegular size={13} />{t('manage.check')}
      </button>
    </div>
    {headline === undefined && facts?.executable === undefined ? null : <div className={css.statusBox}>
      {headline === undefined ? null : <div className={css.status} data-tone={failed ? 'error' : undefined} role={failed ? 'alert' : 'status'}>
        <span className={css.statusMark}><StateDot state={tone} /></span>
        <span className={css.statusText}>
          {headline}
          {failed || facts === undefined ? null : <span className={css.statusMeta}>
            {facts.source === undefined ? null : <> · {t(`manage.source.${facts.source}`)}</>}
            {facts.version === undefined ? null : <> · <code className={css.versionCode}>{facts.version}</code></>}
          </span>}
        </span>
      </div>}
      {facts?.executable === undefined ? null : <code className={css.path} title={facts.executable}>{facts.executable}</code>}
    </div>}
    {nativePermissions ? <p className={css.sectionNote}>{t('manage.acpPermissions')}</p> : null}
    {children}
  </div>
}

interface EditorProps {
  readonly t: T
  readonly id: string
  readonly label: string
  readonly saved: string
  readonly applied: string
  readonly kind: 'zcode' | 'cursor' | 'cli'
  readonly disabled: boolean
  readonly failed: boolean
  readonly save: (path: string) => void
}

function RuntimePathEditor({ t, id, label, saved, applied, kind, disabled, failed, save }: EditorProps) {
  const picker = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState(saved)
  const [submitted, setSubmitted] = useState(false)
  const macApp = kind === 'zcode' && document.documentElement.dataset.platform === 'darwin'
  const localPaths = macApp ? (window as Window & { __DSH_HOST_PATHS__?: { pathFor(file: File): string } }).__DSH_HOST_PATHS__ : undefined
  const value = draft.trim()
  const invalid = failed && submitted && value !== saved
  const canSave = !disabled && value !== saved
  const submit = () => {
    if (!canSave) return
    setSubmitted(true)
    save(value)
  }
  return <div className={css.pathEditor} id={id}>
    <div className={css.pathControls}>
      <input type="text" className={`${rows.plate} ${css.pathInput}`} value={draft}
        autoComplete="off" spellCheck={false} aria-label={label} aria-describedby={`${id}-hint`}
        placeholder={t('manage.runtimePathAuto')} disabled={disabled} aria-invalid={invalid || undefined}
        onChange={event => { setDraft(event.currentTarget.value); setSubmitted(false) }}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); submit() }
        }} />
      {localPaths !== undefined && <>
        <input ref={picker} type="file" hidden accept=".app,.cjs" onChange={event => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file === undefined) return
          const chosen = localPaths.pathFor(file)
          if (chosen === '') return
          setDraft(chosen)
          setSubmitted(false)
        }} />
        <button type="button" className={rows.textButton} disabled={disabled}
          onClick={() => picker.current?.click()}>{t('manage.runtimePathChooseApp')}</button>
      </>}
      <button type="button" className={rows.textButton} disabled={!canSave} onClick={submit}>{t('manage.runtimePathSave')}</button>
    </div>
    <p id={`${id}-hint`} className={css.note}>{t(macApp ? 'manage.runtimePathAppHint' : kind === 'zcode' ? 'manage.runtimePathCoreHint' : kind === 'cursor' ? 'manage.runtimePathCursorHint' : 'manage.runtimePathCliHint')}</p>
    {invalid ? <p className={css.note} data-tone="error" role="alert">{t('manage.runtimePathError')}</p> : null}
    {saved !== applied ? <p className={css.note} role="status">{t('manage.runtimePathRestart')}</p> : null}
  </div>
}

interface PathEntryProps extends Omit<EditorProps, 'id'> {
  /** True when a saved path or a failed detection makes the entry worth opening. */
  readonly attention: boolean
}

/**
 * @param props - Localized copy, the saved and applied paths, the Harness kind and the save handler.
 * @returns A disclosure row that reveals the manual runtime path editor.
 */
export function RuntimePathEntry({ attention, ...editor }: PathEntryProps) {
  const panelId = useId()
  const [open, setOpen] = useState(false)
  const [revealed, setRevealed] = useState(false)
  if (attention && !revealed) {
    setRevealed(true)
    setOpen(true)
  }
  return <div className={css.subrow}>
    <button type="button" className={css.pathToggle} aria-expanded={open} aria-controls={open ? panelId : undefined}
      onClick={() => { setOpen(!open) }}>
      <Mark svg={GLYPH_CHEVRON} className={css.pathChevron} />{editor.t('manage.runtimePathAdvanced')}
    </button>
    {open ? <RuntimePathEditor key={editor.saved} id={panelId} {...editor} /> : null}
  </div>
}
