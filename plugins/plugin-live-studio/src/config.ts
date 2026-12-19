/**
 * Configuration schemas, canonical constants, domain models, cross-plugin structural seams,
 * and `@elysia-ai/kernel` module augmentations for `@elysia-ai/plugin-live-studio`.
 */

import type { Disposable } from '@elysia-ai/kernel'
import type { Hono } from 'hono'
import { z } from 'zod'

/** Canonical workspace package identifier for `@elysia-ai/plugin-live-studio`. */
export const LIVE_STUDIO_PACKAGE_NAME = '@elysia-ai/plugin-live-studio' as const

/** Authoritative Cordis service key exposed on `ctx.liveStudio`. */
export const LIVE_STUDIO_SERVICE_KEY = 'liveStudio' as const

/** Plugin identifier registered across WebUI slots, public apps, and diagnostics. */
export const LIVE_STUDIO_PLUGIN_ID = 'plugin-live-studio' as const

/** Plugin migration short name producing `live_studio__*` table isolation (`plugin:live_studio`). */
export const LIVE_STUDIO_PLUGIN_SHORT_NAME = 'live_studio' as const

/** Platform identifier handled exclusively by LiveStudio at middleware order `490`. */
export const BILILIVE_PLATFORM_KEY = 'bililive' as const

/** Canonical Agent tool name allowing the model to stay silent for a batch. */
export const STAY_SILENT_TOOL_NAME = 'live.stay_silent' as const

/** Default quiet debounce window in milliseconds for normal-density batching. */
export const DEFAULT_BATCH_QUIET_MS = 1_200

/** Minimum permitted quiet debounce window in milliseconds. */
export const MIN_BATCH_QUIET_MS = 300

/** Maximum permitted quiet debounce window in milliseconds. */
export const MAX_BATCH_QUIET_MS = 10_000

/** Default maximum batch wait duration in milliseconds. */
export const DEFAULT_BATCH_MAX_WAIT_MS = 6_000

/** Minimum permitted maximum batch wait duration in milliseconds. */
export const MIN_BATCH_MAX_WAIT_MS = 1_000

/** Maximum permitted maximum batch wait duration in milliseconds. */
export const MAX_BATCH_MAX_WAIT_MS = 30_000

/** Default maximum events included in a single Agent batch prompt. */
export const DEFAULT_MAX_BATCH_EVENTS = 15

/** Minimum permitted events per batch. */
export const MIN_BATCH_EVENTS = 1

/** Maximum permitted events per batch. */
export const MAX_BATCH_EVENTS = 100

/** Default events-per-minute threshold activating high-density throttling. */
export const DEFAULT_HIGH_DENSITY_THRESHOLD_PER_MIN = 60

/** Minimum permitted high-density threshold (events per minute). */
export const MIN_HIGH_DENSITY_THRESHOLD_PER_MIN = 10

/** Default minimum interval between Agent turns during high-density bursts. */
export const DEFAULT_HIGH_DENSITY_MIN_INTERVAL_MS = 8_000

/** Minimum permitted high-density flush interval in milliseconds. */
export const MIN_HIGH_DENSITY_MIN_INTERVAL_MS = 1_000

/** Default maximum characters per outbound Bilibili danmaku message. */
export const DEFAULT_DANMAKU_MAX_CHARS = 30

/** Minimum permitted danmaku character limit. */
export const MIN_DANMAKU_MAX_CHARS = 10

/** Maximum permitted danmaku character limit. */
export const MAX_DANMAKU_MAX_CHARS = 40

/** Default minimum OBS subtitle display duration in milliseconds. */
export const DEFAULT_SUBTITLE_MIN_DURATION_MS = 3_500

/** Minimum permitted OBS subtitle display duration in milliseconds. */
export const MIN_SUBTITLE_MIN_DURATION_MS = 1_000

/** Canonical Bilibili guard tier numbers (`1` Governor > `2` Admiral > `3` Captain > `0` None). */
export const BililiveGuardLevel = {
  NONE: 0,
  GOVERNOR: 1,
  ADMIRAL: 2,
  CAPTAIN: 3,
} as const

/** Union of all valid {@link BililiveGuardLevel} numeric literals. */
export type BililiveGuardLevel = (typeof BililiveGuardLevel)[keyof typeof BililiveGuardLevel]

