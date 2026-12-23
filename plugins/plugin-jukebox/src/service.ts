/**
 * Authoritative L6 multi-source jukebox service (`JukeboxService` / `ctx.jukebox`).
 *
 * Strictly enforces Cordis service boundaries (`inject = ['audio', 'commands', 'permissions',
 * 'identity', 'db']`), soft-probes optional `bililive` and `webui` via structural seams with
 * zero cross-plugin package imports, registers `plugin:jukebox` migrations, persists playlists
 * and source config updates, and drives `ctx.audio` (`music` bus) with crash recovery.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { DatabaseService } from '@elysia-ai/database'
import {
  AsyncSerialMutex,
  atomicWriteFile,
  type ConfigService,
  type Context,
  type Disposable,
  definePlugin,
  isPlainRecord,
  type JsoncPatchOp,
  type PluginDefinition,
  parseExactSecretReference,
  Service,
} from '@elysia-ai/kernel'
import type { CommandService, IdentityService, PermissionService } from '@elysia-ai/runtime'
import { z } from 'zod'
import { JukeboxBlacklistStore } from './blacklist.ts'
import { registerJukeboxCommands } from './commands.ts'
import {
  AUDIO_EVENT_ENDED,
  AUDIO_EVENT_EXECUTOR_STATE,
  AUDIO_EVENT_PROGRESS,
  type AudioEndedEventLike,
  type AudioExecutorStateEventLike,
  type AudioProgressEventLike,
  type AudioServiceSeam,
  BILILIVE_EVENT_GIFT,
  BILILIVE_EVENT_LIVE_END,
  BILILIVE_EVENT_LIVE_START,
  BILILIVE_EVENT_SUPERCHAT,
  type BililiveLiveSessionEventLike,
  type BililiveServiceSeam,
  type BililiveSuperchatEventLike,
  createJukeboxError,
  DEFAULT_SEARCH_LIMIT,
  formatJukeboxErrorMessage,
  JUKEBOX_EVENT_QUEUE_CHANGED,
  JUKEBOX_EVENT_TRACK_STARTED,
  JUKEBOX_PACKAGE_NAME,
  JUKEBOX_PLUGIN_SHORT_NAME,
  JUKEBOX_SERVICE_KEY,
  type JukeboxAddBlockInput,
  JukeboxBlockMatchMode,
  type JukeboxBlockRule,
  JukeboxBlockTarget,
  type JukeboxCreatePlaylistInput,
  type JukeboxEnqueueParams,
  JukeboxErrorCode,
  type JukeboxMaskedSourceConfig,
  type JukeboxPlaylistItemRecord,
  JukeboxPlaylistKind,
  JukeboxPlaylistLoopMode,
  type JukeboxPlaylistRecord,
  JukeboxPluginConfig,
  type JukeboxPluginConfigInput,
  type JukeboxQueueItem,
  JukeboxQueueItemState,
  type JukeboxServiceApi,
  type JukeboxSnapshot,
  type JukeboxSourceConfigUpdate,
  type JukeboxTrack,
  type JukeboxUpdatePlaylistInput,
  type JukeboxVoteSkipResult,
  MASKED_SECRET_VALUE,
  MAX_SEARCH_LIMIT,
  MusicSourceKind,
  MusicSourceKindSchema,
  type OnlineMusicSourceKind,
  type WebuiJukeboxSeam,
} from './config.ts'
import { JUKEBOX_MIGRATIONS } from './migrations.ts'
import { NowPlayingWriter } from './now-playing.ts'
import { JukeboxPlaylistStore } from './playlists.ts'
import { JukeboxQueueEngine } from './queue.ts'
import {
  createDefaultMusicSourceAdapters,
  DEFAULT_SOURCE_ENDPOINTS,
  DEFAULT_SOURCE_REQUEST_TIMEOUT_MS,
  type JukeboxFetchFn,
  type MusicSourceAdapter,
  type MusicSourceContext,
} from './sources/index.ts'
import {
  assertSafeSecretUpdate,
  assertSecretReferenceOnly,
  assertUsableOutboundCredential,
  defaultJukeboxDnsLookup,
  isMaskedSecretPlaceholder,
  type JukeboxDnsLookupFn,
} from './ssrf-guard.ts'

const JUKEBOX_LOGGER_SCOPE = 'plugin-jukebox'
const JUKEBOX_LIFECYCLE_EFFECT_LABEL = 'plugin-jukebox:lifecycle'
const JUKEBOX_CONFIG_PATCH_ACTOR = 'plugin:jukebox'
const SOURCE_CONFIG_FILENAME = 'source-config.json'
const JSON_INDENT_SPACES = 2
const AUDIO_SERVICE_KEY = 'audio'
const COMMANDS_SERVICE_KEY = 'commands'
const PERMISSIONS_SERVICE_KEY = 'permissions'
const IDENTITY_SERVICE_KEY = 'identity'
const DB_SERVICE_KEY = 'db'
const CONFIG_SERVICE_KEY = 'config'
const BILILIVE_SERVICE_KEY = 'bililive'
const WEBUI_SERVICE_KEY = 'webui'
const INTERNAL_SERVICE_EVENT = 'internal/service' as const
const WEBUI_RPC_NAMESPACE = 'jukebox'
const WEBUI_ACCESS_OBSERVER = 'observer' as const
const WEBUI_ACCESS_OWNER = 'owner' as const
const SUPERCHAT_REQUEST_PATTERN = /^\/?点歌[\s:：]+(.+)$/
const PLAYLIST_ITEM_INPUT_REQUIRED_ERROR = '请提供搜索关键词或曲目信息'

const JUKEBOX_EXPLORER_TABLES = Object.freeze([
  { table: 'jukebox__queue', defaultSortColumn: 'position', defaultSortDirection: 'asc' },
  { table: 'jukebox__playlists', defaultSortColumn: 'sort_order', defaultSortDirection: 'asc' },
  {
    table: 'jukebox__playlist_items',
    defaultSortColumn: 'position',
    defaultSortDirection: 'asc',
  },
  {
    table: 'jukebox__play_history',
    defaultSortColumn: 'started_at',
    defaultSortDirection: 'desc',
  },
  { table: 'jukebox__blocks', defaultSortColumn: 'created_at', defaultSortDirection: 'desc' },
] as const)

const ONLINE_SOURCES: readonly OnlineMusicSourceKind[] = Object.freeze([
  MusicSourceKind.NETEASE,
  MusicSourceKind.QQMUSIC,
  MusicSourceKind.BILIBILI,
  MusicSourceKind.KUGOU,
  MusicSourceKind.KUWO,
])

const SECRET_CONFIG_KEY_BY_SOURCE: Readonly<Record<OnlineMusicSourceKind, string>> = Object.freeze({
  [MusicSourceKind.NETEASE]: 'neteaseCookie',
  [MusicSourceKind.QQMUSIC]: 'qqmusicCookie',
  [MusicSourceKind.BILIBILI]: 'bilibiliCookie',
  [MusicSourceKind.KUGOU]: 'kugouCookie',
  [MusicSourceKind.KUWO]: 'kuwoCookie',
})

const EmptyRpcInputSchema = z.object({}).strict().prefault({})
const SearchRpcInputSchema = z
  .object({
    query: z.string().min(1),
    source: MusicSourceKindSchema.optional(),
    limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
  })
  .strict()
const QueueIdRpcInputSchema = z.object({ id: z.string().min(1) }).strict()
const PlaylistIdRpcInputSchema = z.object({ playlistId: z.string().min(1) }).strict()
const RuleIdRpcInputSchema = z.object({ ruleId: z.string().min(1) }).strict()
const ReorderRpcInputSchema = z.object({ orderedIds: z.array(z.string().min(1)) }).strict()
const OnlineMusicSourceSchema = z.enum([
  MusicSourceKind.NETEASE,
  MusicSourceKind.QQMUSIC,
  MusicSourceKind.BILIBILI,
  MusicSourceKind.KUGOU,
  MusicSourceKind.KUWO,
])
const UpdateSourceConfigRpcInputSchema = z
  .object({
    source: OnlineMusicSourceSchema,
    endpoint: z.string().optional(),
    cookieSecretRef: z.string().optional(),
  })
  .strict()
const BlockTargetSchema = z.enum([
  JukeboxBlockTarget.ANY,
  JukeboxBlockTarget.TITLE,
  JukeboxBlockTarget.ARTIST,
  JukeboxBlockTarget.SONG,
])
const BlockMatchModeSchema = z.enum([
  JukeboxBlockMatchMode.CONTAINS,
  JukeboxBlockMatchMode.EXACT,
  JukeboxBlockMatchMode.REGEX,
])
const AddBlockRpcInputSchema = z
  .object({
    source: z.union([MusicSourceKindSchema, z.literal('')]).optional(),
    songId: z.string().optional(),
    pattern: z.string().optional(),
    target: BlockTargetSchema.optional(),
    matchMode: BlockMatchModeSchema.optional(),
    reason: z.string().optional(),
  })
  .strict()
const PlaylistKindSchema = z.enum([JukeboxPlaylistKind.IDLE, JukeboxPlaylistKind.NORMAL])
const PlaylistLoopModeSchema = z.enum([
  JukeboxPlaylistLoopMode.CYCLE,
  JukeboxPlaylistLoopMode.SHUFFLE,
])
const CreatePlaylistRpcInputSchema = z
  .object({
    name: z.string().trim().min(1),
    kind: PlaylistKindSchema.optional(),
    enabled: z.boolean().optional(),
    loopMode: PlaylistLoopModeSchema.optional(),
    sortOrder: z.number().int().optional(),
  })
  .strict()
const UpdatePlaylistRpcInputSchema = z
  .object({
    playlistId: z.string().min(1),
    name: z.string().trim().min(1).optional(),
    kind: PlaylistKindSchema.optional(),
    enabled: z.boolean().optional(),
    loopMode: PlaylistLoopModeSchema.optional(),
    sortOrder: z.number().int().optional(),
  })
  .strict()
const TrackRpcInputSchema = z
  .object({
    source: MusicSourceKindSchema,
    songId: z.string().trim().min(1),
    title: z.string().trim().min(1),
    artist: z.string().default(''),
    album: z.string().default(''),
    durationMs: z.number().int().min(0).default(0),
    coverUrl: z.string().default(''),
  })
  .strict()
const AddPlaylistItemRpcInputSchema = z
  .object({
    playlistId: z.string().min(1),
    query: z.string().trim().min(1).optional(),
    track: TrackRpcInputSchema.optional(),
    source: MusicSourceKindSchema.optional(),
  })
  .strict()
  .refine((value) => value.query !== undefined || value.track !== undefined, {
    message: PLAYLIST_ITEM_INPUT_REQUIRED_ERROR,
  })
const RemovePlaylistItemRpcInputSchema = z
  .object({
    playlistId: z.string().min(1),
    itemId: z.string().min(1),
  })
  .strict()
const ReorderPlaylistItemsRpcInputSchema = z
  .object({
    playlistId: z.string().min(1),
    orderedItemIds: z.array(z.string().min(1)),
  })
  .strict()

const TrackOutputSchema = z
  .object({
    source: MusicSourceKindSchema,
    songId: z.string(),
    title: z.string(),
    artist: z.string(),
    album: z.string(),
    durationMs: z.number().int().min(0),
    coverUrl: z.string(),
  })
  .strict()

const QueueItemOutputSchema = TrackOutputSchema.extend({
  id: z.string(),
  position: z.number().int(),
  userId: z.string(),
  viewerNo: z.number().int().nullable(),
  userName: z.string(),
  isIdle: z.boolean(),
  priority: z.number().int(),
  requestedAt: z.number().int(),
  state: z.enum([JukeboxQueueItemState.PENDING, JukeboxQueueItemState.PLAYING]),
}).strict()

const SnapshotOutputSchema = z
  .object({
    current: QueueItemOutputSchema.nullable(),
    queue: z.array(QueueItemOutputSchema),
    paused: z.boolean(),
  })
  .strict()

const BlockRuleOutputSchema = z
  .object({
    id: z.string(),
    source: z.string(),
    songId: z.string(),
    pattern: z.string(),
    target: BlockTargetSchema,
    matchMode: BlockMatchModeSchema,
    enabled: z.boolean(),
    reason: z.string(),
    createdBy: z.string(),
    createdAt: z.number().int(),
  })
  .strict()

const PlaylistRecordOutputSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    kind: PlaylistKindSchema,
    enabled: z.boolean(),
    loopMode: PlaylistLoopModeSchema,
    sortOrder: z.number().int(),
    itemCount: z.number().int().min(0),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
  })
  .strict()

const PlaylistItemRecordOutputSchema = TrackOutputSchema.extend({
  id: z.string(),
  playlistId: z.string(),
  position: z.number().int(),
  addedAt: z.number().int(),
}).strict()

const MaskedSourceConfigOutputSchema = z
  .object({
    endpoints: z
      .object({
        netease: z.string(),
        qqmusic: z.string(),
        bilibili: z.string(),
        kugou: z.string(),
        kuwo: z.string(),
      })
      .strict(),
    secrets: z
      .object({
        netease: z.string().nullable(),
        qqmusic: z.string().nullable(),
        bilibili: z.string().nullable(),
        kugou: z.string().nullable(),
        kuwo: z.string().nullable(),
      })
      .strict(),
  })
  .strict()

const OkOutputSchema = z.object({ ok: z.literal(true) }).strict()
const DeletedOutputSchema = z.object({ isDeleted: z.boolean() }).strict()

function createItemsOutputSchema<T extends z.ZodType>(itemSchema: T) {
  return z.object({ items: z.array(itemSchema) }).strict()
}

const TrackListOutputSchema = createItemsOutputSchema(TrackOutputSchema)
const BlockRuleListOutputSchema = createItemsOutputSchema(BlockRuleOutputSchema)
const PlaylistListOutputSchema = createItemsOutputSchema(PlaylistRecordOutputSchema)
const PlaylistItemListOutputSchema = createItemsOutputSchema(PlaylistItemRecordOutputSchema)

interface ScopedEventBusSeam {
  on(event: string, listener: (payload: unknown) => void): Disposable
}

/**
 * Optional runtime overrides accepted by {@link JukeboxService} and {@link createJukeboxPlugin}
 * for deterministic tests and custom workspace paths.
 */
