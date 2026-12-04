/** Release metadata shared by the settings panel and its read-only Host route. */
import { z } from 'zod'

declare const __TOGETHER_VERSION__: string

/** Version of the package that produced this bundle. */
export const PLUGIN_VERSION = __TOGETHER_VERSION__
/** Public repository used by the settings GitHub action and release links. */
export const PLUGIN_REPOSITORY_URL = 'https://github.com/shkzhang/dsh-together'
/** Issue tracker opened by the settings feedback action. */
export const PLUGIN_FEEDBACK_URL = `${PLUGIN_REPOSITORY_URL}/issues`
/** Authenticated GET endpoint for a user-requested release lookup. */
export const PLUGIN_UPDATE_ROUTE = '/api/federated-harness/plugin-update'

/** Stable releases use three non-negative safe integers, with an optional v prefix. */
export const pluginReleaseSchema = z.object({
  tag: z.string().regex(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u)
    .refine(tag => tag.replace(/^v/u, '').split('.').every(part => Number.isSafeInteger(Number(part)))),
})

/** Stable release tag admitted by both the Host response and Client decoder. */
export type PluginRelease = z.infer<typeof pluginReleaseSchema>

/**
 * Compare validated stable versions numerically; local builds may be ahead of the published release.
 * @param current - The built package version.
 * @param latest - A stable release version with an optional v prefix.
 * @returns Whether the published version is newer, equal, or older than the running build.
 */
export function pluginUpdateState(current: string, latest: string): 'available' | 'current' | 'ahead' {
  const running = pluginReleaseSchema.parse({ tag: current }).tag.replace(/^v/u, '').split('.').map(Number)
  const published = pluginReleaseSchema.parse({ tag: latest }).tag.replace(/^v/u, '').split('.').map(Number)
  for (const [index, value] of published.entries()) {
    const local = running[index]
    if (local === undefined) throw new Error('Invalid package version')
    if (value !== local) return value > local ? 'available' : 'ahead'
  }
  return 'current'
}
