/**
 * Optional isolated Cordis sub-plugin mounting Live2D status/control HTTP RPCs
 * and the Studio preview/stage control Slot descriptor onto `ctx.webui`.
 *
 * Uses structural seam interfaces instead of importing `@elysia-ai/webui` so the
 * L6 plugin dependency boundary enforced by `scripts/check-deps.mjs` stays clean.
 */

import {
  type Context,
  type Disposable,
  definePlugin,
  type PluginDefinition,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import {
  LIVE2D_PUBLIC_BASE_PATH,
  LIVE2D_SERVICE_KEY,
  Live2dRenderBackend,
  type Live2dServiceApi,
  Live2dStageConfig,
  Live2dTransformConfig,
  Live2dWindowConfig,
} from '../config.ts'
import type { Live2dPublicFetchApp, Live2dWebglHub, Live2dWsUpgradeContext } from '../webgl-hub.ts'

/** Canonical sub-plugin identifier for the Live2D WebUI RPC & slot extension. */
export const LIVE2D_WEBUI_ADDON_NAME = 'plugin-live2d:webui' as const

/** WebUI RPC namespace registered by `@elysia-ai/plugin-live2d`. */
export const LIVE2D_WEBUI_RPC_NAMESPACE = 'live2d' as const

/** Deterministic slot identifier registered on `ctx.webui.registerSlot`. */
export const LIVE2D_WEBUI_SLOT_ID = 'live2d-stage-control' as const

/** Target SlotCore anchor for Live2D stage and model controls. */
export const LIVE2D_WEBUI_TARGET_SLOT = 'studio.stage' as const

/** Deterministic asset hash for zero-unmount L1 slot reconciliation. */
export const LIVE2D_WEBUI_SLOT_ASSET_HASH = 'live2d-stage-control-v1' as const

const WEBUI_SERVICE_KEY = 'webui' as const
const WEBUI_ADDON_EFFECT_LABEL = 'live2d:webui'
const WEBUI_PLUGIN_ID = 'plugin-live2d' as const
const WEBUI_SLOT_TITLE = 'Live2D 形象与舞台控制'
const WEBUI_SLOT_ORDER = 20
const ACCESS_OBSERVER = 'observer' as const
const ACCESS_OWNER = 'owner' as const

const EmptyInputSchema = z.object({}).strict()
const OkOutputSchema = z.object({ ok: z.literal(true) }).strict()

const ModelSnapshotOutputSchema = z.object({
  loaded: z.boolean(),
  backend: z.enum([Live2dRenderBackend.WEBGL_CUBISM, Live2dRenderBackend.WEBGL_PREVIEW]),
  path: z.string(),
  expressions: z.array(z.string()),
  motions: z.array(z.string()),
  currentExpression: z.string().nullable(),
  fps: z.number(),
  features: z.array(z.string()),
  diagnostics: z.array(z.string()),
})

const RendererUrlOutputSchema = z.object({
  url: z.string().nullable(),
  backend: z.enum([Live2dRenderBackend.WEBGL_CUBISM, Live2dRenderBackend.WEBGL_PREVIEW]),
  sdkAvailable: z.boolean(),
  clientCount: z.number(),
})

const ParametersSnapshotOutputSchema = z.object({
  connected: z.boolean(),
  model: ModelSnapshotOutputSchema,
  activeMotion: z.string(),
  mouthOpenY: z.number(),
  transform: Live2dTransformConfig,
  stage: Live2dStageConfig,
  window: Live2dWindowConfig,
  emotionKeys: z.array(z.string()),
})

const ListModelsOutputSchema = z.object({
  models: z.array(z.string()),
})

const LoadModelInputSchema = z.object({ path: z.string().min(1) }).strict()
const LoadModelOutputSchema = z.object({
  ok: z.boolean(),
  diagnostics: z.array(z.string()),
  error: z.string().optional(),
})

const SetExpressionInputSchema = z.object({ name: z.string().min(1).nullable() }).strict()
const PlayMotionInputSchema = z
  .object({
    name: z.string().min(1),
    group: z.string().min(1).optional(),
    index: z.number().int().min(0).optional(),
  })
  .strict()
const ApplyEmotionInputSchema = z.object({ emotionKey: z.string().min(1) }).strict()
const SetLockedInputSchema = z.object({ locked: z.boolean() }).strict()
const PartialStageInputSchema = Live2dStageConfig.partial().strict()
const PartialTransformInputSchema = Live2dTransformConfig.partial().strict()
const PartialWindowInputSchema = Live2dWindowConfig.partial().strict()

/**
 * Structural RPC method specification matching `ctx.webui.registerRpc`.
 */
export interface WebuiLive2dRpcSpecLike<TInput = unknown, TOutput = unknown> {
  readonly namespace: string
  readonly method: string
  readonly summary: string
  readonly access?: 'owner' | 'observer'
  readonly requiresServices?: readonly string[]
  readonly input: z.ZodType<TInput>
  readonly output: z.ZodType<TOutput>
  readonly handler: (input: TInput) => Promise<TOutput> | TOutput
}

/**
 * Structural Slot descriptor matching `WebuiSlotRegistration` in `@elysia-ai/webui`.
 */
export interface WebuiLive2dSlotLike {
  readonly pluginId: string
  readonly slotId: string
  readonly targetSlot: string
  readonly title: string
  readonly order?: number
  readonly assetHash: string
  readonly kind: 'schema-widget' | 'mcp-app'
  readonly mcpAppId?: string
}

export interface WebuiLive2dPublicAppOptionsLike {
  readonly pluginId: string
  readonly onUpgrade?: (upgradeCtx: Live2dWsUpgradeContext) => void | Promise<void>
  readonly frameAncestors?: readonly string[]
}

/**
 * Minimal structural seam probed from `ctx.get('webui', true)`.
 */
export interface WebuiLive2dSeam {
  registerRpc?<TInput, TOutput>(spec: WebuiLive2dRpcSpecLike<TInput, TOutput>): Disposable
  registerSlot?(slot: WebuiLive2dSlotLike): Disposable
  registerPublicApp?(
    basePath: string,
    subApp: Live2dPublicFetchApp,
    options?: WebuiLive2dPublicAppOptionsLike,
  ): Disposable
}

function registerReadRpcs(
  registerRpc: NonNullable<WebuiLive2dSeam['registerRpc']>,
  live2d: Live2dServiceApi,
): readonly Disposable[] {
  return [
    registerRpc({
      namespace: LIVE2D_WEBUI_RPC_NAMESPACE,
      method: 'status',
      summary: 'Read Live2D model status, expressions, motions, stage, and window parameters',
      access: ACCESS_OBSERVER,
      requiresServices: [LIVE2D_SERVICE_KEY],
      input: EmptyInputSchema,
      output: ParametersSnapshotOutputSchema,
      handler: () => {
        const parametersSnapshot = live2d.getParametersSnapshot()
        return {
          ...parametersSnapshot,
          model: {
            ...parametersSnapshot.model,
            expressions: [...parametersSnapshot.model.expressions],
            motions: [...parametersSnapshot.model.motions],
            features: [...parametersSnapshot.model.features],
            diagnostics: [...parametersSnapshot.model.diagnostics],
          },
          emotionKeys: [...parametersSnapshot.emotionKeys],
        }
      },
    }),
    registerRpc({
      namespace: LIVE2D_WEBUI_RPC_NAMESPACE,
      method: 'listModels',
      summary: 'List validated .model3.json packages inside modelsDir',
      access: ACCESS_OBSERVER,
      requiresServices: [LIVE2D_SERVICE_KEY],
      input: EmptyInputSchema,
      output: ListModelsOutputSchema,
      handler: async () => ({ models: [...(await live2d.listModels())] }),
    }),
    registerRpc({
      namespace: LIVE2D_WEBUI_RPC_NAMESPACE,
      method: 'rendererUrl',
      summary: 'Return the tokenized cross-platform WebGL Live2D renderer URL and backend status',
      access: ACCESS_OBSERVER,
      requiresServices: [LIVE2D_SERVICE_KEY],
      input: EmptyInputSchema,
      output: RendererUrlOutputSchema,
      handler: () => {
        const webglState = live2d.getWebglState()
        return {
          url: live2d.getRendererUrl(),
          backend: webglState.backend,
          sdkAvailable: webglState.sdkAvailable,
          clientCount: webglState.clientCount,
        }
      },
    }),
  ]
}

function registerModelAndExpressionRpcs(
  registerRpc: NonNullable<WebuiLive2dSeam['registerRpc']>,
  live2d: Live2dServiceApi,
): readonly Disposable[] {
  return [
    registerRpc({
      namespace: LIVE2D_WEBUI_RPC_NAMESPACE,
      method: 'loadModel',
      summary: 'Validate and load a Live2D .model3.json model package',
      access: ACCESS_OWNER,
      requiresServices: [LIVE2D_SERVICE_KEY],
      input: LoadModelInputSchema,
      output: LoadModelOutputSchema,
      handler: async ({ path: relativePath }) => {
        const loadOutcome = await live2d.loadModel(relativePath)
        return {
          ok: loadOutcome.ok,
          diagnostics: [...loadOutcome.diagnostics],
          ...(loadOutcome.error !== undefined ? { error: loadOutcome.error } : {}),
        }
      },
    }),
    registerRpc({
      namespace: LIVE2D_WEBUI_RPC_NAMESPACE,
      method: 'setExpression',
      summary: 'Set active Live2D expression or reset when null',
      access: ACCESS_OWNER,
      requiresServices: [LIVE2D_SERVICE_KEY],
      input: SetExpressionInputSchema,
      output: OkOutputSchema,
      handler: async ({ name }) => {
        if (name === null) await live2d.resetExpression()
        else await live2d.setExpression(name)
        return { ok: true }
      },
    }),
  ]
}

function registerMotionAndEmotionRpcs(
  registerRpc: NonNullable<WebuiLive2dSeam['registerRpc']>,
  live2d: Live2dServiceApi,
): readonly Disposable[] {
  return [
    registerRpc({
      namespace: LIVE2D_WEBUI_RPC_NAMESPACE,
      method: 'playMotion',
      summary: 'Trigger a Live2D motion by name or group/index',
      access: ACCESS_OWNER,
      requiresServices: [LIVE2D_SERVICE_KEY],
      input: PlayMotionInputSchema,
      output: OkOutputSchema,
      handler: async ({ name, group, index }) => {
        await live2d.playMotion(name, { group, index })
        return { ok: true }
      },
    }),
    registerRpc({
      namespace: LIVE2D_WEBUI_RPC_NAMESPACE,
      method: 'applyEmotion',
      summary: 'Apply a semantic emotion key mapped via emotionMap',
      access: ACCESS_OWNER,
      requiresServices: [LIVE2D_SERVICE_KEY],
      input: ApplyEmotionInputSchema,
      output: OkOutputSchema,
      handler: async ({ emotionKey }) => {
        await live2d.applyEmotion(emotionKey)
        return { ok: true }
      },
    }),
  ]
}

function registerStageTransformRpcs(
  registerRpc: NonNullable<WebuiLive2dSeam['registerRpc']>,
  live2d: Live2dServiceApi,
): readonly Disposable[] {
  return [
    registerRpc({
      namespace: LIVE2D_WEBUI_RPC_NAMESPACE,
      method: 'applyStage',
      summary: 'Apply partial Live2D stage physics and background settings',
      access: ACCESS_OWNER,
      requiresServices: [LIVE2D_SERVICE_KEY],
      input: PartialStageInputSchema,
      output: OkOutputSchema,
      handler: async (patch) => {
        await live2d.applyStage(patch)
        return { ok: true }
      },
    }),
    registerRpc({
      namespace: LIVE2D_WEBUI_RPC_NAMESPACE,
      method: 'applyTransform',
      summary: 'Apply partial 2D affine model scale/offset transform',
      access: ACCESS_OWNER,
      requiresServices: [LIVE2D_SERVICE_KEY],
      input: PartialTransformInputSchema,
      output: OkOutputSchema,
      handler: async (patch) => {
        await live2d.applyTransform(patch)
        return { ok: true }
      },
    }),
  ]
}

function registerWindowControlRpcs(
  registerRpc: NonNullable<WebuiLive2dSeam['registerRpc']>,
  live2d: Live2dServiceApi,
): readonly Disposable[] {
  return [
    registerRpc({
      namespace: LIVE2D_WEBUI_RPC_NAMESPACE,
      method: 'applyWindow',
      summary: 'Apply partial desktop Live2D window geometry and compositor flags',
      access: ACCESS_OWNER,
      requiresServices: [LIVE2D_SERVICE_KEY],
      input: PartialWindowInputSchema,
      output: OkOutputSchema,
      handler: async (patch) => {
        await live2d.applyWindow(patch)
        return { ok: true }
      },
    }),
    registerRpc({
      namespace: LIVE2D_WEBUI_RPC_NAMESPACE,
      method: 'setLocked',
      summary: 'Lock or unlock Live2D desktop window interaction',
      access: ACCESS_OWNER,
      requiresServices: [LIVE2D_SERVICE_KEY],
      input: SetLockedInputSchema,
      output: OkOutputSchema,
      handler: async ({ locked }) => {
        await live2d.setLocked(locked)
        return { ok: true }
      },
    }),
  ]
}

function collectLive2dWebuiDisposables(
  webui: WebuiLive2dSeam,
  live2d: Live2dServiceApi,
): readonly Disposable[] {
  const disposables: Disposable[] = []
  if (typeof webui.registerRpc === 'function') {
    const boundRegisterRpc = webui.registerRpc.bind(webui)
    disposables.push(
      ...registerReadRpcs(boundRegisterRpc, live2d),
      ...registerModelAndExpressionRpcs(boundRegisterRpc, live2d),
      ...registerMotionAndEmotionRpcs(boundRegisterRpc, live2d),
      ...registerStageTransformRpcs(boundRegisterRpc, live2d),
      ...registerWindowControlRpcs(boundRegisterRpc, live2d),
    )
  }
  if (typeof webui.registerSlot === 'function') {
    disposables.push(
      webui.registerSlot({
        pluginId: WEBUI_PLUGIN_ID,
        slotId: LIVE2D_WEBUI_SLOT_ID,
        targetSlot: LIVE2D_WEBUI_TARGET_SLOT,
        title: WEBUI_SLOT_TITLE,
        order: WEBUI_SLOT_ORDER,
        assetHash: LIVE2D_WEBUI_SLOT_ASSET_HASH,
        kind: 'schema-widget',
      }),
    )
  }
  const hubProvider = live2d as Live2dServiceApi & {
    getWebglHub?: () => Live2dWebglHub | null
  }
  const hub = typeof hubProvider.getWebglHub === 'function' ? hubProvider.getWebglHub() : null
  if (typeof webui.registerPublicApp === 'function' && hub !== null) {
    disposables.push(
      webui.registerPublicApp(
        LIVE2D_PUBLIC_BASE_PATH,
        hub.createPublicFetchApp(LIVE2D_PUBLIC_BASE_PATH),
        {
          pluginId: WEBUI_PLUGIN_ID,
          onUpgrade: (upgradeCtx) => hub.handleUpgrade(upgradeCtx),
          frameAncestors: ["'self'", 'obs:'],
        },
      ),
    )
  }
  return disposables
}

function mountLive2dWebuiEffect(webui: WebuiLive2dSeam, live2d: Live2dServiceApi): () => void {
  const disposables = collectLive2dWebuiDisposables(webui, live2d)
  return () => {
    for (const dispose of disposables) dispose()
  }
}

function applyLive2dWebuiAddon(ctx: Context): void {
  const webui = ctx.get(WEBUI_SERVICE_KEY, true) as WebuiLive2dSeam | undefined
  if (webui === undefined || webui === null) return
  const live2d = ctx.live2d
  ctx.effect(() => mountLive2dWebuiEffect(webui, live2d), WEBUI_ADDON_EFFECT_LABEL)
}

/**
 * Create the isolated optional `webui` sub-plugin (`inject: ['live2d', 'webui']`).
 *
 * @returns Declarative Cordis {@link PluginDefinition}.
 */
export function createLive2dWebuiAddon(): PluginDefinition {
  return definePlugin({
    name: LIVE2D_WEBUI_ADDON_NAME,
    inject: [LIVE2D_SERVICE_KEY, WEBUI_SERVICE_KEY] as const,
    apply: applyLive2dWebuiAddon,
  })
}
