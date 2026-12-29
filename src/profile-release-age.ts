/**
 * Cross-platform, multi-DSH-version helper for resolving the active DSH profile
 * directory and applying user-confirmed `minimumReleaseAgeExclude` entries to
 * `<profileDir>/pnpm-workspace.yaml` without weakening global supply-chain policies.
 * @module dsh-together/profile-release-age
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { probeReleaseAge } from './profile-policy-probe.ts'
import {
  NPM_PACKAGE_NAME_RE,
  PLUGIN_PACKAGE_NAME,
  normalizePluginVersion,
  type ReleaseAgeExemptEntry,
  type ReleaseAgeExemptRequest,
  type ReleaseAgeExemptResponse,
} from './plugin-update-contract.ts'

export type ProfileDirSource =
  | 'profileContext'
  | 'loaderBaseDir'
  | 'envProfileDir'
  | 'envProfileName'
  | 'moduleAncestor'
  | 'defaultFallback'

export interface ResolvedProfileDir {
  readonly dir: string
  readonly source: ProfileDirSource
}

export interface ResolveProfileDirOptions {
  readonly ctx?: unknown
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly homeDir?: string
  readonly moduleFilePath?: string
  readonly requiredEntries?: readonly ReleaseAgeExemptEntry[]
}

export type ExemptReleaseAgeResult =
  | ReleaseAgeExemptResponse
  | {
      readonly ok: false
      readonly code: 'profile-not-found' | 'no-eligible-entries' | 'workspace-unreadable' | 'write-failed'
      readonly error: string
      readonly profileDir?: string
    }

const CORDIS_ROOT_SYMBOL = Symbol.for('cordis.root')
const WINDOWS_TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

function safeReadText(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, 'utf8')
  } catch {
    return undefined
  }
}

function expandHome(raw: string, homeDir: string): string {
  const trimmed = raw.trim()
  if (trimmed === '~') return homeDir
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homeDir, trimmed.slice(2))
  }
  return trimmed
}

function resolveDshHome(env: Readonly<Record<string, string | undefined>>, homeDir: string): string {
  const raw = env.DSH_HOME?.trim()
  if (raw) return resolve(expandHome(raw, homeDir))
  return join(homeDir, '.dsh')
}

function isAbsolutePathAny(candidate: string): boolean {
  return isAbsolute(candidate) || /^[A-Za-z]:[\\/]/u.test(candidate) || /^\\\\[^\\]+\\[^\\]+/u.test(candidate)
}

function readJsonRecord(filePath: string): Record<string, unknown> | undefined {
  return parseJsonRecord(safeReadText(filePath))
}

function parseJsonRecord(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function hasDshProfileField(manifest: Record<string, unknown> | undefined): boolean {
  if (!manifest) return false
  const dsh = manifest.dsh
  return typeof dsh === 'object' && dsh !== null && !Array.isArray(dsh) && 'profile' in dsh
}

function isProfileDirectory(dir: string): boolean {
  if (!dir || !isAbsolutePathAny(dir)) return false
  return existsSync(join(dir, 'package.json'))
    || existsSync(join(dir, 'pnpm-workspace.yaml'))
    || existsSync(join(dir, 'pnpm-lock.yaml'))
}

function hasProfileMarker(dir: string): boolean {
  if (!isProfileDirectory(dir)) return false
  if (existsSync(join(dir, 'pnpm-lock.yaml')) || existsSync(join(dir, 'pnpm-workspace.yaml'))) {
    return true
  }
  return hasDshProfileField(readJsonRecord(join(dir, 'package.json')))
}

function safeReadProp(obj: unknown, key: PropertyKey): unknown {
  if (typeof obj !== 'object' || obj === null) return undefined
  try {
    return (obj as Record<PropertyKey, unknown>)[key]
  } catch {
    // Cordis 4.2+ context proxies throw `cannot get property "<key>" without inject`
    // for uninjected string property reads (including `.root` and `.baseDir`).
    return undefined
  }
}

function safeContextGet(ctx: unknown, key: string): unknown {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  const candidates: unknown[] = [ctx]
  // Prefer Cordis's symbol-keyed root pointer first (never hits string-property inject traps),
  // then fall back to `.root` behind `safeReadProp`.
  for (const rootKey of [CORDIS_ROOT_SYMBOL, 'root'] as const) {
    const rootObj = safeReadProp(ctx, rootKey)
    if (typeof rootObj === 'object' && rootObj !== null && !candidates.includes(rootObj)) {
      candidates.push(rootObj)
    }
  }
  for (const candidate of candidates) {
    const getter = safeReadProp(candidate, 'get')
    if (typeof getter === 'function') {
      try {
        const value = (getter as (name: string) => unknown).call(candidate, key)
        if (value !== undefined) return value
      } catch {
        // Ignore strict/unmounted context lookup errors.
      }
    }
    const direct = safeReadProp(candidate, key)
    if (direct !== undefined) return direct
  }
  return undefined
}

function extractProfileContextDir(profileContext: unknown): string | undefined {
  if (typeof profileContext !== 'object' || profileContext === null) return undefined
  for (const key of ['dir', 'profileDir'] as const) {
    const value = safeReadProp(profileContext, key)
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }
  return undefined
}

function findProfileDirFromModulePath(moduleFilePath: string): string | undefined {
  let current = resolve(dirname(moduleFilePath))
  for (let depth = 0; depth < 24; depth += 1) {
    if (basename(current) === 'node_modules') {
      const parent = dirname(current)
      // Skip pnpm virtual-store inner `node_modules` (`<profile>/node_modules/.pnpm/<pkg>/node_modules`).
      if (basename(dirname(parent)) !== '.pnpm' && hasProfileMarker(parent) && existsSync(join(parent, 'package.json'))) {
        return parent
      }
    }
    const next = dirname(current)
    if (next === current) break
    current = next
  }
  return undefined
}

function profileReferencesPluginOrEntries(dir: string, requiredEntries?: readonly ReleaseAgeExemptEntry[]): boolean {
  const manifest = readJsonRecord(join(dir, 'package.json'))
  const deps = manifest?.dependencies
  if (typeof deps === 'object' && deps !== null && !Array.isArray(deps)) {
    if (Object.hasOwn(deps, PLUGIN_PACKAGE_NAME)) return true
  }
  if (requiredEntries && requiredEntries.length > 0) {
    const locked = readProfileLockedPackages(dir)
    for (const entry of requiredEntries) {
      if (locked.has(`${entry.name}@${entry.version}`)) return true
    }
  }
  return false
}

/**
 * Resolve the active DSH profile directory across DSH 0.2.x / 0.3.x / 0.4.x,
 * official Desktop, third-party Desktop shells, `dsh web`, CLI runs, custom
 * `DSH_HOME` / `DSH_PROFILE` / `DSH_PROFILE_DIR`, and linked or npm-installed layouts.
 */
