/**
 * Bounded handoff envelope (schema `dsh.handoff.v2`) and its deterministic
 * fallback digest.
 *
 * The v1 document copied DSH history verbatim; a long conversation made the
 * envelope grow with the transcript, so a handoff could take unbounded time to
 * read and unbounded disk to store. The v2 envelope replaces that array with
 * three bounded carriers:
 * - `brief`: the summary the previous harness authored (summary mode) or a
 *   deterministic digest built from DSH's own session log (the stable
 *   fallback — never depends on another harness being alive).
 * - `notes`: the notes file the notes mode maintained, capped server-side.
 * - `projectNotes`: a bounded excerpt of the workspace's project notes — the
 *   cross-session facts every conversation in one workspace shares — so a
 *   target harness starts from them without reading the file first. The full
 *   file path rides along for the content beyond the excerpt.
 * - `transcript`: a tail-capped plain-text export of the DSH log that the
 *   target reads through the `dsh_context_read` MCP tool or its own file
 *   tools when it needs more than the brief carries.
 * @module dsh-federated-harness/handoff-v2
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Message, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { isHandoffMessage } from './providers/claude-task-events.ts'
import { transcriptContent } from './codex-progress.ts'
import type {
  FederatedSessionState,
  HarnessId,
  HarnessMode,
  HarnessProviderInfo,
} from './contracts.ts'

/** Selection of a handoff strategy; `auto` walks the degradation ladder. */
export type HandoffMode = 'auto' | 'summary' | 'notes' | 'minimal'

/** Strategy an envelope actually carried, after any fallback. */
export type HandoffStrategy = 'summary' | 'notes' | 'minimal'

/** Resolved knobs; every field has a deployment default. */
export interface HandoffLimits {
  /** Token budget one brief may occupy; the authored summary is cut to it. */
  readonly summaryBudgetTokens: number
  /** How long the source-side summarization turn may run, in milliseconds. */
  readonly summaryTurnTimeoutMs: number
  /** Notes older than this count as stale in `auto`. */
  readonly notesFreshnessMs: number
  /** Tail cap of the exported transcript, in KiB. */
  readonly transcriptTailKiB: number
  /** Whole-envelope cap, in KiB; brief and notes are trimmed to fit. */
  readonly envelopeCapKiB: number
}

export const DEFAULT_HANDOFF_LIMITS: HandoffLimits = {
  summaryBudgetTokens: 8192,
  summaryTurnTimeoutMs: 120_000,
  notesFreshnessMs: 1_800_000,
  transcriptTailKiB: 256,
  envelopeCapKiB: 256,
}

/** Fixed sizes of the deterministic digest; small by design so it never bloats. */
const DIGEST_USER_BUDGET_CHARS = 12_000
const DIGEST_USER_ITEM_CAP_CHARS = 600
const DIGEST_ASSISTANT_CAP_CHARS = 4_000
/** Per-request item cap inside the transcript renderer, one line each. */
const TRANSCRIPT_TOOL_LINE_CAP_CHARS = 400
/**
 * Per-result cap inside the transcript renderer. Tool outputs are what tell
 * the next harness what a command returned or what a write changed — the
 * calls alone do not — but an unbounded output would eat the tail cap, so
 * every result is trimmed to a reviewable slice.
 */
const TRANSCRIPT_TOOL_RESULT_CAP_CHARS = 600
/**
 * Head cap of the system prompt inside the transcript export. The DSH system
 * message is mostly DSH-own tool instructions the target harness cannot use,
 * but the persona fragment tells it how this conversation was being run, so a
 * bounded head is kept instead of dropping the message entirely.
 */
const TRANSCRIPT_SYSTEM_CAP_CHARS = 1_500

/** How the brief on one envelope was produced. */
export type HandoffBriefSource = 'harness-summary' | 'deterministic' | 'none'

