import fs from 'node:fs/promises'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { startWorkerBootstrap, type WorkerRuntimeHandle } from '@elysia-ai/cli'
import { LogLevel, RootChildGroup } from '@elysia-ai/kernel'
import {
  createLiveStudioServiceClass,
  type LiveStudioService,
  OverlayViewKind,
} from '@elysia-ai/plugin-live-studio'
import { createLive2dPlugin, type Live2dService } from '@elysia-ai/plugin-live2d'
import { createTempWorkspace, type TempWorkspace } from '@elysia-ai/test-utils'
import { expect, type Page, test } from '@playwright/test'

const CONFIG_FILENAME = 'elysia.config.json'
const LOOPBACK_HOST = '127.0.0.1'
const DEFAULT_CONFIG_PORT = 5140
const EPHEMERAL_PORT = 0
const ZERO_GRACE_MS = 0
const JSON_INDENT_SPACES = 2
const E2E_ADMIN_TOKEN = 'elysia-vtuber-pw-overlay-token-2026'
const INITIAL_SQLITE_URL = 'file:./data/e2e-vtuber.db'
const E2E_MOCK_MODEL_ID = 'e2e/mock-vtuber-model'
const TEXTURE_ATLAS_SIZE = 64
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const SILENT_LOG_DESTINATION = {
  write(): void {},
}

interface ManagedServer {
  readonly baseUrl: string
  readonly runtime: WorkerRuntimeHandle
  readonly workspace: TempWorkspace
  stop(): Promise<void>
}

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i] ?? 0
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(computeCrc32(crcInput), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

/** Build a genuine 64x64 RGBA PNG texture atlas with distinct color quadrants for WebGL2 verification. */
function buildStructuredAtlasPng(size = TEXTURE_ATLAS_SIZE): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // 8-bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rowStride = 1 + size * 4
  const raw = Buffer.alloc(rowStride * size)
  const half = Math.floor(size / 2)
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * rowStride
    raw[rowStart] = 0 // Filter type None
    for (let x = 0; x < size; x += 1) {
      const px = rowStart + 1 + x * 4
      const isRight = x >= half
      const isBottom = y >= half
      raw[px] = isRight ? 64 : 244
      raw[px + 1] = isBottom ? 210 : 114
      raw[px + 2] = isRight && isBottom ? 248 : 182
      raw[px + 3] = 255
    }
  }

  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(raw)),
    makePngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** Write a complete multi-asset Live2D Cubism v3 model bundle (moc3 + 64x64 atlas + physics + expressions + motions + cdi3). */
async function writeStructuredLive2dModelFixture(modelDir: string): Promise<void> {
  await fs.mkdir(path.join(modelDir, 'textures'), { recursive: true })
  await fs.mkdir(path.join(modelDir, 'expressions'), { recursive: true })
  await fs.mkdir(path.join(modelDir, 'motions'), { recursive: true })

  // Valid MOC3 magic header + padded binary payload
  const mocBytes = Buffer.alloc(128, 0)
  mocBytes.write('MOC3', 0, 'ascii')
  mocBytes.writeUInt32LE(4, 4)
  await fs.writeFile(path.join(modelDir, 'demo.moc3'), mocBytes)
  await fs.writeFile(path.join(modelDir, 'textures', 'atlas_00.png'), buildStructuredAtlasPng())
  await fs.writeFile(
    path.join(modelDir, 'demo.physics3.json'),
    JSON.stringify({
      Version: 3,
      Meta: { PhysicsSettingCount: 1, TotalInputCount: 1, TotalOutputCount: 1, VertexCount: 2 },
      PhysicsSettings: [],
    }),
  )
  await fs.writeFile(
    path.join(modelDir, 'expressions', 'happy.exp3.json'),
    JSON.stringify({
      Type: 'Live2D Expression',
      Parameters: [{ Id: 'ParamMouthForm', Value: 1.0, Blend: 'Add' }],
    }),
  )
  await fs.writeFile(
    path.join(modelDir, 'expressions', 'surprised.exp3.json'),
    JSON.stringify({
      Type: 'Live2D Expression',
      Parameters: [{ Id: 'ParamEyeLOpen', Value: 1.2, Blend: 'Multiply' }],
    }),
  )
  await fs.writeFile(
    path.join(modelDir, 'motions', 'idle.motion3.json'),
    JSON.stringify({
      Version: 3,
      Meta: {
        Duration: 2.0,
        Fps: 30.0,
        Loop: true,
        CurveCount: 1,
        TotalSegmentCount: 1,
        TotalPointCount: 2,
      },
      Curves: [{ Target: 'Parameter', Id: 'ParamBreath', Segments: [0, 0, 0, 2.0, 1.0] }],
    }),
  )
  await fs.writeFile(
    path.join(modelDir, 'demo.cdi3.json'),
    JSON.stringify({
      Version: 3,
      Parameters: [
        { Id: 'ParamMouthOpenY', Name: 'Mouth Open' },
        { Id: 'ParamBreath', Name: 'Breath' },
      ],
    }),
  )
  await fs.writeFile(
    path.join(modelDir, 'demo.model3.json'),
    JSON.stringify({
      Version: 3,
      FileReferences: {
        Moc: 'demo.moc3',
        Textures: ['textures/atlas_00.png'],
        Physics: 'demo.physics3.json',
        DisplayInfo: 'demo.cdi3.json',
        Expressions: [
          { Name: 'happy', File: 'expressions/happy.exp3.json' },
          { Name: 'surprised', File: 'expressions/surprised.exp3.json' },
        ],
        Motions: {
          Idle: [{ File: 'motions/idle.motion3.json' }],
        },
      },
    }),
  )
}

