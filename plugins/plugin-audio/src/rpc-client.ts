/**
 * WebSocket JSON-RPC 2.0 client for `elysia-audio-executor`.
 *
 * Implements Bearer token handshake authentication, strict `system.hello`
 * protocol/role verification (`protocolVersion === 1 && role === 'audio-executor'`),
 * 30s `system.ping` heartbeats triggering reconnect after 2 consecutive failures,
 * monotonic connection epoch fencing, request timeout / `AbortSignal` propagation,
 * and canonical `music` / `voice` channel validation.
 */

import { type CancellableOptions, isPlainRecord } from '@elysia-ai/kernel'
import WebSocket, { type RawData } from 'ws'
import {
  type AudioEndedEvent,
  AudioEndedReason,
  AudioErrorCode,
  type AudioLevelSample,
  type AudioLevelsFrame,
  type AudioProgressEvent,
  createAudioError,
  DEFAULT_EXECUTOR_HOST,
  formatAudioErrorMessage,
  MAX_EXECUTOR_PORT,
  normalizeAudioChannel,
} from './config.ts'

/** JSON-RPC protocol version identifier. */
export const JSONRPC_VERSION = '2.0' as const

/** Expected protocol version negotiated via `system.hello`. */
export const EXPECTED_PROTOCOL_VERSION = 1

/** Expected executor role string negotiated via `system.hello`. */
export const EXPECTED_EXECUTOR_ROLE = 'audio-executor' as const

/** Default per-request RPC timeout in milliseconds (`10s`). */
export const DEFAULT_RPC_TIMEOUT_MS = 10_000

/** Default WebSocket open + `system.hello` handshake timeout in milliseconds (`5s`). */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000

/** Default periodic `system.ping` heartbeat interval in milliseconds (`30s`). */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000

/** Default per-ping response timeout in milliseconds (`5s`). */
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 5_000

/** Default graceful `system.shutdown` RPC timeout in milliseconds (`2s`). */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2_000

/** Consecutive `system.ping` failures required before declaring the connection lost (`2`). */
export const MAX_CONSECUTIVE_PING_FAILURES = 2

/** Standard JSON-RPC 2.0 error code indicating an unimplemented optional method. */
export const JSONRPC_METHOD_NOT_FOUND_CODE = -32_601

const BEARER_HEADER_PREFIX = 'Bearer '
const WS_URL_PREFIX = 'ws://'
const WS_NORMAL_CLOSE_CODE = 1_000
const WS_HEARTBEAT_CLOSE_CODE = 4_001
const WS_HANDSHAKE_FAILED_CLOSE_CODE = 4_002
const MIN_LEVEL_VALUE = 0
const MAX_LEVEL_VALUE = 1

/**
 * Outbound JSON-RPC 2.0 method names supported by `elysia-audio-executor` (`as const`).
 */
export const ExecutorRpcMethod = {
  SYSTEM_HELLO: 'system.hello',
  SYSTEM_PING: 'system.ping',
  SYSTEM_SHUTDOWN: 'system.shutdown',
  PLAYER_PLAY: 'player.play',
  PLAYER_STOP: 'player.stop',
  PLAYER_PAUSE: 'player.pause',
  PLAYER_RESUME: 'player.resume',
  PLAYER_SEEK: 'player.seek',
  PLAYER_VOLUME: 'player.volume',
  PLAYER_STATUS: 'player.status',
  PLAYER_DEVICES: 'player.devices',
  PLAYER_DEVICE: 'player.device',
} as const

/** Union of outbound {@link ExecutorRpcMethod} values. */
export type ExecutorRpcMethod = (typeof ExecutorRpcMethod)[keyof typeof ExecutorRpcMethod]

/**
 * Inbound JSON-RPC 2.0 notification method names emitted by `elysia-audio-executor` (`as const`).
 */
export const ExecutorNotificationMethod = {
  PLAYER_ENDED: 'player.ended',
  PLAYER_LEVELS: 'player.levels',
  PLAYER_PROGRESS: 'player.progress',
} as const

