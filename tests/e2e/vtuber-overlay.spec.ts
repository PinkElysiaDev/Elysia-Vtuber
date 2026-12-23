import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { startWorkerBootstrap, type WorkerRuntimeHandle } from '@elysia-ai/cli'
import { LogLevel, RootChildGroup } from '@elysia-ai/kernel'
import {
  createLiveStudioServiceClass,
  type LiveStudioService,
  OverlayViewKind,
} from '@elysia-ai/plugin-live-studio'
import {
  CUBISM_CORE_JS_FILENAME,
  createLive2dPlugin,
  type Live2dPluginConfigInput,
  type Live2dService,
} from '@elysia-ai/plugin-live2d'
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
const CRC32_INIT = 0xffffffff
const CRC32_POLY = 0xedb88320
const BITS_PER_BYTE = 8
const PNG_UINT32_BYTES = 4
const PNG_IHDR_BYTES = 13
const PNG_BIT_DEPTH = 8
const PNG_COLOR_RGBA = 6
const PNG_RGBA_CHANNELS = 4
const PNG_ALPHA_OPAQUE = 255
const ATLAS_RED_LEFT = 244
const ATLAS_RED_RIGHT = 64
const ATLAS_GREEN_TOP = 114
const ATLAS_GREEN_BOTTOM = 210
const ATLAS_BLUE_DEFAULT = 182
const ATLAS_BLUE_BOTTOM_RIGHT = 248
const MOC3_HEADER_BYTES = 128
const MOC3_FORMAT_VERSION = 4
const MODEL3_VERSION = 3
const HTTP_STATUS_OK = 200
const PIXEL_POLL_TIMEOUT_MS = 5_000
const CUBISM_BADGE_TIMEOUT_MS = 10_000
const TEST_LIP_SYNC_VALUE = 0.85
const SUBTITLE_DURATION_MS = 10_000
const DELAYED_WASM_READY_MS = 40
const SLOW_TEXTURE_DELAY_MS = 1_300
const CUBISM_VERSION_5_1_0 = 0x05010000
const DEMO_MODEL_REL_PATH = 'demo/demo.model3.json'
const BACKEND_WEBGL_CUBISM = 'webgl-cubism'
const BACKEND_WEBGL_PREVIEW = 'webgl-preview'
const LIVE2D_CONSOLE_WARN_TAG = '[Elysia Live2D]'
const CLIENT_TELEMETRY_TYPE = 'client.telemetry'
const EXPECTED_FULL_VISIBLE_POINTS = 5
const EXPECTED_FULL_DISTINCT_COLORS = 4
const EXPECTED_REAL_MODEL_VISIBLE_POINTS = 3
const EXPECTED_REAL_MODEL_DISTINCT_COLORS = 2
const MOCK_CUBISM_MODEL_FACTORY_BODY = `return {
        canvasinfo: {
          CanvasWidth: 2,
          CanvasHeight: 2,
          PixelsPerUnit: 1,
          CanvasOriginX: 1,
          CanvasOriginY: 1,
        },
        parameters: {
          ids: ['ParamMouthOpenY', 'ParamBreath', 'ParamAngleZ'],
          values: new Float32Array([0, 0.5, 0]),
          defaultValues: new Float32Array([0, 0.5, 0]),
        },
        parts: {
          ids: [],
          opacities: new Float32Array(0),
        },
        drawables: {
          count: 1,
          renderOrders: [1],
          opacities: [1],
          textureIndices: [0],
          maskCounts: [0],
          masks: [[]],
          constantFlags: [0],
          vertexPositions: [new Float32Array([-0.8, -0.8, 0.8, -0.8, -0.8, 0.8, 0.8, 0.8])],
          vertexUvs: [new Float32Array([0, 0, 1, 0, 0, 1, 1, 1])],
          indices: [new Uint16Array([0, 1, 2, 2, 1, 3])],
        },
        update() {},
        release() {},
      };`
