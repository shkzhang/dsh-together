import { randomUUID } from 'node:crypto'
import { open, mkdir, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {
  ExternalHarnessId,
  FederatedSessionState,
  HarnessBinding,
  HarnessId,
  HarnessMode,
  HarnessSelection,
  NewConversationDefaults,
} from './contracts.ts'

/**
 * Default handoff root: the plugin's own directory under the DSH home, keyed
 * per Session — never the user's project folder. Handoff envelopes,
 * transcripts, notes, and sidecar state are harness plumbing, and writing
 * them into the workspace would leak DSH internals into every repository the
 * user opens.
 */
export const DEFAULT_HANDOFF_ROOT = join(
  process.env.DSH_HOME ?? join(homedir(), '.dsh'),
  'federated-harness',
  'sessions',
)

/** Convert an opaque Session id to one path component without path traversal. */
function sessionComponent(id: SessionId): string {
  return encodeURIComponent(String(id))
}

/** Resolve the configured handoff root against a Session workspace. */
export function resolveHandoffDirectory(cwd: string, root: string, id: SessionId): string {
  const base = isAbsolute(root) ? root : resolve(cwd, root)
  return join(base, sessionComponent(id))
}

/** Atomically replace an owner-only JSON file in its destination directory. */
export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const directory = resolve(path, '..')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, `.${randomUUID()}.tmp`)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(temporary, 'wx', 0o600)
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temporary, path)
    if (process.platform !== 'win32') {
      const directoryHandle = await open(directory, 'r')
      try {
        await directoryHandle.sync()
      } finally {
        await directoryHandle.close()
      }
    }
  } catch (error: unknown) {
    await handle?.close().catch(() => {})
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

function isHarness(value: unknown): value is HarnessId {
  return value === 'dsh' || value === 'codex' || value === 'claude' || value === 'zcode'
}

function isMode(value: unknown): value is HarnessMode {
  return value === 'default' || value === 'plan'
}

function isExternalHarness(value: unknown): value is ExternalHarnessId {
  return value === 'codex' || value === 'claude' || value === 'zcode'
}

function binding(value: unknown): HarnessBinding | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  const input = value as Record<string, unknown>
  if (typeof input.nativeSessionId !== 'string' || input.nativeSessionId.length === 0) return
  if (!Number.isSafeInteger(input.cursor) || (input.cursor as number) < 0) return
  if (typeof input.updatedAt !== 'string') return
  if (input.model !== undefined && typeof input.model !== 'string') return
  if (input.turnId !== undefined && typeof input.turnId !== 'string') return
  if (input.promptUuid !== undefined && typeof input.promptUuid !== 'string') return
  if (input.rewindToUuid !== undefined && typeof input.rewindToUuid !== 'string') return
  if (input.lastUuid !== undefined && typeof input.lastUuid !== 'string') return
  if (input.transcriptPath !== undefined && typeof input.transcriptPath !== 'string') return
  return {
    nativeSessionId: input.nativeSessionId,
    cursor: input.cursor as number,
    updatedAt: input.updatedAt,
    ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
    ...(input.promptUuid === undefined ? {} : { promptUuid: input.promptUuid }),
    ...(input.rewindToUuid === undefined ? {} : { rewindToUuid: input.rewindToUuid }),
    ...(input.lastUuid === undefined ? {} : { lastUuid: input.lastUuid }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.transcriptPath === undefined ? {} : { transcriptPath: input.transcriptPath }),
  }
}

