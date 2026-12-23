/**
 * Cross-platform WebGL Live2D HTTP/WebSocket hub (`Live2dWebglHub`).
 *
 * Serves the WebGL2 Live2D stage HTML/JS, strictly `fstat`-confined static model/texture/
 * background/SDK assets, and token-authenticated read-only WebSocket state + 30Hz lip-sync
 * broadcasts. Can be mounted directly on `ctx.webui.registerPublicApp('/public/plugin-live2d', ...)`
 * AND/OR run as a standalone local HTTP/WS server.
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { isPlainRecord } from '@elysia-ai/kernel'
import { type RawData, type WebSocket, WebSocketServer } from 'ws'
import {
  CUBISM_CORE_JS_FILENAME,
  DEFAULT_LIVE2D_HOST,
  LIVE2D_PUBLIC_BASE_PATH,
  Live2dRenderBackend,
  type Live2dStageChangedEvent,
  type Live2dWebglPushFrame,
  type Live2dWebglStatePayload,
  parseStagePatch,
  parseTransformPatch,
} from './config.ts'
import {
  MAX_EXTRA_JSON_BYTES,
  MAX_MOC3_BYTES,
  MAX_MODEL3_JSON_BYTES,
  MAX_TEXTURE_FILE_BYTES,
  readConfinedFileBounded,
} from './model-validator.ts'
import {
  buildLive2dWebglHtml,
  LIVE2D_WEBGL_CSP_HEADER,
  LIVE2D_WEBGL_RENDERER_SCRIPT,
} from './webgl-renderer-assets.ts'

/** Custom WebSocket close code sent when authentication fails or token is revoked. */
export const LIVE2D_WS_CLOSE_UNAUTHORIZED = 4_001

/** Custom WebSocket close code sent when a slow WebGL consumer exceeds backpressure limits. */
export const LIVE2D_WS_CLOSE_SLOW_CONSUMER = 4_008

/** Standard WebSocket close code sent during graceful shutdown. */
export const LIVE2D_WS_CLOSE_GOING_AWAY = 1_001

/** Standard WebSocket close code sent when a client floods inbound messages past rate limits (`R4-N11`). */
export const LIVE2D_WS_CLOSE_POLICY_VIOLATION = 1_008

/** Default steady-state inbound WS message rate limit per connection (messages/second). */
export const DEFAULT_LIVE2D_WS_INBOUND_RATE_PER_SEC = 60

/** Default inbound WS token-bucket burst allowance per connection. */
export const DEFAULT_LIVE2D_WS_INBOUND_BURST = 120

/** Consecutive dropped inbound frames over rate limit before closing the abusive socket. */
export const DEFAULT_LIVE2D_WS_MAX_RATE_DROPS = 20

const MS_PER_SECOND = 1_000
const RATE_BUCKET_IDLE_TTL_MS = 5 * 60_000
const MAX_TRACKED_RATE_BUCKETS = 256
const TOKEN_FINGERPRINT_HEX_LENGTH = 16
const IPV4_MAPPED_PREFIX_PATTERN = /^::ffff:/i

/** Hard ceiling on simultaneous WebGL Live2D viewer WebSocket sessions. */
export const MAX_LIVE2D_WS_CLIENTS = 32

/** Hard maximum inbound WebSocket frame size in bytes (telemetry / unlocked drag). */
export const MAX_LIVE2D_WS_INBOUND_BYTES = 4_096

/** Slow-consumer `bufferedAmount` drop threshold in bytes (`256 KiB`). */
export const MAX_LIVE2D_WS_BUFFERED_BYTES = 256 * 1_024

/** Hard ceiling for user-provided `live2dcubismcore.min.js` (`16 MiB`). */
export const MAX_CUBISM_CORE_JS_BYTES = 16 * 1_024 * 1_024

