/**
 * Synchronous Zod v4 configuration schema, canonical audio domain contracts,
 * structured error helpers, and `file://` / URL security validation for
 * `@elysia-ai/plugin-audio`.
 */

import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { type Disposable, ElysiaError, ErrorDomain, isPathInsideRoot } from '@elysia-ai/kernel'
import { z } from 'zod'

/** Canonical workspace package identifier for `@elysia-ai/plugin-audio`. */
export const AUDIO_PACKAGE_NAME = '@elysia-ai/plugin-audio' as const

/** Authoritative Cordis service key exposed on `ctx.audio`. */
export const AUDIO_SERVICE_KEY = 'audio' as const

/** Default loopback host bound by `elysia-audio-executor`. */
export const DEFAULT_EXECUTOR_HOST = '127.0.0.1'

/** Default loopback TCP port bound by `elysia-audio-executor`. */
export const DEFAULT_EXECUTOR_PORT = 19_277

/** Dynamic loopback TCP port (`0`) requesting an OS-assigned ephemeral port in `managed` mode. */
export const DYNAMIC_EXECUTOR_PORT = 0

/** Minimum valid non-privileged TCP port accepted by {@link AudioPluginConfig}. */
export const MIN_EXECUTOR_PORT = 1_024

/** Maximum valid TCP port accepted by {@link AudioPluginConfig}. */
export const MAX_EXECUTOR_PORT = 65_535

/** Minimum audio bus volume (`0`). */
export const MIN_AUDIO_VOLUME = 0

/** Maximum audio bus volume (`100`). */
export const MAX_AUDIO_VOLUME = 100

/** Default initial `music` bus volume (`70`). */
export const DEFAULT_MUSIC_VOLUME = 70

/** Default initial `voice` bus volume (`100`). */
export const DEFAULT_VOICE_VOLUME = 100

/** Minimum supported ducking attenuation ratio (`0.05`). */
export const MIN_DUCKING_RATIO = 0.05

/** Maximum supported ducking attenuation ratio (`1`). */
export const MAX_DUCKING_RATIO = 1

/** Default ducking attenuation ratio applied to `music` while `voice` speaks (`0.3`). */
export const DEFAULT_DUCKING_RATIO = 0.3

/** Minimum silence hold before restoring `music` volume (`0ms`). */
export const MIN_DUCKING_RELEASE_DELAY_MS = 0

/** Maximum silence hold before restoring `music` volume (`3000ms`). */
export const MAX_DUCKING_RELEASE_DELAY_MS = 3_000

/** Default silence hold before restoring `music` volume (`350ms`). */
export const DEFAULT_DUCKING_RELEASE_DELAY_MS = 350

/** Default workspace-relative controlled directory storing SSRF-bridged HTTP(S) audio files. */
export const DEFAULT_HTTP_AUDIO_CACHE_DIR = 'data/cache/audio-http' as const

/** Default trusted workspace-relative directories permitted for `file://` playback. */
export const DEFAULT_ALLOWED_FILE_ROOTS: readonly string[] = Object.freeze([
  'data/cache/tts',
  DEFAULT_HTTP_AUDIO_CACHE_DIR,
  'data/jukebox',
  'data/music',
])

/** Exact Cordis event name emitted when playback finishes, stops, or errors on a bus. */
export const AUDIO_EVENT_ENDED = 'audio/ended' as const

/** Exact Cordis event name emitted at ~1Hz with bus playback progress. */
export const AUDIO_EVENT_PROGRESS = 'audio/progress' as const

/** Exact Cordis event name emitted when the native executor lifecycle state transitions. */
export const AUDIO_EVENT_EXECUTOR_STATE = 'audio/executor-state' as const

/** Volatile WebUI topic name carrying 30Hz RMS/Peak audio levels without ring-buffer storage. */
export const AUDIO_VOLATILE_LEVELS_TOPIC = 'audio.levels' as const

const HTTP_PROTOCOL = 'http:'
const HTTPS_PROTOCOL = 'https:'
const FILE_PROTOCOL = 'file:'
const LOCALHOST_HOSTNAME = 'localhost'
const NULL_BYTE_CHAR = '\0'
const ENCODED_NULL_BYTE_PATTERN = /%00/i

