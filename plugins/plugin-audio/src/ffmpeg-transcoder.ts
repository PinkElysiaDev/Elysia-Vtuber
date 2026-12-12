/**
 * Optional local `ffmpeg` CLI transcoding fallback for `@elysia-ai/plugin-audio`.
 *
 * Used strictly when `config.ffmpegPath` is configured and the audio format either
 * requires CLI decoding universally (`.opus`) or uses an AAC/MP4/M4S container on a
 * native executor that does not advertise the `aac-m4a` OS media decoder feature
 * (e.g., headless Linux). Executes `ffmpegPath` with `shell: false`, bounded timeout,
 * `AbortSignal` cancellation, and strict output-root containment.
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { isPathInsideRoot } from '@elysia-ai/kernel'
import { AudioErrorCode, AudioFormat, createAudioError, formatAudioErrorMessage } from './config.ts'
import { HTTP_AUDIO_TEMP_FILE_PREFIX } from './http-audio-bridge.ts'

/** Executor `system.hello` feature tag indicating built-in OS AAC/MP4/M4S decoding. */
export const EXECUTOR_FEATURE_AAC_M4A = 'aac-m4a' as const

/** Default timeout in milliseconds for a single `ffmpeg` transcode invocation (`30s`). */
export const DEFAULT_FFMPEG_TRANSCODE_TIMEOUT_MS = 30_000

const TRANSCODED_FILE_SUBPREFIX = `${HTTP_AUDIO_TEMP_FILE_PREFIX}transcoded-`
const CANONICAL_WAV_SAMPLE_RATE = '48000'
const CANONICAL_WAV_CHANNELS = '2'
const MAX_FFMPEG_STDIO_BYTES = 256 * 1_024

const AAC_CONTAINER_FORMATS: ReadonlySet<AudioFormat> = new Set([
  AudioFormat.M4A,
  AudioFormat.M4S,
  AudioFormat.MP4,
  AudioFormat.AAC,
])

/** Injectable subprocess invocation hook matching `child_process.execFile` semantics. */
export type FfmpegExecFileFn = (
  file: string,
  args: readonly string[],
  options: {
    readonly timeout: number
    readonly signal?: AbortSignal
    readonly maxBuffer: number
    readonly windowsHide: boolean
  },
) => Promise<void>

/** Options for {@link transcodeAudioFileToWav}. */
export interface TranscodeAudioToWavOptions {
  /** Absolute or PATH-resolvable `ffmpeg` executable path. */
  readonly ffmpegPath: string
  /** Canonical absolute path of the input audio file. */
  readonly inputPath: string
  /** Controlled cache directory (included in executor `--allow-dir`) receiving the output WAV. */
  readonly outputDir: string
  /** Maximum transcoding duration in milliseconds (defaults to `30000`). */
  readonly timeoutMs?: number
  /** Optional cancellation signal aborting the `ffmpeg` child process. */
  readonly signal?: AbortSignal
  /** Optional injectable `execFile` wrapper for deterministic testing. */
  readonly execFileFn?: FfmpegExecFileFn
}

/** Materialized canonical 48kHz stereo PCM16 WAV file produced by {@link transcodeAudioFileToWav}. */
export interface TranscodedAudioFile {
  readonly filePath: string
  readonly fileUrl: string
  readonly format: typeof AudioFormat.WAV
}

function defaultFfmpegExecFile(
  file: string,
  args: readonly string[],
  options: {
    readonly timeout: number
    readonly signal?: AbortSignal
    readonly maxBuffer: number
    readonly windowsHide: boolean
  },
): Promise<void> {
  return new Promise<void>((resolveDone, rejectDone) => {
    execFile(
      file,
      [...args],
      {
        shell: false,
        timeout: options.timeout,
        signal: options.signal,
        maxBuffer: options.maxBuffer,
        windowsHide: options.windowsHide,
      },
      (error, _stdout, stderr) => {
        if (error !== null) {
          const detail = stderr.trim()
          rejectDone(detail.length > 0 ? new Error(`${error.message} (${detail})`) : error)
          return
        }
        resolveDone()
      },
    )
  })
}

/**
 * Determine whether `format` is an AAC/ISO-BMFF container (`m4a`, `m4s`, `mp4`, or `aac`).
 *
 * @param format - Candidate audio format literal.
 * @returns `true` if `format` requires OS AAC decoding or transcoding.
 */