const HTTP_STATUS_OK = 200
const HTTP_STATUS_NOT_MODIFIED = 304
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_UNAUTHORIZED = 401
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_METHOD_NOT_ALLOWED = 405
const HTTP_STATUS_TOO_MANY_REQUESTS = 429
const HTTP_STATUS_INTERNAL_SERVER_ERROR = 500
const HTTP_METHOD_GET = 'GET'
const HTTP_METHOD_HEAD = 'HEAD'
const MAX_CONSECUTIVE_SLOW_DROPS = 3
const MAX_TELEMETRY_REASON_LENGTH = 256
const ETAG_HASH_ALGORITHM = 'sha256'
const ETAG_HEX_LENGTH = 16
const WEAK_ETAG_PREFIX = 'W/'
const WILDCARD_ETAG = '*'
const CACHE_CONTROL_PRIVATE_NO_CACHE = 'private, no-cache'
const CACHE_CONTROL_NO_STORE = 'no-store'
const CACHE_CONTROL_NO_CACHE = 'no-cache'
const CONTENT_TYPE_OPTIONS_NOSNIFF = 'nosniff'
const HEADER_IF_NONE_MATCH = 'if-none-match'
const JSON_EXTENSION = '.json'
const MODEL3_JSON_SUFFIX = '.model3.json'
const PATH_ESCAPE_ERROR_KIND = 'path_escape'
const LIVE2D_TOKEN_HEADER = 'x-live2d-token'
const TOKEN_QUERY_PARAM = 'token'
const WS_PROTOCOL_NAME = 'elysia-live2d'
const WS_PROTOCOL_PREFIX = 'elysia-live2d.'
const DUMMY_LOOPBACK_ORIGIN = 'http://127.0.0.1'
const LOCAL_REMOTE_ADDRESS_FALLBACK = 'local'
const TOKEN_HASH_ALGORITHM = 'sha256'
const RENDERER_SCRIPT_ROUTE = '/renderer.js'
const INDEX_HTML_ROUTE = '/index.html'
const SNAPSHOT_ROUTE = '/snapshot'
const WS_ROUTE_SUFFIX = '/ws'
const MODEL_ASSET_ROUTE_PREFIX = '/assets/model/'
const BG_ASSET_ROUTE_PREFIX = '/assets/bg/'
const SDK_CORE_ROUTE = `/sdk/${CUBISM_CORE_JS_FILENAME}`
const CONTENT_TYPE_TEXT_PLAIN = 'text/plain'
const CONTENT_TYPE_JS = 'text/javascript; charset=utf-8'
const CONTENT_TYPE_JSON = 'application/json; charset=utf-8'
const CONTENT_TYPE_HTML = 'text/html; charset=utf-8'
const CLIENT_MESSAGE_TELEMETRY = 'client.telemetry'
const CLIENT_MESSAGE_STAGE_CHANGED = 'stage.changed'
const RAW_TRAVERSAL_SEGMENT_PATTERN =
  /(?:^|\/|%2f|%5c|\\)(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:\/|%2f|%5c|\\|$|\?)/i

const STATIC_MIME_AND_CAP_BY_EXT: Readonly<
  Record<string, { readonly mime: string; readonly maxBytes: number }>
> = Object.freeze({
  '.moc3': { mime: 'application/octet-stream', maxBytes: MAX_MOC3_BYTES },
  '.json': { mime: CONTENT_TYPE_JSON, maxBytes: MAX_MODEL3_JSON_BYTES },
  '.png': { mime: 'image/png', maxBytes: MAX_TEXTURE_FILE_BYTES },
  '.jpg': { mime: 'image/jpeg', maxBytes: MAX_TEXTURE_FILE_BYTES },
  '.jpeg': { mime: 'image/jpeg', maxBytes: MAX_TEXTURE_FILE_BYTES },
  '.js': { mime: CONTENT_TYPE_JS, maxBytes: MAX_CUBISM_CORE_JS_BYTES },
})

/** Structural HTTP upgrade request shape compatible with Node `IncomingMessage` and WebUI seam. */
export interface Live2dWsUpgradeContext {
  readonly request: {
    readonly url?: string
    readonly method?: string
    readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>
  }
  readonly socket: {
    write(chunk: string | Uint8Array): boolean
    end(chunk?: string | Uint8Array): unknown
    destroy(error?: Error): unknown
  }
  readonly head: Uint8Array
  readonly pathname: string
  /** Peer IP address propagated by WebUI `registerPublicApp` or standalone HTTP upgrade. */
  readonly remoteAddress?: string
  /** Whether the upgrade arrived directly on the standalone HTTP/WS listener. */
  readonly isStandaloneRequest?: boolean
}

/** Structural Fetch-standard public app handler accepted by `ctx.webui.registerPublicApp`. */
export interface Live2dPublicFetchApp {
  fetch(request: Request): Promise<Response>
}

/** Construction options for {@link Live2dWebglHub}. */
export interface Live2dWebglHubOptions {
  /** Authentication token guarding HTTP snapshot/assets and WS upgrades. */
  readonly token: string
  /** When `true`, standalone loopback requests bypass token auth (WebUI routes remain token-gated). */
  readonly shouldAllowUnauthenticatedStandalone?: boolean
  /** Canonical root directory containing Live2D models. */
  readonly modelsDir: string
  /** Canonical root directory containing stage background images. */
  readonly stageBackgroundDir: string
  /** Optional directory containing user-supplied `live2dcubismcore.min.js`. */
  readonly sdkDir: string
  /** Getter returning the current authoritative render-ready state snapshot. */
  readonly getState: () => Live2dWebglStatePayload
  /** Optional callback receiving browser-reported FPS, active backend, and optional downgrade reason. */
  readonly onClientTelemetry?: (fps: number, backend: Live2dRenderBackend, reason?: string) => void
  /** Optional callback invoked when an unlocked interactive client reports stage/transform edits. */
  readonly onClientStageChanged?: (event: Live2dStageChangedEvent) => void
  /** Optional steady-state inbound WS messages/sec ceiling per connection (defaults to `60`). */
  readonly inboundRatePerSec?: number
  /** Optional inbound WS burst token bucket capacity per connection (defaults to `120`). */
  readonly inboundBurst?: number
  /** Optional consecutive over-limit drops before closing socket with `1008` (defaults to `20`). */
  readonly maxInboundRateDrops?: number
  /** Optional maximum tracked IP rate-limit buckets before LRU eviction (defaults to `256`). */
  readonly maxTrackedRateBuckets?: number
  /** Optional injectable wall-clock returning UTC epoch milliseconds for deterministic tests. */
  readonly now?: () => number
}