/** Union of paid Bilibili guard tier levels (`1` Governor, `2` Admiral, `3` Captain). */
export type BililivePaidGuardLevel =
  | typeof BililiveGuardLevel.GOVERNOR
  | typeof BililiveGuardLevel.ADMIRAL
  | typeof BililiveGuardLevel.CAPTAIN

const GUARD_LEVEL_LABEL_BY_TIER: Readonly<Record<BililivePaidGuardLevel, string>> = {
  [BililiveGuardLevel.GOVERNOR]: '总督',
  [BililiveGuardLevel.ADMIRAL]: '提督',
  [BililiveGuardLevel.CAPTAIN]: '舰长',
}

/**
 * Resolve a human-readable Chinese display label for a Bilibili guard level (`1`/`2`/`3`).
 *
 * @param guardLevel - Raw guard tier number (`0`..`3` or `undefined`).
 * @param fallback - Value returned when `guardLevel` is absent or `0` (defaults to `''`).
 * @returns Display label (`'总督'` / `'提督'` / `'舰长'`) or `fallback`.
 */
export function formatGuardLevelName(guardLevel: number | undefined, fallback = ''): string {
  if (
    guardLevel === BililiveGuardLevel.GOVERNOR ||
    guardLevel === BililiveGuardLevel.ADMIRAL ||
    guardLevel === BililiveGuardLevel.CAPTAIN
  ) {
    return GUARD_LEVEL_LABEL_BY_TIER[guardLevel]
  }
  return fallback
}

/**
 * Canonical OBS read-only overlay view identifiers aligned with `66-plugin-live-studio.md`.
 */
export const OverlayViewKind = {
  DANMAKU: 'danmaku',
  SUBTITLE: 'subtitle',
  JUKEBOX: 'jukebox',
  STATUS: 'status',
  LIVE2D: 'live2d',
} as const

/** Union of all valid {@link OverlayViewKind} string literals. */
export type OverlayViewKind = (typeof OverlayViewKind)[keyof typeof OverlayViewKind]

/** Frozen list of all canonical {@link OverlayViewKind} values. */
export const ALL_OVERLAY_VIEWS: readonly OverlayViewKind[] = Object.freeze([
  OverlayViewKind.DANMAKU,
  OverlayViewKind.SUBTITLE,
  OverlayViewKind.JUKEBOX,
  OverlayViewKind.STATUS,
  OverlayViewKind.LIVE2D,
])

/**
 * Supported live event types matched by `InstantRuleEngine` and persisted in
 * `live_studio__instant_rules.event_type`.
 */
export const InstantRuleEventType = {
  DANMAKU: 'danmaku',
  GIFT: 'gift',
  SUPERCHAT: 'superchat',
  GUARD: 'guard',
  ENTER: 'enter',
  FOLLOW: 'follow',
  SHARE: 'share',
  LIKE: 'like',
  LIVE_START: 'liveStart',
} as const

/** Union of all valid {@link InstantRuleEventType} values. */
export type InstantRuleEventType = (typeof InstantRuleEventType)[keyof typeof InstantRuleEventType]

/** Frozen list of all valid {@link InstantRuleEventType} values. */
export const ALL_INSTANT_RULE_EVENT_TYPES: readonly InstantRuleEventType[] = Object.freeze([
  InstantRuleEventType.DANMAKU,
  InstantRuleEventType.GIFT,
  InstantRuleEventType.SUPERCHAT,
  InstantRuleEventType.GUARD,
  InstantRuleEventType.ENTER,
  InstantRuleEventType.FOLLOW,
  InstantRuleEventType.SHARE,
  InstantRuleEventType.LIKE,
  InstantRuleEventType.LIVE_START,
])

/**
 * Exact non-danmaku Cordis event names subscribed by `@elysia-ai/plugin-live-studio` (zero wildcards).
 */
