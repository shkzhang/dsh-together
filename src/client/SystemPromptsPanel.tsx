/** Shared instructions and independent per-Harness additions, written as they are typed. */
import { useEffect, useId, useRef, useState } from 'react'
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
  const shared = scope === 'shared'
  const text = value.text ?? (shared ? DEFAULT_SYSTEM_PROMPT : '')
  const [draft, setDraft] = useState(text)
  // Texts this editor produced since its last confirmed one. Confirming one of
  // them while newer typing is queued must not roll the draft back.
  const typed = useRef(new Set<string>())
  const draftRef = useRef(draft)
  draftRef.current = draft
  const disabled = model.loading || model.error === 'load'
  // Text this editor did not produce (for example a write from another window)
  // replaces the draft.
  useEffect(() => {
    if (typed.current.has(text)) {
      if (text === draftRef.current) typed.current.clear()
      return
    }
    typed.current.clear()
    setDraft(text)
  }, [text])
  const edit = (next: string): void => {
    typed.current.add(next)
    setDraft(next)
  }
  const title = shared ? t('manage.systemPrompt.title') : t(`harness.${scope}`)
  const persist = (patch: PromptAppend, soon: boolean): void => {
    const body = shared ? { systemPromptAppend: patch } : { harnessSystemPrompts: { [scope]: patch } }
    if (soon) model.saveSoon(body)
    else model.save(body)
  }
  const resetTo = shared ? DEFAULT_SYSTEM_PROMPT : ''
  return <div className={css.rows}>
    <div className={css.row}>
      <div className={css.rowText}>
        <span className={css.rowTitle}>{title}</span>
      </div>
      <Switch checked={value.enabled !== false} disabled={disabled}
        label={`${t('manage.systemPrompt.enabled')} · ${title}`}
        onChange={enabled => { persist({ enabled }, false) }} />
    </div>
    <div className={css.field}>
      <textarea id={id} className={css.textarea} rows={shared ? 10 : 6}
        aria-label={title} value={draft} disabled={disabled}
        placeholder={shared ? t('manage.systemPrompt.placeholder') : t('prompts.harnessPlaceholder')}
        onChange={event => {
          const next = event.target.value
          edit(next)
          persist({ text: next }, true)
        }}
        onBlur={() => { model.flush() }} />
    </div>
    <div className={css.actions}>
      <button type="button" className={css.textButton} disabled={disabled || draft === resetTo}
        onClick={() => { edit(resetTo); persist({ text: resetTo }, false) }}>
        {shared ? t('prompts.restoreDefault') : t('prompts.clear')}
      </button>
    </div>
  </div>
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
    model.flush()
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
            onClick={() => { model.flush(); setScope(item.value) }}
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
