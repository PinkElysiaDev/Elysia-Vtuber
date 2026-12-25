import { createHmac } from 'node:crypto'
import { type AddressInfo, createServer as createTcpServer } from 'node:net'
import {
  type Context,
  createKernel,
  type Disposable,
  definePlugin,
  ElysiaError,
  type KernelHandle,
  RootChildGroup,
  Service,
} from '@elysia-ai/kernel'
import { type InboundMessageEvent, ProtocolErrorCode } from '@elysia-ai/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  asBililiveDb,
  BILILIVE_OPEN_IDENTITY_PLATFORM,
  BILILIVE_PLATFORM,
  BILILIVE_WEB_IDENTITY_PLATFORM,
  type BililiveCodeExpiredEvent,
  BililiveEventType,
  type BililiveFetchFn,
  type BililiveGiftEvent,
  BililiveOpenErrorCode,
  BililivePluginConfig,
  type BililivePluginConfigInput,
  BililiveReasonCode,
  BililiveRoomStatus,
  BililiveTeardownStep,
  type BililiveWebuiExplorerTableRegistration,
  type BililiveWebuiRpcMethodSpec,
  type BililiveWebuiRpcSeam,
  buildOpenPlatformHeaders,
  classifyOpenPlatformError,
  closeWebSocketSafely,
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

const SHORT_RETRY_DELAY_MS = 100
const SHORT_STATS_FLUSH_MS = 60_000
const OPEN_HEARTBEAT_TEST_MS = 60_000
const FAST_HEARTBEAT_TEST_MS = 40
const WS_HEARTBEAT_TEST_MS = 60_000
const TEST_APP_ID = 170001
const TEST_ROOM_ID = '543210'
const TEST_GAME_ID = 'game-session-xyz'
const TEST_ACCESS_KEY_ID = 'ak-test-001'
const TEST_ACCESS_KEY_SECRET = 'sk-test-secret-001'
const TEST_IDENTITY_CODE = 'IDCODE-VALID-01'
const TEST_WEB_COOKIE = 'SESSDATA=sess_test; bili_jct=csrf_test; DedeUserID=90001'
const TEST_VIEWER_OPEN_ID = 'open_viewer_12345'
const TEST_SELF_OPEN_ID_ALIAS = 'open_self_opaque_999'
const TEST_WEB_VIEWER_UID = '777888'
const TEST_GIFT_COMBO_WINDOW_MS = 5_000
const TEST_SIGN_TIMESTAMP_SEC = 1_700_000_000
const TEST_SIGN_NONCE = 'fixed-nonce'
const TRANSIENT_SERVER_ERROR_CODE = 500
const TEST_SEND_INTERVAL_MS = 500
const TEST_WEB_SHORT_ROOM_ID = '5050'
const TEST_WEB_RESOLVED_ROOM_ID = '998877'
const TEST_GIFT_ID = 31_036
const TEST_GIFT_PRICE_COINS = 100
const WS_NORMAL_CLOSE_CODE = 1_000

