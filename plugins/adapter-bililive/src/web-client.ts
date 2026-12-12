/**
 * Bilibili Web protocol client (`BililiveWebClient`), WBI request signer, Cookie credential
 * extractor, outbound Web `send` API helper (shared by `hybrid` and `web` modes), and
 * Web protocol inbound command normalizer.
 */

import { createHash, randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import {
  BILILIVE_WEB_IDENTITY_PLATFORM,
  type BililiveFetchFn,
  BililiveReasonCode,
  BililiveRoomStatus,
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  type LiveViewerMedal,
  type RawBililiveInboundEvent,
  type RawBililiveViewer,
} from './config.ts'
import { type BililiveClientLogger, closeWebSocketSafely } from './open-client.ts'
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

/** Default Bilibili Live Web API origin. */
export const DEFAULT_WEB_LIVE_API_BASE_URL = 'https://api.live.bilibili.com'

/** Default Bilibili main Web API origin (used to fetch WBI signing keys). */
export const DEFAULT_WEB_MAIN_API_BASE_URL = 'https://api.bilibili.com'

/** Default WebSocket binary heartbeat interval (`30s`). */
export const DEFAULT_WEB_WS_HEARTBEAT_MS = 30_000

/** Default HTTP request timeout for Web protocol calls (`10s`). */
export const DEFAULT_WEB_HTTP_TIMEOUT_MS = 10_000

/** Default retry-after cooldown returned when Bilibili Web `msg/send` signals rate limiting. */
export const DEFAULT_WEB_RATE_LIMIT_RETRY_MS = 5_000

const WBI_MIXIN_KEY_LENGTH = 32
const WBI_UNSAFE_VALUE_CHARS_PATTERN = /[!'()*]/g
const WBI_KEY_CACHE_TTL_MS = 30 * 60 * 1_000
const HASH_MD5 = 'md5'
const DIGEST_HEX = 'hex'
const SECONDS_TO_MS = 1_000
const WS_NORMAL_CLOSE_CODE = 1000
const WS_CLOSING_REASON = 'bililive web client stopping'
const WEB_AUTH_PROTOVER = 3
const WEB_AUTH_TYPE = 2
const WEB_RESPONSE_OK_CODE = 0
const DANMAKU_DEFAULT_COLOR = '16777215'
const DANMAKU_DEFAULT_MODE = '1'
const DANMAKU_DEFAULT_FONTSIZE = '25'
const DANMAKU_DEFAULT_BUBBLE = '0'
const INTERACT_TYPE_ENTER = 1
const INTERACT_TYPE_FOLLOW = 2
const INTERACT_TYPE_SHARE = 3
const DANMU_INFO_META_INDEX = 0
const DANMU_INFO_TEXT_INDEX = 1
const DANMU_INFO_USER_INDEX = 2
const DANMU_INFO_MEDAL_INDEX = 3
const DANMU_INFO_GUARD_INDEX = 7
const DANMU_META_TIMESTAMP_INDEX = 4
const DANMU_META_EXTRA_INDEX = 15
const DANMU_USER_UID_INDEX = 0
const DANMU_USER_NAME_INDEX = 1
const DANMU_USER_ADMIN_INDEX = 2
const DANMU_MEDAL_LEVEL_INDEX = 0
const DANMU_MEDAL_NAME_INDEX = 1
const DANMU_MEDAL_WEARING_INDEX = 11
const DEFAULT_FALLBACK_WSS_HOST = 'broadcastlv.chat.bilibili.com'
const DEFAULT_FALLBACK_WSS_PORT = 443
const HTTP_STATUS_UNAUTHORIZED = 401
const HTTP_STATUS_TOO_MANY_REQUESTS = 429
const RATE_LIMIT_ERROR_CODES = new Set([10030, 10031, -509])
const AUTH_EXPIRED_ERROR_CODES = new Set([-101, -111])
const NAV_NOT_LOGGED_IN_CODE = -101
const RATE_LIMIT_MESSAGE_PATTERN = /频率|过快|频繁|rate|limit/i
const AUTH_EXPIRED_MESSAGE_PATTERN = /账号未登录|请先登录|csrf\s*校验失败|登录已失效/i
const NAV_COOKIE_EXPIRED_REASON = 'Bilibili Web cookie expired or unauthenticated on nav probe'

const WBI_MIXIN_KEY_ENC_TAB: readonly number[] = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28,
  14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54,
  21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]

/**
 * Extracted Bilibili Web Cookie credentials required to authenticate outbound danmaku.
 */
export interface WebSessionCredentials {
  readonly rawCookie: string
  readonly sessdata: string
  readonly csrf: string
  readonly uid: string | null
}

/**
 * Options accepted by {@link sendWebDanmaku}.
 */
export interface SendWebDanmakuOptions {
  readonly roomId: string
  readonly text: string
  readonly credentials: WebSessionCredentials
  readonly apiBaseUrl?: string
  readonly fetchFn?: BililiveFetchFn
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly now?: () => number
}

/**
 * Structured outcome returned by {@link sendWebDanmaku}.
 */
export interface SendWebDanmakuResult {
  readonly ok: boolean
  readonly error?: string
  readonly isRateLimited?: boolean
  readonly retryAfterMs?: number
  readonly isAuthExpired?: boolean
}

/**
 * Status transition notification emitted by {@link BililiveWebClient}.
 */
export interface WebClientStatusUpdate {
  readonly status: BililiveRoomStatus
  readonly reasonCode?: BililiveReasonCode
  readonly message?: string
}

/**
 * Constructor options configuring {@link BililiveWebClient}.
 */
export interface BililiveWebClientOptions {
  readonly roomConfigId: string
  readonly roomId: string
  readonly webCookie?: string
  readonly liveApiBaseUrl?: string
  readonly mainApiBaseUrl?: string
  readonly fetchFn?: BililiveFetchFn
  readonly socketFactory?: (url: string) => WebSocket
  readonly wsHeartbeatIntervalMs?: number
  readonly reconnectBaseDelayMs?: number
  readonly reconnectMaxDelayMs?: number
  readonly httpTimeoutMs?: number
  readonly now?: () => number
  readonly logger?: BililiveClientLogger
  readonly onEvent: (event: RawBililiveInboundEvent) => void
  readonly onStatusChange: (update: WebClientStatusUpdate) => void
  readonly onRoomResolved?: (info: { readonly roomId: string; readonly anchorUid?: string }) => void
  readonly onCookieExpired?: (reason: string) => void
}

interface ResolvedDanmuHost {
  readonly host: string
  readonly wssPort: number
}

interface ResolvedDanmuInfo {
  readonly token: string
  readonly primaryHost: ResolvedDanmuHost
  readonly hosts: readonly ResolvedDanmuHost[]
}

/**
 * Parse a raw HTTP `Cookie` header string into a key-value map.
 *
 * @param rawCookie - Raw cookie header string (`k1=v1; k2=v2`).
 * @returns Read-only map of trimmed cookie names to values.
 */
export function parseCookieHeader(rawCookie: string | undefined): ReadonlyMap<string, string> {
  const result = new Map<string, string>()
  if (rawCookie === undefined || rawCookie.trim().length === 0) return result

  for (const part of rawCookie.split(';')) {
    const separatorIndex = part.indexOf('=')
    if (separatorIndex <= 0) continue
    const key = part.slice(0, separatorIndex).trim()
    const value = part.slice(separatorIndex + 1).trim()
    if (key.length > 0 && value.length > 0) {
      result.set(key, value)
    }
  }
  return result
}

/**
 * Extract `SESSDATA`, `bili_jct` (CSRF), and optional `DedeUserID` from a Web cookie string.
 *
 * Returns `null` when either `SESSDATA` or `bili_jct` is absent (indicating anonymous read-only mode).
 *
 * @param rawCookie - Optional Web cookie string.
 * @returns Frozen {@link WebSessionCredentials} or `null` if incomplete.
 */
export function extractWebSessionCredentials(
  rawCookie: string | undefined,
): WebSessionCredentials | null {
  if (rawCookie === undefined || rawCookie.trim().length === 0) return null
  const cookies = parseCookieHeader(rawCookie)
  const sessdata = cookies.get('SESSDATA')
  const csrf = cookies.get('bili_jct')
  if (sessdata === undefined || csrf === undefined) return null
  return Object.freeze({
    rawCookie: rawCookie.trim(),
    sessdata,
    csrf,
    uid: cookies.get('DedeUserID') ?? null,
  })
}

/**
 * Derive the 32-character Bilibili WBI mixin key from `img_key` and `sub_key`.
 *
 * @param imgKey - Filename stem of `wbi_img.img_url`.
 * @param subKey - Filename stem of `wbi_img.sub_url`.
 * @returns 32-character WBI mixin key.
 */
export function computeWbiMixinKey(imgKey: string, subKey: string): string {
  const combined = `${imgKey}${subKey}`
  let mixed = ''
  for (const tableIndex of WBI_MIXIN_KEY_ENC_TAB) {
    mixed += combined.charAt(tableIndex)
  }
  return mixed.slice(0, WBI_MIXIN_KEY_LENGTH)
}

/**
 * Sign query parameters using Bilibili WBI (`wts` + `w_rid` MD5 digest).
 *
 * @param params - Query key-value pairs to sign.
 * @param imgKey - WBI `img_key` stem.
 * @param subKey - WBI `sub_key` stem.
 * @param timestampSec - Optional Unix epoch seconds override.
 * @returns URL-encoded signed query string containing `wts` and `w_rid`.
 */
export function signWbiParams(
  params: Readonly<Record<string, string | number>>,
  imgKey: string,
  subKey: string,
  timestampSec = Math.floor(Date.now() / SECONDS_TO_MS),
): string {
  const mixinKey = computeWbiMixinKey(imgKey, subKey)
  const allParams: Record<string, string> = {}
  for (const [key, value] of Object.entries(params)) {
    allParams[key] = String(value).replace(WBI_UNSAFE_VALUE_CHARS_PATTERN, '')
  }
  allParams.wts = String(timestampSec)

  const sortedQuery = Object.keys(allParams)
    .sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(allParams[key] ?? '')}`)
    .join('&')
  const wRid = createHash(HASH_MD5).update(`${sortedQuery}${mixinKey}`, 'utf8').digest(DIGEST_HEX)
  return `${sortedQuery}&w_rid=${wRid}`
}

function combineRequestSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return signal !== undefined ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
}

async function parseSendDanmakuResponse(response: Response): Promise<SendWebDanmakuResult> {
  if (!response.ok) {
    const isHttpRateLimited = response.status === HTTP_STATUS_TOO_MANY_REQUESTS
    const isAuthExpired = response.status === HTTP_STATUS_UNAUTHORIZED
    return {
      ok: false,
      error: `Bilibili Web msg/send returned HTTP ${response.status}`,
      isRateLimited: isHttpRateLimited,
      retryAfterMs: isHttpRateLimited ? DEFAULT_WEB_RATE_LIMIT_RETRY_MS : undefined,
      isAuthExpired,
    }
  }

  const body = asJsonRecord(await response.json())
  const code = typeof body?.code === 'number' ? body.code : -1
  const msg = typeof body?.msg === 'string' ? body.msg : ''
  const message = typeof body?.message === 'string' ? body.message : ''
  const diagnostic = msg || message

  if (code === WEB_RESPONSE_OK_CODE && msg.length === 0) {
    return { ok: true }
  }

  const isRateLimited =
    RATE_LIMIT_ERROR_CODES.has(code) || RATE_LIMIT_MESSAGE_PATTERN.test(diagnostic)
  const isAuthExpired =
    AUTH_EXPIRED_ERROR_CODES.has(code) || AUTH_EXPIRED_MESSAGE_PATTERN.test(diagnostic)
  return {
    ok: false,
    error: diagnostic || `Bilibili Web msg/send failed with code ${code}`,
    isRateLimited,
    retryAfterMs: isRateLimited ? DEFAULT_WEB_RATE_LIMIT_RETRY_MS : undefined,
    isAuthExpired,
  }
}

/**
 * Send a single danmaku message via the Bilibili Web `msg/send` HTTP endpoint
 * using `SESSDATA` + `bili_jct` CSRF credentials (shared by `hybrid` and `web` modes).
 *
 * @param options - Target room ID, danmaku text, extracted Web credentials, and optional fetch/signal.
 * @returns Structured {@link SendWebDanmakuResult}.
 */
export async function sendWebDanmaku(
  options: SendWebDanmakuOptions,
): Promise<SendWebDanmakuResult> {
  const fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init))
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_WEB_LIVE_API_BASE_URL).replace(/\/+$/, '')
  const nowMs = options.now?.() ?? Date.now()
  const signal = combineRequestSignals(
    options.signal,
    options.timeoutMs ?? DEFAULT_WEB_HTTP_TIMEOUT_MS,
  )

  const form = new URLSearchParams({
    bubble: DANMAKU_DEFAULT_BUBBLE,
    msg: options.text,
    color: DANMAKU_DEFAULT_COLOR,
    mode: DANMAKU_DEFAULT_MODE,
    fontsize: DANMAKU_DEFAULT_FONTSIZE,
    rnd: String(Math.floor(nowMs / SECONDS_TO_MS)),
    roomid: options.roomId,
    csrf: options.credentials.csrf,
    csrf_token: options.credentials.csrf,
  })

  const response = await fetchFn(`${apiBaseUrl}/msg/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: options.credentials.rawCookie,
      Origin: 'https://live.bilibili.com',
      Referer: `https://live.bilibili.com/${options.roomId}`,
    },
    body: form.toString(),
    signal,
  })
  return parseSendDanmakuResponse(response)
}

