/**
 * 30Hz audio-driven Live2D lip-sync processor (`LipSyncProcessor`).
 *
 * Consumes dual-bus RMS/Peak level frames from `ctx.audio.subscribeLevels`, prioritizes
 * strictly the `voice` bus (ignoring background `music`), applies noise-floor gating,
 * asymmetric attack/release smoothing, minimum-interval rate limiting, delta-threshold
 * jitter filtering, and guaranteed silence zeroing on quiet frames or teardown.
 */

import { DEFAULT_LIP_SYNC_GAIN, MAX_LIP_SYNC_GAIN, MIN_LIP_SYNC_GAIN } from './config.ts'

/** Weight applied to `voice.rms` when computing instantaneous vocal energy (`0.75`). */
export const LIP_SYNC_VOICE_RMS_WEIGHT = 0.75

/** Weight applied to `voice.peak` when computing instantaneous vocal energy (`0.25`). */
export const LIP_SYNC_VOICE_PEAK_WEIGHT = 0.25

/** Default raw voice energy noise floor below which mouth targets snap to zero (`0.02`). */
export const DEFAULT_LIP_SYNC_NOISE_FLOOR = 0.02

/** Default smoothed threshold below which a decaying mouth opening snaps cleanly to `0` (`0.015`). */
export const DEFAULT_LIP_SYNC_ZERO_EPSILON = 0.015

/** Default exponential smoothing factor when mouth is opening (`0.55`). */
export const DEFAULT_LIP_SYNC_ATTACK_ALPHA = 0.55

/** Default exponential smoothing factor when mouth is closing (`0.3`). */
export const DEFAULT_LIP_SYNC_RELEASE_ALPHA = 0.3

/** Default minimum dispatch interval between non-zero `live2d.lipSync` updates (`33ms`, ~30Hz). */
export const DEFAULT_LIP_SYNC_MIN_INTERVAL_MS = 33

/** Default minimum change in `mouthOpenY` required to emit a non-zero update (`0.02`). */
export const DEFAULT_LIP_SYNC_DELTA_THRESHOLD = 0.02

/** Default silence watchdog timeout before auto-closing an open mouth (`200ms`). */
export const DEFAULT_LIP_SYNC_SILENCE_HOLD_MS = 200

const MIN_UNIT_LEVEL = 0
const MAX_UNIT_LEVEL = 1

/**
 * Normalized instantaneous amplitude sample (`0..1`) structurally matching `plugin-audio`.
 */
export interface AudioLevelSampleLike {
  /** Root-mean-square amplitude in `[0, 1]`. */
  readonly rms: number
  /** Peak amplitude in `[0, 1]`. */
  readonly peak: number
}

/**
 * Dual-bus 30Hz level frame structurally matching `AudioLevelsFrame` from `plugin-audio`.
 */
export interface AudioLevelsFrameLike {
  /** Background music bus level sample (ignored by vocal lip-sync). */
  readonly music: AudioLevelSampleLike
  /** Spoken voice / TTS bus level sample driving Live2D mouth movement. */
  readonly voice: AudioLevelSampleLike
  /** Epoch timestamp in milliseconds when the frame was produced. */
  readonly ts: number
}

/**
 * Configuration options for {@link LipSyncProcessor}.
 */
export interface LipSyncProcessorOptions {
  /** Linear gain multiplier applied to `voice` energy (defaults to `1.8`). */
  readonly gain?: number
  /** Raw voice energy below this threshold gates directly to `0` (defaults to `0.02`). */
  readonly noiseFloor?: number
  /** Smoothed amplitude below this epsilon snaps cleanly to `0` (defaults to `0.015`). */
  readonly zeroEpsilon?: number
  /** Exponential smoothing alpha while opening the mouth (defaults to `0.55`). */
  readonly attackAlpha?: number
  /** Exponential smoothing alpha while closing the mouth (defaults to `0.3`). */
  readonly releaseAlpha?: number
  /** Minimum interval in milliseconds between non-zero emissions (defaults to `33`). */
  readonly minIntervalMs?: number
  /** Minimum delta from the last emitted value required to emit (defaults to `0.02`). */
  readonly deltaThreshold?: number
  /** Watchdog timeout in milliseconds auto-closing the mouth if frames stop (defaults to `200`). */
  readonly silenceHoldMs?: number
  /** Callback dispatching the filtered `mouthOpenY` value (`0..1`) to the Live2D executor. */
  readonly onMouthOpenY: (mouthOpenY: number) => void
  /** Optional injectable wall clock returning milliseconds. */
  readonly now?: () => number
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return MIN_UNIT_LEVEL
  return Math.max(MIN_UNIT_LEVEL, Math.min(MAX_UNIT_LEVEL, value))
}