export const LiveStudioInboundEventName = {
  BILILIVE_GIFT: 'bililive/gift',
  BILILIVE_SUPERCHAT: 'bililive/superchat',
  BILILIVE_GUARD: 'bililive/guard',
  BILILIVE_ENTER: 'bililive/enter',
  BILILIVE_FOLLOW: 'bililive/follow',
  BILILIVE_SHARE: 'bililive/share',
  BILILIVE_LIKE: 'bililive/like',
  BILILIVE_LIVE_START: 'bililive/live-start',
  BILILIVE_LIVE_END: 'bililive/live-end',
  BILILIVE_ONLINE: 'bililive/online',
  JUKEBOX_QUEUE_CHANGED: 'jukebox/queue-changed',
  JUKEBOX_TRACK_STARTED: 'jukebox/track-started',
} as const

/**
 * Synchronous Zod v4 schema for {@link LiveStudioPluginConfig} batcher tuning.
 */
export const LiveStudioBatcherConfigSchema = z
  .object({
    enabled: z.boolean().default(true).meta({
      title: '启用高密度弹幕自适应攒批',
      description: '将短时间内的多条弹幕合并为一次 AI 思考请求以节省 Token 并保持流畅节奏',
    }),
    quietMs: z
      .number()
      .int()
      .min(MIN_BATCH_QUIET_MS)
      .max(MAX_BATCH_QUIET_MS)
      .default(DEFAULT_BATCH_QUIET_MS)
      .meta({
        title: '静默触发窗口',
        description: '无新弹幕到达该时长后立即提交当前批次',
        unit: 'ms',
        visibleWhen: { field: 'batcher.enabled', op: 'eq', value: true },
      }),
    maxWaitMs: z
      .number()
      .int()
      .min(MIN_BATCH_MAX_WAIT_MS)
      .max(MAX_BATCH_MAX_WAIT_MS)
      .default(DEFAULT_BATCH_MAX_WAIT_MS)
      .meta({
        title: '最大攒批等待时长',
        unit: 'ms',
        visibleWhen: { field: 'batcher.enabled', op: 'eq', value: true },
      }),
    maxBatchEvents: z
      .number()
      .int()
      .min(MIN_BATCH_EVENTS)
      .max(MAX_BATCH_EVENTS)
      .default(DEFAULT_MAX_BATCH_EVENTS)
      .meta({
        title: '单批最大事件条数',
        visibleWhen: { field: 'batcher.enabled', op: 'eq', value: true },
      }),
    highDensityThresholdPerMin: z
      .number()
      .int()
      .min(MIN_HIGH_DENSITY_THRESHOLD_PER_MIN)
      .default(DEFAULT_HIGH_DENSITY_THRESHOLD_PER_MIN)
      .meta({
        title: '高密度弹幕阈值（条/分钟）',
        advanced: true,
        visibleWhen: { field: 'batcher.enabled', op: 'eq', value: true },
      }),
    highDensityMinIntervalMs: z
      .number()
      .int()
      .min(MIN_HIGH_DENSITY_MIN_INTERVAL_MS)
      .default(DEFAULT_HIGH_DENSITY_MIN_INTERVAL_MS)
      .meta({
        title: '高密度最小响应间隔',
        unit: 'ms',
        advanced: true,
        visibleWhen: { field: 'batcher.enabled', op: 'eq', value: true },
      }),
  })
  .strict()
  .meta({ title: '弹幕攒批调度' })

/**
 * Synchronous Zod v4 schema for tri-channel live output settings.
 */
export const LiveStudioOutputConfigSchema = z
  .object({
    enableDanmakuReply: z.boolean().default(true).meta({
      title: '同步发送直播间弹幕回复',
    }),
    danmakuMaxChars: z
      .number()
      .int()
      .min(MIN_DANMAKU_MAX_CHARS)
      .max(MAX_DANMAKU_MAX_CHARS)
      .default(DEFAULT_DANMAKU_MAX_CHARS)
      .meta({
        title: '单条弹幕截断长度',
        visibleWhen: { field: 'output.enableDanmakuReply', op: 'eq', value: true },
      }),
    enableTts: z.boolean().default(true).meta({
      title: '同步触发 TTS 语音播报',
    }),
    enableLive2dEmotion: z.boolean().default(true).meta({
      title: '同步联动 Live2D 表情/动作',
    }),
    enableSubtitleOverlay: z.boolean().default(true).meta({
      title: '同步推送 OBS 字幕叠加层',
    }),
    subtitleMinDurationMs: z
      .number()
      .int()
      .min(MIN_SUBTITLE_MIN_DURATION_MS)
      .default(DEFAULT_SUBTITLE_MIN_DURATION_MS)
      .meta({
        title: '字幕最短停留时长',
        unit: 'ms',
        visibleWhen: { field: 'output.enableSubtitleOverlay', op: 'eq', value: true },
      }),
  })
  .strict()
  .meta({ title: '三通道同步表达' })