function buildWebViewer(
  uid: string,
  name: string,
  options: {
    readonly avatarUrl?: string
    readonly guardLevel?: unknown
    readonly isAdmin?: boolean
    readonly anchorUid?: string
    readonly medal?: LiveViewerMedal
  },
): RawBililiveViewer {
  return {
    identityPlatform: BILILIVE_WEB_IDENTITY_PLATFORM,
    platformUid: uid || '0',
    uid: uid || '0',
    name: name || uid || 'viewer',
    avatarUrl: options.avatarUrl && options.avatarUrl.length > 0 ? options.avatarUrl : undefined,
    guardLevel: normalizeGuardLevel(options.guardLevel),
    isAdmin: options.isAdmin === true,
    isAnchor: options.anchorUid !== undefined && uid.length > 0 && uid === options.anchorUid,
    medal: options.medal,
  }
}

function extractWebDanmuMessageId(meta: readonly unknown[]): string {
  const extraRecord = asJsonRecord(meta[DANMU_META_EXTRA_INDEX])
  const extraJson = typeof extraRecord?.extra === 'string' ? extraRecord.extra : ''
  if (extraJson.length === 0) return ''
  try {
    const parsedExtra = asJsonRecord(JSON.parse(extraJson))
    return parsedExtra ? readRecordString(parsedExtra, 'id_str') : ''
  } catch {
    return ''
  }
}

