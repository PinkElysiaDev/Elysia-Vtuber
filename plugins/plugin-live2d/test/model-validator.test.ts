import { mkdir, mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Live2dErrorCode,
  MAX_EXPRESSION_COUNT,
  MAX_MOC3_BYTES,
  MAX_MODEL3_JSON_BYTES,
  MAX_MOTION_COUNT,
  MAX_SCAN_DEPTH,
  MAX_TEXTURE_COUNT,
  MAX_TEXTURE_EDGE_PX,
  MAX_TEXTURE_FILE_BYTES,
  MAX_TOTAL_TEXTURE_PIXELS,
  ModelValidationDiagnosticCode,
  ModelValidationErrorKind,
  parseImageHeaderBytes,
  scanModelsDirectory,
  validateExtraModelAsset,
  validateModelPackage,
  validateStageBackgroundImage,
} from '../src/index.ts'

const PNG_SIGNATURE_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const PNG_IHDR_BYTES = 29
const PNG_IHDR_LENGTH = 13
const PNG_OFFSET_IHDR_LEN = 8
const PNG_OFFSET_IHDR_TAG = 12
const PNG_OFFSET_WIDTH = 16
const PNG_OFFSET_HEIGHT = 20
const PNG_OFFSET_DEPTH = 24
const PNG_OFFSET_COLOR = 25
const PNG_BIT_DEPTH = 8
const PNG_COLOR_RGBA = 6

const VALID_PNG_EDGE = 512
const OVERSIZED_EDGE_PX = MAX_TEXTURE_EDGE_PX + 808
const PIXEL_BOMB_EDGE_PX = 6_000
const JPEG_VALID_WIDTH = 640
const JPEG_VALID_HEIGHT = 480
const JPEG_MARKER_PREFIX = 0xff
const JPEG_SOI_MARKER = 0xd8
const JPEG_EOI_MARKER = 0xd9
const JPEG_SOF0_MARKER = 0xc0
const JPEG_MARKER_HEADER_BYTES = 2
const JPEG_SOF0_LENGTH = 11
const JPEG_OFFSET_SEG_LEN = 2
const JPEG_OFFSET_PRECISION = 4
const JPEG_OFFSET_HEIGHT = 5
const JPEG_OFFSET_WIDTH = 7
const JPEG_OFFSET_COMPONENTS = 9
const JPEG_PRECISION_BITS = 8
const JPEG_COMPONENT_COUNT = 1
const MODEL3_VERSION = 3

const FORGED_JPEG_GARBAGE = Buffer.from([
  0xff, 0xd8, 0x47, 0x41, 0x52, 0x42, 0x41, 0x47, 0x45, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x00,
  0x01, 0x00, 0x03, 0x01, 0x11, 0x00, 0xff, 0xd9,
])

const OVERSIZED_TOTAL_TEX_LIMIT_BYTES = 400
const PADDED_TEX_BYTES = 250
const EXTRA_EXPRESSION_OVERFLOW = MAX_EXPRESSION_COUNT + 1
const EXTRA_MOTION_OVERFLOW = MAX_MOTION_COUNT + 1
const EXTRA_TEXTURE_OVERFLOW = MAX_TEXTURE_COUNT + 1
const DEEP_SCAN_LEVELS = MAX_SCAN_DEPTH + 2

interface FixtureDirs {
  readonly tempRoot: string
  readonly modelsDir: string
  readonly bgDir: string
  readonly outsideDir: string
  readonly haruDir: string
}

const activeTempRoots: string[] = []

function buildMinimalPng(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(PNG_IHDR_BYTES)
  Buffer.from(PNG_SIGNATURE_BYTES).copy(buffer, 0)
  buffer.writeUInt32BE(PNG_IHDR_LENGTH, PNG_OFFSET_IHDR_LEN)
  buffer.write('IHDR', PNG_OFFSET_IHDR_TAG, 'ascii')
  buffer.writeUInt32BE(width, PNG_OFFSET_WIDTH)
  buffer.writeUInt32BE(height, PNG_OFFSET_HEIGHT)
  buffer[PNG_OFFSET_DEPTH] = PNG_BIT_DEPTH
  buffer[PNG_OFFSET_COLOR] = PNG_COLOR_RGBA
  return buffer
}

