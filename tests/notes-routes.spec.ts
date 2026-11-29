/**
 * Notes route tests: the project scope must resolve the workspace of the
 * session the panel names, because a wrong answer either hides the workspace's
 * shared notes or shows another workspace's notes.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { registerNotesRoute, type ControlRouteHost } from '../src/control-routes.ts'

type Route = Parameters<ControlRouteHost['register']>[0]

interface FakeResponse {
  status: number
  body: string
  writeHead(status: number): void
  end(body?: string): void
}

interface FakeRequest {
  readonly method?: string
  readonly url?: string
  on(event: 'data' | 'end' | 'error', listener: (chunk?: unknown) => void): FakeRequest
}

function request(method: string, url: string, body?: unknown): FakeRequest {
  const listeners = new Map<string, (chunk?: unknown) => void>()
  const fake: FakeRequest = {
    method,
    url,
    on(event, listener) {
      listeners.set(event, listener)
      // The route attaches its body listeners only after resolving the
      // workspace, so the body is emitted once that chain reaches the reader.
      if (event === 'end') {
        setTimeout(() => {
          if (body !== undefined) listeners.get('data')?.(JSON.stringify(body))
          listeners.get('end')?.()
        }, 0)
      }
      return fake
    },
  }
  return fake
}

function response(): FakeResponse {
  const fake: FakeResponse = {
    status: 0,
    body: '',
    writeHead(status: number) { fake.status = status },
    end(body?: string) { fake.body = body ?? '' },
  }
  return fake
}

/** Register the notes route against a fake host and return its handler. */
function routeFor(ctx: Context): Route {
  let captured: Route | undefined
  const host: ControlRouteHost = {
    register(route) {
      captured = route
      return () => {}
    },
  }
  registerNotesRoute(ctx, host)
  if (captured === undefined) throw new Error('the notes route did not register')
  return captured
}

/** Context whose only service is the live session store. */
function contextWith(sessions?: { get(id: string): unknown }): Context {
  const services: Record<string, unknown> = sessions === undefined ? {} : { sessions }
  return { get: (name: string) => services[name] } as unknown as Context
}