/**
 * Synchronous Zod v4 schema for live persona and model override settings.
 */
export const LiveStudioPersonaConfigSchema = z
  .object({
    agentModelId: z
      .string()
      .default('')
      .meta({
        title: '直播专用模型覆盖',
        description: '留空使用 Agent 默认模型；可从已配置的模型提供方下拉选择',
        optionsSource: { rpc: 'llm/listModels', labelField: 'displayName', valueField: 'id' },
      }),
    systemPromptOverride: z.string().default('').meta({
      title: '直播间专属人设 Prompt 覆盖',
      description: '填写后将追加/覆盖直播互动时的角色口吻指令',
      widget: 'textarea',
    }),
    ttsChannelOverride: z.string().nullable().default(null).meta({
      title: '直播专用 TTS 通道覆盖',
      description: '留空（null）跟随 TTS 插件默认激活通道',
    }),
  })
  .strict()
  .meta({ title: '直播人设与模型覆盖' })

/**
 * Authoritative synchronous Zod v4 plugin configuration schema for `@elysia-ai/plugin-live-studio`.
 * All nested object defaults strictly use `.prefault({})` per Zod v4 conventions.
 */
export const LiveStudioPluginConfig = z
  .object({
    batcher: LiveStudioBatcherConfigSchema.prefault({}).meta({ group: 'batcher' }),
    output: LiveStudioOutputConfigSchema.prefault({}).meta({ group: 'output' }),
    persona: LiveStudioPersonaConfigSchema.prefault({}).meta({ group: 'persona' }),
  })
  .strict()
  .meta({
    title: '直播间认知编排与导播台配置',
    description: '配置高密度弹幕攒批策略、弹幕/语音/Live2D/字幕三通道同步输出及直播专属模型人设',
    uiGroups: [
      {
        id: 'persona',
        title: '直播人设与模型',
        description: '指定直播专用大模型、人设提示词与语音通道',
      },
      {
        id: 'output',
        title: '三通道同步输出',
        description: '控制弹幕、TTS 语音、Live2D 与 OBS 字幕联动开关',
      },
      {
        id: 'batcher',
        title: '弹幕攒批调度',
        description: '控制高频弹幕合并窗口与限流间隔',
        collapsed: true,
      },
    ],
  })
  .prefault({})

/** Validated configuration type inferred from {@link LiveStudioPluginConfig}. */
export type LiveStudioPluginConfig = z.infer<typeof LiveStudioPluginConfig>

/** Raw configuration input accepted by {@link LiveStudioPluginConfig}. */
export type LiveStudioPluginConfigInput = z.input<typeof LiveStudioPluginConfig>

/**
 * Parameters accepted by {@link LiveStudioServiceApi.issueOverlayToken}.
 */
export interface IssueOverlayTokenParams {
  readonly label: string
  readonly views: readonly OverlayViewKind[]
  readonly expiresAt?: number | null
  readonly style?: Readonly<Record<string, string | number | boolean>>
}

/**
 * Issued overlay token receipt containing the one-time raw `otk_*` token string.
 */
export interface IssuedOverlayToken {
  readonly id: string
  readonly rawToken: string
}

/**
 * Parameters accepted by {@link LiveStudioServiceApi.triggerManualSpeak}.
 */
export interface TriggerManualSpeakParams {
  readonly text: string
  readonly emotion?: string
  readonly sendDanmaku?: boolean
  readonly roomId?: string
  readonly interrupt?: boolean
}

/**
 * Runtime diagnostics snapshot returned by {@link LiveStudioServiceApi.getRuntimeStats}.
 */
export interface LiveStudioRuntimeStats {
  readonly aiPaused: boolean
  readonly pendingBatchEvents: number
  readonly connectedOverlays: number
}

/**
 * Normalized viewer snapshot aligned 100% with `adapter-bililive`'s `LiveViewerSnapshot`.
 */
