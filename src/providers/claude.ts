import {
  query,
  type ElicitationRequest,
  type ElicitationResult,
  type Options,
  type PermissionMode,
  type Query,
  type SDKResultMessage,
  type SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk'
import type { Context } from '@deepseek-ai/cordis'
import { scrubbedParentEnv, type SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type {
  HarnessProvider,
  HarnessProviderInfo,
  HarnessTurnRequest,
  HarnessTurnResult,
} from '../contracts.ts'
import { ManagedClaudeProcess, claudeSpawnSpec } from './claude-process.ts'
import { assertClaudeResult, ClaudeMessageMapper } from './claude-protocol.ts'

/** Deployment-owned Claude Code process and permission settings. */
export interface ClaudeProviderConfig {
  readonly model?: string
  readonly env: Record<string, string>
  readonly permissionMode: Exclude<PermissionMode, 'plan'>
  readonly disposeGraceMs: number
}

const CLAUDE_INFO: HarnessProviderInfo = {
  id: 'claude',
  name: 'Claude Code',
  transport: 'managed-sdk',
  capabilities: [
    { id: 'native-session-resume', availability: 'native', detail: 'Claude session ids are persisted and resumed by the official Agent SDK.' },
    { id: 'shell-and-file-tools', availability: 'native', detail: 'Claude Code keeps its built-in tools, hooks, skills, and project settings.' },
    { id: 'mcp', availability: 'native', detail: 'Claude Code loads its own MCP configuration from native settings.' },
    { id: 'approvals', availability: 'bridged', detail: 'canUseTool requests use the DSH approval UI and audit log.' },
    { id: 'mcp-elicitation', availability: 'bridged', detail: 'Form and URL elicitations are presented through DSH user questions.' },
    { id: 'subagents', availability: 'native', detail: 'Claude Task/subagent activity stays inside the native session and its tool lifecycle is projected.' },
    { id: 'native-dialogs', availability: 'conditional', detail: 'Unknown native dialog kinds remain fail-closed until a typed DSH renderer is registered.' },
  ],
}

type ElicitationContent = Record<string, string | number | boolean | string[]>

function parseJsonObject(value: string | undefined): ElicitationContent | undefined {
  if (value === undefined || value.trim() === '') return
  const parsed: unknown = JSON.parse(value)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('federated-harness: MCP elicitation answer must be a JSON object')
  }
  const result: ElicitationContent = {}
  for (const [key, member] of Object.entries(parsed)) {
    if (typeof member === 'string' || typeof member === 'boolean') {
      result[key] = member
      continue
    }
    if (typeof member === 'number' && Number.isFinite(member)) {
      result[key] = member
      continue
    }
    if (Array.isArray(member) && member.every(item => typeof item === 'string')) {
      result[key] = member
      continue
    }
    throw new Error(`federated-harness: MCP elicitation field ${JSON.stringify(key)} has an unsupported value`)
  }
  return result
}

async function handleElicitation(
  request: ElicitationRequest,
  turn: HarnessTurnRequest,
  signal: AbortSignal,
): Promise<ElicitationResult> {
  if (request.mode === 'url') {
    const answer = await turn.interaction.ask({
      id: request.elicitationId ?? `mcp-${request.serverName}`,
      header: request.title ?? request.displayName ?? 'MCP authorization',
      question: request.message,
      ...(request.url === undefined ? {} : { detail: request.url }),
      options: ['Accept', 'Decline'],
      signal,
    })
    return answer.selected.includes('Accept') ? { action: 'accept' } : { action: 'decline' }
  }
  const answer = await turn.interaction.ask({
    id: request.elicitationId ?? `mcp-${request.serverName}`,
    header: request.title ?? request.displayName ?? 'MCP input',
    question: request.message,
    ...(request.requestedSchema === undefined ? {} : {
      detail: `Respond with a JSON object matching this schema:\n${JSON.stringify(request.requestedSchema, null, 2)}`,
    }),
    signal,
  })
  try {
    const content = parseJsonObject(answer.custom ?? answer.selected[0])
    return content === undefined ? { action: 'decline' } : { action: 'accept', content }
  } catch {
    return { action: 'decline' }
  }
}

async function dispose(queryHandle: Query | undefined, children: readonly SubprocessHandle[]): Promise<void> {
  const failures: Error[] = []
  try {
    queryHandle?.close()
  } catch (error: unknown) {
    failures.push(error instanceof Error ? error : new Error(String(error)))
  }
  for (const child of children) child.terminate()
  for (const child of children) {
    try {
      await child.waitForExit()
    } catch (error: unknown) {
      failures.push(error instanceof Error ? error : new Error(String(error)))
    }
    await child.done.catch(() => {})
  }
  if (failures.length === 1) throw failures[0]!
  if (failures.length > 1) throw new AggregateError(failures, 'Claude Code teardown failed')
}

/** Resumable Claude Code provider over the official Agent SDK. */
export class ClaudeManagedProvider implements HarnessProvider {
  readonly info = CLAUDE_INFO

  constructor(
    private readonly ctx: Context,
    private readonly config: ClaudeProviderConfig,
  ) {}

  async runTurn(request: HarnessTurnRequest): Promise<HarnessTurnResult> {
    const controller = new AbortController()
    const mapper = new ClaudeMessageMapper()
    const children: SubprocessHandle[] = []
    let queryHandle: Query | undefined
    const onAbort = (): void => {
      if (!controller.signal.aborted) controller.abort(request.signal.reason)
    }
    request.signal.addEventListener('abort', onAbort, { once: true })
    if (request.signal.aborted) onAbort()
    const permissionMode: PermissionMode = request.mode === 'plan' ? 'plan' : this.config.permissionMode
    const options: Options = {
      abortController: controller,
      cwd: request.cwd,
      persistSession: true,
      includePartialMessages: true,
      includeHookEvents: true,
      forwardSubagentText: true,
      permissionMode,
      tools: { type: 'preset', preset: 'claude_code' },
      env: { ...scrubbedParentEnv(), ...this.config.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'dsh-federated-harness/0.1.0' },
      ...(this.config.model === undefined ? {} : { model: this.config.model }),
      ...(request.binding === undefined ? {} : { resume: request.binding.nativeSessionId }),
      ...(permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {
        canUseTool: async (toolName, input, details) => {
          mapper.markToolStarted(details.toolUseID)
          request.emit({ type: 'tool-started', id: details.toolUseID, name: toolName, arguments: input })
          const reason = details.title ?? details.decisionReason ?? details.description
          const allowed = await request.interaction.approve({
            nativeCallId: details.toolUseID,
            toolName,
            arguments: input,
            ...(reason === undefined ? {} : { reason }),
            signal: details.signal,
          })
          return allowed
            ? { behavior: 'allow', updatedInput: input, toolUseID: details.toolUseID }
            : { behavior: 'deny', message: 'Rejected by the DeepSeek Harness approval policy.', toolUseID: details.toolUseID }
        },
      }),
      onElicitation: (elicitation, details) => handleElicitation(elicitation, request, details.signal),
      spawnClaudeCodeProcess: (spawn: SpawnOptions) => {
        const spawned = this.ctx.subprocess.spawn(claudeSpawnSpec(spawn, this.config.disposeGraceMs))
        children.push(spawned)
        return new ManagedClaudeProcess(spawned)
      },
    }

    let terminal: SDKResultMessage | undefined
    try {
      queryHandle = query({ prompt: request.handoffPrompt, options })
      for await (const message of queryHandle) {
        for (const event of mapper.accept(message)) request.emit(event)
        if (message.type === 'result') terminal = message
      }
      if (terminal === undefined) {
        throw new Error('federated-harness: Claude Code ended without a terminal result')
      }
      const status = assertClaudeResult(terminal)
      const nativeSessionId = mapper.sessionId ?? request.binding?.nativeSessionId
      if (nativeSessionId === undefined) {
        throw new Error('federated-harness: Claude Code did not report a native session id')
      }
      return {
        status,
        binding: {
          nativeSessionId,
          cursor: (request.binding?.cursor ?? 0) + mapper.cursor,
          updatedAt: new Date().toISOString(),
          ...(mapper.model === undefined ? {} : { model: mapper.model }),
        },
      }
    } finally {
      request.signal.removeEventListener('abort', onAbort)
      await dispose(queryHandle, children)
    }
  }
}
