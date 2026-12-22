import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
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
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import {
  CUBISM_CORE_JS_FILENAME,
  createLive2dPlugin,
  DYNAMIC_LIVE2D_PORT,
  findLive2dEntryIndex,
  LIVE2D_PACKAGE_NAME,
  LIVE2D_PUBLIC_BASE_PATH,
  Live2dConfigWritebackCoordinator,
  Live2dPluginConfig,
  type Live2dPublicFetchApp,
  Live2dRenderBackend,
  type Live2dService,
} from '../src/index.ts'

const AUTH_TOKEN = 'live2d-webgl-secret-token-42'
const POLL_INTERVAL_MS = 10
const DEFAULT_WAIT_MS = 2_000
const WRITEBACK_DEBOUNCE_MS = 30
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
const MODEL_TEXTURE_EDGE = 128
const SECRET_TEXTURE_EDGE = 64
const MODEL3_VERSION = 3
const JSON_INDENT_SPACES = 2

const HTTP_STATUS_OK = 200
const HTTP_STATUS_UNAUTHORIZED = 401
const HTTP_STATUS_FORBIDDEN = 403

const PRIMARY_ENTRY_ID = 'live2d-primary'
const SECONDARY_ENTRY_ID = 'live2d-secondary'
const PRIMARY_PORT_SECURITY = 19_301
const SECONDARY_PORT_SECURITY = 19_302
const PRIMARY_PORT_MULTI = 19_401
const SECONDARY_PORT_MULTI = 19_402
const HOT_REBIND_INITIAL_PORT = 19_501
const HOT_REBIND_NEXT_PORT = 19_502
const HOT_REBIND_OCCUPIED_PORT = 19_503
const STUB_WEBUI_BASE_URL = 'http://127.0.0.1:19275'
const LOOPBACK_HOST = '127.0.0.1'
const WS_SUBPROTOCOL = 'elysia-live2d'
const HARU_MODEL_REL_PATH = 'haru/haru.model3.json'
const TEST_CONFIG_ACTOR = 'test:live2d-config-hot-rebind'
const UNKNOWN_PORT = 60_999
const PRIMARY_INITIAL_OFFSET_X = 10
const PRIMARY_INITIAL_OFFSET_Y = 20
const SECONDARY_INITIAL_OFFSET_X = 300
const SECONDARY_INITIAL_OFFSET_Y = 400
const DIRECT_WRITE_OFFSET_X = 910
const DIRECT_WRITE_OFFSET_Y = 920
const FIBER_WRITE_OFFSET_X = 777
const FIBER_WRITE_OFFSET_Y = 666
const STUB_PRIMARY_FIBER_UID = 999_999

const cleanupCallbacks: Array<() => Promise<void>> = []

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

function readEntryTransform(
  entries: readonly { readonly config?: unknown }[],
  index: number,
): Record<string, unknown> | undefined {
  return (entries[index]?.config as { readonly transform?: Record<string, unknown> } | undefined)
    ?.transform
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

function buildLoopbackUrl(port: number, query?: string): string {
  const baseUrl = `http://${LOOPBACK_HOST}:${String(port)}/`
  return query === undefined ? baseUrl : `${baseUrl}?${query}`
}

async function patchPrimaryLive2dConfig(
  configService: KernelHandle['root']['config'],
  summary: string,
  edits: readonly { readonly path: readonly (string | number)[]; readonly value: unknown }[],
): Promise<void> {
  const snapshot = configService.getSnapshot()
  await configService.patch({
    expectedRev: snapshot.rev,
    actor: TEST_CONFIG_ACTOR,
    summary,
    edits: edits.map((edit) => ({ path: [...edit.path], value: edit.value })),
  })
}

async function occupyLoopbackPort(port: number): Promise<() => Promise<void>> {
  const blocker = createServer()
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(port, LOOPBACK_HOST, () => {
      blocker.off('error', reject)
      resolve()
    })
  })
  return async () => {
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
  }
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
  await writeFile(
    path.join(haruDir, 'textures', 'body.png'),
    buildMinimalPng(MODEL_TEXTURE_EDGE, MODEL_TEXTURE_EDGE),
  )
  await writeFile(
    path.join(haruDir, 'haru.model3.json'),
    JSON.stringify({
      Version: MODEL3_VERSION,
      FileReferences: { Moc: 'haru.moc3', Textures: ['textures/body.png'] },
    }),
  )
  await writeFile(
    path.join(outsideDir, 'secret.png'),
    buildMinimalPng(SECRET_TEXTURE_EDGE, SECRET_TEXTURE_EDGE),
  )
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
            offsetX: PRIMARY_INITIAL_OFFSET_X,
            offsetY: PRIMARY_INITIAL_OFFSET_Y,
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
            offsetX: SECONDARY_INITIAL_OFFSET_X,
            offsetY: SECONDARY_INITIAL_OFFSET_Y,
          },
        },
      },
    ],
  }
  await writeFile(configPath, `${JSON.stringify(configDoc, null, JSON_INDENT_SPACES)}\n`, 'utf8')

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
    const cleanup = cleanupCallbacks.pop()
    if (cleanup !== undefined) await cleanup()
  }
})

