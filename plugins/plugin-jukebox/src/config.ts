/**
 * Synchronous Zod v4 configuration schema, canonical jukebox domain contracts,
 * structured error helpers, and cross-plugin structural seams for
 * `@elysia-ai/plugin-jukebox`.
 */

import type { Disposable } from '@elysia-ai/kernel'
import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import { z } from 'zod'

/** Canonical workspace package identifier for `@elysia-ai/plugin-jukebox`. */
export const JUKEBOX_PACKAGE_NAME = '@elysia-ai/plugin-jukebox' as const

/** Authoritative Cordis service key exposed on `ctx.jukebox`. */
export const JUKEBOX_SERVICE_KEY = 'jukebox' as const

/** Plugin short name owning `jukebox__*` database tables (`plugin:jukebox`). */
export const JUKEBOX_PLUGIN_SHORT_NAME = 'jukebox' as const

/** Cordis event name emitted whenever the jukebox queue or playback state changes. */
export const JUKEBOX_EVENT_QUEUE_CHANGED = 'jukebox/queue-changed' as const

/** Cordis event name emitted whenever a new track begins playback. */
export const JUKEBOX_EVENT_TRACK_STARTED = 'jukebox/track-started' as const

/** Cordis event name emitted by `plugin-audio` when playback ends on a bus. */
export const AUDIO_EVENT_ENDED = 'audio/ended' as const

/** Cordis event name emitted by `plugin-audio` reporting bus playback progress. */
export const AUDIO_EVENT_PROGRESS = 'audio/progress' as const

/** Cordis event name emitted by `plugin-audio` when executor lifecycle changes. */
export const AUDIO_EVENT_EXECUTOR_STATE = 'audio/executor-state' as const

/** Cordis event name emitted by `adapter-bililive` for SuperChats. */
export const BILILIVE_EVENT_SUPERCHAT = 'bililive/superchat' as const

/** Cordis event name emitted by `adapter-bililive` for aggregated gifts. */
export const BILILIVE_EVENT_GIFT = 'bililive/gift' as const

/** Cordis event name emitted by `adapter-bililive` when a live session starts. */
export const BILILIVE_EVENT_LIVE_START = 'bililive/live-start' as const

/** Cordis event name emitted by `adapter-bililive` when a live session ends. */
export const BILILIVE_EVENT_LIVE_END = 'bililive/live-end' as const

/** Minimum permitted total queue capacity. */
export const MIN_QUEUE_LENGTH = 1

/** Maximum permitted total queue capacity. */
export const MAX_QUEUE_LENGTH_LIMIT = 200

/** Default maximum pending queue capacity (`50`). */
export const DEFAULT_MAX_QUEUE_LENGTH = 50

/** Minimum per-user pending queue limit. */
export const MIN_PER_USER_LIMIT = 1

/** Maximum per-user pending queue limit. */
export const MAX_PER_USER_LIMIT = 20

/** Default per-user pending queue limit (`3`). */
export const DEFAULT_MAX_PER_USER = 3

/** Default per-user request cooldown in seconds (`15`). */
export const DEFAULT_USER_COOLDOWN_SEC = 15

/** Minimum configurable track duration cap in seconds (`30`). */
export const MIN_TRACK_DURATION_SEC = 30

/** Maximum configurable track duration cap in seconds (`3600`). */
export const MAX_TRACK_DURATION_SEC = 3_600

/** Default maximum track duration cap in seconds (`600`). */
export const DEFAULT_MAX_DURATION_SEC = 600

/** Minimum configurable vote-skip threshold (`1`). */
export const MIN_VOTE_SKIP_THRESHOLD = 1

/** Maximum configurable vote-skip threshold (`50`). */
export const MAX_VOTE_SKIP_THRESHOLD = 50

/** Default number of distinct viewers required to vote-skip a track (`3`). */
export const DEFAULT_VOTE_SKIP_THRESHOLD = 3

/** Default minimum paid SuperChat/gift amount in Fen triggering cut-in priority (`1000` = 10 RMB). */
export const DEFAULT_PAID_CUT_IN_MIN_FEN = 1_000

/** Default workspace-relative Now-Playing text file path. */
export const DEFAULT_NOW_PLAYING_FILE = 'data/jukebox/now-playing.txt'

/** Default workspace-relative local music directory path. */
export const DEFAULT_LOCAL_MUSIC_DIR = 'data/music'

/** Default search result limit returned by `search()`. */
export const DEFAULT_SEARCH_LIMIT = 10

/** Maximum search result limit accepted by `search()`. */
export const MAX_SEARCH_LIMIT = 50

/** Minimum configurable total playlist count cap (`1`). */
export const MIN_MAX_PLAYLISTS = 1

/** Maximum configurable total playlist count cap (`500`). */
export const MAX_PLAYLISTS_LIMIT = 500

/** Default maximum persisted playlist count (`50`). */
export const DEFAULT_MAX_PLAYLISTS = 50

