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
  CUBISM_CORE_JS_FILENAME,
  createLive2dError,
  LIVE2D_EVENT_EXECUTOR_STATE,
  LIVE2D_EVENT_MODEL_LOADED,
  LIVE2D_EVENT_STAGE_CHANGED,
  LIVE2D_EVENT_WINDOW_MOVED,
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
  type Live2dWindowConfig,
  type Live2dWindowMovedEvent,
  parseStagePatch,
  parseTransformPatch,
  parseWindowPatch,
  resolveConfiguredDirectory,
} from './config.ts'
import {
  type ConfigWritebackFlushResult,
  findLive2dEntryIndex,
  LIVE2D_SILENT_WRITEBACK_ACTOR,
  Live2dConfigWritebackCoordinator,
} from './config-writeback.ts'
import {
  type ModelValidationLimits,
  readConfinedFileBounded,
  scanModelsDirectory,
  type ValidatedModelPackage,
  validateExtraModelAsset,
  validateModelPackage,
  validateStageBackgroundImage,
} from './model-validator.ts'
import { Live2dWebglHub, MAX_CUBISM_CORE_JS_BYTES } from './webgl-hub.ts'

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
const WINDOW_SECTION_KEY = 'window'
const STAGE_SECTION_KEY = 'stage'
const TRANSFORM_SECTION_KEY = 'transform'
const DEFAULT_SUBTITLE_STYLE = 'default'

const BASE_WEBGL_FEATURES = ['webgl2', 'lip-sync', 'subtitle', 'stage', 'transform'] as const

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
  /** Injectable wall-clock function returning UTC milliseconds. */
  readonly now?: () => number
}

