import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ConfigServiceImpl,
  createKernel,
  type KernelHandle,
  RootChildGroup,
  SsrfErrorCode,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type RawData, type WebSocket, WebSocketServer } from 'ws'
import {
  AUDIO_EVENT_ENDED,
  AudioChannel,
  type AudioEndedEvent,
  AudioEndedReason,
  AudioErrorCode,
  AudioExecutorMode,
  AudioFormat,
  createAudioPlugin,
  DEFAULT_EXECUTOR_HOST,
  DEFAULT_HTTP_AUDIO_CACHE_DIR,
  EXECUTOR_FEATURE_AAC_M4A,
  EXPECTED_EXECUTOR_ROLE,
  EXPECTED_PROTOCOL_VERSION,
  ExecutorNotificationMethod,
  ExecutorRpcMethod,
  HTTP_AUDIO_TEMP_FILE_PREFIX,
  HttpAudioBridge,
  isHttpAudioUrl,
  JSONRPC_VERSION,
  needsFfmpegTranscode,
} from '../src/index.ts'

const TEST_TOKEN = 'http-bridge-test-secret-token'
const HTTP_STATUS_OK = 200
const HTTP_STATUS_FOUND = 302
const HTTP_STATUS_UNAUTHORIZED = 401
const HTTP_STATUS_NOT_FOUND = 404
const WAIT_POLL_INTERVAL_MS = 10
const DEFAULT_WAIT_TIMEOUT_MS = 1_500
const SMALL_MAX_BYTES = 128
const OVERSIZED_BYTES = 512
const STALE_TTL_MS = 1_000
const PAST_AGE_OFFSET_MS = 10_000

const SAMPLE_MP3_BYTES = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(32, 0xaa)])
const SAMPLE_WAV_BYTES = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WAVE'),
  Buffer.alloc(24, 0x11),
])
const SAMPLE_FLAC_BYTES = Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(24, 0x22)])
const SAMPLE_OGG_BYTES = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24, 0x33)])
const SAMPLE_M4S_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypiso5'),
  Buffer.alloc(20, 0x44),
])
const SAMPLE_ADTS_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xf1, 0x4c, 0x80]),
  Buffer.alloc(20, 0x55),
])

interface RecordedRpcCall {
  readonly method: string
  readonly params?: Readonly<Record<string, unknown>>
}

interface MockExecutorHarness {
  readonly port: number
  readonly calls: RecordedRpcCall[]
  emitNotification(method: string, params: Readonly<Record<string, unknown>>): void
  close(): Promise<void>
}

interface HttpAudioTestServer {
  readonly port: number
  readonly baseUrl: string
  readonly recordedHeaders: Array<Readonly<Record<string, string | string[] | undefined>>>
  close(): Promise<void>
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs: number = DEFAULT_WAIT_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Condition did not become true within ${String(timeoutMs)}ms`)
    }
    await new Promise((resolveTick) => setTimeout(resolveTick, WAIT_POLL_INTERVAL_MS))
  }
}

async function startLocalAudioHttpServer(): Promise<HttpAudioTestServer> {
  const recordedHeaders: Array<Readonly<Record<string, string | string[] | undefined>>> = []
  const server = createServer((req, res) => {
    recordedHeaders.push({ ...req.headers })
    const reqUrl = req.url ?? '/'

    if (reqUrl.startsWith('/track.mp3')) {
      res.writeHead(HTTP_STATUS_OK, { 'Content-Type': 'audio/mpeg; charset=binary' })
      res.end(SAMPLE_MP3_BYTES)
      return
    }
    if (reqUrl.startsWith('/voice-stream')) {
      res.writeHead(HTTP_STATUS_OK, { 'Content-Type': 'audio/wav' })
      res.end(SAMPLE_WAV_BYTES)
      return
    }
    if (reqUrl.startsWith('/lossless.flac')) {
      res.writeHead(HTTP_STATUS_OK, { 'Content-Type': 'application/octet-stream' })
      res.end(SAMPLE_FLAC_BYTES)
      return
    }
    if (reqUrl.startsWith('/magic-ogg')) {
      res.writeHead(HTTP_STATUS_OK, { 'Content-Type': 'application/octet-stream' })
      res.end(SAMPLE_OGG_BYTES)
      return
    }
    if (reqUrl.startsWith('/dash-track.m4s')) {
      res.writeHead(HTTP_STATUS_OK, { 'Content-Type': 'application/octet-stream' })
      res.end(SAMPLE_M4S_BYTES)
      return
    }
    if (reqUrl.startsWith('/magic-ftyp')) {
      res.writeHead(HTTP_STATUS_OK, { 'Content-Type': 'application/octet-stream' })
      res.end(SAMPLE_M4S_BYTES)
      return
    }
    if (reqUrl.startsWith('/magic-adts')) {
      res.writeHead(HTTP_STATUS_OK, { 'Content-Type': 'application/octet-stream' })
      res.end(SAMPLE_ADTS_BYTES)
      return
    }
    if (reqUrl.startsWith('/oversized.mp3')) {
      res.writeHead(HTTP_STATUS_OK, { 'Content-Type': 'audio/mpeg' })
      res.end(Buffer.alloc(OVERSIZED_BYTES, 0x55))
      return
    }
    if (reqUrl.startsWith('/empty.wav')) {
      res.writeHead(HTTP_STATUS_OK, { 'Content-Type': 'audio/wav' })
      res.end(Buffer.alloc(0))
      return
    }
    if (reqUrl.startsWith('/redirect-to-metadata')) {
      res.writeHead(HTTP_STATUS_FOUND, {
        Location: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      })
      res.end()
      return
    }
    if (reqUrl.startsWith('/slow-stream')) {
      res.writeHead(HTTP_STATUS_OK, { 'Content-Type': 'audio/mpeg' })
      res.write(SAMPLE_MP3_BYTES.subarray(0, 4))
      return
    }

    res.writeHead(HTTP_STATUS_NOT_FOUND)
    res.end('not found')
  })

  await new Promise<void>((resolveListen) => {
    server.listen(0, DEFAULT_EXECUTOR_HOST, () => resolveListen())
  })
  const address = server.address() as AddressInfo
  return {
    port: address.port,
    baseUrl: `http://${DEFAULT_EXECUTOR_HOST}:${String(address.port)}`,
    recordedHeaders,
    async close(): Promise<void> {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    },
  }
}

