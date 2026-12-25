/**
 * Database-free cross-platform WebGL Live2D avatar renderer and interaction service
 * (`Live2dService` / `ctx.live2d`).
 *
 * Coordinates untrusted `.model3.json` security validation (TOCTOU-free `FileHandle`
 * confinement), {@link Live2dWebglHub} (`/public/plugin-live2d` + optional standalone
 * loopback HTTP/WS server), honest `webgl-cubism` vs. `webgl-preview` backend reporting,
 * isolated optional sub-plugins (`audio`, `permissions`, `commands`, `agent`, `webui`),
 * and debounced L0 silent configuration writeback with strict echo suppression.
 */

import { randomBytes } from 'node:crypto'
import path from 'node:path'
import {
  type ConfigReconciledEvent,
  type Context,
  createSecretRedactor,
  type Disposable,
  definePlugin,
  isJsonValueEqual,
  type PluginDefinition,
  Service,
} from '@elysia-ai/kernel'
import { createLive2dAgentAddon } from './addons/agent-addon.ts'
import { createLive2dAudioAddon } from './addons/audio-addon.ts'
import { createLive2dCommandsAddon } from './addons/commands-addon.ts'
import { createLive2dPermissionsAddon } from './addons/permissions-addon.ts'
import { createLive2dWebuiAddon } from './addons/webui-addon.ts'
import {
  createLive2dError,
  DEFAULT_CUBISM_SDK_DOWNLOAD_TIMEOUT_MS,
  LIVE2D_EVENT_EXECUTOR_STATE,
  LIVE2D_EVENT_MODEL_LOADED,
  LIVE2D_EVENT_STAGE_CHANGED,
  LIVE2D_PUBLIC_BASE_PATH,
  LIVE2D_SERVICE_KEY,
  Live2dBgMode,
  type Live2dDisplayPayload,
  Live2dErrorCode,
  Live2dExecutorState,
  type Live2dExtraAssetConfig,
  Live2dExtraAssetType,
  type Live2dLoadModelResult,
  type Live2dModelSnapshot,
  type Live2dParametersSnapshot,
  type Live2dPlayMotionOptions,
  Live2dPluginConfig,
  type Live2dPluginConfigInput,
  Live2dRenderBackend,
  type Live2dServiceApi,
  type Live2dStageChangedEvent,
  type Live2dStageConfig,
  type Live2dSubtitleState,
  type Live2dTransformConfig,
  type Live2dWebglModelAssets,
  type Live2dWebglPushFrame,
  type Live2dWebglStatePayload,
  mergeDefinedPatch,
  parseStagePatch,
  parseTransformPatch,
  resolveConfiguredDirectory,
} from './config.ts'
import {
  type ConfigWritebackFlushResult,
  findLive2dEntryIndex,
  LIVE2D_SILENT_WRITEBACK_ACTOR,
  Live2dConfigWritebackCoordinator,
} from './config-writeback.ts'
import { ensureCubismCoreSdk, type Live2dSdkFetchFn } from './cubism-sdk-fetcher.ts'
import {
  type ModelValidationLimits,
  scanModelsDirectory,
  type ValidatedModelPackage,
  validateExtraModelAsset,
  validateModelPackage,
  validateStageBackgroundImage,
} from './model-validator.ts'
import { Live2dWebglHub } from './webgl-hub.ts'

const LIVE2D_LOGGER_SCOPE = 'plugin-live2d'
const LIVE2D_SERVICE_EFFECT_LABEL = 'plugin-live2d:service'
const LIVE2D_STATE_SUB_EFFECT_LABEL = 'plugin-live2d:state-subscriber'
const LIVE2D_TOKEN_SECRET_KEY = 'live2d.renderer_token'
const LEGACY_LIVE2D_TOKEN_SECRET_KEY = 'live2d.executor_token'
const CONFIG_RECONCILED_EVENT = 'config/reconciled' as const
const GENERATED_TOKEN_BYTES = 24
const MIN_MOUTH_OPEN_Y = 0
const MAX_MOUTH_OPEN_Y = 1
const HTTP_URL_SCHEME = 'http://'
const HTTPS_URL_SCHEME = 'https://'
const ENTRIES_POINTER_ROOT = '/entries'
const CONFIG_POINTER_SEGMENT = 'config'
const INTERACTION_LOCKED_SECTION_KEY = 'interactionLocked' as const
const STAGE_SECTION_KEY = 'stage' as const
const TRANSFORM_SECTION_KEY = 'transform' as const
const SDK_DIR_SECTION_KEY = 'sdkDir' as const
const AUTO_DOWNLOAD_SDK_SECTION_KEY = 'autoDownloadSdk' as const
const CUBISM_CORE_URL_SECTION_KEY = 'cubismCoreUrl' as const
const STANDALONE_ENABLED_SECTION_KEY = 'standaloneEnabled' as const
const HOST_SECTION_KEY = 'host' as const
const PORT_SECTION_KEY = 'port' as const
const TOKEN_SECTION_KEY = 'token' as const
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const DEFAULT_SUBTITLE_STYLE = 'default'
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const OFFLINE_RESPONSE_TEXT = 'Live2D WebGL renderer offline'
const CONTENT_TYPE_TEXT_PLAIN = 'text/plain; charset=utf-8'
const CACHE_CONTROL_NO_STORE = 'no-store'
const LIVE2D_OFFLINE_ERROR = 'live2d-offline'
const CONFIG_RECONCILED_STATUS_APPLIED = 'applied'
const CUBISM_SDK_SOURCE_DOWNLOADED = 'downloaded'
const HOST_RUNTIME_SERVICE_KEY = 'hostRuntime'
const WEBUI_SERVICE_KEY = 'webui'
const RUNTIME_SERVICE_KEY = 'runtime'
const LOADER_SERVICE_KEY = 'loader'

const SDK_CONFIG_FIELD_KEYS = [
  SDK_DIR_SECTION_KEY,
  AUTO_DOWNLOAD_SDK_SECTION_KEY,
  CUBISM_CORE_URL_SECTION_KEY,
] as const

const BASE_WEBGL_FEATURES = ['webgl2', 'lip-sync', 'subtitle', 'stage', 'transform'] as const
const CUBISM_WEBGL_FEATURES = ['motion3', 'stencil-mask', 'cubism-core-js'] as const
const PREVIEW_WEBGL_FEATURES = ['texture-preview'] as const

/**
 * Optional runtime overrides accepted by {@link Live2dService} and {@link createLive2dPlugin}
 * for deterministic tests or custom workspace roots.
 */
