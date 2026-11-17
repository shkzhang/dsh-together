/** Shared instructions and independent per-Harness additions with retained drafts. */
import { useId, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { HarnessId } from '../contracts.ts'
import { DEFAULT_SYSTEM_PROMPT, PROMPT_HARNESSES, type PromptAppend } from '../system-prompts.ts'
import { harnessIcon, settingsMarkIcon } from './icons.ts'
import { Mark } from './Mark.tsx'
import type { HarnessSettingsModel } from './settingsState.ts'
import css from './SettingsRows.module.css'

/** One editor scope: the shared addition, or one Harness's own addition. */
type Scope = 'shared' | HarnessId

const SCOPES: readonly Scope[] = ['shared', ...PROMPT_HARNESSES]

/** Stable ids so a scope tab names the panel it opens. */
const SCOPE_CONTROL_ID = 'federated-prompt-scope'

interface Props extends PropsLocale<'federatedHarness'> {
  readonly model: HarnessSettingsModel
}

interface EditorProps extends Props {
  readonly scope: Scope
  readonly value: PromptAppend
}

function PromptEditor({ t, model, scope, value }: EditorProps) {
  const id = useId()
  const [draft, setDraft] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const shared = scope === 'shared'
  const text = value.text ?? (shared ? DEFAULT_SYSTEM_PROMPT : '')
  const dirty = draft !== null && draft !== text
  const disabled = model.loading || model.saving || model.error === 'load'
  const title = shared ? t('manage.systemPrompt.title') : t(`harness.${scope}`)
  const persist = async (patch: PromptAppend): Promise<boolean> => await model.save(shared
    ? { systemPromptAppend: patch }
    : { harnessSystemPrompts: { [scope]: patch } })

  return (
    <div className={css.rows}>
      <div className={css.row}>
        <div className={css.rowText}>
          <span className={css.rowTitle}>{title}</span>
        </div>
        <Switch checked={value.enabled !== false} disabled={disabled}
          label={`${t('manage.systemPrompt.enabled')} · ${title}`}
          onChange={enabled => { void persist({ enabled }) }} />
      </div>
      <div className={`${css.row} ${css.rowBlock}`}>
        <textarea id={id} className={css.textarea} rows={shared ? 8 : 5}
          aria-label={title} value={draft ?? text} disabled={disabled}
          placeholder={shared ? t('manage.systemPrompt.placeholder') : t('prompts.harnessPlaceholder')}
          onChange={event => { setDraft(event.target.value); setSaved(false) }} />
        <div className={css.actions}>
          <button type="button" className={css.save} disabled={disabled || !dirty}
            onClick={() => {
              void persist({ text: draft ?? text }).then(ok => {
                if (ok) { setDraft(null); setSaved(true) }
              })
            }}>{t('manage.systemPrompt.save')}</button>
          <button type="button" className={css.textButton} disabled={disabled}
            onClick={() => { setDraft(shared ? DEFAULT_SYSTEM_PROMPT : ''); setSaved(false) }}>
            {shared ? t('prompts.restoreDefault') : t('prompts.clear')}
          </button>
          <span className={css.status} role="status">
            {dirty ? t('autoApprove.unsaved') : saved ? t('manage.systemPrompt.saved') : ''}
          </span>
        </div>
      </div>
    </div>
  )
}

/**
 * Edit shared and Harness-specific instructions without replacing native prompts.
 * @param props Locale and confirmed settings.
 * @returns One scope tab strip and the selected scope's editor.
 */
export function SystemPromptsPanel({ t, model }: Props) {
  const [scope, setScope] = useState<Scope>('shared')
  const tabs = SCOPES.map(value => ({
    value,
    label: value === 'shared' ? t('prompts.scope.shared') : t(`harness.${value}`),
    mark: value === 'shared' ? settingsMarkIcon() : harnessIcon(value),
  }))
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let next: number
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    else return
    event.preventDefault()
    const target = tabs[next]
    if (target === undefined) return
    setScope(target.value)
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]').item(next).focus()
  }
  return (
    <div className={css.rows} aria-label={t('settings.tab.prompts')}>
      <div className={css.scopeTabs} role="tablist" aria-label={t('prompts.scope.label')}>
        {tabs.map((item, index) => (
          <button key={item.value} type="button" role="tab"
            id={`${SCOPE_CONTROL_ID}-${item.value}-tab`}
            aria-selected={scope === item.value}
            aria-controls={`${SCOPE_CONTROL_ID}-${item.value}-panel`}
            tabIndex={scope === item.value ? 0 : -1}
            className={css.scopeTab}
            onClick={() => { setScope(item.value) }}
            onKeyDown={event => { move(event, index) }}>
            <Mark svg={item.mark} className={css.scopeMark} />
            {item.label}
          </button>
        ))}
      </div>
      {SCOPES.map(value => (
        <div key={value} role="tabpanel" id={`${SCOPE_CONTROL_ID}-${value}-panel`}
          aria-labelledby={`${SCOPE_CONTROL_ID}-${value}-tab`} hidden={scope !== value}>
          <PromptEditor t={t} model={model} scope={value}
            value={value === 'shared'
              ? model.settings.systemPromptAppend ?? {}
              : model.settings.harnessSystemPrompts?.[value] ?? {}} />
        </div>
      ))}
    </div>
  )
}
