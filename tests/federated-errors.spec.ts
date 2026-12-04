import { describe, expect, it } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { federatedError, federatedFailureCode, nativeHarnessError } from '../src/harness-errors.ts'
import { AcpRequestError } from '../src/providers/acp-connection.ts'

describe('external Harness failure classification', () => {
  it.each([
    [new DOMException('deadline', 'TimeoutError'), 'TIMEOUT'],
    [new Error('The operation was aborted due to timeout'), 'TIMEOUT'],
    [{ code: 'ECONNRESET' }, 'TRANSPORT'],
    [new Error('fetch failed', { cause: { code: 'ENOTFOUND' } }), 'TRANSPORT'],
    [new AcpRequestError(-32000), 'AUTH'],
    [new AcpRequestError(-32602), 'PROTOCOL'],
    [{ status: 429 }, 'RATE_LIMIT'],
    [{ status: 504 }, 'TIMEOUT'],
    [{ code: 'context_length_exceeded' }, 'CONTEXT_LIMIT'],
    [{ codexErrorInfo: 'contextWindowExceeded' }, 'CONTEXT_LIMIT'],
    [{ codexErrorInfo: 'usageLimitExceeded' }, 'QUOTA'],
    [{ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } }, 'AUTH'],
    [new Error('The command printed "timeout" and exited 1'), 'FAILED'],
    [new Error('Process may have crashed?'), 'FAILED'],
  ])('classifies structured facts without guessing from ordinary prose', (error, suffix) => {
    expect(federatedFailureCode(error)).toBe(`FEDERATED_HARNESS_${suffix}`)
  })

  it('does not replace the turn failure with a more specific teardown failure', () => {
    const cause = new AggregateError([new Error('native failed'), { code: 'ETIMEDOUT' }], 'cleanup failed')
    const error = federatedError(cause)
    expect(error).toMatchObject({ code: 'FEDERATED_HARNESS_FAILED', message: 'native failed', cause })
  })

  it('preserves an owned interruption through cleanup aggregation', () => {
    const primary = new LlmError('native interruption', 'FEDERATED_HARNESS_INTERRUPTED')
    expect(federatedError(primary)).toBe(primary)
    expect(federatedError(new AggregateError([primary, new Error('cleanup')]))).toMatchObject({
      code: 'FEDERATED_HARNESS_INTERRUPTED', message: 'native interruption',
    })
  })

  it('keeps raw protocol data out of serialized failure facts', () => {
    const error = nativeHarnessError('ACP rejected the request', { status: 401, data: { token: 'private' } })
    expect(error.failure).toEqual({ code: 'FEDERATED_HARNESS_AUTH', message: 'ACP rejected the request' })
    expect(JSON.stringify(error.failure)).not.toContain('private')
  })
})