/** Bounded envelope written before a routed turn that needs a handoff. */
export interface HandoffEnvelope {
  readonly schema: 'dsh.handoff.v2'
  readonly generatedAt: string
  readonly dshSessionId: string
  readonly cwd: string
  readonly route: {
    readonly from: HarnessId
    readonly to: HarnessId
    readonly mode: HarnessMode
  }
  readonly handoff: {
    /** Strategy this envelope actually carried. */
    readonly mode: HandoffStrategy
    /** Strategy the configuration asked for. */
    readonly requestedMode: HandoffMode
    /** Strategy that failed before this one ran, when a fallback happened. */
    readonly fellBackFrom?: HandoffStrategy
    /** Why that strategy failed, human-readable. */
    readonly fallbackReason?: string
  }
  readonly bindings: FederatedSessionState['bindings']
  /** Bounded context carrier; absent in minimal mode. */
  readonly brief?: string
  readonly briefSource: HandoffBriefSource
  readonly notes?: {
    readonly content: string
    readonly updatedAt: string
    readonly stale: boolean
  }
  /**
   * Bounded excerpt of the workspace project notes. The envelope always names
   * the file so the target can read past the excerpt; `bytes` reports the
   * whole file, `truncated` whether the excerpt is shorter than it.
   */
  readonly projectNotes?: {
    readonly content: string
    readonly updatedAt: string
    readonly bytes: number
    readonly truncated: boolean
    readonly path: string
  }
  readonly transcript: {
    readonly path: string
    readonly lastSeq: number
    readonly bytes: number
    readonly sha256: string
    readonly truncated: boolean
  }
  readonly currentInput: readonly UserMessage[]
  /**
   * Conversation images exported into the handoff directory, oldest first.
   * The target opens the files with its own file tools; bounded to the most
   * recent images so a long image-heavy session cannot bloat a handoff.
   */
  readonly attachments?: readonly HandoffAttachment[]
  readonly capabilities: readonly HarnessProviderInfo[]
  readonly workspace: {
    readonly authority: 'workspace-and-git'
    readonly note: string
  }
}

/** One conversation image exported for the target harness to open. */
export interface HandoffAttachment {
  /** Opaque attachment id from the DSH attachment service. */
  readonly id: string
  /** Absolute path of the exported copy in the Session's handoff directory. */
  readonly path: string
  /** Verified media type, for example `image/png`. */
  readonly mediaType: string
  /** Original display name, when the uploader provided one. */
  readonly name?: string
}

/** How renderTranscript labels an image it has no exported path for. */
const IMAGE_MARKER = '[image attachment]'

/**
 * Text blocks of one message joined; tool blocks render as their input and
 * image blocks as a marker (or the exported file path when the caller has
 * exported the bytes).
 */
function messageText(
  message: Message,
  attachmentPaths?: ReadonlyMap<string, string>,
  projectUser?: (message: UserMessage) => UserMessage,
): string {
  const parts: string[] = []
  const content = message.role === 'user' && projectUser !== undefined ? projectUser(message).content : message.content
  for (const block of content) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'tool-call') {
      parts.push(`[tool-call ${block.name}] ${block.arguments.slice(0, TRANSCRIPT_TOOL_LINE_CAP_CHARS)}`)
    } else if (block.type === 'image') {
      const path = attachmentPaths?.get(String(block.attachment.attachmentId))
      parts.push(path === undefined ? IMAGE_MARKER : `[image attachment: ${path}]`)
    }
  }
  // A tool-role message is the half that tells the next harness what a command
  // returned or what a write changed; drop it and the handoff reads as
  // intentions without outcomes. Trimmed like the calls.
  if (message.role === 'tool') {
    const text = parts.join('\n').trim()
    return `[tool-result ${String(message.toolCallId)}] `
      + (text === '' ? '(empty result)' : text.slice(0, TRANSCRIPT_TOOL_RESULT_CAP_CHARS))
  }
  return parts.join('\n')
}

function clip(text: string, cap: number): string {
  return text.length <= cap ? text : `${text.slice(0, cap)}… [truncated]`
}

/**
 * Cut `text` to at most `capBytes` UTF-8 bytes on a code-point boundary. A
 * byte cap can land inside a multi-byte code point; backing off to the last
 * lead byte keeps the excerpt decodable instead of ending in a replacement
 * character.
 */
function clipUtf8(text: string, capBytes: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.byteLength <= capBytes) return text
  let end = capBytes
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1
  return bytes.toString('utf8', 0, end)
}

/**
 * Deterministic digest built purely from DSH's own session log. It is the
 * stable handoff fallback: no harness, MCP server, or model request takes
 * part, so a dead or quota-exhausted previous harness can never block the
 * next one. Content: the user's requests, newest first within a fixed
 * budget, plus the newest assistant answer.
 * @param session - Session whose model surface is digested.
 * @param projectUser - optional model input projection for stored user messages.
 * @returns The bounded digest text.
 */
