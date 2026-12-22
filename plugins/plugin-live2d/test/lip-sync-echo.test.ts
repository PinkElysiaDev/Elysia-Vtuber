import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ConfigServiceImpl,
  type Context,
  createKernel,
  type Disposable,
  type KernelHandle,
  RootChildGroup,
  Service,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { type RawData } from 'ws'
import {
  type AudioLevelsFrameLike,
  type AudioLevelsSeam,
  createLive2dPlugin,
  LIVE2D_EVENT_MODEL_LOADED,
  LIVE2D_EVENT_STAGE_CHANGED,
  LIVE2D_EXPRESS_TOOL_NAME,
  LIVE2D_PACKAGE_NAME,
  LIVE2D_PUBLIC_BASE_PATH,
  LIVE2D_STATUS_TOOL_NAME,
  LIVE2D_WEBUI_SLOT_ID,
  LipSyncProcessor,
  Live2dErrorCode,
  Live2dRenderBackend,
  type Live2dStageChangedEvent,
  type Live2dWebglPushFrame,
  type WebuiLive2dRpcSpecLike,
  type WebuiLive2dSeam,
  type WebuiLive2dSlotLike,
} from '../src/index.ts'

const AUTH_TOKEN = 'live2d-webgl-test-token-99'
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
const SAMPLE_PNG_EDGE = 256

const FRAME_INTERVAL_MS = 33
const SUB_DEBOUNCE_DELTA_MS = 10
const SILENCE_WATCHDOG_MS = 45
const WRITEBACK_DEBOUNCE_MS = 40
const LONG_DEBOUNCE_MS = 200
const POLL_INTERVAL_MS = 10
const DEFAULT_WAIT_MS = 1_500
const LIVE2D_ENTRY_ID = 'live2d-main'
const UNRELATED_ENTRY_ID = 'unrelated-plugin'

const FIRST_DRAG_X = 120
const FIRST_DRAG_Y = 140
const SECOND_DRAG_X = 220
const SECOND_DRAG_Y = 260
const FINAL_DRAG_X = 340
const FINAL_DRAG_Y = 410
const RACE_DRAG_X = 555
const RACE_DRAG_Y = 666
const UPDATED_LIP_SYNC_GAIN = 2.4
const EXTERNAL_WINDOW_X = 88
const EXTERNAL_WINDOW_Y = 96
const STAGE_WIND_X = 0.75
const MODEL3_VERSION = 3
const JSON_INDENT_SPACES = 2
const WS_CLOSE_SETTLE_MS = 20
const TEST_LIP_SYNC_GAIN = 1.8
const TEST_DELTA_THRESHOLD = 0.02
const SILENCE_DECAY_STEPS = 20
const INITIAL_FRAME_TS_MS = 1_000
const WATCHDOG_FRAME_TS_MS = 2_000
const AUDIO_FRAME_TS_MS = 5_000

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

function decodeRawWsFrame(raw: RawData): string {
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString('utf8')
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8')
  return Buffer.from(raw).toString('utf8')
}

async function writeSampleModelFixture(rootDir: string): Promise<void> {
  const haruDir = path.join(rootDir, 'data', 'models', 'haru')
  await mkdir(path.join(haruDir, 'textures'), { recursive: true })
  await mkdir(path.join(haruDir, 'expressions'), { recursive: true })
  await mkdir(path.join(haruDir, 'motions'), { recursive: true })
  await mkdir(path.join(rootDir, 'data', 'live2d_bg'), { recursive: true })
  await writeFile(path.join(haruDir, 'haru.moc3'), 'MOC3_DATA')
  await writeFile(
    path.join(haruDir, 'textures', 'body.png'),
    buildMinimalPng(SAMPLE_PNG_EDGE, SAMPLE_PNG_EDGE),
  )
  await writeFile(
    path.join(haruDir, 'expressions', 'happy.exp3.json'),
    '{"Type":"Live2D Expression"}',
  )
  await writeFile(
    path.join(haruDir, 'expressions', 'blush.exp3.json'),
    '{"Type":"Live2D Expression"}',
  )
  await writeFile(path.join(haruDir, 'motions', 'wave.motion3.json'), '{"Version":3}')
  await writeFile(
    path.join(haruDir, 'haru.model3.json'),
    JSON.stringify({
      Version: MODEL3_VERSION,
      FileReferences: {
        Moc: 'haru.moc3',
        Textures: ['textures/body.png'],
        Expressions: [{ Name: 'happy', File: 'expressions/happy.exp3.json' }],
        Motions: { Tap: [{ Name: 'wave', File: 'motions/wave.motion3.json' }] },
      },
    }),
  )
}

