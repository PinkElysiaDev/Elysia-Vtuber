/**
 * V2 + V3 VTuber Workstation end-to-end multi-package convergence integration test.
 *
 * Mounts REAL workspace services (`kernel`, `database`, `protocol`, `runtime`, `agent`,
 * `bot-agent`, `webui`, `adapter-bililive`, `plugin-audio`, `plugin-jukebox`, `plugin-tts`,
 * `plugin-live2d`, `plugin-live-studio`) over dynamic loopback ports (`127.0.0.1:0`) and
 * verifies every V2 and V3 stop-gate requirement with zero fake passes.
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import path from 'node:path'
import {
  type BililiveFetchFn,
  BililivePacketOp,
  BililiveProtover,
  BililiveRoomStatus,
  type BililiveService,
  createBililiveServiceClass,
  encodePacket,
} from '@elysia-ai/adapter-bililive'
import {
  AgentService,
  FinishReason,
  LlmService,
  type LlmStreamChunk,
  type LlmStreamRequest,
  MemoryCategory,
  MemoryVisibility,
} from '@elysia-ai/agent'
import { BotAgentFusionService } from '@elysia-ai/bot-agent'
import { createSqliteConnection, DatabaseService, MemoryNamespaceType } from '@elysia-ai/database'
import {
  bootstrapKernel,
  type KernelHandle,
  type KernelPlugin,
  LogLevel,
  RootChildGroup,
} from '@elysia-ai/kernel'
import {
  EXPECTED_EXECUTOR_ROLE as AUDIO_EXECUTOR_ROLE,
  EXPECTED_PROTOCOL_VERSION as AUDIO_PROTOCOL_VERSION,
  AudioExecutorMode,
  ExecutorNotificationMethod as AudioNotificationMethod,
  ExecutorRpcMethod as AudioRpcMethod,
  type AudioService,
  createAudioPlugin,
  JSONRPC_VERSION,
} from '@elysia-ai/plugin-audio'
import {
  createJukeboxPlugin,
  type JukeboxService,
  MusicSourceKind,
} from '@elysia-ai/plugin-jukebox'
import {
  createLiveStudioServiceClass,
  InstantRuleEventType,
  type LiveStudioService,
  OverlayViewKind,
} from '@elysia-ai/plugin-live-studio'
import {
  createLive2dPlugin,
  LIVE2D_PUBLIC_BASE_PATH,
  type Live2dService,
  type Live2dWebglPushFrame,
} from '@elysia-ai/plugin-live2d'
import { createMemoryPlugin } from '@elysia-ai/plugin-memory'
import {
  createTtsPlugin,
  TtsAccessRole,
  TtsAudioFormat,
  TtsChannelKind,
  type TtsService,
} from '@elysia-ai/plugin-tts'
import { ProtocolService } from '@elysia-ai/protocol'
import {
  CommandServiceImpl,
  FilterServiceImpl,
  I18nServiceImpl,
  IdentityServiceImpl,
  PermissionServiceImpl,
  RuntimeServiceImpl,
  SelfMessagePolicy,
} from '@elysia-ai/runtime'
import { createMockAdapter, createTempWorkspace, type TempWorkspace } from '@elysia-ai/test-utils'
import { WEBUI_SESSION_COOKIE_NAME, WebuiServiceImpl } from '@elysia-ai/webui'
import { afterEach, describe, expect, it } from 'vitest'

const LOOPBACK_HOST = '127.0.0.1'
const EPHEMERAL_PORT = 0
const CONFIG_FILENAME = 'elysia.config.json'
const DB_RELATIVE_PATH = 'data/vtuber-e2e.db'
const DB_RELATIVE_URL = `file:./${DB_RELATIVE_PATH}`
const LOCAL_MUSIC_RELATIVE_DIR = 'data/music'
const TTS_CACHE_RELATIVE_DIR = 'data/tts-cache'
const NOW_PLAYING_RELATIVE_FILE = 'data/jukebox/now-playing.txt'
const JSON_INDENT_SPACES = 2

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const WS_FIN_BIT = 0x80
const WS_MASK_BIT = 0x80
const WS_OPCODE_MASK = 0x0f
const WS_PAYLOAD_LEN_MASK = 0x7f
const WS_OPCODE_TEXT = 0x01
const WS_OPCODE_BINARY = 0x02
const WS_OPCODE_CLOSE = 0x08
const WS_OPCODE_PING = 0x09
const WS_OPCODE_PONG = 0x0a
const WS_EXTENDED_LEN_16 = 126
const WS_EXTENDED_LEN_64 = 127
const WS_HEADER_MIN_BYTES = 2
const WS_MASK_KEY_BYTES = 4
const WS_LEN16_BYTES = 2
const WS_LEN64_BYTES = 8
const WS_MAX_7BIT_PAYLOAD = 125
const WS_MAX_16BIT_PAYLOAD = 65_535
const HTTP_STATUS_OK = 200
const HTTP_STATUS_UNAUTHORIZED = 401
const HTTP_STATUS_FORBIDDEN = 403

const TEST_ADMIN_TOKEN = 'vtuber-convergence-owner-token-2026'
const AUDIO_EXECUTOR_TOKEN = 'audio-exec-token-v23'
const LIVE2D_EXECUTOR_TOKEN = 'live2d-exec-token-v23'
const TEST_MODEL_ID = 'mock/vtuber-convergence'
const TEST_APP_ID = 290_001
const TEST_ROOM_ID = '22637261'
const TEST_GAME_ID = 'game-convergence-01'
const TEST_ACCESS_KEY_ID = 'ak-convergence-01'
const TEST_ACCESS_KEY_SECRET = 'SUPER_SECRET_BILI_ACCESS_KEY_DO_NOT_STORE'
const TEST_IDENTITY_CODE = 'IDCODE-CONVERGENCE-01'
const TEST_WEB_COOKIE = 'SESSDATA=SUPER_SECRET_SESSDATA_VALUE; bili_jct=csrf123; DedeUserID=90001'
const TTS_OPENAI_SECRET_KEY = 'tts_openai_api_key'
const TTS_OPENAI_SECRET_VALUE = 'sk-SUPER-SECRET-OPENAI-KEY-DO-NOT-STORE'
const BILI_OPEN_PLATFORM_KEY = 'bililive-open'
const ONEBOT_PLATFORM = 'onebot'
const ONEBOT_BOT_ID = 'qq-bot-main'
const QQ_GROUP_ID = 'qq-group-888'
const BILI_SONG_FILENAME = 'Artist - Sample Song.mp3'
const QQ_SONG_FILENAME = 'Second - Track.mp3'
const CROSS_FAN_QQ_UID = 'qq_fan_888'
const CROSS_FAN_BILI_OPEN_ID = 'open_fan_cross_platform'
const CROSS_FAN_PUBLIC_MEMORY = '该粉丝在QQ群设定了公开昵称“星海旅人”，最喜欢听东方Project纯音乐'
const CROSS_FAN_PRIVATE_MEMORY = '绝密私聊：家庭住址在火星大道42号，银行卡尾号9988'
const RULE_LATENCY_BUDGET_MS = 50
const DEFAULT_WAIT_TIMEOUT_MS = 6_000
const INTEGRATION_TEST_TIMEOUT_MS = 30_000
const POLL_INTERVAL_MS = 10
const FAST_RECONNECT_BASE_MS = 40
const FAST_RECONNECT_MAX_MS = 120
const FAST_DUCKING_FADE_MS = 10
const FAST_DUCKING_RELEASE_DELAY_MS = 20
const MUSIC_INITIAL_VOLUME = 80
const DUCKING_RATIO = 0.3
const RESUME_POSITION_MS = 12_000
const SAMPLE_TRACK_DURATION_MS = 180_000
const VOICE_LEVEL_RMS = 0.65
const VOICE_LEVEL_PEAK = 0.8
const MUSIC_LEVEL_RMS = 0.2
const MUSIC_LEVEL_PEAK = 0.3
const LIP_SYNC_MIN_INTERVAL_MS = 5
const BILI_PACKET_OP_OFFSET = 8
const BILI_POPULARITY_BYTES = 4
const BILI_MOCK_POPULARITY = 128
const BILILIVE_HEARTBEAT_LONG_MS = 60_000
const BILILIVE_SEND_INTERVAL_MS = 500
const BILILIVE_COMBO_WINDOW_MS = 200
const WAV_HEADER_SIZE_BYTES = 44
const WAV_DATA_SIZE_BYTES = 64
const WAV_RIFF_CHUNK_BASE = 36
const WAV_PCM_FORMAT = 1
const WAV_MONO_CHANNELS = 1
const WAV_SAMPLE_RATE = 16_000
const WAV_BITS_PER_SAMPLE = 16
const WAV_BYTE_RATE = WAV_SAMPLE_RATE * WAV_MONO_CHANNELS * (WAV_BITS_PER_SAMPLE / 8)
const WAV_BLOCK_ALIGN = WAV_MONO_CHANNELS * (WAV_BITS_PER_SAMPLE / 8)
const WAV_FMT_CHUNK_SIZE = 16
const GIFT_PRICE_FEN = 1_000
const GIFT_OPEN_PLATFORM_GOLD_COINS = 10_000
const ADMIN_PERMISSION_LEVEL = 100
const MOCK_CONTEXT_WINDOW = 32_000
const MOCK_MAX_OUTPUT_TOKENS = 2_048
const MS_PER_SECOND = 1_000
const EXPECTED_VTUBER_TABLES: readonly string[] = [
  'bililive__sessions',
  'bililive__viewer_stats',
  'bililive__event_log',
  'jukebox__queue',
  'jukebox__playlists',
  'jukebox__playlist_items',
  'jukebox__play_history',
  'jukebox__blocks',
  'tts__channels',
  'live_studio__instant_rules',
  'live_studio__overlay_tokens',
]

const SILENT_LOG_DESTINATION = {
  write(): void {},
}

interface DecodedWsFrame {
  readonly opcode: number
  readonly payload: Buffer
  readonly consumedBytes: number
}

interface MinimalWsConnection {
  readonly socket: Socket
  sendText(text: string): void
  sendBinary(data: Buffer): void
  destroy(): void
}

interface MinimalWsServerOptions {
  readonly port?: number
  readonly expectedBearerToken?: string
  readonly onMessage: (conn: MinimalWsConnection, opcode: number, payload: Buffer) => void
  readonly onConnect?: (conn: MinimalWsConnection) => void
}

interface MinimalWsServer {
  readonly port: number
  readonly url: string
  broadcastText(text: string): void
  broadcastBinary(data: Buffer): void
  destroyAllConnections(): void
  close(): Promise<void>
}

interface RecordedRpcCall {
  readonly method: string
  readonly id: number | undefined
  readonly params: Readonly<Record<string, unknown>> | undefined
}

interface MockAudioExecutorHandle {
  readonly port: number
  readonly calls: RecordedRpcCall[]
  readonly getConnectionCount: () => number
  emitNotification(method: string, params: Readonly<Record<string, unknown>>): void
  kill(): Promise<void>
  restartOnSamePort(): Promise<void>
  close(): Promise<void>
}

interface MockBililiveWsHandle {
  readonly url: string
  sendCommand(payload: Readonly<Record<string, unknown>>): void
  close(): Promise<void>
}

interface MockTtsHttpHandle {
  readonly url: string
  readonly requestedTexts: string[]
  close(): Promise<void>
}

interface SqliteForeignKeyRow {
  readonly table: string
  readonly from: string
  readonly to: string
}

interface SqliteTableNameRow {
  readonly name: string
}

const activeCleanupTasks: Array<() => Promise<void>> = []

afterEach(async () => {
  while (activeCleanupTasks.length > 0) {
    const task = activeCleanupTasks.pop()
    if (task !== undefined) {
      await task().catch(() => {})
    }
  }
})

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs: number = DEFAULT_WAIT_TIMEOUT_MS,
  describeState?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      const detail = describeState !== undefined ? ` [${describeState()}]` : ''
      throw new Error(`Timed out waiting for condition: ${label}${detail}`)
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  if (len <= WS_MAX_7BIT_PAYLOAD) {
    const header = Buffer.alloc(WS_HEADER_MIN_BYTES)
    header[0] = WS_FIN_BIT | opcode
    header[1] = len
    return Buffer.concat([header, payload])
  }
  if (len <= WS_MAX_16BIT_PAYLOAD) {
    const header = Buffer.alloc(WS_HEADER_MIN_BYTES + WS_LEN16_BYTES)
    header[0] = WS_FIN_BIT | opcode
    header[1] = WS_EXTENDED_LEN_16
    header.writeUInt16BE(len, WS_HEADER_MIN_BYTES)
    return Buffer.concat([header, payload])
  }
  const header = Buffer.alloc(WS_HEADER_MIN_BYTES + WS_LEN64_BYTES)
  header[0] = WS_FIN_BIT | opcode
  header[1] = WS_EXTENDED_LEN_64
  header.writeBigUInt64BE(BigInt(len), WS_HEADER_MIN_BYTES)
  return Buffer.concat([header, payload])
}

function tryDecodeWsFrame(buffer: Buffer): DecodedWsFrame | null {
  if (buffer.length < WS_HEADER_MIN_BYTES) return null
  const firstByte = buffer[0] ?? 0
  const secondByte = buffer[1] ?? 0
  const opcode = firstByte & WS_OPCODE_MASK
  const isMasked = (secondByte & WS_MASK_BIT) !== 0
  let payloadLen = secondByte & WS_PAYLOAD_LEN_MASK
  let offset = WS_HEADER_MIN_BYTES

  if (payloadLen === WS_EXTENDED_LEN_16) {
    if (buffer.length < offset + WS_LEN16_BYTES) return null
    payloadLen = buffer.readUInt16BE(offset)
    offset += WS_LEN16_BYTES
  } else if (payloadLen === WS_EXTENDED_LEN_64) {
    if (buffer.length < offset + WS_LEN64_BYTES) return null
    payloadLen = Number(buffer.readBigUInt64BE(offset))
    offset += WS_LEN64_BYTES
  }

  const maskLen = isMasked ? WS_MASK_KEY_BYTES : 0
  const totalBytes = offset + maskLen + payloadLen
  if (buffer.length < totalBytes) return null

  const payload = Buffer.alloc(payloadLen)
  if (isMasked) {
    const maskStart = offset
    const dataStart = offset + WS_MASK_KEY_BYTES
    for (let idx = 0; idx < payloadLen; idx += 1) {
      const rawByte = buffer[dataStart + idx] ?? 0
      const maskByte = buffer[maskStart + (idx % WS_MASK_KEY_BYTES)] ?? 0
      payload[idx] = rawByte ^ maskByte
    }
  } else {
    buffer.copy(payload, 0, offset, offset + payloadLen)
  }
  return { opcode, payload, consumedBytes: totalBytes }
}

function attachWsFrameReader(
  socket: Socket,
  conn: MinimalWsConnection,
  onMessage: MinimalWsServerOptions['onMessage'],
  onClose: () => void,
): void {
  let pending = Buffer.alloc(0)
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk])
    while (true) {
      const frame = tryDecodeWsFrame(pending)
      if (frame === null) break
      pending = pending.subarray(frame.consumedBytes)
      if (frame.opcode === WS_OPCODE_PING) {
        socket.write(encodeWsFrame(WS_OPCODE_PONG, frame.payload))
      } else if (frame.opcode === WS_OPCODE_CLOSE) {
        socket.end(encodeWsFrame(WS_OPCODE_CLOSE, Buffer.alloc(0)))
      } else if (frame.opcode === WS_OPCODE_TEXT || frame.opcode === WS_OPCODE_BINARY) {
        onMessage(conn, frame.opcode, frame.payload)
      }
    }
  })
  socket.once('close', onClose)
  socket.once('error', onClose)
}

function buildWsUpgradeHandshake(secKey: string): string {
  const acceptKey = createHash('sha1').update(`${secKey}${WS_GUID}`).digest('base64')
  return [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey}`,
    '',
    '',
  ].join('\r\n')
}

function createWsConnection(socket: Socket): MinimalWsConnection {
  return {
    socket,
    sendText: (text) => {
      if (!socket.destroyed) socket.write(encodeWsFrame(WS_OPCODE_TEXT, Buffer.from(text, 'utf8')))
    },
    sendBinary: (data) => {
      if (!socket.destroyed) socket.write(encodeWsFrame(WS_OPCODE_BINARY, data))
    },
    destroy: () => {
      if (!socket.destroyed) socket.destroy()
    },
  }
}

async function createMinimalWsServer(options: MinimalWsServerOptions): Promise<MinimalWsServer> {
  const httpServer = createServer()
  const connections = new Set<MinimalWsConnection>()

  httpServer.on('upgrade', (request: IncomingMessage, socket: Socket) => {
    if (
      options.expectedBearerToken !== undefined &&
      request.headers.authorization !== `Bearer ${options.expectedBearerToken}`
    ) {
      socket.write(
        `HTTP/1.1 ${String(HTTP_STATUS_UNAUTHORIZED)} Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
      )
      socket.destroy()
      return
    }
    socket.write(buildWsUpgradeHandshake(String(request.headers['sec-websocket-key'] ?? '')))
    const conn = createWsConnection(socket)
    connections.add(conn)
    attachWsFrameReader(socket, conn, options.onMessage, () => {
      connections.delete(conn)
    })
    options.onConnect?.(conn)
  })

  await new Promise<void>((resolve) =>
    httpServer.listen(options.port ?? EPHEMERAL_PORT, LOOPBACK_HOST, resolve),
  )
  const boundPort = (httpServer.address() as AddressInfo).port
  const destroyAll = (): void => {
    for (const conn of [...connections]) conn.destroy()
    connections.clear()
  }

  return {
    port: boundPort,
    url: `ws://${LOOPBACK_HOST}:${String(boundPort)}`,
    broadcastText: (text) => {
      for (const conn of [...connections]) conn.sendText(text)
    },
    broadcastBinary: (data) => {
      for (const conn of [...connections]) conn.sendBinary(data)
    },
    destroyAllConnections: destroyAll,
    close: async () => {
      destroyAll()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    },
  }
}

function buildAudioRpcReply(method: string): unknown {
  if (method === AudioRpcMethod.SYSTEM_HELLO) {
    return {
      protocolVersion: AUDIO_PROTOCOL_VERSION,
      role: AUDIO_EXECUTOR_ROLE,
      platform: process.platform,
      backend: 'mock-wasapi',
    }
  }
  if (method === AudioRpcMethod.PLAYER_DEVICES) {
    return [{ id: 'dev-default', name: 'Mock Speakers', isDefault: true }]
  }
  return { ok: true }
}

function handleAudioRpcMessage(
  conn: MinimalWsConnection,
  payload: Buffer,
  calls: RecordedRpcCall[],
): void {
  const frame = JSON.parse(payload.toString('utf8')) as {
    readonly id?: number
    readonly method: string
    readonly params?: Readonly<Record<string, unknown>>
  }
  calls.push({ method: frame.method, id: frame.id, params: frame.params })
  if (frame.id !== undefined) {
    conn.sendText(
      JSON.stringify({
        jsonrpc: JSONRPC_VERSION,
        id: frame.id,
        result: buildAudioRpcReply(frame.method),
      }),
    )
  }
}

async function startMockAudioExecutor(token: string): Promise<MockAudioExecutorHandle> {
  const calls: RecordedRpcCall[] = []
  let connectionCount = 0
  const openServer = (port: number): Promise<MinimalWsServer> =>
    createMinimalWsServer({
      port,
      expectedBearerToken: token,
      onConnect: () => {
        connectionCount += 1
      },
      onMessage: (conn, _opcode, payload) => handleAudioRpcMessage(conn, payload, calls),
    })

  let activeServer: MinimalWsServer | null = await openServer(EPHEMERAL_PORT)
  const boundPort = activeServer.port
  const stopActiveServer = async (shouldKillSockets: boolean): Promise<void> => {
    if (activeServer === null) return
    const target = activeServer
    activeServer = null
    if (shouldKillSockets) target.destroyAllConnections()
    await target.close()
  }

  const handle: MockAudioExecutorHandle = {
    port: boundPort,
    calls,
    getConnectionCount: () => connectionCount,
    emitNotification: (method, params) => {
      activeServer?.broadcastText(JSON.stringify({ jsonrpc: JSONRPC_VERSION, method, params }))
    },
    kill: () => stopActiveServer(true),
    restartOnSamePort: async () => {
      if (activeServer === null) activeServer = await openServer(boundPort)
    },
    close: () => stopActiveServer(false),
  }
  activeCleanupTasks.push(() => handle.close())
  return handle
}

async function startMockBililiveOpenWs(): Promise<MockBililiveWsHandle> {
  const wsServer = await createMinimalWsServer({
    onMessage: (conn, _opcode, payload) => {
      const op = payload.readUInt32BE(BILI_PACKET_OP_OFFSET)
      if (op === BililivePacketOp.AUTH) {
        conn.sendBinary(
          encodePacket({
            op: BililivePacketOp.AUTH_REPLY,
            protover: BililiveProtover.HEARTBEAT_OR_AUTH,
            body: { code: 0 },
          }),
        )
      } else if (op === BililivePacketOp.HEARTBEAT) {
        const pop = Buffer.alloc(BILI_POPULARITY_BYTES)
        pop.writeUInt32BE(BILI_MOCK_POPULARITY, 0)
        conn.sendBinary(
          encodePacket({
            op: BililivePacketOp.HEARTBEAT_REPLY,
            protover: BililiveProtover.HEARTBEAT_OR_AUTH,
            body: pop,
          }),
        )
      }
    },
  })

  const handle: MockBililiveWsHandle = {
    url: wsServer.url,
    sendCommand: (payload) => {
      wsServer.broadcastBinary(
        encodePacket({
          op: BililivePacketOp.MESSAGE,
          protover: BililiveProtover.PLAIN_JSON,
          body: payload,
        }),
      )
    },
    close: () => wsServer.close(),
  }
  activeCleanupTasks.push(() => handle.close())
  return handle
}

function createJsonHttpResponse(body: Readonly<Record<string, unknown>>): Response {
  return new Response(JSON.stringify(body), {
    status: HTTP_STATUS_OK,
    headers: { 'Content-Type': 'application/json' },
  })
}

function createMockBililiveFetch(wsUrl: string, sentDanmaku: string[]): BililiveFetchFn {
  return async (input, init) => {
    const url = String(input)
    if (url.endsWith('/v2/app/start')) {
      return createJsonHttpResponse({
        code: 0,
        message: '',
        data: {
          game_info: { game_id: TEST_GAME_ID },
          websocket_info: {
            auth_body: JSON.stringify({ roomid: Number(TEST_ROOM_ID) }),
            wss_link: [wsUrl],
          },
          anchor_info: {
            room_id: Number(TEST_ROOM_ID),
            uname: 'AnchorElysia',
            open_id: 'open_anchor_self',
            uid: 100,
          },
        },
      })
    }
    if (url.endsWith('/msg/send')) {
      const params = new URLSearchParams(String(init?.body ?? ''))
      sentDanmaku.push(params.get('msg') ?? '')
      return createJsonHttpResponse({ code: 0, msg: '', message: '' })
    }
    return createJsonHttpResponse({ code: 0, message: '' })
  }
}

function buildMinimalWavBuffer(): Buffer {
  const wav = Buffer.alloc(WAV_HEADER_SIZE_BYTES + WAV_DATA_SIZE_BYTES)
  wav.write('RIFF', 0, 'ascii')
  wav.writeUInt32LE(WAV_RIFF_CHUNK_BASE + WAV_DATA_SIZE_BYTES, 4)
  wav.write('WAVE', 8, 'ascii')
  wav.write('fmt ', 12, 'ascii')
  wav.writeUInt32LE(WAV_FMT_CHUNK_SIZE, 16)
  wav.writeUInt16LE(WAV_PCM_FORMAT, 20)
  wav.writeUInt16LE(WAV_MONO_CHANNELS, 22)
  wav.writeUInt32LE(WAV_SAMPLE_RATE, 24)
  wav.writeUInt32LE(WAV_BYTE_RATE, 28)
  wav.writeUInt16LE(WAV_BLOCK_ALIGN, 32)
  wav.writeUInt16LE(WAV_BITS_PER_SAMPLE, 34)
  wav.write('data', 36, 'ascii')
  wav.writeUInt32LE(WAV_DATA_SIZE_BYTES, 40)
  return wav
}

async function startMockLocalTtsHttpServer(): Promise<MockTtsHttpHandle> {
  const requestedTexts: string[] = []
  const wavBytes = buildMinimalWavBuffer()
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      try {
        const parsed = JSON.parse(rawBody) as { readonly text?: string }
        if (typeof parsed.text === 'string') requestedTexts.push(parsed.text)
      } catch {
        // Ignore non-JSON probes.
      }
      res.writeHead(HTTP_STATUS_OK, { 'Content-Type': 'audio/wav' })
      res.end(wavBytes)
    })
  })
  await new Promise<void>((resolve) => server.listen(EPHEMERAL_PORT, LOOPBACK_HOST, resolve))
  const port = (server.address() as AddressInfo).port
  const handle: MockTtsHttpHandle = {
    url: `http://${LOOPBACK_HOST}:${String(port)}/tts`,
    requestedTexts,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
  activeCleanupTasks.push(() => handle.close())
  return handle
}

function buildRootConfigJson(): string {
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      runtime: {
        prefixes: ['/'],
        nicknames: ['Elysia'],
        defaultLocale: 'zh-CN',
        selfMessagePolicy: SelfMessagePolicy.OBSERVE_ONLY,
        strictSecrets: false,
        log: { level: 'error', file: { enabled: false } },
      },
      database: {
        dialect: 'sqlite',
        url: DB_RELATIVE_URL,
      },
      webui: {
        enabled: true,
        host: LOOPBACK_HOST,
        auth: {
          adminToken: TEST_ADMIN_TOKEN,
        },
      },
      agent: {
        defaultModel: TEST_MODEL_ID,
      },
      entries: [],
    },
    null,
    JSON_INDENT_SPACES,
  )}\n`
}

async function createVtuberTempWorkspace(): Promise<TempWorkspace> {
  const workspace = await createTempWorkspace({
    prefix: 'elysia-vtuber-convergence-',
    files: { [CONFIG_FILENAME]: buildRootConfigJson() },
  })
  activeCleanupTasks.push(() => workspace.cleanup())
  const musicDir = path.join(workspace.rootDir, LOCAL_MUSIC_RELATIVE_DIR)
  await mkdir(musicDir, { recursive: true })
  await writeFile(path.join(musicDir, BILI_SONG_FILENAME), Buffer.from('ID3-mock-song-1'))
  await writeFile(path.join(musicDir, QQ_SONG_FILENAME), Buffer.from('ID3-mock-song-2'))
  return workspace
}

async function bootCoreKernel(workspace: TempWorkspace): Promise<KernelHandle> {
  const businessCore: readonly KernelPlugin<Record<string, unknown>>[] = [
    ProtocolService as KernelPlugin<Record<string, unknown>>,
    IdentityServiceImpl as KernelPlugin<Record<string, unknown>>,
    FilterServiceImpl as KernelPlugin<Record<string, unknown>>,
    PermissionServiceImpl as KernelPlugin<Record<string, unknown>>,
    I18nServiceImpl as KernelPlugin<Record<string, unknown>>,
    RuntimeServiceImpl as KernelPlugin<Record<string, unknown>>,
    CommandServiceImpl as KernelPlugin<Record<string, unknown>>,
  ]
  const configPath = workspace.resolvePath(CONFIG_FILENAME)
  const result = await bootstrapKernel({
    kernelOptions: {
      rootDir: workspace.rootDir,
      configPath,
      logLevel: LogLevel.ERROR,
      logDestination: SILENT_LOG_DESTINATION,
    },
    configOptions: {
      configPath,
    },
    mountDatabase: async (kernel) => {
      await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, {
        baseDir: workspace.rootDir,
      })
    },
    mountBusinessCore: async (kernel) => {
      for (const plugin of businessCore) {
        await kernel.mountRootChild(RootChildGroup.BUSINESS, plugin)
      }
    },
  })
  activeCleanupTasks.push(async () => {
    await result.kernel.shutdown()
  })
  return result.kernel
}

interface SharedVtuberPluginsParams {
  readonly kernel: KernelHandle
  readonly workspaceDir: string
  readonly audioPort: number
  readonly biliWsUrl: string
  readonly sentDanmaku: string[]
  readonly ttsHttpUrl: string
}

interface MountedSharedVtuberPlugins {
  readonly bililive: BililiveService
  readonly audio: AudioService
  readonly jukebox: JukeboxService
  readonly tts: TtsService
  readonly liveStudio: LiveStudioService
}

async function mountBililivePlugin(
  kernel: KernelHandle,
  biliWsUrl: string,
  sentDanmaku: string[],
): Promise<void> {
  const BililiveClass = createBililiveServiceClass({
    fetchFn: createMockBililiveFetch(biliWsUrl, sentDanmaku),
    statsFlushIntervalMs: BILILIVE_HEARTBEAT_LONG_MS,
    openHeartbeatIntervalMs: BILILIVE_HEARTBEAT_LONG_MS,
    wsHeartbeatIntervalMs: BILILIVE_HEARTBEAT_LONG_MS,
  })
  await kernel.mountRootChild(RootChildGroup.BUSINESS, BililiveClass, {
    sendIntervalMs: BILILIVE_SEND_INTERVAL_MS,
    rooms: [
      {
        id: 'bili-hybrid-main',
        mode: 'hybrid',
        roomId: TEST_ROOM_ID,
        comboWindowMs: BILILIVE_COMBO_WINDOW_MS,
        credentials: {
          accessKeyId: TEST_ACCESS_KEY_ID,
          accessKeySecret: TEST_ACCESS_KEY_SECRET,
          appId: TEST_APP_ID,
          identityCode: TEST_IDENTITY_CODE,
          webCookie: TEST_WEB_COOKIE,
        },
      },
    ],
  })
}

async function mountAudioPlugin(
  kernel: KernelHandle,
  workspaceDir: string,
  audioPort: number,
): Promise<void> {
  await kernel.mountRootChild(
    RootChildGroup.BUSINESS,
    createAudioPlugin({
      rootDir: workspaceDir,
      reconnectBaseDelayMs: FAST_RECONNECT_BASE_MS,
      reconnectMaxDelayMs: FAST_RECONNECT_MAX_MS,
      attackFadeMs: FAST_DUCKING_FADE_MS,
      releaseFadeMs: FAST_DUCKING_FADE_MS,
    }),
    {
      mode: AudioExecutorMode.ATTACH,
      port: audioPort,
      token: AUDIO_EXECUTOR_TOKEN,
      musicVolume: MUSIC_INITIAL_VOLUME,
      ducking: {
        enabled: true,
        ratio: DUCKING_RATIO,
        releaseDelayMs: FAST_DUCKING_RELEASE_DELAY_MS,
      },
      allowedFileRoots: [LOCAL_MUSIC_RELATIVE_DIR, TTS_CACHE_RELATIVE_DIR],
    },
  )
}

async function configureTtsTestChannels(tts: TtsService, ttsHttpUrl: string): Promise<void> {
  const ownerActor = { role: TtsAccessRole.OWNER, userId: 'owner-admin' }
  await tts.createChannel(
    {
      id: 'local-sovits',
      name: 'Local GPT-SoVITS',
      kind: TtsChannelKind.GPT_SOVITS,
      endpoint: ttsHttpUrl,
      format: TtsAudioFormat.WAV,
      config: { voice: 'elysia', textLang: 'zh' },
    },
    ownerActor,
  )
  await tts.createChannel(
    {
      id: 'cloud-openai',
      name: 'Cloud OpenAI Secret Ref',
      kind: TtsChannelKind.OPENAI_SPEECH,
      endpoint: 'https://api.openai.com/v1/audio/speech',
      format: TtsAudioFormat.MP3,
      config: { apiKey: `\${secret:${TTS_OPENAI_SECRET_KEY}}` },
    },
    ownerActor,
  )
  await tts.setActiveChannel('local-sovits', ownerActor)
}

async function mountSharedVtuberPlugins(
  params: SharedVtuberPluginsParams,
): Promise<MountedSharedVtuberPlugins> {
  const { kernel, workspaceDir } = params
  await kernel.root.config.setSecret(TTS_OPENAI_SECRET_KEY, TTS_OPENAI_SECRET_VALUE)
  await mountBililivePlugin(kernel, params.biliWsUrl, params.sentDanmaku)
  await mountAudioPlugin(kernel, workspaceDir, params.audioPort)
  await kernel.mountRootChild(
    RootChildGroup.BUSINESS,
    createJukeboxPlugin({ rootDir: workspaceDir }),
    {
      enabledSources: [MusicSourceKind.LOCAL],
      defaultSource: MusicSourceKind.LOCAL,
      localMusicDir: LOCAL_MUSIC_RELATIVE_DIR,
      nowPlayingFile: NOW_PLAYING_RELATIVE_FILE,
      idleEnabled: false,
      userCooldownSec: 0,
    },
  )
  await kernel.mountRootChild(RootChildGroup.BUSINESS, createTtsPlugin({ rootDir: workspaceDir }), {
    cacheDir: TTS_CACHE_RELATIVE_DIR,
  })
  await kernel.mountRootChild(
    RootChildGroup.BUSINESS,
    createLiveStudioServiceClass({ danmakuPacingMs: 0 }),
    { output: { enableDanmakuReply: true, enableLive2dEmotion: true, enableTts: true } },
  )

  const bililive = kernel.root.get('bililive', true) as BililiveService
  const audio = kernel.root.get('audio', true) as AudioService
  const jukebox = kernel.root.get('jukebox', true) as JukeboxService
  const tts = kernel.root.get('tts', true) as TtsService
  const liveStudio = kernel.root.get('liveStudio', true) as LiveStudioService
  await waitForCondition(
    () => bililive.getRooms()[0]?.status === BililiveRoomStatus.ONLINE && audio.connected,
    'bililive room online and audio executor connected',
  )
  await configureTtsTestChannels(tts, params.ttsHttpUrl)
  return { bililive, audio, jukebox, tts, liveStudio }
}

async function auditElevenVtuberTables(
  dbFilePath: string,
  forbiddenPlaintextSecrets: readonly string[],
): Promise<void> {
  const sqlite = createSqliteConnection({
    filename: dbFilePath,
    isReadonly: true,
    shouldCreateParentDir: false,
  })
  try {
    const tableRows = sqlite.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as SqliteTableNameRow[]
    const existingNames = new Set(tableRows.map((row) => row.name))

    for (const tableName of EXPECTED_VTUBER_TABLES) {
      expect(existingNames.has(tableName), `missing VTuber table ${tableName}`).toBe(true)
      const fkRows = sqlite.raw
        .prepare(`PRAGMA foreign_key_list("${tableName}")`)
        .all() as SqliteForeignKeyRow[]
      const domainPrefix = `${tableName.split('__')[0] ?? ''}__`
      const crossDomainFks = fkRows.filter((fk) => !fk.table.startsWith(domainPrefix))
      expect(crossDomainFks, `unexpected cross-domain foreign keys on ${tableName}`).toHaveLength(0)

      const allRows = sqlite.raw.prepare(`SELECT * FROM "${tableName}"`).all()
      const serialized = JSON.stringify(allRows)
      for (const secretValue of forbiddenPlaintextSecrets) {
        expect(serialized, `plaintext secret leaked in ${tableName}`).not.toContain(secretValue)
      }
    }
  } finally {
    await sqlite.close()
  }
}

function registerScriptedLiveLlm(
  kernel: KernelHandle,
  llmRequests: LlmStreamRequest[],
  replyText: string,
): void {
  kernel.root.llm.registerProvider({
    id: 'mock',
    displayName: 'Mock Convergence LLM',
    listModels: () => [
      {
        id: TEST_MODEL_ID,
        providerId: 'mock',
        displayName: 'Convergence VTuber Mock',
        capabilities: {
          contextWindow: MOCK_CONTEXT_WINDOW,
          maxOutputTokens: MOCK_MAX_OUTPUT_TOKENS,
          supportsVision: false,
          supportsTools: true,
          supportsThinking: false,
          supportsPromptCache: false,
        },
      },
    ],
    stream: async function* (req): AsyncIterable<LlmStreamChunk> {
      llmRequests.push(req)
      yield { type: 'block_start', index: 0, blockType: 'text' }
      yield { type: 'text_delta', index: 0, text: replyText }
      yield { type: 'block_stop', index: 0 }
      yield { type: 'message_stop', finishReason: FinishReason.STOP }
    },
  })
}

describe('V2 + V3 VTuber Workstation end-to-end multi-package convergence', () => {
  it(
    'V2 stop-gate: zero-LLM cross-platform jukebox + TTS ducking, audio kill/reconnect recovery, and 11-table zero-FK/zero-secret audit',
    async () => {
      const workspace = await createVtuberTempWorkspace()
      const audioExec = await startMockAudioExecutor(AUDIO_EXECUTOR_TOKEN)
      const biliWs = await startMockBililiveOpenWs()
      const ttsHttp = await startMockLocalTtsHttpServer()
      const kernel = await bootCoreKernel(workspace)

      // Register Mock QQ (onebot) adapter alongside real BililiveService — ZERO LLM provider mounted!
      const qqAdapter = createMockAdapter(kernel.root, {
        platform: ONEBOT_PLATFORM,
        botId: ONEBOT_BOT_ID,
      })
      const sentDanmaku: string[] = []
      const { audio, jukebox, liveStudio } = await mountSharedVtuberPlugins({
        kernel,
        workspaceDir: workspace.rootDir,
        audioPort: audioExec.port,
        biliWsUrl: biliWs.url,
        sentDanmaku,
        ttsHttpUrl: ttsHttp.url,
      })

      // 1. Bilibili danmaku requests local track WITHOUT '/' prefix (zero LLM!)
      const startedTrackTitles: string[] = []
      kernel.root.on('jukebox/track-started', (item) => {
        startedTrackTitles.push(item.title)
      })
      biliWs.sendCommand({
        cmd: 'LIVE_OPEN_PLATFORM_DM',
        data: {
          room_id: Number(TEST_ROOM_ID),
          open_id: 'open_bili_dj_1',
          uname: 'B站歌迷',
          msg: `点歌 local:${BILI_SONG_FILENAME}`,
          msg_id: 'dm-v2-song-1',
          timestamp: Math.floor(Date.now() / MS_PER_SECOND),
        },
      })
      await waitForCondition(
        () =>
          startedTrackTitles.includes('Sample Song') &&
          jukebox.getSnapshot().current?.title === 'Sample Song' &&
          audioExec.calls.some(
            (call) =>
              call.method === AudioRpcMethod.PLAYER_PLAY && call.params?.channel === 'music',
          ),
        'Bilibili local track queued, playing on music bus, and track-started emitted',
      )

      // Because jukebox/track-started fires strictly AFTER NowPlayingWriter completes, read is race-free.
      const nowPlayingPath = path.join(workspace.rootDir, NOW_PLAYING_RELATIVE_FILE)
      const nowPlayingText = await readFile(nowPlayingPath, 'utf8')
      expect(nowPlayingText).toContain('Sample Song')

      // 2. QQ group requests a second track via the SAME ctx.jukebox instance + triggers /朗读 TTS + Auto-Ducking!
      await qqAdapter.injectMessage({
        guildId: QQ_GROUP_ID,
        channelId: QQ_GROUP_ID,
        userId: 'qq-user-1',
        userName: 'QQ歌迷',
        content: `/点歌 local:${QQ_SONG_FILENAME}`,
      })
      await waitForCondition(
        () => jukebox.getSnapshot().queue.length === 1,
        'QQ track appended to shared jukebox queue',
      )
      expect(jukebox.getSnapshot().queue[0]?.title).toBe('Track')

      const qqAdminAccount = await kernel.root.identity.resolveOrCreateAccount({
        platform: ONEBOT_PLATFORM,
        platformUid: 'qq-admin-1',
        displayName: 'QQ房管',
      })
      await kernel.root.identity.setUserLevel(qqAdminAccount.id, ADMIN_PERMISSION_LEVEL)

      await qqAdapter.injectMessage({
        guildId: QQ_GROUP_ID,
        channelId: QQ_GROUP_ID,
        userId: 'qq-admin-1',
        userName: 'QQ房管',
        content: '/朗读 你好呀点歌台',
      })
      await waitForCondition(
        () =>
          ttsHttp.requestedTexts.includes('你好呀点歌台') &&
          audioExec.calls.some(
            (call) =>
              call.method === AudioRpcMethod.PLAYER_PLAY && call.params?.channel === 'voice',
          ) &&
          audioExec.calls.some(
            (call) =>
              call.method === AudioRpcMethod.PLAYER_VOLUME &&
              call.params?.channel === 'music' &&
              typeof call.params?.volume === 'number' &&
              call.params.volume < MUSIC_INITIAL_VOLUME,
          ),
        'TTS synthesized on voice bus and auto-ducked music volume',
        DEFAULT_WAIT_TIMEOUT_MS,
        () =>
          JSON.stringify({
            ttsRequested: ttsHttp.requestedTexts,
            audioCalls: audioExec.calls,
            qqSent: qqAdapter.sentMessages,
          }),
      )

      audioExec.emitNotification(AudioNotificationMethod.PLAYER_ENDED, {
        channel: 'voice',
        reason: 'completed',
      })
      await waitForCondition(
        () =>
          audioExec.calls.some(
            (call) =>
              call.method === AudioRpcMethod.PLAYER_VOLUME &&
              call.params?.channel === 'music' &&
              call.params?.volume === MUSIC_INITIAL_VOLUME,
          ),
        'auto-ducking restored music volume after voice ended',
      )

      // 3. Report playback progress, hard-kill Mock Audio Executor, restart on SAME port, verify reconnect + resume!
      audioExec.emitNotification(AudioNotificationMethod.PLAYER_PROGRESS, {
        channel: 'music',
        positionMs: RESUME_POSITION_MS,
        durationMs: SAMPLE_TRACK_DURATION_MS,
      })
      const playCallsBeforeKill = audioExec.calls.filter(
        (call) => call.method === AudioRpcMethod.PLAYER_PLAY && call.params?.channel === 'music',
      ).length
      const connectionsBeforeKill = audioExec.getConnectionCount()

      await audioExec.kill()
      await waitForCondition(() => !audio.connected, 'audio service observed executor disconnect')
      await audioExec.restartOnSamePort()
      await waitForCondition(
        () => audio.connected && audioExec.getConnectionCount() > connectionsBeforeKill,
        'audio service auto-reconnected to restarted executor',
      )
      await waitForCondition(
        () =>
          audioExec.calls.filter(
            (call) =>
              call.method === AudioRpcMethod.PLAYER_PLAY && call.params?.channel === 'music',
          ).length > playCallsBeforeKill,
        'jukebox resumed interrupted music playback after audio reconnect',
      )
      expect(jukebox.getSnapshot().current?.title).toBe('Sample Song')
      expect(jukebox.getSnapshot().queue).toHaveLength(1)

      // 4. Issue overlay token & audit ALL 11 VTuber SQLite tables for 0 cross-domain FKs & 0 plaintext secrets!
      const issuedOverlay = await liveStudio.issueOverlayToken({
        label: 'V2 Audit Token',
        views: [OverlayViewKind.SUBTITLE],
      })
      const dbFilePath = path.join(workspace.rootDir, DB_RELATIVE_PATH)
      await auditElevenVtuberTables(dbFilePath, [
        TEST_ACCESS_KEY_SECRET,
        TEST_WEB_COOKIE,
        TTS_OPENAI_SECRET_VALUE,
        issuedOverlay.rawToken,
      ])
    },
    INTEGRATION_TEST_TIMEOUT_MS,
  )

  it(
    'V3 stop-gate: full AI VTuber stack (<50ms zero-Token rule, 490 zero double-trigger tri-channel, audio->live2d lipSync, OBS /overlay isolation, QQ<->Bilibili public memory with zero private leak)',
    async () => {
      const workspace = await createVtuberTempWorkspace()
      const audioExec = await startMockAudioExecutor(AUDIO_EXECUTOR_TOKEN)
      const biliWs = await startMockBililiveOpenWs()
      const ttsHttp = await startMockLocalTtsHttpServer()
      const kernel = await bootCoreKernel(workspace)

      // Mount real LLM + Agent + BotAgentFusion + WebUI (port 0) + Live2D + all VTuber services
      await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
        loopConfig: { defaultModel: TEST_MODEL_ID },
      })
      await kernel.mountRootChild(RootChildGroup.BUSINESS, createMemoryPlugin())
      await kernel.mountRootChild(RootChildGroup.BUSINESS, BotAgentFusionService, {
        config: {
          coalesce: { enabled: false },
          trigger: { prefixes: ['!'], directAutoReply: true },
        },
      })
      await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, WebuiServiceImpl, {
        rootDir: workspace.rootDir,
        host: LOOPBACK_HOST,
        port: EPHEMERAL_PORT,
      })

      const llmRequests: LlmStreamRequest[] = []
      registerScriptedLiveLlm(kernel, llmRequests, '[emotion:happy] 今天玩星穹铁道！')

      const sentDanmaku: string[] = []
      const { tts: _tts, liveStudio } = await mountSharedVtuberPlugins({
        kernel,
        workspaceDir: workspace.rootDir,
        audioPort: audioExec.port,
        biliWsUrl: biliWs.url,
        sentDanmaku,
        ttsHttpUrl: ttsHttp.url,
      })

      await kernel.mountRootChild(
        RootChildGroup.BUSINESS,
        createLive2dPlugin({
          rootDir: workspace.rootDir,
          lipSyncMinIntervalMs: LIP_SYNC_MIN_INTERVAL_MS,
        }),
        {
          standaloneEnabled: false,
          token: LIVE2D_EXECUTOR_TOKEN,
          lipSyncEnabled: true,
          emotionMap: {
            happy: { expression: 'happy', motion: 'wave' },
          },
        },
      )
      const live2d = kernel.root.get('live2d', true) as Live2dService
      const webui = kernel.root.get('webui', true) as WebuiServiceImpl
      await waitForCondition(() => live2d.connected, 'live2d webgl hub connected')

      const live2dFrames: Live2dWebglPushFrame[] = []
      live2d.subscribeState((frame) => {
        live2dFrames.push(frame)
      })

      // Verify /public/plugin-live2d WebGL stage is live on WebUI and enforces token auth
      const webuiOrigin = String(webui.baseUrl)
      expect((await fetch(`${webuiOrigin}${LIVE2D_PUBLIC_BASE_PATH}/`)).status).toBe(
        HTTP_STATUS_UNAUTHORIZED,
      )
      const live2dPageRes = await fetch(
        `${webuiOrigin}${LIVE2D_PUBLIC_BASE_PATH}/?token=${encodeURIComponent(LIVE2D_EXECUTOR_TOKEN)}`,
      )
      expect(live2dPageRes.status).toBe(HTTP_STATUS_OK)
      expect(await live2dPageRes.text()).toContain('live2d-canvas')

      // Audio 30Hz voice level -> Live2D lipSync pipeline check
      audioExec.emitNotification(AudioNotificationMethod.PLAYER_LEVELS, {
        music: { rms: MUSIC_LEVEL_RMS, peak: MUSIC_LEVEL_PEAK },
        voice: { rms: VOICE_LEVEL_RMS, peak: VOICE_LEVEL_PEAK },
        ts: Date.now(),
      })
      await waitForCondition(
        () => live2dFrames.some((frame) => frame.type === 'lipSync' && frame.mouthOpenY > 0),
        'audio voice level drove live2d WebGL lipSync frame',
      )

      // V3-1: Zero-Token <50ms instant gift rule -> tri-channel fires & LLM calls = 0!
      await liveStudio.upsertInstantRule({
        name: '礼物极速答谢',
        eventType: InstantRuleEventType.GIFT,
        match: { minPriceFen: GIFT_PRICE_FEN },
        actions: {
          danmakuTemplate: '谢谢 {{user.name}} 的 {{gift.name}}！',
          ttsTemplate: '谢谢老板的礼物',
          subtitleTemplate: '谢谢 {{user.name}} 的礼物',
          emotion: 'happy',
          stopPropagation: true,
        },
      })

      const ruleStartMs = performance.now()
      biliWs.sendCommand({
        cmd: 'LIVE_OPEN_PLATFORM_SEND_GIFT',
        data: {
          room_id: Number(TEST_ROOM_ID),
          open_id: 'open_gift_vip',
          uname: '超级舰长',
          gift_id: 31_036,
          gift_name: '小花花',
          gift_num: 1,
          price: GIFT_OPEN_PLATFORM_GOLD_COINS,
          paid: true,
          msg_id: 'gift-v3-instant-1',
        },
      })
      await waitForCondition(
        () => sentDanmaku.includes('谢谢 超级舰长 的 小花花！'),
        'instant gift rule sent danmaku',
      )
      const ruleElapsedMs = performance.now() - ruleStartMs
      expect(ruleElapsedMs).toBeLessThan(RULE_LATENCY_BUDGET_MS)
      await waitForCondition(
        () =>
          ttsHttp.requestedTexts.includes('谢谢老板的礼物') &&
          audioExec.calls.some(
            (call) =>
              call.method === AudioRpcMethod.PLAYER_PLAY && call.params?.channel === 'voice',
          ) &&
          live2dFrames.some(
            (frame) => frame.type === 'expression' && frame.currentExpression === 'happy',
          ),
        'instant gift rule fired TTS and Live2D expression',
      )
      expect(llmRequests).toHaveLength(0)

      // Notify completion of V3-1's voice utterance so TTS pipeline drains V3-2 immediately
      audioExec.emitNotification(AudioNotificationMethod.PLAYER_ENDED, {
        channel: 'voice',
        reason: 'completed',
      })

      // V3-2: 490-slot handled() + Delegated zero double-trigger + real streaming tri-channel!
      const expressionCountBeforeTurn = live2dFrames.filter(
        (frame) => frame.type === 'expression',
      ).length
      biliWs.sendCommand({
        cmd: 'LIVE_OPEN_PLATFORM_DM',
        data: {
          room_id: Number(TEST_ROOM_ID),
          open_id: 'open_viewer_chat',
          uname: '普通观众',
          msg: '!今天打什么游戏呀',
          msg_id: 'dm-v3-chat-1',
          timestamp: Math.floor(Date.now() / MS_PER_SECOND),
        },
      })
      await waitForCondition(
        () => liveStudio.getRuntimeStats().pendingBatchEvents >= 1,
        'danmaku buffered in AdaptiveBatcher',
      )
      await liveStudio.flushBatcher()
      await waitForCondition(
        () =>
          sentDanmaku.includes('今天玩星穹铁道！') &&
          ttsHttp.requestedTexts.includes('今天玩星穹铁道！') &&
          live2dFrames.filter((frame) => frame.type === 'expression').length >
            expressionCountBeforeTurn &&
          live2dFrames.some(
            (frame) => frame.type === 'subtitle' && frame.subtitle?.text === '今天玩星穹铁道！',
          ),
        'tri-channel output fired across danmaku, Live2D, and TTS',
        DEFAULT_WAIT_TIMEOUT_MS,
        () =>
          JSON.stringify({
            sentDanmaku,
            ttsRequested: ttsHttp.requestedTexts,
            llmCount: llmRequests.length,
            live2dFrames: live2dFrames.map((f) => f.type),
          }),
      )
      // Strictly 1 LLM invocation — 0 ctx.fusion double-trigger despite '!' trigger prefix!
      expect(llmRequests).toHaveLength(1)

      // V3-3: Real WebuiServiceImpl HTTP /overlay read-only token isolation & reverse escalation denial!
      const webuiBaseUrl = webui.baseUrl
      expect(webuiBaseUrl).not.toBeNull()
      const loginRes = await fetch(`${String(webuiBaseUrl)}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: TEST_ADMIN_TOKEN }),
      })
      expect(loginRes.status).toBe(HTTP_STATUS_OK)
      const setCookieHeader = loginRes.headers.get('set-cookie') ?? ''
      const adminCookiePair = setCookieHeader.split(';')[0] ?? ''
      expect(adminCookiePair).toContain(WEBUI_SESSION_COOKIE_NAME)

      const subtitleToken = await liveStudio.issueOverlayToken({
        label: 'OBS Subtitle Source',
        views: [OverlayViewKind.SUBTITLE],
      })
      const okSubRes = await fetch(
        `${String(webuiBaseUrl)}/overlay/subtitle?token=${subtitleToken.rawToken}`,
      )
      expect(okSubRes.status).toBe(HTTP_STATUS_OK)
      expect(await okSubRes.text()).toContain('今天玩星穹铁道！')

      const forbiddenViewRes = await fetch(
        `${String(webuiBaseUrl)}/overlay/danmaku?token=${subtitleToken.rawToken}`,
      )
      expect(forbiddenViewRes.status).toBe(HTTP_STATUS_FORBIDDEN)

      const missingTokenRes = await fetch(`${String(webuiBaseUrl)}/overlay/subtitle`)
      expect(missingTokenRes.status).toBe(HTTP_STATUS_UNAUTHORIZED)

      const forgedTokenRes = await fetch(
        `${String(webuiBaseUrl)}/overlay/subtitle?token=otk_forged`,
      )
      expect(forgedTokenRes.status).toBe(HTTP_STATUS_UNAUTHORIZED)

      // Admin Cookie + Admin Bearer MUST NOT grant access to /overlay!
      const adminOnOverlayRes = await fetch(`${String(webuiBaseUrl)}/overlay/subtitle`, {
        headers: {
          Cookie: adminCookiePair,
          Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
        },
      })
      expect(adminOnOverlayRes.status).toBe(HTTP_STATUS_UNAUTHORIZED)

      // Overlay read-only token MUST NOT grant access to WebUI admin RPCs!
      const overlayOnAdminRpcRes = await fetch(
        `${String(webuiBaseUrl)}/api/rpc/liveStudio/getStats`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${subtitleToken.rawToken}`,
          },
          body: JSON.stringify({}),
        },
      )
      expect(overlayOnAdminRpcRes.status).toBe(HTTP_STATUS_UNAUTHORIZED)

      // V3-4: QQ <-> Bilibili cross-platform public memory recall with ZERO private DM leak!
      const qqFanAccount = await kernel.root.identity.resolveOrCreateAccount({
        platform: ONEBOT_PLATFORM,
        platformUid: CROSS_FAN_QQ_UID,
        displayName: '星海旅人',
      })
      await kernel.root.identity.linkPlatform({
        userId: qqFanAccount.id,
        platform: BILI_OPEN_PLATFORM_KEY,
        platformUid: CROSS_FAN_BILI_OPEN_ID,
      })

      const agent = kernel.root.get('agent', true) as AgentService
      const memory = agent.memory
      if (memory === null) throw new Error('Expected plugin-memory to attach ctx.agent.memory')
      await memory.upsert({
        namespaceType: MemoryNamespaceType.USER,
        namespaceId: qqFanAccount.id,
        category: MemoryCategory.PREFERENCE,
        title: 'QQ跨平台公开昵称与音乐偏好',
        content: CROSS_FAN_PUBLIC_MEMORY,
        visibility: MemoryVisibility.PUBLIC,
        confidence: 1,
      })
      await memory.upsert({
        namespaceType: MemoryNamespaceType.USER,
        namespaceId: qqFanAccount.id,
        category: MemoryCategory.FACT,
        title: 'QQ私聊敏感住址',
        content: CROSS_FAN_PRIVATE_MEMORY,
        visibility: MemoryVisibility.PRIVATE,
        confidence: 1,
      })

      biliWs.sendCommand({
        cmd: 'LIVE_OPEN_PLATFORM_DM',
        data: {
          room_id: Number(TEST_ROOM_ID),
          open_id: CROSS_FAN_BILI_OPEN_ID,
          uname: 'B站星海旅人',
          msg: '主播还记得我喜欢什么音乐吗？',
          msg_id: 'dm-v3-memory-1',
          timestamp: Math.floor(Date.now() / MS_PER_SECOND),
        },
      })
      await waitForCondition(
        () => liveStudio.getRuntimeStats().pendingBatchEvents >= 1,
        'bound cross-platform fan danmaku buffered',
      )
      await liveStudio.flushBatcher()
      await waitForCondition(
        () => llmRequests.length >= 2,
        'cross-platform memory turn reached LLM provider',
      )

      const memoryTurnRequest = llmRequests[1]
      const systemPromptText = (memoryTurnRequest?.system ?? []).join('\n')
      expect(systemPromptText).toContain('星海旅人')
      expect(systemPromptText).toContain('东方Project纯音乐')
      expect(systemPromptText).not.toContain('绝密私聊')
      expect(systemPromptText).not.toContain('火星大道42号')
      expect(systemPromptText).not.toContain('9988')
    },
    INTEGRATION_TEST_TIMEOUT_MS,
  )
})