/** Union of inbound {@link ExecutorNotificationMethod} values. */
export type ExecutorNotificationMethod =
  (typeof ExecutorNotificationMethod)[keyof typeof ExecutorNotificationMethod]

/**
 * Validated metadata returned by `system.hello` during executor handshake.
 */
export interface ExecutorHelloInfo {
  /** Protocol version (strictly `1`). */
  readonly protocolVersion: typeof EXPECTED_PROTOCOL_VERSION
  /** Executor role identifier (strictly `'audio-executor'`). */
  readonly role: typeof EXPECTED_EXECUTOR_ROLE
  /** Optional operating system platform reported by the executor. */
  readonly platform?: string
  /** Optional audio backend name reported by the executor (e.g. `wasapi`, `miniaudio`). */
  readonly backend?: string
  /** Optional active OS audio driver name reported by the executor (e.g. `WASAPI`, `Core Audio`, `Null`). */
  readonly driver?: string
  /** `true` when hardware audio initialization failed and the executor fell back to silent null output. */
  readonly isFallbackNull?: boolean
  /** Optional list of capability tags advertised by the executor (e.g. `'aac-m4a'`). */
  readonly features?: readonly string[]
}

/**
 * Notification and disconnect callbacks consumed by {@link AudioRpcClient}.
 */
export interface AudioRpcNotificationHandlers {
  /** Invoked when the executor emits `player.ended`. */
  readonly onEnded?: (event: AudioEndedEvent) => void
  /** Invoked at ~30Hz when the executor emits `player.levels`. */
  readonly onLevels?: (frame: AudioLevelsFrame) => void
  /** Invoked at ~1Hz when the executor emits `player.progress`. */
  readonly onProgress?: (event: AudioProgressEvent) => void
  /** Invoked when an established connection drops or fails heartbeats. */
  readonly onDisconnect?: (reason: string) => void
  /** Invoked when an inbound frame fails JSON-RPC or notification schema validation. */
  readonly onProtocolWarning?: (
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) => void
}

/**
 * Construction options for {@link AudioRpcClient}.
 */
