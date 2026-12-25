/**
 * Dual-bus native audio service (`AudioService` / `ctx.audio`) for `@elysia-ai/plugin-audio`.
 *
 * Manages isolated `music` and `voice` buses over a managed or attached C++ audio
 * executor, smooth Auto-Ducking with generation-fenced race protection, DNS-pinning
 * SSRF-safe HTTP(S) audio bridging into a controlled local cache directory, strict
 * `file://` allowlist path validation, pure in-memory 30Hz level fan-out
 * (`subscribeLevels`), and optional soft-probed WebUI integration using
 * `broadcastVolatile('audio.levels', frame)` without touching the ordered ring buffer.
 */

import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type Context,
  type Disposable,
  definePlugin,
  ElysiaError,
  isPlainRecord,
  type OutboundDnsLookupFn,
  type PluginDefinition,
  Service,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import {
  AUDIO_EVENT_ENDED,
  AUDIO_EVENT_EXECUTOR_STATE,
  AUDIO_EVENT_PROGRESS,
  AUDIO_SERVICE_KEY,
  AUDIO_VOLATILE_LEVELS_TOPIC,
  AudioChannel,
  type AudioChannelState,
  type AudioDeviceInfo,
  type AudioEndedEvent,
  AudioEndedReason,
  AudioErrorCode,
  AudioExecutorState,
  type AudioExecutorStateEvent,
  type AudioFormat,
  type AudioLevelsFrame,
  type AudioPlayRequest,
  AudioPluginConfig,
  type AudioPluginConfigInput,
  type AudioProgressEvent,
  type AudioServiceApi,
  createAudioError,
  DEFAULT_HTTP_AUDIO_CACHE_DIR,
  formatAudioErrorMessage,
  MAX_AUDIO_VOLUME,
  MIN_AUDIO_VOLUME,
  normalizeAudioChannel,
  resolveAllowedFileRoots,
  validateAudioSourceUrl,
  validateAudioVolume,
  validatePositionMs,
} from './config.ts'
import { AutoDuckingController } from './ducking.ts'
import {
  type FfmpegExecFileFn,
  needsFfmpegTranscode,
  transcodeAudioFileToWav,
} from './ffmpeg-transcoder.ts'
import { HttpAudioBridge, inferAudioFormatFromUrl, isHttpAudioUrl } from './http-audio-bridge.ts'
import { ExecutorProcessManager, type PortProbeFn, type ProcessSpawnFn } from './process-manager.ts'
import { AudioRpcClient, ExecutorRpcMethod, JSONRPC_METHOD_NOT_FOUND_CODE } from './rpc-client.ts'

const AUDIO_LOGGER_SCOPE = 'plugin-audio'
const AUDIO_SERVICE_EFFECT_LABEL = 'plugin-audio:service'
const AUDIO_LEVELS_EFFECT_LABEL = 'plugin-audio:levels-subscriber'
const AUDIO_EXECUTOR_SECRET_KEY = 'audio.executor_token'
const WEBUI_SERVICE_KEY = 'webui'
const INTERNAL_SERVICE_EVENT = 'internal/service'
const GENERATED_TOKEN_BYTES = 24
const WEBUI_RPC_NAMESPACE = 'audio'
const WEBUI_RPC_ACCESS_OWNER = 'owner' as const
const WEBUI_RPC_ACCESS_OBSERVER = 'observer' as const
const MAX_BRIDGED_URL_ALIASES = 64
const ALL_AUDIO_CHANNELS: readonly AudioChannel[] = [AudioChannel.MUSIC, AudioChannel.VOICE]
const FILE_URL_PREFIX = 'file:'
const RPC_FIELD_PLAYBACK_ID = 'playbackId'
const RPC_FIELD_DURATION_MS = 'durationMs'

const AudioChannelParamSchema = z.enum([AudioChannel.MUSIC, AudioChannel.VOICE])

const EmptyRpcInputSchema = z.object({}).strict().prefault({})

const SetVolumeRpcInputSchema = z
  .object({
    channel: AudioChannelParamSchema,
    volume: z.number().min(MIN_AUDIO_VOLUME).max(MAX_AUDIO_VOLUME),
  })
  .strict()

const SetDeviceRpcInputSchema = z
  .object({
    deviceId: z.string(),
  })
  .strict()

const RpcOkOutputSchema = z.object({ ok: z.literal(true) }).strict()

const AudioChannelStateOutputSchema = z.object({
  channel: z.enum([AudioChannel.MUSIC, AudioChannel.VOICE]),
  playing: z.boolean(),
  paused: z.boolean(),
  title: z.string(),
  url: z.string(),
  volume: z.number(),
  positionMs: z.number(),
  durationMs: z.number(),
})

const AudioStateOutputSchema = z.object({
  music: AudioChannelStateOutputSchema,
  voice: AudioChannelStateOutputSchema,
})