const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const HTTP_STATUS_GATEWAY_TIMEOUT = 504
const HTTP_STATUS_BAD_GATEWAY = 502

/**
 * Isolated dual audio buses managed by `@elysia-ai/plugin-audio` (`as const`).
 */
export const AudioChannel = {
  /** Background music / jukebox bus. */
  MUSIC: 'music',
  /** Spoken voice / TTS bus (triggers Auto-Ducking on `music`). */
  VOICE: 'voice',
} as const

/** Union of canonical {@link AudioChannel} values. */
export type AudioChannel = (typeof AudioChannel)[keyof typeof AudioChannel]

/**
 * Native audio executor lifecycle modes (`as const`).
 */
export const AudioExecutorMode = {
  /** Probe port, spawn local binary if needed, and restart with exponential backoff on crash. */
  MANAGED: 'managed',
  /** Connect to an externally started executor without spawning or killing processes. */
  ATTACH: 'attach',
} as const

/** Union of supported {@link AudioExecutorMode} values. */
export type AudioExecutorMode = (typeof AudioExecutorMode)[keyof typeof AudioExecutorMode]

/**
 * Supported encoded/raw audio payload formats accepted by `player.play`.
 */
export const AudioFormat = {
  MP3: 'mp3',
  WAV: 'wav',
  OGG: 'ogg',
  FLAC: 'flac',
  PCM: 'pcm',
  M4A: 'm4a',
  M4S: 'm4s',
  MP4: 'mp4',
  AAC: 'aac',
  OPUS: 'opus',
} as const

/** Union of supported {@link AudioFormat} literals. */
export type AudioFormat = (typeof AudioFormat)[keyof typeof AudioFormat]

/**
 * Terminal reasons emitted on {@link AudioEndedEvent}.
 */
export const AudioEndedReason = {
  COMPLETED: 'completed',
  STOPPED: 'stopped',
  ERROR: 'error',
} as const

/** Union of supported {@link AudioEndedReason} literals. */
export type AudioEndedReason = (typeof AudioEndedReason)[keyof typeof AudioEndedReason]

/**
 * Lifecycle states emitted on `audio/executor-state`.
 */
export const AudioExecutorState = {
  STOPPED: 'stopped',
  STARTING: 'starting',
  ONLINE: 'online',
  RECONNECTING: 'reconnecting',
  ERROR: 'error',
} as const

/** Union of supported {@link AudioExecutorState} literals. */
export type AudioExecutorState = (typeof AudioExecutorState)[keyof typeof AudioExecutorState]

/**
 * Structured error codes thrown by `@elysia-ai/plugin-audio`.
 */
export const AudioErrorCode = {
  INVALID_CHANNEL: 'RUNTIME_AUDIO_INVALID_CHANNEL',
  INVALID_ARGUMENT: 'RUNTIME_AUDIO_INVALID_ARGUMENT',
  INVALID_SOURCE: 'RUNTIME_AUDIO_INVALID_SOURCE',
  PATH_FORBIDDEN: 'RUNTIME_AUDIO_PATH_FORBIDDEN',
  HANDSHAKE_FAILED: 'RUNTIME_AUDIO_HANDSHAKE_FAILED',
  RPC_TIMEOUT: 'RUNTIME_AUDIO_RPC_TIMEOUT',
  RPC_ABORTED: 'RUNTIME_AUDIO_RPC_ABORTED',
  RPC_PROTOCOL_ERROR: 'RUNTIME_AUDIO_RPC_PROTOCOL_ERROR',
  RPC_REMOTE_ERROR: 'RUNTIME_AUDIO_RPC_REMOTE_ERROR',
  EXECUTOR_UNAVAILABLE: 'RUNTIME_AUDIO_EXECUTOR_UNAVAILABLE',
  EXECUTOR_START_FAILED: 'RUNTIME_AUDIO_EXECUTOR_START_FAILED',
  HTTP_BRIDGE_FAILED: 'RUNTIME_AUDIO_HTTP_BRIDGE_FAILED',
  TRANSCODE_FAILED: 'RUNTIME_AUDIO_TRANSCODE_FAILED',
} as const

/** Union of all {@link AudioErrorCode} values. */
export type AudioErrorCode = (typeof AudioErrorCode)[keyof typeof AudioErrorCode]

/**
 * Synchronous Zod v4 schema for Auto-Ducking parameters.
 */
