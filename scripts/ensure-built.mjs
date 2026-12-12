#!/usr/bin/env node
/**
 * Fresh-clone, stale-dist, and cross-repository sibling build freshness guard.
 *
 * 1. Inspects all cross-repo `link:` / `file:` `@elysia-ai/*` sibling dependencies declared
 *    in this repository's root and workspace manifests:
 *    - Fails closed if a referenced sibling package directory is missing.
 *    - Fails closed if a sibling package's `dist/` outputs are missing or older than its `src/`
 *      (unless `--build-siblings` is passed, in which case stale sibling repos are built first).
 *    - For `file:` snapshot copies (where installed `node_modules` realpath differs from the
 *      sibling directory realpath), compares SHA-256 digests of every declared output artifact
 *      and fails closed on any snapshot drift (preventing silent false-green test runs).
 * 2. Inspects every buildable workspace package under `packages/*`, `plugins/*`, and `apps/*`.
 *    When any local package is missing declared `dist/` entry artifacts or has newer source /
 *    manifest timestamps than its build outputs, runs `pnpm run build` automatically.
 *
 * Usage:
 *   node scripts/ensure-built.mjs
 *   node scripts/ensure-built.mjs --force
 *   node scripts/ensure-built.mjs --build-siblings
 *   node scripts/ensure-built.mjs --root <workspace-dir>
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..')

const CLI_ARGS_OFFSET = 2
const NOT_FOUND_INDEX = -1
const EXIT_OK = 0
const EXIT_FAIL = 1

const FORCE_FLAG = '--force'
const BUILD_SIBLINGS_FLAG = '--build-siblings'
const ROOT_FLAG = '--root'
const SKIP_ENV_VAR = 'ELYSIA_SKIP_ENSURE_BUILD'
const SKIP_ENV_VALUE = '1'

const WINDOWS_PLATFORM = 'win32'
const DEFAULT_WINDOWS_SHELL = 'cmd.exe'
const WINDOWS_SHELL_FLAGS = ['/d', '/s', '/c']
const WINDOWS_BUILD_COMMAND = 'pnpm.cmd run build'
const POSIX_PNPM_BIN = 'pnpm'
const POSIX_BUILD_ARGS = ['run', 'build']

const WORKSPACE_CONTAINER_DIRS = ['packages', 'plugins', 'apps']
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies']
const LOCAL_SIBLING_PREFIXES = ['link:', 'file:']
const ELYSIA_SCOPE_PREFIX = '@elysia-ai/'
const MANIFEST_FILENAME = 'package.json'
const WORKSPACE_MANIFEST_FILENAME = 'pnpm-workspace.yaml'
const NODE_MODULES_DIRNAME = 'node_modules'
const SRC_DIRNAME = 'src'
const DIST_DIRNAME = 'dist'
const TSBUILDINFO_SUFFIX = '.tsbuildinfo'
const PACKAGE_ROOT_INPUT_FILES = [MANIFEST_FILENAME, 'index.html', 'vite.config.ts']
const MAX_REPORTED_REASONS = 5
const SHA256_ALGORITHM = 'sha256'

const SIBLING_REPO_BUILD_ORDER = ['Elysia-AI', 'Elysia-Plugins', 'Elysia-Vtuber']

function formatRelPath(rootDir, filePath) {
  return path.relative(rootDir, filePath).split(path.sep).join('/')
}

function isPathInsideDir(candidatePath, dirPath) {
  const rel = path.relative(path.resolve(dirPath), path.resolve(candidatePath))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function collectStringTargets(value, collected) {
  if (typeof value === 'string') {
    collected.add(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStringTargets(item, collected)
    }
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const nestedValue of Object.values(value)) {
      collectStringTargets(nestedValue, collected)
    }
  }
}

function collectFilesRecursively(dirPath, isIgnoredFile = null, collected = []) {
  if (!fs.existsSync(dirPath)) return collected
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      collectFilesRecursively(fullPath, isIgnoredFile, collected)
      continue
    }
    if (!entry.isFile() || isIgnoredFile?.(entry.name)) continue
    collected.push(fullPath)
  }
  return collected
}

function isTsBuildInfoFile(filename) {
  return filename.endsWith(TSBUILDINFO_SUFFIX)
}

function collectPackageOutputPaths(pkgDir, manifest) {
  const declaredTargets = new Set()
  if (manifest.exports !== undefined) {
    collectStringTargets(manifest.exports, declaredTargets)
  }
  if (manifest.bin !== undefined) {
    collectStringTargets(manifest.bin, declaredTargets)
  }
  if (declaredTargets.size > 0) {
    return Array.from(declaredTargets, (target) => path.resolve(pkgDir, target))
  }
  return collectFilesRecursively(path.join(pkgDir, DIST_DIRNAME), isTsBuildInfoFile)
}

function findNewestInputMtimeMs(pkgDir) {
  let newestMtimeMs = 0
  for (const filename of PACKAGE_ROOT_INPUT_FILES) {
    const filePath = path.join(pkgDir, filename)
    if (!fs.existsSync(filePath)) continue
    newestMtimeMs = Math.max(newestMtimeMs, fs.statSync(filePath).mtimeMs)
  }

  const srcFiles = collectFilesRecursively(path.join(pkgDir, SRC_DIRNAME))
  for (const filePath of srcFiles) {
    newestMtimeMs = Math.max(newestMtimeMs, fs.statSync(filePath).mtimeMs)
  }
  return newestMtimeMs
}

function discoverWorkspaceManifests(rootDir) {
  const manifests = []
  const rootManifestPath = path.join(rootDir, MANIFEST_FILENAME)
  if (fs.existsSync(rootManifestPath)) {
    manifests.push({
      dir: rootDir,
      manifest: JSON.parse(fs.readFileSync(rootManifestPath, 'utf8')),
    })
  }
  for (const containerDir of WORKSPACE_CONTAINER_DIRS) {
    const containerPath = path.join(rootDir, containerDir)
    if (!fs.existsSync(containerPath)) continue
    for (const entry of fs.readdirSync(containerPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const pkgDir = path.join(containerPath, entry.name)
      const manifestPath = path.join(pkgDir, MANIFEST_FILENAME)
      if (!fs.existsSync(manifestPath)) continue
      manifests.push({
        dir: pkgDir,
        manifest: JSON.parse(fs.readFileSync(manifestPath, 'utf8')),
      })
    }
  }
  return manifests
}

function discoverBuildablePackages(rootDir) {
  const packages = []
  for (const item of discoverWorkspaceManifests(rootDir)) {
    if (item.dir === rootDir) continue
    if (typeof item.manifest.scripts?.build !== 'string') continue
    packages.push({ name: item.manifest.name, dir: item.dir, manifest: item.manifest })
  }
  return packages
}

function evaluatePackageBuildState(pkg, baseDir) {
  const outputPaths = collectPackageOutputPaths(pkg.dir, pkg.manifest)
  if (outputPaths.length === 0) {
    return { name: pkg.name, reason: `missing ${DIST_DIRNAME}/ artifacts` }
  }

  let oldestOutputMtimeMs = Number.POSITIVE_INFINITY
  for (const outputPath of outputPaths) {
    if (!fs.existsSync(outputPath)) {
      return { name: pkg.name, reason: `missing ${formatRelPath(baseDir, outputPath)}` }
    }
    const stat = fs.statSync(outputPath)
    if (!stat.isFile()) {
      return { name: pkg.name, reason: `non-file artifact ${formatRelPath(baseDir, outputPath)}` }
    }
    oldestOutputMtimeMs = Math.min(oldestOutputMtimeMs, stat.mtimeMs)
  }

  const newestInputMtimeMs = findNewestInputMtimeMs(pkg.dir)
  if (newestInputMtimeMs > oldestOutputMtimeMs) {
    return { name: pkg.name, reason: 'source or manifest newer than dist output' }
  }
  return null
}

function findEnclosingRepoRoot(pkgDir) {
  let cursor = path.resolve(pkgDir)
  for (let depth = 0; depth < 6; depth += 1) {
    if (fs.existsSync(path.join(cursor, WORKSPACE_MANIFEST_FILENAME))) {
      return cursor
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return path.dirname(path.dirname(pkgDir))
}

function hashFileContents(filePath) {
  return createHash(SHA256_ALGORITHM).update(fs.readFileSync(filePath)).digest('hex')
}

function resolveInstalledPackageDir(consumerDir, rootDir, depName) {
  const segments = depName.split('/')
  const consumerCandidate = path.join(consumerDir, NODE_MODULES_DIRNAME, ...segments)
  if (fs.existsSync(consumerCandidate)) return consumerCandidate
  const rootCandidate = path.join(rootDir, NODE_MODULES_DIRNAME, ...segments)
  if (fs.existsSync(rootCandidate)) return rootCandidate
  return null
}

function compareFileSnapshotArtifacts(siblingDir, installedDir, outputPaths) {
  for (const siblingFile of outputPaths) {
    const relFromPkg = path.relative(siblingDir, siblingFile)
    const installedFile = path.join(installedDir, relFromPkg)
    if (!fs.existsSync(installedFile)) {
      return `installed snapshot missing ${toPosix(relFromPkg)}`
    }
    if (hashFileContents(siblingFile) !== hashFileContents(installedFile)) {
      return `installed file: snapshot drifted from sibling ${toPosix(relFromPkg)}`
    }
  }
  return null
}

function toPosix(rawPath) {
  return rawPath.split(path.sep).join('/')
}

function discoverExternalSiblingRefs(rootDir) {
  const byKey = new Map()
  for (const item of discoverWorkspaceManifests(rootDir)) {
    for (const field of DEPENDENCY_FIELDS) {
      const deps = item.manifest[field]
      if (!deps || typeof deps !== 'object') continue
      for (const [depName, spec] of Object.entries(deps)) {
        if (!depName.startsWith(ELYSIA_SCOPE_PREFIX) || typeof spec !== 'string') continue
        const matchedPrefix = LOCAL_SIBLING_PREFIXES.find((prefix) => spec.startsWith(prefix))
        if (matchedPrefix === undefined) continue
        const relTarget = spec.slice(matchedPrefix.length)
        const siblingDir = path.resolve(item.dir, relTarget)
        if (isPathInsideDir(siblingDir, rootDir)) continue
        const key = `${depName}|${siblingDir}|${item.dir}`
        if (!byKey.has(key)) {
          byKey.set(key, {
            name: depName,
            protocol: matchedPrefix.slice(0, -1),
            siblingDir,
            consumerDir: item.dir,
          })
        }
      }
    }
  }
  return [...byKey.values()]
}

/**
 * Audit all cross-repository `link:` and `file:` `@elysia-ai/*` sibling dependencies for
 * missing sibling directories, stale sibling `dist/` artifacts, or drifted `file:` snapshots.
 *
 * @param {string} [rootDir] - Absolute path to the workspace root directory.
 * @returns {Array<{ name: string, kind: 'missing-sibling' | 'stale-sibling-dist' | 'uninstalled-sibling' | 'stale-file-snapshot', siblingRepoRoot: string, reason: string }>}
 */
