/**
 * Sidebar panel for the federated-harness notes at both scopes. Entries are
 * parsed from the `## timestamp · heading` sections and rendered as
 * expandable cards with per-entry edit and delete; a polling refresh keeps
 * the list current while the model's notes tools write to the same files.
 *
 * @module dsh-federated-harness/client/NotesPanel
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import css from './NotesPanel.module.css'
import { sessionCwdOf } from './sessionCwd.ts'

interface NotesPanelOwnProps {
  readonly sessionId?: string
  readonly t?: (key: string) => string
}

type NotesPanelProps = Partial<{ tab?: { navigation?: { params?: unknown } } }> & NotesPanelOwnProps

type Scope = 'session' | 'project'

interface NoteEntry {
  readonly heading: string
  readonly stamp: string
  readonly body: string
}

interface NotesState {
  readonly entries: readonly NoteEntry[]
  readonly raw: string
  readonly updatedAt: string | null
  readonly loading: boolean
  readonly error: string | null
  /** Server-side hint for an empty scope (for example an unresolved workspace). */
  readonly note: string | null
}

const EMPTY: NotesState = { entries: [], raw: '', updatedAt: null, loading: false, error: null, note: null }
const POLL_MS = 3_000

const LABELS: Record<string, string> = {
  'notes.sessionTab': '对话笔记',
  'notes.projectTab': '项目笔记',
  'notes.loading': '正在加载…',
  'notes.empty': '暂无笔记',
  'notes.updated': '更新于',
  'notes.save': '保存',
  'notes.saving': '保存中…',
  'notes.delete': '删除',
  'notes.edit': '编辑',
  'notes.cancel': '取消',
  'notes.addEntry': '＋ 添加条目',
  'notes.deleteConfirm': '删除这条笔记？',
  'notes.entryPlaceholder': '条目内容…',
  'notes.headingPlaceholder': '标题（可选）',
}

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

/** Parse `## stamp · heading` sections into entries; preamble text is kept on the first entry. */
function parseEntries(raw: string): NoteEntry[] {
  const lines = raw.split('\n')
  const entries: NoteEntry[] = []
  let current: { heading: string; stamp: string; body: string[] } | undefined
  let preamble: string[] = []
  for (const line of lines) {
    const match = /^## (.+)$/u.exec(line.trim())
    if (match !== null) {
      if (current !== undefined) entries.push({ ...current, body: current.body.join('\n').trim() })
      const [stamp, ...headingParts] = match[1]!.split(' · ')
      current = { stamp: (stamp ?? '').trim(), heading: headingParts.join(' · ').trim(), body: [] }
    } else if (current !== undefined) {
      current.body.push(line)
    } else {
      preamble.push(line)
    }
  }
  if (current !== undefined) entries.push({ ...current, body: current.body.join('\n').trim() })
  const pre = preamble.join('\n').trim()
  if (pre !== '' && entries.length > 0) entries[0] = { ...entries[0]!, body: `${pre}\n\n${entries[0]!.body}` }
  else if (pre !== '') entries.push({ heading: '', stamp: '', body: pre })
  return entries
}

/** Serialise entries back to the `## stamp · heading` markdown format. */
function serializeEntries(entries: readonly NoteEntry[]): string {
  return entries.map(entry => {
    const header = entry.stamp === '' && entry.heading === '' ? '## 未标注' : `## ${entry.stamp}${entry.heading === '' ? '' : ` · ${entry.heading}`}`
    return entry.body.trim() === '' ? header : `${header}\n\n${entry.body.trim()}`
  }).join('\n\n') + '\n'
}