export function resolveActiveProfileDir(options: ResolveProfileDirOptions = {}): ResolvedProfileDir | undefined {
  const env = options.env ?? process.env
  const home = options.homeDir ?? homedir()

  // 1. Authoritative Cordis `profileContext` service (DSH 0.2.2+ / 0.3.x / 0.4.x).
  const profileContextDir = extractProfileContextDir(safeContextGet(options.ctx, 'profileContext'))
  if (profileContextDir !== undefined && isProfileDirectory(profileContextDir)) {
    return { dir: resolve(profileContextDir), source: 'profileContext' }
  }

  // 2. Cordis `loader.baseDir` or `ctx.baseDir` when it carries profile markers.
  const loader = safeContextGet(options.ctx, 'loader')
  const loaderBaseDir = safeReadProp(loader, 'baseDir')
  const ctxBaseDir = safeReadProp(options.ctx, 'baseDir')
  for (const candidate of [loaderBaseDir, ctxBaseDir]) {
    if (typeof candidate === 'string' && candidate.trim() !== '' && hasProfileMarker(candidate.trim())) {
      return { dir: resolve(candidate.trim()), source: 'loaderBaseDir' }
    }
  }

  // 3. Explicit environment variables (`DSH_PROFILE_DIR`, then `DSH_HOME` + `DSH_PROFILE`).
  const envProfileDir = env.DSH_PROFILE_DIR?.trim()
  if (envProfileDir) {
    const expanded = resolve(expandHome(envProfileDir, home))
    if (isProfileDirectory(expanded)) {
      return { dir: expanded, source: 'envProfileDir' }
    }
  }

  const dshHome = resolveDshHome(env, home)
  const envProfileName = env.DSH_PROFILE?.trim()
  if (envProfileName && !/[\\/]/u.test(envProfileName) && envProfileName !== '.' && envProfileName !== '..') {
    const candidate = join(dshHome, 'profiles', envProfileName)
    if (isProfileDirectory(candidate)) {
      return { dir: resolve(candidate), source: 'envProfileName' }
    }
  }

  // 4. Ancestor walk from the loaded plugin path (`<profile>/node_modules/...`).
  if (options.moduleFilePath) {
    const fromModule = findProfileDirFromModulePath(options.moduleFilePath)
    if (fromModule) {
      return { dir: fromModule, source: 'moduleAncestor' }
    }
  }

  // 5. Verified default fallback (`desktop`, then `web`) under DSH home and platform app-data roots.
  const homes = new Set<string>([dshHome])
  const ctxDshHome = safeContextGet(options.ctx, 'dshHomePath')
  if (typeof ctxDshHome === 'string' && ctxDshHome.trim() !== '') {
    homes.add(resolve(expandHome(ctxDshHome, home)))
  }
  for (const extraRoot of [env.APPDATA, env.LOCALAPPDATA]) {
    if (extraRoot && extraRoot.trim() !== '') {
      homes.add(join(extraRoot.trim(), 'dsh'))
    }
  }
  for (const root of homes) {
    for (const profileName of ['desktop', 'web'] as const) {
      const candidate = join(root, 'profiles', profileName)
      if (hasProfileMarker(candidate) && profileReferencesPluginOrEntries(candidate, options.requiredEntries)) {
        return { dir: resolve(candidate), source: 'defaultFallback' }
      }
    }
  }

  return undefined
}

