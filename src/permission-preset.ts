/** Add Together's permission preset defaults to the host's composed config at startup. */
import { Fiber, type Context } from '@deepseek-ai/cordis'
import { AUTO_APPROVE_PRESET_ID, DEFAULT_APPROVAL, DEFAULT_SANDBOX } from './permissions.ts'

const permissionPlugin = '@deepseek-ai/dsh-permission-presets'
const label = '自动审批'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTogetherDisabled(ctx: Context): boolean {
  const mainEntries = [...ctx.loader.entries()].filter(entry => entry.options.name === 'dsh-harness-together')
  // During live bundle hot-enable, this bootstrap row activates before the main
  // `dsh-harness-together` row is inserted into `ctx.loader.entries()`. Only skip
  // injection when a main row already exists and every copy is explicitly disabled.
  return mainEntries.length > 0 && !mainEntries.some(entry => !entry.disabled)
}

/**
 * Register the config hook before releasing startup dependencies on `permission`.
 * Official `session-query-sqlite` is intentionally left untouched (at the host's
 * own default) because Together serves `dsh_session_query(action="search")`
 * through its own incremental low-memory SQLite FTS5 index.
 * @param ctx - Cordis context of the bundle's startup entry.
 */
export function apply(ctx: Context): void {
  ctx.on('internal/config', function (this: Fiber | null, config: unknown, next) {
    const raw: unknown = next()
    // The released Cordis passes the Fiber as an argument; the reference checkout binds it to this.
    const fiber = config instanceof Fiber ? config : this
    if (!fiber || fiber.parent.fiber?.entry === fiber.entry) return raw
    const pluginName = fiber.entry?.options.name
    if (pluginName !== permissionPlugin) return raw
    if (isTogetherDisabled(ctx)) return raw
    if (raw !== undefined && !isRecord(raw)) return raw
    let presets = raw?.presets
    if (presets === undefined) {
      // Retain the mounted host version's own schema defaults, not a copy of its table.
      const result = fiber.runtime?.Config?.['~standard'].validate(raw ?? {})
      if (result === undefined || 'then' in result || result.issues || !isRecord(result.value)) return raw
      presets = result.value.presets
    }
    if (!isRecord(presets) || Object.hasOwn(presets, AUTO_APPROVE_PRESET_ID)) return raw
    const existing = Object.values(presets)
    // The host otherwise infers the reviewer for legacy Sessions with these knobs.
    if (!existing.some(preset => isRecord(preset) && preset.sandbox === DEFAULT_SANDBOX && preset.approval === DEFAULT_APPROVAL)) return raw
    return {
      ...raw,
      presets: {
        ...presets,
        [AUTO_APPROVE_PRESET_ID]: {
          name: existing.some(preset => isRecord(preset) && preset.name === label) ? `Together · ${label}` : label,
          sandbox: DEFAULT_SANDBOX,
          approval: DEFAULT_APPROVAL,
        },
      },
    }
  }, { global: true, prepend: true })
  ctx.provide('togetherPermissionPresetDefaults', true)
}
