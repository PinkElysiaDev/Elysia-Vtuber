#!/usr/bin/env node
/**
 * Workspace package export integrity & browser bundle Node-builtin leak verifier.
 *
 * Checks:
 *   1. Every workspace library's `package.json#exports` (`import`/`types`/`default` and nested
 *      condition targets) points to an existing regular file inside its package directory.
 *   2. Every `.js` / `.mjs` asset under `packages/webui-client/dist` contains zero references to
 *      Node.js built-in modules (`node:*`, `fs`, `path`, `crypto`, etc.).
 *
 * Usage:
 *   node scripts/verify-exports.mjs
 *   node scripts/verify-exports.mjs --root <workspace-dir>
 */

import fs from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..')

const CLI_ARGS_OFFSET = 2
const NOT_FOUND_INDEX = -1
const SPECIFIER_CAPTURE_GROUP = 2
const EXIT_OK = 0
const EXIT_FAIL = 1
const ROOT_FLAG = '--root'
const FAILURE_SCOPE_EXPORTS = 'exports'
const FAILURE_SCOPE_WEBUI_CLIENT = 'webui-client'
const FAILURE_SCOPE_KERNEL_BUNDLE = 'kernel-bundle'

const PACKAGES_DIR = 'packages'
const PLUGINS_DIR = 'plugins'
const APPS_DIR = 'apps'
const WORKSPACE_CONTAINER_DIRS = [PACKAGES_DIR, PLUGINS_DIR, APPS_DIR]
const LIBRARY_CONTAINER_DIRS = new Set([PACKAGES_DIR, PLUGINS_DIR])
const MANIFEST_FILENAME = 'package.json'
const ROOT_EXPORT_KEY = '.'
const DIRECT_CONDITION_LABEL = 'default'
const KERNEL_REL_DIR = path.join(PACKAGES_DIR, 'kernel')
const KERNEL_DIST_JS = path.join('dist', 'index.js')
const KERNEL_DIST_DTS = path.join('dist', 'index.d.ts')
const BUNDLED_INTERNAL_SPECIFIERS = new Set(['cordis', 'cosmokit', '@standard-schema/spec'])
const FORBIDDEN_KERNEL_DTS_AUGMENTATIONS = new Set(['cordis', './context.ts'])
const DECLARE_MODULE_PATTERN = /\bdeclare\s+module\s+(['"])([^'"\n]+)\1/g
const WEBUI_CLIENT_REL_DIR = path.join(PACKAGES_DIR, 'webui-client')
const DIST_DIRNAME = 'dist'
const JS_EXTENSIONS = new Set(['.js', '.mjs'])

const NODE_PROTOCOL_PREFIX = 'node:'
const NODE_BUILTIN_MODULES = new Set(
  builtinModules.map((moduleName) =>
    moduleName.startsWith(NODE_PROTOCOL_PREFIX)
      ? moduleName.slice(NODE_PROTOCOL_PREFIX.length)
      : moduleName,
  ),
)

const FROM_SPECIFIER_PATTERN =
  /\b(?:import|export)\s*(?:\*\s*(?:as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\}|[A-Za-z_$][\w$]*(?:\s*,\s*(?:\*\s*as\s+[A-Za-z_$][\w$]*|\{[^}]*\}))?)\s*from\s*(['"])([^'"\n]+)\1/g
const SIDE_EFFECT_IMPORT_PATTERN = /\bimport\s*(['"])([^'"\n]+)\1/g
const DYNAMIC_IMPORT_PATTERN = /\bimport\s*\(\s*(['"`])([^'"`\n]+)\1\s*(?:,[^)]*)?\)/g
const REQUIRE_CALL_PATTERN = /(?<![.\w$])(?:__)?require\s*\(\s*(['"`])([^'"`\n]+)\1\s*\)/g
const VITE_BROWSER_EXTERNAL_PATTERN = /__vite-browser-external(?::([A-Za-z0-9_/:.-]+))?/g

const SPECIFIER_PATTERNS = [
  FROM_SPECIFIER_PATTERN,
  SIDE_EFFECT_IMPORT_PATTERN,
  DYNAMIC_IMPORT_PATTERN,
  REQUIRE_CALL_PATTERN,
]

function formatRelPath(rootDir, filePath) {
  return path.relative(rootDir, filePath).split(path.sep).join('/')
}

function isPathInsideDir(targetPath, baseDir) {
  const relative = path.relative(baseDir, targetPath)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function isNodeBuiltinSpecifier(specifier) {
  return specifier.startsWith(NODE_PROTOCOL_PREFIX) || NODE_BUILTIN_MODULES.has(specifier)
}

function discoverWorkspacePackages(rootDir) {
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
      packages.push({
        name: manifest.name,
        containerDir,
        dir: pkgDir,
        manifestPath,
        manifest,
      })
    }
  }
  return packages
}

function collectConditionTargets(subpath, value, conditionPath, collected) {
  if (typeof value === 'string') {
    collected.push({
      subpath,
      condition: conditionPath || DIRECT_CONDITION_LABEL,
      target: value,
    })
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectConditionTargets(subpath, item, conditionPath, collected)
    }
    return
  }
  if (value === null || typeof value !== 'object') return

  for (const [key, nestedValue] of Object.entries(value)) {
    const nextCondition = conditionPath ? `${conditionPath}.${key}` : key
    collectConditionTargets(subpath, nestedValue, nextCondition, collected)
  }
}

function extractExportTargets(exportsField) {
  if (typeof exportsField === 'string') {
    return [{ subpath: ROOT_EXPORT_KEY, condition: DIRECT_CONDITION_LABEL, target: exportsField }]
  }
  if (exportsField === null || typeof exportsField !== 'object' || Array.isArray(exportsField)) {
    return []
  }

  const keys = Object.keys(exportsField)
  const isSubpathMap = keys.some((key) => key.startsWith(ROOT_EXPORT_KEY))
  const targets = []
  if (!isSubpathMap) {
    collectConditionTargets(ROOT_EXPORT_KEY, exportsField, '', targets)
    return targets
  }
  for (const [subpath, entryValue] of Object.entries(exportsField)) {
    collectConditionTargets(subpath, entryValue, '', targets)
  }
  return targets
}

function verifyPackageExports(pkg, rootDir, failures) {
  const isLibrary = LIBRARY_CONTAINER_DIRS.has(pkg.containerDir)
  const exportsField = pkg.manifest.exports
  if (exportsField === undefined) {
    if (isLibrary) {
      failures.push({
        scope: FAILURE_SCOPE_EXPORTS,
        file: formatRelPath(rootDir, pkg.manifestPath),
        message: `${pkg.name} is missing an "exports" map in ${MANIFEST_FILENAME}`,
      })
    }
    return 0
  }

  const targets = extractExportTargets(exportsField)
  if (targets.length === 0) {
    failures.push({
      scope: FAILURE_SCOPE_EXPORTS,
      file: formatRelPath(rootDir, pkg.manifestPath),
      message: `${pkg.name} declares an empty or unresolvable "exports" field`,
    })
    return 0
  }

  const relManifest = formatRelPath(rootDir, pkg.manifestPath)
  for (const entry of targets) {
    const absTarget = path.resolve(pkg.dir, entry.target)
    if (!isPathInsideDir(absTarget, pkg.dir)) {
      failures.push({
        scope: FAILURE_SCOPE_EXPORTS,
        file: relManifest,
        message: `${pkg.name} export "${entry.subpath}" (${entry.condition}) escapes package root: "${entry.target}"`,
      })
      continue
    }
    if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) {
      failures.push({
        scope: FAILURE_SCOPE_EXPORTS,
        file: relManifest,
        message: `${pkg.name} export "${entry.subpath}" (${entry.condition}) target missing on disk: "${entry.target}"`,
      })
    }
  }
  return targets.length
}

function collectJsFilesRecursively(dirPath, collected = []) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      collectJsFilesRecursively(fullPath, collected)
      continue
    }
    if (entry.isFile() && JS_EXTENSIONS.has(path.extname(entry.name))) {
      collected.push(fullPath)
    }
  }
  return collected
}

function findSpecifiersInSource(source, predicate) {
  const leaks = new Set()
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[SPECIFIER_CAPTURE_GROUP]
      if (specifier !== undefined && predicate(specifier)) {
        leaks.add(specifier)
      }
    }
  }
  return Array.from(leaks)
}

function findNodeBuiltinLeaksInSource(source) {
  const leaks = new Set(findSpecifiersInSource(source, isNodeBuiltinSpecifier))
  for (const match of source.matchAll(VITE_BROWSER_EXTERNAL_PATTERN)) {
    leaks.add(match[0])
  }
  return Array.from(leaks)
}

function isBundledInternalSpecifier(specifier) {
  if (BUNDLED_INTERNAL_SPECIFIERS.has(specifier)) return true
  for (const forbidden of BUNDLED_INTERNAL_SPECIFIERS) {
    if (specifier.startsWith(`${forbidden}/`)) return true
  }
  return false
}

function verifyKernelBundledOutputs(rootDir, failures) {
  const kernelDir = path.join(rootDir, KERNEL_REL_DIR)
  if (!fs.existsSync(kernelDir)) return

  const jsPath = path.join(kernelDir, KERNEL_DIST_JS)
  if (fs.existsSync(jsPath)) {
    const jsSource = fs.readFileSync(jsPath, 'utf8')
    const relJs = formatRelPath(rootDir, jsPath)
    for (const leakedSpecifier of findSpecifiersInSource(jsSource, isBundledInternalSpecifier)) {
      failures.push({
        scope: FAILURE_SCOPE_KERNEL_BUNDLE,
        file: relJs,
        message: `Kernel bundle leaks external import "${leakedSpecifier}" (must be bundled in-package)`,
      })
    }
  }

  const dtsPath = path.join(kernelDir, KERNEL_DIST_DTS)
  if (fs.existsSync(dtsPath)) {
    const dtsSource = fs.readFileSync(dtsPath, 'utf8')
    const relDts = formatRelPath(rootDir, dtsPath)
    for (const leakedSpecifier of findSpecifiersInSource(dtsSource, isBundledInternalSpecifier)) {
      failures.push({
        scope: FAILURE_SCOPE_KERNEL_BUNDLE,
        file: relDts,
        message: `Kernel declaration file leaks external import "${leakedSpecifier}"`,
      })
    }
    for (const match of dtsSource.matchAll(DECLARE_MODULE_PATTERN)) {
      const targetModule = match[SPECIFIER_CAPTURE_GROUP]
      if (targetModule !== undefined && FORBIDDEN_KERNEL_DTS_AUGMENTATIONS.has(targetModule)) {
        failures.push({
          scope: FAILURE_SCOPE_KERNEL_BUNDLE,
          file: relDts,
          message: `Kernel declaration file retains un-inlined "declare module '${targetModule}'" block`,
        })
      }
    }
  }
}

function verifyWebuiClientBundle(rootDir, failures) {
  const clientDir = path.join(rootDir, WEBUI_CLIENT_REL_DIR)
  if (!fs.existsSync(clientDir)) return 0

  const distDir = path.join(clientDir, DIST_DIRNAME)
  if (!fs.existsSync(distDir)) {
    failures.push({
      scope: FAILURE_SCOPE_WEBUI_CLIENT,
      file: formatRelPath(rootDir, distDir),
      message: 'packages/webui-client/dist directory is missing; run workspace build first',
    })
    return 0
  }

  const jsFiles = collectJsFilesRecursively(distDir)
  if (jsFiles.length === 0) {
    failures.push({
      scope: FAILURE_SCOPE_WEBUI_CLIENT,
      file: formatRelPath(rootDir, distDir),
      message: 'packages/webui-client/dist contains no built .js/.mjs bundle files',
    })
    return 0
  }

  for (const jsFile of jsFiles) {
    const source = fs.readFileSync(jsFile, 'utf8')
    const relFile = formatRelPath(rootDir, jsFile)
    for (const leakedSpecifier of findNodeBuiltinLeaksInSource(source)) {
      failures.push({
        scope: FAILURE_SCOPE_WEBUI_CLIENT,
        file: relFile,
        message: `Browser bundle leaks Node.js built-in module "${leakedSpecifier}"`,
      })
    }
  }
  return jsFiles.length
}

/**
 * Verify all workspace package `exports` targets exist on disk and ensure the built
 * `@elysia-ai/webui-client` bundle has zero Node.js built-in module leaks.
 *
 * @param {string} [rootDir] - Absolute path to the workspace root directory.
 * @returns {{ packageCount: number, exportTargetCount: number, clientJsCount: number, failures: Array<{ scope: string, file: string, message: string }> }}
 */
export function verifyWorkspaceExports(rootDir = DEFAULT_REPO_ROOT) {
  const packages = discoverWorkspacePackages(rootDir)
  const failures = []
  let exportTargetCount = 0

  for (const pkg of packages) {
    exportTargetCount += verifyPackageExports(pkg, rootDir, failures)
  }
  verifyKernelBundledOutputs(rootDir, failures)
  const clientJsCount = verifyWebuiClientBundle(rootDir, failures)
  return {
    packageCount: packages.length,
    exportTargetCount,
    clientJsCount,
    failures,
  }
}

function parseRootArg(argv) {
  const flagIndex = argv.indexOf(ROOT_FLAG)
  if (flagIndex === NOT_FOUND_INDEX || flagIndex + 1 >= argv.length) {
    return DEFAULT_REPO_ROOT
  }
  return path.resolve(argv[flagIndex + 1])
}

function printVerificationReport(result) {
  console.log(
    `[verify:exports] Checked ${result.packageCount} package(s), ${result.exportTargetCount} export target(s), and ${result.clientJsCount} webui-client JS asset(s).`,
  )
  if (result.failures.length === 0) {
    console.log('[verify:exports] PASS: all export artifacts exist and 0 Node built-in leaks.')
    return
  }
  console.error(`[verify:exports] FAIL: ${result.failures.length} issue(s) found:`)
  for (const failure of result.failures) {
    console.error(`  [${failure.scope}] ${failure.file} - ${failure.message}`)
  }
}

const isMainModule =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMainModule) {
  const targetRoot = parseRootArg(process.argv.slice(CLI_ARGS_OFFSET))
  const result = verifyWorkspaceExports(targetRoot)
  printVerificationReport(result)
  process.exit(result.failures.length === 0 ? EXIT_OK : EXIT_FAIL)
}
