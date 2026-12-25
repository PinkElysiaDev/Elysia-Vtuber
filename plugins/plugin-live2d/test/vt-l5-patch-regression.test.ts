import { describe, expect, it } from 'vitest'
import {
  Live2dBgMode,
  Live2dStageConfig,
  Live2dStagePatchSchema,
  Live2dTransformConfig,
  Live2dTransformPatchSchema,
  mergeDefinedPatch,
  parseStagePatch,
  parseTransformPatch,
} from '../src/index.ts'

const INITIAL_STAGE_FIXTURE = Object.freeze({
  windX: 1,
  bgMode: Live2dBgMode.COLOR,
  bgColor: '#123456',
  bgAlpha: 0.8,
  bgImage: 'studio.png',
  fpsOverlay: false,
})

const INITIAL_TRANSFORM_FIXTURE = Object.freeze({
  scale: 1,
  offsetX: 36,
  offsetY: 42,
})

const UPDATED_SCALE = 2
const UPDATED_OFFSET_Y = 10

describe('VT-L5 regression: default-free partial stage and transform patches', () => {
  it('omits absent keys in Live2dStagePatchSchema and Live2dTransformPatchSchema without injecting defaults', () => {
    const stagePatch = Live2dStagePatchSchema.parse({ fpsOverlay: true })
    expect(stagePatch).toEqual({ fpsOverlay: true })
    expect(Object.keys(stagePatch)).toEqual(['fpsOverlay'])

    const transformPatch = Live2dTransformPatchSchema.parse({ scale: UPDATED_SCALE })
    expect(transformPatch).toEqual({ scale: UPDATED_SCALE })
    expect(Object.keys(transformPatch)).toEqual(['scale'])

    expect(parseStagePatch({})).toEqual({})
    expect(parseTransformPatch({})).toEqual({})
  })

  it('preserves existing stage and transform values on partial updates and applies explicit zeros cleanly', () => {
    const initialStage = Live2dStageConfig.parse(INITIAL_STAGE_FIXTURE)
    const initialTransform = Live2dTransformConfig.parse(INITIAL_TRANSFORM_FIXTURE)

    const afterFpsToggle = mergeDefinedPatch(initialStage, parseStagePatch({ fpsOverlay: true }))
    expect(afterFpsToggle).toEqual({
      ...INITIAL_STAGE_FIXTURE,
      fpsOverlay: true,
    })

    const afterScale = mergeDefinedPatch(
      initialTransform,
      parseTransformPatch({ scale: UPDATED_SCALE }),
    )
    expect(afterScale).toEqual({
      ...INITIAL_TRANSFORM_FIXTURE,
      scale: UPDATED_SCALE,
    })

    // Empty patches are strict no-ops.
    expect(mergeDefinedPatch(afterFpsToggle, parseStagePatch({}))).toEqual(afterFpsToggle)
    expect(mergeDefinedPatch(afterScale, parseTransformPatch({}))).toEqual(afterScale)

    // Explicit `undefined` values never overwrite current fields.
    expect(
      mergeDefinedPatch(
        afterScale,
        parseTransformPatch({ offsetX: undefined, offsetY: UPDATED_OFFSET_Y }),
      ),
    ).toEqual({
      scale: UPDATED_SCALE,
      offsetX: INITIAL_TRANSFORM_FIXTURE.offsetX,
      offsetY: UPDATED_OFFSET_Y,
    })

    // Explicit falsy values (`0`, `false`, `''`) apply cleanly.
    expect(
      mergeDefinedPatch(
        afterFpsToggle,
        parseStagePatch({ bgAlpha: 0, fpsOverlay: false, bgImage: '' }),
      ),
    ).toEqual({
      ...INITIAL_STAGE_FIXTURE,
      bgAlpha: 0,
      fpsOverlay: false,
      bgImage: '',
    })
    expect(mergeDefinedPatch(afterScale, parseTransformPatch({ offsetX: 0 }))).toEqual({
      scale: UPDATED_SCALE,
      offsetX: 0,
      offsetY: INITIAL_TRANSFORM_FIXTURE.offsetY,
    })
  })
})
