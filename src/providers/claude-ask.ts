/**
 * Claude Code's `AskUserQuestion` is a question, not an authorization: the
 * human's answer is the decision, and the product reads it back from
 * `updatedInput.answers` keyed by the question text. This module turns the
 * product's own payload into the asks the DSH question surface renders and
 * turns the answers back into that payload, so the product's permission
 * callback never has to decide *what* to ask.
 *
 * @module dsh-federated-harness/providers/claude-ask
 */

import type { HarnessAskOption } from '../contracts.ts'

/** Claude Code's built-in question tool, as the permission callback names it. */
export const CLAUDE_ASK_TOOL = 'AskUserQuestion'

/** One question of the product's payload, normalized for the DSH ask surface. */
export interface ClaudeAskQuestion {
  /** Index in the product's own array; scopes the answer id. */
  readonly index: number
  /** The question text; also the answers map key the product reads back. */
  readonly question: string
  readonly header?: string
  readonly options: readonly HarnessAskOption[]
  readonly multiSelect?: boolean
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/**
 * Read the questions out of one `AskUserQuestion` input.
 *
 * A question the product declared without options (its `text` and `number`
 * kinds) keeps an empty option list: the DSH surface offers its free-text
 * field, which is exactly that question's answer channel. Entries the product
 * wrote malformed are dropped rather than guessed at — a question whose text
 * or options cannot be read would otherwise put an empty decision in front of
 * the user.
 *
 * @param input - the tool input as the permission callback received it.
 * @returns the readable questions, in the product's own order.
 */
export function claudeAskQuestions(input: Record<string, unknown>): readonly ClaudeAskQuestion[] {
  const raw = input.questions
  if (!Array.isArray(raw)) return []
  const questions: ClaudeAskQuestion[] = []
  for (const [index, entry] of raw.entries()) {
    const question = record(entry)
    if (question === undefined) continue
    const questionText = text(question.question)
    if (questionText === undefined) continue
    const options: HarnessAskOption[] = []
    if (Array.isArray(question.options)) {
      for (const candidate of question.options) {
        const option = record(candidate)
        if (option === undefined) continue
        const label = text(option.label)
        if (label === undefined) continue
        const description = text(option.description)
        options.push(description === undefined ? { label } : { label, description })
      }
    }
    const header = text(question.header)
    questions.push({
      index,
      question: questionText,
      ...(header === undefined ? {} : { header }),
      options,
      ...(question.multiSelect === true ? { multiSelect: true } : {}),
    })
  }
  return questions
}

/** One human answer as the DSH ask surface returns it. */
export interface ClaudeAskAnswer {
  readonly selected: readonly string[]
  readonly custom?: string
}

/**
 * Rebuild the product's input with the answers attached.
 *
 * `answers` maps a question's own text to the selected option label (several
 * labels comma-separated for a multi-select, matching the product's own
 * encoding); a free-text answer is the value when nothing was selected.
 * Free text typed alongside a selection travels in `annotations[].notes`,
 * which the product renders as the answer's note instead of corrupting the
 * chosen label. Questions the human left open are omitted, so the product
 * reads them as unanswered rather than as an empty choice.
 *
 * @param input - the tool input the permission callback received.
 * @param questions - normalized questions, in the product's order.
 * @param answers - one entry per question, in the same order.
 * @returns the input to return from the permission callback.
 */
export function claudeAskUpdatedInput(
  input: Record<string, unknown>,
  questions: readonly ClaudeAskQuestion[],
  answers: readonly ClaudeAskAnswer[],
): Record<string, unknown> {
  const answered: Record<string, string> = {}
  const annotations: Record<string, { notes: string }> = {}
  for (const [position, question] of questions.entries()) {
    const answer = answers[position]
    if (answer === undefined) continue
    const selected = answer.selected.filter(label => label.trim() !== '')
    const custom = answer.custom !== undefined && answer.custom.trim() !== '' ? answer.custom.trim() : undefined
    if (selected.length === 0 && custom === undefined) continue
    answered[question.question] = selected.length === 0
      ? (custom ?? '')
      : selected.join(', ')
    if (custom !== undefined && selected.length > 0) annotations[question.question] = { notes: custom }
  }
  if (Object.keys(answered).length === 0) return input
  return {
    ...input,
    answers: answered,
    ...(Object.keys(annotations).length === 0 ? {} : { annotations }),
  }
}

/** What the permission callback must answer, in the SDK's own vocabulary. */
export type ClaudeAskDecision =
  | { readonly behavior: 'allow'; readonly updatedInput: Record<string, unknown>; readonly toolUseID: string }
  | { readonly behavior: 'deny'; readonly message: string; readonly toolUseID: string }

/**
 * Answer one `AskUserQuestion` permission request by asking the human.
 *
 * Questions are put to the user one at a time, in the product's order, because
 * the DSH question surface presents one question per request; a multi-question
 * payload therefore produces one ask per question. A question the user leaves
 * unanswered is omitted from `answers`, so the product reports it as
 * unanswered instead of registering a choice nobody made.
 *
 * @param input - the tool input as the permission callback received it.
 * @param toolUseID - native id the SDK expects echoed on the decision.
 * @param signal - cancellation lifetime of the pending ask.
 * @param ask - the DSH question bridge.
 * @returns the allow decision carrying the answers, or a deny when the payload
 *   carries no readable question to put to the user.
 */
export async function claudeAskDecision(
  input: Record<string, unknown>,
  toolUseID: string,
  signal: AbortSignal,
  ask: (input: {
    readonly id: string
    readonly question: string
    readonly header?: string
    readonly detail?: string
    readonly options?: readonly HarnessAskOption[]
    readonly multiSelect?: boolean
    readonly signal: AbortSignal
  }) => Promise<ClaudeAskAnswer>,
): Promise<ClaudeAskDecision> {
  const questions = claudeAskQuestions(input)
  if (questions.length === 0) {
    // Approving a payload with no readable question would run the tool with
    // no decision behind it, which is the state this bridge exists to remove.
    return {
      behavior: 'deny',
      message: 'DeepSeek Harness could not read this question, so it was not shown to the user.',
      toolUseID,
    }
  }
  const answers: ClaudeAskAnswer[] = []
  for (const question of questions) {
    answers.push(await ask({
      id: `${toolUseID}-${String(question.index)}`,
      question: question.question,
      ...(question.header === undefined ? {} : { header: question.header }),
      ...(question.options.length === 0 ? {} : { options: question.options }),
      ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect }),
      signal,
    }))
  }
  return {
    behavior: 'allow',
    updatedInput: claudeAskUpdatedInput(input, questions, answers),
    toolUseID,
  }
}
