/** Connection-owned projection of Claude's synchronous and asynchronous Agent calls. */
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk'
import type { HarnessEvent } from '../contracts.ts'
import type { ExternalSubagentProjector } from '../sidechain.ts'
import { claudeSidechainFrames } from './claude-protocol.ts'
import type { ClaudeTaskFrame } from './claude-task-events.ts'

const HISTORY_LIMIT = 500
const HISTORY_INTERVAL_MS = 1000

type Notification = Extract<ClaudeTaskFrame, { subtype: 'task_notification' }>

interface Child {
  taskId?: string
  runId?: string
  terminal?: Notification
  historyWarning?: boolean
  background?: boolean
  receipt?: boolean
  history?: { sessionId: string; agentId: string; offset: number }
  timer?: ReturnType<typeof setTimeout>
  reading?: Promise<void>
}

/** Read a bounded page from one Claude agent transcript, scoped to the owning session. */
export type ReadClaudeSubagent = (sessionId: string, agentId: string, offset: number, limit: number) => Promise<SessionMessage[]>

function launchReceipt(output: string): { agentId?: string } | undefined {
  let value: unknown
  try {
    value = JSON.parse(output)
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
  if (typeof value !== 'object' || value === null || !('status' in value) || value.status !== 'async_launched') return undefined
  if ('agentId' in value && typeof value.agentId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value.agentId)) {
    return { agentId: value.agentId }
  }
  return {}
}

/** Correlates parent calls, background task runs and child transcript records within one SDK connection. */
export class ClaudeSubagents {
  private readonly children = new Map<string, Child>()
  private readonly tasks = new Map<string, string>()
  private stopped = false

  constructor(
    private readonly sink: ExternalSubagentProjector,
    private readonly readHistory: ReadClaudeSubagent,
    private readonly warn: (error: unknown) => void,
  ) {}

  /**
   * Observe mapped facts before a foreground turn can detach.
   * @param event - normalized Claude event.
   * @param sessionId - native SDK session, if established.
   */
  event(event: HarnessEvent, sessionId: string | undefined): void {
    if (this.stopped) return
    if (event.type === 'tool-started' && event.name === 'subagent') {
      if (!this.children.has(event.id)) {
        this.children.set(event.id, {})
        this.sink.opened(event.id, event.name, JSON.stringify(event.arguments ?? {}))
      }
    } else if (event.type === 'sidechain') {
      const child = this.children.get(event.parent)
      // Async history includes work the stream transport may never deliver.
      // Use a single ordered source after launch instead of racing two writers.
      if (child !== undefined && child.history === undefined) this.sink.frame(event)
    } else if (event.type === 'tool-completed') {
      const child = this.children.get(event.id)
      if (child === undefined || child.receipt === true) return
      child.receipt = true
      const launch = !event.isError ? launchReceipt(event.output) : undefined
      if (event.isError || (launch === undefined && child.background !== true)) {
        this.finish(event.id, child, event.output, event.isError)
        return
      }
      if (launch?.agentId !== undefined && sessionId !== undefined) {
        child.history = { sessionId, agentId: launch.agentId, offset: 0 }
        this.poll(event.id, child)
      } else if (child.terminal !== undefined) {
        this.finishNotification(event.id, child, child.terminal)
      }
    }
  }

  /**
   * Apply native task identity and terminal status without adding a parent message.
   * @param frame - one SDK task lifecycle frame.
   */
  task(frame: ClaudeTaskFrame): void {
    if (this.stopped) return
    const id = ('tool_use_id' in frame ? frame.tool_use_id : undefined) ?? this.tasks.get(frame.task_id)
    if (id === undefined) return
    const child = this.children.get(id)
    if (child === undefined || child.terminal !== undefined) return
    if (child.taskId !== undefined && child.taskId !== frame.task_id) return
    if (child.runId !== undefined && frame.run_id !== undefined && child.runId !== frame.run_id) return
    child.taskId = frame.task_id
    if (frame.run_id !== undefined) child.runId ??= frame.run_id
    this.tasks.set(frame.task_id, id)
    if ((frame.subtype === 'task_started' && frame.is_backgrounded === true)
      || (frame.subtype === 'task_updated' && frame.patch.is_backgrounded === true)) child.background = true
    if (frame.subtype === 'task_notification') {
      child.terminal = frame
      if (child.history !== undefined) this.poll(id, child)
      else if (child.receipt === true) this.finishNotification(id, child, frame)
    }
  }

  private poll(id: string, child: Child): void {
    if (this.stopped || child.reading !== undefined || child.history === undefined) return
    clearTimeout(child.timer)
    const history = child.history
    const terminal = child.terminal
    child.reading = this.readPage(id, child, history).then(() => {
      delete child.reading
      if (this.stopped) return
      if (terminal !== undefined) {
        this.finishNotification(id, child, terminal)
      } else if (child.terminal !== undefined || history.offset < HISTORY_LIMIT) {
        child.timer = setTimeout(() => this.poll(id, child), child.terminal === undefined ? HISTORY_INTERVAL_MS : 0)
        child.timer.unref()
      }
    })
  }

  private async readPage(id: string, child: Child, history: NonNullable<Child['history']>): Promise<void> {
    const remaining = HISTORY_LIMIT - history.offset
    if (remaining <= 0) return
    try {
      const page = await this.readHistory(history.sessionId, history.agentId, history.offset, remaining)
      history.offset += page.length
      for (const record of page) {
        // A resumed agent can share a transcript with an earlier run.
        if (record.parent_tool_use_id !== id) continue
        for (const event of claudeSidechainFrames(record, id)) this.sink.frame(event)
      }
    } catch (error: unknown) {
      if (!child.historyWarning) this.warn(error)
      child.historyWarning = true
    }
  }

  private finishNotification(id: string, child: Child, terminal: Notification): void {
    this.finish(id, child, terminal.status === 'failed' ? terminal.summary : '',
      terminal.status === 'failed', terminal.status === 'stopped')
  }

  private finish(id: string, child: Child, output: string, isError: boolean, stopped = false): void {
    clearTimeout(child.timer)
    this.sink.settled(id, output, isError, stopped)
    this.sink.forget(id)
    this.children.delete(id)
    if (child.taskId !== undefined && this.tasks.get(child.taskId) === id) this.tasks.delete(child.taskId)
  }

  /**
   * Stop polling, preserve any known outcome and close outstanding child projections.
   * @returns Resolves after the in-flight and terminal history reads settle.
   */
  async close(): Promise<void> {
    this.stopped = true
    await Promise.all([...this.children].map(async ([id, child]) => {
      clearTimeout(child.timer)
      await child.reading
      if (child.terminal === undefined) {
        this.finish(id, child, '', false, true)
      } else {
        if (child.history !== undefined) await this.readPage(id, child, child.history)
        this.finishNotification(id, child, child.terminal)
      }
    }))
  }
}
