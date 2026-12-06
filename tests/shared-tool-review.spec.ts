import { describe, expect, it } from 'vitest'
import { sharedToolReviewAction, withSharedToolReview } from '../src/shared-tool-review.ts'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('shared approval arguments', () => {
  it('requires the exact Session, tool name and call id and retains rule-matching text', () => {
    const session = {}, call = { agent: { session }, name: 'probe', callId: 'same-id', arguments: { text: 'x'.repeat(3000) + 'deny-tail' } }
    withSharedToolReview(call, () => {
      expect(sharedToolReviewAction(session, 'probe', 'same-id')).toBe(JSON.stringify(call.arguments))
      expect(sharedToolReviewAction({}, 'probe', 'same-id')).toBeUndefined()
      expect(sharedToolReviewAction(session, 'other', 'same-id')).toBeUndefined()
      expect(sharedToolReviewAction(session, 'probe', 'other-id')).toBeUndefined()
      expect(sharedToolReviewAction(session, 'probe')).toBeUndefined()
    })
    expect(sharedToolReviewAction(session, 'probe', 'same-id')).toBeUndefined()
  })

  it('isolates overlapping calls even when their ids and tool names are equal', async () => {
    const sessionA = {}, sessionB = {}, a = deferred(), b = deferred()
    const run = (session: object, own: ReturnType<typeof deferred>, peer: ReturnType<typeof deferred>, command: string) =>
      withSharedToolReview({ agent: { session }, name: 'probe', callId: 'same-id', arguments: { command } }, async () => {
        own.resolve(); await peer.promise
        expect(sharedToolReviewAction(session, 'probe', 'same-id')).toBe(JSON.stringify({ command }))
        expect(sharedToolReviewAction(session === sessionA ? sessionB : sessionA, 'probe', 'same-id')).toBeUndefined()
      })
    await Promise.all([run(sessionA, a, b, 'A'), run(sessionB, b, a, 'B')])
    expect(sharedToolReviewAction(sessionA, 'probe', 'same-id')).toBeUndefined()
  })

  it('restores the previous call after a nested dispatch throws', async () => {
    const session = {}, outer = { agent: { session }, name: 'outer', callId: '1', arguments: { outer: true } }
    await withSharedToolReview(outer, async () => {
      await expect(withSharedToolReview({ ...outer, name: 'inner', callId: '2' }, async () => {
        throw new Error('dispatch failed')
      })).rejects.toThrow('dispatch failed')
      expect(sharedToolReviewAction(session, 'outer', '1')).toBe(JSON.stringify(outer.arguments))
      expect(sharedToolReviewAction(session, 'inner', '2')).toBeUndefined()
    })
    expect(sharedToolReviewAction(session, 'outer', '1')).toBeUndefined()
  })
})