export interface Live2dServiceRuntimeOptions {
  /** Workspace root directory used to resolve relative `modelsDir`, `stageBackgroundDir`, and `sdkDir`. */
  readonly rootDir?: string
  /** Optional explicit `entries[i].id` for targeted silent L0 config writebacks. */
  readonly entryId?: string
  /** Silent config writeback debounce window override in milliseconds. */
  readonly writebackDebounceMs?: number
  /** Lip-sync minimum dispatch interval override in milliseconds. */
  readonly lipSyncMinIntervalMs?: number
  /** Lip-sync delta threshold override. */
  readonly lipSyncDeltaThreshold?: number
  /** Lip-sync silence hold watchdog override in milliseconds. */
  readonly lipSyncSilenceHoldMs?: number
  /** Optional custom model package resource caps. */
  readonly modelValidationLimits?: Partial<ModelValidationLimits>
  /** Optional custom Fetch function for downloading `live2dcubismcore.min.js`. */
  readonly sdkFetchFn?: Live2dSdkFetchFn
  /** Optional timeout override in milliseconds for Cubism Core SDK auto-download. */
  readonly sdkDownloadTimeoutMs?: number
  /** Injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
}

interface MutableLive2dModelState {
  isLoaded: boolean
  backend: Live2dRenderBackend
  isSdkAvailable: boolean
  path: string
  expressions: string[]
  motions: string[]
  currentExpression: string | null
  activeMotion: string
  mouthOpenY: number
  fps: number
  diagnostics: readonly string[]
  assets: Live2dWebglModelAssets | null
  subtitle: Live2dSubtitleState | null
}

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase())
}

function generateRendererToken(): string {
  return randomBytes(GENERATED_TOKEN_BYTES).toString('base64url')
}

function shouldAllowUnauthenticatedStandalone(explicitToken: string | null, host: string): boolean {
  return explicitToken === null && isLoopbackHost(host)
}

function clampMouthOpenY(value: number): number {
  if (!Number.isFinite(value)) return MIN_MOUTH_OPEN_Y
  return Math.max(MIN_MOUTH_OPEN_Y, Math.min(MAX_MOUTH_OPEN_Y, value))
}

function toPosixRelative(rootDir: string, targetPath: string): string {
  return path.relative(rootDir, targetPath).split(path.sep).join('/')
}

function hasPointerTargetingSection(
  changedPointers: readonly string[],
  entryIndex: number,
  sectionKey: string,
): boolean {
  const entryPrefix = `${ENTRIES_POINTER_ROOT}/${String(entryIndex)}`
  const configPrefix = `${entryPrefix}/${CONFIG_POINTER_SEGMENT}`
  const sectionPrefix = `${configPrefix}/${sectionKey}`
  const sectionSlashPrefix = `${sectionPrefix}/`

  return changedPointers.some(
    (pointer) =>
      pointer === ENTRIES_POINTER_ROOT ||
      pointer === entryPrefix ||
      pointer === configPrefix ||
      pointer === sectionPrefix ||
      pointer.startsWith(sectionSlashPrefix),
  )
}

function hasConfigFieldChanged<TKey extends keyof Live2dPluginConfig>(
  changedPointers: readonly string[],
  entryIndex: number,
  prevConfig: Live2dPluginConfig,
  nextConfig: Live2dPluginConfig,
  fieldKey: TKey,
): boolean {
  return (
    hasPointerTargetingSection(changedPointers, entryIndex, fieldKey) &&
    prevConfig[fieldKey] !== nextConfig[fieldKey]
  )
}

interface ExternalConfigDiffPlan {
  readonly shouldSyncLocked: boolean
  readonly shouldSyncStage: boolean
  readonly shouldSyncTransform: boolean
  readonly shouldSyncSdk: boolean
  readonly shouldSyncToken: boolean
  readonly hasHostChanged: boolean
  readonly shouldRebindStandalone: boolean
}

function hasAnyConfigFieldChanged(
  changedPointers: readonly string[],
  entryIndex: number,
  prevConfig: Live2dPluginConfig,
  nextConfig: Live2dPluginConfig,
  fieldKeys: readonly (keyof Live2dPluginConfig)[],
): boolean {
  return fieldKeys.some((fieldKey) =>
    hasConfigFieldChanged(changedPointers, entryIndex, prevConfig, nextConfig, fieldKey),
  )
}

function resolveHostRuntimeRootDir(ctx: Context): string | undefined {
  const hostRuntime = ctx.get(HOST_RUNTIME_SERVICE_KEY, true) as
    | { readonly rootDir?: unknown }
    | undefined
  return typeof hostRuntime?.rootDir === 'string' && hostRuntime.rootDir.length > 0
    ? hostRuntime.rootDir
    : undefined
}

function resolveActiveWebuiOrigin(ctx: Context): string | null {
  const webuiService = ctx.get(WEBUI_SERVICE_KEY, true) as
    | { readonly baseUrl?: string | null }
    | undefined
  if (webuiService === undefined) return null
  const webuiConfig = ctx.config.getSnapshot().data.webui
  if (!webuiConfig.enabled) return null
  if (typeof webuiService.baseUrl === 'string' && webuiService.baseUrl.length > 0) {
    return webuiService.baseUrl.replace(/\/$/, '')
  }
  const scheme = webuiConfig.tls !== undefined ? HTTPS_URL_SCHEME : HTTP_URL_SCHEME
  return `${scheme}${webuiConfig.host}:${String(webuiConfig.port)}`
}

function buildWebglAssetsFromValidatedPackage(
  canonicalModelsRoot: string,
  modelPackage: ValidatedModelPackage,
): Live2dWebglModelAssets {
  const expressionFiles: Record<string, string> = {}
  for (const expression of modelPackage.expressions) {
    expressionFiles[expression.name] = toPosixRelative(
      canonicalModelsRoot,
      expression.canonicalPath,
    )
  }
  const motionFiles: Record<string, string> = {}
  for (const motion of modelPackage.motions) {
    motionFiles[motion.name] = toPosixRelative(canonicalModelsRoot, motion.canonicalPath)
  }
  return Object.freeze({
    relativeModelPath: modelPackage.relativeModelPath,
    moc3RelPath: toPosixRelative(canonicalModelsRoot, modelPackage.canonicalMoc3Path),
    textureRelPaths: Object.freeze(
      modelPackage.textures.map((texture) =>
        toPosixRelative(canonicalModelsRoot, texture.canonicalPath),
      ),
    ),
    expressionFiles: Object.freeze(expressionFiles),
    motionFiles: Object.freeze(motionFiles),
  })
}

function computeHonestFeatures(isCubismBackend: boolean): readonly string[] {
  return Object.freeze([
    ...BASE_WEBGL_FEATURES,
    ...(isCubismBackend ? CUBISM_WEBGL_FEATURES : PREVIEW_WEBGL_FEATURES),
  ])
}

/**
 * Authoritative L6 database-free cross-platform WebGL Live2D service registered on `ctx.live2d`.
 */
export class Live2dService extends Service implements Live2dServiceApi {
  /** Authoritative Cordis service key mounted at `ctx.live2d`. */
  static readonly provide = LIVE2D_SERVICE_KEY
  /** Strong dependency ensuring `ctx.config` is `ACTIVE` before startup (0 DB tables). */
  static readonly inject = ['config'] as const
  /** Synchronous Zod v4 plugin configuration schema. */
  static readonly Config = Live2dPluginConfig

