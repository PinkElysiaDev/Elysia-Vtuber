import { createKernel, ElysiaError, type KernelHandle, RootChildGroup } from '@elysia-ai/kernel'
import {
  type ChannelTarget,
  LoginStatus,
  ProtocolErrorCode,
  ProtocolService,
} from '@elysia-ai/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  BILILIVE_BOT_CAPABILITIES,
  BILILIVE_PLATFORM,
  BililiveBot,
  BililiveEchoGuard,
  BililiveMode,
  BililivePluginConfig,
  DEFAULT_ECHO_WINDOW_MS,
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  EchoMatchLayer,
  extractWebSessionCredentials,
  HybridCredentialsSchema,
  normalizeDanmakuText,
  OpenCredentialsSchema,
  splitDanmakuChunks,
  WebCredentialsSchema,
} from '../src/index.ts'

const SILENT_LOG_DESTINATION = { write: (): void => {} }
const ROOM_A = '10001'
const ROOM_B = '20002'
const SELF_WEB_UID = '8848001'
const SELF_OPEN_ID = 'open-self-001'
const VIEWER_OPEN_ID = 'open-viewer-002'
const EXPECTED_MAX_TEXT_LENGTH = 30
const EXPECTED_SAFE_CHUNK_LENGTH = 20
const EXPECTED_RATE_PER_SEC = 0.8
const SHORT_SEND_INTERVAL_MS = 10
const HTTP_STATUS_NOT_IMPLEMENTED = 501
const HTTP_STATUS_TOO_MANY_REQUESTS = 429
const RATE_LIMIT_RETRY_MS = 5_000
const INITIAL_CLOCK_MS = 1_735_000_000_000
const HALF_WINDOW_MS = 4_000
const PAST_WINDOW_MS = DEFAULT_ECHO_WINDOW_MS + 1

describe('BililiveEchoGuard three-layer anti-echo detection', () => {
  it('matches Layer 1 (uid) across number/string types and Layer 2 (open_id) strictly', () => {
    const clockMs = INITIAL_CLOCK_MS
    const guard = new BililiveEchoGuard({ now: () => clockMs })
    guard.setSelfUid(Number(SELF_WEB_UID))
    guard.setSelfOpenId(SELF_OPEN_ID)

    guard.recordOutbound(ROOM_A, '你好主播')
    const byUid = guard.evaluateInbound({
      roomId: ROOM_A,
      text: '你好主播',
      senderUid: SELF_WEB_UID,
    })
    expect(byUid).toEqual({ isSelf: true, matchedBy: EchoMatchLayer.UID })
    // Outbound window entry must have been consumed so another viewer is not misclassified.
    expect(guard.trackedCount).toBe(0)

    const viewerAfterUid = guard.evaluateInbound({
      roomId: ROOM_A,
      text: '你好主播',
      senderUid: '999999',
    })
    expect(viewerAfterUid).toEqual({ isSelf: false, matchedBy: EchoMatchLayer.NONE })

    const byOpenId = guard.evaluateInbound({
      roomId: ROOM_A,
      text: 'open id echo',
      senderOpenId: SELF_OPEN_ID,
    })
    expect(byOpenId).toEqual({ isSelf: true, matchedBy: EchoMatchLayer.OPEN_ID })
  })

  it('catches hybrid-mode echoes via Layer 3 (8s normalized fingerprint window) with 1-for-1 FIFO consumption', () => {
    let clockMs = INITIAL_CLOCK_MS
    const guard = new BililiveEchoGuard({
      windowMs: DEFAULT_ECHO_WINDOW_MS,
      now: () => clockMs,
    })
    // In hybrid mode, outbound knows Web uid, while inbound only carries open_id.
    guard.setSelfUid(SELF_WEB_UID)

    expect(normalizeDanmakuText('  Ｈｅｌｌｏ\u200B   World！ ')).toBe('hello world!')

    guard.recordOutbound(ROOM_A, '  欢迎光临！  ')
    clockMs += HALF_WINDOW_MS

    // Cross-room check must NOT match room B.
    const wrongRoom = guard.evaluateInbound({
      roomId: ROOM_B,
      text: '欢迎光临!',
      senderOpenId: VIEWER_OPEN_ID,
    })
    expect(wrongRoom).toEqual({ isSelf: false, matchedBy: EchoMatchLayer.NONE })

    // Inbound hybrid open_id with NFKC punctuation normalization matches Layer 3.
    const hybridEcho = guard.evaluateInbound({
      roomId: ROOM_A,
      text: '欢迎光临!',
      senderOpenId: 'open-unknown-self-alias',
    })
    expect(hybridEcho).toEqual({ isSelf: true, matchedBy: EchoMatchLayer.OUTBOUND_WINDOW })

    // A genuine viewer repeating the same phrase right afterward is NOT falsely treated as self.
    const realViewerRepeat = guard.evaluateInbound({
      roomId: ROOM_A,
      text: '欢迎光临!',
      senderOpenId: VIEWER_OPEN_ID,
    })
    expect(realViewerRepeat).toEqual({ isSelf: false, matchedBy: EchoMatchLayer.NONE })

    // Fingerprint expires strictly after windowMs (8s).
    guard.recordOutbound(ROOM_A, '晚安')
    clockMs += PAST_WINDOW_MS
    const expiredCheck = guard.evaluateInbound({
      roomId: ROOM_A,
      text: '晚安',
      senderOpenId: 'open-late',
    })
    expect(expiredCheck).toEqual({ isSelf: false, matchedBy: EchoMatchLayer.NONE })
  })
})

