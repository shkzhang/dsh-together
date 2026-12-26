/** Native sections for the existing DSH composer. Command picks still belong to the host. */
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { rankByName } from './rank-by-name.ts'
import type { HarnessId, HarnessSkill } from '../contracts.ts'
import { EXTERNAL_HARNESS_IDS, isAcpHarness } from '../harness-ids.ts'
import type { FederatedHarnessProjection } from '../projection.ts'
import type { SessionSelectionStore } from './session-selection.ts'
import type { CommandDiscovery } from '../session-commands.ts'
import type { FederatedHarnessKey } from './locales.ts'
import type { SubscribeNativeCatalog } from './model-catalog-events.ts'

type Translate = (key: FederatedHarnessKey) => string
const skillSource = 'togetherSkills'
const sections = ['dsh', 'harness', 'skills'] as const
type Section = typeof sections[number]
type DiscoveryStatus = 'loading' | 'ready' | 'failed'

function supportsDiscovery(id: HarnessId) { return id === 'claude' || isAcpHarness(id) }
type Candidate = { readonly name: string; readonly description?: string; readonly section?: string }
function owns(row: Candidate, id: HarnessId) {
  return row.name.startsWith(`${id}-`) && row.description?.startsWith(`${id} · `)
}
function normalizeSkillName(name: string) {
  return name.replace(/[:.]/gu, '-').toLowerCase()
}
function withSection(row: Candidate, section: string | undefined, description?: string): Candidate {
  const nextDescription = description ?? row.description
  if (row.section === section && nextDescription === row.description) return row
  const { section: _previous, ...rest } = row
  return {
    ...rest,
    ...(section !== undefined && { section }),
    ...(nextDescription !== undefined && { description: nextDescription }),
  }
}

type Position = { readonly source: string; readonly index: number }
type Menu = {
  readonly open: boolean
  readonly hit: { readonly trigger: string; readonly query: string } | null
  readonly highlight: Position | null
  readonly groups: readonly {
    readonly source: string
    readonly status: 'pending' | 'ready'
    readonly showGroupTitle?: boolean
    readonly items: readonly Candidate[]
  }[]
}
// Optional client service. Use only the composer-facing methods shared by supported hosts.
interface Controller {
  readonly menu: { getSnapshot(): Menu; set(value: Menu): void; subscribe(listener: () => void): () => void }
  dismiss(): void
  refreshOpenMenu?(): void
}
type Session = { sessionId: SessionId }
interface Triggers {
  sessionOf(ctx: Context): Controller
  registerSource(source: {
    name: string; trigger: '/'; order: number; showGroupTitle: boolean
    candidates(session: Session, request: { query: string; signal: AbortSignal; position: string }): Promise<readonly Candidate[]>
    onPick(pick: { session: Session; candidate: Candidate }): { text: string } | undefined
  }): () => void
}