export function findStaleSiblingDependencies(rootDir = DEFAULT_REPO_ROOT) {
  const issues = []
  const checkedSiblingBuild = new Map()
  const reportedSnapshotKeys = new Set()

  for (const ref of discoverExternalSiblingRefs(rootDir)) {
    const siblingRepoRoot = findEnclosingRepoRoot(ref.siblingDir)
    const siblingManifestPath = path.join(ref.siblingDir, MANIFEST_FILENAME)

    if (!fs.existsSync(siblingManifestPath)) {
      if (!checkedSiblingBuild.has(ref.siblingDir)) {
        checkedSiblingBuild.set(ref.siblingDir, 'missing')
        issues.push({
          name: ref.name,
          kind: 'missing-sibling',
          siblingRepoRoot,
          reason: `sibling directory missing (${toPosix(path.relative(rootDir, ref.siblingDir))})`,
        })
      }
      continue
    }

    const siblingManifest = JSON.parse(fs.readFileSync(siblingManifestPath, 'utf8'))
    const hasBuildScript = typeof siblingManifest.scripts?.build === 'string'

    if (!checkedSiblingBuild.has(ref.siblingDir)) {
      const stale = hasBuildScript
        ? evaluatePackageBuildState(
            { name: ref.name, dir: ref.siblingDir, manifest: siblingManifest },
            siblingRepoRoot,
          )
        : null
      checkedSiblingBuild.set(ref.siblingDir, stale)
      if (stale !== null) {
        issues.push({
          name: ref.name,
          kind: 'stale-sibling-dist',
          siblingRepoRoot,
          reason: `sibling ${stale.reason}`,
        })
      }
    }

    if (checkedSiblingBuild.get(ref.siblingDir) !== null) continue

    const installedDir = resolveInstalledPackageDir(ref.consumerDir, rootDir, ref.name)
    if (installedDir === null) {
      const key = `uninstalled|${ref.name}`
      if (!reportedSnapshotKeys.has(key)) {
        reportedSnapshotKeys.add(key)
        issues.push({
          name: ref.name,
          kind: 'uninstalled-sibling',
          siblingRepoRoot,
          reason: 'dependency not installed in node_modules (run pnpm install)',
        })
      }
      continue
    }

    const realInstalled = fs.realpathSync(installedDir)
    const realSibling = fs.realpathSync(ref.siblingDir)
    if (realInstalled === realSibling) continue

    const snapshotKey = `snapshot|${ref.name}|${realInstalled}`
    if (reportedSnapshotKeys.has(snapshotKey)) continue
    reportedSnapshotKeys.add(snapshotKey)

    const outputPaths = collectPackageOutputPaths(ref.siblingDir, siblingManifest)
    const driftReason = compareFileSnapshotArtifacts(ref.siblingDir, realInstalled, outputPaths)
    if (driftReason !== null) {
      issues.push({
        name: ref.name,
        kind: 'stale-file-snapshot',
        siblingRepoRoot,
        reason: driftReason,
      })
    }
  }

  return issues
}