  private readonly serviceCtx: Context
  private readonly runtimeOptions: Live2dServiceRuntimeOptions
  private readonly rootDir: string
  private readonly resolvedModelsDir: string
  private readonly fallbackRedactor = createSecretRedactor()
  private readonly resolvedStageBgDir: string
  private readonly now: () => number
  private readonly stateSubscribers = new Set<(frame: Live2dWebglPushFrame) => void>()

  private resolvedSdkDir: string
  private sdkAbortController: AbortController | null = null
  private config: Live2dPluginConfig
  private activeCanonicalModelRoot: string | null = null
  private activeCanonicalModelsRoot: string | null = null
  private modelState: MutableLive2dModelState
  private transformState: Live2dTransformConfig
  private stageState: Live2dStageConfig
  private isInteractionLocked: boolean
  private webglHub: Live2dWebglHub | null = null
  private activeToken = ''
  private writebackCoordinator: Live2dConfigWritebackCoordinator | null = null
  private cachedResolvedEntryId: string | undefined = undefined
  private configSyncQueue: Promise<void> = Promise.resolve()
  private isOnline = false

  /**
   * Construct a {@link Live2dService} bound to a Cordis {@link Context}.
   *
   * @param ctx - Owning Cordis context providing `config`.
   * @param rawConfig - Raw or validated {@link Live2dPluginConfig} input.
   * @param runtimeOptions - Optional workspace path, timer, and SDK download overrides.
   */
  constructor(
    ctx: Context,
    rawConfig?: Live2dPluginConfigInput,
    runtimeOptions?: Live2dServiceRuntimeOptions,
  ) {
    super(ctx, Live2dService.provide)
    this.serviceCtx = ctx
    this.runtimeOptions = runtimeOptions ?? {}
    this.now = this.runtimeOptions.now ?? Date.now
    this.config = Live2dPluginConfig.parse(rawConfig ?? {})

    const rootDir = this.runtimeOptions.rootDir ?? resolveHostRuntimeRootDir(ctx) ?? process.cwd()
    this.rootDir = rootDir
    this.resolvedModelsDir = resolveConfiguredDirectory(this.config.modelsDir, rootDir)
    this.resolvedStageBgDir = resolveConfiguredDirectory(this.config.stageBackgroundDir, rootDir)
    this.resolvedSdkDir = resolveConfiguredDirectory(this.config.sdkDir, rootDir)
    this.transformState = { ...this.config.transform }
    this.stageState = { ...this.config.stage }
    this.isInteractionLocked = this.config.interactionLocked
    this.modelState = {
      isLoaded: false,
      backend: Live2dRenderBackend.WEBGL_PREVIEW,
      isSdkAvailable: false,
      path: this.config.activeModelPath,
      expressions: [],
      motions: [],
      currentExpression: null,
      activeMotion: '',
      mouthOpenY: MIN_MOUTH_OPEN_Y,
      fps: 0,
      diagnostics: Object.freeze([]),
      assets: null,
      subtitle: null,
    }
  }

  /** Whether the WebGL Live2D hub is initialized and ready. */
  get connected(): boolean {
    return this.isOnline && this.webglHub !== null
  }

  /** Internal helper exposing the active {@link Live2dWebglHub} to `addons/webui-addon.ts`. */
  getWebglHub(): Live2dWebglHub | null {
    return this.webglHub
  }

  /** @inheritdoc */
  async serveWebglAsset(routePath: string): Promise<Response> {
    if (this.webglHub === null) {
      return new Response(OFFLINE_RESPONSE_TEXT, {
        status: HTTP_STATUS_SERVICE_UNAVAILABLE,
        headers: {
          'Content-Type': CONTENT_TYPE_TEXT_PLAIN,
          'Cache-Control': CACHE_CONTROL_NO_STORE,
        },
      })
    }
    return this.webglHub.serveAssetByRoutePath(routePath)
  }

  /** Initialize SDK availability detection, start WebGL hub, mount addons, and load initial model. */
  async [Service.init](): Promise<void> {
    await this.serviceCtx.effect(async () => {
      const explicitToken = this.resolveExplicitRendererToken()
      const token = explicitToken ?? generateRendererToken()
      const shouldAllowUnauthStandalone = shouldAllowUnauthenticatedStandalone(
        explicitToken,
        this.config.host,
      )
      this.activeToken = token
      const sdkAbortController = new AbortController()
      this.sdkAbortController = sdkAbortController
      await this.ensureOptionalCubismSdk()

      const writeback = this.createWritebackCoordinator()
      const hub = this.createWebglHub(token, shouldAllowUnauthStandalone)
      this.writebackCoordinator = writeback
      this.webglHub = hub
      this.isOnline = true
      try {
        // Load the configured model before opening listeners so first snapshots carry model.loaded=true.
        await this.loadInitialModelIfConfigured()
        await this.startStandaloneIfNeeded(hub)
      } catch (error: unknown) {
        await this.teardownHubResources(writeback, hub)
        throw error
      }

      this.serviceCtx.emit(
        LIVE2D_EVENT_EXECUTOR_STATE,
        Object.freeze({ state: Live2dExecutorState.ONLINE }),
      )

      const detachConfigListener = this.serviceCtx.on(CONFIG_RECONCILED_EVENT, (event) => {
        // Serialize async config syncs so rapid port/host edits cannot interleave stop/start.
        this.configSyncQueue = this.configSyncQueue.then(
          () => this.reconcileExternalConfigChange(event),
          () => this.reconcileExternalConfigChange(event),
        )
      })
      this.mountOptionalAddons()

      this.serviceCtx.logger(LIVE2D_LOGGER_SCOPE).info(
        {
          backend: this.modelState.backend,
          sdkAvailable: this.modelState.isSdkAvailable,
          standalonePort: hub.boundPort,
        },
        'live2d webgl renderer service online',
      )

      return async () => {
        detachConfigListener()
        sdkAbortController.abort()
        this.sdkAbortController = null
        await this.teardownHubResources(writeback, hub)
        this.serviceCtx.emit(
          LIVE2D_EVENT_EXECUTOR_STATE,
          Object.freeze({ state: Live2dExecutorState.STOPPED }),
        )
      }
    }, LIVE2D_SERVICE_EFFECT_LABEL)
  }

