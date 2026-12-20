#!/usr/bin/env node
/**
 * Multi-repository `@elysia-ai/*` dependency mode switcher.
 *
 * Converts all `@elysia-ai/*` dependency entries across a repository's root and workspace
 * `package.json` manifests between:
 * - `--mode=link`: live OS symlinks (`link:<relative-path>`) for cross-repo sibling packages
 *   and `workspace:*` for same-repo packages (zero stale snapshots; offline `--frozen-lockfile`)
 * - `--mode=file`: local sibling `file:<relative-path>` copies across `Elysia-AI`,
 *   `Elysia-Plugins`, and `Elysia-Vtuber`
 * - `--mode=semver`: registry semver ranges (default `^0.1.0`) for npm publishing
 *
 * Options:
 * - `--sync-lockfile`: invoke `pnpm install --lockfile-only --no-frozen-lockfile` after applying
 *   changes (skipped in `--dry-run` / `--check` mode)
 *
 * Exit codes:
 * - `0`: Success (or `--check` found zero drift)
 * - `1`: Invalid CLI arguments or runtime error
 * - `2`: `--check` detected dependency mode drift
 *
 * Usage:
 *   node scripts/switch-dep-mode.mjs --mode=link [--root <repo-dir>] [--dry-run] [--check] [--sync-lockfile]
 *   node scripts/switch-dep-mode.mjs --mode=file [--root <repo-dir>] [--dry-run] [--check] [--sync-lockfile]
 *   node scripts/switch-dep-mode.mjs --mode=semver [--version ^0.1.0] [--root <repo-dir>] [--dry-run] [--check] [--sync-lockfile]
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..')

const CLI_ARGS_OFFSET = 2
const JSON_INDENT_SPACES = 2
const MAX_REPO_ASCENT_DEPTH = 6

export const EXIT_OK = 0
export const EXIT_ERROR = 1
export const EXIT_DRIFT = 2

export const MODE_LINK = 'link'
export const MODE_FILE = 'file'
export const MODE_SEMVER = 'semver'

const VALID_MODES = new Set([MODE_LINK, MODE_FILE, MODE_SEMVER])
const DEFAULT_SEMVER_RANGE = '^0.1.0'
const FILE_PROTOCOL_PREFIX = 'file:'
const LINK_PROTOCOL_PREFIX = 'link:'
const WORKSPACE_PROTOCOL_SPEC = 'workspace:*'
const MANIFEST_FILENAME = 'package.json'
const WORKSPACE_MANIFEST_FILENAME = 'pnpm-workspace.yaml'
const WORKSPACE_CONTAINERS = ['packages', 'plugins', 'apps']
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
]

const CORE_REPO_DIR = 'Elysia-AI'
const PLUGINS_REPO_DIR = 'Elysia-Plugins'
const VTUBER_REPO_DIR = 'Elysia-Vtuber'
const KNOWN_REPO_DIR_NAMES = new Set([CORE_REPO_DIR, PLUGINS_REPO_DIR, VTUBER_REPO_DIR])

const WINDOWS_PLATFORM = 'win32'
const DEFAULT_WINDOWS_SHELL = 'cmd.exe'
const WINDOWS_SHELL_FLAGS = ['/d', '/s', '/c']
const POSIX_PNPM_BIN = 'pnpm'

function buildLockfileSyncArgs(mode) {
  const args = ['install', '--lockfile-only', '--no-frozen-lockfile']
  if (mode === MODE_LINK || mode === MODE_FILE) {
    args.push('--offline')
  }
  return args
}

/**
 * Authoritative package-to-(repo, relativeDir) registry across the 3-repository ecosystem.
 */