const DELAYED_WASM_CUBISM_CORE_SCRIPT = `(() => {
  const readyAt = performance.now() + ${String(DELAYED_WASM_READY_MS)};
  window.Live2DCubismCore = {
    Version: {
      csmGetVersion() {
        if (performance.now() < readyAt) {
          throw new TypeError("Cannot read properties of undefined (reading 'apply')");
        }
        return ${String(CUBISM_VERSION_5_1_0)};
      },
    },
    Moc: {
      fromArrayBuffer(buf) {
        if (performance.now() < readyAt) {
          throw new TypeError("Cannot read properties of undefined (reading 'apply')");
        }
        return buf && buf.byteLength >= 4 ? { mock: true, _release() {} } : null;
      },
    },
    Model: {
      fromMoc() {
        ${MOCK_CUBISM_MODEL_FACTORY_BODY}
      },
    },
  };
})();`
const MOCK_CUBISM_CORE_SCRIPT = `window.Live2DCubismCore = {
  Moc: {
    fromArrayBuffer(buf) {
      return buf && buf.byteLength >= 4 ? { mock: true } : null;
    },
  },
  Model: {
    fromMoc() {
      ${MOCK_CUBISM_MODEL_FACTORY_BODY}
    },
  },
};`
const SILENT_LOG_DESTINATION = {
  write(): void {},
}

interface ManagedServer {
  readonly baseUrl: string
  readonly runtime: WorkerRuntimeHandle
  readonly workspace: TempWorkspace
  stop(): Promise<void>
}

function computeCrc32(buffer: Buffer): number {
  let crc = CRC32_INIT
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i] ?? 0
    for (let bit = 0; bit < BITS_PER_BYTE; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ CRC32_POLY : crc >>> 1
    }
  }
  return (crc ^ CRC32_INIT) >>> 0
}

function buildPngChunk(chunkType: string, payload: Buffer): Buffer {
  const typeBuffer = Buffer.from(chunkType, 'ascii')
  const lengthBuffer = Buffer.alloc(PNG_UINT32_BYTES)
  lengthBuffer.writeUInt32BE(payload.length, 0)
  const crcInput = Buffer.concat([typeBuffer, payload])
  const crcBuffer = Buffer.alloc(PNG_UINT32_BYTES)
  crcBuffer.writeUInt32BE(computeCrc32(crcInput), 0)
  return Buffer.concat([lengthBuffer, typeBuffer, payload, crcBuffer])
}