  /** Return an immutable snapshot of the active Live2D model and honest WebGL capabilities. */
  getStatus(): Live2dModelSnapshot {
    return Object.freeze({
      loaded: this.modelState.isLoaded,
      backend: this.modelState.backend,
      path: this.modelState.path,
      expressions: Object.freeze([...this.modelState.expressions]),
      motions: Object.freeze([...this.modelState.motions]),
      currentExpression: this.modelState.currentExpression,
      fps: this.modelState.fps,
      features: computeHonestFeatures(this.modelState.backend === Live2dRenderBackend.WEBGL_CUBISM),
      diagnostics: this.modelState.diagnostics,
    })
  }

  /** Return a full immutable parameter snapshot (model, transform, stage, interactionLocked, emotions). */
  getParametersSnapshot(): Live2dParametersSnapshot {
    return Object.freeze({
      connected: this.connected,
      model: this.getStatus(),
      activeMotion: this.modelState.activeMotion,
      mouthOpenY: this.modelState.mouthOpenY,
      transform: Object.freeze({ ...this.transformState }),
      stage: Object.freeze({ ...this.stageState }),
      interactionLocked: this.isInteractionLocked,
      emotionKeys: Object.freeze(Object.keys(this.config.emotionMap)),
    })
  }

  /** Return the complete render-ready WebGL Live2D state payload. */
  getWebglState(): Live2dWebglStatePayload {
    return Object.freeze({
      backend: this.modelState.backend,
      sdkAvailable: this.modelState.isSdkAvailable,
      connected: this.connected,
      clientCount: this.webglHub?.clientCount ?? 0,
      model: this.getStatus(),
      assets: this.modelState.assets,
      activeMotion: this.modelState.activeMotion,
      mouthOpenY: this.modelState.mouthOpenY,
      transform: Object.freeze({ ...this.transformState }),
      stage: Object.freeze({ ...this.stageState }),
      interactionLocked: this.isInteractionLocked,
      subtitle: this.modelState.subtitle,
      updatedAt: this.now(),
    })
  }

  /** Return the active WebGL renderer URL (standalone server when bound, otherwise `/public/plugin-live2d`). */
  getRendererUrl(): string | null {
    if (!this.isOnline || this.webglHub === null) return null
    const standaloneUrl = this.webglHub.standaloneUrl
    if (standaloneUrl !== null) return standaloneUrl
    const webuiOrigin = resolveActiveWebuiOrigin(this.serviceCtx)
    if (webuiOrigin === null) return null
    return `${webuiOrigin}${LIVE2D_PUBLIC_BASE_PATH}/?token=${encodeURIComponent(this.activeToken)}`
  }

  /** Subscribe to in-process live WebGL state & 30Hz lip-sync frames; auto-disposes with caller `ctx.effect`. */
  subscribeState(listener: (frame: Live2dWebglPushFrame) => void): Disposable {
    let isDisposed = false
    const disposeEffect = this.ctx.effect(() => {
      this.stateSubscribers.add(listener)
      return () => {
        if (isDisposed) return
        isDisposed = true
        this.stateSubscribers.delete(listener)
      }
    }, LIVE2D_STATE_SUB_EFFECT_LABEL)

    return () => {
      if (isDisposed) return
      isDisposed = true
      this.stateSubscribers.delete(listener)
      disposeEffect()
    }
  }

  /** Validate an untrusted `.model3.json` package and publish it to WebGL renderer clients. */
  async loadModel(relativePath: string): Promise<Live2dLoadModelResult> {
    const validation = await validateModelPackage(
      this.resolvedModelsDir,
      relativePath,
      this.runtimeOptions.modelValidationLimits,
    )
    if (!validation.isOk) {
      this.serviceCtx
        .logger(LIVE2D_LOGGER_SCOPE)
        .warn(
          { relativePath, errorKind: validation.errorKind, errorCode: validation.errorCode },
          validation.errorMessage,
        )
      return Object.freeze({
        ok: false,
        diagnostics: Object.freeze([]),
        error: validation.errorMessage,
      })
    }

    if (!this.connected) {
      return Object.freeze({
        ok: false,
        diagnostics: validation.package.diagnostics,
        error: LIVE2D_OFFLINE_ERROR,
      })
    }

    await this.ensureOptionalCubismSdk()
    const modelPackage = validation.package
    const canonicalModelsRoot = path.resolve(
      modelPackage.canonicalModel3Path,
      ...modelPackage.relativeModelPath.split('/').map(() => '..'),
    )
    this.activeCanonicalModelRoot = modelPackage.canonicalModelRoot
    this.activeCanonicalModelsRoot = canonicalModelsRoot
    this.modelState.isLoaded = true
    this.modelState.backend = this.modelState.isSdkAvailable
      ? Live2dRenderBackend.WEBGL_CUBISM
      : Live2dRenderBackend.WEBGL_PREVIEW
    this.modelState.path = modelPackage.relativeModelPath
    this.modelState.expressions = modelPackage.expressions.map((expression) => expression.name)
    this.modelState.motions = modelPackage.motions.map((motion) => motion.name)
    this.modelState.currentExpression = null
    this.modelState.activeMotion = ''
    this.modelState.diagnostics = modelPackage.diagnostics
    this.modelState.assets = buildWebglAssetsFromValidatedPackage(canonicalModelsRoot, modelPackage)

    this.pushFrame({ type: 'snapshot', state: this.getWebglState() })
    this.serviceCtx.emit(
      LIVE2D_EVENT_MODEL_LOADED,
      Object.freeze({ path: this.modelState.path, snapshot: this.getStatus() }),
    )
    return Object.freeze({ ok: true, diagnostics: this.modelState.diagnostics })
  }

  /** Reload the currently active model package and replay configured extra assets. */
  async reloadModel(): Promise<void> {
    const targetPath =
      this.modelState.path.length > 0 ? this.modelState.path : this.config.activeModelPath
    if (targetPath.length === 0) return

    const outcome = await this.loadModel(targetPath)
    if (!outcome.ok) {
      throw createLive2dError({
        code: Live2dErrorCode.INVALID_MODEL,
        message: outcome.error ?? `Failed to reload Live2D model "${targetPath}"`,
        details: { path: targetPath },
      })
    }
    await this.replayConfiguredExtraAssets()
  }

  /** List all safe `.model3.json` packages inside `modelsDir`. */
  async listModels(): Promise<readonly string[]> {
    return scanModelsDirectory(this.resolvedModelsDir)
  }