export interface JukeboxServiceRuntimeOptions {
  readonly rootDir?: string
  readonly fetchFn?: JukeboxFetchFn
  readonly dnsLookup?: JukeboxDnsLookupFn
  readonly adapters?: Partial<Record<MusicSourceKind, MusicSourceAdapter>>
  readonly requestTimeoutMs?: number
  readonly now?: () => number
  readonly randomFn?: () => number
  readonly resolveSecret?: (key: string) => string | undefined
  readonly configEntryId?: string
  readonly sourceConfigFile?: string
}

function isAudioEndedEvent(payload: unknown): payload is AudioEndedEventLike {
  return (
    isPlainRecord(payload) &&
    (payload.channel === 'music' || payload.channel === 'voice') &&
    typeof payload.url === 'string' &&
    (payload.reason === 'completed' || payload.reason === 'stopped' || payload.reason === 'error')
  )
}

function isAudioProgressEvent(payload: unknown): payload is AudioProgressEventLike {
  return (
    isPlainRecord(payload) &&
    (payload.channel === 'music' || payload.channel === 'voice') &&
    typeof payload.positionMs === 'number' &&
    typeof payload.durationMs === 'number'
  )
}

function isAudioExecutorStateEvent(payload: unknown): payload is AudioExecutorStateEventLike {
  return (
    isPlainRecord(payload) &&
    (payload.state === 'stopped' ||
      payload.state === 'starting' ||
      payload.state === 'online' ||
      payload.state === 'reconnecting' ||
      payload.state === 'error')
  )
}

