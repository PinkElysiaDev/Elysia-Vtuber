#!/usr/bin/env node
/**
 * Cross-repository `sibling-refs.json` drift checker and synchronizer.
 *
 * Compares pinned sibling repository SHAs declared in `<root>/sibling-refs.json` against either:
 * - Local sibling repository `HEAD` (`--source=local`),
 * - Remote GitHub `refs/heads/main` via `git ls-remote` (`--source=remote`), or
 * - Local sibling first with remote fallback (`--source=auto`, default).
 *
 * Exit codes:
 * - `0`: All pinned SHAs are up to date (or no `sibling-refs.json` exists in this repo)
 * - `1`: Invalid arguments or git resolution error
 * - `2`: Drift detected in `--check` mode
 *
 * Usage:
 *   node scripts/sync-sibling-refs.mjs --check [--source=auto|local|remote] [--root <dir>] [--json]
 *   node scripts/sync-sibling-refs.mjs --write [--source=auto|local|remote] [--root <dir>] [--json]
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..')

const CLI_ARGS_OFFSET = 2
const JSON_INDENT_SPACES = 2
const SIBLING_REFS_FILENAME = 'sibling-refs.json'
const DEFAULT_GITHUB_ORG = 'PinkElysiaDev'
const DEFAULT_BRANCH_REF = 'refs/heads/main'
const SHA_PATTERN = /^[0-9a-f]{40}$/

export const EXIT_OK = 0
export const EXIT_ERROR = 1
export const EXIT_DRIFT = 2

const VALID_SOURCES = new Set(['auto', 'local', 'remote'])

function runGit(args, cwd) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error) {
    throw new Error(`Failed to invoke git ${args.join(' ')}: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} exited with ${String(result.status)}: ${(result.stderr || '').trim()}`,
    )
  }
  return result.stdout.trim()
}

function resolveLocalRepoHead(parentDir, repoName) {
  const candidateDir = path.join(parentDir, repoName)
  if (!fs.existsSync(path.join(candidateDir, '.git'))) return null
  const sha = runGit(['rev-parse', 'HEAD'], candidateDir)
  return SHA_PATTERN.test(sha) ? sha : null
}

function resolveRemoteRepoHead(repoName, githubOrg, branchRef) {
  const remoteUrl = `https://github.com/${githubOrg}/${repoName}.git`
  const output = runGit(['ls-remote', remoteUrl, branchRef], DEFAULT_REPO_ROOT)
  const firstToken = output.split(/\s+/)[0] ?? ''
  if (!SHA_PATTERN.test(firstToken)) {
    throw new Error(`Unable to resolve ${branchRef} for ${remoteUrl}`)
  }
  return firstToken
}

function resolveTargetSha(repoName, rootDir, source, githubOrg, branchRef) {
  const parentDir = path.dirname(rootDir)
  if (source === 'local') {
    const localSha = resolveLocalRepoHead(parentDir, repoName)
    if (localSha === null) {
      throw new Error(`Local sibling repository "${repoName}" not found beside ${rootDir}`)
    }
    return { sha: localSha, resolvedFrom: 'local' }
  }
  if (source === 'remote') {
    return { sha: resolveRemoteRepoHead(repoName, githubOrg, branchRef), resolvedFrom: 'remote' }
  }
  const localSha = resolveLocalRepoHead(parentDir, repoName)
  if (localSha !== null) {
    return { sha: localSha, resolvedFrom: 'local' }
  }
  return { sha: resolveRemoteRepoHead(repoName, githubOrg, branchRef), resolvedFrom: 'remote' }
}

/**
 * Inspect or synchronize `sibling-refs.json` entries for a repository.
 *
 * @param {{ rootDir?: string, source?: 'auto' | 'local' | 'remote', write?: boolean, githubOrg?: string, branchRef?: string }} [options]
 * @returns {{ hasFile: boolean, filePath: string, entries: Array<{ repo: string, pinned: string, latest: string, resolvedFrom: string, isDrifted: boolean }>, driftedCount: number, wroteFile: boolean }}
 */
