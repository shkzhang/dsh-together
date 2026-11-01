/**
 * Keyed toolviews for the plugin's own synthetic and MCP tool calls: the
 * `federated_handoff` card (summarize + deliver phases) and the federated MCP
 * tools (`dsh_context_read`, `dsh_notes_*`, `dsh_open_file`) render with
 * Chinese titles, structured facts, and a bounded disclosure — instead of the
 * generic raw-name row. The durable call slice is the only input; every view
 * is replay-stable.
 * @module dsh-federated-harness/client/FederatedToolCards
 */

import { Fragment, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  IconBrowseOutlineRegular, IconChevronDownOutlineRegular, IconContextInjectionOutlineRegular,
  IconEditOutlineRegular, IconInspectOutlineRegular, IconSkillOutlineRegular, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import css from './FederatedToolCards.module.css'
import { historicalMcpResultText } from '../mcp-result.ts'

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

function callModel(block: FederatedBlock, mcp = false): CallModel {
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
    errorSummary: state === 'error' && output !== null ? firstLine(output) : null,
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

/** Shared disclosure chrome: leading icon swap, keyboard toggle, state dot. */
function useDisclosure(expandable: boolean) {
  const [expanded, setExpanded] = useState(false)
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
  const lead = state === 'running'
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
  if (state === 'running') return t('card.handoff.running')
  return ''
}

function harnessLabel(id: string, t: PropsLocale<'federatedHarness'>['t']): string {
  const key = `harness.${id}` as Parameters<typeof t>[0]
  const label = t(key)
  return label === key ? id : label
}

/**
 * The `federated_handoff` card: summarize phase shows the source harness's
 * brief as the card body; deliver phase shows the complete prompt that was
 * sent to the target harness plus the carrier facts.
 * @param props - keyed toolview payload plus the plugin locale seat.
 * @returns the handoff row and its disclosure.
 */
export function FederatedHandoffCard({ block, inspect, t }: ToolCallViewProps & PropsLocale<'federatedHarness'>) {
  const model = callModel(block)
  const args = parseArgs(model.argsRaw) ?? {}
  const phase = args.phase === 'deliver' ? 'deliver' : 'summarize'
  const from = typeof args.from === 'string' ? args.from : typeof args.source === 'string' ? args.source : 'dsh'
  const to = typeof args.to === 'string' ? args.to : ''
  const strategy = typeof args.strategy === 'string' ? args.strategy : ''
  const prompt = typeof args.prompt === 'string' ? args.prompt : ''
  const { open, disclosureProps } = useDisclosure(model.output !== null || prompt !== '')
  const summaryText = model.output ?? ''
  const status = model.state === 'running' ? stateStatus(model.state, t) : ''
  const summary = model.errorSummary
    ?? (phase === 'deliver'
      ? `${harnessLabel(from, t)} → ${to === '' ? '' : harnessLabel(to, t)}${strategy === '' ? '' : ` · ${strategy}`}`
      : `${harnessLabel(from, t)}${strategy === '' ? '' : ` · ${strategy}`} · ${String(prompt.length)} 字符提示词`)
  return (
    <div className={css.card} data-tool="federated_handoff" data-state={model.state}>
      <div className={css.row} data-expandable={model.output !== null || undefined} {...disclosureProps}>
        <span className={css.leading}>{disclosureLeading(<IconContextInjectionOutlineRegular size={14} />, model.state, open, model.output !== null)}</span>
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

/** Kind registry: which Chinese title and glyph one federated MCP tool uses. */
interface McpToolKind {
  readonly titleKey: 'card.contextRead.title' | 'card.notesRead.title' | 'card.notesWrite.title'
  | 'card.notesAppend.title' | 'card.openFile.title'
  readonly icon: ReactNode
  /** Argument keys whose first line becomes the collapsed summary, in order. */
  readonly summaryKeys: readonly string[]
}

const MCP_KINDS: Readonly<Record<string, McpToolKind>> = {
  context: { titleKey: 'card.contextRead.title', icon: <IconBrowseOutlineRegular size={14} />, summaryKeys: ['offset', 'limit'] },
  notesRead: { titleKey: 'card.notesRead.title', icon: <IconSkillOutlineRegular size={14} />, summaryKeys: [] },
  notesWrite: { titleKey: 'card.notesWrite.title', icon: <IconEditOutlineRegular size={14} />, summaryKeys: ['content'] },
  notesAppend: { titleKey: 'card.notesAppend.title', icon: <IconSkillOutlineRegular size={14} />, summaryKeys: ['heading', 'entry'] },
  openFile: { titleKey: 'card.openFile.title', icon: <IconBrowseOutlineRegular size={14} />, summaryKeys: ['path'] },
}

/**
 * One federated MCP tool call as a titled Chinese row: the collapsed summary
 * names the acted value (path, entry head, page window); the body shows the
 * call arguments and the tool's own output.
 * @param props - keyed toolview payload plus the plugin locale seat.
 * @returns the titled row and its disclosure.
 */
function McpToolCardBody(
  { block, inspect, t, kind }: ToolCallViewProps & PropsLocale<'federatedHarness'> & { readonly kind: string },
) {
  const model = callModel(block, true)
  const spec = MCP_KINDS[kind] ?? { titleKey: 'card.openFile.title' as const, icon: <IconBrowseOutlineRegular size={14} />, summaryKeys: [] }
  const args = parseArgs(model.argsRaw) ?? {}
  const summarySource = spec.summaryKeys
    .map(key => (typeof args[key] === 'string' ? String(args[key]) : undefined))
    .find(value => value !== undefined && value !== '')
  const { open, disclosureProps } = useDisclosure(model.output !== null)
  const status = model.state === 'running' ? stateStatus(model.state, t) : ''
  return (
    <div className={css.card} data-tool="federated-mcp" data-state={model.state}>
      <div className={css.row} data-expandable={model.output !== null || undefined} {...disclosureProps}>
        <span className={css.leading}>{disclosureLeading(spec.icon, model.state, open, model.output !== null)}</span>
        {status === '' ? null : <span className={css.visuallyHidden}>{status}</span>}
        <span className={css.title}>{t(spec.titleKey)}</span>
        <span className={css.summary} data-error={model.errorSummary !== null || undefined}>
          {model.errorSummary ?? (summarySource === undefined ? model.argsRaw.slice(0, 120) : firstLine(summarySource))}
        </span>
      </div>
      {open ? (
        <div className={css.bodyWrap}>
          {model.argsRaw === '' ? null : <PreSection caption={t('card.generic.args')} text={model.argsRaw} />}
          {model.output !== null
            ? <PreSection caption={t('card.handoff.result')} text={model.output} error={model.state === 'error'} />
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
 * Curried component for the keyed-slot registration: the slot composes every
 * prop except `kind`, so the kind binds at registration time.
 * @param kind - MCP tool kind the card renders.
 * @returns the slot component for that kind.
 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export function federatedMcpToolCard(kind: string) {
  return function FederatedMcpToolCard(props: DistributiveOmit<ToolCallViewProps & PropsLocale<'federatedHarness'>, 'kind'>) {
    return <McpToolCardBody {...props} kind={kind} />
  }
}