  /** Inject an extra expression or motion JSON file relative to the active model directory. */
  async loadExtra(asset: Live2dExtraAssetConfig): Promise<void> {
    this.assertOnline()
    if (
      this.activeCanonicalModelRoot === null ||
      this.activeCanonicalModelsRoot === null ||
      this.modelState.assets === null
    ) {
      throw createLive2dError({
        code: Live2dErrorCode.INVALID_MODEL,
        message: 'Cannot load extra Live2D resource before a model is loaded',
      })
    }

    const validation = await validateExtraModelAsset(this.activeCanonicalModelRoot, asset.file)
    if (!validation.isOk) {
      throw createLive2dError({
        code: validation.errorCode,
        message: validation.errorMessage,
        details: { file: asset.file, type: asset.type },
      })
    }

    const relativeAssetPath = toPosixRelative(
      this.activeCanonicalModelsRoot,
      validation.canonicalPath,
    )
    const label = asset.name ?? path.basename(asset.file, path.extname(asset.file))

    if (asset.type === Live2dExtraAssetType.EXPRESSION) {
      if (!this.modelState.expressions.includes(label)) {
        this.modelState.expressions = [...this.modelState.expressions, label]
      }
      this.modelState.assets = Object.freeze({
        ...this.modelState.assets,
        expressionFiles: Object.freeze({
          ...this.modelState.assets.expressionFiles,
          [label]: relativeAssetPath,
        }),
      })
    } else {
      const motionKey = asset.group !== undefined ? `${asset.group}/${label}` : label
      if (!this.modelState.motions.includes(motionKey)) {
        this.modelState.motions = [...this.modelState.motions, motionKey]
      }
      this.modelState.assets = Object.freeze({
        ...this.modelState.assets,
        motionFiles: Object.freeze({
          ...this.modelState.assets.motionFiles,
          [motionKey]: relativeAssetPath,
        }),
      })
    }

    this.pushFrame({ type: 'snapshot', state: this.getWebglState() })
  }

  /** Activate a loaded Live2D expression by name. */
  async setExpression(name: string): Promise<void> {
    this.assertOnline()
    const trimmed = name.trim()
    if (trimmed.length === 0) {
      throw createLive2dError({
        code: Live2dErrorCode.INVALID_ARGUMENT,
        message: 'Expression name must be a non-empty string',
      })
    }
    this.modelState.currentExpression = trimmed
    this.pushFrame({
      type: 'expression',
      currentExpression: trimmed,
      updatedAt: this.now(),
    })
  }

  /** Reset the active Live2D expression back to neutral default. */
  async resetExpression(): Promise<void> {
    this.assertOnline()
    this.modelState.currentExpression = null
    this.pushFrame({
      type: 'expression',
      currentExpression: null,
      updatedAt: this.now(),
    })
  }

  /** Trigger a loaded Live2D motion preferring `name`, with optional `group`/`index` fallback. */
  async playMotion(name: string, options?: Live2dPlayMotionOptions): Promise<void> {
    this.assertOnline()
    const trimmedName = name.trim()
    const trimmedGroup = options?.group?.trim() ?? ''
    if (trimmedName.length === 0 && trimmedGroup.length === 0) {
      throw createLive2dError({
        code: Live2dErrorCode.INVALID_ARGUMENT,
        message: 'playMotion requires a non-empty motion name or group',
      })
    }
    const resolvedMotion =
      trimmedName.length > 0
        ? trimmedName
        : options?.index !== undefined
          ? `${trimmedGroup}/${String(options.index)}`
          : trimmedGroup
    this.modelState.activeMotion = resolvedMotion
    this.pushFrame({
      type: 'motion',
      activeMotion: resolvedMotion,
      updatedAt: this.now(),
    })
  }

  /** Apply a semantic emotion key through `config.emotionMap`, falling back to a direct expression match. */
  async applyEmotion(emotionKey: string): Promise<void> {
    const trimmedKey = emotionKey.trim()
    if (trimmedKey.length === 0) return

    const mapping = this.config.emotionMap[trimmedKey]
    if (mapping !== undefined) {
      if (mapping.expression !== undefined) await this.setExpression(mapping.expression)
      if (mapping.motion !== undefined) await this.playMotion(mapping.motion)
      return
    }
    if (this.modelState.expressions.includes(trimmedKey)) {
      await this.setExpression(trimmedKey)
    }
  }

  /** Switch avatar costume by applying the corresponding costume expression. */
  async switchCostume(expressionName: string): Promise<void> {
    await this.setExpression(expressionName)
  }

  /** Render lightweight subtitle text over the Live2D WebGL viewport. */
  async showDisplay(payload: Live2dDisplayPayload): Promise<void> {
    this.assertOnline()
    if (
      payload.durationMs !== undefined &&
      (!Number.isInteger(payload.durationMs) || payload.durationMs < 0)
    ) {
      throw createLive2dError({
        code: Live2dErrorCode.INVALID_ARGUMENT,
        message: 'display.show durationMs must be a non-negative integer',
      })
    }

    const moderatedText = this.moderateSubtitleText(payload.text)
    if (moderatedText === null || moderatedText.length === 0) {
      this.modelState.subtitle = null
      this.pushFrame({ type: 'subtitle', subtitle: null })
      return
    }

    const nowMs = this.now()
    const subtitle: Live2dSubtitleState = Object.freeze({
      text: moderatedText,
      style: payload.style ?? DEFAULT_SUBTITLE_STYLE,
      emotion: payload.emotion ?? null,
      expiresAt:
        payload.durationMs !== undefined && payload.durationMs > 0
          ? nowMs + payload.durationMs
          : null,
      updatedAt: nowMs,
    })
    this.modelState.subtitle = subtitle
    this.pushFrame({ type: 'subtitle', subtitle })
  }

  /** Lock or unlock interactive viewport dragging and wheel zoom. */
  async setLocked(isLocked: boolean): Promise<void> {
    this.assertOnline()
    this.isInteractionLocked = isLocked
    this.pushStageFrame()
  }

  /** Apply a partial stage physics and background patch to WebGL clients. */
  async applyStage(patch: Partial<Live2dStageConfig>): Promise<void> {
    this.assertOnline()
    const validated = parseStagePatch(patch)
    if (Object.keys(validated).length === 0) return

    const nextBgImage = validated.bgImage ?? this.stageState.bgImage
    const hasExplicitBgImage = validated.bgImage !== undefined && validated.bgImage.length > 0
    const isEnteringImageMode = validated.bgMode === Live2dBgMode.IMAGE && nextBgImage.length > 0
    if (hasExplicitBgImage || isEnteringImageMode) {
      const backgroundValidation = await validateStageBackgroundImage(
        this.resolvedStageBgDir,
        nextBgImage,
      )
      if (!backgroundValidation.isOk) {
        throw createLive2dError({
          code: backgroundValidation.errorCode,
          message: backgroundValidation.errorMessage,
          details: { bgImage: nextBgImage },
        })
      }
    }

    this.stageState = mergeDefinedPatch(this.stageState, validated)
    this.pushStageFrame()
  }

  /** Apply a partial 2D affine scale/offset model transform patch. */
  async applyTransform(patch: Partial<Live2dTransformConfig>): Promise<void> {
    this.assertOnline()
    const validated = parseTransformPatch(patch)
    if (Object.keys(validated).length === 0) return

    this.transformState = mergeDefinedPatch(this.transformState, validated)
    this.pushStageFrame()
  }

