/**
 * Optional isolated Cordis sub-plugin connecting `ctx.audio.subscribeLevels` (30Hz)
 * to `ctx.live2d.sendLipSync` via {@link LipSyncProcessor}.
 *
 * Activates automatically only when both `live2d` and `audio` services are online,
 * and cleanly unsubscribes + resets mouth openness to `0` when either unloads.
 */

import {
  type Context,
  type Disposable,
  definePlugin,
  type PluginDefinition,
} from '@elysia-ai/kernel'
import { DEFAULT_LIP_SYNC_GAIN, LIVE2D_SERVICE_KEY } from '../config.ts'
import { type AudioLevelsFrameLike, LipSyncProcessor } from '../lip-sync.ts'

/** Canonical sub-plugin identifier for the Live2D audio lip-sync integration. */
export const LIVE2D_AUDIO_ADDON_NAME = 'plugin-live2d:audio' as const

const AUDIO_SERVICE_KEY = 'audio' as const
const AUDIO_ADDON_EFFECT_LABEL = 'live2d:audio-lip-sync'

/**
 * Structural seam satisfied by `@elysia-ai/plugin-audio`'s `ctx.audio` service
 * without introducing an L6 cross-plugin package dependency.
 */
export interface AudioLevelsSeam {
  /** Subscribe to ~30Hz dual-bus RMS/Peak level frames. */
  subscribeLevels(listener: (frame: AudioLevelsFrameLike) => void): Disposable
}

/**
 * Runtime hooks customizing {@link createLive2dAudioAddon}.
 */
export interface Live2dAudioAddonOptions {
  /** Dynamic predicate checking whether lip-sync is currently enabled (defaults to `true`). */
  readonly isEnabled?: () => boolean
  /** Dynamic getter returning current lip-sync gain multiplier (defaults to `1.8`). */
  readonly getGain?: () => number
  /** Optional minimum emission interval override in milliseconds. */
  readonly minIntervalMs?: number
  /** Optional minimum change delta threshold override. */
  readonly deltaThreshold?: number
  /** Optional silence hold watchdog override in milliseconds. */
  readonly silenceHoldMs?: number
  /** Optional injectable wall clock returning milliseconds. */
  readonly now?: () => number
}

function isAudioLevelsSeam(candidate: unknown): candidate is AudioLevelsSeam {
  return (
    candidate !== null &&
    typeof candidate === 'object' &&
    typeof (candidate as { readonly subscribeLevels?: unknown }).subscribeLevels === 'function'
  )
}

function handleAudioLevelFrame(
  processor: LipSyncProcessor,
  frame: AudioLevelsFrameLike,
  options?: Live2dAudioAddonOptions,
): void {
  if (options?.isEnabled !== undefined && !options.isEnabled()) {
    processor.reset()
    return
  }
  if (options?.getGain !== undefined) {
    processor.setGain(options.getGain())
  }
  processor.processFrame(frame)
}

function mountAudioLipSyncEffect(
  audio: AudioLevelsSeam,
  processor: LipSyncProcessor,
  options?: Live2dAudioAddonOptions,
): () => void {
  const disposeLevels = audio.subscribeLevels((frame) => {
    handleAudioLevelFrame(processor, frame, options)
  })
  return () => {
    disposeLevels()
    processor.dispose()
  }
}

function applyLive2dAudioAddon(ctx: Context, options?: Live2dAudioAddonOptions): void {
  const audio = ctx.get(AUDIO_SERVICE_KEY, true)
  if (!isAudioLevelsSeam(audio)) return

  const live2d = ctx.live2d
  const processor = new LipSyncProcessor({
    gain: options?.getGain?.() ?? DEFAULT_LIP_SYNC_GAIN,
    minIntervalMs: options?.minIntervalMs,
    deltaThreshold: options?.deltaThreshold,
    silenceHoldMs: options?.silenceHoldMs,
    now: options?.now,
    onMouthOpenY: (mouthOpenY) => {
      live2d.sendLipSync(mouthOpenY)
    },
  })

  ctx.effect(() => mountAudioLipSyncEffect(audio, processor, options), AUDIO_ADDON_EFFECT_LABEL)
}

/**
 * Create the isolated optional `audio` sub-plugin (`inject: ['live2d', 'audio']`).
 *
 * When `plugin-audio` is absent, this child plugin stays pending without affecting
 * `Live2dService`. When `plugin-audio` loads dynamically, 30Hz vocal lip-sync begins
 * automatically; when `plugin-audio` unloads, mouth openness resets cleanly to `0`.
 *
 * @param options - Optional dynamic config getters and lip-sync tuning overrides.
 * @returns Declarative Cordis {@link PluginDefinition}.
 */
export function createLive2dAudioAddon(options?: Live2dAudioAddonOptions): PluginDefinition {
  return definePlugin({
    name: LIVE2D_AUDIO_ADDON_NAME,
    inject: [LIVE2D_SERVICE_KEY, AUDIO_SERVICE_KEY] as const,
    apply(ctx: Context): void {
      applyLive2dAudioAddon(ctx, options)
    },
  })
}