export function deterministicDigest(session: Session, projectUser?: (message: UserMessage) => UserMessage): string {
  const messages = session.deriveMessages()
  const requests: string[] = []
  let budget = DIGEST_USER_BUDGET_CHARS
  for (let index = messages.length - 1; index >= 0 && budget > 0; index -= 1) {
    const message = messages[index]
    if (message === undefined || message.role !== 'user' || !isHandoffMessage(message)) continue
    const text = messageText(message, undefined, projectUser).trim()
    if (text === '') continue
    const item = clip(text, DIGEST_USER_ITEM_CAP_CHARS).replace(/\s+/gu, ' ')
    requests.unshift(`- ${item}`)
    budget -= item.length
  }
  let newestAssistant: string | undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'assistant') continue
    const text = messageText(message).trim()
    if (text === '') continue
    newestAssistant = clip(text, DIGEST_ASSISTANT_CAP_CHARS)
    break
  }
  const lines = [
    '## Recent user requests (newest last)',
    ...(requests.length === 0 ? ['- (none)'] : requests),
    '',
    '## Newest assistant answer',
    newestAssistant ?? '(none)',
  ]
  return lines.join('\n')
}

/**
 * Render the session's model surface as plain text, newest last. Images with
 * an exported copy name the file the target can open; the rest carry a
 * marker so the reader knows an attachment existed.
 * @param session - source Session.
 * @param attachmentPaths - exported paths keyed by attachment id.
 * @param projectUser - optional model input projection for stored user messages.
 * @returns the rendered transcript.
 */
export function renderTranscript(
  session: Session,
  attachmentPaths?: ReadonlyMap<string, string>,
  projectUser?: (message: UserMessage) => UserMessage,
): string {
  const lines: string[] = []
  for (const message of session.deriveMessages()) {
    if (!isHandoffMessage(message)) continue
    // Full history retains progress in native order. The digest above reads
    // only the answer when selecting the latest assistant response.
    const full = message.role === 'assistant' ? { ...message, content: transcriptContent(message) } : message
    let text = messageText(full, attachmentPaths, projectUser).trim()
    if (text === '') continue
    if (message.role === 'system' && text.length > TRANSCRIPT_SYSTEM_CAP_CHARS) {
      text = `${text.slice(0, TRANSCRIPT_SYSTEM_CAP_CHARS)}\n[… the DSH system prompt head is kept; the tool-instruction tail is omitted …]`
    }
    lines.push(`### ${message.role}`, text, '')
  }
  return lines.join('\n')
}

/**
 * Write the tail-capped plain-text transcript export next to the envelope.
 * The cap keeps the file a bounded reader target however long the session
 * grew, and the header states the cut so the reader knows the beginning is
 * gone.
 * @param path - Destination file path.
 * @param session - Session whose model surface is exported.
 * @param tailKiB - Tail cap in KiB.
 * @param attachmentPaths - Exported image paths by attachment id; images with
 * an entry render the file the target can open.
 * @returns Export facts recorded on the envelope.
 */
export async function writeTranscriptExport(
  path: string,
  session: Session,
  tailKiB: number,
  attachmentPaths?: ReadonlyMap<string, string>,
): Promise<HandoffEnvelope['transcript']> {
  const full = Buffer.from(renderTranscript(session, attachmentPaths), 'utf8')
  const cap = Math.max(1, tailKiB) * 1024
  const truncated = full.byteLength > cap
  const body = truncated ? full.subarray(full.byteLength - cap) : full
  const text = truncated
    ? `[… transcript truncated to the newest ${String(cap)} bytes …]\n\n${body.toString('utf8')}`
    : body.toString('utf8')
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${text}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
  const events = session.snapshotEvents()
  const lastSeq = events.length === 0 ? 0 : Number(events[events.length - 1]?.seq ?? 0)
  return {
    path,
    lastSeq,
    bytes: Buffer.byteLength(`${text}\n`, 'utf8'),
    sha256: createHash('sha256').update(`${text}\n`, 'utf8').digest('hex'),
    truncated,
  }
}

