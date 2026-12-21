/**
 * Configuration schemas, static capability profile, canonical event contracts,
 * and `@elysia-ai/kernel` module augmentations for `@elysia-ai/plugin-adapter-bililive`.
 */

import type { Disposable } from '@elysia-ai/kernel'
import type { BotCapabilities } from '@elysia-ai/protocol'
import { z } from 'zod'

/** Canonical workspace package identifier for `@elysia-ai/plugin-adapter-bililive`. */
export const BILILIVE_PACKAGE_NAME = '@elysia-ai/plugin-adapter-bililive' as const

/** Canonical platform identifier emitted on all normalized protocol events and targets. */
export const BILILIVE_PLATFORM = 'bililive' as const

/** Identity provider namespace for Open Platform / Hybrid encrypted `open_id` accounts. */
export const BILILIVE_OPEN_IDENTITY_PLATFORM = 'bililive-open' as const

/** Identity provider namespace for Web protocol numeric `uid` accounts. */
export const BILILIVE_WEB_IDENTITY_PLATFORM = 'bililive' as const

/** Authoritative Cordis service key exposed on `ctx.bililive`. */
export const BILILIVE_SERVICE_KEY = 'bililive' as const

/** Plugin migration short name producing `<shortName>__<table>` isolation (`plugin:bililive`). */
export const BILILIVE_PLUGIN_SHORT_NAME = 'bililive' as const

/** Default sliding window in milliseconds for aggregating consecutive gift combos. */
export const DEFAULT_COMBO_WINDOW_MS = 1_500

/** Minimum permitted gift combo aggregation window in milliseconds. */
export const MIN_COMBO_WINDOW_MS = 200

/** Maximum permitted gift combo aggregation window in milliseconds. */
export const MAX_COMBO_WINDOW_MS = 10_000

/** Default retention horizon in days for `bililive__event_log` rows. */
export const DEFAULT_EVENT_RETENTION_DAYS = 30

/** Minimum permitted retention horizon in days. */
export const MIN_EVENT_RETENTION_DAYS = 1

/** Maximum permitted retention horizon in days. */
export const MAX_EVENT_RETENTION_DAYS = 365

/** Default outbound danmaku pacing interval in milliseconds. */
export const DEFAULT_SEND_INTERVAL_MS = 1_200

/** Minimum permitted outbound danmaku pacing interval in milliseconds. */
export const MIN_SEND_INTERVAL_MS = 500

/** Default initial reconnect delay in milliseconds (`2s`). */
export const DEFAULT_RECONNECT_BASE_MS = 2_000

/** Default maximum reconnect backoff ceiling in milliseconds (`60s`). */
export const DEFAULT_RECONNECT_MAX_MS = 60_000

/** Default batched flush interval in milliseconds for `bililive__viewer_stats` writes (`2s`). */
export const DEFAULT_STATS_FLUSH_INTERVAL_MS = 2_000

/** Default sliding dedupe window in milliseconds for self-sent danmaku echo detection (`8s`). */
export const DEFAULT_ECHO_WINDOW_MS = 8_000

/** Inferred idle tail window (`30 min`) used to close orphaned sessions during boot recovery. */
export const DEFAULT_IDLE_SESSION_OFFSET_MS = 30 * 60 * 1_000

const MIN_RECONNECT_BASE_MS = 100
const MAX_RECONNECT_MAX_MS = 300_000
const BILILIVE_MAX_TEXT_LENGTH = 30
const BILILIVE_SAFE_CHUNK_LENGTH = 20
const BILILIVE_RECOMMENDED_RATE_PER_SEC = 0.8
const ROOM_ID_PATTERN = /^\d+$/
const ROOM_ID_ERROR_MESSAGE = '直播间房号必须为正整数'

/**
 * Authoritative static {@link BotCapabilities} declared by every `BililiveBot` instance.
 */