describe('plugin-live2d WebGL hub security, honest backend detection & multi-instance writeback', () => {
  it('enforces token auth, hardened CSP, fstat-confined asset serving (blocking traversal/junctions), and honest webgl-preview vs webgl-cubism detection', async () => {
    const workspace = await createMultiInstanceWorkspace(
      PRIMARY_PORT_SECURITY,
      SECONDARY_PORT_SECURITY,
    )

    await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({ rootDir: workspace.rootDir }),
      {
        port: DYNAMIC_LIVE2D_PORT,
        standaloneEnabled: true,
        autoDownloadSdk: false,
        token: AUTH_TOKEN,
        activeModelPath: HARU_MODEL_REL_PATH,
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
    expect((await fetch(`${origin}/`)).status).toBe(HTTP_STATUS_UNAUTHORIZED)
    expect((await fetch(`${origin}/snapshot`)).status).toBe(HTTP_STATUS_UNAUTHORIZED)
    expect((await fetch(`${origin}/assets/model/haru/textures/body.png`)).status).toBe(
      HTTP_STATUS_UNAUTHORIZED,
    )

    const badWsStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${origin.replace('http:', 'ws:')}/ws`, [
        WS_SUBPROTOCOL,
        `${WS_SUBPROTOCOL}.wrong-token`,
      ])
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
      ws.once('error', () => {})
    })
    expect(badWsStatus).toBe(HTTP_STATUS_UNAUTHORIZED)

    // 3. Authorized HTML & JS served with hardened CSP & zero inline scripts
    const htmlResponse = await fetch(`${origin}/?token=${encodeURIComponent(AUTH_TOKEN)}`)
    expect(htmlResponse.status).toBe(HTTP_STATUS_OK)
    expect(htmlResponse.headers.get('content-security-policy')).toContain(
      "script-src 'self' 'wasm-unsafe-eval'",
    )
    const htmlBody = await htmlResponse.text()
    expect(htmlBody).toContain('<canvas id="live2d-canvas"')
    expect(htmlBody).toContain('/renderer.js')

    const jsResponse = await fetch(`${origin}/renderer.js`)
    expect(jsResponse.status).toBe(HTTP_STATUS_OK)
    expect(await jsResponse.text()).toContain('webgl2')

    // 4. Confined model texture loads cleanly; traversal, junction escape, and disallowed ext return 403
    const textureResponse = await fetch(
      `${origin}/assets/model/haru/textures/body.png?token=${encodeURIComponent(AUTH_TOKEN)}`,
    )
    expect(textureResponse.status).toBe(HTTP_STATUS_OK)
    expect(textureResponse.headers.get('content-type')).toBe('image/png')

    const traversalResponse = await fetch(
      `${origin}/assets/model/haru/..%2f..%2flive2d_bg/secret.png?token=${encodeURIComponent(AUTH_TOKEN)}`,
    )
    expect(traversalResponse.status).toBe(HTTP_STATUS_FORBIDDEN)

    const junctionResponse = await fetch(
      `${origin}/assets/model/escape-junction/secret.png?token=${encodeURIComponent(AUTH_TOKEN)}`,
    )
    expect(junctionResponse.status).toBe(HTTP_STATUS_FORBIDDEN)

    const disallowedExtResponse = await fetch(
      `${origin}/assets/model/escape-junction/secret.txt?token=${encodeURIComponent(AUTH_TOKEN)}`,
    )
    expect(disallowedExtResponse.status).toBe(HTTP_STATUS_FORBIDDEN)

    // 5. Placing user-provided live2dcubismcore.min.js inside sdkDir upgrades honest backend to webgl-cubism on reload
    await writeFile(
      path.join(workspace.rootDir, 'data', 'live2d_sdk', CUBISM_CORE_JS_FILENAME),
      'window.Live2DCubismCore = { Moc: {}, Model: {} };',
      'utf8',
    )
    await live2d.reloadModel()
    expect(live2d.getStatus().backend).toBe(Live2dRenderBackend.WEBGL_CUBISM)
    expect(live2d.getStatus().features).toContain('cubism-core-js')

    const sdkResponse = await fetch(
      `${origin}/sdk/${CUBISM_CORE_JS_FILENAME}?token=${encodeURIComponent(AUTH_TOKEN)}`,
    )
    expect(sdkResponse.status).toBe(HTTP_STATUS_OK)
    expect(await sdkResponse.text()).toContain('Live2DCubismCore')
  })

  it('targets exact entries[] index by entryId / loader fiber UID / port disambiguation and refuses ambiguous multi-instance writeback', async () => {
    const workspace = await createMultiInstanceWorkspace(PRIMARY_PORT_MULTI, SECONDARY_PORT_MULTI)
    const entries = workspace.kernel.root.config.getSnapshot().data.entries

    expect(findLive2dEntryIndex(entries, SECONDARY_ENTRY_ID)).toBe(1)
    expect(findLive2dEntryIndex(entries, PRIMARY_ENTRY_ID)).toBe(0)
    expect(findLive2dEntryIndex(entries, undefined, { port: SECONDARY_PORT_MULTI })).toBe(1)
    expect(findLive2dEntryIndex(entries, undefined, { port: UNKNOWN_PORT })).toBe(-1)
    expect(findLive2dEntryIndex(entries, undefined)).toBe(-1)

    // Strict schema rejects deprecated desktop window.* and dead physics keys.
    expect(Live2dPluginConfig.safeParse({ window: { width: 720 } }).success).toBe(false)
    expect(Live2dPluginConfig.safeParse({ stage: { windY: 1 } }).success).toBe(false)

    const coordinator = new Live2dConfigWritebackCoordinator({
      configService: workspace.kernel.root.config,
      entryId: SECONDARY_ENTRY_ID,
      debounceMs: WRITEBACK_DEBOUNCE_MS,
    })
    coordinator.queueStageChanged({
      transform: { offsetX: DIRECT_WRITE_OFFSET_X, offsetY: DIRECT_WRITE_OFFSET_Y },
    })
    const flushResult = await coordinator.flushNow()
    expect(flushResult.isWritten).toBe(true)
    coordinator.dispose()

    const afterDirect = workspace.kernel.root.config.getSnapshot().data.entries
    const firstTransform = readEntryTransform(afterDirect, 0)
    const secondTransform = readEntryTransform(afterDirect, 1)
    expect(firstTransform?.offsetX).toBe(PRIMARY_INITIAL_OFFSET_X)
    expect(firstTransform?.offsetY).toBe(PRIMARY_INITIAL_OFFSET_Y)
    expect(secondTransform?.offsetX).toBe(DIRECT_WRITE_OFFSET_X)
    expect(secondTransform?.offsetY).toBe(DIRECT_WRITE_OFFSET_Y)

    let secondaryFiberUid: number | null = null
    class StubLoaderService extends Service {
      static readonly provide = 'loader' as const
      constructor(ctx: Context) {
        super(ctx, 'loader')
      }
      getEntryFiberUid(id: string): number | null {
        if (id === PRIMARY_ENTRY_ID) return STUB_PRIMARY_FIBER_UID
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
        port: SECONDARY_PORT_MULTI,
        standaloneEnabled: false,
        autoDownloadSdk: false,
        token: AUTH_TOKEN,
      },
    )
    secondaryFiberUid = secondaryFiber.uid

    const live2d = workspace.kernel.root.live2d as Live2dService
    live2d.reportClientStageChanged({
      transform: { offsetX: FIBER_WRITE_OFFSET_X, offsetY: FIBER_WRITE_OFFSET_Y },
    })
    await waitForCondition(() => {
      const latestEntries = workspace.kernel.root.config.getSnapshot().data.entries
      const transform = readEntryTransform(latestEntries, 1)
      return (
        transform?.offsetX === FIBER_WRITE_OFFSET_X && transform?.offsetY === FIBER_WRITE_OFFSET_Y
      )
    })

    const finalEntries = workspace.kernel.root.config.getSnapshot().data.entries
    const finalPrimaryTransform = readEntryTransform(finalEntries, 0)
    const finalSecondaryTransform = readEntryTransform(finalEntries, 1)
    expect(finalPrimaryTransform?.offsetX).toBe(PRIMARY_INITIAL_OFFSET_X)
    expect(finalPrimaryTransform?.offsetY).toBe(PRIMARY_INITIAL_OFFSET_Y)
    expect(finalSecondaryTransform?.offsetX).toBe(FIBER_WRITE_OFFSET_X)
    expect(finalSecondaryTransform?.offsetY).toBe(FIBER_WRITE_OFFSET_Y)
  })

  it('binds standalone loopback server even when ctx.webui is mounted, allows tokenless loopback standalone access without explicit token, and keeps /public/plugin-live2d token-gated', async () => {
    const workspace = await createMultiInstanceWorkspace(
      PRIMARY_PORT_SECURITY,
      SECONDARY_PORT_SECURITY,
    )

    const mountedPublicApp: { app: Live2dPublicFetchApp | null; basePath: string | null } = {
      app: null,
      basePath: null,
    }

    class StubWebuiService extends Service {
      static readonly provide = 'webui' as const
      readonly baseUrl = STUB_WEBUI_BASE_URL
      constructor(ctx: Context) {
        super(ctx, 'webui')
      }
      registerPublicApp(basePath: string, app: Live2dPublicFetchApp): () => void {
        mountedPublicApp.basePath = basePath
        mountedPublicApp.app = app
        return () => {
          if (mountedPublicApp.app === app) {
            mountedPublicApp.app = null
            mountedPublicApp.basePath = null
          }
        }
      }
    }
    await workspace.kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubWebuiService)

    await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({ rootDir: workspace.rootDir }),
      {
        host: LOOPBACK_HOST,
        port: DYNAMIC_LIVE2D_PORT,
        standaloneEnabled: true,
        autoDownloadSdk: false,
        activeModelPath: HARU_MODEL_REL_PATH,
      },
    )

    const live2d = workspace.kernel.root.live2d as Live2dService
    await waitForCondition(() => mountedPublicApp.app !== null)

    // Both standalone port AND WebUI public route must be active simultaneously.
    expect(mountedPublicApp.basePath).toBe(LIVE2D_PUBLIC_BASE_PATH)
    const publicApp = mountedPublicApp.app
    if (publicApp === null) {
      throw new Error('Expected /public/plugin-live2d fetch app to be mounted')
    }
    const rendererUrl = live2d.getRendererUrl()
    expect(rendererUrl).not.toBeNull()
    const parsedUrl = new URL(rendererUrl as string)
    expect(parsedUrl.hostname).toBe(LOOPBACK_HOST)
    expect(parsedUrl.searchParams.has('token')).toBe(false)
    const origin = parsedUrl.origin

    // Direct loopback HTTP & WS requests succeed without ?token=.
    expect((await fetch(`${origin}/`)).status).toBe(HTTP_STATUS_OK)
    const snapshotResponse = await fetch(`${origin}/snapshot`)
    expect(snapshotResponse.status).toBe(HTTP_STATUS_OK)
    const snapshotJson = (await snapshotResponse.json()) as { readonly connected?: boolean }
    expect(snapshotJson.connected).toBe(true)

    const isWsConnected = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${origin.replace('http:', 'ws:')}/ws`, [WS_SUBPROTOCOL])
      ws.once('open', () => {
        ws.close()
        resolve(true)
      })
      ws.once('error', () => resolve(false))
      ws.once('unexpected-response', () => resolve(false))
    })
    expect(isWsConnected).toBe(true)

    // WebUI's /public/plugin-live2d route MUST continue rejecting unauthenticated requests with 401.
    const webuiUnauthResponse = await publicApp.fetch(new Request(`${STUB_WEBUI_BASE_URL}/`))
    expect(webuiUnauthResponse.status).toBe(HTTP_STATUS_UNAUTHORIZED)
  })

  it('dynamically rebinds port, preserves socket on token-only updates, rolls back failed port rebinds, and stops standalone server on live config updates', async () => {
    const workspace = await createMultiInstanceWorkspace(
      HOT_REBIND_INITIAL_PORT,
      SECONDARY_PORT_MULTI,
    )
    const configService = workspace.kernel.root.config
    await patchPrimaryLive2dConfig(configService, 'Enable standalone server on primary entry', [
      { path: ['entries', 0, 'config', 'standaloneEnabled'], value: true },
      { path: ['entries', 0, 'config', 'host'], value: LOOPBACK_HOST },
      { path: ['entries', 0, 'config', 'port'], value: HOT_REBIND_INITIAL_PORT },
    ])

    await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({ rootDir: workspace.rootDir, entryId: PRIMARY_ENTRY_ID }),
      {
        host: LOOPBACK_HOST,
        port: HOT_REBIND_INITIAL_PORT,
        standaloneEnabled: true,
        autoDownloadSdk: false,
      },
    )

    const live2d = workspace.kernel.root.live2d as Live2dService
    const initialUrl = buildLoopbackUrl(HOT_REBIND_INITIAL_PORT)
    const nextUrl = buildLoopbackUrl(HOT_REBIND_NEXT_PORT)
    expect(live2d.getRendererUrl()).toBe(initialUrl)
    expect((await fetch(initialUrl)).status).toBe(HTTP_STATUS_OK)

    // 1. Hot-rebind to a new port.
    await patchPrimaryLive2dConfig(configService, 'Rebind standalone Live2D port', [
      { path: ['entries', 0, 'config', 'port'], value: HOT_REBIND_NEXT_PORT },
    ])
    await waitForCondition(() => live2d.getRendererUrl() === nextUrl)
    expect((await fetch(nextUrl)).status).toBe(HTTP_STATUS_OK)
    await expect(fetch(initialUrl)).rejects.toThrow()

    // 2. Hot-configure an explicit token -> standalone enforces 401 without closing/re-listening TCP socket.
    const hub = live2d.getWebglHub()
    if (hub === null) {
      throw new Error('Expected active Live2dWebglHub instance')
    }
    const stopStandaloneSpy = vi.spyOn(hub, 'stopStandalone')
    const startStandaloneSpy = vi.spyOn(hub, 'startStandalone')
    const liveWs = new WebSocket(`ws://${LOOPBACK_HOST}:${String(HOT_REBIND_NEXT_PORT)}/ws`, [
      WS_SUBPROTOCOL,
    ])
    cleanupCallbacks.push(async () => {
      if (liveWs.readyState === WebSocket.OPEN || liveWs.readyState === WebSocket.CONNECTING) {
        liveWs.terminate()
      }
    })
    await new Promise<void>((resolve, reject) => {
      liveWs.once('open', () => resolve())
      liveWs.once('error', reject)
    })

    await patchPrimaryLive2dConfig(configService, 'Enable explicit Live2D token', [
      { path: ['entries', 0, 'config', 'token'], value: AUTH_TOKEN },
    ])
    const tokenizedNextUrl = buildLoopbackUrl(
      HOT_REBIND_NEXT_PORT,
      `token=${encodeURIComponent(AUTH_TOKEN)}`,
    )
    await waitForCondition(() => live2d.getRendererUrl() === tokenizedNextUrl)
    expect(stopStandaloneSpy).not.toHaveBeenCalled()
    expect(startStandaloneSpy).not.toHaveBeenCalled()
    expect(hub.boundPort).toBe(HOT_REBIND_NEXT_PORT)
    expect(liveWs.readyState).toBe(WebSocket.OPEN)
    expect((await fetch(nextUrl)).status).toBe(HTTP_STATUS_UNAUTHORIZED)
    expect((await fetch(tokenizedNextUrl)).status).toBe(HTTP_STATUS_OK)
    liveWs.close()

    // 3. Rebind to an occupied port fails safely and rolls back to the previous working listener.
    const releaseOccupiedPort = await occupyLoopbackPort(HOT_REBIND_OCCUPIED_PORT)
    cleanupCallbacks.push(releaseOccupiedPort)
    await patchPrimaryLive2dConfig(configService, 'Attempt rebind to occupied port', [
      { path: ['entries', 0, 'config', 'port'], value: HOT_REBIND_OCCUPIED_PORT },
    ])
    await waitForCondition(
      () =>
        startStandaloneSpy.mock.calls.some(
          ([host, port]) => host === LOOPBACK_HOST && port === HOT_REBIND_OCCUPIED_PORT,
        ) &&
        startStandaloneSpy.mock.calls.some(
          ([host, port]) => host === LOOPBACK_HOST && port === HOT_REBIND_NEXT_PORT,
        ) &&
        hub.boundPort === HOT_REBIND_NEXT_PORT,
    )
    expect(live2d.getRendererUrl()).toBe(tokenizedNextUrl)
    expect((await fetch(tokenizedNextUrl)).status).toBe(HTTP_STATUS_OK)

    // 4. Hot-disable standaloneEnabled -> closes listener and clears standaloneUrl.
    await patchPrimaryLive2dConfig(configService, 'Disable standalone Live2D server', [
      { path: ['entries', 0, 'config', 'standaloneEnabled'], value: false },
    ])
    await waitForCondition(() => live2d.getRendererUrl() === null)
    await expect(fetch(nextUrl)).rejects.toThrow()
  })
})
