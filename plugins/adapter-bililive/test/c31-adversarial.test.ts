import { createKernel, ElysiaError, type KernelHandle, RootChildGroup } from '@elysia-ai/kernel'
import { type InboundMessageEvent, ProtocolErrorCode } from '@elysia-ai/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import {
  asBililiveDb,
  BILILIVE_OPEN_IDENTITY_PLATFORM,
  BILILIVE_PLATFORM,
  BILILIVE_WEB_IDENTITY_PLATFORM,
  BililiveCloseReason,
  BililiveEventType,
  type BililiveFetchFn,
  type BililiveLiveEndEvent,
  BililiveReasonCode,
  BililiveRoomStatus,
  type BililiveService,
  type BililiveSuperchatEvent,
  createBililiveServiceClass,
  migrateLegacyBililiveOpenIdentities,
} from '../src/index.ts'
import {
  createJsonResponse,
  type MockBililiveWsServer,
  mountBililiveCoreServices,
  SILENT_LOG_DESTINATION,
  startMockBililiveWsServer,
  waitForCondition,
} from './test-helpers.ts'

const LONG_FLUSH_INTERVAL_MS = 60_000
const LONG_HEARTBEAT_MS = 60_000
const SHORT_RECONNECT_MS = 100
const TEST_APP_ID = 170_900
const TEST_OPEN_ROOM_ID = '601001'
const TEST_HYBRID_ROOM_ID = '602002'
const TEST_WEB_ROOM_ID = '603003'
const TEST_ACCESS_KEY_ID = 'ak-c31'
const TEST_ACCESS_KEY_SECRET = 'sk-c31'
const TEST_IDENTITY_CODE = 'IDCODE-C31'
const TEST_WEB_COOKIE = 'SESSDATA=valid_sess; bili_jct=valid_csrf; DedeUserID=99100'
const OPEN_VIEWER_ID = 'open_fan_alpha'
const HYBRID_VIEWER_ID = 'open_fan_beta'
const WEB_VIEWER_UID = '556677'
const BURST_DANMAKU_COUNT = 20
const LIVE_END_EXTRA_DANMAKU_COUNT = 5
const SHUTDOWN_EXTRA_DANMAKU_COUNT = 4
const SC_AMOUNT_RMB = 30
const EXPECTED_SC_FEN = 3_000
const BURST_PEAK_ONLINE = 420
const BASE_CLOCK_MS = 1_736_000_000_000
const ONE_HOUR_MS = 60 * 60 * 1_000
const FIVE_SECONDS_MS = 5_000
const ONE_SECOND_MS = 1_000
const BURST_STEP_MS = 50
const SHORT_STEP_MS = 20
const SHUTDOWN_CLOCK_STEP_MS = 100
const SC_DURATION_SEC = 60
const TEST_WEB_ANCHOR_UID = 300
const TEST_WSS_PORT = 443
const DANGLING_GAME_ID = 'game-dangling-malformed-404'
const NAV_UNAUTHORIZED_CODE = -101
const SEND_UNAUTHENTICATED_CODE = -101
const CRASH_PEAK_ONLINE_A = 50
const CRASH_PEAK_ONLINE_B = 10
const DANMU_FONT_SIZE = 25
const DANMU_COLOR_WHITE = 16_777_215
const SC_MESSAGE_ID = 901

function buildOpenDanmakuFrame(
  roomId: string,
  openId: string,
  uname: string,
  msg: string,
  msgId: string,
  timestampMs: number,
): Record<string, unknown> {
  return {
    cmd: 'LIVE_OPEN_PLATFORM_DM',
    data: {
      room_id: Number(roomId),
      open_id: openId,
      uname,
      msg,
      msg_id: msgId,
      timestamp: timestampMs,
    },
  }
}

function buildWebDanmakuFrame(
  uid: string,
  uname: string,
  msg: string,
  msgId: string,
  timestampMs: number,
): Record<string, unknown> {
  return {
    cmd: 'DANMU_MSG',
    info: [
      [
        0,
        1,
        DANMU_FONT_SIZE,
        DANMU_COLOR_WHITE,
        timestampMs,
        0,
        0,
        '',
        0,
        0,
        0,
        '',
        0,
        '{}',
        '{}',
        { extra: JSON.stringify({ id_str: msgId }) },
      ],
      msg,
      [Number(uid), uname, 0],
      [],
      [],
      [],
      0,
      0,
    ],
  }
}

function buildOpenStartResponse(wsUrl: string, roomId: string, gameId: string): Response {
  return createJsonResponse({
    code: 0,
    message: '',
    data: {
      game_info: { game_id: gameId },
      websocket_info: {
        auth_body: JSON.stringify({ roomid: Number(roomId) }),
        wss_link: [wsUrl],
      },
      anchor_info: {
        room_id: Number(roomId),
        uname: 'Anchor',
        open_id: `anchor_${roomId}`,
      },
    },
  })
}