function isBililiveSuperchatEvent(payload: unknown): payload is BililiveSuperchatEventLike {
  return (
    isPlainRecord(payload) &&
    typeof payload.message === 'string' &&
    typeof payload.priceFen === 'number' &&
    isPlainRecord(payload.viewer) &&
    typeof payload.viewer.userId === 'string' &&
    typeof payload.viewer.name === 'string'
  )
}

interface BililiveGiftEventLike {
  readonly paid: boolean
  readonly priceFen: number
  readonly viewer: {
    readonly userId: string
    readonly guardLevel: number
  }
}

function isBililiveGiftEvent(payload: unknown): payload is BililiveGiftEventLike {
  return (
    isPlainRecord(payload) &&
    typeof payload.paid === 'boolean' &&
    typeof payload.priceFen === 'number' &&
    isPlainRecord(payload.viewer) &&
    typeof payload.viewer.userId === 'string' &&
    typeof payload.viewer.guardLevel === 'number'
  )
}

function isBililiveLiveSessionEvent(payload: unknown): payload is BililiveLiveSessionEventLike {
  return (
    isPlainRecord(payload) &&
    typeof payload.roomId === 'string' &&
    typeof payload.sessionId === 'string'
  )
}

function extractSuperchatSongQuery(message: string): string | null {
  const match = SUPERCHAT_REQUEST_PATTERN.exec(message.trim())
  const query = match?.[1]?.trim() ?? ''
  return query.length > 0 ? query : null
}

/**
 * Resolve an online music source's configured Cookie value.
 *
 * Accepts either a Core-resolved credential value (pre-expanded from `${secret:...}` /
 * `${env:...}` by `@elysia-ai/kernel` `ConfigService` after `.meta({ secret: true })` and
 * `strictSecrets` checks) or a deferred `${secret:<key>}` / `${env:<VAR>}` reference string.
 * Always rejects masked placeholders (`***`, `[REDACTED]`, etc.) before outbound transmission.
 *
 * @param configured - Configured secret value or `${secret:...}` / `${env:...}` reference.
 * @param source - Online music source identifier.
 * @param resolveSecret - Secret lookup callback backed by `ctx.config.getSecret`.
 * @returns Resolved Cookie string ready for outbound headers, or `undefined` if unconfigured.
 * @throws {ElysiaError} With `RUNTIME_JUKEBOX_SECRET_LEAK_BLOCKED` on masked placeholders.
 */
export function resolveConfiguredSourceCookie(
  configured: string | undefined,
  source: OnlineMusicSourceKind,
  resolveSecret: (key: string) => string | undefined,
): string | undefined {
  if (configured === undefined) return undefined
  const trimmed = configured.trim()
  if (trimmed.length === 0) return undefined

  const parsedRef = parseExactSecretReference(trimmed)
  if (parsedRef !== undefined) {
    const resolved =
      parsedRef.source === 'env' ? process.env[parsedRef.key] : resolveSecret(parsedRef.key)
    return assertUsableOutboundCredential(resolved, source)
  }

  return assertUsableOutboundCredential(trimmed, source)
}

function buildInitialSourceEndpoints(
  config: JukeboxPluginConfig,
): Record<OnlineMusicSourceKind, string> {
  const endpoints: Record<OnlineMusicSourceKind, string> = {
    [MusicSourceKind.NETEASE]: DEFAULT_SOURCE_ENDPOINTS[MusicSourceKind.NETEASE],
    [MusicSourceKind.QQMUSIC]: DEFAULT_SOURCE_ENDPOINTS[MusicSourceKind.QQMUSIC],
    [MusicSourceKind.BILIBILI]: DEFAULT_SOURCE_ENDPOINTS[MusicSourceKind.BILIBILI],
    [MusicSourceKind.KUGOU]: DEFAULT_SOURCE_ENDPOINTS[MusicSourceKind.KUGOU],
    [MusicSourceKind.KUWO]: DEFAULT_SOURCE_ENDPOINTS[MusicSourceKind.KUWO],
  }
  for (const source of ONLINE_SOURCES) {
    const override = config.sourceEndpoints[source]
    if (override !== undefined && override.trim().length > 0) {
      const checked = assertSafeSecretUpdate({
        source,
        currentEndpoint: endpoints[source],
        nextEndpoint: override,
      })
      endpoints[source] = checked.endpoint
    }
  }
  return endpoints
}

function buildInitialSourceSecrets(
  config: JukeboxPluginConfig,
): Record<OnlineMusicSourceKind, string | undefined> {
  const rawSecrets: Record<OnlineMusicSourceKind, string | undefined> = {
    [MusicSourceKind.NETEASE]: config.sourceSecrets.neteaseCookie,
    [MusicSourceKind.QQMUSIC]: config.sourceSecrets.qqmusicCookie,
    [MusicSourceKind.BILIBILI]: config.sourceSecrets.bilibiliCookie,
    [MusicSourceKind.KUGOU]: config.sourceSecrets.kugouCookie,
    [MusicSourceKind.KUWO]: config.sourceSecrets.kuwoCookie,
  }
  const validated: Record<OnlineMusicSourceKind, string | undefined> = {
    [MusicSourceKind.NETEASE]: undefined,
    [MusicSourceKind.QQMUSIC]: undefined,
    [MusicSourceKind.BILIBILI]: undefined,
    [MusicSourceKind.KUGOU]: undefined,
    [MusicSourceKind.KUWO]: undefined,
  }
  for (const source of ONLINE_SOURCES) {
    const raw = rawSecrets[source]?.trim()
    if (raw !== undefined && raw.length > 0) {
      // Trust Core's .meta({ secret: true }) + strictSecrets on startup; block masked placeholders.
      validated[source] = assertUsableOutboundCredential(raw, source)
    }
  }
  return validated
}

function isWebuiJukeboxSeam(value: unknown): value is WebuiJukeboxSeam {
  return (
    value !== null &&
    typeof value === 'object' &&
    (typeof (value as WebuiJukeboxSeam).registerRpc === 'function' ||
      typeof (value as WebuiJukeboxSeam).registerExplorerTable === 'function')
  )
}

