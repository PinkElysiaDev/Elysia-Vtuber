/**
 * Authoritative L6 LiveStudio orchestration service (`LiveStudioService` / `ctx.liveStudio`).
 *
 * Strong dependencies are strictly `['runtime', 'db']`. All sibling VTuber & control-plane
 * services (`bililive`, `agent`, `fusion`, `audio`, `live2d`, `tts`, `jukebox`, `webui`) are
 * soft-probed via `ctx.get(key, true)` with isolated dynamic lifecycle mounting and full
 * graceful degradation when any subset is absent.
 */

import {
  AgentEventName,
  type AgentEventRecord,
  AgentEventType,
  type AgentServiceApi,
  ContentBlockType,
  formatMemoryContextSection,
  formatScopedNamespaceId,
  GLOBAL_NAMESPACE_ID,
  InboxMode,
  KeyedSerialLock,
  type LlmStreamChunk,
  type MemoryNamespaceSelector,
  MemoryScene,
  type MemoryServiceApi,
  type PrincipalRef,
  toMemoryPromptSlotItems,
} from '@elysia-ai/agent'
import {
  type BotAgentFusionApi,
  FusionOrchestrationMode,
  type TimerScheduler,
} from '@elysia-ai/bot-agent'
import { MemoryNamespaceType } from '@elysia-ai/database'
import {
  type Context,
  type Disposable,
  isPlainRecord,
  orderedEffect,
  Service,
} from '@elysia-ai/kernel'
import type { ProtocolService } from '@elysia-ai/protocol'
import {
  handled,
  type IdentityService,
  type InboundSession,
  MiddlewareOrder,
  type MiddlewareResult,
} from '@elysia-ai/runtime'
import {
  AdaptiveBatcher,
  buildLivePromptCard,
  isHighPriorityLiveEvent,
  type LiveEventBatch,
  registerStaySilentTool,
} from './adaptive-batcher.ts'
import {
  type AudioLevelsFrameSeam,
  type AudioServiceSeam,
  BILILIVE_PLATFORM_KEY,
  BililiveGuardLevel,
  type BililivePaidGuardLevel,
  type BililiveServiceSeam,
  InstantRuleEventType,
  type IssuedOverlayToken,
  type IssueOverlayTokenParams,
  type JukeboxServiceSeam,
  type JukeboxSnapshotSeam,
  LIVE_STUDIO_PLUGIN_ID,
  LIVE_STUDIO_PLUGIN_SHORT_NAME,
  LIVE_STUDIO_SERVICE_KEY,
  type Live2dServiceSeam,
  type LiveNormalizedEvent,
  LiveStudioInboundEventName,
  LiveStudioPluginConfig,
  type LiveStudioPluginConfigInput,
  type LiveStudioRuntimeStats,
  type LiveStudioServiceApi,
  type LiveViewerInfo,
  type TriggerManualSpeakParams,
  type TtsServiceSeam,
  type WebuiExplorerTableRegistrationSeam,
  type WebuiServiceSeam,
} from './config.ts'
import {
  assertInstantRuleMatchSafe,
  type InstantRuleActionDispatcher,
  InstantRuleEngine,
} from './instant-rules.ts'
import {
  deleteInstantRuleRecord,
  type InstantRuleRecord,
  issueOverlayTokenRecord,
  LIVE_STUDIO_MIGRATIONS,
  listInstantRuleRecords,
  listOverlayTokenRecords,
  type OverlayTokenRecord,
  revokeOverlayTokenRecord,
  type UpsertInstantRuleInput,
  upsertInstantRuleRecord,
} from './migrations.ts'
import { OVERLAY_PUBLIC_BASE_PATH, OverlayServer } from './overlay-server.ts'
import { TriChannelOutputDispatcher } from './tri-channel.ts'
import { registerStudioMcpApps, registerStudioWorkspaceSlots } from './ui/index.ts'
import { registerLiveStudioWebuiRpcs } from './webui-rpc.ts'

const LOGGER_SCOPE = 'plugin-live-studio'
const LIFECYCLE_EFFECT_LABEL = 'plugin-live-studio:lifecycle'
const DANMAKU_MIDDLEWARE_NAME = 'live-studio:danmaku-router'
const DANMAKU_MIDDLEWARE_OFFSET = 10
const INTERNAL_SERVICE_EVENT = 'internal/service' as const
const AUDIO_OVERLAY_THROTTLE_MS = 100
const IDLE_SESSION_SEGMENT = 'idle'
const DEFAULT_GUEST_ROLE = 'guest'
const DEFAULT_LIVE_PRINCIPAL_NAME = '直播间观众'
const LIVE_AUDIENCE_PLATFORM = 'live-studio'
const LIVE_AUDIENCE_UID_PREFIX = 'audience:'
const SYNTHETIC_BOT_ID_PREFIX = 'live-studio:'
const MAX_MEMORY_RECALL_VIEWERS = 5
const DEFAULT_MEMORY_RECALL_QUERY = 'live room audience'
const SERVICE_KEY_IDENTITY = 'identity'
const SERVICE_KEY_PROTOCOL = 'protocol'
const SERVICE_KEY_BILILIVE = 'bililive'
const SERVICE_KEY_AGENT = 'agent'
const SERVICE_KEY_FUSION = 'fusion'
const SERVICE_KEY_AUDIO = 'audio'
const SERVICE_KEY_LIVE2D = 'live2d'
const SERVICE_KEY_TTS = 'tts'
const SERVICE_KEY_JUKEBOX = 'jukebox'
const SERVICE_KEY_WEBUI = 'webui'
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const LIVE2D_OFFLINE_RESPONSE_TEXT = 'Live2D renderer service offline'
const CONTENT_TYPE_TEXT_PLAIN = 'text/plain; charset=utf-8'
const CACHE_CONTROL_NO_STORE = 'no-store'
const LIVE_CONVERSATION_KEY_PREFIX = 'live'
const FUSION_TARGET_KEY_DELIMITER = ':'

const LIVE_STUDIO_EXPLORER_TABLES: readonly WebuiExplorerTableRegistrationSeam[] = Object.freeze([
  {
    table: 'live_studio__instant_rules',
    defaultSortColumn: 'priority',
    defaultSortDirection: 'asc',
  },
  {
    table: 'live_studio__overlay_tokens',
    defaultSortColumn: 'created_at',
    defaultSortDirection: 'desc',
  },
])

type DynamicExactLiveEventName =
  (typeof LiveStudioInboundEventName)[keyof typeof LiveStudioInboundEventName]
type DynamicExactEventRegistrar = (
  eventName: DynamicExactLiveEventName,
  listener: (payload: unknown) => void,
) => Disposable

/**
 * Optional deterministic overrides accepted by {@link LiveStudioService} and
 * {@link createLiveStudioServiceClass}.
 */
