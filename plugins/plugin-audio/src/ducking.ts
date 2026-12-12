/**
 * Smooth Auto-Ducking state machine for `@elysia-ai/plugin-audio`.
 *
 * Attenuates the `music` bus smoothly to `userMusicVolume * ratio` whenever
 * `voice` plays, cancels pending restore timers across consecutive utterances,
 * holds ducking until silence exceeds `releaseDelayMs`, and dynamically
 * recalculates output volume when the user adjusts `music` volume while ducked.
 */

import {
  type AudioDuckingConfig,
  MAX_AUDIO_VOLUME,
  MIN_AUDIO_VOLUME,
  validateAudioVolume,
} from './config.ts'

/** Default attack ramp duration in milliseconds when entering ducked state. */
export const DEFAULT_DUCKING_ATTACK_FADE_MS = 80

/** Default release ramp duration in milliseconds when restoring normal music volume. */
export const DEFAULT_DUCKING_RELEASE_FADE_MS = 200

/** Default interpolation tick interval in milliseconds for smooth volume ramps. */
export const DEFAULT_DUCKING_FADE_STEP_MS = 20

/**
 * Finite state phases of {@link AutoDuckingController} (`as const`).
 */
export const DuckingPhase = {
  /** Music plays at full `userMusicVolume`. */
  NORMAL: 'normal',
  /** Music is attenuated to `userMusicVolume * ratio` because `voice` is active or releasing. */
  DUCKED: 'ducked',
} as const

/** Union of valid {@link DuckingPhase} values. */
export type DuckingPhase = (typeof DuckingPhase)[keyof typeof DuckingPhase]

/**
 * Callback invoked by {@link AutoDuckingController} whenever the interpolated
 * effective `music` volume changes during an automatic duck or release ramp.
 */
export type DuckingVolumeEmitter = (effectiveVolume: number) => void | Promise<void>

/**
 * Construction options for {@link AutoDuckingController}.
 */
export interface AutoDuckingControllerOptions {
  /** Validated ducking parameters (`enabled`, `ratio`, `releaseDelayMs`). */
  readonly config: AudioDuckingConfig
  /** Initial user-configured `music` bus volume in `[0, 100]`. */
  readonly initialMusicVolume: number
  /** Callback applying interpolated `music` volume updates to the executor. */
  readonly onMusicVolumeRamp: DuckingVolumeEmitter
  /** Optional error hook invoked if `onMusicVolumeRamp` rejects asynchronously. */
  readonly onRampError?: (error: unknown, targetVolume: number) => void
  /** Attack fade duration in milliseconds (defaults to `80`; `0` jumps immediately). */
  readonly attackFadeMs?: number
  /** Release fade duration in milliseconds (defaults to `200`; `0` jumps immediately). */
  readonly releaseFadeMs?: number
  /** Step interval in milliseconds during fades (defaults to `20`). */
  readonly fadeStepMs?: number
}

/**
 * Immutable diagnostic snapshot of {@link AutoDuckingController} state.
 */
export interface DuckingSnapshot {
  /** Current state machine phase (`normal` or `ducked`). */
  readonly phase: DuckingPhase
  /** Whether the `music` bus is currently attenuated. */
  readonly isDucked: boolean
  /** Whether the `voice` bus is currently marked active. */
  readonly isVoiceActive: boolean
  /** Whether a post-voice silence release delay timer is currently pending. */
  readonly hasPendingRelease: boolean
  /** Latest user-configured `music` volume (`0..100`). */
  readonly userMusicVolume: number
  /** Latest effective `music` volume sent or calculated (`0..100`). */
  readonly effectiveMusicVolume: number
}

/**
 * Compute the attenuated integer music volume for a user volume and ducking ratio.
 *
 * @param userMusicVolume - User-configured `music` volume in `[0, 100]`.
 * @param ratio - Ducking multiplier in `[0.05, 1]`.
 * @returns Clamped integer target volume in `[0, 100]`.
 */