export const PACKAGE_LOCATIONS = new Map([
  // Core Framework (Elysia-AI)
  ['@elysia-ai/kernel', { repo: CORE_REPO_DIR, relDir: 'packages/kernel' }],
  ['@elysia-ai/database', { repo: CORE_REPO_DIR, relDir: 'packages/database' }],
  ['@elysia-ai/protocol', { repo: CORE_REPO_DIR, relDir: 'packages/protocol' }],
  ['@elysia-ai/runtime', { repo: CORE_REPO_DIR, relDir: 'packages/runtime' }],
  ['@elysia-ai/agent', { repo: CORE_REPO_DIR, relDir: 'packages/agent' }],
  ['@elysia-ai/bot-agent', { repo: CORE_REPO_DIR, relDir: 'packages/bot-agent' }],
  ['@elysia-ai/webui', { repo: CORE_REPO_DIR, relDir: 'packages/webui' }],
  ['@elysia-ai/webui-client', { repo: CORE_REPO_DIR, relDir: 'packages/webui-client' }],
  ['@elysia-ai/maheshvara', { repo: CORE_REPO_DIR, relDir: 'packages/maheshvara' }],
  ['@elysia-ai/protocol-openai', { repo: CORE_REPO_DIR, relDir: 'packages/protocol-openai' }],
  ['@elysia-ai/protocol-responses', { repo: CORE_REPO_DIR, relDir: 'packages/protocol-responses' }],
  ['@elysia-ai/protocol-anthropic', { repo: CORE_REPO_DIR, relDir: 'packages/protocol-anthropic' }],
  ['@elysia-ai/protocol-gemini', { repo: CORE_REPO_DIR, relDir: 'packages/protocol-gemini' }],
  ['@elysia-ai/protocol-custom', { repo: CORE_REPO_DIR, relDir: 'packages/protocol-custom' }],
  ['@elysia-ai/test-utils', { repo: CORE_REPO_DIR, relDir: 'packages/_test-utils' }],
  ['@elysia-ai/plugin-llm', { repo: CORE_REPO_DIR, relDir: 'plugins/plugin-llm' }],
  ['@elysia-ai/plugin-webui', { repo: CORE_REPO_DIR, relDir: 'plugins/plugin-webui' }],
  ['@elysia-ai/plugin-database', { repo: CORE_REPO_DIR, relDir: 'plugins/plugin-database' }],
  ['@elysia-ai/plugin-runtime', { repo: CORE_REPO_DIR, relDir: 'plugins/plugin-runtime' }],
  ['@elysia-ai/plugin-agent', { repo: CORE_REPO_DIR, relDir: 'plugins/plugin-agent' }],
  ['@elysia-ai/plugin-bot-agent', { repo: CORE_REPO_DIR, relDir: 'plugins/plugin-bot-agent' }],
  ['@elysia-ai/cli', { repo: CORE_REPO_DIR, relDir: 'apps/cli' }],
  // Official General Plugins (Elysia-Plugins)
  ['@elysia-ai/plugin-memory', { repo: PLUGINS_REPO_DIR, relDir: 'plugins/plugin-memory' }],
  ['@elysia-ai/plugin-mcp', { repo: PLUGINS_REPO_DIR, relDir: 'plugins/plugin-mcp' }],
  ['@elysia-ai/plugin-tts', { repo: PLUGINS_REPO_DIR, relDir: 'plugins/plugin-tts' }],
  ['@elysia-ai/plugin-tools-core', { repo: PLUGINS_REPO_DIR, relDir: 'plugins/tools-core' }],
  [
    '@elysia-ai/plugin-adapter-onebot',
    { repo: PLUGINS_REPO_DIR, relDir: 'plugins/adapter-onebot' },
  ],
  [
    '@elysia-ai/plugin-adapter-telegram',
    { repo: PLUGINS_REPO_DIR, relDir: 'plugins/adapter-telegram' },
  ],
  [
    '@elysia-ai/plugin-adapter-discord',
    { repo: PLUGINS_REPO_DIR, relDir: 'plugins/adapter-discord' },
  ],
  ['@elysia-ai/plugin-adapter-lark', { repo: PLUGINS_REPO_DIR, relDir: 'plugins/adapter-lark' }],
  [
    '@elysia-ai/plugin-adapter-satori',
    { repo: PLUGINS_REPO_DIR, relDir: 'plugins/adapter-satori' },
  ],
  ['@elysia-ai/starter', { repo: PLUGINS_REPO_DIR, relDir: 'apps/starter' }],
  // Official VTuber Suite (Elysia-Vtuber)
  ['@elysia-ai/plugin-audio', { repo: VTUBER_REPO_DIR, relDir: 'plugins/plugin-audio' }],
  [
    '@elysia-ai/plugin-adapter-bililive',
    { repo: VTUBER_REPO_DIR, relDir: 'plugins/adapter-bililive' },
  ],
  ['@elysia-ai/plugin-live2d', { repo: VTUBER_REPO_DIR, relDir: 'plugins/plugin-live2d' }],
  ['@elysia-ai/plugin-jukebox', { repo: VTUBER_REPO_DIR, relDir: 'plugins/plugin-jukebox' }],
  [
    '@elysia-ai/plugin-live-studio',
    { repo: VTUBER_REPO_DIR, relDir: 'plugins/plugin-live-studio' },
  ],
])

