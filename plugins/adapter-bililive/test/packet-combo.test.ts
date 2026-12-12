import { brotliCompressSync, deflateSync } from 'node:zlib'
import { ElysiaError } from '@elysia-ai/kernel'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BILILIVE_PACKET_HEADER_LENGTH,
  type BililiveGiftEvent,
  BililivePacketErrorCode,
  BililivePacketOp,
  BililiveProtover,
  decodePackets,
  encodeAuthPacket,
  encodeHeartbeatPacket,
  encodePacket,
  GiftComboTracker,
  type LiveViewerSnapshot,
  normalizeCoinToFen,
  normalizeRmbToFen,
  normalizeTimestampMs,
  parseOpenPlatformCommand,
  parseWebCommand,
  trackGiftCombo,
} from '../src/index.ts'

const POPULARITY_VALUE = 12_345
const BOMB_RAW_BYTES = 256 * 1024
const TIGHT_DECOMPRESS_LIMIT_BYTES = 4 * 1024
const TIGHT_PACKET_LIMIT_BYTES = 64
const TIGHT_SUB_PACKET_LIMIT = 3
const SUB_PACKET_FLOOD_COUNT = 5
const UNSUPPORTED_PROTOVER = 99
const TRUNCATED_HEADER_BYTES = 10
const INVALID_SMALL_HEADER_LEN = 8
const COMBO_WINDOW_MS = 1_500
const RAPID_GIFT_BURST_COUNT = 15
const RAPID_GIFT_STEP_MS = 60
const GIFT_UNIT_PRICE_FEN = 10
const MAX_HOLD_TEST_MS = 3_000
const HOLD_STEP_MS = 1_000
const SECONDS_TIMESTAMP = 1_735_000_000
const MILLIS_TIMESTAMP = 1_735_000_000_123
const FALLBACK_TIMESTAMP_MS = 1_735_000_999_000
const OPEN_GIFT_UNIT_COINS = 100
const OPEN_GIFT_COUNT = 5
const EXPECTED_OPEN_GIFT_FEN = 50
const OPEN_SC_RMB = 30
const EXPECTED_OPEN_SC_FEN = 3_000
const OPEN_GUARD_COINS = 198_000
const EXPECTED_OPEN_GUARD_FEN = 19_800
const WEB_GOLD_GIFT_COINS = 1_000
const EXPECTED_WEB_GOLD_FEN = 100
const WEB_SILVER_GIFT_COINS = 5_000
const WEB_SC_RMB = 50
const EXPECTED_WEB_SC_FEN = 5_000
const OVERFLOW_TEST_VALUE = 1e308
const WEB_GUARD_MONTHS = 2
const EXPECTED_WEB_GUARD_FEN = 39_600

function createSampleViewer(userId: string, viewerNo = 1): LiveViewerSnapshot {
  return Object.freeze({
    userId,
    viewerNo,
    name: `viewer-${userId}`,
    guardLevel: 0,
    isAdmin: false,
    isAnchor: false,
  })
}

function createSampleGift(overrides: Partial<BililiveGiftEvent> = {}): BililiveGiftEvent {
  return Object.freeze({
    eventId: 'evt-1',
    roomId: '10001',
    sessionId: 'sess-1',
    timestamp: MILLIS_TIMESTAMP,
    viewer: createSampleViewer('user-1'),
    giftId: 31036,
    giftName: '小花花',
    count: 1,
    paid: true,
    priceFen: GIFT_UNIT_PRICE_FEN,
    comboId: 'combo-alpha',
    ...overrides,
  })
}

function buildRawHeaderFrame(
  packetLength: number,
  headerLength: number,
  protover: number,
  op: number,
  body: Buffer,
): Buffer {
  const header = Buffer.alloc(BILILIVE_PACKET_HEADER_LENGTH)
  header.writeUInt32BE(packetLength, 0)
  header.writeUInt16BE(headerLength, 4)
  header.writeUInt16BE(protover, 6)
  header.writeUInt32BE(op, 8)
  header.writeUInt32BE(1, 12)
  return Buffer.concat([header, body])
}

