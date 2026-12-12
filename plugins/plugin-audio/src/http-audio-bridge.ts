/**
 * DNS-pinning SSRF-safe HTTP(S) audio bridge for `@elysia-ai/plugin-audio`.
 *
 * Fetches `http://` and `https://` audio streams via `@elysia-ai/kernel`'s
 * `fetchWithPinnedSsrfGuard` (private/metadata IP blocking, manual per-hop redirect
 * re-validation, cross-origin credential header stripping, hard response byte ceiling,
 * and `AbortSignal` cancellation), atomically writes payloads into a controlled local
 * cache directory included in `--allow-dir`, infers audio format/extension
 * (`.mp3` / `.flac` / `.ogg` / `.wav`), and cleans up temporary files on completion,
 * stop, disconnect, or service disposal.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ElysiaError,
  fetchWithPinnedSsrfGuard,
  isPathInsideRoot,
  type OutboundDnsLookupFn,
  type PinnedSsrfFetchOptions,
  type PinnedSsrfFetchResponse,
} from '@elysia-ai/kernel'
import { AudioErrorCode, AudioFormat, createAudioError, formatAudioErrorMessage } from './config.ts'

/** Default hard maximum HTTP(S) audio response size (`64 MiB`). */
export const DEFAULT_HTTP_AUDIO_MAX_BYTES = 64 * 1_024 * 1_024

/** Default total HTTP(S) audio download timeout across all redirect hops (`30s`). */
export const DEFAULT_HTTP_AUDIO_TIMEOUT_MS = 30_000

/** Default maximum validated manual redirect hops (`3`). */
export const DEFAULT_HTTP_AUDIO_MAX_REDIRECTS = 3

/** Default stale temporary file eviction age (`10 minutes`). */
export const DEFAULT_HTTP_AUDIO_STALE_TTL_MS = 10 * 60 * 1_000

/** Filename prefix marking temporary bridged audio files managed by {@link HttpAudioBridge}. */
export const HTTP_AUDIO_TEMP_FILE_PREFIX = 'http-audio-'

const HTTP_PROTOCOL = 'http:'
const HTTPS_PROTOCOL = 'https:'
const HTTP_STATUS_OK_MIN = 200
const HTTP_STATUS_OK_MAX = 299
const HTTP_STATUS_SERVER_ERROR_MIN = 500
const UNLINK_RETRY_DELAY_MS = 30
const UNLINK_MAX_ATTEMPTS = 2
const FALLBACK_AUDIO_EXTENSION = '.mp3'

const MIN_WAV_MAGIC_BYTES = 12
const MIN_ISO_BMFF_MAGIC_BYTES = 8
const ISO_BMFF_FTYP_OFFSET = 4
const MIN_FOURCC_MAGIC_BYTES = 4
const MIN_MP3_ID3_MAGIC_BYTES = 3
const MIN_ADTS_SYNC_MAGIC_BYTES = 2
const MIN_MP3_SYNC_MAGIC_BYTES = 2
const ADTS_SYNC_SECOND_MASK = 0xf6
const ADTS_SYNC_SECOND_VALUE = 0xf0
const MP3_SYNC_FIRST_BYTE = 0xff
const MP3_SYNC_SECOND_MASK = 0xe0
const MP3_SYNC_SECOND_VALUE = 0xe0
const BYTE_R = 0x52
const BYTE_I = 0x49
const BYTE_F = 0x46
const BYTE_W = 0x57
const BYTE_A = 0x41
const BYTE_V = 0x56
const BYTE_E = 0x45
const BYTE_f = 0x66
const BYTE_L = 0x4c
const BYTE_a = 0x61
const BYTE_C = 0x43
const BYTE_O = 0x4f
const BYTE_g = 0x67
const BYTE_S = 0x53
const BYTE_D = 0x44
const BYTE_3 = 0x33
const BYTE_t = 0x74
const BYTE_y = 0x79
const BYTE_p = 0x70

