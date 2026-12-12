/**
 * Bilibili Live WebSocket binary frame encoder/decoder supporting `protover` `0` (plain JSON),
 * `1` (heartbeat/auth), `2` (zlib), and `3` (brotli) with decompression-bomb and malformed
 * header length protection, plus wire price/timestamp normalization helpers.
 */

import { brotliCompressSync, brotliDecompressSync, deflateSync, inflateSync } from 'node:zlib'
import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import type { BililiveGuardLevel, BililivePaidGuardLevel } from './config.ts'

const KIBIBYTE = 1024
const MEBIBYTE = KIBIBYTE * KIBIBYTE
const BACKOFF_EXPONENT_BASE = 2
const MAX_GUARD_LEVEL = 3
const MIN_PAID_GUARD_LEVEL = 1

/** Minimum and standard Bilibili binary packet header length in bytes. */
export const BILILIVE_PACKET_HEADER_LENGTH = 16

/** Default maximum accepted raw packet byte size (`4 MiB`). */
export const DEFAULT_MAX_PACKET_BYTES = 4 * MEBIBYTE

/** Default hard ceiling on decompressed zlib/brotli output bytes (`8 MiB`). */
export const DEFAULT_MAX_DECOMPRESSED_BYTES = 8 * MEBIBYTE

/** Default maximum number of sub-packets unpacked from a single WebSocket frame. */
export const DEFAULT_MAX_SUB_PACKETS = 512

/** Default maximum recursive compression nesting depth. */
export const DEFAULT_MAX_NESTING_DEPTH = 2

const HEADER_PACKET_LENGTH_OFFSET = 0
const HEADER_LENGTH_OFFSET = 4
const HEADER_PROTOVER_OFFSET = 6
const HEADER_OP_OFFSET = 8
const HEADER_SEQ_OFFSET = 12
const DEFAULT_SEQUENCE_ID = 1
const POPULARITY_BYTE_LENGTH = 4
const COINS_PER_FEN = 10
const FEN_PER_RMB = 100
const TIMESTAMP_MS_THRESHOLD = 1_000_000_000_000
const SECONDS_TO_MS = 1_000
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413

/**
 * Bilibili binary packet protocol version identifiers (`as const` union).
 */
export const BililiveProtover = {
  PLAIN_JSON: 0,
  HEARTBEAT_OR_AUTH: 1,
  ZLIB: 2,
  BROTLI: 3,
} as const

/** Union of all valid {@link BililiveProtover} numeric values. */
export type BililiveProtover = (typeof BililiveProtover)[keyof typeof BililiveProtover]

/**
 * Bilibili binary packet operation codes (`as const` union).
 */
export const BililivePacketOp = {
  HEARTBEAT: 2,
  HEARTBEAT_REPLY: 3,
  MESSAGE: 5,
  AUTH: 7,
  AUTH_REPLY: 8,
} as const

/** Union of all valid {@link BililivePacketOp} numeric values. */
export type BililivePacketOp = (typeof BililivePacketOp)[keyof typeof BililivePacketOp]

/**
 * Structured error codes raised by Bilibili binary packet decoding.
 */
export const BililivePacketErrorCode = {
  MALFORMED_PACKET: 'PROTO_BILILIVE_MALFORMED_PACKET',
  DECOMPRESS_LIMIT: 'PROTO_BILILIVE_DECOMPRESS_LIMIT',
  UNSUPPORTED_PROTOVER: 'PROTO_BILILIVE_UNSUPPORTED_PROTOVER',
  NESTING_LIMIT: 'PROTO_BILILIVE_NESTING_LIMIT',
} as const

/** Union of all canonical {@link BililivePacketErrorCode} string values. */
export type BililivePacketErrorCode =
  (typeof BililivePacketErrorCode)[keyof typeof BililivePacketErrorCode]

/**
 * Safety bounds configuring {@link decodePackets}.
 */
export interface DecodePacketOptions {
  /** Maximum byte length permitted for any single raw packet (defaults to `4 MiB`). */
  readonly maxPacketBytes?: number
  /** Maximum uncompressed byte length permitted from zlib/brotli (defaults to `8 MiB`). */
  readonly maxDecompressedBytes?: number
  /** Maximum sub-packets unpacked from a single input buffer (defaults to `512`). */
  readonly maxSubPackets?: number
  /** Maximum recursive decompression nesting depth (defaults to `2`). */
  readonly maxNestingDepth?: number
}