function buildMinimalJpeg(width: number, height: number): Buffer {
  const sof = Buffer.alloc(JPEG_MARKER_HEADER_BYTES + JPEG_SOF0_LENGTH)
  sof[0] = JPEG_MARKER_PREFIX
  sof[1] = JPEG_SOF0_MARKER
  sof.writeUInt16BE(JPEG_SOF0_LENGTH, JPEG_OFFSET_SEG_LEN)
  sof[JPEG_OFFSET_PRECISION] = JPEG_PRECISION_BITS
  sof.writeUInt16BE(height, JPEG_OFFSET_HEIGHT)
  sof.writeUInt16BE(width, JPEG_OFFSET_WIDTH)
  sof[JPEG_OFFSET_COMPONENTS] = JPEG_COMPONENT_COUNT
  return Buffer.concat([
    Buffer.from([JPEG_MARKER_PREFIX, JPEG_SOI_MARKER]),
    sof,
    Buffer.from([JPEG_MARKER_PREFIX, JPEG_EOI_MARKER]),
  ])
}

async function writeTruncatedFile(
  filePath: string,
  prefix: Buffer,
  totalSize: number,
): Promise<void> {
  const fileHandle = await open(filePath, 'w')
  try {
    await fileHandle.write(prefix, 0, prefix.byteLength, 0)
    await fileHandle.truncate(totalSize)
  } finally {
    await fileHandle.close()
  }
}

async function writeManifest(
  dirPath: string,
  fileName: string,
  payload: Readonly<Record<string, unknown>>,
): Promise<void> {
  await writeFile(path.join(dirPath, fileName), JSON.stringify(payload), 'utf8')
}

async function createFixtureWorkspace(): Promise<FixtureDirs> {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'elysia-live2d-validator-'))
  activeTempRoots.push(tempRoot)

  const modelsDir = path.join(tempRoot, 'models')
  const bgDir = path.join(tempRoot, 'live2d_bg')
  const outsideDir = path.join(tempRoot, 'outside-secret')
  const haruDir = path.join(modelsDir, 'haru')

  await mkdir(path.join(haruDir, 'textures'), { recursive: true })
  await mkdir(path.join(haruDir, 'expressions'), { recursive: true })
  await mkdir(path.join(haruDir, 'motions'), { recursive: true })
  await mkdir(bgDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })

  const validPng = buildMinimalPng(VALID_PNG_EDGE, VALID_PNG_EDGE)
  const validJpeg = buildMinimalJpeg(JPEG_VALID_WIDTH, JPEG_VALID_HEIGHT)

  await Promise.all([
    writeFile(path.join(haruDir, 'haru.moc3'), 'MOC3_VALID_STUB'),
    writeFile(path.join(haruDir, 'textures', 'body.png'), validPng),
    writeFile(path.join(haruDir, 'textures', 'hair.jpg'), validJpeg),
    writeFile(path.join(haruDir, 'expressions', 'happy.exp3.json'), '{"Type":"Live2D Expression"}'),
    writeFile(path.join(haruDir, 'expressions', 'broken.exp3.json'), '{not-valid-json'),
    writeFile(path.join(haruDir, 'motions', 'wave.motion3.json'), '{"Version":3}'),
    writeFile(path.join(haruDir, 'haru.physics3.json'), '{"Version":3}'),
    writeFile(path.join(haruDir, 'haru.pose3.json'), '{"Type":"Live2D Pose"}'),
    writeFile(path.join(bgDir, 'stage.png'), validPng),
    writeFile(path.join(outsideDir, 'secret.png'), validPng),
    writeFile(path.join(outsideDir, 'evil.moc3'), 'MOC3_OUTSIDE'),
    writeManifest(outsideDir, 'evil.model3.json', {
      Version: MODEL3_VERSION,
      FileReferences: { Moc: 'evil.moc3', Textures: ['secret.png'] },
    }),
  ])

  const linkKind = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(outsideDir, path.join(modelsDir, 'escape-link'), linkKind)
  await symlink(outsideDir, path.join(haruDir, 'tex-escape'), linkKind)
  await symlink(
    path.join(outsideDir, 'nonexistent-target-dir'),
    path.join(haruDir, 'dangling-escape'),
    linkKind,
  )

  return { tempRoot, modelsDir, bgDir, outsideDir, haruDir }
}