/**
 * Scan all buildable workspace packages and return those whose `dist/` outputs are missing or stale.
 *
 * @param {string} [rootDir] - Absolute path to the workspace root directory.
 * @returns {Array<{ name: string, reason: string }>} Packages requiring a rebuild.
 */
export function findStalePackages(rootDir = DEFAULT_REPO_ROOT) {
  const stalePackages = []
  for (const pkg of discoverBuildablePackages(rootDir)) {
    const staleEntry = evaluatePackageBuildState(pkg, rootDir)
    if (staleEntry !== null) {
      stalePackages.push(staleEntry)
    }
  }
  return stalePackages
}

function formatBuildSummary(isForce, stalePackages) {
  if (isForce) return 'forced via --force'
  const visible = stalePackages
    .slice(0, MAX_REPORTED_REASONS)
    .map((item) => `${item.name} (${item.reason})`)
  const overflowCount = stalePackages.length - visible.length
  if (overflowCount > 0) {
    visible.push(`+${overflowCount} more`)
  }
  return visible.join(', ')
}

function runWorkspaceBuild(rootDir, env) {
  const childEnv = { ...env, [SKIP_ENV_VAR]: SKIP_ENV_VALUE }
  const isWindows = process.platform === WINDOWS_PLATFORM
  const result = isWindows
    ? spawnSync(
        env.ComSpec ?? DEFAULT_WINDOWS_SHELL,
        [...WINDOWS_SHELL_FLAGS, WINDOWS_BUILD_COMMAND],
        { cwd: rootDir, env: childEnv, stdio: 'inherit' },
      )
    : spawnSync(POSIX_PNPM_BIN, POSIX_BUILD_ARGS, {
        cwd: rootDir,
        env: childEnv,
        stdio: 'inherit',
      })

  if (result.error) {
    console.error(`[ensure-built] Failed to invoke workspace build: ${result.error.message}`)
    return EXIT_FAIL
  }
  return result.status ?? EXIT_FAIL
}

