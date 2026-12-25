import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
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
import { type RawData, type WebSocket, WebSocketServer } from 'ws'
import {
  AUDIO_EVENT_ENDED,
  AUDIO_EVENT_EXECUTOR_STATE,
  AUDIO_EVENT_PROGRESS,
  AUDIO_EXECUTOR_TOKEN_ENV_VAR,
  AUDIO_VOLATILE_LEVELS_TOPIC,
  AudioChannel,
  type AudioDeviceInfo,
  type AudioEndedEvent,
  AudioEndedReason,
  AudioErrorCode,
  AudioExecutorMode,
  AudioExecutorState,
  type AudioExecutorStateEvent,
  type AudioLevelsFrame,
  type AudioProgressEvent,
  AudioRpcClient,
  AudioService,
  computeBackoffDelayMs,
  createAudioPlugin,
  DEFAULT_EXECUTOR_HOST,
  DEFAULT_EXECUTOR_PORT,
  DEFAULT_HTTP_AUDIO_CACHE_DIR,
  EXPECTED_EXECUTOR_ROLE,
  EXPECTED_PROTOCOL_VERSION,
  ExecutorNotificationMethod,
  ExecutorProcessManager,
  ExecutorRpcMethod,
  isTcpPortListening,
  JSONRPC_METHOD_NOT_FOUND_CODE,
  JSONRPC_VERSION,
  type ManagedChildProcess,
  type ManagedChildStderrStream,
  type ProcessSpawnOptions,
  validateAudioSourceUrl,
  type WebuiAudioSeam,
  type WebuiRpcMethodSpecLike,
} from '../src/index.ts'

const SECRET_TOKEN_VALUE = 'secret-managed-executor-token-42'
const HTTP_STATUS_OK = 200
const HTTP_STATUS_UNAUTHORIZED = 401
const HTTP_STATUS_NOT_FOUND = 404
const WAV_FORMAT = 'wav' as const
const OPUS_FORMAT = 'opus' as const
const TEST_MUSIC_VOLUME = 70
const TEST_FULL_MUSIC_VOLUME = 100
const TEST_VOICE_VOLUME = 100
const TEST_UPDATED_MUSIC_VOLUME = 50
const TEST_RPC_UPDATED_VOLUME = 65
const TEST_DUCKED_INITIAL_VOLUME = 21
const TEST_DUCKED_FULL_VOLUME = 30
const TEST_DUCKED_UPDATED_VOLUME = 15
const TEST_RELEASE_DELAY_MS = 60
const TEST_RACE_RELEASE_DELAY_MS = 40
const TEST_EARLY_ENDED_RPC_DELAY_MS = 35
const TEST_STALE_EVENT_SETTLE_MS = 30
const TEST_LATE_STOP_SETTLE_MS = 40
const TEST_MID_RPC_ERROR_DELAY_MS = 25
const TEST_SEEK_POSITION_MS = 12_500
const TEST_PROGRESS_DELTA_MS = 1_000
const TEST_DURATION_MS = 180_000
const TEST_LEVEL_TS_FIRST = 123_456
const TEST_LEVEL_TS_SECOND = 123_489
const TEST_LEVEL_TS_MANUAL_FIRST = 200_000
const TEST_LEVEL_TS_MANUAL_SECOND = 200_033
const FAST_PROBE_INTERVAL_MS = 15
const FAST_STARTUP_TIMEOUT_MS = 400
const FAST_STALLED_TIMEOUT_MS = 45
const FAST_SHUTDOWN_TIMEOUT_MS = 80
const FAST_RECONNECT_BASE_MS = 40
const FAST_RECONNECT_MAX_MS = 120
const WAIT_POLL_INTERVAL_MS = 10
const DEFAULT_WAIT_TIMEOUT_MS = 1_500
const REMOTE_DECODE_ERROR_CODE = -32_002

const MOCK_DEVICES: readonly AudioDeviceInfo[] = [
  { id: 'dev-default', name: 'WASAPI Speakers', isDefault: true },
  { id: 'dev-obs', name: 'VB-Cable Input', isDefault: false },
]

interface RecordedExecutorCall {
  readonly method: string
  readonly params?: Readonly<Record<string, unknown>>
}

interface IncomingRpcFrame {
  readonly id: number
  readonly method: string
  readonly params?: Record<string, unknown>
}

interface MockAudioExecutor {
  readonly port: number
  readonly calls: RecordedExecutorCall[]
  readonly getShutdownCount: () => number
  readonly getConnectionCount: () => number
  emitNotification(method: string, params: Readonly<Record<string, unknown>>): void
  dropConnections(): void
  close(): Promise<void>
}

interface MockAudioExecutorOptions {
  readonly token: string
  readonly shouldSupportPlayerDevice?: boolean
  readonly shouldWrapDevicesObject?: boolean
  readonly shouldIgnoreShutdown?: boolean
  readonly isFallbackNull?: boolean
  readonly onPlay?: (ws: WebSocket, frame: IncomingRpcFrame) => boolean
}

