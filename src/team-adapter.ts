/** A native Harness turn exposed as one normal, non-tool-executing DSH model step. */
import { LlmAdapter, type GenerateOptions, type StreamChunk, type ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { HarnessEvent, HarnessTurnResult } from './contracts.ts'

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
    recordRequest: (request: MemberTurnResult['request']) => void) => Promise<MemberTurnResult>) {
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
    const blocks = new Map<string, { index: number; type: 'text' | 'reasoning'; text: string }>()
    const push = (chunk: StreamChunk): void => { queue.push(chunk); wake?.(); wake = undefined }
    const delta = (id: string, type: 'text' | 'reasoning', text: string): void => {
      const key = `${id}/${type}`
      let block = blocks.get(key)
      if (block === undefined) {
        block = { index: blocks.size, type, text: '' }
        blocks.set(key, block)
        push({ type: 'block-start', index: block.index, blockType: type })
      }
      block.text += text
      push(type === 'text' ? { type: 'text-delta', index: block.index, text } : { type: 'reasoning-delta', index: block.index, text })
    }
    const emit = (event: HarnessEvent): void => {
      trace.push(event)
      if (event.type === 'assistant-delta') delta(event.id, event.channel === 'reasoning' ? 'reasoning' : 'text', event.text)
      if (event.type === 'assistant') {
        for (const type of ['text', 'reasoning'] as const) {
          const text = event.content.flatMap(block => block.type === type ? [block.text] : []).join('\n')
          const previous = blocks.get(`${event.id}/${type}`)?.text ?? ''
          if (text.startsWith(previous) && text.length > previous.length) delta(event.id, type, text.slice(previous.length))
          else if (text !== previous) {
            const block = blocks.get(`${event.id}/${type}`)
            if (block !== undefined) block.text = text
          }
        }
        if (event.usage !== undefined) push({ type: 'usage', usage: event.usage })
      }
    }
    const closeBlocks = (): void => {
      for (const block of blocks.values()) push({ type: 'block-end', index: block.index, block: { type: block.type, text: block.text } })
    }
    const task = (async () => {
      try {
        const result = await this.run({ ...options, signal }, emit, value => { request = value })
        signal.throwIfAborted()
        if (blocks.size === 0 && result.status === 'completed') delta('dsh-member-completion', 'text', '[Native Harness completed without assistant text.]')
        closeBlocks()
        push({ type: 'finish', reason: result.status === 'interrupted'
          ? { kind: 'aborted', failure: { code: 'ABORTED', message: 'Configured member was interrupted.' } }
          : { kind: 'stop' }, replayState: {
          response: { schema: 'dsh.team-native-turn.v1', request: result.request, binding: result.binding, events: trace },
        } })
      } catch (error: unknown) {
        closeBlocks()
        push({ type: 'finish', reason: signal.aborted
          ? { kind: 'aborted', failure: { code: 'ABORTED', message: 'Configured member was cancelled.' } }
          : { kind: 'error', failure: { code: 'FEDERATED_MEMBER_ERROR', message: error instanceof Error ? error.message : String(error) } },
          replayState: { response: { schema: 'dsh.team-native-turn.v1', ...(request === undefined ? {} : { request }), events: trace } },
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
