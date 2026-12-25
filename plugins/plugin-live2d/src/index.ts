/**
 * Public entrypoint for `@elysia-ai/plugin-live2d` (L6 database-free cross-platform WebGL
 * Live2D avatar plugin).
 *
 * Exposes `Live2dService` (`ctx.live2d`), `Live2dPluginConfig`, TOCTOU-free untrusted model
 * package validator, cross-platform `Live2dWebglHub` & WebGL2 renderer assets (`webgl-cubism`
 * / `webgl-preview`), 30Hz audio-driven lip-sync smoother, echo-suppressed L0 config writeback
 * coordinator, and isolated optional addons (`audio`, `permissions`, `commands`, `agent`, `webui`).
 */

import { Live2dPluginConfig } from './config.ts'
import { Live2dService } from './service.ts'

export {
  createLive2dAgentAddon,
  LIVE2D_AGENT_ADDON_NAME,
  LIVE2D_EXPRESS_TOOL_NAME,
  LIVE2D_READ_CAPABILITY,
  LIVE2D_STATUS_TOOL_NAME,
  type Live2dExpressToolInput,
  Live2dExpressToolInputSchema,
  Live2dStatusToolInputSchema,
} from './addons/agent-addon.ts'
export {
  type AudioLevelsSeam,
  createLive2dAudioAddon,
  LIVE2D_AUDIO_ADDON_NAME,
  type Live2dAudioAddonOptions,
} from './addons/audio-addon.ts'
export {
  createLive2dCommandsAddon,
  LIVE2D_COMMAND_EXPRESS_CAPABILITY,
  LIVE2D_COMMANDS_ADDON_NAME,
  LIVE2D_EXPRESS_CAPABILITY,
  LIVE2D_MANAGE_CAPABILITY,
} from './addons/commands-addon.ts'
export {
  createLive2dPermissionsAddon,
  LIVE2D_PERMISSIONS_ADDON_NAME,
} from './addons/permissions-addon.ts'
export {
  createLive2dWebuiAddon,
  LIVE2D_WEBUI_ADDON_NAME,
  LIVE2D_WEBUI_RPC_NAMESPACE,
  LIVE2D_WEBUI_SLOT_ASSET_HASH,
  LIVE2D_WEBUI_SLOT_ID,
  LIVE2D_WEBUI_TARGET_SLOT,
  type WebuiLive2dPublicAppOptionsLike,
  type WebuiLive2dRpcSpecLike,
  type WebuiLive2dSeam,
  type WebuiLive2dSlotLike,
} from './addons/webui-addon.ts'
export {
  type CreateLive2dErrorOptions,
  CUBISM_CORE_JS_FILENAME,
  createLive2dError,
  DEFAULT_BG_ALPHA,
  DEFAULT_BG_COLOR,
  DEFAULT_CUBISM_CORE_URL,
  DEFAULT_CUBISM_SDK_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_LIP_SYNC_GAIN,
  DEFAULT_LIVE2D_HOST,
  DEFAULT_LIVE2D_PORT,
  DEFAULT_LIVE2D_SDK_DIR,
  DEFAULT_MODELS_DIR,
  DEFAULT_SCALE_FACTOR,
  DEFAULT_STAGE_BG_DIR,
  DYNAMIC_LIVE2D_PORT,
  formatLive2dErrorMessage,
  HEX_COLOR_PATTERN,
  LIVE2D_EVENT_EXECUTOR_STATE,
  LIVE2D_EVENT_MODEL_LOADED,
  LIVE2D_EVENT_STAGE_CHANGED,
  LIVE2D_PACKAGE_NAME,
  LIVE2D_PUBLIC_BASE_PATH,
  LIVE2D_SERVICE_KEY,
  Live2dBgMode,
  type Live2dDisplayPayload,
  type Live2dEmotionMapping,
  Live2dEmotionMappingSchema,
  Live2dErrorCode,
  Live2dExecutorState,
  type Live2dExecutorStateEvent,
  type Live2dExtraAssetConfig,
  Live2dExtraAssetConfigSchema,
  Live2dExtraAssetType,
  type Live2dLoadModelResult,
  type Live2dModelLoadedEvent,
  type Live2dModelSnapshot,
  type Live2dParametersSnapshot,
  type Live2dPlayMotionOptions,
  Live2dPluginConfig,
  type Live2dPluginConfigInput,
  Live2dRenderBackend,
  type Live2dServiceApi,
  type Live2dStageChangedEvent,
  Live2dStageConfig,
  Live2dStagePatchSchema,
  type Live2dSubtitleState,
  Live2dTransformConfig,
  Live2dTransformPatchSchema,
  type Live2dWebglModelAssets,
  type Live2dWebglPushFrame,
  type Live2dWebglStatePayload,
  MAX_BG_ALPHA,
  MAX_LIP_SYNC_GAIN,
  MAX_LIVE2D_PORT,
  MAX_SCALE_FACTOR,
  MIN_BG_ALPHA,
  MIN_LIP_SYNC_GAIN,
  MIN_LIVE2D_PORT,
  MIN_SCALE_FACTOR,
  mergeDefinedPatch,
  parseStagePatch,
  parseTransformPatch,
  resolveConfiguredDirectory,
} from './config.ts'
export {
  type ConfigWritebackFlushResult,
  DEFAULT_WRITEBACK_DEBOUNCE_MS,
  findLive2dConfigEntry,
  findLive2dEntryIndex,
  isLive2dConfigEntry,
  LIVE2D_SILENT_WRITEBACK_ACTOR,
  Live2dConfigWritebackCoordinator,
  type Live2dConfigWritebackOptions,
  type Live2dEntryMatchHint,
} from './config-writeback.ts'
export {
  type CubismCanvasInfoLike,
  type CubismCanvasProjection,
  computeCubismCanvasProjection,
  computeMotionFadeWeight,
  evaluateMotion3Curve,
  evaluateMotion3Frame,
  Motion3SegmentType,
  type ParsedMotion3Curve,
  type ParsedMotion3Document,
  parseMotion3Document,
} from './cubism-motion.ts'
export {
  type CubismSdkEnsureResult,
  type CubismSdkSource,
  type EnsureCubismCoreSdkOptions,
  ensureCubismCoreSdk,
  isValidCubismCoreScript,
  type Live2dSdkFetchFn,
} from './cubism-sdk-fetcher.ts'
export {
  type AudioLevelSampleLike,
  type AudioLevelsFrameLike,
  computeVoiceMouthTarget,
  DEFAULT_LIP_SYNC_ATTACK_ALPHA,
  DEFAULT_LIP_SYNC_DELTA_THRESHOLD,
  DEFAULT_LIP_SYNC_MIN_INTERVAL_MS,
  DEFAULT_LIP_SYNC_NOISE_FLOOR,
  DEFAULT_LIP_SYNC_RELEASE_ALPHA,
  DEFAULT_LIP_SYNC_SILENCE_HOLD_MS,
  DEFAULT_LIP_SYNC_ZERO_EPSILON,
  LIP_SYNC_VOICE_PEAK_WEIGHT,
  LIP_SYNC_VOICE_RMS_WEIGHT,
  LipSyncProcessor,
  type LipSyncProcessorOptions,
} from './lip-sync.ts'
export {
  type ControlledAssetValidationResult,
  DEFAULT_MODEL_VALIDATION_LIMITS,
  type ImageHeaderInspectionResult,
  inspectImageHeaderFile,
  isCanonicalPathConfined,
  MAX_EXPRESSION_COUNT,
  MAX_EXTRA_JSON_BYTES,
  MAX_MOC3_BYTES,
  MAX_MODEL3_JSON_BYTES,
  MAX_MOTION_COUNT,
  MAX_SCAN_DEPTH,
  MAX_TEXTURE_COUNT,
  MAX_TEXTURE_EDGE_PX,
  MAX_TEXTURE_FILE_BYTES,
  MAX_TOTAL_TEXTURE_BYTES,
  MAX_TOTAL_TEXTURE_PIXELS,
  type ModelValidationDiagnostic,
  ModelValidationDiagnosticCode,
  ModelValidationErrorKind,
  type ModelValidationLimits,
  type ModelValidationResult,
  type ParsedImageDimensions,
  parseImageHeaderBytes,
  readConfinedFileBounded,
  scanModelsDirectory,
  type ValidatedExpressionAsset,
  type ValidatedModelPackage,
  type ValidatedMotionAsset,
  type ValidatedTextureAsset,
  validateExtraModelAsset,
  validateLexicalRelativePath,
  validateModelPackage,
  validateStageBackgroundImage,
} from './model-validator.ts'
export {
  createLive2dPlugin,
  Live2dService,
  type Live2dServiceRuntimeOptions,
} from './service.ts'
export {
  DEFAULT_LIVE2D_WS_INBOUND_BURST,
  DEFAULT_LIVE2D_WS_INBOUND_RATE_PER_SEC,
  DEFAULT_LIVE2D_WS_MAX_RATE_DROPS,
  LIVE2D_WS_CLOSE_GOING_AWAY,
  LIVE2D_WS_CLOSE_POLICY_VIOLATION,
  LIVE2D_WS_CLOSE_SLOW_CONSUMER,
  LIVE2D_WS_CLOSE_UNAUTHORIZED,
  type Live2dPublicFetchApp,
  Live2dWebglHub,
  type Live2dWebglHubOptions,
  type Live2dWsUpgradeContext,
  MAX_CUBISM_CORE_JS_BYTES,
  MAX_LIVE2D_WS_BUFFERED_BYTES,
  MAX_LIVE2D_WS_CLIENTS,
  MAX_LIVE2D_WS_INBOUND_BYTES,
} from './webgl-hub.ts'
export {
  buildLive2dWebglHtml,
  LIVE2D_WEBGL_CSP_HEADER,
  LIVE2D_WEBGL_RENDERER_SCRIPT,
} from './webgl-renderer-assets.ts'

/** Standard Cordis config schema export alias for loader introspection. */
export const Config = Live2dPluginConfig

export default Live2dService
