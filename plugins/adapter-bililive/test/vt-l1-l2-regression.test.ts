import { createKernel, type KernelHandle, RootChildGroup } from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import {
  asBililiveDb,
  BILILIVE_OPEN_IDENTITY_PLATFORM,
  BililiveEventType,
  type BililiveFetchFn,
  type BililiveGiftEvent,
  type BililiveService,
  type BililiveSuperchatEvent,
  createBililiveServiceClass,
} from '../src/index.ts'
import {
  createJsonResponse,
  type MockBililiveWsServer,
  mountBililiveCoreServices,
  SILENT_LOG_DESTINATION,
  startMockBililiveWsServer,
  waitForCondition,
} from './test-helpers.ts'

const TEST_APP_ID = 170099
const TEST_ROOM_ID = '909090'
const TEST_ROOM_CONFIG_ID = 'room-open-reg'
const TEST_GAME_ID = 'game-vt-regression'
const TEST_ACCESS_KEY_ID = 'ak-vt-reg'
const TEST_ACCESS_KEY_SECRET = 'sk-vt-reg'
const TEST_IDENTITY_CODE = 'IDCODE-VT-REG'
const TEST_VIEWER_OPEN_ID = 'open_viewer_vt_reg'
const TEST_VIEWER_NAME = 'PatronAlice'
const TEST_GIFT_ID = 31_036
const DUP_SUPERCHAT_ID = 'sc-dup-1'
const DISTINCT_SUPERCHAT_ID = 'sc-distinct-2'
const SC_AMOUNT_RMB = 30
const SC_AMOUNT_FEN = 3_000
const SC_DURATION_SEC = 60
const GIFT_UNIT_COINS = 1_000
const GIFT_UNIT_FEN = 100
const EXPECTED_COMBINED_GIFT_COUNT = 3
const SHORT_COMBO_WINDOW_MS = 1_500
const LONG_COMBO_WINDOW_MS = 10_000
const LONG_STATS_FLUSH_MS = 60_000
const LONG_HEARTBEAT_MS = 60_000
const EVENT_STEP_MS = 100
const BASE_TIMESTAMP_MS = 1_736_200_000_000

function createOpenMockFetch(wsUrl: string): BililiveFetchFn {
  return async (input) => {
    const url = String(input)
    if (url.endsWith('/v2/app/start')) {
      return createJsonResponse({
        code: 0,
        message: '',
        data: {
          game_info: { game_id: TEST_GAME_ID },
          websocket_info: {
            auth_body: JSON.stringify({ roomid: Number(TEST_ROOM_ID) }),
            wss_link: [wsUrl],
          },
          anchor_info: { room_id: Number(TEST_ROOM_ID), uname: 'AnchorVT', open_id: 'open_anchor' },
        },
      })
    }
    return createJsonResponse({ code: 0, message: '', data: {} })
  }
}

function buildSuperchatFrame(
  scId: string,
  msgId: string,
  timestampMs: number,
): Record<string, unknown> {
  const startSec = Math.floor(timestampMs / 1_000)
  return {
    cmd: 'LIVE_OPEN_PLATFORM_SUPER_CHAT',
    data: {
      room_id: Number(TEST_ROOM_ID),
      open_id: TEST_VIEWER_OPEN_ID,
      uname: TEST_VIEWER_NAME,
      msg_id: msgId,
      message_id: scId,
      message: `SC ${scId}`,
      rmb: SC_AMOUNT_RMB,
      start_time: startSec,
      end_time: startSec + SC_DURATION_SEC,
      timestamp: startSec,
    },
  }
}

function buildGiftFrame(
  msgId: string,
  timestampMs: number,
  comboId?: string,
): Record<string, unknown> {
  return {
    cmd: 'LIVE_OPEN_PLATFORM_SEND_GIFT',
    data: {
      room_id: Number(TEST_ROOM_ID),
      open_id: TEST_VIEWER_OPEN_ID,
      uname: TEST_VIEWER_NAME,
      gift_id: TEST_GIFT_ID,
      gift_name: '小花花',
      gift_num: 1,
      price: GIFT_UNIT_COINS,
      paid: true,
      msg_id: msgId,
      timestamp: Math.floor(timestampMs / 1_000),
      ...(comboId !== undefined ? { combo_info: { combo_id: comboId } } : {}),
    },
  }
}

