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

/** Default loopback host bound by the standalone WebGL Live2D fallback server. */
export const DEFAULT_LIVE2D_HOST = '127.0.0.1'

/** Default loopback TCP port bound by the standalone WebGL Live2D fallback server (`0` for ephemeral). */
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

/** Default workspace-relative directory where users may optionally place `live2dcubismcore.min.js`. */
export const DEFAULT_LIVE2D_SDK_DIR = 'data/live2d_sdk'

/** Canonical filename of the optional user-provided Cubism Core WebGL JS runtime. */
export const CUBISM_CORE_JS_FILENAME = 'live2dcubismcore.min.js' as const

/** Minimum supported lip-sync gain multiplier (`0.2`). */
export const MIN_LIP_SYNC_GAIN = 0.2

/** Maximum supported lip-sync gain multiplier (`4`). */
export const MAX_LIP_SYNC_GAIN = 4

/** Default lip-sync gain multiplier (`1.8`). */
export const DEFAULT_LIP_SYNC_GAIN = 1.8

/** Minimum stage physics speed multiplier (`0.1`). */
export const MIN_PHYSICS_SPEED = 0.1

/** Maximum stage physics speed multiplier (`3`). */
export const MAX_PHYSICS_SPEED = 3

/** Default stage physics speed multiplier (`1`). */
export const DEFAULT_PHYSICS_SPEED = 1

/** Default stage gravity along the Y axis (`-1`). */
export const DEFAULT_GRAVITY_Y = -1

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

/** Minimum renderer window dimension along width or height (`200px`). */
export const MIN_WINDOW_SIZE = 200

/** Maximum renderer window width (`3840px`). */
export const MAX_WINDOW_WIDTH = 3_840

/** Maximum renderer window height (`2160px`). */
export const MAX_WINDOW_HEIGHT = 2_160

/** Default renderer window width (`720px`). */
export const DEFAULT_WINDOW_WIDTH = 720

/** Default renderer window height (`960px`). */
export const DEFAULT_WINDOW_HEIGHT = 960

/** Minimum supported desktop window coordinate (`-16384px`). */
export const MIN_WINDOW_COORD = -16_384

/** Maximum supported desktop window coordinate (`16384px`). */
export const MAX_WINDOW_COORD = 16_384

/** Exact Cordis event name emitted when the native Live2D executor lifecycle state transitions. */
export const LIVE2D_EVENT_EXECUTOR_STATE = 'live2d/executor-state' as const

/** Exact Cordis event name emitted after a Live2D model finishes loading. */
export const LIVE2D_EVENT_MODEL_LOADED = 'live2d/model-loaded' as const

/** Exact Cordis event name emitted when the executor reports a user-driven stage change. */
export const LIVE2D_EVENT_STAGE_CHANGED = 'live2d/stage-changed' as const

/** Exact Cordis event name emitted when the user drags or resizes the Live2D desktop window. */
export const LIVE2D_EVENT_WINDOW_MOVED = 'live2d/window-moved' as const

/** Exact Cordis event name emitted when the executor reports a runtime error notification. */
export const LIVE2D_EVENT_EXECUTOR_ERROR = 'live2d/executor-error' as const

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
  STARTING: 'starting',
  ONLINE: 'online',
  RECONNECTING: 'reconnecting',
  ERROR: 'error',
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

/**
 * Synchronous Zod v4 schema for Live2D stage physics and background presentation settings.
 */
export const Live2dStageConfig = z.object({
  windX: z.number().finite().default(0),
  windY: z.number().finite().default(0),
  gravityX: z.number().finite().default(0),
  gravityY: z.number().finite().default(DEFAULT_GRAVITY_Y),
  physicsSpeed: z
    .number()
    .finite()
    .min(MIN_PHYSICS_SPEED)
    .max(MAX_PHYSICS_SPEED)
    .default(DEFAULT_PHYSICS_SPEED),
  bgMode: z
    .enum([Live2dBgMode.TRANSPARENT, Live2dBgMode.COLOR, Live2dBgMode.IMAGE])
    .default(Live2dBgMode.TRANSPARENT),
  bgColor: z.string().regex(HEX_COLOR_PATTERN).default(DEFAULT_BG_COLOR),
  bgAlpha: z.number().finite().min(MIN_BG_ALPHA).max(MAX_BG_ALPHA).default(DEFAULT_BG_ALPHA),
  bgImage: z.string().default(''),
  fpsOverlay: z.boolean().default(false),
})