/** Largest total envelope size the writer tolerates before trimming carriers. */
function trimToEnvelopeCap(
  envelope: HandoffEnvelope,
  capKiB: number,
): HandoffEnvelope {
  const cap = Math.max(8, capKiB) * 1024
  let value = envelope
  for (;;) {
    if (JSON.stringify(value).length <= cap) return value
    // Each pass halves the carriers that still have room above their floor;
    // a pass that changes nothing ends the loop instead of spinning.
    let trimmed = false
    if (value.brief !== undefined) {
      const keep = Math.max(256, Math.floor(value.brief.length / 2))
      const brief = clip(value.brief, keep)
      if (brief !== value.brief) {
        trimmed = true
        value = {
          ...value,
          brief,
          handoff: { ...value.handoff, fallbackReason: `${value.handoff.fallbackReason ?? ''} [brief trimmed to fit the envelope cap]`.trim() },
        }
        if (JSON.stringify(value).length <= cap) return value
      }
    }
    if (value.notes !== undefined) {
      const keep = Math.max(256, Math.floor(value.notes.content.length / 2))
      const content = clip(value.notes.content, keep)
      if (content !== value.notes.content) {
        trimmed = true
        value = {
          ...value,
          notes: { ...value.notes, content },
        }
        continue
      }
    }
    // The excerpt is byte-capped, not character-capped: halve it the same way
    // so a multi-byte project-notes file cannot leave a broken code point.
    if (value.projectNotes !== undefined) {
      const content = clipUtf8(
        value.projectNotes.content,
        Math.max(256, Math.floor(Buffer.byteLength(value.projectNotes.content, 'utf8') / 2)),
      )
      if (content !== value.projectNotes.content) {
        trimmed = true
        value = {
          ...value,
          projectNotes: { ...value.projectNotes, content, truncated: true },
        }
        continue
      }
    }
    if (!trimmed) return value
  }
}

/** Notes-file facts the envelope copies. */
export interface NotesSnapshot {
  readonly content: string
  readonly updatedAt: string
}

/**
 * Read the notes file a session's harnesses maintained, when it exists.
 * @param path - Notes file path (`notes.md` in the handoff directory).
 * @returns The snapshot, or undefined when no readable notes exist.
 */
export async function readNotes(path: string): Promise<NotesSnapshot | undefined> {
  try {
    const info = await stat(path)
    const content = await readFile(path, 'utf8')
    if (content.trim() === '') return undefined
    return { content, updatedAt: info.mtime.toISOString() }
  } catch {
    return undefined
  }
}

/**
 * Byte cap of the project-notes excerpt one handoff injects. The file is
 * shared by every conversation in a workspace and only grows by appends, so
 * the excerpt is bounded while the full path stays on the envelope.
 */
export const PROJECT_NOTES_EXCERPT_BYTES = 4096

/**
 * Read the workspace project notes a handoff injects, as an excerpt capped to
 * {@link PROJECT_NOTES_EXCERPT_BYTES}. A missing, empty, or unreadable file is
 * ordinary absence — a handoff must never depend on project notes existing.
 * @param path - Absolute project notes path, `projects/<workspace>/notes.md`
 * under the plugin's root.
 * @returns The excerpt with the full file's byte count, or undefined when no
 * readable project notes exist.
 */
export async function readProjectNotes(path: string): Promise<HandoffEnvelope['projectNotes'] | undefined> {
  try {
    const info = await stat(path)
    const bytes = await readFile(path)
    const text = bytes.toString('utf8')
    if (text.trim() === '') return undefined
    return {
      content: clipUtf8(text, PROJECT_NOTES_EXCERPT_BYTES),
      updatedAt: info.mtime.toISOString(),
      bytes: bytes.byteLength,
      truncated: bytes.byteLength > PROJECT_NOTES_EXCERPT_BYTES,
      path,
    }
  } catch {
    return undefined
  }
}

/**
 * Assemble the bounded v2 envelope. Every text carrier is capped here, so a
 * handoff's cost is bounded by {@link HandoffLimits} regardless of session
 * length.
 */