/** Minimum configurable per-playlist track item cap (`1`). */
export const MIN_MAX_PLAYLIST_ITEMS = 1

/** Maximum configurable per-playlist track item cap (`5000`). */
export const MAX_PLAYLIST_ITEMS_LIMIT = 5_000

/** Default maximum track items per playlist (`500`). */
export const DEFAULT_MAX_PLAYLIST_ITEMS = 500

/** Masked secret placeholder returned by RPC and control-plane inspection APIs. */
export const MASKED_SECRET_VALUE = '***' as const

const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_TOO_MANY_REQUESTS = 429
const HTTP_STATUS_BAD_GATEWAY = 502
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503

/**
 * Supported music source identifiers (`as const` union replacing TS `enum`).
 */
export const MusicSourceKind = {
  NETEASE: 'netease',
  QQMUSIC: 'qqmusic',
  BILIBILI: 'bilibili',
  KUGOU: 'kugou',
  KUWO: 'kuwo',
  LOCAL: 'local',
} as const

/** Union of all supported {@link MusicSourceKind} values. */
export type MusicSourceKind = (typeof MusicSourceKind)[keyof typeof MusicSourceKind]

/** All 5 network-backed music source identifiers excluding `local`. */
export type OnlineMusicSourceKind = Exclude<MusicSourceKind, typeof MusicSourceKind.LOCAL>

/** Ordered tuple of all supported {@link MusicSourceKind} values. */
export const ALL_MUSIC_SOURCE_KINDS = [
  MusicSourceKind.NETEASE,
  MusicSourceKind.QQMUSIC,
  MusicSourceKind.BILIBILI,
  MusicSourceKind.KUGOU,
  MusicSourceKind.KUWO,
  MusicSourceKind.LOCAL,
] as const

/**
 * Queue item playback lifecycle states stored in `jukebox__queue.state`.
 */
export const JukeboxQueueItemState = {
  PENDING: 'pending',
  PLAYING: 'playing',
} as const

/** Union of valid {@link JukeboxQueueItemState} values. */
export type JukeboxQueueItemState =
  (typeof JukeboxQueueItemState)[keyof typeof JukeboxQueueItemState]

/**
 * Play history lifecycle statuses stored in `jukebox__play_history.status`.
 */
export const JukeboxPlayStatus = {
  PLAYING: 'playing',
  COMPLETED: 'completed',
  SKIPPED: 'skipped',
  INTERRUPTED: 'interrupted',
  FAILED: 'failed',
} as const

/** Union of valid {@link JukeboxPlayStatus} values. */
export type JukeboxPlayStatus = (typeof JukeboxPlayStatus)[keyof typeof JukeboxPlayStatus]

/**
 * Playlist categories stored in `jukebox__playlists.kind`.
 */
export const JukeboxPlaylistKind = {
  IDLE: 'idle',
  NORMAL: 'normal',
} as const

/** Union of valid {@link JukeboxPlaylistKind} values. */
export type JukeboxPlaylistKind = (typeof JukeboxPlaylistKind)[keyof typeof JukeboxPlaylistKind]

/**
 * Playlist traversal modes stored in `jukebox__playlists.loop_mode`.
 */
export const JukeboxPlaylistLoopMode = {
  CYCLE: 'cycle',
  SHUFFLE: 'shuffle',
} as const

/** Union of valid {@link JukeboxPlaylistLoopMode} values. */
export type JukeboxPlaylistLoopMode =
  (typeof JukeboxPlaylistLoopMode)[keyof typeof JukeboxPlaylistLoopMode]

/**
 * Blacklist rule targets stored in `jukebox__blocks.target`.
 */
export const JukeboxBlockTarget = {
  ANY: 'any',
  TITLE: 'title',
  ARTIST: 'artist',
  SONG: 'song',
} as const

/** Union of valid {@link JukeboxBlockTarget} values. */
export type JukeboxBlockTarget = (typeof JukeboxBlockTarget)[keyof typeof JukeboxBlockTarget]

/**
 * Blacklist rule matching modes stored in `jukebox__blocks.match_mode`.
 */
export const JukeboxBlockMatchMode = {
  CONTAINS: 'contains',
  EXACT: 'exact',
  REGEX: 'regex',
} as const

/** Union of valid {@link JukeboxBlockMatchMode} values. */
export type JukeboxBlockMatchMode =
  (typeof JukeboxBlockMatchMode)[keyof typeof JukeboxBlockMatchMode]

/**
 * Structured error codes raised by `@elysia-ai/plugin-jukebox`.
 */