describe('BililivePluginConfig discriminated union, Zod v4 prefault, and secret metadata', () => {
  it('validates open/hybrid/web modes, applies nested prefault defaults, and marks all credentials secret', () => {
    const emptyParsed = BililivePluginConfig.parse({})
    expect(emptyParsed.rooms).toEqual([])
    expect(emptyParsed.reconnect).toEqual({
      baseDelayMs: DEFAULT_RECONNECT_BASE_MS,
      maxDelayMs: DEFAULT_RECONNECT_MAX_MS,
    })

    const multiModeParsed = BililivePluginConfig.parse({
      rooms: [
        {
          id: 'r-open',
          mode: 'open',
          credentials: {
            accessKeyId: 'ak-1',
            accessKeySecret: 'sk-1',
            appId: 1001,
            identityCode: 'code-1',
          },
        },
        {
          id: 'r-hybrid',
          mode: 'hybrid',
          roomId: '10001',
          credentials: {
            accessKeyId: 'ak-2',
            accessKeySecret: 'sk-2',
            appId: 1002,
            identityCode: 'code-2',
            webCookie: 'SESSDATA=abc; bili_jct=csrf1; DedeUserID=8848001',
          },
        },
        {
          id: 'r-web',
          mode: 'web',
          roomId: '20002',
        },
      ],
    })
    expect(multiModeParsed.rooms).toHaveLength(3)

    // Missing hybrid webCookie must fail discriminated-union validation.
    const invalidHybrid = BililivePluginConfig.safeParse({
      rooms: [
        {
          id: 'bad-hybrid',
          mode: 'hybrid',
          roomId: '10001',
          credentials: {
            accessKeyId: 'ak',
            accessKeySecret: 'sk',
            appId: 1,
            identityCode: 'code',
          },
        },
      ],
    })
    expect(invalidHybrid.success).toBe(false)

    // Verify every credential field carries Zod v4 `.meta({ secret: true })`.
    expect(OpenCredentialsSchema.shape.accessKeyId.meta()).toMatchObject({ secret: true })
    expect(OpenCredentialsSchema.shape.accessKeySecret.meta()).toMatchObject({ secret: true })
    expect(OpenCredentialsSchema.shape.identityCode.meta()).toMatchObject({ secret: true })
    expect(WebCredentialsSchema.shape.webCookie.meta()).toMatchObject({ secret: true })
    expect(HybridCredentialsSchema.shape.accessKeyId.meta()).toMatchObject({ secret: true })
    expect(HybridCredentialsSchema.shape.accessKeySecret.meta()).toMatchObject({ secret: true })
    expect(HybridCredentialsSchema.shape.identityCode.meta()).toMatchObject({ secret: true })
    expect(HybridCredentialsSchema.shape.webCookie.meta()).toMatchObject({ secret: true })
    const jsonSchema = z.toJSONSchema(BililivePluginConfig)
    expect(jsonSchema).toMatchObject({ type: 'object' })
    expect(
      extractWebSessionCredentials('SESSDATA=s1; bili_jct=c1; DedeUserID=8848001'),
    ).toMatchObject({
      sessdata: 's1',
      csrf: 'c1',
      uid: SELF_WEB_UID,
    })
    expect(extractWebSessionCredentials('only_other=1')).toBeNull()
  })
})