export const AudioDuckingConfigSchema = z
  .object({
    /** Whether Auto-Ducking attenuates `music` while `voice` plays (defaults to `true`). */
    enabled: z.boolean().default(true).meta({
      title: '启用自动语音闪避 (Auto-Ducking)',
      description: '当 voice 语音播报时自动压低 music 音乐音量，播报结束后平滑恢复',
    }),
    /** Target `music` multiplier while ducked, within `[0.05, 1]` (defaults to `0.3`). */
    ratio: z
      .number()
      .min(MIN_DUCKING_RATIO)
      .max(MAX_DUCKING_RATIO)
      .default(DEFAULT_DUCKING_RATIO)
      .meta({
        title: '闪避衰减比例',
        description: '说话时背景音乐保留的音量倍率（默认 0.3 即压低至 30%）',
        widget: 'slider',
        visibleWhen: { field: 'ducking.enabled', op: 'eq', value: true },
      }),
    /** Silence duration in milliseconds before restoring `music` volume (defaults to `350`). */
    releaseDelayMs: z
      .number()
      .int()
      .min(MIN_DUCKING_RELEASE_DELAY_MS)
      .max(MAX_DUCKING_RELEASE_DELAY_MS)
      .default(DEFAULT_DUCKING_RELEASE_DELAY_MS)
      .meta({
        title: '恢复延迟时长',
        description: '语音停止后延迟恢复背景音量的平滑等待时长',
        unit: 'ms',
        visibleWhen: { field: 'ducking.enabled', op: 'eq', value: true },
      }),
  })
  .strict()
  .meta({
    title: '自动闪避策略',
  })

/**
 * Synchronous Zod v4 configuration schema for `@elysia-ai/plugin-audio`.
 *
 * Uses `.prefault({})` on nested `ducking` per Zod v4 rules and marks `token`
 * with `.meta({ secret: true })` so control-plane snapshots always mask it.
 */