export const JukeboxErrorCode = {
  INVALID_INPUT: 'RUNTIME_JUKEBOX_INVALID_INPUT',
  SOURCE_DISABLED: 'RUNTIME_JUKEBOX_SOURCE_DISABLED',
  TRACK_NOT_FOUND: 'RUNTIME_JUKEBOX_TRACK_NOT_FOUND',
  BLOCKED: 'RUNTIME_JUKEBOX_BLOCKED',
  QUEUE_FULL: 'RUNTIME_JUKEBOX_QUEUE_FULL',
  PLAYLIST_LIMIT_EXCEEDED: 'RUNTIME_JUKEBOX_PLAYLIST_LIMIT_EXCEEDED',
  USER_LIMIT_EXCEEDED: 'RUNTIME_JUKEBOX_USER_LIMIT_EXCEEDED',
  COOLDOWN_ACTIVE: 'RUNTIME_JUKEBOX_COOLDOWN_ACTIVE',
  DURATION_EXCEEDED: 'RUNTIME_JUKEBOX_DURATION_EXCEEDED',
  ITEM_NOT_FOUND: 'RUNTIME_JUKEBOX_ITEM_NOT_FOUND',
  SSRF_BLOCKED: 'RUNTIME_JUKEBOX_SSRF_BLOCKED',
  PATH_FORBIDDEN: 'RUNTIME_JUKEBOX_PATH_FORBIDDEN',
  SECRET_LEAK_BLOCKED: 'RUNTIME_JUKEBOX_SECRET_LEAK_BLOCKED',
  PLAINTEXT_SECRET_FORBIDDEN: 'RUNTIME_JUKEBOX_PLAINTEXT_SECRET_FORBIDDEN',
  UPSTREAM_ERROR: 'RUNTIME_JUKEBOX_UPSTREAM_ERROR',
  AUDIO_UNAVAILABLE: 'RUNTIME_JUKEBOX_AUDIO_UNAVAILABLE',
} as const

/** Union of all {@link JukeboxErrorCode} values. */
export type JukeboxErrorCode = (typeof JukeboxErrorCode)[keyof typeof JukeboxErrorCode]

const DEFAULT_ENABLED_SOURCES: readonly MusicSourceKind[] = Object.freeze([
  MusicSourceKind.NETEASE,
  MusicSourceKind.BILIBILI,
])

/** Synchronous Zod v4 schema for {@link MusicSourceKind}. */
export const MusicSourceKindSchema = z.enum([
  MusicSourceKind.NETEASE,
  MusicSourceKind.QQMUSIC,
  MusicSourceKind.BILIBILI,
  MusicSourceKind.KUGOU,
  MusicSourceKind.KUWO,
  MusicSourceKind.LOCAL,
])

/**
 * Nested Zod v4 schema for secret references per online music source.
 *
 * Every cookie field carries `.meta({ secret: true })` so config snapshots always mask them
 * and only `${secret:...}` / `${env:...}` references are persisted.
 */
export const JukeboxSourceSecretsSchema = z
  .object({
    neteaseCookie: z.string().optional().meta({
      title: '网易云音乐 Cookie',
      secret: true,
      secretKeyHint: 'jukebox_netease_cookie',
    }),
    qqmusicCookie: z.string().optional().meta({
      title: 'QQ 音乐 Cookie',
      secret: true,
      secretKeyHint: 'jukebox_qqmusic_cookie',
    }),
    bilibiliCookie: z.string().optional().meta({
      title: 'B 站音频 Cookie',
      secret: true,
      secretKeyHint: 'jukebox_bilibili_cookie',
    }),
    kugouCookie: z.string().optional().meta({
      title: '酷狗音乐 Cookie',
      secret: true,
      secretKeyHint: 'jukebox_kugou_cookie',
    }),
    kuwoCookie: z.string().optional().meta({
      title: '酷我音乐 Cookie',
      secret: true,
      secretKeyHint: 'jukebox_kuwo_cookie',
    }),
  })
  .strict()
  .meta({
    title: '各音源鉴权 Cookie（密钥库引用）',
    description: '仅用于访问会员/无损音质，所有字段均经密钥库托管脱敏',
  })

/** Validated per-source secret configuration shape. */
export type JukeboxSourceSecrets = z.infer<typeof JukeboxSourceSecretsSchema>

/**
 * Nested Zod v4 schema for optional upstream API or custom self-hosted proxy endpoint
 * overrides per online source.
 *
 * Every override must still satisfy HTTPS, non-internal hostname, and DNS-pinned SSRF checks.
 */
export const JukeboxSourceEndpointsSchema = z
  .object({
    netease: z.string().optional(),
    qqmusic: z.string().optional(),
    bilibili: z.string().optional(),
    kugou: z.string().optional(),
    kuwo: z.string().optional(),
  })
  .strict()

/** Validated per-source upstream endpoint overrides. */
export type JukeboxSourceEndpoints = z.infer<typeof JukeboxSourceEndpointsSchema>

/**
 * Synchronous Zod v4 configuration schema for `@elysia-ai/plugin-jukebox`.
 *
 * Uses `.prefault({})` on all nested object fields per Zod v4 rules.
 */