function isEnoentError(error: unknown): boolean {
  return isPlainRecord(error) && error.code === 'ENOENT'
}

/**
 * Authoritative L6 multi-source jukebox service mounted on `ctx.jukebox`.
 *
 * Strong dependencies are strictly `['audio', 'commands', 'permissions', 'identity', 'db']`.
 * Optional `bililive` and `webui` integrations are soft-probed via structural seams.
 */
export class JukeboxService extends Service implements JukeboxServiceApi {
  /** Authoritative Cordis service key mounted at `ctx.jukebox`. */
  static readonly provide = JUKEBOX_SERVICE_KEY
  /** Strong peer services required before `JukeboxService` starts. */
  static readonly inject = [
    AUDIO_SERVICE_KEY,
    COMMANDS_SERVICE_KEY,
    PERMISSIONS_SERVICE_KEY,
    IDENTITY_SERVICE_KEY,
    DB_SERVICE_KEY,
  ] as const
  /** Synchronous Zod v4 configuration schema. */
  static readonly Config = JukeboxPluginConfig

  // Cordis wraps Service instances in a caller-tracking Proxy; TS `private` fields stay Proxy-safe.
  private readonly serviceCtx: Context
  private readonly config: JukeboxPluginConfig
  private readonly runtimeOptions: JukeboxServiceRuntimeOptions
  private readonly rootDir: string
  private readonly adapters: Readonly<Record<MusicSourceKind, MusicSourceAdapter>>
  private readonly sourceEndpoints: Record<OnlineMusicSourceKind, string>
  private readonly sourceSecrets: Record<OnlineMusicSourceKind, string | undefined>
  private readonly nowPlayingWriter: NowPlayingWriter
  private readonly sourceConfigFilePath: string
  private readonly sourceConfigMutex = new AsyncSerialMutex()
  private readonly liveSessionByRoom = new Map<string, string>()

  private blacklistStore: JukeboxBlacklistStore | null = null
  private playlistStore: JukeboxPlaylistStore | null = null
  private queueEngine: JukeboxQueueEngine | null = null
  private boundWebui: WebuiJukeboxSeam | null = null
  private detachFromWebui: Disposable | null = null

  /**
   * Construct a new {@link JukeboxService} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Owning service context with required services injected.
   * @param rawConfig - Plugin configuration validated via {@link JukeboxPluginConfig}.
   * @param runtimeOptions - Optional workspace path, network, adapter, and clock overrides.
   */
  constructor(
    ctx: Context,
    rawConfig?: JukeboxPluginConfigInput,
    runtimeOptions?: JukeboxServiceRuntimeOptions,
  ) {
    super(ctx, JukeboxService.provide)
    this.serviceCtx = ctx
    this.config = JukeboxPluginConfig.parse(rawConfig ?? {})
    this.runtimeOptions = runtimeOptions ?? {}
    this.rootDir = this.runtimeOptions.rootDir ?? process.cwd()
    this.adapters = Object.freeze({
      ...createDefaultMusicSourceAdapters(),
      ...this.runtimeOptions.adapters,
    })
    this.sourceEndpoints = buildInitialSourceEndpoints(this.config)
    this.sourceSecrets = buildInitialSourceSecrets(this.config)
    this.nowPlayingWriter = new NowPlayingWriter(
      this.config.nowPlayingFile,
      this.rootDir,
      this.runtimeOptions.now,
    )
    this.sourceConfigFilePath =
      this.runtimeOptions.sourceConfigFile !== undefined
        ? path.resolve(this.rootDir, this.runtimeOptions.sourceConfigFile)
        : path.join(path.dirname(this.nowPlayingWriter.filePath), SOURCE_CONFIG_FILENAME)
  }

  /**
   * Run `plugin:jukebox` migrations, load persisted source overrides, recover persisted queue
   * state, register cross-platform commands and optional WebUI RPCs, and attach exact listeners.
   */
  async [Service.init](): Promise<void> {
    await this.serviceCtx.effect(async () => {
      const db = this.requireDb()
      await db.registerPluginMigrations(JUKEBOX_PLUGIN_SHORT_NAME, JUKEBOX_MIGRATIONS)
      await this.loadPersistedStandaloneSourceConfig()

      const blacklistStore = new JukeboxBlacklistStore(db, this.runtimeOptions.now)
      const playlistStore = new JukeboxPlaylistStore(db, this.runtimeOptions.now, {
        maxPlaylists: this.config.maxPlaylists,
        maxPlaylistItems: this.config.maxPlaylistItems,
      })
      const queueEngine = this.createQueueEngine(db, blacklistStore)
      this.blacklistStore = blacklistStore
      this.playlistStore = playlistStore
      this.queueEngine = queueEngine

      const disposers: Disposable[] = [
        ...this.attachExactEventListeners(queueEngine),
        registerJukeboxCommands({
          ctx: this.serviceCtx,
          jukebox: this,
          commands: this.serviceCtx.get(COMMANDS_SERVICE_KEY) as CommandService,
          permissions: this.serviceCtx.get(PERMISSIONS_SERVICE_KEY) as PermissionService,
          identity: this.serviceCtx.get(IDENTITY_SERVICE_KEY) as IdentityService,
        }),
        this.attachWebuiLifecycleListener(),
      ]
      this.syncWebuiBindings()

      await queueEngine.recoverOnStartup()
      this.serviceCtx
        .logger(JUKEBOX_LOGGER_SCOPE)
        .info(
          { defaultSource: this.config.defaultSource, enabledSources: this.config.enabledSources },
          'jukebox service initialized',
        )

      return async () => {
        this.unbindWebui()
        for (const dispose of disposers.reverse()) {
          dispose()
        }
        await queueEngine.drainAndDispose()
        await this.sourceConfigMutex.runExclusive(async () => {})
        this.queueEngine = null
        this.playlistStore = null
        this.blacklistStore = null
        this.liveSessionByRoom.clear()
      }
    }, JUKEBOX_LIFECYCLE_EFFECT_LABEL)
  }

  /** @inheritdoc */
  async search(
    query: string,
    source?: MusicSourceKind,
    limit: number = DEFAULT_SEARCH_LIMIT,
  ): Promise<readonly JukeboxTrack[]> {
    const trimmed = query.trim()
    if (trimmed.length === 0) return []
    const clampedLimit = Math.min(Math.max(1, Math.trunc(limit)), MAX_SEARCH_LIMIT)
    const targetSources = this.resolveSearchSources(source)
    const sourceCtx = this.buildSourceContext()
    const results: JukeboxTrack[] = []

    for (const sourceKind of targetSources) {
      if (results.length >= clampedLimit) break
      const remaining = clampedLimit - results.length
      const items = await this.adapters[sourceKind].search(trimmed, remaining, sourceCtx)
      results.push(...items)
    }
    return Object.freeze(results.slice(0, clampedLimit))
  }

  /** @inheritdoc */
  async enqueue(params: JukeboxEnqueueParams): Promise<JukeboxQueueItem> {
    return this.requireQueueEngine().enqueue(params)
  }

  /** @inheritdoc */
  async skip(reason?: string): Promise<void> {
    await this.requireQueueEngine().skip(reason)
  }

  /** @inheritdoc */
  async voteSkip(userId: string): Promise<JukeboxVoteSkipResult> {
    return this.requireQueueEngine().voteSkip(userId)
  }

