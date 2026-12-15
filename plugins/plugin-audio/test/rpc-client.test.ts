import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { ElysiaError } from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { type RawData, type WebSocket, WebSocketServer } from 'ws'
import {
  AudioChannel,
  type AudioEndedEvent,
  AudioEndedReason,
  AudioErrorCode,
  type AudioLevelsFrame,
  type AudioProgressEvent,
  AudioRpcClient,
  DEFAULT_EXECUTOR_HOST,
  EXPECTED_EXECUTOR_ROLE,
  EXPECTED_PROTOCOL_VERSION,
  ExecutorNotificationMethod,
  ExecutorRpcMethod,
  JSONRPC_VERSION,
  parseExecutorHelloResult,
} from '../src/index.ts'

const VALID_TOKEN = 'test-audio-executor-secret-token'
const WRONG_TOKEN = 'wrong-secret-token'
const SHORT_RPC_TIMEOUT_MS = 120
const EXPLICIT_SHORT_TIMEOUT_MS = 40
const LONG_PENDING_TIMEOUT_MS = 5_000
const SHORT_HEARTBEAT_INTERVAL_MS = 40
const SHORT_HEARTBEAT_TIMEOUT_MS = 35
const WAIT_POLL_INTERVAL_MS = 5
const DEFAULT_WAIT_TIMEOUT_MS = 1_500
const HTTP_STATUS_UNAUTHORIZED = 401
const REMOTE_ERROR_CODE = -32_000
const SYNTHETIC_TIMESTAMP_MS = 1_765_000_000_000

const NO_RESPONSE = Symbol('NO_RESPONSE')

interface RecordedRpcRequest {
  readonly id: number
  readonly method: string
  readonly params?: Record<string, unknown>
}

interface MockExecutorHarness {
  readonly port: number
  readonly requests: RecordedRpcRequest[]
  sendRaw(rawText: string): void
  sendNotification(method: string, params: Readonly<Record<string, unknown>>): void
  close(): Promise<void>
}

type MockRequestHandler = (
  request: RecordedRpcRequest,
  socket: WebSocket,
) => unknown | Promise<unknown> | typeof NO_RESPONSE