export interface AudioRpcClientOptions {
  /** Loopback host address (defaults to `'127.0.0.1'`). */
  readonly host?: string
  /** Loopback TCP port where the audio executor listens. */
  readonly port: number
  /** Optional Bearer token sent in the `Authorization` WS handshake header. */
  readonly token?: string
  /** Default per-call RPC timeout in milliseconds (defaults to `10000`). */
  readonly rpcTimeoutMs?: number
  /** WebSocket open + `system.hello` handshake timeout in milliseconds (defaults to `5000`). */
  readonly handshakeTimeoutMs?: number
  /** Periodic `system.ping` heartbeat interval in milliseconds (defaults to `30000`). */
  readonly heartbeatIntervalMs?: number
  /** Per-ping timeout in milliseconds (defaults to `5000`). */
  readonly heartbeatTimeoutMs?: number
  /** Consecutive ping failures before triggering disconnect/reconnect (defaults to `2`). */
  readonly maxConsecutivePingFailures?: number
  /** Inbound notification and lifecycle callbacks. */
  readonly handlers?: AudioRpcNotificationHandlers
  /** Optional injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
}

interface PendingRpcEntry {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly detachAbort: (() => void) | null
}

function decodeRawSocketData(rawData: RawData): string {
  if (typeof rawData === 'string') return rawData
  if (Buffer.isBuffer(rawData)) return rawData.toString('utf8')
  if (Array.isArray(rawData)) return Buffer.concat(rawData).toString('utf8')
  return Buffer.from(rawData).toString('utf8')
}

function clampLevelValue(rawValue: unknown): number | null {
  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) return null
  return Math.max(MIN_LEVEL_VALUE, Math.min(MAX_LEVEL_VALUE, rawValue))
}

function parseLevelSample(rawSample: unknown): AudioLevelSample | null {
  if (!isPlainRecord(rawSample)) return null
  const rms = clampLevelValue(rawSample.rms)
  const peak = clampLevelValue(rawSample.peak)
  if (rms === null || peak === null) return null
  return Object.freeze({ rms, peak })
}

function parseEndedReason(rawReason: unknown): AudioEndedReason | null {
  if (
    rawReason === AudioEndedReason.COMPLETED ||
    rawReason === AudioEndedReason.STOPPED ||
    rawReason === AudioEndedReason.ERROR
  ) {
    return rawReason
  }
  return null
}

function validateTimeoutMs(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw createAudioError({
      code: AudioErrorCode.INVALID_ARGUMENT,
      message: 'RPC timeoutMs must be a positive finite number',
      details: { timeoutMs },
    })
  }
  return timeoutMs
}

function closeSocketSafely(socket: WebSocket, closeCode: number): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.close(closeCode)
    return
  }
  if (socket.readyState === WebSocket.CONNECTING) {
    // Prevent unhandled async error emitted by `ws` when aborting a connecting socket.
    socket.once('error', () => {})
    socket.terminate()
  }
}

/**
 * Parse and strictly verify a `system.hello` payload from `elysia-audio-executor`.
 *
 * @param payload - Raw JSON-RPC `result` returned by `system.hello`.
 * @returns Validated {@link ExecutorHelloInfo}.
 * @throws {ElysiaError} With `RUNTIME_AUDIO_HANDSHAKE_FAILED` on version or role mismatch.
 */
export function parseExecutorHelloResult(payload: unknown): ExecutorHelloInfo {
  if (!isPlainRecord(payload)) {
    throw createAudioError({
      code: AudioErrorCode.HANDSHAKE_FAILED,
      message: 'Executor system.hello returned a non-object result',
    })
  }

  const protocolVersion = payload.protocolVersion
  const role = payload.role
  if (protocolVersion !== EXPECTED_PROTOCOL_VERSION || role !== EXPECTED_EXECUTOR_ROLE) {
    throw createAudioError({
      code: AudioErrorCode.HANDSHAKE_FAILED,
      message: `Executor system.hello mismatch: expected protocolVersion=${String(EXPECTED_PROTOCOL_VERSION)} and role="${EXPECTED_EXECUTOR_ROLE}"`,
      details: { protocolVersion, role },
    })
  }

  const platform = typeof payload.platform === 'string' ? payload.platform : undefined
  const backend = typeof payload.backend === 'string' ? payload.backend : undefined
  const driver = typeof payload.driver === 'string' ? payload.driver : undefined
  const isFallbackNull =
    typeof payload.isFallbackNull === 'boolean' ? payload.isFallbackNull : undefined
  const features = Array.isArray(payload.features)
    ? Object.freeze(payload.features.filter((entry): entry is string => typeof entry === 'string'))
    : undefined
  return Object.freeze({
    protocolVersion: EXPECTED_PROTOCOL_VERSION,
    role: EXPECTED_EXECUTOR_ROLE,
    ...(platform !== undefined ? { platform } : {}),
    ...(backend !== undefined ? { backend } : {}),
    ...(driver !== undefined ? { driver } : {}),
    ...(isFallbackNull !== undefined ? { isFallbackNull } : {}),
    ...(features !== undefined ? { features } : {}),
  })
}

function normalizeOutboundParams(
  params: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (params === undefined || typeof params.channel !== 'string') return params
  const normalizedChannel = normalizeAudioChannel(params.channel)
  return normalizedChannel === params.channel ? params : { ...params, channel: normalizedChannel }
}

/**
 * WebSocket JSON-RPC 2.0 client managing authenticated sessions, handshake validation,
 * request correlation, timeouts/cancellation, heartbeats, and notification dispatch.
 */
export class AudioRpcClient {
  private readonly host: string
  private port: number
  private readonly token: string | undefined
  private readonly rpcTimeoutMs: number
  private readonly handshakeTimeoutMs: number
  private readonly heartbeatIntervalMs: number
  private readonly heartbeatTimeoutMs: number
  private readonly maxConsecutivePingFailures: number
  private readonly handlers: AudioRpcNotificationHandlers
  private readonly now: () => number