afterEach(async () => {
  while (activeTempRoots.length > 0) {
    const dirPath = activeTempRoots.pop()
    if (dirPath !== undefined) {
      await rm(dirPath, { recursive: true, force: true })
    }
  }
})

describe('model-validator: valid packages & two-tier diagnostics', () => {
  it('validates a complete model package with PNG + JPEG textures, expressions, motions, physics, and pose', async () => {
    const fixture = await createFixtureWorkspace()
    await writeManifest(fixture.haruDir, 'haru.model3.json', {
      Version: 3,
      FileReferences: {
        Moc: 'haru.moc3',
        Textures: ['textures/body.png', 'textures/hair.jpg'],
        Expressions: [{ Name: 'happy', File: 'expressions/happy.exp3.json' }],
        Motions: { Tap: [{ Name: 'wave', File: 'motions/wave.motion3.json' }] },
        Physics: 'haru.physics3.json',
        Pose: 'haru.pose3.json',
      },
      HitAreas: [{ Id: 'HitAreaHead', Name: 'Head' }],
    })

    const outcome = await validateModelPackage(fixture.modelsDir, 'haru/haru.model3.json')
    expect(outcome.isOk).toBe(true)
    if (!outcome.isOk) return

    expect(outcome.severity).toBe('ok')
    expect(outcome.diagnostics).toHaveLength(0)
    expect(outcome.package.relativeModelPath).toBe('haru/haru.model3.json')
    expect(outcome.package.textures).toHaveLength(2)
    expect(outcome.package.totalTexturePixels).toBe(
      VALID_PNG_EDGE * VALID_PNG_EDGE + JPEG_VALID_WIDTH * JPEG_VALID_HEIGHT,
    )
    expect(outcome.package.expressions.map((item) => item.name)).toEqual(['happy'])
    expect(outcome.package.motions.map((item) => item.name)).toEqual(['wave'])
    expect(outcome.package.physicsPath).not.toBeNull()
    expect(outcome.package.posePath).not.toBeNull()
  })

  it('degrades missing/malformed optional assets and HitAreas into tolerable warnings while still loading', async () => {
    const fixture = await createFixtureWorkspace()
    await writeManifest(fixture.haruDir, 'degraded.model3.json', {
      Version: 3,
      FileReferences: {
        Moc: 'haru.moc3',
        Textures: ['textures/body.png'],
        Expressions: [
          { Name: 'happy', File: 'expressions/happy.exp3.json' },
          { Name: 'absent', File: 'expressions/missing.exp3.json' },
          { Name: 'broken', File: 'expressions/broken.exp3.json' },
        ],
        Motions: {
          Tap: [
            { Name: 'wave', File: 'motions/wave.motion3.json' },
            { File: 'motions/missing.json' },
          ],
        },
        Physics: 'missing.physics3.json',
      },
      HitAreas: [{ Id: '', Name: 'InvalidHitArea' }],
    })

    const outcome = await validateModelPackage(fixture.modelsDir, 'haru/degraded.model3.json')
    expect(outcome.isOk).toBe(true)
    if (!outcome.isOk) return

    expect(outcome.severity).toBe('warning')
    expect(outcome.package.expressions.map((item) => item.name)).toEqual(['happy'])
    expect(outcome.package.motions.map((item) => item.name)).toEqual(['wave'])
    const codes = outcome.diagnostics.map((item) => item.code)
    expect(codes).toContain(ModelValidationDiagnosticCode.MISSING_OPTIONAL_ASSET)
    expect(codes).toContain(ModelValidationDiagnosticCode.MALFORMED_OPTIONAL_JSON)
    expect(codes).toContain(ModelValidationDiagnosticCode.MALFORMED_HIT_AREAS)
  })

  it('fatally rejects forged PNG/JPEG texture headers and malformed manifest JSON', async () => {
    const fixture = await createFixtureWorkspace()
    await writeFile(path.join(fixture.haruDir, 'textures', 'forged.png'), 'NOT_A_PNG_HEADER')
    await writeFile(path.join(fixture.haruDir, 'textures', 'forged.jpg'), FORGED_JPEG_GARBAGE)
    await writeManifest(fixture.haruDir, 'forged_png.model3.json', {
      FileReferences: { Moc: 'haru.moc3', Textures: ['textures/forged.png'] },
    })
    await writeManifest(fixture.haruDir, 'forged_jpg.model3.json', {
      FileReferences: { Moc: 'haru.moc3', Textures: ['textures/forged.jpg'] },
    })
    await writeFile(path.join(fixture.haruDir, 'broken.model3.json'), '{invalid-json')

    const forgedPng = await validateModelPackage(fixture.modelsDir, 'haru/forged_png.model3.json')
    const forgedJpg = await validateModelPackage(fixture.modelsDir, 'haru/forged_jpg.model3.json')
    const brokenManifest = await validateModelPackage(fixture.modelsDir, 'haru/broken.model3.json')

    expect(forgedPng.isOk).toBe(false)
    expect(forgedJpg.isOk).toBe(false)
    expect(brokenManifest.isOk).toBe(false)
    if (!forgedPng.isOk) expect(forgedPng.errorKind).toBe(ModelValidationErrorKind.INVALID_MODEL)
    if (!forgedJpg.isOk) expect(forgedJpg.errorKind).toBe(ModelValidationErrorKind.INVALID_MODEL)
    if (!brokenManifest.isOk) {
      expect(brokenManifest.errorKind).toBe(ModelValidationErrorKind.INVALID_MODEL)
    }

    const headerCheck = parseImageHeaderBytes(FORGED_JPEG_GARBAGE)
    expect(headerCheck.isOk).toBe(false)
  })
})