export const AudioPluginConfig = z
  .object({
    /** Executor lifecycle mode: `managed` (default) or `attach`. */
    mode: z
      .enum([AudioExecutorMode.MANAGED, AudioExecutorMode.ATTACH])
      .default(AudioExecutorMode.MANAGED)
      .meta({
        title: '音频执行器托管模式',
        description: 'managed 由插件自动拉起并守护原生执行器；attach 连接外部已启动实例',
        widget: 'segmented',
        group: 'executor',
      }),
    /** Path to the native `elysia-audio-executor` binary used in `managed` mode. */
    executablePath: z
      .string()
      .default('')
      .meta({
        title: '原生执行器二进制路径',
        description: '留空时自动定位内置编译产物',
        group: 'executor',
        visibleWhen: { field: 'mode', op: 'eq', value: AudioExecutorMode.MANAGED },
      }),
    /** Loopback TCP port where the native audio executor listens (`0` for dynamic managed port, default `19277`). */
    port: z
      .union([
        z.literal(DYNAMIC_EXECUTOR_PORT),
        z.number().int().min(MIN_EXECUTOR_PORT).max(MAX_EXECUTOR_PORT),
      ])
      .default(DEFAULT_EXECUTOR_PORT)
      .meta({
        title: '本机控制端口',
        description: '音频执行器本机回环通信端口（0 表示动态分配）',
        group: 'executor',
      }),
    /** Optional Bearer authentication token (masked via `.meta({ secret: true })`). */
    token: z.string().optional().meta({
      title: '执行器鉴权令牌',
      secret: true,
      secretKeyHint: 'audio_executor_token',
      group: 'executor',
      advanced: true,
    }),
    /** Preferred audio output device identifier (`""` uses the OS default device). */
    deviceId: z.string().default('').meta({
      title: '音频输出设备 ID',
      description: '留空使用操作系统默认音频输出设备（如虚拟声卡名称）',
      group: 'mixer',
    }),
    /** Initial `music` bus volume in `[0, 100]` (defaults to `70`). */
    musicVolume: z
      .number()
      .int()
      .min(MIN_AUDIO_VOLUME)
      .max(MAX_AUDIO_VOLUME)
      .default(DEFAULT_MUSIC_VOLUME)
      .meta({
        title: '音乐总线初始音量 (music)',
        widget: 'slider',
        unit: '%',
        group: 'mixer',
      }),
    /** Initial `voice` bus volume in `[0, 100]` (defaults to `100`). */
    voiceVolume: z
      .number()
      .int()
      .min(MIN_AUDIO_VOLUME)
      .max(MAX_AUDIO_VOLUME)
      .default(DEFAULT_VOICE_VOLUME)
      .meta({
        title: '语音总线初始音量 (voice)',
        widget: 'slider',
        unit: '%',
        group: 'mixer',
      }),
    /** Auto-Ducking attenuation and release timing parameters. */
    ducking: AudioDuckingConfigSchema.prefault({}).meta({
      group: 'mixer',
    }),
    /** Whitelisted directories permitted for local `file://` audio playback. */
    allowedFileRoots: z
      .array(z.string().min(1))
      .default([...DEFAULT_ALLOWED_FILE_ROOTS])
      .meta({
        title: '允许播放的本地目录白名单',
        description: '限制 file:// 本地音频只允许从白名单目录内读取',
        group: 'advanced',
        advanced: true,
      }),
    /**
     * Optional local `ffmpeg` binary path used as a CLI WAV-transcoding fallback on platforms
     * without an OS AAC/MP4 decoder (e.g. Linux) or for `.opus` streams (`""` disables CLI fallback).
     */
    ffmpegPath: z.string().default('').meta({
      title: '可选 FFmpeg 兜底路径',
      description: '用于 Linux 或 .opus 流的 WAV 转码兜底（留空禁用 CLI 兜底）',
      group: 'advanced',
      advanced: true,
    }),
  })
  .strict()
  .meta({
    title: '双总线音频播放器配置',
    description: '配置原生音频执行器、music/voice 双通道初始音量、自动语音闪避与解码安全路径',
    uiGroups: [
      {
        id: 'mixer',
        title: '音量与语音闪避',
        description: '输出设备、双总线初始音量与 Auto-Ducking',
      },
      { id: 'executor', title: '原生执行器连接', description: '托管模式、端口与鉴权令牌' },
      {
        id: 'advanced',
        title: '本地目录白名单与解码',
        description: '本地文件安全边界与 FFmpeg 兜底',
        collapsed: true,
      },
    ],
  })
  .superRefine((value, ctx) => {
    if (value.mode === AudioExecutorMode.MANAGED && value.executablePath.trim().length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['executablePath'],
        message: 'Managed audio mode requires a non-empty executablePath',
      })
    }
    if (value.mode === AudioExecutorMode.ATTACH && value.port === DYNAMIC_EXECUTOR_PORT) {
      ctx.addIssue({
        code: 'custom',
        path: ['port'],
        message: 'Attach audio mode requires a concrete port greater than 0',
      })
    }
  })

/** Resolved validated Auto-Ducking configuration shape. */
export type AudioDuckingConfig = z.infer<typeof AudioDuckingConfigSchema>

/** Resolved validated configuration shape for `@elysia-ai/plugin-audio`. */
export type AudioPluginConfig = z.infer<typeof AudioPluginConfig>

/** Raw configuration input accepted by {@link AudioPluginConfig}. */
export type AudioPluginConfigInput = z.input<typeof AudioPluginConfig>

/**
 * Playback request submitted to {@link AudioServiceApi.play}.
 */
export interface AudioPlayRequest {
  /** Target isolated audio bus (`music` or `voice`). */
  readonly channel: AudioChannel
  /** Optional audio stream URL (`http://`, `https://`, or whitelisted `file://`). */
  readonly url?: string
  /** Optional base64-encoded audio payload (e.g. WAV/PCM/MP3 buffer). */
  readonly audioBase64?: string
  /** Optional audio format hint accompanying `url` or `audioBase64`. */
  readonly format?: AudioFormat
  /** Optional display title tracked on bus state. */
  readonly title?: string
  /** Optional HTTP headers forwarded when streaming from `http(s)://`. */
  readonly headers?: Readonly<Record<string, string>>
  /** Optional start offset in milliseconds. */
  readonly positionMs?: number
}

/**
 * Read-only runtime playback snapshot for a single audio bus.
 */
