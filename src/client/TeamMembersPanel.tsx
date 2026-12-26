/** Reusable member roles: one collapsed row per role, opened in place to edit. */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { IconChevronDownOutlineRegular, Menu, RiskConfirmation, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { HarnessId, HarnessModelInfo } from '../contracts.ts'
import { DEFAULT_AGENT_TEAM_MODE, DEFAULT_MEMBER_MAX_PARALLEL, parseTeamSettings, supportsMemberPermission, teamPermissionModes, type AgentTeamMode, type TeamMemberConfig, type TeamPermissionMode, type TeamSettings } from '../team-settings.ts'
import type { HarnessModelLoader } from './HarnessManagePanel.tsx'
import { GLYPH_CHEVRON, GLYPH_MEMBER, GLYPH_PLUS } from './glyphs.ts'
import { harnessIcon } from './icons.ts'
import { effortLabel } from './effort-label.ts'
import { Mark } from './Mark.tsx'
import type { HarnessSettingsModel } from './settingsState.ts'
import css from './SettingsRows.module.css'
import { HARNESS_IDS } from '../harness-ids.ts'
import type { SubscribeNativeCatalog } from './model-catalog-events.ts'

/** Structural subset of the Host model catalog shared across DSH 0.2.x and 0.3.x. */
export interface DshModelCatalogEffort {
  readonly id: string
  readonly name: string
}

export interface DshModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly reasoning?: {
    readonly efforts: readonly DshModelCatalogEffort[]
    readonly defaultEffort?: string
  }
}

export interface DshModelCatalogGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly DshModelCatalogModel[]
}

export interface DshModelCatalog {
  readonly groups: readonly DshModelCatalogGroup[]
  readonly failures: readonly { readonly id: string }[]
}

/** Official Host catalog, also used by the native conversation model selector. */
export type DshModelCatalogLoader = () => Promise<DshModelCatalog>

interface ProviderOption {
  readonly id: string
  readonly name: string
  readonly models: readonly HarnessModelInfo[]
}

interface Props extends PropsLocale<'federatedHarness'> {
  readonly model: HarnessSettingsModel
  readonly loadModels: HarnessModelLoader
  readonly loadDshModels: DshModelCatalogLoader
  readonly subscribeDshCatalog?: ((listener: () => void) => () => void) | undefined
  readonly subscribeNativeCatalog?: SubscribeNativeCatalog | undefined
}

interface CatalogState {
  readonly models: readonly HarnessModelInfo[]
  readonly loading: boolean
  readonly failed: boolean
  readonly confirmed?: boolean
}

interface CardProps extends PropsLocale<'federatedHarness'> {
  readonly member: TeamMemberConfig
  readonly providers: readonly ProviderOption[]
  readonly catalog: CatalogState | undefined
  readonly disabled: boolean
  readonly open: boolean
  readonly incomplete: boolean
  readonly toggle: () => void
  readonly refresh: () => void
  readonly update: (change: (member: TeamMemberConfig) => TeamMemberConfig) => void
  readonly remove: () => void
}

const permissionCopy = {
  'read-only': ['team.permission.readOnly', 'team.permission.readOnlyDesc'],
  'workspace-write': ['team.permission.workspace', 'team.permission.workspaceDesc'],
  'danger-full-access': ['team.permission.full', 'team.permission.fullDesc'],
  'auto-approve': ['team.permission.auto', 'team.permission.autoDesc'],
} as const

