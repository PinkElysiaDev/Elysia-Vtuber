import { describe, expect, it } from 'vitest'
import {
  computeCubismCanvasProjection,
  computeMotionFadeWeight,
  evaluateMotion3Curve,
  evaluateMotion3Frame,
  Motion3SegmentType,
  parseMotion3Document,
} from '../src/cubism-motion.ts'

describe('Live2D Cubism Motion3 curve evaluator & canvasinfo projection (R3-N8)', () => {
  it('evaluates Linear, Bezier, Stepped, and InverseStepped segments accurately', () => {
    const segments = [
      0,
      0,
      Motion3SegmentType.LINEAR,
      1,
      10,
      Motion3SegmentType.STEPPED,
      2,
      20,
      Motion3SegmentType.INVERSE_STEPPED,
      3,
      30,
      Motion3SegmentType.BEZIER,
      3.3,
      30,
      3.7,
      40,
      4,
      40,
    ]

    expect(evaluateMotion3Curve(segments, 0)).toBe(0)
    expect(evaluateMotion3Curve(segments, 0.5)).toBeCloseTo(5, 5)
    expect(evaluateMotion3Curve(segments, 1.5)).toBe(10)
    expect(evaluateMotion3Curve(segments, 2.5)).toBe(30)
    expect(evaluateMotion3Curve(segments, 3.5)).toBeCloseTo(35, 3)
    expect(evaluateMotion3Curve(segments, 4.5)).toBe(40)
  })

  it('parses .motion3.json clips, applies fade-in/out weights, and handles looping vs non-looping', () => {
    const rawClip = {
      Version: 3,
      Meta: { Duration: 2.0, Loop: false, FadeInTime: 0.5, FadeOutTime: 0.5 },
      Curves: [
        {
          Target: 'Parameter',
          Id: 'ParamAngleX',
          Segments: [0, 0, Motion3SegmentType.LINEAR, 2, 20],
        },
        {
          Target: 'PartOpacity',
          Id: 'PartArmL',
          Segments: [0, 0.5, Motion3SegmentType.LINEAR, 2, 1.0],
        },
      ],
    }

    const parsed = parseMotion3Document(rawClip)
    expect(parsed).not.toBeNull()
    if (parsed === null) return

    const fadeInFrame = evaluateMotion3Frame(parsed, 0.25)
    expect(fadeInFrame.isFinished).toBe(false)
    expect(fadeInFrame.parameters.get('ParamAngleX')?.value).toBeCloseTo(2.5, 5)
    expect(fadeInFrame.parameters.get('ParamAngleX')?.weight).toBeCloseTo(0.5, 5)
    expect(fadeInFrame.partOpacities.get('PartArmL')?.value).toBeCloseTo(0.5625, 5)

    const midFrame = evaluateMotion3Frame(parsed, 1.0)
    expect(midFrame.parameters.get('ParamAngleX')?.weight).toBe(1)

    const endFrame = evaluateMotion3Frame(parsed, 2.1)
    expect(endFrame.isFinished).toBe(true)
    expect(computeMotionFadeWeight(1.75, 2.0, 0.5, 0.5, false)).toBeCloseTo(0.5, 5)

    const looping = parseMotion3Document({
      ...rawClip,
      Meta: { ...rawClip.Meta, Loop: true },
    })
    expect(looping).not.toBeNull()
    if (looping !== null) {
      const wrapped = evaluateMotion3Frame(looping, 2.5)
      expect(wrapped.isFinished).toBe(false)
      expect(wrapped.parameters.get('ParamAngleX')?.value).toBeCloseTo(5, 5)
    }
  })

  it('normalizes non-standard Cubism canvasinfo dimensions and origin before applying transform', () => {
    const projection = computeCubismCanvasProjection(
      {
        CanvasWidth: 4000,
        CanvasHeight: 8000,
        PixelsPerUnit: 2000,
        CanvasOriginX: 2000,
        CanvasOriginY: 3000,
      },
      1920,
      1080,
      { scale: 1.5, offsetX: 192, offsetY: -108 },
    )

    // unitW = 2, unitH = 4, aspect = 16/9 -> fitScale = 2 / 4 = 0.5 -> sy = 0.75, sx = 0.75 / (16/9)
    expect(projection.scaleY).toBeCloseTo(0.75, 5)
    expect(projection.scaleX).toBeCloseTo(0.75 / (1920 / 1080), 5)
    // originY (3000) vs center (4000) shifts model vertically, plus user offsetY (-108 / 1080 = +0.1)
    expect(projection.offsetX).toBeCloseTo(0.1, 5)
    expect(projection.offsetY).toBeCloseTo(-0.375 + 0.1, 5)
  })
})