export function calculateDuckedVolume(userMusicVolume: number, ratio: number): number {
  const scaled = Math.round(userMusicVolume * ratio)
  return Math.max(MIN_AUDIO_VOLUME, Math.min(MAX_AUDIO_VOLUME, scaled))
}

/**
 * Stateful Auto-Ducking controller coordinating `voice` playback transitions,
 * silence release timers, smooth volume interpolation ramps, and live manual
 * `music` volume adjustments.
 */
export class AutoDuckingController {
  private readonly duckingConfig: AudioDuckingConfig
  private readonly onMusicVolumeRamp: DuckingVolumeEmitter
  private readonly onRampError: ((error: unknown, targetVolume: number) => void) | undefined
  private readonly attackFadeMs: number
  private readonly releaseFadeMs: number
  private readonly fadeStepMs: number

  private phase: DuckingPhase = DuckingPhase.NORMAL
  private isVoiceActiveFlag = false
  private isDisposed = false
  private userMusicVolume: number
  private effectiveMusicVolume: number
  private releaseTimer: ReturnType<typeof setTimeout> | null = null
  private fadeTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * Construct a new {@link AutoDuckingController}.
   *
   * @param options - Validated ducking settings, initial music volume, and ramp emitter.
   */
  constructor(options: AutoDuckingControllerOptions) {
    this.duckingConfig = options.config
    this.onMusicVolumeRamp = options.onMusicVolumeRamp
    this.onRampError = options.onRampError
    this.attackFadeMs = options.attackFadeMs ?? DEFAULT_DUCKING_ATTACK_FADE_MS
    this.releaseFadeMs = options.releaseFadeMs ?? DEFAULT_DUCKING_RELEASE_FADE_MS
    this.fadeStepMs = options.fadeStepMs ?? DEFAULT_DUCKING_FADE_STEP_MS
    this.userMusicVolume = validateAudioVolume(options.initialMusicVolume)
    this.effectiveMusicVolume = this.userMusicVolume
  }

  /**
   * Return an immutable snapshot of the current ducking state.
   *
   * @returns Frozen {@link DuckingSnapshot}.
   */
  getSnapshot(): DuckingSnapshot {
    return Object.freeze({
      phase: this.phase,
      isDucked: this.phase === DuckingPhase.DUCKED,
      isVoiceActive: this.isVoiceActiveFlag,
      hasPendingRelease: this.releaseTimer !== null,
      userMusicVolume: this.userMusicVolume,
      effectiveMusicVolume: this.effectiveMusicVolume,
    })
  }

  /**
   * Notify the controller that the `voice` bus started or resumed playback.
   *
   * Cancels any pending restore timer and smoothly attenuates `music` to
   * `userMusicVolume * ratio` when ducking is enabled.
   */
  onVoiceStart(): void {
    if (this.isDisposed) return
    this.isVoiceActiveFlag = true
    this.clearReleaseTimer()
    if (!this.duckingConfig.enabled) return

    this.phase = DuckingPhase.DUCKED
    const targetVolume = this.computeTargetVolume()
    this.rampToVolume(targetVolume, this.attackFadeMs)
  }