function MemberPermissionSelect({ id, value, disabled, harness, t, select }: PropsLocale<'federatedHarness'> & {
  readonly id: string
  readonly harness: HarnessId
  readonly value: TeamPermissionMode | undefined
  readonly disabled: boolean
  readonly select: (mode: TeamPermissionMode) => void
}) {
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)
  const close = () => { setConfirming(false); setAcknowledged(false) }
  return <div className={css.field}>
    <label className={css.fieldLabel} htmlFor={id}>{t('team.permission')}</label>
    <Menu portal autoFocus open={open && !disabled} selectedId={value} onClose={() => { setOpen(false) }}
      listClassName={css.memberPermissionMenu}
      items={teamPermissionModes.filter(mode => supportsMemberPermission(harness, mode)).map(mode => ({ id: mode, label: <span className={css.memberPermissionOption}>
        <span>{t(permissionCopy[mode][0])}</span>
        <span className={css.memberPermissionDescription}>{t(permissionCopy[mode][1])}</span>
      </span> }))}
      onSelect={id => {
        setOpen(false)
        const mode = teamPermissionModes.find(option => option === id)
        if (mode === undefined || mode === value) return
        if (mode === 'danger-full-access') setConfirming(true)
        else select(mode)
      }}
      anchor={<button type="button" id={id} className={`${css.plate} ${css.memberPermissionTrigger}`} disabled={disabled}
        aria-haspopup="menu" aria-expanded={open && !disabled} onClick={() => { setOpen(!open) }}>
        <span>{!supportsMemberPermission(harness, value) ? t('team.permission.select') : value === undefined ? t('team.permission.unset') : t(permissionCopy[value][0])}</span>
        <IconChevronDownOutlineRegular size={16} />
      </button>} />
    {harness === 'kimi' && <span className={css.fieldNote}>{t('team.permission.kimi')}</span>}
    {confirming && <RiskConfirmation open title={t('team.permission.fullConfirm')}
      description={t('team.permission.fullDesc')} acknowledgeLabel={t('team.permission.fullAcknowledge')}
      cancelLabel={t('team.permission.cancel')} closeLabel={t('team.permission.cancel')}
      confirmLabel={t('team.permission.full')} acknowledged={acknowledged} disabled={disabled}
      onAcknowledgedChange={setAcknowledged} onCancel={close}
      onConfirm={() => { if (acknowledged && !disabled) select('danger-full-access'); close() }} />}
  </div>
}