  private socket: WebSocket | null = null
  private connectionEpoch = 0
  private nextRequestId = 1
  private isReady = false
  private currentHelloInfo: ExecutorHelloInfo | null = null
  private consecutivePingFailures = 0
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null
  private readonly pendingRequests = new Map<number, PendingRpcEntry>()

  /**
   * Construct a new {@link AudioRpcClient}.
   *
   * @param options - Connection endpoint, Bearer token, timeout/heartbeat settings, and handlers.
   */
  constructor(options: AudioRpcClientOptions) {
    this.host = options.host ?? DEFAULT_EXECUTOR_HOST
    this.port = options.port
    this.token = options.token
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
    this.maxConsecutivePingFailures =
      options.maxConsecutivePingFailures ?? MAX_CONSECUTIVE_PING_FAILURES
    this.handlers = options.handlers ?? {}
    this.now = options.now ?? Date.now
  }

  /** Whether the client has completed `system.hello` and holds an open WebSocket session. */
  get isConnected(): boolean {
    return this.isReady && this.socket !== null && this.socket.readyState === WebSocket.OPEN
  }

  /** Number of currently in-flight JSON-RPC requests awaiting responses. */
  get pendingRequestCount(): number {
    return this.pendingRequests.size
  }

  /** Latest verified `system.hello` metadata, or `null` when disconnected. */
  get helloInfo(): ExecutorHelloInfo | null {
    return this.currentHelloInfo
  }

  /** Current loopback TCP port targeted by subsequent {@link connect} calls. */
  get targetPort(): number {
    return this.port
  }

  /**
   * Update the loopback TCP port used for subsequent {@link connect} calls
   * (e.g., after spawning a managed executor with dynamic port `0`).
   *
   * @param nextPort - Concrete bound TCP port within `[1, 65535]`.
   */
  setPort(nextPort: number): void {
    if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > MAX_EXECUTOR_PORT) {
      throw createAudioError({
        code: AudioErrorCode.INVALID_ARGUMENT,
        message: `Audio executor target port must be an integer within [1, ${String(MAX_EXECUTOR_PORT)}]`,
        details: { port: nextPort },
      })
    }
    this.port = nextPort
  }

  /**
   * Open an authenticated WebSocket connection, verify `system.hello`, and start heartbeats.
   *
   * @param signal - Optional cancellation signal aborting the connection attempt.
   * @returns Validated {@link ExecutorHelloInfo}.
   * @throws {ElysiaError} On handshake auth failure, protocol mismatch, timeout, or abort.
   */
  async connect(signal?: AbortSignal): Promise<ExecutorHelloInfo> {
    if (signal?.aborted) {
      throw createAudioError({
        code: AudioErrorCode.RPC_ABORTED,
        message: 'Audio executor connection aborted before dial',
        cause: signal.reason,
      })
    }
    if (!Number.isInteger(this.port) || this.port < 1 || this.port > MAX_EXECUTOR_PORT) {
      throw createAudioError({
        code: AudioErrorCode.INVALID_ARGUMENT,
        message: `Cannot connect audio executor on invalid port ${String(this.port)}`,
        details: { port: this.port },
      })
    }

    this.closeSilently()
    const epoch = ++this.connectionEpoch
    const socket = this.createSocket()
    this.socket = socket

    try {
      await this.awaitSocketOpen(socket, signal)
      this.attachActiveSocketHandlers(socket, epoch)
      const rawHello = await this.sendRpcOverSocket(
        socket,
        ExecutorRpcMethod.SYSTEM_HELLO,
        {},
        { timeoutMs: this.handshakeTimeoutMs, signal },
      )
      const hello = parseExecutorHelloResult(rawHello)
      if (epoch !== this.connectionEpoch) {
        throw createAudioError({
          code: AudioErrorCode.EXECUTOR_UNAVAILABLE,
          message: 'Audio executor connection superseded during handshake',
        })
      }

      this.isReady = true
      this.currentHelloInfo = hello
      this.consecutivePingFailures = 0
      this.scheduleNextHeartbeat(epoch)
      return hello
    } catch (error: unknown) {
      if (epoch === this.connectionEpoch) {
        this.teardownSocket(socket, WS_HANDSHAKE_FAILED_CLOSE_CODE)
      }
      throw error
    }
  }