export interface LiveStudioServiceDeps {
  /** Injectable wall-clock returning UTC epoch milliseconds. */
  readonly now?: () => number
  /** Injectable timer scheduler for deterministic batching and subtitle timers. */
  readonly scheduler?: TimerScheduler
  /** Outbound danmaku pacing interval override in milliseconds. */
  readonly danmakuPacingMs?: number
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asPaidGuardLevel(value: unknown): BililivePaidGuardLevel | undefined {
  if (
    value === BililiveGuardLevel.GOVERNOR ||
    value === BililiveGuardLevel.ADMIRAL ||
    value === BililiveGuardLevel.CAPTAIN
  ) {
    return value
  }
  return undefined
}

function asGuardLevel(value: unknown): BililiveGuardLevel {
  return asPaidGuardLevel(value) ?? BililiveGuardLevel.NONE
}

function extractMedalFromRecord(rawMedal: unknown): LiveViewerInfo['medal'] {
  if (!isPlainRecord(rawMedal)) return undefined
  return Object.freeze({
    name: asString(rawMedal.name),
    level: asNumber(rawMedal.level),
    wearing: rawMedal.wearing === true,
  })
}

function extractViewerFromRawPayload(rawViewer: unknown): LiveViewerInfo | undefined {
  if (!isPlainRecord(rawViewer)) return undefined
  return Object.freeze({
    userId: asString(rawViewer.userId),
    viewerNo: asNumber(rawViewer.viewerNo),
    name: asString(rawViewer.name),
    avatarUrl: typeof rawViewer.avatarUrl === 'string' ? rawViewer.avatarUrl : undefined,
    guardLevel: asGuardLevel(rawViewer.guardLevel),
    isAdmin: rawViewer.isAdmin === true,
    isAnchor: rawViewer.isAnchor === true,
    medal: extractMedalFromRecord(rawViewer.medal),
  })
}

function extractDanmakuEventFromSession(session: InboundSession): LiveNormalizedEvent {
  const meta = isPlainRecord(session.rawEvent.message.metadata)
    ? session.rawEvent.message.metadata
    : undefined
  const viewer: LiveViewerInfo = Object.freeze({
    userId: asString(meta?.userId, session.userId ?? session.platformUid),
    viewerNo: asNumber(meta?.viewerNo, 0),
    name: session.principal.displayName || session.platformUid,
    avatarUrl: session.rawEvent.author.user.avatar,
    guardLevel: asGuardLevel(meta?.guardLevel),
    isAdmin: meta?.isAdmin === true,
    isAnchor: meta?.isAnchor === true,
    medal: extractMedalFromRecord(meta?.medal),
  })

  return Object.freeze({
    eventId: session.messageId,
    eventType: InstantRuleEventType.DANMAKU,
    roomId: session.channelId,
    sessionId: typeof meta?.sessionId === 'string' ? meta.sessionId : null,
    timestamp: session.timestamp,
    viewer,
    text: session.text,
    botId: session.botId,
    isMentionedSelf: session.isMentionedSelf,
  })
}

function normalizeNonDanmakuEvent(
  eventType: InstantRuleEventType,
  rawPayload: unknown,
  fallbackNowMs: number,
): LiveNormalizedEvent | null {
  if (!isPlainRecord(rawPayload)) return null
  const roomId = asString(rawPayload.roomId)
  if (roomId.length === 0) return null
  const isGift = eventType === InstantRuleEventType.GIFT
  const isGuard = eventType === InstantRuleEventType.GUARD
  const isSuperchat = eventType === InstantRuleEventType.SUPERCHAT
  const isLike = eventType === InstantRuleEventType.LIKE
  const isLiveStart = eventType === InstantRuleEventType.LIVE_START

  return Object.freeze({
    eventId: asString(rawPayload.eventId, `${eventType}:${roomId}:${String(fallbackNowMs)}`),
    eventType,
    roomId,
    sessionId: typeof rawPayload.sessionId === 'string' ? rawPayload.sessionId : null,
    timestamp: asNumber(rawPayload.timestamp, fallbackNowMs),
    viewer: extractViewerFromRawPayload(rawPayload.viewer),
    text: isSuperchat && typeof rawPayload.message === 'string' ? rawPayload.message : undefined,
    giftId: isGift && typeof rawPayload.giftId === 'number' ? rawPayload.giftId : undefined,
    giftName: isGift && typeof rawPayload.giftName === 'string' ? rawPayload.giftName : undefined,
    giftCount: isGift && typeof rawPayload.count === 'number' ? rawPayload.count : undefined,
    isPaid: isGift ? rawPayload.paid === true : undefined,
    priceFen:
      (isGift || isSuperchat || isGuard) && typeof rawPayload.priceFen === 'number'
        ? rawPayload.priceFen
        : undefined,
    guardLevel: isGuard ? asPaidGuardLevel(rawPayload.guardLevel) : undefined,
    guardCount: isGuard && typeof rawPayload.count === 'number' ? rawPayload.count : undefined,
    guardUnit: isGuard && typeof rawPayload.unit === 'string' ? rawPayload.unit : undefined,
    scId: isSuperchat && typeof rawPayload.scId === 'string' ? rawPayload.scId : undefined,
    scDurationSec:
      isSuperchat && typeof rawPayload.durationSec === 'number'
        ? rawPayload.durationSec
        : undefined,
    likeCount: isLike && typeof rawPayload.count === 'number' ? rawPayload.count : undefined,
    liveTitle: isLiveStart && typeof rawPayload.title === 'string' ? rawPayload.title : undefined,
    botId:
      typeof rawPayload.botId === 'string' && rawPayload.botId.trim().length > 0
        ? rawPayload.botId.trim()
        : undefined,
  })
}

function buildLiveConversationKey(roomId: string, liveSessionId: string | null): string {
  const sessionSegment =
    liveSessionId !== null && liveSessionId.trim().length > 0
      ? liveSessionId.trim()
      : IDLE_SESSION_SEGMENT
  return `${LIVE_CONVERSATION_KEY_PREFIX}:${BILILIVE_PLATFORM_KEY}:${roomId}:${sessionSegment}`
}

function collectBatchViewerIds(batch: LiveEventBatch): readonly string[] {
  const uniqueIds: string[] = []
  const seen = new Set<string>()
  for (let idx = batch.events.length - 1; idx >= 0; idx -= 1) {
    const userId = batch.events[idx]?.viewer?.userId.trim() ?? ''
    if (userId.length === 0 || seen.has(userId)) continue
    seen.add(userId)
    uniqueIds.push(userId)
    if (uniqueIds.length >= MAX_MEMORY_RECALL_VIEWERS) break
  }
  return uniqueIds
}

function buildPublicBatchMemoryNamespaces(
  roomId: string,
  viewerUserIds: readonly string[],
): readonly MemoryNamespaceSelector[] {
  const roomScopeId = formatScopedNamespaceId(BILILIVE_PLATFORM_KEY, roomId)
  const namespaces: MemoryNamespaceSelector[] = [
    { type: MemoryNamespaceType.GLOBAL, id: GLOBAL_NAMESPACE_ID, allowPrivate: false },
    { type: MemoryNamespaceType.GUILD, id: roomScopeId, allowPrivate: false },
    { type: MemoryNamespaceType.CHANNEL, id: roomScopeId, allowPrivate: false },
  ]
  for (const viewerUserId of viewerUserIds) {
    // Live rooms are strictly public scenes: NEVER allow private DM memories into live prompts.
    namespaces.push({
      type: MemoryNamespaceType.USER,
      id: viewerUserId,
      allowPrivate: false,
    })
  }
  return Object.freeze(namespaces)
}

function buildBatchMemoryQueryText(batch: LiveEventBatch): string {
  const parts: string[] = []
  for (const event of batch.events) {
    const snippet = event.text ?? event.giftName ?? event.liveTitle ?? ''
    if (snippet.trim().length > 0) parts.push(snippet.trim())
  }
  return parts.length > 0 ? parts.join(' ') : DEFAULT_MEMORY_RECALL_QUERY
}

function createLiveAudiencePrincipal(roomId: string): PrincipalRef {
  return Object.freeze({
    // Strictly enforce attribution != authorization: mixed live-room batches never inherit
    // an individual internal userId (prevents cross-viewer privilege escalation and allows
    // zero-capability guest tools like `live.stay_silent` while denying privileged tools).
    userId: null,
    displayName: `${DEFAULT_LIVE_PRINCIPAL_NAME}:${roomId}`,
    role: DEFAULT_GUEST_ROLE,
    isAdmin: false,
  })
}

function extractTextFromAssistantPayload(payload: Readonly<Record<string, unknown>>): string {
  const blocks = payload.content
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const block of blocks) {
    if (
      isPlainRecord(block) &&
      block.type === ContentBlockType.TEXT &&
      typeof block.text === 'string'
    ) {
      parts.push(block.text)
    }
  }
  return parts.join('')
}