function extractWebDanmuMedal(medalTuple: readonly unknown[]): LiveViewerMedal | undefined {
  const medalName =
    typeof medalTuple[DANMU_MEDAL_NAME_INDEX] === 'string' ? medalTuple[DANMU_MEDAL_NAME_INDEX] : ''
  if (medalName.length === 0) return undefined
  return {
    name: medalName,
    level:
      typeof medalTuple[DANMU_MEDAL_LEVEL_INDEX] === 'number'
        ? medalTuple[DANMU_MEDAL_LEVEL_INDEX]
        : 0,
    wearing: Boolean(medalTuple[DANMU_MEDAL_WEARING_INDEX]),
  }
}

function parseWebDanmuEvent(
  framePayload: Record<string, unknown>,
  roomId: string,
  anchorUid: string | undefined,
  fallbackNow: number,
): RawBililiveInboundEvent | null {
  const items = Array.isArray(framePayload.info) ? framePayload.info : null
  if (items === null) return null

  const meta = Array.isArray(items[DANMU_INFO_META_INDEX]) ? items[DANMU_INFO_META_INDEX] : []
  const text = typeof items[DANMU_INFO_TEXT_INDEX] === 'string' ? items[DANMU_INFO_TEXT_INDEX] : ''
  const userTuple = Array.isArray(items[DANMU_INFO_USER_INDEX]) ? items[DANMU_INFO_USER_INDEX] : []
  const medalTuple = Array.isArray(items[DANMU_INFO_MEDAL_INDEX])
    ? items[DANMU_INFO_MEDAL_INDEX]
    : []

  const uid =
    userTuple[DANMU_USER_UID_INDEX] !== undefined ? String(userTuple[DANMU_USER_UID_INDEX]) : '0'
  const uname =
    typeof userTuple[DANMU_USER_NAME_INDEX] === 'string' ? userTuple[DANMU_USER_NAME_INDEX] : uid
  const rawTs =
    typeof meta[DANMU_META_TIMESTAMP_INDEX] === 'number'
      ? meta[DANMU_META_TIMESTAMP_INDEX]
      : undefined
  const messageId = extractWebDanmuMessageId(meta)

  return {
    kind: 'danmaku',
    roomId,
    messageId: messageId || randomUUID(),
    dedupeKey: messageId.length > 0 ? messageId : undefined,
    timestamp: normalizeTimestampMs(rawTs, fallbackNow),
    text,
    viewer: buildWebViewer(uid, uname, {
      guardLevel: items[DANMU_INFO_GUARD_INDEX],
      isAdmin: Boolean(userTuple[DANMU_USER_ADMIN_INDEX]),
      anchorUid,
      medal: extractWebDanmuMedal(medalTuple),
    }),
    rawPayload: framePayload,
  }
}

