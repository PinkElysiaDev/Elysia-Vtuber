import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ConfigServiceImpl,
  type Context,
  createKernel,
  type KernelHandle,
  RootChildGroup,
  Service,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  CUBISM_CORE_JS_FILENAME,
  createLive2dPlugin,
  findLive2dEntryIndex,
  LIVE2D_PACKAGE_NAME,
  Live2dConfigWritebackCoordinator,
  Live2dPluginConfig,
  Live2dRenderBackend,
  type Live2dService,
} from '../src/index.ts'

const AUTH_TOKEN = 'live2d-webgl-secret-token-42'
const POLL_INTERVAL_MS = 10
const DEFAULT_WAIT_MS = 2_000
const WRITEBACK_DEBOUNCE_MS = 30
const PNG_SIGNATURE_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

const PRIMARY_ENTRY_ID = 'live2d-primary'
const SECONDARY_ENTRY_ID = 'live2d-secondary'

const cleanupCallbacks: Array<() => Promise<void>> = []

function buildMinimalPng(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(29)
  Buffer.from(PNG_SIGNATURE_BYTES).copy(buffer, 0)
  buffer.writeUInt32BE(13, 8)
  buffer.write('IHDR', 12, 'ascii')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  buffer[24] = 8
  buffer[25] = 6
  return buffer
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number = DEFAULT_WAIT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new Error(`Condition not met within ${String(timeoutMs)}ms`)
}

async function createMultiInstanceWorkspace(
  port1: number,
  port2: number,
): Promise<{
  readonly rootDir: string
  readonly outsideDir: string
  readonly configPath: string
  readonly kernel: KernelHandle
}> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-live2d-sec-'))
  const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-live2d-outside-'))
  const haruDir = path.join(rootDir, 'data', 'models', 'haru')
  await mkdir(path.join(haruDir, 'textures'), { recursive: true })
  await mkdir(path.join(rootDir, 'data', 'live2d_bg'), { recursive: true })
  await mkdir(path.join(rootDir, 'data', 'live2d_sdk'), { recursive: true })

  await writeFile(path.join(haruDir, 'haru.moc3'), 'MOC3_BINARY')
  await writeFile(path.join(haruDir, 'textures', 'body.png'), buildMinimalPng(128, 128))
  await writeFile(
    path.join(haruDir, 'haru.model3.json'),
    JSON.stringify({
      Version: 3,
      FileReferences: { Moc: 'haru.moc3', Textures: ['textures/body.png'] },
    }),
  )
  await writeFile(path.join(outsideDir, 'secret.png'), buildMinimalPng(64, 64))
  await writeFile(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET')

  const linkKind = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(outsideDir, path.join(rootDir, 'data', 'models', 'escape-junction'), linkKind)

  const configPath = path.join(rootDir, 'elysia.config.json')
  const configDoc = {
    schemaVersion: 1,
    entries: [
      {
        id: PRIMARY_ENTRY_ID,
        plugin: LIVE2D_PACKAGE_NAME,
        enabled: true,
        config: {
          port: port1,
          standaloneEnabled: false,
          interactionLocked: false,
          transform: {
            scale: 1,
            offsetX: 10,
            offsetY: 20,
          },
        },
      },
      {
        id: SECONDARY_ENTRY_ID,
        plugin: LIVE2D_PACKAGE_NAME,
        enabled: true,
        config: {
          port: port2,
          standaloneEnabled: false,
          interactionLocked: false,
          transform: {
            scale: 1,
            offsetX: 300,
            offsetY: 400,
          },
        },
      },
    ],
  }
  await writeFile(configPath, `${JSON.stringify(configDoc, null, 2)}\n`, 'utf8')

  const kernel = createKernel({ rootDir, configPath })
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
    configPath,
    shouldWatchDisk: false,
  })

  cleanupCallbacks.push(async () => {
    await kernel.shutdown()
    await rm(rootDir, { recursive: true, force: true })
    await rm(outsideDir, { recursive: true, force: true })
  })

  return { rootDir, outsideDir, configPath, kernel }
}

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()
    if (fn !== undefined) await fn()
  }
})

