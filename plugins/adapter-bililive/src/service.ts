/**
 * Authoritative Bilibili Live adapter service (`BililiveService` / `ctx.bililive`) orchestrating
 * tri-mode (`open`/`hybrid`/`web`) room runtimes, `ctx.identity` credential-domain resolution,
 * `plugin:bililive` migrations, 2s batched stats persistence, session lifecycle, and strict LIFO
 * `orderedEffect` teardown.
 */

import { randomUUID } from 'node:crypto'
import '@elysia-ai/database'
import { type Context, type Disposable, orderedEffect, Service } from '@elysia-ai/kernel'
import {
  type ChannelTarget,
  ChannelType,
  h,
  type InboundMessageEvent,
  LoginStatus,
} from '@elysia-ai/protocol'
import '@elysia-ai/runtime'
import type WebSocket from 'ws'
import { z } from 'zod'
import { BililiveBot, type BililiveDanmakuSender, splitDanmakuChunks } from './bot.ts'
import {
  BILILIVE_PLATFORM,
  BILILIVE_PLUGIN_SHORT_NAME,
  BILILIVE_SERVICE_KEY,
  type BililiveActiveSessionSummary,
  type BililiveCodeExpiredEvent,
  BililiveEventType,
  type BililiveFetchFn,
  type BililiveGiftEvent,
  BililiveMode,
  BililivePluginConfig,
  type BililivePluginConfigInput,
  BililiveReasonCode,
  type BililiveRoomConfig,
  type BililiveRoomState,
  BililiveRoomStatus,
  type BililiveSendDanmakuResult,
  type BililiveServiceApi,
  DEFAULT_STATS_FLUSH_INTERVAL_MS,
  type LiveViewerSnapshot,
  type RawBililiveInboundEvent,
  type RawBililiveViewer,
} from './config.ts'
import { BililiveEchoGuard } from './echo-guard.ts'
import { GiftComboTracker, trackGiftCombo } from './gift-combo.ts'
import { migrateLegacyBililiveOpenIdentities } from './identity-migration.ts'
import {
  type AppendBililiveEventLogInput,
  asBililiveDb,
  BILILIVE_MIGRATIONS,
  BililiveCloseReason,
  BililiveStatsBatcher,
  closeOpenSessionsWithReason,
  closeOrphanedSessionsInTrx,
  ensureViewerNumber,
  hasEventLogDedupeKey,
  pruneExpiredEventLogs,
  recoverOrphanedSessions,
  type ViewerStatsDeltaInput,
} from './migrations.ts'
import { BililiveOpenClient } from './open-client.ts'
import {
  BililiveWebClient,
  extractWebSessionCredentials,
  sendWebDanmaku,
  type WebSessionCredentials,
} from './web-client.ts'

const LOGGER_SCOPE = 'adapter-bililive'
const LIFECYCLE_EFFECT_LABEL = 'adapter-bililive:lifecycle'
const WEBUI_SERVICE_KEY = 'webui'
const INTERNAL_SERVICE_EVENT = 'internal/service'
const PROTOCOL_MESSAGE_EVENT = 'protocol/message' as const
const RPC_NAMESPACE_BILILIVE = 'bililive'
const RPC_METHOD_GET_ROOMS = 'getRooms'
const RPC_METHOD_SEND_DANMAKU = 'sendDanmaku'
const RPC_ACCESS_OBSERVER = 'observer' as const
const RPC_ACCESS_OWNER = 'owner' as const
const ERROR_NOT_CONNECTED = 'not-connected'
const ERROR_EMPTY_DANMAKU = 'empty-danmaku'
const EVENT_LOG_TYPE_DANMAKU = 'danmaku'
const GIFT_DEDUPE_KEY_PREFIX = 'gift:'
const ROOM_NOT_FOUND_MESSAGE = 'Room is not configured'
const MAX_RECENT_DEDUPE_KEYS_PER_ROOM = 4_096

const BILILIVE_EXPLORER_TABLES: readonly BililiveWebuiExplorerTableRegistration[] = Object.freeze([
  { table: 'bililive__sessions', defaultSortColumn: 'started_at', defaultSortDirection: 'desc' },
  {
    table: 'bililive__viewer_stats',
    defaultSortColumn: 'last_seen_at',
    defaultSortDirection: 'desc',
  },
  { table: 'bililive__event_log', defaultSortColumn: 'ts', defaultSortDirection: 'desc' },
])

const EmptyRpcInputSchema = z.object({}).strict().prefault({})
const SendDanmakuRpcInputSchema = z
  .object({
    roomId: z.string().min(1),
    text: z.string().min(1),
  })
  .strict()
const SendDanmakuRpcOutputSchema = z
  .object({
    ok: z.boolean(),
    error: z.string().optional(),
  })
  .strict()
const BililiveRoomStateOutputSchema = z
  .object({
    id: z.string(),
    roomId: z.string(),
    mode: z.enum([BililiveMode.OPEN, BililiveMode.HYBRID, BililiveMode.WEB]),
    status: z.enum([
      BililiveRoomStatus.STOPPED,
      BililiveRoomStatus.STARTING,
      BililiveRoomStatus.ONLINE,
      BililiveRoomStatus.RECONNECTING,
      BililiveRoomStatus.DEGRADED,
      BililiveRoomStatus.ERROR,
    ]),
    reasonCode: z.string().optional(),
    activeSessionId: z.string().nullable(),
    onlineCount: z.number().int().nonnegative(),
    canSendDanmaku: z.boolean(),
  })
  .strict()
const GetRoomsRpcOutputSchema = z
  .object({
    items: z.array(BililiveRoomStateOutputSchema),
  })
  .strict()

/**
 * Deterministic LIFO teardown step names reported to optional diagnostic observers.
 */
export const BililiveTeardownStep = {
  STOP_HEARTBEATS: 'stop-heartbeats',
  FLUSH_COMBOS: 'flush-combos',
  FLUSH_STATS: 'flush-stats',
  CALL_APP_END: 'call-app-end',
  CLOSE_SOCKETS: 'close-sockets',
} as const

/** Union of all ordered {@link BililiveTeardownStep} values. */
export type BililiveTeardownStep = (typeof BililiveTeardownStep)[keyof typeof BililiveTeardownStep]

/**
 * Structural RPC method specification matching `WebuiService.registerRpc(spec)` without
 * introducing a cross-layer import dependency on `@elysia-ai/webui`.
 */
export interface BililiveWebuiRpcMethodSpec<TInput = unknown, TOutput = unknown> {
  readonly namespace: string
  readonly method: string
  readonly summary: string
  readonly access?: 'owner' | 'observer' | 'public'
  readonly requiresServices?: readonly string[]
  readonly input: z.ZodType<TInput>
  readonly output: z.ZodType<TOutput>
  readonly handler: (input: TInput) => Promise<TOutput> | TOutput
}

/**
 * Structural Data Explorer table registration contract compatible with `ctx.webui.registerExplorerTable`.
 */