function isDanmakuOverlayEventType(eventType: InstantRuleEventType): boolean {
  return (
    eventType === InstantRuleEventType.DANMAKU ||
    eventType === InstantRuleEventType.GIFT ||
    eventType === InstantRuleEventType.SUPERCHAT ||
    eventType === InstantRuleEventType.GUARD
  )
}

/**
 * Authoritative L6 live-streaming cognitive orchestration service mounted on `ctx.liveStudio`.
 *
 * Uses TypeScript `private` fields (never ES `#private`) to remain 100% Cordis Proxy-safe.
 */
export class LiveStudioService extends Service implements LiveStudioServiceApi {
  /** Authoritative Cordis service key exposed on `ctx.liveStudio`. */
  static readonly provide = LIVE_STUDIO_SERVICE_KEY
  /** Minimal core strong dependencies (`bililive`/`agent`/`fusion`/`audio`/`live2d`/`tts`/`jukebox`/`webui` are all optional). */
  static readonly inject = ['runtime', 'db'] as const
  /** Synchronous Zod v4 plugin configuration schema. */
  static readonly Config = LiveStudioPluginConfig

  private readonly serviceCtx: Context
  private readonly config: LiveStudioPluginConfig
  private readonly now: () => number
  private readonly instantRules: InstantRuleEngine
  private readonly batcher: AdaptiveBatcher
  private readonly triChannel: TriChannelOutputDispatcher
  private readonly overlayServer: OverlayServer
  private readonly sessionLocks = new KeyedSerialLock()
  private readonly liveRoomBySessionId = new Map<string, string>()
  private readonly botIdByRoomId = new Map<string, string>()
  private readonly delegatedFusionTargets = new Map<string, Disposable>()
  private readonly warnedSyntheticBotRooms = new Set<string>()

  private isAiPaused = false
  private isServiceActive = false
  private lastAudioOverlayPushAt = 0
  private disposeAgentAddon: Disposable | null = null
  private boundWebui: WebuiServiceSeam | null = null
  private disposeWebuiAddon: Disposable | null = null
  private disposeAudioAddon: Disposable | null = null
  private disposeLive2dAddon: Disposable | null = null

  /**
   * Construct a {@link LiveStudioService} bound to a Cordis {@link Context}.
   *
   * @param ctx - Owning Cordis context providing `runtime` and `db`.
   * @param rawConfig - Raw or validated {@link LiveStudioPluginConfig} input.
   * @param deps - Optional deterministic clock, scheduler, and pacing overrides.
   */
  constructor(
    ctx: Context,
    rawConfig: LiveStudioPluginConfigInput = {},
    deps: LiveStudioServiceDeps = {},
  ) {
    super(ctx, LiveStudioService.provide)
    this.serviceCtx = ctx
    this.config = LiveStudioPluginConfig.parse(rawConfig)
    const scheduler = deps.scheduler
    this.now = deps.now ?? (scheduler !== undefined ? () => scheduler.now() : () => Date.now())

    this.overlayServer = new OverlayServer({
      db: ctx.db,
      now: this.now,
      readLive2dAsset: (routePath) => this.readLive2dWebglAsset(routePath),
    })
    this.instantRules = new InstantRuleEngine({
      now: this.now,
      onWarning: (message, details) =>
        this.serviceCtx.logger(LOGGER_SCOPE).warn(details ?? {}, message),
    })
    this.triChannel = new TriChannelOutputDispatcher({
      outputConfig: this.config.output,
      ttsChannelOverride: this.config.persona.ttsChannelOverride,
      sinks: this.createTriChannelSinks(),
      danmakuPacingMs: deps.danmakuPacingMs,
      scheduler: deps.scheduler,
      onWarning: (message, details) =>
        this.serviceCtx.logger(LOGGER_SCOPE).warn(details ?? {}, message),
    })
    this.batcher = new AdaptiveBatcher({
      config: this.config.batcher,
      scheduler: deps.scheduler,
      resolveBotId: (roomId) => this.resolveBotIdForRoom(roomId),
      onFlush: (batch) => this.submitLiveBatchToAgent(batch),
      onError: (error, batch) => {
        this.serviceCtx
          .logger(LOGGER_SCOPE)
          .error({ err: error, roomId: batch.roomId }, 'failed to submit live batch to agent')
      },
    })
  }