describe('Phase 5 C31 adversarial checks: identityPlatform alignment, burst batching, dangling sessions, and cookie degradation', () => {
  let kernel: KernelHandle | null = null
  const hubs: MockBililiveWsServer[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    if (kernel !== null) {
      await kernel.shutdown()
      kernel = null
    }
    while (hubs.length > 0) {
      const hub = hubs.pop()
      if (hub !== undefined) await hub.close()
    }
  })

  it('aligns author.identityPlatform across open, hybrid, and web rooms while keeping event.platform and target.platform as bililive', async () => {
    const openHub = await startMockBililiveWsServer(BURST_PEAK_ONLINE)
    const hybridHub = await startMockBililiveWsServer(BURST_PEAK_ONLINE)
    const webHub = await startMockBililiveWsServer(BURST_PEAK_ONLINE)
    hubs.push(openHub, hybridHub, webHub)

    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await mountBililiveCoreServices(kernel)

    const inboundEvents: InboundMessageEvent[] = []
    kernel.root.on('protocol/message', (event) => inboundEvents.push(event))

    const mockFetch: BililiveFetchFn = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/v2/app/start')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { readonly code?: string }
        if (parsed.code === 'CODE-OPEN') {
          return buildOpenStartResponse(openHub.url, TEST_OPEN_ROOM_ID, 'game-open-1')
        }
        return buildOpenStartResponse(hybridHub.url, TEST_HYBRID_ROOM_ID, 'game-hybrid-1')
      }
      if (url.includes('/room/v1/Room/room_init')) {
        return createJsonResponse({
          code: 0,
          data: { room_id: Number(TEST_WEB_ROOM_ID), uid: TEST_WEB_ANCHOR_UID },
        })
      }
      if (url.includes('/x/web-interface/nav')) {
        return createJsonResponse({
          code: 0,
          data: {
            isLogin: true,
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
            },
          },
        })
      }
      if (url.includes('/xlive/web-room/v1/index/getDanmuInfo')) {
        return createJsonResponse({
          code: 0,
          data: { token: 'web-tok', host_list: [{ host: '127.0.0.1', wss_port: TEST_WSS_PORT }] },
        })
      }
      return createJsonResponse({ code: 0, message: '' })
    }

    const ServiceClass = createBililiveServiceClass({
      fetchFn: mockFetch,
      socketFactory: (url) => new WebSocket(url.startsWith('ws://') ? url : webHub.url),
      statsFlushIntervalMs: LONG_FLUSH_INTERVAL_MS,
      openHeartbeatIntervalMs: LONG_HEARTBEAT_MS,
      wsHeartbeatIntervalMs: LONG_HEARTBEAT_MS,
      now: () => BASE_CLOCK_MS,
    })

    await kernel.mountRootChild(RootChildGroup.BUSINESS, ServiceClass, {
      rooms: [
        {
          id: 'room-open',
          mode: 'open',
          credentials: {
            accessKeyId: TEST_ACCESS_KEY_ID,
            accessKeySecret: TEST_ACCESS_KEY_SECRET,
            appId: TEST_APP_ID,
            identityCode: 'CODE-OPEN',
          },
        },
        {
          id: 'room-hybrid',
          mode: 'hybrid',
          roomId: TEST_HYBRID_ROOM_ID,
          credentials: {
            accessKeyId: TEST_ACCESS_KEY_ID,
            accessKeySecret: TEST_ACCESS_KEY_SECRET,
            appId: TEST_APP_ID,
            identityCode: 'CODE-HYBRID',
            webCookie: TEST_WEB_COOKIE,
          },
        },
        {
          id: 'room-web',
          mode: 'web',
          roomId: TEST_WEB_ROOM_ID,
          webCookie: TEST_WEB_COOKIE,
        },
      ],
    })

    await waitForCondition(
      () =>
        (kernel?.root.bililive.getRooms() ?? []).every(
          (room) => room.status === BililiveRoomStatus.ONLINE,
        ) && kernel?.root.bililive.getRooms().length === 3,
    )

    openHub.sendCommand(
      buildOpenDanmakuFrame(
        TEST_OPEN_ROOM_ID,
        OPEN_VIEWER_ID,
        'OpenFan',
        'open hi',
        'dm-open-id',
        BASE_CLOCK_MS,
      ),
    )
    hybridHub.sendCommand(
      buildOpenDanmakuFrame(
        TEST_HYBRID_ROOM_ID,
        HYBRID_VIEWER_ID,
        'HybridFan',
        'hybrid hi',
        'dm-hybrid-id',
        BASE_CLOCK_MS,
      ),
    )
    webHub.sendCommand(
      buildWebDanmakuFrame(WEB_VIEWER_UID, 'WebFan', 'web hi', 'dm-web-id', BASE_CLOCK_MS),
    )

    await waitForCondition(() => inboundEvents.length === 3)

    const assertions: ReadonlyArray<{
      readonly msgId: string
      readonly expectedIdentityPlatform: string
      readonly expectedUid: string
    }> = [
      {
        msgId: 'dm-open-id',
        expectedIdentityPlatform: BILILIVE_OPEN_IDENTITY_PLATFORM,
        expectedUid: OPEN_VIEWER_ID,
      },
      {
        msgId: 'dm-hybrid-id',
        expectedIdentityPlatform: BILILIVE_OPEN_IDENTITY_PLATFORM,
        expectedUid: HYBRID_VIEWER_ID,
      },
      {
        msgId: 'dm-web-id',
        expectedIdentityPlatform: BILILIVE_WEB_IDENTITY_PLATFORM,
        expectedUid: WEB_VIEWER_UID,
      },
    ]

    for (const check of assertions) {
      const event = inboundEvents.find((item) => item.message.id === check.msgId)
      expect(event).toBeDefined()
      expect(event?.platform).toBe(BILILIVE_PLATFORM)
      expect(event?.target.platform).toBe(BILILIVE_PLATFORM)
      expect(event?.author).toMatchObject({
        isSelf: false,
        identityPlatform: check.expectedIdentityPlatform,
        user: { id: check.expectedUid },
      })
      expect(event?.message.author).toMatchObject({
        identityPlatform: check.expectedIdentityPlatform,
      })

      // Resolving via author.identityPlatform hits the EXACT same users.id provisioned by adapter.
      const resolvedAccount = await kernel.root.identity.resolveAccount(
        check.expectedIdentityPlatform,
        check.expectedUid,
      )
      expect(resolvedAccount?.id).toBe(event?.message.metadata?.userId)
    }
  })

  it('batches 20 burst danmaku into a single flush transaction with zero per-danmaku writes and zero loss on live-end or shutdown', async () => {
    const hub = await startMockBililiveWsServer(BURST_PEAK_ONLINE)
    hubs.push(hub)

    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await mountBililiveCoreServices(kernel)

    const inboundEvents: InboundMessageEvent[] = []
    const superchatEvents: BililiveSuperchatEvent[] = []
    const liveEndEvents: BililiveLiveEndEvent[] = []
    kernel.root.on('protocol/message', (event) => inboundEvents.push(event))
    kernel.root.on(BililiveEventType.SUPERCHAT, (event) => superchatEvents.push(event))
    kernel.root.on(BililiveEventType.LIVE_END, (event) => liveEndEvents.push(event))

    const mockFetch: BililiveFetchFn = async (input) => {
      const url = String(input)
      if (url.endsWith('/v2/app/start')) {
        return buildOpenStartResponse(hub.url, TEST_HYBRID_ROOM_ID, 'game-burst-1')
      }
      return createJsonResponse({ code: 0, message: '' })
    }

    let currentClockMs = BASE_CLOCK_MS
    const ServiceClass = createBililiveServiceClass({
      fetchFn: mockFetch,
      statsFlushIntervalMs: LONG_FLUSH_INTERVAL_MS,
      openHeartbeatIntervalMs: LONG_HEARTBEAT_MS,
      wsHeartbeatIntervalMs: LONG_HEARTBEAT_MS,
      now: () => currentClockMs,
    })

    const bililiveFiber = await kernel.mountRootChild(RootChildGroup.BUSINESS, ServiceClass, {
      rooms: [
        {
          id: 'room-burst',
          mode: 'hybrid',
          roomId: TEST_HYBRID_ROOM_ID,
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

    await waitForCondition(
      () => kernel?.root.bililive.getRooms()[0]?.status === BililiveRoomStatus.ONLINE,
    )

    const bililiveService = kernel.root.get('bililive', true) as BililiveService
    const sessionId = await bililiveService.startManualSession(TEST_HYBRID_ROOM_ID, 'Burst Live')

    // First-seen viewer receives an exact monotonic viewerNo=1 on first danmaku.
    hub.sendCommand(
      buildOpenDanmakuFrame(
        TEST_HYBRID_ROOM_ID,
        HYBRID_VIEWER_ID,
        'BurstFan',
        'first hello',
        'dm-first',
        currentClockMs,
      ),
    )
    await waitForCondition(() => inboundEvents.length === 1)
    expect(inboundEvents[0]?.message.metadata?.viewerNo).toBe(1)
    await bililiveService.flushStats()

    const db = asBililiveDb(kernel.root.db.kysely)
    const txSpy = vi.spyOn(kernel.root.db, 'transaction')

    // Burst 20 danmaku + 1 SuperChat -> ZERO DB transactions before flush!
    for (let i = 0; i < BURST_DANMAKU_COUNT; i += 1) {
      currentClockMs += BURST_STEP_MS
      hub.sendCommand(
        buildOpenDanmakuFrame(
          TEST_HYBRID_ROOM_ID,
          HYBRID_VIEWER_ID,
          'BurstFan',
          `burst-${i}`,
          `dm-burst-${i}`,
          currentClockMs,
        ),
      )
    }
    const lastBurstTs = currentClockMs + BURST_STEP_MS
    currentClockMs = lastBurstTs
    hub.sendCommand({
      cmd: 'LIVE_OPEN_PLATFORM_SUPER_CHAT',
      data: {
        room_id: Number(TEST_HYBRID_ROOM_ID),
        open_id: HYBRID_VIEWER_ID,
        uname: 'BurstFan',
        msg_id: 'sc-burst-1',
        message_id: SC_MESSAGE_ID,
        message: 'SC burst!',
        rmb: SC_AMOUNT_RMB,
        start_time: Math.floor(lastBurstTs / ONE_SECOND_MS),
        end_time: Math.floor(lastBurstTs / ONE_SECOND_MS) + SC_DURATION_SEC,
        timestamp: lastBurstTs,
      },
    })

    await waitForCondition(
      () => inboundEvents.length === 1 + BURST_DANMAKU_COUNT && superchatEvents.length === 1,
    )
    expect(txSpy).toHaveBeenCalledTimes(0)

    const viewerAccount = await kernel.root.identity.resolveAccount(
      BILILIVE_OPEN_IDENTITY_PLATFORM,
      HYBRID_VIEWER_ID,
    )
    expect(viewerAccount).not.toBeNull()
    const viewerUserId = viewerAccount?.id ?? ''

    const beforeFlushStats = await db
      .selectFrom('bililive__viewer_stats')
      .select(['no', 'danmaku_count', 'sc_total_fen'])
      .where('room_id', '=', TEST_HYBRID_ROOM_ID)
      .where('user_id', '=', viewerUserId)
      .executeTakeFirstOrThrow()
    expect(beforeFlushStats).toEqual({ no: 1, danmaku_count: 1, sc_total_fen: 0 })

    // Single flush commits all 20 danmaku + SC + session timestamps in ONE transaction!
    await bililiveService.flushStats()
    expect(txSpy).toHaveBeenCalledTimes(1)

    const afterFlushStats = await db
      .selectFrom('bililive__viewer_stats')
      .select(['no', 'danmaku_count', 'sc_count', 'sc_total_fen', 'last_seen_at'])
      .where('room_id', '=', TEST_HYBRID_ROOM_ID)
      .where('user_id', '=', viewerUserId)
      .executeTakeFirstOrThrow()
    expect(afterFlushStats).toEqual({
      no: 1,
      danmaku_count: 1 + BURST_DANMAKU_COUNT,
      sc_count: 1,
      sc_total_fen: EXPECTED_SC_FEN,
      last_seen_at: lastBurstTs,
    })

    const sessionAfterFlush = await db
      .selectFrom('bililive__sessions')
      .select(['first_event_at', 'last_event_at'])
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
    expect(sessionAfterFlush).toEqual({
      first_event_at: BASE_CLOCK_MS,
      last_event_at: lastBurstTs,
    })

    // Burst 5 more danmaku then live-end -> synchronous flush before session close, zero loss!
    for (let i = 0; i < LIVE_END_EXTRA_DANMAKU_COUNT; i += 1) {
      currentClockMs += SHORT_STEP_MS
      hub.sendCommand(
        buildOpenDanmakuFrame(
          TEST_HYBRID_ROOM_ID,
          HYBRID_VIEWER_ID,
          'BurstFan',
          `pre-end-${i}`,
          `dm-pre-end-${i}`,
          currentClockMs,
        ),
      )
    }
    currentClockMs += SHORT_STEP_MS
    hub.sendCommand({
      cmd: 'LIVE_OPEN_PLATFORM_LIVE_END',
      data: { room_id: Number(TEST_HYBRID_ROOM_ID), timestamp: currentClockMs },
    })

    await waitForCondition(() => liveEndEvents.length === 1)
    const afterLiveEndStats = await db
      .selectFrom('bililive__viewer_stats')
      .select('danmaku_count')
      .where('room_id', '=', TEST_HYBRID_ROOM_ID)
      .where('user_id', '=', viewerUserId)
      .executeTakeFirstOrThrow()
    expect(afterLiveEndStats.danmaku_count).toBe(
      1 + BURST_DANMAKU_COUNT + LIVE_END_EXTRA_DANMAKU_COUNT,
    )

    const closedLiveSession = await db
      .selectFrom('bililive__sessions')
      .select(['ended_at', 'close_reason'])
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
    expect(closedLiveSession).toEqual({
      ended_at: currentClockMs,
      close_reason: BililiveCloseReason.LIVE_END,
    })

    // Start a second session, burst 4 more danmaku without flushing, then dispose immediately!
    const shutdownSessionId = await bililiveService.startManualSession(
      TEST_HYBRID_ROOM_ID,
      'Shutdown Live',
    )
    const expectedTotalDanmaku =
      1 + BURST_DANMAKU_COUNT + LIVE_END_EXTRA_DANMAKU_COUNT + SHUTDOWN_EXTRA_DANMAKU_COUNT
    for (let i = 0; i < SHUTDOWN_EXTRA_DANMAKU_COUNT; i += 1) {
      currentClockMs += SHORT_STEP_MS
      hub.sendCommand(
        buildOpenDanmakuFrame(
          TEST_HYBRID_ROOM_ID,
          HYBRID_VIEWER_ID,
          'BurstFan',
          `pre-shutdown-${i}`,
          `dm-pre-shutdown-${i}`,
          currentClockMs,
        ),
      )
    }
    await waitForCondition(() => inboundEvents.length === expectedTotalDanmaku)

    currentClockMs += SHUTDOWN_CLOCK_STEP_MS
    await bililiveFiber.dispose()

    const afterShutdownStats = await db
      .selectFrom('bililive__viewer_stats')
      .select('danmaku_count')
      .where('room_id', '=', TEST_HYBRID_ROOM_ID)
      .where('user_id', '=', viewerUserId)
      .executeTakeFirstOrThrow()
    expect(afterShutdownStats.danmaku_count).toBe(expectedTotalDanmaku)

    const totalLogs = await db.selectFrom('bililive__event_log').select('id').execute()
    expect(totalLogs).toHaveLength(expectedTotalDanmaku + 1)

    const shutdownSessionRow = await db
      .selectFrom('bililive__sessions')
      .select(['ended_at', 'close_reason'])
      .where('id', '=', shutdownSessionId)
      .executeTakeFirstOrThrow()
    expect(shutdownSessionRow).toEqual({
      ended_at: currentClockMs,
      close_reason: BililiveCloseReason.SHUTDOWN,
    })
  })

  it('closes dangling historical sessions on restart and before opening a new room session, and releases dangling Open Platform game_id on malformed appStart', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await mountBililiveCoreServices(kernel)

    // First boot registers migrations and leaves two simulated crash-dangling sessions behind.
    const InitialServiceClass = createBililiveServiceClass({
      shouldAutoStartRooms: false,
      now: () => BASE_CLOCK_MS - ONE_HOUR_MS,
    })
    const firstFiber = await kernel.mountRootChild(RootChildGroup.BUSINESS, InitialServiceClass, {
      rooms: [],
    })
    await firstFiber.dispose()

    const db = asBililiveDb(kernel.root.db.kysely)
    await db
      .insertInto('bililive__sessions')
      .values([
        {
          id: 'dangling-crash-1',
          room_id: TEST_OPEN_ROOM_ID,
          started_at: BASE_CLOCK_MS - ONE_HOUR_MS,
          ended_at: null,
          title: 'Crashed Live 1',
          area_name: '',
          first_event_at: BASE_CLOCK_MS - ONE_HOUR_MS,
          last_event_at: BASE_CLOCK_MS - ONE_HOUR_MS,
          peak_online: CRASH_PEAK_ONLINE_A,
          close_reason: null,
          updated_at: BASE_CLOCK_MS - ONE_HOUR_MS,
        },
        {
          id: 'dangling-crash-2',
          room_id: TEST_HYBRID_ROOM_ID,
          started_at: BASE_CLOCK_MS - FIVE_SECONDS_MS,
          ended_at: null,
          title: 'Crashed Live 2',
          area_name: '',
          first_event_at: null,
          last_event_at: null,
          peak_online: CRASH_PEAK_ONLINE_B,
          close_reason: null,
          updated_at: BASE_CLOCK_MS - FIVE_SECONDS_MS,
        },
      ])
      .execute()

    // Restart BililiveService -> both crash-dangling sessions must converge to closed automatically!
    const appEndGameIds: string[] = []
    let appStartAttempts = 0
    const mockFetch: BililiveFetchFn = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/v2/app/start')) {
        appStartAttempts += 1
        return createJsonResponse({
          code: 0,
          message: '',
          data: {
            game_info: { game_id: DANGLING_GAME_ID },
            websocket_info: { auth_body: '', wss_link: [] },
          },
        })
      }
      if (url.endsWith('/v2/app/end')) {
        const payload = JSON.parse(String(init?.body ?? '{}')) as { readonly game_id?: string }
        if (payload.game_id) appEndGameIds.push(payload.game_id)
        return createJsonResponse({ code: 0, message: '' })
      }
      return createJsonResponse({ code: 0, message: '' })
    }

    const RestartedServiceClass = createBililiveServiceClass({
      fetchFn: mockFetch,
      now: () => BASE_CLOCK_MS,
      statsFlushIntervalMs: LONG_FLUSH_INTERVAL_MS,
    })

    const secondFiber = await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      RestartedServiceClass,
      {
        reconnect: { baseDelayMs: SHORT_RECONNECT_MS, maxDelayMs: SHORT_RECONNECT_MS },
        rooms: [
          {
            id: 'open-malformed-start',
            mode: 'open',
            credentials: {
              accessKeyId: TEST_ACCESS_KEY_ID,
              accessKeySecret: TEST_ACCESS_KEY_SECRET,
              appId: TEST_APP_ID,
              identityCode: TEST_IDENTITY_CODE,
            },
          },
        ],
      },
    )

    // Verify both pre-restart dangling sessions were closed during boot recovery.
    const openSessionsAfterBoot = await db
      .selectFrom('bililive__sessions')
      .select('id')
      .where('ended_at', 'is', null)
      .execute()
    expect(openSessionsAfterBoot).toHaveLength(0)

    const recoveredRows = await db
      .selectFrom('bililive__sessions')
      .select(['id', 'ended_at', 'close_reason'])
      .orderBy('id', 'asc')
      .execute()
    expect(recoveredRows.every((row) => row.ended_at !== null)).toBe(true)
    expect(recoveredRows.every((row) => row.close_reason === BililiveCloseReason.IDLE)).toBe(true)

    // Verify B1-M4: malformed appStart with a game_id immediately calls /v2/app/end to prevent 7008 leaks.
    await waitForCondition(() => appStartAttempts >= 1 && appEndGameIds.includes(DANGLING_GAME_ID))
    expect(appEndGameIds[0]).toBe(DANGLING_GAME_ID)

    // Inject an untracked dangling session row for TEST_HYBRID_ROOM_ID while service is running,
    // then open a new session: the dangling row must be closed idempotently before creating the new one.
    await db
      .insertInto('bililive__sessions')
      .values({
        id: 'dangling-untracked-midrun',
        room_id: TEST_HYBRID_ROOM_ID,
        started_at: BASE_CLOCK_MS - ONE_SECOND_MS,
        ended_at: null,
        title: 'Untracked Stale',
        area_name: '',
        first_event_at: null,
        last_event_at: null,
        peak_online: 0,
        close_reason: null,
        updated_at: BASE_CLOCK_MS - ONE_SECOND_MS,
      })
      .execute()

    const newSessionId = await kernel.root.bililive.startManualSession(
      TEST_HYBRID_ROOM_ID,
      'Fresh Session',
    )
    expect(newSessionId).not.toBe('dangling-untracked-midrun')

    const staleRow = await db
      .selectFrom('bililive__sessions')
      .select(['ended_at', 'close_reason'])
      .where('id', '=', 'dangling-untracked-midrun')
      .executeTakeFirstOrThrow()
    expect(staleRow.ended_at).toBe(BASE_CLOCK_MS)
    expect(staleRow.close_reason).toBe(BililiveCloseReason.IDLE)

    const activeNow = await db
      .selectFrom('bililive__sessions')
      .select('id')
      .where('room_id', '=', TEST_HYBRID_ROOM_ID)
      .where('ended_at', 'is', null)
      .execute()
    expect(activeNow.map((row) => row.id)).toEqual([newSessionId])

    await secondFiber.dispose()
  })

  it('degrades Web room automatically to read-only DEGRADED when cookie expires on msg/send or nav probe', async () => {
    const hub = await startMockBililiveWsServer(BURST_PEAK_ONLINE)
    hubs.push(hub)

    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await mountBililiveCoreServices(kernel)

    const mockFetch: BililiveFetchFn = async (input) => {
      const url = String(input)
      if (url.includes('/room/v1/Room/room_init')) {
        const roomId = url.includes(TEST_WEB_ROOM_ID) ? TEST_WEB_ROOM_ID : TEST_OPEN_ROOM_ID
        return createJsonResponse({
          code: 0,
          data: { room_id: Number(roomId), uid: TEST_WEB_ANCHOR_UID },
        })
      }
      if (url.includes('/x/web-interface/nav')) {
        return createJsonResponse({
          code: 0,
          data: {
            isLogin: true,
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
            },
          },
        })
      }
      if (url.includes('/xlive/web-room/v1/index/getDanmuInfo')) {
        return createJsonResponse({
          code: 0,
          data: { token: 'web-tok', host_list: [{ host: '127.0.0.1', wss_port: TEST_WSS_PORT }] },
        })
      }
      if (url.endsWith('/msg/send')) {
        return createJsonResponse({ code: SEND_UNAUTHENTICATED_CODE, msg: '账号未登录' })
      }
      return createJsonResponse({ code: 0, message: '' })
    }

    const ServiceClass = createBililiveServiceClass({
      fetchFn: mockFetch,
      socketFactory: () => new WebSocket(hub.url),
      statsFlushIntervalMs: LONG_FLUSH_INTERVAL_MS,
      wsHeartbeatIntervalMs: LONG_HEARTBEAT_MS,
    })

    const firstFiber = await kernel.mountRootChild(RootChildGroup.BUSINESS, ServiceClass, {
      rooms: [
        {
          id: 'web-cookie-expire',
          mode: 'web',
          roomId: TEST_WEB_ROOM_ID,
          webCookie: TEST_WEB_COOKIE,
        },
      ],
    })

    await waitForCondition(
      () => kernel?.root.bililive.getRooms()[0]?.status === BililiveRoomStatus.ONLINE,
    )
    expect(kernel.root.bililive.getRooms()[0]?.canSendDanmaku).toBe(true)

    const failedSend = await kernel.root.bililive.sendDanmaku(TEST_WEB_ROOM_ID, 'trigger expiry')
    expect(failedSend.ok).toBe(false)

    const degradedRoom = kernel.root.bililive.getRooms()[0]
    expect(degradedRoom?.status).toBe(BililiveRoomStatus.DEGRADED)
    expect(degradedRoom?.reasonCode).toBe(BililiveReasonCode.COOKIE_EXPIRED)
    expect(degradedRoom?.canSendDanmaku).toBe(false)

    // Subsequent send attempts fail fast with PROTO_UNSUPPORTED_CAPABILITY.
    let secondError: unknown
    try {
      await kernel.root.bililive.sendDanmaku(TEST_WEB_ROOM_ID, 'should fail fast')
    } catch (error) {
      secondError = error
    }
    expect(ElysiaError.is(secondError)).toBe(true)
    expect((secondError as ElysiaError).code).toBe(ProtocolErrorCode.UNSUPPORTED_CAPABILITY)
    await firstFiber.dispose()

    // Nav probe returning -101 / isLogin=false degrades immediately on connect.
    const navExpiredFetch: BililiveFetchFn = async (input) => {
      const url = String(input)
      if (url.includes('/x/web-interface/nav')) {
        return createJsonResponse({ code: NAV_UNAUTHORIZED_CODE, data: { isLogin: false } })
      }
      return mockFetch(input)
    }
    const NavExpiredServiceClass = createBililiveServiceClass({
      fetchFn: navExpiredFetch,
      socketFactory: () => new WebSocket(hub.url),
      statsFlushIntervalMs: LONG_FLUSH_INTERVAL_MS,
      wsHeartbeatIntervalMs: LONG_HEARTBEAT_MS,
    })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, NavExpiredServiceClass, {
      rooms: [
        {
          id: 'web-nav-expired',
          mode: 'web',
          roomId: TEST_WEB_ROOM_ID,
          webCookie: TEST_WEB_COOKIE,
        },
      ],
    })
    await waitForCondition(
      () => kernel?.root.bililive.getRooms()[0]?.status === BililiveRoomStatus.DEGRADED,
    )
    expect(kernel.root.bililive.getRooms()[0]).toMatchObject({
      status: BililiveRoomStatus.DEGRADED,
      reasonCode: BililiveReasonCode.COOKIE_EXPIRED,
      canSendDanmaku: false,
    })
  })

  it('B1-N1: idempotently migrates legacy non-numeric bililive open_id identities to bililive-open while merging split-brain conflicts and preserving numeric web UIDs', async () => {
    kernel = createKernel({
      rootDir: process.cwd(),
      logDestination: SILENT_LOG_DESTINATION,
    })
    await mountBililiveCoreServices(kernel)
    const db = kernel.root.db

    // 1. Genuine numeric web UID under 'bililive' (MUST NOT be touched)
    const webUser = await kernel.root.identity.resolveOrCreateAccount({
      platform: BILILIVE_PLATFORM,
      platformUid: '12345678',
      displayName: 'NumericWebUser',
    })

    // 2. Legacy non-numeric open_id under 'bililive' with no conflict (migrated in-place)
    const legacyClean = await kernel.root.identity.resolveOrCreateAccount({
      platform: BILILIVE_PLATFORM,
      platformUid: 'open_legacy_clean_01',
      displayName: 'LegacyClean',
    })
    await kernel.root.identity.setUserLevel(legacyClean.id, 50)

    // 3. Split-brain conflict: legacy 'bililive' has higher level=80 + bound onebot identity,
    //    while newer 'bililive-open' has default level=10
    const legacySplit = await kernel.root.identity.resolveOrCreateAccount({
      platform: BILILIVE_PLATFORM,
      platformUid: 'open_split_conflict_02',
      displayName: 'LegacyAdmin',
    })
    await kernel.root.identity.setUserLevel(legacySplit.id, 80)
    await kernel.root.identity.setUserLocale(legacySplit.id, 'ja-JP')
    await kernel.root.identity.linkPlatform({
      userId: legacySplit.id,
      platform: 'onebot',
      platformUid: 'qq-bound-999',
    })

    const openSplit = await kernel.root.identity.resolveOrCreateAccount({
      platform: BILILIVE_OPEN_IDENTITY_PLATFORM,
      platformUid: 'open_split_conflict_02',
      displayName: 'NewOpenUser',
    })
    expect(openSplit.id).not.toBe(legacySplit.id)

    // Dry-run previews 1 in-place migration and 1 conflict merge without mutating DB
    const dryRunReport = await migrateLegacyBililiveOpenIdentities(
      kernel.root.identity,
      1_699_999_999_900,
      { dryRun: true },
    )
    expect(dryRunReport).toEqual({
      dryRun: true,
      migratedCount: 1,
      mergedCount: 1,
      migratedUids: ['open_legacy_clean_01'],
      mergedPairs: [
        {
          fromUserId: legacySplit.id,
          toUserId: openSplit.id,
          platformUid: 'open_split_conflict_02',
        },
      ],
      rebindFailures: [],
    })

    // First run migrates 1 in-place and merges 1 conflict
    const firstReport = await migrateLegacyBililiveOpenIdentities(
      kernel.root.identity,
      1_700_000_000_000,
    )
    expect(firstReport).toEqual({
      dryRun: false,
      migratedCount: 1,
      mergedCount: 1,
      migratedUids: ['open_legacy_clean_01'],
      mergedPairs: [
        {
          fromUserId: legacySplit.id,
          toUserId: openSplit.id,
          platformUid: 'open_split_conflict_02',
        },
      ],
      rebindFailures: [],
    })

    // Second run is strictly a no-op (idempotent)
    const secondReport = await migrateLegacyBililiveOpenIdentities(
      kernel.root.identity,
      1_700_000_000_100,
    )
    expect(secondReport).toEqual({
      dryRun: false,
      migratedCount: 0,
      mergedCount: 0,
      migratedUids: [],
      mergedPairs: [],
      rebindFailures: [],
    })

    // Verify numeric web UID stayed untouched on 'bililive'
    const webRow = await db.kysely
      .selectFrom('identities')
      .selectAll()
      .where('platform', '=', BILILIVE_PLATFORM)
      .where('platform_uid', '=', '12345678')
      .executeTakeFirst()
    expect(webRow?.user_id).toBe(webUser.id)

    // Verify clean legacy open_id moved to 'bililive-open' keeping userId & level=50
    const cleanRow = await db.kysely
      .selectFrom('identities')
      .selectAll()
      .where('platform', '=', BILILIVE_OPEN_IDENTITY_PLATFORM)
      .where('platform_uid', '=', 'open_legacy_clean_01')
      .executeTakeFirst()
    expect(cleanRow?.user_id).toBe(legacyClean.id)

    // Verify split-brain conflict merged higher level (80), locale, and bound onebot card onto openSplit.id
    const mergedUser = await db.kysely
      .selectFrom('users')
      .selectAll()
      .where('id', '=', openSplit.id)
      .executeTakeFirst()
    expect(mergedUser?.level).toBe(80)
    expect(mergedUser?.locale).toBe('ja-JP')

    const reboundOneBot = await db.kysely
      .selectFrom('identities')
      .selectAll()
      .where('platform', '=', 'onebot')
      .where('platform_uid', '=', 'qq-bound-999')
      .executeTakeFirst()
    expect(reboundOneBot?.user_id).toBe(openSplit.id)

    // Orphan legacy user row soft-deleted
    const orphanRow = await db.kysely
      .selectFrom('users')
      .select(['deleted_at'])
      .where('id', '=', legacySplit.id)
      .executeTakeFirst()
    expect(orphanRow?.deleted_at).not.toBeNull()
  })
})