export const BILILIVE_BOT_CAPABILITIES: BotCapabilities = Object.freeze({
  streamingEdit: false,
  minEditIntervalMs: null,
  nativeQuote: false,
  nativeThread: false,
  nativeButtons: false,
  nativeMarkdown: false,
  maxTextLength: BILILIVE_MAX_TEXT_LENGTH,
  safeChunkLength: BILILIVE_SAFE_CHUNK_LENGTH,
  recommendedRatePerSec: BILILIVE_RECOMMENDED_RATE_PER_SEC,
})

/**
 * Supported Bilibili Live adapter operating modes (`as const` union replacing TS `enum`).
 */
export const BililiveMode = {
  OPEN: 'open',
  HYBRID: 'hybrid',
  WEB: 'web',
} as const

/** Union of all valid {@link BililiveMode} values. */
export type BililiveMode = (typeof BililiveMode)[keyof typeof BililiveMode]

/**
 * Lifecycle connection states tracked per configured live room.
 */
export const BililiveRoomStatus = {
  STOPPED: 'stopped',
  STARTING: 'starting',
  ONLINE: 'online',
  RECONNECTING: 'reconnecting',
  DEGRADED: 'degraded',
  ERROR: 'error',
} as const

/** Union of all valid {@link BililiveRoomStatus} values. */
export type BililiveRoomStatus = (typeof BililiveRoomStatus)[keyof typeof BililiveRoomStatus]

/**
 * Official Bilibili Live Open Platform business error codes requiring deterministic stop-loss.
 */
export const BililiveOpenErrorCode = {
  CODE_EXPIRED: 7007,
  DUPLICATE_SESSION: 7008,
  PROJECT_FORBIDDEN: 8002,
} as const

/** Union of all recognized {@link BililiveOpenErrorCode} numeric codes. */
export type BililiveOpenErrorCode =
  (typeof BililiveOpenErrorCode)[keyof typeof BililiveOpenErrorCode]

/**
 * Machine-readable diagnostic reason codes attached to {@link BililiveRoomState.reasonCode}.
 */
export const BililiveReasonCode = {
  CODE_EXPIRED: 'code_expired',
  DUPLICATE_SESSION: 'duplicate_session',
  PROJECT_FORBIDDEN: 'project_forbidden',
  ANONYMOUS_READONLY: 'anonymous_readonly',
  COOKIE_EXPIRED: 'cookie_expired',
  DISCONNECTED: 'disconnected',
} as const

/** Union of all canonical {@link BililiveReasonCode} string values. */
export type BililiveReasonCode = (typeof BililiveReasonCode)[keyof typeof BililiveReasonCode]

/**
 * Canonical Bilibili Live domain event names emitted on Cordis `ctx.emit(...)`.
 */
export const BililiveEventType = {
  GIFT: 'bililive/gift',
  SUPERCHAT: 'bililive/superchat',
  SUPERCHAT_DELETE: 'bililive/superchat-delete',
  GUARD: 'bililive/guard',
  ENTER: 'bililive/enter',
  FOLLOW: 'bililive/follow',
  SHARE: 'bililive/share',
  LIKE: 'bililive/like',
  LIVE_START: 'bililive/live-start',
  LIVE_END: 'bililive/live-end',
  ONLINE: 'bililive/online',
  WARNING: 'bililive/warning',
  CUT_OFF: 'bililive/cut-off',
  CODE_EXPIRED: 'bililive/code-expired',
} as const

/** Union of all canonical {@link BililiveEventType} string literals. */
export type BililiveEventType = (typeof BililiveEventType)[keyof typeof BililiveEventType]

/**
 * Zod v4 schema for Bilibili Live Open Platform credentials.
 * All secret fields are tagged with `.meta({ secret: true })`.
 */
