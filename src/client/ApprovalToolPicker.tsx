/** Registry tool selection for exact DSH approval rules. Queries never modify settings. */
import { useEffect, useId, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { IconCloseOutlineRegular, IconPlusOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import ui from './ApprovalEditor.module.css'
import { APPROVAL_TOOL_CATALOG_ROUTE } from '../invocations.ts'
import { toolDisplay } from './toolDisplay.ts'
import css from './SettingsRows.module.css'

type Props = PropsLocale<'federatedHarness'> & {
  rules: string
  onRulesChange: (value: string) => void
  onRulesBlur: () => void
  selected: readonly string[]
  onChange: (ids: readonly string[]) => void
}
interface Entry { name: string; description?: string }

/** Show saved ids even when the registry no longer advertises them. */
export function ApprovalToolPicker({ t, selected, onChange, rules, onRulesChange, onRulesBlur }: Props) {
  const panelId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [catalog, setCatalog] = useState<readonly Entry[]>()
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!open) return
    search.current?.focus()
    const controller = new AbortController()
    setFailed(false)
    setCatalog(undefined)
    void (async () => {
      try {
        const response = await fetch(APPROVAL_TOOL_CATALOG_ROUTE, { signal: controller.signal })
        if (!response.ok) throw new Error(String(response.status))
        const entries = await response.json() as Entry[]
        if (!controller.signal.aborted) setCatalog(entries)
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      }
    })()
    return () => controller.abort()
  }, [open, revision])
  const title = (name: string) => {
    const key = (toolDisplay(name === 'skill' ? 'dsh_skill_read' : name) ?? toolDisplay(`dsh_tool_${name}`))?.title
    return key === undefined ? name : t(key)
  }
  const term = query.trim().toLowerCase()
  const matches = catalog?.filter(({ name, description }) => `${title(name)} ${name} ${description ?? ''}`.toLowerCase().includes(term))
  return <div className={css.field}>
    <div className={ui.header}>
      <label className={css.fieldLabel} htmlFor="federated-auto-allow">{t('autoApprove.allowList')}</label>
      <button ref={trigger} type="button" className={ui.choose} aria-expanded={open} aria-controls={open ? panelId : undefined}
        onClick={() => { setQuery(''); setOpen(!open) }}><IconPlusOutlineRegular size={14} />{t('autoApprove.pickTools')}</button>
    </div>
    <div className={ui.editor} role="group" aria-label={t('autoApprove.allowList')}>
      {selected.length > 0 && <div className={ui.tokens}>{selected.map(name => <span key={name} className={ui.token} title={name}>
        <span className={ui.tokenName}>{title(name)}</span>
        <button type="button" className={ui.remove} aria-label={`${t('autoApprove.removeTool')} ${name}`} title={`${t('autoApprove.removeTool')} ${name}`}
          onClick={() => onChange(selected.filter(id => id !== name))}><IconCloseOutlineRegular size={12} /></button>
      </span>)}</div>}
      <textarea id="federated-auto-allow" className={ui.rules} rows={2} value={rules}
        placeholder={t('autoApprove.rulesPlaceholder')} onChange={event => onRulesChange(event.target.value)} onBlur={onRulesBlur} />
    </div>
    {open && <div id={panelId} className={ui.directory} onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); trigger.current?.focus() }
    }}>
      <span className={css.rowDesc}>{t('autoApprove.exactHint')}</span>
      <input ref={search} type="search" className={`${css.plate} ${css.search}`} value={query} onChange={event => setQuery(event.target.value)}
        aria-label={t('handoff.tools.search')} placeholder={t('handoff.tools.search')} />
      {failed ? <div className={css.actions} role="alert">{t('handoff.tools.catalogError')}
        <button type="button" className={css.textButton} onClick={() => setRevision(value => value + 1)}>{t('settings.retry')}</button>
      </div> : matches === undefined || matches.length === 0 ? <span role="status">{t(matches === undefined ? 'autoApprove.loading' : 'handoff.tools.searchEmpty')}</span>
        : <div className={css.catalog}>{matches.map(({ name, description }) => <div key={name} className={css.row}>
          <span className={css.rowText} title={description}><span className={css.rowTitle}>{title(name)}</span>
            {title(name) !== name && <small className={css.mono}>{name}</small>}</span>
          <button type="button" className={ui.add} disabled={selected.includes(name)} aria-label={`${t('autoApprove.addTool')} ${name}`}
            onClick={() => onChange([...selected, name])}>{t(selected.includes(name) ? 'autoApprove.addedTool' : 'autoApprove.addTool')}</button>
        </div>)}</div>}
    </div>}
  </div>
}