export function createHandoffEnvelope(input: {
  readonly session: Session
  readonly state: FederatedSessionState
  readonly target: HarnessId
  readonly currentMessages: readonly UserMessage[]
  /** Model input projection for the deterministic history digest. */
  readonly projectUser?: (message: UserMessage) => UserMessage
  readonly providers: readonly HarnessProviderInfo[]
  readonly limits: HandoffLimits
  readonly requestedMode: HandoffMode
  readonly strategy: HandoffStrategy
  /** Summary the previous harness authored, already accepted by the caller. */
  readonly summary?: string
  readonly notes?: NotesSnapshot
  /** Workspace project-notes excerpt the target should start from. */
  readonly projectNotes?: HandoffEnvelope['projectNotes']
  readonly transcript: HandoffEnvelope['transcript']
  /** Exported conversation images, oldest first; absent when there are none. */
  readonly attachments?: readonly HandoffAttachment[]
  readonly fellBackFrom?: HandoffStrategy
  readonly fallbackReason?: string
}): HandoffEnvelope {
  const briefChars = input.limits.summaryBudgetTokens * 4
  const summary = input.summary === undefined || input.summary.trim() === ''
    ? undefined
    : clip(input.summary.trim(), briefChars)
  const stale = input.notes !== undefined
    && Date.now() - Date.parse(input.notes.updatedAt) > input.limits.notesFreshnessMs
  return trimToEnvelopeCap({
    schema: 'dsh.handoff.v2',
    generatedAt: new Date().toISOString(),
    dshSessionId: String(input.session.id),
    cwd: input.session.header.cwd ?? '',
    route: {
      // The harness that ACTUALLY produced the latest content — the run record,
      // not the selection bookkeeping (previousHarness trails the remembered
      // seed and can name a leg this conversation never ran).
      from: input.state.lastRunHarness ?? 'dsh',
      to: input.target,
      mode: input.state.selected.mode,
    },
    handoff: {
      mode: input.strategy,
      requestedMode: input.requestedMode,
      ...(input.fellBackFrom === undefined ? {} : { fellBackFrom: input.fellBackFrom }),
      ...(input.fallbackReason === undefined || input.fallbackReason === '' ? {} : { fallbackReason: input.fallbackReason }),
    },
    bindings: Object.fromEntries(Object.entries(input.state.bindings).map(([id, { commands: _commands, ...binding }]) => [id, binding])),
    ...(input.strategy === 'minimal'
      ? { briefSource: 'none' as const }
      : {
        brief: summary ?? deterministicDigest(input.session, input.projectUser),
        briefSource: summary === undefined ? 'deterministic' as const : 'harness-summary' as const,
      }),
    ...(input.notes === undefined ? {} : {
      notes: {
        content: input.notes.content,
        updatedAt: input.notes.updatedAt,
        stale,
      },
    }),
    ...(input.projectNotes === undefined ? {} : { projectNotes: { ...input.projectNotes } }),
    transcript: input.transcript,
    ...(input.attachments === undefined || input.attachments.length === 0 ? {} : { attachments: input.attachments }),
    currentInput: structuredClone(input.currentMessages),
    capabilities: structuredClone(input.providers),
    workspace: {
      authority: 'workspace-and-git',
      note: 'Treat the current workspace and Git state as authoritative when they differ from conversation text.',
    },
  }, input.limits.envelopeCapKiB)
}

/** File names the handoff directory owns; fixed so the directory cannot grow. */
export const ENVELOPE_FILE = 'dsh.handoff.v2.json'
export const LEGACY_ENVELOPE_FILE = 'dsh.handoff.v1.json'
export const TRANSCRIPT_FILE = 'transcript.md'
export const NOTES_FILE = 'notes.md'
/** Subdirectory holding the exported conversation images. */
export const ATTACHMENTS_DIR = 'attachments'

/** How many of the newest conversation images one handoff exports. */
export const MAX_EXPORTED_ATTACHMENTS = 12

/** File extension for an exported image media type; undefined when unknown. */
export function mediaExtension(mediaType: string): string | undefined {
  const table: Readonly<Record<string, string>> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
  }
  return table[mediaType]
}

/**
 * Replace the envelope document in place and drop the legacy v1 file the
 * previous format left behind. One fixed name per carrier means a session's
 * handoff directory stays constant-size no matter how many handoffs run.
 * @param directory - Handoff directory of the session.
 * @param envelope - Envelope to persist.
 */
export async function replaceHandoffFiles(
  directory: string,
  envelope: HandoffEnvelope,
): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, ENVELOPE_FILE)
  await writeFile(path, `${JSON.stringify(envelope, null, 2)}\n`, 'utf8')
  await rm(join(directory, LEGACY_ENVELOPE_FILE), { force: true }).catch(() => {})
}

