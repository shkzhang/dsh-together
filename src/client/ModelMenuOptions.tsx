/**
 * Render `conversation.input.model.options` entries inside the Together model
 * menu. Official `ui-model-selection` declares the child slot, so a shadowing
 * `conversation.input.model` registration cannot re-declare it; reading the
 * slot registry directly preserves official options (such as Agent Teams) while
 * degrading cleanly on DSH builds that omit the slot or registry hooks.
 * @module dsh-federated-harness/client/ModelMenuOptions
 */
import { Component, createElement, useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'

/** Minimal registry shape of one `conversation.input.model.options` entry. */
export interface ModelMenuOptionEntry {
  readonly component: unknown
  readonly options: { readonly id?: string; readonly order?: number; readonly priority?: number }
  readonly inject?: ((...args: never[]) => Record<string, unknown>) | undefined
  readonly children?: Readonly<Record<string, unknown>> | undefined
  readonly locale?: string | undefined
}

/** Bound host services used to read and localize model-menu option entries. */
export interface ModelMenuOptionsHost {
  readonly entries: () => readonly ModelMenuOptionEntry[]
  readonly subscribe?: (listener: () => void) => () => void
  readonly translate: (namespace: string) => unknown
}

/** Owner props defined by `conversation.input.model.options`. */
export interface ModelMenuOptionOwnerProps {
  readonly locked: boolean
  readonly dismiss: () => void
  readonly reportFailure: (message: string) => void
}

const SLOT_NAME = 'conversation.input.model.options'
const EMPTY_ENTRIES: readonly ModelMenuOptionEntry[] = Object.freeze([])

function noopSubscribe(): () => void {
  return () => {}
}

function emptyEntries(): readonly ModelMenuOptionEntry[] {
  return EMPTY_ENTRIES
}

function renderNoSlot(): null {
  return null
}

function isComponent(value: unknown): value is ComponentType<Record<string, unknown>> {
  return typeof value === 'function' || (typeof value === 'object' && value !== null && '$$typeof' in value)
}

function sameEntries(
  previous: readonly ModelMenuOptionEntry[],
  next: readonly ModelMenuOptionEntry[],
): boolean {
  return previous.length === next.length && previous.every((entry, index) => {
    const candidate = next[index]
    return candidate === entry || (
      candidate !== undefined
      && candidate.component === entry.component
      && candidate.locale === entry.locale
      && candidate.inject === entry.inject
      && candidate.children === entry.children
      && candidate.options?.id === entry.options?.id
    )
  })
}

/**
 * Create a version-safe reader for `conversation.input.model.options`.
 * @param slots - Client slot registry (may omit `entriesOfSlot` or `subscribe` on older builds).
 * @param locale - Client locale service (may omit `bind` in minimal test harnesses).
 * @returns A host adapter, or `undefined` when the registry cannot enumerate slot entries.
 */
export function createModelMenuOptionsHost(slots: object, locale: object): ModelMenuOptionsHost | undefined {
  if (!('entriesOfSlot' in slots) || typeof slots.entriesOfSlot !== 'function') return undefined
  const query = slots.entriesOfSlot.bind(slots) as (key: string) => readonly ModelMenuOptionEntry[]
  const subscribeSlot = 'subscribe' in slots && typeof slots.subscribe === 'function'
    ? slots.subscribe.bind(slots) as (key: string, listener: () => void) => () => void
    : undefined
  const bindLocale = 'bind' in locale && typeof locale.bind === 'function'
    ? locale.bind.bind(locale) as (namespace: string) => unknown
    : undefined
  let cached: readonly ModelMenuOptionEntry[] = EMPTY_ENTRIES
  let initialized = false
  let dirty = true
  const read = (): readonly ModelMenuOptionEntry[] => {
    // Only re-query when uninitialized or after a subscription change; hosts without subscribe stay pinned to their initial snapshot.
    if (initialized && !dirty) return cached
    let next: readonly ModelMenuOptionEntry[]
    try {
      const raw = query(SLOT_NAME)
      next = Array.isArray(raw) ? raw : EMPTY_ENTRIES
    } catch {
      // Older or custom hosts without the declared option slot return no options.
      next = EMPTY_ENTRIES
    }
    initialized = true
    dirty = false
    if (!sameEntries(cached, next)) cached = next
    return cached
  }
  return {
    entries: read,
    ...(subscribeSlot === undefined ? {} : {
      subscribe: (listener: () => void) => subscribeSlot(SLOT_NAME, () => {
        dirty = true
        read()
        listener()
      }),
    }),
    translate: namespace => bindLocale === undefined ? ((key: string) => key) : bindLocale(namespace),
  }
}

interface BoundaryProps {
  readonly children: ReactNode
}

/** Isolates a failing option component so the Harness selector stays usable. */
class OptionBoundary extends Component<BoundaryProps, { readonly failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  override render(): ReactNode {
    return this.state.failed ? null : this.props.children
  }
}

function OptionItem({ entry, host, sessionId, runtime, owner }: {
  readonly entry: ModelMenuOptionEntry
  readonly host: ModelMenuOptionsHost
  readonly sessionId: string
  readonly runtime: Readonly<Record<string, unknown>>
  readonly owner: ModelMenuOptionOwnerProps
}): ReactNode {
  const injected = useMemo(
    () => entry.inject?.(...([sessionId] as never[])) ?? {},
    [entry, sessionId],
  )
  const t = useMemo(
    () => host.translate(entry.locale ?? 'model'),
    [host, entry.locale],
  )
  if (!isComponent(entry.component)) return null
  const props: Record<string, unknown> = {
    ...runtime,
    ...injected,
    sessionId,
    locked: owner.locked,
    dismiss: owner.dismiss,
    reportFailure: owner.reportFailure,
    renderSlot: renderNoSlot,
    t,
  }
  return createElement(OptionBoundary, { children: createElement(entry.component, props) })
}

/**
 * Render all compatible `conversation.input.model.options` entries for one Session.
 * @param props - Bound host adapter, Session id, forwarded runtime props, and owner callbacks.
 * @returns Rendered option items, or `null` when no compatible entries are registered.
 */
export function ModelMenuOptions({ host, sessionId, runtime, owner, excludeIds }: {
  readonly host: ModelMenuOptionsHost | undefined
  readonly sessionId: string
  readonly runtime: Readonly<Record<string, unknown>>
  readonly owner: ModelMenuOptionOwnerProps
  readonly excludeIds?: readonly string[] | undefined
}): ReactNode {
  const entries = useSyncExternalStore(
    host?.subscribe ?? noopSubscribe,
    host?.entries ?? emptyEntries,
    host?.entries ?? emptyEntries,
  )
  if (host === undefined || entries.length === 0) return null
  const excluded = excludeIds === undefined || excludeIds.length === 0 ? undefined : new Set(excludeIds)
  const renderable = entries.filter(entry =>
    entry.children === undefined
    && isComponent(entry.component)
    && (excluded === undefined
      || (entry.options.id === undefined || !excluded.has(entry.options.id))
      && (entry.locale === undefined || !excluded.has(entry.locale))),
  )
  if (renderable.length === 0) return null
  return renderable.map((entry, index) => (
    <OptionItem
      key={entry.options.id ?? `option-${index}`}
      entry={entry}
      host={host}
      sessionId={sessionId}
      runtime={runtime}
      owner={owner}
    />
  ))
}
