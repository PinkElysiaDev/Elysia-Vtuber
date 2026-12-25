/**
 * Synchronous Zod v4 configuration schemas, canonical Live2D domain contracts,
 * structured error helpers, and parameter validators for `@elysia-ai/plugin-live2d`.
 */

import path from 'node:path'
import { type Disposable, ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import { z } from 'zod'

/** Canonical workspace package identifier for `@elysia-ai/plugin-live2d`. */
export const LIVE2D_PACKAGE_NAME = '@elysia-ai/plugin-live2d' as const

/** Authoritative Cordis service key exposed on `ctx.live2d`. */
export const LIVE2D_SERVICE_KEY = 'live2d' as const

/** Public base path registered on `ctx.webui.registerPublicApp` for the WebGL Live2D renderer. */
export const LIVE2D_PUBLIC_BASE_PATH = '/public/plugin-live2d' as const

/** Default loopback host bound by the standalone WebGL Live2D server. */
export const DEFAULT_LIVE2D_HOST = '127.0.0.1'

/** Default loopback TCP port bound by the standalone WebGL Live2D server (`0` for ephemeral). */
export const DEFAULT_LIVE2D_PORT = 19_276

/** Dynamic loopback TCP port (`0`) requesting an OS-assigned ephemeral port. */
export const DYNAMIC_LIVE2D_PORT = 0

/** Minimum valid non-privileged TCP port accepted by {@link Live2dPluginConfig}. */
export const MIN_LIVE2D_PORT = 1_024

/** Maximum valid TCP port accepted by {@link Live2dPluginConfig}. */
export const MAX_LIVE2D_PORT = 65_535

/** Default workspace-relative root directory containing third-party `.model3.json` packages. */
export const DEFAULT_MODELS_DIR = 'data/models'

/** Default workspace-relative whitelist directory for stage background images. */
export const DEFAULT_STAGE_BG_DIR = 'data/live2d_bg'

/** Default workspace-relative directory where `live2dcubismcore.min.js` is cached or placed. */
export const DEFAULT_LIVE2D_SDK_DIR = 'data/live2d_sdk'

/** Canonical filename of the Cubism Core WebGL JS runtime. */
export const CUBISM_CORE_JS_FILENAME = 'live2dcubismcore.min.js' as const

/** Default official Live2D Cubism Core WebGL runtime download URL. */
export const DEFAULT_CUBISM_CORE_URL =
  'https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js' as const

/** Default timeout in milliseconds for auto-downloading `live2dcubismcore.min.js`. */
export const DEFAULT_CUBISM_SDK_DOWNLOAD_TIMEOUT_MS = 15_000

/** Minimum supported lip-sync gain multiplier (`0.2`). */
export const MIN_LIP_SYNC_GAIN = 0.2

/** Maximum supported lip-sync gain multiplier (`4`). */
export const MAX_LIP_SYNC_GAIN = 4

/** Default lip-sync gain multiplier (`1.8`). */
export const DEFAULT_LIP_SYNC_GAIN = 1.8

/** Minimum stage background opacity (`0`). */
export const MIN_BG_ALPHA = 0

/** Maximum stage background opacity (`1`). */
export const MAX_BG_ALPHA = 1

/** Default stage background opacity (`0`). */
export const DEFAULT_BG_ALPHA = 0

/** Default stage background hex color (`#000000`). */
export const DEFAULT_BG_COLOR = '#000000'

/** Regular expression validating six-digit `#RRGGBB` stage background hex colors. */
export const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/

/** Minimum model affine scale factor (`0.05`). */
export const MIN_SCALE_FACTOR = 0.05

/** Maximum model affine scale factor (`10`). */
export const MAX_SCALE_FACTOR = 10

/** Default model affine scale factor (`1`). */
export const DEFAULT_SCALE_FACTOR = 1

/** Exact Cordis event name emitted when the WebGL Live2D hub lifecycle state transitions. */
export const LIVE2D_EVENT_EXECUTOR_STATE = 'live2d/executor-state' as const

/** Exact Cordis event name emitted after a Live2D model finishes loading. */
export const LIVE2D_EVENT_MODEL_LOADED = 'live2d/model-loaded' as const

/** Exact Cordis event name emitted when an unlocked viewer reports a user-driven stage/transform change. */
export const LIVE2D_EVENT_STAGE_CHANGED = 'live2d/stage-changed' as const

const BG_COLOR_ERROR_MESSAGE = '背景颜色必须为 #RRGGBB 六位十六进制格式'
const CUBISM_CORE_URL_PROTOCOL_ERROR = 'Cubism Core 下载地址必须使用 http:// 或 https:// 协议'
const DEFAULT_VALIDATION_ERROR = 'validation failed'
const STAGE_PATCH_LABEL = 'stage'
const TRANSFORM_PATCH_LABEL = 'transform'
const DEFAULT_WIND_X = 0
const DEFAULT_AXIS_OFFSET = 0
const ALLOWED_CUBISM_URL_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:'])
const UI_GROUP_ID_MODEL = 'model'
const UI_GROUP_ID_STAGE = 'stage'
const UI_GROUP_ID_SERVER = 'server'
const UI_GROUP_ORDER_MODEL = 10
const UI_GROUP_ORDER_STAGE = 20
const UI_GROUP_ORDER_SERVER = 30
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413
const HTTP_STATUS_BAD_GATEWAY = 502
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const HTTP_STATUS_GATEWAY_TIMEOUT = 504

/**
 * Honest WebGL Live2D rendering backend modes (`as const`).
 *
 * Reports `webgl-cubism` strictly when user-supplied `live2dcubismcore.min.js` is present
 * inside `sdkDir`; otherwise reports `webgl-preview` (textured WebGL2 preview + mouth meter
 * + subtitles) without claiming full Cubism mesh deformation.
 */
export const Live2dRenderBackend = {
  /** Full WebGL2 Cubism mesh rendering driven by user-provided `sdkDir/live2dcubismcore.min.js`. */
  WEBGL_CUBISM: 'webgl-cubism',
  /** Built-in WebGL2 texture preview + 30Hz mouth meter + subtitle overlay (no Cubism SDK installed). */
  WEBGL_PREVIEW: 'webgl-preview',
} as const

/** Union of supported {@link Live2dRenderBackend} values. */
export type Live2dRenderBackend = (typeof Live2dRenderBackend)[keyof typeof Live2dRenderBackend]

/**
 * Lifecycle states emitted on `live2d/executor-state` (`as const`).
 */
export const Live2dExecutorState = {
  STOPPED: 'stopped',
  ONLINE: 'online',
} as const

/** Union of supported {@link Live2dExecutorState} values. */
export type Live2dExecutorState = (typeof Live2dExecutorState)[keyof typeof Live2dExecutorState]

/**
 * Supported stage background rendering modes (`as const`).
 */
export const Live2dBgMode = {
  TRANSPARENT: 'transparent',
  COLOR: 'color',
  IMAGE: 'image',
} as const

/** Union of supported {@link Live2dBgMode} values. */
export type Live2dBgMode = (typeof Live2dBgMode)[keyof typeof Live2dBgMode]

/**
 * Supported extra model resource kinds injected via `live2d.loadExtra` (`as const`).
 */
export const Live2dExtraAssetType = {
  EXPRESSION: 'expression',
  MOTION: 'motion',
} as const

/** Union of supported {@link Live2dExtraAssetType} values. */
export type Live2dExtraAssetType = (typeof Live2dExtraAssetType)[keyof typeof Live2dExtraAssetType]

/**
 * Structured error codes thrown by `@elysia-ai/plugin-live2d` (`as const`).
 */
export const Live2dErrorCode = {
  INVALID_ARGUMENT: 'RUNTIME_LIVE2D_INVALID_ARGUMENT',
  PATH_ESCAPE: 'RUNTIME_LIVE2D_PATH_ESCAPE',
  RESOURCE_LIMIT: 'RUNTIME_LIVE2D_RESOURCE_LIMIT',
  INVALID_MODEL: 'RUNTIME_LIVE2D_INVALID_MODEL',
  HANDSHAKE_FAILED: 'RUNTIME_LIVE2D_HANDSHAKE_FAILED',
  RPC_TIMEOUT: 'RUNTIME_LIVE2D_RPC_TIMEOUT',
  RPC_ABORTED: 'RUNTIME_LIVE2D_RPC_ABORTED',
  RPC_PROTOCOL_ERROR: 'RUNTIME_LIVE2D_RPC_PROTOCOL_ERROR',
  RPC_REMOTE_ERROR: 'RUNTIME_LIVE2D_RPC_REMOTE_ERROR',
  EXECUTOR_UNAVAILABLE: 'RUNTIME_LIVE2D_EXECUTOR_UNAVAILABLE',
  EXECUTOR_START_FAILED: 'RUNTIME_LIVE2D_EXECUTOR_START_FAILED',
} as const

/** Union of all {@link Live2dErrorCode} values. */
export type Live2dErrorCode = (typeof Live2dErrorCode)[keyof typeof Live2dErrorCode]

const STAGE_WIND_X_META = {
  title: '舞台水平风力 (windX)',
  description: '控制头发与饰品随风摆动的幅度',
  widget: 'number',
} as const
const STAGE_BG_MODE_META = {
  title: '舞台背景模式',
  description: 'OBS 推流建议选透明背景 (transparent)',
  widget: 'segmented',
} as const
const STAGE_BG_COLOR_META = {
  title: '纯色背景色值',
  widget: 'color',
  visibleWhen: { field: 'bgMode', eq: Live2dBgMode.COLOR },
} as const
const STAGE_BG_ALPHA_META = {
  title: '背景不透明度',
  widget: 'slider',
  visibleWhen: { field: 'bgMode', in: [Live2dBgMode.COLOR, Live2dBgMode.IMAGE] },
} as const
const STAGE_BG_IMAGE_META = {
  title: '背景图片相对路径',
  description: '填写舞台背景图目录内的图片相对路径',
  visibleWhen: { field: 'bgMode', eq: Live2dBgMode.IMAGE },
} as const
const STAGE_FPS_OVERLAY_META = {
  title: '显示 FPS 调试浮层',
} as const

const TRANSFORM_SCALE_META = {
  title: '模型缩放比例',
  widget: 'slider',
} as const
const TRANSFORM_OFFSET_X_META = {
  title: '水平偏移 (offsetX)',
  widget: 'number',
} as const
const TRANSFORM_OFFSET_Y_META = {
  title: '垂直偏移 (offsetY)',
  widget: 'number',
} as const

const stageWindXField = z.number().finite()
const stageBgModeField = z.enum([Live2dBgMode.TRANSPARENT, Live2dBgMode.COLOR, Live2dBgMode.IMAGE])
const stageBgColorField = z.string().regex(HEX_COLOR_PATTERN, BG_COLOR_ERROR_MESSAGE)
const stageBgAlphaField = z.number().finite().min(MIN_BG_ALPHA).max(MAX_BG_ALPHA)
const stageBgImageField = z.string()
const stageFpsOverlayField = z.boolean()

const transformScaleField = z.number().finite().min(MIN_SCALE_FACTOR).max(MAX_SCALE_FACTOR)
const transformOffsetXField = z.number().finite()
const transformOffsetYField = z.number().finite()

/**
 * Synchronous Zod v4 schema for Live2D stage sway and background presentation settings.
 */
export const Live2dStageConfig = z
  .object({
    windX: stageWindXField.default(DEFAULT_WIND_X).meta(STAGE_WIND_X_META),
    bgMode: stageBgModeField.default(Live2dBgMode.TRANSPARENT).meta(STAGE_BG_MODE_META),
    bgColor: stageBgColorField.default(DEFAULT_BG_COLOR).meta(STAGE_BG_COLOR_META),
    bgAlpha: stageBgAlphaField.default(DEFAULT_BG_ALPHA).meta(STAGE_BG_ALPHA_META),
    bgImage: stageBgImageField.default('').meta(STAGE_BG_IMAGE_META),
    fpsOverlay: stageFpsOverlayField.default(false).meta(STAGE_FPS_OVERLAY_META),
  })
  .strict()
  .meta({ title: '舞台物理与背景设置' })

/** Resolved validated stage configuration shape. */
export type Live2dStageConfig = z.infer<typeof Live2dStageConfig>

/**
 * Default-free partial Zod v4 schema for incremental stage updates.
 * Omitted fields remain absent rather than resetting to {@link Live2dStageConfig} defaults.
 */
export const Live2dStagePatchSchema = z
  .object({
    windX: stageWindXField.optional(),
    bgMode: stageBgModeField.optional(),
    bgColor: stageBgColorField.optional(),
    bgAlpha: stageBgAlphaField.optional(),
    bgImage: stageBgImageField.optional(),
    fpsOverlay: stageFpsOverlayField.optional(),
  })
  .strict()

/**
 * Synchronous Zod v4 schema for 2D affine model placement inside the transparent stage viewport.
 */
export const Live2dTransformConfig = z
  .object({
    scale: transformScaleField.default(DEFAULT_SCALE_FACTOR).meta(TRANSFORM_SCALE_META),
    offsetX: transformOffsetXField.default(DEFAULT_AXIS_OFFSET).meta(TRANSFORM_OFFSET_X_META),
    offsetY: transformOffsetYField.default(DEFAULT_AXIS_OFFSET).meta(TRANSFORM_OFFSET_Y_META),
  })
  .strict()
  .meta({ title: '模型视口位置变换' })

/** Resolved validated model transform configuration shape. */
export type Live2dTransformConfig = z.infer<typeof Live2dTransformConfig>

/**
 * Default-free partial Zod v4 schema for incremental model transform updates.
 * Omitted fields remain absent rather than resetting to {@link Live2dTransformConfig} defaults.
 */
export const Live2dTransformPatchSchema = z
  .object({
    scale: transformScaleField.optional(),
    offsetX: transformOffsetXField.optional(),
    offsetY: transformOffsetYField.optional(),
  })
  .strict()

/**
 * Synchronous Zod v4 schema mapping one semantic emotion key to an expression and/or motion.
 */
export const Live2dEmotionMappingSchema = z
  .object({
    expression: z.string().min(1).optional().meta({ title: '表情名称' }),
    motion: z.string().min(1).optional().meta({ title: '动作组名称' }),
  })
  .strict()

/** Resolved emotion mapping target shape. */
export type Live2dEmotionMapping = z.infer<typeof Live2dEmotionMappingSchema>

/**
 * Synchronous Zod v4 schema describing an extra expression/motion JSON injected via `live2d.loadExtra`.
 */
export const Live2dExtraAssetConfigSchema = z
  .object({
    type: z
      .enum([Live2dExtraAssetType.EXPRESSION, Live2dExtraAssetType.MOTION])
      .meta({ title: '资源类型' }),
    file: z.string().min(1).meta({ title: '文件路径' }),
    name: z.string().min(1).optional().meta({ title: '名称' }),
    group: z.string().min(1).optional().meta({ title: '动作分组' }),
  })
  .strict()

/** Resolved extra Live2D model asset descriptor. */
export type Live2dExtraAssetConfig = z.infer<typeof Live2dExtraAssetConfigSchema>

function isAllowedHttpUrl(rawUrl: string): boolean {
  try {
    return ALLOWED_CUBISM_URL_PROTOCOLS.has(new URL(rawUrl).protocol)
  } catch {
    return false
  }
}

/**
 * Synchronous Zod v4 configuration schema for `@elysia-ai/plugin-live2d`.
 *
 * Uses `.prefault({})` on all nested objects per Zod v4 rules and marks `token`
 * with `.meta({ secret: true })` so control-plane snapshots always mask it.
 */
export const Live2dPluginConfig = z
  .object({
    /** Whether to run the standalone local HTTP/WS WebGL server (independent of `ctx.webui`). */
    standaloneEnabled: z.boolean().default(true).meta({
      title: '启用独立 WebGL 服务',
      description: '启动独立本地 WebGL 渲染服务，可直接用于浏览器预览与 OBS 浏览器源',
      group: UI_GROUP_ID_SERVER,
    }),
    /** Host bound by the standalone WebGL server (loopback allows tokenless preview when no explicit token is set). */
    host: z
      .string()
      .default(DEFAULT_LIVE2D_HOST)
      .meta({
        title: '独立 WebGL 监听主机',
        group: UI_GROUP_ID_SERVER,
        visibleWhen: { field: 'standaloneEnabled', eq: true },
      }),
    /** TCP port for the standalone WebGL server (`0` for ephemeral, default `19276`). */
    port: z
      .union([
        z.literal(DYNAMIC_LIVE2D_PORT),
        z.number().int().min(MIN_LIVE2D_PORT).max(MAX_LIVE2D_PORT),
      ])
      .default(DEFAULT_LIVE2D_PORT)
      .meta({
        title: '独立 WebGL 监听端口',
        description: '浏览器预览与 OBS 浏览器源访问端口（默认 19276）',
        widget: 'number',
        group: UI_GROUP_ID_SERVER,
        visibleWhen: { field: 'standaloneEnabled', eq: true },
      }),
    /** Optional access token for `/public/plugin-live2d` and standalone WebGL views. */
    token: z.string().optional().meta({
      title: 'WebGL 视图访问令牌',
      secret: true,
      secretKeyHint: 'live2d_viewer_token',
      group: UI_GROUP_ID_SERVER,
      advanced: true,
    }),
    /** Whitelisted root directory containing untrusted `.model3.json` model packages. */
    modelsDir: z.string().default(DEFAULT_MODELS_DIR).meta({
      title: 'Live2D 模型根目录',
      description: '存放 .model3.json 模型包的目录',
      group: UI_GROUP_ID_MODEL,
    }),
    /** Whitelisted root directory containing stage background image files. */
    stageBackgroundDir: z.string().default(DEFAULT_STAGE_BG_DIR).meta({
      title: '舞台背景图根目录',
      group: UI_GROUP_ID_MODEL,
      advanced: true,
    }),
    /** Optional directory caching or storing `live2dcubismcore.min.js` (never committed to repo). */
    sdkDir: z.string().default(DEFAULT_LIVE2D_SDK_DIR).meta({
      title: '自定义 Cubism Core SDK 目录',
      description: '缓存或存放自备 live2dcubismcore.min.js 的本地目录',
      group: UI_GROUP_ID_MODEL,
      advanced: true,
    }),
    /** Whether the backend automatically downloads and caches `live2dcubismcore.min.js` when missing. */
    autoDownloadSdk: z.boolean().default(true).meta({
      title: '自动拉取 Cubism Core 运行时',
      description: '本地目录缺少 live2dcubismcore.min.js 时由后端自动下载并缓存落盘',
      group: UI_GROUP_ID_MODEL,
      advanced: true,
    }),
    /** Mirror or intranet override URL for fetching `live2dcubismcore.min.js`. */
    cubismCoreUrl: z
      .url()
      .refine(isAllowedHttpUrl, { message: CUBISM_CORE_URL_PROTOCOL_ERROR })
      .default(DEFAULT_CUBISM_CORE_URL)
      .meta({
        title: 'Cubism Core 下载地址',
        group: UI_GROUP_ID_MODEL,
        advanced: true,
        visibleWhen: { field: 'autoDownloadSdk', eq: true },
      }),
    /** Relative path to the active `.model3.json` under `modelsDir`. */
    activeModelPath: z.string().default('').meta({
      title: '当前激活模型路径',
      description: '相对于模型根目录的 .model3.json 文件路径',
      placeholder: 'elysia/elysia.model3.json',
      group: UI_GROUP_ID_MODEL,
    }),
    /** Optional extra expressions/motions re-injected after model load or reconnect. */
    extraAssets: z.array(Live2dExtraAssetConfigSchema).default([]).meta({
      title: '附加表情/动作资源',
      group: UI_GROUP_ID_MODEL,
      advanced: true,
    }),
    /** Whether 30Hz `ctx.audio` voice levels drive `live2d.lipSync`. */
    lipSyncEnabled: z.boolean().default(true).meta({
      title: '启用语音口型同步 (Lip-Sync)',
      description: '根据语音音量实时驱动模型嘴部开合',
      group: UI_GROUP_ID_STAGE,
    }),
    /** Linear gain multiplier applied to incoming `voice` audio amplitude (`0.2..4`). */
    lipSyncGain: z
      .number()
      .finite()
      .min(MIN_LIP_SYNC_GAIN)
      .max(MAX_LIP_SYNC_GAIN)
      .default(DEFAULT_LIP_SYNC_GAIN)
      .meta({
        title: '口型同步灵敏度增益',
        widget: 'slider',
        group: UI_GROUP_ID_STAGE,
        visibleWhen: { field: 'lipSyncEnabled', eq: true },
      }),
    /** Semantic emotion key to model expression/motion mapping shared by Agent and Studio rules. */
    emotionMap: z.record(z.string(), Live2dEmotionMappingSchema).prefault({}).meta({
      title: '语义情绪 -> 表情/动作映射',
      group: UI_GROUP_ID_STAGE,
      advanced: true,
    }),
    /** 2D affine model placement inside the stage viewport. */
    transform: Live2dTransformConfig.prefault({}).meta({
      group: UI_GROUP_ID_STAGE,
    }),
    /** Stage sway and background rendering configuration. */
    stage: Live2dStageConfig.prefault({}).meta({
      group: UI_GROUP_ID_STAGE,
    }),
    /** Locks interactive pointer drag and wheel zoom in the WebGL2 viewport when `true`. */
    interactionLocked: z.boolean().default(false).meta({
      title: '锁定视口拖拽与缩放',
      description: 'OBS 推流时建议开启，防止误触移动模型位置',
      group: UI_GROUP_ID_STAGE,
    }),
  })
  .strict()
  .meta({
    title: 'WebGL Live2D 形象渲染配置',
    uiGroups: [
      {
        id: UI_GROUP_ID_MODEL,
        title: '模型资源',
        order: UI_GROUP_ORDER_MODEL,
      },
      {
        id: UI_GROUP_ID_STAGE,
        title: '舞台、变换与口型同步',
        order: UI_GROUP_ORDER_STAGE,
      },
      {
        id: UI_GROUP_ID_SERVER,
        title: 'WebGL 服务与安全令牌',
        order: UI_GROUP_ORDER_SERVER,
      },
    ],
  })

/** Resolved validated configuration shape for `@elysia-ai/plugin-live2d`. */
export type Live2dPluginConfig = z.infer<typeof Live2dPluginConfig>

/** Raw configuration input accepted by {@link Live2dPluginConfig}. */
export type Live2dPluginConfigInput = z.input<typeof Live2dPluginConfig>

/**
 * Immutable model status snapshot returned by {@link Live2dServiceApi.getStatus}.
 */
export interface Live2dModelSnapshot {
  /** Whether a Live2D model is currently loaded on the renderer. */
  readonly loaded: boolean
  /** Honest active WebGL render backend (`'webgl-cubism'` or `'webgl-preview'`). */
  readonly backend: Live2dRenderBackend
  /** Relative path of the loaded or configured `.model3.json` package. */
  readonly path: string
  /** Available expression identifiers registered on the active model. */
  readonly expressions: readonly string[]
  /** Available motion identifiers registered on the active model. */
  readonly motions: readonly string[]
  /** Currently active expression name, or `null` when reset to default. */
  readonly currentExpression: string | null
  /** Latest reported renderer frame rate in FPS. */
  readonly fps: number
  /** Capability feature flags honestly advertised by the active WebGL renderer. */
  readonly features: readonly string[]
  /** Tolerable non-fatal diagnostics collected during model loading. */
  readonly diagnostics: readonly string[]
}

/** Active subtitle state rendered over the WebGL Live2D viewport. */
export interface Live2dSubtitleState {
  readonly text: string
  readonly style: string
  readonly emotion: string | null
  readonly expiresAt: number | null
  readonly updatedAt: number
}

/** Validated model asset manifest paths exposed to WebGL clients via confined asset URLs. */
export interface Live2dWebglModelAssets {
  readonly relativeModelPath: string
  readonly moc3RelPath: string
  readonly textureRelPaths: readonly string[]
  readonly expressionFiles: Readonly<Record<string, string>>
  readonly motionFiles: Readonly<Record<string, string>>
}

/** Full render-ready WebGL Live2D state snapshot pushed on initial connect and `/snapshot`. */
export interface Live2dWebglStatePayload {
  readonly backend: Live2dRenderBackend
  readonly sdkAvailable: boolean
  readonly connected: boolean
  readonly clientCount: number
  readonly model: Live2dModelSnapshot
  readonly assets: Live2dWebglModelAssets | null
  readonly activeMotion: string
  readonly mouthOpenY: number
  readonly transform: Live2dTransformConfig
  readonly stage: Live2dStageConfig
  readonly interactionLocked: boolean
  readonly subtitle: Live2dSubtitleState | null
  readonly updatedAt: number
}

/** Incremental WebSocket / in-process push frame emitted by {@link Live2dServiceApi.subscribeState}. */
export type Live2dWebglPushFrame =
  | { readonly type: 'snapshot'; readonly state: Live2dWebglStatePayload }
  | { readonly type: 'lipSync'; readonly mouthOpenY: number; readonly ts: number }
  | {
      readonly type: 'expression'
      readonly currentExpression: string | null
      readonly updatedAt: number
    }
  | { readonly type: 'motion'; readonly activeMotion: string; readonly updatedAt: number }
  | { readonly type: 'subtitle'; readonly subtitle: Live2dSubtitleState | null }
  | {
      readonly type: 'stage'
      readonly stage: Live2dStageConfig
      readonly transform: Live2dTransformConfig
      readonly interactionLocked: boolean
      readonly updatedAt: number
    }

/**
 * Detailed parameter snapshot combining model, transform, stage, and interaction lock state
 * for Agent read-only inspection and WebUI status panels.
 */
export interface Live2dParametersSnapshot {
  /** Whether the WebGL Live2D hub is currently online. */
  readonly connected: boolean
  /** Model metadata and capability snapshot. */
  readonly model: Live2dModelSnapshot
  /** Latest active motion name (`""` when idle). */
  readonly activeMotion: string
  /** Latest applied lip-sync `mouthOpenY` value in `[0, 1]`. */
  readonly mouthOpenY: number
  /** Current 2D affine model transform state. */
  readonly transform: Live2dTransformConfig
  /** Current stage sway and background state. */
  readonly stage: Live2dStageConfig
  /** Whether interactive pointer drag and wheel zoom are locked in the WebGL viewport. */
  readonly interactionLocked: boolean
  /** Configured semantic emotion keys from `emotionMap`. */
  readonly emotionKeys: readonly string[]
}

/**
 * Outcome returned by {@link Live2dServiceApi.loadModel}.
 */
export interface Live2dLoadModelResult {
  /** Whether the model passed security validation and loaded on the executor. */
  readonly ok: boolean
  /** Tolerable diagnostic warnings collected while loading optional model assets. */
  readonly diagnostics: readonly string[]
  /** Structured failure reason when `ok` is `false`. */
  readonly error?: string
}

/**
 * Lightweight subtitle overlay payload passed to {@link Live2dServiceApi.showDisplay}.
 */
export interface Live2dDisplayPayload {
  /** Subtitle text displayed over the Live2D viewport. */
  readonly text: string
  /** Optional subtitle style identifier (e.g. `'default'`, `'alert'`). */
  readonly style?: string
  /** Optional emotion tag coordinating subtitle styling. */
  readonly emotion?: string
  /** Optional display duration in milliseconds (`>= 0`). */
  readonly durationMs?: number
}

/**
 * Optional fallback motion selector passed to {@link Live2dServiceApi.playMotion}.
 */
export interface Live2dPlayMotionOptions {
  /** Optional motion group fallback when `name` is absent or unmatched. */
  readonly group?: string
  /** Optional zero-based index inside `group`. */
  readonly index?: number
}

/**
 * Event payload emitted on `live2d/executor-state` when executor connectivity changes.
 */
export interface Live2dExecutorStateEvent {
  /** New lifecycle state of the Live2D executor connection. */
  readonly state: Live2dExecutorState
  /** Optional diagnostic detail explaining failures or reconnects. */
  readonly message?: string
}

/**
 * Event payload emitted on `live2d/model-loaded` after a model finishes loading.
 */
export interface Live2dModelLoadedEvent {
  /** Relative model path loaded by the executor. */
  readonly path: string
  /** Updated read-only model snapshot. */
  readonly snapshot: Live2dModelSnapshot
}

/**
 * Event payload emitted on `live2d/stage-changed` when an unlocked viewer reports stage/transform edits.
 */
export interface Live2dStageChangedEvent {
  /** Partial stage fields modified interactively in the WebGL viewport. */
  readonly stage?: Partial<Live2dStageConfig>
  /** Partial transform fields modified interactively in the WebGL viewport. */
  readonly transform?: Partial<Live2dTransformConfig>
}

/**
 * Public service contract exposed on `ctx.live2d` by `@elysia-ai/plugin-live2d`.
 */
export interface Live2dServiceApi {
  /** Whether the cross-platform WebGL Live2D hub is initialized and ready. */
  readonly connected: boolean
  /** Return an immutable snapshot of the active Live2D model and honest WebGL capabilities. */
  getStatus(): Live2dModelSnapshot
  /** Return a detailed immutable snapshot of model, transform, stage, and window parameters. */
  getParametersSnapshot(): Live2dParametersSnapshot
  /** Return the complete render-ready WebGL Live2D state payload (assets, mouth, stage, subtitle). */
  getWebglState(): Live2dWebglStatePayload
  /** Return the active WebGL renderer URL (tokenized when authentication is required), or `null` when offline. */
  getRendererUrl(): string | null
  /** Serve a confined WebGL renderer script, model/background asset, or optional SDK file. */
  serveWebglAsset(routePath: string): Promise<Response>
  /** Subscribe to in-process live WebGL state & 30Hz lip-sync frames (e.g. for `/overlay/live2d`). */
  subscribeState(listener: (frame: Live2dWebglPushFrame) => void): Disposable
  /** Validate and load a `.model3.json` model package relative to `modelsDir`. */
  loadModel(relativePath: string): Promise<Live2dLoadModelResult>
  /** Reload the currently active model package (if one is configured/loaded). */
  reloadModel(): Promise<void>
  /** List all safe `.model3.json` model packages under `modelsDir`. */
  listModels(): Promise<readonly string[]>
  /** Inject an extra expression or motion JSON relative to the active model directory. */
  loadExtra(asset: Live2dExtraAssetConfig): Promise<void>
  /** Activate a loaded Live2D expression by name. */
  setExpression(name: string): Promise<void>
  /** Reset the active Live2D expression back to its neutral default state. */
  resetExpression(): Promise<void>
  /** Trigger a Live2D motion preferring explicit `name`, with optional `group`/`index` fallback. */
  playMotion(name: string, options?: Live2dPlayMotionOptions): Promise<void>
  /** Apply a semantic emotion key mapped through `config.emotionMap`. */
  applyEmotion(emotionKey: string): Promise<void>
  /** Switch avatar costume by applying the corresponding costume expression. */
  switchCostume(expressionName: string): Promise<void>
  /** Display lightweight subtitle overlay text on the Live2D renderer window. */
  showDisplay(payload: Live2dDisplayPayload): Promise<void>
  /** Lock or unlock interactive viewport dragging and wheel zoom. */
  setLocked(isLocked: boolean): Promise<void>
  /** Apply a partial stage sway/background patch to WebGL clients. */
  applyStage(patch: Partial<Live2dStageConfig>): Promise<void>
  /** Apply a partial 2D affine model transform patch to WebGL clients. */
  applyTransform(patch: Partial<Live2dTransformConfig>): Promise<void>
  /** Dispatch a lightweight one-way `live2d.lipSync` mouth openness update (`0..1`). */
  sendLipSync(mouthOpenY: number): void
}

/**
 * Options for creating structured {@link ElysiaError} instances within `@elysia-ai/plugin-live2d`.
 */
export interface CreateLive2dErrorOptions {
  /** Machine-readable {@link Live2dErrorCode}. */
  readonly code: Live2dErrorCode
  /** Diagnostic message describing the failure. */
  readonly message: string
  /** Optional HTTP status override. */
  readonly httpStatus?: number
  /** Optional retryability flag override. */
  readonly retryable?: boolean
  /** Optional structured diagnostic metadata. */
  readonly details?: Readonly<Record<string, unknown>>
  /** Optional underlying error cause. */
  readonly cause?: unknown
}

const DEFAULT_HTTP_STATUS_BY_CODE: Readonly<Record<Live2dErrorCode, number>> = {
  [Live2dErrorCode.INVALID_ARGUMENT]: HTTP_STATUS_BAD_REQUEST,
  [Live2dErrorCode.PATH_ESCAPE]: HTTP_STATUS_FORBIDDEN,
  [Live2dErrorCode.RESOURCE_LIMIT]: HTTP_STATUS_PAYLOAD_TOO_LARGE,
  [Live2dErrorCode.INVALID_MODEL]: HTTP_STATUS_BAD_REQUEST,
  [Live2dErrorCode.HANDSHAKE_FAILED]: HTTP_STATUS_BAD_GATEWAY,
  [Live2dErrorCode.RPC_TIMEOUT]: HTTP_STATUS_GATEWAY_TIMEOUT,
  [Live2dErrorCode.RPC_ABORTED]: HTTP_STATUS_BAD_REQUEST,
  [Live2dErrorCode.RPC_PROTOCOL_ERROR]: HTTP_STATUS_BAD_GATEWAY,
  [Live2dErrorCode.RPC_REMOTE_ERROR]: HTTP_STATUS_BAD_GATEWAY,
  [Live2dErrorCode.EXECUTOR_UNAVAILABLE]: HTTP_STATUS_SERVICE_UNAVAILABLE,
  [Live2dErrorCode.EXECUTOR_START_FAILED]: HTTP_STATUS_SERVICE_UNAVAILABLE,
}

const DEFAULT_RETRYABLE_BY_CODE: Readonly<Record<Live2dErrorCode, boolean>> = {
  [Live2dErrorCode.INVALID_ARGUMENT]: false,
  [Live2dErrorCode.PATH_ESCAPE]: false,
  [Live2dErrorCode.RESOURCE_LIMIT]: false,
  [Live2dErrorCode.INVALID_MODEL]: false,
  [Live2dErrorCode.HANDSHAKE_FAILED]: false,
  [Live2dErrorCode.RPC_TIMEOUT]: true,
  [Live2dErrorCode.RPC_ABORTED]: false,
  [Live2dErrorCode.RPC_PROTOCOL_ERROR]: false,
  [Live2dErrorCode.RPC_REMOTE_ERROR]: false,
  [Live2dErrorCode.EXECUTOR_UNAVAILABLE]: true,
  [Live2dErrorCode.EXECUTOR_START_FAILED]: true,
}

/**
 * Format an unknown thrown value into a concise diagnostic string.
 *
 * @param error - Unknown caught value.
 * @returns Human-readable diagnostic message.
 */
export function formatLive2dErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Create a structured {@link ElysiaError} in {@link ErrorDomain.RUNTIME} for `@elysia-ai/plugin-live2d`.
 *
 * @param options - Error code, diagnostic message, and optional status/details/cause.
 * @returns Structured {@link ElysiaError}.
 */
export function createLive2dError(options: CreateLive2dErrorOptions): ElysiaError {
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

function stripUndefinedProperties<TPatch extends object>(patch: TPatch): Partial<TPatch> {
  const cleaned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      cleaned[key] = value
    }
  }
  return cleaned as Partial<TPatch>
}