export const OpenCredentialsSchema = z
  .object({
    accessKeyId: z.string().min(1).meta({
      title: '开放平台 Access Key ID',
      secret: true,
      secretKeyHint: 'bililive_open_access_key_id',
    }),
    accessKeySecret: z.string().min(1).meta({
      title: '开放平台 Access Key Secret',
      secret: true,
      secretKeyHint: 'bililive_open_access_key_secret',
    }),
    appId: z.number().int().positive().meta({
      title: '开放平台项目 App ID',
      description: '在 B 站直播开放平台创建的互动玩法项目 ID',
    }),
    identityCode: z.string().min(1).meta({
      title: '主播身份码 (Identity Code)',
      secret: true,
      secretKeyHint: 'bililive_identity_code',
    }),
  })
  .strict()
  .meta({ title: 'B 站开放平台凭证' })

/** Validated Open Platform credentials shape. */
export type OpenCredentials = z.infer<typeof OpenCredentialsSchema>

/**
 * Zod v4 schema for Bilibili Web cookie credential used for outbound danmaku.
 */
export const WebCredentialsSchema = z
  .object({
    webCookie: z.string().min(1).meta({
      title: 'Web 登录 Cookie',
      description: '用于发送弹幕或网页模式鉴权',
      secret: true,
      secretKeyHint: 'bililive_web_cookie',
    }),
  })
  .strict()
  .meta({ title: 'Web Cookie 凭证' })

/** Validated Web credentials shape. */
export type WebCredentials = z.infer<typeof WebCredentialsSchema>

/**
 * Combined Open Platform + Web cookie credentials required by `hybrid` mode.
 */
export const HybridCredentialsSchema = OpenCredentialsSchema.extend(WebCredentialsSchema.shape)
  .strict()
  .meta({ title: '混合模式凭证（开放平台 + Web Cookie）' })

/** Validated Hybrid mode credentials shape. */
export type HybridCredentials = z.infer<typeof HybridCredentialsSchema>

/**
 * Nested reconnect backoff configuration schema (applied with Zod v4 `.prefault({})`).
 */
export const BililiveReconnectConfigSchema = z
  .object({
    baseDelayMs: z
      .number()
      .int()
      .min(MIN_RECONNECT_BASE_MS)
      .max(MAX_RECONNECT_MAX_MS)
      .default(DEFAULT_RECONNECT_BASE_MS)
      .meta({ title: '初始重连延迟', unit: 'ms' }),
    maxDelayMs: z
      .number()
      .int()
      .min(MIN_RECONNECT_BASE_MS)
      .max(MAX_RECONNECT_MAX_MS)
      .default(DEFAULT_RECONNECT_MAX_MS)
      .meta({ title: '最大重连延迟', unit: 'ms' }),
  })
  .strict()

/** Validated reconnect backoff configuration type. */
export type BililiveReconnectConfig = z.infer<typeof BililiveReconnectConfigSchema>

const bililiveRoomIdSchema = z
  .string()
  .regex(ROOM_ID_PATTERN, ROOM_ID_ERROR_MESSAGE)
  .meta({ title: '直播间房号' })

const commonRoomOptionsShape = {
  id: z.string().min(1).meta({ title: '房间配置标识' }),
  comboWindowMs: z
    .number()
    .int()
    .min(MIN_COMBO_WINDOW_MS)
    .max(MAX_COMBO_WINDOW_MS)
    .default(DEFAULT_COMBO_WINDOW_MS)
    .meta({ title: '礼物连击合并窗口', unit: 'ms' }),
  keepRawPayload: z.boolean().default(false).meta({ title: '保留原始事件载荷' }),
} as const

/**
 * Discriminated-union Zod v4 configuration schema for a single Bilibili Live room
 * operating in `open`, `hybrid`, or `web` mode.
 */