function parseWebSendGiftEvent(
  body: Record<string, unknown>,
  roomId: string,
  anchorUid: string | undefined,
  fallbackNow: number,
  isCumulative: boolean,
): RawBililiveInboundEvent {
  const uid = readRecordString(body, 'uid')
  const uname = readRecordString(body, 'uname')
  const coinType = readRecordString(body, 'coin_type')
  const count = Math.max(
    1,
    Math.trunc(
      readRecordNumber(body, isCumulative ? 'combo_num' : 'num') ||
        readRecordNumber(body, 'total_num') ||
        1,
    ),
  )
  const rawTotalCoin = isCumulative
    ? readRecordNumber(body, 'combo_total_coin') || readRecordNumber(body, 'total_coin')
    : readRecordNumber(body, 'total_coin') || readRecordNumber(body, 'price') * count
  const isPaid = coinType === 'gold' && rawTotalCoin > 0
  const comboId = readRecordString(body, isCumulative ? 'combo_id' : 'batch_combo_id')
  const eventId = readRecordString(body, 'tid') || randomUUID()

  return {
    kind: 'gift',
    roomId,
    eventId,
    dedupeKey: readRecordString(body, 'tid') || undefined,
    timestamp: normalizeTimestampMs(readRecordNumber(body, 'timestamp'), fallbackNow),
    viewer: buildWebViewer(uid, uname, {
      avatarUrl: readRecordString(body, 'face'),
      guardLevel: body.guard_level,
      anchorUid,
    }),
    giftId: Math.trunc(readRecordNumber(body, isCumulative ? 'gift_id' : 'giftId')),
    giftName: readRecordString(body, isCumulative ? 'gift_name' : 'giftName'),
    count,
    paid: isPaid,
    priceFen: normalizeCoinToFen(rawTotalCoin, isPaid),
    comboId: comboId.length > 0 ? comboId : undefined,
    isCumulative,
    rawPayload: body,
  }
}

function parseWebSuperchatEvent(
  body: Record<string, unknown>,
  roomId: string,
  anchorUid: string | undefined,
  fallbackNow: number,
): RawBililiveInboundEvent {
  const userInfo = asJsonRecord(body.user_info) ?? {}
  const uid = readRecordString(body, 'uid')
  const scId = readRecordString(body, 'id') || randomUUID()

  return {
    kind: 'superchat',
    roomId,
    eventId: scId,
    dedupeKey: `sc:${scId}`,
    timestamp: normalizeTimestampMs(readRecordNumber(body, 'ts'), fallbackNow),
    viewer: buildWebViewer(uid, readRecordString(userInfo, 'uname'), {
      avatarUrl: readRecordString(userInfo, 'face'),
      guardLevel: userInfo.guard_level,
      isAdmin: Boolean(userInfo.manager),
      anchorUid,
    }),
    scId,
    message: readRecordString(body, 'message'),
    priceFen: normalizeRmbToFen(readRecordNumber(body, 'price')),
    durationSec: Math.max(0, Math.trunc(readRecordNumber(body, 'time'))),
    rawPayload: body,
  }
}