/** @returns A sectioned snapshot with original source identities, pick payloads and selected command. */
export function sectionSlashMenu(menu: Menu, harness: HarnessId, t: Translate, status?: DiscoveryStatus,
  selected?: string, order?: ReadonlyMap<string, number>, knownDshSkills?: ReadonlySet<string>): Menu {
  if (!menu.open || menu.hit?.trigger !== '/'
    || !menu.groups.some(g => g.source === 'command' || g.source === 'skill' || g.source === skillSource)) return menu
  const idleExternal = harness !== 'dsh' && menu.hit.query === ''
  const dshSkills = new Set(knownDshSkills)
  for (const group of menu.groups) {
    if (group.source === 'skill' && group.status === 'ready') {
      for (const row of group.items) dshSkills.add(normalizeSkillName(row.name))
    }
  }
  const skillsTitle = t('slash.skills')
  let changed = false
  let highlight = menu.highlight
  let prevEndedWithSkills = false
  const groups = menu.groups.map(group => {
    if (group.status !== 'ready' || !group.items.length) {
      if (group.status === 'pending') prevEndedWithSkills = false
      return group
    }
    if (group.source === 'skill') {
      const targetSection = prevEndedWithSkills ? undefined : skillsTitle
      const hideTitle = prevEndedWithSkills
      const items = group.items.map(row => withSection(row, targetSection))
      prevEndedWithSkills = items.length > 0
      const sameItems = items.length === group.items.length && items.every((row, i) => row === group.items[i])
      if (sameItems && (!hideTitle || group.showGroupTitle === false)) return group
      changed = true
      return { ...group, ...(hideTitle ? { showGroupTitle: false } : {}), items }
    }
    if (group.source === skillSource) {
      const targetSection = prevEndedWithSkills ? undefined : skillsTitle
      const items: Candidate[] = []
      for (const row of group.items) {
        if (dshSkills.has(normalizeSkillName(row.name))) continue
        items.push(withSection(row, targetSection))
      }
      prevEndedWithSkills = prevEndedWithSkills || items.length > 0
      if (items.length === group.items.length && items.every((row, i) => row === group.items[i])) return group
      changed = true
      if (highlight?.source === group.source) {
        const name = group.items[highlight.index]?.name
        const index = items.findIndex(row => row.name === name)
        if (index < 0 || index !== highlight.index) highlight = index < 0 ? null : { source: group.source, index }
      }
      return { ...group, items }
    }
    if (group.source !== 'command') {
      prevEndedWithSkills = false
      return group
    }
    const buckets: Record<Section, Candidate[]> = { dsh: [], harness: [], skills: [] }
    const controls: Candidate[] = []
    const showStatus = idleExternal && status && !group.items.some(row => owns(row, harness))
    for (const row of group.items) {
      let section: Section = 'dsh'
      let description = row.description
      if (row.name === 'harness' || row.name === 'hcompact') {
        section = 'harness'
        description = t(row.name === 'harness' ? 'slash.select' : 'slash.compact')
        if (showStatus && row.name === 'harness') {
          const state = status === 'ready' ? 'empty' : status
          description += ` · ${t(`harness.${harness}`)} ${t(`slash.${state}`)}`
        }
      } else {
        const owner = EXTERNAL_HARNESS_IDS.find(id => owns(row, id))
        if (owner) {
          if (owner !== harness) continue
          const bare = row.name.slice(owner.length + 1)
          // Keep the DSH skill when an external harness advertises the same skill.
          if (dshSkills.has(normalizeSkillName(bare))) continue
          section = description?.startsWith(`${owner} · Skill · `) ? 'skills' : 'harness'
          if (row.name === 'codex-compact') description = `codex · ${t('slash.nativeCompact')}`
        }
      }
      const title = t(`slash.${section}`)
      const bucket = idleExternal && (row.name === 'harness' || row.name === 'hcompact') ? controls : buckets[section]
      bucket.push(withSection(row, title, description))
    }
    // DSH lists registrations alphabetically. Restore engine order only before the user searches.
    if (idleExternal && order) {
      const byRank = (a: Candidate, b: Candidate) => (order.get(a.name) ?? order.size) - (order.get(b.name) ?? order.size)
      buckets.harness.sort(byRank)
      buckets.skills.sort(byRank)
    }
    // Keep DSH commands at the top; place Harness commands (with stable controls first) below DSH.
    const items = [...buckets.dsh, ...controls, ...buckets.harness, ...buckets.skills]
    prevEndedWithSkills = items.length > 0 && items[items.length - 1]?.section === skillsTitle
    if (items.length === group.items.length && items.every((row, i) => row === group.items[i])) return group
    changed = true
    if (highlight?.source === group.source) {
      const name = idleExternal && selected ? selected
        : idleExternal && highlight.index === 0 ? items[0]?.name : group.items[highlight.index]?.name
      const index = items.findIndex(row => row.name === name)
      if (index < 0 || index !== highlight.index) highlight = index < 0 ? null : { source: group.source, index }
    }
    return { ...group, items }
  })
  if (!changed) return menu
  const first = groups.find(g => g.status === 'ready' && g.items.length)
  if (!highlight && first) highlight = { source: first.source, index: 0 }
  return { ...menu, groups, highlight }
}

interface SessionMenu {
  controller: Controller
  selected(): HarnessId | undefined
  subscribe(listener: () => void): () => void
}

type LoadSkills = (id: SessionId) => Promise<readonly HarnessSkill[]>
type DiscoverCommands = (id: SessionId, harness: HarnessId) => Promise<CommandDiscovery | null>

