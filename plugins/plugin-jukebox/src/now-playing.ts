/**
 * Atomic Now-Playing exporter (`now-playing.txt` + `now-playing.json`) using temp-file +
 * fsync + atomic rename so OBS text/browser sources never observe truncated half-writes.
 */

import path from 'node:path'
import { AsyncSerialMutex, atomicWriteFile } from '@elysia-ai/kernel'
import { createJukeboxError, JukeboxErrorCode, type JukeboxQueueItem } from './config.ts'

const NULL_BYTE_CHAR = '\0'
const TXT_EXTENSION = '.txt'
const JSON_EXTENSION = '.json'
const JSON_INDENT_SPACES = 2
const ASCII_MAX_CONTROL_CODE = 0x1f
const ASCII_DEL_CODE = 0x7f
const UNICODE_LINE_SEP_CODE = 0x2028
const UNICODE_PARA_SEP_CODE = 0x2029

/** Default maximum coalesced retry attempts when an atomic Now-Playing write fails transiently. */
export const DEFAULT_NOW_PLAYING_MAX_RETRIES = 3

/** Default base backoff delay in milliseconds before retrying a failed Now-Playing write. */
export const DEFAULT_NOW_PLAYING_RETRY_BASE_MS = 100

/** Optional configuration overrides accepted by {@link NowPlayingWriter}. */
export interface NowPlayingWriterOptions {
  /** Optional wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
  /** Maximum coalesced retry attempts after a transient write failure (defaults to `3`). */
  readonly maxRetryAttempts?: number
  /** Base exponential backoff delay in milliseconds (defaults to `100`). */
  readonly retryBaseDelayMs?: number
  /** Injectable atomic file writer (defaults to `@elysia-ai/kernel` `atomicWriteFile`). */
  readonly writeFileFn?: (filePath: string, content: string) => Promise<void>
  /** Optional warning callback invoked when a background coalesced retry fails. */
  readonly onRetryError?: (error: unknown, attempt: number) => void
}

interface DesiredNowPlayingState {
  readonly item: JukeboxQueueItem | null
  readonly isPaused: boolean
  readonly version: number
}

/**
 * Strip ASCII control characters (`0x00–0x1F`, `0x7F`), tabs, newlines (`\r`/`\n`), and
 * Unicode line/paragraph separators from Now-Playing metadata so untrusted danmaku titles
 * or usernames cannot inject extra lines into single-line OBS text sources.
 *
 * @param rawValue - Untrusted metadata string (title, artist, album, or requester name).
 * @returns Sanitized single-line display string.
 */
export function sanitizeNowPlayingField(rawValue: string): string {
  let sanitized = ''
  let prevWasControl = false
  for (let index = 0; index < rawValue.length; index += 1) {
    const code = rawValue.charCodeAt(index)
    const isControl =
      code <= ASCII_MAX_CONTROL_CODE ||
      code === ASCII_DEL_CODE ||
      code === UNICODE_LINE_SEP_CODE ||
      code === UNICODE_PARA_SEP_CODE
    if (isControl) {
      if (!prevWasControl) {
        sanitized += ' '
        prevWasControl = true
      }
    } else {
      sanitized += rawValue[index]
      prevWasControl = false
    }
  }
  return sanitized.trim()
}

/**
 * Structured payload serialized into the companion `now-playing.json` file.
 */
export interface NowPlayingJsonPayload {
  readonly isPlaying: boolean
  readonly isPaused: boolean
  readonly track: {
    readonly id: string
    readonly source: string
    readonly songId: string
    readonly title: string
    readonly artist: string
    readonly album: string
    readonly durationMs: number
    readonly coverUrl: string
    readonly userName: string
    readonly isIdle: boolean
  } | null
  readonly updatedAt: number
}

/**
 * Format a concise single-line Now-Playing display string for OBS text sources.
 *
 * @param item - Currently playing queue item, or `null` when idle/stopped.
 * @param isPaused - Whether playback is currently paused.
 * @returns Formatted plain text line (`""` when nothing is playing).
 */