/**
 * Merge a partial patch into a base state object while ignoring keys whose value is `undefined`.
 * Explicit falsy values (`0`, `false`, `''`) are preserved and applied cleanly.
 *
 * @param base - Current state snapshot.
 * @param patch - Partial update object.
 * @returns Merged state object without clobbering omitted fields.
 */
export function mergeDefinedPatch<TBase extends object>(base: TBase, patch: Partial<TBase>): TBase {
  return { ...base, ...stripUndefinedProperties(patch) }
}

function parsePatchWithSchema<TPatch extends object>(
  schema: z.ZodType<Partial<TPatch>>,
  patch: Partial<TPatch>,
  patchLabel: string,
): Partial<TPatch> {
  const parsed = schema.safeParse(patch)
  if (!parsed.success) {
    throw createLive2dError({
      code: Live2dErrorCode.INVALID_ARGUMENT,
      message: `Invalid Live2D ${patchLabel} patch: ${parsed.error.issues[0]?.message ?? DEFAULT_VALIDATION_ERROR}`,
    })
  }
  return stripUndefinedProperties(parsed.data)
}

/**
 * Validate a partial stage configuration patch using default-free {@link Live2dStagePatchSchema}.
 *
 * @param patch - Candidate partial stage update.
 * @returns Validated partial stage patch object containing only explicitly defined fields.
 * @throws {ElysiaError} With `RUNTIME_LIVE2D_INVALID_ARGUMENT` if validation fails.
 */
