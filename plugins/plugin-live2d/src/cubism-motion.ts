/**
 * Pure Live2D Cubism 4/5 `.motion3.json` curve parser/evaluator and `canvasinfo`
 * projection helpers (`R3-N8`).
 *
 * Shared algorithm mirrored in the browser WebGL2 renderer script (`webgl-renderer-assets.ts`)
 * so motion playback math (Linear, Bezier, Stepped, InverseStepped segments + fade-in/out +
 * looping) and `canvasinfo` aspect/PPU normalization are 100% unit-tested outside the browser.
 */

/** Cubism Motion3 segment interpolation types per Live2D Cubism 4/5 specification. */
export const Motion3SegmentType = {
  LINEAR: 0,
  BEZIER: 1,
  STEPPED: 2,
  INVERSE_STEPPED: 3,
} as const

/** Parsed single parameter/part animation curve from a `.motion3.json` file. */
export interface ParsedMotion3Curve {
  readonly target: string
  readonly id: string
  readonly fadeInTime: number | null
  readonly fadeOutTime: number | null
  readonly segments: readonly number[]
}

/** Parsed `.motion3.json` animation clip metadata and curves. */
export interface ParsedMotion3Document {
  readonly duration: number
  readonly isLoop: boolean
  readonly fadeInTime: number
  readonly fadeOutTime: number
  readonly curves: readonly ParsedMotion3Curve[]
}

/** Cubism `Model.canvasinfo` layout metadata exposed by `live2dcubismcore.min.js`. */
export interface CubismCanvasInfoLike {
  readonly CanvasWidth?: number
  readonly CanvasHeight?: number
  readonly PixelsPerUnit?: number
  readonly CanvasOriginX?: number
  readonly CanvasOriginY?: number
}

/** Normalized NDC scale and offset produced by {@link computeCubismCanvasProjection}. */
export interface CubismCanvasProjection {
  readonly scaleX: number
  readonly scaleY: number
  readonly offsetX: number
  readonly offsetY: number
}

const DEFAULT_FADE_TIME_SEC = 0.25
const MIN_CANVAS_ASPECT = 0.25
const MIN_POSITIVE_DIMENSION = 1e-4
const LINEAR_SEGMENT_STRIDE = 3
const BEZIER_SEGMENT_STRIDE = 7

function readFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function readOptionalFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Parse raw JSON loaded from a `.motion3.json` asset into a normalized clip structure.
 *
 * @param rawJson - Parsed JSON object from a Cubism `.motion3.json` file.
 * @returns Normalized {@link ParsedMotion3Document}, or `null` when malformed.
 */
export function parseMotion3Document(rawJson: unknown): ParsedMotion3Document | null {
  if (typeof rawJson !== 'object' || rawJson === null) return null
  const record = rawJson as {
    readonly Meta?: Record<string, unknown>
    readonly Curves?: unknown
  }
  if (!Array.isArray(record.Curves)) return null

  const meta = record.Meta ?? {}
  const duration = Math.max(0, readFiniteNumber(meta.Duration, 0))
  const isLoop = meta.Loop === true
  const fadeInTime = Math.max(0, readFiniteNumber(meta.FadeInTime, DEFAULT_FADE_TIME_SEC))
  const fadeOutTime = Math.max(0, readFiniteNumber(meta.FadeOutTime, DEFAULT_FADE_TIME_SEC))

  const curves: ParsedMotion3Curve[] = []
  for (const item of record.Curves) {
    if (typeof item !== 'object' || item === null) continue
    const curveObj = item as Record<string, unknown>
    if (typeof curveObj.Target !== 'string' || typeof curveObj.Id !== 'string') continue
    if (!Array.isArray(curveObj.Segments) || curveObj.Segments.length < 2) continue
    const segments = curveObj.Segments.filter(
      (n): n is number => typeof n === 'number' && Number.isFinite(n),
    )
    if (segments.length < 2) continue
    curves.push(
      Object.freeze({
        target: curveObj.Target,
        id: curveObj.Id,
        fadeInTime: readOptionalFiniteNumber(curveObj.FadeInTime),
        fadeOutTime: readOptionalFiniteNumber(curveObj.FadeOutTime),
        segments: Object.freeze(segments),
      }),
    )
  }

  return Object.freeze({
    duration,
    isLoop,
    fadeInTime,
    fadeOutTime,
    curves: Object.freeze(curves),
  })
}

function evaluateCubicBezier1D(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3
}

/**
 * Evaluate a single Cubism Motion3 segment array at playback time `timeSec`.
 *
 * @param segments - Flat Cubism segment stream `[t0, v0, segType, ...]`.
 * @param timeSec - Sample time in seconds within `[0, duration]`.
 * @returns Evaluated scalar curve value.
 */
