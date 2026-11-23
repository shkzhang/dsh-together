/** Product permission asks share the DSH approval waterfall but not the DSH tool registry. */
import type { ReadRule } from './readonly-approval.ts'
const productRequests = new WeakMap<object, ReadRule | undefined>()

/** Mark an external product's own permission request before passing it to the waterfall. */
export function productApproval<T extends object>(request: T, readRule?: ReadRule): T {
  productRequests.set(request, readRule)
  return request
}

/** The approval service delivers the same request object even when there is no projected call id. */
export function isDshToolApproval(request: object): boolean {
  return !productRequests.has(request)
}

/** Only the product adapter can identify a DSH bridge read in a product approval. */
export function productReadFields(request: object): { bridgeRead?: ReadRule } {
  const id = productRequests.get(request)
  return id === undefined ? {} : { bridgeRead: id }
}