  /** @inheritdoc */
  async playNow(queueItemId: string): Promise<void> {
    await this.requireQueueEngine().playNow(queueItemId)
  }

  /** @inheritdoc */
  async pinToTop(queueItemId: string): Promise<boolean> {
    return this.requireQueueEngine().pinToTop(queueItemId)
  }

  /** @inheritdoc */
  async remove(queueItemId: string): Promise<boolean> {
    return this.requireQueueEngine().remove(queueItemId)
  }

  /** @inheritdoc */
  async cancelOwnLatest(userId: string): Promise<JukeboxQueueItem | null> {
    return this.requireQueueEngine().cancelOwnLatest(userId)
  }

  /** @inheritdoc */
  async reorder(orderedIds: readonly string[]): Promise<void> {
    await this.requireQueueEngine().reorder(orderedIds)
  }

  /** @inheritdoc */
  async clearQueue(): Promise<void> {
    await this.requireQueueEngine().clearQueue()
  }

  /** @inheritdoc */
  async pause(): Promise<void> {
    await this.requireQueueEngine().pause()
  }

  /** @inheritdoc */
  async resume(): Promise<void> {
    await this.requireQueueEngine().resume()
  }

  /** @inheritdoc */
  async addBlockRule(input: JukeboxAddBlockInput): Promise<JukeboxBlockRule> {
    const rule = await this.requireBlacklistStore().addRule(input)
    await this.requireQueueEngine().purgeItemsMatchingRule(rule)
    return rule
  }

  /** @inheritdoc */
  async removeBlockRule(ruleId: string): Promise<boolean> {
    return this.requireBlacklistStore().removeRule(ruleId)
  }

  /** @inheritdoc */
  async listBlockRules(): Promise<readonly JukeboxBlockRule[]> {
    return this.requireBlacklistStore().listAllRules()
  }

  /** @inheritdoc */
  async listPlaylists(): Promise<readonly JukeboxPlaylistRecord[]> {
    return this.requirePlaylistStore().listPlaylists()
  }

  /** @inheritdoc */
  async listPlaylistItems(playlistId: string): Promise<readonly JukeboxPlaylistItemRecord[]> {
    return this.requirePlaylistStore().listPlaylistItems(playlistId)
  }

  /** @inheritdoc */
  async createPlaylist(input: JukeboxCreatePlaylistInput): Promise<JukeboxPlaylistRecord> {
    const created = await this.requirePlaylistStore().createPlaylist(input)
    this.queueEngine?.invalidateIdleRotation()
    return created
  }

  /** @inheritdoc */
  async updatePlaylist(
    playlistId: string,
    patch: JukeboxUpdatePlaylistInput,
  ): Promise<JukeboxPlaylistRecord> {
    const updated = await this.requirePlaylistStore().updatePlaylist(playlistId, patch)
    this.queueEngine?.invalidateIdleRotation()
    if (
      updated.kind === JukeboxPlaylistKind.IDLE &&
      updated.enabled &&
      patch.enabled === true &&
      this.queueEngine !== null
    ) {
      await this.queueEngine.tryStartIdleIfIdle()
    }
    return updated
  }

  /** @inheritdoc */
  async deletePlaylist(playlistId: string): Promise<boolean> {
    const deleted = await this.requirePlaylistStore().deletePlaylist(playlistId)
    if (deleted) {
      this.queueEngine?.invalidateIdleRotation()
    }
    return deleted
  }

  /** @inheritdoc */
  async addPlaylistItem(
    playlistId: string,
    trackOrQuery: JukeboxTrack | string,
    source?: MusicSourceKind,
  ): Promise<JukeboxPlaylistItemRecord> {
    const track =
      typeof trackOrQuery === 'string'
        ? await this.requireQueueEngine().resolveTrack(trackOrQuery, source)
        : trackOrQuery
    const added = await this.requirePlaylistStore().addPlaylistItem(playlistId, track)
    this.queueEngine?.invalidateIdleRotation()
    return added
  }

  /** @inheritdoc */
  async removePlaylistItem(playlistId: string, itemId: string): Promise<boolean> {
    const removed = await this.requirePlaylistStore().removePlaylistItem(playlistId, itemId)
    if (removed) {
      this.queueEngine?.invalidateIdleRotation()
    }
    return removed
  }

  /** @inheritdoc */
  async reorderPlaylistItems(
    playlistId: string,
    orderedItemIds: readonly string[],
  ): Promise<readonly JukeboxPlaylistItemRecord[]> {
    const reordered = await this.requirePlaylistStore().reorderPlaylistItems(
      playlistId,
      orderedItemIds,
    )
    this.queueEngine?.invalidateIdleRotation()
    return reordered
  }

  /** @inheritdoc */
  getMaskedSourceConfig(): JukeboxMaskedSourceConfig {
    const secrets = {
      [MusicSourceKind.NETEASE]:
        this.sourceSecrets[MusicSourceKind.NETEASE] !== undefined ? MASKED_SECRET_VALUE : null,
      [MusicSourceKind.QQMUSIC]:
        this.sourceSecrets[MusicSourceKind.QQMUSIC] !== undefined ? MASKED_SECRET_VALUE : null,
      [MusicSourceKind.BILIBILI]:
        this.sourceSecrets[MusicSourceKind.BILIBILI] !== undefined ? MASKED_SECRET_VALUE : null,
      [MusicSourceKind.KUGOU]:
        this.sourceSecrets[MusicSourceKind.KUGOU] !== undefined ? MASKED_SECRET_VALUE : null,
      [MusicSourceKind.KUWO]:
        this.sourceSecrets[MusicSourceKind.KUWO] !== undefined ? MASKED_SECRET_VALUE : null,
    }
    return Object.freeze({
      endpoints: Object.freeze({ ...this.sourceEndpoints }),
      secrets: Object.freeze(secrets),
    })
  }

  /** @inheritdoc */
  async updateSourceConfig(update: JukeboxSourceConfigUpdate): Promise<JukeboxMaskedSourceConfig> {
    return this.sourceConfigMutex.runExclusive(async () => {
      const validated = assertSafeSecretUpdate({
        source: update.source,
        currentEndpoint: this.sourceEndpoints[update.source],
        nextEndpoint: update.endpoint,
        currentSecretRef: this.sourceSecrets[update.source],
        submittedSecretRef: update.cookieSecretRef,
      })

      const nextEndpoints: Record<OnlineMusicSourceKind, string> = {
        ...this.sourceEndpoints,
        [update.source]: validated.endpoint,
      }
      const nextSecrets: Record<OnlineMusicSourceKind, string | undefined> = {
        ...this.sourceSecrets,
        [update.source]: validated.secretRef,
      }

      const isSecretModified =
        update.cookieSecretRef !== undefined &&
        !isMaskedSecretPlaceholder(update.cookieSecretRef.trim())
      await this.persistSourceConfigUpdate(
        update.source,
        validated,
        isSecretModified,
        nextEndpoints,
        nextSecrets,
      )
      this.sourceEndpoints[update.source] = validated.endpoint
      this.sourceSecrets[update.source] = validated.secretRef
      return this.getMaskedSourceConfig()
    })
  }

  /** @inheritdoc */
  getSnapshot(): JukeboxSnapshot {
    if (this.queueEngine === null) {
      return Object.freeze({ current: null, queue: Object.freeze([]), paused: false })
    }
    return this.queueEngine.getSnapshot()
  }

