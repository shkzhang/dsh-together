/**
 * Sidebar panel for viewing and editing the federated-harness notes at both
 * scopes: the session-level notes this conversation owns, and the project-level
 * notes every conversation in the workspace shares. The panel fetches and
 * saves through the host's notes API routes; edits are local until saved.
 *
 * The component is defensive about its slot props (`t`, `tab`, `sessionId`
 * may each be absent during the sidebar's first render or after a hot
 * reload), so it never throws during render — the worst case is default
 * labels and an empty editor.
 *
 * @module dsh-federated-harness/client/NotesPanel
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import css from './NotesPanel.module.css'

interface NotesPanelOwnProps {
  readonly sessionId?: string
  readonly t?: (key: string) => string
}

type NotesPanelProps = Partial<SidebarRightTabInfo> & NotesPanelOwnProps

type Scope = 'session' | 'project'

interface NotesState {
  readonly content: string
  readonly updatedAt: string | null
  readonly loading: boolean
  readonly saving: boolean
  readonly error: string | null
}

const EMPTY: NotesState = { content: '', updatedAt: null, loading: false, saving: false, error: null }

/** Default labels for when the locale seat has not injected `t`. */
const LABELS: Record<string, string> = {
  'notes.sessionTab': '对话笔记',
  'notes.projectTab': '项目笔记',
  'notes.loading': '正在加载…',
  'notes.empty': '（空）',
  'notes.updated': '更新于',
  'notes.save': '保存',
  'notes.saving': '保存中…',
  'notes.sessionPlaceholder': '本会话的共享笔记',
  'notes.projectPlaceholder': '项目级笔记（同工作区共享）',
}

function notesRoute(sessionId: string, scope: Scope, cwd: string): string {
  const params = new URLSearchParams({ sessionId, scope })
  if (scope === 'project' && cwd !== '') params.set('cwd', cwd)
  return `/api/federated-harness/notes?${params.toString()}`
}

function origin(): string {
  const value = globalThis.location?.origin
  return value !== undefined && value !== '' && value !== 'null' ? value : 'http://dsh.internal'
}

export function NotesPanel(props: NotesPanelProps) {
  const { tab, sessionId: sid, t: translate } = props
  const t = useCallback(
    (key: string) => translate?.(key) ?? LABELS[key] ?? key,
    [translate],
  )
  const sessionId = sid ?? ''
  const [scope, setScope] = useState<Scope>('session')
  const [session, setSession] = useState<NotesState>(EMPTY)
  const [project, setProject] = useState<NotesState>(EMPTY)
  const cwd = typeof tab?.navigation?.params === 'object' && tab.navigation.params !== null
    ? String((tab.navigation.params as { cwd?: unknown }).cwd ?? '')
    : ''
  const current = scope === 'session' ? session : project
  const loadedFor = useRef('')

  const load = useCallback(async (target: Scope) => {
    if (sessionId === '') return
    const setter = target === 'session' ? setSession : setProject
    setter(prev => ({ ...prev, loading: true, error: null }))
    try {
      const response = await fetch(new URL(notesRoute(sessionId, target, cwd), origin()), {
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const body = await response.json() as { content: string; updatedAt: string | null }
      setter({ content: body.content, updatedAt: body.updatedAt, loading: false, saving: false, error: null })
    } catch (error: unknown) {
      setter(prev => ({ ...prev, loading: false, error: error instanceof Error ? error.message : String(error) }))
    }
  }, [sessionId, cwd])

  useEffect(() => {
    const key = `${sessionId}:${cwd}`
    if (loadedFor.current === key || sessionId === '') return
    loadedFor.current = key
    void load('session')
    void load('project')
  }, [load, sessionId, cwd])

  const save = useCallback(async () => {
    if (sessionId === '') return
    const setter = scope === 'session' ? setSession : setProject
    setter(prev => ({ ...prev, saving: true, error: null }))
    try {
      const response = await fetch(new URL(notesRoute(sessionId, scope, cwd), origin()), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: current.content }),
      })
      if (!response.ok) {
        const body = await response.json().catch(() => ({ error: `HTTP ${String(response.status)}` }))
        throw new Error(String(body.error ?? response.statusText))
      }
      setter(prev => ({ ...prev, saving: false, error: null }))
      void load(scope)
    } catch (error: unknown) {
      setter(prev => ({ ...prev, saving: false, error: error instanceof Error ? error.message : String(error) }))
    }
  }, [scope, sessionId, cwd, current.content, load])

  const update = useCallback((text: string) => {
    const setter = scope === 'session' ? setSession : setProject
    setter(prev => ({ ...prev, content: text }))
  }, [scope])

  return (
    <div className={css.panel}>
      <div className={css.tabs}>
        <button
          type="button"
          className={scope === 'session' ? css.tabActive : css.tab}
          onClick={() => { setScope('session') }}
        >
          {t('notes.sessionTab')}
        </button>
        <button
          type="button"
          className={scope === 'project' ? css.tabActive : css.tab}
          onClick={() => { setScope('project') }}
        >
          {t('notes.projectTab')}
        </button>
      </div>
      {current.error !== null ? <div className={css.error}>{current.error}</div> : null}
      {current.loading
        ? <div className={css.hint}>{t('notes.loading')}</div>
        : (
          <>
            <textarea
              className={css.editor}
              value={current.content}
              onChange={event => { update(event.target.value) }}
              spellCheck={false}
              placeholder={scope === 'session' ? t('notes.sessionPlaceholder') : t('notes.projectPlaceholder')}
            />
            <div className={css.footer}>
              <span className={css.meta}>
                {current.updatedAt !== null
                  ? `${t('notes.updated')} ${current.updatedAt.slice(0, 16).replace('T', ' ')}`
                  : t('notes.empty')}
              </span>
              <button
                type="button"
                className={css.saveButton}
                disabled={current.saving || current.loading || sessionId === ''}
                onClick={() => { void save() }}
              >
                {current.saving ? t('notes.saving') : t('notes.save')}
              </button>
            </div>
          </>
        )}
    </div>
  )
}