export function formatNowPlayingText(item: JukeboxQueueItem | null, isPaused: boolean): string {
  if (item === null) return ''
  const title = sanitizeNowPlayingField(item.title)
  const artist = sanitizeNowPlayingField(item.artist)
  const userName = sanitizeNowPlayingField(item.userName)
  const titlePart = artist.length > 0 ? `${title} - ${artist}` : title
  const requesterTag = item.isIdle ? '空闲歌单' : userName.length > 0 ? `点歌: ${userName}` : ''
  const pausedPrefix = isPaused ? '[已暂停] ' : ''
  return requesterTag.length > 0
    ? `${pausedPrefix}${titlePart} (${requesterTag})`
    : `${pausedPrefix}${titlePart}`
}

/**
 * Derive the companion JSON file path next to `textFilePath`.
 *
 * @param textFilePath - Absolute path to `now-playing.txt`.
 * @returns Absolute path to `now-playing.json`.
 */
export function resolveNowPlayingJsonPath(textFilePath: string): string {
  const lower = textFilePath.toLowerCase()
  if (lower.endsWith(TXT_EXTENSION)) {
    return `${textFilePath.slice(0, -TXT_EXTENSION.length)}${JSON_EXTENSION}`
  }
  return `${textFilePath}${JSON_EXTENSION}`
}

/**
 * Serialized atomic writer for `data/jukebox/now-playing.txt` and `now-playing.json`
 * with coalesced dirty-state retry on transient OS file-lock errors (e.g. Windows OBS reader).
 */
export class NowPlayingWriter {
  private readonly textFilePath: string
  private readonly jsonFilePath: string
  private readonly now: () => number
  private readonly maxRetryAttempts: number
  private readonly retryBaseDelayMs: number
  private readonly writeFileFn: (filePath: string, content: string) => Promise<void>
  private readonly onRetryError?: (error: unknown, attempt: number) => void
  private readonly writeMutex = new AsyncSerialMutex()

  private desiredVersion = 0
  private latestDesiredState: DesiredNowPlayingState | null = null
  private retryAttempt = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private isDisposed = false

  /**
   * Construct a {@link NowPlayingWriter} targeting `nowPlayingFile` relative to `rootDir`.
   *
   * @param nowPlayingFile - Configured text file path (relative to `rootDir` or absolute).
   * @param rootDir - Workspace root directory.
   * @param nowOrOptions - Optional clock function or structured {@link NowPlayingWriterOptions}.
   */
  constructor(
    nowPlayingFile: string,
    rootDir: string,
    nowOrOptions: (() => number) | NowPlayingWriterOptions = Date.now,
  ) {
    const trimmed = nowPlayingFile.trim()
    if (trimmed.length === 0 || trimmed.includes(NULL_BYTE_CHAR)) {
      throw createJukeboxError({
        code: JukeboxErrorCode.PATH_FORBIDDEN,
        message: 'nowPlayingFile must be a non-empty path without null bytes',
      })
    }
    const options: NowPlayingWriterOptions =
      typeof nowOrOptions === 'function' ? { now: nowOrOptions } : nowOrOptions
    this.textFilePath = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(rootDir, trimmed)
    this.jsonFilePath = resolveNowPlayingJsonPath(this.textFilePath)
    this.now = options.now ?? Date.now
    this.maxRetryAttempts = Math.max(
      0,
      Math.trunc(options.maxRetryAttempts ?? DEFAULT_NOW_PLAYING_MAX_RETRIES),
    )
    this.retryBaseDelayMs = Math.max(
      1,
      Math.trunc(options.retryBaseDelayMs ?? DEFAULT_NOW_PLAYING_RETRY_BASE_MS),
    )
    this.writeFileFn =
      options.writeFileFn ??
      (async (filePath: string, content: string) => {
        await atomicWriteFile(filePath, content)
      })
    this.onRetryError = options.onRetryError
  }

  /** Resolved absolute path of `now-playing.txt`. */
  get filePath(): string {
    return this.textFilePath
  }