  /** Dispatch a lightweight 30Hz `lipSync` mouth openness update (`0..1`). */
  sendLipSync(mouthOpenY: number): void {
    const clamped = clampMouthOpenY(mouthOpenY)
    this.modelState.mouthOpenY = clamped
    if (!this.connected) return
    this.pushFrame({ type: 'lipSync', mouthOpenY: clamped, ts: this.now() })
  }

  /** Flush any buffered debounced silent config writeback edits immediately. */
  async flushSilentWriteback(): Promise<ConfigWritebackFlushResult> {
    if (this.writebackCoordinator === null) return { isWritten: false, editCount: 0 }
    return this.writebackCoordinator.flushNow()
  }

  /** Notify the service of an interactive stage/transform change (with echo-suppressed writeback). */
  reportClientStageChanged(event: Live2dStageChangedEvent): void {
    this.applyRemoteStageChanged(event)
  }

  private createWebglHub(token: string, shouldAllowUnauthStandalone: boolean): Live2dWebglHub {
    return new Live2dWebglHub({
      token,
      shouldAllowUnauthenticatedStandalone: shouldAllowUnauthStandalone,
      modelsDir: this.resolvedModelsDir,
      stageBackgroundDir: this.resolvedStageBgDir,
      sdkDir: this.resolvedSdkDir,
      getState: () => this.getWebglState(),
      onClientTelemetry: (fps, backend, reason) => this.handleClientTelemetry(fps, backend, reason),
      onClientStageChanged: (event) => this.applyRemoteStageChanged(event),
    })
  }

  private handleClientTelemetry(fps: number, backend: Live2dRenderBackend, reason?: string): void {
    this.modelState.fps = fps
    if (backend === Live2dRenderBackend.WEBGL_CUBISM && this.modelState.isSdkAvailable) {
      this.modelState.backend = Live2dRenderBackend.WEBGL_CUBISM
      return
    }
    if (
      this.modelState.isLoaded &&
      backend === Live2dRenderBackend.WEBGL_PREVIEW &&
      this.modelState.backend !== Live2dRenderBackend.WEBGL_PREVIEW
    ) {
      this.modelState.backend = Live2dRenderBackend.WEBGL_PREVIEW
      this.serviceCtx.logger(LIVE2D_LOGGER_SCOPE).warn(
        {
          sdkAvailable: this.modelState.isSdkAvailable,
          ...(reason !== undefined && reason.length > 0 ? { reason } : {}),
        },
        'WebGL client downgraded Live2D backend to webgl-preview (Cubism SDK load or moc3 init failed)',
      )
    }
  }

  private async startStandaloneIfNeeded(hub: Live2dWebglHub): Promise<void> {
    if (!this.config.standaloneEnabled) return
    try {
      await hub.startStandalone(this.config.host, this.config.port)
    } catch (error: unknown) {
      throw createLive2dError({
        code: Live2dErrorCode.EXECUTOR_START_FAILED,
        message: `Failed to start standalone WebGL Live2D server on ${this.config.host}:${String(this.config.port)}`,
        cause: error,
      })
    }
  }

  private async loadInitialModelIfConfigured(): Promise<void> {
    if (this.config.activeModelPath.trim().length === 0) return
    const loadOutcome = await this.loadModel(this.config.activeModelPath)
    if (loadOutcome.ok) await this.replayConfiguredExtraAssets()
  }

  private moderateSubtitleText(rawText: string): string | null {
    if (rawText.length === 0) return ''
    const runtimeModerator = this.serviceCtx.get(RUNTIME_SERVICE_KEY, true) as
      | {
          readonly moderateOutboundText?: (
            text: string,
          ) =>
            | { readonly isBlocked: true; readonly reason: string }
            | { readonly isBlocked: false; readonly text: string }
        }
      | undefined
    if (typeof runtimeModerator?.moderateOutboundText !== 'function') {
      return this.fallbackRedactor.redactString(rawText)
    }
    const moderationResult = runtimeModerator.moderateOutboundText(rawText)
    return moderationResult.isBlocked ? null : moderationResult.text
  }

  private async ensureOptionalCubismSdk(): Promise<void> {
    const result = await ensureCubismCoreSdk({
      sdkDir: this.resolvedSdkDir,
      url: this.config.cubismCoreUrl,
      autoDownloadSdk: this.config.autoDownloadSdk,
      timeoutMs: this.runtimeOptions.sdkDownloadTimeoutMs ?? DEFAULT_CUBISM_SDK_DOWNLOAD_TIMEOUT_MS,
      fetchFn: this.runtimeOptions.sdkFetchFn,
      signal: this.sdkAbortController?.signal,
    })
    this.modelState.isSdkAvailable = result.isAvailable
    this.modelState.backend = result.isAvailable
      ? Live2dRenderBackend.WEBGL_CUBISM
      : Live2dRenderBackend.WEBGL_PREVIEW

    const logger = this.serviceCtx.logger(LIVE2D_LOGGER_SCOPE)
    if (result.source === CUBISM_SDK_SOURCE_DOWNLOADED) {
      logger.info(
        {
          url: this.config.cubismCoreUrl,
          sdkDir: this.resolvedSdkDir,
          byteLength: result.byteLength,
        },
        'downloaded and cached Cubism Core WebGL runtime',
      )
      return
    }
    if (
      !result.isAvailable &&
      this.config.autoDownloadSdk &&
      result.failureReason !== undefined &&
      this.sdkAbortController?.signal.aborted !== true
    ) {
      logger.warn(
        {
          url: this.config.cubismCoreUrl,
          sdkDir: this.resolvedSdkDir,
          reason: result.failureReason,
        },
        'failed to auto-download Cubism Core runtime; falling back to webgl-preview',
      )
    }
  }

  private pushStageFrame(): void {
    this.pushFrame({
      type: 'stage',
      stage: Object.freeze({ ...this.stageState }),
      transform: Object.freeze({ ...this.transformState }),
      interactionLocked: this.isInteractionLocked,
      updatedAt: this.now(),
    })
  }

  private pushFrame(frame: Live2dWebglPushFrame): void {
    this.webglHub?.broadcastFrame(frame)
    for (const subscriber of this.stateSubscribers) {
      try {
        subscriber(frame)
      } catch {
        // Isolate faulty state subscribers from Live2D broadcast fan-out.
      }
    }
  }

  private resolveExplicitRendererToken(): string | null {
    if (this.config.token !== undefined && this.config.token.length > 0) {
      return this.config.token
    }
    const secretToken =
      this.serviceCtx.config.getSecret(LIVE2D_TOKEN_SECRET_KEY) ??
      this.serviceCtx.config.getSecret(LEGACY_LIVE2D_TOKEN_SECRET_KEY)
    return secretToken !== undefined && secretToken.length > 0 ? secretToken : null
  }