/**
 * Options accepted by {@link encodePacket}.
 */
export interface EncodePacketOptions {
  /** Packet operation code (e.g. `AUTH`, `HEARTBEAT`, `MESSAGE`). */
  readonly op: number
  /** Protocol version (`0`, `1`, `2`, or `3`). */
  readonly protover?: BililiveProtover
  /** Monotonic sequence number (defaults to `1`). */
  readonly sequenceId?: number
  /** Body bytes, UTF-8 string, or JSON-serializable object payload. */
  readonly body?: Buffer | Uint8Array | string | Readonly<Record<string, unknown>>
}

/**
 * Normalized packet decoded from a Bilibili Live WebSocket binary frame.
 */
export type DecodedBililivePacket =
  | {
      readonly op: typeof BililivePacketOp.HEARTBEAT_REPLY
      readonly protover: number
      readonly sequenceId: number
      readonly popularity: number
    }
  | {
      readonly op: typeof BililivePacketOp.AUTH_REPLY
      readonly protover: number
      readonly sequenceId: number
      readonly payload: Record<string, unknown>
    }
  | {
      readonly op: typeof BililivePacketOp.MESSAGE
      readonly protover: number
      readonly sequenceId: number
      readonly payload: Record<string, unknown>
    }

interface ResolvedDecodeLimits {
  readonly maxPacketBytes: number
  readonly maxDecompressedBytes: number
  readonly maxSubPackets: number
  readonly maxNestingDepth: number
}

interface DecodeState {
  readonly limits: ResolvedDecodeLimits
  readonly results: DecodedBililivePacket[]
  packetCount: number
  totalDecompressedBytes: number
}

function createPacketError(
  code: BililivePacketErrorCode,
  message: string,
  details: Readonly<Record<string, unknown>>,
  httpStatus = HTTP_STATUS_BAD_REQUEST,
  cause?: unknown,
): ElysiaError {
  return new ElysiaError({
    code,
    domain: ErrorDomain.PROTOCOL,
    message,
    httpStatus,
    retryable: false,
    details,
    cause,
  })
}

function toNodeBuffer(input: Buffer | Uint8Array | ArrayBuffer): Buffer {
  if (Buffer.isBuffer(input)) return input
  if (input instanceof ArrayBuffer) return Buffer.from(input)
  return Buffer.from(input.buffer, input.byteOffset, input.byteLength)
}

function serializeBody(body: EncodePacketOptions['body']): Buffer {
  if (body === undefined) return Buffer.alloc(0)
  if (Buffer.isBuffer(body)) return body
  if (body instanceof Uint8Array) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  }
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  return Buffer.from(JSON.stringify(body), 'utf8')
}

function compressBody(rawBody: Buffer, protover: BililiveProtover): Buffer {
  if (protover === BililiveProtover.ZLIB) return deflateSync(rawBody)
  if (protover === BililiveProtover.BROTLI) return brotliCompressSync(rawBody)
  return rawBody
}

/**
 * Encode a single Bilibili Live binary WebSocket frame with its 16-byte big-endian header.
 *
 * When `protover` is `2` (`ZLIB`) or `3` (`BROTLI`), `body` is automatically compressed.
 *
 * @param options - Operation code, protocol version, sequence ID, and body payload.
 * @returns Wire-ready binary frame {@link Buffer}.
 */
export function encodePacket(options: EncodePacketOptions): Buffer {
  const protover = options.protover ?? BililiveProtover.PLAIN_JSON
  const sequenceId = options.sequenceId ?? DEFAULT_SEQUENCE_ID
  const wireBody = compressBody(serializeBody(options.body), protover)
  const packetLength = BILILIVE_PACKET_HEADER_LENGTH + wireBody.byteLength
  const frame = Buffer.allocUnsafe(packetLength)

  frame.writeUInt32BE(packetLength, HEADER_PACKET_LENGTH_OFFSET)
  frame.writeUInt16BE(BILILIVE_PACKET_HEADER_LENGTH, HEADER_LENGTH_OFFSET)
  frame.writeUInt16BE(protover, HEADER_PROTOVER_OFFSET)
  frame.writeUInt32BE(options.op, HEADER_OP_OFFSET)
  frame.writeUInt32BE(sequenceId, HEADER_SEQ_OFFSET)
  wireBody.copy(frame, BILILIVE_PACKET_HEADER_LENGTH)
  return frame
}