function createOpenRoomConfig(comboWindowMs = LONG_COMBO_WINDOW_MS) {
  return {
    rooms: [
      {
        id: TEST_ROOM_CONFIG_ID,
        mode: 'open' as const,
        comboWindowMs,
        credentials: {
          accessKeyId: TEST_ACCESS_KEY_ID,
          accessKeySecret: TEST_ACCESS_KEY_SECRET,
          appId: TEST_APP_ID,
          identityCode: TEST_IDENTITY_CODE,
        },
      },
    ],
  }
}

function createRegressionServiceClass(wsUrl: string) {
  return createBililiveServiceClass({
    fetchFn: createOpenMockFetch(wsUrl),
    now: () => BASE_TIMESTAMP_MS,
    statsFlushIntervalMs: LONG_STATS_FLUSH_MS,
    openHeartbeatIntervalMs: LONG_HEARTBEAT_MS,
    wsHeartbeatIntervalMs: LONG_HEARTBEAT_MS,
  })
}

async function readViewerGiftStats(kernel: KernelHandle) {
  const viewerAccount = await kernel.root.identity.resolveAccount(
    BILILIVE_OPEN_IDENTITY_PLATFORM,
    TEST_VIEWER_OPEN_ID,
  )
  return asBililiveDb(kernel.root.db.kysely)
    .selectFrom('bililive__viewer_stats')
    .select(['gift_count', 'gift_total_fen'])
    .where('room_id', '=', TEST_ROOM_ID)
    .where('user_id', '=', viewerAccount?.id ?? '')
    .executeTakeFirstOrThrow()
}