  private createWritebackCoordinator(): Live2dConfigWritebackCoordinator {
    return new Live2dConfigWritebackCoordinator({
      configService: this.serviceCtx.config,
      entryId: this.runtimeOptions.entryId,
      resolveEntryId: () => this.resolveInstanceEntryId(),
      instancePort: this.config.port,
      debounceMs: this.runtimeOptions.writebackDebounceMs,
      onWriteError: (message, error) => {
        this.serviceCtx.logger(LIVE2D_LOGGER_SCOPE).warn({ err: error }, message)
      },
    })
  }

  private collectAncestorFiberUids(): ReadonlySet<number> {
    const ancestorFiberUids = new Set<number>()
    const visitedFibers = new Set<unknown>()
    let cursor = this.serviceCtx.fiber as
      | { readonly uid?: unknown; readonly parent?: { readonly fiber?: unknown } }
      | null
      | undefined
    while (cursor !== undefined && cursor !== null && !visitedFibers.has(cursor)) {
      visitedFibers.add(cursor)
      if (typeof cursor.uid === 'number') ancestorFiberUids.add(cursor.uid)
      cursor = cursor.parent?.fiber as
        | { readonly uid?: unknown; readonly parent?: { readonly fiber?: unknown } }
        | null
        | undefined
    }
    return ancestorFiberUids
  }

  private resolveInstanceEntryId(): string | undefined {
    const explicit = this.runtimeOptions.entryId?.trim()
    if (explicit !== undefined && explicit.length > 0) return explicit
    if (this.cachedResolvedEntryId !== undefined) return this.cachedResolvedEntryId

    const loader = this.serviceCtx.get(LOADER_SERVICE_KEY, true) as
      | { getEntryFiberUid?(id: string): number | null }
      | undefined
    if (typeof loader?.getEntryFiberUid !== 'function') return undefined

    const ancestorFiberUids = this.collectAncestorFiberUids()
    if (ancestorFiberUids.size === 0) return undefined

    const entries = this.serviceCtx.config.getSnapshot().data.entries
    for (const entry of entries) {
      const uid = loader.getEntryFiberUid(entry.id)
      if (uid !== null && ancestorFiberUids.has(uid)) {
        this.cachedResolvedEntryId = entry.id
        return entry.id
      }
    }
    return undefined
  }

  private mountOptionalAddons(): void {
    this.serviceCtx.plugin(
      createLive2dAudioAddon({
        isEnabled: () => this.config.lipSyncEnabled,
        getGain: () => this.config.lipSyncGain,
        minIntervalMs: this.runtimeOptions.lipSyncMinIntervalMs,
        deltaThreshold: this.runtimeOptions.lipSyncDeltaThreshold,
        silenceHoldMs: this.runtimeOptions.lipSyncSilenceHoldMs,
        now: this.runtimeOptions.now,
      }),
    )
    this.serviceCtx.plugin(createLive2dPermissionsAddon())
    this.serviceCtx.plugin(createLive2dCommandsAddon())
    this.serviceCtx.plugin(createLive2dAgentAddon())
    this.serviceCtx.plugin(createLive2dWebuiAddon())
  }

  private async replayConfiguredExtraAssets(): Promise<void> {
    for (const extraAsset of this.config.extraAssets) {
      try {
        await this.loadExtra(extraAsset)
      } catch (error: unknown) {
        this.serviceCtx
          .logger(LIVE2D_LOGGER_SCOPE)
          .warn({ err: error, file: extraAsset.file }, 'failed to inject extra Live2D resource')
      }
    }
  }

  private applyRemoteStageChanged(event: Live2dStageChangedEvent): void {
    // Update local state & queue silent L0 writeback; strictly NEVER echo stage push back.
    if (event.stage !== undefined) {
      this.stageState = mergeDefinedPatch(this.stageState, event.stage)
    }
    if (event.transform !== undefined) {
      this.transformState = mergeDefinedPatch(this.transformState, event.transform)
    }
    this.serviceCtx.emit(LIVE2D_EVENT_STAGE_CHANGED, event)
    this.writebackCoordinator?.queueStageChanged(event)
  }

  private async reconcileExternalConfigChange(event: ConfigReconciledEvent): Promise<void> {
    if (
      event.status !== CONFIG_RECONCILED_STATUS_APPLIED ||
      event.actor === LIVE2D_SILENT_WRITEBACK_ACTOR ||
      this.writebackCoordinator?.isSuppressingEcho === true
    ) {
      return
    }

    const entries = this.serviceCtx.config.getSnapshot().data.entries
    const entryIndex = findLive2dEntryIndex(entries, this.resolveInstanceEntryId(), {
      port: this.config.port,
    })
    if (entryIndex < 0) return

    const entry = entries[entryIndex]
    if (entry === undefined || !event.affectedEntryIds.includes(entry.id)) return

    const parsed = Live2dPluginConfig.safeParse(entry.config)
    if (!parsed.success) return

    const prevConfig = this.config
    const nextConfig = parsed.data
    this.config = nextConfig
    if (!this.connected) return

    await this.pushExternalConfigDiffs(prevConfig, nextConfig, entryIndex, event.changedPointers)
  }

  private computeExternalConfigDiffPlan(
    prevConfig: Live2dPluginConfig,
    nextConfig: Live2dPluginConfig,
    entryIndex: number,
    changedPointers: readonly string[],
  ): ExternalConfigDiffPlan {
    const writeback = this.writebackCoordinator
    const hasHostChanged = hasConfigFieldChanged(
      changedPointers,
      entryIndex,
      prevConfig,
      nextConfig,
      HOST_SECTION_KEY,
    )
    const hasStandaloneEndpointChanged =
      hasHostChanged ||
      hasConfigFieldChanged(
        changedPointers,
        entryIndex,
        prevConfig,
        nextConfig,
        STANDALONE_ENABLED_SECTION_KEY,
      ) ||
      hasConfigFieldChanged(changedPointers, entryIndex, prevConfig, nextConfig, PORT_SECTION_KEY)

    return {
      shouldSyncLocked:
        hasPointerTargetingSection(changedPointers, entryIndex, INTERACTION_LOCKED_SECTION_KEY) &&
        this.isInteractionLocked !== nextConfig.interactionLocked,
      shouldSyncStage:
        hasPointerTargetingSection(changedPointers, entryIndex, STAGE_SECTION_KEY) &&
        writeback?.hasPendingStageEdits !== true &&
        !isJsonValueEqual(this.stageState, nextConfig.stage),
      shouldSyncTransform:
        hasPointerTargetingSection(changedPointers, entryIndex, TRANSFORM_SECTION_KEY) &&
        writeback?.hasPendingTransformEdits !== true &&
        !isJsonValueEqual(this.transformState, nextConfig.transform),
      shouldSyncSdk: hasAnyConfigFieldChanged(
        changedPointers,
        entryIndex,
        prevConfig,
        nextConfig,
        SDK_CONFIG_FIELD_KEYS,
      ),
      shouldSyncToken: hasConfigFieldChanged(
        changedPointers,
        entryIndex,
        prevConfig,
        nextConfig,
        TOKEN_SECTION_KEY,
      ),
      hasHostChanged,
      shouldRebindStandalone:
        hasStandaloneEndpointChanged &&
        (prevConfig.standaloneEnabled || nextConfig.standaloneEnabled),
    }
  }