  private findManagedConfigEntryIndex(configService: ConfigService): number {
    const entries = configService.getSnapshot().data.entries
    if (this.runtimeOptions.configEntryId !== undefined) {
      return entries.findIndex((entry) => entry.id === this.runtimeOptions.configEntryId)
    }
    return entries.findIndex(
      (entry) =>
        entry.plugin === JUKEBOX_PACKAGE_NAME ||
        entry.plugin.endsWith(`/${JUKEBOX_LOGGER_SCOPE}`) ||
        entry.plugin.endsWith(`\\${JUKEBOX_LOGGER_SCOPE}`),
    )
  }

  private async persistSourceConfigUpdate(
    source: OnlineMusicSourceKind,
    validated: { readonly endpoint: string; readonly secretRef: string | undefined },
    isSecretModified: boolean,
    nextEndpoints: Readonly<Record<OnlineMusicSourceKind, string>>,
    nextSecrets: Readonly<Record<OnlineMusicSourceKind, string | undefined>>,
  ): Promise<void> {
    const configService = this.serviceCtx.get(CONFIG_SERVICE_KEY, true) as ConfigService | undefined
    const entryIndex =
      configService !== undefined ? this.findManagedConfigEntryIndex(configService) : -1

    if (configService !== undefined && entryIndex >= 0) {
      const snapshot = configService.getSnapshot()
      const edits: JsoncPatchOp[] = [
        {
          path: ['entries', entryIndex, 'config', 'sourceEndpoints', source],
          value: validated.endpoint,
        },
      ]
      if (isSecretModified) {
        edits.push({
          path: [
            'entries',
            entryIndex,
            'config',
            'sourceSecrets',
            SECRET_CONFIG_KEY_BY_SOURCE[source],
          ],
          value: validated.secretRef,
        })
      }
      await configService.patch({
        expectedRev: snapshot.rev,
        actor: JUKEBOX_CONFIG_PATCH_ACTOR,
        summary: `Update jukebox source config for ${source}`,
        edits,
      })
      return
    }

    const persistedSecrets: Partial<Record<OnlineMusicSourceKind, string | null>> = {}
    for (const kind of ONLINE_SOURCES) {
      const secretRef = nextSecrets[kind]
      if (secretRef === undefined) {
        persistedSecrets[kind] = null
      } else if (parseExactSecretReference(secretRef) !== undefined) {
        persistedSecrets[kind] = assertSecretReferenceOnly(secretRef, `sourceSecrets.${kind}`)
      } else {
        // Never write a Core-expanded runtime secret back to standalone JSON in plaintext.
        persistedSecrets[kind] = null
      }
    }
    const payload = `${JSON.stringify(
      {
        endpoints: nextEndpoints,
        secrets: persistedSecrets,
      },
      null,
      JSON_INDENT_SPACES,
    )}\n`
    await atomicWriteFile(this.sourceConfigFilePath, payload)
  }

  private async loadPersistedStandaloneSourceConfig(): Promise<void> {
    const configService = this.serviceCtx.get(CONFIG_SERVICE_KEY, true) as ConfigService | undefined
    if (configService !== undefined && this.findManagedConfigEntryIndex(configService) >= 0) {
      return
    }

    let rawText: string
    try {
      rawText = await readFile(this.sourceConfigFilePath, 'utf8')
    } catch (error: unknown) {
      if (isEnoentError(error)) return
      this.serviceCtx
        .logger(JUKEBOX_LOGGER_SCOPE)
        .warn(
          { error: formatJukeboxErrorMessage(error) },
          'failed to read persisted jukebox source config',
        )
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawText) as unknown
    } catch (error: unknown) {
      this.serviceCtx
        .logger(JUKEBOX_LOGGER_SCOPE)
        .warn(
          { error: formatJukeboxErrorMessage(error) },
          'ignored malformed persisted jukebox source config',
        )
      return
    }

    if (!isPlainRecord(parsed)) return
    const endpointsRecord = isPlainRecord(parsed.endpoints) ? parsed.endpoints : {}
    const secretsRecord = isPlainRecord(parsed.secrets) ? parsed.secrets : {}