async function startMockExecutor(
  token: string,
  features?: readonly string[],
): Promise<MockExecutorHarness> {
  const httpServer = createServer()
  const wsServer = new WebSocketServer({ noServer: true })
  const calls: RecordedRpcCall[] = []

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

  wsServer.on('connection', (ws: WebSocket) => {
    ws.on('message', (rawData: RawData) => {
      const frame = JSON.parse(rawData.toString()) as {
        readonly id: number
        readonly method: string
        readonly params?: Record<string, unknown>
      }
      calls.push({ method: frame.method, params: frame.params })
      if (frame.method === ExecutorRpcMethod.SYSTEM_HELLO) {
        ws.send(
          JSON.stringify({
            jsonrpc: JSONRPC_VERSION,
            id: frame.id,
            result: {
              protocolVersion: EXPECTED_PROTOCOL_VERSION,
              role: EXPECTED_EXECUTOR_ROLE,
              platform: process.platform,
              backend: 'mock-null-audio',
              ...(features !== undefined ? { features } : {}),
            },
          }),
        )
        return
      }
      ws.send(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id: frame.id, result: { ok: true } }))
    })
  })

  await new Promise<void>((resolveListen) => {
    httpServer.listen(0, DEFAULT_EXECUTOR_HOST, () => resolveListen())
  })
  const address = httpServer.address() as AddressInfo

  return {
    port: address.port,
    calls,
    emitNotification(method, params) {
      const payload = JSON.stringify({ jsonrpc: JSONRPC_VERSION, method, params })
      for (const client of wsServer.clients) client.send(payload)
    },
    async close(): Promise<void> {
      for (const client of wsServer.clients) client.terminate()
      await new Promise<void>((resolveWs) => wsServer.close(() => resolveWs()))
      await new Promise<void>((resolveHttp) => httpServer.close(() => resolveHttp()))
    },
  }
}

async function createTestWorkspace(): Promise<{
  readonly dir: string
  readonly kernel: KernelHandle
}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'elysia-http-audio-bridge-'))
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
  await writeFile(secretsPath, JSON.stringify({ version: 1, secrets: {} }), 'utf8')

  const kernel = createKernel({ rootDir: dir, configPath })
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
    configPath,
    secretsPath,
    redactor: kernel.redactor,
  })
  return { dir, kernel }
}