/**
 * Encode a Bilibili Live `AUTH` (`op = 7`, `protover = 1`) handshake packet.
 *
 * @param authBody - JSON string or object payload returned by Open Platform or Web `getDanmuInfo`.
 * @param sequenceId - Optional sequence number (defaults to `1`).
 * @returns Wire-ready binary auth frame.
 */
export function encodeAuthPacket(
  authBody: string | Readonly<Record<string, unknown>>,
  sequenceId = DEFAULT_SEQUENCE_ID,
): Buffer {
  return encodePacket({
    op: BililivePacketOp.AUTH,
    protover: BililiveProtover.HEARTBEAT_OR_AUTH,
    sequenceId,
    body: authBody,
  })
}

/**
 * Encode a Bilibili Live `HEARTBEAT` (`op = 2`, `protover = 1`) keep-alive frame.
 *
 * @param body - Optional heartbeat payload text (defaults to `'[object Object]'`).
 * @param sequenceId - Optional sequence number (defaults to `1`).
 * @returns Wire-ready binary heartbeat frame.
 */
export function encodeHeartbeatPacket(
  body = '[object Object]',
  sequenceId = DEFAULT_SEQUENCE_ID,
): Buffer {
  return encodePacket({
    op: BililivePacketOp.HEARTBEAT,
    protover: BililiveProtover.HEARTBEAT_OR_AUTH,
    sequenceId,
    body,
  })
}

function parseJsonRecord(body: Buffer, contextLabel: string): Record<string, unknown> {
  if (body.byteLength === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch (error) {
    throw createPacketError(
      BililivePacketErrorCode.MALFORMED_PACKET,
      `Failed to parse JSON body for ${contextLabel}`,
      { reason: 'invalid_json', contextLabel },
      HTTP_STATUS_BAD_REQUEST,
      error,
    )
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createPacketError(
      BililivePacketErrorCode.MALFORMED_PACKET,
      `Expected JSON object body for ${contextLabel}`,
      { reason: 'non_object_json', contextLabel },
    )
  }
  return parsed as Record<string, unknown>
}

function isRangeDecompressError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError
}

function decompressInnerBuffer(
  body: Buffer,
  protover: typeof BililiveProtover.ZLIB | typeof BililiveProtover.BROTLI,
  maxDecompressedBytes: number,
): Buffer {
  try {
    if (protover === BililiveProtover.ZLIB) {
      return inflateSync(body, { maxOutputLength: maxDecompressedBytes })
    }
    return brotliDecompressSync(body, { maxOutputLength: maxDecompressedBytes })
  } catch (error) {
    if (isRangeDecompressError(error)) {
      throw createPacketError(
        BililivePacketErrorCode.DECOMPRESS_LIMIT,
        `Decompressed Bilibili frame exceeded hard ceiling of ${maxDecompressedBytes} bytes`,
        { reason: 'decompressed_too_large', protover, maxDecompressedBytes },
        HTTP_STATUS_PAYLOAD_TOO_LARGE,
        error,
      )
    }
    throw createPacketError(
      BililivePacketErrorCode.MALFORMED_PACKET,
      `Failed to decompress Bilibili frame (protover=${protover})`,
      { reason: 'decompress_failed', protover },
      HTTP_STATUS_BAD_REQUEST,
      error,
    )
  }
}

