import { access, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ConfigServiceImpl,
  createKernel,
  type KernelHandle,
  projectPluginConfigSchema,
  RootChildGroup,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CUBISM_CORE_JS_FILENAME,
  createLive2dPlugin,
  DEFAULT_CUBISM_CORE_URL,
  DEFAULT_LIVE2D_SDK_DIR,
  ensureCubismCoreSdk,
  isValidCubismCoreScript,
  LIVE2D_PACKAGE_NAME,
  Live2dPluginConfig,
  Live2dRenderBackend,
  type Live2dSdkFetchFn,
  type Live2dService,
  MAX_CUBISM_CORE_JS_BYTES,
} from '../src/index.ts'

const AUTH_TOKEN = 'live2d-sdk-fetcher-test-token'
const LIVE2D_ENTRY_ID = 'live2d-main'
const CUSTOM_SDK_DIR = 'custom/cubism_cache'
const MIRROR_CUBISM_URL = 'https://mirror.example.internal/live2dcubismcore.min.js'
const VALID_CUBISM_SCRIPT = '/* test */ window.Live2DCubismCore = { Moc: {}, Model: {} };'
const PNG_SIGNATURE_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const HTTP_STATUS_OK = 200
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_INTERNAL_ERROR = 500
const CONCURRENT_FETCH_DELAY_MS = 40
const CONCURRENT_DOWNLOAD_COUNT = 3
const UI_GROUP_ORDER_MODEL = 10
const UI_GROUP_ORDER_STAGE = 20
const UI_GROUP_ORDER_SERVER = 30

const cleanupCallbacks: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const cleanup = cleanupCallbacks.pop()
    if (cleanup !== undefined) await cleanup()
  }
})

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'elysia-live2d-sdk-'))
  cleanupCallbacks.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

interface Live2dKernelWorkspace {
  readonly rootDir: string
  readonly kernel: KernelHandle
}

async function createLive2dKernelWorkspace(): Promise<Live2dKernelWorkspace> {
  const rootDir = await createTempDir()
  const configPath = path.join(rootDir, 'elysia.config.json')
  await writeFile(
    configPath,
    JSON.stringify({
      schemaVersion: 1,
      entries: [
        {
          id: LIVE2D_ENTRY_ID,
          plugin: LIVE2D_PACKAGE_NAME,
          enabled: true,
          config: {
            port: 0,
            standaloneEnabled: true,
          },
        },
      ],
    }),
    'utf8',
  )
  const kernel = createKernel({ rootDir, configPath })
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
    configPath,
    shouldWatchDisk: false,
  })
  cleanupCallbacks.push(async () => {
    await kernel.shutdown()
  })
  return { rootDir, kernel }
}

async function mountLive2dService(
  workspace: Live2dKernelWorkspace,
  options: {
    readonly sdkFetchFn: Live2dSdkFetchFn
    readonly entryId?: string
    readonly sdkDir?: string
    readonly cubismCoreUrl?: string
  },
): Promise<Live2dService> {
  await workspace.kernel.mountRootChild(
    RootChildGroup.BUSINESS,
    createLive2dPlugin({
      rootDir: workspace.rootDir,
      entryId: options.entryId,
      sdkFetchFn: options.sdkFetchFn,
    }),
    {
      port: 0,
      standaloneEnabled: true,
      token: AUTH_TOKEN,
      ...(options.sdkDir !== undefined ? { sdkDir: options.sdkDir } : {}),
      ...(options.cubismCoreUrl !== undefined ? { cubismCoreUrl: options.cubismCoreUrl } : {}),
    },
  )
  return workspace.kernel.root.live2d as Live2dService
}

async function fetchServedCubismSdk(live2d: Live2dService): Promise<Response> {
  const origin = new URL(live2d.getRendererUrl() as string).origin
  return fetch(`${origin}/sdk/${CUBISM_CORE_JS_FILENAME}?token=${encodeURIComponent(AUTH_TOKEN)}`)
}

