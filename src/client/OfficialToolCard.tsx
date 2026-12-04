/**
 * Render one configured member's recorded tool call with the Desktop's own
 * registered Tool card. The official Tool tree owns the `tool.call.toolview`
 * slot, so a plugin cannot render it through `renderSlot`; this module reads
 * the same registrations from the slot registry and supplies the owner props
 * the tree would supply. Cards that need slots of their own, unknown tools and
 * render failures fall back to the caller's plain row.
 * @module dsh-federated-harness/client/OfficialToolCard
 */
import { Component, createElement, type ComponentType, type ReactNode } from 'react'
import { PartialArguments } from './partial-arguments.ts'

/** Registry face of one registered atomic Tool view. */
export interface ToolviewEntry {
  readonly component: unknown
  readonly options: { readonly key?: string }
  readonly inject?: ((...args: never[]) => Record<string, unknown>) | undefined
  readonly children?: Readonly<Record<string, unknown>> | undefined
  readonly locale?: string | undefined
}

/** Host services the cards read, bound once by the plugin. */
export interface OfficialToolCards {
  /** @param name - card-facing tool name. @returns the registered view, if any. */
  readonly entryFor: (name: string) => ToolviewEntry | undefined
  /** @param namespace - dictionary namespace of a card. @returns its bound translator. */
  readonly translate: (namespace: string) => unknown
  /** @returns the Host account home for `~` display. */
  readonly home: () => string | undefined
}

/**
 * Props the chat node received, passed on to the card: root-provided hooks
 * (sessions, context menu, …) reach every slot component this way, and the
 * named owner props are the ones the official Tool tree hands its views.
 */
export interface ToolCardChatProps {
  readonly [prop: string]: unknown
  readonly sessionId?: string | undefined
  readonly cwd?: string | undefined
  readonly openFile?: ((path: string, options?: unknown) => void) | undefined
  readonly loadImage?: unknown
  readonly useDisclosure?: unknown
  readonly useContextMenu?: unknown
}

/** One recorded member call. */
export interface RecordedToolCall {
  readonly callId: string
  readonly name: string
  readonly args: string
  readonly output?: string | undefined
  readonly isError?: boolean | undefined
  readonly content?: readonly import('@deepseek-ai/dsh-llm').ContentBlock[]
  readonly meta?: unknown
  readonly turn: number
  readonly step: number
}

interface BoundaryProps {
  readonly fallback: ReactNode
  readonly children: ReactNode
}

/** Shows the plain row when a Desktop card cannot render a recorded call. */
class CardBoundary extends Component<BoundaryProps, { readonly failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

/** Placeholder for child slots a recorded call cannot own; such cards are skipped before this is reached. */
function renderNoSlot(): null {
  return null
}

function isComponent(value: unknown): value is ComponentType<Record<string, unknown>> {
  return typeof value === 'function' || (typeof value === 'object' && value !== null && '$$typeof' in value)
}

/**
 * @param call - the recorded call.
 * @returns the phase and block the Tool tree would pass for this stage.
 */
export function toolCardBlock(call: RecordedToolCall): Record<string, unknown> {
  const argsRaw = call.args === '' ? '{}' : call.args
  const args = PartialArguments.fromText(argsRaw)
  if (call.output === undefined) {
    return { phase: 'start', block: { phase: 'start', callId: call.callId, name: call.name, turn: call.turn, step: call.step,
      time: 0, subCalls: [], args, argsRaw } }
  }
  return { phase: 'result', block: {
    kind: 'tool-result', seq: 0, time: 0, callId: call.callId, name: call.name, args,
    call: { name: call.name, argsRaw }, callTime: null,
    content: call.content ?? [{ type: 'text', text: call.output }], isError: call.isError === true,
    ...(call.isError === true ? { error: { name: 'ExternalHarnessToolError', code: 'EXTERNAL_TOOL_FAILED' } } : {}),
    ...(call.meta === undefined ? {} : { meta: call.meta }),
    subCalls: [],
  } }
}

/**
 * @param props - the recorded call, the bound host services, the chat-node owner props and the fallback row.
 * @returns the Desktop's card for this call, or the fallback.
 */
export function OfficialToolCard({ call, cards, chat, fallback }: {
  readonly call: RecordedToolCall
  readonly cards: OfficialToolCards | undefined
  readonly chat: ToolCardChatProps
  readonly fallback: ReactNode
}): ReactNode {
  const entry = call.name === '' ? undefined : cards?.entryFor(call.name)
  if (cards === undefined || entry === undefined || entry.children !== undefined || !isComponent(entry.component)
    || chat.openFile === undefined || chat.useDisclosure === undefined || chat.loadImage === undefined) return fallback
  const injected = chat.sessionId === undefined ? {} : entry.inject?.(...([chat.sessionId] as never[])) ?? {}
  const props: Record<string, unknown> = {
    ...chat,
    ...injected,
    ...toolCardBlock(call),
    callId: call.callId,
    toolName: call.name,
    cwd: chat.cwd,
    home: cards.home(),
    openFile: chat.openFile,
    loadImage: chat.loadImage,
    useDisclosure: chat.useDisclosure,
    ...(chat.useContextMenu === undefined ? {} : { useContextMenu: chat.useContextMenu }),
    ...(chat.sessionId === undefined ? {} : { sessionId: chat.sessionId }),
    renderSlot: renderNoSlot,
    t: cards.translate(entry.locale ?? 'conversation'),
  }
  return createElement(CardBoundary, { fallback, children: createElement(entry.component, props) })
}

/**
 * @param slots - the client slot registry.
 * @returns a lookup of registered Tool views, or undefined on a Desktop without the registry query.
 */
export function toolviewLookup(slots: object): ((name: string) => ToolviewEntry | undefined) | undefined {
  if (!('entriesOfSlot' in slots) || typeof slots.entriesOfSlot !== 'function') return undefined
  const query = slots.entriesOfSlot.bind(slots) as (key: string) => readonly ToolviewEntry[]
  return name => query('tool.call.toolview').find(entry => entry.options.key === name)
}
