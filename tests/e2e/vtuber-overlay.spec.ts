import fs from 'node:fs/promises'
import path from 'node:path'
import { startWorkerBootstrap, type WorkerRuntimeHandle } from '@elysia-ai/cli'
import { LogLevel, RootChildGroup } from '@elysia-ai/kernel'
import {
  createLiveStudioServiceClass,
  type LiveStudioService,
  OverlayViewKind,
} from '@elysia-ai/plugin-live-studio'
import { createLive2dPlugin, type Live2dService } from '@elysia-ai/plugin-live2d'
import { createTempWorkspace, type TempWorkspace } from '@elysia-ai/test-utils'
import { expect, test } from '@playwright/test'

const CONFIG_FILENAME = 'elysia.config.json'
const LOOPBACK_HOST = '127.0.0.1'
const DEFAULT_CONFIG_PORT = 5140
const EPHEMERAL_PORT = 0
const ZERO_GRACE_MS = 0
const JSON_INDENT_SPACES = 2
const E2E_ADMIN_TOKEN = 'elysia-vtuber-pw-overlay-token-2026'
const INITIAL_SQLITE_URL = 'file:./data/e2e-vtuber.db'
const E2E_MOCK_MODEL_ID = 'e2e/mock-vtuber-model'
const SILENT_LOG_DESTINATION = {
  write(): void {},
}

interface ManagedServer {
  readonly baseUrl: string
  readonly runtime: WorkerRuntimeHandle
  readonly workspace: TempWorkspace
  stop(): Promise<void>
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

test.describe('Elysia-Vtuber OBS Live2D WebGL2 Overlay Playwright E2E', () => {
  let server: ManagedServer | null = null

  test.afterEach(async () => {
    if (server !== null) {
      await server.stop()
      server = null
    }
  })

  test('E2E-06: renders OBS /overlay/live2d WebGL2 canvas pixels and streams live lip-sync and subtitles over WS', async ({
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
    await fs.mkdir(modelDir, { recursive: true })
    const solidPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
      'base64',
    )
    await fs.writeFile(path.join(modelDir, 'tex.png'), solidPng)
    await fs.writeFile(path.join(modelDir, 'demo.moc3'), Buffer.from('MOC3\0\0\0\x04demo'))
    await fs.writeFile(
      path.join(modelDir, 'demo.model3.json'),
      JSON.stringify({
        Version: 3,
        FileReferences: { Moc: 'demo.moc3', Textures: ['tex.png'] },
      }),
    )
    await live2d.loadModel('demo/demo.model3.json')
    expect(live2d.getWebglState().model.loaded).toBe(true)

    await expect
      .poll(
        async () =>
          page.evaluate(() => {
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
            if (!el || el.width === 0 || el.height === 0) return 0
            const gl = el.getContext('webgl2') ?? el.getContext('webgl')
            if (!gl) return 0
            const px = new Uint8Array(4)
            gl.readPixels(
              Math.floor(el.width / 2),
              Math.floor(el.height / 2),
              1,
              1,
              gl.RGBA,
              gl.UNSIGNED_BYTE,
              px,
            )
            return px[3] ?? 0
          }),
        { timeout: 5_000 },
      )
      .toBeGreaterThan(0)

    live2d.sendLipSync(0.85)
    await live2d.showDisplay({ text: 'Live2D WebGL 实时联调成功！', durationMs: 10_000 })

    await expect(page.locator('#mouth-value')).toHaveText('85%')
    await expect(page.locator('#subtitle')).toHaveText('Live2D WebGL 实时联调成功！')
    expect(pageErrors).toEqual([])
  })
})