function validateHeaderBounds(
  buffer: Buffer,
  offset: number,
  maxPacketBytes: number,
): {
  readonly packetLength: number
  readonly headerLength: number
  readonly protover: number
  readonly op: number
  readonly sequenceId: number
} {
  const remaining = buffer.byteLength - offset
  if (remaining < BILILIVE_PACKET_HEADER_LENGTH) {
    throw createPacketError(
      BililivePacketErrorCode.MALFORMED_PACKET,
      `Truncated Bilibili packet header: expected >= ${BILILIVE_PACKET_HEADER_LENGTH} bytes, got ${remaining}`,
      { reason: 'truncated_header', remaining, offset },
    )
  }

  const header = {
    packetLength: buffer.readUInt32BE(offset + HEADER_PACKET_LENGTH_OFFSET),
    headerLength: buffer.readUInt16BE(offset + HEADER_LENGTH_OFFSET),
    protover: buffer.readUInt16BE(offset + HEADER_PROTOVER_OFFSET),
    op: buffer.readUInt32BE(offset + HEADER_OP_OFFSET),
    sequenceId: buffer.readUInt32BE(offset + HEADER_SEQ_OFFSET),
  }

  if (
    header.headerLength < BILILIVE_PACKET_HEADER_LENGTH ||
    header.packetLength < header.headerLength ||
    header.packetLength > remaining
  ) {
    throw createPacketError(
      BililivePacketErrorCode.MALFORMED_PACKET,
      `Invalid Bilibili frame bounds (packetLength=${header.packetLength}, headerLength=${header.headerLength}, remaining=${remaining})`,
      { reason: 'invalid_packet_length', ...header, remaining },
    )
  }
  if (header.packetLength > maxPacketBytes) {
    throw createPacketError(
      BililivePacketErrorCode.DECOMPRESS_LIMIT,
      `Bilibili packetLength ${header.packetLength} exceeds maxPacketBytes ${maxPacketBytes}`,
      { reason: 'packet_too_large', packetLength: header.packetLength, maxPacketBytes },
      HTTP_STATUS_PAYLOAD_TOO_LARGE,
    )
  }
  return header
}

function decompressWithBudget(
  body: Buffer,
  protover: typeof BililiveProtover.ZLIB | typeof BililiveProtover.BROTLI,
  state: DecodeState,
): Buffer {
  const remainingBudget = state.limits.maxDecompressedBytes - state.totalDecompressedBytes
  if (remainingBudget <= 0) {
    throw createPacketError(
      BililivePacketErrorCode.DECOMPRESS_LIMIT,
      `Cumulative decompressed Bilibili bytes exceeded hard ceiling of ${state.limits.maxDecompressedBytes}`,
      {
        reason: 'decompressed_too_large',
        protover,
        maxDecompressedBytes: state.limits.maxDecompressedBytes,
      },
      HTTP_STATUS_PAYLOAD_TOO_LARGE,
    )
  }
  const inflated = decompressInnerBuffer(body, protover, remainingBudget)
  state.totalDecompressedBytes += inflated.byteLength
  return inflated
}

function decodeMessageBody(
  protover: number,
  sequenceId: number,
  body: Buffer,
  depth: number,
  state: DecodeState,
): void {
  if (protover === BililiveProtover.PLAIN_JSON || protover === BililiveProtover.HEARTBEAT_OR_AUTH) {
    state.results.push({
      op: BililivePacketOp.MESSAGE,
      protover,
      sequenceId,
      payload: parseJsonRecord(body, 'MESSAGE'),
    })
    return
  }

  if (protover === BililiveProtover.ZLIB || protover === BililiveProtover.BROTLI) {
    const nextDepth = depth + 1
    if (nextDepth > state.limits.maxNestingDepth) {
      throw createPacketError(
        BililivePacketErrorCode.NESTING_LIMIT,
        `Bilibili compressed packet nesting depth ${nextDepth} exceeds limit ${state.limits.maxNestingDepth}`,
        {
          reason: 'max_depth_exceeded',
          depth: nextDepth,
          maxNestingDepth: state.limits.maxNestingDepth,
        },
        HTTP_STATUS_PAYLOAD_TOO_LARGE,
      )
    }
    const inflated = decompressWithBudget(body, protover, state)
    decodeBufferRecursive(inflated, nextDepth, state)
    return
  }

  throw createPacketError(
    BililivePacketErrorCode.UNSUPPORTED_PROTOVER,
    `Unsupported Bilibili packet protocol version: ${protover}`,
    { reason: 'unsupported_protover', protover },
  )
}