export const JukeboxPluginConfig = z
  .object({
    enabledSources: z
      .array(MusicSourceKindSchema)
      .default([...DEFAULT_ENABLED_SOURCES])
      .meta({
        title: '启用的音乐音源',
        description: '勾选允许搜索与点歌的在线/本地音源',
        group: 'sources',
      }),
    defaultSource: MusicSourceKindSchema.default(MusicSourceKind.NETEASE).meta({
      title: '默认点歌音源',
      description: '观众未指定音源时默认使用的搜索来源',
      group: 'sources',
    }),
    persistQueue: z.boolean().default(true).meta({
      title: '持久化点歌队列',
      description: '重启后自动恢复尚未播完的待播歌单队列',
      group: 'queue',
    }),
    maxQueueLength: z
      .number()
      .int()
      .min(MIN_QUEUE_LENGTH)
      .max(MAX_QUEUE_LENGTH_LIMIT)
      .default(DEFAULT_MAX_QUEUE_LENGTH)
      .meta({
        title: '最大排队歌曲数',
        group: 'queue',
      }),
    maxPerUser: z
      .number()
      .int()
      .min(MIN_PER_USER_LIMIT)
      .max(MAX_PER_USER_LIMIT)
      .default(DEFAULT_MAX_PER_USER)
      .meta({
        title: '单人排队限额',
        description: '同一观众同时在队列中的最大歌曲数量',
        group: 'queue',
      }),
    userCooldownSec: z.number().int().min(0).default(DEFAULT_USER_COOLDOWN_SEC).meta({
      title: '单人点歌冷却时间',
      unit: '秒',
      group: 'queue',
    }),
    maxDurationSec: z
      .number()
      .int()
      .min(MIN_TRACK_DURATION_SEC)
      .max(MAX_TRACK_DURATION_SEC)
      .default(DEFAULT_MAX_DURATION_SEC)
      .meta({
        title: '单曲最长时长限制',
        unit: '秒',
        group: 'queue',
      }),
    voteSkipThreshold: z
      .number()
      .int()
      .min(MIN_VOTE_SKIP_THRESHOLD)
      .max(MAX_VOTE_SKIP_THRESHOLD)
      .default(DEFAULT_VOTE_SKIP_THRESHOLD)
      .meta({
        title: '投票切歌所需票数',
        group: 'queue',
      }),
    maxPlaylists: z
      .number()
      .int()
      .min(MIN_MAX_PLAYLISTS)
      .max(MAX_PLAYLISTS_LIMIT)
      .default(DEFAULT_MAX_PLAYLISTS)
      .meta({
        title: '最大持久化歌单数',
        group: 'advanced',
        advanced: true,
      }),
    maxPlaylistItems: z
      .number()
      .int()
      .min(MIN_MAX_PLAYLIST_ITEMS)
      .max(MAX_PLAYLIST_ITEMS_LIMIT)
      .default(DEFAULT_MAX_PLAYLIST_ITEMS)
      .meta({
        title: '单歌单最大曲目数',
        group: 'advanced',
        advanced: true,
      }),
    idleEnabled: z.boolean().default(true).meta({
      title: '启用空闲歌单自动轮播',
      description: '点歌队列为空时自动播放空闲 BGM 歌单',
      group: 'queue',
    }),
    nowPlayingFile: z.string().min(1).default(DEFAULT_NOW_PLAYING_FILE).meta({
      title: 'Now-Playing 导出文件路径',
      description: '原子写入当前播放曲目供 OBS 文本源读取',
      group: 'advanced',
      advanced: true,
    }),
    localMusicDir: z.string().min(1).default(DEFAULT_LOCAL_MUSIC_DIR).meta({
      title: '本地音乐根目录',
      group: 'sources',
    }),
    guardPriorityEnabled: z.boolean().default(true).meta({
      title: '启用舰长优先插队',
      description: '舰长/提督/总督点歌自动排至普通队列前方',
      group: 'priority',
    }),
    paidCutInMinFen: z.number().int().min(0).default(DEFAULT_PAID_CUT_IN_MIN_FEN).meta({
      title: 'SC 付费插队最低金额（分）',
      description: '单位为人民币分（如 3000 表示 30 元 SC 触发插队）',
      unit: '分',
      group: 'priority',
    }),
    sourceEndpoints: JukeboxSourceEndpointsSchema.prefault({}).meta({
      title: '自定义音源代理地址',
      group: 'advanced',
      advanced: true,
    }),
    sourceSecrets: JukeboxSourceSecretsSchema.prefault({}).meta({
      group: 'sources',
      advanced: true,
    }),
  })
  .strict()
  .meta({
    title: '多音源点歌台配置',
    description: '配置六音源开关、排队限额冷却、舰长/SC 优先插队、空闲歌单与音源 Cookie',
    uiGroups: [
      { id: 'sources', title: '音源与 Cookie', description: '启用在线/本地音源与可选会员凭据' },
      { id: 'queue', title: '队列限额与空闲轮播', description: '观众点歌冷却、时长限制与空闲 BGM' },
      { id: 'priority', title: '舰长与 SC 插队策略', description: '高优先级观众点歌排序规则' },
      {
        id: 'advanced',
        title: '导出路径与高级代理',
        description: 'Now-Playing 文件、歌单上限与自定义代理',
        collapsed: true,
      },
    ],
  })