  private async pushExternalConfigDiffs(
    prevConfig: Live2dPluginConfig,
    nextConfig: Live2dPluginConfig,
    entryIndex: number,
    changedPointers: readonly string[],
  ): Promise<void> {
    const diffPlan = this.computeExternalConfigDiffPlan(
      prevConfig,
      nextConfig,
      entryIndex,
      changedPointers,
    )
    try {
      if (diffPlan.shouldSyncToken || diffPlan.hasHostChanged || diffPlan.shouldRebindStandalone) {
        await this.syncServerConfigChange(
          prevConfig,
          nextConfig,
          diffPlan.shouldSyncToken,
          diffPlan.shouldRebindStandalone,
        )
      }
      if (diffPlan.shouldSyncSdk) await this.syncSdkConfigChange(nextConfig.sdkDir)
      if (diffPlan.shouldSyncLocked) await this.setLocked(nextConfig.interactionLocked)
      if (diffPlan.shouldSyncStage) await this.applyStage(nextConfig.stage)
      if (diffPlan.shouldSyncTransform) await this.applyTransform(nextConfig.transform)
    } catch (error: unknown) {
      this.serviceCtx
        .logger(LIVE2D_LOGGER_SCOPE)
        .warn({ err: error }, 'failed to apply external Live2D config changes')
    }
  }

  private async syncServerConfigChange(
    prevConfig: Live2dPluginConfig,
    nextConfig: Live2dPluginConfig,
    shouldSyncToken: boolean,
    shouldRebindStandalone: boolean,
  ): Promise<void> {
    const hub = this.webglHub
    if (hub === null) return

    const explicitToken = this.resolveExplicitRendererToken()
    if (shouldSyncToken) {
      this.activeToken = explicitToken ?? generateRendererToken()
      hub.setToken(this.activeToken)
    }
    hub.setAllowUnauthenticatedStandalone(
      shouldAllowUnauthenticatedStandalone(explicitToken, nextConfig.host),
    )

    // Skip closing and re-listening the TCP socket when only auth/token changed.
    if (!shouldRebindStandalone) return
    await this.rebindStandaloneServer(hub, prevConfig, nextConfig, explicitToken)
  }

  private async rebindStandaloneServer(
    hub: Live2dWebglHub,
    prevConfig: Live2dPluginConfig,
    nextConfig: Live2dPluginConfig,
    explicitToken: string | null,
  ): Promise<void> {
    await hub.stopStandalone()
    if (!nextConfig.standaloneEnabled) return

    try {
      await hub.startStandalone(nextConfig.host, nextConfig.port)
    } catch (bindError: unknown) {
      const logger = this.serviceCtx.logger(LIVE2D_LOGGER_SCOPE)
      logger.warn(
        { err: bindError, host: nextConfig.host, port: nextConfig.port },
        'failed to rebind standalone WebGL Live2D server; restoring previous listener',
      )
      this.config = {
        ...this.config,
        standaloneEnabled: prevConfig.standaloneEnabled,
        host: prevConfig.host,
        port: prevConfig.port,
      }
      hub.setAllowUnauthenticatedStandalone(
        shouldAllowUnauthenticatedStandalone(explicitToken, prevConfig.host),
      )
      if (!prevConfig.standaloneEnabled) return
      try {
        await hub.startStandalone(prevConfig.host, prevConfig.port)
      } catch (rollbackError: unknown) {
        logger.warn(
          { err: rollbackError, host: prevConfig.host, port: prevConfig.port },
          'failed to restore previous standalone WebGL Live2D listener after rebind error',
        )
      }
    }
  }

  private async syncSdkConfigChange(nextSdkDir: string): Promise<void> {
    const isPrevSdkAvailable = this.modelState.isSdkAvailable
    const prevBackend = this.modelState.backend
    this.resolvedSdkDir = resolveConfiguredDirectory(nextSdkDir, this.rootDir)
    this.webglHub?.setSdkDir(this.resolvedSdkDir)
    await this.ensureOptionalCubismSdk()
    if (
      this.modelState.isSdkAvailable !== isPrevSdkAvailable ||
      this.modelState.backend !== prevBackend
    ) {
      this.pushFrame({ type: 'snapshot', state: this.getWebglState() })
    }
  }

  private async teardownHubResources(
    writeback: Live2dConfigWritebackCoordinator,
    hub: Live2dWebglHub,
  ): Promise<void> {
    this.isOnline = false
    this.stateSubscribers.clear()
    writeback.dispose()
    await hub.close()
    this.resetRuntimeState()
    this.writebackCoordinator = null
    this.webglHub = null
  }

  private resetRuntimeState(): void {
    this.modelState.isLoaded = false
    this.modelState.fps = 0
    this.modelState.mouthOpenY = MIN_MOUTH_OPEN_Y
    this.modelState.currentExpression = null
    this.modelState.activeMotion = ''
    this.modelState.assets = null
    this.modelState.subtitle = null
    this.activeCanonicalModelRoot = null
    this.activeCanonicalModelsRoot = null
  }

  private assertOnline(): void {
    if (!this.connected) {
      throw createLive2dError({
        code: Live2dErrorCode.EXECUTOR_UNAVAILABLE,
        message: 'Live2D WebGL hub is not online',
      })
    }
  }
}

/**
 * Create a declarative Cordis {@link PluginDefinition} mounting {@link Live2dService}
 * with custom runtime options.
 *
 * @param runtimeOptions - Optional workspace path, timer, and validation limit overrides.
 * @returns Strongly typed {@link PluginDefinition} for `@elysia-ai/plugin-live2d`.
 */
export function createLive2dPlugin(
  runtimeOptions?: Live2dServiceRuntimeOptions,
): PluginDefinition<Live2dPluginConfig> {
  return definePlugin({
    name: LIVE2D_SERVICE_KEY,
    inject: Live2dService.inject,
    Config: Live2dPluginConfig,
    async apply(ctx: Context, config: Live2dPluginConfig): Promise<void> {
      class ConfiguredLive2dService extends Live2dService {
        constructor(serviceCtx: Context, serviceConfig: Live2dPluginConfig) {
          super(serviceCtx, serviceConfig, runtimeOptions)
        }
      }
      await ctx.plugin(ConfiguredLive2dService, config)
    },
  })
}