function expectPacketError(action: () => unknown, expectedCode: BililivePacketErrorCode): void {
  let caught: unknown
  try {
    action()
  } catch (error) {
    caught = error
  }
  expect(ElysiaError.is(caught)).toBe(true)
  expect((caught as ElysiaError).code).toBe(expectedCode)
}

describe('Bilibili Live binary packet codec & decompression bomb defense', () => {
  it('encodes and decodes protover 0 JSON, protover 1 auth/heartbeat, protover 2 zlib, and protover 3 brotli multi-packets', () => {
    const authFrame = encodeAuthPacket({ roomid: 10001 })
    expect(authFrame.readUInt32BE(8)).toBe(BililivePacketOp.AUTH)

    const heartbeatFrame = encodeHeartbeatPacket()
    expect(heartbeatFrame.readUInt32BE(8)).toBe(BililivePacketOp.HEARTBEAT)

    const popularityBody = Buffer.alloc(4)
    popularityBody.writeUInt32BE(POPULARITY_VALUE, 0)
    const heartbeatReplyFrame = encodePacket({
      op: BililivePacketOp.HEARTBEAT_REPLY,
      protover: BililiveProtover.HEARTBEAT_OR_AUTH,
      body: popularityBody,
    })
    const authReplyFrame = encodePacket({
      op: BililivePacketOp.AUTH_REPLY,
      protover: BililiveProtover.HEARTBEAT_OR_AUTH,
      body: { code: 0 },
    })
    const plainMsgFrame = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.PLAIN_JSON,
      body: { cmd: 'LIVE', roomid: 10001 },
    })

    const combinedPlain = Buffer.concat([heartbeatReplyFrame, authReplyFrame, plainMsgFrame])
    const decodedPlain = decodePackets(combinedPlain)
    expect(decodedPlain).toHaveLength(3)
    expect(decodedPlain[0]).toMatchObject({
      op: BililivePacketOp.HEARTBEAT_REPLY,
      popularity: POPULARITY_VALUE,
    })
    expect(decodedPlain[1]).toMatchObject({
      op: BililivePacketOp.AUTH_REPLY,
      payload: { code: 0 },
    })
    expect(decodedPlain[2]).toMatchObject({
      op: BililivePacketOp.MESSAGE,
      payload: { cmd: 'LIVE', roomid: 10001 },
    })

    const subPacketA = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.PLAIN_JSON,
      body: { cmd: 'DM_A', seq: 1 },
    })
    const subPacketB = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.PLAIN_JSON,
      body: { cmd: 'DM_B', seq: 2 },
    })
    const subPacketC = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.PLAIN_JSON,
      body: { cmd: 'DM_C', seq: 3 },
    })

    const zlibFrame = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.ZLIB,
      body: Buffer.concat([subPacketA, subPacketB]),
    })
    const decodedZlib = decodePackets(zlibFrame)
    expect(
      decodedZlib.map((pkt) => (pkt.op === BililivePacketOp.MESSAGE ? pkt.payload.cmd : '')),
    ).toEqual(['DM_A', 'DM_B'])

    const brotliFrame = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.BROTLI,
      body: Buffer.concat([subPacketA, subPacketB, subPacketC]),
    })
    const decodedBrotli = decodePackets(brotliFrame)
    expect(
      decodedBrotli.map((pkt) => (pkt.op === BililivePacketOp.MESSAGE ? pkt.payload.cmd : '')),
    ).toEqual(['DM_A', 'DM_B', 'DM_C'])
  })

  it('blocks zlib and brotli decompression bombs, nesting bombs, and sub-packet floods', () => {
    const zeroBombPayload = Buffer.alloc(BOMB_RAW_BYTES, 0)

    const zlibBombBody = deflateSync(zeroBombPayload)
    const zlibBombFrame = buildRawHeaderFrame(
      BILILIVE_PACKET_HEADER_LENGTH + zlibBombBody.byteLength,
      BILILIVE_PACKET_HEADER_LENGTH,
      BililiveProtover.ZLIB,
      BililivePacketOp.MESSAGE,
      zlibBombBody,
    )
    expectPacketError(
      () => decodePackets(zlibBombFrame, { maxDecompressedBytes: TIGHT_DECOMPRESS_LIMIT_BYTES }),
      BililivePacketErrorCode.DECOMPRESS_LIMIT,
    )

    const brotliBombBody = brotliCompressSync(zeroBombPayload)
    const brotliBombFrame = buildRawHeaderFrame(
      BILILIVE_PACKET_HEADER_LENGTH + brotliBombBody.byteLength,
      BILILIVE_PACKET_HEADER_LENGTH,
      BililiveProtover.BROTLI,
      BililivePacketOp.MESSAGE,
      brotliBombBody,
    )
    expectPacketError(
      () => decodePackets(brotliBombFrame, { maxDecompressedBytes: TIGHT_DECOMPRESS_LIMIT_BYTES }),
      BililivePacketErrorCode.DECOMPRESS_LIMIT,
    )

    // Multi-chunk cumulative decompression budget defense (each chunk individually fits, combined exceeds ceiling).
    const chunkPayload = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.PLAIN_JSON,
      body: { cmd: 'CHUNK', data: 'a'.repeat(3_000) },
    })
    const compressedChunkA = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.ZLIB,
      body: chunkPayload,
    })
    const compressedChunkB = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.ZLIB,
      body: chunkPayload,
    })
    expectPacketError(
      () =>
        decodePackets(Buffer.concat([compressedChunkA, compressedChunkB]), {
          maxDecompressedBytes: TIGHT_DECOMPRESS_LIMIT_BYTES,
        }),
      BililivePacketErrorCode.DECOMPRESS_LIMIT,
    )

    // Triple-nested compression exceeding maxNestingDepth=2
    const inner = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.PLAIN_JSON,
      body: { cmd: 'DEEP' },
    })
    const level1 = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.ZLIB,
      body: inner,
    })
    const level2 = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.BROTLI,
      body: level1,
    })
    const level3 = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.ZLIB,
      body: level2,
    })
    expectPacketError(() => decodePackets(level3), BililivePacketErrorCode.NESTING_LIMIT)

    // Sub-packet count flood exceeding maxSubPackets
    const floodChunks: Buffer[] = []
    for (let i = 0; i < SUB_PACKET_FLOOD_COUNT; i += 1) {
      floodChunks.push(
        encodePacket({
          op: BililivePacketOp.MESSAGE,
          protover: BililiveProtover.PLAIN_JSON,
          body: { cmd: 'FLOOD', i },
        }),
      )
    }
    const floodFrame = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.ZLIB,
      body: Buffer.concat(floodChunks),
    })
    expectPacketError(
      () => decodePackets(floodFrame, { maxSubPackets: TIGHT_SUB_PACKET_LIMIT }),
      BililivePacketErrorCode.DECOMPRESS_LIMIT,
    )
  })

  it('rejects malformed header lengths, truncated frames, oversized packets, corrupt streams, and unknown protover', () => {
    expectPacketError(
      () => decodePackets(Buffer.alloc(TRUNCATED_HEADER_BYTES)),
      BililivePacketErrorCode.MALFORMED_PACKET,
    )

    const smallHeaderFrame = buildRawHeaderFrame(
      BILILIVE_PACKET_HEADER_LENGTH,
      INVALID_SMALL_HEADER_LEN,
      BililiveProtover.PLAIN_JSON,
      BililivePacketOp.MESSAGE,
      Buffer.alloc(0),
    )
    expectPacketError(
      () => decodePackets(smallHeaderFrame),
      BililivePacketErrorCode.MALFORMED_PACKET,
    )

    const overClaimedLengthFrame = buildRawHeaderFrame(
      BILILIVE_PACKET_HEADER_LENGTH + 100,
      BILILIVE_PACKET_HEADER_LENGTH,
      BililiveProtover.PLAIN_JSON,
      BililivePacketOp.MESSAGE,
      Buffer.from('{}'),
    )
    expectPacketError(
      () => decodePackets(overClaimedLengthFrame),
      BililivePacketErrorCode.MALFORMED_PACKET,
    )

    const oversizedPlain = encodePacket({
      op: BililivePacketOp.MESSAGE,
      protover: BililiveProtover.PLAIN_JSON,
      body: { cmd: 'BIG', padding: 'x'.repeat(TIGHT_PACKET_LIMIT_BYTES) },
    })
    expectPacketError(
      () => decodePackets(oversizedPlain, { maxPacketBytes: TIGHT_PACKET_LIMIT_BYTES }),
      BililivePacketErrorCode.DECOMPRESS_LIMIT,
    )

    const corruptZlib = buildRawHeaderFrame(
      BILILIVE_PACKET_HEADER_LENGTH + 4,
      BILILIVE_PACKET_HEADER_LENGTH,
      BililiveProtover.ZLIB,
      BililivePacketOp.MESSAGE,
      Buffer.from([0xde, 0xad, 0xbe, 0xef]),
    )
    expectPacketError(() => decodePackets(corruptZlib), BililivePacketErrorCode.MALFORMED_PACKET)

    const unknownProtover = buildRawHeaderFrame(
      BILILIVE_PACKET_HEADER_LENGTH + 2,
      BILILIVE_PACKET_HEADER_LENGTH,
      UNSUPPORTED_PROTOVER,
      BililivePacketOp.MESSAGE,
      Buffer.from('{}'),
    )
    expectPacketError(
      () => decodePackets(unknownProtover),
      BililivePacketErrorCode.UNSUPPORTED_PROTOVER,
    )
  })
})