interface ResolvedAudioType {
  readonly format: AudioFormat | undefined
  readonly extension: string
}

const EXTENSION_BY_AUDIO_FORMAT: Readonly<Partial<Record<AudioFormat, string>>> = Object.freeze({
  [AudioFormat.MP3]: '.mp3',
  [AudioFormat.FLAC]: '.flac',
  [AudioFormat.OGG]: '.ogg',
  [AudioFormat.WAV]: '.wav',
  [AudioFormat.M4A]: '.m4a',
  [AudioFormat.M4S]: '.m4s',
  [AudioFormat.MP4]: '.mp4',
  [AudioFormat.AAC]: '.aac',
  [AudioFormat.OPUS]: '.opus',
})

const FORMAT_BY_CONTENT_TYPE: Readonly<Record<string, AudioFormat>> = Object.freeze({
  'audio/mpeg': AudioFormat.MP3,
  'audio/mp3': AudioFormat.MP3,
  'audio/mpeg3': AudioFormat.MP3,
  'audio/x-mpeg-3': AudioFormat.MP3,
  'audio/flac': AudioFormat.FLAC,
  'audio/x-flac': AudioFormat.FLAC,
  'audio/ogg': AudioFormat.OGG,
  'application/ogg': AudioFormat.OGG,
  'audio/vorbis': AudioFormat.OGG,
  'audio/opus': AudioFormat.OPUS,
  'audio/wav': AudioFormat.WAV,
  'audio/wave': AudioFormat.WAV,
  'audio/x-wav': AudioFormat.WAV,
  'audio/vnd.wave': AudioFormat.WAV,
  'audio/mp4': AudioFormat.M4A,
  'audio/m4a': AudioFormat.M4A,
  'audio/x-m4a': AudioFormat.M4A,
  'video/mp4': AudioFormat.MP4,
  'audio/aac': AudioFormat.AAC,
  'audio/aacp': AudioFormat.AAC,
  'audio/x-aac': AudioFormat.AAC,
  'audio/mpeg4-generic': AudioFormat.AAC,
})

const FORMAT_BY_EXTENSION: Readonly<Record<string, AudioFormat>> = Object.freeze({
  '.mp3': AudioFormat.MP3,
  '.flac': AudioFormat.FLAC,
  '.ogg': AudioFormat.OGG,
  '.oga': AudioFormat.OGG,
  '.wav': AudioFormat.WAV,
  '.wave': AudioFormat.WAV,
  '.m4a': AudioFormat.M4A,
  '.m4s': AudioFormat.M4S,
  '.mp4': AudioFormat.MP4,
  '.aac': AudioFormat.AAC,
  '.opus': AudioFormat.OPUS,
})

const RETRYABLE_UNLINK_ERRNO = new Set(['EBUSY', 'EPERM', 'EACCES'])

/** Injectable SSRF-guarded HTTP fetch signature matching `fetchWithPinnedSsrfGuard`. */
export type PinnedSsrfFetchFn = (
  rawUrl: string,
  options?: PinnedSsrfFetchOptions,
) => Promise<PinnedSsrfFetchResponse>

/**
 * Construction options for {@link HttpAudioBridge}.
 */