export interface LiveViewerInfo {
  readonly userId: string
  readonly viewerNo: number
  readonly name: string
  readonly avatarUrl?: string
  readonly guardLevel: 0 | 1 | 2 | 3
  readonly isAdmin: boolean
  readonly isAnchor: boolean
  readonly medal?: {
    readonly name: string
    readonly level: number
    readonly wearing: boolean
  }
}

/**
 * Unified normalized live event structure consumed by `InstantRuleEngine` and `AdaptiveBatcher`.
 */
export interface LiveNormalizedEvent {
  readonly eventId: string
  readonly eventType: InstantRuleEventType
  readonly roomId: string
  readonly sessionId: string | null
  readonly timestamp: number
  readonly viewer?: LiveViewerInfo
  readonly text?: string
  readonly giftId?: number
  readonly giftName?: string
  readonly giftCount?: number
  readonly isPaid?: boolean
  readonly priceFen?: number
  readonly guardLevel?: 1 | 2 | 3
  readonly guardCount?: number
  readonly guardUnit?: string
  readonly scId?: string
  readonly scDurationSec?: number
  readonly likeCount?: number
  readonly liveTitle?: string
  readonly botId?: string
  readonly isMentionedSelf?: boolean
}

// ═══════════════════════════════════════════════════════════════════════════
// Cross-plugin structural seams (L6 plugins never import sibling plugins or webui)
// ═══════════════════════════════════════════════════════════════════════════

/** Structural snapshot matching `adapter-bililive` `BililiveRoomState`. */
export interface BililiveRoomStateSeam {
  readonly id: string
  readonly roomId: string
  readonly mode: 'open' | 'hybrid' | 'web'
  readonly status: 'stopped' | 'starting' | 'online' | 'reconnecting' | 'degraded' | 'error'
  readonly reasonCode?: string
  readonly activeSessionId: string | null
  readonly onlineCount: number
  readonly canSendDanmaku: boolean
}

/** Structural seam matching `ctx.bililive` (`BililiveServiceApi`). */
export interface BililiveServiceSeam {
  getRooms(): readonly BililiveRoomStateSeam[]
  getActiveSession(
    roomId: string,
  ): Promise<{ readonly id: string; readonly startedAt: number } | null>
  sendDanmaku(
    roomId: string,
    text: string,
  ): Promise<{ readonly ok: boolean; readonly error?: string }>
}

/** Structural frame matching `plugin-audio` `AudioLevelsFrame`. */
export interface AudioLevelsFrameSeam {
  readonly music: { readonly rms: number; readonly peak: number }
  readonly voice: { readonly rms: number; readonly peak: number }
  readonly ts: number
}

/** Structural seam matching `ctx.audio` (`AudioServiceApi`). */
export interface AudioServiceSeam {
  readonly connected: boolean
  subscribeLevels(listener: (frame: AudioLevelsFrameSeam) => void): Disposable
}

/** Structural WebGL Live2D state snapshot matching `plugin-live2d` `Live2dWebglStatePayload`. */
export interface Live2dOverlayStateSeam {
  readonly backend: 'webgl-cubism' | 'webgl-preview'
  readonly sdkAvailable: boolean
  readonly connected: boolean
  readonly clientCount: number
  readonly model: {
    readonly loaded: boolean
    readonly backend: 'webgl-cubism' | 'webgl-preview'
    readonly path: string
    readonly expressions: readonly string[]
    readonly motions: readonly string[]
    readonly currentExpression: string | null
    readonly fps: number
    readonly features: readonly string[]
    readonly diagnostics: readonly string[]
  }
  readonly assets: {
    readonly relativeModelPath: string
    readonly moc3RelPath: string
    readonly textureRelPaths: readonly string[]
    readonly expressionFiles: Readonly<Record<string, string>>
    readonly motionFiles: Readonly<Record<string, string>>
  } | null
  readonly activeMotion: string
  readonly mouthOpenY: number
  readonly transform: {
    readonly scale: number
    readonly offsetX: number
    readonly offsetY: number
  }
  readonly stage: {
    readonly windX: number
    readonly bgMode: 'transparent' | 'color' | 'image'
    readonly bgColor: string
    readonly bgAlpha: number
    readonly bgImage: string
    readonly fpsOverlay: boolean
  }
  readonly interactionLocked: boolean
  readonly subtitle: {
    readonly text: string
    readonly style: string
    readonly emotion: string | null
    readonly expiresAt: number | null
    readonly updatedAt: number
  } | null
  readonly updatedAt: number
}