/** Validated configuration type for `@elysia-ai/plugin-jukebox`. */
export type JukeboxPluginConfig = z.infer<typeof JukeboxPluginConfig>

/** Raw configuration input accepted by {@link JukeboxPluginConfig}. */
export type JukeboxPluginConfigInput = z.input<typeof JukeboxPluginConfig>

/**
 * Canonical resolved track metadata returned by all 6 music source adapters.
 */
export interface JukeboxTrack {
  readonly source: MusicSourceKind
  readonly songId: string
  readonly title: string
  readonly artist: string
  readonly album: string
  readonly durationMs: number
  readonly coverUrl: string
}

/**
 * Materialized jukebox queue entry mirrored in memory and `jukebox__queue`.
 */
export interface JukeboxQueueItem extends JukeboxTrack {
  readonly id: string
  readonly position: number
  readonly userId: string
  readonly viewerNo: number | null
  readonly userName: string
  readonly isIdle: boolean
  readonly priority: number
  readonly requestedAt: number
  readonly state: JukeboxQueueItemState
}

/**
 * Immutable snapshot returned by {@link JukeboxServiceApi.getSnapshot}.
 */
export interface JukeboxSnapshot {
  readonly current: JukeboxQueueItem | null
  readonly queue: readonly JukeboxQueueItem[]
  readonly paused: boolean
}

/**
 * Parameters accepted by {@link JukeboxServiceApi.enqueue}.
 */
export interface JukeboxEnqueueParams {
  readonly queryOrTrack: string | JukeboxTrack
  readonly userId: string
  readonly userName: string
  readonly viewerNo?: number | null
  readonly priority?: number
  readonly source?: MusicSourceKind
  readonly guardLevel?: number
  readonly priceFen?: number
  readonly isPrivileged?: boolean
}

/**
 * Result returned by {@link JukeboxServiceApi.voteSkip}.
 */
export interface JukeboxVoteSkipResult {
  readonly isSkipped: boolean
  readonly voteCount: number
  readonly threshold: number
  readonly isDuplicateVote: boolean
}

/**
 * Materialized blacklist rule stored in `jukebox__blocks`.
 */
export interface JukeboxBlockRule {
  readonly id: string
  readonly source: string
  readonly songId: string
  readonly pattern: string
  readonly target: JukeboxBlockTarget
  readonly matchMode: JukeboxBlockMatchMode
  readonly enabled: boolean
  readonly reason: string
  readonly createdBy: string
  readonly createdAt: number
}

/**
 * Input accepted by {@link JukeboxServiceApi.addBlockRule}.
 */
export interface JukeboxAddBlockInput {
  readonly source?: MusicSourceKind | ''
  readonly songId?: string
  readonly pattern?: string
  readonly target?: JukeboxBlockTarget
  readonly matchMode?: JukeboxBlockMatchMode
  readonly reason?: string
  readonly createdBy?: string
}

/**
 * Materialized playlist record stored in `jukebox__playlists`.
 */
export interface JukeboxPlaylistRecord {
  readonly id: string
  readonly name: string
  readonly kind: JukeboxPlaylistKind
  readonly enabled: boolean
  readonly loopMode: JukeboxPlaylistLoopMode
  readonly sortOrder: number
  readonly itemCount: number
  readonly createdAt: number
  readonly updatedAt: number
}

/**
 * Materialized playlist track entry stored in `jukebox__playlist_items`.
 */
export interface JukeboxPlaylistItemRecord extends JukeboxTrack {
  readonly id: string
  readonly playlistId: string
  readonly position: number
  readonly addedAt: number
}

/**
 * Input accepted by {@link JukeboxServiceApi.createPlaylist}.
 */
export interface JukeboxCreatePlaylistInput {
  readonly name: string
  readonly kind?: JukeboxPlaylistKind
  readonly enabled?: boolean
  readonly loopMode?: JukeboxPlaylistLoopMode
  readonly sortOrder?: number
}

/**
 * Partial update patch accepted by {@link JukeboxServiceApi.updatePlaylist}.
 */
export interface JukeboxUpdatePlaylistInput {
  readonly name?: string
  readonly kind?: JukeboxPlaylistKind
  readonly enabled?: boolean
  readonly loopMode?: JukeboxPlaylistLoopMode
  readonly sortOrder?: number
}

/**
 * Materialized play history entry stored in `jukebox__play_history`.
 */
