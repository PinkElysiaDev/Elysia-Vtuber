import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ConfigServiceImpl,
  createKernel,
  type KernelHandle,
  LogLevel,
  RootChildGroup,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  CUBISM_CORE_JS_FILENAME,
  createLive2dPlugin,
  DYNAMIC_LIVE2D_PORT,
  LIVE2D_PACKAGE_NAME,
  Live2dRenderBackend,
  type Live2dService,
} from '../src/index.ts'

const AUTH_TOKEN = 'live2d-etag-telemetry-token-99'
const LOOPBACK_HOST = '127.0.0.1'
const HARU_MODEL_REL_PATH = 'haru/haru.model3.json'
const TEXTURE_ROUTE_PATH = '/assets/model/haru/textures/body.png'
const WS_SUBPROTOCOL = 'elysia-live2d'
const MODEL3_VERSION = 3
const JSON_INDENT_SPACES = 2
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
const INITIAL_TEXTURE_EDGE = 64
const UPDATED_TEXTURE_EDGE = 128
const HTTP_STATUS_OK = 200
const HTTP_STATUS_NOT_MODIFIED = 304
const CONFIG_SCHEMA_VERSION = 1
const EXPECTED_CACHE_CONTROL = 'private, no-cache'
const ETAG_PATTERN = /^"sha256-[0-9a-f]{16}"$/
const MISMATCHED_ETAG = '"sha256-0000000000000000"'
const DOWNGRADE_LOG_SUBSTRING = 'downgraded Live2D backend'
const MAX_TELEMETRY_REASON_LENGTH = 256
const OVERSIZED_REASON_LENGTH = 320
const POLL_INTERVAL_MS = 10
const WAIT_TIMEOUT_MS = 2_000
const STUB_CUBISM_CORE_JS = 'window.Live2DCubismCore = { Moc: {}, Model: {} };'
const TEST_FPS = 60

interface CapturedLogEntry {
  readonly level?: number
  readonly msg?: string
  readonly sdkAvailable?: boolean
  readonly reason?: string
}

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

function createLogCollector(): {
  readonly entries: CapturedLogEntry[]
  readonly destination: { write(chunk: string): void }
} {
  const entries: CapturedLogEntry[] = []
  return {
    entries,
    destination: {
      write(chunk: string): void {
        for (const line of chunk.split('\n')) {
          const trimmed = line.trim()
          if (trimmed.length === 0) continue
          try {
            entries.push(JSON.parse(trimmed) as CapturedLogEntry)
          } catch {
            // Ignore non-JSON log lines if any appear.
          }
        }
      },
    },
  }
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new Error(`Condition not met within ${String(WAIT_TIMEOUT_MS)}ms`)
}

async function createLive2dTestWorkspace(options: {
  readonly withSdk: boolean
  readonly activeModelPath: string
}): Promise<{
  readonly rootDir: string
  readonly kernel: KernelHandle
  readonly live2d: Live2dService
  readonly logs: CapturedLogEntry[]
}> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-live2d-cache-'))
  const haruDir = path.join(rootDir, 'data', 'models', 'haru')
  const sdkDir = path.join(rootDir, 'data', 'live2d_sdk')
  await mkdir(path.join(haruDir, 'textures'), { recursive: true })
  await mkdir(path.join(rootDir, 'data', 'live2d_bg'), { recursive: true })
  await mkdir(sdkDir, { recursive: true })

  await writeFile(path.join(haruDir, 'haru.moc3'), 'MOC3_BINARY')
  await writeFile(
    path.join(haruDir, 'textures', 'body.png'),
    buildMinimalPng(INITIAL_TEXTURE_EDGE, INITIAL_TEXTURE_EDGE),
  )
  await writeFile(
    path.join(haruDir, 'haru.model3.json'),
    JSON.stringify({
      Version: MODEL3_VERSION,
      FileReferences: { Moc: 'haru.moc3', Textures: ['textures/body.png'] },
    }),
  )
  if (options.withSdk) {
    await writeFile(path.join(sdkDir, CUBISM_CORE_JS_FILENAME), STUB_CUBISM_CORE_JS, 'utf8')
  }

  const configPath = path.join(rootDir, 'elysia.config.json')
  const configDoc = {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    entries: [
      {
        id: 'live2d-test',
        plugin: LIVE2D_PACKAGE_NAME,
        enabled: true,
        config: {
          host: LOOPBACK_HOST,
          port: DYNAMIC_LIVE2D_PORT,
          standaloneEnabled: true,
          autoDownloadSdk: false,
          token: AUTH_TOKEN,
          activeModelPath: options.activeModelPath,
        },
      },
    ],
  }
  await writeFile(configPath, `${JSON.stringify(configDoc, null, JSON_INDENT_SPACES)}\n`, 'utf8')

  const collector = createLogCollector()
  const kernel = createKernel({
    rootDir,
    configPath,
    logLevel: LogLevel.INFO,
    logDestination: collector.destination,
  })
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
    configPath,
    shouldWatchDisk: false,
  })
  await kernel.mountRootChild(RootChildGroup.BUSINESS, createLive2dPlugin({ rootDir }), {
    host: LOOPBACK_HOST,
    port: DYNAMIC_LIVE2D_PORT,
    standaloneEnabled: true,
    autoDownloadSdk: false,
    token: AUTH_TOKEN,
    activeModelPath: options.activeModelPath,
  })

  cleanupCallbacks.push(async () => {
    await kernel.shutdown()
    await rm(rootDir, { recursive: true, force: true })
  })

  return {
    rootDir,
    kernel,
    live2d: kernel.root.live2d as Live2dService,
    logs: collector.entries,
  }
}