describe('Protocol normalization (integer priceFen & timestamp defense)', () => {
  it('normalizes Open Platform and Web prices to integer Fen and marks free gifts as paid=false, priceFen=0', () => {
    expect(normalizeCoinToFen(OPEN_GIFT_UNIT_COINS * OPEN_GIFT_COUNT, true)).toBe(
      EXPECTED_OPEN_GIFT_FEN,
    )
    expect(normalizeCoinToFen(OPEN_GIFT_UNIT_COINS, false)).toBe(0)
    expect(normalizeCoinToFen(OVERFLOW_TEST_VALUE, true)).toBe(Number.MAX_SAFE_INTEGER)
    expect(Number.isSafeInteger(normalizeCoinToFen(OVERFLOW_TEST_VALUE, true))).toBe(true)
    expect(normalizeRmbToFen(OPEN_SC_RMB)).toBe(EXPECTED_OPEN_SC_FEN)
    expect(normalizeRmbToFen(OVERFLOW_TEST_VALUE)).toBe(Number.MAX_SAFE_INTEGER)
    expect(Number.isSafeInteger(normalizeRmbToFen(OVERFLOW_TEST_VALUE))).toBe(true)
    expect(normalizeTimestampMs(SECONDS_TIMESTAMP, FALLBACK_TIMESTAMP_MS)).toBe(
      SECONDS_TIMESTAMP * 1_000,
    )
    expect(normalizeTimestampMs(MILLIS_TIMESTAMP, FALLBACK_TIMESTAMP_MS)).toBe(MILLIS_TIMESTAMP)
    expect(normalizeTimestampMs(0, FALLBACK_TIMESTAMP_MS)).toBe(FALLBACK_TIMESTAMP_MS)

    const openPaidGift = parseOpenPlatformCommand(
      {
        cmd: 'LIVE_OPEN_PLATFORM_SEND_GIFT',
        data: {
          room_id: 10001,
          open_id: 'open-u1',
          uname: 'Alice',
          gift_id: 31036,
          gift_name: '小花花',
          gift_num: OPEN_GIFT_COUNT,
          price: OPEN_GIFT_UNIT_COINS,
          paid: true,
          msg_id: 'open-gift-1',
          timestamp: SECONDS_TIMESTAMP,
          combo_info: { combo_id: 'combo-open-1' },
        },
      },
      '10001',
    )
    expect(openPaidGift).toMatchObject({
      kind: 'gift',
      paid: true,
      priceFen: EXPECTED_OPEN_GIFT_FEN,
      count: OPEN_GIFT_COUNT,
      comboId: 'combo-open-1',
      timestamp: SECONDS_TIMESTAMP * 1_000,
    })

    const openFreeGift = parseOpenPlatformCommand(
      {
        cmd: 'LIVE_OPEN_PLATFORM_SEND_GIFT',
        data: {
          room_id: 10001,
          open_id: 'open-u2',
          uname: 'Bob',
          gift_id: 1,
          gift_name: '辣条',
          gift_num: 10,
          price: 100,
          paid: false,
          msg_id: 'open-gift-free',
        },
      },
      '10001',
    )
    expect(openFreeGift).toMatchObject({ kind: 'gift', paid: false, priceFen: 0 })

    const openSc = parseOpenPlatformCommand(
      {
        cmd: 'LIVE_OPEN_PLATFORM_SUPER_CHAT',
        data: {
          room_id: 10001,
          open_id: 'open-u1',
          uname: 'Alice',
          message_id: 99,
          message: '加油！',
          rmb: OPEN_SC_RMB,
          start_time: 100,
          end_time: 160,
        },
      },
      '10001',
    )
    expect(openSc).toMatchObject({
      kind: 'superchat',
      priceFen: EXPECTED_OPEN_SC_FEN,
      durationSec: 60,
    })

    const openGuard = parseOpenPlatformCommand(
      {
        cmd: 'LIVE_OPEN_PLATFORM_GUARD',
        data: {
          room_id: 10001,
          guard_level: 3,
          guard_num: 1,
          guard_unit: '月',
          price: OPEN_GUARD_COINS,
          user_info: { open_id: 'open-u1', uname: 'Alice' },
        },
      },
      '10001',
    )
    expect(openGuard).toMatchObject({
      kind: 'guard',
      guardLevel: 3,
      priceFen: EXPECTED_OPEN_GUARD_FEN,
    })

    const webGoldGift = parseWebCommand(
      {
        cmd: 'SEND_GIFT',
        data: {
          uid: 42,
          uname: 'Carol',
          giftId: 31036,
          giftName: '小花花',
          num: 1,
          coin_type: 'gold',
          total_coin: WEB_GOLD_GIFT_COINS,
          batch_combo_id: 'web-combo-1',
        },
      },
      '10001',
    )
    expect(webGoldGift).toMatchObject({
      kind: 'gift',
      paid: true,
      priceFen: EXPECTED_WEB_GOLD_FEN,
      comboId: 'web-combo-1',
    })

    const webSilverGift = parseWebCommand(
      {
        cmd: 'SEND_GIFT',
        data: {
          uid: 42,
          uname: 'Carol',
          giftId: 1,
          giftName: '辣条',
          num: 5,
          coin_type: 'silver',
          total_coin: WEB_SILVER_GIFT_COINS,
        },
      },
      '10001',
    )
    expect(webSilverGift).toMatchObject({ kind: 'gift', paid: false, priceFen: 0 })

    const webSc = parseWebCommand(
      {
        cmd: 'SUPER_CHAT_MESSAGE',
        data: {
          id: 777,
          uid: 42,
          message: 'SC test',
          price: WEB_SC_RMB,
          time: 120,
          user_info: { uname: 'Carol' },
        },
      },
      '10001',
    )
    expect(webSc).toMatchObject({
      kind: 'superchat',
      priceFen: EXPECTED_WEB_SC_FEN,
      durationSec: 120,
    })

    const webGuard = parseWebCommand(
      {
        cmd: 'GUARD_BUY',
        data: {
          uid: 42,
          username: 'Carol',
          guard_level: 3,
          num: WEB_GUARD_MONTHS,
          price: OPEN_GUARD_COINS,
        },
      },
      '10001',
    )
    expect(webGuard).toMatchObject({
      kind: 'guard',
      count: WEB_GUARD_MONTHS,
      priceFen: EXPECTED_WEB_GUARD_FEN,
    })
  })
})