/** Build a genuine 64x64 RGBA PNG texture atlas with distinct color quadrants for WebGL2 verification. */
function buildStructuredAtlasPng(size = TEXTURE_ATLAS_SIZE): Buffer {
  const ihdr = Buffer.alloc(PNG_IHDR_BYTES)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, PNG_UINT32_BYTES)
  ihdr[8] = PNG_BIT_DEPTH
  ihdr[9] = PNG_COLOR_RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rowStride = 1 + size * PNG_RGBA_CHANNELS
  const raw = Buffer.alloc(rowStride * size)
  const half = Math.floor(size / 2)
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * rowStride
    raw[rowStart] = 0 // Filter type None
    for (let x = 0; x < size; x += 1) {
      const pixelOffset = rowStart + 1 + x * PNG_RGBA_CHANNELS
      const isRight = x >= half
      const isBottom = y >= half
      raw[pixelOffset] = isRight ? ATLAS_RED_RIGHT : ATLAS_RED_LEFT
      raw[pixelOffset + 1] = isBottom ? ATLAS_GREEN_BOTTOM : ATLAS_GREEN_TOP
      raw[pixelOffset + 2] = isRight && isBottom ? ATLAS_BLUE_BOTTOM_RIGHT : ATLAS_BLUE_DEFAULT
      raw[pixelOffset + 3] = PNG_ALPHA_OPAQUE
    }
  }

  return Buffer.concat([
    PNG_SIGNATURE,
    buildPngChunk('IHDR', ihdr),
    buildPngChunk('IDAT', deflateSync(raw)),
    buildPngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** Write a complete multi-asset Live2D Cubism v3 model bundle (moc3 + 64x64 atlas + physics + expressions + motions + cdi3). */
async function writeStructuredLive2dModelFixture(modelDir: string): Promise<void> {
  await fs.mkdir(path.join(modelDir, 'textures'), { recursive: true })
  await fs.mkdir(path.join(modelDir, 'expressions'), { recursive: true })
  await fs.mkdir(path.join(modelDir, 'motions'), { recursive: true })

  const mocBytes = Buffer.alloc(MOC3_HEADER_BYTES, 0)
  mocBytes.write('MOC3', 0, 'ascii')
  mocBytes.writeUInt32LE(MOC3_FORMAT_VERSION, PNG_UINT32_BYTES)
  await fs.writeFile(path.join(modelDir, 'demo.moc3'), mocBytes)
  await fs.writeFile(path.join(modelDir, 'textures', 'atlas_00.png'), buildStructuredAtlasPng())
  await fs.writeFile(
    path.join(modelDir, 'demo.physics3.json'),
    JSON.stringify({
      Version: MODEL3_VERSION,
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
      Version: MODEL3_VERSION,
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
      Version: MODEL3_VERSION,
      Parameters: [
        { Id: 'ParamMouthOpenY', Name: 'Mouth Open' },
        { Id: 'ParamBreath', Name: 'Breath' },
      ],
    }),
  )
  await fs.writeFile(
    path.join(modelDir, 'demo.model3.json'),
    JSON.stringify({
      Version: MODEL3_VERSION,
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

function attachPageErrorCollector(page: Page): string[] {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  return pageErrors
}

async function mountVtuberOverlayServices(
  server: ManagedServer,
  live2dConfig: Live2dPluginConfigInput,
  overlayLabel: string,
): Promise<{
  readonly live2d: Live2dService
  readonly liveStudio: LiveStudioService
  readonly overlayRawToken: string
  readonly overlayUrl: string
}> {
  const kernel = server.runtime.kernel
  await kernel.mountRootChild(
    RootChildGroup.BUSINESS,
    createLive2dPlugin({ rootDir: server.workspace.rootDir }),
    live2dConfig,
  )
  await kernel.mountRootChild(
    RootChildGroup.BUSINESS,
    createLiveStudioServiceClass({ danmakuPacingMs: 0 }),
  )
  const live2d = kernel.root.get('live2d', true) as Live2dService
  const liveStudio = kernel.root.get('liveStudio', true) as LiveStudioService
  const issued = await liveStudio.issueOverlayToken({
    label: overlayLabel,
    views: [OverlayViewKind.LIVE2D],
  })
  return {
    live2d,
    liveStudio,
    overlayRawToken: issued.rawToken,
    overlayUrl: `${server.baseUrl}/overlay/live2d?token=${encodeURIComponent(issued.rawToken)}`,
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
      async (): Promise<WebglPixelProbeSummary & { readonly isSatisfied: boolean }> =>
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
            const canvasEl = doc?.getElementById('live2d-canvas') ?? null
            if (!canvasEl || canvasEl.width === 0 || canvasEl.height === 0) {
              return { visibleCount: 0, distinctRgbCount: 0 }
            }
            const gl = canvasEl.getContext('webgl2') ?? canvasEl.getContext('webgl')
            if (!gl) {
              return { visibleCount: 0, distinctRgbCount: 0 }
            }
            const samplePoints = [
              [Math.floor(canvasEl.width * 0.5), Math.floor(canvasEl.height * 0.5)],
              [Math.floor(canvasEl.width * 0.44), Math.floor(canvasEl.height * 0.44)],
              [Math.floor(canvasEl.width * 0.56), Math.floor(canvasEl.height * 0.44)],
              [Math.floor(canvasEl.width * 0.44), Math.floor(canvasEl.height * 0.56)],
              [Math.floor(canvasEl.width * 0.56), Math.floor(canvasEl.height * 0.56)],
            ] as const
            let visibleCount = 0
            const rgbBuckets = new Set<string>()
            const pixel = new Uint8Array(4)
            for (const [sampleX, sampleY] of samplePoints) {
              gl.readPixels(sampleX, sampleY, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
              const r = pixel[0] ?? 0
              const g = pixel[1] ?? 0
              const b = pixel[2] ?? 0
              const a = pixel[3] ?? 0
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
            isSatisfied:
              summary.visibleCount >= options.minVisiblePoints &&
              summary.distinctRgbCount >= options.minDistinctRgbColors,
          })),
      { timeout: PIXEL_POLL_TIMEOUT_MS },
    )
    .toMatchObject({ isSatisfied: true })
}

async function mountStandaloneLive2dWithTelemetryProbe(
  activeServer: ManagedServer,
  page: Page,
  cubismCoreScript: string,
): Promise<{
  readonly live2d: Live2dService
  readonly standaloneUrl: string
  readonly pageErrors: string[]
  readonly consoleWarnings: string[]
  readonly sentTelemetryFrames: Array<{ readonly backend?: string; readonly reason?: string }>
}> {
  const sdkDir = path.join(activeServer.workspace.rootDir, 'data', 'live2d_sdk')
  await fs.mkdir(sdkDir, { recursive: true })
  await fs.writeFile(path.join(sdkDir, CUBISM_CORE_JS_FILENAME), cubismCoreScript, 'utf8')
  const modelDir = path.join(activeServer.workspace.rootDir, 'data', 'models', 'demo')
  await writeStructuredLive2dModelFixture(modelDir)

  await activeServer.runtime.kernel.mountRootChild(
    RootChildGroup.BUSINESS,
    createLive2dPlugin({ rootDir: activeServer.workspace.rootDir }),
    {
      host: LOOPBACK_HOST,
      port: EPHEMERAL_PORT,
      standaloneEnabled: true,
      autoDownloadSdk: false,
      activeModelPath: DEMO_MODEL_REL_PATH,
    },
  )
  const live2d = activeServer.runtime.kernel.root.get('live2d', true) as Live2dService
  const standaloneUrl = live2d.getRendererUrl()
  if (standaloneUrl === null) {
    throw new Error('Expected standalone Live2D renderer URL')
  }

  const pageErrors = attachPageErrorCollector(page)
  const consoleWarnings: string[] = []
  const sentTelemetryFrames: Array<{ readonly backend?: string; readonly reason?: string }> = []
  page.on('console', (message) => {
    if (message.type() === 'warning' && message.text().includes(LIVE2D_CONSOLE_WARN_TAG)) {
      consoleWarnings.push(message.text())
    }
  })
  page.on('websocket', (socket) => {
    socket.on('framesent', (frame) => {
      try {
        const parsed = JSON.parse(String(frame.payload)) as {
          readonly type?: string
          readonly backend?: string
          readonly reason?: string
        }
        if (parsed.type === CLIENT_TELEMETRY_TYPE) sentTelemetryFrames.push(parsed)
      } catch {
        // Ignore non-JSON frames.
      }
    })
  })

  return { live2d, standaloneUrl, pageErrors, consoleWarnings, sentTelemetryFrames }
}

function assertCleanCubismTelemetry(
  live2d: Live2dService,
  sentTelemetryFrames: readonly { readonly backend?: string; readonly reason?: string }[],
  consoleWarnings: readonly string[],
  pageErrors: readonly string[],
): void {
  expect(live2d.getStatus().backend).toBe(BACKEND_WEBGL_CUBISM)
  expect(sentTelemetryFrames.some((frame) => frame.backend === BACKEND_WEBGL_PREVIEW)).toBe(false)
  expect(consoleWarnings).toEqual([])
  expect(pageErrors).toEqual([])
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
    const { live2d, liveStudio, overlayUrl } = await mountVtuberOverlayServices(
      server,
      {
        standaloneEnabled: false,
        autoDownloadSdk: false,
        token: 'e2e-live2d-internal-token',
      },
      'E2E OBS Live2D Overlay',
    )
    const pageErrors = attachPageErrorCollector(page)

    await page.goto(overlayUrl, { waitUntil: 'domcontentloaded' })

    const canvas = page.locator('#live2d-canvas')
    await expect(canvas).toBeVisible()
    const canvasBox = await canvas.boundingBox()
    expect(canvasBox?.width ?? 0).toBeGreaterThan(0)
    expect(canvasBox?.height ?? 0).toBeGreaterThan(0)
    await expect(page.locator('#backend-badge')).toHaveText(BACKEND_WEBGL_PREVIEW)

    await expect
      .poll(() => liveStudio.getRuntimeStats().connectedOverlays, {
        timeout: PIXEL_POLL_TIMEOUT_MS,
      })
      .toBeGreaterThanOrEqual(1)

    const modelDir = path.join(server.workspace.rootDir, 'data', 'models', 'demo')
    await writeStructuredLive2dModelFixture(modelDir)
    const demoLoadOutcome = await live2d.loadModel(DEMO_MODEL_REL_PATH)
    expect(demoLoadOutcome.ok).toBe(true)

    const loadedState = live2d.getWebglState()
    expect(loadedState.model.loaded).toBe(true)
    expect(loadedState.model.expressions).toEqual(['happy', 'surprised'])
    expect(loadedState.model.motions.some((motion) => motion.startsWith('Idle'))).toBe(true)
    expect(loadedState.assets?.textureRelPaths).toEqual(['demo/textures/atlas_00.png'])

    await assertLive2dWebglRenderedPixels(page, {
      minVisiblePoints: EXPECTED_FULL_VISIBLE_POINTS,
      minDistinctRgbColors: EXPECTED_FULL_DISTINCT_COLORS,
    })

    await live2d.setExpression('happy')
    await live2d.playMotion('Idle/0', { group: 'Idle', index: 0 })
    expect(live2d.getWebglState().model.currentExpression).toBe('happy')
    expect(live2d.getWebglState().activeMotion).toBe('Idle/0')

    live2d.sendLipSync(TEST_LIP_SYNC_VALUE)
    await live2d.showDisplay({
      text: 'Live2D WebGL 实时联调成功！',
      durationMs: SUBTITLE_DURATION_MS,
    })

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
    await fs.copyFile(cubismCorePath as string, path.join(sdkDir, CUBISM_CORE_JS_FILENAME))
    const modelsDest = path.join(server.workspace.rootDir, 'data', 'models', 'real')
    await fs.cp(realModelDir as string, modelsDest, { recursive: true })

    const entries = await fs.readdir(modelsDest)
    const modelJson = entries.find((name) => name.endsWith('.model3.json'))
    expect(modelJson).toBeDefined()

    const { live2d, overlayUrl } = await mountVtuberOverlayServices(
      server,
      { standaloneEnabled: false, token: 'e2e-live2d-cubism-token' },
      'E2E Cubism Live2D Overlay',
    )
    const cubismLoadOutcome = await live2d.loadModel(`real/${modelJson as string}`)
    expect(cubismLoadOutcome.ok).toBe(true)
    const pageErrors = attachPageErrorCollector(page)

    await page.goto(overlayUrl, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('#backend-badge')).toHaveText(BACKEND_WEBGL_CUBISM, {
      timeout: CUBISM_BADGE_TIMEOUT_MS,
    })
    await assertLive2dWebglRenderedPixels(page, {
      minVisiblePoints: EXPECTED_REAL_MODEL_VISIBLE_POINTS,
      minDistinctRgbColors: EXPECTED_REAL_MODEL_DISTINCT_COLORS,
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

    live2d.sendLipSync(TEST_LIP_SYNC_VALUE)
    await live2d.showDisplay({
      text: 'Live2D Cubism 完整档实测通过！',
      durationMs: SUBTITLE_DURATION_MS,
    })
    await expect(page.locator('#mouth-value')).toHaveText('85%')
    await expect(page.locator('#subtitle')).toHaveText('Live2D Cubism 完整档实测通过！')
    expect(pageErrors).toEqual([])
  })

  test('E2E-06c: auto-downloads Cubism Core runtime to disk from loopback server and renders webgl-cubism in Chromium', async ({
    page,
  }) => {
    let sdkRequestCount = 0
    const sdkServer = createServer((_request, response) => {
      sdkRequestCount += 1
      response.writeHead(HTTP_STATUS_OK, { 'Content-Type': 'text/javascript; charset=utf-8' })
      response.end(MOCK_CUBISM_CORE_SCRIPT)
    })
    await new Promise<void>((resolve) => sdkServer.listen(EPHEMERAL_PORT, LOOPBACK_HOST, resolve))
    const sdkPort = (sdkServer.address() as AddressInfo).port
    const mockSdkUrl = `http://${LOOPBACK_HOST}:${String(sdkPort)}/${CUBISM_CORE_JS_FILENAME}`

    try {
      server = await startLiveServer()
      const { live2d, overlayRawToken, overlayUrl } = await mountVtuberOverlayServices(
        server,
        {
          standaloneEnabled: false,
          autoDownloadSdk: true,
          cubismCoreUrl: mockSdkUrl,
          token: 'e2e-live2d-autofetch-token',
        },
        'E2E Auto-Fetch Cubism Overlay',
      )

      const cachedSdkPath = path.join(
        server.workspace.rootDir,
        'data',
        'live2d_sdk',
        CUBISM_CORE_JS_FILENAME,
      )
      const persistedScript = await fs.readFile(cachedSdkPath, 'utf8')
      expect(persistedScript).toContain('Live2DCubismCore')
      expect(sdkRequestCount).toBe(1)
      expect(live2d.getWebglState().sdkAvailable).toBe(true)

      const modelDir = path.join(server.workspace.rootDir, 'data', 'models', 'demo')
      await writeStructuredLive2dModelFixture(modelDir)
      const loadOutcome = await live2d.loadModel(DEMO_MODEL_REL_PATH)
      expect(loadOutcome.ok).toBe(true)
      // Second check hits local disk cache without refetching.
      expect(sdkRequestCount).toBe(1)

      const overlaySdkResponse = await fetch(
        `${server.baseUrl}/overlay/live2d/sdk/${CUBISM_CORE_JS_FILENAME}?token=${encodeURIComponent(overlayRawToken)}`,
      )
      expect(overlaySdkResponse.status).toBe(HTTP_STATUS_OK)

      const pageErrors = attachPageErrorCollector(page)
      await page.goto(overlayUrl, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('#backend-badge')).toHaveText(BACKEND_WEBGL_CUBISM, {
        timeout: CUBISM_BADGE_TIMEOUT_MS,
      })
      await assertLive2dWebglRenderedPixels(page, {
        minVisiblePoints: EXPECTED_FULL_VISIBLE_POINTS,
        minDistinctRgbColors: EXPECTED_FULL_DISTINCT_COLORS,
      })
      expect(pageErrors).toEqual([])
    } finally {
      await new Promise<void>((resolve) => sdkServer.close(() => resolve()))
    }
  })

  test('E2E-06d: waits for delayed Emscripten WASM init after script onload and succeeds in webgl-cubism with zero downgrade warnings', async ({
    page,
  }) => {
    server = await startLiveServer()
    const { live2d, standaloneUrl, pageErrors, consoleWarnings, sentTelemetryFrames } =
      await mountStandaloneLive2dWithTelemetryProbe(server, page, DELAYED_WASM_CUBISM_CORE_SCRIPT)

    await page.goto(standaloneUrl, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('#backend-badge')).toHaveText(BACKEND_WEBGL_CUBISM, {
      timeout: CUBISM_BADGE_TIMEOUT_MS,
    })
    await assertLive2dWebglRenderedPixels(page, {
      minVisiblePoints: EXPECTED_FULL_VISIBLE_POINTS,
      minDistinctRgbColors: EXPECTED_FULL_DISTINCT_COLORS,
    })

    assertCleanCubismTelemetry(live2d, sentTelemetryFrames, consoleWarnings, pageErrors)
  })

  test('E2E-06e: suppresses renderLoop downgrade telemetry during slow (>1.1s) texture downloads', async ({
    page,
  }) => {
    server = await startLiveServer()
    const { live2d, standaloneUrl, pageErrors, consoleWarnings, sentTelemetryFrames } =
      await mountStandaloneLive2dWithTelemetryProbe(server, page, MOCK_CUBISM_CORE_SCRIPT)

    await page.route('**/assets/model/demo/textures/atlas_00.png**', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, SLOW_TEXTURE_DELAY_MS))
      await route.continue()
    })

    await page.goto(standaloneUrl, { waitUntil: 'domcontentloaded' })
    await assertLive2dWebglRenderedPixels(page, {
      minVisiblePoints: EXPECTED_FULL_VISIBLE_POINTS,
      minDistinctRgbColors: EXPECTED_FULL_DISTINCT_COLORS,
    })
    await expect(page.locator('#backend-badge')).toHaveText(BACKEND_WEBGL_CUBISM, {
      timeout: CUBISM_BADGE_TIMEOUT_MS,
    })

    assertCleanCubismTelemetry(live2d, sentTelemetryFrames, consoleWarnings, pageErrors)
  })
})