export interface AudioChannelState {
  /** Bus identifier (`music` or `voice`). */
  readonly channel: AudioChannel
  /** Whether audio is currently active on this bus. */
  readonly playing: boolean
  /** Whether playback on this bus is paused. */
  readonly paused: boolean
  /** Current track or utterance title (`""` when idle). */
  readonly title: string
  /** Current audio source URL (`""` when idle or inline base64). */
  readonly url: string
  /** User-configured bus volume in `[0, 100]`. */
  readonly volume: number
  /** Current playback cursor in milliseconds. */
  readonly positionMs: number
  /** Total media duration in milliseconds (`0` when unknown). */
  readonly durationMs: number
}

/**
 * Normalized instantaneous amplitude sample (`0..1`) for one audio bus.
 */
export interface AudioLevelSample {
  /** Root-mean-square amplitude in `[0, 1]`. */
  readonly rms: number
  /** Peak sample amplitude in `[0, 1]`. */
  readonly peak: number
}

/**
 * 30Hz dual-bus real-time audio level frame fanned out in memory and via volatile WebUI stream.
 */
export interface AudioLevelsFrame {
  /** Instantaneous amplitude sample for the `music` bus. */
  readonly music: AudioLevelSample
  /** Instantaneous amplitude sample for the `voice` bus. */
  readonly voice: AudioLevelSample
  /** Epoch timestamp in milliseconds when the frame was produced or received. */
  readonly ts: number
}

/**
 * Event emitted on `audio/ended` when playback terminates on a bus.
 */
export interface AudioEndedEvent {
  /** Canonical bus whose playback ended (`music` or `voice`). */
  readonly channel: AudioChannel
  /** Source URL of the ended item (`""` for inline base64 payloads). */
  readonly url: string
  /** Reason playback ended (`completed`, `stopped`, or `error`). */
  readonly reason: AudioEndedReason
  /** Optional executor-assigned monotonic playback identifier correlating `play` and `ended`. */
  readonly playbackId?: number
  /** Optional diagnostic error string when `reason === 'error'`. */
  readonly error?: string
}

/**
 * Event emitted on `audio/progress` (~1Hz) reporting bus playback position.
 */
export interface AudioProgressEvent {
  /** Canonical bus reporting progress (`music` or `voice`). */
  readonly channel: AudioChannel
  /** Current playback position in milliseconds. */
  readonly positionMs: number
  /** Known media duration in milliseconds (`0` when unavailable). */
  readonly durationMs: number
}

/**
 * Event emitted on `audio/executor-state` when the native audio executor state changes.
 */
export interface AudioExecutorStateEvent {
  /** New lifecycle state of the audio executor connection. */
  readonly state: AudioExecutorState
  /** Optional diagnostic detail explaining failures or reconnects. */
  readonly message?: string
}

/**
 * Hardware audio output device descriptor returned by `player.devices`.
 */
export interface AudioDeviceInfo {
  /** Platform-specific device identifier passed to `setDevice()`. */
  readonly id: string
  /** Human-readable hardware device name. */
  readonly name: string
  /** Whether this device is currently the OS default output device. */
  readonly isDefault: boolean
}

/**
 * Public service contract exposed on `ctx.audio` by `@elysia-ai/plugin-audio`.
 */
export interface AudioServiceApi {
  /** Whether the WS JSON-RPC 2.0 session with the audio executor is currently online. */
  readonly connected: boolean
  /** Start playback on the requested isolated bus (`music` or `voice`). */
  play(req: AudioPlayRequest): Promise<void>
  /** Stop playback on a single bus without affecting the sibling bus. */
  stop(channel: AudioChannel): Promise<void>
  /** Pause playback on a single bus without affecting the sibling bus. */
  pause(channel: AudioChannel): Promise<void>
  /** Resume paused playback on a single bus without affecting the sibling bus. */
  resume(channel: AudioChannel): Promise<void>
  /** Seek playback position in milliseconds on a single bus. */
  seek(channel: AudioChannel, positionMs: number): Promise<void>
  /** Set user volume (`0..100`) for a single bus, recalculating ducked output if active. */
  setVolume(channel: AudioChannel, volume: number): Promise<void>
  /** Select the preferred output device ID (`""` reverts to OS default). */
  setDevice(deviceId: string): Promise<void>
  /** Query available hardware output devices from the native executor. */
  listDevices(): Promise<readonly AudioDeviceInfo[]>
  /** Return an immutable snapshot of both `music` and `voice` bus states. */
  getState(): Readonly<Record<AudioChannel, AudioChannelState>>
  /** Subscribe to 30Hz in-memory RMS/Peak levels; auto-disposed with caller `ctx.effect`. */
  subscribeLevels(listener: (frame: AudioLevelsFrame) => void): Disposable
}

