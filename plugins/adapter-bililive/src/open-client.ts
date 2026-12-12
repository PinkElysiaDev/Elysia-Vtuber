/**
 * Bilibili Live Open Platform client (`BililiveOpenClient`) supporting `open` and `hybrid`
 * inbound streams with HMAC-SHA256 signing, 20-second project heartbeats, two-stage reconnects,
 * exact stop-loss for error codes `7007`/`7008`/`8002`, and granular LIFO teardown hooks.
 */

import { createHash, createHmac, randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import {
  BILILIVE_OPEN_IDENTITY_PLATFORM,
  type BililiveCodeExpiredEvent,
  type BililiveFetchFn,
  BililiveOpenErrorCode,
  BililiveReasonCode,
  BililiveRoomStatus,
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  type LiveViewerMedal,
  type OpenCredentials,
  type RawBililiveInboundEvent,
  type RawBililiveViewer,
} from './config.ts'
import {
  asJsonRecord,
  BililivePacketOp,
  computeReconnectBackoffMs,
  type DecodedBililivePacket,
  decodePackets,
  encodeAuthPacket,
  encodeHeartbeatPacket,
  normalizeCoinToFen,
  normalizeGuardLevel,
  normalizePaidGuardLevel,
  normalizeRmbToFen,
  normalizeTimestampMs,
  normalizeWsRawBuffer,
  readRecordNumber,
  readRecordString,
} from './packet.ts'

/** Default Bilibili Live Open Platform API origin. */
export const DEFAULT_OPEN_API_BASE_URL = 'https://live-open.biliapi.com'

/** Official Open Platform project heartbeat interval (`20s`). */
export const DEFAULT_OPEN_APP_HEARTBEAT_MS = 20_000

/** Official WebSocket binary keep-alive heartbeat interval (`30s`). */
export const DEFAULT_OPEN_WS_HEARTBEAT_MS = 30_000

/** WebSocket heartbeat reply timeout triggering reconnect (`45s`). */
export const DEFAULT_OPEN_WS_HEARTBEAT_TIMEOUT_MS = 45_000

/** Default HTTP request timeout for Open Platform API calls (`10s`). */
export const DEFAULT_OPEN_HTTP_TIMEOUT_MS = 10_000

/** Default timeout for best-effort `appEnd` during shutdown (`5s`). */
export const DEFAULT_OPEN_APP_END_TIMEOUT_MS = 5_000

/** Maximum Stage-1 reconnect attempts reusing an existing `wss_link` before re-calling `appStart`. */
export const MAX_WSS_REUSE_ATTEMPTS = 2

const OPEN_START_PATH = '/v2/app/start'
const OPEN_HEARTBEAT_PATH = '/v2/app/heartbeat'
const OPEN_END_PATH = '/v2/app/end'
const SIGNATURE_METHOD_HMAC_SHA256 = 'HMAC-SHA256'
const SIGNATURE_VERSION = '1.0'
const HASH_MD5 = 'md5'
const HASH_SHA256 = 'sha256'
const DIGEST_HEX = 'hex'
const SECONDS_TO_MS = 1_000
const WS_NORMAL_CLOSE_CODE = 1000
const WS_CLOSING_REASON = 'bililive open client stopping'
const WS_HEARTBEAT_TIMEOUT_REASON = 'heartbeat timeout'
const OPEN_RESPONSE_OK_CODE = 0
const DUPLICATE_SESSION_HINT =
  'Live room already has an active plugin session (7008); close the conflicting plugin in Bilibili Anchor Center before reconnecting.'

/**
 * Deterministic classification of a Bilibili Live Open Platform API business error code.
 */
export interface OpenPlatformErrorClassification {
  readonly code: number
  readonly shouldRetry: boolean
  readonly isActionRequired: boolean
  readonly status: BililiveRoomStatus
  readonly reasonCode?: BililiveReasonCode
  readonly shouldEmitCodeExpired: boolean
  readonly message: string
}

/**
 * Status transition notification emitted by {@link BililiveOpenClient}.
 */
export interface OpenClientStatusUpdate {
  readonly status: BililiveRoomStatus
  readonly reasonCode?: BililiveReasonCode
  readonly message?: string
  readonly isActionRequired?: boolean
}

/**
 * Resolved anchor and room metadata returned by Open Platform `/v2/app/start`.
 */
export interface OpenResolvedRoomInfo {
  readonly roomId: string
  readonly anchorOpenId?: string
  readonly anchorUid?: string
}

/**
 * Lightweight structured logger interface accepted by {@link BililiveOpenClient}.
 */
export interface BililiveClientLogger {
  debug(...args: unknown[]): void
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

/**
 * Constructor options configuring {@link BililiveOpenClient}.
 */
export interface BililiveOpenClientOptions {
  readonly roomConfigId: string
  readonly credentials: OpenCredentials
  readonly roomIdHint?: string
  readonly apiBaseUrl?: string
  readonly fetchFn?: BililiveFetchFn
  readonly socketFactory?: (url: string) => WebSocket
  readonly appHeartbeatIntervalMs?: number
  readonly wsHeartbeatIntervalMs?: number
  readonly wsHeartbeatTimeoutMs?: number
  readonly reconnectBaseDelayMs?: number
  readonly reconnectMaxDelayMs?: number
  readonly httpTimeoutMs?: number
  readonly now?: () => number
  readonly logger?: BililiveClientLogger
  readonly onEvent: (event: RawBililiveInboundEvent) => void
  readonly onStatusChange: (update: OpenClientStatusUpdate) => void
  readonly onCodeExpired: (event: BililiveCodeExpiredEvent) => void
  readonly onRoomResolved?: (info: OpenResolvedRoomInfo) => void
}

interface OpenSessionInfo {
  readonly gameId: string
  readonly authBody: string
  readonly wssLinks: readonly string[]
  readonly roomId: string
  readonly anchorOpenId?: string
  readonly anchorUid?: string
}

interface OpenApiResponseEnvelope {
  readonly code: number
  readonly message: string
  readonly data?: Record<string, unknown>
}

/**
 * Optional deterministic overrides for {@link buildOpenPlatformHeaders}.
 */
export interface BuildOpenHeadersOptions {
  readonly timestampSec?: number
  readonly nonce?: string
}

/**
 * Safely close a `ws` client socket across both `OPEN` and `CONNECTING` ready states.
 *
 * Calling `socket.close()` while `CONNECTING` throws an error event in `ws`; attaching a
 * one-shot error absorber before `socket.terminate()` avoids unhandled exceptions during teardown.
 *
 * @param socket - Active or connecting WebSocket instance, or `null`.
 * @param closeCode - RFC 6455 close code used when `socket.readyState === WebSocket.OPEN`.
 * @param closeReason - Close reason string used when `socket.readyState === WebSocket.OPEN`.
 */
export function closeWebSocketSafely(
  socket: WebSocket | null,
  closeCode: number,
  closeReason: string,
): void {
  if (socket === null) return
  if (socket.readyState === WebSocket.OPEN) {
    socket.close(closeCode, closeReason)
    return
  }
  if (socket.readyState === WebSocket.CONNECTING) {
    socket.once('error', () => {})
    socket.terminate()
  }
}

/**
 * Build officially signed Bilibili Live Open Platform `x-bili-*` + `Authorization` HMAC-SHA256 headers.
 *
 * @param credentials - Validated Open Platform credentials.
 * @param bodyJson - Canonical UTF-8 JSON request body string.
 * @param options - Optional deterministic timestamp (seconds) and nonce for tests.
 * @returns Signed HTTP request headers record.
 */
export function buildOpenPlatformHeaders(
  credentials: OpenCredentials,
  bodyJson: string,
  options: BuildOpenHeadersOptions = {},
): Record<string, string> {
  const contentMd5 = createHash(HASH_MD5).update(bodyJson, 'utf8').digest(DIGEST_HEX)
  const timestamp = String(options.timestampSec ?? Math.floor(Date.now() / SECONDS_TO_MS))
  const nonce = options.nonce ?? randomUUID()

  const signedPairs: readonly (readonly [string, string])[] = [
    ['x-bili-accesskeyid', credentials.accessKeyId],
    ['x-bili-content-md5', contentMd5],
    ['x-bili-signature-method', SIGNATURE_METHOD_HMAC_SHA256],
    ['x-bili-signature-nonce', nonce],
    ['x-bili-signature-version', SIGNATURE_VERSION],
    ['x-bili-timestamp', timestamp],
  ]

  const canonical = signedPairs.map(([key, value]) => `${key}:${value}`).join('\n')
  const signature = createHmac(HASH_SHA256, credentials.accessKeySecret)
    .update(canonical, 'utf8')
    .digest(DIGEST_HEX)

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: signature,
  }
  for (const [key, value] of signedPairs) {
    headers[key] = value
  }
  return headers
}

interface FatalOpenErrorSpec {
  readonly reasonCode: BililiveReasonCode
  readonly shouldEmitCodeExpired: boolean
  readonly formatMessage: (upstreamMessage: string) => string
}

const FATAL_OPEN_ERROR_SPECS: Readonly<Record<number, FatalOpenErrorSpec>> = {
  [BililiveOpenErrorCode.CODE_EXPIRED]: {
    reasonCode: BililiveReasonCode.CODE_EXPIRED,
    shouldEmitCodeExpired: true,
    formatMessage: (msg) =>
      msg || 'Bilibili Open Platform identity code is invalid or expired (7007)',
  },
  [BililiveOpenErrorCode.DUPLICATE_SESSION]: {
    reasonCode: BililiveReasonCode.DUPLICATE_SESSION,
    shouldEmitCodeExpired: false,
    formatMessage: (msg) => (msg ? `${msg} (${DUPLICATE_SESSION_HINT})` : DUPLICATE_SESSION_HINT),
  },
  [BililiveOpenErrorCode.PROJECT_FORBIDDEN]: {
    reasonCode: BililiveReasonCode.PROJECT_FORBIDDEN,
    shouldEmitCodeExpired: false,
    formatMessage: (msg) => msg || 'Bilibili Open Platform project access is forbidden (8002)',
  },
}

/**
 * Classify a Bilibili Live Open Platform business error code (`7007`, `7008`, `8002`, or transient)
 * into an actionable stop-loss or reconnect directive.
 *
 * @param code - Numeric Open Platform response `code`.
 * @param upstreamMessage - Optional upstream error message string.
 * @returns Frozen {@link OpenPlatformErrorClassification}.
 */
export function classifyOpenPlatformError(
  code: number,
  upstreamMessage = '',
): OpenPlatformErrorClassification {
  const fatalSpec = FATAL_OPEN_ERROR_SPECS[code]
  if (fatalSpec !== undefined) {
    return Object.freeze({
      code,
      shouldRetry: false,
      isActionRequired: true,
      status: BililiveRoomStatus.ERROR,
      reasonCode: fatalSpec.reasonCode,
      shouldEmitCodeExpired: fatalSpec.shouldEmitCodeExpired,
      message: fatalSpec.formatMessage(upstreamMessage),
    })
  }
  return Object.freeze({
    code,
    shouldRetry: true,
    isActionRequired: false,
    status: BililiveRoomStatus.RECONNECTING,
    shouldEmitCodeExpired: false,
    message: upstreamMessage || `Transient Open Platform error (${code})`,
  })
}

function buildOpenMedal(payload: Record<string, unknown>): LiveViewerMedal | undefined {
  const name = readRecordString(payload, 'fans_medal_name')
  if (name.length === 0) return undefined
  return {
    name,
    level: Math.max(0, Math.trunc(readRecordNumber(payload, 'fans_medal_level'))),
    wearing: Boolean(payload.fans_medal_wearing_status),
  }
}

function buildOpenViewer(
  payload: Record<string, unknown>,
  anchorOpenId?: string,
): RawBililiveViewer {
  const openId = readRecordString(payload, 'open_id')
  const unionId = readRecordString(payload, 'union_id')
  const uid = readRecordString(payload, 'uid')
  const avatarUrl = readRecordString(payload, 'uface')
  const name = readRecordString(payload, 'uname') || openId || 'viewer'

  return {
    identityPlatform: BILILIVE_OPEN_IDENTITY_PLATFORM,
    platformUid: openId || uid || 'unknown',
    openId: openId.length > 0 ? openId : undefined,
    unionId: unionId.length > 0 ? unionId : undefined,
    uid: uid.length > 0 && uid !== '0' ? uid : undefined,
    name,
    avatarUrl: avatarUrl.length > 0 ? avatarUrl : undefined,
    guardLevel: normalizeGuardLevel(payload.guard_level),
    isAdmin: Boolean(payload.is_admin),
    isAnchor: anchorOpenId !== undefined && openId.length > 0 && openId === anchorOpenId,
    medal: buildOpenMedal(payload),
  }
}

function parseOpenGiftEvent(
  roomId: string,
  payload: Record<string, unknown>,
  anchorOpenId: string | undefined,
  fallbackNow: number,
): RawBililiveInboundEvent {
  const msgId = readRecordString(payload, 'msg_id') || randomUUID()
  const count = Math.max(1, Math.trunc(readRecordNumber(payload, 'gift_num') || 1))
  const unitPrice = readRecordNumber(payload, 'price')
  const isPaid = Boolean(payload.paid) && unitPrice > 0
  const comboInfo = asJsonRecord(payload.combo_info)
  const comboId = comboInfo ? readRecordString(comboInfo, 'combo_id') : ''

  return {
    kind: 'gift',
    roomId,
    eventId: msgId,
    dedupeKey: msgId,
    timestamp: normalizeTimestampMs(readRecordNumber(payload, 'timestamp'), fallbackNow),
    viewer: buildOpenViewer(payload, anchorOpenId),
    giftId: Math.trunc(readRecordNumber(payload, 'gift_id')),
    giftName: readRecordString(payload, 'gift_name'),
    count,
    paid: isPaid,
    priceFen: normalizeCoinToFen(unitPrice * count, isPaid),
    comboId: comboId.length > 0 ? comboId : undefined,
    rawPayload: payload,
  }
}

function parseOpenSuperchatEvent(
  roomId: string,
  payload: Record<string, unknown>,
  anchorOpenId: string | undefined,
  fallbackNow: number,
): RawBililiveInboundEvent {
  const msgId = readRecordString(payload, 'msg_id') || randomUUID()
  const scId = readRecordString(payload, 'message_id') || msgId
  const startSec = readRecordNumber(payload, 'start_time')
  const endSec = readRecordNumber(payload, 'end_time')
  const durationSec = Math.max(0, Math.trunc(endSec - startSec))

  return {
    kind: 'superchat',
    roomId,
    eventId: msgId,
    dedupeKey: `sc:${scId}`,
    timestamp: normalizeTimestampMs(readRecordNumber(payload, 'timestamp'), fallbackNow),
    viewer: buildOpenViewer(payload, anchorOpenId),
    scId,
    message: readRecordString(payload, 'message'),
    priceFen: normalizeRmbToFen(readRecordNumber(payload, 'rmb')),
    durationSec,
    rawPayload: payload,
  }
}

function parseOpenGuardEvent(
  roomId: string,
  payload: Record<string, unknown>,
  anchorOpenId: string | undefined,
  fallbackNow: number,
): RawBililiveInboundEvent {
  const msgId = readRecordString(payload, 'msg_id') || randomUUID()
  const userInfo = asJsonRecord(payload.user_info) ?? {}
  const mergedViewerFields: Record<string, unknown> = {
    ...payload,
    open_id: userInfo.open_id ?? payload.open_id,
    union_id: userInfo.union_id ?? payload.union_id,
    uid: userInfo.uid ?? payload.uid,
    uname: userInfo.uname ?? payload.uname,
    uface: userInfo.uface ?? payload.uface,
  }

  return {
    kind: 'guard',
    roomId,
    eventId: msgId,
    dedupeKey: msgId,
    timestamp: normalizeTimestampMs(readRecordNumber(payload, 'timestamp'), fallbackNow),
    viewer: buildOpenViewer(mergedViewerFields, anchorOpenId),
    guardLevel: normalizePaidGuardLevel(payload.guard_level),
    count: Math.max(1, Math.trunc(readRecordNumber(payload, 'guard_num') || 1)),
    unit: readRecordString(payload, 'guard_unit') || '月',
    priceFen: normalizeCoinToFen(readRecordNumber(payload, 'price'), true),
    rawPayload: payload,
  }
}

type OpenCommandParser = (
  roomId: string,
  body: Record<string, unknown>,
  timestamp: number,
  anchorOpenId: string | undefined,
  fallbackNow: number,
) => RawBililiveInboundEvent

const OPEN_COMMAND_PARSERS: Readonly<Record<string, OpenCommandParser>> = {
  LIVE_OPEN_PLATFORM_DM: (roomId, body, timestamp, anchorOpenId) => {
    const msgId = readRecordString(body, 'msg_id') || randomUUID()
    return {
      kind: 'danmaku',
      roomId,
      messageId: msgId,
      dedupeKey: msgId,
      timestamp,
      text: readRecordString(body, 'msg'),
      viewer: buildOpenViewer(body, anchorOpenId),
      rawPayload: body,
    }
  },
  LIVE_OPEN_PLATFORM_SEND_GIFT: (roomId, body, _ts, anchorOpenId, fallbackNow) =>
    parseOpenGiftEvent(roomId, body, anchorOpenId, fallbackNow),
  LIVE_OPEN_PLATFORM_SUPER_CHAT: (roomId, body, _ts, anchorOpenId, fallbackNow) =>
    parseOpenSuperchatEvent(roomId, body, anchorOpenId, fallbackNow),
  LIVE_OPEN_PLATFORM_SUPER_CHAT_DEL: (roomId, body, timestamp) => ({
    kind: 'superchat-delete',
    roomId,
    eventId: readRecordString(body, 'msg_id') || randomUUID(),
    timestamp,
    scIds: Array.isArray(body.message_ids) ? body.message_ids.map((entry) => String(entry)) : [],
    rawPayload: body,
  }),
  LIVE_OPEN_PLATFORM_GUARD: (roomId, body, _ts, anchorOpenId, fallbackNow) =>
    parseOpenGuardEvent(roomId, body, anchorOpenId, fallbackNow),
  LIVE_OPEN_PLATFORM_LIKE: (roomId, body, timestamp, anchorOpenId) => {
    const msgId = readRecordString(body, 'msg_id') || randomUUID()
    return {
      kind: 'like',
      roomId,
      eventId: msgId,
      dedupeKey: msgId,
      timestamp,
      viewer: buildOpenViewer(body, anchorOpenId),
      count: Math.max(1, Math.trunc(readRecordNumber(body, 'like_count') || 1)),
      rawPayload: body,
    }
  },
  LIVE_OPEN_PLATFORM_LIVE_ROOM_ENTER: (roomId, body, timestamp, anchorOpenId) => {
    const msgId = readRecordString(body, 'msg_id') || randomUUID()
    return {
      kind: 'enter',
      roomId,
      eventId: msgId,
      dedupeKey: msgId,
      timestamp,
      viewer: buildOpenViewer(body, anchorOpenId),
      rawPayload: body,
    }
  },
  LIVE_OPEN_PLATFORM_LIVE_START: (roomId, body, timestamp) => ({
    kind: 'live-start',
    roomId,
    timestamp,
    title: readRecordString(body, 'title'),
    areaName: readRecordString(body, 'area_name'),
    rawPayload: body,
  }),
  LIVE_OPEN_PLATFORM_LIVE_END: (roomId, body, timestamp) => ({
    kind: 'live-end',
    roomId,
    timestamp,
    rawPayload: body,
  }),
}

/**
 * Parse a decoded Bilibili Open Platform `MESSAGE` command frame into a normalized
 * {@link RawBililiveInboundEvent}, or return `null` for unsupported/ignored commands.
 *
 * @param framePayload - Decoded JSON payload containing `{ cmd, data }`.
 * @param defaultRoomId - Active room ID fallback when `data.room_id` is omitted.
 * @param anchorOpenId - Optional broadcaster `open_id` used to flag `isAnchor`.
 * @param fallbackNow - Fallback UTC millisecond clock.
 * @returns Normalized {@link RawBililiveInboundEvent} or `null`.
 */
export function parseOpenPlatformCommand(
  framePayload: Record<string, unknown>,
  defaultRoomId: string,
  anchorOpenId?: string,
  fallbackNow: number = Date.now(),
): RawBililiveInboundEvent | null {
  const cmd = readRecordString(framePayload, 'cmd')
  const body = asJsonRecord(framePayload.data)
  const parser = OPEN_COMMAND_PARSERS[cmd]
  if (parser === undefined || body === null) return null

  const roomId = readRecordString(body, 'room_id') || defaultRoomId
  const timestamp = normalizeTimestampMs(readRecordNumber(body, 'timestamp'), fallbackNow)
  return parser(roomId, body, timestamp, anchorOpenId, fallbackNow)
}

function extractGameIdFromStartData(payload: Record<string, unknown>): string {
  const gameInfo = asJsonRecord(payload.game_info)
  return gameInfo !== null ? readRecordString(gameInfo, 'game_id') : ''
}

function extractSessionFromStartData(
  payload: Record<string, unknown>,
  fallbackRoomId: string,
): OpenSessionInfo | null {
  const gameInfo = asJsonRecord(payload.game_info)
  const wsInfo = asJsonRecord(payload.websocket_info)
  const anchorInfo = asJsonRecord(payload.anchor_info)
  if (gameInfo === null || wsInfo === null) return null

  const gameId = readRecordString(gameInfo, 'game_id')
  const authBody = readRecordString(wsInfo, 'auth_body')
  const rawLinks = Array.isArray(wsInfo.wss_link) ? wsInfo.wss_link : []
  const wssLinks = rawLinks.filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  )
  if (gameId.length === 0 || authBody.length === 0 || wssLinks.length === 0) return null

  const resolvedRoomId = anchorInfo ? readRecordString(anchorInfo, 'room_id') : ''
  const anchorOpenId = anchorInfo ? readRecordString(anchorInfo, 'open_id') : ''
  const anchorUid = anchorInfo ? readRecordString(anchorInfo, 'uid') : ''

  return {
    gameId,
    authBody,
    wssLinks,
    roomId: resolvedRoomId || fallbackRoomId,
    anchorOpenId: anchorOpenId.length > 0 ? anchorOpenId : undefined,
    anchorUid: anchorUid.length > 0 && anchorUid !== '0' ? anchorUid : undefined,
  }
}