export const BililiveRoomConfig = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal(BililiveMode.OPEN).meta({ title: '接入模式' }),
      credentials: OpenCredentialsSchema,
      ...commonRoomOptionsShape,
    })
    .strict(),
  z
    .object({
      mode: z.literal(BililiveMode.HYBRID).meta({ title: '接入模式' }),
      roomId: bililiveRoomIdSchema,
      credentials: HybridCredentialsSchema,
      ...commonRoomOptionsShape,
    })
    .strict(),
  z
    .object({
      mode: z.literal(BililiveMode.WEB).meta({ title: '接入模式' }),
      roomId: bililiveRoomIdSchema,
      webCookie: z.string().optional().meta({
        title: 'Web 登录 Cookie',
        secret: true,
        secretKeyHint: 'bililive_web_cookie',
      }),
      ...commonRoomOptionsShape,
    })
    .strict(),
])

/** Validated single-room configuration discriminated union type. */
export type BililiveRoomConfig = z.infer<typeof BililiveRoomConfig>

/**
 * Complete synchronous Zod v4 configuration schema for `@elysia-ai/plugin-adapter-bililive`.
 * Nested object defaults strictly use `.prefault({})` per Zod v4 conventions.
 */
export const BililivePluginConfig = z
  .object({
    rooms: z.array(BililiveRoomConfig).default([]).meta({
      title: '监听直播间列表',
      description: '可添加多个 B 站直播间，分别选择接入模式',
      group: 'rooms',
    }),
    eventRetentionDays: z
      .number()
      .int()
      .min(MIN_EVENT_RETENTION_DAYS)
      .max(MAX_EVENT_RETENTION_DAYS)
      .default(DEFAULT_EVENT_RETENTION_DAYS)
      .meta({
        title: '事件日志保留天数',
        description: '超过该天数的直播事件记录将自动清理',
        unit: '天',
        group: 'storage',
      }),
    sendIntervalMs: z
      .number()
      .int()
      .min(MIN_SEND_INTERVAL_MS)
      .default(DEFAULT_SEND_INTERVAL_MS)
      .meta({
        title: '弹幕发送最小节流间隔',
        description: '避免高频发弹幕触发 B 站风控',
        unit: 'ms',
        group: 'storage',
      }),
    autoMigrateLegacyOpenIdentities: z.boolean().default(true).meta({
      title: '自动迁移历史 open_id 身份绑定',
      description: '检测到旧版 OpenID 身份记录时自动迁移到当前用户体系',
      group: 'advanced',
      advanced: true,
    }),
    reconnect: BililiveReconnectConfigSchema.prefault({}).meta({
      title: '断线重连退避策略',
      group: 'advanced',
      advanced: true,
    }),
  })
  .strict()
  .meta({
    title: 'B 站直播三模适配器配置',
    uiGroups: [
      { id: 'rooms', title: '直播间配置' },
      { id: 'storage', title: '节流与数据留存' },
      {
        id: 'advanced',
        title: '重连与身份迁移',
        collapsed: true,
      },
    ],
  })

/** Validated plugin configuration type inferred from {@link BililivePluginConfig}. */
export type BililivePluginConfig = z.infer<typeof BililivePluginConfig>

/** Raw configuration input accepted by {@link BililivePluginConfig}. */
export type BililivePluginConfigInput = z.input<typeof BililivePluginConfig>

/** Guard membership tier (`0`: none, `1`: Governor, `2`: Admiral, `3`: Captain). */
export type BililiveGuardLevel = 0 | 1 | 2 | 3

/** Paid guard purchase tier (`1`: Governor, `2`: Admiral, `3`: Captain). */
export type BililivePaidGuardLevel = 1 | 2 | 3

/**
 * Fans medal metadata attached to an inbound viewer snapshot.
 */
export interface LiveViewerMedal {
  readonly name: string
  readonly level: number
  readonly wearing: boolean
}

/**
 * Normalized viewer snapshot linked to the core unified `users.id` via `ctx.identity`.
 */
export interface LiveViewerSnapshot {
  readonly userId: string
  readonly viewerNo: number
  readonly name: string
  readonly avatarUrl?: string
  readonly guardLevel: BililiveGuardLevel
  readonly isAdmin: boolean
  readonly isAnchor: boolean
  readonly medal?: LiveViewerMedal
}

