#!/usr/bin/env node
/**
 * One-click release script for dsh-harness-together:
 *   1. Commits optional pending changes (-m "..." / --auto-commit)
 *   2. Resolves target version (auto-bumps patch when HEAD has commits past the current tag,
 *      or resumes unfinished release when HEAD already matches v<version>)
 *   3. Runs typecheck + production build + packs a single verified .tgz tarball
 *   4. Pushes branch & tag to GitHub (auto-triggers GitHub Pages workflow when site/ changed)
 *   5. Creates or updates the GitHub Release and uploads the .tgz installer asset
 *   6. Publishes the exact same .tgz tarball to npm
 *
 * Usage:
 *   pnpm run release                         # Auto patch bump (or resume unfinished current tag)
 *   pnpm run release -- beta                 # Publish a beta prerelease (0.1.26 -> 0.1.27-beta.1 -> 0.1.27-beta.2)
 *   pnpm run release -- minor                # Bump minor (e.g. 0.1.2 -> 0.2.0)
 *   pnpm run release -- 0.2.0                # Explicit target version (or 0.2.0-beta.1)
 *   pnpm run release -- -m "feat: ..."       # Auto-commit working tree changes first, then release
 *   pnpm run release -- --otp=123456         # Pass npm 2FA OTP code
 *   pnpm run release -- --skip-npm           # Only push GitHub + publish GitHub Release
 *   pnpm run release -- --skip-github-release # Only push GitHub + publish npm
 *   pnpm run release -- --dry-run            # Build, pack & preview without pushing/publishing
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PKG_PATH = join(ROOT, 'package.json')

// Ensure Homebrew / usr-local binaries are reachable when launched from GUI shells on macOS
if (process.platform === 'darwin') {
  const extra = ['/opt/homebrew/bin', '/usr/local/bin']
  const cur = (process.env.PATH ?? '').split(':')
  process.env.PATH = [...extra.filter(p => !cur.includes(p)), ...cur].join(':')
}

function log(step, msg) {
  console.log(`\x1b[36m[${step}]\x1b[0m ${msg}`)
}

function warn(msg) {
  console.warn(`\x1b[33m[warn]\x1b[0m ${msg}`)
}

function fail(msg) {
  console.error(`\x1b[31m[error]\x1b[0m ${msg}`)
  process.exit(1)
}

function runCapture(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    ...opts,
  }).trim()
}

function runInherit(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32' && /\.(cmd|bat)$/iu.test(cmd),
    ...opts,
  })
  if (res.error) throw res.error
  if (res.status !== 0) {
    fail(`Command failed (exit ${String(res.status)}): ${cmd} ${args.join(' ')}`)
  }
}

function parseArgs(argv) {
  const opts = {
    bumpOrVersion: null,
    commitMessage: null,
    autoCommit: false,
    dryRun: false,
    skipNpm: false,
    skipGithubRelease: false,
    allowBranch: false,
    otp: null,
    notes: null,
    notesFile: null,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '-h' || arg === '--help') {
      console.log(
        [
          'Usage: pnpm run release [-- <patch|minor|major|beta|current|X.Y.Z|X.Y.Z-beta.N>] [options]',
          '',
          'Options:',
          '  -m, --message <msg>      Stage and commit all local changes before releasing',
          '  --auto-commit            Auto-commit dirty working tree with a default chore message',
          '  --otp <code>             Pass 2FA one-time password to npm publish',
          '  --notes <markdown>       Custom GitHub Release notes body',
          '  --notes-file <path>      Read custom GitHub Release notes body from a Markdown file',
          '  --skip-npm               Skip npm publish (only push GitHub + GitHub Release)',
          '  --skip-github-release    Skip GitHub Release creation/upload',
          '  --allow-branch           Allow releasing from a branch other than main',
          '  --dry-run                Run typecheck, build & tarball pack without remote changes',
        ].join('\n'),
      )
      process.exit(0)
    }
    if (arg === '-m' || arg === '--message') {
      opts.commitMessage = argv[++i] ?? fail(`Missing value after ${arg}`)
    } else if (arg.startsWith('--message=')) {
      opts.commitMessage = arg.slice('--message='.length)
    } else if (arg === '--auto-commit') {
      opts.autoCommit = true
    } else if (arg === '--dry-run') {
      opts.dryRun = true
    } else if (arg === '--skip-npm') {
      opts.skipNpm = true
    } else if (arg === '--skip-github-release') {
      opts.skipGithubRelease = true
    } else if (arg === '--allow-branch') {
      opts.allowBranch = true
    } else if (arg === '--otp') {
      opts.otp = argv[++i] ?? fail('Missing value after --otp')
    } else if (arg.startsWith('--otp=')) {
      opts.otp = arg.slice('--otp='.length)
    } else if (arg === '--notes') {
      opts.notes = argv[++i] ?? fail('Missing value after --notes')
    } else if (arg === '--notes-file') {
      opts.notesFile = argv[++i] ?? fail('Missing value after --notes-file')
    } else if (arg.startsWith('--notes-file=')) {
      opts.notesFile = arg.slice('--notes-file='.length)
    } else if (arg === '--current') {
      opts.bumpOrVersion = 'current'
    } else if (!arg.startsWith('-') && !opts.bumpOrVersion) {
      opts.bumpOrVersion = arg
    } else {
      fail(`Unknown argument: ${arg} (run with --help for usage)`)
    }
  }
  return opts
}

function bumpSemver(version, kind) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u.exec(version)
  if (!m) fail(`Unsupported current version format in package.json: ${version}`)
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  const prerelease = m[4]
  if (kind === 'beta') {
    if (prerelease) {
      const betaMatch = /^beta\.(\d+)$/u.exec(prerelease)
      if (betaMatch) return `${major}.${minor}.${patch}-beta.${Number(betaMatch[1]) + 1}`
      return `${major}.${minor}.${patch}-beta.1`
    }
    return `${major}.${minor}.${patch + 1}-beta.1`
  }
  if (kind === 'major') return `${major + 1}.0.0`
  if (kind === 'minor') return `${major}.${minor + 1}.0`
  if (kind === 'patch') return prerelease ? `${major}.${minor}.${patch}` : `${major}.${minor}.${patch + 1}`
  if (/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/u.test(kind)) return kind
  fail(`Invalid version target "${kind}". Expected patch, minor, major, beta, current, or X.Y.Z[-prerelease]`)
}

function npmDistTagFor(version) {
  if (!version.includes('-')) return 'latest'
  return /-beta(?:\.|$)/u.test(version) ? 'beta' : 'next'
}

function parseGithubRepo() {
  const remoteUrl = runCapture('git', ['remote', 'get-url', 'origin'])
  const m = /github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/u.exec(remoteUrl)
  if (!m) fail(`Cannot parse GitHub owner/repo from origin URL: ${remoteUrl}`)
  return { owner: m[1], repo: m[2] }
}

function resolveGithubToken() {
  for (const envName of ['GITHUB_TOKEN', 'GH_TOKEN']) {
    const v = process.env[envName]?.trim()
    if (v) return v
  }
  try {
    const ghToken = runCapture('gh', ['auth', 'token'])
    if (ghToken) return ghToken
  } catch {
    // gh CLI optional; fall back to git credential helper
  }
  try {
    const cred = execFileSync('git', ['credential', 'fill'], {
      cwd: ROOT,
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const pw = cred.match(/^password=(.+)$/mu)?.[1]?.trim()
    if (pw) return pw
  } catch {
    // Handled by caller
  }
  return null
}

async function githubApi(token, url, init = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dsh-harness-together-release',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...init.headers,
  }
  const res = await fetch(url, { ...init, headers })
  return res
}

function getPublishedNpmVersions(pkgName) {
  try {
    const raw = runCapture('npm', ['view', pkgName, 'versions', '--json'])
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? new Set(parsed) : new Set([String(parsed)])
  } catch {
    return new Set()
  }
}

function tryRevParse(ref) {
  try {
    return runCapture('git', ['rev-parse', `${ref}^{commit}`])
  } catch {
    return null
  }
}

function findPreviousVersionTag(excludeTag) {
  const isStableTarget = !excludeTag.includes('-')
  const tags = runCapture('git', ['tag', '-l', 'v*', '--sort=-version:refname'])
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean)
  return tags.find(t => {
    if (t === excludeTag || !/^v\d+\.\d+\.\d+/u.test(t)) return false
    if (isStableTarget && t.includes('-')) return false
    return true
  }) ?? null
}

function generateReleaseNotes(pkgName, version, prevTag, customNotes) {
  if (customNotes) return customNotes
  const range = prevTag ? `${prevTag}..HEAD` : 'HEAD'
  let commits = ''
  try {
    commits = runCapture('git', [
      'log',
      range,
      '--no-merges',
      '--pretty=format:- %s (%h)',
    ])
      .split('\n')
      .filter(line => line && !/^-\s*chore\(release\):/iu.test(line))
      .join('\n')
  } catch {
    commits = ''
  }

  const tarballName = `${pkgName}-${version}.tgz`
  const installSpec = version.includes('-') ? `${pkgName}@${version}` : pkgName
  return [
    `## What's Changed`,
    '',
    commits || `- Maintenance release v${version}`,
    '',
    '## Installation / 安装方式',
    '',
    '**方式一：DSH 命令行一键安装 / Install via DSH CLI**',
    '```sh',
    `dsh plugin add ${installSpec}`,
    '```',
    '',
    '**方式二：离线安装包 / Install from Release `.tgz`**',
    '```sh',
    `dsh plugin add ./${tarballName}`,
    '```',
    '',
    prevTag ? `**Full Changelog**: https://github.com/shkzhang/dsh-together/compare/${prevTag}...v${version}` : '',
  ]
    .filter(line => line !== null)
    .join('\n')
    .trim()
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const { owner, repo } = parseGithubRepo()

  // 1. Check git branch & working tree
  const branch = runCapture('git', ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branch !== 'main' && !opts.allowBranch) {
    fail(`Current branch is "${branch}". Switch to "main" or pass --allow-branch.`)
  }

  const dirty = runCapture('git', ['status', '--porcelain'])
  if (dirty) {
    if (opts.commitMessage || opts.autoCommit) {
      const msg = opts.commitMessage || 'chore: update before release'
      log('git', `Staging and committing local changes: "${msg}"`)
      if (!opts.dryRun) {
        runInherit('git', ['add', '-A'])
        runInherit('git', ['commit', '-m', msg])
      }
    } else {
      fail(
        '检测到未提交的本地修改。请先提交修改，或直接运行：\n'
        + '  pnpm run release -- -m "你的提交说明"',
      )
    }
  }

  log('git', 'Fetching latest tags from origin...')
  runInherit('git', ['fetch', 'origin', '--tags', '--quiet'])

  // 2. Read package.json & determine target version
  const pkgRaw = readFileSync(PKG_PATH, 'utf8')
  const pkg = JSON.parse(pkgRaw)
  const pkgName = pkg.name
  const currentVersion = pkg.version
  const currentTag = `v${currentVersion}`

  const ghToken = opts.skipGithubRelease ? null : resolveGithubToken()
  if (!opts.skipGithubRelease && !ghToken && !opts.dryRun) {
    fail('未找到可用的 GitHub Token（请设置 GITHUB_TOKEN，或确保 git push 凭据可用）。')
  }

  let hasGhRelease = false
  if (!opts.skipGithubRelease) {
    const checkRes = await githubApi(
      ghToken,
      `https://api.github.com/repos/${owner}/${repo}/releases/tags/${currentTag}`,
    )
    hasGhRelease = checkRes.status === 200
  }
  const npmVersions = opts.skipNpm ? new Set() : getPublishedNpmVersions(pkgName)
  const hasNpmVersion = npmVersions.has(currentVersion)

  const headSha = runCapture('git', ['rev-parse', 'HEAD'])
  const currentTagSha = tryRevParse(currentTag)

  let targetVersion
  if (opts.bumpOrVersion === 'current') {
    targetVersion = currentVersion
  } else if (opts.bumpOrVersion) {
    targetVersion = bumpSemver(currentVersion, opts.bumpOrVersion)
  } else {
    // Smart default:
    // - If HEAD === currentTag AND at least one target (GitHub Release or npm) is still missing,
    //   resume finishing currentVersion without double-bumping!
    // - If neither GitHub Release nor npm has currentVersion AND currentTag doesn't point to an older commit,
    //   use currentVersion as-is.
    // - Otherwise (new commits added since currentTag, or both surfaces already published), bump patch!
    const canResumeSameCommit = currentTagSha === headSha && (!hasGhRelease || !hasNpmVersion)
    const untouchedFreshVersion = !currentTagSha && !hasGhRelease && !hasNpmVersion
    if (canResumeSameCommit || untouchedFreshVersion) {
      targetVersion = currentVersion
      log('version', `Resuming unpublished surface(s) for existing version ${targetVersion}`)
    } else {
      targetVersion = bumpSemver(currentVersion, 'patch')
      log('version', `Auto-bumping patch version: ${currentVersion} -> ${targetVersion}`)
    }
  }

  const targetTag = `v${targetVersion}`
  const prevTag = findPreviousVersionTag(targetTag)

  // 3. Verify typecheck & production build BEFORE creating version commit/tag
  log('build', 'Running TypeScript typecheck & production bundle build...')
  runInherit('pnpm', ['run', 'typecheck'])
  runInherit('pnpm', ['run', 'build'])

  // 4. Update package.json & create git commit + tag if version changed
  if (targetVersion !== currentVersion) {
    log('version', `Updating package.json to ${targetVersion}`)
    if (!opts.dryRun) {
      const updatedPkg = pkgRaw.replace(
        /("version"\s*:\s*")[^"]+(")/u,
        `$1${targetVersion}$2`,
      )
      writeFileSync(PKG_PATH, updatedPkg, 'utf8')
      runInherit('git', ['add', 'package.json'])
      runInherit('git', ['commit', '-m', `chore(release): ${targetTag}`])
    }
  }

  const existingTargetTagSha = tryRevParse(targetTag)
  const finalHeadSha = runCapture('git', ['rev-parse', 'HEAD'])
  if (!existingTargetTagSha) {
    log('git', `Creating annotated tag ${targetTag}`)
    if (!opts.dryRun) {
      runInherit('git', ['tag', '-a', targetTag, '-m', `Release ${targetTag}`])
    }
  } else if (existingTargetTagSha !== finalHeadSha && !opts.dryRun) {
    fail(
      `Git tag ${targetTag} already exists on an older commit (${existingTargetTagSha.slice(0, 7)}). `
      + 'Pick a newer version (e.g. pnpm run release -- patch).',
    )
  }

  // 5. Pack clean tarball into temporary directory (skipping double-build via --ignore-scripts? No, prepare is fast & deterministic)
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-together-pack-'))
  try {
    log('pack', `Packing ${pkgName}@${targetVersion} tarball...`)
    if (opts.dryRun) {
      runInherit('npm', ['pack', '--dry-run'])
      log('dry-run', `Would push ${branch} + ${targetTag}, publish GitHub Release ${targetTag}, and publish ${pkgName}@${targetVersion} to npm.`)
      return
    }

    runInherit('npm', ['pack', '--pack-destination', tmpDir])
    const tarballName = `${pkgName}-${targetVersion}.tgz`
    const tarballPath = join(tmpDir, tarballName)
    const sizeKB = Math.round(statSync(tarballPath).size / 1024)
    log('pack', `Created ${tarballName} (${sizeKB} KB)`)

    // 6. Push branch & tag to GitHub
    log('github', `Pushing ${branch} and tag ${targetTag} to origin...`)
    runInherit('git', ['push', 'origin', `HEAD:${branch}`])
    runInherit('git', ['push', 'origin', targetTag])

    // 7. Create or update GitHub Release + upload .tgz asset
    if (!opts.skipGithubRelease) {
      const customNotes = opts.notesFile
        ? readFileSync(resolve(ROOT, opts.notesFile), 'utf8').trim()
        : opts.notes
      const notesBody = generateReleaseNotes(pkgName, targetVersion, prevTag, customNotes)
      log('release', `Publishing GitHub Release ${targetTag} on ${owner}/${repo}...`)

      let releaseRes = await githubApi(
        ghToken,
        `https://api.github.com/repos/${owner}/${repo}/releases/tags/${targetTag}`,
      )
      let releaseData
      let createdAsDraft = false
      if (releaseRes.status === 404) {
        const createRes = await githubApi(
          ghToken,
          `https://api.github.com/repos/${owner}/${repo}/releases`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              tag_name: targetTag,
              name: `${targetTag}`,
              body: notesBody,
              // Upload the verified .tgz asset before publishing so the
              // `release: [published]` npm OIDC workflow sees it immediately.
              draft: true,
              prerelease: targetVersion.includes('-'),
            }),
          },
        )
        if (!createRes.ok) {
          fail(`Failed to create GitHub Release (${createRes.status}): ${await createRes.text()}`)
        }
        releaseData = await createRes.json()
        createdAsDraft = true
      } else if (releaseRes.ok) {
        const existing = await releaseRes.json()
        const updateRes = await githubApi(
          ghToken,
          `https://api.github.com/repos/${owner}/${repo}/releases/${existing.id}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ body: notesBody }),
          },
        )
        if (!updateRes.ok) {
          fail(`Failed to update GitHub Release (${updateRes.status}): ${await updateRes.text()}`)
        }
        releaseData = await updateRes.json()
      } else {
        fail(`Failed to query GitHub Release (${releaseRes.status}): ${await releaseRes.text()}`)
      }

      // Remove existing asset with same name if re-running
      const oldAsset = (releaseData.assets ?? []).find(a => a.name === tarballName)
      if (oldAsset) {
        await githubApi(
          ghToken,
          `https://api.github.com/repos/${owner}/${repo}/releases/assets/${oldAsset.id}`,
          { method: 'DELETE' },
        )
      }

      const uploadUrl = `https://uploads.github.com/repos/${owner}/${repo}/releases/${releaseData.id}/assets?name=${encodeURIComponent(tarballName)}`
      const tarballBytes = readFileSync(tarballPath)
      const upRes = await githubApi(ghToken, uploadUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/gzip',
          'Content-Length': String(tarballBytes.byteLength),
        },
        body: tarballBytes,
      })
      if (!upRes.ok) {
        fail(`Failed to upload Release asset (${upRes.status}): ${await upRes.text()}`)
      }
      if (createdAsDraft) {
        const publishRes = await githubApi(
          ghToken,
          `https://api.github.com/repos/${owner}/${repo}/releases/${releaseData.id}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ draft: false }),
          },
        )
        if (!publishRes.ok) {
          fail(`Failed to publish GitHub Release (${publishRes.status}): ${await publishRes.text()}`)
        }
        releaseData = await publishRes.json()
      }
      log('release', `GitHub Release live: ${releaseData.html_url}`)
    }

    // 8. Publish exact tarball to npm
    if (!opts.skipNpm) {
      const refreshedNpmVersions = getPublishedNpmVersions(pkgName)
      if (refreshedNpmVersions.has(targetVersion)) {
        log('npm', `${pkgName}@${targetVersion} is already published on npm — skipping.`)
      } else {
        try {
          const npmUser = runCapture('npm', ['whoami'])
          log('npm', `Publishing ${pkgName}@${targetVersion} to npm as "${npmUser}"...`)
        } catch {
          warn('当前未检测到 npm 登录态，如需登录请先运行 `npm login` 后再重试 `pnpm run release`。')
        }
        const publishArgs = ['publish', tarballPath, '--access', 'public', '--tag', npmDistTagFor(targetVersion)]
        if (opts.otp) publishArgs.push(`--otp=${opts.otp}`)
        const pub = spawnSync('npm', publishArgs, {
          cwd: ROOT,
          stdio: 'inherit',
          shell: process.platform === 'win32',
        })
        if (pub.status !== 0) {
          warn(
            `npm publish 未完成（可能是浏览器二次验证超时或未登录）。\n`
            + `GitHub 代码与 Release ${targetTag} 已成功发布！\n`
            + `稍后直接再次运行 \`pnpm run release\` 即可断点续发 ${pkgName}@${targetVersion} 到 npm，不会重复递增版本号。`,
          )
          process.exit(pub.status ?? 1)
        }
        log('npm', `Published live: https://www.npmjs.com/package/${basename(pkgName)}/v/${targetVersion}`)
        const syncPackages = [
          pkgName,
          '@harness-together/intelligent-ui',
          '@harness-together/style-plus',
          '@harness-together/rewind',
          '@harness-together/remote-ssh',
          '@harness-together/side-chat',
          '@harness-together/smart-titles',
          '@harness-together/goal-plus',
          '@harness-together/cc-switch',
          '@harness-together/cc-switch-darwin-arm64',
          '@harness-together/cc-switch-darwin-x64',
          '@harness-together/cc-switch-win32-x64',
        ]
        await Promise.all(syncPackages.map(async (name) => {
          const url = `https://registry-direct.npmmirror.com/${encodeURIComponent(name)}/sync?sync_upstream=true`
          try {
            const res = await fetch(url, { method: 'PUT', signal: AbortSignal.timeout(15_000) })
            if (res.ok) {
              log('npmmirror', `Triggered upstream sync for ${name} (${res.status})`)
            } else {
              warn(`npmmirror sync for ${name} returned HTTP ${res.status}`)
            }
          } catch (error) {
            warn(`npmmirror sync for ${name} failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }))
      }
    }

    log('done', `All release targets completed for ${pkgName}@${targetVersion}!`)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

await main()