describe('model-validator: path traversal, junction escapes & dangling symlinks', () => {
  it('blocks lexical traversal, absolute paths, drive prefixes, ADS colons, and null bytes', async () => {
    const fixture = await createFixtureWorkspace()
    const maliciousPaths = [
      '../outside-secret/evil.model3.json',
      '..\\outside-secret\\evil.model3.json',
      '/etc/passwd.model3.json',
      'C:\\Windows\\evil.model3.json',
      'haru/haru.model3.json:ads',
      'haru/evil\0.model3.json',
    ]

    for (const badPath of maliciousPaths) {
      const outcome = await validateModelPackage(fixture.modelsDir, badPath)
      expect(outcome.isOk).toBe(false)
      if (!outcome.isOk) {
        expect(outcome.errorKind).toBe(ModelValidationErrorKind.PATH_ESCAPE)
        expect(outcome.errorCode).toBe(Live2dErrorCode.PATH_ESCAPE)
      }
    }
  })

  it('blocks escaping junctions/symlinks across manifest, textures, optional assets, and dangling links', async () => {
    const fixture = await createFixtureWorkspace()
    await writeManifest(fixture.haruDir, 'junction_tex.model3.json', {
      FileReferences: { Moc: 'haru.moc3', Textures: ['tex-escape/secret.png'] },
    })
    await writeManifest(fixture.haruDir, 'junction_opt_expr.model3.json', {
      FileReferences: {
        Moc: 'haru.moc3',
        Textures: ['textures/body.png'],
        Expressions: [{ Name: 'probe', File: 'tex-escape/nonexistent.exp3.json' }],
      },
    })
    await writeManifest(fixture.haruDir, 'dangling_junction.model3.json', {
      FileReferences: {
        Moc: 'haru.moc3',
        Textures: ['textures/body.png'],
        Expressions: [{ Name: 'oracle', File: 'dangling-escape/nope.exp3.json' }],
      },
    })

    const manifestEscape = await validateModelPackage(
      fixture.modelsDir,
      'escape-link/evil.model3.json',
    )
    const texEscape = await validateModelPackage(fixture.modelsDir, 'haru/junction_tex.model3.json')
    const optEscape = await validateModelPackage(
      fixture.modelsDir,
      'haru/junction_opt_expr.model3.json',
    )
    const danglingEscape = await validateModelPackage(
      fixture.modelsDir,
      'haru/dangling_junction.model3.json',
    )

    for (const outcome of [manifestEscape, texEscape, optEscape, danglingEscape]) {
      expect(outcome.isOk).toBe(false)
      if (!outcome.isOk) {
        expect(outcome.severity).toBe('fatal')
        expect(outcome.errorKind).toBe(ModelValidationErrorKind.PATH_ESCAPE)
      }
    }
  })

  it('confines extra assets, stage backgrounds, and directory scanning within allowed roots', async () => {
    const fixture = await createFixtureWorkspace()
    await writeManifest(fixture.haruDir, 'haru.model3.json', {
      FileReferences: { Moc: 'haru.moc3', Textures: ['textures/body.png'] },
    })

    let deepDir = fixture.modelsDir
    for (let depth = 0; depth < DEEP_SCAN_LEVELS; depth += 1) {
      deepDir = path.join(deepDir, `lvl${String(depth)}`)
    }
    await mkdir(deepDir, { recursive: true })
    await writeManifest(deepDir, 'too-deep.model3.json', {
      FileReferences: { Moc: 'haru.moc3', Textures: ['textures/body.png'] },
    })

    const discovered = await scanModelsDirectory(fixture.modelsDir)
    expect(discovered).toContain('haru/haru.model3.json')
    expect(discovered.some((entry) => entry.includes('evil.model3.json'))).toBe(false)
    expect(discovered.some((entry) => entry.includes('too-deep.model3.json'))).toBe(false)

    const badExtra = await validateExtraModelAsset(
      fixture.haruDir,
      '../outside-secret/evil.model3.json',
    )
    expect(badExtra.isOk).toBe(false)
    if (!badExtra.isOk) expect(badExtra.errorKind).toBe(ModelValidationErrorKind.PATH_ESCAPE)

    const okBg = await validateStageBackgroundImage(fixture.bgDir, 'stage.png')
    expect(okBg.isOk).toBe(true)

    const badBg = await validateStageBackgroundImage(fixture.bgDir, '../outside-secret/secret.png')
    expect(badBg.isOk).toBe(false)
    if (!badBg.isOk) expect(badBg.errorKind).toBe(ModelValidationErrorKind.PATH_ESCAPE)
  })
})