function sortSiblingRepoRoots(repoRoots) {
  return [...repoRoots].sort((left, right) => {
    const leftIdx = SIBLING_REPO_BUILD_ORDER.indexOf(path.basename(left))
    const rightIdx = SIBLING_REPO_BUILD_ORDER.indexOf(path.basename(right))
    const normLeft = leftIdx === NOT_FOUND_INDEX ? Number.MAX_SAFE_INTEGER : leftIdx
    const normRight = rightIdx === NOT_FOUND_INDEX ? Number.MAX_SAFE_INTEGER : rightIdx
    return normLeft - normRight
  })
}

function reportSiblingIssues(issues) {
  console.error(
    `[ensure-built] FAIL: ${issues.length} cross-repository sibling dependency issue(s) detected:`,
  )
  for (const issue of issues) {
    console.error(`  - [${issue.kind}] ${issue.name}: ${issue.reason}`)
  }
  const staleRepos = sortSiblingRepoRoots(
    new Set(
      issues
        .filter((item) => item.kind === 'stale-sibling-dist')
        .map((item) => item.siblingRepoRoot),
    ),
  )
  if (staleRepos.length > 0) {
    console.error(
      `[ensure-built] Remediation: run "pnpm run build" in ${staleRepos.map((dir) => path.basename(dir)).join(', ')} (or re-run with --build-siblings).`,
    )
  }
  if (issues.some((item) => item.kind === 'stale-file-snapshot')) {
    console.error(
      '[ensure-built] Remediation: switch to live sibling links ("pnpm run switch:link && pnpm install") or re-run "pnpm install --force" to refresh file: snapshots.',
    )
  }
}

