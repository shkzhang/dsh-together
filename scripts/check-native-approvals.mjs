/** Build and check the Host against one published DSH release, without workspace links. */
import { execFileSync } from 'node:child_process'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const version = process.argv[2]
if (!/^0\.[23]\.\d+(?:-(?:rc|alpha)\.\d+)?$/u.test(version ?? '')) {
  throw new Error('Usage: node scripts/check-native-approvals.mjs <exact DSH version>')
}
const root = new URL('../', import.meta.url)
const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
const legacy = /^0\.2\.[0-2](?:[-.]|$)/u.test(version)
const packages = [
  'agent', 'brand', 'commands', 'compaction-basic', 'credentials', 'jobs', 'llm', 'permission-presets',
  'scope', 'sdk-protocol', 'session', 'session-format-catalog', 'session-projection', 'subprocess',
  'system-prompt', 'timeout', 'tool-todo', 'tools', 'typert-protocol', 'user-approval', 'util-values',
  ...legacy ? ['tool-executor-native'] : ['session-data', 'session-store'],
]
const dependencies = Object.fromEntries(packages.map(name => [`@deepseek-ai/dsh-${name}`, version]))
for (const name of ['@modelcontextprotocol/sdk', 'vscode-jsonrpc', 'zod', 'undici']) {
  const spec = manifest.dependencies[name] ?? manifest.devDependencies[name]
  if (spec) dependencies[name] = spec
}
for (const name of ['croner', 'imapflow', 'jsep']) {
  if (manifest.devDependencies[name]) dependencies[name] = manifest.devDependencies[name]
}
dependencies.esbuild = manifest.devDependencies.esbuild
const cwd = await mkdtemp(join(tmpdir(), 'together-dsh-'))
let failure
try {
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies }))
  // Timing out npm.cmd kills only its shell, leaving npm holding the temporary directory open.
  const args = ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=2']
  const windows = process.platform === 'win32'
  if (windows) args.unshift(join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'))
  execFileSync(windows ? process.execPath : 'npm', args, { cwd, stdio: 'inherit', timeout: 420_000 })
  const { build, stop } = await import(pathToFileURL(join(cwd, 'node_modules/esbuild/lib/main.js')).href)
  try {
    await build({
      entryPoints: [fileURLToPath(new URL('src/index.ts', root))], outfile: join(cwd, 'together.mjs'),
      platform: 'node', format: 'esm', target: 'node22', packages: 'external', bundle: true,
      tsconfigRaw: { compilerOptions: { target: 'ES2022' } },
      define: { __TOGETHER_VERSION__: JSON.stringify(manifest.version) },
    })
    await build({
      entryPoints: [fileURLToPath(new URL('src/shared-tool-catalog.ts', root))], outfile: join(cwd, 'shared-tool-catalog.mjs'),
      platform: 'node', format: 'esm', target: 'node22', packages: 'external', bundle: true,
      tsconfigRaw: { compilerOptions: { target: 'ES2022' } },
    })
  } finally {
    // The esbuild service holds its executable open on Windows until it stops.
    await stop()
  }
  await copyFile(new URL('tests/conditional-tools/published-approvals.mjs', root), join(cwd, 'check.mjs'))
  execFileSync(process.execPath, ['check.mjs', version], { cwd, stdio: 'inherit', timeout: 90_000 })
} catch (error) {
  failure = error
  throw error
} finally {
  try {
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch (error) {
    if (failure) throw new AggregateError([failure, error], 'Approval check and cleanup failed')
    throw error
  }
}