  /**
   * Notify the controller that the `voice` bus finished, stopped, or paused playback.
   *
   * Holds ducking until silence persists for `releaseDelayMs`, then smoothly
   * restores `music` back to `userMusicVolume`.
   */
  onVoiceEnd(): void {
    if (this.isDisposed) return
    const wasVoiceActive = this.isVoiceActiveFlag
    this.isVoiceActiveFlag = false
    if (this.phase !== DuckingPhase.DUCKED) return
    if (!wasVoiceActive && this.releaseTimer !== null) return

    this.clearReleaseTimer()
    const delayMs = this.duckingConfig.releaseDelayMs
    if (delayMs === 0) {
      this.enterNormalPhase()
      return
    }

    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = null
      this.enterNormalPhase()
    }, delayMs)
  }

  /**
   * Record a manual user change to `music` volume and return the immediate
   * effective volume that must be sent to the executor.
   *
   * While ducked, proportionally recalculates `userMusicVolume * ratio` so
   * playback adjusts immediately and restores to the new `userMusicVolume` later.
   *
   * @param nextUserVolume - New user-configured `music` volume in `[0, 100]`.
   * @returns Effective `music` output volume in `[0, 100]` to apply immediately.
   */
  setUserMusicVolume(nextUserVolume: number): number {
    this.userMusicVolume = validateAudioVolume(nextUserVolume)
    this.clearFadeTimer()
    const targetVolume = this.computeTargetVolume()
    this.effectiveMusicVolume = targetVolume
    return targetVolume
  }

  /**
   * Reset transient playback/ducking timers after executor disconnect without emitting RPC calls.
   *
   * Preserves `userMusicVolume` so reconnect resynchronization restores the user's preference.
   */
  reset(): void {
    this.clearTimers()
    this.isVoiceActiveFlag = false
    this.phase = DuckingPhase.NORMAL
    this.effectiveMusicVolume = this.userMusicVolume
  }

  /**
   * Permanently cancel all timers and prevent further state transitions.
   */
  dispose(): void {
    this.isDisposed = true
    this.clearTimers()
    this.isVoiceActiveFlag = false
  }

  private computeTargetVolume(): number {
    if (this.phase === DuckingPhase.DUCKED) {
      return calculateDuckedVolume(this.userMusicVolume, this.duckingConfig.ratio)
    }
    return this.userMusicVolume
  }

  private enterNormalPhase(): void {
    this.phase = DuckingPhase.NORMAL
    this.rampToVolume(this.userMusicVolume, this.releaseFadeMs)
  }

  private rampToVolume(targetVolume: number, durationMs: number): void {
    this.clearFadeTimer()
    const startVolume = this.effectiveMusicVolume
    if (startVolume === targetVolume) return

    if (durationMs <= 0 || this.fadeStepMs <= 0) {
      this.applyEffectiveVolume(targetVolume)
      return
    }

    const totalSteps = Math.max(1, Math.round(durationMs / this.fadeStepMs))
    const stepDelayMs = durationMs / totalSteps
    this.scheduleFadeStep(startVolume, targetVolume, 1, totalSteps, stepDelayMs)
  }

  private scheduleFadeStep(
    startVolume: number,
    targetVolume: number,
    stepIndex: number,
    totalSteps: number,
    stepDelayMs: number,
  ): void {
    this.fadeTimer = setTimeout(() => {
      this.fadeTimer = null
      const progress = stepIndex / totalSteps
      const nextVolume =
        stepIndex === totalSteps
          ? targetVolume
          : Math.round(startVolume + (targetVolume - startVolume) * progress)

      if (nextVolume !== this.effectiveMusicVolume) {
        this.applyEffectiveVolume(nextVolume)
      }

      if (stepIndex < totalSteps) {
        this.scheduleFadeStep(startVolume, targetVolume, stepIndex + 1, totalSteps, stepDelayMs)
      }
    }, stepDelayMs)
  }

  private applyEffectiveVolume(nextVolume: number): void {
    this.effectiveMusicVolume = nextVolume
    try {
      const outcome = this.onMusicVolumeRamp(nextVolume)
      if (outcome !== undefined) {
        void outcome.catch((error: unknown) => {
          this.onRampError?.(error, nextVolume)
        })
      }
    } catch (error: unknown) {
      this.onRampError?.(error, nextVolume)
    }
  }

  private clearReleaseTimer(): void {
    if (this.releaseTimer === null) return
    clearTimeout(this.releaseTimer)
    this.releaseTimer = null
  }

  private clearFadeTimer(): void {
    if (this.fadeTimer === null) return
    clearTimeout(this.fadeTimer)
    this.fadeTimer = null
  }

  private clearTimers(): void {
    this.clearReleaseTimer()
    this.clearFadeTimer()
  }
}