function decodeBufferRecursive(buffer: Buffer, depth: number, state: DecodeState): void {
  let offset = 0
  while (offset < buffer.byteLength) {
    state.packetCount += 1
    if (state.packetCount > state.limits.maxSubPackets) {
      throw createPacketError(
        BililivePacketErrorCode.DECOMPRESS_LIMIT,
        `Unpacked Bilibili sub-packet count exceeded ceiling of ${state.limits.maxSubPackets}`,
        { reason: 'max_subpackets_exceeded', maxSubPackets: state.limits.maxSubPackets },
        HTTP_STATUS_PAYLOAD_TOO_LARGE,
      )
    }

    const header = validateHeaderBounds(buffer, offset, state.limits.maxPacketBytes)
    const body = buffer.subarray(offset + header.headerLength, offset + header.packetLength)
    offset += header.packetLength

    if (header.op === BililivePacketOp.HEARTBEAT_REPLY) {
      const popularity = body.byteLength >= POPULARITY_BYTE_LENGTH ? body.readUInt32BE(0) : 0
      state.results.push({
        op: BililivePacketOp.HEARTBEAT_REPLY,
        protover: header.protover,
        sequenceId: header.sequenceId,
        popularity,
      })
      continue
    }

    if (header.op === BililivePacketOp.AUTH_REPLY) {
      state.results.push({
        op: BililivePacketOp.AUTH_REPLY,
        protover: header.protover,
        sequenceId: header.sequenceId,
        payload: parseJsonRecord(body, 'AUTH_REPLY'),
      })
      continue
    }

    if (header.op === BililivePacketOp.MESSAGE) {
      decodeMessageBody(header.protover, header.sequenceId, body, depth, state)
    }
  }
}

/**
 * Decode a raw Bilibili Live WebSocket binary frame (including concatenated and
 * zlib/brotli compressed sub-packets) with strict malformed-length and decompression-bomb bounds.
 *
 * @param input - Binary frame received from WebSocket transport.
 * @param options - Optional safety limit overrides.
 * @returns Ordered immutable list of decoded {@link DecodedBililivePacket} items.
 * @throws {ElysiaError} On truncated headers, invalid lengths, decompression bombs, or corrupt data.
 */
export function decodePackets(
  input: Buffer | Uint8Array | ArrayBuffer,
  options: DecodePacketOptions = {},
): readonly DecodedBililivePacket[] {
  const buffer = toNodeBuffer(input)
  if (buffer.byteLength === 0) return []

  const state: DecodeState = {
    limits: {
      maxPacketBytes: options.maxPacketBytes ?? DEFAULT_MAX_PACKET_BYTES,
      maxDecompressedBytes: options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES,
      maxSubPackets: options.maxSubPackets ?? DEFAULT_MAX_SUB_PACKETS,
      maxNestingDepth: options.maxNestingDepth ?? DEFAULT_MAX_NESTING_DEPTH,
    },
    results: [],
    packetCount: 0,
    totalDecompressedBytes: 0,
  }

  decodeBufferRecursive(buffer, 0, state)
  return Object.freeze(state.results)
}

/**
 * Convert Bilibili gold-seed / milli-yuan integer units (`1000` = 1 RMB = `100` Fen)
 * into non-negative integer Chinese Fen (`priceFen`).
 *
 * @param totalCoins - Raw coin amount (e.g. Open Platform `price * gift_num` or Web `total_coin`).
 * @param isPaid - Whether the gift/purchase is a paid gold-coin item (free silver items return `0`).
 * @returns Non-negative integer Fen amount.
 */
export function normalizeCoinToFen(totalCoins: number, isPaid = true): number {
  if (!isPaid || !Number.isFinite(totalCoins) || totalCoins <= 0) return 0
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(totalCoins / COINS_PER_FEN)))
}

/**
 * Convert RMB Yuan amounts (e.g. SuperChat `rmb` / `price`) into non-negative integer Chinese Fen.
 *
 * @param rmb - Monetary value in Yuan.
 * @returns Non-negative integer Fen amount.
 */
export function normalizeRmbToFen(rmb: number): number {
  if (!Number.isFinite(rmb) || rmb <= 0) return 0
  const scaled = rmb * FEN_PER_RMB
  if (!Number.isFinite(scaled)) return Number.MAX_SAFE_INTEGER
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(scaled)))
}