export function isAacContainerFormat(format: AudioFormat | undefined): boolean {
  return format !== undefined && AAC_CONTAINER_FORMATS.has(format)
}

/**
 * Decide whether a track of `format` requires `ffmpeg` CLI transcoding given the
 * connected audio executor's `system.hello` capability flags.
 *
 * @param format - Inferred or explicit audio format.
 * @param executorFeatures - Optional `features` list advertised by `system.hello`.
 * @returns `true` when `.opus` is requested or when AAC/MP4/M4S is requested on an
 *   executor that does not advertise `aac-m4a`.
 */
export function needsFfmpegTranscode(
  format: AudioFormat | undefined,
  executorFeatures: readonly string[] | undefined,
): boolean {
  if (format === AudioFormat.OPUS) return true
  if (!isAacContainerFormat(format)) return false
  return !(executorFeatures?.includes(EXECUTOR_FEATURE_AAC_M4A) ?? false)
}

/**
 * Transcode a local audio file into canonical 48kHz stereo PCM16 WAV inside `outputDir`
 * via `ffmpegPath` (`shell: false`).
 *
 * @param options - Transcoding paths, timeout, abort signal, and optional test hook.
 * @returns Materialized WAV file descriptor inside `outputDir`.
 * @throws {ElysiaError} With `RUNTIME_AUDIO_TRANSCODE_FAILED` or `RUNTIME_AUDIO_RPC_ABORTED`.
 */
export async function transcodeAudioFileToWav(
  options: TranscodeAudioToWavOptions,
): Promise<TranscodedAudioFile> {
  const ffmpegBinary = options.ffmpegPath.trim()
  if (ffmpegBinary.length === 0) {
    throw createAudioError({
      code: AudioErrorCode.TRANSCODE_FAILED,
      message: 'ffmpegPath is not configured for fallback audio transcoding',
    })
  }
  if (options.signal?.aborted) {
    throw createAudioError({
      code: AudioErrorCode.RPC_ABORTED,
      message: 'Audio transcode aborted before spawning ffmpeg',
      cause: options.signal.reason,
    })
  }

  const normalizedOutputDir = path.resolve(options.outputDir)
  const outputFileName = `${TRANSCODED_FILE_SUBPREFIX}${randomUUID()}.wav`
  const outputPath = path.join(normalizedOutputDir, outputFileName)
  if (!isPathInsideRoot(outputPath, normalizedOutputDir)) {
    throw createAudioError({
      code: AudioErrorCode.PATH_FORBIDDEN,
      message: 'Transcoded audio output path escapes controlled cache directory',
    })
  }

  const args: readonly string[] = [
    '-nostdin',
    '-v',
    'error',
    '-y',
    '-i',
    options.inputPath,
    '-vn',
    '-f',
    'wav',
    '-ar',
    CANONICAL_WAV_SAMPLE_RATE,
    '-ac',
    CANONICAL_WAV_CHANNELS,
    '-acodec',
    'pcm_s16le',
    outputPath,
  ]

  const runExecFile = options.execFileFn ?? defaultFfmpegExecFile
  try {
    await runExecFile(ffmpegBinary, args, {
      timeout: options.timeoutMs ?? DEFAULT_FFMPEG_TRANSCODE_TIMEOUT_MS,
      signal: options.signal,
      maxBuffer: MAX_FFMPEG_STDIO_BYTES,
      windowsHide: true,
    })
  } catch (error: unknown) {
    await unlink(outputPath).catch(() => {})
    if (options.signal?.aborted) {
      throw createAudioError({
        code: AudioErrorCode.RPC_ABORTED,
        message: 'Audio transcode aborted while running ffmpeg',
        cause: error,
      })
    }
    throw createAudioError({
      code: AudioErrorCode.TRANSCODE_FAILED,
      message: `ffmpeg transcoding failed: ${formatAudioErrorMessage(error)}`,
      details: { ffmpegPath: ffmpegBinary },
      cause: error,
    })
  }

  if (options.signal?.aborted) {
    await unlink(outputPath).catch(() => {})
    throw createAudioError({
      code: AudioErrorCode.RPC_ABORTED,
      message: 'Audio transcode aborted after completion',
      cause: options.signal.reason,
    })
  }

  return Object.freeze({
    filePath: outputPath,
    fileUrl: pathToFileURL(outputPath).href,
    format: AudioFormat.WAV,
  })
}