export interface HttpAudioBridgeOptions {
  /** Controlled local cache directory included in native executor `--allow-dir`. */
  readonly cacheDir: string
  /** Hard upper bound on downloaded response bytes (defaults to `64 MiB`). */
  readonly maxBytes?: number
  /** Total fetch timeout across all redirect hops in milliseconds (defaults to `30000`). */
  readonly timeoutMs?: number
  /** Maximum manual redirect hops re-validated for SSRF (defaults to `3`). */
  readonly maxRedirects?: number
  /** Age threshold in milliseconds for sweeping orphaned temporary files (defaults to `600000`). */
  readonly staleTtlMs?: number
  /**
   * Opt-in permitting loopback HTTP(S) targets (`127.0.0.0/8`, `::1`, `localhost`).
   * Private RFC1918 and cloud metadata ranges remain strictly blocked (defaults to `false`).
   */
  readonly allowLoopback?: boolean
  /** Optional custom DNS lookup function forwarded to `fetchWithPinnedSsrfGuard`. */
  readonly lookupFn?: OutboundDnsLookupFn
  /** Optional injectable SSRF fetch implementation (defaults to `fetchWithPinnedSsrfGuard`). */
  readonly fetchGuard?: PinnedSsrfFetchFn
  /** Optional injectable wall-clock returning UTC epoch milliseconds. */
  readonly now?: () => number
  /** Optional warning callback for non-fatal cleanup diagnostics. */
  readonly onWarning?: (message: string, details?: Readonly<Record<string, unknown>>) => void
}

/**
 * Per-request options for {@link HttpAudioBridge.bridgeUrl}.
 */
export interface BridgeHttpAudioRequestOptions {
  /** Optional outbound HTTP headers (stripped on cross-origin redirects by kernel SSRF guard). */
  readonly headers?: Readonly<Record<string, string>>
  /** Optional caller-supplied audio format hint (`mp3` / `flac` / `ogg` / `wav`). */
  readonly formatHint?: AudioFormat
  /** Optional cancellation signal aborting download and file materialization. */
  readonly signal?: AbortSignal
}

/**
 * Materialized local file descriptor returned by {@link HttpAudioBridge.bridgeUrl}.
 */
export interface BridgedHttpAudioFile {
  /** Final validated HTTP(S) URL after following safe redirects. */
  readonly finalUrl: string
  /** Canonical absolute path of the atomically materialized file inside `cacheDir`. */
  readonly filePath: string
  /** Canonical `file://` URL pointing to {@link filePath} for native executor playback. */
  readonly fileUrl: string
  /** Inferred or explicitly requested {@link AudioFormat}, if determinable. */
  readonly format: AudioFormat | undefined
  /** Lowercase file extension including leading dot (e.g. `'.mp3'`, `'.wav'`). */
  readonly extension: string
  /** Byte length of the downloaded audio payload. */
  readonly byteLength: number
}

/**
 * Check whether `rawUrl` uses an `http:` or `https:` scheme.
 *
 * @param rawUrl - Candidate audio URL string.
 * @returns `true` if `rawUrl` parses as an `http://` or `https://` URL.
 */
export function isHttpAudioUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim())
    return parsed.protocol === HTTP_PROTOCOL || parsed.protocol === HTTPS_PROTOCOL
  } catch {
    return false
  }
}