async function openAuthenticatedWs(origin: string): Promise<WebSocket> {
  const ws = new WebSocket(`${origin.replace('http:', 'ws:')}/ws`, [
    WS_SUBPROTOCOL,
    `${WS_SUBPROTOCOL}.${AUTH_TOKEN}`,
  ])
  cleanupCallbacks.push(async () => {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.terminate()
    }
  })
  return ws
}

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const cleanup = cleanupCallbacks.pop()
    if (cleanup !== undefined) await cleanup()
  }
})

describe('plugin-live2d ETag caching, initial snapshot readiness & telemetry downgrade guards', () => {
  it('returns strong SHA-256 ETag with Cache-Control: private, no-cache and serves 304 on matching If-None-Match', async () => {
    const { rootDir, live2d } = await createLive2dTestWorkspace({
      withSdk: false,
      activeModelPath: HARU_MODEL_REL_PATH,
    })
    const origin = new URL(live2d.getRendererUrl() as string).origin
    const textureUrl = `${origin}${TEXTURE_ROUTE_PATH}?token=${encodeURIComponent(AUTH_TOKEN)}`

    const initialResponse = await fetch(textureUrl)
    expect(initialResponse.status).toBe(HTTP_STATUS_OK)
    expect(initialResponse.headers.get('cache-control')).toBe(EXPECTED_CACHE_CONTROL)
    const etag = initialResponse.headers.get('etag')
    expect(etag).toMatch(ETAG_PATTERN)

    // Exact strong match -> 304 Not Modified with empty body.
    const notModifiedResponse = await fetch(textureUrl, {
      headers: { 'If-None-Match': etag as string },
    })
    expect(notModifiedResponse.status).toBe(HTTP_STATUS_NOT_MODIFIED)
    expect(notModifiedResponse.headers.get('etag')).toBe(etag)
    expect(notModifiedResponse.headers.get('cache-control')).toBe(EXPECTED_CACHE_CONTROL)
    expect((await notModifiedResponse.arrayBuffer()).byteLength).toBe(0)

    // Weak match and wildcard match -> 304.
    const weakMatchResponse = await fetch(textureUrl, {
      headers: { 'If-None-Match': `W/${etag as string}` },
    })
    expect(weakMatchResponse.status).toBe(HTTP_STATUS_NOT_MODIFIED)

    const wildcardResponse = await fetch(textureUrl, {
      headers: { 'If-None-Match': '*' },
    })
    expect(wildcardResponse.status).toBe(HTTP_STATUS_NOT_MODIFIED)

    // Mismatched ETag -> 200 OK.
    const mismatchResponse = await fetch(textureUrl, {
      headers: { 'If-None-Match': MISMATCHED_ETAG },
    })
    expect(mismatchResponse.status).toBe(HTTP_STATUS_OK)

    // Modifying the file on disk rotates the ETag and returns 200 OK.
    await writeFile(
      path.join(rootDir, 'data', 'models', 'haru', 'textures', 'body.png'),
      buildMinimalPng(UPDATED_TEXTURE_EDGE, UPDATED_TEXTURE_EDGE),
    )
    const updatedResponse = await fetch(textureUrl, {
      headers: { 'If-None-Match': etag as string },
    })
    expect(updatedResponse.status).toBe(HTTP_STATUS_OK)
    const nextEtag = updatedResponse.headers.get('etag')
    expect(nextEtag).toMatch(ETAG_PATTERN)
    expect(nextEtag).not.toBe(etag)
  })

  it('loads configured initial model before opening standalone WS listener so first snapshot has model.loaded=true', async () => {
    const { live2d } = await createLive2dTestWorkspace({
      withSdk: true,
      activeModelPath: HARU_MODEL_REL_PATH,
    })
    const origin = new URL(live2d.getRendererUrl() as string).origin
    const ws = await openAuthenticatedWs(origin)

    const firstFrame = await new Promise<{
      readonly type: string
      readonly state?: {
        readonly backend?: string
        readonly sdkAvailable?: boolean
        readonly model?: { readonly loaded?: boolean; readonly path?: string }
      }
    }>((resolve, reject) => {
      ws.once('message', (raw) => resolve(JSON.parse(String(raw))))
      ws.once('error', reject)
    })

    expect(firstFrame.type).toBe('snapshot')
    expect(firstFrame.state?.model?.loaded).toBe(true)
    expect(firstFrame.state?.model?.path).toBe(HARU_MODEL_REL_PATH)
    expect(firstFrame.state?.sdkAvailable).toBe(true)
    expect(firstFrame.state?.backend).toBe(Live2dRenderBackend.WEBGL_CUBISM)
  })

  it('ignores idle webgl-preview telemetry downgrade, logs capped reason when loaded model downgrades, and restores webgl-cubism on reload', async () => {
    const { live2d, logs } = await createLive2dTestWorkspace({
      withSdk: true,
      activeModelPath: '',
    })
    const origin = new URL(live2d.getRendererUrl() as string).origin
    const ws = await openAuthenticatedWs(origin)
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })

    // 1. Idle state (model.loaded === false): preview telemetry must NOT downgrade or warn.
    expect(live2d.getStatus().loaded).toBe(false)
    ws.send(
      JSON.stringify({
        type: 'client.telemetry',
        fps: TEST_FPS,
        backend: Live2dRenderBackend.WEBGL_PREVIEW,
        reason: 'should-be-ignored-while-idle',
      }),
    )
    await waitForCondition(() => live2d.getStatus().fps === TEST_FPS)
    expect(live2d.getStatus().backend).toBe(Live2dRenderBackend.WEBGL_CUBISM)
    expect(logs.some((entry) => entry.msg?.includes(DOWNGRADE_LOG_SUBSTRING))).toBe(false)

    // 2. Load model and send downgrade telemetry with oversized reason (>256 chars).
    const loadOutcome = await live2d.loadModel(HARU_MODEL_REL_PATH)
    expect(loadOutcome.ok).toBe(true)
    const oversizedReason = `moc3-init-error:${'x'.repeat(OVERSIZED_REASON_LENGTH)}`
    ws.send(
      JSON.stringify({
        type: 'client.telemetry',
        fps: TEST_FPS - 1,
        backend: Live2dRenderBackend.WEBGL_PREVIEW,
        reason: oversizedReason,
      }),
    )

    await waitForCondition(() => live2d.getStatus().backend === Live2dRenderBackend.WEBGL_PREVIEW)
    const downgradeLog = logs.find((entry) => entry.msg?.includes(DOWNGRADE_LOG_SUBSTRING))
    expect(downgradeLog).toBeDefined()
    expect(downgradeLog?.sdkAvailable).toBe(true)
    expect(downgradeLog?.reason).toBe(oversizedReason.slice(0, MAX_TELEMETRY_REASON_LENGTH))
    expect(downgradeLog?.reason?.length).toBe(MAX_TELEMETRY_REASON_LENGTH)

    // 3. Reloading the model restores backend to webgl-cubism when SDK is available.
    await live2d.reloadModel()
    expect(live2d.getStatus().backend).toBe(Live2dRenderBackend.WEBGL_CUBISM)
  })
})
