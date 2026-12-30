/** Product permission asks share the DSH approval waterfall but not the DSH tool registry. */
import type { ReadRule } from './readonly-approval.ts'
import type { HarnessToolCompletedEvent } from './contracts.ts'

/** @param id - Published native call. @param output - Safe diagnostic. @returns A failed result even if the CLI sends no completion. */
export function approvalToolError(id: string, output: string): HarnessToolCompletedEvent {
  return { type: 'tool-completed', id, output, isError: true, approvalServiceError: true }
}

interface ProductReviewFields {
  readonly onApprovalError?: ((message: string) => void) | undefined
  readonly bridgeRead?: ReadRule | undefined
  readonly action?: string | undefined
}
const productRequests = new WeakMap<object, ProductReviewFields>()

/** @param request - Host approval request. @param fields - Adapter-supplied review data. @returns The same request. */
export function productApproval<T extends object>(request: T, fields: ProductReviewFields = {}): T {
  productRequests.set(request, fields)
  return request
}

/** The approval service delivers the same request object even when there is no projected call id. */
export function isDshToolApproval(request: object): boolean {
  return !productRequests.has(request)
}

/** Return a failed review to the requesting adapter instead of queuing a next-step notice. */
export function deliverProductApprovalError(request: object, message: string): boolean {
  const receive = productRequests.get(request)?.onApprovalError
  if (!receive) return false
  receive(message)
  return true
}

/** @param request - Host approval request. @returns Arguments and exact bridge-read identity supplied by the adapter. */
export function productReviewFields(request: object): { bridgeRead?: ReadRule; action?: string } {
  const fields = productRequests.get(request)
  return {
    ...(fields?.bridgeRead === undefined ? {} : { bridgeRead: fields.bridgeRead }),
    ...(fields?.action === undefined ? {} : { action: fields.action }),
  }
}