interface MutableLive2dModelState {
  isLoaded: boolean
  backend: Live2dRenderBackend
  sdkAvailable: boolean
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

function buildWebuiOriginFromSnapshot(ctx: Context): string | null {
  const webui = ctx.config.getSnapshot().data.webui
  if (!webui.enabled) return null
  const webuiService = ctx.get('webui', true) as { readonly baseUrl?: string | null } | undefined
  if (typeof webuiService?.baseUrl === 'string' && webuiService.baseUrl.length > 0) {
    return webuiService.baseUrl.replace(/\/$/, '')
  }
  const scheme = webui.tls !== undefined ? HTTPS_URL_SCHEME : HTTP_URL_SCHEME
  return `${scheme}${webui.host}:${String(webui.port)}`
}

function buildWebglAssetsFromValidatedPackage(
  canonicalModelsRoot: string,
  pkg: ValidatedModelPackage,
): Live2dWebglModelAssets {
  const expressionFiles: Record<string, string> = {}
  for (const expr of pkg.expressions) {
    expressionFiles[expr.name] = toPosixRelative(canonicalModelsRoot, expr.canonicalPath)
  }
  const motionFiles: Record<string, string> = {}
  for (const motion of pkg.motions) {
    motionFiles[motion.name] = toPosixRelative(canonicalModelsRoot, motion.canonicalPath)
  }
  return Object.freeze({
    relativeModelPath: pkg.relativeModelPath,
    moc3RelPath: toPosixRelative(canonicalModelsRoot, pkg.canonicalMoc3Path),
    textureRelPaths: Object.freeze(
      pkg.textures.map((tex) => toPosixRelative(canonicalModelsRoot, tex.canonicalPath)),
    ),
    expressionFiles: Object.freeze(expressionFiles),
    motionFiles: Object.freeze(motionFiles),
  })
}

function computeHonestFeatures(sdkAvailable: boolean): readonly string[] {
  return Object.freeze([
    ...BASE_WEBGL_FEATURES,
    ...(sdkAvailable ? ['motion3', 'stencil-mask', 'cubism-core-js'] : ['texture-preview']),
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
  private readonly resolvedModelsDir: string
  private readonly fallbackRedactor = createSecretRedactor()
  private readonly resolvedStageBgDir: string
  private readonly resolvedSdkDir: string
  private readonly now: () => number
  private readonly stateSubscribers = new Set<(frame: Live2dWebglPushFrame) => void>()

  private config: Live2dPluginConfig
  private activeCanonicalModelRoot: string | null = null
  private modelState: MutableLive2dModelState
  private transformState: Live2dTransformConfig
  private stageState: Live2dStageConfig
  private windowState: Live2dWindowConfig
  private webglHub: Live2dWebglHub | null = null
  private activeToken = ''
  private writebackCoordinator: Live2dConfigWritebackCoordinator | null = null
  private cachedResolvedEntryId: string | undefined = undefined
  private isOnline = false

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

    const rootDir = this.runtimeOptions.rootDir ?? process.cwd()
    this.resolvedModelsDir = resolveConfiguredDirectory(this.config.modelsDir, rootDir)
    this.resolvedStageBgDir = resolveConfiguredDirectory(this.config.stageBackgroundDir, rootDir)
    this.resolvedSdkDir = resolveConfiguredDirectory(this.config.sdkDir, rootDir)
    this.transformState = { ...this.config.transform }
    this.stageState = { ...this.config.stage }
    this.windowState = { ...this.config.window }
    this.modelState = {
      isLoaded: false,
      backend: Live2dRenderBackend.WEBGL_PREVIEW,
      sdkAvailable: false,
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
      return new Response('Live2D WebGL renderer offline', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      })
    }
    return this.webglHub.serveAssetByRoutePath(routePath)
  }

  /** Initialize SDK availability detection, start WebGL hub, mount addons, and load initial model. */
  async [Service.init](): Promise<void> {
    await this.serviceCtx.effect(async () => {
      const token = this.resolveRendererToken()
      this.activeToken = token
      await this.detectOptionalCubismSdk()

      const writeback = this.createWritebackCoordinator()
      const hub = new Live2dWebglHub({
        token,
        modelsDir: this.resolvedModelsDir,
        stageBackgroundDir: this.resolvedStageBgDir,
        sdkDir: this.resolvedSdkDir,
        getState: () => this.getWebglState(),
        onClientTelemetry: (fps, backend) => {
          this.modelState.fps = fps
          if (backend === Live2dRenderBackend.WEBGL_CUBISM && this.modelState.sdkAvailable) {
            this.modelState.backend = Live2dRenderBackend.WEBGL_CUBISM
          } else if (
            backend === Live2dRenderBackend.WEBGL_PREVIEW &&
            this.modelState.backend !== Live2dRenderBackend.WEBGL_PREVIEW
          ) {
            this.modelState.backend = Live2dRenderBackend.WEBGL_PREVIEW
            this.serviceCtx
              .logger(LIVE2D_LOGGER_SCOPE)
              .warn(
                { sdkAvailable: this.modelState.sdkAvailable },
                'WebGL client downgraded Live2D backend to webgl-preview (Cubism SDK load or moc3 init failed)',
              )
          }
        },
        onClientWindowMoved: (event) => this.applyRemoteWindowMoved(event),
        onClientStageChanged: (event) => this.applyRemoteStageChanged(event),
      })

      this.writebackCoordinator = writeback
      this.webglHub = hub

      const hasWebui = this.serviceCtx.get('webui', true) !== undefined
      if (this.config.standaloneEnabled && !hasWebui) {
        try {
          await hub.startStandalone(this.config.host, this.config.port)
        } catch (error: unknown) {
          writeback.dispose()
          await hub.close()
          this.writebackCoordinator = null
          this.webglHub = null
          throw createLive2dError({
            code: Live2dErrorCode.EXECUTOR_START_FAILED,
            message: `Failed to start standalone WebGL Live2D server on ${this.config.host}:${String(this.config.port)}`,
            cause: error,
          })
        }
      }

      this.isOnline = true
      this.serviceCtx.emit(
        LIVE2D_EVENT_EXECUTOR_STATE,
        Object.freeze({ state: Live2dExecutorState.ONLINE }),
      )

      const detachConfigListener = this.serviceCtx.on(CONFIG_RECONCILED_EVENT, (event) => {
        void this.reconcileExternalConfigChange(event)
      })
      this.mountOptionalAddons()

      if (this.config.activeModelPath.trim().length > 0) {
        const loadOutcome = await this.loadModel(this.config.activeModelPath)
        if (loadOutcome.ok) await this.replayConfiguredExtraAssets()
      }

      this.serviceCtx.logger(LIVE2D_LOGGER_SCOPE).info(
        {
          backend: this.modelState.backend,
          sdkAvailable: this.modelState.sdkAvailable,
          standalonePort: hub.boundPort,
        },
        'live2d webgl renderer service online',
      )

      return async () => {
        detachConfigListener()
        writeback.dispose()
        this.isOnline = false
        this.stateSubscribers.clear()
        await hub.close()
        this.resetRuntimeState()
        this.writebackCoordinator = null
        this.webglHub = null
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

  /** Return a full immutable parameter snapshot (model, transform, stage, window, emotions). */
  getParametersSnapshot(): Live2dParametersSnapshot {
    return Object.freeze({
      connected: this.connected,
      model: this.getStatus(),
      activeMotion: this.modelState.activeMotion,
      mouthOpenY: this.modelState.mouthOpenY,
      transform: Object.freeze({ ...this.transformState }),
      stage: Object.freeze({ ...this.stageState }),
      window: Object.freeze({ ...this.windowState }),
      emotionKeys: Object.freeze(Object.keys(this.config.emotionMap)),
    })
  }

  /** Return the complete render-ready WebGL Live2D state payload. */
  getWebglState(): Live2dWebglStatePayload {
    return Object.freeze({
      backend: this.modelState.backend,
      sdkAvailable: this.modelState.sdkAvailable,
      connected: this.connected,
      clientCount: this.webglHub?.clientCount ?? 0,
      model: this.getStatus(),
      assets: this.modelState.assets,
      activeMotion: this.modelState.activeMotion,
      mouthOpenY: this.modelState.mouthOpenY,
      transform: Object.freeze({ ...this.transformState }),
      stage: Object.freeze({ ...this.stageState }),
      window: Object.freeze({ ...this.windowState }),
      subtitle: this.modelState.subtitle,
      updatedAt: this.now(),
    })
  }

  /** Return the tokenized WebGL renderer URL (`/public/plugin-live2d` or standalone loopback). */
  getRendererUrl(): string | null {
    if (!this.connected) return null
    const webuiOrigin = buildWebuiOriginFromSnapshot(this.serviceCtx)
    if (webuiOrigin !== null && this.serviceCtx.get('webui', true) !== undefined) {
      return `${webuiOrigin}${LIVE2D_PUBLIC_BASE_PATH}/?token=${encodeURIComponent(this.activeToken)}`
    }
    return this.webglHub?.standaloneUrl ?? null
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
        error: 'live2d-offline',
      })
    }

    await this.detectOptionalCubismSdk()
    const pkg = validation.package
    const canonicalModelsRoot = path.resolve(
      pkg.canonicalModel3Path,
      ...pkg.relativeModelPath.split('/').map(() => '..'),
    )
    this.activeCanonicalModelRoot = pkg.canonicalModelRoot
    this.modelState.isLoaded = true
    this.modelState.path = pkg.relativeModelPath
    this.modelState.expressions = pkg.expressions.map((item) => item.name)
    this.modelState.motions = pkg.motions.map((item) => item.name)
    this.modelState.currentExpression = null
    this.modelState.activeMotion = ''
    this.modelState.diagnostics = pkg.diagnostics
    this.modelState.assets = buildWebglAssetsFromValidatedPackage(canonicalModelsRoot, pkg)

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
    if (this.activeCanonicalModelRoot === null || this.modelState.assets === null) {
      throw createLive2dError({
        code: Live2dErrorCode.INVALID_MODEL,
        message: 'Cannot load extra Live2D resource before a model is loaded',
      })
    }

    const check = await validateExtraModelAsset(this.activeCanonicalModelRoot, asset.file)
    if (!check.isOk) {
      throw createLive2dError({
        code: check.errorCode,
        message: check.errorMessage,
        details: { file: asset.file, type: asset.type },
      })
    }

    const modelsRoot = path.resolve(
      this.activeCanonicalModelRoot,
      ...path
        .dirname(this.modelState.path)
        .split('/')
        .filter(Boolean)
        .map(() => '..'),
    )
    const relFromModels = toPosixRelative(modelsRoot, check.canonicalPath)
    const label = asset.name ?? path.basename(asset.file, path.extname(asset.file))

    if (asset.type === Live2dExtraAssetType.EXPRESSION) {
      if (!this.modelState.expressions.includes(label)) {
        this.modelState.expressions = [...this.modelState.expressions, label]
      }
      this.modelState.assets = Object.freeze({
        ...this.modelState.assets,
        expressionFiles: Object.freeze({
          ...this.modelState.assets.expressionFiles,
          [label]: relFromModels,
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
          [motionKey]: relFromModels,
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
    const runtimeModerator = this.serviceCtx.get('runtime', true) as
      | {
          readonly moderateOutboundText?: (
            text: string,
          ) =>
            | { readonly isBlocked: true; readonly reason: string }
            | { readonly isBlocked: false; readonly text: string }
        }
      | undefined
    let displayText = payload.text
    if (displayText.length > 0) {
      if (typeof runtimeModerator?.moderateOutboundText === 'function') {
        const moderated = runtimeModerator.moderateOutboundText(displayText)
        if (moderated.isBlocked) {
          this.modelState.subtitle = null
          this.pushFrame({ type: 'subtitle', subtitle: null })
          return
        }
        displayText = moderated.text
      } else {
        displayText = this.fallbackRedactor.redactString(displayText)
      }
    }
    const nowMs = this.now()
    const subtitle: Live2dSubtitleState | null =
      displayText.length === 0
        ? null
        : Object.freeze({
            text: displayText,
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

  /** Lock or unlock interactive viewport dragging. */
  async setLocked(isLocked: boolean): Promise<void> {
    this.assertOnline()
    this.windowState = { ...this.windowState, locked: isLocked }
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
      const bgCheck = await validateStageBackgroundImage(this.resolvedStageBgDir, nextBgImage)
      if (!bgCheck.isOk) {
        throw createLive2dError({
          code: bgCheck.errorCode,
          message: bgCheck.errorMessage,
          details: { bgImage: nextBgImage },
        })
      }
    }

    this.stageState = { ...this.stageState, ...validated }
    this.pushStageFrame()
  }

  /** Apply a partial 2D affine scale/offset model transform patch. */
  async applyTransform(patch: Partial<Live2dTransformConfig>): Promise<void> {
    this.assertOnline()
    const validated = parseTransformPatch(patch)
    if (Object.keys(validated).length === 0) return

    this.transformState = { ...this.transformState, ...validated }
    this.pushStageFrame()
  }

  /** Apply a partial viewport geometry/compositor patch. */
  async applyWindow(patch: Partial<Live2dWindowConfig>): Promise<void> {
    this.assertOnline()
    const validated = parseWindowPatch(patch)
    if (Object.keys(validated).length === 0) return

    this.windowState = { ...this.windowState, ...validated }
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

  /** Notify the service of an interactive viewport drag or stage adjustment (with echo-suppressed writeback). */
  reportClientWindowMoved(event: Live2dWindowMovedEvent): void {
    this.applyRemoteWindowMoved(event)
  }

  /** Notify the service of an interactive stage/transform change (with echo-suppressed writeback). */
  reportClientStageChanged(event: Live2dStageChangedEvent): void {
    this.applyRemoteStageChanged(event)
  }

  private async detectOptionalCubismSdk(): Promise<void> {
    const sdkProbe = await readConfinedFileBounded(
      this.resolvedSdkDir,
      CUBISM_CORE_JS_FILENAME,
      MAX_CUBISM_CORE_JS_BYTES,
    )
    this.modelState.sdkAvailable = sdkProbe.isOk
    this.modelState.backend = sdkProbe.isOk
      ? Live2dRenderBackend.WEBGL_CUBISM
      : Live2dRenderBackend.WEBGL_PREVIEW
  }

  private pushStageFrame(): void {
    this.pushFrame({
      type: 'stage',
      stage: Object.freeze({ ...this.stageState }),
      transform: Object.freeze({ ...this.transformState }),
      window: Object.freeze({ ...this.windowState }),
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

  private resolveRendererToken(): string {
    if (this.config.token !== undefined && this.config.token.length > 0) {
      return this.config.token
    }
    const secretToken =
      this.serviceCtx.config.getSecret(LIVE2D_TOKEN_SECRET_KEY) ??
      this.serviceCtx.config.getSecret(LEGACY_LIVE2D_TOKEN_SECRET_KEY)
    if (secretToken !== undefined && secretToken.length > 0) {
      return secretToken
    }
    return randomBytes(GENERATED_TOKEN_BYTES).toString('base64url')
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

  private resolveInstanceEntryId(): string | undefined {
    const explicit = this.runtimeOptions.entryId?.trim()
    if (explicit !== undefined && explicit.length > 0) return explicit
    if (this.cachedResolvedEntryId !== undefined) return this.cachedResolvedEntryId

    const loader = this.serviceCtx.get('loader', true) as
      | { getEntryFiberUid?(id: string): number | null }
      | undefined
    if (typeof loader?.getEntryFiberUid !== 'function') return undefined

    const ancestorFiberUids = new Set<number>()
    const visitedFibers = new Set<unknown>()
    let cursor = this.serviceCtx.fiber as
      | { readonly uid?: unknown; readonly parent?: { readonly fiber?: unknown } }
      | undefined
    while (cursor !== undefined && cursor !== null && !visitedFibers.has(cursor)) {
      visitedFibers.add(cursor)
      if (typeof cursor.uid === 'number') ancestorFiberUids.add(cursor.uid)
      cursor = cursor.parent?.fiber as
        | { readonly uid?: unknown; readonly parent?: { readonly fiber?: unknown } }
        | undefined
    }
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

  private applyRemoteWindowMoved(event: Live2dWindowMovedEvent): void {
    // Update local state & queue silent L0 writeback; strictly NEVER echo stage push back.
    this.windowState = {
      ...this.windowState,
      ...(event.x !== undefined ? { x: event.x } : {}),
      ...(event.y !== undefined ? { y: event.y } : {}),
      ...(event.width !== undefined ? { width: event.width } : {}),
      ...(event.height !== undefined ? { height: event.height } : {}),
    }
    this.serviceCtx.emit(LIVE2D_EVENT_WINDOW_MOVED, event)
    this.writebackCoordinator?.queueWindowMoved(event)
  }

  private applyRemoteStageChanged(event: Live2dStageChangedEvent): void {
    // Update local state & queue silent L0 writeback; strictly NEVER echo stage push back.
    if (event.stage !== undefined) {
      this.stageState = { ...this.stageState, ...event.stage }
    }
    if (event.transform !== undefined) {
      this.transformState = { ...this.transformState, ...event.transform }
    }
    this.serviceCtx.emit(LIVE2D_EVENT_STAGE_CHANGED, event)
    this.writebackCoordinator?.queueStageChanged(event)
  }

  private async reconcileExternalConfigChange(event: ConfigReconciledEvent): Promise<void> {
    if (
      event.status !== 'applied' ||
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

    const nextConfig = parsed.data
    this.config = nextConfig
    if (!this.connected) return

    await this.pushExternalConfigDiffs(nextConfig, entryIndex, event.changedPointers)
  }

  private async pushExternalConfigDiffs(
    nextConfig: Live2dPluginConfig,
    entryIndex: number,
    changedPointers: readonly string[],
  ): Promise<void> {
    const writeback = this.writebackCoordinator
    const shouldSyncWindow =
      hasPointerTargetingSection(changedPointers, entryIndex, WINDOW_SECTION_KEY) &&
      writeback?.hasPendingWindowEdits !== true &&
      !isJsonValueEqual(this.windowState, nextConfig.window)
    const shouldSyncStage =
      hasPointerTargetingSection(changedPointers, entryIndex, STAGE_SECTION_KEY) &&
      writeback?.hasPendingStageEdits !== true &&
      !isJsonValueEqual(this.stageState, nextConfig.stage)
    const shouldSyncTransform =
      hasPointerTargetingSection(changedPointers, entryIndex, TRANSFORM_SECTION_KEY) &&
      writeback?.hasPendingTransformEdits !== true &&
      !isJsonValueEqual(this.transformState, nextConfig.transform)

    try {
      if (shouldSyncWindow) await this.applyWindow(nextConfig.window)
      if (shouldSyncStage) await this.applyStage(nextConfig.stage)
      if (shouldSyncTransform) await this.applyTransform(nextConfig.transform)
    } catch (error: unknown) {
      this.serviceCtx
        .logger(LIVE2D_LOGGER_SCOPE)
        .warn({ err: error }, 'failed to apply external Live2D config changes')
    }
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