/**
 * Normalized gift event payload emitted on `bililive/gift` after combo aggregation.
 * `priceFen` is always a non-negative integer denominated in Chinese Fen (1/100 RMB).
 */
export interface BililiveGiftEvent {
  readonly eventId: string
  readonly roomId: string
  readonly sessionId: string | null
  readonly timestamp: number
  readonly viewer: LiveViewerSnapshot
  readonly giftId: number
  readonly giftName: string
  readonly count: number
  readonly paid: boolean
  readonly priceFen: number
  readonly comboId?: string
}

/**
 * Normalized SuperChat event payload emitted on `bililive/superchat`.
 */
export interface BililiveSuperchatEvent {
  readonly eventId: string
  readonly roomId: string
  readonly sessionId: string | null
  readonly timestamp: number
  readonly viewer: LiveViewerSnapshot
  readonly scId: string
  readonly message: string
  readonly priceFen: number
  readonly durationSec: number
}

/**
 * SuperChat deletion notification emitted on `bililive/superchat-delete`.
 */
export interface BililiveSuperchatDeleteEvent {
  readonly eventId: string
  readonly roomId: string
  readonly sessionId: string | null
  readonly timestamp: number
  readonly scIds: readonly string[]
}

/**
 * Normalized guard purchase event payload emitted on `bililive/guard`.
 */
export interface BililiveGuardEvent {
  readonly eventId: string
  readonly roomId: string
  readonly sessionId: string | null
  readonly timestamp: number
  readonly viewer: LiveViewerSnapshot
  readonly guardLevel: BililivePaidGuardLevel
  readonly count: number
  readonly unit: string
  readonly priceFen: number
}

/**
 * Viewer interaction event payload emitted on `bililive/enter`, `bililive/follow`, and `bililive/share`.
 */
export interface BililiveViewerActionEvent {
  readonly eventId: string
  readonly roomId: string
  readonly sessionId: string | null
  readonly timestamp: number
  readonly viewer: LiveViewerSnapshot
}

/**
 * Viewer like event payload emitted on `bililive/like`.
 */
export interface BililiveLikeEvent extends BililiveViewerActionEvent {
  readonly count: number
}

/**
 * Live broadcast start notification emitted on `bililive/live-start`.
 */
export interface BililiveLiveStartEvent {
  readonly roomId: string
  readonly sessionId: string
  readonly title: string
  readonly areaName?: string
  readonly timestamp: number
}

/**
 * Live broadcast end notification emitted on `bililive/live-end`.
 */
export interface BililiveLiveEndEvent {
  readonly roomId: string
  readonly sessionId: string
  readonly reason: 'liveEnd' | 'cutOff' | 'manual'
  readonly timestamp: number
}

/**
 * Live room online / popularity update emitted on `bililive/online`.
 */
export interface BililiveOnlineEvent {
  readonly roomId: string
  readonly onlineCount: number
  readonly timestamp: number
}

/**
 * Platform moderation warning event emitted on `bililive/warning`.
 */
export interface BililiveWarningEvent {
  readonly eventId: string
  readonly roomId: string
  readonly message: string
  readonly timestamp: number
}

/**
 * Platform forced stream cut-off event emitted on `bililive/cut-off`.
 */
export interface BililiveCutOffEvent {
  readonly eventId: string
  readonly roomId: string
  readonly message: string
  readonly timestamp: number
}

/**
 * Open Platform identity code expiration notification emitted on `bililive/code-expired` (error `7007`).
 */
export interface BililiveCodeExpiredEvent {
  readonly id: string
  readonly roomId: string
  readonly message: string
}

/**
 * Public read-only runtime status snapshot of a single managed live room.
 */
