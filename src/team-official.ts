/** Public service vocabulary shared with the official activation-based runtime. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { TeamPermissionMode } from './team-settings.ts'
import type { ApprovalPolicy, SandboxMode } from './permissions.ts'

interface MemberPermissionPresets {
  resolve(name: string): { sandbox: SandboxMode; approval: ApprovalPolicy }
  set(session: Agent['session'], name: string): void
}

/** Pin a new member's user-selected mode after the official delegation seed.
 * @param agent The new member, before its first turn.
 * @param mode The trusted saved selection, absent for legacy templates.
 */
export function applyMemberPermission(agent: Agent, mode: TeamPermissionMode | undefined): void {
  if (mode === undefined) return
  if (mode === 'auto-approve') {
    const lookup = agent.ctx as { get(name: string): unknown }
    const presets = lookup.get('permissionPresets') as MemberPermissionPresets | undefined
    const spec = presets?.resolve(mode)
    if (presets === undefined || spec?.sandbox !== 'workspace-write' || spec.approval !== 'ask') {
      throw new Error('Member automatic approval requires a workspace-write automatic approval preset.')
    }
    presets.set(agent.session, mode)
    return
  }
  agent.session.append('sandbox/mode', { mode, source: 'delegation' })
  agent.session.append('approval/policy', { policy: 'never', source: 'delegation' })
}

/** @param agent Unpublished official child. @param selection Model route fixed before step preparation. */
export function selectMemberModel(agent: Agent, selection: { provider: string; model: string; reasoningEffort?: ReasoningEffortId }): void {
  const child = agent as Agent & { readonly model?: { select(value: typeof selection): void } }
  if (typeof child.model?.select !== 'function') throw new Error('Configured members require the official Agent model selection API (DSH 0.2.2 or newer).')
  child.model.select(selection)
}

interface MemberPreparation {
  readonly sessionId: SessionId
  readonly cwd: string
  readonly parent: Agent
  readonly signal: AbortSignal
}

/** The released activation API differs from the reference checkout's one-shot API. */
interface MemberActivation {
  provider: string
  label: string
  delivery: 'parent'
  signal: AbortSignal
}

interface MemberActivationRequest {
  parent: Agent
  prompt: { type: 'text'; text: string }[]
  maxDepth: number
}

export interface MemberSubagents {
  rootOf?(parent: Agent): Agent
  interrupt(target: SessionId, authority: { kind: 'ancestor'; agent: Agent }): void
  registerProvider(provider: {
    name: string
    capabilities: { agentOptions: boolean; agentPreset: boolean; cwd: boolean; outputSchema: boolean; depthLimit: boolean }
    inheritsParentContext: boolean
    prepareContinuable(request: MemberPreparation): Promise<Record<string, never>>
  }): () => void
  startActivation(spec: MemberActivation & ({ request: MemberActivationRequest } | (MemberActivationRequest & { name: string }))):
    Promise<{ childId: SessionId; name?: string }>
}

/** Only public Team operations are used; no roster or lifecycle internals are patched. */
export interface MemberTeams {
  tryMembership(agent: Agent): { role: 'lead' | 'teammate' } | undefined
  spawnTeammate(agent: Agent, request: {
    name: string
    description: string
    prompt: { type: 'text'; text: string }[]
    provider: string
    context: 'fresh'
    signal: AbortSignal
  }): Promise<{ member: { id: SessionId; name: string } }>
}

/** @param ctx Plugin scope. @returns Released services or an actionable version error. */
export function officialMemberServices(ctx: Context): { subagents: MemberSubagents; teams: MemberTeams | undefined } {
  const lookup = ctx as { get(name: string): unknown }
  const subagents = lookup.get('subagents') as MemberSubagents | undefined
  const teams = lookup.get('agentTeams') as MemberTeams | undefined
  if (typeof subagents?.startActivation !== 'function' || typeof subagents.registerProvider !== 'function') {
    throw new Error('Configured members require the official activation-based subagent service (DSH 0.2.2 or newer).')
  }
  if (teams !== undefined && (typeof teams.tryMembership !== 'function' || typeof teams.spawnTeammate !== 'function')) {
    if (typeof subagents.rootOf === 'function') return { subagents, teams: undefined }
    throw new Error('The installed Agent Teams service does not support configured members.')
  }
  return { subagents, teams }
}
