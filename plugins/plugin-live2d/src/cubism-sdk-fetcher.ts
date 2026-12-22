/**
 * Backend auto-fetch, content integrity validation, in-flight deduplication,
 * and atomic disk persistence for `live2dcubismcore.min.js`.
 */

import { randomBytes } from 'node:crypto'
import { lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  CUBISM_CORE_JS_FILENAME,
  DEFAULT_CUBISM_SDK_DOWNLOAD_TIMEOUT_MS,
  formatLive2dErrorMessage,
} from './config.ts'
import { readConfinedFileBounded } from './model-validator.ts'
import { MAX_CUBISM_CORE_JS_BYTES } from './webgl-hub.ts'

const MIN_CUBISM_CORE_JS_BYTES = 16
const CUBISM_CORE_GLOBAL_MARKER = 'Live2DCubismCore'
const TEMP_FILE_RANDOM_BYTES = 8
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false })
const CONTENT_LENGTH_HEADER = 'content-length'
const ENOENT_ERROR_CODE = 'ENOENT'
const HTTP_METHOD_GET = 'GET'
const FALLBACK_STATUS_TEXT = 'error'
const SDK_DIR_NOT_REAL_ERROR = 'Cubism Core SDK directory must be a real non-symlink directory'
const SDK_TARGET_NOT_FILE_ERROR = 'Existing Cubism Core SDK target is not a regular file'
const DOWNLOADED_SCRIPT_INVALID_ERROR =
  'Downloaded Cubism Core payload failed script integrity validation'
const PERSISTED_SCRIPT_INVALID_ERROR =
  'Persisted live2dcubismcore.min.js failed post-write confinement verification'
const LOCAL_SCRIPT_INVALID_ERROR = 'Local live2dcubismcore.min.js failed script validation'

/** Injectable Fetch implementation for deterministic tests or custom network policies. */
export type Live2dSdkFetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>

/** Provenance reported by {@link ensureCubismCoreSdk}. */
export type CubismSdkSource = 'cache' | 'downloaded' | 'none'

/** Outcome returned by {@link ensureCubismCoreSdk} (never throws on network/FS/validation failures). */
export interface CubismSdkEnsureResult {
  readonly isAvailable: boolean
  readonly source: CubismSdkSource
  readonly filePath: string
  readonly byteLength: number
  readonly failureReason?: string
}

/** Input options accepted by {@link ensureCubismCoreSdk}. */
export interface EnsureCubismCoreSdkOptions {
  /** Target local directory caching `live2dcubismcore.min.js`. */
  readonly sdkDir: string
  /** Remote HTTP(S) URL supplying `live2dcubismcore.min.js`. */
  readonly url: string
  /** Whether to fetch from `url` when the local cache is absent or invalid. */
  readonly autoDownloadSdk: boolean
  /** Download timeout budget in milliseconds. */
  readonly timeoutMs?: number
  /** Optional custom Fetch implementation (defaults to `globalThis.fetch`). */
  readonly fetchFn?: Live2dSdkFetchFn
  /** Optional external abort signal (for example service shutdown). */
  readonly signal?: AbortSignal
}

const inFlightDownloads = new Map<string, Promise<CubismSdkEnsureResult>>()

/**
 * Verify that raw bytes look like a bounded, non-HTML Cubism Core JavaScript runtime.
 *
 * @param bytes - Raw file or HTTP response bytes.
 * @returns `true` when size bounds pass, content is not HTML/XML, and `Live2DCubismCore` appears.
 */
export function isValidCubismCoreScript(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MIN_CUBISM_CORE_JS_BYTES || bytes.byteLength > MAX_CUBISM_CORE_JS_BYTES) {
    return false
  }
  const text = UTF8_DECODER.decode(bytes)
  const trimmed = text.trimStart()
  if (trimmed.startsWith('<')) return false
  return text.includes(CUBISM_CORE_GLOBAL_MARKER)
}

function buildUnavailableResult(filePath: string, failureReason?: string): CubismSdkEnsureResult {
  return failureReason === undefined
    ? { isAvailable: false, source: 'none', filePath, byteLength: 0 }
    : { isAvailable: false, source: 'none', filePath, byteLength: 0, failureReason }
}

function buildFetchSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return externalSignal === undefined
    ? timeoutSignal
    : AbortSignal.any([timeoutSignal, externalSignal])
}

type CachedSdkProbe =
  | { readonly isValid: true; readonly byteLength: number }
  | { readonly isValid: false; readonly isPresent: boolean }

async function probeCachedCubismCore(sdkDir: string): Promise<CachedSdkProbe> {
  const probe = await readConfinedFileBounded(
    sdkDir,
    CUBISM_CORE_JS_FILENAME,
    MAX_CUBISM_CORE_JS_BYTES,
  )
  if (probe.isOk && isValidCubismCoreScript(probe.bytes)) {
    return { isValid: true, byteLength: probe.bytes.byteLength }
  }
  return { isValid: false, isPresent: probe.isOk }
}

function createBodySizeLimitError(maxBytes: number): Error {
  return new Error(`Cubism Core response body exceeds ${String(maxBytes)} bytes`)
}