/**
 * Ensure all sibling dependencies are fresh and all local workspace packages have up-to-date `dist/` artifacts.
 *
 * Skips immediately when `ELYSIA_SKIP_ENSURE_BUILD=1` is set.
 *
 * @param {{ rootDir?: string, isForce?: boolean, shouldBuildSiblings?: boolean, env?: NodeJS.ProcessEnv }} [options] - Execution options.
 * @returns {{ status: 'skipped' | 'up-to-date' | 'rebuilt' | 'sibling-stale' | 'failed', stalePackages: Array<{ name: string, reason: string }>, siblingIssues: Array<{ name: string, kind: string, siblingRepoRoot: string, reason: string }>, exitCode: number }}
 */
export function ensureWorkspaceBuilt(options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_REPO_ROOT
  const isForce = options.isForce ?? false
  const shouldBuildSiblings = options.shouldBuildSiblings ?? false
  const env = options.env ?? process.env

  if (env[SKIP_ENV_VAR] === SKIP_ENV_VALUE) {
    return { status: 'skipped', stalePackages: [], siblingIssues: [], exitCode: EXIT_OK }
  }

  let siblingIssues = findStaleSiblingDependencies(rootDir)
  if (
    siblingIssues.length > 0 &&
    shouldBuildSiblings &&
    siblingIssues.every((item) => item.kind === 'stale-sibling-dist')
  ) {
    const staleRepoRoots = sortSiblingRepoRoots(
      new Set(siblingIssues.map((item) => item.siblingRepoRoot)),
    )
    for (const repoRoot of staleRepoRoots) {
      console.log(`[ensure-built] Building stale sibling repo: ${path.basename(repoRoot)}`)
      const siblingExit = runWorkspaceBuild(repoRoot, env)
      if (siblingExit !== EXIT_OK) {
        return {
          status: 'failed',
          stalePackages: [],
          siblingIssues,
          exitCode: siblingExit,
        }
      }
    }
    siblingIssues = findStaleSiblingDependencies(rootDir)
  }

  if (siblingIssues.length > 0) {
    reportSiblingIssues(siblingIssues)
    return {
      status: 'sibling-stale',
      stalePackages: [],
      siblingIssues,
      exitCode: EXIT_FAIL,
    }
  }

  const stalePackages = isForce ? [] : findStalePackages(rootDir)
  if (!isForce && stalePackages.length === 0) {
    return { status: 'up-to-date', stalePackages: [], siblingIssues: [], exitCode: EXIT_OK }
  }

  console.log(`[ensure-built] Rebuilding workspace: ${formatBuildSummary(isForce, stalePackages)}`)
  const exitCode = runWorkspaceBuild(rootDir, env)
  return {
    status: exitCode === EXIT_OK ? 'rebuilt' : 'failed',
    stalePackages,
    siblingIssues: [],
    exitCode,
  }
}

function parseCliArgs(argv) {
  const isForce = argv.includes(FORCE_FLAG)
  const shouldBuildSiblings = argv.includes(BUILD_SIBLINGS_FLAG)
  const rootFlagIndex = argv.indexOf(ROOT_FLAG)
  const hasRootArg = rootFlagIndex !== NOT_FOUND_INDEX && rootFlagIndex + 1 < argv.length
  const rootDir = hasRootArg ? path.resolve(argv[rootFlagIndex + 1]) : DEFAULT_REPO_ROOT
  return { rootDir, isForce, shouldBuildSiblings }
}

const isMainModule =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMainModule) {
  const { rootDir, isForce, shouldBuildSiblings } = parseCliArgs(
    process.argv.slice(CLI_ARGS_OFFSET),
  )
  const outcome = ensureWorkspaceBuilt({ rootDir, isForce, shouldBuildSiblings })
  process.exit(outcome.exitCode)
}