describe('HttpAudioBridge DNS-pinning SSRF guard and AudioService HTTP(S) -> file:// bridging', () => {
  const tempDirs: string[] = []
  const kernels: KernelHandle[] = []
  const executors: MockExecutorHarness[] = []
  const httpServers: HttpAudioTestServer[] = []
  const bridges: HttpAudioBridge[] = []

  afterEach(async () => {
    for (const bridge of bridges.splice(0)) await bridge.dispose()
    for (const kernel of kernels.splice(0)) await kernel.shutdown()
    for (const executor of executors.splice(0)) await executor.close()
    for (const server of httpServers.splice(0)) await server.close()
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  it('blocks loopback (127.0.0.1 / localhost), cloud metadata (169.254.169.254), RFC1918, and SSRF redirects by default', async () => {
    expect(isHttpAudioUrl('http://example.com/a.mp3')).toBe(true)
    expect(isHttpAudioUrl('https://example.com/a.mp3')).toBe(true)
    expect(isHttpAudioUrl('file:///tmp/a.wav')).toBe(false)

    const httpServer = await startLocalAudioHttpServer()
    httpServers.push(httpServer)
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-http-ssrf-'))
    tempDirs.push(tempDir)
    const cacheDir = path.join(tempDir, DEFAULT_HTTP_AUDIO_CACHE_DIR)

    const strictBridge = new HttpAudioBridge({ cacheDir })
    bridges.push(strictBridge)

    await expect(strictBridge.bridgeUrl(`${httpServer.baseUrl}/track.mp3`)).rejects.toMatchObject({
      code: SsrfErrorCode.BLOCKED_IP,
    })
    await expect(
      strictBridge.bridgeUrl(`http://localhost:${String(httpServer.port)}/track.mp3`),
    ).rejects.toMatchObject({
      code: SsrfErrorCode.BLOCKED_HOST,
    })
    await expect(
      strictBridge.bridgeUrl('http://169.254.169.254/latest/meta-data/'),
    ).rejects.toMatchObject({
      code: SsrfErrorCode.BLOCKED_IP,
    })
    await expect(strictBridge.bridgeUrl('http://10.0.0.1/internal.mp3')).rejects.toMatchObject({
      code: SsrfErrorCode.BLOCKED_IP,
    })

    // Zero HTTP requests reached the local server when allowLoopback is false.
    expect(httpServer.recordedHeaders).toHaveLength(0)

    // Even when allowLoopback is opted-in for local testing, cloud metadata and redirects to it stay strictly blocked.
    const loopbackBridge = new HttpAudioBridge({ cacheDir, allowLoopback: true })
    bridges.push(loopbackBridge)

    await expect(
      loopbackBridge.bridgeUrl('http://169.254.169.254/latest/meta-data/'),
    ).rejects.toMatchObject({
      code: SsrfErrorCode.BLOCKED_IP,
    })
    await expect(
      loopbackBridge.bridgeUrl(`${httpServer.baseUrl}/redirect-to-metadata`),
    ).rejects.toMatchObject({
      code: SsrfErrorCode.BLOCKED_IP,
    })
  })

  it('infers .mp3/.wav/.flac/.ogg extensions, enforces response byte cap & AbortSignal, and sweeps expired files', async () => {
    const httpServer = await startLocalAudioHttpServer()
    httpServers.push(httpServer)
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-http-types-'))
    tempDirs.push(tempDir)
    const cacheDir = path.join(tempDir, DEFAULT_HTTP_AUDIO_CACHE_DIR)

    const bridge = new HttpAudioBridge({
      cacheDir,
      allowLoopback: true,
      maxBytes: SMALL_MAX_BYTES,
      staleTtlMs: STALE_TTL_MS,
    })
    bridges.push(bridge)

    // 1. Content-Type audio/mpeg -> .mp3
    const mp3 = await bridge.bridgeUrl(`${httpServer.baseUrl}/track.mp3`)
    expect(mp3.extension).toBe('.mp3')
    expect(mp3.format).toBe(AudioFormat.MP3)
    expect(await readFile(mp3.filePath)).toEqual(SAMPLE_MP3_BYTES)

    // 2. Content-Type audio/wav on extensionless path -> .wav
    const wav = await bridge.bridgeUrl(`${httpServer.baseUrl}/voice-stream`)
    expect(wav.extension).toBe('.wav')
    expect(wav.format).toBe(AudioFormat.WAV)
    expect(await readFile(wav.filePath)).toEqual(SAMPLE_WAV_BYTES)

    // 3. URL extension .flac on application/octet-stream -> .flac
    const flac = await bridge.bridgeUrl(`${httpServer.baseUrl}/lossless.flac?sig=abc`)
    expect(flac.extension).toBe('.flac')
    expect(flac.format).toBe(AudioFormat.FLAC)

    // 4. Magic bytes OggS on extensionless application/octet-stream -> .ogg
    const ogg = await bridge.bridgeUrl(`${httpServer.baseUrl}/magic-ogg`)
    expect(ogg.extension).toBe('.ogg')
    expect(ogg.format).toBe(AudioFormat.OGG)

    // 5. Hard maxBytes limit rejects oversized responses without creating temp files.
    const countBeforeOversize = bridge.trackedFileCount
    await expect(bridge.bridgeUrl(`${httpServer.baseUrl}/oversized.mp3`)).rejects.toMatchObject({
      code: SsrfErrorCode.RESPONSE_TOO_LARGE,
    })
    expect(bridge.trackedFileCount).toBe(countBeforeOversize)

    // 6. Non-2xx and empty bodies fail cleanly.
    await expect(bridge.bridgeUrl(`${httpServer.baseUrl}/missing.mp3`)).rejects.toMatchObject({
      code: AudioErrorCode.HTTP_BRIDGE_FAILED,
    })
    await expect(bridge.bridgeUrl(`${httpServer.baseUrl}/empty.wav`)).rejects.toMatchObject({
      code: AudioErrorCode.INVALID_SOURCE,
    })

    // 7. AbortSignal cancels in-flight downloads cleanly.
    const abortController = new AbortController()
    const slowPromise = bridge.bridgeUrl(`${httpServer.baseUrl}/slow-stream`, {
      signal: abortController.signal,
    })
    setTimeout(() => abortController.abort(new Error('cancel-download')), 25)
    await expect(slowPromise).rejects.toMatchObject({ code: AudioErrorCode.RPC_ABORTED })

    // 8. sweepExpiredFiles deletes old orphaned temp files while preserving active ones.
    const staleFile = path.join(cacheDir, `${HTTP_AUDIO_TEMP_FILE_PREFIX}orphaned.mp3`)
    await writeFile(staleFile, SAMPLE_MP3_BYTES)
    const pastTime = new Date(Date.now() - PAST_AGE_OFFSET_MS)
    await utimes(staleFile, pastTime, pastTime)

    const removedCount = await bridge.sweepExpiredFiles(new Set([mp3.filePath]))
    expect(removedCount).toBe(1)
    expect(existsSync(staleFile)).toBe(false)
    expect(existsSync(mp3.filePath)).toBe(true)

    // 9. dispose() removes all remaining tracked temporary files.
    await bridge.dispose()
    expect(existsSync(mp3.filePath)).toBe(false)
    expect(existsSync(wav.filePath)).toBe(false)
    expect(existsSync(flac.filePath)).toBe(false)
    expect(existsSync(ogg.filePath)).toBe(false)
    expect(await readdir(cacheDir)).toEqual([])
  })

  it('bridges HTTP(S) URLs in AudioService.play to controlled file:// URLs and cleans up temp files on ended, stop, and dispose', async () => {
    const httpServer = await startLocalAudioHttpServer()
    httpServers.push(httpServer)
    const executor = await startMockExecutor(TEST_TOKEN)
    executors.push(executor)

    const { dir, kernel } = await createTestWorkspace()
    tempDirs.push(dir)
    kernels.push(kernel)

    const endedEvents: AudioEndedEvent[] = []
    kernel.root.on(AUDIO_EVENT_ENDED, (event) => endedEvents.push(event))

    const audioFiber = kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({
        rootDir: dir,
        allowHttpLoopback: true,
        attackFadeMs: 0,
        releaseFadeMs: 0,
      }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: executor.port,
        token: TEST_TOKEN,
      },
    )
    await audioFiber

    const audio = kernel.root.audio

    // 1. SSRF still blocks cloud metadata via AudioService.play even when allowHttpLoopback is true.
    await expect(
      audio.play({
        channel: AudioChannel.MUSIC,
        url: 'http://169.254.169.254/latest/meta-data/',
      }),
    ).rejects.toMatchObject({ code: SsrfErrorCode.BLOCKED_IP })

    // 2. Play MP3 from local HTTP server -> bridged to controlled file:// inside data/cache/audio-http.
    const mp3HttpUrl = `${httpServer.baseUrl}/track.mp3`
    await audio.play({
      channel: AudioChannel.MUSIC,
      url: mp3HttpUrl,
      headers: { Referer: 'https://music.example.com' },
      title: 'Remote MP3',
    })

    const playCall = executor.calls.at(-1)
    expect(playCall?.method).toBe(ExecutorRpcMethod.PLAYER_PLAY)
    const bridgedMp3Url = playCall?.params?.url as string
    expect(bridgedMp3Url.startsWith('file://')).toBe(true)
    expect(bridgedMp3Url.endsWith('.mp3')).toBe(true)
    expect(playCall?.params?.format).toBe(AudioFormat.MP3)
    expect(playCall?.params?.headers).toBeUndefined()

    const bridgedMp3Path = fileURLToPath(bridgedMp3Url)
    expect(existsSync(bridgedMp3Path)).toBe(true)
    expect(await readFile(bridgedMp3Path)).toEqual(SAMPLE_MP3_BYTES)
    expect(audio.getState().music.url).toBe(mp3HttpUrl)

    // When executor emits player.ended with the bridged file:// URL, AudioService translates
    // url back to the original HTTP URL for consumers (like jukebox) AND deletes the temp file!
    executor.emitNotification(ExecutorNotificationMethod.PLAYER_ENDED, {
      channel: AudioChannel.MUSIC,
      url: bridgedMp3Url,
      reason: AudioEndedReason.COMPLETED,
    })
    await waitUntil(() => endedEvents.length === 1 && !existsSync(bridgedMp3Path))
    expect(endedEvents[0]).toEqual({
      channel: AudioChannel.MUSIC,
      url: mp3HttpUrl,
      reason: AudioEndedReason.COMPLETED,
      executorGeneration: 1,
    })

    // 3. Play WAV from local HTTP server -> audio.stop() cleans up the temporary file immediately.
    const wavHttpUrl = `${httpServer.baseUrl}/voice-stream`
    await audio.play({
      channel: AudioChannel.VOICE,
      url: wavHttpUrl,
      title: 'Remote WAV',
    })
    const wavPlayCall = executor.calls.at(-1)
    const bridgedWavUrl = wavPlayCall?.params?.url as string
    expect(bridgedWavUrl.startsWith('file://')).toBe(true)
    expect(bridgedWavUrl.endsWith('.wav')).toBe(true)
    const bridgedWavPath = fileURLToPath(bridgedWavUrl)
    expect(existsSync(bridgedWavPath)).toBe(true)

    await audio.stop(AudioChannel.VOICE)
    await vi.waitFor(() => expect(existsSync(bridgedWavPath)).toBe(false))

    // 4. Play another WAV and dispose the service -> temp file is cleaned up on dispose.
    await audio.play({
      channel: AudioChannel.MUSIC,
      url: wavHttpUrl,
    })
    const disposeWavUrl = executor.calls.at(-1)?.params?.url as string
    const disposeWavPath = fileURLToPath(disposeWavUrl)
    expect(existsSync(disposeWavPath)).toBe(true)

    await audioFiber.dispose()
    await vi.waitFor(() => expect(existsSync(disposeWavPath)).toBe(false))
    expect(await readdir(path.join(dir, DEFAULT_HTTP_AUDIO_CACHE_DIR))).toEqual([])
  })

  it('infers Bilibili DASH .m4s / ftyp / ADTS magic bytes, bypasses ffmpeg when executor advertises aac-m4a, and falls back to ffmpegPath when absent', async () => {
    const httpServer = await startLocalAudioHttpServer()
    httpServers.push(httpServer)

    expect(needsFfmpegTranscode(AudioFormat.M4S, [EXECUTOR_FEATURE_AAC_M4A])).toBe(false)
    expect(needsFfmpegTranscode(AudioFormat.M4S, ['dual-bus'])).toBe(true)
    expect(needsFfmpegTranscode(AudioFormat.OPUS, [EXECUTOR_FEATURE_AAC_M4A])).toBe(true)
    expect(needsFfmpegTranscode(AudioFormat.MP3, ['dual-bus'])).toBe(false)

    // 1. Sniffing check on .m4s URL, extensionless ftyp, and extensionless ADTS sync bytes
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-http-m4s-'))
    tempDirs.push(tempDir)
    const bridge = new HttpAudioBridge({
      cacheDir: path.join(tempDir, DEFAULT_HTTP_AUDIO_CACHE_DIR),
      allowLoopback: true,
    })
    bridges.push(bridge)

    const dashM4s = await bridge.bridgeUrl(`${httpServer.baseUrl}/dash-track.m4s?deadline=123`)
    expect(dashM4s.format).toBe(AudioFormat.M4S)
    expect(dashM4s.extension).toBe('.m4s')

    const magicFtyp = await bridge.bridgeUrl(`${httpServer.baseUrl}/magic-ftyp`)
    expect(magicFtyp.format).toBe(AudioFormat.M4A)
    expect(magicFtyp.extension).toBe('.m4a')

    const magicAdts = await bridge.bridgeUrl(`${httpServer.baseUrl}/magic-adts`)
    expect(magicAdts.format).toBe(AudioFormat.AAC)
    expect(magicAdts.extension).toBe('.aac')

    // 2. Executor WITHOUT aac-m4a feature + configured ffmpegPath -> transcodes to canonical WAV
    const linuxMockExecutor = await startMockExecutor(TEST_TOKEN, ['dual-bus'])
    executors.push(linuxMockExecutor)
    const linuxWorkspace = await createTestWorkspace()
    tempDirs.push(linuxWorkspace.dir)
    kernels.push(linuxWorkspace.kernel)

    const ffmpegCalls: Array<{ readonly file: string; readonly args: readonly string[] }> = []
    const linuxFiber = linuxWorkspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({
        rootDir: linuxWorkspace.dir,
        allowHttpLoopback: true,
        attackFadeMs: 0,
        releaseFadeMs: 0,
        ffmpegExecFile: async (file, args) => {
          ffmpegCalls.push({ file, args })
          const outPath = args[args.length - 1] as string
          await writeFile(outPath, SAMPLE_WAV_BYTES)
        },
      }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: linuxMockExecutor.port,
        token: TEST_TOKEN,
        ffmpegPath: '/usr/bin/ffmpeg',
      },
    )
    await linuxFiber

    await linuxWorkspace.kernel.root.audio.play({
      channel: AudioChannel.MUSIC,
      url: `${httpServer.baseUrl}/dash-track.m4s`,
      format: AudioFormat.M4S,
    })
    expect(ffmpegCalls).toHaveLength(1)
    expect(ffmpegCalls[0]?.file).toBe('/usr/bin/ffmpeg')
    expect(ffmpegCalls[0]?.args).toContain('pcm_s16le')

    const transcodedPlayCall = linuxMockExecutor.calls.at(-1)
    expect(transcodedPlayCall?.method).toBe(ExecutorRpcMethod.PLAYER_PLAY)
    expect(transcodedPlayCall?.params?.format).toBe(AudioFormat.WAV)
    const transcodedUrl = transcodedPlayCall?.params?.url as string
    expect(transcodedUrl.endsWith('.wav')).toBe(true)
    const transcodedPath = fileURLToPath(transcodedUrl)
    expect(existsSync(transcodedPath)).toBe(true)

    // Stopping cleans up the transcoded WAV file cleanly.
    await linuxWorkspace.kernel.root.audio.stop(AudioChannel.MUSIC)
    expect(existsSync(transcodedPath)).toBe(false)

    // 3. Executor WITH aac-m4a feature -> forwards native .m4s directly without invoking ffmpeg
    const winMockExecutor = await startMockExecutor(TEST_TOKEN, [
      'dual-bus',
      EXECUTOR_FEATURE_AAC_M4A,
    ])
    executors.push(winMockExecutor)
    const winWorkspace = await createTestWorkspace()
    tempDirs.push(winWorkspace.dir)
    kernels.push(winWorkspace.kernel)

    let nativeFfmpegInvocations = 0
    const winFiber = winWorkspace.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createAudioPlugin({
        rootDir: winWorkspace.dir,
        allowHttpLoopback: true,
        attackFadeMs: 0,
        releaseFadeMs: 0,
        ffmpegExecFile: async () => {
          nativeFfmpegInvocations += 1
        },
      }),
      {
        mode: AudioExecutorMode.ATTACH,
        port: winMockExecutor.port,
        token: TEST_TOKEN,
        ffmpegPath: '/usr/bin/ffmpeg',
      },
    )
    await winFiber

    await winWorkspace.kernel.root.audio.play({
      channel: AudioChannel.MUSIC,
      url: `${httpServer.baseUrl}/dash-track.m4s`,
      format: AudioFormat.M4S,
    })
    expect(nativeFfmpegInvocations).toBe(0)
    const directPlayCall = winMockExecutor.calls.at(-1)
    expect(directPlayCall?.params?.format).toBe(AudioFormat.M4S)
    const directPlayUrl = String(directPlayCall?.params?.url ?? '')
    expect(directPlayUrl.endsWith('.m4s')).toBe(true)
  })
})