function optionalModel(value: unknown): string | undefined {
  return value === undefined ? undefined : typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Validate a sidecar read before it can select an executable Harness. */
export function parseFederatedState(value: unknown, expectedSessionId: string): FederatedSessionState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('federated-harness: state file must contain an object')
  }
  const input = value as Record<string, unknown>
  if (input.schema !== 'dsh.federated.state.v1') {
    throw new Error('federated-harness: unsupported state schema')
  }
  if (input.dshSessionId !== expectedSessionId) {
    throw new Error('federated-harness: state file belongs to another DSH session')
  }
  if (typeof input.selected !== 'object' || input.selected === null || Array.isArray(input.selected)) {
    throw new Error('federated-harness: state selection must be an object')
  }
  const selected = input.selected as Record<string, unknown>
  if (!isHarness(selected.harness) || !isMode(selected.mode)) {
    throw new Error('federated-harness: state selection has an unknown harness or mode')
  }
  const selectedModel = optionalModel(selected.model)
  if (selected.model !== undefined && selectedModel === undefined) {
    throw new Error('federated-harness: state selection has an invalid model')
  }
  const selectedEffort = optionalModel(selected.effort)
  if (selected.effort !== undefined && selectedEffort === undefined) {
    throw new Error('federated-harness: state selection has an invalid reasoning effort')
  }
  if (selected.previousHarness !== undefined && !isHarness(selected.previousHarness)) {
    throw new Error('federated-harness: state selection has an unknown previous harness')
  }
  if (typeof input.bindings !== 'object' || input.bindings === null || Array.isArray(input.bindings)) {
    throw new Error('federated-harness: state bindings must be an object')
  }
  const bindingsInput = input.bindings as Record<string, unknown>
  const codex = binding(bindingsInput.codex)
  const claude = binding(bindingsInput.claude)
  const zcode = binding(bindingsInput.zcode)
  if (bindingsInput.codex !== undefined && codex === undefined) {
    throw new Error('federated-harness: invalid Codex binding')
  }
  if (bindingsInput.claude !== undefined && claude === undefined) {
    throw new Error('federated-harness: invalid Claude binding')
  }
  if (bindingsInput.zcode !== undefined && zcode === undefined) {
    throw new Error('federated-harness: invalid ZCode binding')
  }
  if (typeof input.updatedAt !== 'string') {
    throw new Error('federated-harness: state updatedAt must be a string')
  }
  if (input.lastRunHarness !== undefined && !isExternalHarness(input.lastRunHarness)) {
    throw new Error('federated-harness: state lastRunHarness is unknown')
  }
  if (input.handoffRequired !== undefined && typeof input.handoffRequired !== 'boolean') {
    throw new Error('federated-harness: state handoffRequired must be a boolean')
  }
  return {
    schema: 'dsh.federated.state.v1',
    dshSessionId: expectedSessionId,
    selected: {
      harness: selected.harness,
      mode: selected.mode,
      ...(selectedModel === undefined ? {} : { model: selectedModel }),
      ...(selectedEffort === undefined ? {} : { effort: selectedEffort }),
      ...(selected.previousHarness === undefined ? {} : { previousHarness: selected.previousHarness }),
    },
    bindings: {
      ...(codex === undefined ? {} : { codex }),
      ...(claude === undefined ? {} : { claude }),
      ...(zcode === undefined ? {} : { zcode }),
    },
    ...(input.lastRunHarness === undefined ? {} : { lastRunHarness: input.lastRunHarness }),
    ...(input.handoffRequired === undefined ? {} : { handoffRequired: input.handoffRequired }),
    updatedAt: input.updatedAt,
  }
}

/** Serialized sidecar state with per-session write ordering. */
export class FederatedStateStore {
  private readonly cache = new Map<string, FederatedSessionState>()
  private readonly writes = new Map<string, Promise<void>>()
  /** Sessions whose sidecar was never persisted, so `read()` returned the fresh seed. */
  private readonly unpersisted = new Set<string>()
  private readonly defaults: NewConversationDefaults
  /** Selection a Session without sidecar state starts with, beyond the static defaults. */
  private readonly seedSelection: (() => Pick<HarnessSelection, 'harness' | 'mode' | 'model' | 'effort'>) | undefined

  constructor(
    private readonly root: string,
    defaultsOrHarness: NewConversationDefaults | HarnessId,
    legacyMode?: HarnessMode,
    seedSelection?: () => Pick<HarnessSelection, 'harness' | 'mode' | 'model' | 'effort'>,
  ) {
    this.defaults = typeof defaultsOrHarness === 'string'
      ? { harness: defaultsOrHarness, mode: legacyMode ?? 'default' }
      : defaultsOrHarness
    this.seedSelection = seedSelection
  }

  /** Return the path of the resumable state document for a Session. */
  pathFor(cwd: string, id: SessionId): string {
    return join(resolveHandoffDirectory(cwd, this.root, id), 'state.v1.json')
  }

  /** Return the handoff document path consumed by external Harnesses. */
  handoffPathFor(cwd: string, id: SessionId): string {
    return join(resolveHandoffDirectory(cwd, this.root, id), 'dsh.handoff.v1.json')
  }

  /** Directory holding one Session's handoff envelope, transcript, and notes. */
  handoffDirectoryFor(cwd: string, id: SessionId): string {
    return resolveHandoffDirectory(cwd, this.root, id)
  }

  private fresh(id: SessionId): FederatedSessionState {
    const now = new Date().toISOString()
    // A seeded fresh state carries the remembered last selection, so a new
    // conversation starts on the Harness, mode, and model the user last chose
    // instead of the deployment's static default.
    const seeded = this.seedSelection?.()
    return {
      schema: 'dsh.federated.state.v1',
      dshSessionId: String(id),
      selected: seeded === undefined
        ? { ...this.defaults }
        : {
            harness: seeded.harness,
            mode: seeded.mode,
            ...(seeded.model === undefined ? {} : { model: seeded.model }),
            ...(seeded.effort === undefined ? {} : { effort: seeded.effort }),
          },
      bindings: {},
      updatedAt: now,
    }
  }