describe('VT-L1 & VT-L2 regressions: inbound dedupe gate and combo flush on dispose/reconnect', () => {
  let kernel: KernelHandle | null = null
  let mockWs: MockBililiveWsServer | null = null

  afterEach(async () => {
    if (kernel !== null) {
      await kernel.shutdown()
      kernel = null
    }
    if (mockWs !== null) {
      await mockWs.close()
      mockWs = null
    }
  })

  it('VT-L1: deduplicates replayed SuperChats within same batch, across flushes, and post-restart while counting distinct SC IDs separately', async () => {
    const wsServer = await startMockBililiveWsServer()
    mockWs = wsServer
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await mountBililiveCoreServices(kernel)

    const emittedSuperchats: BililiveSuperchatEvent[] = []
    kernel.root.on(BililiveEventType.SUPERCHAT, (event) => emittedSuperchats.push(event))

    const ConfiguredBililiveService = createRegressionServiceClass(wsServer.url)
    const firstFiber = await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      ConfiguredBililiveService,
      createOpenRoomConfig(SHORT_COMBO_WINDOW_MS),
    )
    const firstService = kernel.root.get('bililive', true) as BililiveService
    await waitForCondition(() => wsServer.sockets.length === 1)

    // (a) Same 30-yuan SC delivered twice inside the same un-flushed batch.
    wsServer.sendCommand(buildSuperchatFrame(DUP_SUPERCHAT_ID, 'msg-sc-dup-a', BASE_TIMESTAMP_MS))
    wsServer.sendCommand(
      buildSuperchatFrame(DUP_SUPERCHAT_ID, 'msg-sc-dup-b', BASE_TIMESTAMP_MS + EVENT_STEP_MS),
    )
    await waitForCondition(() => emittedSuperchats.length === 1)
    await firstService.flushStats()

    // Replayed again after batch flush to SQLite; wait on a trailing sentinel command so FIFO inbound completes.
    const deleteEvents: string[] = []
    kernel.root.on(BililiveEventType.SUPERCHAT_DELETE, (event) => deleteEvents.push(event.eventId))
    wsServer.sendCommand(
      buildSuperchatFrame(DUP_SUPERCHAT_ID, 'msg-sc-dup-c', BASE_TIMESTAMP_MS + EVENT_STEP_MS * 2),
    )
    wsServer.sendCommand({
      cmd: 'LIVE_OPEN_PLATFORM_SUPER_CHAT_DEL',
      data: { room_id: Number(TEST_ROOM_ID), message_ids: [] },
    })
    await waitForCondition(() => deleteEvents.length === 1)
    await firstService.flushStats()

    expect(emittedSuperchats).toHaveLength(1)

    const viewerAccount = await kernel.root.identity.resolveAccount(
      BILILIVE_OPEN_IDENTITY_PLATFORM,
      TEST_VIEWER_OPEN_ID,
    )
    expect(viewerAccount).not.toBeNull()
    const viewerUserId = viewerAccount?.id ?? ''

    const db = asBililiveDb(kernel.root.db.kysely)
    const statsAfterDup = await db
      .selectFrom('bililive__viewer_stats')
      .select(['sc_count', 'sc_total_fen'])
      .where('room_id', '=', TEST_ROOM_ID)
      .where('user_id', '=', viewerUserId)
      .executeTakeFirstOrThrow()
    expect(statsAfterDup).toEqual({ sc_count: 1, sc_total_fen: SC_AMOUNT_FEN })

    const logsAfterDup = await db
      .selectFrom('bililive__event_log')
      .select(['dedupe_key', 'price_fen'])
      .where('room_id', '=', TEST_ROOM_ID)
      .where('event_type', '=', BililiveEventType.SUPERCHAT)
      .execute()
    expect(logsAfterDup).toEqual([
      { dedupe_key: `sc:${DUP_SUPERCHAT_ID}`, price_fen: SC_AMOUNT_FEN },
    ])

    // (b) Dispose and remount plugin fiber against the same SQLite DB; replay must be dropped.
    await firstFiber.dispose()
    const secondFiber = await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      ConfiguredBililiveService,
      createOpenRoomConfig(SHORT_COMBO_WINDOW_MS),
    )
    const secondService = kernel.root.get('bililive', true) as BililiveService
    await waitForCondition(() => wsServer.sockets.length === 2)

    wsServer.sendCommand(
      buildSuperchatFrame(
        DUP_SUPERCHAT_ID,
        'msg-sc-dup-restart',
        BASE_TIMESTAMP_MS + EVENT_STEP_MS * 3,
      ),
    )
    // (c) Distinct second SC ID from the same user must be counted and broadcast.
    wsServer.sendCommand(
      buildSuperchatFrame(DISTINCT_SUPERCHAT_ID, 'msg-sc-2', BASE_TIMESTAMP_MS + EVENT_STEP_MS * 4),
    )
    await waitForCondition(() => emittedSuperchats.length === 2)
    await secondService.flushStats()

    expect(emittedSuperchats.map((event) => event.scId)).toEqual([
      DUP_SUPERCHAT_ID,
      DISTINCT_SUPERCHAT_ID,
    ])

    const statsAfterSecond = await db
      .selectFrom('bililive__viewer_stats')
      .select(['sc_count', 'sc_total_fen'])
      .where('room_id', '=', TEST_ROOM_ID)
      .where('user_id', '=', viewerUserId)
      .executeTakeFirstOrThrow()
    expect(statsAfterSecond).toEqual({ sc_count: 2, sc_total_fen: SC_AMOUNT_FEN * 2 })

    await secondFiber.dispose()
  })

  it('VT-L2: flushes unsettled gift combos (100 fen standalone + 2x100 fen combo = 300 fen) on plugin dispose', async () => {
    const wsServer = await startMockBililiveWsServer()
    mockWs = wsServer
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await mountBililiveCoreServices(kernel)

    const emittedGifts: BililiveGiftEvent[] = []
    kernel.root.on(BililiveEventType.GIFT, (event) => emittedGifts.push(event))

    const ConfiguredBililiveService = createRegressionServiceClass(wsServer.url)
    const fiber = await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      ConfiguredBililiveService,
      createOpenRoomConfig(LONG_COMBO_WINDOW_MS),
    )
    await waitForCondition(() => wsServer.sockets.length === 1)

    // Two combo gifts (100 fen each, 10s window) followed by standalone gift (100 fen) as FIFO barrier.
    wsServer.sendCommand(buildGiftFrame('gift-combo-1', BASE_TIMESTAMP_MS, 'combo-dispose-1'))
    wsServer.sendCommand(
      buildGiftFrame('gift-combo-2', BASE_TIMESTAMP_MS + EVENT_STEP_MS, 'combo-dispose-1'),
    )
    wsServer.sendCommand(buildGiftFrame('gift-standalone-1', BASE_TIMESTAMP_MS + EVENT_STEP_MS * 2))
    await waitForCondition(() => emittedGifts.length === 1)

    // Dispose immediately before the 10s combo window expires.
    await fiber.dispose()

    expect(emittedGifts).toHaveLength(2)
    const viewerStats = await readViewerGiftStats(kernel)
    expect(viewerStats).toEqual({
      gift_count: EXPECTED_COMBINED_GIFT_COUNT,
      gift_total_fen: GIFT_UNIT_FEN * EXPECTED_COMBINED_GIFT_COUNT,
    })

    const eventLogs = await asBililiveDb(kernel.root.db.kysely)
      .selectFrom('bililive__event_log')
      .select(['dedupe_key', 'price_fen'])
      .where('room_id', '=', TEST_ROOM_ID)
      .where('event_type', '=', BililiveEventType.GIFT)
      .execute()
    const totalLogFen = eventLogs.reduce((sum, row) => sum + Number(row.price_fen), 0)
    expect(eventLogs).toHaveLength(2)
    expect(totalLogFen).toBe(GIFT_UNIT_FEN * EXPECTED_COMBINED_GIFT_COUNT)
  })

  it('VT-L2: flushes unsettled gift combos (100 fen standalone + 2x100 fen combo = 300 fen) on manual reconnectRoom()', async () => {
    const wsServer = await startMockBililiveWsServer()
    mockWs = wsServer
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await mountBililiveCoreServices(kernel)

    const emittedGifts: BililiveGiftEvent[] = []
    kernel.root.on(BililiveEventType.GIFT, (event) => emittedGifts.push(event))

    const ConfiguredBililiveService = createRegressionServiceClass(wsServer.url)
    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      ConfiguredBililiveService,
      createOpenRoomConfig(LONG_COMBO_WINDOW_MS),
    )
    const service = kernel.root.get('bililive', true) as BililiveService
    await waitForCondition(() => wsServer.sockets.length === 1)

    // Two combo gifts (100 fen each, 10s window) followed by standalone gift (100 fen) as FIFO barrier.
    wsServer.sendCommand(buildGiftFrame('gift-combo-r1', BASE_TIMESTAMP_MS, 'combo-reconnect-1'))
    wsServer.sendCommand(
      buildGiftFrame('gift-combo-r2', BASE_TIMESTAMP_MS + EVENT_STEP_MS, 'combo-reconnect-1'),
    )
    wsServer.sendCommand(
      buildGiftFrame('gift-standalone-r1', BASE_TIMESTAMP_MS + EVENT_STEP_MS * 2),
    )
    await waitForCondition(() => emittedGifts.length === 1)

    await service.reconnectRoom(TEST_ROOM_CONFIG_ID)

    expect(emittedGifts).toHaveLength(2)
    const viewerStats = await readViewerGiftStats(kernel)
    expect(viewerStats).toEqual({
      gift_count: EXPECTED_COMBINED_GIFT_COUNT,
      gift_total_fen: GIFT_UNIT_FEN * EXPECTED_COMBINED_GIFT_COUNT,
    })
  })
})
