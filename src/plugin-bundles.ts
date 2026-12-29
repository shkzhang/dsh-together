/**
 * Three-tier attribution engine linking DSH tools and system prompt sections
 * to their owning plugin, MCP server, or official DSH feature group.
 *
 * Resolution tiers (highest priority first):
 * 1. Explicit declarations (`registerSharedBundle` API or plugin `package.json`
 *    `dshTogether` / `dsh.together` manifest).
 * 2. Deterministic contracts:
 *    - Read-only static scan of installed third-party bundles under
 *      `<profileDir>/node_modules/<bundle>` (version + mtime disk-cached,
 *      intersected strictly with live runtime tools and prompt sections).
 *    - MCP server namespace pairing (`mcp__<server>__*` <-> `mcp:<server>`).
 *    - `ToolDefinition.guidance` declarations from DSH's tool registry.
 *    - Exact `tool:<toolName>` prompt section matches.
 * 3. Conservative zero-false-merge heuristics (multi-tool prefixes/suffixes,
 *    bundle-slug matching, and strict tool-mention affinity) with clean
 *    fallback buckets (`official:standalone` and `core:prompts`).
 *
 * @module dsh-together/plugin-bundles
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  CORE_PROMPTS_BUNDLE_ID,
  OFFICIAL_STANDALONE_BUNDLE_ID,
  isTogetherCompanionPackage,
  type CapabilityAttributionSource,
  type CapabilityBundleKind,
  type SharedBundlePrompt,
  type SharedBundleTool,
  type SharedCapabilitiesCatalog,
  type SharedCapabilityBundle,
} from './plugin-bundles-contract.ts'
import type { DshPromptCatalog, DshPromptSectionInfo } from './system-prompts.ts'

/** Explicit capability bundle registered at runtime by a companion extension. */
export interface SharedBundleRegistration {
  /** Stable bundle identifier (usually the npm package name). */
  readonly id: string
  /** Human-readable display label shown in Settings. */
  readonly label: string
  /** Optional short summary shown beneath the label. */
  readonly description?: string
  /** Optional npm package name when different from `id`. */
  readonly packageName?: string
  /** Bare DSH tool names owned by this plugin. */
  readonly tools?: readonly string[]
  /** DSH system prompt section names owned by this plugin. */
  readonly prompts?: readonly string[]
  /** Optional search keywords describing this plugin's capabilities. */
  readonly keywords?: readonly string[]
}

/** Attribution metadata for one shared tool used for search and category hints. */
export interface ToolBundleHint {
  readonly group: string
  readonly plugin?: string
  readonly keywords?: readonly string[]
}

/** Input tool row passed from the Host control route. */
export interface CapabilityToolInput {
  readonly name: string
  readonly description: string
  readonly shared: boolean
  readonly alwaysShared?: boolean
  /** Guidance section name declared by `ToolDefinition.guidance`, if present. */
  readonly guidanceSection?: string
}

/** Input options for {@link buildSharedCapabilitiesCatalog}. */
export interface BuildCapabilitiesCatalogOptions {
  readonly tools: readonly CapabilityToolInput[]
  readonly promptCatalog: DshPromptCatalog
  readonly automaticallyShared: readonly string[]
  readonly explicitBundles?: readonly SharedBundleRegistration[]
  readonly profileDir?: string
  readonly cachePath?: string
}

const SCAN_CACHE_VERSION = 3
const MAX_PACKAGE_KEYWORDS = 24
const BOILERPLATE_PACKAGE_KEYWORDS = new Set([
  'dsh',
  'dsh-plugin',
  'dsh-web',
  'deepseek',
  'deepseek-harness',
  'harness',
  'harness-together',
  'plugin',
  'plugins',
  'cordis',
  'mcp',
  'ai',
  'ai-agent',
  'agent',
  'llm',
])
const MAX_SCAN_FILES_PER_BUNDLE = 400
const MAX_SCAN_FILE_BYTES = 512 * 1024
const IGNORED_SCAN_DIRS = new Set([
  'node_modules', '.git', 'types', 'tests', 'test', '__tests__', 'dist', 'assets', 'docs', 'locale', 'locales', 'client',
])
const CORE_SECTION_PREFIX_RE = /^(?:harness|deployment|context|ui|app):/u
const GENERIC_NAMESPACES = new Set(['tool', 'plugin', 'harness', 'deployment', 'context', 'ui', 'app', 'mcp'])
const GENERIC_TOKENS = new Set(['dsh', 'tool', 'plugin', 'mcp', 'policy', 'status', 'inject', 'openui'])
const GENERIC_PREFIX_VERBS = new Set([
  'get', 'set', 'create', 'update', 'delete', 'list', 'read', 'write', 'edit',
  'enter', 'exit', 'load', 'save', 'view', 'find', 'run', 'send', 'wait',
  'submit', 'manage', 'spawn', 'interrupt', 'generate', 'task', 'check', 'open',
])
const GENERIC_SUFFIXES = new Set([
  'file', 'files', 'page', 'mode', 'agent', 'agents', 'message', 'search',
  'image', 'images', 'canvas', 'config', 'open', 'paste', 'code', 'models',
  'worktree', 'question', 'manager', 'dependencies', 'write', 'dirs', 'tool', 'tools',
])

interface InstalledBundleScan {
  readonly packageName: string
  readonly version: string
  readonly label: string
  readonly description?: string
  readonly keywords?: readonly string[]
  readonly tools: readonly string[]
  readonly literalTools: readonly string[]
  readonly prompts: readonly string[]
  readonly explicitTools?: readonly string[]
  readonly explicitPrompts?: readonly string[]
  readonly obfuscated: boolean
}

interface ScanCacheEntry {
  readonly version: string
  readonly pkgMtimeMs: number
  readonly scanMtimeMs: number
  readonly label: string
  readonly description?: string
  readonly keywords?: readonly string[]
  readonly tools: readonly string[]
  readonly literalTools: readonly string[]
  readonly prompts: readonly string[]
  readonly explicitTools?: readonly string[]
  readonly explicitPrompts?: readonly string[]
  readonly obfuscated: boolean
}