  /**
   * Register `plugin:live_studio` migrations, hydrate compiled zero-Token rules, mount the
   * `490`-order bililive danmaku router, bind exact non-danmaku event listeners, and mount
   * isolated soft-probed addons with deterministic LIFO teardown.
   */
  async [Service.init](): Promise<void> {
    await this.serviceCtx.db.registerPluginMigrations(
      LIVE_STUDIO_PLUGIN_SHORT_NAME,
      LIVE_STUDIO_MIGRATIONS,
    )
    await this.reloadInstantRules()

    const self = this
    await orderedEffect(
      this.serviceCtx,
      async function* () {
        self.isServiceActive = true
        yield async () => {
          self.isServiceActive = false
          self.teardownAllOptionalAddons()
          await self.batcher.close()
          self.triChannel.dispose()
          self.overlayServer.closeAll()
          self.liveRoomBySessionId.clear()
          self.botIdByRoomId.clear()
          self.warnedSyntheticBotRooms.clear()
        }

        const offInbound = self.mountPipelineAndExactListeners()
        yield () => offInbound()

        self.syncAllOptionalAddons()
        const offServiceWatch = self.serviceCtx.on(
          INTERNAL_SERVICE_EVENT,
          (serviceName: unknown) => {
            self.handleOptionalServiceChange(serviceName)
          },
        )
        yield () => offServiceWatch()
      },
      LIFECYCLE_EFFECT_LABEL,
    )

    this.serviceCtx.logger(LOGGER_SCOPE).info(
      {
        batcherEnabled: this.config.batcher.enabled,
        ttsEnabled: this.config.output.enableTts,
        loadedRules: this.instantRules.ruleCount,
      },
      'plugin-live-studio initialized',
    )
  }

  /** @inheritdoc */
  async issueOverlayToken(params: IssueOverlayTokenParams): Promise<IssuedOverlayToken> {
    return issueOverlayTokenRecord(this.serviceCtx.db, params, this.now())
  }

  /** @inheritdoc */
  async revokeOverlayToken(id: string): Promise<boolean> {
    const isRevoked = await revokeOverlayTokenRecord(this.serviceCtx.db, id, this.now())
    if (isRevoked) {
      this.overlayServer.disconnectToken(id)
    }
    return isRevoked
  }

  /** @inheritdoc */
  async triggerManualSpeak(params: TriggerManualSpeakParams): Promise<void> {
    const roomId = params.roomId ?? this.resolveDefaultRoomId()
    await this.triChannel.dispatchDirect({
      roomId,
      text: params.text,
      emotion: params.emotion,
      shouldSendDanmaku: params.sendDanmaku,
      interrupt: params.interrupt ?? true,
    })
  }

  /** @inheritdoc */
  interruptRoom(roomId: string): void {
    this.triChannel.interruptRoom(roomId)
  }

  /** @inheritdoc */
  interruptAll(): void {
    this.triChannel.interruptAll()
  }

  /** @inheritdoc */
  pauseAiAutoReply(isPaused: boolean): void {
    this.isAiPaused = isPaused
    this.overlayServer.updateStatus({ aiPaused: isPaused })
  }

  /** @inheritdoc */
  getRuntimeStats(): LiveStudioRuntimeStats {
    return Object.freeze({
      aiPaused: this.isAiPaused,
      pendingBatchEvents: this.batcher.pendingEventCount,
      connectedOverlays: this.overlayServer.connectedOverlays,
    })
  }

  /**
   * List all persisted zero-Token instant rules ordered by priority.
   *
   * @returns Frozen list of {@link InstantRuleRecord} entries.
   */
  async listInstantRules(): Promise<readonly InstantRuleRecord[]> {
    return listInstantRuleRecords(this.serviceCtx.db)
  }

  /**
   * Validate regex safety eagerly, persist an instant rule, and reload in-memory rules.
   *
   * @param input - Rule payload to insert or update.
   * @returns Persisted {@link InstantRuleRecord}.
   */
  async upsertInstantRule(input: UpsertInstantRuleInput): Promise<InstantRuleRecord> {
    assertInstantRuleMatchSafe(input.match)
    const saved = await upsertInstantRuleRecord(this.serviceCtx.db, input, this.now())
    await this.reloadInstantRules()
    return saved
  }

  /**
   * Delete a persisted instant rule and refresh the in-memory compiled ruleset.
   *
   * @param id - Rule identifier.
   * @returns `true` if a rule was deleted.
   */
  async deleteInstantRule(id: string): Promise<boolean> {
    const isDeleted = await deleteInstantRuleRecord(this.serviceCtx.db, id)
    if (isDeleted) {
      await this.reloadInstantRules()
    }
    return isDeleted
  }

  /**
   * List read-only overlay token metadata records (never exposes raw tokens or hashes).
   *
   * @returns Frozen list of {@link OverlayTokenRecord} items.
   */
  async listOverlayTokens(): Promise<readonly OverlayTokenRecord[]> {
    return listOverlayTokenRecords(this.serviceCtx.db)
  }

  /**
   * Reload enabled instant rules from `live_studio__instant_rules` into memory.
   */
  async reloadInstantRules(): Promise<void> {
    const records = await listInstantRuleRecords(this.serviceCtx.db)
    this.instantRules.loadRules(records)
  }

  /**
   * Flush all pending `AdaptiveBatcher` buckets immediately.
   */
  async flushBatcher(): Promise<void> {
    await this.batcher.flushAll()
  }

  /**
   * Return the managed {@link OverlayServer} instance (useful for diagnostics and direct testing).
   *
   * @returns Active {@link OverlayServer}.
   */
  getOverlayServer(): OverlayServer {
    return this.overlayServer
  }

  private mountPipelineAndExactListeners(): Disposable {
    const disposers: Disposable[] = [
      this.serviceCtx.runtime.middleware(
        (session, next) => this.handleDanmakuMiddleware(session, next),
        {
          order: MiddlewareOrder.FUSION - DANMAKU_MIDDLEWARE_OFFSET,
          name: DANMAKU_MIDDLEWARE_NAME,
        },
      ),
      ...this.bindExactLiveEventListeners(),
      ...this.bindAgentStreamListeners(),
    ]
    return () => {
      for (const dispose of disposers.splice(0).reverse()) {
        dispose()
      }
    }
  }

  private async handleDanmakuMiddleware(
    session: InboundSession,
    next: () => Promise<MiddlewareResult>,
  ): Promise<MiddlewareResult> {
    if (session.platform !== BILILIVE_PLATFORM_KEY || session.observeOnly) {
      return next()
    }

    if (session.botId.length > 0 && session.channelId.length > 0) {
      this.botIdByRoomId.set(session.channelId, session.botId)
    }
    const event = extractDanmakuEventFromSession(session)

    if (!this.config.batcher.enabled) {
      const ruleOutcome = await this.evaluateOverlayAndInstantRules(event)
      if (ruleOutcome.shouldStopPropagation) {
        return handled()
      }
      this.serviceCtx
        .logger(LOGGER_SCOPE)
        .debug(
          { roomId: session.channelId, botId: session.botId, messageId: session.messageId },
          'batcher disabled and no instant rule stopped propagation; delegating danmaku to downstream pipeline',
        )
      return next()
    }

    this.ensureFusionChannelDelegated(session.botId, session.channelId)
    await this.processLiveEvent(event)
    // Strictly terminate the inbound pipeline at order 490 so ctx.fusion (500) never double-triggers.
    return handled()
  }