/** Structural incremental push frame matching `plugin-live2d` `Live2dWebglPushFrame`. */
export type Live2dOverlayPushFrameSeam =
  | { readonly type: 'snapshot'; readonly state: Live2dOverlayStateSeam }
  | { readonly type: 'lipSync'; readonly mouthOpenY: number; readonly ts: number }
  | {
      readonly type: 'expression'
      readonly currentExpression: string | null
      readonly updatedAt: number
    }
  | { readonly type: 'motion'; readonly activeMotion: string; readonly updatedAt: number }
  | {
      readonly type: 'subtitle'
      readonly subtitle: Live2dOverlayStateSeam['subtitle']
    }
  | {
      readonly type: 'stage'
      readonly stage: Live2dOverlayStateSeam['stage']
      readonly transform: Live2dOverlayStateSeam['transform']
      readonly interactionLocked: boolean
      readonly updatedAt: number
    }

/** Structural seam matching `ctx.live2d` (`Live2dServiceApi`). */
export interface Live2dServiceSeam {
  readonly connected: boolean
  applyEmotion(emotionKey: string): Promise<void>
  setExpression?(name: string): Promise<void>
  playMotion(name: string): Promise<void>
  showDisplay(payload: {
    readonly text: string
    readonly style?: string
    readonly emotion?: string
    readonly durationMs?: number
  }): Promise<void>
  getWebglState?(): Live2dOverlayStateSeam
  subscribeState?(listener: (frame: Live2dOverlayPushFrameSeam) => void): Disposable
  serveWebglAsset?(routePath: string): Promise<Response>
}

/** Structural seam matching `ctx.tts` (`TtsServiceApi`). */
export interface TtsServiceSeam {
  speak(options: {
    readonly text: string
    readonly channelId?: string
    readonly emotion?: string
    readonly speed?: number
    readonly interrupt?: boolean
    readonly priority?: number
    readonly signal?: AbortSignal
  }): Promise<{ readonly utteranceId: string; readonly queuedSentences: number }>
  stopCurrent?(): Promise<void>
  clearQueue?(): Promise<void>
}

/** Structural queue item matching `plugin-jukebox` `JukeboxQueueItem`. */
export interface JukeboxQueueItemSeam {
  readonly id: string
  readonly position: number
  readonly source: string
  readonly songId: string
  readonly title: string
  readonly artist: string
  readonly album: string
  readonly durationMs: number
  readonly coverUrl: string
  readonly userId: string
  readonly viewerNo: number | null
  readonly userName: string
  readonly isIdle: boolean
  readonly priority: number
  readonly requestedAt: number
  readonly state: 'pending' | 'playing'
}

/** Structural snapshot matching `ctx.jukebox.getSnapshot()`. */
export interface JukeboxSnapshotSeam {
  readonly current: JukeboxQueueItemSeam | null
  readonly queue: readonly JukeboxQueueItemSeam[]
  readonly paused: boolean
}

/** Structural seam matching `ctx.jukebox` (`JukeboxServiceApi`). */
export interface JukeboxServiceSeam {
  getSnapshot(): JukeboxSnapshotSeam
}

/** Structural HTTP upgrade request shape matching `@elysia-ai/webui` `PublicAppWsUpgradeContext`. */
export interface WebuiPublicAppUpgradeContextSeam {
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
}

/** Structural options matching `WebuiService.registerPublicApp(basePath, subApp, options)`. */
export interface WebuiPublicAppOptionsSeam {
  readonly pluginId: string
  readonly onUpgrade?: (upgradeCtx: WebuiPublicAppUpgradeContextSeam) => void | Promise<void>
  readonly frameAncestors?: readonly string[]
}

/** Structural slot descriptor matching `WebuiService.registerSlot(slot)`. */
export interface WebuiSlotRegistrationSeam {
  readonly pluginId: string
  readonly slotId: string
  readonly targetSlot: string
  readonly title: string
  readonly order?: number
  readonly assetHash: string
  readonly kind: 'schema-widget' | 'mcp-app'
  readonly mcpAppId?: string
}