function MemberCard({ t, member, providers, catalog, disabled, open, incomplete, toggle, refresh, update, remove }: CardProps) {
  const id = useId()
  const choices = member.harness === 'dsh'
    ? providers.find(provider => provider.id === member.provider)?.models ?? []
    : catalog?.models ?? []
  const models = [...new Map(choices.map(item => [item.id, item])).values()]
  const selectedModel = models.find(item => item.id === member.model)
  const modelUnavailable = member.model !== '' && selectedModel === undefined
    && catalog?.confirmed === true && !catalog.loading && !catalog.failed
  const offeredEfforts = selectedModel?.reasoningEfforts ?? []
  const efforts = member.harness === 'kimi'
    ? offeredEfforts.map(item => ({ ...item, name: effortLabel(item.id, t, item.name) })) : offeredEfforts
  const defaultEffort = efforts.find(item => item.id === selectedModel?.defaultReasoningEffort)?.name
    ?? selectedModel?.defaultReasoningEffort
  const summary = [t(`harness.${member.harness}`), member.model === '' ? t('team.noModel') : member.model].join(' · ')
  return <div className={css.member} data-open={open}>
    <button type="button" className={css.memberHead} aria-expanded={open} onClick={toggle}>
      <span className={css.avatar}>
        <Mark svg={harnessIcon(member.harness)} className={css.avatarMark} />
      </span>
      <span className={css.memberId}>
        <span className={css.memberName}>
          {member.name === '' ? t('team.new') : member.name}
          {incomplete && !open ? <span className={css.badge}>{t('team.incomplete')}</span> : null}
        </span>
        <span className={css.memberSummary}>{summary}</span>
      </span>
      <Mark svg={GLYPH_CHEVRON} className={css.chevron} />
    </button>
    {open ? <div className={css.memberBody}>
      <div className={css.field}>
        <label className={css.fieldLabel} htmlFor={`${id}-name`}>{t('team.name')}</label>
        <input className={css.plate} id={`${id}-name`} value={member.name} disabled={disabled} maxLength={100}
          placeholder={t('team.namePlaceholder')}
          onChange={event => { const name = event.target.value; update(current => ({ ...current, name })) }} />
      </div>
      <div className={css.fieldGrid}>
        <div className={css.field}>
          <label className={css.fieldLabel} htmlFor={`${id}-harness`}>{t('team.harness')}</label>
          <select id={`${id}-harness`} className={`${css.plate} ${css.fill}`} value={member.harness} disabled={disabled}
            onChange={event => {
              const harness = event.target.value as TeamMemberConfig['harness']
              update(current => ({ ...current, harness, provider: undefined, model: '', effort: undefined }))
            }}>
            {HARNESS_IDS.map(harness =>
              <option key={harness} value={harness}>{t(`harness.${harness}`)}</option>)}
          </select>
        </div>
        {member.harness === 'dsh' ? <div className={css.field}>
          <label className={css.fieldLabel} htmlFor={`${id}-provider`}>{t('team.provider')}</label>
          <select id={`${id}-provider`} className={`${css.plate} ${css.fill}`} value={member.provider ?? ''} disabled={disabled}
            onChange={event => {
              const provider = event.target.value === '' ? undefined : event.target.value
              update(current => ({ ...current, provider, model: '', effort: undefined }))
            }}>
            <option value="">{t('team.selectProvider')}</option>
            {providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name || provider.id}</option>)}
            {member.provider !== undefined && !providers.some(provider => provider.id === member.provider)
              ? <option value={member.provider}>{member.provider}</option> : null}
          </select>
        </div> : null}
        <div className={css.field}>
          <span className={css.fieldLabel}>
            {t('team.model')}
            {catalog?.loading === true ? <span className={css.fieldNote} role="status">{t('settings.loading')}</span> : null}
            {catalog?.failed === true
              ? <button type="button" className={css.fieldAction} disabled={disabled} onClick={refresh}>{t('settings.retry')}</button>
              : null}
          </span>
          <select className={`${css.plate} ${css.fill}`} aria-label={t('team.model')}
            value={member.model} disabled={disabled} onChange={event => {
              const model = event.target.value
              const next = models.find(item => item.id === model)
              update(current => ({
                ...current, model,
                effort: next?.reasoningEfforts?.some(item => item.id === current.effort) ? current.effort : undefined,
              }))
            }}>
            <option value="">{t('team.selectModel')}</option>
            {models.map(item => <option key={item.id} value={item.id}>{item.name === item.id ? item.name : `${item.name} · ${item.id}`}</option>)}
            {member.model !== '' && selectedModel === undefined
              ? <option value={member.model} disabled={modelUnavailable}>
                {modelUnavailable ? `${member.model} · ${t('team.modelUnavailable')}` : member.model}
              </option> : null}
          </select>
        </div>
        <div className={css.field}>
          <label className={css.fieldLabel} htmlFor={`${id}-effort`}>{t('team.effort')}</label>
          <select id={`${id}-effort`} className={`${css.plate} ${css.fill}`}
            value={member.effort ?? ''} disabled={disabled || (efforts.length === 0 && member.effort === undefined)}
            onChange={event => {
              const effort = event.target.value === '' ? undefined : event.target.value
              update(current => ({ ...current, effort }))
            }}>
            <option value="">{t('team.effortNative')}{defaultEffort === undefined ? '' : ` (${defaultEffort})`}</option>
            {efforts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            {member.effort !== undefined && !efforts.some(item => item.id === member.effort)
              ? <option value={member.effort}>{member.effort}</option> : null}
          </select>
          {selectedModel !== undefined && efforts.length === 0
            ? <span className={css.fieldNote}>{t('team.noEfforts')}</span> : null}
        </div>
      </div>
      <MemberPermissionSelect id={`${id}-permission`} value={member.permissionMode} harness={member.harness} disabled={disabled} t={t}
        select={permissionMode => { update(current => ({ ...current, permissionMode })) }} />
      <div className={css.field}>
        <label className={css.fieldLabel} htmlFor={`${id}-max-parallel`}>{t('team.maxParallel')}</label>
        <input id={`${id}-max-parallel`} className={`${css.plate} ${css.fill}`} type="number" min={1} step={1}
          key={member.maxParallel ?? DEFAULT_MEMBER_MAX_PARALLEL} defaultValue={member.maxParallel ?? DEFAULT_MEMBER_MAX_PARALLEL}
          disabled={disabled} aria-describedby={`${id}-max-parallel-note`}
          onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }}
          onBlur={event => {
            const field = event.currentTarget
            const maxParallel = field.valueAsNumber
            if (!Number.isSafeInteger(maxParallel) || maxParallel < 1) {
              field.value = String(member.maxParallel ?? DEFAULT_MEMBER_MAX_PARALLEL)
              return
            }
            if (maxParallel !== (member.maxParallel ?? DEFAULT_MEMBER_MAX_PARALLEL)) update(current => ({ ...current, maxParallel }))
          }} />
        <span id={`${id}-max-parallel-note`} className={css.fieldNote}>{t('team.maxParallelNote')}</span>
      </div>
      <div className={css.field}>
        <label className={css.fieldLabel} htmlFor={`${id}-description`}>{t('team.description')}</label>
        <input className={css.plate} id={`${id}-description`} value={member.description} disabled={disabled} maxLength={200}
          placeholder={t('team.descriptionPlaceholder')}
          onChange={event => { const description = event.target.value; update(current => ({ ...current, description })) }} />
      </div>
      <div className={css.field}>
        <label className={css.fieldLabel} htmlFor={`${id}-instructions`}>{t('team.instructions')}</label>
        <textarea className={css.textarea} id={`${id}-instructions`} rows={4} value={member.instructions}
          disabled={disabled} maxLength={16000} placeholder={t('team.instructionsPlaceholder')}
          onChange={event => { const instructions = event.target.value; update(current => ({ ...current, instructions })) }} />
      </div>
      <div className={css.memberActions}>
        <button type="button" className={css.textButton} disabled={disabled || catalog?.loading === true}
          onClick={refresh}>{t('team.refreshModels')}</button>
        <button type="button" className={css.textButton} disabled={disabled} onClick={remove}
          aria-label={`${t('team.remove')} ${member.name === '' ? member.id : member.name}`}>{t('team.remove')}</button>
      </div>
    </div> : null}
  </div>
}