function sniffFormatFromBytes(bytes: Uint8Array): AudioFormat | undefined {
  if (
    bytes.byteLength >= MIN_WAV_MAGIC_BYTES &&
    bytes[0] === BYTE_R &&
    bytes[1] === BYTE_I &&
    bytes[2] === BYTE_F &&
    bytes[3] === BYTE_F &&
    bytes[8] === BYTE_W &&
    bytes[9] === BYTE_A &&
    bytes[10] === BYTE_V &&
    bytes[11] === BYTE_E
  ) {
    return AudioFormat.WAV
  }
  if (
    bytes.byteLength >= MIN_FOURCC_MAGIC_BYTES &&
    bytes[0] === BYTE_f &&
    bytes[1] === BYTE_L &&
    bytes[2] === BYTE_a &&
    bytes[3] === BYTE_C
  ) {
    return AudioFormat.FLAC
  }
  if (
    bytes.byteLength >= MIN_FOURCC_MAGIC_BYTES &&
    bytes[0] === BYTE_O &&
    bytes[1] === BYTE_g &&
    bytes[2] === BYTE_g &&
    bytes[3] === BYTE_S
  ) {
    return AudioFormat.OGG
  }
  if (
    bytes.byteLength >= MIN_ISO_BMFF_MAGIC_BYTES &&
    bytes[ISO_BMFF_FTYP_OFFSET] === BYTE_f &&
    bytes[ISO_BMFF_FTYP_OFFSET + 1] === BYTE_t &&
    bytes[ISO_BMFF_FTYP_OFFSET + 2] === BYTE_y &&
    bytes[ISO_BMFF_FTYP_OFFSET + 3] === BYTE_p
  ) {
    return AudioFormat.M4A
  }
  if (
    bytes.byteLength >= MIN_MP3_ID3_MAGIC_BYTES &&
    bytes[0] === BYTE_I &&
    bytes[1] === BYTE_D &&
    bytes[2] === BYTE_3
  ) {
    return AudioFormat.MP3
  }
  if (
    bytes.byteLength >= MIN_ADTS_SYNC_MAGIC_BYTES &&
    bytes[0] === MP3_SYNC_FIRST_BYTE &&
    ((bytes[1] ?? 0) & ADTS_SYNC_SECOND_MASK) === ADTS_SYNC_SECOND_VALUE
  ) {
    return AudioFormat.AAC
  }
  if (
    bytes.byteLength >= MIN_MP3_SYNC_MAGIC_BYTES &&
    bytes[0] === MP3_SYNC_FIRST_BYTE &&
    ((bytes[1] ?? 0) & MP3_SYNC_SECOND_MASK) === MP3_SYNC_SECOND_VALUE
  ) {
    return AudioFormat.MP3
  }
  return undefined
}

function inferFormatFromContentType(contentType: string | undefined): AudioFormat | undefined {
  if (contentType === undefined) return undefined
  const mimeType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return FORMAT_BY_CONTENT_TYPE[mimeType]
}

/**
 * Infer a canonical {@link AudioFormat} from a URL pathname extension, or `undefined`.
 *
 * @param url - Parsed or raw URL string (`http:`, `https:`, or `file:`).
 * @returns Matching {@link AudioFormat}, if recognized.
 */
export function inferAudioFormatFromUrl(url: URL | string): AudioFormat | undefined {
  try {
    const parsed = typeof url === 'string' ? new URL(url) : url
    const ext = path.extname(parsed.pathname).toLowerCase()
    return FORMAT_BY_EXTENSION[ext]
  } catch {
    return undefined
  }
}

/**
 * Infer canonical audio format and temporary file extension from caller hint,
 * HTTP `Content-Type`, URL pathname suffix, and binary magic bytes.
 *
 * @param params - Available format signals from request, HTTP response, and payload bytes.
 * @returns Resolved format (when known) and safe lowercase extension (`.mp3`/`.flac`/`.ogg`/`.wav`).
 */
export function inferBridgedAudioType(params: {
  readonly formatHint?: AudioFormat
  readonly contentType?: string
  readonly finalUrl: URL
  readonly initialUrl: string
  readonly body: Uint8Array
}): ResolvedAudioType {
  if (params.formatHint !== undefined) {
    const explicitExt = EXTENSION_BY_AUDIO_FORMAT[params.formatHint]
    if (explicitExt !== undefined) {
      return { format: params.formatHint, extension: explicitExt }
    }
  }

  const inferredFormat =
    inferFormatFromContentType(params.contentType) ??
    inferAudioFormatFromUrl(params.finalUrl) ??
    inferAudioFormatFromUrl(params.initialUrl) ??
    sniffFormatFromBytes(params.body)

  if (inferredFormat !== undefined) {
    return {
      format: inferredFormat,
      extension: EXTENSION_BY_AUDIO_FORMAT[inferredFormat] ?? FALLBACK_AUDIO_EXTENSION,
    }
  }

  return { format: undefined, extension: FALLBACK_AUDIO_EXTENSION }
}

function readNodeErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

