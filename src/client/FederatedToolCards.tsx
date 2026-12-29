/** Localized tool rows derived from the durable call and result, including replay. */

import { Fragment, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  IconChevronDownOutlineRegular, IconContextInjectionOutlineRegular,
  IconInspectOutlineRegular, IconLinkOutlineRegular, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { toolDisplay, viaBridge } from './toolDisplay.ts'
import css from './FederatedToolCards.module.css'
import { historicalMcpResultText } from '../mcp-result.ts'
import { startsWithToolImage, toolOutputParts } from './tool-output-images.ts'

/** One SGR parameter-to-class mapping for the ANSI renderer. */
const ANSI_SGR_CLASSES: Readonly<Record<number, string>> = {
  1: css.ansiBold ?? '',
  2: css.ansiDim ?? '',
  3: css.ansiItalic ?? '',
  4: css.ansiUnderline ?? '',
  9: css.ansiStrikethrough ?? '',
  30: '', 31: css.ansiRed ?? '', 32: css.ansiGreen ?? '', 33: css.ansiYellow ?? '',
  34: css.ansiBlue ?? '', 35: css.ansiMagenta ?? '', 36: css.ansiCyan ?? '', 37: css.ansiWhite ?? '',
  90: '', 91: css.ansiBrightRed ?? '', 92: css.ansiBrightGreen ?? '', 93: css.ansiBrightYellow ?? '',
  94: css.ansiBrightBlue ?? '', 95: css.ansiBrightMagenta ?? '', 96: css.ansiBrightCyan ?? '', 97: css.ansiBrightWhite ?? '',
}

/**
 * Render one string with embedded ANSI SGR sequences as styled inline spans.
 *
 * Codex's `aggregatedOutput` carries the raw terminal stream; npm and other
 * CLIs write dim, red, and reset sequences. Splitting by `ESC[…m` and
 * accumulating active classes per span reproduces the terminal's appearance
 * without a DOM pass — this is a React render, not a mutation observer.
 */
function AnsiText({ text }: { readonly text: string }) {
  if (!text.includes('\u001b[')) return <>{text}</>
  const parts = text.split(/(\u001b\[[0-9;]*m)/gu)
  const spans: ReactNode[] = []
  let active = new Set<string>()
  let buffer = ''
  const flush = (key: string): void => {
    if (buffer === '') return
    const classes = [...active].filter(name => name !== '').join(' ')
    spans.push(classes === ''
      ? <Fragment key={key}>{buffer}</Fragment>
      : <span key={key} className={classes}>{buffer}</span>)
    buffer = ''
  }
  let spanIndex = 0
  for (const part of parts) {
    const match = /^\u001b\[([0-9;]*)m$/u.exec(part)
    if (match === null) {
      buffer += part
      continue
    }
    flush(String(spanIndex++))
    const params = match[1] === '' ? ['0'] : match[1]!.split(';')
    for (const raw of params) {
      const code = Number(raw)
      if (code === 0) {
        active = new Set()
      } else if (code === 22) {
        active.delete(css.ansiBold ?? '')
        active.delete(css.ansiDim ?? '')
      } else if (code === 23) {
        active.delete(css.ansiItalic ?? '')
      } else if (code === 24) {
        active.delete(css.ansiUnderline ?? '')
      } else if (code === 29) {
        active.delete(css.ansiStrikethrough ?? '')
      } else if (code === 39) {
        for (const key of [30, 31, 32, 33, 34, 35, 36, 37, 90, 91, 92, 93, 94, 95, 96, 97]) {
          active.delete(ANSI_SGR_CLASSES[key] ?? '')
        }
      } else {
        const className = ANSI_SGR_CLASSES[code]
        if (className !== undefined && className !== '') active.add(className)
      }
    }
  }
  flush(String(spanIndex))
  return <>{spans}</>
}

type CardState = 'preparing' | 'running' | 'ok' | 'error' | 'stopped'

/** Facts one settled call carries, derived once from the durable slice. */
interface CallModel {
  readonly argsRaw: string
  readonly output: string | null
  readonly state: CardState
  readonly errorSummary: string | null
}

type FederatedBlock = ToolCallViewProps['block']

/** First physical line of a text blob. */
function firstLine(text: string): string {
  const newline = text.indexOf('\n')
  return newline === -1 ? text : text.slice(0, newline)
}

function parseArgs(argsRaw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(argsRaw)
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** Flatten durable result blocks; aligned with ui-tool's `resultText`. */
function resultText(block: FederatedBlock): string | null {
  if (!('kind' in block)) return null
  const parts: string[] = []
  for (const item of block.content) {
    parts.push(item.type === 'text' ? item.text : JSON.stringify(item, null, 2))
  }
  if (parts.length === 0 && block.error !== undefined) {
    parts.push(`${block.error.name}: ${block.error.code}`)
  }
  return parts.join('\n') || null
}

function callModel(block: FederatedBlock, mcp = false, imageOutput = false): CallModel {
  const settled = 'kind' in block
  const argsRaw = settled
    ? (block.call?.argsRaw ?? '')
    : ('argsRaw' in block ? block.argsRaw ?? '' : '')
  const state: CardState = !settled
    ? ('argsRaw' in block && block.argsRaw !== undefined ? 'running' : 'preparing')
    : block.error?.code === 'interrupted'
      ? 'stopped'
      : block.isError ? 'error' : 'ok'
  const rawOutput = resultText(block)
  const output = mcp && rawOutput !== null ? historicalMcpResultText(rawOutput) : rawOutput
  return {
    argsRaw,
    output,
    state,
    errorSummary: state === 'error' && output !== null && !(imageOutput && startsWithToolImage(output)) ? firstLine(output) : null,
  }
}

/** One `<pre>` section with a caption, the card body's only block shape. */
function PreSection(
  { caption, text, error }: { readonly caption: string; readonly text: string; readonly error?: boolean },
) {
  return (
    <section className={css.section} aria-label={caption}>
      <div className={css.sectionHeader}>{caption}</div>
      <pre className={css.pre} data-error={error === true || undefined}><AnsiText text={text} /></pre>
    </section>
  )
}

function RasterPreview({ src, t }: { readonly src: string; readonly t: PropsLocale<'federatedHarness'>['t'] }) {
  const [failed, setFailed] = useState(false)
  return failed
    ? <span className={css.imageUnavailable}>{t('card.image.unavailable')}</span>
    : <img className={css.outputImage} src={src} alt={t('card.image.alt')} onError={() => setFailed(true)} />
}

function ImageOutputSection({ output, error, t }: {
  readonly output: string
  readonly error: boolean
  readonly t: PropsLocale<'federatedHarness'>['t']
}) {
  const caption = t('card.handoff.result')
  const parts = toolOutputParts(historicalMcpResultText(output))
  return (
    <section className={css.section} aria-label={caption}>
      <div className={css.sectionHeader}>{caption}</div>
      {parts.map((part, index) => part.type === 'text'
        ? <pre key={index} className={css.pre} data-error={error || undefined}><AnsiText text={part.text} /></pre>
        : part.type === 'image'
          ? <RasterPreview key={index} src={part.src} t={t} />
          : <span key={index} className={css.imageUnavailable}>{t('card.image.unavailable')}</span>)}
    </section>
  )
}

/** Live-streaming `<pre>` section that sticks to the bottom until the user scrolls up. */
function StreamingPreSection({ caption, text }: { readonly caption: string; readonly text: string }) {
  const preRef = useRef<HTMLPreElement>(null)
  const stickRef = useRef(true)
  useEffect(() => {
    const el = preRef.current
    if (el !== null && stickRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [text])
  const handleScroll = (): void => {
    const el = preRef.current
    if (el === null) return
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 16
  }
  return (
    <section className={css.section} aria-label={caption}>
      <div className={css.sectionHeader}>{caption}</div>
      <pre ref={preRef} className={css.pre} onScroll={handleScroll}><AnsiText text={text} /></pre>
    </section>
  )
}

/** Shared disclosure chrome: leading icon swap, keyboard toggle, state dot. */
function useDisclosure(expandable: boolean, defaultExpanded = false) {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const open = expanded && expandable
  const toggle = (): void => { setExpanded(value => !value) }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!expandable || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault()
    toggle()
  }
  return { open, disclosureProps: expandable ? {
    role: 'button' as const,
    tabIndex: 0,
    'aria-expanded': open,
    onClick: toggle,
    onKeyDown,
  } : {} }
}

/** Leading disclosure slot: state icon at rest, chevron on hover or while open. */
function disclosureLeading(icon: ReactNode, state: CardState, open: boolean, expandable: boolean): ReactNode {
  if (open) return <IconChevronDownOutlineRegular className={css.chevron} />
  const lead = state === 'running' || state === 'preparing'
    ? <StateDot state="ongoing" />
    : state === 'error'
      ? <StateDot state="error" />
      : state === 'stopped'
        ? <StateDot state="warning" />
        : icon
  if (!expandable) return lead
  return (
    <>
      <span className={css.iconIdle}>{lead}</span>
      <IconChevronDownOutlineRegular className={`${css.chevron} ${css.chevronHover}`} />
    </>
  )
}

/** Visually hidden state copy for the colour-only lifecycle cues. */
function stateStatus(state: CardState, t: PropsLocale<'federatedHarness'>['t']): string {
  if (state === 'running' || state === 'preparing') return t('card.handoff.running')
  return ''
}

function harnessLabel(id: string, t: PropsLocale<'federatedHarness'>['t']): string {
  const key = `harness.${id}` as Parameters<typeof t>[0]
  const label = t(key)
  return label === key ? id : label
}

/** Extract the source harness id prefix from a projected call id (`<harness>:<nativeId>`). */
function sourceFromCallId(callId: string): string {
  const separator = callId.indexOf(':')
  return separator > 0 ? callId.slice(0, separator) : 'dsh'
}

type HandoffCardProps = ToolCallViewProps & PropsLocale<'federatedHarness'>
type PreparingHandoffProps = Extract<HandoffCardProps, { readonly phase: 'preparing' }>

/** Read buffered fragments from a DSH 0.3.x `PartialArguments` preparing block when no partial hook is injected. */
function legacyPartialText(block: PreparingHandoffProps['block']): string {
  const args: unknown = 'args' in block ? block.args : undefined
  if (typeof args !== 'object' || args === null || !('chunks' in args) || !Array.isArray(args.chunks)) return ''
  return args.chunks.filter((chunk): chunk is string => typeof chunk === 'string').join('')
}

function PreparingHandoffView({
  callId,
  streamedText,
  t,
}: {
  readonly callId: string
  readonly streamedText: string
  readonly t: PropsLocale<'federatedHarness'>['t']
}) {
  const from = sourceFromCallId(callId)
  const expandable = streamedText !== ''
  const { open, disclosureProps } = useDisclosure(expandable, true)
  const summary = streamedText === ''
    ? `${harnessLabel(from, t)} · ${t('card.handoff.streaming')}`
    : `${harnessLabel(from, t)} · ${t('card.handoff.streamingChars').replace('{count}', String(streamedText.length))}`
  return (
    <div className={css.card} data-tool="federated_handoff" data-state="preparing">
      <div className={css.row} data-expandable={expandable || undefined} {...disclosureProps}>
        <span className={css.leading}>{disclosureLeading(<IconContextInjectionOutlineRegular size={14} />, 'preparing', open, expandable)}</span>
        <span className={css.visuallyHidden}>{t('card.handoff.running')}</span>
        <span className={css.title}>{t('card.handoff.title')}</span>
        <span className={css.phaseChip}>{t('card.handoff.phase.summarize')}</span>
        <span className={css.summary}>{summary}</span>
      </div>
      {open ? (
        <div className={css.bodyWrap}>
          <StreamingPreSection caption={t('card.handoff.summary')} text={streamedText} />
        </div>
      ) : null}
    </div>
  )
}

function PreparingHandoffStreamed({
  callId,
  usePartial,
  t,
}: {
  readonly callId: string
  readonly usePartial: () => string
  readonly t: PropsLocale<'federatedHarness'>['t']
}) {
  const raw = usePartial()
  const streamedText = typeof raw === 'string' ? raw : ''
  return <PreparingHandoffView callId={callId} streamedText={streamedText} t={t} />
}

/**
 * Live streaming view during handoff summarization (`phase === 'preparing'`).
 * Subscribes to `useToolCallArgumentsPartial` when the host injects it (DSH
 * 0.4+), and degrades cleanly to buffered `PartialArguments.chunks` on older
 * Desktop hosts (e.g. DSH 0.3.x) so the slot boundary never abdicates the card.
 */
function PreparingHandoffCard(props: PreparingHandoffProps) {
  const usePartial = (props as { readonly useToolCallArgumentsPartial?: unknown }).useToolCallArgumentsPartial
  if (typeof usePartial === 'function') {
    return (
      <PreparingHandoffStreamed
        callId={props.callId}
        usePartial={usePartial as () => string}
        t={props.t}
      />
    )
  }
  return (
    <PreparingHandoffView
      callId={props.callId}
      streamedText={legacyPartialText(props.block)}
      t={props.t}
    />
  )
}

/**
 * Settled or dispatched handoff card (`phase !== 'preparing'`). Never calls
 * `useToolCallArgumentsPartial` per the `tool.call.toolview` slot contract.
 */
function SettledHandoffCard({ block, inspect, t }: Exclude<HandoffCardProps, { readonly phase: 'preparing' }>) {
  const model = callModel(block)
  const args = parseArgs(model.argsRaw) ?? {}
  const phase = args.phase === 'deliver' ? 'deliver' : 'summarize'
  const from = typeof args.from === 'string' ? args.from : typeof args.source === 'string' ? args.source : 'dsh'
  const to = typeof args.to === 'string' ? args.to : ''
  const strategy = typeof args.strategy === 'string' ? args.strategy : ''
  const prompt = typeof args.prompt === 'string' ? args.prompt : ''
  const expandable = model.output !== null || (phase === 'deliver' && prompt !== '')
  const { open, disclosureProps } = useDisclosure(expandable)
  const summaryText = model.output ?? ''
  const status = stateStatus(model.state, t)
  const summary = model.errorSummary
    ?? (phase === 'deliver'
      ? `${harnessLabel(from, t)} → ${to === '' ? '' : harnessLabel(to, t)}${strategy === '' ? '' : ` · ${strategy}`}`
      : `${harnessLabel(from, t)}${strategy === '' ? '' : ` · ${strategy}`} · ${t('card.handoff.promptChars').replace('{count}', String(prompt.length))}`)
  return (
    <div className={css.card} data-tool="federated_handoff" data-state={model.state}>
      <div className={css.row} data-expandable={expandable || undefined} {...disclosureProps}>
        <span className={css.leading}>{disclosureLeading(<IconContextInjectionOutlineRegular size={14} />, model.state, open, expandable)}</span>
        {status === '' ? null : <span className={css.visuallyHidden}>{status}</span>}
        <span className={css.title}>{t('card.handoff.title')}</span>
        <span className={css.phaseChip}>{t(phase === 'deliver' ? 'card.handoff.phase.deliver' : 'card.handoff.phase.summarize')}</span>
        <span className={css.summary} data-error={model.errorSummary !== null || undefined}>{summary}</span>
      </div>
      {open ? (
        <div className={css.bodyWrap}>
          <div className={css.facts}>
            <span className={css.fact}>
              <span className={css.factLabel}>{t('card.handoff.from')}</span>
              <span className={css.factValue}>{harnessLabel(from, t)}</span>
            </span>
            {to === '' ? null : (
              <span className={css.fact}>
                <span className={css.factLabel}>{t('card.handoff.to')}</span>
                <span className={css.factValue}>{harnessLabel(to, t)}</span>
              </span>
            )}
            {strategy === '' ? null : (
              <span className={css.fact}>
                <span className={css.factLabel}>{t('card.handoff.strategy')}</span>
                <span className={css.factValue}>{strategy}</span>
              </span>
            )}
          </div>
          {phase === 'deliver' && prompt !== ''
            ? <PreSection caption={t('card.handoff.prompt')} text={prompt} />
            : null}
          {summaryText !== ''
            ? <PreSection
              caption={phase === 'deliver' ? t('card.handoff.result') : t('card.handoff.summary')}
              text={summaryText}
              error={model.state === 'error'}
            />
            : null}
          {inspect !== undefined ? (
            <button type="button" className={css.inspectButton} onClick={inspect}>
              <IconInspectOutlineRegular />
              {t('card.generic.args')}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/**
 * The `federated_handoff` card: streams the source harness's summary live
 * during `preparing`, then settles into a compact collapsible disclosure for
 * either the summarize brief or the deliver carrier prompt.
 * @param props - keyed toolview payload plus the plugin locale seat.
 * @returns the handoff row and its disclosure.
 */
export function FederatedHandoffCard(props: HandoffCardProps) {
  return props.phase === 'preparing'
    ? <PreparingHandoffCard {...props} />
    : <SettledHandoffCard {...props} />
}

/**
 * One federated MCP tool call as a titled Chinese row: the collapsed summary
 * names the acted value (path, entry head, page window); the body shows the
 * call arguments and the tool's own output.
 * @param props - keyed toolview payload plus the plugin locale seat.
 * @returns the titled row and its disclosure.
 */
export function FederatedToolCard(
  { block, inspect, t, toolName, callId }: ToolCallViewProps & PropsLocale<'federatedHarness'>,
) {
  const bridged = viaBridge(toolName, callId)
  const spec = toolDisplay(toolName)
  const model = callModel(block, bridged, spec?.imageOutput)
  const args = parseArgs(model.argsRaw) ?? {}
  const explicitSummary = ['toolSummary', 'description']
    .map(key => (typeof args[key] === 'string' && args[key].trim() !== '' ? args[key].trim() : undefined))
    .find(value => value !== undefined)
  const summarySource = explicitSummary ?? spec?.keys
    .map(key => (typeof args[key] === 'string' || typeof args[key] === 'number' ? String(args[key]) : undefined))
    .find(value => value !== undefined && value !== '')
  const { open, disclosureProps } = useDisclosure(model.output !== null)
  const status = model.state === 'running' ? t('card.running') : ''
  if (!spec) return null
  const summary = summarySource === undefined ? model.argsRaw === '{}' ? '' : model.argsRaw.slice(0, 120) : firstLine(summarySource)
  return (
    <div className={css.card} data-tool="federated-mcp" data-state={model.state}>
      <div className={css.row} data-expandable={model.output !== null || undefined} {...disclosureProps}>
        <span className={css.leading}>{disclosureLeading(<spec.Icon size={14} />, model.state, open, model.output !== null)}
          {bridged && <span className={css.bridgeBadge} role="img" aria-label={t('card.bridge')} title={t('card.bridge')}><IconLinkOutlineRegular size={10} /></span>}
        </span>
        {status === '' ? null : <span className={css.visuallyHidden}>{status}</span>}
        <span className={css.title} title={toolName}>{t(spec.title)}</span>
        <span className={css.summary} data-error={model.errorSummary !== null || undefined}>
          {model.errorSummary ?? summary}
        </span>
      </div>
      {open ? (
        <div className={css.bodyWrap}>
          {model.argsRaw === '' ? null : <PreSection caption={t('card.generic.args')} text={model.argsRaw} />}
          {model.output !== null
            ? spec.imageOutput
              ? <ImageOutputSection output={model.output} error={model.state === 'error'} t={t} />
              : <PreSection caption={t('card.handoff.result')} text={model.output} error={model.state === 'error'} />
            : null}
          {inspect !== undefined ? (
            <button type="button" className={css.inspectButton} onClick={inspect}>
              <IconInspectOutlineRegular />
              {t('card.generic.args')}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