function readFieldMeta(field: { readonly meta?: () => unknown }): Record<string, unknown> {
  return (field.meta?.() ?? {}) as Record<string, unknown>
}

describe('Live2dPluginConfig schema defaults & WebUI metadata', () => {
  it('enables autoDownloadSdk by default, tucks SDK fields into advanced settings, validates URL protocols, and preserves canonical uiGroups', () => {
    const defaults = Live2dPluginConfig.parse({})
    expect(defaults.autoDownloadSdk).toBe(true)
    expect(defaults.cubismCoreUrl).toBe(DEFAULT_CUBISM_CORE_URL)
    expect(defaults.sdkDir).toBe(DEFAULT_LIVE2D_SDK_DIR)

    expect(
      Live2dPluginConfig.safeParse({ cubismCoreUrl: 'ftp://example.com/core.js' }).success,
    ).toBe(false)
    expect(Live2dPluginConfig.safeParse({ cubismCoreUrl: 'file:///tmp/core.js' }).success).toBe(
      false,
    )
    expect(
      Live2dPluginConfig.safeParse({
        cubismCoreUrl: 'http://127.0.0.1:8080/live2dcubismcore.min.js',
      }).success,
    ).toBe(true)

    expect(readFieldMeta(Live2dPluginConfig.shape.sdkDir).advanced).toBe(true)
    expect(readFieldMeta(Live2dPluginConfig.shape.autoDownloadSdk).advanced).toBe(true)
    expect(readFieldMeta(Live2dPluginConfig.shape.cubismCoreUrl).advanced).toBe(true)
    expect(readFieldMeta(Live2dPluginConfig.shape.cubismCoreUrl).visibleWhen).toEqual({
      field: 'autoDownloadSdk',
      eq: true,
    })

    expect(readFieldMeta(Live2dPluginConfig.shape.port).widget).toBe('number')
    expect(readFieldMeta(Live2dPluginConfig.shape.lipSyncGain).visibleWhen).toEqual({
      field: 'lipSyncEnabled',
      eq: true,
    })

    const stageShape = Live2dPluginConfig.shape.stage.unwrap().shape
    expect(readFieldMeta(stageShape.windX).widget).toBe('number')
    expect(readFieldMeta(stageShape.bgColor).visibleWhen).toEqual({
      field: 'bgMode',
      eq: 'color',
    })
    expect(readFieldMeta(stageShape.bgAlpha).visibleWhen).toEqual({
      field: 'bgMode',
      in: ['color', 'image'],
    })
    expect(readFieldMeta(stageShape.bgImage).visibleWhen).toEqual({
      field: 'bgMode',
      eq: 'image',
    })

    const projected = projectPluginConfigSchema(Live2dPluginConfig)
    expect(projected.uiGroups).toEqual([
      { id: 'model', title: '模型资源', order: UI_GROUP_ORDER_MODEL },
      { id: 'stage', title: '舞台、变换与口型同步', order: UI_GROUP_ORDER_STAGE },
      {
        id: 'server',
        title: 'WebGL 服务与安全令牌',
        order: UI_GROUP_ORDER_SERVER,
      },
    ])

    const propertyKeys = Object.keys(
      (projected.jsonSchema as { properties: Record<string, unknown> }).properties,
    )
    const standaloneIndex = propertyKeys.indexOf('standaloneEnabled')
    const hostIndex = propertyKeys.indexOf('host')
    const portIndex = propertyKeys.indexOf('port')
    expect(standaloneIndex).toBeGreaterThanOrEqual(0)
    expect(standaloneIndex).toBeLessThan(hostIndex)
    expect(standaloneIndex).toBeLessThan(portIndex)
  })
})

