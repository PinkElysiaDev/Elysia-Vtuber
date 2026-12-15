#!/usr/bin/env node
/**
 * Fresh-clone, stale-dist, build-stamp, and cross-repository sibling build freshness guard.
 *
 * 1. Inspects all cross-repo `link:` / `file:` `@elysia-ai/*` sibling dependencies declared
 *    in this repository's root and workspace manifests:
 *    - Fails closed if a referenced sibling package directory is missing.
 *    - Fails closed if a sibling package's `dist/` outputs are missing, older than its inputs,
 *      or drifted from its content-hash `.elysia-build-stamp.json` (unless `--build-siblings`
 *      is passed, in which case stale sibling repos are built first).
 *    - For `file:` snapshot copies (where installed `node_modules` realpath differs from the
 *      sibling directory realpath), compares SHA-256 digests of `package.json` and every file
 *      under `dist/**` (including detecting missing or extra stray files) and fails closed on
 *      any snapshot drift.
 * 2. Inspects every buildable workspace package under `packages/*`, `plugins/*`, and `apps/*`.
 *    When any local package is missing declared `dist/` entry artifacts, has a mismatched or
 *    corrupt `.elysia-build-stamp.json` (catching timestamp-preserving edits, missing non-entry
 *    chunks, or half-built dist directories), or has newer source/config timestamps than its
 *    outputs, runs `pnpm run build` automatically and refreshes content-hash build stamps.
 *
 * Usage:
 *   node scripts/ensure-built.mjs
 *   node scripts/ensure-built.mjs --force
 *   node scripts/ensure-built.mjs --build-siblings
 *   node scripts/ensure-built.mjs --write-stamps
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
const WRITE_STAMPS_FLAG = '--write-stamps'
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
const SCHEMAS_DIRNAME = 'schemas'
const DIST_DIRNAME = 'dist'
const SCRIPTS_DIRNAME = 'scripts'
const PATCHES_DIRNAME = 'patches'
const TSBUILDINFO_SUFFIX = '.tsbuildinfo'
const BUILD_STAMP_FILENAME = '.elysia-build-stamp.json'
const BUILD_STAMP_VERSION = 1
const REPO_ROOT_INPUT_FILES = ['tsconfig.base.json', 'pnpm-lock.yaml', MANIFEST_FILENAME]
const PACKAGE_ROOT_INPUT_FILES = [
  MANIFEST_FILENAME,
  'tsconfig.json',
  'tsconfig.build.json',
  'tsdown.config.ts',
  'tsdown.config.mjs',
  'vite.config.ts',
  'vite.config.mjs',
  'index.html',
]
const MAX_REPORTED_REASONS = 5
const SHA256_ALGORITHM = 'sha256'
const MAX_REPO_ASCENT_DEPTH = 6

const SIBLING_REPO_BUILD_ORDER = ['Elysia-AI', 'Elysia-Plugins', 'Elysia-Vtuber']

function toPosix(rawPath) {
  return rawPath.split(path.sep).join('/')
}

function formatRelPath(rootDir, filePath) {
  return toPosix(path.relative(rootDir, filePath))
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

function isIgnoredDistFile(filename) {
  return filename.endsWith(TSBUILDINFO_SUFFIX) || filename === BUILD_STAMP_FILENAME
}

function collectPackageDeclaredTargets(pkgDir, manifest) {
  const declaredTargets = new Set()
  if (manifest.exports !== undefined) {
    collectStringTargets(manifest.exports, declaredTargets)
  }
  if (manifest.bin !== undefined) {
    collectStringTargets(manifest.bin, declaredTargets)
  }
  return Array.from(declaredTargets, (target) => path.resolve(pkgDir, target))
}

function collectPackageDistOutputs(pkgDir, manifest) {
  const distDir = path.join(pkgDir, DIST_DIRNAME)
  const declaredDistTargets = collectPackageDeclaredTargets(pkgDir, manifest).filter((absPath) =>
    isPathInsideDir(absPath, distDir),
  )
  if (declaredDistTargets.length > 0) {
    return declaredDistTargets
  }
  return collectFilesRecursively(distDir, isIgnoredDistFile)
}

function collectPackageInputFiles(pkgDir, repoRoot) {
  const inputs = []
  for (const filename of PACKAGE_ROOT_INPUT_FILES) {
    const filePath = path.join(pkgDir, filename)
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      inputs.push({ label: filename, filePath })
    }
  }
  for (const filePath of collectFilesRecursively(path.join(pkgDir, SRC_DIRNAME))) {
    inputs.push({ label: formatRelPath(pkgDir, filePath), filePath })
  }
  for (const filePath of collectFilesRecursively(path.join(pkgDir, SCRIPTS_DIRNAME))) {
    inputs.push({ label: formatRelPath(pkgDir, filePath), filePath })
  }
  for (const filePath of collectFilesRecursively(path.join(pkgDir, SCHEMAS_DIRNAME))) {
    inputs.push({ label: formatRelPath(pkgDir, filePath), filePath })
  }
  for (const rootFilename of REPO_ROOT_INPUT_FILES) {
    const filePath = path.join(repoRoot, rootFilename)
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      inputs.push({ label: `repo:${rootFilename}`, filePath })
    }
  }
  const patchesDir = path.join(repoRoot, PATCHES_DIRNAME)
  for (const filePath of collectFilesRecursively(patchesDir)) {
    inputs.push({ label: `repo:${formatRelPath(repoRoot, filePath)}`, filePath })
  }
  inputs.sort((left, right) => left.label.localeCompare(right.label))
  return inputs
}

function hashFileContents(filePath) {
  return createHash(SHA256_ALGORITHM).update(fs.readFileSync(filePath)).digest('hex')
}

function computeInputsDigest(pkgDir, repoRoot) {
  const hash = createHash(SHA256_ALGORITHM)
  for (const item of collectPackageInputFiles(pkgDir, repoRoot)) {
    hash.update(item.label)
    hash.update('\0')
    hash.update(fs.readFileSync(item.filePath))
    hash.update('\n')
  }
  return hash.digest('hex')
}

function computeOutputsManifest(pkgDir) {
  const distDir = path.join(pkgDir, DIST_DIRNAME)
  const distFiles = collectFilesRecursively(distDir, isIgnoredDistFile)
    .map((filePath) => ({ relPath: formatRelPath(pkgDir, filePath), filePath }))
    .sort((left, right) => left.relPath.localeCompare(right.relPath))

  const combinedHash = createHash(SHA256_ALGORITHM)
  const files = {}
  for (const entry of distFiles) {
    const fileHash = hashFileContents(entry.filePath)
    files[entry.relPath] = fileHash
    combinedHash.update(entry.relPath)
    combinedHash.update('\0')
    combinedHash.update(fileHash)
    combinedHash.update('\n')
  }
  return { files, digest: combinedHash.digest('hex'), count: distFiles.length }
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

/**
 * Write `.elysia-build-stamp.json` content-hash stamps into every built workspace package's
 * `dist/` directory so subsequent freshness checks detect timestamp-preserving edits, deleted
 * non-entry chunks, and half-built output trees.
 *
 * @param {string} [rootDir] - Absolute path to the workspace root directory.
 * @returns {number} Number of package stamps written.
 */
