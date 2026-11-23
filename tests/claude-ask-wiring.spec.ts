import type { Context } from '@deepseek-ai/cordis'
import type { HarnessEvent, HarnessTurnRequest } from '../src/contracts.ts'
import { describe, expect, it, vi } from 'vitest'

/** Anything the SDK mock needs to capture from one `query()` call. */
interface CapturedQuery {
  readonly options: {
    model?: string
    effort?: string
    canUseTool?: (
      toolName: string,
      input: Record<string, unknown>,
      details: { toolUseID: string; signal: AbortSignal },
    ) => Promise<{ behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string }>
  }
  readonly prompt: AsyncIterable<unknown>
  finish(): void
}

const { captured } = vi.hoisted(() => ({ captured: [] as CapturedQuery[] }))

// The provider loads the SDK through a dynamic import. The mock records the
// options so a test can invoke the permission callback the CLI would call, and
// yields one terminal result so the turn settles.
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (request: CapturedQuery) => {
    let finish!: () => void
    const ready = new Promise<void>(resolve => { finish = resolve })
    captured.push({ ...request, finish })
    const stream = (async function* () {
      await ready
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'done',
        uuid: 'result-1',
        session_id: 'native-session',
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: {},
      }
    })()
    return Object.assign(stream, { close: finish })
  },
}))

/** Minimal host face the provider reads while running a turn. */
function host(): Context {
  return {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    subprocess: { spawn: () => { throw new Error('the mocked SDK never spawns') } },
    // A real host context answers service lookups; this composition loads no
    // job service, so the answer is undefined.
    get: () => undefined,
  } as unknown as Context
}

/** One turn request carrying the given interaction bridge. */
function turn(
  interaction: HarnessTurnRequest['interaction'],
  emit: (event: HarnessEvent) => void = () => {},
): HarnessTurnRequest {
  return {
    prompt: 'ask me something',
    images: [],
    currentMessages: [],
    cwd: '/tmp',
    mode: 'default',
    permission: { sandbox: 'workspace-write', approval: 'on-request', network: true, autoApprove: false },
    signal: new AbortController().signal,
    interaction,
    emit,
    steering: () => {},
  }
}

describe('ClaudeManagedProvider model options', () => {
  it.each(['medium', undefined] as const)('passes model and preserves effort %s at the SDK boundary', async effort => {
    const { ClaudeManagedProvider } = await import('../src/providers/claude.ts')
    const provider = new ClaudeManagedProvider(host(), { models: [], env: {}, disposeGraceMs: 1_000 })
    const model = 'deepseek-v4.1-flash'
    captured.length = 0
    const running = provider.runTurn({ ...turn(undefined), model, ...(effort === undefined ? {} : { effort }) })
    await vi.waitFor(() => expect(captured).toHaveLength(1))
    const query = captured[0]!
    query.finish()
    await expect(running).resolves.toMatchObject({ status: 'completed' })
    expect(query.options.model).toBe(model)
    if (effort === undefined) expect(query.options).not.toHaveProperty('effort')
    else expect(query.options.effort).toBe(effort)
  })
})