async function createLive2dTestWorkspace(options?: {
  readonly includeConfigEntry?: boolean
}): Promise<{
  readonly rootDir: string
  readonly configPath: string
  readonly kernel: KernelHandle
}> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-live2d-webgl-'))
  await writeSampleModelFixture(rootDir)

  const configPath = path.join(rootDir, 'elysia.config.json')
  const entriesBlock =
    options?.includeConfigEntry === false
      ? '[]'
      : JSON.stringify(
          [
            {
              id: LIVE2D_ENTRY_ID,
              plugin: LIVE2D_PACKAGE_NAME,
              enabled: true,
              config: {
                port: 0,
                standaloneEnabled: true,
                interactionLocked: false,
                transform: {
                  scale: 1,
                  offsetX: 0,
                  offsetY: 0,
                },
              },
            },
            {
              id: UNRELATED_ENTRY_ID,
              plugin: '@elysia-ai/plugin-tools-core',
              enabled: true,
              config: { sampleFlag: 'initial' },
            },
          ],
          null,
          JSON_INDENT_SPACES,
        )

  const rawJsonc = `// Preserve this live2d test comment\n{\n  "schemaVersion": 1,\n  "entries": ${entriesBlock}\n}\n`
  await writeFile(configPath, rawJsonc, 'utf8')

  const kernel = createKernel({ rootDir, configPath })
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
    configPath,
    shouldWatchDisk: false,
  })

  cleanupCallbacks.push(async () => {
    await kernel.shutdown()
    await rm(rootDir, { recursive: true, force: true })
  })

  return { rootDir, configPath, kernel }
}

async function connectWebglViewerWs(
  rendererUrl: string,
  token: string,
): Promise<{
  readonly socket: WebSocket
  readonly frames: Live2dWebglPushFrame[]
  close(): Promise<void>
}> {
  const parsed = new URL(rendererUrl)
  const wsUrl = `ws://${parsed.host}/ws`
  const frames: Live2dWebglPushFrame[] = []
  const socket = new WebSocket(wsUrl, ['elysia-live2d', `elysia-live2d.${token}`])
  socket.on('message', (rawFrame) => {
    frames.push(JSON.parse(decodeRawWsFrame(rawFrame)) as Live2dWebglPushFrame)
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', reject)
  })
  await waitForCondition(() => frames.some((frame) => frame.type === 'snapshot'))
  return {
    socket,
    frames,
    async close() {
      if (socket.readyState === WebSocket.OPEN) socket.close()
      await new Promise((resolve) => setTimeout(resolve, WS_CLOSE_SETTLE_MS))
    },
  }
}

function sendStageChangedFrame(
  socket: WebSocket,
  patch: {
    readonly transform?: Record<string, number>
    readonly stage?: Record<string, number>
  },
): void {
  socket.send(JSON.stringify({ type: 'stage.changed', ...patch }))
}

function readPersistedLive2dConfig(kernel: KernelHandle): {
  readonly transform?: Record<string, unknown>
  readonly stage?: Record<string, unknown>
} {
  const entry = kernel.root.config
    .getSnapshot()
    .data.entries.find((candidate) => candidate.id === LIVE2D_ENTRY_ID)
  return (
    (entry?.config as {
      readonly transform?: Record<string, unknown>
      readonly stage?: Record<string, unknown>
    }) ?? {}
  )
}