describe('plugin-live2d WebGL hub security, honest backend detection & multi-instance writeback', () => {
  it('enforces token auth, hardened CSP, fstat-confined asset serving (blocking traversal/junctions), and honest webgl-preview vs webgl-cubism detection', async () => {
    const workspace = await createMultiInstanceWorkspace(19_301, 19_302)

    await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({ rootDir: workspace.rootDir }),
      {
        port: 0,
        standaloneEnabled: true,
        token: AUTH_TOKEN,
        activeModelPath: 'haru/haru.model3.json',
      },
    )

    const live2d = workspace.kernel.root.live2d as Live2dService
    const rendererUrl = live2d.getRendererUrl()
    expect(rendererUrl).not.toBeNull()
    const origin = new URL(rendererUrl as string).origin

    // 1. Honest backend without Cubism Core JS SDK -> webgl-preview
    expect(live2d.getStatus().backend).toBe(Live2dRenderBackend.WEBGL_PREVIEW)
    expect(live2d.getStatus().features).toContain('texture-preview')
    expect(live2d.getStatus().features).not.toContain('cubism-core-js')

    // 2. Unauthorized HTTP & WS requests strictly rejected with 401
    expect((await fetch(`${origin}/`)).status).toBe(401)
    expect((await fetch(`${origin}/snapshot`)).status).toBe(401)
    expect((await fetch(`${origin}/assets/model/haru/textures/body.png`)).status).toBe(401)

    const badWsStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${origin.replace('http:', 'ws:')}/ws`, [
        'elysia-live2d',
        'elysia-live2d.wrong-token',
      ])
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
      ws.once('error', () => {})
    })
    expect(badWsStatus).toBe(401)

    // 3. Authorized HTML & JS served with hardened CSP & zero inline scripts
    const htmlResp = await fetch(`${origin}/?token=${encodeURIComponent(AUTH_TOKEN)}`)
    expect(htmlResp.status).toBe(200)
    expect(htmlResp.headers.get('content-security-policy')).toContain(
      "script-src 'self' 'wasm-unsafe-eval'",
    )
    const htmlBody = await htmlResp.text()
    expect(htmlBody).toContain('<canvas id="live2d-canvas"')
    expect(htmlBody).toContain('/renderer.js')

    const jsResp = await fetch(`${origin}/renderer.js`)
    expect(jsResp.status).toBe(200)
    expect(await jsResp.text()).toContain('webgl2')

    // 4. Confined model texture loads cleanly; traversal, junction escape, and disallowed ext return 403
    const texResp = await fetch(
      `${origin}/assets/model/haru/textures/body.png?token=${encodeURIComponent(AUTH_TOKEN)}`,
    )
    expect(texResp.status).toBe(200)
    expect(texResp.headers.get('content-type')).toBe('image/png')

    const traversalResp = await fetch(
      `${origin}/assets/model/haru/..%2f..%2flive2d_bg/secret.png?token=${encodeURIComponent(AUTH_TOKEN)}`,
    )
    expect(traversalResp.status).toBe(403)

    const junctionResp = await fetch(
      `${origin}/assets/model/escape-junction/secret.png?token=${encodeURIComponent(AUTH_TOKEN)}`,
    )
    expect(junctionResp.status).toBe(403)

    const disallowedExtResp = await fetch(
      `${origin}/assets/model/escape-junction/secret.txt?token=${encodeURIComponent(AUTH_TOKEN)}`,
    )
    expect(disallowedExtResp.status).toBe(403)

    // 5. Placing user-provided live2dcubismcore.min.js inside sdkDir upgrades honest backend to webgl-cubism on reload
    await writeFile(
      path.join(workspace.rootDir, 'data', 'live2d_sdk', CUBISM_CORE_JS_FILENAME),
      'window.Live2DCubismCore = { Moc: {}, Model: {} };',
      'utf8',
    )
    await live2d.reloadModel()
    expect(live2d.getStatus().backend).toBe(Live2dRenderBackend.WEBGL_CUBISM)
    expect(live2d.getStatus().features).toContain('cubism-core-js')

    const sdkResp = await fetch(
      `${origin}/sdk/${CUBISM_CORE_JS_FILENAME}?token=${encodeURIComponent(AUTH_TOKEN)}`,
    )
    expect(sdkResp.status).toBe(200)
    expect(await sdkResp.text()).toContain('Live2DCubismCore')
  })

  it('targets exact entries[] index by entryId / loader fiber UID / port disambiguation and refuses ambiguous multi-instance writeback', async () => {
    const workspace = await createMultiInstanceWorkspace(19_401, 19_402)
    const entries = workspace.kernel.root.config.getSnapshot().data.entries

    expect(findLive2dEntryIndex(entries, SECONDARY_ENTRY_ID)).toBe(1)
    expect(findLive2dEntryIndex(entries, PRIMARY_ENTRY_ID)).toBe(0)
    expect(findLive2dEntryIndex(entries, undefined, { port: 19_402 })).toBe(1)
    expect(findLive2dEntryIndex(entries, undefined, { port: 60_999 })).toBe(-1)
    expect(findLive2dEntryIndex(entries, undefined)).toBe(-1)

    // Strict schema rejects deprecated desktop window.* and dead physics keys.
    expect(Live2dPluginConfig.safeParse({ window: { width: 720 } }).success).toBe(false)
    expect(Live2dPluginConfig.safeParse({ stage: { windY: 1 } }).success).toBe(false)

    const coordinator = new Live2dConfigWritebackCoordinator({
      configService: workspace.kernel.root.config,
      entryId: SECONDARY_ENTRY_ID,
      debounceMs: WRITEBACK_DEBOUNCE_MS,
    })
    coordinator.queueStageChanged({ transform: { offsetX: 910, offsetY: 920 } })
    const flushRes = await coordinator.flushNow()
    expect(flushRes.isWritten).toBe(true)
    coordinator.dispose()

    const afterDirect = workspace.kernel.root.config.getSnapshot().data.entries
    const firstTransform = (
      afterDirect[0]?.config as { readonly transform?: Record<string, unknown> }
    )?.transform
    const secondTransform = (
      afterDirect[1]?.config as { readonly transform?: Record<string, unknown> }
    )?.transform
    expect(firstTransform?.offsetX).toBe(10)
    expect(firstTransform?.offsetY).toBe(20)
    expect(secondTransform?.offsetX).toBe(910)
    expect(secondTransform?.offsetY).toBe(920)

    let secondaryFiberUid: number | null = null
    class StubLoaderService extends Service {
      static readonly provide = 'loader' as const
      constructor(ctx: Context) {
        super(ctx, 'loader')
      }
      getEntryFiberUid(id: string): number | null {
        if (id === PRIMARY_ENTRY_ID) return 999_999
        if (id === SECONDARY_ENTRY_ID && secondaryFiberUid !== null) return secondaryFiberUid
        return null
      }
      async reconcile() {
        return []
      }
    }
    await workspace.kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubLoaderService)

    const secondaryFiber = await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({
        rootDir: workspace.rootDir,
        writebackDebounceMs: WRITEBACK_DEBOUNCE_MS,
      }),
      {
        port: 19_402,
        standaloneEnabled: false,
        token: AUTH_TOKEN,
      },
    )
    secondaryFiberUid = secondaryFiber.uid

    const live2d = workspace.kernel.root.live2d as Live2dService
    live2d.reportClientStageChanged({ transform: { offsetX: 777, offsetY: 666 } })
    await waitForCondition(() => {
      const latest = workspace.kernel.root.config.getSnapshot().data.entries
      const t = (latest[1]?.config as { readonly transform?: Record<string, unknown> })?.transform
      return t?.offsetX === 777 && t?.offsetY === 666
    })

    const finalEntries = workspace.kernel.root.config.getSnapshot().data.entries
    const finalPrimaryTransform = (
      finalEntries[0]?.config as { readonly transform?: Record<string, unknown> }
    )?.transform
    const finalSecondaryTransform = (
      finalEntries[1]?.config as { readonly transform?: Record<string, unknown> }
    )?.transform
    expect(finalPrimaryTransform?.offsetX).toBe(10)
    expect(finalPrimaryTransform?.offsetY).toBe(20)
    expect(finalSecondaryTransform?.offsetX).toBe(777)
    expect(finalSecondaryTransform?.offsetY).toBe(666)
  })
})