  /**
   * Close the active WebSocket session, cancel heartbeats, and reject all pending requests.
   */
  disconnect(): void {
    this.closeSilently()
  }

  /**
   * Send a JSON-RPC 2.0 request to the connected audio executor.
   *
   * Validates canonical `params.channel` (`music` or `voice`) when supplied and
   * enforces per-call timeout and `AbortSignal` cancellation.
   *
   * @typeParam TResult - Expected JSON-RPC `result` type.
   * @param method - JSON-RPC method name.
   * @param params - Optional parameter record.
   * @param options - Optional timeout and cancellation signal.
   * @returns Resolved JSON-RPC `result` payload.
   */
  call<TResult = unknown>(
    method: string,
    params?: Readonly<Record<string, unknown>>,
    options?: CancellableOptions,
  ): Promise<TResult> {
    if (options?.signal?.aborted) {
      return Promise.reject(
        createAudioError({
          code: AudioErrorCode.RPC_ABORTED,
          message: `Audio RPC "${method}" was aborted before dispatch`,
          details: { method },
          cause: options.signal.reason,
        }),
      )
    }

    const timeoutMs = validateTimeoutMs(options?.timeoutMs ?? this.rpcTimeoutMs)
    const activeSocket = this.socket
    if (!this.isReady || activeSocket === null || activeSocket.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        createAudioError({
          code: AudioErrorCode.EXECUTOR_UNAVAILABLE,
          message: `Cannot invoke "${method}": audio executor is not connected`,
          details: { method },
        }),
      )
    }