function createMockOptionalServices() {
  const audioListeners = new Set<(frame: AudioLevelsFrameLike) => void>()
  const registeredCommands = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
  const registeredTools = new Map<
    string,
    {
      execute: (args: Record<string, unknown>, ctx: unknown) => Promise<{ readonly ok: boolean }>
    }
  >()
  const registeredRpcs = new Map<string, WebuiLive2dRpcSpecLike>()
  const registeredSlots: WebuiLive2dSlotLike[] = []
  const registeredPublicApps: string[] = []

  class MockAudioService extends Service implements AudioLevelsSeam {
    static readonly provide = 'audio' as const
    constructor(ctx: Context) {
      super(ctx, 'audio')
    }
    subscribeLevels(listener: (frame: AudioLevelsFrameLike) => void): Disposable {
      audioListeners.add(listener)
      return () => {
        audioListeners.delete(listener)
      }
    }
  }

  class MockCommandsService extends Service {
    static readonly provide = 'commands' as const
    constructor(ctx: Context) {
      super(ctx, 'commands')
    }
    register(spec: {
      readonly name: string
      readonly handler: (inv: { readonly args: Record<string, unknown> }) => Promise<unknown>
    }): Disposable {
      registeredCommands.set(spec.name, (args) => spec.handler({ args }))
      return () => registeredCommands.delete(spec.name)
    }
  }

  class MockAgentService extends Service {
    static readonly provide = 'agent' as const
    constructor(ctx: Context) {
      super(ctx, 'agent')
    }
    registerTool(entry: {
      readonly name: string
      readonly execute: (
        args: Record<string, unknown>,
        ctx: unknown,
      ) => Promise<{ readonly ok: boolean }>
    }): Disposable {
      registeredTools.set(entry.name, entry)
      return () => registeredTools.delete(entry.name)
    }
  }

  class MockWebuiService extends Service implements WebuiLive2dSeam {
    static readonly provide = 'webui' as const
    constructor(ctx: Context) {
      super(ctx, 'webui')
    }
    registerRpc<TInput, TOutput>(spec: WebuiLive2dRpcSpecLike<TInput, TOutput>): Disposable {
      const key = `${spec.namespace}/${spec.method}`
      registeredRpcs.set(key, spec as WebuiLive2dRpcSpecLike)
      return () => registeredRpcs.delete(key)
    }
    registerSlot(slot: WebuiLive2dSlotLike): Disposable {
      registeredSlots.push(slot)
      return () => {
        const slotIndex = registeredSlots.indexOf(slot)
        if (slotIndex >= 0) registeredSlots.splice(slotIndex, 1)
      }
    }
    registerPublicApp(basePath: string): Disposable {
      registeredPublicApps.push(basePath)
      return () => {
        const appIndex = registeredPublicApps.indexOf(basePath)
        if (appIndex >= 0) registeredPublicApps.splice(appIndex, 1)
      }
    }
  }

  return {
    audioListeners,
    registeredCommands,
    registeredTools,
    registeredRpcs,
    registeredSlots,
    registeredPublicApps,
    MockAudioService,
    MockCommandsService,
    MockAgentService,
    MockWebuiService,
  }
}

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const cleanup = cleanupCallbacks.pop()
    if (cleanup !== undefined) await cleanup()
  }
})