function attachBearerUpgradeGuard(
  httpServer: Server,
  wsServer: WebSocketServer,
  token: string,
): void {
  httpServer.on('upgrade', (request: IncomingMessage, socket, head) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      socket.write(
        `HTTP/1.1 ${String(HTTP_STATUS_UNAUTHORIZED)} Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
      )
      socket.destroy()
      return
    }
    wsServer.handleUpgrade(request, socket, head, (ws) => {
      wsServer.emit('connection', ws, request)
    })
  })
}

function sendMockRpcReply(ws: WebSocket, id: number, result: unknown): void {
  ws.send(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id, result }))
}

function sendMockRpcError(ws: WebSocket, id: number, code: number, message: string): void {
  ws.send(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id, error: { code, message } }))
}

function handleMockExecutorRpc(
  ws: WebSocket,
  frame: IncomingRpcFrame,
  options: MockAudioExecutorOptions,
  onShutdown: () => void,
): void {
  if (frame.method === ExecutorRpcMethod.SYSTEM_HELLO) {
    sendMockRpcReply(ws, frame.id, {
      protocolVersion: EXPECTED_PROTOCOL_VERSION,
      role: EXPECTED_EXECUTOR_ROLE,
      platform: process.platform,
      backend: 'mock-wasapi',
      driver: options.isFallbackNull ? 'Null' : 'WASAPI',
      isFallbackNull: options.isFallbackNull ?? false,
    })
    return
  }

  if (frame.method === ExecutorRpcMethod.SYSTEM_SHUTDOWN) {
    onShutdown()
    if (options.shouldIgnoreShutdown) return
    sendMockRpcReply(ws, frame.id, { ok: true })
    ws.close()
    return
  }

  if (frame.method === ExecutorRpcMethod.PLAYER_DEVICES) {
    const result = options.shouldWrapDevicesObject ? { devices: MOCK_DEVICES } : [...MOCK_DEVICES]
    sendMockRpcReply(ws, frame.id, result)
    return
  }

  if (
    frame.method === ExecutorRpcMethod.PLAYER_DEVICE &&
    options.shouldSupportPlayerDevice === false
  ) {
    sendMockRpcError(ws, frame.id, JSONRPC_METHOD_NOT_FOUND_CODE, 'Method not found')
    return
  }

  if (frame.method === ExecutorRpcMethod.PLAYER_PLAY && options.onPlay !== undefined) {
    if (options.onPlay(ws, frame)) return
  }

  sendMockRpcReply(ws, frame.id, { ok: true })
}

async function startMockAudioExecutor(
  options: MockAudioExecutorOptions,
): Promise<MockAudioExecutor> {
  const httpServer = createServer()
  const wsServer = new WebSocketServer({ noServer: true })
  const calls: RecordedExecutorCall[] = []
  let shutdownCount = 0
  let connectionCount = 0

  attachBearerUpgradeGuard(httpServer, wsServer, options.token)
  wsServer.on('connection', (ws: WebSocket) => {
    connectionCount += 1
    ws.on('message', (rawData: RawData) => {
      const frame = JSON.parse(rawData.toString()) as IncomingRpcFrame
      calls.push({ method: frame.method, params: frame.params })
      handleMockExecutorRpc(ws, frame, options, () => {
        shutdownCount += 1
      })
    })
  })

  await new Promise<void>((resolveListen) => {
    httpServer.listen(0, DEFAULT_EXECUTOR_HOST, () => resolveListen())
  })
  const address = httpServer.address() as AddressInfo

  return {
    port: address.port,
    calls,
    getShutdownCount: () => shutdownCount,
    getConnectionCount: () => connectionCount,
    emitNotification(method, params) {
      const payload = JSON.stringify({ jsonrpc: JSONRPC_VERSION, method, params })
      for (const client of wsServer.clients) client.send(payload)
    },
    dropConnections() {
      for (const client of wsServer.clients) client.terminate()
    },
    async close(): Promise<void> {
      for (const client of wsServer.clients) client.terminate()
      await new Promise<void>((resolveWs) => wsServer.close(() => resolveWs()))
      await new Promise<void>((resolveHttp) => httpServer.close(() => resolveHttp()))
    },
  }
}

class FakeStderrStream extends EventEmitter implements ManagedChildStderrStream {
  isResumed = false

  resume(): void {
    this.isResumed = true
  }
}

class FakeManagedChild extends EventEmitter implements ManagedChildProcess {
  readonly pid = 42_424
  readonly stderr = new FakeStderrStream()
  exitCode: number | null = null
  killed = false
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = []

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true
    this.killSignals.push(signal)
    if (this.exitCode === null) {
      this.exitCode = 0
      this.emit('exit', 0, typeof signal === 'string' ? signal : null)
    }
    return true
  }

  simulateCrash(code: number): void {
    this.exitCode = code
    this.emit('exit', code, null)
  }
}

class MockWebuiControlPlaneService extends Service implements WebuiAudioSeam {
  static readonly provide = 'webui' as const
  static readonly inject = [] as const

  readonly reliableBroadcasts: Array<{ readonly topic: string; readonly payload: unknown }> = []
  readonly volatileBroadcasts: Array<{ readonly topic: string; readonly payload: unknown }> = []
  readonly registeredRpcs = new Map<string, WebuiRpcMethodSpecLike>()

  constructor(ctx: Context) {
    super(ctx, MockWebuiControlPlaneService.provide)
  }

  broadcast(topic: string, payload: unknown): number {
    this.reliableBroadcasts.push({ topic, payload })
    return this.reliableBroadcasts.length
  }

  broadcastVolatile(topic: string, payload: unknown): void {
    this.volatileBroadcasts.push({ topic, payload })
  }

  registerRpc<TInput, TOutput>(spec: WebuiRpcMethodSpecLike<TInput, TOutput>): Disposable {
    const key = `${spec.namespace}.${spec.method}`
    this.registeredRpcs.set(key, spec as WebuiRpcMethodSpecLike)
    return () => {
      this.registeredRpcs.delete(key)
    }
  }
}

async function createTestWorkspaceWithConfig(
  secrets: Readonly<Record<string, string>> = {},
): Promise<{ readonly dir: string; readonly kernel: KernelHandle }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'elysia-plugin-audio-'))
  const configPath = path.join(dir, 'elysia.config.json')
  const secretsPath = path.join(dir, 'data', 'secrets.json')
  await mkdir(path.dirname(secretsPath), { recursive: true })
  await writeFile(
    configPath,
    JSON.stringify({
      schemaVersion: 1,
      runtime: {},
      database: { dialect: 'sqlite', url: ':memory:' },
      webui: { enabled: false },
      agent: {},
      entries: [],
    }),
    'utf8',
  )
  await writeFile(secretsPath, JSON.stringify({ version: 1, secrets }), 'utf8')

  const kernel = createKernel({ rootDir: dir, configPath })
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
    configPath,
    secretsPath,
    redactor: kernel.redactor,
  })
  return { dir, kernel }
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number = DEFAULT_WAIT_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      throw new Error(`Condition did not become true within ${String(timeoutMs)}ms`)
    }
    await new Promise((resolveTick) => setTimeout(resolveTick, WAIT_POLL_INTERVAL_MS))
  }
}

function getMusicVolumeUpdates(
  calls: readonly RecordedExecutorCall[],
  fromIndex = 0,
): readonly unknown[] {
  return calls
    .slice(fromIndex)
    .filter(
      (call) =>
        call.method === ExecutorRpcMethod.PLAYER_VOLUME &&
        call.params?.channel === AudioChannel.MUSIC,
    )
    .map((call) => call.params?.volume)
}

function hasMusicVolumeCall(
  calls: readonly RecordedExecutorCall[],
  expectedVolume: number,
  fromIndex = 0,
): boolean {
  return getMusicVolumeUpdates(calls, fromIndex).includes(expectedVolume)
}

function extractRepeatedCliFlagValues(args: readonly string[], flag: string): readonly string[] {
  const values: string[] = []
  for (let idx = 0; idx < args.length; idx += 1) {
    if (args[idx] === flag && args[idx + 1] !== undefined) {
      values.push(args[idx + 1] as string)
      idx += 1
    }
  }
  return values
}

describe('AudioService (ctx.audio) full-chain integration, security, and process management', () => {
  const tempDirs: string[] = []
  const kernels: KernelHandle[] = []
  const executors: MockAudioExecutor[] = []
  const extraServers: Server[] = []

  afterEach(async () => {
    for (const kernel of kernels.splice(0)) await kernel.shutdown()
    for (const executor of executors.splice(0)) await executor.close()
    for (const server of extraServers.splice(0)) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  it('mounts with inject:[config] (0 tables), isolates music/voice buses, and runs full Auto-Ducking with live volume update', async () => {
    expect(AudioService.provide).toBe('audio')
    expect(AudioService.inject).toEqual(['config'])

    const executor = await startMockAudioExecutor({
      token: SECRET_TOKEN_VALUE,
      shouldSupportPlayerDevice: false,
      shouldWrapDevicesObject: true,
    })
    executors.push(executor)

    const { dir, kernel } = await createTestWorkspaceWithConfig({
      'audio.executor_token': SECRET_TOKEN_VALUE,
    })
    tempDirs.push(dir)
    kernels.push(kernel)

    const musicDir = path.join(dir, 'data', 'music')
    await mkdir(musicDir, { recursive: true })
    const songFilePath = path.join(musicDir, 'song.wav')
    await writeFile(songFilePath, Buffer.from('RIFFmockmusicwav'))
    const songFileUrl = pathToFileURL(songFilePath).href

    const endedEvents: AudioEndedEvent[] = []
    const progressEvents: AudioProgressEvent[] = []
    kernel.root.on(AUDIO_EVENT_ENDED, (event) => endedEvents.push(event))
    kernel.root.on(AUDIO_EVENT_PROGRESS, (event) => progressEvents.push(event))

    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({ rootDir: dir, attackFadeMs: 0, releaseFadeMs: 0 }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: executor.port,
        musicVolume: TEST_MUSIC_VOLUME,
        voiceVolume: TEST_VOICE_VOLUME,
        ducking: { enabled: true, ratio: 0.3, releaseDelayMs: TEST_RELEASE_DELAY_MS },
      },
    )

    const audio = kernel.root.audio
    expect(audio.connected).toBe(true)

    // Calling pause while idle must never leave a contradictory { playing: false, paused: true } state.
    await audio.pause(AudioChannel.MUSIC)
    expect(audio.getState().music).toMatchObject({ playing: false, paused: false })

    // Initial volumes synchronized on connect.
    expect(executor.calls).toContainEqual({
      method: ExecutorRpcMethod.PLAYER_VOLUME,
      params: { channel: AudioChannel.MUSIC, volume: TEST_MUSIC_VOLUME },
    })
    expect(executor.calls).toContainEqual({
      method: ExecutorRpcMethod.PLAYER_VOLUME,
      params: { channel: AudioChannel.VOICE, volume: TEST_VOICE_VOLUME },
    })

    // Device enumeration & fallback setDevice when executor returns -32601.
    expect(await audio.listDevices()).toEqual(MOCK_DEVICES)
    await audio.setDevice('dev-obs')

    // Start music bus with local whitelisted file:// URL under data/music.
    await audio.play({
      channel: AudioChannel.MUSIC,
      url: songFileUrl,
      title: 'Starlight',
    })
    const lastMusicPlayCall = executor.calls.at(-1)
    expect(lastMusicPlayCall?.method).toBe(ExecutorRpcMethod.PLAYER_PLAY)
    expect(lastMusicPlayCall?.params).toMatchObject({
      channel: AudioChannel.MUSIC,
      title: 'Starlight',
      volume: TEST_MUSIC_VOLUME,
      device: 'dev-obs',
    })
    const canonicalSongUrl = lastMusicPlayCall?.params?.url as string
    expect(audio.getState().music.playing).toBe(true)
    expect(audio.getState().voice.playing).toBe(false)

    // Legacy 'tts' alias is rejected; canonical 'voice' bus ducks music to 21.
    await expect(
      audio.play({
        channel: 'tts' as AudioChannel,
        audioBase64: Buffer.from('RIFFmockwav').toString('base64'),
        format: 'wav',
      }),
    ).rejects.toMatchObject({ code: AudioErrorCode.INVALID_CHANNEL })

    await audio.play({
      channel: AudioChannel.VOICE,
      audioBase64: Buffer.from('RIFFmockwav').toString('base64'),
      format: WAV_FORMAT,
      title: 'Greeting',
    })
    await waitUntil(() => hasMusicVolumeCall(executor.calls, TEST_DUCKED_INITIAL_VOLUME))

    // Manual music volume change during active ducking recalculates immediately to 50 * 0.3 = 15.
    await audio.setVolume(AudioChannel.MUSIC, TEST_UPDATED_MUSIC_VOLUME)
    expect(executor.calls.at(-1)).toEqual({
      method: ExecutorRpcMethod.PLAYER_VOLUME,
      params: { channel: AudioChannel.MUSIC, volume: TEST_DUCKED_UPDATED_VOLUME },
    })
    expect(audio.getState().music.volume).toBe(TEST_UPDATED_MUSIC_VOLUME)

    // Stopping voice must NOT stop music; music restores to updated user volume (50).
    await audio.stop(AudioChannel.VOICE)
    expect(audio.getState().voice.playing).toBe(false)
    expect(audio.getState().music.playing).toBe(true)

    await waitUntil(() => hasMusicVolumeCall(executor.calls, TEST_UPDATED_MUSIC_VOLUME))

    // Pause, resume, seek, progress, and ended events stay bus-isolated.
    await audio.pause(AudioChannel.MUSIC)
    expect(audio.getState().music.paused).toBe(true)
    await audio.resume(AudioChannel.MUSIC)
    expect(audio.getState().music.paused).toBe(false)
    await audio.seek(AudioChannel.MUSIC, TEST_SEEK_POSITION_MS)
    expect(audio.getState().music.positionMs).toBe(TEST_SEEK_POSITION_MS)

    executor.emitNotification(ExecutorNotificationMethod.PLAYER_PROGRESS, {
      channel: AudioChannel.MUSIC,
      positionMs: TEST_SEEK_POSITION_MS + TEST_PROGRESS_DELTA_MS,
      durationMs: TEST_DURATION_MS,
    })
    executor.emitNotification(ExecutorNotificationMethod.PLAYER_ENDED, {
      channel: AudioChannel.MUSIC,
      url: canonicalSongUrl,
      reason: AudioEndedReason.COMPLETED,
    })
    await waitUntil(() => endedEvents.length === 1 && progressEvents.length === 1)
    expect(audio.getState().music.playing).toBe(false)
    expect(audio.getState().music.durationMs).toBe(TEST_DURATION_MS)
  })

  it('blocks file:// traversal, uncreated root case variants, sibling prefix, UNC host, symlink escape, and unsafe schemes', async () => {
    const executor = await startMockAudioExecutor({ token: SECRET_TOKEN_VALUE })
    executors.push(executor)

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    // Verify uncreated allowed root directory is rejected even under Windows case-variant URLs.
    const uncreatedTtsRoot = path.join(dir, 'data', 'cache', 'tts')
    const uncreatedUpperUrl = pathToFileURL(path.join(dir, 'DATA', 'CACHE', 'TTS')).href
    await expect(
      validateAudioSourceUrl(uncreatedUpperUrl, [uncreatedTtsRoot]),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })

    const siblingDir = path.join(dir, 'data', 'cache', 'tts-evil')
    const outsideDir = path.join(dir, 'outside-secret')
    await mkdir(uncreatedTtsRoot, { recursive: true })
    await mkdir(siblingDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })

    const allowedFile = path.join(uncreatedTtsRoot, 'hello.wav')
    const siblingFile = path.join(siblingDir, 'escape.wav')
    const secretFile = path.join(outsideDir, 'secret.wav')
    await writeFile(allowedFile, 'allowed-audio', 'utf8')
    await writeFile(siblingFile, 'sibling-audio', 'utf8')
    await writeFile(secretFile, 'secret-audio', 'utf8')

    // Create a directory junction (Windows) or symlink (POSIX) inside ttsCacheDir escaping to outsideDir.
    const symlinkDir = path.join(uncreatedTtsRoot, 'linked-outside')
    await symlink(outsideDir, symlinkDir, process.platform === 'win32' ? 'junction' : 'dir')

    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({ rootDir: dir, attackFadeMs: 0, releaseFadeMs: 0 }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: executor.port,
        token: SECRET_TOKEN_VALUE,
      },
    )

    const audio = kernel.root.audio
    const callCountBeforeSecurityTests = executor.calls.length

    await expect(audio.play({ channel: AudioChannel.VOICE })).rejects.toMatchObject({
      code: AudioErrorCode.INVALID_SOURCE,
    })
    await expect(
      audio.play({ channel: AudioChannel.VOICE, url: 'javascript:alert(1)' }),
    ).rejects.toMatchObject({ code: AudioErrorCode.INVALID_SOURCE })
    await expect(
      audio.play({ channel: AudioChannel.VOICE, url: 'ftp://example.com/a.mp3' }),
    ).rejects.toMatchObject({ code: AudioErrorCode.INVALID_SOURCE })
    await expect(
      audio.play({ channel: AudioChannel.VOICE, url: `${pathToFileURL(allowedFile).href}%00.wav` }),
    ).rejects.toMatchObject({ code: AudioErrorCode.INVALID_SOURCE })
    await expect(
      audio.play({ channel: AudioChannel.VOICE, url: 'file://evil.example/share/a.wav' }),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })
    await expect(
      audio.play({
        channel: AudioChannel.VOICE,
        url: `${pathToFileURL(uncreatedTtsRoot).href}/../../../outside-secret/secret.wav`,
      }),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })
    await expect(
      audio.play({
        channel: AudioChannel.VOICE,
        url: `${pathToFileURL(uncreatedTtsRoot).href}/%2e%2e/%2e%2e/outside-secret/secret.wav`,
      }),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })
    await expect(
      audio.play({ channel: AudioChannel.VOICE, url: pathToFileURL(siblingFile).href }),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })
    await expect(
      audio.play({ channel: AudioChannel.VOICE, url: pathToFileURL(uncreatedTtsRoot).href }),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })
    await expect(
      audio.play({
        channel: AudioChannel.VOICE,
        url: pathToFileURL(path.join(dir, 'DATA', 'JUKEBOX')).href,
      }),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })
    await expect(
      audio.play({
        channel: AudioChannel.VOICE,
        url: pathToFileURL(path.join(symlinkDir, 'secret.wav')).href,
      }),
    ).rejects.toMatchObject({ code: AudioErrorCode.PATH_FORBIDDEN })

    expect(executor.calls.length).toBe(callCountBeforeSecurityTests)

    await audio.play({ channel: AudioChannel.VOICE, url: pathToFileURL(allowedFile).href })
    expect(executor.calls.at(-1)?.method).toBe(ExecutorRpcMethod.PLAYER_PLAY)
  })

  it('fans out 30Hz levels in memory with caller auto-cleanup and uses webui.broadcastVolatile without touching ring buffer', async () => {
    const executor = await startMockAudioExecutor({
      token: SECRET_TOKEN_VALUE,
      shouldSupportPlayerDevice: true,
    })
    executors.push(executor)

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    const webuiFiber = kernel.mountRootChild(
      RootChildGroup.CONTROL_PLANE,
      MockWebuiControlPlaneService,
    )
    await webuiFiber
    const mockWebui = kernel.root.get('webui', true) as MockWebuiControlPlaneService

    await kernel.mountRootChild(RootChildGroup.BUSINESS, createAudioPlugin({ rootDir: dir }), {
      mode: AudioExecutorMode.ATTACH,
      port: executor.port,
      token: SECRET_TOKEN_VALUE,
    })

    expect([...mockWebui.registeredRpcs.keys()].sort()).toEqual([
      'audio.getState',
      'audio.listDevices',
      'audio.setDevice',
      'audio.setVolume',
    ])
    const rpcListDevices = mockWebui.registeredRpcs.get('audio.listDevices')
    const listedDevices = await rpcListDevices?.handler(rpcListDevices.input.parse(undefined))
    expect(rpcListDevices?.output.parse(listedDevices)).toEqual({ items: MOCK_DEVICES })

    const rpcSetVolume = mockWebui.registeredRpcs.get('audio.setVolume')
    await rpcSetVolume?.handler({ channel: AudioChannel.MUSIC, volume: TEST_RPC_UPDATED_VOLUME })
    expect(kernel.root.audio.getState().music.volume).toBe(TEST_RPC_UPDATED_VOLUME)

    const consumerFrames: AudioLevelsFrame[] = []
    const consumerFiber = kernel.mountRootChild(RootChildGroup.BUSINESS, {
      name: 'mock-live2d-consumer',
      inject: ['audio'] as const,
      apply(ctx: Context) {
        ctx.audio.subscribeLevels(() => {
          throw new Error('faulty subscriber isolated')
        })
        ctx.audio.subscribeLevels((frame) => {
          consumerFrames.push(frame)
        })
      },
    })
    await consumerFiber

    executor.emitNotification(ExecutorNotificationMethod.PLAYER_LEVELS, {
      music: { rms: 0.2, peak: 0.4 },
      voice: { rms: 0.6, peak: 0.9 },
      ts: TEST_LEVEL_TS_FIRST,
    })
    await waitUntil(() => consumerFrames.length === 1)

    expect(consumerFrames[0]).toEqual({
      music: { rms: 0.2, peak: 0.4 },
      voice: { rms: 0.6, peak: 0.9 },
      ts: TEST_LEVEL_TS_FIRST,
    })
    expect(mockWebui.volatileBroadcasts).toEqual([
      { topic: AUDIO_VOLATILE_LEVELS_TOPIC, payload: consumerFrames[0] },
    ])
    expect(mockWebui.reliableBroadcasts).toEqual([])

    await consumerFiber.dispose()
    executor.emitNotification(ExecutorNotificationMethod.PLAYER_LEVELS, {
      music: { rms: 0.1, peak: 0.2 },
      voice: { rms: 0.3, peak: 0.5 },
      ts: TEST_LEVEL_TS_SECOND,
    })
    await waitUntil(() => mockWebui.volatileBroadcasts.length === 2)
    expect(consumerFrames.length).toBe(1)
    expect(mockWebui.reliableBroadcasts).toEqual([])
  })

  it('forwards repeatable --allow-dir & ELYSIA_AUDIO_TOKEN env (no --token CLI arg), emits audio/ended(error) on crash, and recovers', async () => {
    expect(computeBackoffDelayMs(0)).toBe(5_000)
    expect(computeBackoffDelayMs(1)).toBe(10_000)
    expect(computeBackoffDelayMs(2)).toBe(20_000)
    expect(computeBackoffDelayMs(3)).toBe(40_000)
    expect(computeBackoffDelayMs(4)).toBe(60_000)
    expect(computeBackoffDelayMs(8)).toBe(60_000)

    const executor = await startMockAudioExecutor({
      token: SECRET_TOKEN_VALUE,
      shouldIgnoreShutdown: true,
    })
    executors.push(executor)

    const spawnedChildren: FakeManagedChild[] = []
    const spawnedArgsList: Array<readonly string[]> = []
    const spawnedOptionsList: Array<ProcessSpawnOptions | undefined> = []
    let probeCounter = 0

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    const ttsDir = path.join(dir, 'data', 'cache', 'tts')
    const musicDir = path.join(dir, 'data', 'music')
    await mkdir(ttsDir, { recursive: true })
    await mkdir(musicDir, { recursive: true })
    const trackFile = path.join(musicDir, 'track.wav')
    const voiceFile = path.join(ttsDir, 'utterance.wav')
    await writeFile(trackFile, Buffer.from('RIFFmocktrack'))
    await writeFile(voiceFile, Buffer.from('RIFFmockvoice'))

    const stateEvents: AudioExecutorStateEvent[] = []
    const endedEvents: AudioEndedEvent[] = []
    kernel.root.on(AUDIO_EVENT_EXECUTOR_STATE, (event) => stateEvents.push(event))
    kernel.root.on(AUDIO_EVENT_ENDED, (event) => endedEvents.push(event))

    const audioFiber = kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({
        rootDir: dir,
        isNullAudio: true,
        attackFadeMs: 0,
        releaseFadeMs: 0,
        probeIntervalMs: FAST_PROBE_INTERVAL_MS,
        startupTimeoutMs: FAST_STARTUP_TIMEOUT_MS,
        shutdownTimeoutMs: FAST_SHUTDOWN_TIMEOUT_MS,
        reconnectBaseDelayMs: FAST_RECONNECT_BASE_MS,
        reconnectMaxDelayMs: FAST_RECONNECT_MAX_MS,
        probePort: async () => {
          probeCounter += 1
          return probeCounter % 2 === 0
        },
        spawnProcess: (_binaryPath, args, options) => {
          spawnedArgsList.push(args)
          spawnedOptionsList.push(options)
          const child = new FakeManagedChild()
          spawnedChildren.push(child)
          return child
        },
      }),
      {
        mode: AudioExecutorMode.MANAGED,
        executablePath: '/mock/elysia-audio-executor',
        port: executor.port,
        token: SECRET_TOKEN_VALUE,
        musicVolume: TEST_FULL_MUSIC_VOLUME,
        ducking: { enabled: true, ratio: 0.3, releaseDelayMs: TEST_RACE_RELEASE_DELAY_MS },
      },
    )
    await audioFiber

    expect(spawnedChildren.length).toBe(1)
    const firstArgs = spawnedArgsList[0] ?? []
    expect(firstArgs).toContain('--port')
    expect(firstArgs).toContain(String(executor.port))
    expect(firstArgs).toContain('--null-audio')
    // Security invariant: --token and raw secret MUST NEVER appear in command-line args.
    expect(firstArgs).not.toContain('--token')
    expect(firstArgs.some((arg) => arg.includes(SECRET_TOKEN_VALUE))).toBe(false)
    // Token MUST be passed solely via ELYSIA_AUDIO_TOKEN env.
    expect(spawnedOptionsList[0]?.env[AUDIO_EXECUTOR_TOKEN_ENV_VAR]).toBe(SECRET_TOKEN_VALUE)
    // Repeatable --allow-dir MUST cover canonical tts, audio-http, jukebox, and music roots.
    const allowDirs = extractRepeatedCliFlagValues(firstArgs, '--allow-dir')
    expect(allowDirs).toEqual([
      path.resolve(dir, 'data/cache/tts'),
      path.resolve(dir, DEFAULT_HTTP_AUDIO_CACHE_DIR),
      path.resolve(dir, 'data/jukebox'),
      path.resolve(dir, 'data/music'),
    ])
    expect(kernel.root.audio.connected).toBe(true)

    // Start both music and voice (which ducks music from 100 -> 30).
    await kernel.root.audio.play({
      channel: AudioChannel.MUSIC,
      url: pathToFileURL(trackFile).href,
    })
    await kernel.root.audio.play({
      channel: AudioChannel.VOICE,
      url: pathToFileURL(voiceFile).href,
    })
    expect(kernel.root.audio.getState().music.playing).toBe(true)
    expect(kernel.root.audio.getState().voice.playing).toBe(true)
    await waitUntil(() => hasMusicVolumeCall(executor.calls, TEST_DUCKED_FULL_VOLUME))

    const musicUrlBeforeCrash = kernel.root.audio.getState().music.url
    const voiceUrlBeforeCrash = kernel.root.audio.getState().voice.url
    const callsCountBeforeCrash = executor.calls.length

    // Simulate executor crash mid-playback -> MUST actively emit audio/ended(reason:'error')
    // for every active bus (preventing TTS hang) and reset ducking back to 100% on reconnect!
    spawnedChildren[0]?.simulateCrash(1)
    await waitUntil(
      () =>
        stateEvents.some((event) => event.state === AudioExecutorState.RECONNECTING) &&
        spawnedChildren.length === 2 &&
        kernel.root.audio.connected,
    )

    expect(kernel.root.audio.getState().music.playing).toBe(false)
    expect(kernel.root.audio.getState().voice.playing).toBe(false)
    expect(endedEvents).toHaveLength(2)
    expect(endedEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          channel: AudioChannel.MUSIC,
          url: musicUrlBeforeCrash,
          reason: AudioEndedReason.ERROR,
        }),
        expect.objectContaining({
          channel: AudioChannel.VOICE,
          url: voiceUrlBeforeCrash,
          reason: AudioEndedReason.ERROR,
        }),
      ]),
    )

    // After reconnect, initial volume resync must restore full music volume (100), not ducked 30!
    const postCrashCalls = executor.calls.slice(callsCountBeforeCrash)
    expect(postCrashCalls).toContainEqual({
      method: ExecutorRpcMethod.PLAYER_VOLUME,
      params: { channel: AudioChannel.MUSIC, volume: TEST_FULL_MUSIC_VOLUME },
    })

    await audioFiber.dispose()
    expect(executor.getShutdownCount()).toBeGreaterThanOrEqual(1)
    expect(spawnedChildren[1]?.killed).toBe(true)
    expect(spawnedChildren[1]?.killSignals).toEqual(['SIGKILL'])
  })

  it('refuses managed startup without leaking Bearer token when a foreign process already occupies the target port', async () => {
    const receivedAuthHeaders: string[] = []
    let receivedHttpRequestCount = 0
    const rogueServer = createServer((req, res) => {
      receivedHttpRequestCount += 1
      if (req.headers.authorization !== undefined) {
        receivedAuthHeaders.push(req.headers.authorization)
      }
      res.writeHead(HTTP_STATUS_NOT_FOUND)
      res.end()
    })
    rogueServer.on('upgrade', (req, socket) => {
      receivedHttpRequestCount += 1
      if (req.headers.authorization !== undefined) {
        receivedAuthHeaders.push(req.headers.authorization)
      }
      socket.destroy()
    })
    await new Promise<void>((resolveListen) => {
      rogueServer.listen(0, DEFAULT_EXECUTOR_HOST, () => resolveListen())
    })
    extraServers.push(rogueServer)
    const roguePort = (rogueServer.address() as AddressInfo).port

    let spawnCount = 0
    const rpcClient = new AudioRpcClient({ port: roguePort, token: SECRET_TOKEN_VALUE })
    const manager = new ExecutorProcessManager({
      mode: AudioExecutorMode.MANAGED,
      executablePath: '/mock/elysia-audio-executor',
      port: roguePort,
      token: SECRET_TOKEN_VALUE,
      rpcClient,
      spawnProcess: () => {
        spawnCount += 1
        return new FakeManagedChild()
      },
    })

    await expect(manager.start()).rejects.toMatchObject({
      code: AudioErrorCode.EXECUTOR_START_FAILED,
    })
    expect(spawnCount).toBe(0)
    expect(receivedHttpRequestCount).toBe(0)
    expect(receivedAuthHeaders).toEqual([])
  })

  it('supports managed dynamic port 0 discovery from child stderr without exposing --token in CLI args', async () => {
    const executor = await startMockAudioExecutor({ token: SECRET_TOKEN_VALUE })
    executors.push(executor)

    const spawnedArgsList: Array<readonly string[]> = []
    const spawnedEnvList: Array<NodeJS.ProcessEnv | undefined> = []
    const spawnedChildren: FakeManagedChild[] = []

    const rpcClient = new AudioRpcClient({ port: 0, token: SECRET_TOKEN_VALUE })
    const manager = new ExecutorProcessManager({
      mode: AudioExecutorMode.MANAGED,
      executablePath: '/mock/elysia-audio-executor',
      port: 0,
      token: SECRET_TOKEN_VALUE,
      allowedFileRoots: [path.join(os.tmpdir(), 'allowed-dynamic-dir')],
      rpcClient,
      probeIntervalMs: FAST_PROBE_INTERVAL_MS,
      startupTimeoutMs: FAST_STARTUP_TIMEOUT_MS,
      shutdownTimeoutMs: FAST_SHUTDOWN_TIMEOUT_MS,
      spawnProcess: (_binary, args, options) => {
        spawnedArgsList.push(args)
        spawnedEnvList.push(options?.env)
        const child = new FakeManagedChild()
        spawnedChildren.push(child)
        // Emit split stderr chunks mid-port-number (e.g. "...:5" then "4321 backend=...\n")
        // to ensure line-buffered parsing never truncates the port digits prematurely.
        const portDigits = String(executor.port)
        const splitAt = Math.max(1, Math.floor(portDigits.length / 2))
        const firstDigits = portDigits.slice(0, splitAt)
        const remainingDigits = portDigits.slice(splitAt)
        setTimeout(() => {
          child.stderr.emit(
            'data',
            Buffer.from(`[elysia-audio-executor] listening on 127.0.0.1:${firstDigits}`),
          )
        }, 5)
        setTimeout(() => {
          child.stderr.emit('data', Buffer.from(`${remainingDigits} backend=null-audio\n`))
        }, 12)
        return child
      },
    })

    const hello = await manager.start()
    expect(hello.role).toBe(EXPECTED_EXECUTOR_ROLE)
    expect(manager.boundPort).toBe(executor.port)
    expect(rpcClient.targetPort).toBe(executor.port)
    expect(spawnedArgsList[0]).toContain('--port')
    expect(spawnedArgsList[0]).toContain('0')
    expect(spawnedArgsList[0]).not.toContain('--token')
    expect(spawnedEnvList[0]?.[AUDIO_EXECUTOR_TOKEN_ENV_VAR]).toBe(SECRET_TOKEN_VALUE)
    expect(spawnedChildren[0]?.stderr.isResumed).toBe(true)

    await manager.stop()
  })

  it('prevents ducking from getting stuck at 30% when player.ended arrives before player.play RPC response or when play fails', async () => {
    let shouldFailNextVoicePlay = false
    const executor = await startMockAudioExecutor({
      token: SECRET_TOKEN_VALUE,
      onPlay: (ws, frame) => {
        if (frame.params?.channel !== AudioChannel.VOICE) return false
        if (shouldFailNextVoicePlay) {
          shouldFailNextVoicePlay = false
          sendMockRpcError(ws, frame.id, REMOTE_DECODE_ERROR_CODE, 'Corrupt audio stream')
          return true
        }
        // Adversarial race: emit player.ended BEFORE sending the JSON-RPC reply for player.play!
        ws.send(
          JSON.stringify({
            jsonrpc: JSONRPC_VERSION,
            method: ExecutorNotificationMethod.PLAYER_ENDED,
            params: {
              channel: AudioChannel.VOICE,
              url: typeof frame.params?.url === 'string' ? frame.params.url : '',
              reason: AudioEndedReason.COMPLETED,
            },
          }),
        )
        setTimeout(() => {
          sendMockRpcReply(ws, frame.id, { ok: true, durationMs: 15 })
        }, TEST_EARLY_ENDED_RPC_DELAY_MS)
        return true
      },
    })
    executors.push(executor)

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    const endedEvents: AudioEndedEvent[] = []
    kernel.root.on(AUDIO_EVENT_ENDED, (event) => endedEvents.push(event))

    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({ rootDir: dir, attackFadeMs: 0, releaseFadeMs: 0 }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: executor.port,
        token: SECRET_TOKEN_VALUE,
        musicVolume: TEST_FULL_MUSIC_VOLUME,
        voiceVolume: TEST_VOICE_VOLUME,
        ducking: { enabled: true, ratio: 0.3, releaseDelayMs: TEST_RACE_RELEASE_DELAY_MS },
      },
    )

    const audio = kernel.root.audio

    // Start background music at 100% volume.
    await audio.play({
      channel: AudioChannel.MUSIC,
      audioBase64: Buffer.from('RIFFbgm').toString('base64'),
      format: 'wav',
      title: 'BGM',
    })
    const callsBeforeVoice = executor.calls.length

    // Trigger short voice utterance where player.ended arrives BEFORE player.play resolves.
    await audio.play({
      channel: AudioChannel.VOICE,
      audioBase64: Buffer.from('RIFFshort').toString('base64'),
      format: 'wav',
      title: 'Short Utterance',
    })

    // Voice must NOT remain stuck in playing=true after early player.ended.
    expect(audio.getState().voice.playing).toBe(false)
    expect(endedEvents).toHaveLength(1)
    expect(endedEvents[0]).toMatchObject({
      channel: AudioChannel.VOICE,
      reason: AudioEndedReason.COMPLETED,
    })

    // Music volume must duck to 30 and then recover back to 100 (never stuck at 30!).
    await waitUntil(() => {
      const musicVolumeUpdates = getMusicVolumeUpdates(executor.calls, callsBeforeVoice)
      return (
        musicVolumeUpdates.includes(TEST_DUCKED_FULL_VOLUME) &&
        musicVolumeUpdates.at(-1) === TEST_FULL_MUSIC_VOLUME
      )
    })

    // Now verify rollback when player.play rejects: voice playing resets to false and ducking restores to 100.
    const callsBeforeFailedVoice = executor.calls.length
    shouldFailNextVoicePlay = true
    await expect(
      audio.play({
        channel: AudioChannel.VOICE,
        audioBase64: Buffer.from('BROKEN').toString('base64'),
        format: WAV_FORMAT,
      }),
    ).rejects.toMatchObject({ code: AudioErrorCode.RPC_REMOTE_ERROR })

    expect(audio.getState().voice.playing).toBe(false)
    await waitUntil(() => {
      const musicVolumeUpdates = getMusicVolumeUpdates(executor.calls, callsBeforeFailedVoice)
      return (
        musicVolumeUpdates.includes(TEST_DUCKED_FULL_VOLUME) &&
        musicVolumeUpdates.at(-1) === TEST_FULL_MUSIC_VOLUME
      )
    })
  })

  it('ignores stale player.ended from a superseded track so active playback and ducking stay intact', async () => {
    const executor = await startMockAudioExecutor({ token: SECRET_TOKEN_VALUE })
    executors.push(executor)

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    const ttsDir = path.join(dir, 'data', 'cache', 'tts')
    await mkdir(ttsDir, { recursive: true })
    const file1 = path.join(ttsDir, 'utt1.wav')
    const file2 = path.join(ttsDir, 'utt2.wav')
    await writeFile(file1, Buffer.from('RIFF1'))
    await writeFile(file2, Buffer.from('RIFF2'))

    const endedEvents: AudioEndedEvent[] = []
    kernel.root.on(AUDIO_EVENT_ENDED, (event) => endedEvents.push(event))

    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({ rootDir: dir, attackFadeMs: 0, releaseFadeMs: 0 }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: executor.port,
        token: SECRET_TOKEN_VALUE,
        musicVolume: TEST_FULL_MUSIC_VOLUME,
        ducking: { enabled: true, ratio: 0.3, releaseDelayMs: 0 },
      },
    )

    const audio = kernel.root.audio
    await audio.play({ channel: AudioChannel.VOICE, url: pathToFileURL(file1).href })
    const url1 = audio.getState().voice.url
    await audio.play({ channel: AudioChannel.VOICE, url: pathToFileURL(file2).href })
    const url2 = audio.getState().voice.url

    const callsBeforeStaleEnd = executor.calls.length
    // Late stale player.ended for utt1 arrives while utt2 is actively playing.
    executor.emitNotification(ExecutorNotificationMethod.PLAYER_ENDED, {
      channel: AudioChannel.VOICE,
      url: url1,
      reason: AudioEndedReason.COMPLETED,
    })
    await new Promise((resolveWait) => setTimeout(resolveWait, TEST_STALE_EVENT_SETTLE_MS))

    expect(audio.getState().voice.playing).toBe(true)
    expect(audio.getState().voice.url).toBe(url2)
    expect(endedEvents).toHaveLength(0)
    // Music must NOT have restored to 100 while utt2 is still playing.
    expect(hasMusicVolumeCall(executor.calls, TEST_FULL_MUSIC_VOLUME, callsBeforeStaleEnd)).toBe(
      false,
    )

    // Matching player.ended for utt2 properly finishes voice and restores music to 100.
    executor.emitNotification(ExecutorNotificationMethod.PLAYER_ENDED, {
      channel: AudioChannel.VOICE,
      url: url2,
      reason: AudioEndedReason.COMPLETED,
    })
    await waitUntil(() => endedEvents.length === 1)
    expect(audio.getState().voice.playing).toBe(false)
    await waitUntil(() =>
      hasMusicVolumeCall(executor.calls, TEST_FULL_MUSIC_VOLUME, callsBeforeStaleEnd),
    )
  })

  it('rejects managed startup cleanly when executablePath is missing or port never opens', async () => {
    const rpcClient = new AudioRpcClient({ port: DEFAULT_EXECUTOR_PORT, token: SECRET_TOKEN_VALUE })
    const missingBinaryManager = new ExecutorProcessManager({
      mode: AudioExecutorMode.MANAGED,
      executablePath: '',
      port: DEFAULT_EXECUTOR_PORT,
      token: SECRET_TOKEN_VALUE,
      rpcClient,
      probePort: async () => false,
    })

    await expect(missingBinaryManager.start()).rejects.toMatchObject({
      code: AudioErrorCode.EXECUTOR_START_FAILED,
    })

    const stalledChild = new FakeManagedChild()
    const timeoutManager = new ExecutorProcessManager({
      mode: AudioExecutorMode.MANAGED,
      executablePath: '/mock/stalled-executor',
      port: DEFAULT_EXECUTOR_PORT,
      token: SECRET_TOKEN_VALUE,
      rpcClient,
      probeIntervalMs: FAST_PROBE_INTERVAL_MS,
      startupTimeoutMs: FAST_STALLED_TIMEOUT_MS,
      probePort: async () => false,
      spawnProcess: () => stalledChild,
    })

    await expect(timeoutManager.start()).rejects.toMatchObject({
      code: AudioErrorCode.EXECUTOR_START_FAILED,
    })
    expect(stalledChild.killed).toBe(true)
    expect(stalledChild.killSignals).toEqual(['SIGKILL'])
  })

  it('supports direct AudioService default mount, attach reconnect without shutdown, manual subscribeLevels dispose, and TCP port probing', async () => {
    const executor = await startMockAudioExecutor({ token: SECRET_TOKEN_VALUE })
    executors.push(executor)

    expect(await isTcpPortListening(DEFAULT_EXECUTOR_HOST, executor.port)).toBe(true)

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    const directFiber = kernel.mountRootChild(RootChildGroup.BUSINESS, AudioService, {
      mode: AudioExecutorMode.ATTACH,
      port: executor.port,
      token: SECRET_TOKEN_VALUE,
    })
    await directFiber

    const manualFrames: AudioLevelsFrame[] = []
    const sentinelFrames: AudioLevelsFrame[] = []
    const disposeManual = kernel.root.audio.subscribeLevels((frame) => {
      manualFrames.push(frame)
    })
    const disposeSentinel = kernel.root.audio.subscribeLevels((frame) => {
      sentinelFrames.push(frame)
    })

    executor.emitNotification(ExecutorNotificationMethod.PLAYER_LEVELS, {
      music: { rms: 0.3, peak: 0.5 },
      voice: { rms: 0.4, peak: 0.7 },
      ts: TEST_LEVEL_TS_MANUAL_FIRST,
    })
    await waitUntil(() => manualFrames.length === 1 && sentinelFrames.length === 1)

    // Idempotent manual dispose stops further delivery while sentinel verifies frame arrival.
    disposeManual()
    disposeManual()
    executor.emitNotification(ExecutorNotificationMethod.PLAYER_LEVELS, {
      music: { rms: 0.3, peak: 0.5 },
      voice: { rms: 0.4, peak: 0.7 },
      ts: TEST_LEVEL_TS_MANUAL_SECOND,
    })
    await waitUntil(() => sentinelFrames.length === 2)
    expect(manualFrames.length).toBe(1)
    disposeSentinel()

    await directFiber.dispose()
    expect(executor.getShutdownCount()).toBe(0)

    const reconnectFiber = kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({
        rootDir: dir,
        reconnectBaseDelayMs: FAST_RECONNECT_BASE_MS,
        reconnectMaxDelayMs: FAST_RECONNECT_MAX_MS,
      }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: executor.port,
        token: SECRET_TOKEN_VALUE,
      },
    )
    await reconnectFiber
    const initialConnections = executor.getConnectionCount()
    executor.dropConnections()
    await waitUntil(
      () => executor.getConnectionCount() > initialConnections && kernel.root.audio.connected,
    )
    await reconnectFiber.dispose()
    expect(executor.getShutdownCount()).toBe(0)

    const closedPort = executor.port
    await executor.close()
    executors.pop()
    expect(await isTcpPortListening(DEFAULT_EXECUTOR_HOST, closedPort)).toBe(false)
  })

  it('V1-N2/N5: warns on null-audio fallback and correlates playbackId to drop late stop events on same-URL replay', async () => {
    let nextPlaybackId = 0
    const executor = await startMockAudioExecutor({
      token: SECRET_TOKEN_VALUE,
      isFallbackNull: true,
      onPlay: (ws, frame) => {
        nextPlaybackId += 1
        sendMockRpcReply(ws, frame.id, {
          ok: true,
          channel: frame.params?.channel ?? 'music',
          durationMs: TEST_DURATION_MS,
          playbackId: nextPlaybackId,
        })
        return true
      },
    })
    executors.push(executor)

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    const warnings: string[] = []
    const unsubscribeLogs = kernel.logBuffer.subscribe((entry) => {
      if (entry.level === 'warn') warnings.push(entry.message)
    })

    const sampleDir = path.join(dir, 'data', 'music')
    await mkdir(sampleDir, { recursive: true })
    const songFile = path.join(sampleDir, 'repeat.wav')
    await writeFile(songFile, Buffer.from('RIFF0000WAVE'))
    const songUrl = pathToFileURL(songFile).href

    const audioFiber = kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({ rootDir: dir }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: executor.port,
        token: SECRET_TOKEN_VALUE,
      },
    )
    await audioFiber
    expect(warnings.some((msg) => msg.includes('silent null output device'))).toBe(true)

    const endedEvents: AudioEndedEvent[] = []
    kernel.root.on(AUDIO_EVENT_ENDED, (event) => {
      endedEvents.push(event)
    })

    // Play #1 (playbackId=1) -> stop -> immediate replay #2 of exact same URL (playbackId=2)
    await kernel.root.audio.play({ channel: AudioChannel.VOICE, url: songUrl, title: 'Repeat' })
    await kernel.root.audio.stop(AudioChannel.VOICE)
    await kernel.root.audio.play({ channel: AudioChannel.VOICE, url: songUrl, title: 'Repeat' })

    // Late player.ended(stopped) for playbackId=1 arrives AFTER play #2 is active
    executor.emitNotification(ExecutorNotificationMethod.PLAYER_ENDED, {
      channel: AudioChannel.VOICE,
      url: songUrl,
      reason: AudioEndedReason.STOPPED,
      playbackId: 1,
    })
    await new Promise((resolve) => setTimeout(resolve, TEST_LATE_STOP_SETTLE_MS))

    // Playback #2 must remain active and un-ended!
    expect(kernel.root.audio.getState().voice.playing).toBe(true)
    expect(endedEvents).toHaveLength(0)

    // Matching playbackId=2 completed ends playback #2 cleanly
    executor.emitNotification(ExecutorNotificationMethod.PLAYER_ENDED, {
      channel: AudioChannel.VOICE,
      url: songUrl,
      reason: AudioEndedReason.COMPLETED,
      playbackId: 2,
    })
    await waitUntil(() => endedEvents.length === 1)
    expect(kernel.root.audio.getState().voice.playing).toBe(false)
    expect(endedEvents[0]).toMatchObject({
      channel: AudioChannel.VOICE,
      reason: AudioEndedReason.COMPLETED,
      playbackId: 2,
    })

    unsubscribeLogs()
    await audioFiber.dispose()
  })

  it('hot-rebinds all 4 audio RPCs when webui mounts after AudioService or reloads', async () => {
    const executor = await startMockAudioExecutor({ token: SECRET_TOKEN_VALUE })
    executors.push(executor)

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    const audioFiber = await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({ rootDir: dir }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: executor.port,
        token: SECRET_TOKEN_VALUE,
      },
    )

    const lateWebuiFiber = await kernel.mountRootChild(
      RootChildGroup.CONTROL_PLANE,
      MockWebuiControlPlaneService,
    )
    const lateWebui = kernel.root.get('webui', true) as MockWebuiControlPlaneService
    expect([...lateWebui.registeredRpcs.keys()].sort()).toEqual([
      'audio.getState',
      'audio.listDevices',
      'audio.setDevice',
      'audio.setVolume',
    ])

    await lateWebuiFiber.dispose()
    expect(lateWebui.registeredRpcs.size).toBe(0)

    const reloadedWebuiFiber = await kernel.mountRootChild(
      RootChildGroup.CONTROL_PLANE,
      MockWebuiControlPlaneService,
    )
    const reloadedWebui = kernel.root.get('webui', true) as MockWebuiControlPlaneService
    expect([...reloadedWebui.registeredRpcs.keys()].sort()).toEqual([
      'audio.getState',
      'audio.listDevices',
      'audio.setDevice',
      'audio.setVolume',
    ])

    await audioFiber.dispose()
    expect(reloadedWebui.registeredRpcs.size).toBe(0)
    await reloadedWebuiFiber.dispose()
  })

  it('VT-L6: stop() and newer play() cancel pending file, HTTP, and transcode play attempts without issuing stale player.play', async () => {
    const executor = await startMockAudioExecutor({ token: SECRET_TOKEN_VALUE })
    executors.push(executor)

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    const musicDir = path.join(dir, 'data', 'music')
    const cacheDir = path.join(dir, DEFAULT_HTTP_AUDIO_CACHE_DIR)
    await mkdir(musicDir, { recursive: true })
    await mkdir(cacheDir, { recursive: true })

    const localWav = path.join(musicDir, 'local.wav')
    const opusFileA = path.join(musicDir, 'track-a.opus')
    const opusFileB = path.join(musicDir, 'track-b.opus')
    await writeFile(localWav, Buffer.from('RIFFlocal'))
    await writeFile(opusFileA, Buffer.from('OggS-opus-a'))
    await writeFile(opusFileB, Buffer.from('OggS-opus-b'))

    // Controlled HTTP server that delays response until released or aborted.
    const httpRequestArrived = Promise.withResolvers<void>()
    const httpResponseRelease = Promise.withResolvers<void>()
    const delayedHttpServer = createServer((_req, res) => {
      httpRequestArrived.resolve()
      void httpResponseRelease.promise.then(() => {
        if (!res.writableEnded) {
          res.writeHead(HTTP_STATUS_OK, { 'content-type': 'audio/wav' })
          res.end(Buffer.from('RIFFdelayedhttp'))
        }
      })
    })
    await new Promise<void>((resolveListen) => {
      delayedHttpServer.listen(0, DEFAULT_EXECUTOR_HOST, () => resolveListen())
    })
    extraServers.push(delayedHttpServer)
    const httpPort = (delayedHttpServer.address() as AddressInfo).port
    const delayedHttpUrl = `http://${DEFAULT_EXECUTOR_HOST}:${String(httpPort)}/delayed.wav`

    let notifyFirstTranscodeStarted: (() => void) | null = null
    const firstTranscodeStarted = new Promise<void>((resolveStarted) => {
      notifyFirstTranscodeStarted = resolveStarted
    })
    let transcodeAttempt = 0

    const audioFiber = await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({
        rootDir: dir,
        allowHttpLoopback: true,
        ffmpegExecFile: async (_file, args, options) => {
          transcodeAttempt += 1
          const outputPath = args.at(-1) as string
          await writeFile(outputPath, Buffer.from('RIFFtranscoded'))
          if (transcodeAttempt === 1) {
            notifyFirstTranscodeStarted?.()
            await new Promise<void>((_resolveDone, rejectDone) => {
              options.signal?.addEventListener(
                'abort',
                () => rejectDone(new Error('ffmpeg aborted by test')),
                { once: true },
              )
              if (options.signal?.aborted) rejectDone(new Error('ffmpeg aborted immediately'))
            })
          }
        },
      }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: executor.port,
        token: SECRET_TOKEN_VALUE,
        ffmpegPath: '/mock/ffmpeg',
      },
    )

    const audio = kernel.root.audio

    // 1. Local file play() immediately followed by stop() before async realpath resolves.
    const callsBeforeLocalRace = executor.calls.length
    const localPlayPromise = audio.play({
      channel: AudioChannel.MUSIC,
      url: pathToFileURL(localWav).href,
      title: 'CancelledLocal',
    })
    const localStopPromise = audio.stop(AudioChannel.MUSIC)
    await expect(localPlayPromise).rejects.toMatchObject({ code: AudioErrorCode.RPC_ABORTED })
    await localStopPromise

    const localRaceMethods = executor.calls.slice(callsBeforeLocalRace).map((call) => call.method)
    expect(localRaceMethods).toContain(ExecutorRpcMethod.PLAYER_STOP)
    expect(localRaceMethods).not.toContain(ExecutorRpcMethod.PLAYER_PLAY)
    expect(audio.getState().music.playing).toBe(false)

    // 2. HTTP download play() cancelled by stop() while response is in flight.
    const callsBeforeHttpRace = executor.calls.length
    const httpPlayPromise = audio.play({
      channel: AudioChannel.MUSIC,
      url: delayedHttpUrl,
      format: WAV_FORMAT,
      title: 'CancelledHttp',
    })
    const httpPlayRejection = expect(httpPlayPromise).rejects.toMatchObject({
      code: AudioErrorCode.RPC_ABORTED,
    })
    await httpRequestArrived.promise
    await audio.stop(AudioChannel.MUSIC)
    httpResponseRelease.resolve()
    await httpPlayRejection

    const httpRaceMethods = executor.calls.slice(callsBeforeHttpRace).map((call) => call.method)
    expect(httpRaceMethods).not.toContain(ExecutorRpcMethod.PLAYER_PLAY)
    expect(audio.getState().music.playing).toBe(false)
    expect(await readdir(cacheDir)).toEqual([])

    // 3. Newer transcode play(B) supersedes preparing transcode play(A); only B plays and temp A is cleaned up.
    const callsBeforeTranscodeRace = executor.calls.length
    const transcodePlayA = audio.play({
      channel: AudioChannel.MUSIC,
      url: pathToFileURL(opusFileA).href,
      format: OPUS_FORMAT,
      title: 'SupersededOpusA',
    })
    const transcodePlayARejection = expect(transcodePlayA).rejects.toMatchObject({
      code: AudioErrorCode.RPC_ABORTED,
    })
    await firstTranscodeStarted
    await audio.play({
      channel: AudioChannel.MUSIC,
      url: pathToFileURL(opusFileB).href,
      format: OPUS_FORMAT,
      title: 'WinningOpusB',
    })
    await transcodePlayARejection

    const playCallsAfterTranscode = executor.calls
      .slice(callsBeforeTranscodeRace)
      .filter((call) => call.method === ExecutorRpcMethod.PLAYER_PLAY)
    expect(playCallsAfterTranscode).toHaveLength(1)
    expect(playCallsAfterTranscode[0]?.params?.title).toBe('WinningOpusB')
    expect(audio.getState().music.playing).toBe(true)
    expect(audio.getState().music.title).toBe('WinningOpusB')

    const remainingCacheFiles = await readdir(cacheDir)
    expect(remainingCacheFiles).toHaveLength(1)

    await audioFiber.dispose()
  })

  it('VT-L9: increments executorGeneration across reconnects, resets lastStoppedPlaybackId, and attaches executorGeneration to audio/ended', async () => {
    let sessionPlaybackId = 0
    const executor = await startMockAudioExecutor({
      token: SECRET_TOKEN_VALUE,
      onPlay: (ws, frame) => {
        sessionPlaybackId += 1
        sendMockRpcReply(ws, frame.id, {
          ok: true,
          channel: frame.params?.channel ?? AudioChannel.VOICE,
          durationMs: TEST_DURATION_MS,
          playbackId: sessionPlaybackId,
        })
        return true
      },
    })
    executors.push(executor)

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    const endedEvents: AudioEndedEvent[] = []
    kernel.root.on(AUDIO_EVENT_ENDED, (event) => endedEvents.push(event))

    const audioFiber = await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({
        rootDir: dir,
        reconnectBaseDelayMs: FAST_RECONNECT_BASE_MS,
        reconnectMaxDelayMs: FAST_RECONNECT_MAX_MS,
      }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: executor.port,
        token: SECRET_TOKEN_VALUE,
      },
    )

    // Session 1: play playbackId=1 -> stop (records lastStoppedPlaybackId=1) -> emit ended(stopped).
    await kernel.root.audio.play({
      channel: AudioChannel.VOICE,
      audioBase64: Buffer.from('RIFFs1').toString('base64'),
      format: 'wav',
      title: 'Session1',
    })
    await kernel.root.audio.stop(AudioChannel.VOICE)
    executor.emitNotification(ExecutorNotificationMethod.PLAYER_ENDED, {
      channel: AudioChannel.VOICE,
      url: '',
      reason: AudioEndedReason.STOPPED,
      playbackId: 1,
    })
    await waitUntil(() => endedEvents.length === 1)
    expect(endedEvents[0]).toMatchObject({
      channel: AudioChannel.VOICE,
      reason: AudioEndedReason.STOPPED,
      playbackId: 1,
      executorGeneration: 1,
    })

    // Start another active track in Session 1, then drop connection (simulating executor restart).
    await kernel.root.audio.play({
      channel: AudioChannel.VOICE,
      audioBase64: Buffer.from('RIFFs1crash').toString('base64'),
      format: 'wav',
      title: 'Session1Interrupted',
    })
    const connectionsBeforeDrop = executor.getConnectionCount()
    // Reset executor playbackId counter to simulate a brand new C++ process.
    sessionPlaybackId = 0
    executor.dropConnections()

    await waitUntil(
      () => executor.getConnectionCount() > connectionsBeforeDrop && kernel.root.audio.connected,
    )
    const interruptedEvent = endedEvents.find(
      (event) => event.reason === AudioEndedReason.ERROR && event.channel === AudioChannel.VOICE,
    )
    expect(interruptedEvent?.executorGeneration).toBe(1)

    // Session 2: new process numbers playbackId starting at 1 again; must NOT be dropped by Session 1's lastStoppedPlaybackId.
    await kernel.root.audio.play({
      channel: AudioChannel.VOICE,
      audioBase64: Buffer.from('RIFFs2').toString('base64'),
      format: 'wav',
      title: 'Session2',
    })
    executor.emitNotification(ExecutorNotificationMethod.PLAYER_ENDED, {
      channel: AudioChannel.VOICE,
      url: '',
      reason: AudioEndedReason.COMPLETED,
      playbackId: 1,
    })
    await waitUntil(() => endedEvents.some((event) => event.reason === AudioEndedReason.COMPLETED))
    const completedEvent = endedEvents.find((event) => event.reason === AudioEndedReason.COMPLETED)
    expect(completedEvent).toMatchObject({
      channel: AudioChannel.VOICE,
      reason: AudioEndedReason.COMPLETED,
      playbackId: 1,
      executorGeneration: 2,
    })
    expect(kernel.root.audio.getState().voice.playing).toBe(false)

    await audioFiber.dispose()
  })

  it('VT-L10: preserves active track A, temp file, and auto-ducking when replacement play(B) fails, and transitions to idle if A ended mid-RPC', async () => {
    let nextPlaybackId = 0
    let playBehavior: 'ok' | 'fail' | 'end-active-then-fail' = 'ok'
    let activePlaybackId = 0
    let activeExecutorUrl = ''

    const executor = await startMockAudioExecutor({
      token: SECRET_TOKEN_VALUE,
      onPlay: (ws, frame) => {
        if (frame.params?.channel !== AudioChannel.VOICE) return false
        if (playBehavior === 'fail') {
          sendMockRpcError(ws, frame.id, REMOTE_DECODE_ERROR_CODE, 'Decode failed for B')
          return true
        }
        if (playBehavior === 'end-active-then-fail') {
          ws.send(
            JSON.stringify({
              jsonrpc: JSONRPC_VERSION,
              method: ExecutorNotificationMethod.PLAYER_ENDED,
              params: {
                channel: AudioChannel.VOICE,
                url: activeExecutorUrl,
                reason: AudioEndedReason.COMPLETED,
                playbackId: activePlaybackId,
              },
            }),
          )
          setTimeout(() => {
            sendMockRpcError(
              ws,
              frame.id,
              REMOTE_DECODE_ERROR_CODE,
              'Decode failed for C after A2 ended',
            )
          }, TEST_MID_RPC_ERROR_DELAY_MS)
          return true
        }
        nextPlaybackId += 1
        activePlaybackId = nextPlaybackId
        activeExecutorUrl = typeof frame.params?.url === 'string' ? frame.params.url : ''
        sendMockRpcReply(ws, frame.id, {
          ok: true,
          channel: AudioChannel.VOICE,
          durationMs: TEST_DURATION_MS,
          playbackId: nextPlaybackId,
        })
        return true
      },
    })
    executors.push(executor)

    const { dir, kernel } = await createTestWorkspaceWithConfig()
    tempDirs.push(dir)
    kernels.push(kernel)

    const musicDir = path.join(dir, 'data', 'music')
    const cacheDir = path.join(dir, DEFAULT_HTTP_AUDIO_CACHE_DIR)
    await mkdir(musicDir, { recursive: true })
    await mkdir(cacheDir, { recursive: true })

    const opusA = path.join(musicDir, 'voice-a.opus')
    const opusA2 = path.join(musicDir, 'voice-a2.opus')
    const opusB = path.join(musicDir, 'voice-b.opus')
    const opusC = path.join(musicDir, 'voice-c.opus')
    await writeFile(opusA, Buffer.from('OggS-A'))
    await writeFile(opusA2, Buffer.from('OggS-A2'))
    await writeFile(opusB, Buffer.from('OggS-B'))
    await writeFile(opusC, Buffer.from('OggS-C'))

    const endedEvents: AudioEndedEvent[] = []
    kernel.root.on(AUDIO_EVENT_ENDED, (event) => endedEvents.push(event))

    const audioFiber = await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({
        rootDir: dir,
        attackFadeMs: 0,
        releaseFadeMs: 0,
        ffmpegExecFile: async (_file, args) => {
          const outputPath = args.at(-1) as string
          await writeFile(outputPath, Buffer.from('RIFFtranscoded'))
        },
      }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: executor.port,
        token: SECRET_TOKEN_VALUE,
        ffmpegPath: '/mock/ffmpeg',
        musicVolume: TEST_FULL_MUSIC_VOLUME,
        ducking: { enabled: true, ratio: 0.3, releaseDelayMs: 0 },
      },
    )

    const audio = kernel.root.audio

    // Start music at 100%, then voice track A (transcoded temp file A, playbackId=1) -> ducks music to 30.
    await audio.play({
      channel: AudioChannel.MUSIC,
      audioBase64: Buffer.from('RIFFbgm').toString('base64'),
      format: WAV_FORMAT,
      title: 'BGM',
    })
    await audio.play({
      channel: AudioChannel.VOICE,
      url: pathToFileURL(opusA).href,
      format: OPUS_FORMAT,
      title: 'VoiceA',
    })
    await waitUntil(() => hasMusicVolumeCall(executor.calls, TEST_DUCKED_FULL_VOLUME))
    const filesWithA = await readdir(cacheDir)
    expect(filesWithA).toHaveLength(1)
    const tempFileA = filesWithA[0] as string
    const urlA = activeExecutorUrl

    // Sub-case 1: replacement play(B) fails -> A stays playing, ducking stays at 30, temp B deleted, temp A kept.
    const callsBeforeFailedReplace = executor.calls.length
    playBehavior = 'fail'
    await expect(
      audio.play({
        channel: AudioChannel.VOICE,
        url: pathToFileURL(opusB).href,
        format: OPUS_FORMAT,
        title: 'BrokenVoiceB',
      }),
    ).rejects.toMatchObject({ code: AudioErrorCode.RPC_REMOTE_ERROR })

    expect(audio.getState().voice.playing).toBe(true)
    expect(audio.getState().voice.title).toBe('VoiceA')
    expect(
      hasMusicVolumeCall(executor.calls, TEST_FULL_MUSIC_VOLUME, callsBeforeFailedReplace),
    ).toBe(false)
    await waitUntil(async () => (await readdir(cacheDir)).length === 1)
    expect(await readdir(cacheDir)).toEqual([tempFileA])

    // Subsequent natural completion of A fires audio/ended, deletes temp A, and releases ducking to 100.
    executor.emitNotification(ExecutorNotificationMethod.PLAYER_ENDED, {
      channel: AudioChannel.VOICE,
      url: urlA,
      reason: AudioEndedReason.COMPLETED,
      playbackId: 1,
    })
    await waitUntil(() => endedEvents.length === 1)
    expect(endedEvents[0]).toMatchObject({
      channel: AudioChannel.VOICE,
      reason: AudioEndedReason.COMPLETED,
      playbackId: 1,
    })
    expect(audio.getState().voice.playing).toBe(false)
    await waitUntil(async () => (await readdir(cacheDir)).length === 0)
    await waitUntil(() =>
      hasMusicVolumeCall(executor.calls, TEST_FULL_MUSIC_VOLUME, callsBeforeFailedReplace),
    )

    // Sub-case 2: while replacement play(C) is in flight, A2 ends naturally -> C fails -> bus transitions to idle cleanly.
    playBehavior = 'ok'
    await audio.play({
      channel: AudioChannel.VOICE,
      url: pathToFileURL(opusA2).href,
      format: OPUS_FORMAT,
      title: 'VoiceA2',
    })
    const callsBeforeEndMidRpc = executor.calls.length
    playBehavior = 'end-active-then-fail'
    await expect(
      audio.play({
        channel: AudioChannel.VOICE,
        url: pathToFileURL(opusC).href,
        format: OPUS_FORMAT,
        title: 'BrokenVoiceC',
      }),
    ).rejects.toMatchObject({ code: AudioErrorCode.RPC_REMOTE_ERROR })

    expect(audio.getState().voice.playing).toBe(false)
    expect(endedEvents).toHaveLength(2)
    expect(endedEvents[1]).toMatchObject({
      channel: AudioChannel.VOICE,
      reason: AudioEndedReason.COMPLETED,
      playbackId: 2,
    })
    await waitUntil(async () => (await readdir(cacheDir)).length === 0)
    await waitUntil(() =>
      hasMusicVolumeCall(executor.calls, TEST_FULL_MUSIC_VOLUME, callsBeforeEndMidRpc),
    )

    await audioFiber.dispose()
  })
})
