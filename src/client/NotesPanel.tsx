/**
 * Sidebar panel for the federated-harness notes at both scopes. Entries are the
 * `## ` sections of each notes file and render as a searchable, collapsible list
 * with per-entry edit and delete; a polling refresh keeps the list current while
 * the model's notes tools write to the same files.
 *
 * @module dsh-federated-harness/client/NotesPanel
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  IconChevronRightOutlineRegular, IconEditOutlineRegular, IconPlusOutlineRegular, IconRefreshOutlineRegular,
  IconSearchOutlineRegular, IconTrashOutlineRegular, SegmentedTabs,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { notesEntries, notesStamp, serializeNotes, type NotesEntry } from '../notes-entries.ts'
import { zh, type FederatedHarnessKey } from './locales.ts'
import css from './NotesPanel.module.css'
import { sessionCwdOf } from './sessionCwd.ts'

type Translate = (key: FederatedHarnessKey) => string

interface NotesPanelOwnProps {
  readonly sessionId?: string
  /** Bound locale; the keyed sidebar tab slot does not inject one. */
  readonly t?: Translate
}

type NotesPanelProps = Partial<{ tab?: { navigation?: { params?: unknown } } }> & NotesPanelOwnProps

type Scope = 'session' | 'project'

interface NotesState {
  readonly entries: readonly NotesEntry[]
  readonly raw: string
  readonly updatedAt: string | null
  readonly loaded: boolean
  readonly error: string | null
  /** Server-side hint for an empty scope (for example an unresolved workspace). */
  readonly note: string | null
}

const EMPTY: NotesState = { entries: [], raw: '', updatedAt: null, loaded: false, error: null, note: null }
const POLL_MS = 3_000
const CONFIRM_MS = 3_000
const STAMP = /^(\d{4}-\d{2}-\d{2})(?: (\d{2}:\d{2}))?(?: · (.*))?$/u

function notesRoute(sessionId: string, scope: Scope, cwd?: string): string {
  const params: Record<string, string> = { sessionId, scope }
  // The Host cannot see which project the user is looking at; this panel can,
  // so every project-scope request names the workspace outright.
  if (cwd !== undefined && cwd !== '') params.cwd = cwd
  return `/api/federated-harness/notes?${new URLSearchParams(params).toString()}`
}

function origin(): string {
  // The desktop's dsh-app:// protocol handler proxies /api/ paths to the
  // host's HTTP server; dsh.internal only resolves inside the Electron
  // carrier's network layer (not from renderer fetch), and hardcoding
  // 127.0.0.1 breaks when the port changes on restart.
  return globalThis.location?.origin ?? 'http://127.0.0.1'
}

/** Display parts of a `## ` heading: an optional UTC stamp and the title after ` · `. */
interface HeadingParts {
  readonly title: string
  /** Local-time label, when the heading starts with a notes stamp. */
  readonly when?: string
  /** The stamp exactly as written. */
  readonly stamp?: string
}

function headingParts(heading: string, lang: string): HeadingParts {
  const match = STAMP.exec(heading)
  if (match === null) return { title: heading }
  const [, day, time, rest] = match
  const stamp = time === undefined ? day! : `${day!} ${time}`
  // Appenders write UTC minutes; a date-only stamp has no time zone to convert.
  const when = time === undefined
    ? new Intl.DateTimeFormat(lang, { month: '2-digit', day: '2-digit', timeZone: 'UTC' }).format(new Date(`${day!}T00:00:00Z`))
    : new Intl.DateTimeFormat(lang, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
      .format(new Date(`${day!}T${time}:00Z`))
  // Some writers put their own stamp at the start of the title; the row already shows one.
  const title = (rest ?? '').replace(/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})? · /u, '')
  return { title, when, stamp }
}

function joinHeading(parts: HeadingParts, title: string): string {
  if (parts.stamp === undefined) return title
  return title === '' ? parts.stamp : `${parts.stamp} · ${title}`
}

function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/gu, (whole, name: string) => values[name] ?? whole)
}