export interface JukeboxPlayHistoryRecord extends JukeboxTrack {
  readonly id: string
  readonly queueItemId: string | null
  readonly liveSessionId: string | null
  readonly userId: string
  readonly viewerNo: number | null
  readonly userName: string
  readonly isIdle: boolean
  readonly requestedAt: number
  readonly startedAt: number
  readonly endedAt: number | null
  readonly playedMs: number
  readonly status: JukeboxPlayStatus
  readonly reason: string
}

/**
 * Masked per-source configuration returned to RPC callers without exposing raw cookies.
 */
export interface JukeboxMaskedSourceConfig {
  readonly endpoints: Readonly<Record<OnlineMusicSourceKind, string>>
  readonly secrets: Readonly<Record<OnlineMusicSourceKind, string | null>>
}

/**
 * Update payload validated against anti-masked-credential-leak and domain-whitelist rules.
 */
export interface JukeboxSourceConfigUpdate {
  readonly source: OnlineMusicSourceKind
  readonly endpoint?: string
  readonly cookieSecretRef?: string
}

/**
 * Public service contract mounted on `ctx.jukebox` by `@elysia-ai/plugin-jukebox`.
 */
export interface JukeboxServiceApi {
  /** Search tracks across the specified or enabled music sources. */
  search(query: string, source?: MusicSourceKind, limit?: number): Promise<readonly JukeboxTrack[]>
  /** Resolve, double-blacklist-check, enforce quotas/cooldown, and enqueue a track. */
  enqueue(params: JukeboxEnqueueParams): Promise<JukeboxQueueItem>
  /** Skip the currently playing track and advance to the next queued or idle track. */
  skip(reason?: string): Promise<void>
  /** Record a viewer's vote to skip the current track, skipping once the threshold is reached. */
  voteSkip(userId: string): Promise<JukeboxVoteSkipResult>
  /** Immediately interrupt the current track and begin playing the specified pending queue item. */
  playNow(queueItemId: string): Promise<void>
  /** Promote a pending queue item to the front of the pending queue. */
  pinToTop(queueItemId: string): Promise<boolean>
  /** Remove a queue item by ID (skipping cleanly if it is currently playing). */
  remove(queueItemId: string): Promise<boolean>
  /** Cancel the most recently requested pending track belonging to `userId`. */
  cancelOwnLatest(userId: string): Promise<JukeboxQueueItem | null>
  /** Reorder pending queue items according to `orderedIds` and persist new positions. */
  reorder(orderedIds: readonly string[]): Promise<void>
  /** Clear all pending items from memory and `jukebox__queue`. */
  clearQueue(): Promise<void>
  /** Pause `music` bus playback. */
  pause(): Promise<void>
  /** Resume paused `music` bus playback. */
  resume(): Promise<void>
  /** Add a blacklist rule to `jukebox__blocks` and purge matching queued/playing items. */
  addBlockRule(input: JukeboxAddBlockInput): Promise<JukeboxBlockRule>
  /** Delete a blacklist rule by ID from `jukebox__blocks`. */
  removeBlockRule(ruleId: string): Promise<boolean>
  /** List all persisted blacklist rules from `jukebox__blocks`. */
  listBlockRules(): Promise<readonly JukeboxBlockRule[]>
  /** List all persisted playlists from `jukebox__playlists`. */
  listPlaylists(): Promise<readonly JukeboxPlaylistRecord[]>
  /** List all persisted track items in a playlist ordered by `position ASC`. */
  listPlaylistItems(playlistId: string): Promise<readonly JukeboxPlaylistItemRecord[]>
  /** Create and persist a new playlist in `jukebox__playlists`. */
  createPlaylist(input: JukeboxCreatePlaylistInput): Promise<JukeboxPlaylistRecord>
  /** Update playlist metadata or activation state in `jukebox__playlists`. */
  updatePlaylist(
    playlistId: string,
    patch: JukeboxUpdatePlaylistInput,
  ): Promise<JukeboxPlaylistRecord>
  /** Delete a playlist and cascade-delete its items from `jukebox__playlist_items`. */
  deletePlaylist(playlistId: string): Promise<boolean>
  /** Resolve (if query) and append a track to `jukebox__playlist_items`. */
  addPlaylistItem(
    playlistId: string,
    trackOrQuery: JukeboxTrack | string,
    source?: MusicSourceKind,
  ): Promise<JukeboxPlaylistItemRecord>
  /** Remove a single item from `jukebox__playlist_items` and compact remaining positions. */
  removePlaylistItem(playlistId: string, itemId: string): Promise<boolean>
  /** Reorder items within a playlist according to `orderedItemIds`. */
  reorderPlaylistItems(
    playlistId: string,
    orderedItemIds: readonly string[],
  ): Promise<readonly JukeboxPlaylistItemRecord[]>
  /** Return masked online source endpoints and secret status (`'***'` or `null`). */
  getMaskedSourceConfig(): JukeboxMaskedSourceConfig
  /** Update and persist an online source endpoint/secret reference with anti-masked-leak verification. */
  updateSourceConfig(update: JukeboxSourceConfigUpdate): Promise<JukeboxMaskedSourceConfig>
  /** Return an immutable snapshot of current playback, pending queue, and pause state. */
  getSnapshot(): JukeboxSnapshot
}