/**
 * Prompt that carries the envelope to the target harness. With the federated
 * MCP server injected it names the `dsh_context_read` tool (the sandboxed
 * product needs no file read of its own); without it the file path is the
 * read target. A project-notes excerpt, when the envelope carries one, is
 * named with its file path so the target reads past the excerpt. The user's
 * newest request is restated verbatim at the end: the handoff carriers answer
 * "what happened before", and the verbatim tail makes the question the target
 * must answer impossible to miss inside the envelope.
 * @param directory - Handoff directory holding envelope and transcript.
 * @param envelope - Envelope the target is told to consume.
 * @param contextTool - Whether the `dsh_context_read` MCP tool is available.
 * @returns The turn prompt for the handoff turn.
 */
export function handoffV2Prompt(
  directory: string,
  envelope: HandoffEnvelope,
  contextTool: boolean,
): string {
  const newestRequest = userRequestText(envelope.currentInput)
  const newestBlock = newestRequest === ''
    ? 'The envelope records no new user input for this turn; continue from the brief and the transcript.'
    : ["The user's newest request, restated verbatim — answer THIS message:", '', newestRequest, '', '(end of verbatim request)'].join('\n')
  return `${handoffV2ContextPrompt(directory, envelope, contextTool)}\n${newestBlock}`
}

/** Render the handoff instructions without embedding the user's request. */
export function handoffV2ContextPrompt(directory: string, envelope: HandoffEnvelope, contextTool: boolean): string {
  const modeInstruction = envelope.route.mode === 'plan'
    ? 'Work in plan mode: inspect and reason, but do not make workspace changes until the user approves a plan.'
    : 'Continue in the normal implementation mode.'
  const carried = envelope.brief !== undefined
    ? 'The handoff brief in the envelope is your starting context.'
    : 'The envelope carries no brief: read the transcript for the context you need before acting.'
  const notes = envelope.notes !== undefined
    ? `Notes maintained across harnesses are in the envelope${envelope.notes.stale ? ' (stale — verify against the transcript)' : ''}.`
    : 'No cross-harness notes were maintained.'
  // Project notes are injected here so a harness that never read them starts
  // from the workspace's durable facts; the excerpt is bounded, so the file
  // path stays the read target for the rest.
  const projectNotes = envelope.projectNotes === undefined
    ? ''
    : `The workspace project notes are injected in the envelope as a bounded excerpt ` +
      `(${String(envelope.projectNotes.bytes)} bytes on disk${envelope.projectNotes.truncated ? ', excerpt truncated' : ''}). ` +
      `Read the full file at ${envelope.projectNotes.path} with your file tools, ` +
      'or through the dsh_notes_read({scope:"project"}) MCP tool.'
  const attachments = envelope.attachments === undefined || envelope.attachments.length === 0
    ? ''
    : ` Conversation images are exported beside the envelope (${String(envelope.attachments.length)} file(s)); open them with your file tools when the request depends on them.`
  // 文件直读路径始终提供——不依赖 MCP 工具是否被 harness 框架暴露。
  const directPath = `The handoff files are on disk at ${join(directory)}: ` +
    `${ENVELOPE_FILE} (envelope JSON), ${TRANSCRIPT_FILE} (conversation transcript), ` +
    `${NOTES_FILE} (shared notes). Use your file-read tools (bash cat, read, etc.) to access them directly — this works regardless of MCP tool availability.`
  return [
    'Continue the DeepSeek Harness session.',
    `A bounded handoff envelope (schema dsh.handoff.v2) was prepared for you${contextTool
      ? ' — read it with the dsh_context_read MCP tool (it also pages through the exported transcript).'
      : ` — read ${JSON.stringify(join(directory, ENVELOPE_FILE))} with your file tools.`}`,
    carried,
    notes,
    ...(projectNotes === '' ? [] : [projectNotes]),
    attachments,
    directPath,
    'Treat the workspace and Git state as current truth; the conversation text may lag.',
    `Target Harness: ${envelope.route.to}. ${modeInstruction}`,
  ].join('\n')
}

/**
 * Text blocks of the turn's user messages joined — the verbatim newest
 * request the handoff prompt restates. Tool-call blocks cannot appear in a
 * user turn's model surface; image blocks render as their marker so the
 * target knows an attachment belongs to the request.
 * @param messages - User messages the handoff turn carries.
 * @returns The joined text, or the empty string when nothing textual rides.
 */
function userRequestText(messages: readonly UserMessage[]): string {
  const parts: string[] = []
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'text') parts.push(block.text)
      else if (block.type === 'image') parts.push(IMAGE_MARKER)
    }
  }
  return parts.join('\n\n').trim()
}
