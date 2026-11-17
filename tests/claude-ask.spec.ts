import { describe, expect, it, vi } from 'vitest'
import type { HarnessAskOption } from '../src/contracts.ts'
import {
  CLAUDE_ASK_TOOL,
  claudeAskDecision,
  claudeAskQuestions,
  claudeAskUpdatedInput,
} from '../src/providers/claude-ask.ts'

/** One permission-callback ask as the provider hands it to the DSH bridge. */
interface BridgedAsk {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly options?: readonly HarnessAskOption[]
  readonly multiSelect?: boolean
}

function bridge(answers: readonly { selected?: readonly string[]; custom?: string }[]): {
  ask: (input: BridgedAsk) => Promise<{ selected: readonly string[]; custom?: string }>
  asks: BridgedAsk[]
} {
  const asks: BridgedAsk[] = []
  let index = 0
  return {
    asks,
    ask: async (input) => {
      asks.push(input)
      const answer = answers[index++] ?? { selected: [] }
      return {
        selected: [...(answer.selected ?? [])],
        ...(answer.custom === undefined ? {} : { custom: answer.custom }),
      }
    },
  }
}

/** The payload Claude Code sends for one AskUserQuestion call. */
function askPayload(): Record<string, unknown> {
  return {
    questions: [
      {
        question: 'Which axis range should the accuracy figure use?',
        header: '标注方式',
        multiSelect: false,
        options: [
          { label: 'Keep 0–100%', description: 'Shows the full theoretical range.' },
          { label: 'Zoom to 0–80%', description: 'Makes the 2% gap visible.' },
          { label: 'Log scale', description: 'Spreads the low end.' },
        ],
      },
    ],
  }
}

describe('claudeAskQuestions', () => {
  it('keeps the product-written label and explanation of every option', () => {
    const [question] = claudeAskQuestions(askPayload())
    expect(question?.question).toBe('Which axis range should the accuracy figure use?')
    expect(question?.header).toBe('标注方式')
    expect(question?.multiSelect).toBeUndefined()
    expect(question?.options).toEqual([
      { label: 'Keep 0–100%', description: 'Shows the full theoretical range.' },
      { label: 'Zoom to 0–80%', description: 'Makes the 2% gap visible.' },
      { label: 'Log scale', description: 'Spreads the low end.' },
    ])
  })

  it('drops questions the product wrote without text and options without a label', () => {
    const questions = claudeAskQuestions({
      questions: [
        { header: 'code', options: [{ label: 'A' }] },
        { question: 'Pick one', options: [{ label: 'A' }, { description: 'no label' }, 'plain'] },
      ],
    })
    expect(questions.map(question => question.question)).toEqual(['Pick one'])
    expect(questions[0]?.options).toEqual([{ label: 'A' }])
  })

  it('reads nothing out of a payload that carries no question array', () => {
    expect(claudeAskQuestions({})).toEqual([])
    expect(claudeAskQuestions({ questions: 'nope' })).toEqual([])
  })
})

describe('claudeAskUpdatedInput', () => {
  it('keys each answer by the question text the product reads back', () => {
    const input = askPayload()
    const questions = claudeAskQuestions(input)
    const updated = claudeAskUpdatedInput(input, questions, [{ selected: ['Zoom to 0–80%'] }])
    expect(updated.answers).toEqual({ 'Which axis range should the accuracy figure use?': 'Zoom to 0–80%' })
  })

  it('joins a multi-select answer into the product’s own comma-separated encoding', () => {
    const input = {
      questions: [{ question: 'Which panels?', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }],
    }
    const questions = claudeAskQuestions(input)
    const updated = claudeAskUpdatedInput(input, questions, [{ selected: ['A', 'B'] }])
    expect(updated.answers).toEqual({ 'Which panels?': 'A, B' })
  })

  it('sends a free-text answer as the value and keeps typed notes beside a selection', () => {
    const input = { questions: [{ question: 'Which range?', options: [{ label: 'Auto' }] }] }
    const questions = claudeAskQuestions(input)
    expect(claudeAskUpdatedInput(input, questions, [{ selected: [], custom: '0–60%' }]))
      .toEqual({ ...input, answers: { 'Which range?': '0–60%' } })
    expect(claudeAskUpdatedInput(input, questions, [{ selected: ['Auto'], custom: 'or 0–70%' }]))
      .toEqual({ ...input, answers: { 'Which range?': 'Auto' }, annotations: { 'Which range?': { notes: 'or 0–70%' } } })
  })

  it('leaves the input untouched when nothing was answered', () => {
    const input = askPayload()
    const questions = claudeAskQuestions(input)
    expect(claudeAskUpdatedInput(input, questions, [{ selected: [] }])).toBe(input)
    expect(claudeAskUpdatedInput(input, questions, [{ selected: [], custom: '  ' }])).toBe(input)
  })
})