describe('ClaudeManagedProvider AskUserQuestion bridge', () => {
  it('asks the DSH question service instead of the approval chain, and returns the answer to the product', async () => {
    const { ClaudeManagedProvider } = await import('../src/providers/claude.ts')
    const provider = new ClaudeManagedProvider(host(), { models: [], env: {}, disposeGraceMs: 1_000 })
    const asks: unknown[] = []
    const approvals: unknown[] = []
    captured.length = 0

    const running = provider.runTurn(turn({
      approve: async (input) => { approvals.push(input); return true },
      ask: async (input) => {
        asks.push(input)
        return { selected: ['Zoom to 0–80%'] }
      },
    }))
    await vi.waitFor(() => expect(captured).toHaveLength(1))

    const canUseTool = captured.at(-1)?.options.canUseTool
    expect(canUseTool).toBeDefined()

    const decision = await canUseTool?.(
      'AskUserQuestion',
      {
        questions: [{
          question: 'Which axis range?',
          header: '标注方式',
          options: [
            { label: 'Keep 0–100%', description: 'Full range.' },
            { label: 'Zoom to 0–80%', description: 'Shows the gap.' },
          ],
        }],
      },
      { toolUseID: 'toolu_ask', signal: new AbortController().signal },
    )

    // The question reached the user, with the product's own option text.
    expect(asks).toEqual([{
      id: 'toolu_ask-0',
      question: 'Which axis range?',
      header: '标注方式',
      options: [
        { label: 'Keep 0–100%', description: 'Full range.' },
        { label: 'Zoom to 0–80%', description: 'Shows the gap.' },
      ],
      signal: expect.any(AbortSignal),
    }])
    // And the approval chain never saw it: a question is not an authorization.
    expect(approvals).toEqual([])
    expect(decision).toEqual({
      behavior: 'allow',
      toolUseID: 'toolu_ask',
      updatedInput: {
        questions: [{
          question: 'Which axis range?',
          header: '标注方式',
          options: [
            { label: 'Keep 0–100%', description: 'Full range.' },
            { label: 'Zoom to 0–80%', description: 'Shows the gap.' },
          ],
        }],
        answers: { 'Which axis range?': 'Zoom to 0–80%' },
      },
    })
    captured.at(-1)!.finish()
    await running
    await provider.dispose()
  })

  it('still sends every other tool to the approval chain', async () => {
    const { ClaudeManagedProvider } = await import('../src/providers/claude.ts')
    const provider = new ClaudeManagedProvider(host(), { models: [], env: {}, disposeGraceMs: 1_000 })
    const asks: unknown[] = []
    const approvals: unknown[] = []
    captured.length = 0

    const running = provider.runTurn(turn({
      approve: async (input) => { approvals.push(input); return true },
      ask: async (input) => { asks.push(input); return { selected: [] } },
    }))
    await vi.waitFor(() => expect(captured).toHaveLength(1))

    const decision = await captured.at(-1)?.options.canUseTool?.(
      'Write',
      { file_path: '/tmp/x', content: 'y' },
      { toolUseID: 'toolu_write', signal: new AbortController().signal },
    )

    expect(asks).toEqual([])
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({ nativeCallId: 'toolu_write', toolName: 'Write' })
    expect(decision).toEqual({
      behavior: 'allow',
      toolUseID: 'toolu_write',
      updatedInput: { file_path: '/tmp/x', content: 'y' },
    })
    captured.at(-1)!.finish()
    await running
    await provider.dispose()
  })
})

describe('ClaudeManagedProvider AskUserQuestion under bypassPermissions', () => {
  it('still installs the callback, so a full-access turn can ask a question', async () => {
    const { ClaudeManagedProvider } = await import('../src/providers/claude.ts')
    const provider = new ClaudeManagedProvider(host(), { models: [], env: {}, disposeGraceMs: 1_000 })
    const asks: unknown[] = []
    const approvals: unknown[] = []
    captured.length = 0

    const running = provider.runTurn({
      ...turn({
        approve: async (input) => { approvals.push(input); return true },
        ask: async (input) => { asks.push(input); return { selected: ['A'] } },
      }),
      permission: { sandbox: 'danger-full-access', approval: 'never', network: true, autoApprove: false },
    })
    await vi.waitFor(() => expect(captured).toHaveLength(1))

    const options = captured.at(-1)?.options as { canUseTool?: unknown; allowDangerouslySkipPermissions?: boolean }
    // The mode keeps its own semantics...
    expect(options.allowDangerouslySkipPermissions).toBe(true)
    // ...and the callback exists anyway, because a question is not an approval.
    expect(options.canUseTool).toBeDefined()

    const decision = await (options.canUseTool as NonNullable<CapturedQuery['options']['canUseTool']>)(
      'AskUserQuestion',
      { questions: [{ question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }] },
      { toolUseID: 'toolu_bp', signal: new AbortController().signal },
    )
    expect(asks).toHaveLength(1)
    expect(decision).toMatchObject({ behavior: 'allow', updatedInput: { answers: { 'Pick one': 'A' } } })

    // Another tool is allowed by the mode itself, without an approval request.
    await (options.canUseTool as NonNullable<CapturedQuery['options']['canUseTool']>)(
      'Write',
      { file_path: '/tmp/x', content: 'y' },
      { toolUseID: 'toolu_write', signal: new AbortController().signal },
    )
    expect(approvals).toEqual([])
    captured.at(-1)!.finish()
    await running
    await provider.dispose()
  })
})