function buildConfigJson(): string {
  const doc = {
    schemaVersion: 1,
    runtime: {
      prefixes: ['/'],
      nicknames: ['Elysia'],
      defaultLocale: 'zh-CN',
      strictSecrets: false,
      log: { level: 'info', file: { enabled: false } },
    },
    database: { dialect: 'sqlite', url: INITIAL_SQLITE_URL },
    webui: {
      enabled: true,
      host: LOOPBACK_HOST,
      port: DEFAULT_CONFIG_PORT,
      auth: { mode: 'both', adminToken: E2E_ADMIN_TOKEN },
    },
    agent: { defaultModel: E2E_MOCK_MODEL_ID },
    entries: [],
  }
  return `${JSON.stringify(doc, null, JSON_INDENT_SPACES)}\n`
}

async function startLiveServer(): Promise<ManagedServer> {
  const workspace = await createTempWorkspace({
    prefix: 'elysia-pw-vtuber-',
    files: { [CONFIG_FILENAME]: buildConfigJson() },
  })
  const runtime = await startWorkerBootstrap({
    configPath: workspace.resolvePath(CONFIG_FILENAME),
    webuiPort: EPHEMERAL_PORT,
    isWebuiEnabled: true,
    isSafeMode: false,
    auditGraceMs: ZERO_GRACE_MS,
    logLevel: LogLevel.INFO,
    logDestination: SILENT_LOG_DESTINATION,
  })
  const baseUrl = runtime.webui?.baseUrl
  if (!baseUrl) {
    await runtime.shutdown()
    await workspace.cleanup()
    throw new Error('Expected live WebuiServiceImpl baseUrl')
  }
  return {
    baseUrl,
    runtime,
    workspace,
    async stop(): Promise<void> {
      try {
        if (!runtime.kernel.isShuttingDown()) {
          await runtime.shutdown()
        }
      } finally {
        await workspace.cleanup()
      }
    },
  }
}

interface WebglPixelProbeSummary {
  readonly visibleCount: number
  readonly distinctRgbCount: number
}

/**
 * Sample a 5-point center + four-quadrant grid on `#live2d-canvas` via WebGL `readPixels`
 * to verify non-empty alpha rendering and multi-color pixel fidelity.
 */
