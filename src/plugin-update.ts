/** On-demand lookup of Together's latest public, stable GitHub release. */
import { z } from 'zod'
import { pluginReleaseSchema, type PluginRelease } from './plugin-update-contract.ts'

const githubReleaseSchema = z.object({ tag_name: z.string(), draft: z.literal(false), prerelease: z.literal(false) })

/**
 * Read a stable release from the fixed upstream repository; no artifacts are downloaded or installed.
 * @param timeoutMs - Deadline for the response and its JSON body.
 * @param fetcher - HTTP client, injectable for offline tests.
 * @returns The validated stable release tag; HTTP, timeout, and malformed responses reject.
 */
export async function checkPluginUpdate(timeoutMs: number, fetcher: typeof fetch = fetch): Promise<PluginRelease> {
  const response = await fetcher('https://api.github.com/repos/shkzhang/dsh-together/releases/latest', {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-harness-together' },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
    cache: 'no-store',
  })
  if (!response.ok) throw new Error(`GitHub release lookup failed: HTTP ${response.status}`)
  const release = githubReleaseSchema.parse(await response.json())
  return pluginReleaseSchema.parse({ tag: release.tag_name })
}