  private bindExactLiveEventListeners(): readonly Disposable[] {
    const registerLive = this.serviceCtx.on.bind(
      this.serviceCtx,
    ) as unknown as DynamicExactEventRegistrar

    const routeEvent = (eventType: InstantRuleEventType) => (payload: unknown) => {
      const rawNormalized = normalizeNonDanmakuEvent(eventType, payload, this.now())
      if (rawNormalized === null) return
      const normalized = this.enrichEventBotId(rawNormalized)
      void this.processLiveEvent(normalized).catch((error: unknown) => {
        this.serviceCtx
          .logger(LOGGER_SCOPE)
          .warn({ err: error, eventType }, 'live-studio event processing error')
      })
    }

    return [
      ...this.bindBililiveInteractionListeners(registerLive, routeEvent),
      ...this.bindOverlaySyncListeners(registerLive, routeEvent),
    ]
  }

  private bindBililiveInteractionListeners(
    registerLive: DynamicExactEventRegistrar,
    routeEvent: (eventType: InstantRuleEventType) => (payload: unknown) => void,
  ): readonly Disposable[] {
    return [
      registerLive(LiveStudioInboundEventName.BILILIVE_GIFT, routeEvent(InstantRuleEventType.GIFT)),
      registerLive(
        LiveStudioInboundEventName.BILILIVE_SUPERCHAT,
        routeEvent(InstantRuleEventType.SUPERCHAT),
      ),
      registerLive(
        LiveStudioInboundEventName.BILILIVE_GUARD,
        routeEvent(InstantRuleEventType.GUARD),
      ),
      registerLive(
        LiveStudioInboundEventName.BILILIVE_ENTER,
        routeEvent(InstantRuleEventType.ENTER),
      ),
      registerLive(
        LiveStudioInboundEventName.BILILIVE_FOLLOW,
        routeEvent(InstantRuleEventType.FOLLOW),
      ),
      registerLive(
        LiveStudioInboundEventName.BILILIVE_SHARE,
        routeEvent(InstantRuleEventType.SHARE),
      ),
      registerLive(LiveStudioInboundEventName.BILILIVE_LIKE, routeEvent(InstantRuleEventType.LIKE)),
    ]
  }

  private bindOverlaySyncListeners(
    registerLive: DynamicExactEventRegistrar,
    routeEvent: (eventType: InstantRuleEventType) => (payload: unknown) => void,
  ): readonly Disposable[] {
    return [
      registerLive(LiveStudioInboundEventName.BILILIVE_LIVE_START, (payload) => {
        if (isPlainRecord(payload) && typeof payload.roomId === 'string') {
          void this.batcher.flushRoom(payload.roomId)
          this.overlayServer.updateStatus({ roomId: payload.roomId, isLive: true })
        }
        routeEvent(InstantRuleEventType.LIVE_START)(payload)
      }),
      registerLive(LiveStudioInboundEventName.BILILIVE_LIVE_END, (payload) => {
        if (isPlainRecord(payload) && typeof payload.roomId === 'string') {
          void this.batcher.flushRoom(payload.roomId)
          this.overlayServer.updateStatus({ roomId: payload.roomId, isLive: false })
        }
      }),
      registerLive(LiveStudioInboundEventName.BILILIVE_ONLINE, (payload) => {
        if (isPlainRecord(payload) && typeof payload.onlineCount === 'number') {
          this.overlayServer.updateStatus({
            roomId: typeof payload.roomId === 'string' ? payload.roomId : undefined,
            onlineCount: payload.onlineCount,
          })
        }
      }),
      registerLive(LiveStudioInboundEventName.JUKEBOX_QUEUE_CHANGED, (payload) => {
        if (isPlainRecord(payload) && Array.isArray(payload.queue)) {
          this.overlayServer.updateJukeboxSnapshot(payload as unknown as JukeboxSnapshotSeam)
        }
      }),
      registerLive(LiveStudioInboundEventName.JUKEBOX_TRACK_STARTED, () => {
        this.syncJukeboxSnapshot()
      }),
    ]
  }

  private bindAgentStreamListeners(): readonly Disposable[] {
    const offLlmStream = this.serviceCtx.on(AgentEventName.LLM_STREAM, async (req, next) => {
      const stream = await next()
      const sessionId = req.metadata?.sessionId
      const turnId = req.metadata?.turnId
      const roomId =
        typeof sessionId === 'string' ? this.liveRoomBySessionId.get(sessionId) : undefined
      if (roomId === undefined || typeof sessionId !== 'string' || typeof turnId !== 'string') {
        return stream
      }
      this.triChannel.registerTurn(sessionId, turnId, roomId)
      return this.tapLlmTextStream(sessionId, turnId, stream)
    })

    const offEventAppended = this.serviceCtx.on(
      AgentEventName.EVENT_APPENDED,
      (record: AgentEventRecord) => {
        this.handleAgentEventAppended(record)
      },
    )

    const offTurnEnd = this.serviceCtx.on(AgentEventName.TURN_END, (event) => {
      if (!this.liveRoomBySessionId.has(event.sessionId)) return
      void this.triChannel.onTurnEnd(event.sessionId, event.turnId).catch((error: unknown) => {
        this.serviceCtx
          .logger(LOGGER_SCOPE)
          .warn(
            { err: error, sessionId: event.sessionId, turnId: event.turnId },
            'tri-channel turn end flush failed',
          )
      })
    })

    return [offLlmStream, offEventAppended, offTurnEnd]
  }

  private async *tapLlmTextStream(
    sessionId: string,
    turnId: string,
    source: AsyncIterable<LlmStreamChunk>,
  ): AsyncIterable<LlmStreamChunk> {
    for await (const chunk of source) {
      if (chunk.type === 'text_delta' && chunk.text.length > 0) {
        this.triChannel.onTextDelta(sessionId, turnId, chunk.text)
      }
      yield chunk
    }
  }

  private handleAgentEventAppended(record: AgentEventRecord): void {
    const roomId = this.liveRoomBySessionId.get(record.sessionId)
    if (roomId === undefined) return
    this.triChannel.registerTurn(record.sessionId, record.turnId, roomId)

    if (record.type === AgentEventType.ASSISTANT_MESSAGE) {
      const fullText = extractTextFromAssistantPayload(record.payload)
      if (fullText.length > 0) {
        this.triChannel.onAssistantMessage(record.sessionId, record.turnId, fullText)
      }
    }
  }

  private async evaluateOverlayAndInstantRules(event: LiveNormalizedEvent) {
    if (isDanmakuOverlayEventType(event.eventType)) {
      this.overlayServer.pushDanmakuEvent(event)
    }

    const isHighPriority = isHighPriorityLiveEvent(event)
    return this.instantRules.evaluate(
      event,
      this.createInstantRuleActionDispatcher(isHighPriority),
      this.config.output,
    )
  }

  private async processLiveEvent(event: LiveNormalizedEvent): Promise<void> {
    const ruleOutcome = await this.evaluateOverlayAndInstantRules(event)
    if (ruleOutcome.shouldStopPropagation || this.isAiPaused) {
      return
    }
    this.batcher.enqueue(event)
  }