describe('ensureCubismCoreSdk & Live2dService auto-fetch persistence', () => {
  it('validates Cubism Core script signatures and rejects HTML or oversized payloads', () => {
    expect(isValidCubismCoreScript(Buffer.from(VALID_CUBISM_SCRIPT))).toBe(true)
    expect(
      isValidCubismCoreScript(Buffer.from('<!doctype html><html>Live2DCubismCore</html>')),
    ).toBe(false)
    expect(isValidCubismCoreScript(Buffer.from('console.log("wrong")'))).toBe(false)
    expect(isValidCubismCoreScript(Buffer.from('short'))).toBe(false)
    expect(isValidCubismCoreScript(Buffer.from(PNG_SIGNATURE_BYTES))).toBe(false)
  })

  it('auto-downloads to default sdkDir, serves /sdk/live2dcubismcore.min.js with 200, upgrades backend to webgl-cubism, and hits disk cache on reload', async () => {
    const workspace = await createLive2dKernelWorkspace()
    let fetchCount = 0
    const mockFetch: Live2dSdkFetchFn = async (input) => {
      fetchCount += 1
      expect(String(input)).toBe(DEFAULT_CUBISM_CORE_URL)
      return new Response(VALID_CUBISM_SCRIPT, {
        status: HTTP_STATUS_OK,
        headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
      })
    }

    const live2d = await mountLive2dService(workspace, {
      entryId: LIVE2D_ENTRY_ID,
      sdkFetchFn: mockFetch,
    })
    expect(fetchCount).toBe(1)
    expect(live2d.getStatus().backend).toBe(Live2dRenderBackend.WEBGL_CUBISM)
    expect(live2d.getStatus().features).toContain('cubism-core-js')
    expect(live2d.getWebglState().sdkAvailable).toBe(true)

    const persistedPath = path.join(
      workspace.rootDir,
      DEFAULT_LIVE2D_SDK_DIR,
      CUBISM_CORE_JS_FILENAME,
    )
    expect(await readFile(persistedPath, 'utf8')).toBe(VALID_CUBISM_SCRIPT)

    const sdkResponse = await fetchServedCubismSdk(live2d)
    expect(sdkResponse.status).toBe(HTTP_STATUS_OK)
    expect(await sdkResponse.text()).toContain('Live2DCubismCore')

    // Subsequent cache probe MUST NOT hit the network again.
    const cachedResult = await ensureCubismCoreSdk({
      sdkDir: path.join(workspace.rootDir, DEFAULT_LIVE2D_SDK_DIR),
      url: DEFAULT_CUBISM_CORE_URL,
      autoDownloadSdk: true,
      fetchFn: mockFetch,
    })
    expect(cachedResult.isAvailable).toBe(true)
    expect(cachedResult.source).toBe('cache')
    expect(fetchCount).toBe(1)
  })

  it('deduplicates concurrent downloads for the same target path to a single fetch call', async () => {
    const sdkDir = path.join(await createTempDir(), 'sdk')
    let fetchCount = 0
    const slowFetch: Live2dSdkFetchFn = async () => {
      fetchCount += 1
      await new Promise((resolve) => setTimeout(resolve, CONCURRENT_FETCH_DELAY_MS))
      return new Response(VALID_CUBISM_SCRIPT, { status: HTTP_STATUS_OK })
    }

    const outcomes = await Promise.all(
      Array.from({ length: CONCURRENT_DOWNLOAD_COUNT }, () =>
        ensureCubismCoreSdk({
          sdkDir,
          url: MIRROR_CUBISM_URL,
          autoDownloadSdk: true,
          fetchFn: slowFetch,
        }),
      ),
    )

    expect(fetchCount).toBe(1)
    for (const outcome of outcomes) {
      expect(outcome.isAvailable).toBe(true)
      expect(outcome.source).toBe('downloaded')
    }
  })

  it('rejects captive-portal HTML, HTTP 404/500, oversized bodies, and network errors without leaving temp or corrupt files, degrading gracefully to webgl-preview', async () => {
    const baseDir = await createTempDir()
    const scenarios: readonly { readonly name: string; readonly fetchFn: Live2dSdkFetchFn }[] = [
      {
        name: 'html',
        fetchFn: async () =>
          new Response('<html>Captive Portal Login</html>', { status: HTTP_STATUS_OK }),
      },
      {
        name: 'http-404',
        fetchFn: async () =>
          new Response('Not Found', { status: HTTP_STATUS_NOT_FOUND, statusText: 'Not Found' }),
      },
      {
        name: 'http-500',
        fetchFn: async () =>
          new Response('Server Error', {
            status: HTTP_STATUS_INTERNAL_ERROR,
            statusText: 'Internal',
          }),
      },
      {
        name: 'oversized-header',
        fetchFn: async () =>
          new Response(VALID_CUBISM_SCRIPT, {
            status: HTTP_STATUS_OK,
            headers: { 'Content-Length': String(MAX_CUBISM_CORE_JS_BYTES + 1) },
          }),
      },
      {
        name: 'oversized-stream',
        fetchFn: async () => {
          const chunk = new Uint8Array(MAX_CUBISM_CORE_JS_BYTES + 1)
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(chunk)
              controller.close()
            },
          })
          return new Response(stream, { status: HTTP_STATUS_OK })
        },
      },
      {
        name: 'network-error',
        fetchFn: async () => {
          throw new Error('ECONNREFUSED')
        },
      },
    ]

    for (const scenario of scenarios) {
      const sdkDir = path.join(baseDir, scenario.name)
      const outcome = await ensureCubismCoreSdk({
        sdkDir,
        url: MIRROR_CUBISM_URL,
        autoDownloadSdk: true,
        fetchFn: scenario.fetchFn,
      })
      expect(outcome.isAvailable, scenario.name).toBe(false)
      expect(outcome.source, scenario.name).toBe('none')
      expect(outcome.failureReason, scenario.name).toBeTruthy()
      await expect(access(path.join(sdkDir, CUBISM_CORE_JS_FILENAME))).rejects.toThrow()
      const dirEntries = await readdir(sdkDir).catch(() => [])
      expect(dirEntries, `${scenario.name} should leave zero temp files`).toEqual([])
    }

    const workspace = await createLive2dKernelWorkspace()
    const live2d = await mountLive2dService(workspace, {
      sdkFetchFn: async () => {
        throw new Error('offline')
      },
    })
    expect(live2d.getStatus().backend).toBe(Live2dRenderBackend.WEBGL_PREVIEW)
    expect(live2d.getWebglState().sdkAvailable).toBe(false)
  })

  it('downloads into custom sdkDir override and serves /sdk/live2dcubismcore.min.js from it', async () => {
    const workspace = await createLive2dKernelWorkspace()
    const mockFetch: Live2dSdkFetchFn = async (input) => {
      expect(String(input)).toBe(MIRROR_CUBISM_URL)
      return new Response(VALID_CUBISM_SCRIPT, { status: HTTP_STATUS_OK })
    }

    const live2d = await mountLive2dService(workspace, {
      sdkFetchFn: mockFetch,
      sdkDir: CUSTOM_SDK_DIR,
      cubismCoreUrl: MIRROR_CUBISM_URL,
    })
    expect(live2d.getStatus().backend).toBe(Live2dRenderBackend.WEBGL_CUBISM)
    const customPath = path.join(workspace.rootDir, CUSTOM_SDK_DIR, CUBISM_CORE_JS_FILENAME)
    expect(await readFile(customPath, 'utf8')).toBe(VALID_CUBISM_SCRIPT)

    const sdkResponse = await fetchServedCubismSdk(live2d)
    expect(sdkResponse.status).toBe(HTTP_STATUS_OK)
    expect(await sdkResponse.text()).toBe(VALID_CUBISM_SCRIPT)
  })
})