/**
 * Structural playback request contract aligned 1:1 with `ctx.audio.play(req)` without
 * importing `@elysia-ai/plugin-audio` across the L6 plugin dependency boundary.
 */
export interface AudioPlayRequestLike {
  readonly channel: 'music' | 'voice'
  readonly url?: string
  readonly audioBase64?: string
  readonly format?: 'mp3' | 'wav' | 'ogg' | 'flac' | 'pcm' | 'm4a' | 'm4s' | 'mp4' | 'aac' | 'opus'
  readonly title?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly positionMs?: number
}

/**
 * Structural bus state snapshot aligned 1:1 with `ctx.audio.getState()`.
 */
export interface AudioChannelStateLike {
  readonly channel: 'music' | 'voice'
  readonly playing: boolean
  readonly paused: boolean
  readonly title: string
  readonly url: string
  readonly volume: number
  readonly positionMs: number
  readonly durationMs: number
}

/**
 * Structural contract matching `AudioServiceApi` on `ctx.audio`.
 */
export interface AudioServiceSeam {
  readonly connected: boolean
  play(req: AudioPlayRequestLike): Promise<void>
  stop(channel: 'music' | 'voice'): Promise<void>
  pause(channel: 'music' | 'voice'): Promise<void>
  resume(channel: 'music' | 'voice'): Promise<void>
  getState(): Readonly<Record<'music' | 'voice', AudioChannelStateLike>>
}

/** Structural payload matching `audio/ended` emitted by `plugin-audio`. */
export interface AudioEndedEventLike {
  readonly channel: 'music' | 'voice'
  readonly url: string
  readonly reason: 'completed' | 'stopped' | 'error'
  readonly error?: string
}

/** Structural payload matching `audio/progress` emitted by `plugin-audio`. */
export interface AudioProgressEventLike {
  readonly channel: 'music' | 'voice'
  readonly positionMs: number
  readonly durationMs: number
}

/** Structural payload matching `audio/executor-state` emitted by `plugin-audio`. */
export interface AudioExecutorStateEventLike {
  readonly state: 'stopped' | 'starting' | 'online' | 'reconnecting' | 'error'
  readonly message?: string
}

/** Structural viewer snapshot aligned with `adapter-bililive` events. */
export interface BililiveViewerLike {
  readonly userId: string
  readonly viewerNo: number
  readonly name: string
  readonly guardLevel: number
  readonly isAdmin: boolean
  readonly isAnchor: boolean
}

/** Structural SuperChat event payload aligned with `bililive/superchat`. */
export interface BililiveSuperchatEventLike {
  readonly eventId: string
  readonly roomId: string
  readonly sessionId: string | null
  readonly timestamp: number
  readonly viewer: BililiveViewerLike
  readonly message: string
  readonly priceFen: number
}

/** Structural live start/end event payload aligned with `bililive/live-start` & `bililive/live-end`. */
export interface BililiveLiveSessionEventLike {
  readonly roomId: string
  readonly sessionId: string
}

/** Structural contract softly probed via `ctx.get('bililive', true)`. */
export interface BililiveServiceSeam {
  getRooms?(): readonly {
    readonly id: string
    readonly roomId: string
    readonly activeSessionId: string | null
  }[]
}

/**
 * Structural RPC method specification matching `ctx.webui.registerRpc` without importing
 * `@elysia-ai/webui`.
 */
export interface WebuiRpcMethodSpecLike<TInput = unknown, TOutput = unknown> {
  readonly namespace: string
  readonly method: string
  readonly summary: string
  readonly access?: 'owner' | 'observer'
  readonly requiresServices?: readonly string[]
  readonly input: z.ZodType<TInput>
  readonly output: z.ZodType<TOutput>
  readonly handler: (input: TInput) => Promise<TOutput> | TOutput
}

/** Structural contract softly probed via `ctx.get('webui', true)`. */
export interface WebuiJukeboxSeam {
  registerRpc?<TInput = unknown, TOutput = unknown>(
    spec: WebuiRpcMethodSpecLike<TInput, TOutput>,
  ): Disposable
  registerExplorerTable?(spec: {
    readonly table: string
    readonly defaultSortColumn: string
    readonly defaultSortDirection?: 'asc' | 'desc'
  }): Disposable
  broadcastVolatile?(topic: string, payload: unknown): void
}

/**
 * Options for constructing structured {@link ElysiaError} instances within `@elysia-ai/plugin-jukebox`.
 */