  private resolveEffectiveBotId(batch: LiveEventBatch): string {
    const knownBotId =
      batch.botId.length > 0 ? batch.botId : (this.resolveBotIdForRoom(batch.roomId) ?? '')
    if (knownBotId.length > 0) return knownBotId

    const syntheticBotId = `${SYNTHETIC_BOT_ID_PREFIX}${batch.roomId}`
    if (!this.warnedSyntheticBotRooms.has(batch.roomId)) {
      this.warnedSyntheticBotRooms.add(batch.roomId)
      this.serviceCtx
        .logger(LOGGER_SCOPE)
        .warn(
          { roomId: batch.roomId, syntheticBotId },
          'adapter-bililive botId unavailable for live room; falling back to synthetic botId',
        )
    }
    return syntheticBotId
  }

  private resolveConfiguredModelId(): string | undefined {
    const trimmed = this.config.persona.agentModelId.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }

  private async submitLiveBatchToAgent(batch: LiveEventBatch): Promise<void> {
    if (this.isAiPaused) return
    const agent = this.probeOptional<AgentServiceApi>(SERVICE_KEY_AGENT)
    if (agent === undefined) return

    const effectiveBotId = this.resolveEffectiveBotId(batch)
    const resolvedBatch: LiveEventBatch =
      effectiveBotId === batch.botId ? batch : Object.freeze({ ...batch, botId: effectiveBotId })

    const conversationKey = buildLiveConversationKey(resolvedBatch.roomId, resolvedBatch.sessionId)
    const principal = await this.resolveLiveAudiencePrincipal(resolvedBatch.roomId)
    const sessionRecord = await this.resolveOrCreateLiveAgentSession(
      agent,
      conversationKey,
      resolvedBatch,
      principal,
    )
    this.liveRoomBySessionId.set(sessionRecord.id, resolvedBatch.roomId)

    const promptCard = buildLivePromptCard(resolvedBatch)
    const systemSections = await this.buildLiveTurnSystemSections(agent, resolvedBatch)
    const handle = await agent.submitTurn({
      sessionId: sessionRecord.id,
      content: [{ type: ContentBlockType.TEXT, text: promptCard }],
      principal,
      inboxMode: InboxMode.FOLLOWUP,
      modelId: this.resolveConfiguredModelId(),
      systemSections: systemSections.length > 0 ? systemSections : undefined,
      metadata: {
        liveStudioRoomId: resolvedBatch.roomId,
        liveStudioSessionId: resolvedBatch.sessionId,
        fusionTarget: {
          platform: BILILIVE_PLATFORM_KEY,
          botId: resolvedBatch.botId,
          channelId: resolvedBatch.roomId,
          isDirect: false,
        },
        fusionScope: {
          platform: BILILIVE_PLATFORM_KEY,
          channelId: resolvedBatch.roomId,
        },
      },
    })
    this.triChannel.registerTurn(sessionRecord.id, handle.turnId, resolvedBatch.roomId)
  }

  private async buildLiveTurnSystemSections(
    agent: AgentServiceApi,
    batch: LiveEventBatch,
  ): Promise<readonly string[]> {
    const sections: string[] = []
    const personaOverride = this.config.persona.systemPromptOverride.trim()
    if (personaOverride.length > 0) {
      sections.push(personaOverride)
    }
    const memorySection = await this.recallPublicLiveMemories(agent, batch)
    if (memorySection.length > 0) {
      sections.push(memorySection)
    }
    return sections
  }

  private async recallPublicLiveMemories(
    agent: AgentServiceApi,
    batch: LiveEventBatch,
  ): Promise<string> {
    const agentWithMemory = agent as unknown as { readonly memory?: MemoryServiceApi | null }
    if (typeof agentWithMemory.memory?.recall !== 'function') {
      return ''
    }
    try {
      const viewerIds = collectBatchViewerIds(batch)
      const recalled = await agentWithMemory.memory.recall({
        namespaces: buildPublicBatchMemoryNamespaces(batch.roomId, viewerIds),
        queryText: buildBatchMemoryQueryText(batch),
        scene: MemoryScene.CHANNEL,
      })
      return recalled.length > 0
        ? formatMemoryContextSection(toMemoryPromptSlotItems(recalled))
        : ''
    } catch (error: unknown) {
      this.serviceCtx
        .logger(LOGGER_SCOPE)
        .warn({ err: error, roomId: batch.roomId }, 'live-studio public memory recall failed')
      return ''
    }
  }

  private async resolveLiveAudiencePrincipal(roomId: string): Promise<PrincipalRef> {
    const identity = this.probeOptional<IdentityService>(SERVICE_KEY_IDENTITY)
    if (identity === undefined) {
      return createLiveAudiencePrincipal(roomId)
    }
    const displayName = `${DEFAULT_LIVE_PRINCIPAL_NAME}:${roomId}`
    const account = await identity.resolveOrCreateAccount({
      platform: LIVE_AUDIENCE_PLATFORM,
      platformUid: `${LIVE_AUDIENCE_UID_PREFIX}${roomId}`,
      displayName,
      isBot: false,
    })
    return Object.freeze({
      userId: account.id,
      displayName,
      role: DEFAULT_GUEST_ROLE,
      isAdmin: false,
    })
  }

  private resolveOrCreateLiveAgentSession(
    agent: AgentServiceApi,
    conversationKey: string,
    batch: LiveEventBatch,
    principal: PrincipalRef,
  ) {
    return this.sessionLocks.runExclusive(conversationKey, async () => {
      const existing = await agent.findLatestSession(conversationKey)
      if (existing !== null) return existing
      return agent.createSession({
        conversationKey,
        platform: BILILIVE_PLATFORM_KEY,
        botId: batch.botId,
        channelId: batch.roomId,
        ownerUserId: principal.userId,
        modelId: this.resolveConfiguredModelId(),
      })
    })
  }

  private syncAllOptionalAddons(): void {
    this.syncAgentAddon()
    this.syncWebuiAddon()
    this.syncAudioAddon()
    this.syncLive2dAddon()
    this.syncBililiveDelegation()
    this.syncJukeboxSnapshot()
  }

  private handleOptionalServiceChange(serviceName: unknown): void {
    if (!this.isServiceActive) return
    switch (serviceName) {
      case SERVICE_KEY_AGENT:
        this.syncAgentAddon()
        return
      case SERVICE_KEY_WEBUI:
        this.syncWebuiAddon()
        return
      case SERVICE_KEY_AUDIO:
        this.syncAudioAddon()
        return
      case SERVICE_KEY_LIVE2D:
        this.syncLive2dAddon()
        return
      case SERVICE_KEY_FUSION:
      case SERVICE_KEY_BILILIVE:
        this.syncBililiveDelegation()
        return
      case SERVICE_KEY_JUKEBOX:
        this.syncJukeboxSnapshot()
        return
    }
  }