const AudioDeviceListOutputSchema = z
  .object({
    items: z.array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          isDefault: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict()

/**
 * Structural RPC method registration contract compatible with `ctx.webui.registerRpc`
 * without importing `@elysia-ai/webui` across the L6 plugin dependency boundary.
 */
export interface WebuiRpcMethodSpecLike<TInput = unknown, TOutput = unknown> {
  /** Logical RPC namespace (`audio`). */
  readonly namespace: string
  /** Method name within the namespace. */
  readonly method: string
  /** Human-readable RPC summary for control-plane capability manifests. */
  readonly summary: string
  /** Required control-plane RBAC role (`owner` or `observer`). */
  readonly access?: 'owner' | 'observer'
  /** Service keys checked to mark availability in the WebUI manifest. */
  readonly requiresServices?: readonly string[]
  /** Synchronous Zod input validator. */
  readonly input: z.ZodType<TInput>
  /** Synchronous Zod output validator. */
  readonly output: z.ZodType<TOutput>
  /** Request handler returning the validated output payload. */
  readonly handler: (input: TInput) => Promise<TOutput> | TOutput
}

/**
 * Minimal structural seam probed softly via `ctx.get('webui', true)`.
 */
export interface WebuiAudioSeam {
  /** Broadcast high-frequency volatile frames without sequence numbering or ring buffering. */
  broadcastVolatile?(topic: string, payload: unknown): void
  /** Register typed HTTP RPC endpoints scoped to the caller plugin lifecycle. */
  registerRpc?<TInput, TOutput>(spec: WebuiRpcMethodSpecLike<TInput, TOutput>): Disposable
}

/**
 * Optional runtime overrides accepted by {@link AudioService} and {@link createAudioPlugin}
 * for deterministic tests, headless native execution, or custom workspace paths.
 */
export interface AudioServiceRuntimeOptions {
  /** Workspace root directory used to resolve relative `allowedFileRoots` (defaults to `process.cwd()`). */
  readonly rootDir?: string
  /** Loopback host override (defaults to `'127.0.0.1'`). */
  readonly host?: string
  /** When `true`, passes `--null-audio` when spawning `elysia-audio-executor`. */
  readonly isNullAudio?: boolean
  /** Controlled temporary cache directory for bridged HTTP(S) audio (defaults to `'data/cache/audio-http'`). */
  readonly httpCacheDir?: string
  /** Opt-in permitting loopback HTTP(S) targets (`127.0.0.1`/`localhost`/`::1`) in the HTTP bridge (defaults to `false`). */
  readonly allowHttpLoopback?: boolean
  /** Hard byte limit for bridged HTTP(S) audio downloads (defaults to `64 MiB`). */
  readonly httpAudioMaxBytes?: number
  /** Total fetch timeout in milliseconds for bridged HTTP(S) audio downloads (defaults to `30000`). */
  readonly httpAudioTimeoutMs?: number
  /** Optional custom DNS lookup override for the HTTP audio SSRF guard. */
  readonly httpDnsLookup?: OutboundDnsLookupFn
  /** Optional pre-configured {@link HttpAudioBridge} overriding default construction. */
  readonly httpAudioBridge?: HttpAudioBridge
  /** Per-call RPC timeout override in milliseconds. */
  readonly rpcTimeoutMs?: number
  /** Handshake timeout override in milliseconds. */
  readonly handshakeTimeoutMs?: number
  /** Periodic `system.ping` heartbeat interval override in milliseconds. */
  readonly heartbeatIntervalMs?: number
  /** Per-ping timeout override in milliseconds. */
  readonly heartbeatTimeoutMs?: number
  /** Consecutive ping failure threshold override. */
  readonly maxConsecutivePingFailures?: number
  /** Managed startup port probe interval override in milliseconds. */
  readonly probeIntervalMs?: number
  /** Managed startup timeout override in milliseconds. */
  readonly startupTimeoutMs?: number
  /** Graceful shutdown timeout override in milliseconds. */
  readonly shutdownTimeoutMs?: number
  /** Crash recovery initial backoff delay override in milliseconds. */
  readonly reconnectBaseDelayMs?: number
  /** Crash recovery maximum backoff ceiling override in milliseconds. */
  readonly reconnectMaxDelayMs?: number
  /** Ducking attack ramp duration override in milliseconds. */
  readonly attackFadeMs?: number
  /** Ducking release ramp duration override in milliseconds. */
  readonly releaseFadeMs?: number
  /** Ducking interpolation step interval override in milliseconds. */
  readonly fadeStepMs?: number
  /** Injectable TCP port probe hook. */
  readonly probePort?: PortProbeFn
  /** Injectable child-process spawn hook. */
  readonly spawnProcess?: ProcessSpawnFn
  /** Optional injectable `ffmpeg` execFile hook for deterministic transcoding tests. */
  readonly ffmpegExecFile?: FfmpegExecFileFn
  /** Optional `ffmpeg` transcode timeout override in milliseconds. */
  readonly ffmpegTranscodeTimeoutMs?: number
  /** Injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
}

interface InFlightPlayState {
  readonly generation: number
  readonly logicalUrl: string
  readonly executorUrl: string
  readonly bridgedFilePath: string | null
  hasPreviousEnded: boolean
  hasNewPlayEndedEarly: boolean
}

interface MutableAudioChannelState {
  readonly channel: AudioChannel
  playGeneration: number
  pendingPlaySequence: number
  playbackId: number
  lastStoppedPlaybackId: number
  inFlightPlay: InFlightPlayState | null
  isPlaying: boolean
  isPaused: boolean
  title: string
  url: string
  executorUrl: string
  bridgedFilePath: string | null
  volume: number
  positionMs: number
  durationMs: number
}

interface BridgedUrlAlias {
  readonly originalUrl: string
  readonly filePath: string
}

interface PreparedPlaySource {
  readonly logicalUrl: string
  readonly executorUrl: string
  readonly bridgedFilePath: string | null
  readonly validatedBase64: string | undefined
  readonly format: AudioFormat | undefined
  readonly shouldForwardHeaders: boolean
}

declare module '@elysia-ai/kernel' {
  interface Context {
    /** Dual-bus native audio player service (`music` / `voice`, Auto-Ducking, 30Hz levels). */
    audio: AudioServiceApi
  }

  interface Events {
    /** Emitted when a track or voice utterance completes, stops, or errors. */
    [AUDIO_EVENT_ENDED](event: AudioEndedEvent): void
    /** Emitted at ~1Hz reporting current playback progress on a bus. */
    [AUDIO_EVENT_PROGRESS](event: AudioProgressEvent): void
    /** Emitted whenever the native audio executor changes lifecycle state. */
    [AUDIO_EVENT_EXECUTOR_STATE](event: AudioExecutorStateEvent): void
  }
}

function createInitialChannelState(
  channel: AudioChannel,
  volume: number,
): MutableAudioChannelState {
  return {
    channel,
    playGeneration: 0,
    pendingPlaySequence: 0,
    playbackId: 0,
    lastStoppedPlaybackId: 0,
    inFlightPlay: null,
    isPlaying: false,
    isPaused: false,
    title: '',
    url: '',
    executorUrl: '',
    bridgedFilePath: null,
    volume,
    positionMs: 0,
    durationMs: 0,
  }
}

function freezeChannelState(state: MutableAudioChannelState): AudioChannelState {
  return Object.freeze({
    channel: state.channel,
    playing: state.isPlaying,
    paused: state.isPaused,
    title: state.title,
    url: state.url,
    volume: state.volume,
    positionMs: state.positionMs,
    durationMs: state.durationMs,
  })
}

function resetChannelPlayback(state: MutableAudioChannelState): void {
  state.inFlightPlay = null
  state.isPlaying = false
  state.isPaused = false
  state.playbackId = 0
  state.title = ''
  state.url = ''
  state.executorUrl = ''
  state.bridgedFilePath = null
  state.positionMs = 0
  state.durationMs = 0
}

function markActiveTrackEnded(state: MutableAudioChannelState): void {
  state.isPlaying = false
  state.isPaused = false
  state.playbackId = 0
  state.positionMs = 0
  state.executorUrl = ''
  state.bridgedFilePath = null
}

function readPositiveIntField(rawResult: unknown, fieldName: string): number | undefined {
  if (!isPlainRecord(rawResult)) return undefined
  const candidate = rawResult[fieldName]
  return typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0
    ? candidate
    : undefined
}

function readPositiveRoundedField(rawResult: unknown, fieldName: string): number | undefined {
  if (!isPlainRecord(rawResult)) return undefined
  const candidate = rawResult[fieldName]
  return typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0
    ? Math.round(candidate)
    : undefined
}

function isUrlMatch(
  candidateUrl: string,
  resolvedEventUrl: string,
  executorUrl: string,
  logicalUrl: string,
): boolean {
  if (executorUrl.length === 0 && logicalUrl.length === 0) return false
  return (
    candidateUrl === executorUrl || candidateUrl === logicalUrl || resolvedEventUrl === logicalUrl
  )
}

function isStaleStoppedPlaybackId(bus: MutableAudioChannelState, event: AudioEndedEvent): boolean {
  return (
    event.playbackId !== undefined &&
    event.reason === AudioEndedReason.STOPPED &&
    bus.lastStoppedPlaybackId > 0 &&
    event.playbackId <= bus.lastStoppedPlaybackId
  )
}

function isEndedEventForInFlightPlay(
  bus: MutableAudioChannelState,
  inFlight: InFlightPlayState,
  event: AudioEndedEvent,
  resolvedEventUrl: string,
): boolean {
  if (isStaleStoppedPlaybackId(bus, event)) return false

  if (!bus.isPlaying) {
    if (event.url.length === 0) return true
    return isUrlMatch(event.url, resolvedEventUrl, inFlight.executorUrl, inFlight.logicalUrl)
  }

  // While previous track A stays on `bus`, only treat the event as B's early end when it
  // unambiguously identifies a newer playbackId or B's distinct URL.
  if (event.playbackId !== undefined && bus.playbackId > 0) {
    return event.playbackId > bus.playbackId
  }
  const isMatchingNewUrl =
    event.url.length > 0 &&
    isUrlMatch(event.url, resolvedEventUrl, inFlight.executorUrl, inFlight.logicalUrl)
  const isDistinctFromActive =
    event.url !== bus.executorUrl && event.url !== bus.url && resolvedEventUrl !== bus.url
  return isMatchingNewUrl && isDistinctFromActive
}

function parseDeviceListResult(rawResult: unknown): readonly AudioDeviceInfo[] {
  const rawList = Array.isArray(rawResult)
    ? rawResult
    : isPlainRecord(rawResult) && Array.isArray(rawResult.devices)
      ? rawResult.devices
      : null

  if (rawList === null) {
    throw createAudioError({
      code: AudioErrorCode.RPC_PROTOCOL_ERROR,
      message: 'Executor player.devices returned an unexpected payload shape',
    })
  }

  const parsed: AudioDeviceInfo[] = []
  for (const rawDevice of rawList) {
    if (
      !isPlainRecord(rawDevice) ||
      typeof rawDevice.id !== 'string' ||
      typeof rawDevice.name !== 'string'
    ) {
      continue
    }
    parsed.push(
      Object.freeze({
        id: rawDevice.id,
        name: rawDevice.name,
        isDefault: Boolean(rawDevice.isDefault),
      }),
    )
  }
  return Object.freeze(parsed)
}

function isMethodNotFoundError(error: unknown): boolean {
  return (
    ElysiaError.is(error) &&
    error.code === AudioErrorCode.RPC_REMOTE_ERROR &&
    error.details?.rpcCode === JSONRPC_METHOD_NOT_FOUND_CODE
  )
}

function isOfflineExecutorState(state: AudioExecutorState): boolean {
  return (
    state === AudioExecutorState.ERROR ||
    state === AudioExecutorState.RECONNECTING ||
    state === AudioExecutorState.STOPPED
  )
}

function validateBase64Payload(rawBase64: string): string {
  const trimmed = rawBase64.trim()
  if (trimmed.length === 0) {
    throw createAudioError({
      code: AudioErrorCode.INVALID_SOURCE,
      message: 'audioBase64 must be a non-empty base64 string',
    })
  }
  return trimmed
}

function isEndedEventMatchingActiveBus(
  bus: MutableAudioChannelState,
  event: AudioEndedEvent,
  resolvedEventUrl: string,
): boolean {
  if (event.playbackId !== undefined) {
    if (bus.playbackId > 0) {
      return event.playbackId === bus.playbackId
    }
    if (isStaleStoppedPlaybackId(bus, event)) {
      return false
    }
  }
  if (event.url.length === 0) return true
  return isUrlMatch(event.url, resolvedEventUrl, bus.executorUrl, bus.url)
}

/**
 * Authoritative L6 database-free audio service registered on `ctx.audio`.
 *
 * Strong dependency is strictly `['config']` with zero database or platform adapter
 * coupling; optional WebUI integration is soft-probed via `ctx.get('webui', true)`.
 */
export class AudioService extends Service implements AudioServiceApi {
  /** Authoritative Cordis service key mounted at `ctx.audio`. */
  static readonly provide = AUDIO_SERVICE_KEY
  /** Strong dependency ensuring `ctx.config` is `ACTIVE` before startup (0 DB tables). */
  static readonly inject = ['config'] as const
  /** Synchronous Zod v4 plugin configuration schema. */
  static readonly Config = AudioPluginConfig

  // Cordis wraps Service instances in a caller-tracking Proxy; TS `private` fields stay Proxy-safe.
  private readonly serviceCtx: Context
  private readonly config: AudioPluginConfig
  private readonly runtimeOptions: AudioServiceRuntimeOptions
  private readonly allowedFileRoots: readonly string[]
  private readonly httpBridge: HttpAudioBridge
  private readonly busState: Record<AudioChannel, MutableAudioChannelState>
  private readonly ducking: AutoDuckingController
  private readonly levelSubscribers = new Set<(frame: AudioLevelsFrame) => void>()
  private readonly pendingBridgeControllers: Record<AudioChannel, AbortController | null> = {
    [AudioChannel.MUSIC]: null,
    [AudioChannel.VOICE]: null,
  }
  private readonly bridgedUrlAliases = new Map<string, BridgedUrlAlias>()

  private activeDeviceId: string
  private executorGeneration = 1
  private hasActiveExecutorSession = false
  private isDisposed = false
  private rpcClient: AudioRpcClient | null = null
  private processManager: ExecutorProcessManager | null = null
  private boundWebui: WebuiAudioSeam | null = null
  private detachFromWebui: Disposable | null = null

  /**
   * Construct a new {@link AudioService} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Owning service context with `config` injected.
   * @param rawConfig - Plugin configuration parsed through {@link AudioPluginConfig}.
   * @param runtimeOptions - Optional workspace path, HTTP bridge, timer, and process hook overrides.
   */
  constructor(
    ctx: Context,
    rawConfig?: AudioPluginConfigInput,
    runtimeOptions?: AudioServiceRuntimeOptions,
  ) {
    super(ctx, AudioService.provide)
    this.serviceCtx = ctx
    this.config = AudioPluginConfig.parse(rawConfig ?? {})
    this.runtimeOptions = runtimeOptions ?? {}
    this.activeDeviceId = this.config.deviceId

    const rootDir = this.runtimeOptions.rootDir ?? process.cwd()
    const httpCacheDir =
      this.runtimeOptions.httpAudioBridge?.directory ??
      path.resolve(rootDir, this.runtimeOptions.httpCacheDir ?? DEFAULT_HTTP_AUDIO_CACHE_DIR)

    this.allowedFileRoots = resolveAllowedFileRoots(
      [...this.config.allowedFileRoots, httpCacheDir],
      rootDir,
    )
    this.httpBridge =
      this.runtimeOptions.httpAudioBridge ??
      new HttpAudioBridge({
        cacheDir: httpCacheDir,
        maxBytes: this.runtimeOptions.httpAudioMaxBytes,
        timeoutMs: this.runtimeOptions.httpAudioTimeoutMs,
        allowLoopback: this.runtimeOptions.allowHttpLoopback,
        lookupFn: this.runtimeOptions.httpDnsLookup,
        now: this.runtimeOptions.now,
        onWarning: (message, details) => {
          this.serviceCtx.logger(AUDIO_LOGGER_SCOPE).warn(details ?? {}, message)
        },
      })
    this.busState = {
      [AudioChannel.MUSIC]: createInitialChannelState(AudioChannel.MUSIC, this.config.musicVolume),
      [AudioChannel.VOICE]: createInitialChannelState(AudioChannel.VOICE, this.config.voiceVolume),
    }
    this.ducking = new AutoDuckingController({
      config: this.config.ducking,
      initialMusicVolume: this.config.musicVolume,
      attackFadeMs: this.runtimeOptions.attackFadeMs,
      releaseFadeMs: this.runtimeOptions.releaseFadeMs,
      fadeStepMs: this.runtimeOptions.fadeStepMs,
      onMusicVolumeRamp: (effectiveVolume) => this.pushDuckedMusicVolume(effectiveVolume),
      onRampError: (error, targetVolume) => {
        this.serviceCtx
          .logger(AUDIO_LOGGER_SCOPE)
          .warn(
            { err: error, targetVolume },
            'failed to apply smooth auto-ducking music volume update',
          )
      },
    })
  }

  /** Whether the underlying WS JSON-RPC 2.0 executor session is currently online. */
  get connected(): boolean {
    return this.rpcClient?.isConnected ?? false
  }

  /**
   * Initialize the controlled HTTP audio cache directory, start the managed/attached
   * audio executor, register optional WebUI RPCs, and bind graceful shutdown + resource
   * cleanup to `serviceCtx.effect`.
   */
  async [Service.init](): Promise<void> {
    this.isDisposed = false
    await this.serviceCtx.effect(async () => {
      await this.httpBridge.ensureCacheDir()
      await this.httpBridge.sweepExpiredFiles()

      const token = this.resolveExecutorToken()
      const rpcClient = this.createRpcClient(token)
      const processManager = this.createProcessManager(token, rpcClient)
      this.rpcClient = rpcClient
      this.processManager = processManager

      try {
        await processManager.start()
      } catch (error: unknown) {
        this.rpcClient = null
        this.processManager = null
        throw error
      }

      const disposeWebuiListener = this.attachWebuiLifecycleListener()
      this.syncWebuiBindings()
      this.serviceCtx
        .logger(AUDIO_LOGGER_SCOPE)
        .info(
          { port: processManager.boundPort, mode: this.config.mode },
          'audio executor service online',
        )

      return async () => {
        this.isDisposed = true
        disposeWebuiListener()
        this.unbindWebui()
        this.cancelAllPendingHttpBridges()
        this.httpBridge.abortAll()
        this.ducking.dispose()
        this.levelSubscribers.clear()
        await processManager.stop()
        this.resetAllBusPlayback()
        await this.httpBridge.dispose()
        this.bridgedUrlAliases.clear()
        this.rpcClient = null
        this.processManager = null
      }
    }, AUDIO_SERVICE_EFFECT_LABEL)
  }

  /**
   * Start audio playback on a single isolated bus (`music` or `voice`).
   *
   * Reserves `bus.pendingPlaySequence` synchronously before the first `await` so a
   * concurrent `stop()` or newer `play()` aborts validation, HTTP bridging, and FFmpeg
   * transcoding without ever issuing a stale `player.play` RPC. Defers overwriting active
   * bus metadata until `player.play` succeeds so a failed replacement preserves the
   * currently playing track and active Auto-Ducking in sync with the native executor.
   *
   * @param req - Playback request specifying channel and audio source.
   */
  async play(req: AudioPlayRequest): Promise<void> {
    const channel = normalizeAudioChannel(req.channel)
    const validatedPositionMs =
      req.positionMs !== undefined ? validatePositionMs(req.positionMs) : undefined
    const validatedBase64 = this.validatePlayRequestInputs(req)

    const bus = this.busState[channel]
    const playSequence = ++bus.pendingPlaySequence
    this.cancelPendingHttpBridge(channel)
    const pendingController = new AbortController()
    this.pendingBridgeControllers[channel] = pendingController

    let prepared: PreparedPlaySource
    try {
      prepared = await this.preparePlaySource(
        bus,
        playSequence,
        req,
        validatedBase64,
        pendingController.signal,
      )
    } finally {
      if (this.pendingBridgeControllers[channel] === pendingController) {
        this.pendingBridgeControllers[channel] = null
      }
    }

    let rpcClient: AudioRpcClient
    try {
      this.assertPlaySequenceCurrent(
        bus,
        playSequence,
        pendingController.signal,
        'Audio play request was superseded before RPC dispatch',
      )
      rpcClient = this.requireRpcClient()
    } catch (error: unknown) {
      await this.cleanupPreparedBridgedFile(prepared)
      throw error
    }

    await this.executePlayRpc(channel, bus, req, prepared, validatedPositionMs, rpcClient)
  }

  /**
   * Stop playback on one bus without disturbing the sibling bus, cancelling any
   * in-flight source preparation or HTTP audio download and cleaning up bridged files.
   *
   * @param channel - Target bus (`music` or `voice`).
   */
  async stop(channel: AudioChannel): Promise<void> {
    const normalizedChannel = normalizeAudioChannel(channel)
    const bus = this.busState[normalizedChannel]
    bus.pendingPlaySequence += 1
    this.cancelPendingHttpBridge(normalizedChannel)
    const stopGeneration = ++bus.playGeneration
    bus.inFlightPlay = null
    const activeBridgedFilePath = bus.bridgedFilePath
    if (bus.playbackId > 0) {
      bus.lastStoppedPlaybackId = Math.max(bus.lastStoppedPlaybackId, bus.playbackId)
    }

    await this.requireRpcClient().call(ExecutorRpcMethod.PLAYER_STOP, {
      channel: normalizedChannel,
    })

    if (bus.playGeneration === stopGeneration) {
      resetChannelPlayback(bus)
      if (normalizedChannel === AudioChannel.VOICE) {
        this.ducking.onVoiceEnd()
      }
    }
    if (activeBridgedFilePath !== null && bus.bridgedFilePath !== activeBridgedFilePath) {
      await this.httpBridge.cleanupFile(activeBridgedFilePath)
    }
  }

  /**
   * Pause playback on one bus without disturbing the sibling bus.
   *
   * @param channel - Target bus (`music` or `voice`).
   */
  async pause(channel: AudioChannel): Promise<void> {
    const normalizedChannel = normalizeAudioChannel(channel)
    await this.requireRpcClient().call(ExecutorRpcMethod.PLAYER_PAUSE, {
      channel: normalizedChannel,
    })
    if (this.busState[normalizedChannel].isPlaying) {
      this.busState[normalizedChannel].isPaused = true
    }
    if (normalizedChannel === AudioChannel.VOICE) {
      this.ducking.onVoiceEnd()
    }
  }

  /**
   * Resume paused playback on one bus without disturbing the sibling bus.
   *
   * @param channel - Target bus (`music` or `voice`).
   */
  async resume(channel: AudioChannel): Promise<void> {
    const normalizedChannel = normalizeAudioChannel(channel)
    await this.requireRpcClient().call(ExecutorRpcMethod.PLAYER_RESUME, {
      channel: normalizedChannel,
    })
    this.busState[normalizedChannel].isPaused = false
    if (normalizedChannel === AudioChannel.VOICE && this.busState[normalizedChannel].isPlaying) {
      this.ducking.onVoiceStart()
    }
  }

  /**
   * Seek the playback cursor on a single bus.
   *
   * @param channel - Target bus (`music` or `voice`).
   * @param positionMs - Non-negative target position in milliseconds.
   */
  async seek(channel: AudioChannel, positionMs: number): Promise<void> {
    const normalizedChannel = normalizeAudioChannel(channel)
    const validatedPositionMs = validatePositionMs(positionMs)
    await this.requireRpcClient().call(ExecutorRpcMethod.PLAYER_SEEK, {
      channel: normalizedChannel,
      positionMs: validatedPositionMs,
    })
    this.busState[normalizedChannel].positionMs = validatedPositionMs
  }

  /**
   * Update user volume (`0..100`) on a single bus.
   *
   * When adjusting `music` during active ducking, updates `userMusicVolume` and
   * immediately dispatches the proportionally ducked output volume to the executor.
   *
   * @param channel - Target bus (`music` or `voice`).
   * @param volume - New user volume in `[0, 100]`.
   */
  async setVolume(channel: AudioChannel, volume: number): Promise<void> {
    const normalizedChannel = normalizeAudioChannel(channel)
    const validatedVolume = validateAudioVolume(volume)
    const rpcClient = this.requireRpcClient()
    const effectiveVolume =
      normalizedChannel === AudioChannel.MUSIC
        ? this.ducking.setUserMusicVolume(validatedVolume)
        : validatedVolume

    this.busState[normalizedChannel].volume = validatedVolume
    await rpcClient.call(ExecutorRpcMethod.PLAYER_VOLUME, {
      channel: normalizedChannel,
      volume: effectiveVolume,
    })
  }

  /**
   * Set the preferred audio output device identifier (`""` selects OS default).
   *
   * Updates the device used on subsequent `player.play` calls and hot-switches the
   * executor immediately when the executor supports `player.device`.
   *
   * @param deviceId - Hardware device identifier from {@link listDevices}.
   */
  async setDevice(deviceId: string): Promise<void> {
    const rpcClient = this.requireRpcClient()
    this.activeDeviceId = deviceId
    try {
      await rpcClient.call(ExecutorRpcMethod.PLAYER_DEVICE, { deviceId })
    } catch (error: unknown) {
      if (!isMethodNotFoundError(error)) {
        throw error
      }
    }
  }

  /**
   * Query available hardware output devices from the native audio executor.
   *
   * @returns Frozen list of {@link AudioDeviceInfo} records.
   */
  async listDevices(): Promise<readonly AudioDeviceInfo[]> {
    const rawResult = await this.requireRpcClient().call(ExecutorRpcMethod.PLAYER_DEVICES, {})
    return parseDeviceListResult(rawResult)
  }

  /**
   * Return an immutable read-only snapshot of both `music` and `voice` bus states.
   *
   * @returns Frozen dual-bus state map.
   */
  getState(): Readonly<Record<AudioChannel, AudioChannelState>> {
    return Object.freeze({
      [AudioChannel.MUSIC]: freezeChannelState(this.busState[AudioChannel.MUSIC]),
      [AudioChannel.VOICE]: freezeChannelState(this.busState[AudioChannel.VOICE]),
    })
  }

  /**
   * Subscribe to ~30Hz real-time RMS/Peak levels via pure in-memory fan-out.
   *
   * Automatically attaches cleanup to the caller's `ctx.effect` so unloading a
   * consumer plugin (such as `plugin-live2d`) never leaks subscriptions.
   *
   * @param listener - Synchronous callback invoked on each incoming {@link AudioLevelsFrame}.
   * @returns Synchronous idempotent {@link Disposable}.
   */
  subscribeLevels(listener: (frame: AudioLevelsFrame) => void): Disposable {
    let isDisposed = false
    const disposeEffect = this.ctx.effect(() => {
      this.levelSubscribers.add(listener)
      return () => {
        if (isDisposed) return
        isDisposed = true
        this.levelSubscribers.delete(listener)
      }
    }, AUDIO_LEVELS_EFFECT_LABEL)

    return () => {
      if (isDisposed) return
      isDisposed = true
      this.levelSubscribers.delete(listener)
      disposeEffect()
    }
  }

  private resolveExecutorToken(): string {
    if (this.config.token !== undefined && this.config.token.length > 0) {
      return this.config.token
    }
    const secretToken = this.serviceCtx.config.getSecret(AUDIO_EXECUTOR_SECRET_KEY)
    if (secretToken !== undefined && secretToken.length > 0) {
      return secretToken
    }
    return randomBytes(GENERATED_TOKEN_BYTES).toString('base64url')
  }

  private createRpcClient(token: string): AudioRpcClient {
    return new AudioRpcClient({
      host: this.runtimeOptions.host,
      port: this.config.port,
      token,
      rpcTimeoutMs: this.runtimeOptions.rpcTimeoutMs,
      handshakeTimeoutMs: this.runtimeOptions.handshakeTimeoutMs,
      heartbeatIntervalMs: this.runtimeOptions.heartbeatIntervalMs,
      heartbeatTimeoutMs: this.runtimeOptions.heartbeatTimeoutMs,
      maxConsecutivePingFailures: this.runtimeOptions.maxConsecutivePingFailures,
      now: this.runtimeOptions.now,
      handlers: {
        onEnded: (event) => this.handleExecutorEnded(event),
        onLevels: (frame) => this.handleExecutorLevels(frame),
        onProgress: (event) => this.handleExecutorProgress(event),
        onDisconnect: (reason) => {
          this.processManager?.handleTransportDisconnected(reason)
        },
        onProtocolWarning: (message, details) => {
          this.serviceCtx.logger(AUDIO_LOGGER_SCOPE).warn(details ?? {}, message)
        },
      },
    })
  }

  private createProcessManager(token: string, rpcClient: AudioRpcClient): ExecutorProcessManager {
    return new ExecutorProcessManager({
      mode: this.config.mode,
      executablePath: this.config.executablePath,
      host: this.runtimeOptions.host,
      port: this.config.port,
      token,
      allowedFileRoots: this.allowedFileRoots,
      isNullAudio: this.runtimeOptions.isNullAudio,
      rpcClient,
      probeIntervalMs: this.runtimeOptions.probeIntervalMs,
      startupTimeoutMs: this.runtimeOptions.startupTimeoutMs,
      shutdownTimeoutMs: this.runtimeOptions.shutdownTimeoutMs,
      reconnectBaseDelayMs: this.runtimeOptions.reconnectBaseDelayMs,
      reconnectMaxDelayMs: this.runtimeOptions.reconnectMaxDelayMs,
      probePort: this.runtimeOptions.probePort,
      spawnProcess: this.runtimeOptions.spawnProcess,
      now: this.runtimeOptions.now,
      onStateChange: (event) => this.handleExecutorStateChange(event),
      onOnline: () => this.syncExecutorInitialVolumes(rpcClient),
    })
  }

  private async syncExecutorInitialVolumes(rpcClient: AudioRpcClient): Promise<void> {
    const musicEffectiveVolume = this.ducking.getSnapshot().effectiveMusicVolume
    const voiceVolume = this.busState[AudioChannel.VOICE].volume
    try {
      await Promise.all([
        rpcClient.call(ExecutorRpcMethod.PLAYER_VOLUME, {
          channel: AudioChannel.MUSIC,
          volume: musicEffectiveVolume,
        }),
        rpcClient.call(ExecutorRpcMethod.PLAYER_VOLUME, {
          channel: AudioChannel.VOICE,
          volume: voiceVolume,
        }),
      ])
    } catch (error: unknown) {
      this.serviceCtx
        .logger(AUDIO_LOGGER_SCOPE)
        .warn({ err: error }, 'failed to resynchronize bus volumes after executor connect')
    }
  }

  private validatePlayRequestInputs(req: AudioPlayRequest): string | undefined {
    const hasUrl = req.url !== undefined
    const hasAudioBase64 = req.audioBase64 !== undefined
    if (!hasUrl && !hasAudioBase64) {
      throw createAudioError({
        code: AudioErrorCode.INVALID_SOURCE,
        message: 'Audio play request requires either url or audioBase64',
      })
    }
    return req.audioBase64 !== undefined ? validateBase64Payload(req.audioBase64) : undefined
  }

  private assertPlaySequenceCurrent(
    bus: MutableAudioChannelState,
    playSequence: number,
    signal: AbortSignal,
    message: string,
  ): void {
    if (bus.pendingPlaySequence === playSequence && !signal.aborted && !this.isDisposed) return
    throw createAudioError({
      code: AudioErrorCode.RPC_ABORTED,
      message,
    })
  }

  private async cleanupPreparedBridgedFile(prepared: PreparedPlaySource): Promise<void> {
    if (prepared.bridgedFilePath !== null) {
      await this.httpBridge.cleanupFile(prepared.bridgedFilePath)
    }
  }

  private async executePlayRpc(
    channel: AudioChannel,
    bus: MutableAudioChannelState,
    req: AudioPlayRequest,
    prepared: PreparedPlaySource,
    validatedPositionMs: number | undefined,
    rpcClient: AudioRpcClient,
  ): Promise<void> {
    const previousBridgedFilePath = bus.isPlaying ? bus.bridgedFilePath : null
    const isPreviouslyPlaying = bus.isPlaying
    const isPreviouslyPaused = bus.isPaused
    const generation = ++bus.playGeneration
    const inFlight: InFlightPlayState = {
      generation,
      logicalUrl: prepared.logicalUrl,
      executorUrl: prepared.executorUrl,
      bridgedFilePath: prepared.bridgedFilePath,
      hasPreviousEnded: false,
      hasNewPlayEndedEarly: false,
    }
    bus.inFlightPlay = inFlight

    // Arm ducking before awaiting player.play when voice is not already actively ducking
    // so an early player.ended notification cleanly invokes onVoiceEnd() without being
    // overwritten by a late onVoiceStart().
    if (channel === AudioChannel.VOICE && (!isPreviouslyPlaying || isPreviouslyPaused)) {
      this.ducking.onVoiceStart()
    }

    const params = this.assemblePlayRpcParams(channel, req, prepared, validatedPositionMs)
    try {
      const rawResult = await rpcClient.call(ExecutorRpcMethod.PLAYER_PLAY, params)
      this.commitPlayResult(
        channel,
        bus,
        req,
        prepared,
        validatedPositionMs,
        inFlight,
        previousBridgedFilePath,
        rawResult,
      )
    } catch (error: unknown) {
      this.handlePlayRpcError(
        channel,
        bus,
        prepared,
        inFlight,
        isPreviouslyPlaying,
        isPreviouslyPaused,
      )
      throw error
    }
  }

  private commitPlayResult(
    channel: AudioChannel,
    bus: MutableAudioChannelState,
    req: AudioPlayRequest,
    prepared: PreparedPlaySource,
    validatedPositionMs: number | undefined,
    inFlight: InFlightPlayState,
    previousBridgedFilePath: string | null,
    rawResult: unknown,
  ): void {
    if (bus.inFlightPlay === inFlight) {
      bus.inFlightPlay = null
    }
    if (bus.playGeneration !== inFlight.generation) {
      this.cleanupUnusedBridgedFile(prepared.bridgedFilePath, bus.bridgedFilePath)
    } else if (inFlight.hasNewPlayEndedEarly) {
      markActiveTrackEnded(bus)
    } else {
      bus.isPlaying = true
      bus.isPaused = false
      bus.playbackId = readPositiveIntField(rawResult, RPC_FIELD_PLAYBACK_ID) ?? 0
      bus.title = req.title ?? ''
      bus.url = prepared.logicalUrl
      bus.executorUrl = prepared.executorUrl
      bus.bridgedFilePath = prepared.bridgedFilePath
      bus.positionMs = validatedPositionMs ?? 0
      bus.durationMs = readPositiveRoundedField(rawResult, RPC_FIELD_DURATION_MS) ?? 0
      if (channel === AudioChannel.VOICE && inFlight.hasPreviousEnded) {
        this.ducking.onVoiceStart()
      }
    }

    if (previousBridgedFilePath !== prepared.bridgedFilePath) {
      this.cleanupUnusedBridgedFile(previousBridgedFilePath, bus.bridgedFilePath)
    }
  }

  private cleanupUnusedBridgedFile(
    candidateFilePath: string | null,
    activeFilePath: string | null,
  ): void {
    if (candidateFilePath !== null && candidateFilePath !== activeFilePath) {
      void this.httpBridge.cleanupFile(candidateFilePath)
    }
  }

  private handlePlayRpcError(
    channel: AudioChannel,
    bus: MutableAudioChannelState,
    prepared: PreparedPlaySource,
    inFlight: InFlightPlayState,
    isPreviouslyPlaying: boolean,
    isPreviouslyPaused: boolean,
  ): void {
    if (bus.inFlightPlay === inFlight) {
      bus.inFlightPlay = null
    }
    this.cleanupUnusedBridgedFile(prepared.bridgedFilePath, bus.bridgedFilePath)
    if (bus.playGeneration !== inFlight.generation) return

    // Native executor keeps the previous track playing when replacement decode fails;
    // preserve its active state, temp file, and voice auto-ducking while online.
    if (isPreviouslyPlaying && !inFlight.hasPreviousEnded && this.connected) {
      if (channel === AudioChannel.VOICE && isPreviouslyPaused) {
        this.ducking.onVoiceEnd()
      }
      return
    }

    if (inFlight.hasPreviousEnded) {
      markActiveTrackEnded(bus)
    } else {
      resetChannelPlayback(bus)
    }
    if (channel === AudioChannel.VOICE) {
      this.ducking.onVoiceEnd()
    }
  }

  private async preparePlaySource(
    bus: MutableAudioChannelState,
    playSequence: number,
    req: AudioPlayRequest,
    validatedBase64: string | undefined,
    signal: AbortSignal,
  ): Promise<PreparedPlaySource> {
    const validatedUrl =
      req.url !== undefined
        ? await validateAudioSourceUrl(req.url, this.allowedFileRoots)
        : undefined
    this.assertPlaySequenceCurrent(
      bus,
      playSequence,
      signal,
      'Audio play request was superseded during source validation',
    )

    this.requireRpcClient()

    if (
      validatedUrl !== undefined &&
      validatedBase64 === undefined &&
      isHttpAudioUrl(validatedUrl)
    ) {
      return this.bridgeHttpSourceForChannel(bus, playSequence, validatedUrl, req, signal)
    }

    const basePrepared: PreparedPlaySource = {
      logicalUrl: validatedUrl ?? '',
      executorUrl: validatedUrl ?? '',
      bridgedFilePath: null,
      validatedBase64,
      format:
        req.format ??
        (validatedUrl !== undefined ? inferAudioFormatFromUrl(validatedUrl) : undefined),
      shouldForwardHeaders: req.headers !== undefined,
    }
    return this.transcodeAndRecordAlias(bus, playSequence, basePrepared, signal)
  }

  private async bridgeHttpSourceForChannel(
    bus: MutableAudioChannelState,
    playSequence: number,
    validatedUrl: string,
    req: AudioPlayRequest,
    signal: AbortSignal,
  ): Promise<PreparedPlaySource> {
    const bridged = await this.httpBridge.bridgeUrl(validatedUrl, {
      headers: req.headers,
      formatHint: req.format,
      signal,
    })

    try {
      this.assertPlaySequenceCurrent(
        bus,
        playSequence,
        signal,
        'HTTP audio play request was superseded before playback started',
      )
    } catch (error: unknown) {
      await this.httpBridge.cleanupFile(bridged.filePath)
      throw error
    }

    const initialPrepared: PreparedPlaySource = {
      logicalUrl: validatedUrl,
      executorUrl: bridged.fileUrl,
      bridgedFilePath: bridged.filePath,
      validatedBase64: undefined,
      format: req.format ?? bridged.format,
      shouldForwardHeaders: false,
    }
    return this.transcodeAndRecordAlias(bus, playSequence, initialPrepared, signal)
  }

  private async transcodeAndRecordAlias(
    bus: MutableAudioChannelState,
    playSequence: number,
    prepared: PreparedPlaySource,
    signal: AbortSignal,
  ): Promise<PreparedPlaySource> {
    const finalPrepared = await this.transcodeIfRequiredWithSignal(
      bus,
      playSequence,
      prepared,
      signal,
    )
    if (finalPrepared.bridgedFilePath !== null) {
      this.recordBridgedUrlAlias(
        finalPrepared.executorUrl,
        finalPrepared.logicalUrl,
        finalPrepared.bridgedFilePath,
      )
    }
    return finalPrepared
  }

  private async transcodeIfRequiredWithSignal(
    bus: MutableAudioChannelState,
    playSequence: number,
    prepared: PreparedPlaySource,
    signal: AbortSignal,
  ): Promise<PreparedPlaySource> {
    const ffmpegBinary = this.config.ffmpegPath.trim()
    if (
      prepared.validatedBase64 !== undefined ||
      ffmpegBinary.length === 0 ||
      !prepared.executorUrl.startsWith(FILE_URL_PREFIX) ||
      !needsFfmpegTranscode(prepared.format, this.rpcClient?.helloInfo?.features)
    ) {
      return prepared
    }

    let outputDir: string
    try {
      outputDir = await this.httpBridge.ensureCacheDir()
      this.assertPlaySequenceCurrent(
        bus,
        playSequence,
        signal,
        'Audio transcode play request was superseded before transcoding started',
      )
    } catch (error: unknown) {
      await this.cleanupPreparedBridgedFile(prepared)
      throw error
    }

    const inputPath = fileURLToPath(prepared.executorUrl)
    let transcoded: Awaited<ReturnType<typeof transcodeAudioFileToWav>>
    try {
      transcoded = await transcodeAudioFileToWav({
        ffmpegPath: ffmpegBinary,
        inputPath,
        outputDir,
        timeoutMs: this.runtimeOptions.ffmpegTranscodeTimeoutMs,
        signal,
        execFileFn: this.runtimeOptions.ffmpegExecFile,
      })
    } catch (error: unknown) {
      await this.cleanupPreparedBridgedFile(prepared)
      throw error
    }

    await this.cleanupPreparedBridgedFile(prepared)
    try {
      this.assertPlaySequenceCurrent(
        bus,
        playSequence,
        signal,
        'Audio transcode play request was superseded before playback started',
      )
    } catch (error: unknown) {
      await this.httpBridge.cleanupFile(transcoded.filePath)
      throw error
    }

    return {
      logicalUrl: prepared.logicalUrl,
      executorUrl: transcoded.fileUrl,
      bridgedFilePath: transcoded.filePath,
      validatedBase64: undefined,
      format: transcoded.format,
      shouldForwardHeaders: false,
    }
  }

  private assemblePlayRpcParams(
    channel: AudioChannel,
    req: AudioPlayRequest,
    prepared: PreparedPlaySource,
    validatedPositionMs: number | undefined,
  ): Record<string, unknown> {
    const params: Record<string, unknown> = {
      channel,
      volume:
        channel === AudioChannel.MUSIC
          ? this.ducking.getSnapshot().effectiveMusicVolume
          : this.busState[AudioChannel.VOICE].volume,
    }

    if (prepared.executorUrl.length > 0) params.url = prepared.executorUrl
    if (prepared.validatedBase64 !== undefined) params.audioBase64 = prepared.validatedBase64
    if (prepared.format !== undefined) params.format = prepared.format
    if (req.title !== undefined) params.title = req.title
    if (prepared.shouldForwardHeaders && req.headers !== undefined) params.headers = req.headers
    if (validatedPositionMs !== undefined) params.positionMs = validatedPositionMs
    if (this.activeDeviceId.length > 0) params.device = this.activeDeviceId
    return params
  }

  private recordBridgedUrlAlias(
    bridgedFileUrl: string,
    originalUrl: string,
    filePath: string,
  ): void {
    this.bridgedUrlAliases.set(bridgedFileUrl, { originalUrl, filePath })
    if (this.bridgedUrlAliases.size > MAX_BRIDGED_URL_ALIASES) {
      const oldestKey = this.bridgedUrlAliases.keys().next().value
      if (oldestKey !== undefined) {
        this.bridgedUrlAliases.delete(oldestKey)
      }
    }
  }

  private cancelPendingHttpBridge(channel: AudioChannel): void {
    const controller = this.pendingBridgeControllers[channel]
    if (controller === null) return
    this.pendingBridgeControllers[channel] = null
    controller.abort(
      createAudioError({
        code: AudioErrorCode.RPC_ABORTED,
        message: `Cancelled pending HTTP audio download on "${channel}" bus`,
      }),
    )
  }

  private cancelAllPendingHttpBridges(): void {
    this.cancelPendingHttpBridge(AudioChannel.MUSIC)
    this.cancelPendingHttpBridge(AudioChannel.VOICE)
  }

  private async pushDuckedMusicVolume(effectiveVolume: number): Promise<void> {
    if (!this.connected) return
    await this.requireRpcClient().call(ExecutorRpcMethod.PLAYER_VOLUME, {
      channel: AudioChannel.MUSIC,
      volume: effectiveVolume,
    })
  }

  private emitEndedEvent(
    channel: AudioChannel,
    url: string,
    reason: AudioEndedReason,
    executorGeneration: number,
    playbackId?: number,
    error?: string,
  ): void {
    this.serviceCtx.emit(
      AUDIO_EVENT_ENDED,
      Object.freeze({
        channel,
        url,
        reason,
        executorGeneration,
        ...(playbackId !== undefined ? { playbackId } : {}),
        ...(error !== undefined ? { error } : {}),
      }),
    )
  }

  private handleExecutorEnded(event: AudioEndedEvent): void {
    const bus = this.busState[event.channel]
    const alias = event.url.length > 0 ? this.bridgedUrlAliases.get(event.url) : undefined
    const resolvedEventUrl = alias !== undefined ? alias.originalUrl : event.url
    const inFlight = bus.inFlightPlay

    if (inFlight !== null && isEndedEventForInFlightPlay(bus, inFlight, event, resolvedEventUrl)) {
      this.handleInFlightEarlyEnded(bus, inFlight, event, alias, resolvedEventUrl)
      return
    }
    if (bus.isPlaying) {
      this.handleActiveBusEnded(bus, inFlight, event, alias, resolvedEventUrl)
      return
    }
    if (alias !== undefined) {
      void this.httpBridge.cleanupFile(alias.filePath)
    }
    if (event.reason === AudioEndedReason.STOPPED) {
      this.emitEndedEvent(
        event.channel,
        resolvedEventUrl,
        event.reason,
        this.executorGeneration,
        event.playbackId,
        event.error,
      )
    }
  }

  private handleInFlightEarlyEnded(
    bus: MutableAudioChannelState,
    inFlight: InFlightPlayState,
    event: AudioEndedEvent,
    alias: BridgedUrlAlias | undefined,
    resolvedEventUrl: string,
  ): void {
    inFlight.hasNewPlayEndedEarly = true
    if (bus.isPlaying) {
      inFlight.hasPreviousEnded = true
      this.cleanupUnusedBridgedFile(bus.bridgedFilePath, inFlight.bridgedFilePath)
      markActiveTrackEnded(bus)
    }
    const endedBridgedFilePath = inFlight.bridgedFilePath ?? alias?.filePath ?? null
    const emittedUrl = inFlight.logicalUrl.length > 0 ? inFlight.logicalUrl : resolvedEventUrl
    this.finalizeEndedNotification(event, emittedUrl, endedBridgedFilePath)
  }

  private handleActiveBusEnded(
    bus: MutableAudioChannelState,
    inFlight: InFlightPlayState | null,
    event: AudioEndedEvent,
    alias: BridgedUrlAlias | undefined,
    resolvedEventUrl: string,
  ): void {
    if (!isEndedEventMatchingActiveBus(bus, event, resolvedEventUrl)) {
      this.cleanupUnusedBridgedFile(alias?.filePath ?? null, bus.bridgedFilePath)
      return
    }

    const endedBridgedFilePath = bus.bridgedFilePath ?? alias?.filePath ?? null
    const emittedUrl = bus.url.length > 0 ? bus.url : resolvedEventUrl
    if (inFlight !== null) {
      // Keep playGeneration unchanged so an in-flight replacement play sees hasPreviousEnded
      // and does not restore the already-ended track if the replacement RPC subsequently fails.
      inFlight.hasPreviousEnded = true
    } else {
      bus.playGeneration += 1
    }
    markActiveTrackEnded(bus)
    this.finalizeEndedNotification(event, emittedUrl, endedBridgedFilePath)
  }

  private finalizeEndedNotification(
    event: AudioEndedEvent,
    emittedUrl: string,
    endedBridgedFilePath: string | null,
  ): void {
    if (endedBridgedFilePath !== null) {
      void this.httpBridge.cleanupFile(endedBridgedFilePath)
    }
    if (event.channel === AudioChannel.VOICE) {
      this.ducking.onVoiceEnd()
    }
    this.emitEndedEvent(
      event.channel,
      emittedUrl,
      event.reason,
      this.executorGeneration,
      event.playbackId,
      event.error,
    )
  }

  private handleExecutorProgress(event: AudioProgressEvent): void {
    const bus = this.busState[event.channel]
    if (!bus.isPlaying) return
    bus.positionMs = event.positionMs
    if (event.durationMs > 0) {
      bus.durationMs = event.durationMs
    }
    this.serviceCtx.emit(AUDIO_EVENT_PROGRESS, event)
  }

  private handleExecutorLevels(frame: AudioLevelsFrame): void {
    for (const subscriber of this.levelSubscribers) {
      try {
        subscriber(frame)
      } catch (error: unknown) {
        this.serviceCtx
          .logger(AUDIO_LOGGER_SCOPE)
          .warn({ error: formatAudioErrorMessage(error) }, 'audio level subscriber threw an error')
      }
    }

    const webui = this.serviceCtx.get(WEBUI_SERVICE_KEY, true) as WebuiAudioSeam | undefined
    if (typeof webui?.broadcastVolatile === 'function') {
      webui.broadcastVolatile(AUDIO_VOLATILE_LEVELS_TOPIC, frame)
    }
  }

  private handleExecutorStateChange(event: AudioExecutorStateEvent): void {
    const interruptedBuses: Array<{
      readonly channel: AudioChannel
      readonly url: string
      readonly bridgedFilePath: string | null
    }> = []

    if (event.state === AudioExecutorState.ONLINE) {
      this.hasActiveExecutorSession = true
      const helloInfo = this.rpcClient?.helloInfo
      if (helloInfo?.isFallbackNull === true) {
        this.serviceCtx.logger(AUDIO_LOGGER_SCOPE).warn(
          {
            backend: helloInfo.backend,
            driver: helloInfo.driver,
            isFallbackNull: true,
          },
          'audio executor fell back to silent null output device because no hardware audio endpoint was available',
        )
      }
    }

    let interruptedGeneration = this.executorGeneration
    if (isOfflineExecutorState(event.state)) {
      interruptedGeneration = this.executorGeneration
      if (this.hasActiveExecutorSession) {
        this.hasActiveExecutorSession = false
        this.executorGeneration += 1
      }
      this.cancelAllPendingHttpBridges()
      for (const channel of ALL_AUDIO_CHANNELS) {
        const bus = this.busState[channel]
        bus.playGeneration += 1
        if (bus.isPlaying) {
          interruptedBuses.push({
            channel,
            url: bus.url,
            bridgedFilePath: bus.bridgedFilePath,
          })
        }
      }
      this.resetAllBusPlayback()
      this.ducking.reset()

      for (const interrupted of interruptedBuses) {
        if (interrupted.bridgedFilePath !== null) {
          void this.httpBridge.cleanupFile(interrupted.bridgedFilePath)
        }
      }
    }

    this.serviceCtx.emit(AUDIO_EVENT_EXECUTOR_STATE, event)

    for (const interrupted of interruptedBuses) {
      this.emitEndedEvent(
        interrupted.channel,
        interrupted.url,
        AudioEndedReason.ERROR,
        interruptedGeneration,
        undefined,
        event.message,
      )
    }
  }

  private attachWebuiLifecycleListener(): Disposable {
    const eventBus = this.serviceCtx as unknown as {
      on(event: string, listener: (serviceName: unknown) => void): Disposable
    }
    return eventBus.on(INTERNAL_SERVICE_EVENT, (serviceName) => {
      if (serviceName === WEBUI_SERVICE_KEY) {
        this.syncWebuiBindings()
      }
    })
  }

  private unbindWebui(): void {
    const detach = this.detachFromWebui
    this.detachFromWebui = null
    this.boundWebui = null
    detach?.()
  }

  private syncWebuiBindings(): void {
    const candidate = this.serviceCtx.get(WEBUI_SERVICE_KEY, true) as WebuiAudioSeam | undefined
    const rawRegisterRpc =
      typeof candidate?.registerRpc === 'function' ? candidate.registerRpc : null
    const webui = rawRegisterRpc !== null ? (candidate as WebuiAudioSeam) : null
    if (webui === this.boundWebui) return
    this.unbindWebui()
    if (webui === null || rawRegisterRpc === null) return

    const registerRpc = rawRegisterRpc.bind(webui)
    const disposables: Disposable[] = [
      ...this.registerWebuiReadRpcs(registerRpc),
      ...this.registerWebuiWriteRpcs(registerRpc),
    ]
    this.boundWebui = webui
    this.detachFromWebui = () => {
      for (const dispose of disposables.splice(0).reverse()) {
        dispose()
      }
    }
  }

  private registerWebuiReadRpcs(
    registerRpc: NonNullable<WebuiAudioSeam['registerRpc']>,
  ): readonly Disposable[] {
    return [
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'getState',
        summary: 'Read current music and voice audio bus states',
        access: WEBUI_RPC_ACCESS_OBSERVER,
        requiresServices: [AUDIO_SERVICE_KEY],
        input: EmptyRpcInputSchema,
        output: AudioStateOutputSchema,
        handler: () => this.getState(),
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'listDevices',
        summary: 'List hardware audio output devices from the native audio executor',
        access: WEBUI_RPC_ACCESS_OBSERVER,
        requiresServices: [AUDIO_SERVICE_KEY],
        input: EmptyRpcInputSchema,
        output: AudioDeviceListOutputSchema,
        handler: async () => ({ items: [...(await this.listDevices())] }),
      }),
    ]
  }

  private registerWebuiWriteRpcs(
    registerRpc: NonNullable<WebuiAudioSeam['registerRpc']>,
  ): readonly Disposable[] {
    return [
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'setVolume',
        summary: 'Adjust music or voice bus volume (0-100)',
        access: WEBUI_RPC_ACCESS_OWNER,
        requiresServices: [AUDIO_SERVICE_KEY],
        input: SetVolumeRpcInputSchema,
        output: RpcOkOutputSchema,
        handler: async (input) => {
          await this.setVolume(input.channel, input.volume)
          return { ok: true }
        },
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'setDevice',
        summary: 'Switch preferred hardware audio output device',
        access: WEBUI_RPC_ACCESS_OWNER,
        requiresServices: [AUDIO_SERVICE_KEY],
        input: SetDeviceRpcInputSchema,
        output: RpcOkOutputSchema,
        handler: async (input) => {
          await this.setDevice(input.deviceId)
          return { ok: true }
        },
      }),
    ]
  }

  private resetAllBusPlayback(): void {
    for (const channel of ALL_AUDIO_CHANNELS) {
      const bus = this.busState[channel]
      resetChannelPlayback(bus)
      bus.lastStoppedPlaybackId = 0
    }
  }

  private requireRpcClient(): AudioRpcClient {
    if (this.rpcClient === null || !this.rpcClient.isConnected) {
      throw createAudioError({
        code: AudioErrorCode.EXECUTOR_UNAVAILABLE,
        message: 'Audio executor is not connected',
      })
    }
    return this.rpcClient
  }
}

/**
 * Create a declarative Cordis {@link PluginDefinition} mounting {@link AudioService}
 * with custom runtime options (e.g., workspace root or deterministic test hooks).
 *
 * @param runtimeOptions - Optional workspace path, HTTP bridge, timer, and process hook overrides.
 * @returns Strongly typed {@link PluginDefinition} for `@elysia-ai/plugin-audio`.
 */
export function createAudioPlugin(
  runtimeOptions?: AudioServiceRuntimeOptions,
): PluginDefinition<AudioPluginConfig> {
  return definePlugin({
    name: AUDIO_SERVICE_KEY,
    inject: AudioService.inject,
    Config: AudioPluginConfig,
    async apply(ctx: Context, config: AudioPluginConfig): Promise<void> {
      class ConfiguredAudioService extends AudioService {
        constructor(serviceCtx: Context, serviceConfig: AudioPluginConfig) {
          super(serviceCtx, serviceConfig, runtimeOptions)
        }
      }
      await ctx.plugin(ConfiguredAudioService, config)
    },
  })
}