interface MockExecutorOptions {
  readonly expectedToken?: string
  readonly onRequest?: MockRequestHandler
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

function attachBearerUpgradeGuard(
  httpServer: Server,
  wsServer: WebSocketServer,
  expectedToken: string,
): void {
  httpServer.on('upgrade', (request: IncomingMessage, socket, head) => {
    if (request.headers.authorization !== `Bearer ${expectedToken}`) {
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

function defaultMockRequestHandler(request: RecordedRpcRequest): unknown {
  if (request.method === ExecutorRpcMethod.SYSTEM_HELLO) {
    return {
      protocolVersion: EXPECTED_PROTOCOL_VERSION,
      role: EXPECTED_EXECUTOR_ROLE,
      platform: process.platform,
      backend: 'mock-null-audio',
    }
  }
  return { ok: true }
}

async function dispatchMockRpcMessage(
  ws: WebSocket,
  request: RecordedRpcRequest,
  handler: MockRequestHandler,
): Promise<void> {
  try {
    const outcome = await handler(request, ws)
    if (outcome === NO_RESPONSE) return
    ws.send(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id: request.id, result: outcome }))
  } catch (error: unknown) {
    const errObj = error as { readonly code?: number; readonly message?: string }
    ws.send(
      JSON.stringify({
        jsonrpc: JSONRPC_VERSION,
        id: request.id,
        error: {
          code: errObj.code ?? REMOTE_ERROR_CODE,
          message: errObj.message ?? String(error),
        },
      }),
    )
  }
}

async function startMockExecutor(options: MockExecutorOptions = {}): Promise<MockExecutorHarness> {
  const httpServer = createServer()
  const wsServer = new WebSocketServer({ noServer: true })
  const requests: RecordedRpcRequest[] = []
  const handler = options.onRequest ?? defaultMockRequestHandler
  let activeSocket: WebSocket | null = null

  attachBearerUpgradeGuard(httpServer, wsServer, options.expectedToken ?? VALID_TOKEN)
  wsServer.on('connection', (ws: WebSocket) => {
    activeSocket = ws
    ws.on('message', (rawData: RawData) => {
      const parsed = JSON.parse(rawData.toString()) as RecordedRpcRequest
      requests.push(parsed)
      void dispatchMockRpcMessage(ws, parsed, handler)
    })
  })

  await new Promise<void>((resolveListen) => {
    httpServer.listen(0, DEFAULT_EXECUTOR_HOST, () => resolveListen())
  })
  const address = httpServer.address() as AddressInfo

  return {
    port: address.port,
    requests,
    sendRaw: (rawText) => activeSocket?.send(rawText),
    sendNotification: (method, params) => {
      activeSocket?.send(JSON.stringify({ jsonrpc: JSONRPC_VERSION, method, params }))
    },
    async close(): Promise<void> {
      for (const client of wsServer.clients) client.terminate()
      await new Promise<void>((resolveWs) => wsServer.close(() => resolveWs()))
      await new Promise<void>((resolveHttp) => httpServer.close(() => resolveHttp()))
    },
  }
}

describe('AudioRpcClient WS JSON-RPC 2.0 protocol, auth, heartbeat, and cancellation', () => {
  const harnesses: MockExecutorHarness[] = []
  const clients: AudioRpcClient[] = []

  afterEach(async () => {
    for (const client of clients.splice(0)) client.disconnect()
    for (const harness of harnesses.splice(0)) await harness.close()
  })

  it('rejects missing or mismatched Bearer token on upgrade and authenticates valid token', async () => {
    const server = await startMockExecutor()
    harnesses.push(server)

    const unauthenticatedClient = new AudioRpcClient({ port: server.port })
    clients.push(unauthenticatedClient)
    await expect(unauthenticatedClient.connect()).rejects.toMatchObject({
      code: AudioErrorCode.HANDSHAKE_FAILED,
    })

    const wrongTokenClient = new AudioRpcClient({ port: server.port, token: WRONG_TOKEN })
    clients.push(wrongTokenClient)
    await expect(wrongTokenClient.connect()).rejects.toMatchObject({
      code: AudioErrorCode.HANDSHAKE_FAILED,
    })

    const validClient = new AudioRpcClient({ port: server.port, token: VALID_TOKEN })
    clients.push(validClient)
    const hello = await validClient.connect()
    expect(hello).toMatchObject({
      protocolVersion: EXPECTED_PROTOCOL_VERSION,
      role: EXPECTED_EXECUTOR_ROLE,
      backend: 'mock-null-audio',
    })
    expect(validClient.isConnected).toBe(true)
    expect(validClient.helloInfo).toEqual(hello)
  })

  it('enforces strict system.hello protocolVersion === 1 and role === audio-executor', async () => {
    expect(() => parseExecutorHelloResult(null)).toThrowError(ElysiaError)
    expect(() =>
      parseExecutorHelloResult({ protocolVersion: 2, role: EXPECTED_EXECUTOR_ROLE }),
    ).toThrowError(ElysiaError)
    expect(() =>
      parseExecutorHelloResult({ protocolVersion: 1, role: 'live2d-executor' }),
    ).toThrowError(ElysiaError)

    const badHelloServer = await startMockExecutor({
      onRequest: (request) =>
        request.method === ExecutorRpcMethod.SYSTEM_HELLO
          ? { protocolVersion: 1, role: 'wrong-role' }
          : { ok: true },
    })
    harnesses.push(badHelloServer)

    const client = new AudioRpcClient({ port: badHelloServer.port, token: VALID_TOKEN })
    clients.push(client)
    await expect(client.connect()).rejects.toMatchObject({
      code: AudioErrorCode.HANDSHAKE_FAILED,
    })
    expect(client.isConnected).toBe(false)
  })

  it('correlates out-of-order responses, enforces canonical voice channel, and handles timeouts/AbortSignal', async () => {
    const delayedResponders: Array<() => void> = []
    const server = await startMockExecutor({
      onRequest: (request, socket) => {
        if (request.method === ExecutorRpcMethod.SYSTEM_HELLO) {
          return { protocolVersion: EXPECTED_PROTOCOL_VERSION, role: EXPECTED_EXECUTOR_ROLE }
        }
        if (request.method === 'test.delayed') {
          delayedResponders.push(() => {
            socket.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: request.id,
                result: { tag: request.params?.tag },
              }),
            )
          })
          return NO_RESPONSE
        }
        if (request.method === 'test.never') return NO_RESPONSE
        if (request.method === 'test.fail') {
          throw { code: REMOTE_ERROR_CODE, message: 'executor decode failure' }
        }
        return { echoChannel: request.params?.channel }
      },
    })
    harnesses.push(server)

    const endedEvents: AudioEndedEvent[] = []
    const progressEvents: AudioProgressEvent[] = []
    const levelFrames: AudioLevelsFrame[] = []
    const warnings: string[] = []

    const client = new AudioRpcClient({
      port: server.port,
      token: VALID_TOKEN,
      rpcTimeoutMs: SHORT_RPC_TIMEOUT_MS,
      now: () => SYNTHETIC_TIMESTAMP_MS,
      handlers: {
        onEnded: (event) => endedEvents.push(event),
        onProgress: (event) => progressEvents.push(event),
        onLevels: (frame) => levelFrames.push(frame),
        onProtocolWarning: (message) => warnings.push(message),
      },
    })
    clients.push(client)
    await client.connect()

    expect(() =>
      client.call(ExecutorRpcMethod.PLAYER_PLAY, {
        channel: 'tts',
        url: 'https://example.com/speech.wav',
      }),
    ).toThrowError(ElysiaError)

    const voiceResult = await client.call<{ readonly echoChannel: string }>(
      ExecutorRpcMethod.PLAYER_PLAY,
      { channel: AudioChannel.VOICE, url: 'https://example.com/speech.wav' },
    )
    expect(voiceResult.echoChannel).toBe(AudioChannel.VOICE)

    const firstCall = client.call<{ readonly tag: string }>('test.delayed', { tag: 'first' })
    const secondCall = client.call<{ readonly tag: string }>('test.delayed', { tag: 'second' })
    await waitUntil(() => delayedResponders.length === 2)
    delayedResponders[1]?.()
    delayedResponders[0]?.()
    await expect(firstCall).resolves.toEqual({ tag: 'first' })
    await expect(secondCall).resolves.toEqual({ tag: 'second' })
    expect(client.pendingRequestCount).toBe(0)

    await expect(client.call('test.fail')).rejects.toMatchObject({
      code: AudioErrorCode.RPC_REMOTE_ERROR,
      details: { rpcCode: REMOTE_ERROR_CODE },
    })

    const preAborted = new AbortController()
    preAborted.abort(new Error('already-aborted'))
    await expect(
      client.call('test.never', {}, { signal: preAborted.signal }),
    ).rejects.toMatchObject({ code: AudioErrorCode.RPC_ABORTED })

    const liveAbort = new AbortController()
    const inflightAbort = client.call('test.never', {}, { signal: liveAbort.signal })
    expect(client.pendingRequestCount).toBe(1)
    liveAbort.abort(new Error('cancel-midflight'))
    await expect(inflightAbort).rejects.toMatchObject({ code: AudioErrorCode.RPC_ABORTED })
    expect(client.pendingRequestCount).toBe(0)

    await expect(
      client.call('test.never', {}, { timeoutMs: EXPLICIT_SHORT_TIMEOUT_MS }),
    ).rejects.toMatchObject({
      code: AudioErrorCode.RPC_TIMEOUT,
      httpStatus: 504,
      retryable: true,
    })

    expect(() => client.call('test.never', {}, { timeoutMs: Number.NaN })).toThrowError(ElysiaError)

    server.sendNotification(ExecutorNotificationMethod.PLAYER_ENDED, {
      channel: AudioChannel.VOICE,
      url: 'https://example.com/speech.wav',
      reason: AudioEndedReason.COMPLETED,
    })
    server.sendNotification(ExecutorNotificationMethod.PLAYER_PROGRESS, {
      channel: AudioChannel.VOICE,
      positionMs: 1_234.6,
      durationMs: 5_000,
    })
    server.sendNotification(ExecutorNotificationMethod.PLAYER_ENDED, {
      channel: 'tts',
      url: 'https://example.com/legacy.wav',
      reason: AudioEndedReason.COMPLETED,
    })
    server.sendNotification(ExecutorNotificationMethod.PLAYER_LEVELS, {
      music: { rms: 0.25, peak: 1.5 },
      voice: { rms: -0.1, peak: 0.75 },
    })
    server.sendRaw('{invalid-json')
    server.sendNotification(ExecutorNotificationMethod.PLAYER_ENDED, {
      channel: 'unknown-bus',
      reason: AudioEndedReason.COMPLETED,
    })

    await waitUntil(
      () =>
        endedEvents.length === 1 &&
        progressEvents.length === 1 &&
        levelFrames.length === 1 &&
        warnings.length >= 2,
    )
    expect(endedEvents).toEqual([
      {
        channel: AudioChannel.VOICE,
        url: 'https://example.com/speech.wav',
        reason: AudioEndedReason.COMPLETED,
      },
    ])
    expect(progressEvents).toEqual([
      { channel: AudioChannel.VOICE, positionMs: 1_235, durationMs: 5_000 },
    ])
    expect(levelFrames).toEqual([
      {
        music: { rms: 0.25, peak: 1 },
        voice: { rms: 0, peak: 0.75 },
        ts: SYNTHETIC_TIMESTAMP_MS,
      },
    ])
  })

  it('triggers disconnect after 2 consecutive system.ping failures while surviving a single transient failure', async () => {
    let pingAttempt = 0
    const server = await startMockExecutor({
      onRequest: (request) => {
        if (request.method === ExecutorRpcMethod.SYSTEM_HELLO) {
          return { protocolVersion: EXPECTED_PROTOCOL_VERSION, role: EXPECTED_EXECUTOR_ROLE }
        }
        if (request.method === ExecutorRpcMethod.SYSTEM_PING) {
          pingAttempt += 1
          return pingAttempt === 2 ? { pong: true } : NO_RESPONSE
        }
        return NO_RESPONSE
      },
    })
    harnesses.push(server)

    const disconnectReasons: string[] = []
    let resolveDisconnect!: () => void
    const disconnectedPromise = new Promise<void>((resolveDone) => {
      resolveDisconnect = resolveDone
    })

    const client = new AudioRpcClient({
      port: server.port,
      token: VALID_TOKEN,
      heartbeatIntervalMs: SHORT_HEARTBEAT_INTERVAL_MS,
      heartbeatTimeoutMs: SHORT_HEARTBEAT_TIMEOUT_MS,
      handlers: {
        onDisconnect: (reason) => {
          disconnectReasons.push(reason)
          resolveDisconnect()
        },
      },
    })
    clients.push(client)
    await client.connect()

    const pendingCall = client.call('test.pending', {}, { timeoutMs: LONG_PENDING_TIMEOUT_MS })
    await disconnectedPromise

    expect(pingAttempt).toBe(4)
    expect(client.isConnected).toBe(false)
    expect(disconnectReasons.length).toBe(1)
    expect(disconnectReasons[0]).toContain('system.ping')
    await expect(pendingCall).rejects.toMatchObject({
      code: AudioErrorCode.EXECUTOR_UNAVAILABLE,
    })
    expect(client.pendingRequestCount).toBe(0)
  })
})