/** Resolved validated stage configuration shape. */
export type Live2dStageConfig = z.infer<typeof Live2dStageConfig>

/**
 * Synchronous Zod v4 schema for 2D affine model placement inside the transparent stage viewport.
 */
export const Live2dTransformConfig = z.object({
  scale: z
    .number()
    .finite()
    .min(MIN_SCALE_FACTOR)
    .max(MAX_SCALE_FACTOR)
    .default(DEFAULT_SCALE_FACTOR),
  offsetX: z.number().finite().default(0),
  offsetY: z.number().finite().default(0),
})

/** Resolved validated model transform configuration shape. */
export type Live2dTransformConfig = z.infer<typeof Live2dTransformConfig>

/**
 * Synchronous Zod v4 schema for viewport interaction lock and legacy desktop-window fields.
 *
 * `locked` controls interactive canvas drag/zoom in the WebGL2 renderer; legacy desktop
 * compositor fields (`width`, `height`, `x`, `y`, `transparent`, `alwaysOnTop`, `clickThrough`)
 * are retained strictly as deprecated backward-compatible no-op config fields after retiring
 * `native/live2d-executor`.
 */
export const Live2dWindowConfig = z.object({
  /** @deprecated Legacy desktop-window dimension (no-op in WebGL2 browser/OBS stage). */
  width: z.number().int().min(MIN_WINDOW_SIZE).max(MAX_WINDOW_WIDTH).default(DEFAULT_WINDOW_WIDTH),
  /** @deprecated Legacy desktop-window dimension (no-op in WebGL2 browser/OBS stage). */
  height: z
    .number()
    .int()
    .min(MIN_WINDOW_SIZE)
    .max(MAX_WINDOW_HEIGHT)
    .default(DEFAULT_WINDOW_HEIGHT),
  /** @deprecated Legacy desktop-window X coordinate (no-op in WebGL2 browser/OBS stage). */
  x: z.number().int().min(MIN_WINDOW_COORD).max(MAX_WINDOW_COORD).optional(),
  /** @deprecated Legacy desktop-window Y coordinate (no-op in WebGL2 browser/OBS stage). */
  y: z.number().int().min(MIN_WINDOW_COORD).max(MAX_WINDOW_COORD).optional(),
  /** @deprecated Legacy desktop transparency flag (WebGL2 stage is always alpha-transparent). */
  transparent: z.boolean().default(true),
  /** @deprecated Legacy desktop always-on-top flag (no-op in browser/OBS stage). */
  alwaysOnTop: z.boolean().default(true),
  /** @deprecated Legacy Win32 click-through flag (no-op in browser/OBS stage). */
  clickThrough: z.boolean().default(false),
  /** Locks interactive pointer drag and wheel zoom in the WebGL2 viewport when `true`. */
  locked: z.boolean().default(false),
})

/** Resolved validated window configuration shape. */
export type Live2dWindowConfig = z.infer<typeof Live2dWindowConfig>

/**
 * Synchronous Zod v4 schema mapping one semantic emotion key to an expression and/or motion.
 */
export const Live2dEmotionMappingSchema = z.object({
  expression: z.string().min(1).optional(),
  motion: z.string().min(1).optional(),
})

/** Resolved emotion mapping target shape. */
export type Live2dEmotionMapping = z.infer<typeof Live2dEmotionMappingSchema>

/**
 * Synchronous Zod v4 schema describing an extra expression/motion JSON injected via `live2d.loadExtra`.
 */
export const Live2dExtraAssetConfigSchema = z.object({
  type: z.enum([Live2dExtraAssetType.EXPRESSION, Live2dExtraAssetType.MOTION]),
  file: z.string().min(1),
  name: z.string().min(1).optional(),
  group: z.string().min(1).optional(),
})

/** Resolved extra Live2D model asset descriptor. */
export type Live2dExtraAssetConfig = z.infer<typeof Live2dExtraAssetConfigSchema>

/**
 * Synchronous Zod v4 configuration schema for `@elysia-ai/plugin-live2d`.
 *
 * Uses `.prefault({})` on all nested objects per Zod v4 rules and marks `token`
 * with `.meta({ secret: true })` so control-plane snapshots always mask it.
 */