export interface BililiveRoomState {
  readonly id: string
  readonly roomId: string
  readonly mode: BililiveMode
  readonly status: BililiveRoomStatus
  readonly reasonCode?: string
  readonly activeSessionId: string | null
  readonly onlineCount: number
  readonly canSendDanmaku: boolean
}

/**
 * Active live session summary returned by {@link BililiveServiceApi.getActiveSession}.
 */
export interface BililiveActiveSessionSummary {
  readonly id: string
  readonly startedAt: number
}

/**
 * Result returned by {@link BililiveServiceApi.sendDanmaku}.
 */
export interface BililiveSendDanmakuResult {
  readonly ok: boolean
  readonly error?: string
}

/**
 * Public service contract exposed on `ctx.bililive`.
 */
export interface BililiveServiceApi {
  /** Return read-only status snapshots for all configured live rooms. */
  getRooms(): readonly BililiveRoomState[]
  /** Query the active (open) session for `roomId`, or `null` if offline. */
  getActiveSession(roomId: string): Promise<BililiveActiveSessionSummary | null>
  /** Manually open a live session for `roomId` and return its session ID. */
  startManualSession(roomId: string, title?: string): Promise<string>
  /** Manually close the active live session for `roomId` if one is open. */
  endManualSession(roomId: string): Promise<void>
  /** Send a danmaku message to `roomId` (throws `PROTO_UNSUPPORTED_CAPABILITY` when read-only). */
  sendDanmaku(roomId: string, text: string): Promise<BililiveSendDanmakuResult>
  /** Trigger a clean reconnect for the configured room identified by `id`. */
  reconnectRoom(id: string): Promise<void>
  /** Attach an auxiliary lifecycle disposer released during service teardown. */
  registerRoomLifecycle(disposer: Disposable): void
}

/**
 * Raw pre-identity viewer fields parsed from either Open Platform or Web protocol frames.
 */
export interface RawBililiveViewer {
  readonly identityPlatform:
    | typeof BILILIVE_OPEN_IDENTITY_PLATFORM
    | typeof BILILIVE_WEB_IDENTITY_PLATFORM
  readonly platformUid: string
  readonly openId?: string
  readonly unionId?: string
  readonly uid?: string
  readonly name: string
  readonly avatarUrl?: string
  readonly guardLevel: BililiveGuardLevel
  readonly isAdmin: boolean
  readonly isAnchor: boolean
  readonly medal?: LiveViewerMedal
}

/**
 * Normalized wire-level inbound event union produced by `open-client.ts` and `web-client.ts`
 * prior to `ctx.identity` resolution and combo aggregation.
 */