/**
 * Options for creating structured {@link ElysiaError} instances within `@elysia-ai/plugin-audio`.
 */
export interface CreateAudioErrorOptions {
  /** Machine-readable {@link AudioErrorCode}. */
  readonly code: AudioErrorCode
  /** Diagnostic message describing the failure. */
  readonly message: string
  /** Optional HTTP status code overriding the default mapping for `code`. */
  readonly httpStatus?: number
  /** Optional retryability flag overriding the default mapping for `code`. */
  readonly retryable?: boolean
  /** Optional structured diagnostic metadata. */
  readonly details?: Readonly<Record<string, unknown>>
  /** Optional underlying error cause. */
  readonly cause?: unknown
}

const DEFAULT_HTTP_STATUS_BY_CODE: Readonly<Record<AudioErrorCode, number>> = {
  [AudioErrorCode.INVALID_CHANNEL]: HTTP_STATUS_BAD_REQUEST,
  [AudioErrorCode.INVALID_ARGUMENT]: HTTP_STATUS_BAD_REQUEST,
  [AudioErrorCode.INVALID_SOURCE]: HTTP_STATUS_BAD_REQUEST,
  [AudioErrorCode.PATH_FORBIDDEN]: HTTP_STATUS_FORBIDDEN,
  [AudioErrorCode.HANDSHAKE_FAILED]: HTTP_STATUS_BAD_GATEWAY,
  [AudioErrorCode.RPC_TIMEOUT]: HTTP_STATUS_GATEWAY_TIMEOUT,
  [AudioErrorCode.RPC_ABORTED]: HTTP_STATUS_BAD_REQUEST,
  [AudioErrorCode.RPC_PROTOCOL_ERROR]: HTTP_STATUS_BAD_GATEWAY,
  [AudioErrorCode.RPC_REMOTE_ERROR]: HTTP_STATUS_BAD_GATEWAY,
  [AudioErrorCode.EXECUTOR_UNAVAILABLE]: HTTP_STATUS_SERVICE_UNAVAILABLE,
  [AudioErrorCode.EXECUTOR_START_FAILED]: HTTP_STATUS_SERVICE_UNAVAILABLE,
  [AudioErrorCode.HTTP_BRIDGE_FAILED]: HTTP_STATUS_BAD_GATEWAY,
  [AudioErrorCode.TRANSCODE_FAILED]: HTTP_STATUS_BAD_GATEWAY,
}

const DEFAULT_RETRYABLE_BY_CODE: Readonly<Record<AudioErrorCode, boolean>> = {
  [AudioErrorCode.INVALID_CHANNEL]: false,
  [AudioErrorCode.INVALID_ARGUMENT]: false,
  [AudioErrorCode.INVALID_SOURCE]: false,
  [AudioErrorCode.PATH_FORBIDDEN]: false,
  [AudioErrorCode.HANDSHAKE_FAILED]: false,
  [AudioErrorCode.RPC_TIMEOUT]: true,
  [AudioErrorCode.RPC_ABORTED]: false,
  [AudioErrorCode.RPC_PROTOCOL_ERROR]: false,
  [AudioErrorCode.RPC_REMOTE_ERROR]: false,
  [AudioErrorCode.EXECUTOR_UNAVAILABLE]: true,
  [AudioErrorCode.EXECUTOR_START_FAILED]: true,
  [AudioErrorCode.HTTP_BRIDGE_FAILED]: false,
  [AudioErrorCode.TRANSCODE_FAILED]: false,
}

/**
 * Format an unknown thrown value into a concise diagnostic message string.
 *
 * @param error - Unknown caught value.
 * @returns Human-readable error message.
 */
export function formatAudioErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Create a structured {@link ElysiaError} in {@link ErrorDomain.RUNTIME} for `@elysia-ai/plugin-audio`.
 *
 * @param options - Error code, diagnostic message, and optional status/details/cause.
 * @returns Structured {@link ElysiaError}.
 */