function clampGain(gain: number): number {
  if (!Number.isFinite(gain)) return DEFAULT_LIP_SYNC_GAIN
  return Math.max(MIN_LIP_SYNC_GAIN, Math.min(MAX_LIP_SYNC_GAIN, gain))
}

/**
 * Compute the instantaneous unsmoothed target `mouthOpenY` (`0..1`) strictly from the `voice` bus.
 *
 * Background `music` levels are intentionally ignored so BGM never moves the avatar's lips.
 *
 * @param voice - Instantaneous `voice` bus RMS and Peak sample.
 * @param gain - Linear lip-sync gain multiplier.
 * @param noiseFloor - Energy gate below which the mouth closes to `0`.
 * @returns Clamped target `mouthOpenY` value in `[0, 1]`.
 */
export function computeVoiceMouthTarget(
  voice: AudioLevelSampleLike,
  gain: number = DEFAULT_LIP_SYNC_GAIN,
  noiseFloor: number = DEFAULT_LIP_SYNC_NOISE_FLOOR,
): number {
  const rms = clampUnit(voice.rms)
  const peak = clampUnit(voice.peak)
  const rawEnergy = rms * LIP_SYNC_VOICE_RMS_WEIGHT + peak * LIP_SYNC_VOICE_PEAK_WEIGHT
  if (rawEnergy < noiseFloor) return MIN_UNIT_LEVEL

  const denominator = MAX_UNIT_LEVEL - noiseFloor
  const normalized = denominator > 0 ? (rawEnergy - noiseFloor) / denominator : rawEnergy
  return clampUnit(normalized * clampGain(gain))
}

/**
 * Stateful 30Hz vocal lip-sync smoother with voice-bus priority, attack/release envelope,
 * debounce + delta filtering, silence watchdog, and guaranteed zeroing on stop/unload.
 */
export class LipSyncProcessor {
  private readonly noiseFloor: number
  private readonly zeroEpsilon: number
  private readonly attackAlpha: number
  private readonly releaseAlpha: number
  private readonly minIntervalMs: number
  private readonly deltaThreshold: number
  private readonly silenceHoldMs: number
  private readonly onMouthOpenY: (mouthOpenY: number) => void
  private readonly now: () => number

  private gain: number
  private smoothedValue = MIN_UNIT_LEVEL
  private lastEmittedValue = MIN_UNIT_LEVEL
  private lastEmittedTsMs: number | null = null
  private silenceTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * Construct a {@link LipSyncProcessor}.
   *
   * @param options - Smoothing, threshold, gain, and emission callback settings.
   */
  constructor(options: LipSyncProcessorOptions) {
    this.gain = clampGain(options.gain ?? DEFAULT_LIP_SYNC_GAIN)
    this.noiseFloor = clampUnit(options.noiseFloor ?? DEFAULT_LIP_SYNC_NOISE_FLOOR)
    this.zeroEpsilon = clampUnit(options.zeroEpsilon ?? DEFAULT_LIP_SYNC_ZERO_EPSILON)
    this.attackAlpha = clampUnit(options.attackAlpha ?? DEFAULT_LIP_SYNC_ATTACK_ALPHA)
    this.releaseAlpha = clampUnit(options.releaseAlpha ?? DEFAULT_LIP_SYNC_RELEASE_ALPHA)
    this.minIntervalMs = Math.max(0, options.minIntervalMs ?? DEFAULT_LIP_SYNC_MIN_INTERVAL_MS)
    this.deltaThreshold = clampUnit(options.deltaThreshold ?? DEFAULT_LIP_SYNC_DELTA_THRESHOLD)
    this.silenceHoldMs = Math.max(0, options.silenceHoldMs ?? DEFAULT_LIP_SYNC_SILENCE_HOLD_MS)
    this.onMouthOpenY = options.onMouthOpenY
    this.now = options.now ?? Date.now
  }

