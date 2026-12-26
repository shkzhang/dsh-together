/** A native Harness turn exposed as one normal, non-tool-executing DSH model step. */
import { LlmAdapter, type GenerateOptions, type StreamChunk, type ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { HarnessEvent, HarnessTurnResult } from './contracts.ts'
import { federatedError } from './harness-errors.ts'
import { MemberActivity } from './team-activity.ts'

/** Native request additions preserved with the ordinary assistant replay state. */
export interface MemberTurnResult extends HarnessTurnResult {
  readonly request: {
    readonly model: string
    readonly effort?: string
    readonly prompt: string
    readonly systemPrompt: string
    readonly sharedTools: unknown
  }
}

/** Member-only adapter; native tools are recorded, never executed a second time by DSH. */
export class TeamHarnessAdapter extends LlmAdapter {
  constructor(private readonly run: (options: GenerateOptions, emit: (event: HarnessEvent) => void,
    recordRequest: (request: MemberTurnResult['request']) => void) => Promise<MemberTurnResult>,
    private readonly observe?: (activity: MemberActivity) => void) {
    super()
  }

  override providerRetryPolicy(): ResolvedRetryPolicy {
    return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const controller = new AbortController()
    const signal = options.signal === undefined ? controller.signal : AbortSignal.any([options.signal, controller.signal])
    const queue: StreamChunk[] = []
    let wake: (() => void) | undefined
    let done = false
    const trace: HarnessEvent[] = []
    let request: MemberTurnResult['request'] | undefined
    const activity = new MemberActivity()
    this.observe?.(activity)
    const push = (chunk: StreamChunk): void => { queue.push(chunk); wake?.(); wake = undefined }
    // Start the normal stream without prose: the process view owns the live
    // narration until the final answer can be separated from tool activity.
    push({ type: 'block-start', index: 0, blockType: 'text' })
    const emit = (event: HarnessEvent): void => {
      trace.push(event)
      activity.accept(event)
      if ((event.type === 'assistant' || event.type === 'tool-started') && event.usage !== undefined) {
        push({ type: 'usage', usage: event.usage })
      }
    }
    const task = (async () => {
      try {
        const result = await this.run({ ...options, signal }, emit, value => { request = value })
        signal.throwIfAborted()
        if (result.status === 'completed') {
          const answer = activity.answer()
          const blocks = answer.length === 0
            ? [{ kind: 'text' as const, text: '[Native Harness completed without assistant text.]' }]
            : answer
          for (const [index, block] of blocks.entries()) {
            push({ type: 'block-end', index, block: { type: block.kind, text: block.text } })
          }
        }
        push({ type: 'finish', reason: result.status === 'interrupted'
          ? { kind: 'error', failure: { code: 'FEDERATED_HARNESS_INTERRUPTED', message: 'Configured member was interrupted without cancellation.' } }
          : { kind: 'stop' }, replayState: {
          response: { schema: 'dsh.team-native-turn.v1', request: result.request, binding: result.binding, process: activity.process(result.status === 'completed'), events: trace },
        } })
      } catch (error: unknown) {
        const failure = federatedError(error)
        push({ type: 'finish', reason: signal.aborted
          ? { kind: 'aborted', failure: { code: 'ABORTED', message: 'Configured member was cancelled.' } }
          : { kind: 'error', failure: { code: failure.code, message: failure.message } },
          replayState: { response: { schema: 'dsh.team-native-turn.v1', ...(request === undefined ? {} : { request }), process: activity.process(false), events: trace } },
        })
      } finally {
        done = true
        wake?.()
      }
    })()
    try {
      while (!done || queue.length > 0) {
        const chunk = queue.shift()
        if (chunk !== undefined) yield chunk
        else await new Promise<void>(resolve => { wake = resolve })
      }
    } finally {
      controller.abort()
      await task
    }
  }
}