  /** Resolved absolute path of companion `now-playing.json`. */
  get companionJsonPath(): string {
    return this.jsonFilePath
  }

  /** Whether a coalesced background retry timer is currently armed. */
  get hasPendingRetry(): boolean {
    return this.retryTimer !== null
  }

  /**
   * Atomically update both `now-playing.txt` and `now-playing.json` via `.tmp` + `fsync` + `rename`.
   * If a transient write error occurs, schedules a bounded coalesced retry targeting the latest state.
   *
   * @param item - Active queue item, or `null` when stopped.
   * @param isPaused - Whether `music` playback is paused.
   */
  async writeState(item: JukeboxQueueItem | null, isPaused: boolean): Promise<void> {
    this.desiredVersion += 1
    const snapshot: DesiredNowPlayingState = { item, isPaused, version: this.desiredVersion }
    this.latestDesiredState = snapshot
    this.clearRetryTimer()
    this.retryAttempt = 0

    try {
      await this.flushSnapshotSerialized(snapshot)
    } catch (error: unknown) {
      this.scheduleCoalescedRetry()
      throw error
    }
  }

  /** Cancel any pending coalesced retry timer during plugin teardown. */
  dispose(): void {
    this.isDisposed = true
    this.clearRetryTimer()
  }

  /**
   * Cancel pending retries and wait for any in-flight atomic `now-playing` write to finish
   * so plugin teardown never races with concurrent directory cleanup or process exit.
   */
  async drainAndDispose(): Promise<void> {
    this.dispose()
    await this.writeMutex.runExclusive(async () => {})
  }

  private async flushSnapshotSerialized(snapshot: DesiredNowPlayingState): Promise<void> {
    await this.writeMutex.runExclusive(async () => {
      if (this.isDisposed) return
      // Always coalesce to the newest desired state if a newer write arrived while queued.
      const effective = this.latestDesiredState ?? snapshot
      const textContent = formatNowPlayingText(effective.item, effective.isPaused)
      const jsonPayload: NowPlayingJsonPayload = {
        isPlaying: effective.item !== null,
        isPaused: effective.isPaused,
        track:
          effective.item === null
            ? null
            : {
                id: effective.item.id,
                source: effective.item.source,
                songId: effective.item.songId,
                title: sanitizeNowPlayingField(effective.item.title),
                artist: sanitizeNowPlayingField(effective.item.artist),
                album: sanitizeNowPlayingField(effective.item.album),
                durationMs: effective.item.durationMs,
                coverUrl: effective.item.coverUrl,
                userName: sanitizeNowPlayingField(effective.item.userName),
                isIdle: effective.item.isIdle,
              },
        updatedAt: this.now(),
      }
      const jsonContent = `${JSON.stringify(jsonPayload, null, JSON_INDENT_SPACES)}\n`

      await this.writeFileFn(this.textFilePath, textContent)
      await this.writeFileFn(this.jsonFilePath, jsonContent)
      if (this.latestDesiredState?.version === effective.version) {
        this.retryAttempt = 0
      }
    })
  }

  private scheduleCoalescedRetry(): void {
    if (this.isDisposed || this.latestDesiredState === null) return
    if (this.retryAttempt >= this.maxRetryAttempts) return
    if (this.retryTimer !== null) return

    const attemptNumber = this.retryAttempt + 1
    const delayMs = this.retryBaseDelayMs * 2 ** this.retryAttempt
    this.retryAttempt = attemptNumber

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      const target = this.latestDesiredState
      if (this.isDisposed || target === null) return
      void this.flushSnapshotSerialized(target).catch((retryErr: unknown) => {
        this.onRetryError?.(retryErr, attemptNumber)
        this.scheduleCoalescedRetry()
      })
    }, delayMs)
    this.retryTimer.unref?.()
  }

  private clearRetryTimer(): void {
    if (this.retryTimer === null) return
    clearTimeout(this.retryTimer)
    this.retryTimer = null
  }
}