export function evaluateMotion3Curve(segments: readonly number[], timeSec: number): number {
  const startTime = segments[0] ?? 0
  const startVal = segments[1] ?? 0
  if (segments.length < 4 || timeSec <= startTime) {
    return startVal
  }

  let prevTime = startTime
  let prevVal = startVal
  let cursor = 2

  while (cursor < segments.length) {
    const segType = segments[cursor]
    if (segType === Motion3SegmentType.BEZIER) {
      if (cursor + BEZIER_SEGMENT_STRIDE > segments.length) break
      const cy1 = segments[cursor + 2] ?? prevVal
      const cy2 = segments[cursor + 4] ?? prevVal
      const endTime = segments[cursor + 5] ?? prevTime
      const endVal = segments[cursor + 6] ?? prevVal
      if (timeSec <= endTime) {
        const span = Math.max(MIN_POSITIVE_DIMENSION, endTime - prevTime)
        const t = Math.max(0, Math.min(1, (timeSec - prevTime) / span))
        return evaluateCubicBezier1D(prevVal, cy1, cy2, endVal, t)
      }
      prevTime = endTime
      prevVal = endVal
      cursor += BEZIER_SEGMENT_STRIDE
      continue
    }

    if (cursor + LINEAR_SEGMENT_STRIDE > segments.length) break
    const endTime = segments[cursor + 1] ?? prevTime
    const endVal = segments[cursor + 2] ?? prevVal
    if (timeSec <= endTime) {
      if (segType === Motion3SegmentType.STEPPED) return prevVal
      if (segType === Motion3SegmentType.INVERSE_STEPPED) return endVal
      const span = Math.max(MIN_POSITIVE_DIMENSION, endTime - prevTime)
      const t = Math.max(0, Math.min(1, (timeSec - prevTime) / span))
      return prevVal + (endVal - prevVal) * t
    }
    prevTime = endTime
    prevVal = endVal
    cursor += LINEAR_SEGMENT_STRIDE
  }

  return prevVal
}

/**
 * Compute normalized fade weight in `[0, 1]` for a motion curve at elapsed time `elapsedSec`.
 */
export function computeMotionFadeWeight(
  elapsedSec: number,
  durationSec: number,
  fadeInSec: number,
  fadeOutSec: number,
  isLoop: boolean,
): number {
  const fadeInWeight = fadeInSec > 0 ? Math.max(0, Math.min(1, elapsedSec / fadeInSec)) : 1
  if (isLoop || durationSec <= 0 || fadeOutSec <= 0) {
    return fadeInWeight
  }
  const remaining = durationSec - elapsedSec
  const fadeOutWeight = Math.max(0, Math.min(1, remaining / fadeOutSec))
  return Math.min(fadeInWeight, fadeOutWeight)
}

/**
 * Evaluate all curves of a parsed `.motion3.json` clip at `elapsedSec`, returning blended
 * target parameter and part-opacity maps alongside completion state.
 */
export function evaluateMotion3Frame(
  doc: ParsedMotion3Document,
  elapsedSec: number,
): {
  readonly isFinished: boolean
  readonly parameters: ReadonlyMap<string, { readonly value: number; readonly weight: number }>
  readonly partOpacities: ReadonlyMap<string, { readonly value: number; readonly weight: number }>
} {
  const clampedElapsed = Math.max(0, elapsedSec)
  const isFinished = !doc.isLoop && doc.duration > 0 && clampedElapsed >= doc.duration
  const sampleTime =
    doc.duration > 0
      ? doc.isLoop
        ? clampedElapsed % doc.duration
        : Math.min(clampedElapsed, doc.duration)
      : clampedElapsed

  const parameters = new Map<string, { readonly value: number; readonly weight: number }>()
  const partOpacities = new Map<string, { readonly value: number; readonly weight: number }>()

  for (const curve of doc.curves) {
    const value = evaluateMotion3Curve(curve.segments, sampleTime)
    const weight = computeMotionFadeWeight(
      clampedElapsed,
      doc.duration,
      curve.fadeInTime ?? doc.fadeInTime,
      curve.fadeOutTime ?? doc.fadeOutTime,
      doc.isLoop,
    )
    if (curve.target === 'Parameter') {
      parameters.set(curve.id, { value, weight })
    } else if (curve.target === 'PartOpacity') {
      partOpacities.set(curve.id, { value, weight })
    }
  }

  return { isFinished, parameters, partOpacities }
}

/**
 * Compute NDC projection scale and center offset from Cubism `Model.canvasinfo`
 * so non-standard model canvases (e.g. tall portraits or off-center origins) always
 * fit and center cleanly inside the WebGL viewport before user `transform` is applied.
 */
export function computeCubismCanvasProjection(
  canvasInfo: CubismCanvasInfoLike | undefined,
  viewportWidth: number,
  viewportHeight: number,
  transform: { readonly scale: number; readonly offsetX: number; readonly offsetY: number },
): CubismCanvasProjection {
  const aspect = Math.max(MIN_CANVAS_ASPECT, viewportWidth / Math.max(1, viewportHeight))
  const ppu = Math.max(MIN_POSITIVE_DIMENSION, readFiniteNumber(canvasInfo?.PixelsPerUnit, 1))
  const rawW = readFiniteNumber(canvasInfo?.CanvasWidth, 0)
  const rawH = readFiniteNumber(canvasInfo?.CanvasHeight, 0)
  const unitW = rawW > 0 ? rawW / ppu : 2
  const unitH = rawH > 0 ? rawH / ppu : 2

  const fitScale = 2 / Math.max(unitW / aspect, unitH, MIN_POSITIVE_DIMENSION)
  const userScale = transform.scale || 1
  const scaleX = (fitScale * userScale) / aspect
  const scaleY = fitScale * userScale

  const originX = rawW > 0 ? readFiniteNumber(canvasInfo?.CanvasOriginX, rawW / 2) : 0
  const originY = rawH > 0 ? readFiniteNumber(canvasInfo?.CanvasOriginY, rawH / 2) : 0
  const modelCenterOffsetX = rawW > 0 ? ((rawW / 2 - originX) / ppu) * scaleX : 0
  const modelCenterOffsetY = rawH > 0 ? ((originY - rawH / 2) / ppu) * scaleY : 0

  const userOffsetX = (transform.offsetX || 0) / Math.max(1, viewportWidth)
  const userOffsetY = -(transform.offsetY || 0) / Math.max(1, viewportHeight)

  return Object.freeze({
    scaleX,
    scaleY,
    offsetX: modelCenterOffsetX + userOffsetX,
    offsetY: modelCenterOffsetY + userOffsetY,
  })
}