function stripPeerSuffix(version: string): string {
  const idx = version.indexOf('(')
  return (idx === -1 ? version : version.slice(0, idx)).trim()
}

function addLockedSpec(target: Set<string>, rawName: string, rawVersion: string): void {
  const name = rawName.trim().replace(/^['"]|['"]$/gu, '')
  const normalized = normalizePluginVersion(stripPeerSuffix(rawVersion.trim().replace(/^['"]|['"]$/gu, '')))
  if (!name || !normalized || !NPM_PACKAGE_NAME_RE.test(name)) return
  target.add(`${name}@${normalized}`)
}

/**
 * Collect exact `name@version` entries currently recorded in `<profileDir>/pnpm-lock.yaml`
 * and `<profileDir>/package.json`. Used to verify that exempted entries already belong
 * to the user's profile rather than arbitrary unrequested packages.
 */
export function readProfileLockedPackages(profileDir: string): ReadonlySet<string> {
  const found = parseLockfilePackages(safeReadText(join(profileDir, 'pnpm-lock.yaml')))
  const manifest = readJsonRecord(join(profileDir, 'package.json'))
  for (const section of ['dependencies', 'optionalDependencies', 'devDependencies'] as const) {
    const record = manifest?.[section]
    if (typeof record !== 'object' || record === null || Array.isArray(record)) continue
    for (const [name, value] of Object.entries(record)) {
      if (typeof value === 'string') {
        addLockedSpec(found, name, value)
      }
    }
  }

  return found
}

function parseLockfilePackages(lockText: string | undefined): Set<string> {
  const found = new Set<string>()
  if (lockText !== undefined) {
    const lines = lockText.split(/\r?\n/u)
    let section: 'none' | 'importers' | 'packages' | 'snapshots' = 'none'
    let currentImporterDep: string | undefined

    for (const line of lines) {
      if (/^[A-Za-z0-9_-]+:/u.test(line)) {
        if (line.startsWith('importers:')) section = 'importers'
        else if (line.startsWith('packages:')) section = 'packages'
        else if (line.startsWith('snapshots:')) section = 'snapshots'
        else section = 'none'
        currentImporterDep = undefined
        continue
      }

      if (section === 'packages' || section === 'snapshots') {
        // Two-space indented package key: `  '@harness-together/goal-plus@0.1.3':` or `  dsh-harness-together@0.1.27-beta.5:`
        const keyMatch = /^  ['"]?((?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+)@([^'":\s(]+)(?:\([^'":]*\))?['"]?:\s*/u.exec(line)
        if (keyMatch) {
          addLockedSpec(found, keyMatch[1] ?? '', keyMatch[2] ?? '')
        }
        continue
      }

      if (section === 'importers') {
        const depMatch = /^      ['"]?((?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+)['"]?:\s*$/u.exec(line)
        if (depMatch) {
          currentImporterDep = depMatch[1]
          continue
        }
        if (currentImporterDep !== undefined) {
          const verMatch = /^        (?:version|specifier):\s*['"]?([^'":\s]+)['"]?\s*$/u.exec(line)
          if (verMatch) {
            addLockedSpec(found, currentImporterDep, verMatch[1] ?? '')
          }
        }
      }
    }
  }

  return found
}

interface ParsedExcludeRule {
  readonly name: string
  readonly versions: 'all' | string[]
}

interface WorkspaceBlockItem {
  readonly kind: 'comment' | 'entry'
  readonly line?: string
  readonly rule?: ParsedExcludeRule
  readonly rawText?: string
  readonly comment?: string
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('\'') && trimmed.endsWith('\'')) {
    return trimmed.slice(1, -1).replace(/''/gu, '\'')
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/gu, '$1')
  }
  return trimmed
}

function stripTrailingYamlComment(raw: string): { readonly value: string; readonly comment?: string } {
  let quote: '\'' | '"' | null = null
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (quote === '\'') {
      if (ch === '\'') {
        if (raw[i + 1] === '\'') { i += 1; continue }
        quote = null
      }
      continue
    }
    if (quote === '"') {
      if (ch === '\\') { i += 1; continue }
      if (ch === '"') quote = null
      continue
    }
    if (ch === '\'' || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '#' && i > 0 && (raw[i - 1] === ' ' || raw[i - 1] === '\t')) {
      return {
        value: raw.slice(0, i).trimEnd(),
        comment: raw.slice(i).trimEnd(),
      }
    }
  }
  return { value: raw.trimEnd() }
}

function parseExcludeRuleValue(scalar: string): ParsedExcludeRule | null {
  const trimmed = scalar.trim()
  if (!trimmed) return null
  const atIndex = trimmed.indexOf('@', trimmed.startsWith('@') ? 1 : 0)
  if (atIndex === -1) {
    // Wildcard (`*`, `@scope/*`) or bare package name covering all versions.
    return { name: trimmed, versions: 'all' }
  }
  const name = trimmed.slice(0, atIndex).trim()
  const rest = trimmed.slice(atIndex + 1).trim()
  if (!name || !rest) return null
  const versions = rest
    .split('||')
    .map(part => part.trim())
    .filter(Boolean)
  if (versions.length === 0) return null
  return { name, versions }
}

function ruleMatchesEntry(rule: ParsedExcludeRule, entry: ReleaseAgeExemptEntry): boolean {
  if (rule.name === '*') return true
  if (rule.name.endsWith('/*')) {
    const prefix = rule.name.slice(0, -1)
    if (entry.name.startsWith(prefix)) return true
  }
  if (rule.name !== entry.name) return false
  if (rule.versions === 'all') return true
  return rule.versions.includes(entry.version)
}

function formatExcludeScalar(rule: ParsedExcludeRule): string {
  const value = rule.versions === 'all'
    ? rule.name
    : `${rule.name}@${rule.versions.join(' || ')}`
  const needsQuotes = value.startsWith('@')
    || value.startsWith('*')
    || value.startsWith('!')
    || value.startsWith('&')
    || value.startsWith('?')
    || /[:#[\]{},>'"]/u.test(value)
  if (!needsQuotes) return value
  return `'${value.replace(/'/gu, '\'\'')}'`
}

function parseFlowSequence(raw: string): string[] | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null
  const inner = trimmed.slice(1, -1).trim()
  if (!inner) return []
  const items: string[] = []
  let buf = ''
  let quote: '\'' | '"' | null = null
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!
    if (quote === '\'') {
      buf += ch
      if (ch === '\'') {
        if (inner[i + 1] === '\'') { buf += inner[i + 1]!; i += 1; continue }
        quote = null
      }
      continue
    }
    if (quote === '"') {
      buf += ch
      if (ch === '\\' && i + 1 < inner.length) { buf += inner[i + 1]!; i += 1; continue }
      if (ch === '"') quote = null
      continue
    }
    if (ch === '\'' || ch === '"') {
      quote = ch
      buf += ch
      continue
    }
    if (ch === ',') {
      const value = unquoteYamlScalar(buf)
      if (value) items.push(value)
      buf = ''
      continue
    }
    buf += ch
  }
  if (quote !== null) return null
  const tail = unquoteYamlScalar(buf)
  if (tail) items.push(tail)
  return items
}

export interface MergeWorkspaceExcludeResult {
  readonly content: string
  readonly added: readonly string[]
  readonly alreadyExcluded: readonly string[]
  readonly changed: boolean
}

/**
 * Merge exact `name@version` entries into `minimumReleaseAgeExclude` inside
 * a `pnpm-workspace.yaml` document while preserving EOL (`\r\n` vs `\n`),
 * unrelated keys, comments, and merging same-package rows into pnpm's single-row
 * `name@v1 || v2` union format (avoiding pnpm's duplicate-row shadow bug).
 */
export function mergeMinimumReleaseAgeExcludesInYaml(
  yamlContent: string,
  entries: readonly ReleaseAgeExemptEntry[],
  defaultEol: '\n' | '\r\n' = '\n',
): MergeWorkspaceExcludeResult {
  const eol = /\r\n/u.test(yamlContent) ? '\r\n' : (yamlContent === '' ? defaultEol : '\n')
  const flowRe = /^minimumReleaseAgeExclude:[ \t]*(\[[^\r\n]*\])[ \t]*(#[^\r\n]*)?(\r?\n|$)/mu
  const blockRe = /^minimumReleaseAgeExclude:[ \t]*(#[^\r\n]*)?\r?\n((?:(?:[ \t]+[^\r\n]*|[ \t]*#[^\r\n]*)\r?\n?|\r?\n)*)/mu

  const items: WorkspaceBlockItem[] = []
  let indent = '  '
  let headerComment = ''
  let matchMode: 'none' | 'flow' | 'block' = 'none'
  let matchedRange: { start: number; end: number } | undefined

  const flowMatch = flowRe.exec(yamlContent)
  if (flowMatch !== null) {
    const parsedFlow = parseFlowSequence(flowMatch[1] ?? '')
    if (parsedFlow === null) {
      throw new Error('Could not parse flow-style minimumReleaseAgeExclude in pnpm-workspace.yaml')
    }
    matchMode = 'flow'
    headerComment = flowMatch[2] ? ` ${flowMatch[2]}` : ''
    matchedRange = { start: flowMatch.index, end: flowMatch.index + flowMatch[0].length }
    for (const rawItem of parsedFlow) {
      const rule = parseExcludeRuleValue(rawItem)
      if (!rule) throw new Error(`Unsupported minimumReleaseAgeExclude entry: ${rawItem}`)
      items.push({ kind: 'entry', rule })
    }
  } else {
    const blockMatch = blockRe.exec(yamlContent)
    if (blockMatch !== null) {
      matchMode = 'block'
      headerComment = blockMatch[1] ? ` ${blockMatch[1]}` : ''
      matchedRange = { start: blockMatch.index, end: blockMatch.index + blockMatch[0].length }
      const body = blockMatch[2] ?? ''
      const indentMatch = /^([ \t]+)-/mu.exec(body)
      if (indentMatch?.[1]) indent = indentMatch[1]

      const physical = body.split(/\r?\n/u)
      if (physical[physical.length - 1] === '') physical.pop()

      for (let i = 0; i < physical.length; i += 1) {
        const line = physical[i]!
        if (line.trim() === '' || /^[ \t]*#/u.test(line)) {
          items.push({ kind: 'comment', line })
          continue
        }
        const rowMatch = /^([ \t]+)-[ \t]+(.*)$/u.exec(line)
        if (!rowMatch) {
          throw new Error(`Unrecognized line in minimumReleaseAgeExclude: ${line}`)
        }
        const rowIndent = rowMatch[1]!
        const parts = [rowMatch[2]!]
        while (i + 1 < physical.length) {
          const next = physical[i + 1]!
          if (next.trim() === '' || /^[ \t]*#/u.test(next)) break
          const leading = /^([ \t]+)/u.exec(next)?.[1]?.length ?? 0
          if (leading <= rowIndent.length || /^[ \t]+-[ \t]+/u.test(next)) break
          parts.push(next.trim())
          i += 1
        }
        const joined = parts.join(' ')
        const { value, comment } = stripTrailingYamlComment(joined)
        const scalar = unquoteYamlScalar(value)
        const rule = parseExcludeRuleValue(scalar)
        if (!rule) {
          throw new Error(`Unsupported minimumReleaseAgeExclude entry: ${scalar}`)
        }
        items.push({
          kind: 'entry',
          rule,
          ...(comment ? { comment } : {}),
        })
      }
    }
  }

  // Merge any pre-existing duplicate rows for the same package name while preserving order.
  const mergedItems: WorkspaceBlockItem[] = []
  const byName = new Map<string, number>()
  let hadDuplicates = false
  for (const item of items) {
    if (item.kind !== 'entry' || !item.rule) {
      mergedItems.push(item)
      continue
    }
    const existingIdx = byName.get(item.rule.name)
    if (existingIdx === undefined) {
      byName.set(item.rule.name, mergedItems.length)
      mergedItems.push({
        kind: 'entry',
        rule: {
          name: item.rule.name,
          versions: item.rule.versions === 'all' ? 'all' : [...item.rule.versions],
        },
        ...(item.comment ? { comment: item.comment } : {}),
      })
      continue
    }
    hadDuplicates = true
    const targetItem = mergedItems[existingIdx]!
    const targetRule = targetItem.rule!
    if (targetRule.versions === 'all' || item.rule.versions === 'all') {
      mergedItems[existingIdx] = {
        ...targetItem,
        rule: { name: targetRule.name, versions: 'all' },
      }
    } else {
      const combined = [...targetRule.versions]
      for (const ver of item.rule.versions) {
        if (!combined.includes(ver)) combined.push(ver)
      }
      mergedItems[existingIdx] = {
        ...targetItem,
        rule: { name: targetRule.name, versions: combined },
      }
    }
  }

  const added: string[] = []
  const alreadyExcluded: string[] = []
  const newItems: WorkspaceBlockItem[] = []

  for (const entry of entries) {
    const spec = `${entry.name}@${entry.version}`
    const alreadyCovered = mergedItems.some(item => item.kind === 'entry' && item.rule && ruleMatchesEntry(item.rule, entry))
      || newItems.some(item => item.kind === 'entry' && item.rule && ruleMatchesEntry(item.rule, entry))
    if (alreadyCovered) {
      if (!alreadyExcluded.includes(spec)) alreadyExcluded.push(spec)
      continue
    }
    const existingIdx = byName.get(entry.name)
    if (existingIdx !== undefined) {
      const targetItem = mergedItems[existingIdx]!
      const targetRule = targetItem.rule!
      if (targetRule.versions !== 'all') {
        targetRule.versions.push(entry.version)
      }
    } else {
      const pending = newItems.find(item => item.kind === 'entry' && item.rule?.name === entry.name)
      if (pending?.rule && pending.rule.versions !== 'all') {
        pending.rule.versions.push(entry.version)
      } else {
        newItems.push({
          kind: 'entry',
          rule: { name: entry.name, versions: [entry.version] },
        })
      }
    }
    added.push(spec)
  }

  if (added.length === 0 && !hadDuplicates) {
    return { content: yamlContent, added, alreadyExcluded, changed: false }
  }

  // Insert newly added entries right after the last existing entry so any trailing blank lines
  // or section comments before the next top-level YAML key stay attached to that next section.
  if (newItems.length > 0) {
    let insertAt = 0
    for (let i = mergedItems.length - 1; i >= 0; i -= 1) {
      if (mergedItems[i]?.kind === 'entry') {
        insertAt = i + 1
        break
      }
    }
    mergedItems.splice(insertAt, 0, ...newItems)
  }

  const renderedLines = mergedItems.map(item => {
    if (item.kind === 'comment') return item.line ?? ''
    const suffix = item.comment ? ` ${item.comment}` : ''
    return `${indent}- ${formatExcludeScalar(item.rule!)}${suffix}`
  })
  const blockText = `minimumReleaseAgeExclude:${headerComment}${eol}${renderedLines.join(eol)}${eol}`

  if (matchMode === 'none' || !matchedRange) {
    const base = yamlContent.trim() === ''
      ? `packages:${eol}  - .${eol}`
      : (yamlContent.endsWith('\n') || yamlContent.endsWith('\r\n') ? yamlContent : `${yamlContent}${eol}`)
    return {
      content: `${base}${blockText}`,
      added,
      alreadyExcluded,
      changed: true,
    }
  }

  const nextContent = `${yamlContent.slice(0, matchedRange.start)}${blockText}${yamlContent.slice(matchedRange.end)}`
  return {
    content: nextContent,
    added,
    alreadyExcluded,
    changed: nextContent !== yamlContent,
  }
}

function isTransientRenameError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : ''
  return WINDOWS_TRANSIENT_RENAME_CODES.has(code)
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise(resolveDelay => { setTimeout(resolveDelay, ms) })
}

async function writeFileAtomicCrossPlatform(targetPath: string, content: string): Promise<void> {
  let existingMode: number | undefined
  try {
    const info = await stat(targetPath)
    existingMode = info.mode & 0o777
  } catch {
    existingMode = undefined
  }
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  await writeFile(tmpPath, content, {
    encoding: 'utf8',
    ...(existingMode !== undefined ? { mode: existingMode } : {}),
  })
  try {
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        await rename(tmpPath, targetPath)
        return
      } catch (error) {
        if (attempt < 4 && isTransientRenameError(error)) {
          await sleepMs(120 * attempt)
          continue
        }
        throw error
      }
    }
  } catch (error) {
    await unlink(tmpPath).catch(() => {})
    throw error
  }
}

/** Skip links, ranges, executable package sources and path segments in cache lookups. */
function exactPins(manifest: Record<string, unknown> | undefined): ReleaseAgeExemptEntry[] {
  const pins: ReleaseAgeExemptEntry[] = []
  for (const section of ['dependencies', 'optionalDependencies']) {
    const deps = manifest?.[section]
    if (!deps || typeof deps !== 'object' || Array.isArray(deps)) continue
    for (const [name, version] of Object.entries(deps)) {
      if (name === PLUGIN_PACKAGE_NAME || !NPM_PACKAGE_NAME_RE.test(name)
        || name.split('/').some(part => part === '.' || part === '..')) continue
      if (typeof version === 'string' && normalizePluginVersion(version) === version) pins.push({ name, version })
    }
  }
  return pins
}

/** Diagnose the active Desktop profile without resolving an update target or modifying any live files. */
export async function diagnoseProfileRemoval(options: ResolveProfileDirOptions): Promise<ReleaseAgeExemptEntry[]> {
  const context = safeContextGet(options.ctx, 'profileContext')
  const dir = extractProfileContextDir(context)
  const manager = safeReadProp(context, 'packageManager')
  if (!dir || !manager || !isAbsolute(dir)) return []
  const lockfile = join(dir, 'pnpm-lock.yaml')
  const workspaceFile = join(dir, 'pnpm-workspace.yaml')
  const manifestFile = join(dir, 'package.json')
  const lockText = safeReadText(lockfile)
  const locked = parseLockfilePackages(lockText)
  const workspace = safeReadText(workspaceFile)
  if (workspace === undefined || !locked.size) return []
  const manifestText = safeReadText(manifestFile)
  const manifest = parseJsonRecord(manifestText)
  const roots = exactPins(manifest).filter(pin => !locked.has(`${pin.name}@${pin.version}`))
  if (!roots.length || roots.length > 50) return []
  const pins = [...roots]
  for (const pin of roots) {
    const installed = readJsonRecord(join(dir, 'node_modules', pin.name, 'package.json'))
    if (installed?.name === pin.name && installed.version === pin.version) pins.push(...exactPins(installed))
  }
  const candidates = [...new Map(pins.map(pin => [`${pin.name}@${pin.version}`, pin])).values()]
  if (candidates.length > 50) return []
  const age = /^minimumReleaseAge:[ \t]*([^#\r\n]*)/mu.exec(workspace)?.[1]?.trim()
  if (age !== undefined && !/^\d+$/u.test(age)) return []
  const env = options.env ?? process.env
  const home = options.homeDir ?? homedir()
  const cacheDir = env.PNPM_CONFIG_CACHE_DIR || join(env.XDG_CACHE_HOME || (process.platform === 'darwin'
    ? join(home, 'Library', 'Caches') : env.LOCALAPPDATA || join(home, '.cache')), 'pnpm')
  try {
    const { alreadyExcluded } = mergeMinimumReleaseAgeExcludesInYaml(workspace, candidates)
    const result = await probeReleaseAge({ manager, cacheDir, roots, candidates, excluded: alreadyExcluded,
      ...(age === undefined ? {} : { age: Number(age) }) })
    if (safeReadText(lockfile) !== lockText || safeReadText(manifestFile) !== manifestText
      || safeReadText(workspaceFile) !== workspace || extractProfileContextDir(safeContextGet(options.ctx, 'profileContext')) !== dir) return []
    return result
  } catch {
    // Missing metadata, unsupported profile syntax or an unavailable runtime is not evidence of a blocker.
    return []
  }
}

function isAllowedTargetPackage(name: string): boolean {
  return name === PLUGIN_PACKAGE_NAME || name.startsWith('@harness-together/')
}

/**
 * Add user-confirmed exact `name@version` entries to `<profileDir>/pnpm-workspace.yaml`'s
 * `minimumReleaseAgeExclude`. Only entries already present in the profile's lockfile/manifest
 * or matching the requested Together target are admitted. Offline findings require an exact fresh recheck.
 */
export async function exemptProfileReleaseAgeBlockers(
  request: ReleaseAgeExemptRequest,
  options: ResolveProfileDirOptions = {},
): Promise<ExemptReleaseAgeResult> {
  const resolved = resolveActiveProfileDir({
    ...options,
    requiredEntries: request.entries,
  })
  if (!resolved) {
    return {
      ok: false,
      code: 'profile-not-found',
      error: 'Could not locate the active DSH profile directory.',
    }
  }

  const profileDir = resolved.dir
  let locked: ReadonlySet<string>
  if (request.diagnosed) {
    const requested = new Set(request.entries.map(pkg => `${pkg.name}@${pkg.version}`))
    const verified = resolved.source === 'profileContext' && !request.targetSpec
      ? await diagnoseProfileRemoval(options) : []
    if (!verified.length || requested.size !== request.entries.length || verified.length !== requested.size
      || verified.some(pkg => !requested.has(`${pkg.name}@${pkg.version}`))) {
      return { ok: false, code: 'no-eligible-entries', error: 'The offline diagnosis could not be reconfirmed.', profileDir }
    }
    locked = requested
  } else {
    locked = readProfileLockedPackages(profileDir)
  }
  const targetKey = request.targetSpec && isAllowedTargetPackage(request.targetSpec.name)
    ? `${request.targetSpec.name}@${request.targetSpec.version}`
    : undefined

  const eligible: ReleaseAgeExemptEntry[] = []
  const skipped: string[] = []
  const seen = new Set<string>()
  for (const entry of request.entries) {
    const spec = `${entry.name}@${entry.version}`
    if (seen.has(spec)) continue
    seen.add(spec)
    if (locked.has(spec) || (targetKey !== undefined && spec === targetKey)) {
      eligible.push(entry)
    } else {
      skipped.push(spec)
    }
  }

  if (eligible.length === 0) {
    return {
      ok: false,
      code: 'no-eligible-entries',
      error: 'None of the requested packages matched entries in this profile lockfile or the requested Together target version.',
      profileDir,
    }
  }

  const workspaceFile = join(profileDir, 'pnpm-workspace.yaml')
  let existingContent = ''
  try {
    existingContent = await readFile(workspaceFile, 'utf8')
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : ''
    if (code !== 'ENOENT') {
      return {
        ok: false,
        code: 'workspace-unreadable',
        error: error instanceof Error ? error.message : String(error),
        profileDir,
      }
    }
  }

  let merged: MergeWorkspaceExcludeResult
  try {
    const defaultEol = process.platform === 'win32' ? '\r\n' : '\n'
    merged = mergeMinimumReleaseAgeExcludesInYaml(existingContent, eligible, defaultEol)
  } catch (error) {
    return {
      ok: false,
      code: 'workspace-unreadable',
      error: error instanceof Error ? error.message : String(error),
      profileDir,
    }
  }

  if (merged.changed) {
    try {
      await writeFileAtomicCrossPlatform(workspaceFile, merged.content)
    } catch (error) {
      return {
        ok: false,
        code: 'write-failed',
        error: error instanceof Error ? error.message : String(error),
        profileDir,
      }
    }
  }

  return {
    ok: true,
    profileDir,
    workspaceFile,
    added: [...merged.added],
    alreadyExcluded: [...merged.alreadyExcluded],
    skipped,
  }
}