export function createAudioError(options: CreateAudioErrorOptions): ElysiaError {
  return new ElysiaError({
    code: options.code,
    domain: ErrorDomain.RUNTIME,
    message: options.message,
    httpStatus: options.httpStatus ?? DEFAULT_HTTP_STATUS_BY_CODE[options.code],
    retryable: options.retryable ?? DEFAULT_RETRYABLE_BY_CODE[options.code],
    details: options.details,
    cause: options.cause,
  })
}

/**
 * Validate a canonical audio channel identifier (`music` or `voice`).
 *
 * @param channel - Raw channel name (`'music'` or `'voice'`).
 * @returns Canonical {@link AudioChannel}.
 * @throws {ElysiaError} With code `RUNTIME_AUDIO_INVALID_CHANNEL` when unrecognized.
 */
export function normalizeAudioChannel(channel: string): AudioChannel {
  if (channel === AudioChannel.MUSIC || channel === AudioChannel.VOICE) {
    return channel
  }
  throw createAudioError({
    code: AudioErrorCode.INVALID_CHANNEL,
    message: `Unsupported audio channel "${channel}"; expected "music" or "voice"`,
    details: { channel },
  })
}

/**
 * Validate and round an audio bus volume integer within `[0, 100]`.
 *
 * @param volume - Candidate numeric volume value.
 * @returns Integer volume in `[0, 100]`.
 * @throws {ElysiaError} With code `RUNTIME_AUDIO_INVALID_ARGUMENT` if non-finite or out of range.
 */
export function validateAudioVolume(volume: number): number {
  if (!Number.isFinite(volume) || volume < MIN_AUDIO_VOLUME || volume > MAX_AUDIO_VOLUME) {
    throw createAudioError({
      code: AudioErrorCode.INVALID_ARGUMENT,
      message: `Audio volume must be a finite number within [${String(MIN_AUDIO_VOLUME)}, ${String(MAX_AUDIO_VOLUME)}]`,
      details: { volume },
    })
  }
  return Math.round(volume)
}

/**
 * Validate a non-negative playback offset in milliseconds.
 *
 * @param positionMs - Candidate offset in milliseconds.
 * @returns Rounded non-negative integer millisecond offset.
 * @throws {ElysiaError} With code `RUNTIME_AUDIO_INVALID_ARGUMENT` if non-finite or negative.
 */
export function validatePositionMs(positionMs: number): number {
  if (!Number.isFinite(positionMs) || positionMs < 0) {
    throw createAudioError({
      code: AudioErrorCode.INVALID_ARGUMENT,
      message: 'Audio positionMs must be a finite non-negative number',
      details: { positionMs },
    })
  }
  return Math.round(positionMs)
}

/**
 * Resolve configured `allowedFileRoots` against a workspace root directory into normalized absolute paths.
 *
 * @param allowedFileRoots - Relative or absolute directory entries from {@link AudioPluginConfig}.
 * @param baseDir - Workspace root directory used to resolve relative entries.
 * @returns Deduplicated frozen list of normalized absolute directory paths.
 */
export function resolveAllowedFileRoots(
  allowedFileRoots: readonly string[],
  baseDir: string,
): readonly string[] {
  const normalizedBase = path.resolve(baseDir)
  const resolvedList: string[] = []
  const seenKeys = new Set<string>()
  for (const entry of allowedFileRoots) {
    const trimmed = entry.trim()
    if (trimmed.length === 0) continue
    const absoluteDir = path.resolve(normalizedBase, trimmed)
    const dedupKey = process.platform === 'win32' ? absoluteDir.toLowerCase() : absoluteDir
    if (seenKeys.has(dedupKey)) continue
    seenKeys.add(dedupKey)
    resolvedList.push(absoluteDir)
  }
  return Object.freeze(resolvedList)
}

async function resolveCanonicalPath(targetPath: string): Promise<string> {
  const normalizedTarget = path.resolve(targetPath)
  const trailingSegments: string[] = []
  let currentPath = normalizedTarget

  while (true) {
    try {
      const canonicalAnchor = await realpath(currentPath)
      return trailingSegments.length === 0
        ? canonicalAnchor
        : path.join(canonicalAnchor, ...trailingSegments.reverse())
    } catch {
      const parentPath = path.dirname(currentPath)
      if (parentPath === currentPath) {
        return normalizedTarget
      }
      trailingSegments.push(path.basename(currentPath))
      currentPath = parentPath
    }
  }
}

