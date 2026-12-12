#!/usr/bin/env node
/**
 * Out-of-tree C++20 native build, CTest, and protocol E2E verification runner.
 *
 * Builds `native/` into a unique temporary directory under `os.tmpdir()`, runs the CTest unit
 * suite (`elysia_audio_unit_tests`), executes the compiled `elysia-audio-executor` daemon binary
 * against its Node.js WebSocket JSON-RPC protocol E2E suite, and removes the temporary build
 * directory in `finally` so zero build artifacts remain in the repository.
 *
 * Usage:
 *   node scripts/test-native.mjs
 *   node scripts/test-native.mjs --root <workspace-dir>
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..')

const CLI_ARGS_OFFSET = 2
const NOT_FOUND_INDEX = -1
const EXIT_OK = 0
const EXIT_FAIL = 1
const ROOT_FLAG = '--root'

const WINDOWS_PLATFORM = 'win32'
const CMAKE_ENV_VAR = 'CMAKE_BIN'
const CTEST_ENV_VAR = 'CTEST_BIN'
const CMAKE_PARALLEL_ENV_VAR = 'CMAKE_BUILD_PARALLEL_LEVEL'
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/
const WINDOWS_EXE_SUFFIX = '.exe'
const CMAKE_BASE_NAME = 'cmake'
const CTEST_BASE_NAME = 'ctest'
const WINDOWS_CMAKE_FALLBACKS = [
  'D:\\DevTools\\CMake\\bin\\cmake.exe',
  'C:\\Program Files\\CMake\\bin\\cmake.exe',
]
const WINDOWS_CTEST_FALLBACKS = [
  'D:\\DevTools\\CMake\\bin\\ctest.exe',
  'C:\\Program Files\\CMake\\bin\\ctest.exe',
]

const TEMP_BUILD_PREFIX = 'elysia-native-build-'
const NATIVE_DIRNAME = 'native'
const BUILD_CONFIG = 'Release'
const VERSION_FLAG = '--version'
const RM_MAX_RETRIES = 5
const RM_RETRY_DELAY_MS = 100

const EXECUTOR_SUITES = [
  {
    name: 'audio-executor',
    subdir: 'audio-executor',
    binaryBaseName: 'elysia-audio-executor',
    e2eScriptRelPath: path.join('native', 'audio-executor', 'tests', 'protocol.e2e.mjs'),
  },
]

function formatExecutableName(baseName, isWindows) {
  return isWindows ? `${baseName}${WINDOWS_EXE_SUFFIX}` : baseName
}

function canExecuteBinary(binaryPath) {
  const probe = spawnSync(binaryPath, [VERSION_FLAG], { stdio: 'ignore' })
  return !probe.error && probe.status === EXIT_OK
}

function findExecutableCandidate(explicitValue, envVarName, candidates) {
  if (explicitValue !== undefined && explicitValue.trim().length > 0) {
    const trimmed = explicitValue.trim()
    if (!canExecuteBinary(trimmed)) {
      throw new Error(`${envVarName} is set to "${trimmed}", but it is not executable`)
    }
    return trimmed
  }

  for (const candidate of candidates) {
    if (canExecuteBinary(candidate)) return candidate
  }
  return null
}

/**
 * Resolve executable `cmake` and `ctest` binaries from environment overrides, `PATH`,
 * or known Windows installation locations.
 *
 * @param {NodeJS.ProcessEnv} [env] - Environment map to inspect for `CMAKE_BIN` / `CTEST_BIN`.
 * @returns {{ cmakeBin: string, ctestBin: string }} Resolved executable paths.
 */
export function resolveCmakeToolchain(env = process.env) {
  const isWindows = process.platform === WINDOWS_PLATFORM
  const cmakeName = formatExecutableName(CMAKE_BASE_NAME, isWindows)
  const ctestName = formatExecutableName(CTEST_BASE_NAME, isWindows)

  const cmakeCandidates = [cmakeName, ...(isWindows ? WINDOWS_CMAKE_FALLBACKS : [])]
  const cmakeBin = findExecutableCandidate(env[CMAKE_ENV_VAR], CMAKE_ENV_VAR, cmakeCandidates)
  if (cmakeBin === null) {
    throw new Error(
      `Unable to locate ${cmakeName} in PATH or default locations. Install CMake >= 3.20 or set ${CMAKE_ENV_VAR}.`,
    )
  }

  const siblingCtest = path.isAbsolute(cmakeBin)
    ? [path.join(path.dirname(cmakeBin), ctestName)]
    : []
  const ctestCandidates = [
    ...siblingCtest,
    ctestName,
    ...(isWindows ? WINDOWS_CTEST_FALLBACKS : []),
  ]
  const ctestBin = findExecutableCandidate(env[CTEST_ENV_VAR], CTEST_ENV_VAR, ctestCandidates)
  if (ctestBin === null) {
    throw new Error(
      `Unable to locate ${ctestName} alongside ${cmakeBin} or in PATH. Set ${CTEST_ENV_VAR} explicitly.`,
    )
  }

  return { cmakeBin, ctestBin }
}

