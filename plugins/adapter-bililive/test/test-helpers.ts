import type { AddressInfo } from 'node:net'
import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type ConfigService,
  type ConfigSnapshot,
  type Context,
  ElysiaRootConfigSchema,
  type KernelHandle,
  RootChildGroup,
  Service,
} from '@elysia-ai/kernel'
import { ProtocolService } from '@elysia-ai/protocol'
import { IdentityServiceImpl } from '@elysia-ai/runtime'
import WebSocket, { WebSocketServer } from 'ws'
import { BililivePacketOp, BililiveProtover, encodePacket } from '../src/index.ts'

/** Silent pino log sink suppressing test noise. */
export const SILENT_LOG_DESTINATION = { write: (): void => {} }

const CONDITION_POLL_MS = 10
const DEFAULT_CONDITION_TIMEOUT_MS = 3_000
const DEFAULT_POPULARITY_VALUE = 88
const HTTP_STATUS_OK = 200
const PACKET_OP_OFFSET = 8
const POPULARITY_BYTE_LENGTH = 4

/**
 * Minimal in-memory SQLite {@link ConfigService} stub shared by `@elysia-ai/plugin-adapter-bililive` tests.
 */
export class StubBililiveConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private readonly snapshot: ConfigSnapshot

  constructor(ctx: Context) {
    super(ctx, StubBililiveConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'bililive-test',
      loadedAt: Date.now(),
      data: ElysiaRootConfigSchema.parse({
        runtime: { log: { level: 'error' } },
        database: { dialect: 'sqlite', url: SQLITE_MEMORY_PATH, pool: { max: 1 } },
      }),
    })
  }

  getSnapshot(): ConfigSnapshot {
    return this.snapshot
  }
  getMaskedSnapshot() {
    return { rev: 1, snapshotHash: 'bililive-test', rawJsonc: '{}', data: {} }
  }
  getSecret(): string | undefined {
    return undefined
  }
  async setSecret(): Promise<void> {}
  async deleteSecret(): Promise<boolean> {
    return false
  }
  listSecretKeys(): readonly string[] {
    return []
  }
  validate() {
    return { ok: true, issues: [] }
  }
  async patch(): Promise<never> {
    throw new Error('not implemented')
  }
  async reloadFromDisk(): Promise<never> {
    throw new Error('not implemented')
  }
  watch() {
    return () => {}
  }
}

/** Local mock Bilibili WebSocket server handle for deterministic E2E testing. */
export interface MockBililiveWsServer {
  readonly url: string
  readonly sockets: WebSocket[]
  readonly sendCommand: (payload: Record<string, unknown>) => void
  readonly close: () => Promise<void>
}

/**
 * Poll a synchronous condition until truthy or reject after `timeoutMs`.
 */
export function waitForCondition(
  predicate: () => boolean,
  timeoutMs = DEFAULT_CONDITION_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const tick = (): void => {
      if (predicate()) {
        resolve()
        return
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Condition not satisfied within ${timeoutMs}ms`))
        return
      }
      setTimeout(tick, CONDITION_POLL_MS)
    }
    tick()
  })
}

/**
 * Construct a standard JSON {@link Response} for mock HTTP handlers.
 */
export function createJsonResponse(
  body: Record<string, unknown>,
  status = HTTP_STATUS_OK,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function respondMockWsControlFrame(
  socket: WebSocket,
  raw: WebSocket.RawData,
  popularityValue: number,
): void {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer)
  const op = buf.readUInt32BE(PACKET_OP_OFFSET)
  if (op === BililivePacketOp.AUTH) {
    socket.send(
      encodePacket({
        op: BililivePacketOp.AUTH_REPLY,
        protover: BililiveProtover.HEARTBEAT_OR_AUTH,
        body: { code: 0 },
      }),
    )
    return
  }
  if (op === BililivePacketOp.HEARTBEAT) {
    const pop = Buffer.alloc(POPULARITY_BYTE_LENGTH)
    pop.writeUInt32BE(popularityValue, 0)
    socket.send(
      encodePacket({
        op: BililivePacketOp.HEARTBEAT_REPLY,
        protover: BililiveProtover.HEARTBEAT_OR_AUTH,
        body: pop,
      }),
    )
  }
}

/**
 * Start a loopback WebSocket server speaking the Bilibili binary auth/heartbeat/message framing.
 */
export async function startMockBililiveWsServer(
  popularityValue = DEFAULT_POPULARITY_VALUE,
): Promise<MockBililiveWsServer> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const port = (server.address() as AddressInfo).port
  const sockets: WebSocket[] = []

  server.on('connection', (socket) => {
    sockets.push(socket)
    socket.on('message', (raw) => respondMockWsControlFrame(socket, raw, popularityValue))
  })

  return {
    url: `ws://127.0.0.1:${port}`,
    sockets,
    sendCommand: (payload) => {
      const frame = encodePacket({
        op: BililivePacketOp.MESSAGE,
        protover: BililiveProtover.PLAIN_JSON,
        body: payload,
      })
      for (const socket of sockets) {
        if (socket.readyState === WebSocket.OPEN) socket.send(frame)
      }
    },
    close: async () => {
      for (const socket of sockets) {
        if (socket.readyState <= WebSocket.OPEN) socket.terminate()
      }
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * Mount `config`, `db`, `protocol`, and `identity` core services required by `BililiveService`.
 */
export async function mountBililiveCoreServices(kernel: KernelHandle): Promise<void> {
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubBililiveConfigService)
  await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
}
