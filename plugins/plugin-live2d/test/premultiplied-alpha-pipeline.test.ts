import { describe, expect, it } from 'vitest'
import { LIVE2D_WEBGL_RENDERER_SCRIPT } from '../src/webgl-renderer-assets.ts'

const ACTIVE_TEXTURE_0_CALL = 'gl.activeTexture(gl.TEXTURE0)'
const PREMULTIPLY_CALL = 'gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)'
const FLIP_Y_CALL = 'gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)'
const COLORSPACE_CALL =
  'gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL)'
const TEX_UPLOAD_CALL = 'gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)'
const MIPMAP_CALL = 'gl.generateMipmap(gl.TEXTURE_2D)'
const PREMULTIPLIED_BLEND_CALL =
  'gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)'
const PREMULTIPLIED_BLEND_HELPER_CALL = 'applyPremultipliedAlphaBlend()'
const BROKEN_STRAIGHT_BLEND_CALL = 'gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)'
const MASK_UNION_BLEND_CALL =
  'gl.blendFuncSeparate(gl.ZERO, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)'
const SYNC_OPACITY_MASK_EXPR = 'gl_FragColor = texColor * (uOpacity * maskWeight);'
const PREMULTIPLIED_BLEND_CALLSITE_MIN = 2
const UPLOAD_TEXTURE_FN_HEADER = 'function uploadImageToTexture(image)'
const ENSURE_MASK_FBO_FN_HEADER = 'function ensureMaskFramebuffer(width, height)'
const REQUIRED_TEXTURE_UPLOAD_TOKENS = [
  'function isPowerOfTwoDimension(value)',
  'function configureClampedTexture(minFilter)',
  'gl.LINEAR_MIPMAP_LINEAR',
  'gl.bindTexture(gl.TEXTURE_2D, null)',
] as const
const REQUIRED_SHADER_VALIDATION_TOKENS = [
  'function compileShader(type, source)',
  'function createLinkedProgram(',
  'function applyPremultipliedAlphaBlend()',
  'gl.COMPILE_STATUS',
  'gl.LINK_STATUS',
  PREMULTIPLIED_BLEND_CALL,
] as const
const REQUIRED_MASK_FBO_TOKENS = [
  SYNC_OPACITY_MASK_EXPR,
  'texture2D(uMaskTex, gl_FragCoord.xy / uViewportSize).a',
  ENSURE_MASK_FBO_FN_HEADER,
  'function releaseMaskFramebuffer()',
  'function renderDrawableMaskFbo(',
  'gl.FRAMEBUFFER_COMPLETE',
  MASK_UNION_BLEND_CALL,
] as const
const REQUIRED_DRAWABLE_GATE_TOKENS = [
  'CUBISM_DYNAMIC_FLAG_VISIBLE',
  'CUBISM_FLAG_DOUBLE_SIDED',
  'function isDrawableVisible(drawables, idx)',
  'function applyDrawableFaceCulling(drawables, idx)',
] as const
const FORBIDDEN_FS_TOKENS = ['node:fs', 'readFile', 'writeFile', 'createReadStream'] as const
const REMOVED_STENCIL_TOKENS = [
  'STENCIL_MASK_ALL',
  'applyDrawableStencilMasks',
  'STENCIL_TEST',
  'STENCIL_BUFFER_BIT',
] as const

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let searchFrom = 0
  while (searchFrom < haystack.length) {
    const foundAt = haystack.indexOf(needle, searchFrom)
    if (foundAt === -1) break
    count += 1
    searchFrom = foundAt + needle.length
  }
  return count
}

function expectScriptContainsAll(tokens: readonly string[]): void {
  for (const token of tokens) {
    expect(LIVE2D_WEBGL_RENDERER_SCRIPT).toContain(token)
  }
}

function expectScriptExcludesAll(tokens: readonly string[]): void {
  for (const token of tokens) {
    expect(LIVE2D_WEBGL_RENDERER_SCRIPT).not.toContain(token)
  }
}