    const normalizedParams = normalizeOutboundParams(params)
    return this.sendRpcOverSocket<TResult>(activeSocket, method, normalizedParams, {
      timeoutMs,
      signal: options?.signal,
    })
  }

  /**
   * Request graceful shutdown from the native audio executor via `system.shutdown`.
   *
   * @param timeoutMs - Maximum wait duration in milliseconds (defaults to `2000`).
   */
  async requestShutdown(timeoutMs: number = DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<void> {
    await this.call(ExecutorRpcMethod.SYSTEM_SHUTDOWN, {}, { timeoutMs })
  }

  private createSocket(): WebSocket {
    const endpointUrl = `${WS_URL_PREFIX}${this.host}:${String(this.port)}`
    if (this.token !== undefined && this.token.length > 0) {
      return new WebSocket(endpointUrl, {
        headers: { Authorization: `${BEARER_HEADER_PREFIX}${this.token}` },
      })
    }
    return new WebSocket(endpointUrl)
  }

  private createHandshakeError(message: string, cause?: unknown, closeCode?: number): Error {
    return createAudioError({
      code: AudioErrorCode.HANDSHAKE_FAILED,
      message,
      ...(closeCode !== undefined ? { details: { closeCode } } : {}),
      ...(cause !== undefined ? { cause } : {}),
    })
  }

  private createOpenTimeoutError(): Error {
    return createAudioError({
      code: AudioErrorCode.RPC_TIMEOUT,
      message: `Audio executor WebSocket open timed out after ${String(this.handshakeTimeoutMs)}ms`,
    })
  }

  private createOpenAbortError(cause: unknown): Error {
    return createAudioError({
      code: AudioErrorCode.RPC_ABORTED,
      message: 'Audio executor WebSocket connection aborted',
      cause,
    })
  }

  private awaitSocketOpen(socket: WebSocket, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolveOpen, rejectOpen) => {
      let isSettled = false
      const settle = (error?: unknown): void => {
        if (isSettled) return
        isSettled = true
        clearTimeout(openTimer)
        socket.off('open', onOpen)
        socket.off('error', onError)
        socket.off('close', onClose)
        signal?.removeEventListener('abort', onAbort)
        if (error !== undefined) rejectOpen(error)
        else resolveOpen()
      }

      const onOpen = (): void => settle()
      const onError = (error: Error): void =>
        settle(this.createHandshakeError(`WebSocket handshake failed: ${error.message}`, error))
      const onClose = (code: number): void =>
        settle(
          this.createHandshakeError(
            `WebSocket closed before handshake (${String(code)})`,
            undefined,
            code,
          ),
        )
      const onAbort = (): void => settle(this.createOpenAbortError(signal?.reason))
      const openTimer = setTimeout(
        () => settle(this.createOpenTimeoutError()),
        this.handshakeTimeoutMs,
      )

      socket.on('open', onOpen)
      socket.on('error', onError)
      socket.on('close', onClose)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private attachActiveSocketHandlers(socket: WebSocket, epoch: number): void {
    socket.on('message', (rawData: RawData) => {
      if (epoch !== this.connectionEpoch) return
      this.handleInboundFrame(decodeRawSocketData(rawData))
    })

    socket.on('error', (error: Error) => {
      if (epoch !== this.connectionEpoch) return
      this.handlers.onProtocolWarning?.('Audio executor socket error', {
        error: error.message,
      })
    })

    socket.on('close', (code: number, reasonBuffer: Buffer) => {
      if (epoch !== this.connectionEpoch) return
      const reasonText = reasonBuffer.toString('utf8')
      const detail =
        reasonText.length > 0
          ? `Socket closed (${String(code)}): ${reasonText}`
          : `Socket closed (${String(code)})`
      this.handleTransportLoss(detail)
    })
  }

  private registerPendingRequest<TResult>(
    requestId: number,
    method: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    resolveCall: (value: TResult) => void,
    rejectCall: (reason: unknown) => void,
  ): void {
    const timer = setTimeout(() => {
      this.takePendingRequest(requestId)?.reject(
        createAudioError({
          code: AudioErrorCode.RPC_TIMEOUT,
          message: `Audio RPC "${method}" timed out after ${String(timeoutMs)}ms`,
          details: { method, timeoutMs },
        }),
      )
    }, timeoutMs)

    let detachAbort: (() => void) | null = null
    if (signal !== undefined) {
      const onAbort = (): void => {
        this.takePendingRequest(requestId)?.reject(
          createAudioError({
            code: AudioErrorCode.RPC_ABORTED,
            message: `Audio RPC "${method}" aborted while in flight`,
            details: { method },
            cause: signal.reason,
          }),
        )
      }
      signal.addEventListener('abort', onAbort, { once: true })
      detachAbort = () => {
        signal.removeEventListener('abort', onAbort)
      }
    }

    this.pendingRequests.set(requestId, {
      method,
      resolve: resolveCall as (value: unknown) => void,
      reject: rejectCall,
      timer,
      detachAbort,
    })
  }

  private sendRpcOverSocket<TResult>(
    socket: WebSocket,
    method: string,
    params: Readonly<Record<string, unknown>> | undefined,
    options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
  ): Promise<TResult> {
    const requestId = this.nextRequestId++
    const frame =
      params !== undefined
        ? { jsonrpc: JSONRPC_VERSION, id: requestId, method, params }
        : { jsonrpc: JSONRPC_VERSION, id: requestId, method }

    return new Promise<TResult>((resolveCall, rejectCall) => {
      this.registerPendingRequest(
        requestId,
        method,
        options.timeoutMs,
        options.signal,
        resolveCall,
        rejectCall,
      )

      try {
        socket.send(JSON.stringify(frame))
      } catch (error: unknown) {
        this.takePendingRequest(requestId)?.reject(
          createAudioError({
            code: AudioErrorCode.EXECUTOR_UNAVAILABLE,
            message: `Failed to send audio RPC "${method}": ${formatAudioErrorMessage(error)}`,
            details: { method },
            cause: error,
          }),
        )
      }
    })
  }

  private handleInboundFrame(rawText: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch (error: unknown) {
      this.handlers.onProtocolWarning?.('Received malformed JSON frame from audio executor', {
        error: formatAudioErrorMessage(error),
      })
      return
    }

    if (!isPlainRecord(parsed) || parsed.jsonrpc !== JSONRPC_VERSION) {
      this.handlers.onProtocolWarning?.('Ignored non-JSON-RPC 2.0 frame from audio executor')
      return
    }

    if (typeof parsed.id === 'number') {
      this.handleRpcResponse(parsed.id, parsed)
      return
    }

    if (typeof parsed.method === 'string') {
      this.dispatchNotification(parsed.method, parsed.params)
    }
  }

  private handleRpcResponse(requestId: number, frame: Readonly<Record<string, unknown>>): void {
    const entry = this.takePendingRequest(requestId)
    if (entry === undefined) return

    if (isPlainRecord(frame.error)) {
      const rpcCode = typeof frame.error.code === 'number' ? frame.error.code : undefined
      const rpcMessage =
        typeof frame.error.message === 'string'
          ? frame.error.message
          : `Remote error in "${entry.method}"`
      entry.reject(
        createAudioError({
          code: AudioErrorCode.RPC_REMOTE_ERROR,
          message: rpcMessage,
          details: {
            method: entry.method,
            ...(rpcCode !== undefined ? { rpcCode } : {}),
            ...(frame.error.data !== undefined ? { rpcData: frame.error.data } : {}),
          },
        }),
      )
      return
    }

    entry.resolve(frame.result)
  }

  private dispatchNotification(method: string, params: unknown): void {
    if (!isPlainRecord(params)) {
      this.handlers.onProtocolWarning?.('Ignored notification with non-object params', { method })
      return
    }

    if (method === ExecutorNotificationMethod.PLAYER_LEVELS) {
      this.dispatchLevelsNotification(params)
      return
    }
    if (method === ExecutorNotificationMethod.PLAYER_ENDED) {
      this.dispatchEndedNotification(params)
      return
    }
    if (method === ExecutorNotificationMethod.PLAYER_PROGRESS) {
      this.dispatchProgressNotification(params)
    }
  }

  private dispatchLevelsNotification(params: Readonly<Record<string, unknown>>): void {
    const music = parseLevelSample(params.music)
    const voice = parseLevelSample(params.voice)
    if (music === null || voice === null) {
      this.handlers.onProtocolWarning?.('Ignored invalid player.levels payload')
      return
    }

    const ts = typeof params.ts === 'number' && Number.isFinite(params.ts) ? params.ts : this.now()
    this.handlers.onLevels?.(Object.freeze({ music, voice, ts }))
  }

  private dispatchEndedNotification(params: Readonly<Record<string, unknown>>): void {
    const rawChannel = params.channel
    const reason = parseEndedReason(params.reason)
    if (typeof rawChannel !== 'string' || reason === null) {
      this.handlers.onProtocolWarning?.('Ignored invalid player.ended payload')
      return
    }

    try {
      const channel = normalizeAudioChannel(rawChannel)
      const url = typeof params.url === 'string' ? params.url : ''
      const errorText = typeof params.error === 'string' ? params.error : undefined
      const playbackId =
        typeof params.playbackId === 'number' &&
        Number.isInteger(params.playbackId) &&
        params.playbackId > 0
          ? params.playbackId
          : undefined
      this.handlers.onEnded?.(
        Object.freeze({
          channel,
          url,
          reason,
          ...(playbackId !== undefined ? { playbackId } : {}),
          ...(errorText !== undefined ? { error: errorText } : {}),
        }),
      )
    } catch (error: unknown) {
      this.handlers.onProtocolWarning?.('Ignored player.ended with invalid channel', {
        error: formatAudioErrorMessage(error),
      })
    }
  }

  private dispatchProgressNotification(params: Readonly<Record<string, unknown>>): void {
    const rawChannel = params.channel
    const positionMs = params.positionMs
    if (
      typeof rawChannel !== 'string' ||
      typeof positionMs !== 'number' ||
      !Number.isFinite(positionMs)
    ) {
      this.handlers.onProtocolWarning?.('Ignored invalid player.progress payload')
      return
    }

    try {
      const channel = normalizeAudioChannel(rawChannel)
      const durationMs =
        typeof params.durationMs === 'number' && Number.isFinite(params.durationMs)
          ? Math.max(0, Math.round(params.durationMs))
          : 0
      this.handlers.onProgress?.(
        Object.freeze({
          channel,
          positionMs: Math.max(0, Math.round(positionMs)),
          durationMs,
        }),
      )
    } catch (error: unknown) {
      this.handlers.onProtocolWarning?.('Ignored player.progress with invalid channel', {
        error: formatAudioErrorMessage(error),
      })
    }
  }

  private scheduleNextHeartbeat(epoch: number): void {
    this.clearHeartbeatTimer()
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null
      void this.runHeartbeatPing(epoch)
    }, this.heartbeatIntervalMs)
  }

  private async runHeartbeatPing(epoch: number): Promise<void> {
    try {
      await this.call(ExecutorRpcMethod.SYSTEM_PING, {}, { timeoutMs: this.heartbeatTimeoutMs })
      if (epoch !== this.connectionEpoch) return
      this.consecutivePingFailures = 0
      this.scheduleNextHeartbeat(epoch)
    } catch (error: unknown) {
      if (epoch !== this.connectionEpoch) return
      this.consecutivePingFailures += 1
      if (this.consecutivePingFailures >= this.maxConsecutivePingFailures) {
        this.handleTransportLoss(
          `Heartbeat system.ping failed ${String(this.consecutivePingFailures)} consecutive times: ${formatAudioErrorMessage(error)}`,
          WS_HEARTBEAT_CLOSE_CODE,
        )
        return
      }
      this.scheduleNextHeartbeat(epoch)
    }
  }

  private handleTransportLoss(reason: string, closeCode: number = WS_NORMAL_CLOSE_CODE): void {
    const isPreviouslyReady = this.isReady
    const activeSocket = this.socket
    this.connectionEpoch += 1
    this.teardownSocket(activeSocket, closeCode)
    if (isPreviouslyReady) {
      this.handlers.onDisconnect?.(reason)
    }
  }

  private closeSilently(): void {
    this.connectionEpoch += 1
    this.teardownSocket(this.socket, WS_NORMAL_CLOSE_CODE)
  }

  private teardownSocket(socket: WebSocket | null, closeCode: number): void {
    this.clearHeartbeatTimer()
    this.isReady = false
    this.currentHelloInfo = null
    this.consecutivePingFailures = 0
    this.socket = null
    this.rejectAllPending('Audio executor WebSocket disconnected')

    if (socket !== null) {
      closeSocketSafely(socket, closeCode)
    }
  }

  private takePendingRequest(requestId: number): PendingRpcEntry | undefined {
    const entry = this.pendingRequests.get(requestId)
    if (entry === undefined) return undefined
    this.pendingRequests.delete(requestId)
    clearTimeout(entry.timer)
    entry.detachAbort?.()
    return entry
  }

  private rejectAllPending(reason: string): void {
    const entries = [...this.pendingRequests.values()]
    this.pendingRequests.clear()
    for (const entry of entries) {
      clearTimeout(entry.timer)
      entry.detachAbort?.()
      entry.reject(
        createAudioError({
          code: AudioErrorCode.EXECUTOR_UNAVAILABLE,
          message: `Audio RPC "${entry.method}" cancelled: ${reason}`,
          details: { method: entry.method },
        }),
      )
    }
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer === null) return
    clearTimeout(this.heartbeatTimer)
    this.heartbeatTimer = null
  }
}