export interface CreateJukeboxErrorOptions {
  readonly code: JukeboxErrorCode
  readonly message: string
  readonly httpStatus?: number
  readonly retryable?: boolean
  readonly details?: Readonly<Record<string, unknown>>
  readonly cause?: unknown
}

const DEFAULT_HTTP_STATUS_BY_CODE: Readonly<Record<JukeboxErrorCode, number>> = {
  [JukeboxErrorCode.INVALID_INPUT]: HTTP_STATUS_BAD_REQUEST,
  [JukeboxErrorCode.SOURCE_DISABLED]: HTTP_STATUS_BAD_REQUEST,
  [JukeboxErrorCode.TRACK_NOT_FOUND]: HTTP_STATUS_NOT_FOUND,
  [JukeboxErrorCode.BLOCKED]: HTTP_STATUS_FORBIDDEN,
  [JukeboxErrorCode.QUEUE_FULL]: HTTP_STATUS_CONFLICT,
  [JukeboxErrorCode.PLAYLIST_LIMIT_EXCEEDED]: HTTP_STATUS_CONFLICT,
  [JukeboxErrorCode.USER_LIMIT_EXCEEDED]: HTTP_STATUS_TOO_MANY_REQUESTS,
  [JukeboxErrorCode.COOLDOWN_ACTIVE]: HTTP_STATUS_TOO_MANY_REQUESTS,
  [JukeboxErrorCode.DURATION_EXCEEDED]: HTTP_STATUS_BAD_REQUEST,
  [JukeboxErrorCode.ITEM_NOT_FOUND]: HTTP_STATUS_NOT_FOUND,
  [JukeboxErrorCode.SSRF_BLOCKED]: HTTP_STATUS_FORBIDDEN,
  [JukeboxErrorCode.PATH_FORBIDDEN]: HTTP_STATUS_FORBIDDEN,
  [JukeboxErrorCode.SECRET_LEAK_BLOCKED]: HTTP_STATUS_FORBIDDEN,
  [JukeboxErrorCode.PLAINTEXT_SECRET_FORBIDDEN]: HTTP_STATUS_BAD_REQUEST,
  [JukeboxErrorCode.UPSTREAM_ERROR]: HTTP_STATUS_BAD_GATEWAY,
  [JukeboxErrorCode.AUDIO_UNAVAILABLE]: HTTP_STATUS_SERVICE_UNAVAILABLE,
}

const DEFAULT_RETRYABLE_BY_CODE: Readonly<Record<JukeboxErrorCode, boolean>> = {
  [JukeboxErrorCode.INVALID_INPUT]: false,
  [JukeboxErrorCode.SOURCE_DISABLED]: false,
  [JukeboxErrorCode.TRACK_NOT_FOUND]: false,
  [JukeboxErrorCode.BLOCKED]: false,
  [JukeboxErrorCode.QUEUE_FULL]: false,
  [JukeboxErrorCode.PLAYLIST_LIMIT_EXCEEDED]: false,
  [JukeboxErrorCode.USER_LIMIT_EXCEEDED]: false,
  [JukeboxErrorCode.COOLDOWN_ACTIVE]: true,
  [JukeboxErrorCode.DURATION_EXCEEDED]: false,
  [JukeboxErrorCode.ITEM_NOT_FOUND]: false,
  [JukeboxErrorCode.SSRF_BLOCKED]: false,
  [JukeboxErrorCode.PATH_FORBIDDEN]: false,
  [JukeboxErrorCode.SECRET_LEAK_BLOCKED]: false,
  [JukeboxErrorCode.PLAINTEXT_SECRET_FORBIDDEN]: false,
  [JukeboxErrorCode.UPSTREAM_ERROR]: true,
  [JukeboxErrorCode.AUDIO_UNAVAILABLE]: true,
}

/**
 * Create a structured {@link ElysiaError} in {@link ErrorDomain.RUNTIME} for `@elysia-ai/plugin-jukebox`.
 *
 * @param options - Machine-readable error code, message, and optional status/details/cause.
 * @returns Structured {@link ElysiaError}.
 */
export function createJukeboxError(options: CreateJukeboxErrorOptions): ElysiaError {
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
 * Format an unknown thrown value into a concise diagnostic string.
 *
 * @param error - Unknown thrown value.
 * @returns Concise human-readable error message.
 */
export function formatJukeboxErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

declare module '@elysia-ai/kernel' {
  interface Context {
    /** Official multi-source jukebox service (`@elysia-ai/plugin-jukebox`). */
    jukebox: JukeboxServiceApi
  }

  interface Events {
    /** Emitted whenever the jukebox playback queue, active track, or pause state changes. */
    [JUKEBOX_EVENT_QUEUE_CHANGED](snapshot: JukeboxSnapshot): void
    /** Emitted whenever a track starts playing on the `music` bus. */
    [JUKEBOX_EVENT_TRACK_STARTED](item: JukeboxQueueItem): void
  }
}