describe('LipSyncProcessor: 30Hz smoothing, voice-bus priority & silence zeroing', () => {
  it('prioritizes voice bus over loud music, smooths attack/release, filters jitter, and zeroes on silence', () => {
    const emitted: number[] = []
    const processor = new LipSyncProcessor({
      gain: TEST_LIP_SYNC_GAIN,
      minIntervalMs: FRAME_INTERVAL_MS,
      deltaThreshold: TEST_DELTA_THRESHOLD,
      silenceHoldMs: 0,
      onMouthOpenY: (value) => emitted.push(value),
    })

    const musicOnlyVal = processor.processFrame({
      music: { rms: 0.95, peak: 1 },
      voice: { rms: 0, peak: 0 },
      ts: INITIAL_FRAME_TS_MS,
    })
    expect(musicOnlyVal).toBe(0)
    expect(emitted).toEqual([])

    const openFirst = processor.processFrame({
      music: { rms: 0.2, peak: 0.3 },
      voice: { rms: 0.4, peak: 0.5 },
      ts: INITIAL_FRAME_TS_MS,
    })
    expect(openFirst).toBeGreaterThan(0.3)
    expect(emitted).toHaveLength(1)

    processor.processFrame({
      music: { rms: 0.2, peak: 0.3 },
      voice: { rms: 0.6, peak: 0.7 },
      ts: INITIAL_FRAME_TS_MS + SUB_DEBOUNCE_DELTA_MS,
    })
    expect(emitted).toHaveLength(1)

    processor.processFrame({
      music: { rms: 0.2, peak: 0.3 },
      voice: { rms: 0.6, peak: 0.7 },
      ts: INITIAL_FRAME_TS_MS + FRAME_INTERVAL_MS,
    })
    expect(emitted).toHaveLength(2)

    let ts = INITIAL_FRAME_TS_MS + FRAME_INTERVAL_MS * 2
    for (let step = 0; step < SILENCE_DECAY_STEPS; step += 1) {
      processor.processFrame({ music: { rms: 0.9, peak: 1 }, voice: { rms: 0, peak: 0 }, ts })
      ts += FRAME_INTERVAL_MS
    }
    expect(processor.currentMouthOpenY).toBe(0)
    expect(emitted.at(-1)).toBe(0)
    expect(emitted.filter((mouthValue) => mouthValue === 0)).toHaveLength(1)
  })

  it('auto-zeroes an open mouth after silenceHoldMs when frames pause', async () => {
    const emitted: number[] = []
    const processor = new LipSyncProcessor({
      silenceHoldMs: SILENCE_WATCHDOG_MS,
      onMouthOpenY: (value) => emitted.push(value),
    })

    processor.processFrame({
      music: { rms: 0, peak: 0 },
      voice: { rms: 0.5, peak: 0.6 },
      ts: WATCHDOG_FRAME_TS_MS,
    })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toBeGreaterThan(0)

    await waitForCondition(() => emitted.at(-1) === 0)
    expect(processor.currentMouthOpenY).toBe(0)
    processor.dispose()
  })
})