interface SharedInboundRateBucket {
  readonly key: string
  tokens: number
  lastRefillMs: number
  lastSeenMs: number
  activeConnections: number
}

interface TrackedWsClient {
  readonly socket: WebSocket
  readonly rateBucket: SharedInboundRateBucket
  slowDrops: number
  rateLimitDrops: number
  isDetached: boolean
}

function normalizeRemoteAddress(rawAddress: string | undefined): string {
  const trimmed = rawAddress?.trim()
  if (!trimmed) return LOCAL_REMOTE_ADDRESS_FALLBACK
  return trimmed.replace(IPV4_MAPPED_PREFIX_PATTERN, '').toLowerCase()
}

function buildRateBucketKey(token: string, remoteAddress: string | undefined): string {
  const tokenFingerprint = createHash(TOKEN_HASH_ALGORITHM)
    .update(token)
    .digest('hex')
    .slice(0, TOKEN_FINGERPRINT_HEX_LENGTH)
  return `${normalizeRemoteAddress(remoteAddress)}|${tokenFingerprint}`
}

function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

function parseLocalRequestUrl(rawUrl: string | undefined): URL | null {
  try {
    return new URL(rawUrl ?? '/', DUMMY_LOOPBACK_ORIGIN)
  } catch {
    return null
  }
}

function isTokenEqualTimingSafe(candidate: string, expected: string): boolean {
  if (candidate.length === 0 || expected.length === 0) return false
  const candidateBuffer = Buffer.from(candidate, 'utf8')
  const expectedBuffer = Buffer.from(expected, 'utf8')
  if (candidateBuffer.byteLength !== expectedBuffer.byteLength) return false
  return timingSafeEqual(candidateBuffer, expectedBuffer)
}

function resolvePositiveOption(
  value: number | undefined,
  fallback: number,
  options?: { readonly min?: number; readonly isInteger?: boolean },
): number {
  const candidate = value ?? fallback
  const minValue = options?.min ?? 0
  const isValid =
    Number.isFinite(candidate) &&
    (options?.min === undefined ? candidate > 0 : candidate >= minValue)
  if (!isValid) return fallback
  return options?.isInteger ? Math.floor(candidate) : candidate
}

function readHeaderString(
  headers: Readonly<Record<string, string | readonly string[] | undefined>> | Headers,
  key: string,
): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(key) ?? undefined
  }
  const value = headers[key] ?? headers[key.toLowerCase()]
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value[0]
  return undefined
}

function extractTokenFromWsSubprotocols(protocolHeader: string | undefined): string {
  if (protocolHeader === undefined) return ''
  for (const rawPart of protocolHeader.split(',')) {
    const trimmed = rawPart.trim()
    if (trimmed.startsWith(WS_PROTOCOL_PREFIX)) {
      return trimmed.slice(WS_PROTOCOL_PREFIX.length)
    }
  }
  return ''
}

function extractTokenFromRequest(
  url: URL,
  headers: Readonly<Record<string, string | readonly string[] | undefined>> | Headers,
): string {
  const queryToken = url.searchParams.get(TOKEN_QUERY_PARAM)?.trim() ?? ''
  if (queryToken.length > 0) return queryToken
  const headerToken = readHeaderString(headers, LIVE2D_TOKEN_HEADER)?.trim() ?? ''
  if (headerToken.length > 0) return headerToken
  return extractTokenFromWsSubprotocols(readHeaderString(headers, 'sec-websocket-protocol'))
}

function decodeRawWsData(raw: RawData): string {
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString('utf8')
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8')
  return Buffer.from(raw).toString('utf8')
}

function decodeSafeSubpath(rawSubpath: string): string | null {
  try {
    const decoded = rawSubpath
      .split('/')
      .filter((segment) => segment.length > 0)
      .map((segment) => decodeURIComponent(segment))
      .join('/')
    return decoded.length > 0 ? decoded : null
  } catch {
    return null
  }
}