async function isFilePathWithinAllowedRoots(
  candidatePath: string,
  allowedRoots: readonly string[],
): Promise<{ readonly isAllowed: boolean; readonly canonicalPath: string }> {
  const canonicalCandidate = await resolveCanonicalPath(candidatePath)

  for (const allowedRoot of allowedRoots) {
    const canonicalRoot = await resolveCanonicalPath(allowedRoot)
    const relativePath = path.relative(canonicalRoot, canonicalCandidate)
    if (relativePath.length > 0 && isPathInsideRoot(canonicalCandidate, canonicalRoot)) {
      return { isAllowed: true, canonicalPath: canonicalCandidate }
    }
  }

  return { isAllowed: false, canonicalPath: canonicalCandidate }
}

async function validateFileSourceUrl(
  parsedUrl: URL,
  rawUrl: string,
  allowedRoots: readonly string[],
): Promise<string> {
  const host = parsedUrl.hostname.toLowerCase()
  if (host.length > 0 && host !== LOCALHOST_HOSTNAME) {
    throw createAudioError({
      code: AudioErrorCode.PATH_FORBIDDEN,
      message: 'Remote or UNC hostnames are forbidden in file:// audio URLs',
      details: { url: rawUrl },
    })
  }

  let filePath: string
  try {
    filePath = fileURLToPath(parsedUrl)
  } catch (error: unknown) {
    throw createAudioError({
      code: AudioErrorCode.INVALID_SOURCE,
      message: `Malformed file:// audio URL "${rawUrl}"`,
      details: { url: rawUrl },
      cause: error,
    })
  }

  const containment = await isFilePathWithinAllowedRoots(filePath, allowedRoots)
  if (!containment.isAllowed) {
    throw createAudioError({
      code: AudioErrorCode.PATH_FORBIDDEN,
      message: 'Audio file:// path escapes allowed local audio directories',
      details: { url: rawUrl },
    })
  }

  return pathToFileURL(containment.canonicalPath).href
}

/**
 * Validate and normalize an audio source URL against protocol and local-directory allowlists.
 *
 * Permits `http://`, `https://`, and canonical `file://` URLs whose resolved real path stays
 * strictly inside `allowedRoots` (defending against `..`, percent-encoded traversal, UNC hosts,
 * null bytes, and symlink escapes).
 *
 * @param rawUrl - Candidate source URL supplied to `player.play`.
 * @param allowedRoots - Absolute directories permitted for `file://` playback.
 * @returns Normalized safe URL string ready to forward to the native audio executor.
 * @throws {ElysiaError} With `RUNTIME_AUDIO_INVALID_SOURCE` (400) or `RUNTIME_AUDIO_PATH_FORBIDDEN` (403).
 */
export async function validateAudioSourceUrl(
  rawUrl: string,
  allowedRoots: readonly string[],
): Promise<string> {
  const trimmedUrl = rawUrl.trim()
  if (
    trimmedUrl.length === 0 ||
    trimmedUrl.includes(NULL_BYTE_CHAR) ||
    ENCODED_NULL_BYTE_PATTERN.test(trimmedUrl)
  ) {
    throw createAudioError({
      code: AudioErrorCode.INVALID_SOURCE,
      message: 'Audio source URL must be a non-empty valid URL without null bytes',
    })
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(trimmedUrl)
  } catch (error: unknown) {
    throw createAudioError({
      code: AudioErrorCode.INVALID_SOURCE,
      message: `Invalid audio source URL "${trimmedUrl}"`,
      details: { url: trimmedUrl },
      cause: error,
    })
  }

  if (parsedUrl.protocol === FILE_PROTOCOL) {
    return validateFileSourceUrl(parsedUrl, trimmedUrl, allowedRoots)
  }

  if (parsedUrl.protocol === HTTP_PROTOCOL || parsedUrl.protocol === HTTPS_PROTOCOL) {
    return parsedUrl.href
  }

  throw createAudioError({
    code: AudioErrorCode.INVALID_SOURCE,
    message: `Disallowed audio URL protocol "${parsedUrl.protocol}"; expected http:, https:, or whitelisted file:`,
    details: { protocol: parsedUrl.protocol },
  })
}
