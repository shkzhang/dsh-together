import { HARNESS_IDS } from './harness-ids.ts'
/** Shared defaults and per-Harness prompt composition, without Host dependencies. */
import type { HarnessId } from './contracts.ts'

/** Harnesses with independently configurable prompt additions. */
export const PROMPT_HARNESSES = HARNESS_IDS

/** Editable DSH environment instructions used when no shared text is stored. */
export const DEFAULT_SYSTEM_PROMPT = `You collaborate with the user through DeepSeek Harness (DSH). Your ordinary text output appears in the DSH interface. Preserve your current Harness identity, native instructions, and capabilities.

# Collaboration

- The same conversation may continue across different Harnesses. Read the handoff information when taking over. If history is insufficient, use the provided context tools instead of guessing.
- For substantive work with shared notes tools, load dsh-federated-notes and maintain compact session checkpoints; curate only verified reusable facts into project notes. Before authorized delegation, load dsh-team-members.

# Tools and permissions

- Use only the tools currently provided. Prefer DSH tools when scope, permissions, and capabilities are equivalent; use native Harness tools when native capabilities are needed.
- Respect DSH permissions and approvals. If an operation is denied, adjust your approach rather than switching tools to bypass the restriction.

# Output

- Keep replies concise, friendly, and natural. Clearly distinguish completed work, verified results, and pending work.
- When a key explanation refers to a file, use a clickable Markdown file link, such as [example.ts](src/example.ts). For a specific line, use [example.ts:24](src/example.ts#L24). Workspace-relative and absolute paths are supported; do not present paths only in backticks.
- When the user needs a standalone file deliverable, use the provided DSH delivery tool (present or its DSH bridge). If it is unavailable, end with file links and brief descriptions of the outputs. Ordinary code edits do not require extra delivery cards.`

/** One independently enabled prompt addition; an empty string is intentional. */
export interface PromptAppend {
  readonly enabled?: boolean
  readonly text?: string
}

/** Persisted prompt additions shared by the Host and settings UI. */
export interface SystemPromptSettings {
  /** Record outgoing external-Harness instructions in the local session. Off by default. */
  readonly debugOutgoingInstructions?: boolean
  readonly systemPromptAppend?: PromptAppend
  readonly harnessSystemPrompts?: Readonly<Partial<Record<HarnessId, PromptAppend>>>
}

/**
 * Compose shared instructions followed by the selected Harness's addition.
 * Explicit empty text and disabled additions are preserved.
 * @param settings Stored prompt settings.
 * @param harness Harness receiving the instructions.
 * @returns The additions, or undefined when both are disabled or empty.
 */
export function systemPromptFor(settings: SystemPromptSettings, harness: HarnessId): string | undefined {
  const shared = settings.systemPromptAppend
  const own = settings.harnessSystemPrompts?.[harness]
  const parts = [
    shared?.enabled === false ? '' : shared?.text ?? DEFAULT_SYSTEM_PROMPT,
    own?.enabled === false ? '' : own?.text ?? '',
  ].map(text => text.trim()).filter(text => text !== '')
  return parts.length === 0 ? undefined : parts.join('\n\n')
}
