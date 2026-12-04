/** Terminal external-Harness failures. Classification never schedules another native turn. */
import { HarnessError, LlmError } from '@deepseek-ai/dsh-llm'

/** Stable failure categories shared by root and configured-member routes. */
export type FederatedFailureCode = `FEDERATED_HARNESS_${
  'TIMEOUT' | 'TRANSPORT' | 'AUTH' | 'RATE_LIMIT' | 'CONTEXT_LIMIT' | 'QUOTA'
  | 'PROCESS_EXIT' | 'PROTOCOL' | 'INTERRUPTED' | 'FAILED'}`

function fields(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

const NATIVE_CODES: Readonly<Record<string, FederatedFailureCode>> = {
  ETIMEDOUT: 'FEDERATED_HARNESS_TIMEOUT', UND_ERR_CONNECT_TIMEOUT: 'FEDERATED_HARNESS_TIMEOUT',
  UND_ERR_HEADERS_TIMEOUT: 'FEDERATED_HARNESS_TIMEOUT', UND_ERR_BODY_TIMEOUT: 'FEDERATED_HARNESS_TIMEOUT',
  ECONNRESET: 'FEDERATED_HARNESS_TRANSPORT', ECONNREFUSED: 'FEDERATED_HARNESS_TRANSPORT',
  ENETUNREACH: 'FEDERATED_HARNESS_TRANSPORT', EHOSTUNREACH: 'FEDERATED_HARNESS_TRANSPORT',
  ENOTFOUND: 'FEDERATED_HARNESS_TRANSPORT', EAI_AGAIN: 'FEDERATED_HARNESS_TRANSPORT',
  EPIPE: 'FEDERATED_HARNESS_TRANSPORT', UND_ERR_SOCKET: 'FEDERATED_HARNESS_TRANSPORT',
  oauth_org_not_allowed: 'FEDERATED_HARNESS_AUTH', cloud_credential_error: 'FEDERATED_HARNESS_AUTH',
  account_on_hold: 'FEDERATED_HARNESS_AUTH', verification_required: 'FEDERATED_HARNESS_AUTH',
  billing_error: 'FEDERATED_HARNESS_QUOTA', rate_limit: 'FEDERATED_HARNESS_RATE_LIMIT',
  unauthorized: 'FEDERATED_HARNESS_AUTH',
  AUTH: 'FEDERATED_HARNESS_AUTH', authentication_failed: 'FEDERATED_HARNESS_AUTH',
  authentication_error: 'FEDERATED_HARNESS_AUTH', invalid_api_key: 'FEDERATED_HARNESS_AUTH',
  RATE_LIMIT: 'FEDERATED_HARNESS_RATE_LIMIT', rate_limit_error: 'FEDERATED_HARNESS_RATE_LIMIT',
  rate_limit_exceeded: 'FEDERATED_HARNESS_RATE_LIMIT', usageLimitExceeded: 'FEDERATED_HARNESS_QUOTA',
  insufficient_quota: 'FEDERATED_HARNESS_QUOTA', QUOTA: 'FEDERATED_HARNESS_QUOTA',
  CONTEXT_WINDOW_EXCEEDED: 'FEDERATED_HARNESS_CONTEXT_LIMIT', context_length_exceeded: 'FEDERATED_HARNESS_CONTEXT_LIMIT',
  contextWindowExceeded: 'FEDERATED_HARNESS_CONTEXT_LIMIT',
  httpConnectionFailed: 'FEDERATED_HARNESS_TRANSPORT', responseStreamConnectionFailed: 'FEDERATED_HARNESS_TRANSPORT',
  responseStreamDisconnected: 'FEDERATED_HARNESS_TRANSPORT', responseTooManyFailedAttempts: 'FEDERATED_HARNESS_TRANSPORT',
}

/**
 * Classify structured provider facts and chained causes; an AggregateError's first member is the turn failure.
 * @param error - Native failure, not a tool's ordinary isError result.
 * @returns Stable external-Harness code. Unrecognized messages remain FAILED.
 */
export function federatedFailureCode(error: unknown): FederatedFailureCode {
  const seen = new Set<unknown>()
  const visit = (value: unknown): FederatedFailureCode | undefined => {
    if (seen.has(value)) return undefined
    seen.add(value)
    if (value instanceof AggregateError) return visit(value.errors[0])
    const data = fields(value)
    if (data === undefined) return undefined
    const code = data.code
    if (typeof code === 'string' && /^FEDERATED_HARNESS_(?:TIMEOUT|TRANSPORT|AUTH|RATE_LIMIT|CONTEXT_LIMIT|QUOTA|PROCESS_EXIT|PROTOCOL|INTERRUPTED|FAILED)$/u.test(code)) return code as FederatedFailureCode
    if (typeof code === 'string' && NATIVE_CODES[code] !== undefined) return NATIVE_CODES[code]
    if (data.message === 'The operation was aborted due to timeout') return 'FEDERATED_HARNESS_TIMEOUT'
    if (data.name === 'TimeoutError') return 'FEDERATED_HARNESS_TIMEOUT'
    if (data.name === 'CodexStreamLostError') return 'FEDERATED_HARNESS_TRANSPORT'
    if (code === -32000 && data.name === 'AcpRequestError') return 'FEDERATED_HARNESS_AUTH'
    if (typeof code === 'number' && [-32700, -32600, -32601, -32602].includes(code)) return 'FEDERATED_HARNESS_PROTOCOL'
    const info = data.codexErrorInfo
    const infoCode = typeof info === 'string' ? info : Object.keys(fields(info) ?? {})[0]
    const status = data.status ?? data.statusCode ?? fields(data.response)?.status
      ?? (infoCode === undefined ? undefined : fields(fields(info)?.[infoCode])?.httpStatusCode)
    if (status === 401 || status === 403) return 'FEDERATED_HARNESS_AUTH'
    if (status === 429) return 'FEDERATED_HARNESS_RATE_LIMIT'
    if (status === 408 || status === 504) return 'FEDERATED_HARNESS_TIMEOUT'
    return (infoCode === undefined ? undefined : NATIVE_CODES[infoCode])
      ?? visit(data.cause) ?? visit(data.error)
  }
  return visit(error) ?? 'FEDERATED_HARNESS_FAILED'
}

/**
 * Retain an owned DSH failure or wrap a native failure with its stable category and cause.
 * @param error - Uncancelled native turn failure.
 * @returns Error recognized by the host's normal failure serialization.
 */
export function federatedError(error: unknown): LlmError | HarnessError {
  if (error instanceof HarnessError && error.code !== 'UNKNOWN') return error
  const primary = error instanceof AggregateError ? error.errors[0] : error
  const message = primary instanceof Error ? primary.message : typeof fields(primary)?.message === 'string'
    ? String(fields(primary)?.message) : 'External Harness failed.'
  return new LlmError(message || 'External Harness failed.', federatedFailureCode(error), { cause: error })
}

/**
 * Preserve structured wire fields for classification without displaying the raw provider object.
 * @param message - Provider's existing display summary.
 * @param facts - Structured error object from the protocol.
 * @returns Classified terminal error; facts stay in the live cause only.
 */
export function nativeHarnessError(message: string, facts: unknown): LlmError {
  return new LlmError(message, federatedFailureCode(facts), { cause: facts })
}