async function unlinkIfPresent(filePath: string): Promise<boolean> {
  for (let attempt = 1; attempt <= UNLINK_MAX_ATTEMPTS; attempt += 1) {
    try {
      await unlink(filePath)
      return true
    } catch (error: unknown) {
      const code = readNodeErrorCode(error)
      if (code === 'ENOENT') return false
      if (attempt < UNLINK_MAX_ATTEMPTS && code !== undefined && RETRYABLE_UNLINK_ERRNO.has(code)) {
        await new Promise((resolveWait) => setTimeout(resolveWait, UNLINK_RETRY_DELAY_MS))
        continue
      }
      throw error
    }
  }
  return false
}

async function writeFileAtomically(targetPath: string, payload: Uint8Array): Promise<void> {
  const tempPath = `${targetPath}.tmp-${randomUUID()}`
  try {
    await writeFile(tempPath, payload)
    await rename(tempPath, targetPath)
  } catch (error: unknown) {
    await unlinkIfPresent(tempPath).catch(() => {})
    throw error
  }
}

/**
 * Node-side DNS-pinning SSRF-safe bridge downloading remote `http(s)://` audio streams
 * into a controlled local cache directory for playback via `elysia-audio-executor`.
 */
export class HttpAudioBridge {
  private readonly cacheDir: string
  private readonly maxBytes: number
  private readonly timeoutMs: number
  private readonly maxRedirects: number
  private readonly staleTtlMs: number
  private readonly allowLoopback: boolean
  private readonly lookupFn: OutboundDnsLookupFn | undefined
  private readonly fetchGuard: PinnedSsrfFetchFn
  private readonly now: () => number
  private readonly onWarning:
    | ((message: string, details?: Readonly<Record<string, unknown>>) => void)
    | undefined

  private canonicalCacheDir: string | null = null
  private readonly trackedFiles = new Map<string, number>()
  private readonly inflightControllers = new Set<AbortController>()
  private isDisposed = false

  /**
   * Construct a new {@link HttpAudioBridge}.
   *
   * @param options - Controlled cache directory, SSRF/size/timeout caps, and test hooks.
   */
  constructor(options: HttpAudioBridgeOptions) {
    this.cacheDir = path.resolve(options.cacheDir)
    this.maxBytes = options.maxBytes ?? DEFAULT_HTTP_AUDIO_MAX_BYTES
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_AUDIO_TIMEOUT_MS
    this.maxRedirects = options.maxRedirects ?? DEFAULT_HTTP_AUDIO_MAX_REDIRECTS
    this.staleTtlMs = options.staleTtlMs ?? DEFAULT_HTTP_AUDIO_STALE_TTL_MS
    this.allowLoopback = options.allowLoopback ?? false
    this.lookupFn = options.lookupFn
    this.fetchGuard = options.fetchGuard ?? fetchWithPinnedSsrfGuard
    this.now = options.now ?? Date.now
    this.onWarning = options.onWarning
  }

  /** Configured normalized absolute cache directory path. */
  get directory(): string {
    return this.cacheDir
  }

  /** Number of currently tracked temporary audio files on disk. */
  get trackedFileCount(): number {
    return this.trackedFiles.size
  }

  /**
   * Ensure the controlled HTTP audio cache directory exists on disk and resolve its real path.
   *
   * @returns Canonical absolute path of the cache directory.
   */
  async ensureCacheDir(): Promise<string> {
    await mkdir(this.cacheDir, { recursive: true })
    const resolved = await realpath(this.cacheDir)
    this.canonicalCacheDir = resolved
    return resolved
  }