export function NotesPanel(props: NotesPanelProps) {
  const { sessionId: sid } = props
  // The locale seat does not inject t into keyed sidebar tabs (the registration
  // locale field is a declaration hint, not a prop source), so the panel uses
  // its own Chinese labels directly — the app's UI language follows the same
  // convention for sidebar content the user manages by hand.
  const t = useCallback((key: string) => LABELS[key] ?? key, [])
  const sessionId = sid ?? ''
  const [scope, setScope] = useState<Scope>('session')
  const [session, setSession] = useState<NotesState>(EMPTY)
  const [project, setProject] = useState<NotesState>(EMPTY)
  const [expanded, setExpanded] = useState<Set<number>>(new Set())
  const [editingIndex, setEditingIndex] = useState<number | null>(null)
  const [editText, setEditText] = useState('')
  const [editHeading, setEditHeading] = useState('')
  const [adding, setAdding] = useState(false)
  const [newText, setNewText] = useState('')
  const [newHeading, setNewHeading] = useState('')
  const current = scope === 'session' ? session : project
  const loadedFor = useRef('')

  const load = useCallback(async (target: Scope, silent = false) => {
    if (sessionId === '') return
    const setter = target === 'session' ? setSession : setProject
    if (!silent) setter(prev => ({ ...prev, loading: true, error: null }))
    try {
      const cwd = target === 'project' ? sessionCwdOf(sessionId) : undefined
      const response = await fetch(new URL(notesRoute(sessionId, target, cwd), origin()), {
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const body = await response.json() as { content: string; updatedAt: string | null; note?: string }
      setter({
        entries: parseEntries(body.content),
        raw: body.content,
        updatedAt: body.updatedAt,
        loading: false,
        error: null,
        note: body.note ?? null,
      })
    } catch (error: unknown) {
      if (!silent) setter(prev => ({ ...prev, loading: false, error: error instanceof Error ? error.message : String(error) }))
    }
  }, [sessionId])

  useEffect(() => {
    const key = sessionId
    if (loadedFor.current === key || sessionId === '') return
    loadedFor.current = key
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

  const save = useCallback(async (content: string) => {
    const setter = scope === 'session' ? setSession : setProject
    try {
      const cwd = scope === 'project' ? sessionCwdOf(sessionId) : undefined
      const response = await fetch(new URL(notesRoute(sessionId, scope, cwd), origin()), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content }),
      })
      if (!response.ok) {
        const body = await response.json().catch(() => ({ error: `HTTP ${String(response.status)}` }))
        throw new Error(String(body.error ?? response.statusText))
      }
      void load(scope)
    } catch (error: unknown) {
      setter(prev => ({ ...prev, error: error instanceof Error ? error.message : String(error) }))
    }
  }, [scope, sessionId, load])

  const toggleExpand = (index: number): void => {
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  const startEdit = (index: number): void => {
    const entry = current.entries[index]
    if (entry === undefined) return
    setEditingIndex(index)
    setEditText(entry.body)
    setEditHeading(entry.heading)
  }

  const commitEdit = (): void => {
    if (editingIndex === null) return
    const updated = current.entries.map((entry, i) =>
      i === editingIndex ? { ...entry, heading: editHeading.trim(), body: editText.trim() } : entry)
    void save(serializeEntries(updated))
    setEditingIndex(null)
  }

  const deleteEntry = (index: number): void => {
    if (!globalThis.confirm(LABELS['notes.deleteConfirm']!)) return
    const updated = current.entries.filter((_, i) => i !== index)
    void save(serializeEntries(updated))
    setExpanded(prev => { const next = new Set(prev); next.delete(index); return next })
  }

  const addEntry = (): void => {
    if (newText.trim() === '') return
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16)
    const entry: NoteEntry = { stamp, heading: newHeading.trim(), body: newText.trim() }
    void save(`${current.raw.trim() === '' ? '' : `${current.raw.trimEnd()}\n\n`}${serializeEntries([entry])}`)
    setAdding(false); setNewText(''); setNewHeading('')
  }

  return (
    <div className={css.panel}>
      <div className={css.tabs}>
        <button type="button" className={scope === 'session' ? css.tabActive : css.tab}
          onClick={() => { setScope('session'); setExpanded(new Set()); setEditingIndex(null); void load('session') }}>
          {t('notes.sessionTab')}
        </button>
        <button type="button" className={scope === 'project' ? css.tabActive : css.tab}
          onClick={() => { setScope('project'); setExpanded(new Set()); setEditingIndex(null); void load('project') }}>
          {t('notes.projectTab')}
        </button>
      </div>
      {current.error !== null ? <div className={css.error}>{current.error}</div> : null}
      {current.loading ? <div className={css.hint}>{t('notes.loading')}</div> : (
        <div className={css.entryList}>
          {current.entries.length === 0 && !adding
            ? <div className={css.hint}>{current.note ?? t('notes.empty')}</div>
            : null}
          {current.entries.map((entry, index) => (
            <div key={index} className={css.entryCard} data-expanded={expanded.has(index) || undefined}>
              <button type="button" className={css.entryHeader} onClick={() => { toggleExpand(index) }}>
                <span className={css.entryHeading}>{entry.heading === '' ? entry.stamp : entry.heading}</span>
                <span className={css.entryStamp}>{entry.stamp}</span>
              </button>
              {expanded.has(index) ? (
                editingIndex === index ? (
                  <div className={css.entryEdit}>
                    <input className={css.headingInput} value={editHeading} placeholder={LABELS['notes.headingPlaceholder']}
                      onChange={e => { setEditHeading(e.target.value) }} />
                    <textarea className={css.entryTextarea} value={editText} rows={Math.min(12, Math.max(3, editText.split('\n').length))}
                      onChange={e => { setEditText(e.target.value) }} />
                    <div className={css.entryActions}>
                      <button type="button" className={css.actionSave} onClick={commitEdit}>{t('notes.save')}</button>
                      <button type="button" className={css.actionCancel} onClick={() => { setEditingIndex(null) }}>{t('notes.cancel')}</button>
                    </div>
                  </div>
                ) : (
                  <div className={css.entryBody}>
                    <pre className={css.entryPre}>{entry.body}</pre>
                    <div className={css.entryActions}>
                      <button type="button" className={css.actionEdit} onClick={() => { startEdit(index) }}>{t('notes.edit')}</button>
                      <button type="button" className={css.actionDelete} onClick={() => { deleteEntry(index) }}>{t('notes.delete')}</button>
                    </div>
                  </div>
                )
              ) : null}
            </div>
          ))}
          {adding ? (
            <div className={css.entryCard}>
              <div className={css.entryEdit}>
                <input className={css.headingInput} value={newHeading} placeholder={LABELS['notes.headingPlaceholder']}
                  onChange={e => { setNewHeading(e.target.value) }} />
                <textarea className={css.entryTextarea} value={newText} rows={4} placeholder={LABELS['notes.entryPlaceholder']}
                  onChange={e => { setNewText(e.target.value) }} />
                <div className={css.entryActions}>
                  <button type="button" className={css.actionSave} onClick={addEntry}>{t('notes.save')}</button>
                  <button type="button" className={css.actionCancel} onClick={() => { setAdding(false) }}>{t('notes.cancel')}</button>
                </div>
              </div>
            </div>
          ) : (
            <button type="button" className={css.addButton} onClick={() => { setAdding(true) }}>
              {t('notes.addEntry')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