export type RawBililiveInboundEvent =
  | {
      readonly kind: 'danmaku'
      readonly roomId: string
      readonly messageId: string
      readonly dedupeKey?: string
      readonly timestamp: number
      readonly text: string
      readonly viewer: RawBililiveViewer
      readonly rawPayload: Record<string, unknown>
    }
  | {
      readonly kind: 'gift'
      readonly roomId: string
      readonly eventId: string
      readonly dedupeKey?: string
      readonly timestamp: number
      readonly viewer: RawBililiveViewer
      readonly giftId: number
      readonly giftName: string
      readonly count: number
      readonly paid: boolean
      readonly priceFen: number
      readonly comboId?: string
      readonly isCumulative?: boolean
      readonly rawPayload: Record<string, unknown>
    }
  | {
      readonly kind: 'superchat'
      readonly roomId: string
      readonly eventId: string
      readonly dedupeKey?: string
      readonly timestamp: number
      readonly viewer: RawBililiveViewer
      readonly scId: string
      readonly message: string
      readonly priceFen: number
      readonly durationSec: number
      readonly rawPayload: Record<string, unknown>
    }
  | {
      readonly kind: 'superchat-delete'
      readonly roomId: string
      readonly eventId: string
      readonly timestamp: number
      readonly scIds: readonly string[]
      readonly rawPayload: Record<string, unknown>
    }
  | {
      readonly kind: 'guard'
      readonly roomId: string
      readonly eventId: string
      readonly dedupeKey?: string
      readonly timestamp: number
      readonly viewer: RawBililiveViewer
      readonly guardLevel: BililivePaidGuardLevel
      readonly count: number
      readonly unit: string
      readonly priceFen: number
      readonly rawPayload: Record<string, unknown>
    }
  | {
      readonly kind: 'enter' | 'follow' | 'share'
      readonly roomId: string
      readonly eventId: string
      readonly dedupeKey?: string
      readonly timestamp: number
      readonly viewer: RawBililiveViewer
      readonly rawPayload: Record<string, unknown>
    }
  | {
      readonly kind: 'like'
      readonly roomId: string
      readonly eventId: string
      readonly dedupeKey?: string
      readonly timestamp: number
      readonly viewer: RawBililiveViewer
      readonly count: number
      readonly rawPayload: Record<string, unknown>
    }
  | {
      readonly kind: 'live-start'
      readonly roomId: string
      readonly timestamp: number
      readonly title: string
      readonly areaName: string
      readonly rawPayload: Record<string, unknown>
    }
  | {
      readonly kind: 'live-end'
      readonly roomId: string
      readonly timestamp: number
      readonly rawPayload: Record<string, unknown>
    }
  | {
      readonly kind: 'online'
      readonly roomId: string
      readonly timestamp: number
      readonly onlineCount: number
      readonly rawPayload?: Record<string, unknown>
    }
  | {
      readonly kind: 'warning' | 'cut-off'
      readonly roomId: string
      readonly eventId: string
      readonly timestamp: number
      readonly message: string
      readonly rawPayload: Record<string, unknown>
    }

/** Injectable HTTP fetch signature used by Open Platform and Web clients. */
export type BililiveFetchFn = (input: URL | string, init?: RequestInit) => Promise<Response>

declare module '@elysia-ai/kernel' {
  interface Context {
    /** Official Bilibili Live tri-mode adapter service (`open` / `hybrid` / `web`). */
    bililive: BililiveServiceApi
  }

  interface Events {
    /** Aggregated Bilibili Live gift event (`priceFen` in integer Chinese Fen). */
    'bililive/gift'(event: BililiveGiftEvent): void
    /** Bilibili Live SuperChat event (`priceFen` in integer Chinese Fen). */
    'bililive/superchat'(event: BililiveSuperchatEvent): void
    /** Bilibili Live SuperChat moderation deletion event. */
    'bililive/superchat-delete'(event: BililiveSuperchatDeleteEvent): void
    /** Bilibili Live guard (Captain / Admiral / Governor) purchase event. */
    'bililive/guard'(event: BililiveGuardEvent): void
    /** Viewer entered the live room. */
    'bililive/enter'(event: BililiveViewerActionEvent): void
    /** Viewer followed the broadcaster. */
    'bililive/follow'(event: BililiveViewerActionEvent): void
    /** Viewer shared the live room. */
    'bililive/share'(event: BililiveViewerActionEvent): void
    /** Viewer liked the live room. */
    'bililive/like'(event: BililiveLikeEvent): void
    /** Live room started broadcasting. */
    'bililive/live-start'(event: BililiveLiveStartEvent): void
    /** Live room ended broadcasting. */
    'bililive/live-end'(event: BililiveLiveEndEvent): void
    /** Live room online viewer / popularity update. */
    'bililive/online'(event: BililiveOnlineEvent): void
    /** Platform moderation warning notice. */
    'bililive/warning'(event: BililiveWarningEvent): void
    /** Platform forced stream cut-off notice. */
    'bililive/cut-off'(event: BililiveCutOffEvent): void
    /** Open Platform anchor identity code expired (`7007`); immediate manual action required. */
    'bililive/code-expired'(event: BililiveCodeExpiredEvent): void
  }
}