/** @param settings - Team document. @returns Members missing required fields or a compatible launch permission. */
function incompleteIds(settings: TeamSettings): readonly string[] {
  return settings.members.filter(member => {
    if (!supportsMemberPermission(member.harness, member.permissionMode)) return true
    try {
      parseTeamSettings({ ...settings, members: [member] })
      return false
    } catch { return true }
  }).map(member => member.id)
}

function nativeCatalog(result: Awaited<ReturnType<HarnessModelLoader>>): CatalogState {
  return { models: result.models ?? [], loading: false, failed: false,
    confirmed: result.source !== 'profile' && result.needsRefresh !== true }
}

/**
 * List the configured roles as collapsible cards; every edit is written at once,
 * and a role the Host would refuse stays a local draft until it is filled in.
 * @param props Locale, confirmed settings, and the official/native model loaders.
 * @returns The role list.
 */
export function TeamMembersPanel({ t, model, loadModels, loadDshModels, subscribeDshCatalog, subscribeNativeCatalog }: Props) {
  const confirmed = model.settings.team ?? { members: [], allowSubagents: false }
  const [value, setValue] = useState<TeamSettings>(confirmed)
  const [open, setOpen] = useState<readonly string[]>([])
  const [providers, setProviders] = useState<readonly ProviderOption[]>([])
  const [catalogs, setCatalogs] = useState<Partial<Record<HarnessId, CatalogState>>>({})
  const pending = useRef(new Set<HarnessId>())
  const refreshPending = useRef(new Set<HarnessId>())
  const sent = useRef<string | undefined>(undefined)
  const localOnly = useRef(false)
  const mounted = useRef(false)
  const addButton = useRef<HTMLButtonElement>(null)
  const disabled = model.loading || model.error === 'load' || model.error === 'team-conflict'
  const incomplete = incompleteIds(value)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    const text = JSON.stringify(confirmed)
    if (!localOnly.current && (sent.current === undefined || text === sent.current)) setValue(confirmed)
  }, [model.settings.team])
  const load = useCallback(async function load(harness: HarnessId, refresh: boolean) {
    if (pending.current.has(harness)) {
      if (refresh) refreshPending.current.add(harness)
      return
    }
    pending.current.add(harness)
    setCatalogs(current => ({ ...current, [harness]: { models: current[harness]?.models ?? [], loading: true, failed: false } }))
    try {
      let next: CatalogState
      if (harness === 'dsh') {
        const result = await loadDshModels()
        next = { models: [], loading: false, failed: result.failures.length > 0, confirmed: true }
        if (mounted.current) setProviders(previous => [
          ...result.groups.map(group => ({ id: group.id, name: group.name, models: group.models.map(item => ({
            id: item.id, name: item.name,
            ...(item.reasoning === undefined ? {} : {
              reasoningEfforts: item.reasoning.efforts,
              ...(item.reasoning.defaultEffort === undefined ? {} : { defaultReasoningEffort: item.reasoning.defaultEffort }),
            }),
          })) })),
          ...previous.filter(provider => result.failures.some(failure => failure.id === provider.id)),
        ])
      } else {
        const result = await loadModels(harness, refresh)
        if (!result.ok) throw new Error(result.error ?? 'Model catalog unavailable')
        next = nativeCatalog(result)
      }
      if (mounted.current) setCatalogs(current => ({ ...current, [harness]: next }))
    } catch (error: unknown) {
      // Keep the last catalog and saved choices available during discovery errors.
      if (mounted.current) setCatalogs(current => ({ ...current, [harness]: { models: current[harness]?.models ?? [], loading: false, failed: true } }))
    } finally {
      pending.current.delete(harness)
      if (refreshPending.current.delete(harness) && mounted.current) void load(harness, true)
    }
  }, [loadDshModels, loadModels])
  const harnesses = [...new Set(value.members.map(member => member.harness))].join(',')
  useEffect(() => {
    for (const harness of harnesses.split(',').filter(Boolean) as HarnessId[]) void load(harness, false)
  }, [harnesses, load])
  const hasDshMember = value.members.some(member => member.harness === 'dsh')
  useEffect(() => hasDshMember ? subscribeDshCatalog?.(() => { void load('dsh', true) }) : undefined,
    [hasDshMember, load, subscribeDshCatalog])
  useEffect(() => subscribeNativeCatalog?.(({ harness, result }) => {
    if (result === null) refreshPending.current.delete(harness)
    setCatalogs(current => ({ ...current, [harness]: result === null
      ? { models: [], loading: false, failed: false } : nativeCatalog(result) }))
  }), [subscribeNativeCatalog])
  const commit = (next: TeamSettings): void => {
    setValue(next)
    const missing = new Set(incompleteIds(next))
    localOnly.current = missing.size > 0
    // Incomplete members wait locally: a saved one keeps its confirmed version
    // and a new one is left out, while every other edit is still written.
    const savable = missing.size === 0 ? next : { ...next, members: next.members.flatMap(member => {
      if (!missing.has(member.id)) return [member]
      const saved = confirmed.members.find(item => item.id === member.id)
      return saved === undefined ? [] : [saved]
    }) }
    const text = JSON.stringify(savable)
    if (missing.size > 0 && text === JSON.stringify(confirmed)) return
    sent.current = text
    model.save({ team: savable })
  }
  const updateMember = (id: string, change: (member: TeamMemberConfig) => TeamMemberConfig): void => {
    commit({ ...value, members: value.members.map(member => member.id === id ? change(member) : member) })
  }
  return <section className={css.sectionStack} aria-label={t('settings.tab.team')}>
    <div className={css.sectionGroup}>
      <div className={css.sectionHeader}>
        <div>
          <h3 className={css.sectionTitle}>{t('team.members.title')}</h3>
          <p className={css.sectionSub}>{t('team.intro')}</p>
        </div>
      </div>
      <div className={css.memberList}>
        {incomplete.length === 0 ? null : <p className={css.fieldNote} role="status">{t('team.incompleteHint')}</p>}
        {value.members.map(member => <MemberCard key={member.id} t={t} member={member} providers={providers}
          catalog={catalogs[member.harness]} disabled={disabled} open={open.includes(member.id)}
          incomplete={incomplete.includes(member.id)}
          toggle={() => {
            if (!open.includes(member.id) && member.harness !== 'dsh') void load(member.harness, true)
            setOpen(current => current.includes(member.id)
              ? current.filter(id => id !== member.id)
              : [...current, member.id])
          }}
          refresh={() => { void load(member.harness, true) }}
          update={change => { updateMember(member.id, change) }}
          remove={() => {
            commit({ ...value, members: value.members.filter(item => item.id !== member.id) })
            setOpen(current => current.filter(id => id !== member.id))
            addButton.current?.focus()
          }} />)}
        {value.members.length === 0 ? <div className={css.empty}>
          <Mark svg={GLYPH_MEMBER} className={css.emptyMark} />
          <span className={css.emptyText}>{t('team.empty')}</span>
        </div> : null}
        <button type="button" ref={addButton} className={css.addTile}
          disabled={disabled || value.members.length >= 128}
          onClick={() => {
            const id = `member-${crypto.randomUUID().slice(0, 8)}`
            commit({
              ...value,
              members: [...value.members, { id, name: '', harness: 'dsh', model: '', description: '', instructions: '', permissionMode: 'read-only' }],
            })
            setOpen(current => [...current, id])
          }}>
          <Mark svg={GLYPH_PLUS} className={css.addMark} />
          {t('team.add')}
        </button>
      </div>
    </div>

    <div className={css.sectionGroup}>
      <div className={css.sectionHeader}>
        <h3 className={css.sectionTitle}>{t('team.options.title')}</h3>
      </div>
      <div className={css.sectionCard}>
        <div className={css.row}>
          <div className={css.rowText}>
            <span className={css.rowTitle}>{t('team.allowSubagents')}</span>
          </div>
          <Switch checked={value.allowSubagents} disabled={disabled} label={t('team.allowSubagents')}
            onChange={allowSubagents => { commit({ ...value, allowSubagents }) }} />
        </div>
        <div className={css.row}>
          <div className={css.rowText}>
            <span className={css.rowTitle}>{t('team.officialAgentTeam')}</span>
            <span className={css.rowDesc}>{t('team.officialAgentTeamDesc')}</span>
          </div>
          <div className={css.segmented} role="radiogroup" aria-label={t('team.officialAgentTeam')}>
            {(['disabled', 'manual', 'enabled'] as const satisfies readonly AgentTeamMode[]).map(mode => {
              const current = model.settings.agentTeamMode ?? DEFAULT_AGENT_TEAM_MODE
              const active = current === mode
              return <button key={mode} type="button" role="radio" aria-checked={active}
                className={css.segment} data-active={active} disabled={disabled}
                onClick={() => { if (!active) model.save({ agentTeamMode: mode }) }}>
                {t(`team.officialAgentTeam.${mode}`)}
              </button>
            })}
          </div>
        </div>
      </div>
    </div>
  </section>
}