export function parseStagePatch(patch: Partial<Live2dStageConfig>): Partial<Live2dStageConfig> {
  return parsePatchWithSchema(Live2dStagePatchSchema, patch, STAGE_PATCH_LABEL)
}

/**
 * Validate a partial model transform patch using default-free {@link Live2dTransformPatchSchema}.
 *
 * @param patch - Candidate partial transform update.
 * @returns Validated partial transform patch object containing only explicitly defined fields.
 * @throws {ElysiaError} With `RUNTIME_LIVE2D_INVALID_ARGUMENT` if validation fails.
 */
export function parseTransformPatch(
  patch: Partial<Live2dTransformConfig>,
): Partial<Live2dTransformConfig> {
  return parsePatchWithSchema(Live2dTransformPatchSchema, patch, TRANSFORM_PATCH_LABEL)
}

/**
 * Resolve a configured workspace-relative or absolute directory path against `rootDir`.
 *
 * @param configuredDir - Directory path from {@link Live2dPluginConfig}.
 * @param rootDir - Workspace root directory used for relative resolution.
 * @returns Normalized absolute directory path.
 */
export function resolveConfiguredDirectory(configuredDir: string, rootDir: string): string {
  const trimmed = configuredDir.trim()
  if (trimmed.length === 0) return path.resolve(rootDir)
  return path.resolve(rootDir, trimmed)
}

declare module '@elysia-ai/kernel' {
  interface Context {
    /** Native Live2D avatar renderer, model security validator, and stage service (`ctx.live2d`). */
    live2d: Live2dServiceApi
  }

  interface Events {
    /** Emitted whenever the WebGL Live2D hub lifecycle state transitions. */
    [LIVE2D_EVENT_EXECUTOR_STATE](event: Live2dExecutorStateEvent): void
    /** Emitted after a Live2D `.model3.json` package finishes loading on the WebGL hub. */
    [LIVE2D_EVENT_MODEL_LOADED](event: Live2dModelLoadedEvent): void
    /** Emitted when an unlocked viewer reports a user-driven stage or transform update. */
    [LIVE2D_EVENT_STAGE_CHANGED](event: Live2dStageChangedEvent): void
  }
}