  /** Read and validate state, or create the configured in-memory default. */
  async read(session: Session): Promise<FederatedSessionState> {
    const key = String(session.id)
    const pending = this.writes.get(key)
    if (pending !== undefined) await pending
    const cached = this.cache.get(key)
    if (cached !== undefined) return cached
    const cwd = session.header.cwd
    if (cwd === undefined) {
      const value = this.fresh(session.id)
      this.cache.set(key, value)
      return value
    }
    let raw: string
    try {
      raw = await readFile(this.pathFor(cwd, session.id), 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const value = this.fresh(session.id)
      this.cache.set(key, value)
      this.unpersisted.add(key)
      return value
    }
    const value = parseFederatedState(JSON.parse(raw), key)
    this.cache.set(key, value)
    return value
  }

  /** Whether no sidecar has ever been persisted for this Session. */
  isUnpersisted(session: Session): boolean {
    return this.unpersisted.has(String(session.id))
  }

  /**
   * Persist a selection inherited from the Session log (a fork reusing its
   * parent's `/harness` choices) as this Session's own sidecar. Bindings stay
   * empty: the parent's native thread cannot serve the fork, so its first
   * external turn goes through a handoff.
   */
  adoptInheritedSelection(session: Session, selection: HarnessSelection): Promise<FederatedSessionState> {
    return this.update(session, current => ({
      ...current,
      selected: selection,
      bindings: {},
      updatedAt: new Date().toISOString(),
    }))
  }

  /** Serialize one state transition after every earlier write for the Session. */
  async update(
    session: Session,
    mutate: (current: FederatedSessionState) => FederatedSessionState,
  ): Promise<FederatedSessionState> {
    const cwd = session.header.cwd
    if (cwd === undefined) {
      throw new Error('federated-harness: external Harness selection requires a Session workspace')
    }
    const key = String(session.id)
    const previous = this.writes.get(key) ?? Promise.resolve()
    let result!: FederatedSessionState
    const write = previous.catch(() => {}).then(async () => {
      const current = this.cache.get(key) ?? await this.readUnqueued(session)
      result = mutate(current)
      await atomicWriteJson(this.pathFor(cwd, session.id), result)
      this.cache.set(key, result)
      this.unpersisted.delete(key)
    })
    this.writes.set(key, write)
    try {
      await write
      return result
    } finally {
      if (this.writes.get(key) === write) this.writes.delete(key)
    }
  }

  private async readUnqueued(session: Session): Promise<FederatedSessionState> {
    const cached = this.cache.get(String(session.id))
    if (cached !== undefined) return cached
    const cwd = session.header.cwd
    if (cwd === undefined) return this.fresh(session.id)
    try {
      const raw = await readFile(this.pathFor(cwd, session.id), 'utf8')
      return parseFederatedState(JSON.parse(raw), String(session.id))
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.fresh(session.id)
      throw error
    }
  }

  /** Select a Harness and preserve the preceding selection for handoff metadata. */
  select(
    session: Session,
    harness: HarnessId,
    mode: HarnessMode,
    model?: string,
    effort?: string,
  ): Promise<FederatedSessionState> {
    return this.update(session, current => {
      const routeChanged = current.selected.harness !== harness
      const next: FederatedSessionState = {
        ...current,
        selected: {
          harness,
          mode,
          ...(model === undefined ? {} : { model }),
          ...(effort === undefined ? {} : { effort }),
          previousHarness: current.selected.harness,
        },
        // Only a route change asks for a handoff; re-selecting the same Harness
        // keeps the product conversation continuous. Switching back to the
        // harness whose native session last served the conversation needs no
        // handoff either — its binding is still current, so the product thread
        // simply resumes. (A DSH-served turn ends that currency; the runtime
        // drops `lastRunHarness` there.) The flag stays truthful to the run
        // record: a route change FROM a never-run harness still reads as a
        // change, because what decides the actual handoff is the target's
        // binding, not this flag.
        ...(routeChanged
          ? { handoffRequired: current.lastRunHarness !== harness }
          : {}),
        updatedAt: new Date().toISOString(),
      }
      return next
    })
  }

  /**
   * End the currency of the last external leg: a DSH-served turn produced
   * conversation content that leg never saw, so a later switch back to it must
   * hand off again and must not ask that harness to author the summary.
   */
  dropLastRun(session: Session): Promise<FederatedSessionState> {
    return this.update(session, current => {
      if (current.lastRunHarness === undefined) return current
      const next: FederatedSessionState = { ...current, updatedAt: new Date().toISOString() }
      delete (next as { lastRunHarness?: unknown }).lastRunHarness
      return next
    })
  }

  /** Commit one provider-issued binding after a completed or interrupted turn. */
  bind(
    session: Session,
    harness: ExternalHarnessId,
    value: HarnessBinding,
  ): Promise<FederatedSessionState> {
    return this.update(session, current => ({
      ...current,
      selected: current.selected.harness === harness
        ? { ...current.selected, previousHarness: harness }
        : current.selected,
      bindings: { ...current.bindings, [harness]: value },
      lastRunHarness: harness,
      handoffRequired: false,
      updatedAt: new Date().toISOString(),
    }))
  }
}
