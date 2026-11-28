/** Replay OpenCode question forms against the DSH answer contract. */
import { expect, it, vi } from 'vitest'
import { askAcpForm } from '../src/providers/acp-elicitation.ts'

const frame = (properties: object, required?: string[]) => ({ mode: 'form', message: 'Question', requestedSchema: { type: 'object', properties, required } })

it('preserves native values, option descriptions and OpenCode custom answers', async () => {
  const ask = vi.fn(async () => ({ selected: ['First'], custom: 'Additional choice' }))
  const result = await askAcpForm(frame({
    choices: { type: 'array', title: 'Choose items', items: { anyOf: [{ const: 'native-id', title: 'First', description: 'First option help' }] } },
    choices_custom: { type: 'string', title: 'Choose items (other)' },
  }), 'test', ask, new AbortController().signal)
  expect(ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ multiSelect: true,
    options: [{ label: 'First', description: 'First option help' }],
  }))
  expect(result).toEqual({ action: 'accept', content: { choices: ['native-id'], choices_custom: 'Additional choice' } })
})

it('does not show any part of a form that requests secrets or unsupported input', async () => {
  const ask = vi.fn()
  const signal = new AbortController().signal
  for (const field of [{ type: 'string', title: 'Access token' }, { type: 'string', format: 'uri' }, { type: 'object' }]) {
    expect(await askAcpForm(frame({ benign: { type: 'string' }, second: field }), 'test', ask, signal)).toEqual({ action: 'decline' })
  }
  expect(ask).not.toHaveBeenCalled()
})

it('discards answers after abort and declines values outside the advertised choices', async () => {
  const input = frame({ path: { type: 'string', enum: ['option'] } }, ['path'])
  const abort = new AbortController()
  expect(await askAcpForm(input, 'test', async () => ({ selected: ['unknown'] }), abort.signal)).toEqual({ action: 'decline' })
  expect(await askAcpForm(input, 'test', async () => { abort.abort(); return { selected: ['option'] } }, abort.signal)).toEqual({ action: 'cancel' })
})