/** @returns A source that drops discovery results as soon as their menu, engine or account changes. */
export function createSlashDirectory(t: Translate, resolve: (id: SessionId) => SessionMenu | undefined,
  load: LoadSkills, discover: DiscoverCommands, readCatalog: (id: SessionId) => Promise<void>) {
  const active = new Map<SessionId, { harness: HarnessId; controller: Controller; dispose(): void;
    skills?: Promise<readonly HarnessSkill[]>
    discovery?: Promise<void>
    dshSkills?: Set<string>
    settled(failed: boolean, names?: readonly string[]): void
  }>()
  const open = (id: SessionId) => {
    const binding = resolve(id)
    const harness = binding?.selected()
    if (!binding || !harness) return
    const { controller } = binding
    const previous = active.get(id)
    if (previous && previous.controller === controller && previous.harness === harness) return previous
    previous?.dispose()
    const { menu } = controller
    let grouped: Menu['groups'] | undefined
    let status: DiscoveryStatus | undefined = supportsDiscovery(harness) ? 'loading' : undefined
    let selected: string | undefined
    let order: ReadonlyMap<string, number> | undefined
    let dshSkills: Set<string> | undefined
    const sync = () => {
      const state = menu.getSnapshot()
      if (!state.open || state.hit?.trigger !== '/') return dispose()
      const skillGroup = state.groups.find(g => g.source === 'skill' && g.status === 'ready')
      if (skillGroup) {
        if (state.hit.query === '') {
          dshSkills = new Set(skillGroup.items.map(row => normalizeSkillName(row.name)))
        } else if (skillGroup.items.length) {
          dshSkills ??= new Set()
          for (const row of skillGroup.items) dshSkills.add(normalizeSkillName(row.name))
        }
        const entry = active.get(id)
        if (entry && dshSkills) entry.dshSkills = dshSkills
      }
      const next = grouped === state.groups ? state : sectionSlashMenu(state, harness, t, status, selected, order, dshSkills)
      grouped = next.groups
      const focus = next.highlight
      selected = !next.hit?.query && focus?.source === 'command'
        ? next.groups.find(g => g.source === 'command' && g.status === 'ready')?.items[focus.index]?.name : undefined
      if (next !== state) {
        if (next.groups.every(g => g.status === 'ready' && !g.items.length)) controller.dismiss()
        else menu.set(next)
      }
    }
    const off = menu.subscribe(sync)
    const offSelection = binding.subscribe(() => { if (binding.selected() !== harness) controller.dismiss() })
    function dispose() { off(); offSelection(); active.delete(id) }
    active.set(id, { controller, harness, dispose, settled(failed, names) {
      status = failed ? 'failed' : 'ready'
      if (names) order = new Map(names.map((name, i) => [name, i]))
      grouped = undefined
      sync()
    } })
    sync()
    return active.get(id)
  }
  const source: Parameters<Triggers['registerSource']>[0] = {
    trigger: '/', name: skillSource, order: 2, showGroupTitle: false,
    async candidates({ sessionId }, { query, signal, position }) {
      const current = open(sessionId)
      if (!current || position !== 'leading') return []
      if (supportsDiscovery(current.harness)) {
        // Registered rows use the host's command source, including its draft and submit semantics.
        current.discovery ??= discover(sessionId, current.harness).then(async result => {
          if (active.get(sessionId) !== current) return
          // commands/change starts a soft reload. Keep this source pending while the host still
          // serves the old snapshot, otherwise a fast prefix closes the empty picker.
          if (result?.added) {
            await readCatalog(sessionId)
            if (active.get(sessionId) !== current) return
            current.controller.refreshOpenMenu?.()
          }
          current.settled(false, result?.names)
        }).catch(() => {
          if (active.get(sessionId) === current) current.settled(true)
        })
        await current.discovery
        return []
      }
      if (current.harness !== 'codex') return []
      current.skills ??= load(sessionId).catch(() => [])
      const rows = await current.skills
      if (signal.aborted || active.get(sessionId) !== current) return []
      const filtered = current.dshSkills?.size
        ? rows.filter(row => !current.dshSkills!.has(normalizeSkillName(row.name)))
        : rows
      return rankByName(filtered, query).map(row => ({ ...row, section: t('slash.skills') }))
    },
    onPick({ session, candidate }) {
      if (active.get(session.sessionId)?.harness === 'codex') return { text: `$${candidate.name} ` }
      return undefined
    },
  }
  let refresh: ReturnType<typeof setTimeout> | undefined
  return {
    source,
    changed() {
      // The host invalidates its directory on this event. Refresh open pickers after the batch of registrations.
      if (refresh || !active.size) return
      refresh = setTimeout(() => {
        refresh = undefined
        for (const current of active.values()) current.controller.refreshOpenMenu?.()
      }, 0)
    },
    invalidate(harness?: HarnessId) {
      for (const current of active.values()) if (!harness || current.harness === harness) current.controller.dismiss()
    },
    dispose() {
      clearTimeout(refresh)
      for (const current of active.values()) current.dispose()
    },
  }
}

/** Install one slash source and scope each native discovery request to a single open menu. */
export function installSlashMenu(ctx: Context, sessions: ISessions, subscribe: SubscribeNativeCatalog, load: LoadSkills,
  discover: DiscoverCommands, selectionStore?: SessionSelectionStore): void {
  const triggers = ctx.get('inputTriggers') as Triggers | undefined
  if (!triggers?.registerSource || !triggers.sessionOf) return
  const directory = createSlashDirectory(ctx.locale.bind('federatedHarness'), id => {
    const binding = sessions.binding(id)
    if (!binding || sessions.subagentAddress(id) !== undefined) return
    const face = binding.session.projections.faceOf('federatedHarness')
    const sid = String(id)
    return {
      controller: triggers.sessionOf(binding.ctx),
      selected: () => {
        const proj = (face.getSnapshot() as FederatedHarnessProjection | undefined)?.selected
        return (selectionStore?.resolve(sid, proj) ?? proj)?.harness
      },
      subscribe: fn => {
        const offFace = face.subscribe(fn)
        const offStore = selectionStore?.subscribe(sid, fn)
        return () => { offFace(); offStore?.() }
      },
    }
  }, load, discover, async id => {
    const result = await ctx.remote.commands.list(id)
    if (!result.ok) throw new Error(result.error.message)
  })
  ctx.remote.$on('commands/change', directory.changed)
  ctx.on('connection/reset', () => directory.invalidate())
  ctx.effect(() => {
    const remove = triggers.registerSource(directory.source)
    const stop = subscribe(({ harness, result }) => { if (!result) directory.invalidate(harness) })
    return () => { stop(); directory.dispose(); remove() }
  }, 'Together: native slash sections and workspace skills')
}