describe('Open Platform error codes (7007 / 7008 / 8002) & HMAC-SHA256 signing', () => {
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

  it('computes valid HMAC-SHA256 Open Platform headers and classifies 7007/7008/8002 precisely', () => {
    const body = JSON.stringify({ code: TEST_IDENTITY_CODE, app_id: TEST_APP_ID })
    const headers = buildOpenPlatformHeaders(
      {
        accessKeyId: TEST_ACCESS_KEY_ID,
        accessKeySecret: TEST_ACCESS_KEY_SECRET,
        appId: TEST_APP_ID,
        identityCode: TEST_IDENTITY_CODE,
      },
      body,
      { timestampSec: TEST_SIGN_TIMESTAMP_SEC, nonce: TEST_SIGN_NONCE },
    )
    const canonical = [
      `x-bili-accesskeyid:${headers['x-bili-accesskeyid']}`,
      `x-bili-content-md5:${headers['x-bili-content-md5']}`,
      `x-bili-signature-method:${headers['x-bili-signature-method']}`,
      `x-bili-signature-nonce:${headers['x-bili-signature-nonce']}`,
      `x-bili-signature-version:${headers['x-bili-signature-version']}`,
      `x-bili-timestamp:${headers['x-bili-timestamp']}`,
    ].join('\n')
    const expectedSig = createHmac('sha256', TEST_ACCESS_KEY_SECRET).update(canonical).digest('hex')
    expect(headers.Authorization).toBe(expectedSig)

    expect(classifyOpenPlatformError(BililiveOpenErrorCode.CODE_EXPIRED)).toMatchObject({
      shouldRetry: false,
      isActionRequired: true,
      status: BililiveRoomStatus.ERROR,
      reasonCode: BililiveReasonCode.CODE_EXPIRED,
      shouldEmitCodeExpired: true,
    })
    expect(classifyOpenPlatformError(BililiveOpenErrorCode.DUPLICATE_SESSION)).toMatchObject({
      shouldRetry: false,
      isActionRequired: true,
      status: BililiveRoomStatus.ERROR,
      reasonCode: BililiveReasonCode.DUPLICATE_SESSION,
      shouldEmitCodeExpired: false,
    })
    expect(classifyOpenPlatformError(BililiveOpenErrorCode.PROJECT_FORBIDDEN)).toMatchObject({
      shouldRetry: false,
      isActionRequired: true,
      status: BililiveRoomStatus.ERROR,
      reasonCode: BililiveReasonCode.PROJECT_FORBIDDEN,
      shouldEmitCodeExpired: false,
    })
    expect(classifyOpenPlatformError(TRANSIENT_SERVER_ERROR_CODE)).toMatchObject({
      shouldRetry: true,
      isActionRequired: false,
      status: BililiveRoomStatus.RECONNECTING,
    })
  })

  it('halts retries immediately on 7007 (emitting bililive/code-expired), 7008 (no appStart spam), and 8002', async () => {
    const scenarios: ReadonlyArray<{
      readonly id: string
      readonly code: number
      readonly expectedReason: BililiveReasonCode
      readonly shouldEmitExpired: boolean
    }> = [
      {
        id: 'room-7007',
        code: BililiveOpenErrorCode.CODE_EXPIRED,
        expectedReason: BililiveReasonCode.CODE_EXPIRED,
        shouldEmitExpired: true,
      },
      {
        id: 'room-7008',
        code: BililiveOpenErrorCode.DUPLICATE_SESSION,
        expectedReason: BililiveReasonCode.DUPLICATE_SESSION,
        shouldEmitExpired: false,
      },
      {
        id: 'room-8002',
        code: BililiveOpenErrorCode.PROJECT_FORBIDDEN,
        expectedReason: BililiveReasonCode.PROJECT_FORBIDDEN,
        shouldEmitExpired: false,
      },
    ]

    for (const scenario of scenarios) {
      kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
      await mountBililiveCoreServices(kernel)

      let appStartCalls = 0
      const expiredEvents: BililiveCodeExpiredEvent[] = []
      kernel.root.on(BililiveEventType.CODE_EXPIRED, (event) => expiredEvents.push(event))

      const mockFetch: BililiveFetchFn = async (input) => {
        const url = String(input)
        if (url.endsWith('/v2/app/start')) {
          appStartCalls += 1
          return createJsonResponse({ code: scenario.code, message: `err-${scenario.code}` })
        }
        return createJsonResponse({ code: 0, message: '' })
      }

      const ServiceClass = createBililiveServiceClass({
        fetchFn: mockFetch,
        statsFlushIntervalMs: SHORT_STATS_FLUSH_MS,
      })
      const pluginConfig: BililivePluginConfigInput = {
        reconnect: { baseDelayMs: SHORT_RETRY_DELAY_MS, maxDelayMs: SHORT_RETRY_DELAY_MS },
        rooms: [
          {
            id: scenario.id,
            mode: 'open',
            credentials: {
              accessKeyId: TEST_ACCESS_KEY_ID,
              accessKeySecret: TEST_ACCESS_KEY_SECRET,
              appId: TEST_APP_ID,
              identityCode: TEST_IDENTITY_CODE,
            },
          },
        ],
      }

      await kernel.mountRootChild(RootChildGroup.BUSINESS, ServiceClass, pluginConfig)
      await waitForCondition(
        () => kernel?.root.bililive.getRooms()[0]?.status === BililiveRoomStatus.ERROR,
      )

      const roomState = kernel.root.bililive.getRooms()[0]
      expect(roomState?.status).toBe(BililiveRoomStatus.ERROR)
      expect(roomState?.reasonCode).toBe(scenario.expectedReason)
      expect(roomState?.canSendDanmaku).toBe(false)
      expect(appStartCalls).toBe(1)
      expect(expiredEvents).toHaveLength(scenario.shouldEmitExpired ? 1 : 0)

      // Open mode sendDanmaku MUST throw PROTO_UNSUPPORTED_CAPABILITY.
      let caughtError: unknown
      try {
        await kernel.root.bililive.sendDanmaku(scenario.id, 'test')
      } catch (error) {
        caughtError = error
      }
      expect(ElysiaError.is(caughtError)).toBe(true)
      expect((caughtError as ElysiaError).code).toBe(ProtocolErrorCode.UNSUPPORTED_CAPABILITY)

      await kernel.shutdown()
      kernel = null
    }
  })

  it('runs hybrid + anonymous web rooms E2E with decoupled identity namespaces, hybrid anti-echo, and exact 5-step LIFO teardown calling appEnd', async () => {
    const wsServer = await startMockBililiveWsServer()
    mockWs = wsServer
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await mountBililiveCoreServices(kernel)

    const teardownSteps: BililiveTeardownStep[] = []
    const appEndPayloads: Array<Record<string, unknown>> = []
    const sentWebDanmaku: string[] = []
    const inboundMessages: InboundMessageEvent[] = []
    const emittedGifts: BililiveGiftEvent[] = []

    kernel.root.on('protocol/message', (event) => inboundMessages.push(event))
    kernel.root.on(BililiveEventType.GIFT, (event) => emittedGifts.push(event))

    const mockFetch: BililiveFetchFn = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/v2/app/start')) {
        return createJsonResponse({
          code: 0,
          message: '',
          data: {
            game_info: { game_id: TEST_GAME_ID },
            websocket_info: {
              auth_body: JSON.stringify({ roomid: Number(TEST_ROOM_ID) }),
              wss_link: [wsServer.url],
            },
            anchor_info: {
              room_id: Number(TEST_ROOM_ID),
              uname: 'Anchor',
              open_id: 'open_anchor',
              uid: 100,
            },
          },
        })
      }
      if (url.endsWith('/v2/app/end')) {
        appEndPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return createJsonResponse({ code: 0, message: '' })
      }
      if (url.endsWith('/msg/send')) {
        const params = new URLSearchParams(String(init?.body ?? ''))
        sentWebDanmaku.push(params.get('msg') ?? '')
        return createJsonResponse({ code: 0, msg: '', message: '' })
      }
      if (url.includes('/room/v1/Room/room_init')) {
        return createJsonResponse({
          code: 0,
          data: { room_id: Number(TEST_WEB_RESOLVED_ROOM_ID), uid: 200 },
        })
      }
      if (url.includes('/x/web-interface/nav')) {
        return createJsonResponse({
          code: 0,
          data: {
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
          data: { token: 'web-token', host_list: [{ host: '127.0.0.1', wss_port: 443 }] },
        })
      }
      return createJsonResponse({ code: 0, message: '' })
    }

    const ServiceClass = createBililiveServiceClass({
      fetchFn: mockFetch,
      socketFactory: () => new WebSocket(wsServer.url),
      statsFlushIntervalMs: SHORT_STATS_FLUSH_MS,
      openHeartbeatIntervalMs: OPEN_HEARTBEAT_TEST_MS,
      wsHeartbeatIntervalMs: WS_HEARTBEAT_TEST_MS,
      onTeardownStep: (step) => teardownSteps.push(step),
    })

    const bililiveFiber = await kernel.mountRootChild(RootChildGroup.BUSINESS, ServiceClass, {
      sendIntervalMs: TEST_SEND_INTERVAL_MS,
      rooms: [
        {
          id: 'hybrid-main',
          mode: 'hybrid',
          roomId: TEST_ROOM_ID,
          comboWindowMs: TEST_GIFT_COMBO_WINDOW_MS,
          credentials: {
            accessKeyId: TEST_ACCESS_KEY_ID,
            accessKeySecret: TEST_ACCESS_KEY_SECRET,
            appId: TEST_APP_ID,
            identityCode: TEST_IDENTITY_CODE,
            webCookie: TEST_WEB_COOKIE,
          },
        },
        {
          id: 'web-anon',
          mode: 'web',
          roomId: TEST_WEB_SHORT_ROOM_ID,
        },
      ],
    })

    await waitForCondition(() => {
      const rooms = kernel?.root.bililive.getRooms() ?? []
      const hybrid = rooms.find((room) => room.id === 'hybrid-main')
      const anonWeb = rooms.find((room) => room.id === 'web-anon')
      return (
        hybrid?.status === BililiveRoomStatus.ONLINE &&
        anonWeb?.status === BililiveRoomStatus.DEGRADED
      )
    })

    const webRoom = kernel.root.bililive.getRooms().find((room) => room.id === 'web-anon')
    expect(webRoom?.roomId).toBe(TEST_WEB_RESOLVED_ROOM_ID)
    expect(webRoom?.reasonCode).toBe(BililiveReasonCode.ANONYMOUS_READONLY)
    expect(webRoom?.canSendDanmaku).toBe(false)

    // 1) Hybrid sendDanmaku -> echo returns via open_id (not web uid) -> author.isSelf MUST be true!
    const sendResult = await kernel.root.bililive.sendDanmaku(TEST_ROOM_ID, '你好B站')
    expect(sendResult).toEqual({ ok: true })
    expect(sentWebDanmaku).toEqual(['你好B站'])

    mockWs.sendCommand({
      cmd: 'LIVE_OPEN_PLATFORM_DM',
      data: {
        room_id: Number(TEST_ROOM_ID),
        open_id: TEST_SELF_OPEN_ID_ALIAS,
        uname: 'BotAlias',
        msg: '你好B站',
        msg_id: 'dm-self-1',
        timestamp: Math.floor(Date.now() / 1_000),
      },
    })
    mockWs.sendCommand({
      cmd: 'LIVE_OPEN_PLATFORM_DM',
      data: {
        room_id: Number(TEST_ROOM_ID),
        open_id: TEST_VIEWER_OPEN_ID,
        uname: 'FanAlice',
        msg: '主播好呀',
        msg_id: 'dm-viewer-1',
        timestamp: Math.floor(Date.now() / 1_000),
      },
    })
    // Web mode danmaku with numeric uid -> identity domain 'bililive'
    mockWs.sendCommand({
      cmd: 'DANMU_MSG',
      info: [
        [
          0,
          1,
          25,
          16777215,
          Date.now(),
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
          { extra: '{"id_str":"web-dm-1"}' },
        ],
        'Web弹幕',
        [Number(TEST_WEB_VIEWER_UID), 'WebFan', 0],
        [],
        [],
        [],
        0,
        0,
      ],
    })
    // Queue a combo gift (5s window) so teardown flushes it before stats flush and socket close!
    mockWs.sendCommand({
      cmd: 'LIVE_OPEN_PLATFORM_SEND_GIFT',
      data: {
        room_id: Number(TEST_ROOM_ID),
        open_id: TEST_VIEWER_OPEN_ID,
        uname: 'FanAlice',
        gift_id: TEST_GIFT_ID,
        gift_name: '小花花',
        gift_num: 3,
        price: TEST_GIFT_PRICE_COINS,
        paid: true,
        msg_id: 'gift-pending-teardown',
        combo_info: { combo_id: 'combo-flushed-on-teardown' },
      },
    })

    await waitForCondition(() => inboundMessages.length >= 3)

    const selfEvent = inboundMessages.find((event) => event.message.id === 'dm-self-1')
    const viewerOpenEvent = inboundMessages.find((event) => event.message.id === 'dm-viewer-1')
    const viewerWebEvent = inboundMessages.find((event) => event.message.id === 'web-dm-1')

    expect(selfEvent?.platform).toBe(BILILIVE_PLATFORM)
    expect(selfEvent?.target.platform).toBe(BILILIVE_PLATFORM)
    expect(selfEvent?.author).toMatchObject({
      isSelf: true,
      identityPlatform: BILILIVE_OPEN_IDENTITY_PLATFORM,
    })

    expect(viewerOpenEvent?.platform).toBe(BILILIVE_PLATFORM)
    expect(viewerOpenEvent?.author).toMatchObject({
      isSelf: false,
      identityPlatform: BILILIVE_OPEN_IDENTITY_PLATFORM,
    })

    expect(viewerWebEvent?.platform).toBe(BILILIVE_PLATFORM)
    expect(viewerWebEvent?.author).toMatchObject({
      isSelf: false,
      identityPlatform: BILILIVE_WEB_IDENTITY_PLATFORM,
    })

    // Verify strict identity namespace isolation via ctx.identity (no collision between open_id and uid).
    const openAccount = await kernel.root.identity.resolveAccount(
      BILILIVE_OPEN_IDENTITY_PLATFORM,
      TEST_VIEWER_OPEN_ID,
    )
    const wrongDomainAccount = await kernel.root.identity.resolveAccount(
      BILILIVE_WEB_IDENTITY_PLATFORM,
      TEST_VIEWER_OPEN_ID,
    )
    const webAccount = await kernel.root.identity.resolveAccount(
      BILILIVE_WEB_IDENTITY_PLATFORM,
      TEST_WEB_VIEWER_UID,
    )
    expect(openAccount).not.toBeNull()
    expect(wrongDomainAccount).toBeNull()
    expect(webAccount).not.toBeNull()
    if (openAccount === null) throw new Error('Expected openAccount to be provisioned')

    // Dispose bililive fiber ONLY (DB remains open) -> verify exact 5-step LIFO teardown!
    await bililiveFiber.dispose()

    expect(teardownSteps).toEqual([
      BililiveTeardownStep.STOP_HEARTBEATS,
      BililiveTeardownStep.FLUSH_COMBOS,
      BililiveTeardownStep.FLUSH_STATS,
      BililiveTeardownStep.CALL_APP_END,
      BililiveTeardownStep.CLOSE_SOCKETS,
    ])
    expect(appEndPayloads).toEqual([{ app_id: TEST_APP_ID, game_id: TEST_GAME_ID }])
    expect(emittedGifts).toHaveLength(1)
    expect(emittedGifts[0]).toMatchObject({
      comboId: 'combo-flushed-on-teardown',
      count: 3,
    })

    // Verify buffered viewer_stats were flushed to SQLite during LIFO step 1!
    const flushedViewer = await asBililiveDb(kernel.root.db.kysely)
      .selectFrom('bililive__viewer_stats')
      .selectAll()
      .where('room_id', '=', TEST_ROOM_ID)
      .where('user_id', '=', openAccount.id)
      .executeTakeFirst()
    expect(flushedViewer?.danmaku_count).toBe(1)

    // Bots must be unregistered from ctx.protocol after teardown.
    expect(kernel.root.protocol.getBot(BILILIVE_PLATFORM, 'hybrid-main')).toBeUndefined()
    expect(kernel.root.protocol.getBot(BILILIVE_PLATFORM, 'web-anon')).toBeUndefined()
  })

  it('recovers from transient 5xx on appStart via backoff and stops immediately if app/heartbeat later returns 7007', async () => {
    const wsServer = await startMockBililiveWsServer()
    mockWs = wsServer
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await mountBililiveCoreServices(kernel)

    let appStartAttempts = 0
    const expiredEvents: BililiveCodeExpiredEvent[] = []
    kernel.root.on(BililiveEventType.CODE_EXPIRED, (evt) => expiredEvents.push(evt))

    const mockFetch: BililiveFetchFn = async (input) => {
      const url = String(input)
      if (url.endsWith('/v2/app/start')) {
        appStartAttempts += 1
        if (appStartAttempts === 1) {
          return createJsonResponse({
            code: TRANSIENT_SERVER_ERROR_CODE,
            message: 'temporary upstream error',
          })
        }
        return createJsonResponse({
          code: 0,
          message: '',
          data: {
            game_info: { game_id: TEST_GAME_ID },
            websocket_info: {
              auth_body: JSON.stringify({ roomid: Number(TEST_ROOM_ID) }),
              wss_link: [wsServer.url],
            },
            anchor_info: { room_id: Number(TEST_ROOM_ID), uname: 'Anchor', open_id: 'open_anchor' },
          },
        })
      }
      if (url.endsWith('/v2/app/heartbeat')) {
        return createJsonResponse({ code: BililiveOpenErrorCode.CODE_EXPIRED, message: 'expired' })
      }
      return createJsonResponse({ code: 0, message: '' })
    }

    const ServiceClass = createBililiveServiceClass({
      fetchFn: mockFetch,
      openHeartbeatIntervalMs: FAST_HEARTBEAT_TEST_MS,
      wsHeartbeatIntervalMs: WS_HEARTBEAT_TEST_MS,
      statsFlushIntervalMs: SHORT_STATS_FLUSH_MS,
    })

    await kernel.mountRootChild(RootChildGroup.BUSINESS, ServiceClass, {
      reconnect: { baseDelayMs: SHORT_RETRY_DELAY_MS, maxDelayMs: SHORT_RETRY_DELAY_MS },
      rooms: [
        {
          id: 'open-transient-then-7007',
          mode: 'open',
          credentials: {
            accessKeyId: TEST_ACCESS_KEY_ID,
            accessKeySecret: TEST_ACCESS_KEY_SECRET,
            appId: TEST_APP_ID,
            identityCode: TEST_IDENTITY_CODE,
          },
        },
      ],
    })

    await waitForCondition(() => expiredEvents.length === 1)
    expect(appStartAttempts).toBe(2)
    expect(kernel.root.bililive.getRooms()[0]).toMatchObject({
      status: BililiveRoomStatus.ERROR,
      reasonCode: BililiveReasonCode.CODE_EXPIRED,
    })
  })

  it('registers WebuiService RpcMethodSpec + Explorer tables, hot-rebinds late webui, enforces strict config, and isolates serviceCtx', async () => {
    expect(() => BililivePluginConfig.parse({ rooms: [], unknownKey: true } as unknown)).toThrow()

    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await mountBililiveCoreServices(kernel)

    const registeredSpecs = new Map<string, BililiveWebuiRpcMethodSpec>()
    const registeredTables = new Map<string, BililiveWebuiExplorerTableRegistration>()
    let disposedSpecCount = 0
    let disposedTableCount = 0

    class StrictWebuiRpcStub extends Service implements BililiveWebuiRpcSeam {
      static readonly provide = 'webui' as const
      constructor(ctx: Context) {
        super(ctx, StrictWebuiRpcStub.provide)
      }
      registerRpc<TInput, TOutput>(spec: BililiveWebuiRpcMethodSpec<TInput, TOutput>): Disposable {
        expect(typeof spec).toBe('object')
        expect(spec.namespace).toBe('bililive')
        expect(typeof spec.method).toBe('string')
        expect(typeof spec.summary).toBe('string')
        expect(spec.requiresServices).toEqual(['bililive'])
        expect(typeof spec.input.safeParse).toBe('function')
        expect(typeof spec.output.safeParse).toBe('function')
        const key = `${spec.namespace}/${spec.method}`
        registeredSpecs.set(key, spec as BililiveWebuiRpcMethodSpec)
        return () => {
          registeredSpecs.delete(key)
          disposedSpecCount += 1
        }
      }
      registerExplorerTable(registration: BililiveWebuiExplorerTableRegistration): Disposable {
        registeredTables.set(registration.table, registration)
        return () => {
          registeredTables.delete(registration.table)
          disposedTableCount += 1
        }
      }
    }

    // Mount BililiveService BEFORE webui to verify internal/service late-mount hot-rebind!
    const ServiceClass = createBililiveServiceClass({ shouldAutoStartRooms: false })
    const bililiveFiber = await kernel.mountRootChild(RootChildGroup.BUSINESS, ServiceClass, {
      rooms: [],
    })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StrictWebuiRpcStub)

    expect([...registeredTables.keys()].sort()).toEqual([
      'bililive__event_log',
      'bililive__sessions',
      'bililive__viewer_stats',
    ])

    const getRoomsSpec = registeredSpecs.get('bililive/getRooms')
    const sendSpec = registeredSpecs.get('bililive/sendDanmaku')
    expect(getRoomsSpec?.access).toBe('observer')
    expect(sendSpec?.access).toBe('owner')
    if (getRoomsSpec === undefined || sendSpec === undefined) {
      throw new Error('Expected both bililive RPC specs to be registered')
    }

    const roomsInput = getRoomsSpec.input.parse(undefined)
    const roomsOutput = await getRoomsSpec.handler(roomsInput)
    expect(getRoomsSpec.output.parse(roomsOutput)).toEqual({ items: [] })

    const sendInput = sendSpec.input.parse({ roomId: TEST_ROOM_ID, text: 'ping' })
    const sendOutput = await sendSpec.handler(sendInput)
    expect(sendSpec.output.parse(sendOutput)).toEqual({ ok: false, error: 'not-connected' })

    // Downstream plugin WITHOUT `db` in inject can call ctx.bililive session methods safely.
    let createdSessionId = ''
    let activeBeforeEnd: string | null = null
    let activeAfterEnd: string | null = 'sentinel'
    const downstreamPlugin = definePlugin({
      name: 'downstream-no-db',
      inject: ['bililive'] as const,
      async apply(ctx) {
        createdSessionId = await ctx.bililive.startManualSession(TEST_ROOM_ID, 'Manual Live')
        activeBeforeEnd = (await ctx.bililive.getActiveSession(TEST_ROOM_ID))?.id ?? null
        await ctx.bililive.endManualSession(TEST_ROOM_ID)
        activeAfterEnd = (await ctx.bililive.getActiveSession(TEST_ROOM_ID))?.id ?? null
      },
    })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, downstreamPlugin)
    expect(createdSessionId.length).toBeGreaterThan(0)
    expect(activeBeforeEnd).toBe(createdSessionId)
    expect(activeAfterEnd).toBeNull()

    await bililiveFiber.dispose()
    expect(disposedSpecCount).toBe(2)
    expect(disposedTableCount).toBe(3)

    // Verify closeWebSocketSafely handles CONNECTING sockets with zero unhandled error events.
    const hangingServer = createTcpServer()
    await new Promise<void>((resolve) => hangingServer.listen(0, '127.0.0.1', resolve))
    const hangingPort = (hangingServer.address() as AddressInfo).port
    const connectingSocket = new WebSocket(`ws://127.0.0.1:${hangingPort}`)
    expect(connectingSocket.readyState).toBe(WebSocket.CONNECTING)
    closeWebSocketSafely(connectingSocket, WS_NORMAL_CLOSE_CODE, 'teardown during connecting')
    await waitForCondition(() => connectingSocket.readyState === WebSocket.CLOSED)
    await new Promise<void>((resolve) => hangingServer.close(() => resolve()))
  })
})