describe('model-validator: hard resource limits', () => {
  it('rejects oversized model3.json (> 1 MiB), .moc3 (> 128 MiB), single texture (> 64 MiB), and total texture bytes', async () => {
    const fixture = await createFixtureWorkspace()
    const validPng = buildMinimalPng(VALID_PNG_EDGE, VALID_PNG_EDGE)

    await writeTruncatedFile(
      path.join(fixture.haruDir, 'oversized.model3.json'),
      Buffer.from('{"Version":3}'),
      MAX_MODEL3_JSON_BYTES + 1,
    )
    const bigManifest = await validateModelPackage(fixture.modelsDir, 'haru/oversized.model3.json')
    expect(bigManifest.isOk).toBe(false)
    if (!bigManifest.isOk)
      expect(bigManifest.errorKind).toBe(ModelValidationErrorKind.RESOURCE_LIMIT)

    await writeTruncatedFile(
      path.join(fixture.haruDir, 'huge.moc3'),
      Buffer.from('MOC3'),
      MAX_MOC3_BYTES + 1,
    )
    await writeManifest(fixture.haruDir, 'huge_moc.model3.json', {
      FileReferences: { Moc: 'huge.moc3', Textures: ['textures/body.png'] },
    })
    const bigMoc = await validateModelPackage(fixture.modelsDir, 'haru/huge_moc.model3.json')
    expect(bigMoc.isOk).toBe(false)
    if (!bigMoc.isOk) expect(bigMoc.errorKind).toBe(ModelValidationErrorKind.RESOURCE_LIMIT)

    await writeTruncatedFile(
      path.join(fixture.haruDir, 'textures', 'huge_bytes.png'),
      validPng,
      MAX_TEXTURE_FILE_BYTES + 1,
    )
    await writeManifest(fixture.haruDir, 'huge_tex_bytes.model3.json', {
      FileReferences: { Moc: 'haru.moc3', Textures: ['textures/huge_bytes.png'] },
    })
    const bigTex = await validateModelPackage(fixture.modelsDir, 'haru/huge_tex_bytes.model3.json')
    expect(bigTex.isOk).toBe(false)
    if (!bigTex.isOk) expect(bigTex.errorKind).toBe(ModelValidationErrorKind.RESOURCE_LIMIT)

    await writeTruncatedFile(
      path.join(fixture.haruDir, 'textures', 'pad1.png'),
      validPng,
      PADDED_TEX_BYTES,
    )
    await writeTruncatedFile(
      path.join(fixture.haruDir, 'textures', 'pad2.png'),
      validPng,
      PADDED_TEX_BYTES,
    )
    await writeManifest(fixture.haruDir, 'total_tex_bytes.model3.json', {
      FileReferences: { Moc: 'haru.moc3', Textures: ['textures/pad1.png', 'textures/pad2.png'] },
    })
    const totalTexBytes = await validateModelPackage(
      fixture.modelsDir,
      'haru/total_tex_bytes.model3.json',
      { maxTotalTextureBytes: OVERSIZED_TOTAL_TEX_LIMIT_BYTES },
    )
    expect(totalTexBytes.isOk).toBe(false)
    if (!totalTexBytes.isOk) {
      expect(totalTexBytes.errorKind).toBe(ModelValidationErrorKind.RESOURCE_LIMIT)
    }
  })

  it('rejects > 16 textures, > 8192px edge, > 64M total pixels, > 128 expressions, and > 256 motions', async () => {
    const fixture = await createFixtureWorkspace()
    await writeFile(
      path.join(fixture.haruDir, 'textures', 'wide.png'),
      buildMinimalPng(OVERSIZED_EDGE_PX, VALID_PNG_EDGE),
    )
    await writeFile(
      path.join(fixture.haruDir, 'textures', 'px1.png'),
      buildMinimalPng(PIXEL_BOMB_EDGE_PX, PIXEL_BOMB_EDGE_PX),
    )
    await writeFile(
      path.join(fixture.haruDir, 'textures', 'px2.png'),
      buildMinimalPng(PIXEL_BOMB_EDGE_PX, PIXEL_BOMB_EDGE_PX),
    )

    const tooManyTextures = Array.from(
      { length: EXTRA_TEXTURE_OVERFLOW },
      () => 'textures/body.png',
    )
    const tooManyExpressions = Array.from({ length: EXTRA_EXPRESSION_OVERFLOW }, (_, idx) => ({
      Name: `e${String(idx)}`,
      File: 'expressions/happy.exp3.json',
    }))
    const tooManyMotions = Array.from({ length: EXTRA_MOTION_OVERFLOW }, (_, idx) => ({
      Name: `m${String(idx)}`,
      File: 'motions/wave.motion3.json',
    }))

    await writeManifest(fixture.haruDir, 'many_tex.model3.json', {
      FileReferences: { Moc: 'haru.moc3', Textures: tooManyTextures },
    })
    await writeManifest(fixture.haruDir, 'wide_tex.model3.json', {
      FileReferences: { Moc: 'haru.moc3', Textures: ['textures/wide.png'] },
    })
    await writeManifest(fixture.haruDir, 'pixel_bomb.model3.json', {
      FileReferences: { Moc: 'haru.moc3', Textures: ['textures/px1.png', 'textures/px2.png'] },
    })
    await writeManifest(fixture.haruDir, 'many_expr.model3.json', {
      FileReferences: {
        Moc: 'haru.moc3',
        Textures: ['textures/body.png'],
        Expressions: tooManyExpressions,
      },
    })
    await writeManifest(fixture.haruDir, 'many_motion.model3.json', {
      FileReferences: {
        Moc: 'haru.moc3',
        Textures: ['textures/body.png'],
        Motions: { Idle: tooManyMotions },
      },
    })

    const cases = [
      'haru/many_tex.model3.json',
      'haru/wide_tex.model3.json',
      'haru/pixel_bomb.model3.json',
      'haru/many_expr.model3.json',
      'haru/many_motion.model3.json',
    ]
    for (const relPath of cases) {
      const outcome = await validateModelPackage(fixture.modelsDir, relPath)
      expect(outcome.isOk).toBe(false)
      if (!outcome.isOk) {
        expect(outcome.errorKind).toBe(ModelValidationErrorKind.RESOURCE_LIMIT)
        expect(outcome.errorCode).toBe(Live2dErrorCode.RESOURCE_LIMIT)
      }
    }
    expect(PIXEL_BOMB_EDGE_PX * PIXEL_BOMB_EDGE_PX * 2).toBeGreaterThan(MAX_TOTAL_TEXTURE_PIXELS)
  })
})