export function syncSiblingRefs(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? DEFAULT_REPO_ROOT)
  const source = options.source ?? 'auto'
  const shouldWrite = options.write === true
  const githubOrg = options.githubOrg ?? DEFAULT_GITHUB_ORG
  const branchRef = options.branchRef ?? DEFAULT_BRANCH_REF

  if (!VALID_SOURCES.has(source)) {
    throw new Error(`Unsupported source "${String(source)}"; expected auto, local, or remote`)
  }

  const filePath = path.join(rootDir, SIBLING_REFS_FILENAME)
  if (!fs.existsSync(filePath)) {
    return { hasFile: false, filePath, entries: [], driftedCount: 0, wroteFile: false }
  }

  const current = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  const next = {}
  const entries = []

  for (const [repoName, pinnedSha] of Object.entries(current)) {
    const resolved = resolveTargetSha(repoName, rootDir, source, githubOrg, branchRef)
    const isDrifted = pinnedSha !== resolved.sha
    next[repoName] = resolved.sha
    entries.push({
      repo: repoName,
      pinned: String(pinnedSha),
      latest: resolved.sha,
      resolvedFrom: resolved.resolvedFrom,
      isDrifted,
    })
  }

  const driftedCount = entries.filter((entry) => entry.isDrifted).length
  let wroteFile = false
  if (shouldWrite && driftedCount > 0) {
    fs.writeFileSync(filePath, `${JSON.stringify(next, null, JSON_INDENT_SPACES)}\n`, 'utf8')
    wroteFile = true
  }

  return { hasFile: true, filePath, entries, driftedCount, wroteFile }
}

function parseCliArgs(argv) {
  let rootDir = DEFAULT_REPO_ROOT
  let source = 'auto'
  let shouldWrite = false
  let shouldCheck = false
  let isJson = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check') {
      shouldCheck = true
    } else if (arg === '--write') {
      shouldWrite = true
    } else if (arg === '--json') {
      isJson = true
    } else if (arg.startsWith('--source=')) {
      source = arg.slice('--source='.length)
    } else if (arg === '--source' && i + 1 < argv.length) {
      source = argv[i + 1]
      i += 1
    } else if (arg.startsWith('--root=')) {
      rootDir = path.resolve(arg.slice('--root='.length))
    } else if (arg === '--root' && i + 1 < argv.length) {
      rootDir = path.resolve(argv[i + 1])
      i += 1
    }
  }

  return { rootDir, source, shouldWrite, shouldCheck: shouldCheck || !shouldWrite, isJson }
}

/**
 * CLI entrypoint for checking or syncing `sibling-refs.json`.
 *
 * @param {readonly string[]} [argv] - CLI arguments excluding node and script path.
 * @returns {number} Exit code (`0` = synced, `1` = error, `2` = drift detected in `--check` mode).
 */
export function runSyncSiblingRefsCli(argv = process.argv.slice(CLI_ARGS_OFFSET)) {
  const parsed = parseCliArgs(argv)
  if (!VALID_SOURCES.has(parsed.source)) {
    console.error(
      'Usage: node scripts/sync-sibling-refs.mjs [--check | --write] [--source=auto|local|remote] [--root <dir>] [--json]',
    )
    return EXIT_ERROR
  }

  let report
  try {
    report = syncSiblingRefs({
      rootDir: parsed.rootDir,
      source: parsed.source,
      write: parsed.shouldWrite,
    })
  } catch (error) {
    console.error(
      `[sync-sibling-refs] ERROR: ${error instanceof Error ? error.message : String(error)}`,
    )
    return EXIT_ERROR
  }

  if (parsed.isJson) {
    console.log(JSON.stringify(report, null, JSON_INDENT_SPACES))
  } else if (!report.hasFile) {
    console.log(`[sync-sibling-refs] No ${SIBLING_REFS_FILENAME} in ${parsed.rootDir}; skipped.`)
  } else if (report.driftedCount === 0) {
    console.log(
      `[sync-sibling-refs] PASS: all ${report.entries.length} pinned sibling ref(s) are up to date.`,
    )
  } else {
    const actionLabel = report.wroteFile ? 'UPDATED' : 'DRIFT'
    console.log(
      `[sync-sibling-refs] ${actionLabel}: ${report.driftedCount}/${report.entries.length} sibling ref(s) behind latest:`,
    )
    for (const entry of report.entries) {
      if (!entry.isDrifted) continue
      console.log(
        `  ${entry.repo}: ${entry.pinned} -> ${entry.latest} (source=${entry.resolvedFrom})`,
      )
    }
  }

  if (parsed.shouldCheck && !parsed.shouldWrite && report.driftedCount > 0) {
    return EXIT_DRIFT
  }
  return EXIT_OK
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMainModule) {
  process.exit(runSyncSiblingRefsCli())
}