function assertDeclaredContentLength(response: Response, maxBytes: number): void {
  const contentLengthHeader = response.headers.get(CONTENT_LENGTH_HEADER)
  if (contentLengthHeader === null) return
  const declaredLength = Number(contentLengthHeader)
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error(`Cubism Core response Content-Length exceeds ${String(maxBytes)} bytes`)
  }
}

async function readResponseBodyBounded(response: Response, maxBytes: number): Promise<Buffer> {
  assertDeclaredContentLength(response, maxBytes)

  const body = response.body
  if (body === null) {
    const fallbackBytes = Buffer.from(await response.arrayBuffer())
    if (fallbackBytes.byteLength > maxBytes) {
      throw createBodySizeLimitError(maxBytes)
    }
    return fallbackBytes
  }

  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      const { done: isDone, value: chunk } = await reader.read()
      if (isDone) break
      if (chunk === undefined || chunk.byteLength === 0) continue
      totalBytes += chunk.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw createBodySizeLimitError(maxBytes)
      }
      chunks.push(chunk)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, totalBytes)
}

async function assertSafeSdkDirectoryAndTarget(sdkDir: string, targetPath: string): Promise<void> {
  await mkdir(sdkDir, { recursive: true })
  const dirStat = await lstat(sdkDir)
  if (!dirStat.isDirectory()) {
    throw new Error(SDK_DIR_NOT_REAL_ERROR)
  }
  try {
    const targetStat = await lstat(targetPath)
    if (!targetStat.isFile()) {
      throw new Error(SDK_TARGET_NOT_FILE_ERROR)
    }
  } catch (error: unknown) {
    const errorCode = (error as { readonly code?: unknown } | null)?.code
    if (errorCode !== ENOENT_ERROR_CODE) throw error
  }
}

async function writeSdkAtomically(
  sdkDir: string,
  targetPath: string,
  bytes: Buffer,
): Promise<void> {
  await assertSafeSdkDirectoryAndTarget(sdkDir, targetPath)
  const suffix = randomBytes(TEMP_FILE_RANDOM_BYTES).toString('hex')
  const tempPath = path.join(
    sdkDir,
    `.${CUBISM_CORE_JS_FILENAME}.${String(process.pid)}.${suffix}.tmp`,
  )
  try {
    await writeFile(tempPath, bytes)
    await rename(tempPath, targetPath)
  } catch (error: unknown) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

async function downloadAndPersistCubismCore(
  options: EnsureCubismCoreSdkOptions,
  targetPath: string,
): Promise<CubismSdkEnsureResult> {
  const fetchFn = options.fetchFn ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_CUBISM_SDK_DOWNLOAD_TIMEOUT_MS
  try {
    const response = await fetchFn(options.url, {
      method: HTTP_METHOD_GET,
      signal: buildFetchSignal(timeoutMs, options.signal),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return buildUnavailableResult(
        targetPath,
        `HTTP ${String(response.status)} ${response.statusText || FALLBACK_STATUS_TEXT} fetching Cubism Core`,
      )
    }

    const bytes = await readResponseBodyBounded(response, MAX_CUBISM_CORE_JS_BYTES)
    if (!isValidCubismCoreScript(bytes)) {
      return buildUnavailableResult(targetPath, DOWNLOADED_SCRIPT_INVALID_ERROR)
    }

    await writeSdkAtomically(options.sdkDir, targetPath, bytes)
    const verifiedProbe = await probeCachedCubismCore(options.sdkDir)
    if (!verifiedProbe.isValid) {
      return buildUnavailableResult(targetPath, PERSISTED_SCRIPT_INVALID_ERROR)
    }
    return {
      isAvailable: true,
      source: 'downloaded',
      filePath: targetPath,
      byteLength: verifiedProbe.byteLength,
    }
  } catch (error: unknown) {
    return buildUnavailableResult(targetPath, formatLive2dErrorMessage(error))
  }
}

/**
 * Ensure `live2dcubismcore.min.js` is cached and validated inside `options.sdkDir`,
 * optionally downloading and persisting it atomically with per-target in-flight deduplication.
 *
 * @param options - Cache directory, download URL, toggle, timeout, fetchFn, and abort signal.
 * @returns Non-throwing availability summary with provenance (`'cache'`, `'downloaded'`, or `'none'`).
 */
export async function ensureCubismCoreSdk(
  options: EnsureCubismCoreSdkOptions,
): Promise<CubismSdkEnsureResult> {
  const targetPath = path.resolve(options.sdkDir, CUBISM_CORE_JS_FILENAME)
  const localProbe = await probeCachedCubismCore(options.sdkDir)
  if (localProbe.isValid) {
    return {
      isAvailable: true,
      source: 'cache',
      filePath: targetPath,
      byteLength: localProbe.byteLength,
    }
  }

  if (!options.autoDownloadSdk) {
    return buildUnavailableResult(
      targetPath,
      localProbe.isPresent ? LOCAL_SCRIPT_INVALID_ERROR : undefined,
    )
  }

  const existingTask = inFlightDownloads.get(targetPath)
  if (existingTask !== undefined) return existingTask

  const task = downloadAndPersistCubismCore(options, targetPath).finally(() => {
    inFlightDownloads.delete(targetPath)
  })
  inFlightDownloads.set(targetPath, task)
  return task
}