interface ScanCacheFile {
  readonly version: number
  readonly bundles: Record<string, ScanCacheEntry>
}

interface MutableBundle {
  readonly id: string
  kind: CapabilityBundleKind
  label: string
  description?: string
  packageName?: string
  keywords?: readonly string[]
  source: CapabilityAttributionSource
  readonly tools: Set<string>
  readonly prompts: Set<string>
}

function readJsonRecord(filePath: string): Record<string, unknown> | undefined {
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function safeMtimeMs(filePath: string): number {
  try {
    return Math.trunc(statSync(filePath).mtimeMs)
  } catch {
    return 0
  }
}

function asStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map(item => item.trim())
  return out.length > 0 ? out : undefined
}

function extractPackageKeywords(manifest: Record<string, unknown>): readonly string[] | undefined {
  const raw = asStringArray(manifest.keywords)
  if (raw === undefined) return undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const normalized = item.trim()
    if (normalized === '' || normalized.length > 48) continue
    const key = normalized.toLowerCase()
    if (BOILERPLATE_PACKAGE_KEYWORDS.has(key) || seen.has(key)) continue
    seen.add(key)
    out.push(normalized)
    if (out.length >= MAX_PACKAGE_KEYWORDS) break
  }
  return out.length > 0 ? out : undefined
}

function humanizeSlug(raw: string): string {
  const cleaned = raw
    .replace(/^@[^/]+\//u, '')
    .replace(/^dsh-/u, '')
    .replace(/^(?:tool|plugin|mcp|guidance|exact|prefix|suffix|ns|section):/u, '')
    .replace(/^tool-/u, '')
    .replace(/^plugin-/u, '')
  const words = cleaned.split(/[-_:]+/u).filter(Boolean)
  if (words.length === 0) return raw
  return words
    .map(word => {
      const upper = word.toUpperCase()
      if (['SSH', 'UI', 'MCP', 'API', 'AI', 'URL', 'PDF', 'FS', 'CUA', 'TOC', 'LLM'].includes(upper)) return upper
      if (word.toLowerCase() === 'latex') return 'LaTeX'
      if (word.toLowerCase() === 'github') return 'GitHub'
      if (word.toLowerCase() === 'google') return 'Google'
      return word.charAt(0).toUpperCase() + word.slice(1)
    })
    .join(' ')
}

function normalizeSlug(str: string): string {
  return str
    .replace(/^@[^/]+\//u, '')
    .replace(/^dsh-/u, '')
    .replace(/^tool-/u, '')
    .replace(/^plugin-/u, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '_')
    .replace(/^_|_$/gu, '')
}

function splitTokens(str: string): string[] {
  return normalizeSlug(str)
    .split('_')
    .filter(token => token.length >= 2 && !GENERIC_TOKENS.has(token))
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** Extract MCP server namespace from `mcp__<server>__<tool>`, or undefined. */
export function mcpServerFromToolName(name: string): string | undefined {
  if (!name.startsWith('mcp__')) return undefined
  const rest = name.slice('mcp__'.length)
  const sep = rest.indexOf('__')
  return sep > 0 ? rest.slice(0, sep) : undefined
}

/** Extract guidance section name from a DSH `ToolDefinition.guidance` field if present. */
export function guidanceSectionFromToolDef(toolName: string, guidance: unknown): string | undefined {
  if (typeof guidance === 'string' && guidance.trim() !== '') {
    return `tool:${toolName}`
  }
  if (typeof guidance === 'object' && guidance !== null && !Array.isArray(guidance)) {
    const rec = guidance as { readonly section?: unknown; readonly text?: unknown }
    if (typeof rec.section === 'string' && rec.section.trim() !== '') {
      return rec.section.trim()
    }
    if (rec.text !== undefined) {
      return `tool:${toolName}`
    }
  }
  return undefined
}

function collectSourceFiles(rootDir: string): string[] {
  const files: string[] = []
  const queue: string[] = [rootDir]
  while (queue.length > 0 && files.length < MAX_SCAN_FILES_PER_BUNDLE) {
    const dir = queue.shift()!
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (files.length >= MAX_SCAN_FILES_PER_BUNDLE) break
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!IGNORED_SCAN_DIRS.has(entry.name)) queue.push(full)
      } else if (
        entry.isFile()
        && /\.(?:js|mjs|cjs|ts|tsx)$/u.test(entry.name)
        && !/\.d\.ts$|\.(?:spec|test)\./u.test(entry.name)
      ) {
        files.push(full)
      }
    }
  }
  return files
}

function readExplicitManifestBundle(manifest: Record<string, unknown>): {
  readonly label?: string
  readonly description?: string
  readonly tools?: readonly string[]
  readonly prompts?: readonly string[]
} | undefined {
  const direct = manifest.dshTogether
  const nestedDsh = manifest.dsh
  const nested = typeof nestedDsh === 'object' && nestedDsh !== null && !Array.isArray(nestedDsh)
    ? (nestedDsh as Record<string, unknown>).together
    : undefined
  const raw = typeof direct === 'object' && direct !== null && !Array.isArray(direct)
    ? direct as Record<string, unknown>
    : typeof nested === 'object' && nested !== null && !Array.isArray(nested)
      ? nested as Record<string, unknown>
      : undefined
  if (!raw) return undefined
  const tools = asStringArray(raw.tools)
  const prompts = asStringArray(raw.prompts)
  const label = typeof raw.label === 'string' && raw.label.trim() !== '' ? raw.label.trim() : undefined
  const description = typeof raw.description === 'string' && raw.description.trim() !== '' ? raw.description.trim() : undefined
  if (!tools && !prompts && !label && !description) return undefined
  return {
    ...(label === undefined ? {} : { label }),
    ...(description === undefined ? {} : { description }),
    ...(tools === undefined ? {} : { tools }),
    ...(prompts === undefined ? {} : { prompts }),
  }
}