async function assertLive2dWebglRenderedPixels(
  page: Page,
  options: { readonly minVisiblePoints: number; readonly minDistinctRgbColors: number },
): Promise<void> {
  await expect
    .poll(
      async (): Promise<WebglPixelProbeSummary> =>
        page
          .evaluate(() => {
            interface BrowserCanvasLike {
              readonly width: number
              readonly height: number
              getContext(kind: string): {
                readonly RGBA: number
                readonly UNSIGNED_BYTE: number
                readPixels(
                  x: number,
                  y: number,
                  w: number,
                  h: number,
                  format: number,
                  type: number,
                  pixels: Uint8Array,
                ): void
              } | null
            }
            const doc = (
              globalThis as unknown as {
                readonly document?: { getElementById(id: string): BrowserCanvasLike | null }
              }
            ).document
            const el = doc?.getElementById('live2d-canvas') ?? null
            if (!el || el.width === 0 || el.height === 0) {
              return { visibleCount: 0, distinctRgbCount: 0 }
            }
            const gl = el.getContext('webgl2') ?? el.getContext('webgl')
            if (!gl) {
              return { visibleCount: 0, distinctRgbCount: 0 }
            }
            const samplePoints = [
              [Math.floor(el.width * 0.5), Math.floor(el.height * 0.5)],
              [Math.floor(el.width * 0.44), Math.floor(el.height * 0.44)],
              [Math.floor(el.width * 0.56), Math.floor(el.height * 0.44)],
              [Math.floor(el.width * 0.44), Math.floor(el.height * 0.56)],
              [Math.floor(el.width * 0.56), Math.floor(el.height * 0.56)],
            ] as const
            let visibleCount = 0
            const rgbBuckets = new Set<string>()
            const px = new Uint8Array(4)
            for (const [sx, sy] of samplePoints) {
              gl.readPixels(sx, sy, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px)
              const r = px[0] ?? 0
              const g = px[1] ?? 0
              const b = px[2] ?? 0
              const a = px[3] ?? 0
              if (a > 0) {
                visibleCount += 1
                // Quantize to 16-unit buckets to stay resilient against minor GPU filtering differences.
                rgbBuckets.add(`${r >> 4},${g >> 4},${b >> 4}`)
              }
            }
            return { visibleCount, distinctRgbCount: rgbBuckets.size }
          })
          .then((summary) => ({
            ...summary,
            ok:
              summary.visibleCount >= options.minVisiblePoints &&
              summary.distinctRgbCount >= options.minDistinctRgbColors,
          })),
      { timeout: 5_000 },
    )
    .toMatchObject({ ok: true })
}