function parseWebGuardEvent(
  body: Record<string, unknown>,
  roomId: string,
  anchorUid: string | undefined,
  fallbackNow: number,
): RawBililiveInboundEvent {
  const uid = readRecordString(body, 'uid')
  const count = Math.max(1, Math.trunc(readRecordNumber(body, 'num') || 1))
  const unitPrice = readRecordNumber(body, 'price')

  return {
    kind: 'guard',
    roomId,
    eventId: randomUUID(),
    timestamp: normalizeTimestampMs(readRecordNumber(body, 'start_time'), fallbackNow),
    viewer: buildWebViewer(uid, readRecordString(body, 'username'), {
      guardLevel: body.guard_level,
      anchorUid,
    }),
    guardLevel: normalizePaidGuardLevel(body.guard_level),
    count,
    unit: '月',
    priceFen: normalizeCoinToFen(unitPrice * count, true),
    rawPayload: body,
  }
}

function parseWebInteractEvent(
  body: Record<string, unknown>,
  roomId: string,
  anchorUid: string | undefined,
  fallbackNow: number,
): RawBililiveInboundEvent | null {
  const msgType = Math.trunc(readRecordNumber(body, 'msg_type'))
  const kind =
    msgType === INTERACT_TYPE_ENTER
      ? 'enter'
      : msgType === INTERACT_TYPE_FOLLOW
        ? 'follow'
        : msgType === INTERACT_TYPE_SHARE
          ? 'share'
          : null
  if (kind === null) return null

  return {
    kind,
    roomId,
    eventId: randomUUID(),
    timestamp: normalizeTimestampMs(readRecordNumber(body, 'timestamp'), fallbackNow),
    viewer: buildWebViewer(readRecordString(body, 'uid'), readRecordString(body, 'uname'), {
      anchorUid,
    }),
    rawPayload: body,
  }
}

type WebCommandParser = (
  framePayload: Record<string, unknown>,
  body: Record<string, unknown>,
  roomId: string,
  anchorUid: string | undefined,
  fallbackNow: number,
) => RawBililiveInboundEvent | null

function parseWebOnlineEvent(
  _frame: Record<string, unknown>,
  body: Record<string, unknown>,
  roomId: string,
  _anchorUid: string | undefined,
  fallbackNow: number,
): RawBililiveInboundEvent {
  const count = Math.max(
    0,
    Math.trunc(readRecordNumber(body, 'count') || readRecordNumber(body, 'num')),
  )
  return { kind: 'online', roomId, timestamp: fallbackNow, onlineCount: count, rawPayload: body }
}

const WEB_COMMAND_PARSERS: Readonly<Record<string, WebCommandParser>> = {
  DANMU_MSG: (frame, _body, roomId, anchorUid, fallbackNow) =>
    parseWebDanmuEvent(frame, roomId, anchorUid, fallbackNow),
  SEND_GIFT: (_frame, body, roomId, anchorUid, fallbackNow) =>
    parseWebSendGiftEvent(body, roomId, anchorUid, fallbackNow, false),
  COMBO_SEND: (_frame, body, roomId, anchorUid, fallbackNow) =>
    parseWebSendGiftEvent(body, roomId, anchorUid, fallbackNow, true),
  SUPER_CHAT_MESSAGE: (_frame, body, roomId, anchorUid, fallbackNow) =>
    parseWebSuperchatEvent(body, roomId, anchorUid, fallbackNow),
  SUPER_CHAT_MESSAGE_DELETE: (_frame, body, roomId, _anchorUid, fallbackNow) => ({
    kind: 'superchat-delete',
    roomId,
    eventId: randomUUID(),
    timestamp: fallbackNow,
    scIds: Array.isArray(body.ids) ? body.ids.map((id) => String(id)) : [],
    rawPayload: body,
  }),
  GUARD_BUY: (_frame, body, roomId, anchorUid, fallbackNow) =>
    parseWebGuardEvent(body, roomId, anchorUid, fallbackNow),
  INTERACT_WORD: (_frame, body, roomId, anchorUid, fallbackNow) =>
    parseWebInteractEvent(body, roomId, anchorUid, fallbackNow),
  LIKE_INFO_V3_CLICK: (_frame, body, roomId, anchorUid, fallbackNow) => ({
    kind: 'like',
    roomId,
    eventId: randomUUID(),
    timestamp: fallbackNow,
    viewer: buildWebViewer(readRecordString(body, 'uid'), readRecordString(body, 'uname'), {
      anchorUid,
    }),
    count: 1,
    rawPayload: body,
  }),
  LIVE: (frame, _body, roomId, _anchorUid, fallbackNow) => ({
    kind: 'live-start',
    roomId,
    timestamp: normalizeTimestampMs(readRecordNumber(frame, 'live_time'), fallbackNow),
    title: readRecordString(frame, 'title'),
    areaName: readRecordString(frame, 'area_name'),
    rawPayload: frame,
  }),
  PREPARING: (frame, _body, roomId, _anchorUid, fallbackNow) => ({
    kind: 'live-end',
    roomId,
    timestamp: fallbackNow,
    rawPayload: frame,
  }),
  WARNING: (frame, _body, roomId, _anchorUid, fallbackNow) => ({
    kind: 'warning',
    roomId,
    eventId: randomUUID(),
    timestamp: fallbackNow,
    message: readRecordString(frame, 'msg'),
    rawPayload: frame,
  }),
  CUT_OFF: (frame, _body, roomId, _anchorUid, fallbackNow) => ({
    kind: 'cut-off',
    roomId,
    eventId: randomUUID(),
    timestamp: fallbackNow,
    message: readRecordString(frame, 'msg'),
    rawPayload: frame,
  }),
  ONLINE_RANK_COUNT: parseWebOnlineEvent,
  WATCHED_CHANGE: parseWebOnlineEvent,
}