/**
 * Defensively normalize a Bilibili timestamp that may arrive in Unix seconds (10 digits),
 * Unix milliseconds (13 digits), or missing/zero values into UTC epoch milliseconds.
 *
 * @param rawTimestamp - Raw numeric timestamp field from upstream payload.
 * @param fallbackMs - Fallback UTC millisecond clock value when input is missing or non-positive.
 * @returns Normalized UTC epoch milliseconds.
 */
export function normalizeTimestampMs(
  rawTimestamp: number | undefined,
  fallbackMs: number = Date.now(),
): number {
  if (rawTimestamp === undefined || !Number.isFinite(rawTimestamp) || rawTimestamp <= 0) {
    return Math.trunc(fallbackMs)
  }
  if (rawTimestamp < TIMESTAMP_MS_THRESHOLD) {
    return Math.trunc(rawTimestamp * SECONDS_TO_MS)
  }
  return Math.trunc(rawTimestamp)
}

/**
 * Clamp an upstream guard tier into a valid {@link BililiveGuardLevel} (`0 | 1 | 2 | 3`).
 *
 * @param rawLevel - Raw upstream guard level field.
 * @returns Validated guard tier (`0` when absent or out of range).
 */
export function normalizeGuardLevel(rawLevel: unknown): BililiveGuardLevel {
  if (typeof rawLevel !== 'number' || !Number.isInteger(rawLevel)) return 0
  if (rawLevel < 0 || rawLevel > MAX_GUARD_LEVEL) return 0
  return rawLevel as BililiveGuardLevel
}

/**
 * Clamp an upstream paid guard purchase tier into `1 | 2 | 3` (defaulting to Captain `3`).
 *
 * @param rawLevel - Raw upstream guard level field.
 * @returns Validated paid guard tier.
 */
export function normalizePaidGuardLevel(rawLevel: unknown): BililivePaidGuardLevel {
  if (
    typeof rawLevel === 'number' &&
    Number.isInteger(rawLevel) &&
    rawLevel >= MIN_PAID_GUARD_LEVEL &&
    rawLevel <= MAX_GUARD_LEVEL
  ) {
    return rawLevel as BililivePaidGuardLevel
  }
  return MAX_GUARD_LEVEL
}

/**
 * Compute capped exponential reconnect backoff delay (`baseDelayMs * 2^attempt`, capped at `maxDelayMs`).
 *
 * @param attempt - Zero-based retry attempt index.
 * @param baseDelayMs - Initial retry delay in milliseconds.
 * @param maxDelayMs - Upper ceiling in milliseconds.
 * @returns Non-negative bounded delay in milliseconds.
 */
export function computeReconnectBackoffMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
): number {
  const safeAttempt = Math.max(0, Math.trunc(attempt))
  return Math.min(maxDelayMs, Math.round(baseDelayMs * BACKOFF_EXPONENT_BASE ** safeAttempt))
}

/**
 * Narrow an unknown decoded JSON value to a plain key-value record.
 *
 * @param value - Unknown candidate value.
 * @returns Plain record or `null` if primitive/null/array.
 */
export function asJsonRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/**
 * Safely read a string (or stringified number) property from a decoded JSON record.
 *
 * @param record - Decoded JSON object.
 * @param key - Property key to read.
 * @returns Extracted string or `''` when absent or non-primitive.
 */
export function readRecordString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/**
 * Safely read a finite numeric property (or numeric string) from a decoded JSON record.
 *
 * @param record - Decoded JSON object.
 * @param key - Property key to read.
 * @returns Finite number or `0` when absent or invalid.
 */
export function readRecordNumber(record: Record<string, unknown>, key: string): number {
  const value = record[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

/**
 * Normalize a `ws` raw message payload (`Buffer | ArrayBuffer | Buffer[]`) into a single {@link Buffer}.
 *
 * @param raw - Incoming WebSocket raw frame payload.
 * @returns Contiguous Node {@link Buffer}.
 */
export function normalizeWsRawBuffer(raw: Buffer | ArrayBuffer | readonly Buffer[]): Buffer {
  if (Buffer.isBuffer(raw)) return raw
  if (Array.isArray(raw)) return Buffer.concat(raw)
  return Buffer.from(raw as ArrayBuffer)
}