function resolveCompiledBinaryPath(buildDir, subdir, binaryBaseName) {
  const isWindows = process.platform === WINDOWS_PLATFORM
  const executableName = formatExecutableName(binaryBaseName, isWindows)
  const candidates = [
    path.join(buildDir, subdir, BUILD_CONFIG, executableName),
    path.join(buildDir, subdir, executableName),
    path.join(buildDir, BUILD_CONFIG, executableName),
    path.join(buildDir, executableName),
  ]

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate
    }
  }
  throw new Error(
    `Compiled native binary "${executableName}" not found in "${buildDir}" (checked: ${candidates.join(', ')})`,
  )
}

function runCommandStep(stepLabel, executable, args, cwd) {
  console.log(`[test:native] ${stepLabel}`)
  const result = spawnSync(executable, args, { cwd, stdio: 'inherit' })
  if (result.error) {
    throw new Error(`${stepLabel} failed to launch "${executable}": ${result.error.message}`)
  }
  if (result.status !== EXIT_OK) {
    throw new Error(`${stepLabel} exited with status ${String(result.status ?? EXIT_FAIL)}`)
  }
}

function buildCmakeParallelArgs(env) {
  const rawLevel = env[CMAKE_PARALLEL_ENV_VAR]?.trim() ?? ''
  if (POSITIVE_INT_PATTERN.test(rawLevel)) {
    return ['--parallel', rawLevel]
  }
  return ['--parallel']
}

function executeNativePipeline(rootDir, buildDir, toolchain, env) {
  const nativeSourceDir = path.join(rootDir, NATIVE_DIRNAME)
  runCommandStep(
    'Configuring native CMake project (Release + CTest)',
    toolchain.cmakeBin,
    [
      '-S',
      nativeSourceDir,
      '-B',
      buildDir,
      `-DCMAKE_BUILD_TYPE=${BUILD_CONFIG}`,
      '-DELYSIA_BUILD_NATIVE_TESTS=ON',
    ],
    rootDir,
  )

  runCommandStep(
    'Building native C++20 executors and unit tests (Release)',
    toolchain.cmakeBin,
    ['--build', buildDir, '--config', BUILD_CONFIG, ...buildCmakeParallelArgs(env)],
    rootDir,
  )

  runCommandStep(
    'Running CTest native C++ unit suites',
    toolchain.ctestBin,
    ['--test-dir', buildDir, '-C', BUILD_CONFIG, '--output-on-failure'],
    rootDir,
  )

  for (const suite of EXECUTOR_SUITES) {
    const binaryPath = resolveCompiledBinaryPath(buildDir, suite.subdir, suite.binaryBaseName)
    const e2eScriptPath = path.join(rootDir, suite.e2eScriptRelPath)
    runCommandStep(
      `Running ${suite.name} WebSocket JSON-RPC protocol E2E`,
      process.execPath,
      [e2eScriptPath, binaryPath],
      rootDir,
    )
  }
}

/**
 * Build the native C++20 executors in an isolated temporary directory, execute all CTest
 * unit suites, verify both compiled daemons against their protocol E2E suites, and clean up.
 *
 * @param {{ rootDir?: string, env?: NodeJS.ProcessEnv }} [options] - Runner options.
 * @returns {{ cmakeBin: string, ctestBin: string }} Toolchain paths used for the completed run.
 */
export function runNativeTestSuite(options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_REPO_ROOT
  const env = options.env ?? process.env
  const toolchain = resolveCmakeToolchain(env)
  const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_BUILD_PREFIX))

  try {
    executeNativePipeline(rootDir, buildDir, toolchain, env)
    console.log('[test:native] PASS: native audio build, CTest suite, and protocol E2E passed.')
    return toolchain
  } finally {
    fs.rmSync(buildDir, {
      recursive: true,
      force: true,
      maxRetries: RM_MAX_RETRIES,
      retryDelay: RM_RETRY_DELAY_MS,
    })
  }
}

function parseRootArg(argv) {
  const flagIndex = argv.indexOf(ROOT_FLAG)
  if (flagIndex === NOT_FOUND_INDEX || flagIndex + 1 >= argv.length) {
    return DEFAULT_REPO_ROOT
  }
  return path.resolve(argv[flagIndex + 1])
}

const isMainModule =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMainModule) {
  try {
    const rootDir = parseRootArg(process.argv.slice(CLI_ARGS_OFFSET))
    runNativeTestSuite({ rootDir })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[test:native] FAIL: ${message}`)
    process.exit(EXIT_FAIL)
  }
}