  private syncAgentAddon(): void {
    const agent = this.probeOptional<AgentServiceApi>(SERVICE_KEY_AGENT)
    if (agent === undefined) {
      this.disposeAgentAddon?.()
      this.disposeAgentAddon = null
      return
    }
    if (this.disposeAgentAddon !== null) return
    this.disposeAgentAddon = registerStaySilentTool(agent, ({ sessionId, turnId, reason }) => {
      this.triChannel.markTurnSilent(sessionId, turnId)
      this.serviceCtx
        .logger(LOGGER_SCOPE)
        .debug({ sessionId, turnId, reason }, 'model elected live.stay_silent')
    })
  }

  private syncWebuiAddon(): void {
    const webui = this.probeOptional<WebuiServiceSeam>(SERVICE_KEY_WEBUI) ?? null
    if (webui === this.boundWebui) return
    this.disposeWebuiAddon?.()
    this.disposeWebuiAddon = null
    this.boundWebui = null
    if (webui === null) return

    const disposers: Disposable[] = []
    if (typeof webui.registerPublicApp === 'function') {
      disposers.push(
        webui.registerPublicApp(OVERLAY_PUBLIC_BASE_PATH, this.overlayServer.honoApp, {
          pluginId: LIVE_STUDIO_PLUGIN_ID,
          onUpgrade: (upgradeCtx) => this.overlayServer.handleUpgrade(upgradeCtx),
        }),
      )
    }
    disposers.push(registerStudioWorkspaceSlots(webui))
    disposers.push(registerStudioMcpApps(webui))
    disposers.push(
      registerLiveStudioWebuiRpcs(webui, {
        getRuntimeStats: () => this.getRuntimeStats(),
        pauseAiAutoReply: (isPaused) => this.pauseAiAutoReply(isPaused),
        triggerManualSpeak: (params) => this.triggerManualSpeak(params),
        interruptRoom: (roomId) => this.interruptRoom(roomId),
        interruptAll: () => this.interruptAll(),
        listInstantRules: () => this.listInstantRules(),
        upsertInstantRule: (input) => this.upsertInstantRule(input),
        deleteInstantRule: (id) => this.deleteInstantRule(id),
        listOverlayTokens: () => this.listOverlayTokens(),
        issueOverlayToken: (params) => this.issueOverlayToken(params),
        revokeOverlayToken: (id) => this.revokeOverlayToken(id),
      }),
    )
    if (typeof webui.registerExplorerTable === 'function') {
      for (const spec of LIVE_STUDIO_EXPLORER_TABLES) {
        disposers.push(webui.registerExplorerTable(spec))
      }
    }

    this.boundWebui = webui
    this.disposeWebuiAddon = () => {
      for (const dispose of disposers.splice(0).reverse()) {
        dispose()
      }
    }
  }

  private syncAudioAddon(): void {
    const audio = this.probeOptional<AudioServiceSeam>(SERVICE_KEY_AUDIO)
    if (audio === undefined) {
      this.disposeAudioAddon?.()
      this.disposeAudioAddon = null
      return
    }
    if (this.disposeAudioAddon !== null) return
    this.disposeAudioAddon = audio.subscribeLevels((frame: AudioLevelsFrameSeam) => {
      const nowMs = this.now()
      if (nowMs - this.lastAudioOverlayPushAt < AUDIO_OVERLAY_THROTTLE_MS) return
      this.lastAudioOverlayPushAt = nowMs
      this.overlayServer.updateStatus({
        audioLevels: { musicRms: frame.music.rms, voiceRms: frame.voice.rms },
      })
    })
  }

  private syncLive2dAddon(): void {
    const live2d = this.probeOptional<Live2dServiceSeam>(SERVICE_KEY_LIVE2D)
    if (live2d === undefined) {
      this.disposeLive2dAddon?.()
      this.disposeLive2dAddon = null
      this.overlayServer.updateLive2dState(null)
      return
    }
    if (this.disposeLive2dAddon !== null) return
    if (typeof live2d.getWebglState === 'function') {
      this.overlayServer.updateLive2dState(live2d.getWebglState())
    }
    if (typeof live2d.subscribeState === 'function') {
      this.disposeLive2dAddon = live2d.subscribeState((frame) => {
        this.overlayServer.pushLive2dFrame(frame)
      })
    } else {
      this.disposeLive2dAddon = () => {}
    }
  }

  private async readLive2dWebglAsset(routePath: string): Promise<Response> {
    const live2d = this.probeOptional<Live2dServiceSeam>(SERVICE_KEY_LIVE2D)
    if (live2d === undefined || typeof live2d.serveWebglAsset !== 'function') {
      return new Response(LIVE2D_OFFLINE_RESPONSE_TEXT, {
        status: HTTP_STATUS_SERVICE_UNAVAILABLE,
        headers: {
          'Content-Type': CONTENT_TYPE_TEXT_PLAIN,
          'Cache-Control': CACHE_CONTROL_NO_STORE,
        },
      })
    }
    return live2d.serveWebglAsset(routePath)
  }

  private syncBililiveDelegation(): void {
    const bililive = this.probeOptional<BililiveServiceSeam>(SERVICE_KEY_BILILIVE)
    if (bililive !== undefined) {
      for (const room of bililive.getRooms()) {
        if (room.roomId.length > 0 && room.id.length > 0) {
          this.botIdByRoomId.set(room.roomId, room.id)
        }
      }
    }

    if (!this.config.batcher.enabled) {
      this.disposeAllFusionDelegations()
      return
    }
    const fusion = this.probeOptional<BotAgentFusionApi>(SERVICE_KEY_FUSION)
    if (fusion === undefined) {
      this.disposeAllFusionDelegations()
      return
    }
    if (bililive === undefined) return
    for (const room of bililive.getRooms()) {
      if (room.roomId.length > 0) {
        this.ensureFusionChannelDelegated(room.id, room.roomId)
      }
    }
  }

  private enrichEventBotId(event: LiveNormalizedEvent): LiveNormalizedEvent {
    if (event.botId !== undefined && event.botId.length > 0) {
      this.botIdByRoomId.set(event.roomId, event.botId)
      return event
    }
    const resolved = this.resolveBotIdForRoom(event.roomId)
    if (resolved === undefined || resolved.length === 0) return event
    return Object.freeze({ ...event, botId: resolved })
  }

