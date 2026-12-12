#!/usr/bin/env node
/**
 * Fresh-clone and stale-dist build guard for the Elysia-AI monorepo.
 *
 * Inspects every buildable workspace package under `packages/*`, `plugins/*`, and `apps/*`.
 * When any package is missing declared `dist/` entry artifacts or has newer source/manifest
 * timestamps than its build outputs, runs `pnpm run build` automatically.
 *
 * Usage:
 *   node scripts/ensure-built.mjs
 *   node scripts/ensure-built.mjs --force
 *   node scripts/ensure-built.mjs --root <workspace-dir>
 */

import { spawnSync } from 'node:child_process'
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
const MANIFEST_FILENAME = 'package.json'
const SRC_DIRNAME = 'src'
const DIST_DIRNAME = 'dist'
const TSBUILDINFO_SUFFIX = '.tsbuildinfo'
const PACKAGE_ROOT_INPUT_FILES = [MANIFEST_FILENAME, 'index.html', 'vite.config.ts']
const MAX_REPORTED_REASONS = 5

function formatRelPath(rootDir, filePath) {
  return path.relative(rootDir, filePath).split(path.sep).join('/')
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

function discoverBuildablePackages(rootDir) {
  const packages = []
  for (const containerDir of WORKSPACE_CONTAINER_DIRS) {
    const containerPath = path.join(rootDir, containerDir)
    if (!fs.existsSync(containerPath)) continue
    for (const entry of fs.readdirSync(containerPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const pkgDir = path.join(containerPath, entry.name)
      const manifestPath = path.join(pkgDir, MANIFEST_FILENAME)
      if (!fs.existsSync(manifestPath)) continue
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      const hasBuildScript = typeof manifest.scripts?.build === 'string'
      if (!hasBuildScript) continue
      packages.push({ name: manifest.name, dir: pkgDir, manifest })
    }
  }
  return packages
}

function evaluatePackageBuildState(pkg, rootDir) {
  const outputPaths = collectPackageOutputPaths(pkg.dir, pkg.manifest)
  if (outputPaths.length === 0) {
    return { name: pkg.name, reason: `missing ${DIST_DIRNAME}/ artifacts` }
  }

  let oldestOutputMtimeMs = Number.POSITIVE_INFINITY
  for (const outputPath of outputPaths) {
    if (!fs.existsSync(outputPath)) {
      return { name: pkg.name, reason: `missing ${formatRelPath(rootDir, outputPath)}` }
    }
    const stat = fs.statSync(outputPath)
    if (!stat.isFile()) {
      return { name: pkg.name, reason: `non-file artifact ${formatRelPath(rootDir, outputPath)}` }
    }
    oldestOutputMtimeMs = Math.min(oldestOutputMtimeMs, stat.mtimeMs)
  }

  const newestInputMtimeMs = findNewestInputMtimeMs(pkg.dir)
  if (newestInputMtimeMs > oldestOutputMtimeMs) {
    return { name: pkg.name, reason: 'source or manifest newer than dist output' }
  }
  return null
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

/**
 * Ensure all buildable workspace packages have up-to-date `dist/` artifacts.
 *
 * Skips immediately when `ELYSIA_SKIP_ENSURE_BUILD=1` is set. When `isForce` is false and all
 * artifacts are up-to-date, exits silently with zero overhead.
 *
 * @param {{ rootDir?: string, isForce?: boolean, env?: NodeJS.ProcessEnv }} [options] - Execution options.
 * @returns {{ status: 'skipped' | 'up-to-date' | 'rebuilt' | 'failed', stalePackages: Array<{ name: string, reason: string }>, exitCode: number }}
 */
export function ensureWorkspaceBuilt(options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_REPO_ROOT
  const isForce = options.isForce ?? false
  const env = options.env ?? process.env

  if (env[SKIP_ENV_VAR] === SKIP_ENV_VALUE) {
    return { status: 'skipped', stalePackages: [], exitCode: EXIT_OK }
  }

  const stalePackages = isForce ? [] : findStalePackages(rootDir)
  if (!isForce && stalePackages.length === 0) {
    return { status: 'up-to-date', stalePackages: [], exitCode: EXIT_OK }
  }

  console.log(`[ensure-built] Rebuilding workspace: ${formatBuildSummary(isForce, stalePackages)}`)
  const exitCode = runWorkspaceBuild(rootDir, env)
  return {
    status: exitCode === EXIT_OK ? 'rebuilt' : 'failed',
    stalePackages,
    exitCode,
  }
}

function parseCliArgs(argv) {
  const isForce = argv.includes(FORCE_FLAG)
  const rootFlagIndex = argv.indexOf(ROOT_FLAG)
  const hasRootArg = rootFlagIndex !== NOT_FOUND_INDEX && rootFlagIndex + 1 < argv.length
  const rootDir = hasRootArg ? path.resolve(argv[rootFlagIndex + 1]) : DEFAULT_REPO_ROOT
  return { rootDir, isForce }
}

const isMainModule =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMainModule) {
  const { rootDir, isForce } = parseCliArgs(process.argv.slice(CLI_ARGS_OFFSET))
  const outcome = ensureWorkspaceBuilt({ rootDir, isForce })
  process.exit(outcome.exitCode)
}
