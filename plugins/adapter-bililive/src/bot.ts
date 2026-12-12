/**
 * Bilibili Live protocol {@link Bot} (`BililiveBot`) and outbound {@link MessageEncoder}
 * (`BililiveMessageEncoder`) advertising accurate {@link BILILIVE_BOT_CAPABILITIES},
 * enforcing `PROTO_UNSUPPORTED_CAPABILITY` in read-only modes, chunking long text safely,
 * recording outbound fingerprints in {@link BililiveEchoGuard}, and pacing outbound sends.
 */

import type { Context } from '@elysia-ai/kernel'
import {
  Bot,
  type ChannelTarget,
  createProtocolError,
  type Element,
  ElementType,
  MessageEncoder,
  ProtocolErrorCode,
  type SendOptions,
} from '@elysia-ai/protocol'
import {
  BILILIVE_BOT_CAPABILITIES,
  BILILIVE_PLATFORM,
  BililiveMode,
  DEFAULT_SEND_INTERVAL_MS,
} from './config.ts'
import type { BililiveEchoGuard } from './echo-guard.ts'
import type { SendWebDanmakuResult } from './web-client.ts'

const HTTP_STATUS_TOO_MANY_REQUESTS = 429
const HTTP_STATUS_NOT_IMPLEMENTED = 501
const HTTP_STATUS_BAD_GATEWAY = 502
const WHITESPACE_COLLAPSE_PATTERN = /\s+/g
const DEFAULT_COOKIE_EXPIRED_MESSAGE = 'Bilibili Web cookie expired or invalid'

/**
 * Transport callback dispatching a single danmaku chunk to Bilibili Web `msg/send`.
 */
export interface BililiveDanmakuSender {
  /** Send one already-chunked danmaku text string to `roomId`. */
  sendChunk(roomId: string, text: string, signal?: AbortSignal): Promise<SendWebDanmakuResult>
}

/**
 * Constructor options configuring {@link BililiveBot}.
 */
export interface BililiveBotOptions {
  /** Unique registered bot identifier (typically room config `id`). */
  readonly botId: string
  /** Initial room ID associated with this bot (may be updated after short-ID or open-start resolution). */
  readonly roomId: string
  /** Operating mode (`open` | `hybrid` | `web`). */
  readonly mode: BililiveMode
  /** Shared three-layer anti-echo guard for this room. */
  readonly echoGuard: BililiveEchoGuard
  /** Outbound danmaku transport; `null` for `open` mode or anonymous `web` mode. */
  readonly sender: BililiveDanmakuSender | null
  /** Minimum delay in milliseconds between consecutive outbound danmaku chunks. */
  readonly sendIntervalMs?: number
  /** Injectable wall-clock function returning UTC milliseconds (defaults to `Date.now`). */
  readonly now?: () => number
  /** Optional hook notified when outbound delivery detects expired or invalid Web credentials. */
  readonly onAuthExpired?: (reason: string) => void
}

/**
 * Normalize whitespace and split text into Unicode-codepoint-safe danmaku chunks
 * bounded by `maxChunkChars` (avoiding mid-surrogate emoji truncation).
 *
 * @param rawText - Combined plain text to send as danmaku.
 * @param maxChunkChars - Maximum code points per danmaku chunk (defaults to `20`).
 * @returns Non-empty frozen array of trimmed danmaku chunks.
 */
export function splitDanmakuChunks(
  rawText: string,
  maxChunkChars: number = BILILIVE_BOT_CAPABILITIES.safeChunkLength,
): readonly string[] {
  const normalized = rawText.replace(WHITESPACE_COLLAPSE_PATTERN, ' ').trim()
  if (normalized.length === 0) return []

  const codePoints = Array.from(normalized)
  const chunkSize = Math.max(1, Math.trunc(maxChunkChars))
  const chunks: string[] = []
  for (let offset = 0; offset < codePoints.length; offset += chunkSize) {
    const piece = codePoints
      .slice(offset, offset + chunkSize)
      .join('')
      .trim()
    if (piece.length > 0) chunks.push(piece)
  }
  return Object.freeze(chunks)
}

function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(signal.reason)

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    timer.unref?.()

    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Outbound {@link MessageEncoder} for Bilibili Live danmaku enforcing read-only mode rejection,
 * plain-text projection, 20-character Unicode-safe chunking, and per-room send pacing.
 */