test.describe('Elysia-Vtuber OBS Live2D WebGL2 Overlay Playwright E2E', () => {
  let server: ManagedServer | null = null

  test.afterEach(async () => {
    if (server !== null) {
      await server.stop()
      server = null
    }
  })

  test('E2E-06: renders structured multi-asset Live2D v3 WebGL2 canvas, switches expressions/motions, and streams live lip-sync and subtitles over WS', async ({
    page,
  }) => {
    server = await startLiveServer()
    const kernel = server.runtime.kernel
    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({ rootDir: server.workspace.rootDir }),
      { standaloneEnabled: false, token: 'e2e-live2d-internal-token' },
    )
    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLiveStudioServiceClass({ danmakuPacingMs: 0 }),
    )

    const live2d = kernel.root.get('live2d', true) as Live2dService
    const liveStudio = kernel.root.get('liveStudio', true) as LiveStudioService
    const issued = await liveStudio.issueOverlayToken({
      label: 'E2E OBS Live2D Overlay',
      views: [OverlayViewKind.LIVE2D],
    })

    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    await page.goto(
      `${server.baseUrl}/overlay/live2d?token=${encodeURIComponent(issued.rawToken)}`,
      { waitUntil: 'domcontentloaded' },
    )

    const canvas = page.locator('#live2d-canvas')
    await expect(canvas).toBeVisible()
    const box = await canvas.boundingBox()
    expect(box?.width ?? 0).toBeGreaterThan(0)
    expect(box?.height ?? 0).toBeGreaterThan(0)
    await expect(page.locator('#backend-badge')).toHaveText('webgl-preview')

    await expect
      .poll(() => liveStudio.getRuntimeStats().connectedOverlays, { timeout: 5_000 })
      .toBeGreaterThanOrEqual(1)

    const modelDir = path.join(server.workspace.rootDir, 'data', 'models', 'demo')
    await writeStructuredLive2dModelFixture(modelDir)
    const demoLoadOutcome = await live2d.loadModel('demo/demo.model3.json')
    expect(demoLoadOutcome.ok).toBe(true)

    const loadedState = live2d.getWebglState()
    expect(loadedState.model.loaded).toBe(true)
    expect(loadedState.model.expressions).toEqual(['happy', 'surprised'])
    expect(loadedState.model.motions.some((motion) => motion.startsWith('Idle'))).toBe(true)
    expect(loadedState.assets?.textureRelPaths).toEqual(['demo/textures/atlas_00.png'])

    // Sample 5 WebGL2 points across all four quadrants to confirm textured multi-color draw (R3-N8).
    await assertLive2dWebglRenderedPixels(page, {
      minVisiblePoints: 5,
      minDistinctRgbColors: 4,
    })

    // Verify expression switching, motion playback, lip-sync, and moderated subtitle push.
    await live2d.setExpression('happy')
    await live2d.playMotion('Idle/0', { group: 'Idle', index: 0 })
    expect(live2d.getWebglState().model.currentExpression).toBe('happy')
    expect(live2d.getWebglState().activeMotion).toBe('Idle/0')

    live2d.sendLipSync(0.85)
    await live2d.showDisplay({ text: 'Live2D WebGL 实时联调成功！', durationMs: 10_000 })

    await expect(page.locator('#mouth-value')).toHaveText('85%')
    await expect(page.locator('#subtitle')).toHaveText('Live2D WebGL 实时联调成功！')
    expect(pageErrors).toEqual([])
  })

  test('E2E-06b (opt-in): verifies full webgl-cubism backend when user supplies ELYSIA_CUBISM_CORE_PATH and ELYSIA_LIVE2D_MODEL_DIR', async ({
    page,
  }) => {
    const cubismCorePath = process.env.ELYSIA_CUBISM_CORE_PATH
    const realModelDir = process.env.ELYSIA_LIVE2D_MODEL_DIR
    test.skip(
      !cubismCorePath || !realModelDir,
      'Proprietary Live2D Cubism Core SDK is opt-in; set ELYSIA_CUBISM_CORE_PATH and ELYSIA_LIVE2D_MODEL_DIR to run full Cubism E2E',
    )

    server = await startLiveServer()
    const sdkDir = path.join(server.workspace.rootDir, 'data', 'live2d_sdk')
    await fs.mkdir(sdkDir, { recursive: true })
    await fs.copyFile(cubismCorePath as string, path.join(sdkDir, 'live2dcubismcore.min.js'))
    const modelsDest = path.join(server.workspace.rootDir, 'data', 'models', 'real')
    await fs.cp(realModelDir as string, modelsDest, { recursive: true })

    const entries = await fs.readdir(modelsDest)
    const modelJson = entries.find((name) => name.endsWith('.model3.json'))
    expect(modelJson).toBeDefined()

    const kernel = server.runtime.kernel
    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({ rootDir: server.workspace.rootDir }),
      { standaloneEnabled: false, token: 'e2e-live2d-cubism-token' },
    )
    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLiveStudioServiceClass({ danmakuPacingMs: 0 }),
    )
    const live2d = kernel.root.get('live2d', true) as Live2dService
    const liveStudio = kernel.root.get('liveStudio', true) as LiveStudioService
    const cubismLoadOutcome = await live2d.loadModel(`real/${modelJson as string}`)
    expect(cubismLoadOutcome.ok).toBe(true)
    const issued = await liveStudio.issueOverlayToken({
      label: 'E2E Cubism Live2D Overlay',
      views: [OverlayViewKind.LIVE2D],
    })
    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    await page.goto(
      `${server.baseUrl}/overlay/live2d?token=${encodeURIComponent(issued.rawToken)}`,
      { waitUntil: 'domcontentloaded' },
    )
    await expect(page.locator('#backend-badge')).toHaveText('webgl-cubism', { timeout: 10_000 })
    await assertLive2dWebglRenderedPixels(page, {
      minVisiblePoints: 3,
      minDistinctRgbColors: 2,
    })

    const state = live2d.getWebglState()
    const firstExpression = state.model.expressions[0]
    if (firstExpression !== undefined) {
      await live2d.setExpression(firstExpression)
      expect(live2d.getWebglState().model.currentExpression).toBe(firstExpression)
    }
    const firstMotion = state.model.motions[0]
    if (firstMotion !== undefined) {
      const [group, rawIndex] = firstMotion.split('/')
      await live2d.playMotion(firstMotion, {
        group: group ?? 'Idle',
        index: Number.parseInt(rawIndex ?? '0', 10) || 0,
      })
      expect(live2d.getWebglState().activeMotion).toBe(firstMotion)
    }

    live2d.sendLipSync(0.85)
    await live2d.showDisplay({ text: 'Live2D Cubism 完整档实测通过！', durationMs: 10_000 })
    await expect(page.locator('#mouth-value')).toHaveText('85%')
    await expect(page.locator('#subtitle')).toHaveText('Live2D Cubism 完整档实测通过！')
    expect(pageErrors).toEqual([])
  })
})