describe('GiftComboTracker & trackGiftCombo sliding-window aggregation', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('merges 15 rapid gifts with the same comboId within 1 second into a single bililive/gift event', () => {
    vi.useFakeTimers()
    const emitted: BililiveGiftEvent[] = []
    const tracker = new GiftComboTracker({
      comboWindowMs: COMBO_WINDOW_MS,
      now: () => Date.now(),
      onEmit: (event) => emitted.push(event),
    })

    for (let i = 0; i < RAPID_GIFT_BURST_COUNT; i += 1) {
      trackGiftCombo(
        tracker,
        createSampleGift({
          eventId: `evt-${i}`,
          timestamp: Date.now(),
          count: 1,
          priceFen: GIFT_UNIT_PRICE_FEN,
          comboId: 'combo-burst',
        }),
      )
      vi.advanceTimersByTime(RAPID_GIFT_STEP_MS)
    }

    expect(emitted).toHaveLength(0)
    expect(tracker.pendingCount).toBe(1)

    vi.advanceTimersByTime(COMBO_WINDOW_MS)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]?.count).toBe(RAPID_GIFT_BURST_COUNT)
    expect(emitted[0]?.priceFen).toBe(RAPID_GIFT_BURST_COUNT * GIFT_UNIT_PRICE_FEN)
    expect(tracker.pendingCount).toBe(0)
  })

  it('emits standalone gifts immediately, isolates distinct combo buckets, supports cumulative mode, respects maxHoldMs, and cancels cleanly', () => {
    vi.useFakeTimers()
    const emitted: BililiveGiftEvent[] = []
    const tracker = new GiftComboTracker({
      comboWindowMs: COMBO_WINDOW_MS,
      maxHoldMs: MAX_HOLD_TEST_MS,
      now: () => Date.now(),
      onEmit: (event) => emitted.push(event),
    })

    // Standalone gift (no comboId) emits immediately.
    trackGiftCombo(tracker, createSampleGift({ comboId: undefined, count: 2, priceFen: 20 }))
    expect(emitted).toHaveLength(1)
    expect(emitted[0]?.count).toBe(2)

    // Cumulative COMBO_SEND replaces count with max instead of summing twice.
    trackGiftCombo(tracker, createSampleGift({ comboId: 'cum-1', count: 3, priceFen: 30 }), {
      isCumulative: true,
    })
    trackGiftCombo(tracker, createSampleGift({ comboId: 'cum-1', count: 5, priceFen: 50 }), {
      isCumulative: true,
    })
    vi.advanceTimersByTime(COMBO_WINDOW_MS)
    expect(emitted).toHaveLength(2)
    expect(emitted[1]?.count).toBe(5)
    expect(emitted[1]?.priceFen).toBe(50)

    // Continuous combo force-flushes once maxHoldMs elapses.
    for (let step = 0; step < MAX_HOLD_TEST_MS / HOLD_STEP_MS; step += 1) {
      trackGiftCombo(tracker, createSampleGift({ comboId: 'endless-1', count: 1, priceFen: 10 }))
      vi.advanceTimersByTime(HOLD_STEP_MS)
    }
    expect(emitted.some((evt) => evt.comboId === 'endless-1')).toBe(true)
    expect(tracker.pendingCount).toBe(0)

    // cancelAll prevents any buffered gift from firing later.
    const emittedBeforeCancel = emitted.length
    trackGiftCombo(tracker, createSampleGift({ comboId: 'cancelled-1', count: 1, priceFen: 10 }))
    expect(tracker.pendingCount).toBe(1)
    tracker.cancelAll()
    expect(tracker.pendingCount).toBe(0)
    vi.advanceTimersByTime(COMBO_WINDOW_MS * 2)
    expect(emitted).toHaveLength(emittedBeforeCancel)
  })
})