describe('notes route', () => {
  let root = ''
  let previousHome: string | undefined

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'fh-notes-route-'))
    previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = root
  })

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(root, { recursive: true, force: true })
  })

  const federated = (): string => join(root, 'federated-harness')

  /** Write one project notes file for a workspace and return its content. */
  async function seedProjectNotes(cwd: string, content: string): Promise<void> {
    const directory = join(federated(), 'projects', encodeURIComponent(cwd))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'notes.md'), content, 'utf8')
  }

  it('resolves the workspace from the live session and remembers it', async () => {
    const cwd = join(root, 'workspace-blue')
    await seedProjectNotes(cwd, '## 2026-11-03 20:00\n\ndurable project fact\n')
    const ctx = contextWith({ get: (id: string) => (id === 'session-abc' ? { header: { cwd } } : undefined) })
    const route = routeFor(ctx)

    const answer = response()
    await route.handler(request('GET', `/federated-harness/api/notes?sessionId=session-abc&scope=project`), answer)

    expect(answer.status).toBe(200)
    const body = JSON.parse(answer.body) as { content: string; source: string; cwd: string }
    expect(body.content).toContain('durable project fact')
    expect(body.source).toBe('live-session')
    expect(body.cwd).toBe(cwd)
    // The resolution is persisted so a later read needs no live session.
    const record = JSON.parse(
      await readFile(join(federated(), 'sessions', 'session-abc', 'workspace.json'), 'utf8'),
    ) as { sessionId: string; cwd: string }
    expect(record).toMatchObject({ sessionId: 'session-abc', cwd })
  })

  it('falls back to the remembered workspace when no session is live', async () => {
    const cwd = join(root, 'workspace-green')
    await seedProjectNotes(cwd, 'remembered project notes\n')
    const directory = join(federated(), 'sessions', 'session-abc')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'workspace.json'), JSON.stringify({ sessionId: 'session-abc', cwd }), 'utf8')

    const answer = response()
    await routeFor(contextWith()).handler(
      request('GET', '/federated-harness/api/notes?sessionId=session-abc&scope=project'),
      answer,
    )

    const body = JSON.parse(answer.body) as { content: string; source: string }
    expect(body.source).toBe('workspace-record')
    expect(body.content).toContain('remembered project notes')
  })

  it('never borrows another workspace through a directory-wide guess', async () => {
    const mine = join(root, 'workspace-mine')
    const other = join(root, 'workspace-other')
    await seedProjectNotes(other, 'other workspace secret\n')
    // Newest first: an answer that scans the projects directory would pick this.
    await seedProjectNotes(mine, 'mine\n')
    const sessions = join(federated(), 'sessions')
    await mkdir(sessions, { recursive: true })
    await writeFile(
      join(sessions, 'active-session.json'),
      JSON.stringify({ sessionId: 'session-other', cwd: other, handoffDir: join(sessions, 'session-other') }),
      'utf8',
    )

    const answer = response()
    // No live session, no per-session record, and no workspace from the client:
    // the route answers "unknown" rather than another workspace's notes.
    await routeFor(contextWith()).handler(
      request('GET', '/federated-harness/api/notes?sessionId=session-mine&scope=project'),
      answer,
    )

    const body = JSON.parse(answer.body) as { content: string; source?: string; note?: string }
    expect(body.content).toBe('')
    expect(body.source).toBeUndefined()
    expect(body.note).toContain('no workspace resolved')
  })

  it('uses the workspace the panel names and remembers it for later reads', async () => {
    const cwd = join(root, 'workspace-from-client')
    await seedProjectNotes(cwd, 'client-named project notes\n')

    const answer = response()
    await routeFor(contextWith()).handler(
      request('GET', `/federated-harness/api/notes?sessionId=session-c&scope=project&cwd=${encodeURIComponent(cwd)}`),
      answer,
    )

    const body = JSON.parse(answer.body) as { content: string; source: string; cwd: string }
    expect(body.content).toBe('client-named project notes\n')
    expect(body.source).toBe('client-cwd')
    expect(body.cwd).toBe(cwd)
    // The record makes a later read — and the notes tools — resolve the same
    // workspace without any live session.
    const record = JSON.parse(
      await readFile(join(federated(), 'sessions', 'session-c', 'workspace.json'), 'utf8'),
    ) as { sessionId: string; cwd: string }
    expect(record).toMatchObject({ sessionId: 'session-c', cwd })
  })

  it('refuses a project write when the workspace is unknown', async () => {
    const answer = response()
    await routeFor(contextWith()).handler(
      request('PUT', '/federated-harness/api/notes?sessionId=session-none&scope=project', { content: 'x' }),
      answer,
    )
    expect(answer.status).toBe(409)
  })

  it('keeps session notes keyed by session id only', async () => {
    const directory = join(federated(), 'sessions', 'session-abc')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'notes.md'), 'session progress\n', 'utf8')

    const answer = response()
    await routeFor(contextWith()).handler(
      request('GET', '/federated-harness/api/notes?sessionId=session-abc&scope=session'),
      answer,
    )

    expect(JSON.parse(answer.body)).toMatchObject({ content: 'session progress\n', scope: 'session' })
  })

  it('honors an explicitly supplied workspace', async () => {
    const cwd = join(root, 'workspace-supplied')
    await seedProjectNotes(cwd, 'supplied workspace notes\n')

    const answer = response()
    await routeFor(contextWith()).handler(
      request('GET', `/federated-harness/api/notes?sessionId=session-x&scope=project&cwd=${encodeURIComponent(cwd)}`),
      answer,
    )

    expect(JSON.parse(answer.body).content).toBe('supplied workspace notes\n')
  })

  it('rejects a request without a session id', async () => {
    const answer = response()
    await routeFor(contextWith()).handler(request('GET', '/federated-harness/api/notes?scope=project'), answer)
    expect(answer.status).toBe(400)
  })

  it('writes project notes once the workspace is resolved', async () => {
    const cwd = join(root, 'workspace-writable')
    const ctx = contextWith({ get: () => ({ header: { cwd } }) })
    const route = routeFor(ctx)

    const answer = response()
    await route.handler(
      request('PUT', '/federated-harness/api/notes?sessionId=session-abc&scope=project', { content: '## fresh\n\nnew fact\n' }),
      answer,
    )

    expect(answer.status).toBe(200)
    expect(await readFile(join(federated(), 'projects', encodeURIComponent(cwd), 'notes.md'), 'utf8'))
      .toBe('## fresh\n\nnew fact\n')
  })

  it('refuses a write based on an older version of the notes', async () => {
    const route = routeFor(contextWith())
    const url = '/federated-harness/api/notes?sessionId=session-abc&scope=session'
    const read = async () => {
      const answer = response()
      await route.handler(request('GET', url), answer)
      return JSON.parse(answer.body) as { content: string; updatedAt: string | null }
    }
    const put = async (body: unknown) => {
      const answer = response()
      await route.handler(request('PUT', url, body), answer)
      return answer
    }
    expect((await put({ content: '## first\n', expectedUpdatedAt: null })).status).toBe(200)
    const seen = await read()
    expect(seen.updatedAt).not.toBeNull()
    expect((await put({ content: '## mismatch\n', expectedUpdatedAt: null })).status).toBe(409)
    await new Promise(resolve => setTimeout(resolve, 15))
    await writeFile(join(federated(), 'sessions', 'session-abc', 'notes.md'), '## first\n\n## appended by a tool\n')
    const stale = await put({ content: '## panel edit\n', expectedUpdatedAt: seen.updatedAt })
    expect(stale.status).toBe(409)
    expect(JSON.parse(stale.body)).toMatchObject({ code: 'notes-conflict' })
    expect((await read()).content).toContain('appended by a tool')
    const fresh = await read()
    expect((await put({ content: '## panel edit\n', expectedUpdatedAt: fresh.updatedAt })).status).toBe(200)
    expect((await read()).content).toBe('## panel edit\n')
  })
})