describe('claudeAskDecision', () => {
  it('asks the human and allows the tool call with the answer attached', async () => {
    const { ask, asks } = bridge([{ selected: ['Zoom to 0–80%'] }])
    const decision = await claudeAskDecision(
      askPayload(),
      'toolu_1',
      new AbortController().signal,
      ask,
    )
    expect(asks).toHaveLength(1)
    expect(asks[0]).toMatchObject({
      id: 'toolu_1-0',
      question: 'Which axis range should the accuracy figure use?',
      header: '标注方式',
    })
    expect(decision).toEqual({
      behavior: 'allow',
      toolUseID: 'toolu_1',
      updatedInput: {
        ...askPayload(),
        answers: { 'Which axis range should the accuracy figure use?': 'Zoom to 0–80%' },
      },
    })
  })

  it('asks every question of a multi-question payload in the product’s order', async () => {
    const payload = {
      questions: [
        { question: 'First?', options: [{ label: 'A' }] },
        { question: 'Second?', options: [{ label: 'B' }] },
      ],
    }
    const { ask, asks } = bridge([{ selected: ['A'] }, { selected: ['B'] }])
    const decision = await claudeAskDecision(payload, 'toolu_2', new AbortController().signal, ask)
    expect(asks.map(entry => entry.question)).toEqual(['First?', 'Second?'])
    expect(decision.behavior).toBe('allow')
    expect(decision.behavior === 'allow' ? decision.updatedInput.answers : undefined)
      .toEqual({ 'First?': 'A', 'Second?': 'B' })
  })

  it('omits an unanswered question so the product reports it as unanswered', async () => {
    const payload = {
      questions: [
        { question: 'Answered?', options: [{ label: 'A' }] },
        { question: 'Skipped?', options: [{ label: 'B' }] },
      ],
    }
    const { ask } = bridge([{ selected: ['A'] }, { selected: [] }])
    const decision = await claudeAskDecision(payload, 'toolu_3', new AbortController().signal, ask)
    expect(decision.behavior === 'allow' ? decision.updatedInput.answers : undefined)
      .toEqual({ 'Answered?': 'A' })
  })

  it('offers a question with no options as a free-text ask', async () => {
    const payload = { questions: [{ question: 'Name the figure file', header: 'naming' }] }
    const { ask, asks } = bridge([{ selected: [], custom: 'mix_ratio_accuracy' }])
    const decision = await claudeAskDecision(payload, 'toolu_4', new AbortController().signal, ask)
    expect(asks[0]?.options).toBeUndefined()
    expect(decision.behavior === 'allow' ? decision.updatedInput.answers : undefined)
      .toEqual({ 'Name the figure file': 'mix_ratio_accuracy' })
  })

  it('denies a payload with no readable question instead of approving an empty decision', async () => {
    const ask = vi.fn()
    const decision = await claudeAskDecision({ questions: [] }, 'toolu_5', new AbortController().signal, ask)
    expect(ask).not.toHaveBeenCalled()
    expect(decision).toEqual({
      behavior: 'deny',
      toolUseID: 'toolu_5',
      message: 'DeepSeek Harness could not read this question, so it was not shown to the user.',
    })
  })

  it('names the tool the permission callback keys on', () => {
    expect(CLAUDE_ASK_TOOL).toBe('AskUserQuestion')
  })
})