    for (const source of ONLINE_SOURCES) {
      const rawEndpoint = endpointsRecord[source]
      const rawSecret = secretsRecord[source]
      if (typeof rawEndpoint === 'string' && rawEndpoint.trim().length > 0) {
        const checked = assertSafeSecretUpdate({
          source,
          currentEndpoint: this.sourceEndpoints[source],
          nextEndpoint: rawEndpoint,
        })
        this.sourceEndpoints[source] = checked.endpoint
      }
      if (rawSecret === null) {
        this.sourceSecrets[source] = undefined
      } else if (typeof rawSecret === 'string' && rawSecret.trim().length > 0) {
        this.sourceSecrets[source] = assertSecretReferenceOnly(rawSecret, `sourceSecrets.${source}`)
      }
    }
  }

  private createQueueEngine(
    db: DatabaseService,
    blacklistStore: JukeboxBlacklistStore,
  ): JukeboxQueueEngine {
    const audio = this.serviceCtx.get(AUDIO_SERVICE_KEY) as AudioServiceSeam
    return new JukeboxQueueEngine({
      config: this.config,
      db,
      audio,
      blacklistStore,
      nowPlayingWriter: this.nowPlayingWriter,
      adapters: this.adapters,
      getSourceContext: () => this.buildSourceContext(),
      getActiveLiveSessionId: () => this.resolveActiveLiveSessionId(),
      onQueueChanged: (snapshot) => {
        this.serviceCtx.emit(JUKEBOX_EVENT_QUEUE_CHANGED, snapshot)
      },
      onTrackStarted: (item) => {
        this.serviceCtx.emit(JUKEBOX_EVENT_TRACK_STARTED, item)
      },
      onWarning: (message, details) => {
        this.serviceCtx.logger(JUKEBOX_LOGGER_SCOPE).warn(details ?? {}, message)
      },
      now: this.runtimeOptions.now,
      randomFn: this.runtimeOptions.randomFn,
    })
  }

  private attachExactEventListeners(queueEngine: JukeboxQueueEngine): readonly Disposable[] {
    const eventBus = this.serviceCtx as unknown as ScopedEventBusSeam
    return [
      ...this.attachAudioEventListeners(eventBus, queueEngine),
      ...this.attachBililiveEventListeners(eventBus, queueEngine),
    ]
  }

  private attachAudioEventListeners(
    eventBus: ScopedEventBusSeam,
    queueEngine: JukeboxQueueEngine,
  ): readonly Disposable[] {
    return [
      eventBus.on(AUDIO_EVENT_ENDED, (payload) => {
        if (!isAudioEndedEvent(payload)) return
        void queueEngine.handleAudioEnded(payload).catch((error: unknown) => {
          this.logEventHandlerError(AUDIO_EVENT_ENDED, error)
        })
      }),
      eventBus.on(AUDIO_EVENT_PROGRESS, (payload) => {
        if (isAudioProgressEvent(payload)) queueEngine.handleAudioProgress(payload)
      }),
      eventBus.on(AUDIO_EVENT_EXECUTOR_STATE, (payload) => {
        if (!isAudioExecutorStateEvent(payload)) return
        void queueEngine.handleExecutorStateChange(payload).catch((error: unknown) => {
          this.logEventHandlerError(AUDIO_EVENT_EXECUTOR_STATE, error)
        })
      }),
    ]
  }

  private attachBililiveEventListeners(
    eventBus: ScopedEventBusSeam,
    queueEngine: JukeboxQueueEngine,
  ): readonly Disposable[] {
    return [
      eventBus.on(BILILIVE_EVENT_LIVE_START, (payload) => {
        if (isBililiveLiveSessionEvent(payload)) {
          this.liveSessionByRoom.set(payload.roomId, payload.sessionId)
        }
      }),
      eventBus.on(BILILIVE_EVENT_LIVE_END, (payload) => {
        if (isBililiveLiveSessionEvent(payload)) {
          this.liveSessionByRoom.delete(payload.roomId)
        }
      }),
      eventBus.on(BILILIVE_EVENT_SUPERCHAT, (payload) => {
        if (!isBililiveSuperchatEvent(payload)) return
        void this.processBililiveSuperchat(payload).catch((error: unknown) => {
          this.logEventHandlerError(BILILIVE_EVENT_SUPERCHAT, error)
        })
      }),
      eventBus.on(BILILIVE_EVENT_GIFT, (payload) => {
        if (!isBililiveGiftEvent(payload) || !payload.paid) return
        void queueEngine
          .promoteUserPendingByPayment(
            payload.viewer.userId,
            payload.priceFen,
            payload.viewer.guardLevel,
          )
          .catch((error: unknown) => {
            this.logEventHandlerError(BILILIVE_EVENT_GIFT, error)
          })
      }),
    ]
  }

  private logEventHandlerError(eventName: string, error: unknown): void {
    this.serviceCtx
      .logger(JUKEBOX_LOGGER_SCOPE)
      .warn({ eventName, error: formatJukeboxErrorMessage(error) }, 'jukebox event handler failed')
  }

  private async processBililiveSuperchat(event: BililiveSuperchatEventLike): Promise<void> {
    if (event.priceFen < this.config.paidCutInMinFen) return
    const query = extractSuperchatSongQuery(event.message)
    if (query === null) return

    await this.enqueue({
      queryOrTrack: query,
      userId: event.viewer.userId,
      userName: event.viewer.name,
      viewerNo: event.viewer.viewerNo,
      guardLevel: event.viewer.guardLevel,
      priceFen: event.priceFen,
    })
  }

  private resolveActiveLiveSessionId(): string | null {
    const bililive = this.serviceCtx.get(BILILIVE_SERVICE_KEY, true) as
      | BililiveServiceSeam
      | undefined
    if (typeof bililive?.getRooms === 'function') {
      for (const room of bililive.getRooms()) {
        if (room.activeSessionId !== null) return room.activeSessionId
      }
    }
    const tracked = this.liveSessionByRoom.values().next().value
    return typeof tracked === 'string' ? tracked : null
  }

  private resolveSourceCookie(source: OnlineMusicSourceKind): string | undefined {
    return resolveConfiguredSourceCookie(this.sourceSecrets[source], source, (key) => {
      return (
        this.runtimeOptions.resolveSecret?.(key) ??
        (this.serviceCtx.get(CONFIG_SERVICE_KEY, true) as ConfigService | undefined)?.getSecret(key)
      )
    })
  }

  private buildSourceContext(): MusicSourceContext {
    return {
      rootDir: this.rootDir,
      localMusicDir: this.config.localMusicDir,
      endpoints: Object.freeze({ ...this.sourceEndpoints }),
      fetchFn: this.runtimeOptions.fetchFn,
      dnsLookup: this.runtimeOptions.dnsLookup ?? defaultJukeboxDnsLookup,
      resolveCookie: (source) => this.resolveSourceCookie(source),
      requestTimeoutMs: this.runtimeOptions.requestTimeoutMs ?? DEFAULT_SOURCE_REQUEST_TIMEOUT_MS,
    }
  }

  private resolveSearchSources(explicitSource?: MusicSourceKind): readonly MusicSourceKind[] {
    if (explicitSource !== undefined) {
      if (!this.config.enabledSources.includes(explicitSource)) {
        throw createJukeboxError({
          code: JukeboxErrorCode.SOURCE_DISABLED,
          message: `Music source "${explicitSource}" is not enabled`,
          details: { source: explicitSource },
        })
      }
      return [explicitSource]
    }
    return this.config.enabledSources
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
    const candidate = this.serviceCtx.get(WEBUI_SERVICE_KEY, true)
    const webui = isWebuiJukeboxSeam(candidate) ? candidate : null
    if (webui === this.boundWebui) return
    this.unbindWebui()
    if (webui === null) return

    const disposables: Disposable[] = []
    if (typeof webui.registerRpc === 'function') {
      const registerRpc = webui.registerRpc.bind(webui)
      disposables.push(
        ...this.registerWebuiReadRpcs(registerRpc),
        ...this.registerWebuiPlaybackRpcs(registerRpc),
        ...this.registerWebuiQueueMutationRpcs(registerRpc),
        ...this.registerWebuiPlaylistWriteRpcs(registerRpc),
        ...this.registerWebuiAdminWriteRpcs(registerRpc),
      )
    }
    if (typeof webui.registerExplorerTable === 'function') {
      for (const spec of JUKEBOX_EXPLORER_TABLES) {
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

  private registerWebuiReadRpcs(
    registerRpc: NonNullable<WebuiJukeboxSeam['registerRpc']>,
  ): readonly Disposable[] {
    return [
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'getSnapshot',
        summary: 'Read current jukebox playback and queue snapshot',
        access: WEBUI_ACCESS_OBSERVER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: EmptyRpcInputSchema,
        output: SnapshotOutputSchema,
        handler: () => {
          const snapshot = this.getSnapshot()
          return {
            current: snapshot.current,
            queue: [...snapshot.queue],
            paused: snapshot.paused,
          }
        },
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'search',
        summary: 'Search songs across enabled jukebox sources',
        access: WEBUI_ACCESS_OWNER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: SearchRpcInputSchema,
        output: TrackListOutputSchema,
        handler: async (input) => ({
          items: [...(await this.search(input.query, input.source, input.limit))],
        }),
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'listBlocks',
        summary: 'List all jukebox blacklist rules',
        access: WEBUI_ACCESS_OBSERVER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: EmptyRpcInputSchema,
        output: BlockRuleListOutputSchema,
        handler: async () => ({ items: [...(await this.listBlockRules())] }),
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'listPlaylists',
        summary: 'List all persisted jukebox playlists',
        access: WEBUI_ACCESS_OBSERVER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: EmptyRpcInputSchema,
        output: PlaylistListOutputSchema,
        handler: async () => ({ items: [...(await this.listPlaylists())] }),
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'listPlaylistItems',
        summary: 'List persisted track entries for a jukebox playlist',
        access: WEBUI_ACCESS_OBSERVER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: PlaylistIdRpcInputSchema,
        output: PlaylistItemListOutputSchema,
        handler: async (input) => ({
          items: [...(await this.listPlaylistItems(input.playlistId))],
        }),
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'getMaskedSourceConfig',
        summary: 'Read masked online music source endpoints and secret status',
        access: WEBUI_ACCESS_OBSERVER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: EmptyRpcInputSchema,
        output: MaskedSourceConfigOutputSchema,
        handler: () => this.getMaskedSourceConfig(),
      }),
    ]
  }

  private registerWebuiPlaybackRpcs(
    registerRpc: NonNullable<WebuiJukeboxSeam['registerRpc']>,
  ): readonly Disposable[] {
    return [
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'skip',
        summary: 'Skip the currently playing song',
        access: WEBUI_ACCESS_OWNER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: EmptyRpcInputSchema,
        output: OkOutputSchema,
        handler: async () => {
          await this.skip('webui')
          return { ok: true }
        },
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'playNow',
        summary: 'Play a pending queue item immediately',
        access: WEBUI_ACCESS_OWNER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: QueueIdRpcInputSchema,
        output: OkOutputSchema,
        handler: async (input) => {
          await this.playNow(input.id)
          return { ok: true }
        },
      }),
    ]
  }

  private registerWebuiQueueMutationRpcs(
    registerRpc: NonNullable<WebuiJukeboxSeam['registerRpc']>,
  ): readonly Disposable[] {
    return [
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'remove',
        summary: 'Remove a song from the jukebox queue',
        access: WEBUI_ACCESS_OWNER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: QueueIdRpcInputSchema,
        output: DeletedOutputSchema,
        handler: async (input) => ({ isDeleted: await this.remove(input.id) }),
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'reorder',
        summary: 'Reorder pending songs in the jukebox queue',
        access: WEBUI_ACCESS_OWNER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: ReorderRpcInputSchema,
        output: OkOutputSchema,
        handler: async (input) => {
          await this.reorder(input.orderedIds)
          return { ok: true }
        },
      }),
    ]
  }

  private registerWebuiPlaylistWriteRpcs(
    registerRpc: NonNullable<WebuiJukeboxSeam['registerRpc']>,
  ): readonly Disposable[] {
    return [
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'createPlaylist',
        summary: 'Create a new jukebox playlist',
        access: WEBUI_ACCESS_OWNER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: CreatePlaylistRpcInputSchema,
        output: PlaylistRecordOutputSchema,
        handler: (input) => this.createPlaylist(input),
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'updatePlaylist',
        summary: 'Update jukebox playlist metadata, loop mode, or enabled status',
        access: WEBUI_ACCESS_OWNER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: UpdatePlaylistRpcInputSchema,
        output: PlaylistRecordOutputSchema,
        handler: ({ playlistId, ...patch }) => this.updatePlaylist(playlistId, patch),
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'deletePlaylist',
        summary: 'Delete a jukebox playlist and its track entries',
        access: WEBUI_ACCESS_OWNER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: PlaylistIdRpcInputSchema,
        output: DeletedOutputSchema,
        handler: async (input) => ({ isDeleted: await this.deletePlaylist(input.playlistId) }),
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'addPlaylistItem',
        summary: 'Add a resolved song query or track object to a jukebox playlist',
        access: WEBUI_ACCESS_OWNER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: AddPlaylistItemRpcInputSchema,
        output: PlaylistItemRecordOutputSchema,
        handler: (input) => {
          const target = input.track ?? input.query
          if (target === undefined) {
            throw createJukeboxError({
              code: JukeboxErrorCode.INVALID_INPUT,
              message: 'Either query or track must be provided',
            })
          }
          return this.addPlaylistItem(input.playlistId, target, input.source)
        },
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'removePlaylistItem',
        summary: 'Remove a track entry from a jukebox playlist',
        access: WEBUI_ACCESS_OWNER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: RemovePlaylistItemRpcInputSchema,
        output: DeletedOutputSchema,
        handler: async (input) => ({
          isDeleted: await this.removePlaylistItem(input.playlistId, input.itemId),
        }),
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'reorderPlaylistItems',
        summary: 'Reorder track entries inside a jukebox playlist',
        access: WEBUI_ACCESS_OWNER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: ReorderPlaylistItemsRpcInputSchema,
        output: PlaylistItemListOutputSchema,
        handler: async (input) => ({
          items: [...(await this.reorderPlaylistItems(input.playlistId, input.orderedItemIds))],
        }),
      }),
    ]
  }

  private registerWebuiAdminWriteRpcs(
    registerRpc: NonNullable<WebuiJukeboxSeam['registerRpc']>,
  ): readonly Disposable[] {
    return [
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'addBlock',
        summary: 'Add a jukebox blacklist rule and purge matching queue items',
        access: WEBUI_ACCESS_OWNER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: AddBlockRpcInputSchema,
        output: BlockRuleOutputSchema,
        handler: (input) => this.addBlockRule(input),
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'removeBlock',
        summary: 'Delete a jukebox blacklist rule',
        access: WEBUI_ACCESS_OWNER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: RuleIdRpcInputSchema,
        output: DeletedOutputSchema,
        handler: async (input) => ({ isDeleted: await this.removeBlockRule(input.ruleId) }),
      }),
      registerRpc({
        namespace: WEBUI_RPC_NAMESPACE,
        method: 'updateSourceConfig',
        summary:
          'Update and persist online music source endpoint or secret reference with anti-leak validation',
        access: WEBUI_ACCESS_OWNER,
        requiresServices: [JUKEBOX_SERVICE_KEY],
        input: UpdateSourceConfigRpcInputSchema,
        output: MaskedSourceConfigOutputSchema,
        handler: (input) => this.updateSourceConfig(input),
      }),
    ]
  }

  private requireDb(): DatabaseService {
    return this.serviceCtx.get(DB_SERVICE_KEY) as DatabaseService
  }

  private requireQueueEngine(): JukeboxQueueEngine {
    if (this.queueEngine === null) {
      throw createJukeboxError({
        code: JukeboxErrorCode.AUDIO_UNAVAILABLE,
        message: 'Jukebox service is not initialized',
      })
    }
    return this.queueEngine
  }

  private requireBlacklistStore(): JukeboxBlacklistStore {
    if (this.blacklistStore === null) {
      throw createJukeboxError({
        code: JukeboxErrorCode.AUDIO_UNAVAILABLE,
        message: 'Jukebox blacklist store is not initialized',
      })
    }
    return this.blacklistStore
  }

  private requirePlaylistStore(): JukeboxPlaylistStore {
    if (this.playlistStore === null) {
      throw createJukeboxError({
        code: JukeboxErrorCode.AUDIO_UNAVAILABLE,
        message: 'Jukebox playlist store is not initialized',
      })
    }
    return this.playlistStore
  }
}

/**
 * Create a Cordis {@link PluginDefinition} mounting {@link JukeboxService} with optional
 * runtime overrides (e.g. custom workspace directory, fetch mock, or DNS lookup).
 *
 * @param runtimeOptions - Optional deterministic runtime overrides.
 * @returns Plugin definition compatible with `ctx.plugin(...)`.
 */
export function createJukeboxPlugin(
  runtimeOptions?: JukeboxServiceRuntimeOptions,
): PluginDefinition<JukeboxPluginConfig> {
  return definePlugin({
    name: JUKEBOX_LOGGER_SCOPE,
    inject: JukeboxService.inject,
    Config: JukeboxPluginConfig,
    async apply(ctx: Context, config: JukeboxPluginConfig): Promise<void> {
      class ConfiguredJukeboxService extends JukeboxService {
        constructor(serviceCtx: Context, serviceConfig: JukeboxPluginConfig) {
          super(serviceCtx, serviceConfig, runtimeOptions)
        }
      }
      await ctx.plugin(ConfiguredJukeboxService, config)
    },
  })
}