describe('Live2D WebGL2 premultiplied-alpha, mipmap & soft-alpha mask FBO pipeline', () => {
  it('emits syntactically valid browser renderer JavaScript', () => {
    expect(() => new Function(LIVE2D_WEBGL_RENDERER_SCRIPT)).not.toThrow()
  })

  it('activates TEXTURE0 and sets premultiplied pixelStorei flags before texImage2D, then generates mipmaps', () => {
    const uploadFnStart = LIVE2D_WEBGL_RENDERER_SCRIPT.indexOf(UPLOAD_TEXTURE_FN_HEADER)
    const activeTex0Index = LIVE2D_WEBGL_RENDERER_SCRIPT.indexOf(
      ACTIVE_TEXTURE_0_CALL,
      uploadFnStart,
    )
    const flipYIndex = LIVE2D_WEBGL_RENDERER_SCRIPT.indexOf(FLIP_Y_CALL, uploadFnStart)
    const premultiplyIndex = LIVE2D_WEBGL_RENDERER_SCRIPT.indexOf(PREMULTIPLY_CALL, uploadFnStart)
    const colorspaceIndex = LIVE2D_WEBGL_RENDERER_SCRIPT.indexOf(COLORSPACE_CALL, uploadFnStart)
    const uploadIndex = LIVE2D_WEBGL_RENDERER_SCRIPT.indexOf(TEX_UPLOAD_CALL, uploadFnStart)
    const mipmapIndex = LIVE2D_WEBGL_RENDERER_SCRIPT.indexOf(MIPMAP_CALL, uploadFnStart)

    expect(uploadFnStart).toBeGreaterThan(-1)
    expect(activeTex0Index).toBeGreaterThan(uploadFnStart)
    expect(flipYIndex).toBeGreaterThan(activeTex0Index)
    expect(premultiplyIndex).toBeGreaterThan(activeTex0Index)
    expect(colorspaceIndex).toBeGreaterThan(activeTex0Index)
    expect(uploadIndex).toBeGreaterThan(flipYIndex)
    expect(uploadIndex).toBeGreaterThan(premultiplyIndex)
    expect(uploadIndex).toBeGreaterThan(colorspaceIndex)
    expect(mipmapIndex).toBeGreaterThan(uploadIndex)

    expectScriptContainsAll(REQUIRED_TEXTURE_UPLOAD_TOKENS)
  })

  it('validates shader compilation/linking and uses premultiplied blendFuncSeparate without straight-alpha blendFunc', () => {
    expectScriptContainsAll(REQUIRED_SHADER_VALIDATION_TOKENS)
    expect(
      countOccurrences(LIVE2D_WEBGL_RENDERER_SCRIPT, PREMULTIPLIED_BLEND_HELPER_CALL),
    ).toBeGreaterThanOrEqual(PREMULTIPLIED_BLEND_CALLSITE_MIN)
    expectScriptExcludesAll([BROKEN_STRAIGHT_BLEND_CALL])
  })

  it('scales RGB and alpha synchronously in fragment shader and clips masks via offscreen soft-alpha FBO', () => {
    expectScriptContainsAll(REQUIRED_MASK_FBO_TOKENS)
    expectScriptExcludesAll(REMOVED_STENCIL_TOKENS)

    const maskFboFnStart = LIVE2D_WEBGL_RENDERER_SCRIPT.indexOf(ENSURE_MASK_FBO_FN_HEADER)
    const maskFboActiveTex0 = LIVE2D_WEBGL_RENDERER_SCRIPT.indexOf(
      ACTIVE_TEXTURE_0_CALL,
      maskFboFnStart,
    )
    expect(maskFboFnStart).toBeGreaterThan(-1)
    expect(maskFboActiveTex0).toBeGreaterThan(maskFboFnStart)
  })

  it('gates drawables on CUBISM_DYNAMIC_FLAG_VISIBLE and double-sided culling without touching disk files', () => {
    expectScriptContainsAll(REQUIRED_DRAWABLE_GATE_TOKENS)
    expectScriptExcludesAll(FORBIDDEN_FS_TOKENS)
  })
})