/**
 * Stateful Bilibili Live Open Platform client managing `appStart`, 20-second `app/heartbeat`,
 * WebSocket binary auth/heartbeat/decoding, two-stage backoff reconnects, `7007`/`7008`/`8002`
 * immediate stop-loss, and clean `appEnd` release.
 */
export class BililiveOpenClient {
  private readonly roomConfigId: string
  private readonly credentials: OpenCredentials
  private readonly apiBaseUrl: string
  private readonly fetchFn: BililiveFetchFn
  private readonly socketFactory: (url: string) => WebSocket
  private readonly appHeartbeatIntervalMs: number
  private readonly wsHeartbeatIntervalMs: number
  private readonly wsHeartbeatTimeoutMs: number
  private readonly reconnectBaseDelayMs: number
  private readonly reconnectMaxDelayMs: number
  private readonly httpTimeoutMs: number
  private readonly now: () => number
  private readonly logger: BililiveClientLogger | undefined
  private readonly onEvent: (event: RawBililiveInboundEvent) => void
  private readonly onStatusChange: (update: OpenClientStatusUpdate) => void
  private readonly onCodeExpired: (event: BililiveCodeExpiredEvent) => void
  private readonly onRoomResolved: ((info: OpenResolvedRoomInfo) => void) | undefined