function toPosixPath(rawPath) {
  return rawPath.split(path.sep).join('/')
}

function formatRelativeSpecifier(prefix, fromDir, toDir) {
  const rel = toPosixPath(path.relative(fromDir, toDir))
  return `${prefix}${rel.startsWith('.') ? rel : `./${rel}`}`
}

function findEnclosingRepoRoot(startDir) {
  let cursor = path.resolve(startDir)
  for (let depth = 0; depth < MAX_REPO_ASCENT_DEPTH; depth += 1) {
    if (
      fs.existsSync(path.join(cursor, WORKSPACE_MANIFEST_FILENAME)) ||
      KNOWN_REPO_DIR_NAMES.has(path.basename(cursor))
    ) {
      return cursor
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return path.resolve(startDir)
}

function collectManifestPaths(rootDir) {
  const paths = []
  const rootManifest = path.join(rootDir, MANIFEST_FILENAME)
  if (fs.existsSync(rootManifest)) {
    paths.push(rootManifest)
  }
  for (const container of WORKSPACE_CONTAINERS) {
    const containerDir = path.join(rootDir, container)
    if (!fs.existsSync(containerDir)) continue
    for (const entry of fs.readdirSync(containerDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const candidate = path.join(containerDir, entry.name, MANIFEST_FILENAME)
      if (fs.existsSync(candidate)) {
        paths.push(candidate)
      }
    }
  }
  return paths
}

function discoverLocalPackageDirs(repoRoot, manifestPaths) {
  const localByName = new Map()
  for (const manifestPath of manifestPaths) {
    if (path.dirname(manifestPath) === repoRoot) continue
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    if (typeof manifest.name === 'string' && manifest.name.length > 0) {
      localByName.set(manifest.name, path.dirname(manifestPath))
    }
  }
  return localByName
}

function resolveTargetSpecifier(
  depName,
  field,
  manifestDir,
  repoRoot,
  localByName,
  mode,
  semverRange,
) {
  // Optional peerDependencies (such as @elysia-ai/webui -> @elysia-ai/webui-client) keep wildcard ranges.
  if (field === 'peerDependencies') {
    return mode === MODE_SEMVER ? semverRange : null
  }
  if (mode === MODE_SEMVER) {
    return semverRange
  }
  const localTargetDir = localByName.get(depName)
  if (localTargetDir !== undefined) {
    if (mode === MODE_LINK || manifestDir === repoRoot) {
      return WORKSPACE_PROTOCOL_SPEC
    }
    return formatRelativeSpecifier(FILE_PROTOCOL_PREFIX, manifestDir, localTargetDir)
  }
  const externalLocation = PACKAGE_LOCATIONS.get(depName)
  if (externalLocation === undefined) return null
  const parentOfRepos = path.dirname(repoRoot)
  const targetAbsDir = path.join(parentOfRepos, externalLocation.repo, externalLocation.relDir)
  const protocolPrefix = mode === MODE_LINK ? LINK_PROTOCOL_PREFIX : FILE_PROTOCOL_PREFIX
  return formatRelativeSpecifier(protocolPrefix, manifestDir, targetAbsDir)
}

/**
 * Switch `@elysia-ai/*` dependency specifiers in a repository between `link`, `file`, and `semver` modes.
 *
 * Correctly resolves enclosing repository roots even when `rootDir` points to a workspace subdirectory.
 *
 * @param {{ rootDir?: string, mode: 'link' | 'file' | 'semver', semverRange?: string, dryRun?: boolean }} options
 * @returns {{ changedFiles: string[], changes: Array<{ file: string, field: string, dep: string, from: string, to: string }> }}
 */
export function switchDependencyMode(options) {
  const rootDir = path.resolve(options.rootDir ?? DEFAULT_REPO_ROOT)
  const repoRoot = findEnclosingRepoRoot(rootDir)
  const mode = options.mode
  const semverRange = options.semverRange ?? DEFAULT_SEMVER_RANGE
  const dryRun = options.dryRun === true

  if (!VALID_MODES.has(mode)) {
    throw new Error(
      `Unsupported mode "${String(mode)}"; expected "${MODE_LINK}", "${MODE_FILE}", or "${MODE_SEMVER}"`,
    )
  }

  const manifestPaths = collectManifestPaths(rootDir)
  const repoManifestPaths = repoRoot === rootDir ? manifestPaths : collectManifestPaths(repoRoot)
  const localByName = discoverLocalPackageDirs(repoRoot, repoManifestPaths)
  const changedFiles = []
  const changes = []
  const pendingWrites = []

  for (const manifestPath of manifestPaths) {
    const raw = fs.readFileSync(manifestPath, 'utf8')
    const manifest = JSON.parse(raw)
    const manifestDir = path.dirname(manifestPath)
    const relManifest = toPosixPath(path.relative(rootDir, manifestPath))
    let isModified = false

    for (const field of DEPENDENCY_FIELDS) {
      const deps = manifest[field]
      if (!deps || typeof deps !== 'object') continue
      for (const [depName, currentSpec] of Object.entries(deps)) {
        if (!PACKAGE_LOCATIONS.has(depName)) continue
        const nextSpec = resolveTargetSpecifier(
          depName,
          field,
          manifestDir,
          repoRoot,
          localByName,
          mode,
          semverRange,
        )
        if (nextSpec === null || nextSpec === currentSpec) continue
        deps[depName] = nextSpec
        isModified = true
        changes.push({
          file: relManifest,
          field,
          dep: depName,
          from: String(currentSpec),
          to: nextSpec,
        })
      }
    }

    if (isModified) {
      changedFiles.push(relManifest)
      pendingWrites.push({
        manifestPath,
        originalContent: raw,
        nextContent: `${JSON.stringify(manifest, null, JSON_INDENT_SPACES)}\n`,
      })
    }
  }

  if (!dryRun && pendingWrites.length > 0) {
    const written = []
    try {
      for (const entry of pendingWrites) {
        fs.writeFileSync(entry.manifestPath, entry.nextContent, 'utf8')
        written.push(entry)
      }
    } catch (error) {
      for (const entry of written.reverse()) {
        try {
          fs.writeFileSync(entry.manifestPath, entry.originalContent, 'utf8')
        } catch {
          // Best-effort rollback of remaining manifests.
        }
      }
      throw error
    }
  }

  return { changedFiles, changes, snapshots: pendingWrites }
}

function rollbackManifestSnapshots(snapshots) {
  for (const entry of [...snapshots].reverse()) {
    try {
      fs.writeFileSync(entry.manifestPath, entry.originalContent, 'utf8')
    } catch {
      // Best-effort rollback on lockfile sync failure.
    }
  }
}

function runLockfileSync(repoRoot, mode) {
  const args = buildLockfileSyncArgs(mode)
  const isWindows = process.platform === WINDOWS_PLATFORM
  const result = isWindows
    ? spawnSync(
        process.env.ComSpec ?? DEFAULT_WINDOWS_SHELL,
        [...WINDOWS_SHELL_FLAGS, `pnpm.cmd ${args.join(' ')}`],
        { cwd: repoRoot, env: process.env, stdio: 'inherit' },
      )
    : spawnSync(POSIX_PNPM_BIN, args, {
        cwd: repoRoot,
        env: process.env,
        stdio: 'inherit',
      })
  if (result.error) {
    console.error(`[switch-dep-mode] Failed to sync lockfile: ${result.error.message}`)
    return EXIT_ERROR
  }
  return result.status ?? EXIT_ERROR
}

function parseCliArgs(argv) {
  let rootDir = DEFAULT_REPO_ROOT
  let mode = null
  let semverRange = DEFAULT_SEMVER_RANGE
  let dryRun = false
  let checkOnly = false
  let shouldSyncLockfile = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--mode=')) {
      mode = arg.slice('--mode='.length)
    } else if (arg === '--mode' && i + 1 < argv.length) {
      mode = argv[i + 1]
      i += 1
    } else if (arg.startsWith('--root=')) {
      rootDir = path.resolve(arg.slice('--root='.length))
    } else if (arg === '--root' && i + 1 < argv.length) {
      rootDir = path.resolve(argv[i + 1])
      i += 1
    } else if (arg.startsWith('--version=')) {
      semverRange = arg.slice('--version='.length)
    } else if (arg === '--version' && i + 1 < argv.length) {
      semverRange = argv[i + 1]
      i += 1
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--check') {
      checkOnly = true
      dryRun = true
    } else if (arg === '--sync-lockfile') {
      shouldSyncLockfile = true
    }
  }

  return { rootDir, mode, semverRange, dryRun, checkOnly, shouldSyncLockfile }
}

/**
 * CLI entrypoint for switching or auditing `@elysia-ai/*` dependency specifiers.
 *
 * @param {readonly string[]} [argv] - CLI arguments excluding node and script path.
 * @returns {number} Exit code (`0` = ok, `1` = usage/runtime error, `2` = drift detected in `--check`).
 */
export function runSwitchDepModeCli(argv = process.argv.slice(CLI_ARGS_OFFSET)) {
  const parsed = parseCliArgs(argv)
  if (!VALID_MODES.has(parsed.mode)) {
    console.error(
      'Usage: node scripts/switch-dep-mode.mjs --mode=link|file|semver [--version ^0.1.0] [--root <dir>] [--dry-run] [--check] [--sync-lockfile]',
    )
    return EXIT_ERROR
  }

  const result = switchDependencyMode({
    rootDir: parsed.rootDir,
    mode: parsed.mode,
    semverRange: parsed.semverRange,
    dryRun: parsed.dryRun,
  })

  if (result.changes.length === 0) {
    console.log(`[switch-dep-mode] All manifests already match mode "${parsed.mode}".`)
    if (!parsed.dryRun && !parsed.checkOnly && parsed.shouldSyncLockfile) {
      const repoRoot = findEnclosingRepoRoot(parsed.rootDir)
      console.log(`[switch-dep-mode] Refreshing pnpm-lock.yaml in ${repoRoot}...`)
      return runLockfileSync(repoRoot, parsed.mode)
    }
    return EXIT_OK
  }

  const prefix = parsed.dryRun ? '[switch-dep-mode:dry-run]' : '[switch-dep-mode]'
  console.log(
    `${prefix} ${result.changes.length} dependency entry(ies) across ${result.changedFiles.length} file(s) -> mode "${parsed.mode}":`,
  )
  for (const change of result.changes) {
    console.log(`  ${change.file} (${change.field}) ${change.dep}: ${change.from} -> ${change.to}`)
  }

  if (parsed.checkOnly) {
    return EXIT_DRIFT
  }

  if (!parsed.dryRun) {
    if (parsed.shouldSyncLockfile) {
      const repoRoot = findEnclosingRepoRoot(parsed.rootDir)
      console.log(`[switch-dep-mode] Refreshing pnpm-lock.yaml in ${repoRoot}...`)
      const syncExit = runLockfileSync(repoRoot, parsed.mode)
      if (syncExit !== EXIT_OK) {
        console.error('[switch-dep-mode] Lockfile sync failed; rolling back manifest changes.')
        rollbackManifestSnapshots(result.snapshots)
      }
      return syncExit
    }
    if (parsed.mode === MODE_SEMVER) {
      console.warn(
        '[switch-dep-mode] Reminder: manifests switched to semver; run "pnpm install --lockfile-only --no-frozen-lockfile" (or pass --sync-lockfile) to refresh pnpm-lock.yaml.',
      )
    }
  }

  return EXIT_OK
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMainModule) {
  process.exit(runSwitchDepModeCli())
}