export interface BililiveWebuiExplorerTableRegistration {
  readonly table: string
  readonly defaultSortColumn: string
  readonly defaultSortDirection?: 'asc' | 'desc'
}

/**
 * Optional soft-probed WebUI RPC and Data Explorer registrar contract obtained via `ctx.get('webui', true)`.
 */
export interface BililiveWebuiRpcSeam {
  registerRpc?<TInput = unknown, TOutput = unknown>(
    spec: BililiveWebuiRpcMethodSpec<TInput, TOutput>,
  ): Disposable
  registerExplorerTable?(registration: BililiveWebuiExplorerTableRegistration): Disposable
}

/**
 * Injectable test and deployment overrides accepted by {@link BililiveService} and
 * {@link createBililiveServiceClass}.
 */
export interface BililiveServiceDeps {
  readonly fetchFn?: BililiveFetchFn
  readonly openApiBaseUrl?: string
  readonly webLiveApiBaseUrl?: string
  readonly webMainApiBaseUrl?: string
  readonly socketFactory?: (url: string) => WebSocket
  readonly now?: () => number
  readonly statsFlushIntervalMs?: number
  readonly openHeartbeatIntervalMs?: number
  readonly wsHeartbeatIntervalMs?: number
  readonly wsHeartbeatTimeoutMs?: number
  readonly shouldAutoStartRooms?: boolean
  readonly onTeardownStep?: (step: BililiveTeardownStep) => void
}

type ManagedClient =
  | { readonly kind: 'open'; readonly client: BililiveOpenClient }
  | { readonly kind: 'web'; readonly client: BililiveWebClient }

interface ManagedRoomRuntime {
  readonly config: BililiveRoomConfig
  readonly bot: BililiveBot
  readonly echoGuard: BililiveEchoGuard
  readonly comboTracker: GiftComboTracker
  readonly client: ManagedClient
  readonly disposeBot: Disposable
  readonly viewerNoCache: Map<string, number>
  roomId: string
  status: BililiveRoomStatus
  reasonCode: string | undefined
  activeSessionId: string | null
  onlineCount: number
  isCookieExpired: boolean
  inboundChain: Promise<void>
}

function mapRoomStatusToLoginStatus(status: BililiveRoomStatus): LoginStatus {
  switch (status) {
    case BililiveRoomStatus.ONLINE:
    case BililiveRoomStatus.DEGRADED:
      return LoginStatus.ONLINE
    case BililiveRoomStatus.STARTING:
      return LoginStatus.CONNECTING
    case BililiveRoomStatus.RECONNECTING:
      return LoginStatus.RECONNECTING
    default:
      return LoginStatus.OFFLINE
  }
}

function extractInitialRoomId(room: BililiveRoomConfig): string {
  return room.mode === BililiveMode.OPEN ? '' : room.roomId
}

function extractOutboundCredentials(room: BililiveRoomConfig): WebSessionCredentials | null {
  if (room.mode === BililiveMode.HYBRID) {
    return extractWebSessionCredentials(room.credentials.webCookie)
  }
  if (room.mode === BililiveMode.WEB) {
    return extractWebSessionCredentials(room.webCookie)
  }
  return null
}

function serializePayloadJson(
  shouldKeepRaw: boolean,
  normalizedSummary: Readonly<Record<string, unknown>>,
  rawPayload?: Record<string, unknown>,
): string {
  return JSON.stringify(shouldKeepRaw && rawPayload !== undefined ? rawPayload : normalizedSummary)
}

function buildBaseViewerDelta(
  roomId: string,
  viewer: LiveViewerSnapshot,
  timestamp: number,
  counts: Omit<
    ViewerStatsDeltaInput,
    | 'roomId'
    | 'userId'
    | 'name'
    | 'avatarUrl'
    | 'isAnchor'
    | 'isAdmin'
    | 'guardLevel'
    | 'medal'
    | 'timestamp'
  >,
): ViewerStatsDeltaInput {
  return {
    roomId,
    userId: viewer.userId,
    name: viewer.name,
    avatarUrl: viewer.avatarUrl,
    isAnchor: viewer.isAnchor,
    isAdmin: viewer.isAdmin,
    guardLevel: viewer.guardLevel,
    medal: viewer.medal,
    timestamp,
    ...counts,
  }
}

function buildViewerEventLogEntry(
  viewer: LiveViewerSnapshot,
  fields: Omit<
    AppendBililiveEventLogInput,
    'userId' | 'viewerNo' | 'userName' | 'isAdmin' | 'isAnchor' | 'guardLevel' | 'isMedalWearing'
  >,
): AppendBililiveEventLogInput {
  return {
    ...fields,
    userId: viewer.userId,
    viewerNo: viewer.viewerNo,
    userName: viewer.name,
    isAdmin: viewer.isAdmin,
    isAnchor: viewer.isAnchor,
    guardLevel: viewer.guardLevel,
    isMedalWearing: viewer.medal?.wearing === true,
  }
}

function buildDanmakuMetadata(
  room: ManagedRoomRuntime,
  event: Extract<RawBililiveInboundEvent, { readonly kind: 'danmaku' }>,
  viewer: LiveViewerSnapshot,
  echoMatchedBy: string,
): Record<string, unknown> {
  return {
    userId: viewer.userId,
    viewerNo: viewer.viewerNo,
    guardLevel: viewer.guardLevel,
    isAdmin: viewer.isAdmin,
    isAnchor: viewer.isAnchor,
    medal: viewer.medal,
    identityPlatform: event.viewer.identityPlatform,
    unionId: event.viewer.unionId,
    sessionId: room.activeSessionId,
    echoMatchedBy,
  }
}

function buildDanmakuInboundEvent(
  room: ManagedRoomRuntime,
  event: Extract<RawBililiveInboundEvent, { readonly kind: 'danmaku' }>,
  viewer: LiveViewerSnapshot,
  isSelf: boolean,
  echoMatchedBy: string,
): InboundMessageEvent {
  const target: ChannelTarget = {
    platform: BILILIVE_PLATFORM,
    botId: room.bot.botId,
    channelId: event.roomId,
    guildId: event.roomId,
    isDirect: false,
  }
  const author = {
    user: {
      id: event.viewer.platformUid,
      name: viewer.name,
      avatar: viewer.avatarUrl,
      isBot: isSelf,
    },
    isSelf,
    identityPlatform: event.viewer.identityPlatform,
  }
  return {
    eventId: event.messageId,
    type: 'message',
    platform: BILILIVE_PLATFORM,
    botId: room.bot.botId,
    timestamp: event.timestamp,
    target,
    author,
    message: {
      id: event.messageId,
      elements: Object.freeze([h.text(event.text)]),
      text: event.text,
      channel: { id: event.roomId, type: ChannelType.TEXT, guildId: event.roomId },
      guild: { id: event.roomId },
      author,
      createdAt: event.timestamp,
      metadata: buildDanmakuMetadata(room, event, viewer, echoMatchedBy),
    },
    raw: room.config.keepRawPayload ? event.rawPayload : undefined,
  }
}