export class BililiveMessageEncoder extends MessageEncoder {
  private readonly bililiveBot: BililiveBot
  private readonly textParts: string[] = []

  /**
   * Construct a {@link BililiveMessageEncoder} bound to a {@link BililiveBot} and target room.
   *
   * @param bot - Owning {@link BililiveBot}.
   * @param target - Validated destination {@link ChannelTarget}.
   * @param options - Optional cancellation, tracing, and filter options.
   */
  constructor(bot: BililiveBot, target: ChannelTarget, options: SendOptions = {}) {
    super(bot, target, options)
    this.bililiveBot = bot
  }

  protected override async prepare(): Promise<void> {
    await super.prepare()
    this.bililiveBot.assertCanSendDanmaku()
  }

  protected override async visit(element: Element): Promise<void> {
    switch (element.type) {
      case ElementType.TEXT:
        this.textParts.push((element as Element<'text'>).attrs.content)
        return
      case ElementType.AT: {
        const attrs = (element as Element<'at'>).attrs
        const label = attrs.name ?? attrs.id ?? 'all'
        this.textParts.push(`@${label} `)
        return
      }
      case ElementType.SHARP: {
        const attrs = (element as Element<'sharp'>).attrs
        this.textParts.push(`#${attrs.name ?? attrs.id}`)
        return
      }
      case ElementType.CARD:
        await this.visitCard(element as Element<'card'>)
        return
      default:
        return
    }
  }

  protected override async flush(): Promise<void> {
    const joined = this.textParts.join('')
    this.textParts.length = 0
    const chunks = splitDanmakuChunks(joined, this.bililiveBot.capabilities.safeChunkLength)
    if (chunks.length === 0) return

    const targetRoomId = this.target.channelId
    for (const chunk of chunks) {
      this.options.signal?.throwIfAborted()
      const messageId = await this.bililiveBot.dispatchDanmakuChunk(
        targetRoomId,
        chunk,
        this.options.signal,
      )
      this.results.push(messageId)
    }
  }

  private async visitCard(card: Element<'card'>): Promise<void> {
    if (card.attrs.title) this.textParts.push(`${card.attrs.title} `)
    if (card.attrs.subtitle) this.textParts.push(`${card.attrs.subtitle} `)
    for (const child of card.children) {
      await this.visit(child)
    }
    if (card.attrs.footer) this.textParts.push(` ${card.attrs.footer}`)
  }
}

/**
 * Standard Elysia-AI {@link Bot} registered with `ctx.protocol` under `platform = 'bililive'`
 * across all three operating modes (`open`, `hybrid`, and `web`).
 */
export class BililiveBot extends Bot {
  readonly platform = BILILIVE_PLATFORM
  readonly botId: string
  readonly capabilities = BILILIVE_BOT_CAPABILITIES
  readonly mode: BililiveMode

  private readonly echoGuard: BililiveEchoGuard
  private readonly sender: BililiveDanmakuSender | null
  private readonly sendIntervalMs: number
  private readonly now: () => number
  private readonly onAuthExpired: ((reason: string) => void) | undefined
  private isOutboundDisabled = false
  private resolvedRoomId: string
  private lastSendAt = 0
  private sendSequence = 0
  private paceChain: Promise<void> = Promise.resolve()

  /**
   * Construct a {@link BililiveBot}.
   *
   * @param ctx - Owning Cordis plugin context.
   * @param options - Bot identifier, room ID, mode, echo guard, and optional outbound sender.
   */
  constructor(ctx: Context, options: BililiveBotOptions) {
    super(ctx)
    this.botId = options.botId
    this.resolvedRoomId = options.roomId
    this.mode = options.mode
    this.echoGuard = options.echoGuard
    this.sender = options.sender
    this.sendIntervalMs = options.sendIntervalMs ?? DEFAULT_SEND_INTERVAL_MS
    this.now = options.now ?? (() => Date.now())
    this.onAuthExpired = options.onAuthExpired
  }

  /** Whether this bot is permitted and configured to send outbound danmaku. */
  get canSendDanmaku(): boolean {
    return this.mode !== BililiveMode.OPEN && this.sender !== null && !this.isOutboundDisabled
  }