export function writeWorkspaceBuildStamps(rootDir = DEFAULT_REPO_ROOT) {
  let writtenCount = 0
  for (const pkg of discoverBuildablePackages(rootDir)) {
    const distDir = path.join(pkg.dir, DIST_DIRNAME)
    if (!fs.existsSync(distDir) || !fs.statSync(distDir).isDirectory()) continue
    const inputDigest = computeInputsDigest(pkg.dir, rootDir)
    const outputs = computeOutputsManifest(pkg.dir)
    if (outputs.count === 0) continue
    const stampPath = path.join(distDir, BUILD_STAMP_FILENAME)
    const payload = {
      version: BUILD_STAMP_VERSION,
      packageName: pkg.name,
      inputDigest,
      outputDigest: outputs.digest,
      outputCount: outputs.count,
    }
    fs.writeFileSync(stampPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    writtenCount += 1
  }
  return writtenCount
}

function validateBuildStampIfPresent(pkg, baseDir) {
  const stampPath = path.join(pkg.dir, DIST_DIRNAME, BUILD_STAMP_FILENAME)
  if (!fs.existsSync(stampPath)) return { hasStamp: false, issue: null }

  let stamp
  try {
    stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'))
  } catch {
    return { hasStamp: true, issue: { name: pkg.name, reason: 'corrupt .elysia-build-stamp.json' } }
  }

  if (
    stamp === null ||
    typeof stamp !== 'object' ||
    stamp.version !== BUILD_STAMP_VERSION ||
    typeof stamp.inputDigest !== 'string' ||
    typeof stamp.outputDigest !== 'string'
  ) {
    return { hasStamp: true, issue: { name: pkg.name, reason: 'invalid build stamp schema' } }
  }

  const currentInputDigest = computeInputsDigest(pkg.dir, baseDir)
  if (currentInputDigest !== stamp.inputDigest) {
    return {
      hasStamp: true,
      issue: {
        name: pkg.name,
        reason: 'source or config content digest changed compared to build stamp',
      },
    }
  }

  const currentOutputs = computeOutputsManifest(pkg.dir)
  if (currentOutputs.digest !== stamp.outputDigest) {
    return {
      hasStamp: true,
      issue: {
        name: pkg.name,
        reason: 'dist/ artifacts incomplete or modified compared to build stamp',
      },
    }
  }

  return { hasStamp: true, issue: null }
}

function evaluatePackageBuildState(pkg, baseDir) {
  const declaredTargets = collectPackageDeclaredTargets(pkg.dir, pkg.manifest)
  for (const targetPath of declaredTargets) {
    if (!fs.existsSync(targetPath)) {
      return { name: pkg.name, reason: `missing ${formatRelPath(baseDir, targetPath)}` }
    }
    if (!fs.statSync(targetPath).isFile()) {
      return { name: pkg.name, reason: `non-file artifact ${formatRelPath(baseDir, targetPath)}` }
    }
  }

  const distOutputPaths = collectPackageDistOutputs(pkg.dir, pkg.manifest)
  if (distOutputPaths.length === 0) {
    return { name: pkg.name, reason: `missing ${DIST_DIRNAME}/ artifacts` }
  }

  for (const outputPath of distOutputPaths) {
    if (!fs.existsSync(outputPath)) {
      return { name: pkg.name, reason: `missing ${formatRelPath(baseDir, outputPath)}` }
    }
    if (!fs.statSync(outputPath).isFile()) {
      return { name: pkg.name, reason: `non-file artifact ${formatRelPath(baseDir, outputPath)}` }
    }
  }

  const stampCheck = validateBuildStampIfPresent(pkg, baseDir)
  if (!stampCheck.hasStamp) {
    return { name: pkg.name, reason: `missing ${BUILD_STAMP_FILENAME}` }
  }
  return stampCheck.issue
}

function findEnclosingRepoRoot(pkgDir) {
  let cursor = path.resolve(pkgDir)
  for (let depth = 0; depth < MAX_REPO_ASCENT_DEPTH; depth += 1) {
    if (fs.existsSync(path.join(cursor, WORKSPACE_MANIFEST_FILENAME))) {
      return cursor
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return path.dirname(path.dirname(pkgDir))
}

function resolveInstalledPackageDir(consumerDir, rootDir, depName) {
  const segments = depName.split('/')
  const consumerCandidate = path.join(consumerDir, NODE_MODULES_DIRNAME, ...segments)
  if (fs.existsSync(consumerCandidate)) return consumerCandidate
  const rootCandidate = path.join(rootDir, NODE_MODULES_DIRNAME, ...segments)
  if (fs.existsSync(rootCandidate)) return rootCandidate
  return null
}

function compareFileSnapshotArtifacts(siblingDir, installedDir) {
  const siblingManifestPath = path.join(siblingDir, MANIFEST_FILENAME)
  const installedManifestPath = path.join(installedDir, MANIFEST_FILENAME)
  if (fs.existsSync(siblingManifestPath) && fs.existsSync(installedManifestPath)) {
    if (hashFileContents(siblingManifestPath) !== hashFileContents(installedManifestPath)) {
      return `installed file: snapshot drifted from sibling ${MANIFEST_FILENAME}`
    }
  }

  const siblingOutputs = computeOutputsManifest(siblingDir)
  const installedOutputs = computeOutputsManifest(installedDir)

  for (const [relPath, expectedHash] of Object.entries(siblingOutputs.files)) {
    const installedHash = installedOutputs.files[relPath]
    if (installedHash === undefined) {
      return `installed snapshot missing ${relPath}`
    }
    if (installedHash !== expectedHash) {
      return `installed file: snapshot drifted from sibling ${relPath}`
    }
  }

  for (const installedRelPath of Object.keys(installedOutputs.files)) {
    if (!(installedRelPath in siblingOutputs.files)) {
      return `installed file: snapshot retains extra stale file ${installedRelPath}`
    }
  }

  return null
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
    const expectedParentDir = path.dirname(path.resolve(rootDir))
    if (
      !isPathInsideDir(siblingRepoRoot, expectedParentDir) ||
      path.dirname(siblingRepoRoot) !== expectedParentDir
    ) {
      if (!checkedSiblingBuild.has(ref.siblingDir)) {
        checkedSiblingBuild.set(ref.siblingDir, 'outside-parent')
        issues.push({
          name: ref.name,
          kind: 'missing-sibling',
          siblingRepoRoot,
          reason: `sibling repository escapes expected workspace parent directory (${toPosix(path.relative(rootDir, ref.siblingDir))})`,
        })
      }
      continue
    }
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

    const driftReason = compareFileSnapshotArtifacts(ref.siblingDir, realInstalled)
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
  const exitCode = result.status ?? EXIT_FAIL
  if (exitCode === EXIT_OK) {
    writeWorkspaceBuildStamps(rootDir)
  }
  return exitCode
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

function reportSiblingIssues(issues, rootDir) {
  console.error(
    `[ensure-built] FAIL: ${issues.length} cross-repository sibling dependency issue(s) detected:`,
  )
  for (const issue of issues) {
    console.error(`  - [${issue.kind}] ${issue.name}: ${issue.reason}`)
  }
  const missingRepos = sortSiblingRepoRoots(
    new Set(
      issues.filter((item) => item.kind === 'missing-sibling').map((item) => item.siblingRepoRoot),
    ),
  )
  if (missingRepos.length > 0) {
    console.error(
      `[ensure-built] Remediation: clone missing sibling repository (${missingRepos.map((dir) => path.basename(dir)).join(', ')}) alongside ${path.basename(rootDir)} or switch dependency mode ("pnpm run switch:semver").`,
    )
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
    reportSiblingIssues(siblingIssues, rootDir)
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
  const shouldWriteStamps = argv.includes(WRITE_STAMPS_FLAG)
  const rootFlagIndex = argv.indexOf(ROOT_FLAG)
  const hasRootArg = rootFlagIndex !== NOT_FOUND_INDEX && rootFlagIndex + 1 < argv.length
  const rootDir = hasRootArg ? path.resolve(argv[rootFlagIndex + 1]) : DEFAULT_REPO_ROOT
  return { rootDir, isForce, shouldBuildSiblings, shouldWriteStamps }
}

const isMainModule =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMainModule) {
  const { rootDir, isForce, shouldBuildSiblings, shouldWriteStamps } = parseCliArgs(
    process.argv.slice(CLI_ARGS_OFFSET),
  )
  if (shouldWriteStamps) {
    const count = writeWorkspaceBuildStamps(rootDir)
    console.log(`[ensure-built] Wrote ${count} package build stamp(s).`)
    process.exit(EXIT_OK)
  }
  const outcome = ensureWorkspaceBuilt({ rootDir, isForce, shouldBuildSiblings })
  process.exit(outcome.exitCode)
}