export const Live2dPluginConfig = z.object({
  /** Loopback host bound by the standalone WebGL fallback server when `ctx.webui` is absent. */
  host: z.string().default(DEFAULT_LIVE2D_HOST),
  /** Loopback TCP port for the standalone WebGL fallback server (`0` for ephemeral, default `19276`). */
  port: z
    .union([
      z.literal(DYNAMIC_LIVE2D_PORT),
      z.number().int().min(MIN_LIVE2D_PORT).max(MAX_LIVE2D_PORT),
    ])
    .default(DEFAULT_LIVE2D_PORT),
  /** Whether to spin up a standalone loopback HTTP/WS WebGL server when `ctx.webui` is absent. */
  standaloneEnabled: z.boolean().default(true),
  /** Optional read-only access token for `/public/plugin-live2d` and standalone WebGL views. */
  token: z.string().optional().meta({ secret: true }),
  /** Whitelisted root directory containing untrusted `.model3.json` model packages. */
  modelsDir: z.string().default(DEFAULT_MODELS_DIR),
  /** Whitelisted root directory containing stage background image files. */
  stageBackgroundDir: z.string().default(DEFAULT_STAGE_BG_DIR),
  /** Optional user-provided directory containing `live2dcubismcore.min.js` (never committed to repo). */
  sdkDir: z.string().default(DEFAULT_LIVE2D_SDK_DIR),
  /** Relative path to the active `.model3.json` under `modelsDir`. */
  activeModelPath: z.string().default(''),
  /** Optional extra expressions/motions re-injected after model load or reconnect. */
  extraAssets: z.array(Live2dExtraAssetConfigSchema).default([]),
  /** Whether 30Hz `ctx.audio` voice levels drive `live2d.lipSync`. */
  lipSyncEnabled: z.boolean().default(true),
  /** Linear gain multiplier applied to incoming `voice` audio amplitude (`0.2..4`). */
  lipSyncGain: z
    .number()
    .finite()
    .min(MIN_LIP_SYNC_GAIN)
    .max(MAX_LIP_SYNC_GAIN)
    .default(DEFAULT_LIP_SYNC_GAIN),
  /** Semantic emotion key to model expression/motion mapping shared by Agent and Studio rules. */
  emotionMap: z.record(z.string(), Live2dEmotionMappingSchema).prefault({}),
  /** 2D affine model placement inside the stage viewport. */
  transform: Live2dTransformConfig.prefault({}),
  /** Stage physics and background rendering configuration. */
  stage: Live2dStageConfig.prefault({}),
  /** Frameless transparent window geometry and compositor flags. */
  window: Live2dWindowConfig.prefault({}),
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
  readonly window: Live2dWindowConfig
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
      readonly window: Live2dWindowConfig
      readonly updatedAt: number
    }

/**
 * Detailed parameter snapshot combining model, transform, stage, and window state
 * for Agent read-only inspection and WebUI status panels.
 */
export interface Live2dParametersSnapshot {
  /** Whether the native WS JSON-RPC 2.0 session is currently online. */
  readonly connected: boolean
  /** Model metadata and capability snapshot. */
  readonly model: Live2dModelSnapshot
  /** Latest active motion name (`""` when idle). */
  readonly activeMotion: string
  /** Latest applied lip-sync `mouthOpenY` value in `[0, 1]`. */
  readonly mouthOpenY: number
  /** Current 2D affine model transform state. */
  readonly transform: Live2dTransformConfig
  /** Current stage physics and background state. */
  readonly stage: Live2dStageConfig
  /** Current desktop window geometry and compositor state. */
  readonly window: Live2dWindowConfig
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
 * Event payload emitted on `live2d/window-moved` when the desktop window moves or resizes.
 */
export interface Live2dWindowMovedEvent {
  /** Updated window X coordinate when reported by the OS compositor. */
  readonly x?: number
  /** Updated window Y coordinate when reported by the OS compositor. */
  readonly y?: number
  /** Updated window width when resized. */
  readonly width?: number
  /** Updated window height when resized. */
  readonly height?: number
}

/**
 * Event payload emitted on `live2d/stage-changed` when the executor reports stage/transform edits.
 */
export interface Live2dStageChangedEvent {
  /** Partial stage fields modified directly on the executor. */
  readonly stage?: Partial<Live2dStageConfig>
  /** Partial transform fields modified directly on the executor. */
  readonly transform?: Partial<Live2dTransformConfig>
}

/**
 * Event payload emitted on `live2d/executor-error` when the executor reports an async error.
 */
export interface Live2dExecutorErrorEvent {
  /** Optional machine-readable error code reported by the executor. */
  readonly code?: string | number
  /** Human-readable error message reported by the executor. */
  readonly message: string
  /** Whether the executor marked this error as fatal. */
  readonly isFatal: boolean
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
  /** Return the active tokenized WebGL renderer URL, or `null` when offline. */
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
  /** Lock or unlock desktop window interaction and stage dragging. */
  setLocked(isLocked: boolean): Promise<void>
  /** Apply a partial stage physics/background patch to the executor. */
  applyStage(patch: Partial<Live2dStageConfig>): Promise<void>
  /** Apply a partial 2D affine model transform patch to the executor. */
  applyTransform(patch: Partial<Live2dTransformConfig>): Promise<void>
  /** Apply a partial desktop window geometry/compositor patch to the executor. */
  applyWindow(patch: Partial<Live2dWindowConfig>): Promise<void>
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

const PartialStagePatchSchema = Live2dStageConfig.partial()
const PartialTransformPatchSchema = Live2dTransformConfig.partial()
const PartialWindowPatchSchema = Live2dWindowConfig.partial()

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

/**
 * Validate a partial stage configuration patch using {@link Live2dStageConfig}.
 *
 * @param patch - Candidate partial stage update.
 * @returns Validated partial stage patch object.
 * @throws {ElysiaError} With `RUNTIME_LIVE2D_INVALID_ARGUMENT` if validation fails.
 */
export function parseStagePatch(patch: Partial<Live2dStageConfig>): Partial<Live2dStageConfig> {
  const parsed = PartialStagePatchSchema.safeParse(patch)
  if (!parsed.success) {
    throw createLive2dError({
      code: Live2dErrorCode.INVALID_ARGUMENT,
      message: `Invalid Live2D stage patch: ${parsed.error.issues[0]?.message ?? 'validation failed'}`,
    })
  }
  return parsed.data
}

/**
 * Validate a partial model transform patch using {@link Live2dTransformConfig}.
 *
 * @param patch - Candidate partial transform update.
 * @returns Validated partial transform patch object.
 * @throws {ElysiaError} With `RUNTIME_LIVE2D_INVALID_ARGUMENT` if validation fails.
 */
export function parseTransformPatch(
  patch: Partial<Live2dTransformConfig>,
): Partial<Live2dTransformConfig> {
  const parsed = PartialTransformPatchSchema.safeParse(patch)
  if (!parsed.success) {
    throw createLive2dError({
      code: Live2dErrorCode.INVALID_ARGUMENT,
      message: `Invalid Live2D transform patch: ${parsed.error.issues[0]?.message ?? 'validation failed'}`,
    })
  }
  return parsed.data
}

/**
 * Validate a partial window geometry/compositor patch using {@link Live2dWindowConfig}.
 *
 * @param patch - Candidate partial window update.
 * @returns Validated partial window patch object.
 * @throws {ElysiaError} With `RUNTIME_LIVE2D_INVALID_ARGUMENT` if validation fails.
 */
export function parseWindowPatch(patch: Partial<Live2dWindowConfig>): Partial<Live2dWindowConfig> {
  const parsed = PartialWindowPatchSchema.safeParse(patch)
  if (!parsed.success) {
    throw createLive2dError({
      code: Live2dErrorCode.INVALID_ARGUMENT,
      message: `Invalid Live2D window patch: ${parsed.error.issues[0]?.message ?? 'validation failed'}`,
    })
  }
  return parsed.data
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
    /** Emitted whenever the native Live2D executor connection state transitions. */
    [LIVE2D_EVENT_EXECUTOR_STATE](event: Live2dExecutorStateEvent): void
    /** Emitted after a Live2D `.model3.json` package finishes loading on the executor. */
    [LIVE2D_EVENT_MODEL_LOADED](event: Live2dModelLoadedEvent): void
    /** Emitted when the executor reports a user-driven stage or transform update. */
    [LIVE2D_EVENT_STAGE_CHANGED](event: Live2dStageChangedEvent): void
    /** Emitted when the user drags or resizes the desktop Live2D window. */
    [LIVE2D_EVENT_WINDOW_MOVED](event: Live2dWindowMovedEvent): void
    /** Emitted when the native Live2D executor reports an asynchronous runtime error. */
    [LIVE2D_EVENT_EXECUTOR_ERROR](event: Live2dExecutorErrorEvent): void
  }
}