describe('Live2dService: interactive drag L0 silent writeback & zero echo suppression', () => {
  it('coalesces rapid WebGL client stage.changed drags into one L0 config patch with zero echo, while forwarding external edits', async () => {
    const workspace = await createLive2dTestWorkspace({ includeConfigEntry: true })
    await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({
        rootDir: workspace.rootDir,
        entryId: LIVE2D_ENTRY_ID,
        writebackDebounceMs: WRITEBACK_DEBOUNCE_MS,
      }),
      {
        port: 0,
        standaloneEnabled: true,
        autoDownloadSdk: false,
        token: AUTH_TOKEN,
      },
    )

    const live2d = workspace.kernel.root.live2d
    const rendererUrl = live2d.getRendererUrl()
    expect(rendererUrl).not.toBeNull()
    const viewer = await connectWebglViewerWs(rendererUrl as string, AUTH_TOKEN)
    cleanupCallbacks.push(() => viewer.close())

    const stageEvents: Live2dStageChangedEvent[] = []
    workspace.kernel.root.on(LIVE2D_EVENT_STAGE_CHANGED, (event) => stageEvents.push(event))

    let reconciledCount = 0
    workspace.kernel.root.on('config/reconciled', () => {
      reconciledCount += 1
    })

    viewer.frames.length = 0
    sendStageChangedFrame(viewer.socket, {
      transform: { offsetX: FIRST_DRAG_X, offsetY: FIRST_DRAG_Y },
    })
    sendStageChangedFrame(viewer.socket, {
      transform: { offsetX: SECOND_DRAG_X, offsetY: SECOND_DRAG_Y },
    })
    sendStageChangedFrame(viewer.socket, {
      transform: { offsetX: FINAL_DRAG_X, offsetY: FINAL_DRAG_Y },
    })
    sendStageChangedFrame(viewer.socket, { stage: { windX: STAGE_WIND_X } })

    await waitForCondition(() => reconciledCount === 1)
    expect(stageEvents).toHaveLength(4)

    const persistedConfig = readPersistedLive2dConfig(workspace.kernel)
    expect(persistedConfig.transform?.offsetX).toBe(FINAL_DRAG_X)
    expect(persistedConfig.transform?.offsetY).toBe(FINAL_DRAG_Y)
    expect(persistedConfig.stage?.windX).toBe(STAGE_WIND_X)

    const persistedText = await readFile(workspace.configPath, 'utf8')
    expect(persistedText).toContain('// Preserve this live2d test comment')

    // Zero stage echoes sent back to WebGL clients for our own silent writeback.
    expect(viewer.frames.filter((frame) => frame.type === 'stage')).toHaveLength(0)

    // External admin config patch MUST push updated stage/transform/interactionLocked state to WebGL clients!
    const snapshot = workspace.kernel.root.config.getSnapshot()
    await workspace.kernel.root.config.patch({
      expectedRev: snapshot.rev,
      actor: 'webui:admin',
      summary: 'Admin repositioned Live2D viewport and locked interaction',
      edits: [
        { path: ['entries', 0, 'config', 'transform', 'offsetX'], value: EXTERNAL_WINDOW_X },
        { path: ['entries', 0, 'config', 'transform', 'offsetY'], value: EXTERNAL_WINDOW_Y },
        { path: ['entries', 0, 'config', 'interactionLocked'], value: true },
      ],
    })

    await waitForCondition(() =>
      viewer.frames.some(
        (frame) =>
          frame.type === 'stage' &&
          frame.transform.offsetX === EXTERNAL_WINDOW_X &&
          frame.transform.offsetY === EXTERNAL_WINDOW_Y &&
          frame.interactionLocked === true,
      ),
    )
  })

  it('prevents echo snap-back when unrelated entries or sibling fields patch during the drag debounce window, and blocks bgImage traversal under transparent mode', async () => {
    const workspace = await createLive2dTestWorkspace({ includeConfigEntry: true })
    await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({
        rootDir: workspace.rootDir,
        entryId: LIVE2D_ENTRY_ID,
        writebackDebounceMs: LONG_DEBOUNCE_MS,
      }),
      {
        port: 0,
        standaloneEnabled: true,
        autoDownloadSdk: false,
        token: AUTH_TOKEN,
      },
    )

    const live2d = workspace.kernel.root.live2d
    const viewer = await connectWebglViewerWs(live2d.getRendererUrl() as string, AUTH_TOKEN)
    cleanupCallbacks.push(() => viewer.close())
    viewer.frames.length = 0

    sendStageChangedFrame(viewer.socket, {
      transform: { offsetX: RACE_DRAG_X, offsetY: RACE_DRAG_Y },
    })
    await waitForCondition(() => live2d.getParametersSnapshot().transform.offsetX === RACE_DRAG_X)

    const revBeforeUnrelated = workspace.kernel.root.config.getSnapshot().rev
    await workspace.kernel.root.config.patch({
      expectedRev: revBeforeUnrelated,
      actor: 'webui:admin',
      summary: 'Update unrelated plugin config',
      edits: [{ path: ['entries', 1, 'config', 'sampleFlag'], value: 'changed' }],
    })

    const revBeforeSibling = workspace.kernel.root.config.getSnapshot().rev
    await workspace.kernel.root.config.patch({
      expectedRev: revBeforeSibling,
      actor: 'webui:admin',
      summary: 'Adjust lipSyncGain while dragging canvas',
      edits: [{ path: ['entries', 0, 'config', 'lipSyncGain'], value: UPDATED_LIP_SYNC_GAIN }],
    })

    expect(viewer.frames.filter((frame) => frame.type === 'stage')).toHaveLength(0)
    expect(live2d.getParametersSnapshot().transform.offsetX).toBe(RACE_DRAG_X)
    expect(live2d.getParametersSnapshot().transform.offsetY).toBe(RACE_DRAG_Y)

    await waitForCondition(() => {
      const persistedTransform = readPersistedLive2dConfig(workspace.kernel).transform
      return (
        persistedTransform?.offsetX === RACE_DRAG_X && persistedTransform?.offsetY === RACE_DRAG_Y
      )
    })
    expect(viewer.frames.filter((frame) => frame.type === 'stage')).toHaveLength(0)

    await expect(live2d.applyStage({ bgImage: '../../etc/passwd' })).rejects.toMatchObject({
      code: Live2dErrorCode.PATH_ESCAPE,
    })
  })
})

