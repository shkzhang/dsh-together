/** Startup discovery never launches a Harness or requests a model catalog. */
import type { ExternalHarnessId, HarnessProvider } from './contracts.ts'

/**
 * @param providers - Adapters registered under the current Host profile policy.
 * @returns Harnesses whose local executable or SDK resolved without launching it.
 */
export async function discoverLocalHarnesses(providers: readonly HarnessProvider[]): Promise<readonly ExternalHarnessId[]> {
  const found = await Promise.allSettled(providers.map(async provider => {
    const runtime = await provider.inspectRuntime?.(false)
    return runtime?.status === 'resolved' || runtime?.status === 'verified' ? provider.info.id : undefined
  }))
  return found.flatMap(result => result.status === 'fulfilled' && result.value !== undefined ? [result.value] : [])
}