/**
 * Parse a decoded Bilibili Web protocol `MESSAGE` command frame into a normalized
 * {@link RawBililiveInboundEvent}, or return `null` for unsupported/ignored commands.
 *
 * @param framePayload - Decoded JSON command payload (`{ cmd, data?, info? }`).
 * @param roomId - Canonical resolved room ID.
 * @param anchorUid - Optional anchor numeric UID used to flag `isAnchor`.
 * @param fallbackNow - Fallback UTC millisecond clock.
 * @returns Normalized {@link RawBililiveInboundEvent} or `null`.
 */
export function parseWebCommand(
  framePayload: Record<string, unknown>,
  roomId: string,
  anchorUid?: string,
  fallbackNow: number = Date.now(),
): RawBililiveInboundEvent | null {
  const baseCmd = readRecordString(framePayload, 'cmd').split(':')[0] ?? ''
  const parser = WEB_COMMAND_PARSERS[baseCmd]
  if (parser === undefined) return null
  const body = asJsonRecord(framePayload.data) ?? {}
  return parser(framePayload, body, roomId, anchorUid, fallbackNow)
}

function extractStemFromUrl(url: string): string {
  const slashIndex = url.lastIndexOf('/')
  const filename = slashIndex >= 0 ? url.slice(slashIndex + 1) : url
  const dotIndex = filename.lastIndexOf('.')
  return dotIndex > 0 ? filename.slice(0, dotIndex) : filename
}

/**
 * Stateful Bilibili Web protocol client handling short room ID resolution, WBI-signed
 * `getDanmuInfo`, WebSocket binary framing, 30-second heartbeats, anonymous `degraded`
 * read-only fallback when Cookie is omitted, and exponential backoff reconnects.
 */
export class BililiveWebClient {
  private readonly roomConfigId: string
  private readonly initialRoomId: string
  private webCredentials: WebSessionCredentials | null
  private readonly liveApiBaseUrl: string
  private readonly mainApiBaseUrl: string
  private readonly fetchFn: BililiveFetchFn
  private readonly socketFactory: (url: string) => WebSocket
  private readonly wsHeartbeatIntervalMs: number
  private readonly reconnectBaseDelayMs: number
  private readonly reconnectMaxDelayMs: number
  private readonly httpTimeoutMs: number
  private readonly now: () => number
  private readonly logger: BililiveClientLogger | undefined
  private readonly onEvent: (event: RawBililiveInboundEvent) => void
  private readonly onStatusChange: (update: WebClientStatusUpdate) => void
  private readonly onRoomResolved:
    | ((info: { readonly roomId: string; readonly anchorUid?: string }) => void)
    | undefined
  private readonly onCookieExpired: ((reason: string) => void) | undefined
  private isCookieDegraded = false

  private resolvedRoomId: string
  private anchorUid: string | undefined
  private cachedWbiKeys: {
    readonly imgKey: string
    readonly subKey: string
    readonly expiresAt: number
  } | null = null
  private activeSocket: WebSocket | null = null
  private connectionId = 0
  private reconnectAttempt = 0
  private isStopped = true
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private wsHeartbeatTimer: ReturnType<typeof setInterval> | null = null