  /**
   * Disable outbound danmaku delivery at runtime (for example after Web cookie expiration)
   * so subsequent send attempts fail fast with `PROTO_UNSUPPORTED_CAPABILITY`.
   */
  disableOutbound(): void {
    this.isOutboundDisabled = true
  }

  /** Resolved canonical Bilibili room ID currently bound to this bot. */
  get currentRoomId(): string {
    return this.resolvedRoomId
  }

  /** Update the resolved room ID once Open Platform `appStart` or Web `room_init` completes. */
  setRoomId(roomId: string): void {
    if (roomId.length > 0) this.resolvedRoomId = roomId
  }

  /**
   * Assert that outbound danmaku delivery is enabled for this room, throwing
   * `PROTO_UNSUPPORTED_CAPABILITY` (HTTP 501) in `open` or anonymous read-only modes.
   */
  assertCanSendDanmaku(): void {
    this.requireDanmakuSender()
  }

  /**
   * Pace, record into {@link BililiveEchoGuard}, and dispatch one danmaku chunk.
   *
   * @param roomId - Canonical destination room ID.
   * @param text - Single danmaku chunk (`<= 20` code points recommended).
   * @param signal - Optional cancellation signal.
   * @returns Synthetic platform message identifier for the sent chunk.
   */
  async dispatchDanmakuChunk(roomId: string, text: string, signal?: AbortSignal): Promise<string> {
    const activeSender = this.requireDanmakuSender()

    await this.acquireSendSlot(signal)
    // Record outbound fingerprint BEFORE network I/O so ultra-fast echoes match deterministically.
    this.echoGuard.recordOutbound(roomId, text)

    const outcome = await activeSender.sendChunk(roomId, text, signal)
    if (!outcome.ok) {
      if (outcome.isAuthExpired) {
        const reason = outcome.error ?? DEFAULT_COOKIE_EXPIRED_MESSAGE
        this.disableOutbound()
        this.onAuthExpired?.(reason)
        throw createProtocolError({
          code: ProtocolErrorCode.UPSTREAM_FAILED,
          message: reason,
          httpStatus: HTTP_STATUS_BAD_GATEWAY,
          retryable: false,
          details: { roomId, isAuthExpired: true },
        })
      }
      if (outcome.isRateLimited) {
        throw createProtocolError({
          code: ProtocolErrorCode.RATE_LIMITED,
          message: outcome.error ?? 'Bilibili Live danmaku rate limit triggered',
          httpStatus: HTTP_STATUS_TOO_MANY_REQUESTS,
          retryable: true,
          details: { roomId, retryAfterMs: outcome.retryAfterMs ?? this.sendIntervalMs },
        })
      }
      throw createProtocolError({
        code: ProtocolErrorCode.UPSTREAM_FAILED,
        message: outcome.error ?? 'Failed to send Bilibili Live danmaku',
        httpStatus: HTTP_STATUS_BAD_GATEWAY,
        retryable: false,
        details: { roomId },
      })
    }

    this.sendSequence += 1
    return `bililive:${roomId}:${this.now()}:${this.sendSequence}`
  }

  override createEncoder(target: ChannelTarget, options?: SendOptions): MessageEncoder {
    return new BililiveMessageEncoder(this, target, options)
  }

  private requireDanmakuSender(): BililiveDanmakuSender {
    if (this.mode !== BililiveMode.OPEN && this.sender !== null && !this.isOutboundDisabled) {
      return this.sender
    }
    throw createProtocolError({
      code: ProtocolErrorCode.UNSUPPORTED_CAPABILITY,
      message: `Bilibili Live bot "${this.botId}" in "${this.mode}" mode is read-only and cannot send danmaku`,
      httpStatus: HTTP_STATUS_NOT_IMPLEMENTED,
      retryable: false,
      details: {
        platform: this.platform,
        botId: this.botId,
        mode: this.mode,
      },
    })
  }

  private acquireSendSlot(signal?: AbortSignal): Promise<void> {
    const slotPromise = this.paceChain.then(async () => {
      signal?.throwIfAborted()
      const elapsed = this.now() - this.lastSendAt
      const remaining = this.lastSendAt > 0 ? this.sendIntervalMs - elapsed : 0
      if (remaining > 0) {
        await sleepWithAbort(remaining, signal)
      }
      this.lastSendAt = this.now()
    })
    this.paceChain = slotPromise.catch(() => undefined)
    return slotPromise
  }
}