describe('Live2dService: WebGL streaming, isolated optional addons & security checks', () => {
  it('runs standalone without optional services, dynamically activates/disposes audio/commands/agent/webui addons, and streams lip-sync over WS', async () => {
    const workspace = await createLive2dTestWorkspace({ includeConfigEntry: false })
    await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createLive2dPlugin({
        rootDir: workspace.rootDir,
        lipSyncMinIntervalMs: 0,
        lipSyncDeltaThreshold: 0.01,
        lipSyncSilenceHoldMs: 0,
      }),
      {
        port: 0,
        standaloneEnabled: true,
        autoDownloadSdk: false,
        token: AUTH_TOKEN,
        emotionMap: { joy: { expression: 'happy', motion: 'wave' } },
      },
    )

    const live2d = workspace.kernel.root.live2d
    expect(live2d.connected).toBe(true)
    expect(live2d.getStatus().backend).toBe(Live2dRenderBackend.WEBGL_PREVIEW)

    const viewer = await connectWebglViewerWs(live2d.getRendererUrl() as string, AUTH_TOKEN)
    cleanupCallbacks.push(() => viewer.close())

    const badLoad = await live2d.loadModel('../outside-secret/evil.model3.json')
    expect(badLoad.ok).toBe(false)

    let loadedModelPath = ''
    workspace.kernel.root.on(LIVE2D_EVENT_MODEL_LOADED, (event) => {
      loadedModelPath = event.path
    })
    const okLoad = await live2d.loadModel('haru/haru.model3.json')
    expect(okLoad.ok).toBe(true)
    expect(loadedModelPath).toBe('haru/haru.model3.json')
    expect(live2d.getStatus().expressions).toEqual(['happy'])
    expect(live2d.getStatus().motions).toEqual(['wave'])

    // Dynamically mount mock audio service -> 30Hz lip-sync pushes to WebGL WS viewer.
    const mocks = createMockOptionalServices()
    const audioFiber = await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      mocks.MockAudioService,
      undefined,
    )
    await waitForCondition(() => mocks.audioListeners.size === 1)

    viewer.frames.length = 0
    for (const listener of mocks.audioListeners) {
      listener({
        music: { rms: 0.1, peak: 0.2 },
        voice: { rms: 0.6, peak: 0.7 },
        ts: AUDIO_FRAME_TS_MS,
      })
    }
    await waitForCondition(() =>
      viewer.frames.some((frame) => frame.type === 'lipSync' && frame.mouthOpenY > 0),
    )

    await audioFiber.dispose()
    expect(mocks.audioListeners.size).toBe(0)
    await waitForCondition(() =>
      viewer.frames.some((frame) => frame.type === 'lipSync' && frame.mouthOpenY === 0),
    )

    // Dynamically mount mock commands, agent, and webui services to verify all remaining addons.
    await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      mocks.MockCommandsService,
      undefined,
    )
    await workspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      mocks.MockAgentService,
      undefined,
    )
    await workspace.kernel.mountRootChild(
      RootChildGroup.CONTROL_PLANE,
      mocks.MockWebuiService,
      undefined,
    )

    await waitForCondition(
      () =>
        mocks.registeredCommands.has('live2d expression') &&
        mocks.registeredTools.has(LIVE2D_EXPRESS_TOOL_NAME) &&
        mocks.registeredTools.has(LIVE2D_STATUS_TOOL_NAME) &&
        mocks.registeredRpcs.has('live2d/status') &&
        mocks.registeredRpcs.has('live2d/rendererUrl') &&
        mocks.registeredPublicApps.includes(LIVE2D_PUBLIC_BASE_PATH),
    )

    expect(mocks.registeredSlots.some((slot) => slot.slotId === LIVE2D_WEBUI_SLOT_ID)).toBe(true)
    expect(mocks.registeredRpcs.get('live2d/rendererUrl')?.access).toBe('owner')
    expect(mocks.registeredRpcs.has('live2d/applyWindow')).toBe(false)

    const expressResult = await mocks.registeredTools
      .get(LIVE2D_EXPRESS_TOOL_NAME)
      ?.execute({ emotion: 'joy' }, {})
    expect(expressResult?.ok).toBe(true)
    expect(live2d.getStatus().currentExpression).toBe('happy')
    expect(live2d.getParametersSnapshot().activeMotion).toBe('wave')
  })
})