  /**
   * Construct a {@link BililiveWebClient}.
   *
   * @param options - Room ID, optional Web cookie, API endpoints, and callbacks.
   */
  constructor(options: BililiveWebClientOptions) {
    this.roomConfigId = options.roomConfigId
    this.initialRoomId = options.roomId
    this.resolvedRoomId = options.roomId
    this.webCredentials = extractWebSessionCredentials(options.webCookie)
    this.liveApiBaseUrl = (options.liveApiBaseUrl ?? DEFAULT_WEB_LIVE_API_BASE_URL).replace(
      /\/+$/,
      '',
    )
    this.mainApiBaseUrl = (options.mainApiBaseUrl ?? DEFAULT_WEB_MAIN_API_BASE_URL).replace(
      /\/+$/,
      '',
    )
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init))
    this.socketFactory = options.socketFactory ?? ((url) => new WebSocket(url))
    this.wsHeartbeatIntervalMs = options.wsHeartbeatIntervalMs ?? DEFAULT_WEB_WS_HEARTBEAT_MS
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_WEB_HTTP_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
    this.logger = options.logger
    this.onEvent = options.onEvent
    this.onStatusChange = options.onStatusChange
    this.onRoomResolved = options.onRoomResolved
    this.onCookieExpired = options.onCookieExpired
  }

  /** Whether valid `SESSDATA` + `bili_jct` credentials are available for outbound danmaku. */
  get canSendDanmaku(): boolean {
    return this.webCredentials !== null
  }

  /**
   * Drop expired Web session credentials and degrade subsequent connections to anonymous
   * read-only mode (`DEGRADED`).
   */
  degradeToAnonymous(): void {
    this.webCredentials = null
    this.isCookieDegraded = true
  }

  /** Resolved canonical (non-short) Bilibili room ID. */
  get currentRoomId(): string {
    return this.resolvedRoomId
  }

  /** Start resolving room info and dialing the Web protocol WebSocket stream. */
  async start(): Promise<void> {
    this.isStopped = false
    this.reconnectAttempt = 0
    this.onStatusChange({ status: BililiveRoomStatus.STARTING })
    await this.connectCycle()
  }

  /** Stop reconnect and WebSocket heartbeat timers. */
  stopTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.wsHeartbeatTimer !== null) {
      clearInterval(this.wsHeartbeatTimer)
      this.wsHeartbeatTimer = null
    }
  }

  /** Mark client stopped, bump epoch fence, and close the active WebSocket connection. */
  closeSocket(): void {
    this.isStopped = true
    this.connectionId += 1
    this.closeCurrentSocketOnly()
    this.onStatusChange({ status: BililiveRoomStatus.STOPPED })
  }

  /** Execute full teardown: stop timers and close WebSocket. */
  async stop(): Promise<void> {
    this.isStopped = true
    this.connectionId += 1
    this.stopTimers()
    this.closeCurrentSocketOnly()
    this.onStatusChange({ status: BililiveRoomStatus.STOPPED })
  }

  private closeCurrentSocketOnly(): void {
    const socket = this.activeSocket
    this.activeSocket = null
    closeWebSocketSafely(socket, WS_NORMAL_CLOSE_CODE, WS_CLOSING_REASON)
  }

  private async connectCycle(): Promise<void> {
    if (this.isStopped) return
    try {
      await this.resolveRoomInit()
      const danmuInfo = await this.fetchDanmuInfo()
      if (this.isStopped) return
      this.dialWebSocket(danmuInfo)
    } catch (error) {
      if (this.isStopped) return
      this.logger?.warn(
        { err: error, roomConfigId: this.roomConfigId },
        'Web protocol bootstrap failed; scheduling reconnect',
      )
      this.onStatusChange({ status: BililiveRoomStatus.RECONNECTING })
      this.scheduleReconnect()
    }
  }

  private async resolveRoomInit(): Promise<void> {
    const url = `${this.liveApiBaseUrl}/room/v1/Room/room_init?id=${encodeURIComponent(this.initialRoomId)}`
    const response = await this.fetchFn(url, {
      headers: this.buildOptionalCookieHeaders(),
      signal: AbortSignal.timeout(this.httpTimeoutMs),
    })
    if (!response.ok) return
    const decoded = asJsonRecord(await response.json())
    const data = asJsonRecord(decoded?.data)
    if (data === null) return

    const realRoomId = readRecordString(data, 'room_id')
    const anchorUid = readRecordString(data, 'uid')
    if (realRoomId.length > 0) this.resolvedRoomId = realRoomId
    if (anchorUid.length > 0 && anchorUid !== '0') this.anchorUid = anchorUid
    this.onRoomResolved?.({ roomId: this.resolvedRoomId, anchorUid: this.anchorUid })
  }

  private async fetchWbiKeys(): Promise<{
    readonly imgKey: string
    readonly subKey: string
  } | null> {
    const currentMs = this.now()
    if (this.cachedWbiKeys !== null && this.cachedWbiKeys.expiresAt > currentMs) {
      return this.cachedWbiKeys
    }

    try {
      const response = await this.fetchFn(`${this.mainApiBaseUrl}/x/web-interface/nav`, {
        headers: this.buildOptionalCookieHeaders(),
        signal: AbortSignal.timeout(this.httpTimeoutMs),
      })
      if (!response.ok) return null
      const decoded = asJsonRecord(await response.json())
      const navData = asJsonRecord(decoded?.data)
      const navCode = typeof decoded?.code === 'number' ? decoded.code : WEB_RESPONSE_OK_CODE
      if (
        this.webCredentials !== null &&
        (navCode === NAV_NOT_LOGGED_IN_CODE || navData?.isLogin === false)
      ) {
        this.degradeToAnonymous()
        this.onCookieExpired?.(NAV_COOKIE_EXPIRED_REASON)
      }
      const wbiImg = asJsonRecord(navData?.wbi_img)
      if (wbiImg === null) return null

      const imgKey = extractStemFromUrl(readRecordString(wbiImg, 'img_url'))
      const subKey = extractStemFromUrl(readRecordString(wbiImg, 'sub_url'))
      if (imgKey.length === 0 || subKey.length === 0) return null

      this.cachedWbiKeys = { imgKey, subKey, expiresAt: currentMs + WBI_KEY_CACHE_TTL_MS }
      return this.cachedWbiKeys
    } catch {
      return null
    }
  }

  private async fetchDanmuInfo(): Promise<ResolvedDanmuInfo> {
    const wbiKeys = await this.fetchWbiKeys()
    const baseParams = { id: this.resolvedRoomId, type: 0 }
    const query =
      wbiKeys !== null
        ? signWbiParams(
            baseParams,
            wbiKeys.imgKey,
            wbiKeys.subKey,
            Math.floor(this.now() / SECONDS_TO_MS),
          )
        : `id=${encodeURIComponent(this.resolvedRoomId)}&type=0`

    const response = await this.fetchFn(
      `${this.liveApiBaseUrl}/xlive/web-room/v1/index/getDanmuInfo?${query}`,
      {
        headers: this.buildOptionalCookieHeaders(),
        signal: AbortSignal.timeout(this.httpTimeoutMs),
      },
    )
    if (!response.ok) {
      throw new Error(`getDanmuInfo returned HTTP ${response.status}`)
    }

    const decoded = asJsonRecord(await response.json())
    const data = asJsonRecord(decoded?.data)
    const token = data ? readRecordString(data, 'token') : ''
    const rawHosts = Array.isArray(data?.host_list) ? data.host_list : []
    const hosts: ResolvedDanmuHost[] = []

    for (const rawHost of rawHosts) {
      const hostRecord = asJsonRecord(rawHost)
      if (hostRecord === null) continue
      const host = readRecordString(hostRecord, 'host')
      const wssPort =
        Math.trunc(readRecordNumber(hostRecord, 'wss_port')) || DEFAULT_FALLBACK_WSS_PORT
      if (host.length > 0) hosts.push({ host, wssPort })
    }

    const fallbackHost: ResolvedDanmuHost = {
      host: DEFAULT_FALLBACK_WSS_HOST,
      wssPort: DEFAULT_FALLBACK_WSS_PORT,
    }
    const primaryHost = hosts[0] ?? fallbackHost
    if (hosts.length === 0) hosts.push(fallbackHost)
    return { token, primaryHost, hosts }
  }

  private dialWebSocket(danmuInfo: ResolvedDanmuInfo): void {
    const connId = ++this.connectionId
    this.stopTimers()
    this.closeCurrentSocketOnly()

    const wsUrl = `wss://${danmuInfo.primaryHost.host}:${danmuInfo.primaryHost.wssPort}/sub`
    const socket = this.socketFactory(wsUrl)
    this.activeSocket = socket
    this.bindSocketListeners(socket, danmuInfo.token, connId)
  }

  private bindSocketListeners(socket: WebSocket, token: string, connId: number): void {
    socket.on('open', () => {
      if (connId !== this.connectionId || this.isStopped) {
        socket.close(WS_NORMAL_CLOSE_CODE, WS_CLOSING_REASON)
        return
      }
      const numericUid = this.webCredentials?.uid ? Number(this.webCredentials.uid) : 0
      socket.send(
        encodeAuthPacket({
          uid: Number.isFinite(numericUid) ? numericUid : 0,
          roomid: Number(this.resolvedRoomId),
          protover: WEB_AUTH_PROTOVER,
          platform: 'web',
          type: WEB_AUTH_TYPE,
          key: token,
        }),
      )
    })

    socket.on('message', (raw) => {
      if (connId !== this.connectionId || this.isStopped) return
      this.handleRawFrame(normalizeWsRawBuffer(raw), connId)
    })

    socket.on('error', (error) => {
      if (connId !== this.connectionId || this.isStopped) return
      this.logger?.warn({ err: error, roomConfigId: this.roomConfigId }, 'Web protocol WS error')
    })

    socket.on('close', () => {
      if (connId !== this.connectionId) return
      this.activeSocket = null
      this.stopTimers()
      if (this.isStopped) return
      this.onStatusChange({
        status: BililiveRoomStatus.RECONNECTING,
        reasonCode: BililiveReasonCode.DISCONNECTED,
      })
      this.scheduleReconnect()
    })
  }

  private handleRawFrame(buffer: Buffer, connId: number): void {
    let packets: readonly DecodedBililivePacket[]
    try {
      packets = decodePackets(buffer)
    } catch (error) {
      this.logger?.warn(
        { err: error, roomConfigId: this.roomConfigId },
        'Ignored malformed Bilibili Web binary frame',
      )
      return
    }

    for (const packet of packets) {
      this.handleDecodedPacket(packet, connId)
    }
  }

  private handleDecodedPacket(packet: DecodedBililivePacket, connId: number): void {
    if (packet.op === BililivePacketOp.AUTH_REPLY) {
      const code = readRecordNumber(packet.payload, 'code')
      if (code === WEB_RESPONSE_OK_CODE) {
        this.reconnectAttempt = 0
        this.startHeartbeat(connId)
        if (this.webCredentials === null) {
          this.onStatusChange({
            status: BililiveRoomStatus.DEGRADED,
            reasonCode: this.isCookieDegraded
              ? BililiveReasonCode.COOKIE_EXPIRED
              : BililiveReasonCode.ANONYMOUS_READONLY,
          })
          return
        }
        this.onStatusChange({ status: BililiveRoomStatus.ONLINE })
        return
      }
      this.activeSocket?.close(WS_NORMAL_CLOSE_CODE, 'web auth failed')
      return
    }

    if (packet.op === BililivePacketOp.HEARTBEAT_REPLY) {
      this.onEvent({
        kind: 'online',
        roomId: this.resolvedRoomId,
        timestamp: this.now(),
        onlineCount: packet.popularity,
      })
      return
    }

    const parsed = parseWebCommand(packet.payload, this.resolvedRoomId, this.anchorUid, this.now())
    if (parsed !== null) {
      this.onEvent(parsed)
    }
  }

  private startHeartbeat(connId: number): void {
    this.stopTimers()
    this.wsHeartbeatTimer = setInterval(() => {
      if (connId !== this.connectionId || this.activeSocket?.readyState !== WebSocket.OPEN) return
      this.activeSocket.send(encodeHeartbeatPacket())
    }, this.wsHeartbeatIntervalMs)
    this.wsHeartbeatTimer.unref?.()
  }

  private scheduleReconnect(): void {
    if (this.isStopped) return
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
      void this.connectCycle()
    }, delayMs)
    this.reconnectTimer.unref?.()
  }

  private buildOptionalCookieHeaders(): Record<string, string> {
    if (this.webCredentials === null) return {}
    return { Cookie: this.webCredentials.rawCookie }
  }
}