  private resolvedRoomId: string
  private activeSession: OpenSessionInfo | null = null
  private activeSocket: WebSocket | null = null
  private connectionId = 0
  private reconnectAttempt = 0
  private wssReuseAttempts = 0
  private lastWsReplyAt = 0
  private isStopped = true
  private isHaltedFatal = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private appHeartbeatTimer: ReturnType<typeof setInterval> | null = null
  private wsHeartbeatTimer: ReturnType<typeof setInterval> | null = null

  /**
   * Construct a {@link BililiveOpenClient}.
   *
   * @param options - Credentials, endpoints, heartbeat/backoff tuning, and event callbacks.
   */
  constructor(options: BililiveOpenClientOptions) {
    this.roomConfigId = options.roomConfigId
    this.credentials = options.credentials
    this.resolvedRoomId = options.roomIdHint ?? ''
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_OPEN_API_BASE_URL).replace(/\/+$/, '')
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init))
    this.socketFactory = options.socketFactory ?? ((url) => new WebSocket(url))
    this.appHeartbeatIntervalMs = options.appHeartbeatIntervalMs ?? DEFAULT_OPEN_APP_HEARTBEAT_MS
    this.wsHeartbeatIntervalMs = options.wsHeartbeatIntervalMs ?? DEFAULT_OPEN_WS_HEARTBEAT_MS
    this.wsHeartbeatTimeoutMs = options.wsHeartbeatTimeoutMs ?? DEFAULT_OPEN_WS_HEARTBEAT_TIMEOUT_MS
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_OPEN_HTTP_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
    this.logger = options.logger
    this.onEvent = options.onEvent
    this.onStatusChange = options.onStatusChange
    this.onCodeExpired = options.onCodeExpired
    this.onRoomResolved = options.onRoomResolved
  }

  /** Active Open Platform `game_id` if a session is currently open, otherwise `null`. */
  get currentGameId(): string | null {
    return this.activeSession?.gameId ?? null
  }

  /** Whether auto-reconnect has been permanently halted by a fatal error (`7007`/`7008`/`8002`). */
  get isFatalHalted(): boolean {
    return this.isHaltedFatal
  }

  /** Start connecting via Open Platform `appStart` and WebSocket long link. */
  async start(): Promise<void> {
    this.isStopped = false
    this.isHaltedFatal = false
    this.reconnectAttempt = 0
    this.wssReuseAttempts = 0
    this.onStatusChange({ status: BililiveRoomStatus.STARTING })
    await this.startFreshSession()
  }

  /** Stop all reconnect, WebSocket heartbeat, and 20-second `app/heartbeat` timers. */
  stopTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.appHeartbeatTimer !== null) {
      clearInterval(this.appHeartbeatTimer)
      this.appHeartbeatTimer = null
    }
    if (this.wsHeartbeatTimer !== null) {
      clearInterval(this.wsHeartbeatTimer)
      this.wsHeartbeatTimer = null
    }
  }

  /**
   * Release the active Open Platform `game_id` via `/v2/app/end` (idempotent best-effort).
   *
   * @returns `true` if an `appEnd` request was dispatched for an active `game_id`.
   */
  async endSession(): Promise<boolean> {
    const session = this.activeSession
    if (session === null) return false
    this.activeSession = null
    await this.releaseGameId(session.gameId)
    return true
  }

  /** Mark client stopped, bump epoch fence, and close any open WebSocket transport. */
  closeSocket(): void {
    this.isStopped = true
    this.connectionId += 1
    this.closeCurrentSocketOnly()
    this.onStatusChange({ status: BililiveRoomStatus.STOPPED })
  }

  /** Execute full ordered teardown: stop timers -> `appEnd` -> close WebSocket. */
  async stop(): Promise<void> {
    this.isStopped = true
    this.connectionId += 1
    this.stopTimers()
    await this.endSession()
    this.closeCurrentSocketOnly()
    this.onStatusChange({ status: BililiveRoomStatus.STOPPED })
  }

  private closeCurrentSocketOnly(): void {
    const socket = this.activeSocket
    this.activeSocket = null
    closeWebSocketSafely(socket, WS_NORMAL_CLOSE_CODE, WS_CLOSING_REASON)
  }

  private async releaseGameId(gameId: string): Promise<void> {
    try {
      await this.postOpenApi(
        OPEN_END_PATH,
        { app_id: this.credentials.appId, game_id: gameId },
        DEFAULT_OPEN_APP_END_TIMEOUT_MS,
      )
    } catch (error) {
      this.logger?.warn(
        { err: error, roomConfigId: this.roomConfigId, gameId },
        'Open Platform appEnd failed during session release',
      )
    }
  }

  private async startFreshSession(): Promise<void> {
    if (this.isStopped || this.isHaltedFatal) return

    const envelope = await this.requestAppStartEnvelope()
    if (envelope === null) return

    const returnedGameId =
      envelope.code === OPEN_RESPONSE_OK_CODE && envelope.data !== undefined
        ? extractGameIdFromStartData(envelope.data)
        : ''

    if (this.isStopped || this.isHaltedFatal) {
      // Release any remote session allocated while stop() raced with appStart to prevent 7008 leaks.
      if (returnedGameId.length > 0) await this.releaseGameId(returnedGameId)
      return
    }
    if (envelope.code !== OPEN_RESPONSE_OK_CODE) {
      this.handleOpenApiError(envelope.code, envelope.message)
      return
    }

    const session = envelope.data
      ? extractSessionFromStartData(envelope.data, this.resolvedRoomId)
      : null
    if (session === null) {
      await this.handleIncompleteStartData(returnedGameId)
      return
    }

    this.activeSession = session
    this.resolvedRoomId = session.roomId
    this.wssReuseAttempts = 0
    this.onRoomResolved?.({
      roomId: session.roomId,
      anchorOpenId: session.anchorOpenId,
      anchorUid: session.anchorUid,
    })
    this.dialWebSocket(session, 0)
  }

  private async requestAppStartEnvelope(): Promise<OpenApiResponseEnvelope | null> {
    try {
      return await this.postOpenApi(
        OPEN_START_PATH,
        { code: this.credentials.identityCode, app_id: this.credentials.appId },
        this.httpTimeoutMs,
      )
    } catch (error) {
      if (this.isStopped || this.isHaltedFatal) return null
      this.logger?.warn(
        { err: error, roomConfigId: this.roomConfigId },
        'Open Platform appStart transport error; scheduling backoff reconnect',
      )
      this.onStatusChange({ status: BililiveRoomStatus.RECONNECTING })
      this.scheduleReconnect(false)
      return null
    }
  }

  private async handleIncompleteStartData(returnedGameId: string): Promise<void> {
    // Close the partially initialized remote game_id before reconnecting so next appStart does not hit 7008.
    if (returnedGameId.length > 0) {
      this.logger?.warn(
        { roomConfigId: this.roomConfigId, gameId: returnedGameId },
        'Open Platform appStart returned incomplete session data; releasing dangling game_id',
      )
      await this.releaseGameId(returnedGameId)
    }
    this.onStatusChange({ status: BililiveRoomStatus.RECONNECTING })
    this.scheduleReconnect(false)
  }

  private handleOpenApiError(code: number, message: string): void {
    const classification = classifyOpenPlatformError(code, message)
    if (!classification.shouldRetry) {
      this.isHaltedFatal = true
      this.stopTimers()
      this.closeCurrentSocketOnly()
      this.onStatusChange({
        status: classification.status,
        reasonCode: classification.reasonCode,
        message: classification.message,
        isActionRequired: classification.isActionRequired,
      })
      if (classification.shouldEmitCodeExpired) {
        this.onCodeExpired({
          id: this.roomConfigId,
          roomId: this.resolvedRoomId,
          message: classification.message,
        })
      }
      return
    }

    this.onStatusChange({
      status: BililiveRoomStatus.RECONNECTING,
      message: classification.message,
    })
    this.scheduleReconnect(false)
  }

  private dialWebSocket(session: OpenSessionInfo, linkIndex: number): void {
    if (this.isStopped || this.isHaltedFatal) return
    const connId = ++this.connectionId
    this.stopTimers()
    this.closeCurrentSocketOnly()

    const url = session.wssLinks[linkIndex % session.wssLinks.length]
    if (url === undefined) {
      this.scheduleReconnect(false)
      return
    }

    const socket = this.socketFactory(url)
    this.activeSocket = socket
    this.bindSocketListeners(socket, session, connId)
  }

  private bindSocketListeners(socket: WebSocket, session: OpenSessionInfo, connId: number): void {
    socket.on('open', () => {
      if (connId !== this.connectionId || this.isStopped) {
        socket.close(WS_NORMAL_CLOSE_CODE, WS_CLOSING_REASON)
        return
      }
      socket.send(encodeAuthPacket(session.authBody))
    })

    socket.on('message', (raw) => {
      if (connId !== this.connectionId || this.isStopped) return
      this.handleRawFrame(normalizeWsRawBuffer(raw), session, connId)
    })

    socket.on('error', (error) => {
      if (connId !== this.connectionId || this.isStopped) return
      this.logger?.warn({ err: error, roomConfigId: this.roomConfigId }, 'Open Platform WS error')
    })

    socket.on('close', () => {
      if (connId !== this.connectionId) return
      this.activeSocket = null
      this.stopTimers()
      if (this.isStopped || this.isHaltedFatal) return
      this.onStatusChange({
        status: BililiveRoomStatus.RECONNECTING,
        reasonCode: BililiveReasonCode.DISCONNECTED,
      })
      this.scheduleReconnect(true)
    })
  }

  private handleRawFrame(buffer: Buffer, session: OpenSessionInfo, connId: number): void {
    let packets: readonly DecodedBililivePacket[]
    try {
      packets = decodePackets(buffer)
    } catch (error) {
      this.logger?.warn(
        { err: error, roomConfigId: this.roomConfigId },
        'Ignored malformed Bilibili Open Platform binary frame',
      )
      return
    }

    for (const packet of packets) {
      this.handleDecodedPacket(packet, session, connId)
    }
  }

  private handleDecodedPacket(
    packet: DecodedBililivePacket,
    session: OpenSessionInfo,
    connId: number,
  ): void {
    if (packet.op === BililivePacketOp.AUTH_REPLY) {
      const code = readRecordNumber(packet.payload, 'code')
      if (code === OPEN_RESPONSE_OK_CODE) {
        this.reconnectAttempt = 0
        this.wssReuseAttempts = 0
        this.lastWsReplyAt = this.now()
        this.startHeartbeats(session, connId)
        this.onStatusChange({ status: BililiveRoomStatus.ONLINE })
        return
      }
      this.activeSocket?.close(WS_NORMAL_CLOSE_CODE, 'auth failed')
      return
    }

    if (packet.op === BililivePacketOp.HEARTBEAT_REPLY) {
      this.lastWsReplyAt = this.now()
      return
    }

    const parsed = parseOpenPlatformCommand(
      packet.payload,
      session.roomId,
      session.anchorOpenId,
      this.now(),
    )
    if (parsed !== null) {
      this.onEvent(parsed)
    }
  }

  private startHeartbeats(session: OpenSessionInfo, connId: number): void {
    this.stopTimers()
    this.wsHeartbeatTimer = setInterval(() => {
      if (connId !== this.connectionId || this.activeSocket?.readyState !== WebSocket.OPEN) return
      if (this.now() - this.lastWsReplyAt > this.wsHeartbeatTimeoutMs) {
        this.activeSocket.close(WS_NORMAL_CLOSE_CODE, WS_HEARTBEAT_TIMEOUT_REASON)
        return
      }
      this.activeSocket.send(encodeHeartbeatPacket())
    }, this.wsHeartbeatIntervalMs)
    this.wsHeartbeatTimer.unref?.()

    this.appHeartbeatTimer = setInterval(() => {
      if (connId !== this.connectionId || this.isStopped) return
      void this.sendAppHeartbeat(session, connId)
    }, this.appHeartbeatIntervalMs)
    this.appHeartbeatTimer.unref?.()
  }

  private async sendAppHeartbeat(session: OpenSessionInfo, connId: number): Promise<void> {
    try {
      const envelope = await this.postOpenApi(
        OPEN_HEARTBEAT_PATH,
        { game_id: session.gameId },
        this.httpTimeoutMs,
      )
      if (connId !== this.connectionId || this.isStopped) return
      if (envelope.code !== OPEN_RESPONSE_OK_CODE) {
        const classification = classifyOpenPlatformError(envelope.code, envelope.message)
        if (!classification.shouldRetry) {
          this.handleOpenApiError(envelope.code, envelope.message)
          return
        }
        this.logger?.warn(
          { code: envelope.code, roomConfigId: this.roomConfigId },
          'Open Platform app heartbeat rejected; forcing fresh appStart',
        )
        // Force Stage-2 fresh appStart on next reconnect cycle.
        this.wssReuseAttempts = MAX_WSS_REUSE_ATTEMPTS
        this.activeSocket?.close(WS_NORMAL_CLOSE_CODE, 'app heartbeat failed')
      }
    } catch (error) {
      this.logger?.warn(
        { err: error, roomConfigId: this.roomConfigId },
        'Open Platform app heartbeat transport error',
      )
    }
  }

  private scheduleReconnect(canReuseWss: boolean): void {
    if (this.isStopped || this.isHaltedFatal) return
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const delayMs = computeReconnectBackoffMs(
      this.reconnectAttempt,
      this.reconnectBaseDelayMs,
      this.reconnectMaxDelayMs,
    )
    this.reconnectAttempt += 1

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.isStopped || this.isHaltedFatal) return
      if (
        canReuseWss &&
        this.activeSession !== null &&
        this.wssReuseAttempts < MAX_WSS_REUSE_ATTEMPTS
      ) {
        this.wssReuseAttempts += 1
        this.dialWebSocket(this.activeSession, this.wssReuseAttempts)
        return
      }
      void this.endSession().then(() => this.startFreshSession())
    }, delayMs)
    this.reconnectTimer.unref?.()
  }

  private async postOpenApi(
    endpointPath: string,
    payload: Readonly<Record<string, unknown>>,
    timeoutMs: number,
  ): Promise<OpenApiResponseEnvelope> {
    const bodyJson = JSON.stringify(payload)
    const headers = buildOpenPlatformHeaders(this.credentials, bodyJson, {
      timestampSec: Math.floor(this.now() / SECONDS_TO_MS),
    })

    const response = await this.fetchFn(`${this.apiBaseUrl}${endpointPath}`, {
      method: 'POST',
      headers,
      body: bodyJson,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      throw new Error(`Open Platform HTTP ${response.status} on ${endpointPath}`)
    }
    const decoded = asJsonRecord(await response.json())
    if (decoded === null) {
      throw new Error(`Open Platform returned non-object JSON on ${endpointPath}`)
    }
    return {
      code: readRecordNumber(decoded, 'code'),
      message: readRecordString(decoded, 'message'),
      data: asJsonRecord(decoded.data) ?? undefined,
    }
  }
}