function scanSingleBundleDirectory(
  packageName: string,
  bundleDir: string,
  manifest: Record<string, unknown>,
): {
  readonly scanMtimeMs: number
  readonly tools: readonly string[]
  readonly literalTools: readonly string[]
  readonly prompts: readonly string[]
  readonly obfuscated: boolean
} {
  const srcDir = join(bundleDir, 'src')
  const libDir = join(bundleDir, 'lib')
  const scanRoot = existsSync(srcDir) ? srcDir : existsSync(libDir) ? libDir : bundleDir
  const scanMtimeMs = safeMtimeMs(scanRoot)
  const files = collectSourceFiles(scanRoot)

  const constMap = new Map<string, string>()
  const contents: string[] = []
  let obfuscated = false

  for (const file of files) {
    try {
      const info = statSync(file)
      if (info.size > MAX_SCAN_FILE_BYTES) continue
      const text = readFileSync(file, 'utf8')
      if (/_0x[0-9a-f]{4,}/u.test(text)) obfuscated = true
      contents.push(text)
      for (const match of text.matchAll(/\b(?:const|let|var)\s+([A-Z][A-Z0-9_]{2,})\s*=\s*['"]([a-zA-Z0-9_:-]+)['"]/gu)) {
        const key = match[1]
        const value = match[2]
        if (key && value) constMap.set(key, value)
      }
    } catch {
      continue
    }
  }

  const tools = new Set<string>()
  const literalTools = new Set<string>()
  const prompts = new Set<string>()

  const resolveName = (literal: string | undefined, ident: string | undefined): string | undefined =>
    literal ?? (ident ? constMap.get(ident) : undefined)

  for (const text of contents) {
    // 1a) defineTool({ ... name: 'foo' }) or defineTool({ name: CONST })
    for (const m of text.matchAll(/defineTool\s*\(\s*\{[\s\S]{0,600}?\bname\s*:\s*(?:['"]([a-zA-Z0-9_:-]+)['"]|([A-Z][A-Z0-9_]{2,}))/gu)) {
      const val = resolveName(m[1], m[2])
      if (val) tools.add(val)
    }
    // 1b) defineTool({ ... name: cond ? CONST_A : CONST_B })
    for (const m of text.matchAll(/defineTool\s*\(\s*\{[\s\S]{0,600}?\bname\s*:[^,;\n]*\?\s*(?:['"]([a-zA-Z0-9_:-]+)['"]|([A-Z][A-Z0-9_]{2,}))\s*:\s*(?:['"]([a-zA-Z0-9_:-]+)['"]|([A-Z][A-Z0-9_]{2,}))/gu)) {
      const a = resolveName(m[1], m[2])
      const b = resolveName(m[3], m[4])
      if (a) tools.add(a)
      if (b) tools.add(b)
    }
    // 2) tools.register({ ... name: 'foo' })
    for (const m of text.matchAll(/tools\.register\s*\(\s*\{[\s\S]{0,400}?\bname\s*:\s*(?:['"]([a-zA-Z0-9_:-]+)['"]|([A-Z][A-Z0-9_]{2,}))/gu)) {
      const val = resolveName(m[1], m[2])
      if (val) tools.add(val)
    }
    // 2b) registerAlwaysSharedTools([...]) / shareTools(..., [...])
    for (const m of text.matchAll(/(?:registerAlwaysSharedTools|shareTools)\s*\([^[]*\[([^\]]{1,300})\]/gu)) {
      const body = m[1] ?? ''
      for (const item of body.matchAll(/(?:['"]([a-z][a-z0-9_:-]{1,})['"]|\b([A-Z][A-Z0-9_]{2,})\b)/gu)) {
        const val = resolveName(item[1], item[2])
        if (val) tools.add(val)
      }
    }
    // 3) Tool definition object literal: kept separate so internal sub-LLM ToolSchema tables
    //    never override deterministic ToolDefinition.guidance ownership (e.g. official `read`).
    for (const m of text.matchAll(/\{\s*name\s*:\s*['"]([a-z][a-z0-9_]{2,})['"][\s\S]{0,600}?\bdescription\s*:[\s\S]{0,600}?\b(?:parameters|inputSchema)\s*:/gu)) {
      if (m[1] && !tools.has(m[1])) literalTools.add(m[1])
    }
    // 4) systemPrompt.section({ name: 'foo' }) or systemPrompt.section('foo', ...)
    for (const m of text.matchAll(/systemPrompt\.section\s*\(\s*\{[\s\S]{0,200}?\bname\s*:\s*(?:['"]([^'"]+)['"]|([A-Z][A-Z0-9_]{2,}))/gu)) {
      const val = resolveName(m[1], m[2])
      if (val) prompts.add(val)
    }
    for (const m of text.matchAll(/systemPrompt\.section\s*\(\s*(?:['"]([^'"]+)['"]|([A-Z][A-Z0-9_]{2,}))/gu)) {
      const val = resolveName(m[1], m[2])
      if (val) prompts.add(val)
    }
  }

  void packageName
  void manifest
  return {
    scanMtimeMs,
    tools: [...tools],
    literalTools: [...literalTools],
    prompts: [...prompts],
    obfuscated,
  }
}

function readScanCache(cachePath: string | undefined): Record<string, ScanCacheEntry> {
  if (!cachePath) return {}
  const parsed = readJsonRecord(cachePath)
  if (!parsed || parsed.version !== SCAN_CACHE_VERSION) return {}
  const bundles = parsed.bundles
  if (typeof bundles !== 'object' || bundles === null || Array.isArray(bundles)) return {}
  return bundles as Record<string, ScanCacheEntry>
}

function writeScanCache(cachePath: string | undefined, bundles: Record<string, ScanCacheEntry>): void {
  if (!cachePath) return
  try {
    mkdirSync(dirname(cachePath), { recursive: true })
    const payload: ScanCacheFile = { version: SCAN_CACHE_VERSION, bundles }
    writeFileSync(cachePath, JSON.stringify(payload, null, 2), 'utf8')
  } catch {
    // Best-effort cache write; attribution still succeeds without disk caching.
  }
}

/**
 * Inspect installed third-party bundles in `<profileDir>/node_modules` (read-only)
 * using a version + mtime disk cache.
 */
export function scanProfileBundles(
  profileDir: string | undefined,
  cachePath?: string,
): readonly InstalledBundleScan[] {
  if (!profileDir) return []
  const profileManifest = readJsonRecord(join(profileDir, 'package.json'))
  if (!profileManifest) return []
  const dshField = profileManifest.dsh
  const profileField = typeof dshField === 'object' && dshField !== null && !Array.isArray(dshField)
    ? (dshField as Record<string, unknown>).profile
    : undefined
  const rawBundles = typeof profileField === 'object' && profileField !== null && !Array.isArray(profileField)
    ? (profileField as Record<string, unknown>).bundles
    : undefined
  if (!Array.isArray(rawBundles)) return []

  const bundleNames = rawBundles.filter((item): item is string =>
    typeof item === 'string'
    && item.trim() !== ''
    && !item.startsWith('@deepseek-ai/')
    && item !== 'dsh-harness-together')
  if (bundleNames.length === 0) return []

  const prevCache = readScanCache(cachePath)
  const nextCache: Record<string, ScanCacheEntry> = {}
  let cacheDirty = false
  const results: InstalledBundleScan[] = []

  for (const packageName of bundleNames) {
    const bundleDir = join(profileDir, 'node_modules', ...packageName.split('/'))
    const pkgPath = join(bundleDir, 'package.json')
    const manifest = readJsonRecord(pkgPath)
    if (!manifest) continue

    const version = typeof manifest.version === 'string' ? manifest.version : '0.0.0'
    const pkgMtimeMs = safeMtimeMs(pkgPath)
    const srcDir = join(bundleDir, 'src')
    const libDir = join(bundleDir, 'lib')
    const scanRoot = existsSync(srcDir) ? srcDir : existsSync(libDir) ? libDir : bundleDir
    const currentScanMtimeMs = safeMtimeMs(scanRoot)

    const cached = prevCache[packageName]
    if (
      cached !== undefined
      && cached.version === version
      && cached.pkgMtimeMs === pkgMtimeMs
      && cached.scanMtimeMs === currentScanMtimeMs
    ) {
      nextCache[packageName] = cached
      results.push({
        packageName,
        version,
        label: cached.label,
        ...(cached.description === undefined ? {} : { description: cached.description }),
        ...(cached.keywords === undefined ? {} : { keywords: cached.keywords }),
        tools: cached.tools,
        literalTools: cached.literalTools ?? [],
        prompts: cached.prompts,
        ...(cached.explicitTools === undefined ? {} : { explicitTools: cached.explicitTools }),
        ...(cached.explicitPrompts === undefined ? {} : { explicitPrompts: cached.explicitPrompts }),
        obfuscated: cached.obfuscated,
      })
      continue
    }

    const explicit = readExplicitManifestBundle(manifest)
    const displayName = explicit?.label
      ?? (typeof manifest.displayName === 'string' && manifest.displayName.trim() !== '' ? manifest.displayName.trim() : undefined)
      ?? humanizeSlug(packageName)
    const description = explicit?.description
      ?? (typeof manifest.description === 'string' && manifest.description.trim() !== '' ? manifest.description.trim() : undefined)
    const keywords = extractPackageKeywords(manifest)
    const scanned = scanSingleBundleDirectory(packageName, bundleDir, manifest)

    const entry: ScanCacheEntry = {
      version,
      pkgMtimeMs,
      scanMtimeMs: scanned.scanMtimeMs,
      label: displayName,
      ...(description === undefined ? {} : { description }),
      ...(keywords === undefined ? {} : { keywords }),
      tools: scanned.tools,
      literalTools: scanned.literalTools,
      prompts: scanned.prompts,
      ...(explicit?.tools === undefined ? {} : { explicitTools: explicit.tools }),
      ...(explicit?.prompts === undefined ? {} : { explicitPrompts: explicit.prompts }),
      obfuscated: scanned.obfuscated,
    }
    nextCache[packageName] = entry
    cacheDirty = true

    results.push({
      packageName,
      version,
      label: displayName,
      ...(description === undefined ? {} : { description }),
      ...(keywords === undefined ? {} : { keywords }),
      tools: scanned.tools,
      literalTools: scanned.literalTools,
      prompts: scanned.prompts,
      ...(explicit?.tools === undefined ? {} : { explicitTools: explicit.tools }),
      ...(explicit?.prompts === undefined ? {} : { explicitPrompts: explicit.prompts }),
      obfuscated: scanned.obfuscated,
    })
  }

  if (cacheDirty || Object.keys(prevCache).length !== Object.keys(nextCache).length) {
    writeScanCache(cachePath, nextCache)
  }

  return results
}

/**
 * Resolve all DSH tool names and system prompt section names owned by enabled
 * Together companion extensions (`@harness-together/*` and curated local dev packages).
 * Used at runtime so enabled companion extensions are always injected without manual toggles.
 */
export function resolveCompanionCapabilities(options: {
  readonly profileDir?: string
  readonly cachePath?: string
  readonly explicitBundles?: readonly SharedBundleRegistration[]
}): { readonly tools: ReadonlySet<string>; readonly prompts: ReadonlySet<string> } {
  const tools = new Set<string>()
  const prompts = new Set<string>()
  const scanned = scanProfileBundles(options.profileDir, options.cachePath)
  for (const bundle of scanned) {
    if (!isTogetherCompanionPackage(bundle.packageName)) continue
    for (const name of bundle.explicitTools ?? []) tools.add(name)
    for (const name of bundle.tools) tools.add(name)
    for (const name of bundle.explicitPrompts ?? []) prompts.add(name)
    for (const name of bundle.prompts) prompts.add(name)
  }
  for (const reg of options.explicitBundles ?? []) {
    const pkg = reg.packageName ?? reg.id.replace(/^plugin:/u, '')
    if (!isTogetherCompanionPackage(pkg)) continue
    for (const name of reg.tools ?? []) tools.add(name)
    for (const name of reg.prompts ?? []) prompts.add(name)
  }
  return { tools, prompts }
}

function findMentionedTools(sectionText: string, toolNames: readonly string[]): string[] {
  if (!sectionText) return []
  const hits: string[] = []
  for (const name of toolNames) {
    if (name.length <= 4 && !name.includes('_')) {
      const re = new RegExp(`(?:\`|\\btool\\s+|\\bthe\\s+)${escapeRegExp(name)}(?:\`|\\b\\s+tool\\b)`, 'iu')
      if (re.test(sectionText)) hits.push(name)
    } else {
      const re = new RegExp(`\\b${escapeRegExp(name)}\\b`, 'u')
      if (re.test(sectionText)) hits.push(name)
    }
  }
  return hits
}

function bundleKindOrder(kind: CapabilityBundleKind): number {
  if (kind === 'plugin') return 0
  if (kind === 'mcp') return 1
  if (kind === 'official') return 2
  return 3
}

/**
 * Assemble the unified plugin/MCP/official capability catalog by combining
 * explicit declarations, static scans, public contracts, and conservative fallbacks.
 */
export function buildSharedCapabilitiesCatalog(
  options: BuildCapabilitiesCatalogOptions,
): SharedCapabilitiesCatalog {
  const toolByName = new Map<string, CapabilityToolInput>()
  for (const tool of options.tools) {
    if (!toolByName.has(tool.name)) toolByName.set(tool.name, tool)
  }
  const allToolNames = [...toolByName.keys()]

  const promptByName = new Map<string, DshPromptSectionInfo>()
  for (const section of options.promptCatalog.sections) {
    if (!promptByName.has(section.name)) promptByName.set(section.name, section)
  }
  const allPromptSections = [...promptByName.values()]

  const bundles = new Map<string, MutableBundle>()
  const toolOwner = new Map<string, string>()
  const promptOwner = new Map<string, string>()

  const ensureBundle = (init: {
    readonly id: string
    readonly kind: CapabilityBundleKind
    readonly label: string
    readonly description?: string
    readonly packageName?: string
    readonly keywords?: readonly string[]
    readonly source: CapabilityAttributionSource
  }): MutableBundle => {
    const existing = bundles.get(init.id)
    if (existing) {
      if (!existing.description && init.description) existing.description = init.description
      if (!existing.packageName && init.packageName) existing.packageName = init.packageName
      if ((!existing.keywords || existing.keywords.length === 0) && init.keywords && init.keywords.length > 0) {
        existing.keywords = init.keywords
      }
      return existing
    }
    const created: MutableBundle = {
      id: init.id,
      kind: init.kind,
      label: init.label,
      ...(init.description === undefined ? {} : { description: init.description }),
      ...(init.packageName === undefined ? {} : { packageName: init.packageName }),
      ...(init.keywords === undefined || init.keywords.length === 0 ? {} : { keywords: init.keywords }),
      source: init.source,
      tools: new Set<string>(),
      prompts: new Set<string>(),
    }
    bundles.set(init.id, created)
    return created
  }

  const claimTool = (bundleId: string, toolName: string): boolean => {
    if (!toolByName.has(toolName) || toolOwner.has(toolName)) return false
    const bundle = bundles.get(bundleId)
    if (!bundle) return false
    bundle.tools.add(toolName)
    toolOwner.set(toolName, bundleId)
    return true
  }

  const claimPrompt = (bundleId: string, promptName: string): boolean => {
    if (!promptByName.has(promptName) || promptOwner.has(promptName)) return false
    const bundle = bundles.get(bundleId)
    if (!bundle) return false
    bundle.prompts.add(promptName)
    promptOwner.set(promptName, bundleId)
    return true
  }

  // ── Tier 1a: Runtime explicit bundle registrations ────────────────────────
  for (const reg of options.explicitBundles ?? []) {
    const matchingTools = (reg.tools ?? []).filter(name => toolByName.has(name))
    const matchingPrompts = (reg.prompts ?? []).filter(name => promptByName.has(name))
    if (matchingTools.length === 0 && matchingPrompts.length === 0) continue
    const bundleId = `plugin:${reg.id}`
    ensureBundle({
      id: bundleId,
      kind: 'plugin',
      label: reg.label,
      ...(reg.description === undefined ? {} : { description: reg.description }),
      ...(reg.keywords === undefined || reg.keywords.length === 0 ? {} : { keywords: reg.keywords }),
      packageName: reg.packageName ?? reg.id,
      source: 'explicit',
    })
    for (const tool of matchingTools) claimTool(bundleId, tool)
    for (const prompt of matchingPrompts) claimPrompt(bundleId, prompt)
  }

  // ── Tier 1b + 2a: Installed profile bundles (manifest explicit + primary static scan)
  const scannedBundles = scanProfileBundles(options.profileDir, options.cachePath)
  const scannedByPackage = new Map(scannedBundles.map(item => [item.packageName, item]))

  for (const scanned of scannedBundles) {
    const explicitTools = (scanned.explicitTools ?? []).filter(name => toolByName.has(name) && !toolOwner.has(name))
    const explicitPrompts = (scanned.explicitPrompts ?? []).filter(name => promptByName.has(name) && !promptOwner.has(name))
    const detectedTools = scanned.tools.filter(name => toolByName.has(name) && !toolOwner.has(name))
    const detectedPrompts = scanned.prompts.filter(name => promptByName.has(name) && !promptOwner.has(name))

    const hasExplicit = explicitTools.length > 0 || explicitPrompts.length > 0
    const combinedTools = [...new Set([...explicitTools, ...detectedTools])]
    const combinedPrompts = [...new Set([...explicitPrompts, ...detectedPrompts])]
    if (combinedTools.length === 0 && combinedPrompts.length === 0) continue

    const bundleId = `plugin:${scanned.packageName}`
    ensureBundle({
      id: bundleId,
      kind: 'plugin',
      label: scanned.label,
      ...(scanned.description === undefined ? {} : { description: scanned.description }),
      packageName: scanned.packageName,
      source: hasExplicit ? 'explicit' : 'static-scan',
    })
    for (const tool of combinedTools) claimTool(bundleId, tool)
    for (const prompt of combinedPrompts) claimPrompt(bundleId, prompt)
  }

  // ── Tier 2b: Deterministic MCP pairing (mcp__<server>__* <-> mcp:<server>)
  for (const tool of options.tools) {
    if (toolOwner.has(tool.name)) continue
    const server = mcpServerFromToolName(tool.name)
    if (server === undefined) continue
    const bundleId = `mcp:${server}`
    ensureBundle({
      id: bundleId,
      kind: 'mcp',
      label: server,
      source: 'mcp',
    })
    claimTool(bundleId, tool.name)
  }
  for (const section of allPromptSections) {
    if (promptOwner.has(section.name)) continue
    if (!section.name.startsWith('mcp:')) continue
    const server = section.name.slice('mcp:'.length).trim()
    if (server === '') continue
    const bundleId = `mcp:${server}`
    ensureBundle({
      id: bundleId,
      kind: 'mcp',
      label: server,
      source: 'mcp',
    })
    claimPrompt(bundleId, section.name)
  }

  // ── Tier 2c: Deterministic ToolDefinition.guidance declarations ───────────
  for (const tool of options.tools) {
    if (toolOwner.has(tool.name) || !tool.guidanceSection) continue
    const sectionName = tool.guidanceSection
    const bundleId = `official:${sectionName}`
    ensureBundle({
      id: bundleId,
      kind: 'official',
      label: humanizeSlug(sectionName),
      source: 'guidance',
    })
    claimTool(bundleId, tool.name)
    if (promptByName.has(sectionName)) {
      claimPrompt(bundleId, sectionName)
    }
  }

  // ── Tier 2d: Exact `tool:<toolName>` matches ──────────────────────────────
  for (const section of allPromptSections) {
    if (promptOwner.has(section.name) || !section.name.startsWith('tool:')) continue
    const candidateTool = section.name.slice('tool:'.length)
    if (!toolByName.has(candidateTool) || toolOwner.has(candidateTool)) continue
    const bundleId = `official:${section.name}`
    ensureBundle({
      id: bundleId,
      kind: 'official',
      label: humanizeSlug(candidateTool),
      source: 'guidance',
    })
    claimPrompt(bundleId, section.name)
    claimTool(bundleId, candidateTool)
  }

  // ── Tier 2e: Secondary object-literal static scan (cannot steal guidance-owned tools)
  for (const scanned of scannedBundles) {
    const literalTools = scanned.literalTools.filter(name => toolByName.has(name) && !toolOwner.has(name))
    if (literalTools.length === 0) continue
    const bundleId = `plugin:${scanned.packageName}`
    ensureBundle({
      id: bundleId,
      kind: 'plugin',
      label: scanned.label,
      ...(scanned.description === undefined ? {} : { description: scanned.description }),
      packageName: scanned.packageName,
      source: 'static-scan',
    })
    for (const tool of literalTools) claimTool(bundleId, tool)
  }

  // ── Tier 3a-0: Compound installed bundle slug match for obfuscated plugins ─
  // e.g. `@harness-together/goal-plus` (slug `goal_plus`) claims `*_goal_plus` and `*_goal_plus_*`
  for (const scanned of scannedBundles) {
    const slug = normalizeSlug(scanned.packageName)
    if (!slug.includes('_') || slug.length < 5) continue
    const matchingTools = allToolNames.filter(name =>
      !toolOwner.has(name)
      && (name === slug || name.startsWith(`${slug}_`) || name.endsWith(`_${slug}`) || name.includes(`_${slug}_`)),
    )
    if (matchingTools.length === 0) continue
    const bundleId = `plugin:${scanned.packageName}`
    ensureBundle({
      id: bundleId,
      kind: 'plugin',
      label: scanned.label,
      ...(scanned.description === undefined ? {} : { description: scanned.description }),
      packageName: scanned.packageName,
      source: 'heuristic',
    })
    for (const name of matchingTools) claimTool(bundleId, name)
  }

  // Helper to resolve an installed third-party bundle by slug match
  const findInstalledBundleBySlug = (key: string): InstalledBundleScan | undefined => {
    const norm = normalizeSlug(key)
    if (!norm) return undefined
    for (const item of scannedBundles) {
      const slug = normalizeSlug(item.packageName)
      if (slug === norm || slug.startsWith(`${norm}_`) || slug.endsWith(`_${norm}`)) {
        return item
      }
    }
    return undefined
  }

  // ── Tier 3a: Conservative multi-tool prefix clustering ────────────────────
  const prefixBuckets = new Map<string, string[]>()
  for (const toolName of allToolNames) {
    if (toolOwner.has(toolName)) continue
    const parts = toolName.split('_')
    if (parts.length < 2) continue
    const p2 = parts.length >= 3 ? `${parts[0]}_${parts[1]}` : undefined
    const p1 = parts[0]!
    if (p2) {
      const arr = prefixBuckets.get(p2) ?? []
      arr.push(toolName)
      prefixBuckets.set(p2, arr)
    }
    const arr = prefixBuckets.get(p1) ?? []
    arr.push(toolName)
    prefixBuckets.set(p1, arr)
  }

  const sortedPrefixes = [...prefixBuckets.entries()]
    .filter(([prefix, list]) => list.length >= 2 && !GENERIC_PREFIX_VERBS.has(prefix))
    .sort((a, b) => b[0].split('_').length - a[0].split('_').length || b[1].length - a[1].length)

  for (const [prefix, list] of sortedPrefixes) {
    const remaining = list.filter(name => !toolOwner.has(name))
    if (remaining.length < 2) continue
    const matchedInstalled = findInstalledBundleBySlug(prefix)
    const bundleId = matchedInstalled ? `plugin:${matchedInstalled.packageName}` : `official:prefix:${prefix}`
    ensureBundle(matchedInstalled
      ? {
          id: bundleId,
          kind: 'plugin',
          label: matchedInstalled.label,
          ...(matchedInstalled.description === undefined ? {} : { description: matchedInstalled.description }),
          packageName: matchedInstalled.packageName,
          source: 'heuristic',
        }
      : {
          id: bundleId,
          kind: 'official',
          label: humanizeSlug(prefix),
          source: 'heuristic',
        })
    for (const name of remaining) claimTool(bundleId, name)
  }

  // ── Tier 3b: Conservative multi-tool suffix clustering (e.g. *_goal_plus) ─
  const suffixBuckets = new Map<string, string[]>()
  for (const toolName of allToolNames) {
    if (toolOwner.has(toolName)) continue
    const parts = toolName.split('_')
    if (parts.length < 2) continue
    const s2 = parts.length >= 3 ? `${parts[parts.length - 2]}_${parts[parts.length - 1]}` : undefined
    const s1 = parts[parts.length - 1]!
    if (s2) {
      const arr = suffixBuckets.get(s2) ?? []
      arr.push(toolName)
      suffixBuckets.set(s2, arr)
    }
    const arr = suffixBuckets.get(s1) ?? []
    arr.push(toolName)
    suffixBuckets.set(s1, arr)
  }

  const sortedSuffixes = [...suffixBuckets.entries()]
    .filter(([suffix, list]) => list.length >= 2 && !GENERIC_SUFFIXES.has(suffix))
    .sort((a, b) => b[0].split('_').length - a[0].split('_').length || b[1].length - a[1].length)

  for (const [suffix, list] of sortedSuffixes) {
    const remaining = list.filter(name => !toolOwner.has(name))
    if (remaining.length < 2) continue
    const matchedInstalled = scannedBundles.find(item => normalizeSlug(item.packageName) === suffix)
    const bundleId = matchedInstalled ? `plugin:${matchedInstalled.packageName}` : `official:suffix:${suffix}`
    ensureBundle(matchedInstalled
      ? {
          id: bundleId,
          kind: 'plugin',
          label: matchedInstalled.label,
          ...(matchedInstalled.description === undefined ? {} : { description: matchedInstalled.description }),
          packageName: matchedInstalled.packageName,
          source: 'heuristic',
        }
      : {
          id: bundleId,
          kind: 'official',
          label: humanizeSlug(suffix),
          source: 'heuristic',
        })
    for (const name of remaining) claimTool(bundleId, name)
  }

  // ── Tier 3c: Conservative prompt section -> bundle linking ────────────────
  for (const section of allPromptSections) {
    if (promptOwner.has(section.name)) continue
    const isCoreSection = CORE_SECTION_PREFIX_RE.test(section.name)

    // 1) Mention-based linking for non-core sections (strict: >=2 votes or ungrouped token affinity)
    if (!isCoreSection) {
      const combinedText = `${section.text}\n${section.externalText ?? ''}`
      const mentions = findMentionedTools(combinedText, allToolNames)
      if (mentions.length > 0) {
        const secTokens = new Set(splitTokens(section.name))
        const groupVotes = new Map<string, number>()
        const affinityUngrouped: string[] = []
        for (const toolName of mentions) {
          const owner = toolOwner.get(toolName)
          const hasAffinity = splitTokens(toolName).some(token => secTokens.has(token))
          if (owner) {
            groupVotes.set(owner, (groupVotes.get(owner) ?? 0) + (hasAffinity ? 2 : 1))
          } else if (hasAffinity) {
            affinityUngrouped.push(toolName)
          }
        }
        const top = [...groupVotes.entries()].sort((a, b) => b[1] - a[1])[0]
        if (top && top[1] >= 2) {
          claimPrompt(top[0], section.name)
          continue
        }
        if (affinityUngrouped.length > 0) {
          const bundleId = `official:${section.name}`
          ensureBundle({
            id: bundleId,
            kind: 'official',
            label: humanizeSlug(section.name),
            source: 'heuristic',
          })
          claimPrompt(bundleId, section.name)
          for (const toolName of affinityUngrouped) claimTool(bundleId, toolName)
          continue
        }
      }
    }

    // 2) Exact installed third-party bundle slug match (e.g. dsh-goal-plus, intelligent-ui:openui)
    const secSlug = normalizeSlug(section.name)
    const matchedInstalled = scannedBundles.find(item => {
      const slug = normalizeSlug(item.packageName)
      return secSlug === slug || secSlug.startsWith(`${slug}_`) || section.name.startsWith(`${slug}:`)
    })
    if (matchedInstalled) {
      const bundleId = `plugin:${matchedInstalled.packageName}`
      ensureBundle({
        id: bundleId,
        kind: 'plugin',
        label: matchedInstalled.label,
        ...(matchedInstalled.description === undefined ? {} : { description: matchedInstalled.description }),
        packageName: matchedInstalled.packageName,
        source: 'heuristic',
      })
      claimPrompt(bundleId, section.name)
      continue
    }

    if (isCoreSection) continue

    // 3) Conservative section-name match to an existing bundle key
    const secParts = section.name.includes(':') ? section.name.split(':') : []
    const secNs = secParts.length >= 2 ? normalizeSlug(secParts[0]!) : ''
    const secMain = secParts.length >= 2 ? normalizeSlug(secParts.slice(1).join(':')) : secSlug
    const validSecNs = secNs !== '' && !GENERIC_NAMESPACES.has(secNs) ? secNs : ''

    let matchedExisting = false
    for (const [bundleId] of bundles) {
      const rawKey = bundleId.replace(/^(?:plugin|mcp|official):(?:(?:prefix|suffix|ns|tool):)?/u, '')
      const gKey = normalizeSlug(rawKey)
      if (!gKey) continue
      if (
        secMain === gKey
        || (validSecNs !== '' && validSecNs === gKey)
        || (gKey.length >= 4 && (secMain.startsWith(`${gKey}_`) || secMain.endsWith(`_${gKey}`)))
        || (validSecNs.length >= 4 && gKey.startsWith(`${validSecNs}_`))
      ) {
        claimPrompt(bundleId, section.name)
        matchedExisting = true
        break
      }
    }
    if (matchedExisting) continue

    // 4) Non-generic namespace token match to ungrouped tools (e.g. plan:policy -> exit_plan_mode)
    if (validSecNs !== '') {
      const matchingTools = allToolNames.filter(
        name => !toolOwner.has(name) && splitTokens(name).includes(validSecNs),
      )
      if (matchingTools.length > 0) {
        const bundleId = `official:ns:${validSecNs}`
        ensureBundle({
          id: bundleId,
          kind: 'official',
          label: humanizeSlug(validSecNs),
          source: 'heuristic',
        })
        claimPrompt(bundleId, section.name)
        for (const name of matchingTools) claimTool(bundleId, name)
      }
    }
  }

  // Merge remaining sibling sections that share a non-generic namespace (e.g. plan:status -> plan:policy)
  for (const section of allPromptSections) {
    if (promptOwner.has(section.name) || !section.name.includes(':')) continue
    const ns = section.name.split(':')[0]!
    if (GENERIC_NAMESPACES.has(ns)) continue
    const peer = allPromptSections.find(
      other => other.name !== section.name && other.name.startsWith(`${ns}:`) && promptOwner.has(other.name),
    )
    if (peer) {
      const peerBundleId = promptOwner.get(peer.name)
      if (peerBundleId) claimPrompt(peerBundleId, section.name)
    }
  }

  // ── Fallback buckets so ZERO tools and ZERO prompts are ever dropped ──────
  const ungroupedTools = allToolNames.filter(name => !toolOwner.has(name))
  if (ungroupedTools.length > 0) {
    ensureBundle({
      id: OFFICIAL_STANDALONE_BUNDLE_ID,
      kind: 'official',
      label: 'Built-in standalone tools',
      source: 'ungrouped',
    })
    for (const name of ungroupedTools) claimTool(OFFICIAL_STANDALONE_BUNDLE_ID, name)
  }

  const ungroupedPrompts = allPromptSections.filter(section => !promptOwner.has(section.name))
  if (ungroupedPrompts.length > 0) {
    ensureBundle({
      id: CORE_PROMPTS_BUNDLE_ID,
      kind: 'core',
      label: 'DSH system prompts',
      source: 'ungrouped',
    })
    for (const section of ungroupedPrompts) claimPrompt(CORE_PROMPTS_BUNDLE_ID, section.name)
  }

  // Hydrate immutable output bundles
  const hydrated: SharedCapabilityBundle[] = []
  for (const entry of bundles.values()) {
    if (entry.tools.size === 0 && entry.prompts.size === 0) continue
    const meta = entry.packageName ? scannedByPackage.get(entry.packageName) : undefined
    const companionAlwaysShared = isTogetherCompanionPackage(
      entry.packageName ?? (entry.kind === 'plugin' ? entry.id.replace(/^plugin:/u, '') : undefined),
    )
    const tools: SharedBundleTool[] = [...entry.tools]
      .sort((a, b) => a.localeCompare(b))
      .map(name => {
        const info = toolByName.get(name)!
        const alwaysShared = companionAlwaysShared || info.alwaysShared === true
        return {
          name: info.name,
          description: info.description,
          shared: alwaysShared ? true : info.shared,
          ...(alwaysShared ? { alwaysShared: true } : {}),
        }
      })
    const prompts: SharedBundlePrompt[] = [...entry.prompts]
      .map(name => promptByName.get(name)!)
      .sort((a, b) => a.index - b.index)
      .map(sec => ({
        ...sec,
        ...(companionAlwaysShared || sec.alwaysShared === true ? { alwaysShared: true } : {}),
      }))
    const description = entry.description ?? meta?.description
    const keywords = entry.keywords ?? meta?.keywords
    hydrated.push({
      id: entry.id,
      kind: entry.kind,
      label: entry.label,
      ...(description === undefined ? {} : { description }),
      ...(entry.packageName === undefined ? {} : { packageName: entry.packageName }),
      ...(keywords === undefined || keywords.length === 0 ? {} : { keywords }),
      source: entry.source,
      tools,
      prompts,
    })
  }

  // Sort: plugin (dual prompt+tool first, then label) -> mcp -> official (standalone last) -> core
  hydrated.sort((a, b) => {
    const kindDiff = bundleKindOrder(a.kind) - bundleKindOrder(b.kind)
    if (kindDiff !== 0) return kindDiff
    if (a.id === OFFICIAL_STANDALONE_BUNDLE_ID) return 1
    if (b.id === OFFICIAL_STANDALONE_BUNDLE_ID) return -1
    const aDual = a.tools.length > 0 && a.prompts.length > 0 ? 0 : 1
    const bDual = b.tools.length > 0 && b.prompts.length > 0 ? 0 : 1
    if (aDual !== bDual) return aDual - bDual
    return a.label.localeCompare(b.label)
  })

  return {
    bundles: hydrated,
    automaticallyShared: [...options.automaticallyShared],
    promptSource: options.promptCatalog.source,
    collaborationPrompt: options.promptCatalog.collaborationPrompt,
    ...(options.promptCatalog.updatedAt === undefined ? {} : { updatedAt: options.promptCatalog.updatedAt }),
  }
}

/**
 * Attribute a set of enabled DSH tools to their owning plugin / MCP / feature
 * group along with discovery keywords for deferred MCP tool search and compact
 * category hints.
 */
export function resolveToolBundleHints(options: {
  readonly tools: readonly { readonly name: string; readonly description: string }[]
  readonly explicitBundles?: readonly SharedBundleRegistration[]
  readonly profileDir?: string
  readonly cachePath?: string
}): ReadonlyMap<string, ToolBundleHint> {
  const hints = new Map<string, ToolBundleHint>()
  if (options.tools.length === 0) return hints
  const catalog = buildSharedCapabilitiesCatalog({
    tools: options.tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      shared: true,
    })),
    promptCatalog: { source: 'unavailable', sections: [], collaborationPrompt: '' },
    automaticallyShared: [],
    ...(options.explicitBundles === undefined ? {} : { explicitBundles: options.explicitBundles }),
    ...(options.profileDir === undefined ? {} : { profileDir: options.profileDir }),
    ...(options.cachePath === undefined ? {} : { cachePath: options.cachePath }),
  })
  for (const bundle of catalog.bundles) {
    if (bundle.id === OFFICIAL_STANDALONE_BUNDLE_ID || bundle.tools.length === 0) continue
    const plugin = bundle.packageName
      ?? (bundle.kind === 'mcp' ? bundle.id.replace(/^mcp:/u, '') : undefined)
    const hint: ToolBundleHint = {
      group: bundle.label,
      ...(plugin === undefined || plugin === '' ? {} : { plugin }),
      ...(bundle.keywords === undefined || bundle.keywords.length === 0 ? {} : { keywords: bundle.keywords }),
    }
    for (const tool of bundle.tools) {
      hints.set(tool.name, hint)
    }
  }
  return hints
}