/** Structural MCP App registration descriptor matching `WebuiService.registerMcpApp(app)`. */
export interface WebuiMcpAppRegistrationSeam {
  readonly pluginId: string
  readonly appId: string
  readonly title: string
  readonly assetDir: string
  readonly entryHtml?: string
  readonly allowedRpcs: readonly string[]
  readonly assetHash: string
  readonly bundleMode?: 'singlefile' | 'esm'
  readonly cspWhitelist?: {
    readonly scriptSrc?: readonly string[]
    readonly styleSrc?: readonly string[]
    readonly imgSrc?: readonly string[]
    readonly fontSrc?: readonly string[]
  }
}

/** Structural RPC registration descriptor matching `WebuiService.registerRpc(spec)`. */
export interface WebuiRpcMethodSpecSeam<TInput = unknown, TOutput = unknown> {
  readonly namespace: string
  readonly method: string
  readonly summary: string
  readonly access?: 'owner' | 'observer'
  readonly requiresServices?: readonly string[]
  readonly input: z.ZodType<TInput>
  readonly output: z.ZodType<TOutput>
  readonly handler: (input: TInput) => Promise<TOutput> | TOutput
}

/** Structural Data Explorer table descriptor matching `WebuiService.registerExplorerTable(spec)`. */
export interface WebuiExplorerTableRegistrationSeam {
  readonly table: string
  readonly defaultSortColumn: string
  readonly defaultSortDirection?: 'asc' | 'desc'
}

/** Structural nav-page descriptor matching `WebuiService.registerNavPage(spec)`. */
export interface WebuiNavPageRegistrationSeam {
  readonly id: string
  readonly pluginId: string
  readonly targetPlugin?: string
  readonly targetTab?: string
  readonly title: string
  readonly icon?: string
  readonly order?: number
  readonly section?: 'workspace' | 'plugins' | 'system' | 'extensions'
  readonly builtinRoute?: string
}

/** Structural seam matching `ctx.webui` (`WebuiService`). */
export interface WebuiServiceSeam {
  registerPublicApp?(
    basePath: string,
    subApp: Hono,
    options?: WebuiPublicAppOptionsSeam,
  ): Disposable
  registerSlot?(slot: WebuiSlotRegistrationSeam): Disposable
  registerNavPage?(spec: WebuiNavPageRegistrationSeam): Disposable
  registerMcpApp?(app: WebuiMcpAppRegistrationSeam): Disposable
  registerRpc?<TInput, TOutput>(spec: WebuiRpcMethodSpecSeam<TInput, TOutput>): Disposable
  registerExplorerTable?(registration: WebuiExplorerTableRegistrationSeam): Disposable
  broadcastVolatile?(topic: string, payload: unknown): void
}

/**
 * Authoritative public service contract exposed on `ctx.liveStudio`.
 */
export interface LiveStudioServiceApi {
  /** Issue a scoped read-only OBS overlay token (returns one-time raw `otk_*` token). */
  issueOverlayToken(params: IssueOverlayTokenParams): Promise<IssuedOverlayToken>
  /** Revoke an overlay token and immediately disconnect active overlay streams using it. */
  revokeOverlayToken(id: string): Promise<boolean>
  /** Manually broadcast text through the tri-channel pipeline (danmaku, Live2D/subtitle, TTS). */
  triggerManualSpeak(params: TriggerManualSpeakParams): Promise<void>
  /** Synchronously interrupt active subtitle timers, pending danmaku queue, and TTS for one room. */
  interruptRoom(roomId: string): void
  /** Synchronously interrupt active subtitle timers, pending danmaku queues, and TTS across all rooms. */
  interruptAll(): void
  /** Pause or resume AI auto-reply for incoming live batches (instant rules stay active). */
  pauseAiAutoReply(isPaused: boolean): void
  /** Return point-in-time live studio operational telemetry. */
  getRuntimeStats(): LiveStudioRuntimeStats
}

declare module '@elysia-ai/kernel' {
  interface Context {
    /** Official live-streaming cognitive orchestration, instant rules, and OBS overlay service. */
    liveStudio: LiveStudioServiceApi
  }
}