  /**
   * Download an `http://` or `https://` audio URL through the kernel DNS-pinning SSRF guard
   * and atomically materialize it into the controlled local cache directory as a `file://` URL.
   *
   * @param rawUrl - Validated `http://` or `https://` audio source URL.
   * @param options - Optional outbound headers, format hint, and cancellation signal.
   * @returns Materialized {@link BridgedHttpAudioFile} metadata.
   */
  async bridgeUrl(
    rawUrl: string,
    options: BridgeHttpAudioRequestOptions = {},
  ): Promise<BridgedHttpAudioFile> {
    this.assertNotDisposed()
    this.assertNotAborted(options.signal)

    const requestController = new AbortController()
    this.inflightControllers.add(requestController)
    const combinedSignal =
      options.signal !== undefined
        ? AbortSignal.any([requestController.signal, options.signal])
        : requestController.signal

    try {
      const response = await this.fetchAudioPayload(rawUrl, options.headers, combinedSignal)
      this.assertNotDisposed()
      this.assertNotAborted(combinedSignal)

      const canonicalDir = await this.ensureCacheDir()
      const resolvedType = inferBridgedAudioType({
        formatHint: options.formatHint,
        contentType: response.headers['content-type'],
        finalUrl: response.finalUrl,
        initialUrl: rawUrl,
        body: response.body,
      })

      const fileName = `${HTTP_AUDIO_TEMP_FILE_PREFIX}${randomUUID()}${resolvedType.extension}`
      const targetPath = path.join(canonicalDir, fileName)
      if (!isPathInsideRoot(targetPath, canonicalDir)) {
        throw createAudioError({
          code: AudioErrorCode.PATH_FORBIDDEN,
          message: 'Bridged HTTP audio file path escapes controlled cache directory',
        })
      }

      await writeFileAtomically(targetPath, response.body)
      if (this.isDisposed || combinedSignal.aborted) {
        await unlinkIfPresent(targetPath).catch(() => {})
        this.assertNotDisposed()
        this.assertNotAborted(combinedSignal)
      }

      this.trackedFiles.set(targetPath, this.now())
      return Object.freeze({
        finalUrl: response.finalUrl.href,
        filePath: targetPath,
        fileUrl: pathToFileURL(targetPath).href,
        format: resolvedType.format,
        extension: resolvedType.extension,
        byteLength: response.body.byteLength,
      })
    } finally {
      this.inflightControllers.delete(requestController)
    }
  }

  /**
   * Delete a single bridged temporary file if it lies strictly inside the controlled cache directory.
   *
   * @param filePath - Absolute file path returned by {@link bridgeUrl}.
   */
  async cleanupFile(filePath: string): Promise<void> {
    this.trackedFiles.delete(filePath)
    const allowedRoot = this.canonicalCacheDir ?? this.cacheDir
    const normalizedTarget = path.resolve(filePath)
    if (!isPathInsideRoot(normalizedTarget, allowedRoot)) return

    try {
      await unlinkIfPresent(normalizedTarget)
    } catch (error: unknown) {
      this.onWarning?.('Failed to remove temporary bridged HTTP audio file', {
        filePath: normalizedTarget,
        error: formatAudioErrorMessage(error),
      })
    }
  }

  /**
   * Remove stale temporary bridged audio files older than `staleTtlMs` from `cacheDir`.
   *
   * @param activeFilePaths - Optional set of currently playing file paths to preserve.
   * @returns Number of expired files removed.
   */
  async sweepExpiredFiles(activeFilePaths: ReadonlySet<string> = new Set()): Promise<number> {
    let entries: string[]
    try {
      entries = await readdir(this.cacheDir)
    } catch (error: unknown) {
      if (readNodeErrorCode(error) === 'ENOENT') return 0
      throw error
    }

    const canonicalDir = this.canonicalCacheDir ?? (await this.ensureCacheDir())
    const cutoffMs = this.now() - this.staleTtlMs
    let removedCount = 0

    for (const entryName of entries) {
      if (!entryName.startsWith(HTTP_AUDIO_TEMP_FILE_PREFIX)) continue
      const candidatePath = path.join(canonicalDir, entryName)
      if (activeFilePaths.has(candidatePath) || !isPathInsideRoot(candidatePath, canonicalDir)) {
        continue
      }

      const isExpired = await this.isFileExpired(candidatePath, cutoffMs)
      if (!isExpired) continue

      try {
        const wasDeleted = await unlinkIfPresent(candidatePath)
        this.trackedFiles.delete(candidatePath)
        if (wasDeleted) removedCount += 1
      } catch (error: unknown) {
        this.onWarning?.('Failed to sweep expired bridged HTTP audio file', {
          filePath: candidatePath,
          error: formatAudioErrorMessage(error),
        })
      }
    }

    return removedCount
  }