/** Inline `code` spans; the rest of the Markdown stays literal. */
function richText(text: string): ReactNode[] {
  return text.split(/(`[^`\n]+`)/u).map((part, index) =>
    part.length > 2 && part.startsWith('`') && part.endsWith('`') ? <code key={index}>{part.slice(1, -1)}</code> : part)
}

/** First body line, without Markdown list or quote markers, for an entry with no title. */
function firstLine(body: string): string {
  return body.split('\n').map(line => line.replace(/^\s*(?:[-*>]|\d+\.)\s+/u, '').replaceAll('`', '').trim()).find(line => line !== '') ?? ''
}

/** Preamble: the text before the first `## `; its leading `# ` line is its title. */
function preambleParts(body: string): { title: string | undefined; body: string } {
  const [first, ...rest] = body.split('\n')
  const match = /^# (.+)$/u.exec(first?.trim() ?? '')
  return match === null ? { title: undefined, body } : { title: match[1]!.trim(), body: rest.join('\n').trim() }
}

/**
 * @param props - Session seat, bound locale, and sidebar tab metadata.
 * @returns The notes list for the active scope.
 */
export function NotesPanel(props: NotesPanelProps) {
  const { sessionId: sid, t: bound } = props
  const t = useCallback<Translate>(key => bound?.(key) ?? zh[key], [bound])
  const lang = t('insight.language') === 'en' ? 'en' : 'zh'
  const sessionId = sid ?? ''
  const [scope, setScope] = useState<Scope>('session')
  const [states, setStates] = useState<Record<Scope, NotesState>>({ session: EMPTY, project: EMPTY })
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [editing, setEditing] = useState<{ key: string; title: string; body: string } | null>(null)
  const [adding, setAdding] = useState<{ title: string; body: string } | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const current = states[scope]
  const loadedFor = useRef('')
  const confirmTimer = useRef<number>()
  const domId = useId()

  const update = (target: Scope, patch: Partial<NotesState>) =>
    setStates(previous => ({ ...previous, [target]: { ...previous[target], ...patch } }))

  const load = useCallback(async (target: Scope, silent = false) => {
    if (sessionId === '') return
    try {
      const cwd = target === 'project' ? sessionCwdOf(sessionId) : undefined
      const response = await fetch(new URL(notesRoute(sessionId, target, cwd), origin()), {
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const body = await response.json() as { content: string; updatedAt: string | null; note?: string }
      setStates(previous => previous[target].raw === body.content && previous[target].loaded
        && previous[target].error === null && previous[target].updatedAt === body.updatedAt ? previous : {
        ...previous,
        [target]: { entries: notesEntries(body.content), raw: body.content, updatedAt: body.updatedAt,
          loaded: true, error: null, note: body.note ?? null },
      })
    } catch (error: unknown) {
      // Polling keeps the last good list; only a user-visible load reports the failure.
      if (!silent) update(target, { loaded: true, error: error instanceof Error ? error.message : String(error) })
    }
  }, [sessionId])

  useEffect(() => {
    if (loadedFor.current === sessionId || sessionId === '') return
    loadedFor.current = sessionId
    void load('session')
    void load('project')
  }, [load, sessionId])

  // Poll the active scope so model-side notes tool calls reflect here. The
  // session list can learn the workspace after the first render, so a changed
  // cwd also refreshes the project scope while the session tab is showing.
  const projectCwd = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (sessionId === '') return
    const timer = setInterval(() => {
      void load(scope, true)
      const cwd = sessionCwdOf(sessionId)
      if (cwd !== projectCwd.current) {
        projectCwd.current = cwd
        if (scope !== 'project') void load('project', true)
      }
    }, POLL_MS)
    return () => { clearInterval(timer) }
  }, [load, scope, sessionId])

  useEffect(() => () => { window.clearTimeout(confirmTimer.current) }, [])

  const save = async (entries: readonly NotesEntry[]): Promise<boolean> => {
    const target = scope
    setSaving(true)
    try {
      const cwd = target === 'project' ? sessionCwdOf(sessionId) : undefined
      const response = await fetch(new URL(notesRoute(sessionId, target, cwd), origin()), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: serializeNotes(entries), expectedUpdatedAt: states[target].updatedAt }),
      })
      if (!response.ok) {
        const body = await response.json().catch(() => ({ error: `HTTP ${String(response.status)}` })) as { error?: unknown; code?: unknown }
        if (body.code === 'notes-conflict') {
          // Show the newer notes; open editors keep the person's text for another save.
          await load(target)
          throw new Error(t('notes.conflict'))
        }
        throw new Error(String(body.error ?? response.statusText))
      }
      await load(target)
      return true
    } catch (error: unknown) {
      update(target, { error: error instanceof Error ? error.message : String(error) })
      return false
    } finally {
      setSaving(false)
    }
  }

  const switchScope = (next: Scope): void => {
    setScope(next)
    setExpanded(new Set())
    setEditing(null)
    setAdding(null)
    setConfirming(null)
    void load(next)
  }

  const refresh = async (): Promise<void> => {
    setRefreshing(true)
    try {
      await load(scope)
    } finally {
      setRefreshing(false)
    }
  }

  // Keys stay stable while polling appends entries: heading plus its occurrence number.
  const rows = useMemo(() => {
    const seen = new Map<string, number>()
    return current.entries.map((entry, index) => {
      const occurrence = seen.get(entry.heading) ?? 0
      seen.set(entry.heading, occurrence + 1)
      const preamble = entry.heading === ''
      const intro = preamble ? preambleParts(entry.body) : undefined
      const parts = preamble ? { title: intro!.title ?? t('notes.overview') } : headingParts(entry.heading, lang)
      return { entry, index, key: `${entry.heading}\u0000${String(occurrence)}`, parts, preamble,
        body: intro?.body ?? entry.body }
    })
  }, [current.entries, lang, t])
  const needle = query.trim().toLowerCase()
  const visible = needle === '' ? rows
    : rows.filter(row => row.entry.heading.toLowerCase().includes(needle) || row.entry.body.toLowerCase().includes(needle))

  const toggle = (key: string): void => {
    setExpanded(previous => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const commitEdit = async (): Promise<void> => {
    if (editing === null) return
    const row = rows.find(candidate => candidate.key === editing.key)
    if (row === undefined) {
      update(scope, { error: t('notes.conflict') })
      return
    }
    const title = editing.title.trim()
    // An unnamed preamble shows a placeholder title; keeping it unchanged writes no `# ` line.
    const intro = row.preamble && title !== '' && !(preambleParts(row.entry.body).title === undefined
      && title === t('notes.overview')) ? `# ${title}` : ''
    const entry = row.preamble
      ? { heading: '', body: [intro, editing.body.trim()].filter(part => part !== '').join('\n\n') }
      // A section needs a heading, or it would merge into the preamble on the next read.
      : { heading: joinHeading(row.parts, title) || row.entry.heading, body: editing.body.trim() }
    if (await save(current.entries.map((item, index) => index === row.index ? entry : item))) setEditing(null)
  }

  const remove = async (key: string): Promise<void> => {
    const row = rows.find(candidate => candidate.key === key)
    if (row === undefined) return
    if (confirming !== key) {
      setConfirming(key)
      window.clearTimeout(confirmTimer.current)
      confirmTimer.current = window.setTimeout(() => { setConfirming(null) }, CONFIRM_MS)
      return
    }
    setConfirming(null)
    await save(current.entries.filter((_, i) => i !== row.index))
  }

  const commitAdd = async (): Promise<void> => {
    if (adding === null || adding.body.trim() === '') return
    const title = adding.title.trim()
    const heading = `${notesStamp()}${title === '' ? '' : ` · ${title}`}`
    if (await save([...current.entries, { heading, body: adding.body.trim() }])) {
      setAdding(null)
      setExpanded(previous => new Set([...previous, `${heading}\u00000`]))
    }
  }

  const updated = current.updatedAt === null ? undefined
    : new Intl.DateTimeFormat(lang, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
      .format(new Date(current.updatedAt))
  const editor = (value: { title: string; body: string }, change: (value: { title: string; body: string }) => void,
    submit: () => void, cancel: () => void) => (
    <div className={css.editor}>
      <input className={css.input} value={value.title} placeholder={t('notes.headingPlaceholder')}
        onChange={event => { change({ ...value, title: event.target.value }) }} />
      <textarea className={css.textarea} value={value.body} placeholder={t('notes.entryPlaceholder')}
        rows={Math.min(14, Math.max(4, value.body.split('\n').length + 1))} autoFocus
        onChange={event => { change({ ...value, body: event.target.value }) }}
        onKeyDown={event => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submit()
          if (event.key === 'Escape') cancel()
        }} />
      <div className={css.editorActions}>
        <button type="button" className={css.button} onClick={cancel}>{t('notes.cancel')}</button>
        <button type="button" className={css.primary} disabled={saving} onClick={submit}>
          {saving ? t('notes.saving') : t('notes.save')}
        </button>
      </div>
    </div>
  )

  return (
    <div className={css.panel}>
      <div className={css.top}>
        <SegmentedTabs className={css.tabs} label={t('notes.title')} value={scope} onChange={switchScope}
          items={[
            { value: 'session', label: t('notes.sessionTab'), id: `${domId}-session`, panelId: `${domId}-panel` },
            { value: 'project', label: t('notes.projectTab'), id: `${domId}-project`, panelId: `${domId}-panel` },
          ]} />
        <p className={css.hint}>{t(scope === 'session' ? 'notes.sessionHint' : 'notes.projectHint')}</p>
        <div className={css.toolbar}>
          <label className={css.search}>
            <IconSearchOutlineRegular size={14} />
            <input type="search" value={query} placeholder={t('notes.search')} aria-label={t('notes.search')}
              onChange={event => { setQuery(event.target.value) }} />
          </label>
          <button type="button" className={css.iconButton} aria-label={t('notes.refresh')} title={t('notes.refresh')}
            data-spinning={refreshing || undefined} disabled={refreshing} onClick={() => { void refresh() }}>
            <IconRefreshOutlineRegular size={15} />
          </button>
          <button type="button" className={css.iconButton} aria-label={t('notes.add')} title={t('notes.add')}
            disabled={adding !== null} onClick={() => { setAdding({ title: '', body: '' }); setEditing(null) }}>
            <IconPlusOutlineRegular size={15} />
          </button>
        </div>
        {current.loaded && <div className={css.meta}>
          <span>{fill(t('notes.count'), { count: String(rows.length) })}</span>
          {updated !== undefined && <span>{fill(t('notes.updated'), { time: updated })}</span>}
        </div>}
      </div>
      {current.error !== null && <div className={css.error} role="status">{current.error}</div>}
      <div className={css.list} id={`${domId}-panel`} role="tabpanel" aria-labelledby={`${domId}-${scope}`}>
        {adding !== null && <div className={css.entry} data-open>
          {editor(adding, setAdding, () => { void commitAdd() }, () => { setAdding(null) })}
        </div>}
        {!current.loaded
          ? <div className={css.empty}>{t('notes.loading')}</div>
          : visible.length === 0 && adding === null
            ? <div className={css.empty}>{needle === '' ? current.note !== null ? t('notes.noWorkspace') : t('notes.empty') : t('notes.noMatch')}</div>
            : visible.map(row => {
              const open = expanded.has(row.key) || needle !== '' && visible.length <= 3
              const title = row.parts.title || firstLine(row.body) || t('notes.untitled')
              return (
                <div key={row.key} className={css.entry} data-open={open || undefined} data-preamble={row.preamble || undefined}>
                  <button type="button" className={css.entryHead} aria-expanded={open} onClick={() => { toggle(row.key) }}>
                    <IconChevronRightOutlineRegular size={12} className={css.chevron} />
                    <span className={css.entryTitle} title={title}>{title}</span>
                    {'when' in row.parts && row.parts.when !== undefined
                      && <time className={css.when} title={`${row.parts.stamp!} UTC`}>{row.parts.when}</time>}
                  </button>
                  {open && (editing?.key === row.key
                    ? editor(editing, value => { setEditing({ ...editing, ...value }) }, () => { void commitEdit() },
                      () => { setEditing(null) })
                    : <div className={css.entryBody}>
                      <div className={css.text}>{richText(row.body)}</div>
                      <div className={css.entryActions}>
                        <button type="button" className={css.ghost} disabled={saving}
                          onClick={() => { setEditing({ key: row.key, title: row.parts.title, body: row.body }); setAdding(null) }}>
                          <IconEditOutlineRegular size={13} />{t('notes.edit')}
                        </button>
                        <button type="button" className={css.ghost} data-danger data-confirming={confirming === row.key || undefined}
                          disabled={saving} onClick={() => { void remove(row.key) }}>
                          <IconTrashOutlineRegular size={13} />{t(confirming === row.key ? 'notes.deleteConfirm' : 'notes.delete')}
                        </button>
                      </div>
                    </div>)}
                </div>
              )
            })}
      </div>
    </div>
  )
}