/**
 * Authoritative L6 Bilibili Live adapter service (`ctx.bililive`) with strong dependencies
 * on `['protocol', 'identity', 'db']`.
 *
 * Uses TypeScript `private` fields (never ES `#private`) to stay 100% Cordis Proxy-safe.
 */
export class BililiveService extends Service implements BililiveServiceApi {
  /** Authoritative Cordis service key exposed on `ctx.bililive`. */
  static readonly provide = BILILIVE_SERVICE_KEY
  /** Strict required core services that must be `ACTIVE` prior to initialization. */
  static readonly inject = ['protocol', 'identity', 'db'] as const
  /** Synchronous Zod v4 plugin configuration schema. */
  static readonly Config = BililivePluginConfig

  // Retain owning service context so downstream callers without `db` in inject never misroute effects/DB.
  private readonly serviceCtx: Context
  private readonly config: BililivePluginConfig
  private readonly deps: BililiveServiceDeps
  private readonly now: () => number
  private readonly roomsByConfigId = new Map<string, ManagedRoomRuntime>()
  private readonly activeSessionIdsByRoomId = new Map<string, string>()
  private readonly recentDedupeKeysByRoomId = new Map<string, Set<string>>()
  private readonly auxiliaryDisposers = new Set<Disposable>()
  private statsBatcher: BililiveStatsBatcher | null = null
  private sessionChain: Promise<void> = Promise.resolve()
  private boundWebui: BililiveWebuiRpcSeam | null = null
  private detachFromWebui: Disposable | null = null

  /**
   * Construct a {@link BililiveService} bound to a Cordis {@link Context}.
   *
   * @param ctx - Owning Cordis context providing `protocol`, `identity`, and `db`.
   * @param config - Raw or validated {@link BililivePluginConfig} payload.
   * @param deps - Optional transport/clock overrides for deterministic testing.
   */
  constructor(
    ctx: Context,
    config: BililivePluginConfigInput = {},
    deps: BililiveServiceDeps = {},
  ) {
    super(ctx, BililiveService.provide)
    this.serviceCtx = ctx
    this.config = BililivePluginConfig.parse(config)
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
  }

  /**
   * Register `plugin:bililive` migrations, recover orphaned live sessions, wire strict 5-step
   * LIFO `orderedEffect` teardown, and start configured live room connections.
   */
  async [Service.init](): Promise<void> {
    await this.serviceCtx.db.registerPluginMigrations(
      BILILIVE_PLUGIN_SHORT_NAME,
      BILILIVE_MIGRATIONS,
    )
    if (this.config.autoMigrateLegacyOpenIdentities) {
      const identityMigration = await migrateLegacyBililiveOpenIdentities(
        this.serviceCtx.identity,
        this.now(),
      )
      if (identityMigration.migratedCount > 0 || identityMigration.mergedCount > 0) {
        this.serviceCtx
          .logger(LOGGER_SCOPE)
          .info(
            identityMigration,
            'migrated legacy bililive open_id identities to bililive-open domain',
          )
      }
    }
    const closedOrphans = await recoverOrphanedSessions(this.serviceCtx.db, this.now())
    await pruneExpiredEventLogs(this.serviceCtx.db, this.config.eventRetentionDays, this.now())

    const self = this
    await orderedEffect(
      this.serviceCtx,
      async function* () {
        const disposeWebuiListener = self.attachWebuiLifecycleListener()
        self.syncWebuiBindings()
        for (const roomConfig of self.config.rooms) self.mountRoomRuntime(roomConfig)

        // LIFO teardown order: stop sockets & timers -> flush combos -> drain & flush stats -> appEnd -> close WS/unregister bots.
        yield () => self.teardownSocketsAndRegistrations(disposeWebuiListener)
        yield () => self.endAllOpenSessions()

        const batcher = self.createAndStartStatsBatcher()
        yield () => self.flushAndClearStatsBatcher(batcher)
        yield () => self.flushAllPendingCombos()
        yield () => self.stopAllInboundTransports()

        if (self.deps.shouldAutoStartRooms !== false) await self.startAllRooms()
      },
      LIFECYCLE_EFFECT_LABEL,
    )

    this.serviceCtx
      .logger(LOGGER_SCOPE)
      .info({ roomCount: this.config.rooms.length, closedOrphans }, 'adapter-bililive initialized')
  }

  /** @inheritdoc */
  getRooms(): readonly BililiveRoomState[] {
    const snapshots: BililiveRoomState[] = []
    for (const room of this.roomsByConfigId.values()) {
      snapshots.push(
        Object.freeze({
          id: room.config.id,
          roomId: room.roomId,
          mode: room.config.mode,
          status: room.status,
          reasonCode: room.reasonCode,
          activeSessionId: room.activeSessionId,
          onlineCount: room.onlineCount,
          canSendDanmaku: room.bot.canSendDanmaku,
        }),
      )
    }
    return Object.freeze(snapshots)
  }

  /** @inheritdoc */
  async getActiveSession(roomId: string): Promise<BililiveActiveSessionSummary | null> {
    const row = await asBililiveDb(this.serviceCtx.db.kysely)
      .selectFrom('bililive__sessions')
      .select(['id', 'started_at'])
      .where('room_id', '=', roomId)
      .where('ended_at', 'is', null)
      .executeTakeFirst()
    if (row === undefined) return null
    return Object.freeze({ id: row.id, startedAt: Number(row.started_at) })
  }

  /** @inheritdoc */
  async startManualSession(roomId: string, title = ''): Promise<string> {
    return this.openOrReuseSession(roomId, title, '', this.now())
  }

  /** @inheritdoc */
  async endManualSession(roomId: string): Promise<void> {
    await this.drainInboundChains()
    await this.closeActiveSession(roomId, BililiveCloseReason.MANUAL, this.now())
  }

