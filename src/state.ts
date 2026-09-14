import { randomUUID } from 'node:crypto'
import { open, mkdir, readFile, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import type { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type {
  ExternalHarnessId,
  FederatedSessionState,
  HarnessBinding,
  HarnessId,
  HarnessMode,
  NewConversationDefaults,
} from './contracts.ts'

/** Default workspace-relative directory for state and handoff documents. */
export const DEFAULT_HANDOFF_ROOT = '.dsh/handoffs'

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
  return value === 'dsh' || value === 'codex' || value === 'claude'
}

function isMode(value: unknown): value is HarnessMode {
  return value === 'default' || value === 'plan'
}

function isExternalHarness(value: unknown): value is ExternalHarnessId {
  return value === 'codex' || value === 'claude'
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
  const pendingEdit = pendingEditOf(input.pendingEdit)
  if (bindingsInput.codex !== undefined && codex === undefined) {
    throw new Error('federated-harness: invalid Codex binding')
  }
  if (bindingsInput.claude !== undefined && claude === undefined) {
    throw new Error('federated-harness: invalid Claude binding')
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
    },
    ...(input.lastRunHarness === undefined ? {} : { lastRunHarness: input.lastRunHarness }),
    ...(input.handoffRequired === undefined ? {} : { handoffRequired: input.handoffRequired }),
    ...(pendingEdit === undefined ? {} : { pendingEdit }),
    updatedAt: input.updatedAt,
  }
}

/** Whether one value is an event sequence the surface can cite. */
function isSeq(value: unknown): value is SessionSeq {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

/** Validate one queued edit before the next turn may act on it. */
function pendingEditOf(value: unknown): FederatedSessionState['pendingEdit'] | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  const input = value as Record<string, unknown>
  if (!isHarness(input.harness)) return
  if (input.turnId !== undefined && (typeof input.turnId !== 'string' || input.turnId.length === 0)) return
  if (input.promptUuid !== undefined && (typeof input.promptUuid !== 'string' || input.promptUuid.length === 0)) return
  if (input.rewindToUuid !== undefined && (typeof input.rewindToUuid !== 'string' || input.rewindToUuid.length === 0)) return
  const range = input.range
  if (typeof range !== 'object' || range === null || Array.isArray(range)) return
  const candidate = range as Record<string, unknown>
  if (!isSeq(candidate.startSeq) || !isSeq(candidate.endSeq)) return
  if (!Array.isArray(candidate.shadowed)) return
  const shadowed = candidate.shadowed.filter((seq): seq is SessionSeq => isSeq(seq))
  if (shadowed.length !== candidate.shadowed.length) return
  return {
    harness: input.harness,
    ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
    ...(input.promptUuid === undefined ? {} : { promptUuid: input.promptUuid }),
    ...(input.rewindToUuid === undefined ? {} : { rewindToUuid: input.rewindToUuid }),
    range: { startSeq: candidate.startSeq, endSeq: candidate.endSeq, shadowed },
  }
}

/** Serialized sidecar state with per-session write ordering. */
export class FederatedStateStore {
  private readonly cache = new Map<string, FederatedSessionState>()
  private readonly writes = new Map<string, Promise<void>>()
  private readonly defaults: NewConversationDefaults

  constructor(
    private readonly root: string,
    defaultsOrHarness: NewConversationDefaults | HarnessId,
    legacyMode?: HarnessMode,
  ) {
    this.defaults = typeof defaultsOrHarness === 'string'
      ? { harness: defaultsOrHarness, mode: legacyMode ?? 'default' }
      : defaultsOrHarness
  }

  /** Return the path of the resumable state document for a Session. */
  pathFor(cwd: string, id: SessionId): string {
    return join(resolveHandoffDirectory(cwd, this.root, id), 'state.v1.json')
  }

  /** Return the handoff document path consumed by external Harnesses. */
  handoffPathFor(cwd: string, id: SessionId): string {
    return join(resolveHandoffDirectory(cwd, this.root, id), 'dsh.handoff.v1.json')
  }

  private fresh(id: SessionId): FederatedSessionState {
    const now = new Date().toISOString()
    return {
      schema: 'dsh.federated.state.v1',
      dshSessionId: String(id),
      selected: { ...this.defaults },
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
      return value
    }
    const value = parseFederatedState(JSON.parse(raw), key)
    this.cache.set(key, value)
    return value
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
    return this.update(session, current => ({
      ...current,
      selected: {
        harness,
        mode,
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        previousHarness: current.selected.harness,
      },
      // Only a route change asks for a handoff; re-selecting the same Harness
      // keeps the product conversation continuous.
      ...(current.selected.harness === harness ? {} : { handoffRequired: true }),
      updatedAt: new Date().toISOString(),
    }))
  }

  /** Commit one provider-issued binding after a completed or interrupted turn. */
  bind(
    session: Session,
    harness: ExternalHarnessId,
    value: HarnessBinding,
    options: { readonly clearsEdit?: boolean } = {},
  ): Promise<FederatedSessionState> {
    return this.update(session, (current) => {
      // A completed turn consumes the queued edit; the sidecar drops the key
      // entirely so a later read cannot resurrect it.
      const { pendingEdit: _consumed, ...carried } = current
      return {
        ...(options.clearsEdit === true ? carried : current),
        selected: current.selected.harness === harness
          ? { ...current.selected, previousHarness: harness }
          : current.selected,
        bindings: { ...current.bindings, [harness]: value },
        lastRunHarness: harness,
        handoffRequired: false,
        updatedAt: new Date().toISOString(),
      }
    })
  }
}