  /** Latest smoothed `mouthOpenY` value in `[0, 1]`. */
  get currentMouthOpenY(): number {
    return this.smoothedValue
  }

  /**
   * Update the active lip-sync gain multiplier at runtime (e.g. L0 config update).
   *
   * @param nextGain - New gain multiplier clamped to `[0.2, 4]`.
   */
  setGain(nextGain: number): void {
    this.gain = clampGain(nextGain)
  }

  /**
   * Ingest one 30Hz audio levels frame, update the smoothed vocal envelope from `frame.voice`,
   * and emit a debounced `mouthOpenY` update when threshold and interval gates pass.
   *
   * @param frame - Incoming dual-bus audio levels frame.
   * @returns Current smoothed `mouthOpenY` value in `[0, 1]`.
   */
  processFrame(frame: AudioLevelsFrameLike): number {
    const target = computeVoiceMouthTarget(frame.voice, this.gain, this.noiseFloor)
    const alpha = target >= this.smoothedValue ? this.attackAlpha : this.releaseAlpha
    let nextValue = this.smoothedValue + (target - this.smoothedValue) * alpha
    if (target === MIN_UNIT_LEVEL && nextValue < this.zeroEpsilon) {
      nextValue = MIN_UNIT_LEVEL
    }
    this.smoothedValue = clampUnit(nextValue)
    this.refreshSilenceWatchdog()

    const frameTsMs = Number.isFinite(frame.ts) && frame.ts > 0 ? frame.ts : this.now()
    this.emitFilteredValue(this.smoothedValue, frameTsMs)
    return this.smoothedValue
  }

  /**
   * Immediately zero the smoothed mouth state and emit `mouthOpenY = 0` if currently non-zero.
   *
   * Called when `plugin-audio` unloads, lip-sync is disabled, or the silence watchdog fires.
   */
  reset(): void {
    this.clearSilenceWatchdog()
    this.smoothedValue = MIN_UNIT_LEVEL
    if (this.lastEmittedValue > MIN_UNIT_LEVEL) {
      this.lastEmittedValue = MIN_UNIT_LEVEL
      this.lastEmittedTsMs = this.now()
      this.onMouthOpenY(MIN_UNIT_LEVEL)
    }
  }

  /** Cancel pending timers and ensure the avatar mouth is cleanly closed. */
  dispose(): void {
    this.reset()
  }

  private emitFilteredValue(nextValue: number, frameTsMs: number): void {
    if (nextValue === MIN_UNIT_LEVEL) {
      if (this.lastEmittedValue === MIN_UNIT_LEVEL) return
      this.lastEmittedValue = MIN_UNIT_LEVEL
      this.lastEmittedTsMs = frameTsMs
      this.onMouthOpenY(MIN_UNIT_LEVEL)
      return
    }

    const isWithinDebounceInterval =
      this.lastEmittedTsMs !== null && frameTsMs - this.lastEmittedTsMs < this.minIntervalMs
    const isBelowDeltaThreshold = Math.abs(nextValue - this.lastEmittedValue) < this.deltaThreshold
    if (isWithinDebounceInterval || isBelowDeltaThreshold) return

    this.lastEmittedValue = nextValue
    this.lastEmittedTsMs = frameTsMs
    this.onMouthOpenY(nextValue)
  }

  private refreshSilenceWatchdog(): void {
    this.clearSilenceWatchdog()
    if (this.smoothedValue === MIN_UNIT_LEVEL || this.silenceHoldMs === 0) return

    this.silenceTimer = setTimeout(() => {
      this.silenceTimer = null
      this.reset()
    }, this.silenceHoldMs)
  }

  private clearSilenceWatchdog(): void {
    if (this.silenceTimer === null) return
    clearTimeout(this.silenceTimer)
    this.silenceTimer = null
  }
}