  /** @inheritdoc */
  async sendDanmaku(roomId: string, text: string): Promise<BililiveSendDanmakuResult> {
    const room = this.findRoomByIdOrRoomId(roomId)
    if (room === undefined) {
      return { ok: false, error: ERROR_NOT_CONNECTED }
    }
    // Always enforce `PROTO_UNSUPPORTED_CAPABILITY` for read-only modes (`open` / anonymous `web`).
    room.bot.assertCanSendDanmaku()

    if (room.status !== BililiveRoomStatus.ONLINE) {
      return { ok: false, error: ERROR_NOT_CONNECTED }
    }

    const chunks = splitDanmakuChunks(text, room.bot.capabilities.safeChunkLength)
    if (chunks.length === 0) {
      return { ok: false, error: ERROR_EMPTY_DANMAKU }
    }

    const targetRoomId = room.roomId || roomId
    try {
      for (const chunk of chunks) {
        await room.bot.dispatchDanmakuChunk(targetRoomId, chunk)
      }
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** @inheritdoc */
  async reconnectRoom(id: string): Promise<void> {
    const room = this.findRoomByIdOrRoomId(id)
    if (room === undefined) {
      this.serviceCtx.logger(LOGGER_SCOPE).warn({ id }, ROOM_NOT_FOUND_MESSAGE)
      return
    }
    await room.client.client.stop()
    await room.inboundChain
    room.comboTracker.flushAll()
    await room.inboundChain
    await this.statsBatcher?.flush()
    await room.client.client.start()
  }

  /** @inheritdoc */
  registerRoomLifecycle(disposer: Disposable): void {
    this.auxiliaryDisposers.add(disposer)
  }

  /**
   * Flush all buffered viewer statistics immediately (useful for deterministic verification).
   *
   * @returns Number of distinct viewer rows flushed.
   */
  async flushStats(): Promise<number> {
    await this.drainInboundChains()
    if (this.statsBatcher === null) return 0
    return this.statsBatcher.flush()
  }

  private mountRoomRuntime(roomConfig: BililiveRoomConfig): void {
    const initialRoomId = extractInitialRoomId(roomConfig)
    const outboundCredentials = extractOutboundCredentials(roomConfig)
    const echoGuard = new BililiveEchoGuard({ now: this.now })
    if (outboundCredentials?.uid) {
      echoGuard.setSelfUid(outboundCredentials.uid)
    }

    let runtimeRef: ManagedRoomRuntime | null = null
    const getRuntime = (): ManagedRoomRuntime | null => runtimeRef
    const bot = this.createRoomBot(
      roomConfig,
      initialRoomId,
      echoGuard,
      outboundCredentials,
      getRuntime,
    )
    const disposeBot = this.serviceCtx.protocol.registerBot(bot)
    const comboTracker = new GiftComboTracker({
      comboWindowMs: roomConfig.comboWindowMs,
      now: this.now,
      onEmit: (mergedGift) => {
        const currentRoom = runtimeRef
        if (currentRoom === null) return
        this.enqueueRoomTask(currentRoom, () => this.finalizeGiftEmission(currentRoom, mergedGift))
      },
    })

    const runtime: ManagedRoomRuntime = {
      config: roomConfig,
      bot,
      echoGuard,
      comboTracker,
      client: this.createRoomClient(roomConfig, getRuntime),
      disposeBot,
      viewerNoCache: new Map<string, number>(),
      roomId: initialRoomId,
      status: BililiveRoomStatus.STOPPED,
      reasonCode: undefined,
      activeSessionId: null,
      onlineCount: 0,
      isCookieExpired: false,
      inboundChain: Promise.resolve(),
    }
    runtimeRef = runtime
    this.roomsByConfigId.set(roomConfig.id, runtime)
  }

  private createRoomBot(
    roomConfig: BililiveRoomConfig,
    initialRoomId: string,
    echoGuard: BililiveEchoGuard,
    outboundCredentials: WebSessionCredentials | null,
    getRuntime: () => ManagedRoomRuntime | null,
  ): BililiveBot {
    return new BililiveBot(this.serviceCtx, {
      botId: roomConfig.id,
      roomId: initialRoomId,
      mode: roomConfig.mode,
      echoGuard,
      sender: this.createDanmakuSender(outboundCredentials),
      sendIntervalMs: this.config.sendIntervalMs,
      now: this.now,
      onAuthExpired: (reason) => {
        const currentRoom = getRuntime()
        if (currentRoom !== null) this.degradeRoomOnCookieExpired(currentRoom, reason)
      },
    })
  }

  private createDanmakuSender(
    credentials: WebSessionCredentials | null,
  ): BililiveDanmakuSender | null {
    if (credentials === null) return null
    return {
      sendChunk: (roomId, text, signal) =>
        sendWebDanmaku({
          roomId,
          text,
          credentials,
          apiBaseUrl: this.deps.webLiveApiBaseUrl,
          fetchFn: this.deps.fetchFn,
          signal,
          now: this.now,
        }),
    }
  }

  private createRoomClient(
    roomConfig: BililiveRoomConfig,
    getRuntime: () => ManagedRoomRuntime | null,
  ): ManagedClient {
    if (roomConfig.mode === BililiveMode.WEB) {
      return this.createWebRoomClient(roomConfig, getRuntime)
    }
    return this.createOpenRoomClient(roomConfig, getRuntime)
  }

  private buildSharedClientCallbacks(getRuntime: () => ManagedRoomRuntime | null) {
    return {
      onEvent: (event: RawBililiveInboundEvent) => {
        const room = getRuntime()
        if (room !== null) this.enqueueRoomTask(room, () => this.processInboundEvent(room, event))
      },
      onStatusChange: (update: {
        readonly status: BililiveRoomStatus
        readonly reasonCode?: string
      }) => {
        const room = getRuntime()
        if (room !== null) this.applyRoomStatus(room, update.status, update.reasonCode)
      },
      onRoomResolved: (resolved: { readonly roomId: string }) => {
        const room = getRuntime()
        if (room === null) return
        room.roomId = resolved.roomId
        room.bot.setRoomId(resolved.roomId)
        room.activeSessionId = this.activeSessionIdsByRoomId.get(resolved.roomId) ?? null
      },
    }
  }

  private createWebRoomClient(
    roomConfig: Extract<BililiveRoomConfig, { readonly mode: typeof BililiveMode.WEB }>,
    getRuntime: () => ManagedRoomRuntime | null,
  ): ManagedClient {
    const client = new BililiveWebClient({
      roomConfigId: roomConfig.id,
      roomId: roomConfig.roomId,
      webCookie: roomConfig.webCookie,
      liveApiBaseUrl: this.deps.webLiveApiBaseUrl,
      mainApiBaseUrl: this.deps.webMainApiBaseUrl,
      fetchFn: this.deps.fetchFn,
      socketFactory: this.deps.socketFactory,
      wsHeartbeatIntervalMs: this.deps.wsHeartbeatIntervalMs,
      reconnectBaseDelayMs: this.config.reconnect.baseDelayMs,
      reconnectMaxDelayMs: this.config.reconnect.maxDelayMs,
      now: this.now,
      logger: this.serviceCtx.logger(LOGGER_SCOPE),
      ...this.buildSharedClientCallbacks(getRuntime),
      onCookieExpired: (reason) => {
        const room = getRuntime()
        if (room !== null) this.degradeRoomOnCookieExpired(room, reason)
      },
    })
    return { kind: 'web', client }
  }

  private createOpenRoomClient(
    roomConfig: Exclude<BililiveRoomConfig, { readonly mode: typeof BililiveMode.WEB }>,
    getRuntime: () => ManagedRoomRuntime | null,
  ): ManagedClient {
    const client = new BililiveOpenClient({
      roomConfigId: roomConfig.id,
      credentials: roomConfig.credentials,
      roomIdHint: extractInitialRoomId(roomConfig),
      apiBaseUrl: this.deps.openApiBaseUrl,
      fetchFn: this.deps.fetchFn,
      socketFactory: this.deps.socketFactory,
      appHeartbeatIntervalMs: this.deps.openHeartbeatIntervalMs,
      wsHeartbeatIntervalMs: this.deps.wsHeartbeatIntervalMs,
      wsHeartbeatTimeoutMs: this.deps.wsHeartbeatTimeoutMs,
      reconnectBaseDelayMs: this.config.reconnect.baseDelayMs,
      reconnectMaxDelayMs: this.config.reconnect.maxDelayMs,
      now: this.now,
      logger: this.serviceCtx.logger(LOGGER_SCOPE),
      ...this.buildSharedClientCallbacks(getRuntime),
      onCodeExpired: (expiredEvent: BililiveCodeExpiredEvent) => {
        this.serviceCtx.emit(BililiveEventType.CODE_EXPIRED, expiredEvent)
      },
    })
    return { kind: 'open', client }
  }

  private degradeRoomOnCookieExpired(room: ManagedRoomRuntime, reason: string): void {
    room.isCookieExpired = true
    room.bot.disableOutbound()
    if (room.client.kind === 'web') {
      room.client.client.degradeToAnonymous()
    }
    this.applyRoomStatus(room, BililiveRoomStatus.DEGRADED, BililiveReasonCode.COOKIE_EXPIRED)
    this.serviceCtx
      .logger(LOGGER_SCOPE)
      .warn(
        { id: room.config.id, roomId: room.roomId, reason },
        'Bilibili Web cookie expired; degraded room to read-only mode',
      )
  }

  private applyRoomStatus(
    room: ManagedRoomRuntime,
    status: BililiveRoomStatus,
    reasonCode?: string,
  ): void {
    // Keep degraded cookie-expired status across reconnects once outbound credentials failed.
    const isDegradedOnline = status === BililiveRoomStatus.ONLINE && room.isCookieExpired
    const effectiveStatus = isDegradedOnline ? BililiveRoomStatus.DEGRADED : status
    const effectiveReason = isDegradedOnline ? BililiveReasonCode.COOKIE_EXPIRED : reasonCode
    room.status = effectiveStatus
    room.reasonCode = effectiveReason
    room.bot.setStatus(mapRoomStatusToLoginStatus(effectiveStatus), effectiveReason)
  }

  private async startAllRooms(): Promise<void> {
    const rooms = [...this.roomsByConfigId.values()]
    await Promise.allSettled(rooms.map((room) => room.client.client.start()))
  }

  private enqueueRoomTask(room: ManagedRoomRuntime, task: () => Promise<void>): void {
    room.inboundChain = room.inboundChain.then(task).catch((error: unknown) => {
      this.serviceCtx
        .logger(LOGGER_SCOPE)
        .error(
          { err: error, roomId: room.roomId, id: room.config.id },
          'bililive inbound handler error',
        )
    })
  }

  private async drainInboundChains(): Promise<void> {
    const chains = [...this.roomsByConfigId.values()].map((room) => room.inboundChain)
    await Promise.allSettled(chains)
  }

  private async resolveViewerSnapshot(
    room: ManagedRoomRuntime,
    rawViewer: RawBililiveViewer,
    timestamp: number,
  ): Promise<LiveViewerSnapshot> {
    // Strictly decouple identity domains: `bililive-open` (open_id) vs `bililive` (web uid).
    const account = await this.serviceCtx.identity.resolveOrCreateAccount({
      platform: rawViewer.identityPlatform,
      platformUid: rawViewer.platformUid,
      displayName: rawViewer.name,
      avatarUrl: rawViewer.avatarUrl ?? null,
      isBot: false,
    })

    let viewerNo = room.viewerNoCache.get(account.id)
    if (viewerNo === undefined) {
      viewerNo = await ensureViewerNumber(this.serviceCtx.db, {
        roomId: room.roomId,
        userId: account.id,
        name: rawViewer.name,
        avatarUrl: rawViewer.avatarUrl,
        isAnchor: rawViewer.isAnchor,
        isAdmin: rawViewer.isAdmin,
        guardLevel: rawViewer.guardLevel,
        medal: rawViewer.medal,
        timestamp,
      })
      room.viewerNoCache.set(account.id, viewerNo)
    }

    return Object.freeze({
      userId: account.id,
      viewerNo,
      name: rawViewer.name,
      avatarUrl: rawViewer.avatarUrl,
      guardLevel: rawViewer.guardLevel,
      isAdmin: rawViewer.isAdmin,
      isAnchor: rawViewer.isAnchor,
      medal: rawViewer.medal,
    })
  }

  private async processInboundEvent(
    room: ManagedRoomRuntime,
    event: RawBililiveInboundEvent,
  ): Promise<void> {
    if (room.roomId.length === 0 && event.roomId.length > 0) {
      room.roomId = event.roomId
      room.bot.setRoomId(event.roomId)
    }

    switch (event.kind) {
      case 'danmaku':
        await this.handleDanmakuEvent(room, event)
        return
      case 'gift':
        await this.handleGiftEvent(room, event)
        return
      case 'superchat':
        await this.handleSuperchatEvent(room, event)
        return
      case 'superchat-delete':
        this.handleSuperchatDeleteEvent(room, event)
        return
      case 'guard':
        await this.handleGuardEvent(room, event)
        return
      case 'enter':
      case 'follow':
      case 'share':
      case 'like':
        await this.handleViewerInteractionEvent(room, event)
        return
      case 'live-start':
        await this.openOrReuseSession(event.roomId, event.title, event.areaName, event.timestamp)
        return
      case 'live-end':
        await this.closeActiveSession(event.roomId, BililiveCloseReason.LIVE_END, event.timestamp)
        return
      case 'online':
        this.handleOnlineEvent(room, event.onlineCount, event.timestamp)
        return
      case 'warning':
      case 'cut-off':
        await this.handleModerationEvent(room, event)
        return
    }
  }

  private async claimRoomDedupeKey(
    roomId: string,
    dedupeKey: string | null | undefined,
  ): Promise<boolean> {
    const normalizedKey = dedupeKey?.trim() ?? ''
    if (normalizedKey.length === 0) return true

    let recentSet = this.recentDedupeKeysByRoomId.get(roomId)
    if (recentSet === undefined) {
      recentSet = new Set<string>()
      this.recentDedupeKeysByRoomId.set(roomId, recentSet)
    }
    if (recentSet.has(normalizedKey)) return false

    const isAlreadyPersisted = await hasEventLogDedupeKey(this.serviceCtx.db, roomId, normalizedKey)
    this.rememberDedupeKey(recentSet, normalizedKey)
    return !isAlreadyPersisted
  }

  private rememberDedupeKey(recentSet: Set<string>, dedupeKey: string): void {
    if (recentSet.size >= MAX_RECENT_DEDUPE_KEYS_PER_ROOM) {
      const oldestKey = recentSet.values().next().value
      if (oldestKey !== undefined) {
        recentSet.delete(oldestKey)
      }
    }
    recentSet.add(dedupeKey)
  }

  private async handleDanmakuEvent(
    room: ManagedRoomRuntime,
    event: Extract<RawBililiveInboundEvent, { readonly kind: 'danmaku' }>,
  ): Promise<void> {
    if (!(await this.claimRoomDedupeKey(event.roomId, event.dedupeKey))) return
    const viewer = await this.resolveViewerSnapshot(room, event.viewer, event.timestamp)
    const echoResult = room.echoGuard.evaluateInbound({
      roomId: event.roomId,
      text: event.text,
      senderUid: event.viewer.uid,
      senderOpenId: event.viewer.openId,
    })
    const inboundEvent = buildDanmakuInboundEvent(
      room,
      event,
      viewer,
      echoResult.isSelf,
      echoResult.matchedBy,
    )

    this.recordSessionEventTimestamp(room, event.timestamp)
    this.statsBatcher?.enqueue(
      buildBaseViewerDelta(event.roomId, viewer, event.timestamp, { danmakuCount: 1 }),
    )
    this.recordEventLog(
      buildViewerEventLogEntry(viewer, {
        id: event.messageId,
        roomId: event.roomId,
        sessionId: room.activeSessionId,
        eventType: EVENT_LOG_TYPE_DANMAKU,
        dedupeKey: event.dedupeKey ?? null,
        contentText: event.text,
        priceFen: 0,
        payloadJson: serializePayloadJson(
          room.config.keepRawPayload,
          { text: event.text, isSelf: echoResult.isSelf },
          event.rawPayload,
        ),
        timestamp: event.timestamp,
      }),
    )
    this.serviceCtx.emit(PROTOCOL_MESSAGE_EVENT, inboundEvent)
  }

  private async handleGiftEvent(
    room: ManagedRoomRuntime,
    event: Extract<RawBililiveInboundEvent, { readonly kind: 'gift' }>,
  ): Promise<void> {
    const viewer = await this.resolveViewerSnapshot(room, event.viewer, event.timestamp)
    const giftEvent: BililiveGiftEvent = Object.freeze({
      eventId: event.eventId,
      roomId: event.roomId,
      sessionId: room.activeSessionId,
      timestamp: event.timestamp,
      viewer,
      giftId: event.giftId,
      giftName: event.giftName,
      count: event.count,
      paid: event.paid,
      priceFen: event.priceFen,
      comboId: event.comboId,
    })
    trackGiftCombo(room.comboTracker, giftEvent, { isCumulative: event.isCumulative })
  }

  private async finalizeGiftEmission(
    room: ManagedRoomRuntime,
    gift: BililiveGiftEvent,
  ): Promise<void> {
    const dedupeKey =
      gift.comboId !== undefined ? `${GIFT_DEDUPE_KEY_PREFIX}${gift.comboId}` : gift.eventId
    if (!(await this.claimRoomDedupeKey(gift.roomId, dedupeKey))) return
    this.recordSessionEventTimestamp(room, gift.timestamp)
    this.statsBatcher?.enqueue(
      buildBaseViewerDelta(gift.roomId, gift.viewer, gift.timestamp, {
        giftCount: gift.count,
        giftTotalFen: gift.priceFen,
      }),
    )
    this.recordEventLog(
      buildViewerEventLogEntry(gift.viewer, {
        id: gift.eventId,
        roomId: gift.roomId,
        sessionId: gift.sessionId,
        eventType: BililiveEventType.GIFT,
        dedupeKey,
        contentText: `${gift.giftName} x${gift.count}`,
        priceFen: gift.priceFen,
        payloadJson: JSON.stringify({
          giftId: gift.giftId,
          giftName: gift.giftName,
          count: gift.count,
          paid: gift.paid,
          priceFen: gift.priceFen,
          comboId: gift.comboId,
        }),
        timestamp: gift.timestamp,
      }),
    )
    this.serviceCtx.emit(BililiveEventType.GIFT, gift)
  }

  private async handleSuperchatEvent(
    room: ManagedRoomRuntime,
    event: Extract<RawBililiveInboundEvent, { readonly kind: 'superchat' }>,
  ): Promise<void> {
    if (!(await this.claimRoomDedupeKey(event.roomId, event.dedupeKey))) return
    const viewer = await this.resolveViewerSnapshot(room, event.viewer, event.timestamp)
    this.recordSessionEventTimestamp(room, event.timestamp)
    this.statsBatcher?.enqueue(
      buildBaseViewerDelta(event.roomId, viewer, event.timestamp, {
        scCount: 1,
        scTotalFen: event.priceFen,
      }),
    )
    this.recordEventLog(
      buildViewerEventLogEntry(viewer, {
        id: event.eventId,
        roomId: event.roomId,
        sessionId: room.activeSessionId,
        eventType: BililiveEventType.SUPERCHAT,
        dedupeKey: event.dedupeKey ?? null,
        contentText: event.message,
        priceFen: event.priceFen,
        payloadJson: serializePayloadJson(
          room.config.keepRawPayload,
          { scId: event.scId, durationSec: event.durationSec, priceFen: event.priceFen },
          event.rawPayload,
        ),
        timestamp: event.timestamp,
      }),
    )
    this.serviceCtx.emit(BililiveEventType.SUPERCHAT, {
      eventId: event.eventId,
      roomId: event.roomId,
      sessionId: room.activeSessionId,
      timestamp: event.timestamp,
      viewer,
      scId: event.scId,
      message: event.message,
      priceFen: event.priceFen,
      durationSec: event.durationSec,
    })
  }

  private handleSuperchatDeleteEvent(
    room: ManagedRoomRuntime,
    event: Extract<RawBililiveInboundEvent, { readonly kind: 'superchat-delete' }>,
  ): void {
    this.recordEventLog({
      id: event.eventId,
      roomId: event.roomId,
      sessionId: room.activeSessionId,
      eventType: BililiveEventType.SUPERCHAT_DELETE,
      payloadJson: serializePayloadJson(
        room.config.keepRawPayload,
        { scIds: event.scIds },
        event.rawPayload,
      ),
      timestamp: event.timestamp,
    })
    this.serviceCtx.emit(BililiveEventType.SUPERCHAT_DELETE, {
      eventId: event.eventId,
      roomId: event.roomId,
      sessionId: room.activeSessionId,
      timestamp: event.timestamp,
      scIds: event.scIds,
    })
  }

  private async handleGuardEvent(
    room: ManagedRoomRuntime,
    event: Extract<RawBililiveInboundEvent, { readonly kind: 'guard' }>,
  ): Promise<void> {
    if (!(await this.claimRoomDedupeKey(event.roomId, event.dedupeKey))) return
    const viewer = await this.resolveViewerSnapshot(room, event.viewer, event.timestamp)
    const elevatedViewer: LiveViewerSnapshot = Object.freeze({
      ...viewer,
      guardLevel: event.guardLevel,
    })
    const summary = {
      guardLevel: event.guardLevel,
      count: event.count,
      unit: event.unit,
      priceFen: event.priceFen,
    }
    this.recordSessionEventTimestamp(room, event.timestamp)
    this.statsBatcher?.enqueue(
      buildBaseViewerDelta(event.roomId, elevatedViewer, event.timestamp, {
        guardCount: event.count,
        guardTotalFen: event.priceFen,
      }),
    )
    this.recordEventLog(
      buildViewerEventLogEntry(elevatedViewer, {
        id: event.eventId,
        roomId: event.roomId,
        sessionId: room.activeSessionId,
        eventType: BililiveEventType.GUARD,
        dedupeKey: event.dedupeKey ?? null,
        contentText: `guard:${event.guardLevel} x${event.count}${event.unit}`,
        priceFen: event.priceFen,
        payloadJson: serializePayloadJson(room.config.keepRawPayload, summary, event.rawPayload),
        timestamp: event.timestamp,
      }),
    )
    this.serviceCtx.emit(BililiveEventType.GUARD, {
      eventId: event.eventId,
      roomId: event.roomId,
      sessionId: room.activeSessionId,
      timestamp: event.timestamp,
      viewer: elevatedViewer,
      ...summary,
    })
  }

  private async handleViewerInteractionEvent(
    room: ManagedRoomRuntime,
    event: Extract<
      RawBililiveInboundEvent,
      { readonly kind: 'enter' | 'follow' | 'share' | 'like' }
    >,
  ): Promise<void> {
    if (!(await this.claimRoomDedupeKey(event.roomId, event.dedupeKey))) return
    const viewer = await this.resolveViewerSnapshot(room, event.viewer, event.timestamp)
    this.recordSessionEventTimestamp(room, event.timestamp)
    const count = event.kind === 'like' ? event.count : 1
    this.statsBatcher?.enqueue(
      buildBaseViewerDelta(event.roomId, viewer, event.timestamp, {
        followAt: event.kind === 'follow' ? event.timestamp : undefined,
        enterCount: event.kind === 'enter' ? 1 : 0,
        shareCount: event.kind === 'share' ? 1 : 0,
        likeCount: event.kind === 'like' ? count : 0,
      }),
    )

    const basePayload = {
      eventId: event.eventId,
      roomId: event.roomId,
      sessionId: room.activeSessionId,
      timestamp: event.timestamp,
      viewer,
    }
    if (event.kind === 'like') {
      this.serviceCtx.emit(BililiveEventType.LIKE, { ...basePayload, count })
      return
    }
    if (event.kind === 'enter') {
      this.serviceCtx.emit(BililiveEventType.ENTER, basePayload)
      return
    }
    if (event.kind === 'follow') {
      this.serviceCtx.emit(BililiveEventType.FOLLOW, basePayload)
      return
    }
    this.serviceCtx.emit(BililiveEventType.SHARE, basePayload)
  }

  private handleOnlineEvent(
    room: ManagedRoomRuntime,
    onlineCount: number,
    timestamp: number,
  ): void {
    room.onlineCount = onlineCount
    if (room.activeSessionId !== null) {
      this.statsBatcher?.enqueueSessionActivity({
        sessionId: room.activeSessionId,
        peakOnline: onlineCount,
      })
    }
    this.serviceCtx.emit(BililiveEventType.ONLINE, {
      roomId: room.roomId,
      onlineCount,
      timestamp,
    })
  }

  private async handleModerationEvent(
    room: ManagedRoomRuntime,
    event: Extract<RawBililiveInboundEvent, { readonly kind: 'warning' | 'cut-off' }>,
  ): Promise<void> {
    const eventType =
      event.kind === 'warning' ? BililiveEventType.WARNING : BililiveEventType.CUT_OFF
    this.recordEventLog({
      id: event.eventId,
      roomId: event.roomId,
      sessionId: room.activeSessionId,
      eventType,
      contentText: event.message,
      payloadJson: serializePayloadJson(
        room.config.keepRawPayload,
        { message: event.message },
        event.rawPayload,
      ),
      timestamp: event.timestamp,
    })

    const payload = {
      eventId: event.eventId,
      roomId: event.roomId,
      message: event.message,
      timestamp: event.timestamp,
    }
    if (event.kind === 'warning') {
      this.serviceCtx.emit(BililiveEventType.WARNING, payload)
      return
    }
    this.serviceCtx.emit(BililiveEventType.CUT_OFF, payload)
    await this.closeActiveSession(event.roomId, BililiveCloseReason.CUT_OFF, event.timestamp)
  }

  private runSerializedSessionOp<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.sessionChain.then(operation)
    this.sessionChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private openOrReuseSession(
    roomId: string,
    title: string,
    areaName: string,
    timestamp: number,
  ): Promise<string> {
    return this.runSerializedSessionOp(async () => {
      const trackedSessionId = this.activeSessionIdsByRoomId.get(roomId) ?? null
      const outcome = await this.ensureOrCreateSessionInTrx(
        roomId,
        title,
        areaName,
        timestamp,
        trackedSessionId,
      )
      this.setRoomActiveSessionId(roomId, outcome.sessionId)
      if (outcome.isNewlyCreated) {
        this.serviceCtx.emit(BililiveEventType.LIVE_START, {
          roomId,
          sessionId: outcome.sessionId,
          title,
          areaName: areaName.length > 0 ? areaName : undefined,
          timestamp,
        })
      }
      return outcome.sessionId
    })
  }

  private ensureOrCreateSessionInTrx(
    roomId: string,
    title: string,
    areaName: string,
    timestamp: number,
    trackedSessionId: string | null,
  ): Promise<{ readonly sessionId: string; readonly isNewlyCreated: boolean }> {
    return this.serviceCtx.db.transaction(async (rawTrx) => {
      const trx = asBililiveDb(rawTrx)
      if (trackedSessionId !== null) {
        const trackedRow = await trx
          .selectFrom('bililive__sessions')
          .select('id')
          .where('id', '=', trackedSessionId)
          .where('room_id', '=', roomId)
          .where('ended_at', 'is', null)
          .executeTakeFirst()
        if (trackedRow !== undefined) {
          return { sessionId: trackedRow.id, isNewlyCreated: false }
        }
      }

      // Idempotently close any untracked dangling sessions for this room before opening a fresh one.
      await closeOrphanedSessionsInTrx(trx, timestamp, roomId)

      const newSessionId = randomUUID()
      await trx
        .insertInto('bililive__sessions')
        .values({
          id: newSessionId,
          room_id: roomId,
          started_at: timestamp,
          ended_at: null,
          title,
          area_name: areaName,
          first_event_at: null,
          last_event_at: null,
          peak_online: 0,
          close_reason: null,
          updated_at: timestamp,
        })
        .execute()
      return { sessionId: newSessionId, isNewlyCreated: true }
    })
  }

  private closeActiveSession(
    roomId: string,
    reason: 'liveEnd' | 'cutOff' | 'manual',
    timestamp: number,
  ): Promise<void> {
    return this.runSerializedSessionOp(async () => {
      // Flush buffered viewer_stats, event logs, and session timestamps before closing the session.
      await this.statsBatcher?.flush()
      const activeSession = await this.getActiveSession(roomId)
      if (activeSession === null) {
        this.setRoomActiveSessionId(roomId, null)
        return
      }

      await asBililiveDb(this.serviceCtx.db.kysely)
        .updateTable('bililive__sessions')
        .set({ ended_at: timestamp, close_reason: reason, updated_at: timestamp })
        .where('room_id', '=', roomId)
        .where('ended_at', 'is', null)
        .execute()

      this.setRoomActiveSessionId(roomId, null)
      this.serviceCtx.emit(BililiveEventType.LIVE_END, {
        roomId,
        sessionId: activeSession.id,
        reason,
        timestamp,
      })
    })
  }

  private recordSessionEventTimestamp(room: ManagedRoomRuntime, timestamp: number): void {
    if (room.activeSessionId === null) return
    this.statsBatcher?.enqueueSessionActivity({
      sessionId: room.activeSessionId,
      eventTimestamp: timestamp,
    })
  }

  private recordEventLog(entry: AppendBililiveEventLogInput): void {
    this.statsBatcher?.enqueueEventLog(entry)
  }

  private setRoomActiveSessionId(roomId: string, sessionId: string | null): void {
    if (sessionId === null) {
      this.activeSessionIdsByRoomId.delete(roomId)
    } else {
      this.activeSessionIdsByRoomId.set(roomId, sessionId)
    }
    for (const room of this.roomsByConfigId.values()) {
      if (room.roomId === roomId) {
        room.activeSessionId = sessionId
      }
    }
  }

  private findRoomByIdOrRoomId(idOrRoomId: string): ManagedRoomRuntime | undefined {
    const byConfigId = this.roomsByConfigId.get(idOrRoomId)
    if (byConfigId !== undefined) return byConfigId
    for (const room of this.roomsByConfigId.values()) {
      if (room.roomId === idOrRoomId) return room
    }
    return undefined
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
    const candidate = this.serviceCtx.get(WEBUI_SERVICE_KEY, true) as
      | BililiveWebuiRpcSeam
      | undefined
    const webui =
      typeof candidate?.registerRpc === 'function' ||
      typeof candidate?.registerExplorerTable === 'function'
        ? candidate
        : null
    if (webui === this.boundWebui) return
    this.unbindWebui()
    if (webui === null) return

    const disposables: Disposable[] = []
    if (typeof webui.registerRpc === 'function') {
      disposables.push(
        webui.registerRpc({
          namespace: RPC_NAMESPACE_BILILIVE,
          method: RPC_METHOD_GET_ROOMS,
          summary: 'List Bilibili Live room connection states',
          access: RPC_ACCESS_OBSERVER,
          requiresServices: [BILILIVE_SERVICE_KEY],
          input: EmptyRpcInputSchema,
          output: GetRoomsRpcOutputSchema,
          handler: () => ({ items: [...this.getRooms()] }),
        }),
        webui.registerRpc({
          namespace: RPC_NAMESPACE_BILILIVE,
          method: RPC_METHOD_SEND_DANMAKU,
          summary: 'Send a test danmaku message to a configured live room',
          access: RPC_ACCESS_OWNER,
          requiresServices: [BILILIVE_SERVICE_KEY],
          input: SendDanmakuRpcInputSchema,
          output: SendDanmakuRpcOutputSchema,
          handler: (input) => this.sendDanmaku(input.roomId, input.text),
        }),
      )
    }
    if (typeof webui.registerExplorerTable === 'function') {
      for (const spec of BILILIVE_EXPLORER_TABLES) {
        disposables.push(webui.registerExplorerTable(spec))
      }
    }
    this.boundWebui = webui
    this.detachFromWebui = () => {
      for (const dispose of disposables.splice(0).reverse()) {
        dispose()
      }
    }
  }

  private createAndStartStatsBatcher(): BililiveStatsBatcher {
    const batcher = new BililiveStatsBatcher({
      db: this.serviceCtx.db,
      flushIntervalMs: this.deps.statsFlushIntervalMs ?? DEFAULT_STATS_FLUSH_INTERVAL_MS,
      now: this.now,
      onFlushError: (error) => {
        this.serviceCtx
          .logger(LOGGER_SCOPE)
          .error({ err: error }, 'failed to flush batched bililive__viewer_stats')
      },
    })
    this.statsBatcher = batcher
    batcher.start()
    return batcher
  }

  private async flushAndClearStatsBatcher(batcher: BililiveStatsBatcher): Promise<void> {
    batcher.stopTimer()
    await this.drainInboundChains()
    await this.sessionChain
    await batcher.flush()
    const openSessionIds = [...this.activeSessionIdsByRoomId.values()]
    if (openSessionIds.length > 0) {
      await closeOpenSessionsWithReason(
        this.serviceCtx.db,
        openSessionIds,
        BililiveCloseReason.SHUTDOWN,
        this.now(),
      )
      for (const roomId of [...this.activeSessionIdsByRoomId.keys()]) {
        this.setRoomActiveSessionId(roomId, null)
      }
    }
    this.deps.onTeardownStep?.(BililiveTeardownStep.FLUSH_STATS)
    this.statsBatcher = null
  }

  private async flushAllPendingCombos(): Promise<void> {
    await this.drainInboundChains()
    for (const room of this.roomsByConfigId.values()) {
      room.comboTracker.flushAll()
    }
    await this.drainInboundChains()
    this.deps.onTeardownStep?.(BililiveTeardownStep.FLUSH_COMBOS)
  }

  private stopAllInboundTransports(): void {
    for (const room of this.roomsByConfigId.values()) {
      room.client.client.stopTimers()
      room.client.client.closeSocket()
    }
    this.deps.onTeardownStep?.(BililiveTeardownStep.STOP_HEARTBEATS)
  }

  private async endAllOpenSessions(): Promise<void> {
    const tasks: Promise<unknown>[] = []
    for (const room of this.roomsByConfigId.values()) {
      if (room.client.kind === 'open') {
        tasks.push(room.client.client.endSession())
      }
    }
    await Promise.allSettled(tasks)
    this.deps.onTeardownStep?.(BililiveTeardownStep.CALL_APP_END)
  }

  private teardownSocketsAndRegistrations(disposeWebuiListener: Disposable): void {
    for (const room of this.roomsByConfigId.values()) {
      room.client.client.closeSocket()
      room.echoGuard.clear()
      room.disposeBot()
    }
    this.roomsByConfigId.clear()
    this.recentDedupeKeysByRoomId.clear()

    disposeWebuiListener()
    this.unbindWebui()
    for (const dispose of this.auxiliaryDisposers) {
      dispose()
    }
    this.auxiliaryDisposers.clear()
    this.deps.onTeardownStep?.(BililiveTeardownStep.CLOSE_SOCKETS)
  }
}

/**
 * Factory producing a {@link BililiveService} subclass pre-bound to custom test or runtime
 * transport dependencies while preserving Cordis `Service` static metadata (`provide`, `inject`, `Config`).
 *
 * @param deps - Injectable transport, clock, and teardown observer overrides.
 * @returns Cordis-mountable `Service` constructor class.
 */
export function createBililiveServiceClass(deps: BililiveServiceDeps): typeof BililiveService {
  return class ConfiguredBililiveService extends BililiveService {
    constructor(ctx: Context, config: BililivePluginConfigInput = {}) {
      super(ctx, config, deps)
    }
  }
}