describe('BililiveBot capabilities, read-only enforcement, chunking, and rate-limit errors', () => {
  let kernel: KernelHandle | null = null

  afterEach(async () => {
    if (kernel !== null) {
      await kernel.shutdown()
      kernel = null
    }
  })

  it('advertises exact BILILIVE_BOT_CAPABILITIES, rejects sends in open mode, chunks safely, and surfaces PROTO_RATE_LIMITED', async () => {
    expect(BILILIVE_BOT_CAPABILITIES).toEqual({
      streamingEdit: false,
      minEditIntervalMs: null,
      nativeQuote: false,
      nativeThread: false,
      nativeButtons: false,
      nativeMarkdown: false,
      maxTextLength: EXPECTED_MAX_TEXT_LENGTH,
      safeChunkLength: EXPECTED_SAFE_CHUNK_LENGTH,
      recommendedRatePerSec: EXPECTED_RATE_PER_SEC,
    })

    // Emoji-safe codepoint chunking (never breaks surrogate pairs).
    const emojiChunks = splitDanmakuChunks('😀'.repeat(25), EXPECTED_SAFE_CHUNK_LENGTH)
    expect(emojiChunks).toHaveLength(2)
    expect(Array.from(emojiChunks[0] ?? '')).toHaveLength(EXPECTED_SAFE_CHUNK_LENGTH)
    expect(Array.from(emojiChunks[1] ?? '')).toHaveLength(5)

    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)

    const openBot = new BililiveBot(kernel.root, {
      botId: 'open-room',
      roomId: ROOM_A,
      mode: BililiveMode.OPEN,
      echoGuard: new BililiveEchoGuard(),
      sender: null,
    })
    openBot.setStatus(LoginStatus.ONLINE)
    kernel.root.protocol.registerBot(openBot)

    const openTarget: ChannelTarget = {
      platform: BILILIVE_PLATFORM,
      botId: 'open-room',
      channelId: ROOM_A,
      guildId: ROOM_A,
      isDirect: false,
    }
    let openSendError: unknown
    try {
      await kernel.root.protocol.send(openTarget, 'hello open mode')
    } catch (error) {
      openSendError = error
    }
    expect(ElysiaError.is(openSendError)).toBe(true)
    expect((openSendError as ElysiaError).code).toBe(ProtocolErrorCode.UNSUPPORTED_CAPABILITY)
    expect((openSendError as ElysiaError).httpStatus).toBe(HTTP_STATUS_NOT_IMPLEMENTED)

    // Hybrid bot records echo BEFORE network send and maps upstream rate limit to PROTO_RATE_LIMITED.
    const guard = new BililiveEchoGuard()
    const sentChunks: string[] = []
    let shouldRateLimit = false
    const hybridBot = new BililiveBot(kernel.root, {
      botId: 'hybrid-room',
      roomId: ROOM_A,
      mode: BililiveMode.HYBRID,
      echoGuard: guard,
      sendIntervalMs: SHORT_SEND_INTERVAL_MS,
      sender: {
        async sendChunk(_roomId, text) {
          // Verify echo fingerprint is already recorded BEFORE send completes.
          expect(guard.trackedCount).toBeGreaterThan(0)
          if (shouldRateLimit) {
            return {
              ok: false,
              error: '弹幕发送过快',
              isRateLimited: true,
              retryAfterMs: RATE_LIMIT_RETRY_MS,
            }
          }
          sentChunks.push(text)
          return { ok: true }
        },
      },
    })
    hybridBot.setStatus(LoginStatus.ONLINE)
    kernel.root.protocol.registerBot(hybridBot)

    const hybridTarget: ChannelTarget = {
      platform: BILILIVE_PLATFORM,
      botId: 'hybrid-room',
      channelId: ROOM_A,
      guildId: ROOM_A,
      isDirect: false,
    }
    const result = await kernel.root.protocol.send(
      hybridTarget,
      '一二三四五六七八九十一二三四五六七八九十额外文字',
    )
    expect(result.cancelled).toBe(false)
    expect(result.chunksSent).toBe(2)
    expect(sentChunks).toEqual(['一二三四五六七八九十一二三四五六七八九十', '额外文字'])

    shouldRateLimit = true
    let rateError: unknown
    try {
      await hybridBot.dispatchDanmakuChunk(ROOM_A, '触发限流')
    } catch (error) {
      rateError = error
    }
    expect(ElysiaError.is(rateError)).toBe(true)
    expect((rateError as ElysiaError).code).toBe(ProtocolErrorCode.RATE_LIMITED)
    expect((rateError as ElysiaError).httpStatus).toBe(HTTP_STATUS_TOO_MANY_REQUESTS)
    expect((rateError as ElysiaError).details?.retryAfterMs).toBe(RATE_LIMIT_RETRY_MS)
  })
})