function writeUpgradeError(
  socket: Live2dWsUpgradeContext['socket'],
  status: number,
  reason: string,
): void {
  socket.write(
    `HTTP/1.1 ${String(status)} ${reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
  )
  socket.destroy()
}

function buildTextResponse(status: number, body: string, contentType: string): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': CACHE_CONTROL_NO_STORE,
      'X-Content-Type-Options': CONTENT_TYPE_OPTIONS_NOSNIFF,
    },
  })
}

function computeStrongEtag(bytes: Buffer): string {
  const digest = createHash(ETAG_HASH_ALGORITHM)
    .update(bytes)
    .digest('hex')
    .slice(0, ETAG_HEX_LENGTH)
  return `"sha256-${digest}"`
}

function isIfNoneMatchSatisfied(ifNoneMatchHeader: string | undefined, etag: string): boolean {
  if (ifNoneMatchHeader === undefined || ifNoneMatchHeader.trim().length === 0) return false
  return ifNoneMatchHeader.split(',').some((candidate) => {
    const trimmed = candidate.trim()
    return trimmed === WILDCARD_ETAG || trimmed === etag || trimmed === `${WEAK_ETAG_PREFIX}${etag}`
  })
}

function buildBinaryResponse(
  bytes: Buffer,
  contentType: string,
  ifNoneMatchHeader?: string,
): Response {
  const etag = computeStrongEtag(bytes)
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': CACHE_CONTROL_PRIVATE_NO_CACHE,
    ETag: etag,
    'X-Content-Type-Options': CONTENT_TYPE_OPTIONS_NOSNIFF,
  }
  if (isIfNoneMatchSatisfied(ifNoneMatchHeader, etag)) {
    return new Response(null, { status: HTTP_STATUS_NOT_MODIFIED, headers })
  }
  return new Response(new Uint8Array(bytes), {
    status: HTTP_STATUS_OK,
    headers,
  })
}

/**
 * Cross-platform WebGL2 Live2D stage server managing HTTP assets, WebSocket broadcast fan-out,
 * and optional standalone loopback hosting.
 */
export class Live2dWebglHub {
  private readonly options: Live2dWebglHubOptions
  private readonly wsServer: WebSocketServer
  private readonly clients = new Set<TrackedWsClient>()
  private readonly sharedRateBuckets = new Map<string, SharedInboundRateBucket>()
  private token: string
  private isStandaloneUnauthenticatedAllowed: boolean
  private sdkDir: string
  private standaloneServer: Server | null = null
  private standaloneBoundPort = 0
  private standaloneHost = DEFAULT_LIVE2D_HOST

  constructor(options: Live2dWebglHubOptions) {
    this.options = options
    this.token = options.token
    this.isStandaloneUnauthenticatedAllowed = Boolean(options.shouldAllowUnauthenticatedStandalone)
    this.sdkDir = options.sdkDir
    this.wsServer = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_LIVE2D_WS_INBOUND_BYTES,
      handleProtocols(protocols) {
        if (protocols.has(WS_PROTOCOL_NAME)) return WS_PROTOCOL_NAME
        return false
      },
    })
  }

  /** Number of currently connected browser/OBS WebGL viewer sockets. */
  get clientCount(): number {
    return this.clients.size
  }

  /** Concrete bound TCP port of the standalone HTTP/WS server, or `0` when not running. */
  get boundPort(): number {
    return this.standaloneBoundPort
  }

  /** Direct standalone URL (with token unless unauthenticated standalone access is enabled), or `null` when stopped. */
  get standaloneUrl(): string | null {
    if (this.standaloneServer === null) return null
    const formattedHost = formatHostForUrl(this.standaloneHost)
    const origin = `http://${formattedHost}:${String(this.standaloneBoundPort)}/`
    return this.isStandaloneUnauthenticatedAllowed
      ? origin
      : `${origin}?${TOKEN_QUERY_PARAM}=${encodeURIComponent(this.token)}`
  }

  /**
   * Update the confined directory used to serve `live2dcubismcore.min.js`.
   *
   * @param nextSdkDir - Resolved absolute directory containing optional Cubism Core assets.
   */
  setSdkDir(nextSdkDir: string): void {
    this.sdkDir = nextSdkDir
  }

  /**
   * Update the active authentication token guarding WebUI routes and authenticated standalone access.
   *
   * @param nextToken - Non-empty bearer token compared in constant time.
   */
  setToken(nextToken: string): void {
    this.token = nextToken
  }

  /**
   * Enable or disable tokenless access strictly for direct standalone listener requests.
   *
   * @param isAllowed - When `true`, direct standalone HTTP/WS requests skip token verification.
   */
  setAllowUnauthenticatedStandalone(isAllowed: boolean): void {
    this.isStandaloneUnauthenticatedAllowed = isAllowed
  }

  /**
   * Create a Fetch-standard sub-app compatible with `ctx.webui.registerPublicApp('/public/plugin-live2d', ...)`.
   *
   * @param basePath - Public mount prefix used for resolving renderer script URLs.
   * @returns Fetch-standard public app handler.
   */
  createPublicFetchApp(basePath: string = LIVE2D_PUBLIC_BASE_PATH): Live2dPublicFetchApp {
    return {
      fetch: (request: Request) =>
        this.handleFetchRequest(request, { basePath, isStandaloneRequest: false }),
    }
  }

  /**
   * Serve a confined static Live2D renderer script, model/background asset, or optional Cubism SDK
   * file by sub-route path for pre-authenticated in-process callers (such as `/overlay/live2d`).
   *
   * Enforces identical path-traversal blocking, MIME whitelisting, and `fstat`-confined bounded
   * reads as direct `/public/plugin-live2d` requests.
   *
   * @param routePath - Sub-route path (`/renderer.js`, `/assets/model/*`, `/assets/bg/*`, `/sdk/*`).
   * @param ifNoneMatchHeader - Optional `If-None-Match` header for conditional `304` revalidation.
   * @returns Fetch-standard {@link Response}.
   */
  async serveAssetByRoutePath(routePath: string, ifNoneMatchHeader?: string): Promise<Response> {
    if (RAW_TRAVERSAL_SEGMENT_PATTERN.test(routePath)) {
      return buildTextResponse(HTTP_STATUS_FORBIDDEN, 'Forbidden', CONTENT_TYPE_TEXT_PLAIN)
    }
    const normalizedPath = routePath.startsWith('/') ? routePath : `/${routePath}`
    if (normalizedPath === RENDERER_SCRIPT_ROUTE) {
      return new Response(LIVE2D_WEBGL_RENDERER_SCRIPT, {
        status: HTTP_STATUS_OK,
        headers: {
          'Content-Type': CONTENT_TYPE_JS,
          'Cache-Control': CACHE_CONTROL_NO_CACHE,
          'X-Content-Type-Options': CONTENT_TYPE_OPTIONS_NOSNIFF,
        },
      })
    }
    if (normalizedPath.startsWith(MODEL_ASSET_ROUTE_PREFIX)) {
      return this.serveConfinedStaticAsset(
        this.options.modelsDir,
        normalizedPath.slice(MODEL_ASSET_ROUTE_PREFIX.length),
        ifNoneMatchHeader,
      )
    }
    if (normalizedPath.startsWith(BG_ASSET_ROUTE_PREFIX)) {
      return this.serveConfinedStaticAsset(
        this.options.stageBackgroundDir,
        normalizedPath.slice(BG_ASSET_ROUTE_PREFIX.length),
        ifNoneMatchHeader,
      )
    }
    if (normalizedPath === SDK_CORE_ROUTE) {
      return this.serveConfinedStaticAsset(this.sdkDir, CUBISM_CORE_JS_FILENAME, ifNoneMatchHeader)
    }
    return buildTextResponse(HTTP_STATUS_NOT_FOUND, 'Not Found', CONTENT_TYPE_TEXT_PLAIN)
  }

  /**
   * Handle an incoming HTTP WebSocket upgrade request from either `ctx.webui` `onUpgrade`
   * or the standalone loopback HTTP server.
   */
  handleUpgrade(upgradeCtx: Live2dWsUpgradeContext): void {
    const parsedUrl = parseLocalRequestUrl(upgradeCtx.request.url)
    if (parsedUrl === null) {
      writeUpgradeError(upgradeCtx.socket, HTTP_STATUS_BAD_REQUEST, 'Bad Request')
      return
    }

    const normalizedPath = upgradeCtx.pathname.replace(/\/+$/, '')
    if (!normalizedPath.endsWith(WS_ROUTE_SUFFIX)) {
      writeUpgradeError(upgradeCtx.socket, HTTP_STATUS_NOT_FOUND, 'Not Found')
      return
    }

    if (
      !this.isAuthorizedRequest(
        parsedUrl,
        upgradeCtx.request.headers,
        upgradeCtx.isStandaloneRequest === true,
      )
    ) {
      writeUpgradeError(upgradeCtx.socket, HTTP_STATUS_UNAUTHORIZED, 'Unauthorized')
      return
    }

    if (this.clients.size >= MAX_LIVE2D_WS_CLIENTS) {
      writeUpgradeError(upgradeCtx.socket, HTTP_STATUS_TOO_MANY_REQUESTS, 'Too Many Requests')
      return
    }

    const resolvedRemoteAddress =
      upgradeCtx.remoteAddress ?? (upgradeCtx.request as IncomingMessage).socket?.remoteAddress

    this.wsServer.handleUpgrade(
      upgradeCtx.request as IncomingMessage,
      upgradeCtx.socket as unknown as Duplex,
      Buffer.from(upgradeCtx.head),
      (socket) => {
        this.handleWsConnection(socket, resolvedRemoteAddress)
      },
    )
  }

  /**
   * Broadcast a JSON frame to all connected WebGL viewers with backpressure shedding.
   *
   * @param frame - Authoritative Live2D state or 30Hz lip-sync push frame.
   */
  broadcastFrame(frame: Live2dWebglPushFrame): void {
    if (this.clients.size === 0) return
    const serialized = JSON.stringify(frame)
    for (const client of [...this.clients]) {
      if (client.socket.readyState !== client.socket.OPEN) continue
      if (client.socket.bufferedAmount > MAX_LIVE2D_WS_BUFFERED_BYTES) {
        client.slowDrops += 1
        if (client.slowDrops >= MAX_CONSECUTIVE_SLOW_DROPS) {
          client.socket.close(LIVE2D_WS_CLOSE_SLOW_CONSUMER, 'Slow consumer')
          this.detachClient(client)
        }
        continue
      }
      client.slowDrops = 0
      client.socket.send(serialized)
    }
  }

  /**
   * Start the standalone local HTTP/WS server on `host:port` (no-op if already bound).
   *
   * @param host - Interface address to bind (e.g. `127.0.0.1`).
   * @param port - TCP port to bind (`0` for an OS-assigned ephemeral port).
   * @returns Concrete bound TCP port.
   */
  async startStandalone(host: string, port: number): Promise<number> {
    if (this.standaloneServer !== null) return this.standaloneBoundPort
    const server = createServer((request, response) => {
      void this.handleNodeHttpRequest(request, response)
    })
    server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      const parsed = parseLocalRequestUrl(request.url)
      if (parsed === null) {
        writeUpgradeError(socket, HTTP_STATUS_BAD_REQUEST, 'Bad Request')
        return
      }
      this.handleUpgrade({
        request,
        socket,
        head,
        pathname: parsed.pathname,
        remoteAddress: request.socket?.remoteAddress,
        isStandaloneRequest: true,
      })
    })

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(port, host, () => {
        server.off('error', rejectListen)
        resolveListen()
      })
    })
    const addressInfo = server.address() as AddressInfo
    this.standaloneServer = server
    this.standaloneHost = host
    this.standaloneBoundPort = addressInfo.port
    return addressInfo.port
  }

  /**
   * Stop the standalone HTTP/WS server if running, closing idle keep-alive sockets so hot-rebinds
   * complete without waiting for HTTP keep-alive timeouts.
   */
  async stopStandalone(): Promise<void> {
    if (this.standaloneServer === null) return
    const serverToClose = this.standaloneServer
    this.standaloneServer = null
    this.standaloneBoundPort = 0
    await new Promise<void>((resolveHttp) => {
      serverToClose.close(() => resolveHttp())
      serverToClose.closeIdleConnections()
    })
  }

  /** Close all WebGL viewer sockets and shut down any standalone HTTP/WS server cleanly. */
  async close(): Promise<void> {
    for (const client of [...this.clients]) {
      try {
        client.socket.close(LIVE2D_WS_CLOSE_GOING_AWAY, 'Live2D hub shutting down')
      } catch {
        client.socket.terminate()
      }
    }
    this.clients.clear()
    this.sharedRateBuckets.clear()

    await new Promise<void>((resolveWs) => this.wsServer.close(() => resolveWs()))
    await this.stopStandalone()
  }

  private resolveMaxTrackedRateBuckets(): number {
    return resolvePositiveOption(this.options.maxTrackedRateBuckets, MAX_TRACKED_RATE_BUCKETS, {
      min: 1,
      isInteger: true,
    })
  }

  private touchRateBucket(bucket: SharedInboundRateBucket, nowMs: number): void {
    bucket.lastSeenMs = nowMs
    // Re-insert into Map tail to preserve true LRU eviction order.
    if (this.sharedRateBuckets.get(bucket.key) === bucket) {
      this.sharedRateBuckets.delete(bucket.key)
      this.sharedRateBuckets.set(bucket.key, bucket)
    }
  }

  private detachClient(client: TrackedWsClient): void {
    if (client.isDetached) return
    client.isDetached = true
    this.clients.delete(client)
    client.rateBucket.activeConnections = Math.max(0, client.rateBucket.activeConnections - 1)
    client.rateBucket.lastSeenMs = this.now()
  }

  private evictLeastRecentlyUsedIdleBucket(): void {
    for (const [key, bucket] of this.sharedRateBuckets) {
      if (bucket.activeConnections === 0) {
        this.sharedRateBuckets.delete(key)
        return
      }
    }
  }

  private getOrCreateRateBucket(remoteAddress: string | undefined): SharedInboundRateBucket {
    const nowMs = this.now()
    for (const [key, bucket] of this.sharedRateBuckets) {
      if (bucket.activeConnections === 0 && nowMs - bucket.lastSeenMs >= RATE_BUCKET_IDLE_TTL_MS) {
        this.sharedRateBuckets.delete(key)
      }
    }

    const key = buildRateBucketKey(this.token, remoteAddress)
    const existing = this.sharedRateBuckets.get(key)
    if (existing !== undefined) {
      this.touchRateBucket(existing, nowMs)
      return existing
    }

    const maxTrackedBuckets = this.resolveMaxTrackedRateBuckets()
    if (this.sharedRateBuckets.size >= maxTrackedBuckets) {
      this.evictLeastRecentlyUsedIdleBucket()
    }

    const created: SharedInboundRateBucket = {
      key,
      tokens: this.resolveInboundBurst(),
      lastRefillMs: nowMs,
      lastSeenMs: nowMs,
      activeConnections: 0,
    }
    this.sharedRateBuckets.set(key, created)
    return created
  }

  private handleWsConnection(socket: WebSocket, remoteAddress: string | undefined): void {
    const rateBucket = this.getOrCreateRateBucket(remoteAddress)
    rateBucket.activeConnections += 1
    const tracked: TrackedWsClient = {
      socket,
      rateBucket,
      slowDrops: 0,
      rateLimitDrops: 0,
      isDetached: false,
    }
    this.clients.add(tracked)

    socket.on('close', () => {
      this.detachClient(tracked)
    })
    socket.on('error', () => {
      this.detachClient(tracked)
    })
    socket.on('message', (rawData) => {
      if (!this.consumeInboundMessageToken(tracked)) {
        return
      }
      this.handleInboundClientMessage(decodeRawWsData(rawData))
    })

    const initialFrame: Live2dWebglPushFrame = {
      type: 'snapshot',
      state: this.options.getState(),
    }
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify(initialFrame))
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private resolveInboundRatePerSec(): number {
    return resolvePositiveOption(
      this.options.inboundRatePerSec,
      DEFAULT_LIVE2D_WS_INBOUND_RATE_PER_SEC,
    )
  }

  private resolveInboundBurst(): number {
    return resolvePositiveOption(this.options.inboundBurst, DEFAULT_LIVE2D_WS_INBOUND_BURST, {
      min: 1,
    })
  }

  private resolveMaxRateDrops(): number {
    return resolvePositiveOption(
      this.options.maxInboundRateDrops,
      DEFAULT_LIVE2D_WS_MAX_RATE_DROPS,
      { min: 1, isInteger: true },
    )
  }

  private consumeInboundMessageToken(client: TrackedWsClient): boolean {
    const nowMs = this.now()
    const ratePerSec = this.resolveInboundRatePerSec()
    const burst = this.resolveInboundBurst()
    const bucket = client.rateBucket
    this.touchRateBucket(bucket, nowMs)
    const elapsedMs = Math.max(0, nowMs - bucket.lastRefillMs)
    if (elapsedMs > 0) {
      bucket.tokens = Math.min(burst, bucket.tokens + (elapsedMs / MS_PER_SECOND) * ratePerSec)
      bucket.lastRefillMs = nowMs
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1
      client.rateLimitDrops = 0
      return true
    }
    client.rateLimitDrops += 1
    if (client.rateLimitDrops >= this.resolveMaxRateDrops()) {
      client.socket.close(LIVE2D_WS_CLOSE_POLICY_VIOLATION, 'Inbound message rate limit exceeded')
      this.detachClient(client)
    }
    return false
  }

  private handleInboundClientMessage(rawText: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      return
    }
    if (!isPlainRecord(parsed) || typeof parsed.type !== 'string') return

    if (parsed.type === CLIENT_MESSAGE_TELEMETRY) {
      const fps = typeof parsed.fps === 'number' && Number.isFinite(parsed.fps) ? parsed.fps : 0
      const backend =
        parsed.backend === Live2dRenderBackend.WEBGL_CUBISM
          ? Live2dRenderBackend.WEBGL_CUBISM
          : Live2dRenderBackend.WEBGL_PREVIEW
      const reason =
        typeof parsed.reason === 'string' && parsed.reason.length > 0
          ? parsed.reason.slice(0, MAX_TELEMETRY_REASON_LENGTH)
          : undefined
      this.options.onClientTelemetry?.(Math.max(0, Math.round(fps)), backend, reason)
      return
    }

    const currentState = this.options.getState()
    if (currentState.interactionLocked) return

    if (parsed.type === CLIENT_MESSAGE_STAGE_CHANGED) {
      try {
        const stage = isPlainRecord(parsed.stage) ? parseStagePatch(parsed.stage) : undefined
        const transform = isPlainRecord(parsed.transform)
          ? parseTransformPatch(parsed.transform)
          : undefined
        if (stage !== undefined || transform !== undefined) {
          this.options.onClientStageChanged?.({ stage, transform })
        }
      } catch {
        // Ignore invalid untrusted client stage mutations.
      }
    }
  }

  private isAuthorizedRequest(
    url: URL,
    headers: Readonly<Record<string, string | readonly string[] | undefined>> | Headers,
    isStandaloneRequest: boolean,
  ): boolean {
    if (isStandaloneRequest && this.isStandaloneUnauthenticatedAllowed) return true
    const candidateToken = extractTokenFromRequest(url, headers)
    return isTokenEqualTimingSafe(candidateToken, this.token)
  }

  private async handleFetchRequest(
    request: Request,
    options: { readonly basePath: string; readonly isStandaloneRequest: boolean },
  ): Promise<Response> {
    if (request.method !== HTTP_METHOD_GET && request.method !== HTTP_METHOD_HEAD) {
      return buildTextResponse(
        HTTP_STATUS_METHOD_NOT_ALLOWED,
        'Method Not Allowed',
        CONTENT_TYPE_TEXT_PLAIN,
      )
    }

    const url = new URL(request.url)
    const pathname = url.pathname

    if (pathname === RENDERER_SCRIPT_ROUTE) {
      return this.serveAssetByRoutePath(pathname)
    }

    if (!this.isAuthorizedRequest(url, request.headers, options.isStandaloneRequest)) {
      return buildTextResponse(HTTP_STATUS_UNAUTHORIZED, 'Unauthorized', CONTENT_TYPE_TEXT_PLAIN)
    }

    if (pathname === '/' || pathname === '' || pathname === INDEX_HTML_ROUTE) {
      const normalizedBase = options.basePath.replace(/\/+$/, '')
      const scriptHref =
        normalizedBase.length > 0
          ? `${normalizedBase}${RENDERER_SCRIPT_ROUTE}`
          : RENDERER_SCRIPT_ROUTE
      return new Response(buildLive2dWebglHtml(scriptHref, normalizedBase || '.'), {
        status: HTTP_STATUS_OK,
        headers: {
          'Content-Type': CONTENT_TYPE_HTML,
          'Content-Security-Policy': LIVE2D_WEBGL_CSP_HEADER,
          'Cache-Control': CACHE_CONTROL_NO_STORE,
          'X-Content-Type-Options': CONTENT_TYPE_OPTIONS_NOSNIFF,
        },
      })
    }

    if (pathname === SNAPSHOT_ROUTE) {
      return buildTextResponse(
        HTTP_STATUS_OK,
        JSON.stringify(this.options.getState()),
        CONTENT_TYPE_JSON,
      )
    }

    return this.serveAssetByRoutePath(
      pathname,
      readHeaderString(request.headers, HEADER_IF_NONE_MATCH),
    )
  }

  private async serveConfinedStaticAsset(
    rootDir: string,
    rawSubpath: string,
    ifNoneMatchHeader?: string,
  ): Promise<Response> {
    const relativePath = decodeSafeSubpath(rawSubpath)
    if (relativePath === null) {
      return buildTextResponse(HTTP_STATUS_FORBIDDEN, 'Forbidden', CONTENT_TYPE_TEXT_PLAIN)
    }

    const extension = path.extname(relativePath).toLowerCase()
    const mimeRule = STATIC_MIME_AND_CAP_BY_EXT[extension]
    if (mimeRule === undefined) {
      return buildTextResponse(
        HTTP_STATUS_FORBIDDEN,
        'Unsupported Live2D asset type',
        CONTENT_TYPE_TEXT_PLAIN,
      )
    }

    const maxBytes =
      extension === JSON_EXTENSION && !relativePath.toLowerCase().endsWith(MODEL3_JSON_SUFFIX)
        ? MAX_EXTRA_JSON_BYTES
        : mimeRule.maxBytes
    const fileReadResult = await readConfinedFileBounded(rootDir, relativePath, maxBytes)
    if (!fileReadResult.isOk) {
      const status =
        fileReadResult.errorKind === PATH_ESCAPE_ERROR_KIND
          ? HTTP_STATUS_FORBIDDEN
          : HTTP_STATUS_NOT_FOUND
      return buildTextResponse(status, fileReadResult.errorMessage, CONTENT_TYPE_TEXT_PLAIN)
    }
    return buildBinaryResponse(fileReadResult.bytes, mimeRule.mime, ifNoneMatchHeader)
  }

  private async handleNodeHttpRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const rawRequestUrl = request.url ?? '/'
      // Reject traversal segments before URL normalization collapses `/../`.
      if (RAW_TRAVERSAL_SEGMENT_PATTERN.test(rawRequestUrl)) {
        response.statusCode = HTTP_STATUS_FORBIDDEN
        response.setHeader('Content-Type', CONTENT_TYPE_TEXT_PLAIN)
        response.end('Forbidden')
        return
      }
      const requestUrl = parseLocalRequestUrl(rawRequestUrl)
      if (requestUrl === null) {
        response.statusCode = HTTP_STATUS_BAD_REQUEST
        response.setHeader('Content-Type', CONTENT_TYPE_TEXT_PLAIN)
        response.end('Bad Request')
        return
      }
      const headers = new Headers()
      for (const [key, value] of Object.entries(request.headers)) {
        if (typeof value === 'string') headers.set(key, value)
        else if (Array.isArray(value) && value[0] !== undefined) headers.set(key, value[0])
      }
      const fetchResponse = await this.handleFetchRequest(
        new Request(requestUrl.href, { method: request.method ?? HTTP_METHOD_GET, headers }),
        { basePath: '/', isStandaloneRequest: true },
      )
      response.statusCode = fetchResponse.status
      fetchResponse.headers.forEach((value, key) => {
        response.setHeader(key, value)
      })
      const bodyBuffer = Buffer.from(await fetchResponse.arrayBuffer())
      response.end(bodyBuffer)
    } catch {
      if (!response.headersSent) {
        response.statusCode = HTTP_STATUS_INTERNAL_SERVER_ERROR
        response.end('Internal Server Error')
      }
    }
  }
}