  private resolveBotIdForRoom(roomId: string): string | undefined {
    const cached = this.botIdByRoomId.get(roomId)
    if (cached !== undefined && cached.length > 0) return cached

    const bililive = this.probeOptional<BililiveServiceSeam>(SERVICE_KEY_BILILIVE)
    if (bililive !== undefined) {
      const matchedRoom = bililive.getRooms().find((room) => room.roomId === roomId)
      if (matchedRoom !== undefined && matchedRoom.id.length > 0) {
        this.botIdByRoomId.set(roomId, matchedRoom.id)
        return matchedRoom.id
      }
    }

    const protocol = this.probeOptional<ProtocolService>(SERVICE_KEY_PROTOCOL)
    if (protocol !== undefined && typeof protocol.listBots === 'function') {
      const bililiveBots = protocol
        .listBots()
        .filter((bot) => bot.platform === BILILIVE_PLATFORM_KEY)
      const exactMatch = bililiveBots.find((bot) => {
        const candidateRoomId = (bot as unknown as { readonly roomId?: unknown }).roomId
        return candidateRoomId === roomId || bot.user?.id === roomId
      })
      const chosen = exactMatch ?? (bililiveBots.length === 1 ? bililiveBots[0] : undefined)
      if (chosen !== undefined && chosen.botId.length > 0) {
        this.botIdByRoomId.set(roomId, chosen.botId)
        return chosen.botId
      }
    }

    return undefined
  }

  private ensureFusionChannelDelegated(botId: string, roomId: string): void {
    const fusion = this.probeOptional<BotAgentFusionApi>(SERVICE_KEY_FUSION)
    if (fusion === undefined) return
    const key = `${botId}${FUSION_TARGET_KEY_DELIMITER}${roomId}`
    if (this.delegatedFusionTargets.has(key)) return
    const dispose = fusion.attachChannel({
      target: {
        platform: BILILIVE_PLATFORM_KEY,
        botId,
        channelId: roomId,
        isDirect: false,
      },
      mode: FusionOrchestrationMode.DELEGATED,
    })
    this.delegatedFusionTargets.set(key, dispose)
  }

  private syncJukeboxSnapshot(): void {
    const jukebox = this.probeOptional<JukeboxServiceSeam>(SERVICE_KEY_JUKEBOX)
    if (jukebox === undefined) return
    this.overlayServer.updateJukeboxSnapshot(jukebox.getSnapshot())
  }

  private teardownAllOptionalAddons(): void {
    this.disposeAgentAddon?.()
    this.disposeAgentAddon = null
    this.disposeWebuiAddon?.()
    this.disposeWebuiAddon = null
    this.boundWebui = null
    this.disposeAudioAddon?.()
    this.disposeAudioAddon = null
    this.disposeLive2dAddon?.()
    this.disposeLive2dAddon = null
    this.disposeAllFusionDelegations()
  }

  private disposeAllFusionDelegations(): void {
    for (const dispose of this.delegatedFusionTargets.values()) {
      dispose()
    }
    this.delegatedFusionTargets.clear()
  }

  private resolveDefaultRoomId(): string {
    const bililive = this.probeOptional<BililiveServiceSeam>(SERVICE_KEY_BILILIVE)
    const rooms = bililive?.getRooms() ?? []
    const onlineRoom = rooms.find((room) => room.roomId.length > 0)
    return onlineRoom?.roomId ?? ''
  }

  private async sendBililiveDanmaku(roomId: string, text: string): Promise<void> {
    const bililive = this.probeOptional<BililiveServiceSeam>(SERVICE_KEY_BILILIVE)
    if (bililive === undefined) return
    await bililive.sendDanmaku(roomId, text)
  }

  private async applyLive2dEmotion(emotionKey: string): Promise<void> {
    this.overlayServer.updateStatus({ emotion: emotionKey })
    const live2d = this.probeOptional<Live2dServiceSeam>(SERVICE_KEY_LIVE2D)
    if (live2d === undefined) return
    await live2d.applyEmotion(emotionKey)
  }

  private createInstantRuleActionDispatcher(isHighPriority: boolean): InstantRuleActionDispatcher {
    return {
      sendDanmaku: (roomId, text) => this.sendBililiveDanmaku(roomId, text),
      speakTts: async ({ text, emotion }) => {
        const tts = this.probeOptional<TtsServiceSeam>(SERVICE_KEY_TTS)
        if (tts === undefined) return
        await tts.speak({
          text,
          emotion,
          channelId: this.config.persona.ttsChannelOverride ?? undefined,
          ...(isHighPriority ? { interrupt: true } : {}),
        })
      },
      applyEmotion: (emotionKey) => this.applyLive2dEmotion(emotionKey),
      playMotion: async (motionName) => {
        const live2d = this.probeOptional<Live2dServiceSeam>(SERVICE_KEY_LIVE2D)
        if (live2d === undefined) return
        await live2d.playMotion(motionName)
      },
      showSubtitle: async ({ text, emotion }) => {
        await this.triChannel.publishSubtitle(text, emotion ?? null)
      },
    }
  }

  private createTriChannelSinks() {
    return {
      sendDanmaku: (roomId: string, chunk: string) => this.sendBililiveDanmaku(roomId, chunk),
      applyEmotion: (emotionKey: string) => this.applyLive2dEmotion(emotionKey),
      showLive2dDisplay: async (payload: {
        readonly text: string
        readonly emotion?: string
        readonly durationMs: number
      }) => {
        const live2d = this.probeOptional<Live2dServiceSeam>(SERVICE_KEY_LIVE2D)
        if (live2d === undefined) return
        await live2d.showDisplay(payload)
      },
      showSubtitleOverlay: (payload: {
        readonly text: string
        readonly emotion: string | null
        readonly durationMs: number
      }) => {
        const moderated = this.serviceCtx.runtime.moderateOutboundText(payload.text)
        if (moderated.isBlocked) {
          this.overlayServer.clearSubtitle()
          return
        }
        this.overlayServer.showSubtitle(moderated.text, payload.emotion)
      },
      clearSubtitleOverlay: () => {
        this.overlayServer.clearSubtitle()
      },
      speakTts: async (params: {
        readonly text: string
        readonly emotion?: string
        readonly channelId?: string
        readonly interrupt?: boolean
        readonly signal?: AbortSignal
      }) => {
        const tts = this.probeOptional<TtsServiceSeam>(SERVICE_KEY_TTS)
        if (tts === undefined) return
        await tts.speak(params)
      },
      stopTts: async () => {
        const tts = this.probeOptional<TtsServiceSeam>(SERVICE_KEY_TTS)
        if (tts === undefined) return
        const stopPromise = tts.stopCurrent?.()
        const clearPromise = tts.clearQueue?.()
        await Promise.all([stopPromise, clearPromise])
      },
    }
  }

  private probeOptional<TService>(serviceKey: string): TService | undefined {
    return this.serviceCtx.get(serviceKey, true) as TService | undefined
  }
}

/**
 * Factory producing a {@link LiveStudioService} subclass pre-bound to deterministic test
 * dependencies while preserving Cordis `Service` static metadata (`provide`, `inject`, `Config`).
 *
 * @param deps - Injectable clock, scheduler, and pacing overrides.
 * @returns Cordis-mountable `Service` constructor class.
 */
export function createLiveStudioServiceClass(
  deps: LiveStudioServiceDeps,
): typeof LiveStudioService {
  return class ConfiguredLiveStudioService extends LiveStudioService {
    constructor(ctx: Context, config: LiveStudioPluginConfigInput = {}) {
      super(ctx, config, deps)
    }
  }
}