  /**
   * Abort all currently in-flight HTTP(S) audio downloads without deleting active files yet.
   */
  abortAll(): void {
    for (const controller of this.inflightControllers) {
      controller.abort(
        createAudioError({
          code: AudioErrorCode.RPC_ABORTED,
          message: 'HTTP audio bridge download aborted',
        }),
      )
    }
    this.inflightControllers.clear()
  }

  /**
   * Permanently dispose the bridge, aborting all in-flight fetches and deleting all tracked files.
   */
  async dispose(): Promise<void> {
    this.isDisposed = true
    this.abortAll()
    const filesToDelete = [...this.trackedFiles.keys()]
    this.trackedFiles.clear()
    await Promise.allSettled(filesToDelete.map((filePath) => this.cleanupFile(filePath)))
  }

  private async fetchAudioPayload(
    rawUrl: string,
    headers: Readonly<Record<string, string>> | undefined,
    signal: AbortSignal,
  ): Promise<PinnedSsrfFetchResponse> {
    let response: PinnedSsrfFetchResponse
    try {
      response = await this.fetchGuard(rawUrl, {
        method: 'GET',
        headers,
        maxRedirects: this.maxRedirects,
        maxResponseBytes: this.maxBytes,
        timeoutMs: this.timeoutMs,
        allowLoopback: this.allowLoopback,
        lookupFn: this.lookupFn,
        signal,
      })
    } catch (error: unknown) {
      if (signal.aborted) {
        throw createAudioError({
          code: AudioErrorCode.RPC_ABORTED,
          message: 'HTTP audio download aborted',
          cause: error,
        })
      }
      if (ElysiaError.is(error)) {
        throw error
      }
      throw createAudioError({
        code: AudioErrorCode.HTTP_BRIDGE_FAILED,
        message: `Failed to fetch remote audio URL: ${formatAudioErrorMessage(error)}`,
        retryable: true,
        cause: error,
      })
    }

    if (response.status < HTTP_STATUS_OK_MIN || response.status > HTTP_STATUS_OK_MAX) {
      throw createAudioError({
        code: AudioErrorCode.HTTP_BRIDGE_FAILED,
        message: `Remote audio server responded with HTTP ${String(response.status)}`,
        retryable: response.status >= HTTP_STATUS_SERVER_ERROR_MIN,
        details: { status: response.status, finalUrl: response.finalUrl.href },
      })
    }

    if (response.body.byteLength === 0) {
      throw createAudioError({
        code: AudioErrorCode.INVALID_SOURCE,
        message: 'Remote audio URL returned an empty response body',
        details: { finalUrl: response.finalUrl.href },
      })
    }

    return response
  }

  private async isFileExpired(filePath: string, cutoffMs: number): Promise<boolean> {
    const trackedAt = this.trackedFiles.get(filePath)
    if (trackedAt !== undefined) {
      return trackedAt <= cutoffMs
    }
    try {
      const metadata = await stat(filePath)
      return metadata.mtimeMs <= cutoffMs
    } catch {
      return false
    }
  }

  private assertNotDisposed(): void {
    if (!this.isDisposed) return
    throw createAudioError({
      code: AudioErrorCode.RPC_ABORTED,
      message: 'HTTP audio bridge has been disposed',
    })
  }

  private assertNotAborted(signal: AbortSignal | undefined): void {
    if (signal === undefined || !signal.aborted) return
    throw createAudioError({
      code: AudioErrorCode.RPC_ABORTED,
      message: 'HTTP audio download aborted',
      cause: signal.reason,
    })
  }
}
